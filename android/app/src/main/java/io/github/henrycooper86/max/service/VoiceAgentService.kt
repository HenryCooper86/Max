package io.github.henrycooper86.max.service

import io.github.henrycooper86.max.ui.tr
import io.github.henrycooper86.max.ui.Str
import io.github.henrycooper86.max.ui.AssistantBranding

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import io.github.henrycooper86.max.MainActivity
import io.github.henrycooper86.max.R
import io.github.henrycooper86.max.agent.AgentSessionHolder
import io.github.henrycooper86.max.crash.CrashPhase
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.collectLatest

/**
 * Foreground service that pins the process — and microphone and location access — while a
 * hands-free session (or a crash alarm that outlives it) is active, so Max keeps working with the
 * screen off or the phone in a pocket. On Android 10+ location updates (navigation, the weather
 * position, the crash location) reach a backgrounded app only through a running location-typed
 * foreground service, and this is the one that runs then: the helmet ride's never runs alongside
 * hands-free. The session logic itself lives in AgentSession; this service only holds the
 * foreground notification and its service types.
 */
class VoiceAgentService : Service() {
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    /** startForeground has succeeded once for this instance. */
    private var foreground = false


    companion object {
        private const val CHANNEL_ID = "voice_session"
        private const val NOTIFICATION_ID = 1

        /**
         * Starts (or refreshes) the service, or says why it did not: Android 14+ would refuse it every
         * type (no microphone or location permission), or the app may not start a foreground service
         * now (Android 12+ from the background). A service started and then refused its type would
         * have to stop without startForeground, which Android punishes.
         */
        fun start(context: Context): ServiceStart {
            val types = voiceServiceTypes(Build.VERSION.SDK_INT, granted(context, Manifest.permission.RECORD_AUDIO),
                granted(context, Manifest.permission.ACCESS_FINE_LOCATION) || granted(context, Manifest.permission.ACCESS_COARSE_LOCATION))
            if (!voiceServiceStartable(Build.VERSION.SDK_INT, types)) return ServiceStart.NO_PERMITTED_TYPE
            return try {
                ContextCompat.startForegroundService(context, Intent(context, VoiceAgentService::class.java))
                ServiceStart.STARTED
            } catch (error: IllegalStateException) {
                // ForegroundServiceStartNotAllowedException (Android 12+): the app is in the background.
                Log.w("VoiceAgentService", "Foreground start not allowed", error)
                ServiceStart.NOT_ALLOWED_NOW
            }
        }

        private fun granted(context: Context, permission: String) =
            ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED

        fun stop(context: Context) {
            context.stopService(Intent(context, VoiceAgentService::class.java))
        }

        /** Whether the service is running; written on the main thread, read from any. */
        @Volatile private var running = false

        /**
         * Takes up the service types a permission granted since the start allows. Only from the
         * foreground (a permission result, the activity starting): Android lets a service gain the
         * location or microphone type only while the app is in use. Does nothing when not running.
         */
        fun refreshTypes(context: Context) {
            if (running) start(context)
        }
    }

    override fun onCreate() {
        super.onCreate()
        running = true
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel("crash_alert", tr(Str.NOTIF_CRASH_CHANNEL), NotificationManager.IMPORTANCE_HIGH))
        serviceScope.launch {
            AgentSessionHolder.get(this@VoiceAgentService).crash.ui.collectLatest { state ->
                if (state.phase !in setOf(CrashPhase.CHECK_IN, CrashPhase.ALARM, CrashPhase.ESCALATED)) { manager.cancel(4); return@collectLatest }
                runCatching { manager.notify(4, crashAlarmNotification(this@VoiceAgentService, state)) }
            }
        }
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(
                CHANNEL_ID,
                tr(Str.NOTIF_CHANNEL),
                NotificationManager.IMPORTANCE_LOW
            )
        )
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == "crash.cancel") {
            val session = AgentSessionHolder.get(this)
            session.crash.controller.cancel()
            if (!session.state.value.handsFree && !session.crash.keepsAlive) stopSelf()
            return START_NOT_STICKY
        }
        val openApp = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE
        )
        val notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(tr(Str.NOTIF_TITLE, "name" to io.github.henrycooper86.max.ui.AssistantBranding.name))
            .setContentText(tr(Str.NOTIF_TEXT))
            .setSmallIcon(R.drawable.ic_stat_voice)
            .setContentIntent(openApp)
            .setOngoing(true)
            .build()

        val types = voiceServiceTypes(Build.VERSION.SDK_INT, granted(Manifest.permission.RECORD_AUDIO),
            granted(Manifest.permission.ACCESS_FINE_LOCATION) || granted(Manifest.permission.ACCESS_COARSE_LOCATION))
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, types)
            foreground = true
        } catch (error: Exception) {
            // Refused types (no permission granted at all, or one revoked between the check and the
            // call). A refresh keeps the types already running; a first start gives up the service:
            // the session still runs while the app is open, it is only not kept alive in the background.
            Log.w("VoiceAgentService", "Foreground start refused", error)
            if (!foreground) stopSelf()
        }
        return START_NOT_STICKY
    }

    private fun granted(permission: String) =
        ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

    override fun onDestroy() {
        running = false
        serviceScope.cancel()
        getSystemService(NotificationManager::class.java).cancel(4)
        super.onDestroy()
    }
    override fun onBind(intent: Intent?): IBinder? = null
}

/** What came of asking for the voice service. */
enum class ServiceStart { STARTED, NO_PERMITTED_TYPE, NOT_ALLOWED_NOW }

/**
 * Whether the voice service can be started as a foreground service with [types]: Android 14
 * (API 34) and later refuse a typed service every type when none is permitted.
 */
internal fun voiceServiceStartable(sdk: Int, types: Int): Boolean = sdk < 34 || types != 0

/**
 * The foreground service types the voice service may claim now. Android 14 refuses a type whose
 * permission is not granted (SecurityException), so each is claimed only with its permission:
 * microphone with RECORD_AUDIO (a type from Android 11), location with fine or coarse location
 * (from Android 10). Before Android 10 there are no types. 0 means none.
 */
// Each type constant is used only when [sdk] says the release has it; [sdk] is a parameter so tests can set it.
@SuppressLint("InlinedApi")
internal fun voiceServiceTypes(sdk: Int, microphoneGranted: Boolean, locationGranted: Boolean): Int {
    if (sdk < Build.VERSION_CODES.Q) return 0
    var types = 0
    if (microphoneGranted && sdk >= Build.VERSION_CODES.R) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
    if (locationGranted) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
    return types
}

/**
 * The crash alarm's notification: what shows the incident with the app in the background or the phone
 * locked. Public on the lock screen (it says only that a crash may have happened and the countdown), so
 * the rider can cancel there without unlocking; tapping it opens the app on the crash screen.
 */
internal fun crashAlarmNotification(context: Context, state: io.github.henrycooper86.max.crash.CrashUi): android.app.Notification {
    val open = PendingIntent.getActivity(context, 40, Intent(context, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
    val cancel = PendingIntent.getService(context, 41, Intent(context, VoiceAgentService::class.java).setAction("crash.cancel"), PendingIntent.FLAG_IMMUTABLE)
    return NotificationCompat.Builder(context, "crash_alert")
        .setSmallIcon(R.drawable.ic_stat_voice).setContentTitle(tr(Str.NOTIF_CRASH_TITLE))
        .setContentText(state.message ?: tr(Str.NOTIF_CRASH_TEXT, "n" to state.remaining))
        .setContentIntent(open).setOngoing(true).setOnlyAlertOnce(true).setCategory(NotificationCompat.CATEGORY_ALARM)
        .setPriority(NotificationCompat.PRIORITY_MAX).setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
        .addAction(0, tr(Str.NOTIF_CRASH_CANCEL), cancel).build()
}
