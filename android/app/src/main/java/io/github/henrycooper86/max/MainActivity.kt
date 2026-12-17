package io.github.henrycooper86.max

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.content.Intent
import android.content.res.Configuration
import android.view.Surface
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import io.github.henrycooper86.max.ui.AgentScreen
import io.github.henrycooper86.max.ui.MainViewModel
import io.github.henrycooper86.max.ui.theme.MaxHelmetTheme
import io.github.henrycooper86.max.actions.DeviceActivityHost
import io.github.henrycooper86.max.ui.crashCoversScreen
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

private const val UPDATE_POLL_MS = 30L * 60 * 1000

class MainActivity : ComponentActivity(), DeviceActivityHost {

    private val viewModel: MainViewModel by viewModels()
    private var musicSelectionTicket: Int? = null
    private val musicPicker = registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        val ticket = musicSelectionTicket
        musicSelectionTicket = null
        if (ticket != null) {
            uris.forEach { uri -> runCatching { contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION) } }
            viewModel.music.completeSelection(ticket, uris)
        }
    }
    private var actionPermission: CompletableDeferred<Boolean>? = null
    private val actionPermissionLauncher = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { grants ->
        viewModel.refreshPhoneLocation()
        actionPermission?.complete(grants.isNotEmpty() && grants.values.all { it }); actionPermission = null
    }

    private val permissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { grants ->
            // Mic is required; location, Bluetooth, and notifications are
            // best-effort (without coordinates there is no
            // weather, and audio falls back to the phone mic/speaker).
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                viewModel.toggleHandsFree()
            }
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Riders glance at the HUD; keep it visible while the app is open.
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        // A prompt a command still waits on when the crash screen comes up is answered as refused:
        // the command ends, and what the rider asks for next does not wait behind it.
        lifecycleScope.launch {
            viewModel.crash.ui.collect { if (crashCoversScreen(it.phase)) { actionPermission?.complete(false); actionPermission = null } }
        }

        setContent {
            MaxHelmetTheme {
                AgentScreen(
                    viewModel = viewModel,
                    onToggleHandsFree = ::toggleHandsFreeWithPermissions,
                    onExportTranscript = { viewModel.exportTranscript(this) }
                )
            }
        }
    }

    override fun onStart() {
        super.onStart()
        viewModel.syncLanguage()
        viewModel.deviceActions.host = this
        viewModel.camera.attach(this, window.decorView.display?.rotation ?: Surface.ROTATION_0)
        viewModel.videoCamera.attach(this, window.decorView.display?.rotation ?: Surface.ROTATION_0)
        viewModel.music.launchPicker = { ticket ->
            musicSelectionTicket = ticket
            musicPicker.launch(arrayOf("audio/*"))
        }
        viewModel.music.setAppForeground(true)
        viewModel.refreshPhoneLocation()
        // On start, and then at most every six hours while this screen stays in the foreground.
        updateChecks?.cancel()
        updateChecks = lifecycleScope.launch {
            while (true) {
                viewModel.updates.checkIfDue()
                kotlinx.coroutines.delay(UPDATE_POLL_MS)
            }
        }
    }

    private var updateChecks: kotlinx.coroutines.Job? = null
    private var confirmationWatch: kotlinx.coroutines.Job? = null

    override fun onResume() {
        super.onResume()
        // Android's install confirmation waits for the front screen and for hands-free to be off, never mid-conversation.
        confirmationWatch?.cancel()
        confirmationWatch = lifecycleScope.launch {
            // Both a change of hands-free and a confirmation that turns up while this screen is already in front count.
            kotlinx.coroutines.flow.combine(
                viewModel.sessionState.map { it.handsFree }.distinctUntilChanged(),
                androidx.compose.runtime.snapshotFlow { viewModel.updates.state }
            ) { handsFree, _ -> handsFree }.collect { handsFree ->
                viewModel.updates.showConfirmation(conversationActive = handsFree)
            }
        }
    }

    override fun onPause() {
        confirmationWatch?.cancel()
        super.onPause()
    }

    override fun onStop() {
        updateChecks?.cancel()
        viewModel.helmetDiscovery.stop()
        if (viewModel.deviceActions.host === this) viewModel.deviceActions.host = null
        // The camera does not run behind the user's back: the video ends, here and on the relay.
        viewModel.stopVideo()
        viewModel.videoCamera.detach(this)
        viewModel.camera.detach(this)
        viewModel.music.launchPicker = null
        viewModel.music.setAppForeground(false)
        actionPermission?.complete(false); actionPermission = null
        super.onStop()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        viewModel.syncLanguage()
        window.decorView.post {
            viewModel.camera.updateRotation(window.decorView.display?.rotation ?: Surface.ROTATION_0)
            viewModel.videoCamera.updateRotation(window.decorView.display?.rotation ?: Surface.ROTATION_0)
        }
    }

    override suspend fun requestPermission(permission: String): Boolean {
        if (ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED) return true
        // The system's permission prompt would cover the crash screen: not asked while it is up.
        if (viewModel.crashCoversUi) return false
        if (actionPermission != null) return false
        val pending = CompletableDeferred<Boolean>()
        actionPermission = pending
        actionPermissionLauncher.launch(if (permission == Manifest.permission.ACCESS_FINE_LOCATION) arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION) else arrayOf(permission))
        return try { pending.await() } finally { if (actionPermission === pending) actionPermission = null }
    }

    /** Another app opened for a device command; during a crash incident [io.github.henrycooper86.max.actions.DeviceActions] lets only a call or a message through. */
    override fun launch(intent: Intent): Boolean = runCatching { startActivity(intent); true }.getOrDefault(false)

    private fun toggleHandsFreeWithPermissions() {
        // Stopping never needs permissions.
        if (viewModel.sessionState.value.handsFree) {
            viewModel.toggleHandsFree()
            return
        }

        val wanted = buildList {
            add(Manifest.permission.RECORD_AUDIO)
            add(Manifest.permission.ACCESS_FINE_LOCATION)
            add(Manifest.permission.ACCESS_COARSE_LOCATION)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                add(Manifest.permission.BLUETOOTH_CONNECT)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                add(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
        val missing = wanted.filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }

        if (missing.isEmpty()) {
            viewModel.toggleHandsFree()
        } else {
            permissionLauncher.launch(missing.toTypedArray())
        }
    }
}
