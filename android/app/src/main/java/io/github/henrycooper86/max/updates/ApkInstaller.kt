package io.github.henrycooper86.max.updates

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import java.io.File

/** What the system's installer reported for our session. */
enum class InstallOutcome { SUCCESS, NEEDS_USER, CANCELLED, FAILED }

internal fun installOutcome(status: Int): InstallOutcome = when (status) {
    PackageInstaller.STATUS_SUCCESS -> InstallOutcome.SUCCESS
    PackageInstaller.STATUS_PENDING_USER_ACTION -> InstallOutcome.NEEDS_USER
    PackageInstaller.STATUS_FAILURE_ABORTED -> InstallOutcome.CANCELLED
    else -> InstallOutcome.FAILED
}

/** Only the current attempt's session counts; a status of an abandoned or timed-out one is dropped. */
internal fun acceptsSession(current: Int?, eventSession: Int): Boolean = current != null && current == eventSession

/** Where the receiver hands results to whoever is listening; the app process can be replaced mid-install, so nothing waits on it. */
object InstallEvents {
    @Volatile var listener: ((sessionId: Int, InstallOutcome, String?, Intent?) -> Unit)? = null
}

/** Receives the PackageInstaller session's status. Not exported: only our own PendingIntent reaches it. */
class InstallStatusReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val outcome = installOutcome(intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE))
        // The confirmation screen is not started from here (a background start can be blocked silently): the
        // controller keeps the intent and the foreground activity shows it when the rider is not in a conversation.
        val confirm = if (outcome == InstallOutcome.NEEDS_USER) {
            @Suppress("DEPRECATION")
            if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
            else intent.getParcelableExtra(Intent.EXTRA_INTENT)
        } else null
        InstallEvents.listener?.invoke(
            intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1), outcome, intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE), confirm
        )
    }
}

internal object ApkInstaller {
    const val ACTION = "io.github.henrycooper86.max.updates.INSTALL_STATUS"

    /** Streams [apk] into a full-install session and commits it; the result arrives through [InstallEvents]. */
    fun install(context: Context, apk: File, onSession: (Int) -> Unit) {
        val installer = context.packageManager.packageInstaller
        // A session left over from an earlier attempt would keep its half-written file.
        installer.mySessions.forEach { runCatching { installer.abandonSession(it.sessionId) } }
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(context.packageName)
            setSize(apk.length())
            // No setRequireUserAction: skipping Android's confirmation needs UPDATE_PACKAGES_WITHOUT_USER_ACTION, and a
            // silent install would restart the app mid-ride. Every update shows the system confirmation.
        }
        val id = installer.createSession(params)
        // Recorded before anything is committed, so statuses of the sessions abandoned above are told apart from this one.
        onSession(id)
        installer.openSession(id).use { session ->
            apk.inputStream().use { input ->
                session.openWrite("max.apk", 0, apk.length()).use { out ->
                    input.copyTo(out)
                    session.fsync(out)
                }
            }
            val intent = Intent(ACTION).setPackage(context.packageName).setClass(context, InstallStatusReceiver::class.java)
            // The system adds the status extras, so the PendingIntent has to be mutable (its target is explicit).
            val pending = PendingIntent.getBroadcast(context, id, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE)
            session.commit(pending.intentSender)
        }
    }
}
