package io.github.henrycooper86.max.actions

import android.Manifest
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.net.Uri
import android.provider.ContactsContract
import io.github.henrycooper86.max.agent.AgentEvent
import io.github.henrycooper86.max.agent.PcmPlayer
import io.github.henrycooper86.max.capture.CameraController
import android.content.pm.PackageManager
import androidx.core.content.ContextCompat
import io.github.henrycooper86.max.crash.CrashPhase
import io.github.henrycooper86.max.crash.incident
import io.github.henrycooper86.max.crash.phoneRegion
import io.github.henrycooper86.max.crash.relayDialNumber
import io.github.henrycooper86.max.music.MusicController
import io.github.henrycooper86.max.power.DeviceLoad
import io.github.henrycooper86.max.power.loadRefusal
import io.github.henrycooper86.max.power.startRecordingUnderLoad
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.getAndUpdate
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject

interface DeviceActivityHost {
    suspend fun requestPermission(permission: String): Boolean
    fun launch(intent: Intent): Boolean
}

class DeviceActions(
    private val context: Context,
    private val player: PcmPlayer,
    val music: MusicController,
    val camera: CameraController,
    private val speed: () -> Double?,
    /** Current heat / battery-saver load; commands the phone cannot afford are refused. */
    private val load: () -> DeviceLoad = { DeviceLoad() },
    /** Where the phone is (ISO 3166-1 alpha-2), for the relay's emergency numbers; null when unknown. */
    private val region: () -> String? = { phoneRegion(context) },
    /** The crash monitor's phase: from check-in to resolution the crash screen stays on top. */
    private val crashPhase: () -> CrashPhase = { CrashPhase.ARMED }
) {
    var host: DeviceActivityHost? = null
    private val mutex = Mutex()
    private val mutableGalleryRequest = MutableStateFlow(false)
    /** A spoken "open the gallery" waiting for the screen. It outlives the activity, so the
     *  screen takes it with [takeGalleryRequest] and a recreated activity does not reopen it. */
    val galleryRequest = mutableGalleryRequest.asStateFlow()
    /** What the screen did with the gallery request it took: the command's answer waits for it. */
    private var galleryAnswer: CompletableDeferred<Boolean>? = null
    /** Counts check-ins begun: a permission prompt a command still waits on is refused when it moves. */
    private val incidents = MutableStateFlow(0)

    /** True once per request: clears the waiting request and says whether there was one. */
    fun takeGalleryRequest(): Boolean = mutableGalleryRequest.getAndUpdate { false }

    /** The screen took the gallery request and [opened] it, or refused to (the crash screen is up). */
    fun galleryShown(opened: Boolean) { galleryAnswer?.complete(opened); galleryAnswer = null }

    /**
     * A check-in has begun: a command still waiting on a permission prompt hears it refused, so its
     * prompt does not stand over the crash screen and nothing the rider asks for next waits behind it.
     */
    fun incidentStarted() { incidents.value += 1 }

    /** The prompt's answer, or refused the moment a check-in begins while it is up. */
    private suspend fun askUnlessIncident(host: DeviceActivityHost, permission: String): Boolean {
        val before = incidents.value
        if (crashPhase().incident) return false
        return coroutineScope {
            val answer = async { host.requestPermission(permission) }
            val incident = async { incidents.first { it != before } }
            select {
                answer.onAwait { incident.cancel(); it }
                incident.onAwait { answer.cancel(); false }
            }
        }
    }

    suspend fun execute(command: AgentEvent.DeviceCommand, isCurrent: () -> Boolean, send: (String) -> Boolean): DeviceResult {
        // Refused as sent before anything is unlocked, asked for or switched: the relay counts
        // silence as a failure after 8 s, and no state of this phone can make such a command work.
        unsupportedDeviceCommandReason(command.action, command.args)?.let { return DeviceResult.unsupported(it) }
        // During a crash incident: what would cover the crash screen or sound over it is refused,
        // locked phone or not. A command still waiting on a prompt hears it refused first.
        if (crashPhase().incident) incidentStarted()
        if (refusedForIncident(command)) return DeviceResult.denied(CRASH_INCIDENT)
        // Music stop must not queue behind a song that is still preparing or
        // a camera/contact operation waiting for a result.
        if (command.action == "music.control") {
            if (host == null || (context.getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager).isKeyguardLocked)
                return DeviceResult.failed("device.locked")
            if (!isCurrent()) return DeviceResult.failed("action.cancelled")
            loadRefusal(command.action, command.args, load())?.let { return it }
            return music.execute(command.args["control"] as String, command.args["app"] as? String)
        }
        return mutex.withLock {
            // A check-in may have begun while this command waited its turn.
            if (refusedForIncident(command)) return@withLock DeviceResult.denied(CRASH_INCIDENT)
            val host = host ?: return@withLock DeviceResult.failed("device.locked")
            if (!isCurrent()) return@withLock DeviceResult.failed("action.cancelled")
            if ((context.getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager).isKeyguardLocked) return@withLock DeviceResult.failed("device.locked")
            loadRefusal(command.action, command.args, load())?.let { return@withLock it }
            val args = command.args
            // During a crash incident nothing is asked for: a permission not held is refused (see incidentHandling).
            // Read again after every wait, as a check-in may have begun during it.
            fun incident() = incidentHandling(command.action, args, crashPhase()) == IncidentHandling.CARRY_OUT
            fun smsRefusal(speed: Double?): DeviceResult? = if (incident()) incidentSmsSpeedRefusal(speed) else smsSpeedRefusal(speed)
            suspend fun permission(name: String): Boolean =
                if (incident()) granted(name) && isCurrent() && this.host === host
                else askUnlessIncident(host, name) && isCurrent() && this.host === host
            try {
                when (command.action) {
                    "volume.set" -> { player.level = nextVoiceGain(player.level, args["direction"] as String); DeviceResult.OK }
                    "torch.set" -> {
                        if (!permission(Manifest.permission.CAMERA)) return@withLock DeviceResult.denied("permission.camera")
                        camera.setTorch(args["on"] as Boolean)?.let { enabled ->
                            return@withLock if (enabled) DeviceResult.OK else DeviceResult.failed("torch.unavailable")
                        }
                        val manager = context.getSystemService(Context.CAMERA_SERVICE) as CameraManager
                        val id = manager.cameraIdList.firstOrNull { manager.getCameraCharacteristics(it).get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true }
                            ?: return@withLock DeviceResult.unsupported("torch.unavailable")
                        manager.setTorchMode(id, args["on"] as Boolean)
                        DeviceResult.OK
                    }
                    "call.dial", "sms.compose" -> {
                        if (command.action == "sms.compose") smsRefusal(speed())?.let { return@withLock it }
                        // An empty number must not shadow a real contact name.
                        val requested = (args["number"] as? String)?.takeIf { it.isNotBlank() }
                        val raw = requested ?: args["name"] as String
                        val number = if (isDialableNumber(raw)) raw else {
                            if (!permission(Manifest.permission.READ_CONTACTS)) {
                                // After a crash the rider still gets the dialer (or the composer) to pick the
                                // contact there: opening it needs no permission, a prompt would hide the alarm.
                                if (incident() && isCurrent() && this.host === host) host.launch(unaddressed(command.action, args))
                                return@withLock DeviceResult.denied("permission.contacts")
                            }
                            withContext(Dispatchers.IO) { resolveContact(raw) } ?: return@withLock DeviceResult.failed("contact.notFound")
                        }
                        if (!isCurrent() || this.host !== host) return@withLock DeviceResult.failed("action.cancelled")
                        if (command.action == "sms.compose") smsRefusal(speed())?.let { return@withLock it }
                        // The relay's 110/120/122 are China's; elsewhere the phone's region decides the number.
                        val intent = if (command.action == "call.dial") Intent(Intent.ACTION_DIAL, Uri.fromParts("tel",
                            if (requested != null) relayDialNumber(number, region()) else number, null))
                        else Intent(Intent.ACTION_SENDTO, Uri.fromParts("smsto", number, null)).putExtra("sms_body", args["body"] as String)
                        if (host.launch(intent)) DeviceResult.OK else DeviceResult.failed(if (command.action == "call.dial") "dial.unavailable" else "sms.unavailable")
                    }
                    "camera.photo", "camera.record" -> {
                        if (!permission(Manifest.permission.CAMERA)) return@withLock DeviceResult.denied("permission.camera")
                        when {
                            command.action == "camera.photo" -> camera.takePhoto()
                            args["start"] == true -> startRecordingUnderLoad(load, camera::startRecording, camera::stopRecording)
                            else -> camera.stopRecording()
                        }
                    }
                    "gallery.open" -> {
                        // Answered with what the screen did: it refuses while the crash screen is up.
                        val answer = CompletableDeferred<Boolean>().also { galleryAnswer = it }
                        mutableGalleryRequest.value = true
                        // Withdrawn however this ends: a request abandoned at the check-in must not open the gallery afterwards.
                        val opened = try { withTimeoutOrNull(GALLERY_ANSWER_MS) { answer.await() } == true }
                            finally { if (galleryAnswer === answer) { galleryAnswer = null; mutableGalleryRequest.value = false } }
                        when {
                            opened -> DeviceResult.OK
                            crashPhase().incident -> DeviceResult.denied(CRASH_INCIDENT)
                            else -> DeviceResult.failed("device.locked")
                        }
                    }
                    "gallery.describe" -> {
                        val frames = camera.store.frames(args["kind"] as? String ?: "latest") ?: return@withLock DeviceResult.failed("gallery.empty")
                        if (frames.isEmpty()) return@withLock DeviceResult.failed("gallery.unreadable")
                        frames.forEachIndexed { index, image ->
                            if (!isCurrent()) return@withLock DeviceResult.failed("action.cancelled")
                            val payload = buildVisionFrame(command.commandId, index, frames.size, image, args["question"] as? String)
                            if (!send(payload)) return@withLock DeviceResult.failed("gallery.uploadFailed")
                        }
                        DeviceResult.OK
                    }
                    else -> DeviceResult.unsupported("handler.missing")
                }
            } catch (error: CancellationException) { throw error }
            catch (_: SecurityException) { DeviceResult.denied("permission.device") }
            catch (_: Exception) { DeviceResult.failed("device.unavailable") }
        }
    }

    private fun refusedForIncident(command: AgentEvent.DeviceCommand) =
        incidentHandling(command.action, command.args, crashPhase()) == IncidentHandling.REFUSE

    private fun granted(permission: String) =
        ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED

    /** The dialer or message composer with no one filled in. */
    private fun unaddressed(action: String, args: Map<String, Any?>): Intent =
        if (action == "call.dial") Intent(Intent.ACTION_DIAL)
        else Intent(Intent.ACTION_SENDTO, Uri.fromParts("smsto", "", null)).putExtra("sms_body", args["body"] as String)

    private fun resolveContact(name: String): String? {
        val uri = Uri.withAppendedPath(ContactsContract.CommonDataKinds.Phone.CONTENT_FILTER_URI, Uri.encode(name))
        return context.contentResolver.query(uri,
            arrayOf(ContactsContract.CommonDataKinds.Phone.NUMBER, ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME), null, null, null)?.use { cursor ->
            val numbers = mutableSetOf<String>()
            while (cursor.moveToNext()) {
                if (cursor.getString(1).equals(name.trim(), ignoreCase = true)) numbers += cursor.getString(0)
            }
            // Never pick an arbitrary number when a contact has several matches.
            numbers.singleOrNull()
        }
    }
}

/** How long a gallery request waits for the screen to take it; the relay gives up on an answer after 8 s. */
internal const val GALLERY_ANSWER_MS = 3_000L

fun isDialableNumber(value: String): Boolean = value.isNotBlank() && value.any { it.isDigit() } &&
    value.all { it.isDigit() || it in "+- ()" }

fun buildVisionFrame(commandId: String, index: Int, total: Int, image: String, question: String?): String = JSONObject().apply {
    put("type", "vision.frames"); put("commandId", commandId); put("reason", "gallery")
    put("index", index); put("total", total); put("image", image)
    if (!question.isNullOrBlank()) put("question", question)
}.toString()
