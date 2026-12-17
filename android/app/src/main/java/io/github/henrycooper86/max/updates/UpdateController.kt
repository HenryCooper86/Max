package io.github.henrycooper86.max.updates

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import io.github.henrycooper86.max.BuildConfig
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/** What the settings row shows. */
sealed interface UpdateState {
    /** The updater is off for this install ([why]); nothing is shown and nothing is requested. */
    data class Off(val why: UpdateEligibility) : UpdateState
    data object Idle : UpdateState
    data object Checking : UpdateState
    data object UpToDate : UpdateState
    /** A newer build. [deferred]: it was downloaded and verified, but a conversation started, so it waits for a new tap. */
    data class Ready(val manifest: UpdateManifest, val deferred: Boolean = false) : UpdateState
    /** Android's confirmation is waiting; it is shown when the app is in front and no conversation is running. */
    data class ConfirmPending(val manifest: UpdateManifest) : UpdateState
    /** Install was asked for but the rider has not yet allowed installs from Max. */
    data class NeedsPermission(val manifest: UpdateManifest) : UpdateState
    data class Downloading(val manifest: UpdateManifest, val bytes: Long) : UpdateState
    data class Installing(val manifest: UpdateManifest) : UpdateState
    data class Failed(val manifest: UpdateManifest?, val reason: UpdateFailure) : UpdateState
}

enum class UpdateFailure { TIMEOUT, OFFLINE, SIZE, HASH, UNREADABLE, PACKAGE, VERSION, SIGNER, INSTALL, CANCELLED }

/** Why Install is unavailable right now, or null. A conversation is never interrupted. */
fun installBlockedBy(conversationActive: Boolean): Boolean = conversationActive

/** Whether a check is due: never checked, or at least [interval] ago. */
fun checkIsDue(lastCheckMs: Long?, nowMs: Long, intervalMs: Long = CHECK_INTERVAL_MS): Boolean =
    lastCheckMs == null || nowMs - lastCheckMs >= intervalMs || nowMs < lastCheckMs

/**
 * Whether a check's answer may replace [state]. Never during a download or install, never over a waiting confirmation,
 * and never over a verified update that is kept for after the conversation.
 */
internal fun checkMayReplace(state: UpdateState): Boolean = when (state) {
    is UpdateState.Off, is UpdateState.Downloading, is UpdateState.Installing, is UpdateState.ConfirmPending -> false
    is UpdateState.Ready -> !state.deferred
    else -> true
}

const val CHECK_INTERVAL_MS = 6L * 60 * 60 * 1000

const val INSTALL_STATUS_TIMEOUT_MS = 2L * 60 * 1000
const val CONFIRMATION_TIMEOUT_MS = 10L * 60 * 1000

/** What the verified file should do at the moment of commit. */
internal fun commitOrDefer(conversationActive: Boolean): Boolean = !conversationActive

/** How the installer's report changes the state. Reports that arrive in a state not waiting for one change nothing. */
internal fun reduceInstallEvent(state: UpdateState, outcome: InstallOutcome, hasConfirmation: Boolean): UpdateState {
    val manifest = when (state) {
        is UpdateState.Installing -> state.manifest
        is UpdateState.ConfirmPending -> state.manifest
        is UpdateState.Downloading -> state.manifest
        else -> return state
    }
    return when (outcome) {
        InstallOutcome.SUCCESS -> UpdateState.UpToDate
        InstallOutcome.NEEDS_USER ->
            if (hasConfirmation) UpdateState.ConfirmPending(manifest) else UpdateState.Failed(manifest, UpdateFailure.INSTALL)
        InstallOutcome.CANCELLED -> UpdateState.Failed(manifest, UpdateFailure.CANCELLED)
        InstallOutcome.FAILED -> UpdateState.Failed(manifest, UpdateFailure.INSTALL)
    }
}

/** No final status in time: a retry is offered. */
internal fun reduceTimeout(state: UpdateState): UpdateState =
    if (state is UpdateState.Installing) UpdateState.Failed(state.manifest, UpdateFailure.TIMEOUT) else state

/** The pending confirmation is shown only when it is waiting and no conversation is running. */
internal fun mayShowConfirmation(state: UpdateState, conversationActive: Boolean): Boolean =
    state is UpdateState.ConfirmPending && !conversationActive

internal fun ApkProblem.toFailure(): UpdateFailure = when (this) {
    ApkProblem.SIZE -> UpdateFailure.SIZE
    ApkProblem.HASH -> UpdateFailure.HASH
    ApkProblem.UNREADABLE -> UpdateFailure.UNREADABLE
    ApkProblem.PACKAGE -> UpdateFailure.PACKAGE
    ApkProblem.VERSION -> UpdateFailure.VERSION
    ApkProblem.SIGNER -> UpdateFailure.SIGNER
}

/**
 * Finds, downloads, verifies and installs a newer signed APK from the relay. It is switched off for debug builds,
 * Play installs, and any build whose signing certificate is not the one the manifest names.
 */
class UpdateController(
    private val context: Context,
    private val scope: CoroutineScope,
    private val relayUrl: () -> String,
    private val conversationActive: () -> Boolean = { false },
    private val debugBuild: Boolean = BuildConfig.DEBUG,
    private val installedVersionCode: Long = BuildConfig.VERSION_CODE.toLong(),
    private val now: () -> Long = System::currentTimeMillis
) {
    private val appContext = context.applicationContext
    private val downloader by lazy { UpdateDownloader() }
    private val updatesDir get() = File(appContext.cacheDir, "updates")
    private var lastCheckMs: Long? = null
    private var busy = false
    private var pendingConfirmation: Intent? = null
    @Volatile private var currentSession: Int? = null
    private var verifiedApk: File? = null
    private var timeout: kotlinx.coroutines.Job? = null

    var state: UpdateState by mutableStateOf(initialState())
        private set

    /** True when a newer build is ready: the settings entry shows a small dot. */
    val hasUpdate: Boolean get() = state.let { it is UpdateState.Ready || it is UpdateState.NeedsPermission || it is UpdateState.ConfirmPending }

    /** The installed version's own signing certificates; read once, they cannot change under a running app. */
    private val ownSigners by lazy { installedSigners(appContext.packageManager, appContext.packageName) }

    private fun initialState(): UpdateState {
        val why = installEligibility(debugBuild, installerOf(appContext.packageManager, appContext.packageName))
        return if (why == UpdateEligibility.ELIGIBLE) UpdateState.Idle else UpdateState.Off(why)
    }

    val enabled: Boolean get() = state !is UpdateState.Off

    /** A check when none ran in the last six hours. */
    fun checkIfDue() {
        if (checkIsDue(lastCheckMs, now())) check()
    }

    /** Asks the relay for the newest build. Quiet: a relay that cannot be reached leaves the state as it was. */
    fun check(manual: Boolean = false) {
        if (!enabled || busy || !checkMayReplace(state)) return
        val url = relayUrl().trim()
        if (downloader.base(url) == null || io.github.henrycooper86.max.ui.relaySetupRequired(url)) return
        busy = true
        if (manual) state = UpdateState.Checking
        scope.launch {
            val result = runCatching { withContext(Dispatchers.IO) { downloader.fetchManifest(url) } }
            busy = false
            lastCheckMs = now()
            val current = state
            if (!checkMayReplace(current) && current !is UpdateState.Checking) return@launch
            result.onFailure {
                if (manual) state = UpdateState.Failed(null, UpdateFailure.OFFLINE)
                else if (current is UpdateState.Checking) state = UpdateState.Idle
            }.onSuccess { manifest -> state = stateFor(manifest) }
        }
    }

    private fun stateFor(manifest: UpdateManifest?): UpdateState = when {
        manifest == null || !isNewer(manifest, installedVersionCode) -> UpdateState.UpToDate
        manifestEligibility(ownSigners, manifest) != UpdateEligibility.ELIGIBLE ->
            UpdateState.Off(UpdateEligibility.SIGNER_MISMATCH)
        else -> UpdateState.Ready(manifest)
    }

    /** Downloads, verifies and installs the ready build. Does nothing during a conversation. */
    fun install(conversationActive: Boolean) {
        val manifest = when (val s = state) {
            is UpdateState.Ready -> s.manifest
            is UpdateState.NeedsPermission -> s.manifest
            is UpdateState.Failed -> s.manifest ?: return
            is UpdateState.ConfirmPending -> { showConfirmation(conversationActive); return }
            else -> return
        }
        if (installBlockedBy(conversationActive) || busy) return
        if (!appContext.packageManager.canRequestPackageInstalls()) {
            // First time: explain; the next tap opens the system page where the rider allows it.
            if (state is UpdateState.NeedsPermission) openUnknownSourcesSettings()
            else state = UpdateState.NeedsPermission(manifest)
            return
        }
        val url = relayUrl().trim()
        busy = true
        state = UpdateState.Downloading(manifest, 0)
        InstallEvents.listener = ::onInstallEvent
        scope.launch {
            val failure = withContext(Dispatchers.IO) { prepareAndCommit(url, manifest) }
            busy = false
            if (failure != null) state = UpdateState.Failed(manifest, failure)
        }
    }

    /** Fetches (unless a verified copy is kept), verifies, then commits unless a conversation has started. */
    private fun prepareAndCommit(url: String, manifest: UpdateManifest): UpdateFailure? {
        val kept = verifiedApk?.takeIf { it.isFile && it.name == manifest.file }
        val file = kept ?: try {
            downloader.download(url, manifest, updatesDir) { bytes -> state = UpdateState.Downloading(manifest, bytes) }
        } catch (e: java.io.IOException) {
            return UpdateFailure.OFFLINE
        }
        verifiedApk = null
        val digest = file.inputStream().use(::digestOf)
        val problem = verifyApk(manifest, digest, apkFacts(appContext.packageManager, file), appContext.packageName, ownSigners)
        if (problem != null) {
            file.delete()
            return problem.toFailure()
        }
        // Checked again here: a conversation may have started while the file was coming down. It is never interrupted.
        if (!commitOrDefer(conversationActive())) {
            verifiedApk = file
            state = UpdateState.Ready(manifest, deferred = true)
            return null
        }
        currentSession = null
        state = UpdateState.Installing(manifest)
        armTimeout(INSTALL_STATUS_TIMEOUT_MS)
        return try {
            ApkInstaller.install(appContext, file) { currentSession = it }
            null
        } catch (e: Exception) {
            timeout?.cancel()
            file.delete()
            UpdateFailure.INSTALL
        }
    }

    private fun armTimeout(ms: Long) {
        timeout?.cancel()
        timeout = scope.launch {
            kotlinx.coroutines.delay(ms)
            val next = reduceTimeout(state)
            if (next !== state) { state = next; UpdateDownloader.clearDirectory(updatesDir) }
        }
    }

    private fun onInstallEvent(sessionId: Int, outcome: InstallOutcome, message: String?, confirmation: Intent?) {
        if (!acceptsSession(currentSession, sessionId)) return
        val next = reduceInstallEvent(state, outcome, confirmation != null)
        if (next === state) return
        if (outcome == InstallOutcome.NEEDS_USER && next is UpdateState.ConfirmPending) {
            pendingConfirmation = confirmation
            timeout?.cancel()
        } else {
            timeout?.cancel()
            UpdateDownloader.clearDirectory(updatesDir)
        }
        state = next
    }

    /** Called by the foreground activity: shows Android's confirmation when one is waiting and no conversation is running. */
    fun showConfirmation(conversationActive: Boolean) {
        val manifest = (state as? UpdateState.ConfirmPending)?.manifest ?: return
        val intent = pendingConfirmation ?: return
        if (!mayShowConfirmation(state, conversationActive)) return
        pendingConfirmation = null
        state = UpdateState.Installing(manifest)
        armTimeout(CONFIRMATION_TIMEOUT_MS)
        runCatching { appContext.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }.onFailure {
            timeout?.cancel()
            state = UpdateState.Failed(manifest, UpdateFailure.INSTALL)
        }
    }

    private fun openUnknownSourcesSettings() {
        val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${appContext.packageName}"))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        runCatching { appContext.startActivity(intent) }
    }

    /** Frees what the controller holds when the view model goes away. */
    fun close() { if (InstallEvents.listener != null) InstallEvents.listener = null }
}
