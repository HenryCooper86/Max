package io.github.henrycooper86.max.agent


import io.github.henrycooper86.max.ui.tr
import io.github.henrycooper86.max.ui.Str
import io.github.henrycooper86.max.ui.AssistantBranding

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.LocationManager
import android.media.AudioManager
import android.os.Build
import android.speech.tts.TextToSpeech
import io.github.henrycooper86.max.ui.Localization
import android.util.Log
import io.github.henrycooper86.max.BuildConfig
import io.github.henrycooper86.max.actions.DeviceActions
import io.github.henrycooper86.max.actions.ACTION_CANCELLED
import io.github.henrycooper86.max.actions.CRASH_INCIDENT
import io.github.henrycooper86.max.actions.DeviceResult
import io.github.henrycooper86.max.actions.IncidentHandling
import io.github.henrycooper86.max.actions.incidentHandling
import io.github.henrycooper86.max.capture.CameraController
import io.github.henrycooper86.max.capture.CaptureStore
import io.github.henrycooper86.max.capture.encodeVideoBitmap
import android.graphics.Bitmap
import kotlinx.coroutines.isActive
import io.github.henrycooper86.max.music.MusicController
import io.github.henrycooper86.max.navigation.LocationManagerSource
import io.github.henrycooper86.max.navigation.NavGuidanceState
import io.github.henrycooper86.max.navigation.NavSpeaker
import io.github.henrycooper86.max.navigation.NavigationController
import io.github.henrycooper86.max.navigation.RelayNavigationSearch
import io.github.henrycooper86.max.power.DeviceLoad
import io.github.henrycooper86.max.power.DeviceLoadGuard
import io.github.henrycooper86.max.power.LoadNotice
import io.github.henrycooper86.max.power.loadNoticeText
import io.github.henrycooper86.max.service.VoiceAgentService
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.TimeUnit

/**
 * Owns one hands-free voice session end to end: relay WebSocket, mic streaming,
 * voice playback, Bluetooth routing, TTS fallback, and the HUD state. This is
 * the Android counterpart of the useHelmetAgent hook in src/main.tsx.
 */
class AgentSession(
    private val context: Context,
    private val scope: CoroutineScope,
    /** Debug-only PCM capture factory for native synthetic integration tests. */
    captureFactory: (((ByteArray) -> Unit, (Float) -> Unit, () -> Unit) -> PcmCapture)? = null,
    /**
     * Debug tests only: with a capture injected, crash handling is off (the synthetic pipeline must
     * not arm the monitor or answer crash events). True keeps it on, so a test with an injected
     * capture can drive the crash controller from the session. Without an injected capture it is on.
     */
    crashWithInjectedCapture: Boolean = false,
    /** Where navigation runs its own work (tests pass the main thread, whose clock they control). */
    navDispatcher: CoroutineDispatcher = Dispatchers.Default
) : NavSpeaker {

    data class State(
        val handsFree: Boolean = false,
        val connection: ConnectionState = ConnectionState.OFFLINE,
        /** The session's audio goes over WebRTC (docs/webrtc.md), not the WebSocket. */
        val overWebRtc: Boolean = false,
        val statusText: String = tr(Str.CONN_OFFLINE),
        val provider: String = "",
        val isLive: Boolean = false,
        /** Provider capabilities advertised by session.started (mirror of
         *  ProviderCapabilities in shared/agent.ts). Defaults match the web's
         *  DEFAULT_CAPABILITIES (all off) until the relay reports the real set. */
        val capabilities: ProviderCapabilities = ProviderCapabilities(),
        val turnState: TurnState = TurnState.IDLE,
        /**
         * Mic muted mid-session: the relay stays open and Max can keep speaking,
         * but rider audio frames are withheld (ChatGPT-style mute).
         */
        val micMuted: Boolean = false,
        val voiceGender: VoiceGender = VoiceGender.FEMALE,
        /** The listener's explicit pick; null follows the owner's default. */
        val voicePersonality: VoicePersonality? = null,
        /** Chosen voice backend id (relay /health voice.providers); null = relay default. */
        val voiceProvider: String? = null,
        val voiceLevel: Float = 0f,
        val latencyMs: Int = 0,
        val transcript: List<TranscriptItem> = emptyList(),
        val weather: Weather? = null,
        val rideContext: RideContext = RideContext(),
        val hasRideContext: Boolean = false,
        val sessionMemory: SessionMemory = SessionMemory(),
        val telemetry: Telemetry? = null,
        val bluetoothRouted: Boolean = false,
        val speedKmh: Double? = null,
        /** Capture and assistant audio are paused because another app (a phone call) has the audio. */
        val audioPaused: Boolean = false,
        /** The microphone stopped working; voice is off and retried, crash detection stays on. */
        val voiceCaptureDown: Boolean = false,
        /** The transient tool line from tool.activity; null when no tool is running. */
        val toolStatus: ToolStatus? = null,
        /** Heat or battery saver has switched off the map and other extras (the voice session stays). */
        val extrasShed: Boolean = false,
        /** The active ADAS hazard alert, shown as a banner until it auto-clears. */
        val hazardAlert: AgentEvent.HazardAlert? = null,
        /** NavigationController's published turn-by-turn state, rendered as the
         *  guidance card. Null whenever no navigation session is running —
         *  including at arrival, which publishes null rather than a terminal
         *  "arrived" guidance value (see NavGuidanceState's doc). */
        val navGuidance: NavGuidanceState? = null,
        /** Guided demo ride: the mock provider auto-tours the scenario catalog. */
        val guidedDemo: Boolean = false,
        /** The relay refused the credential in use — HTTP 401 on the upgrade, close code 1008
         * once connected, or 401/403 on a crash post — so a login (or token) is required. The UI
         * opens the account settings when this is set. */
        val signIn: SignInRequest? = null,
        /** Why the last request to start hands-free was refused, shown on the idle screen in the
         *  current language until hands-free starts or the cause goes away; null when none was. */
        val startRefusal: Str? = null,
        /** Transcript ids above this floor belong to the CURRENT relay session
         *  and may be flagged via turn.feedback (the relay matches inside its
         *  live session transcript, so a restored/previous-session turn could
         *  tag the wrong turn). MAX_VALUE = nothing flaggable (offline). */
        val feedbackFloorId: Int = Int.MAX_VALUE,
        /** The camera is on and the assistant is being sent what it shows (live video). */
        val videoActive: Boolean = false,
        /** The assistant's agent the conversation is with (agent.changed); null until the relay
         *  names one, so null while it is with the one every conversation starts with. */
        val activeAgent: String? = null,
        /** Said once a hands-free session when the relay speaks a newer protocol than this app
         *  (docs/protocol.md, Versions), and kept for diagnostics. */
        val protocolWarning: String? = null
    ) {
        /** A sign-in is asked for (see [signIn]). */
        val authRequired: Boolean get() = signIn != null
        /** 态势摘要 fusion: ride hazard + weather risk (fusedHazard in src/main.tsx). */
        val fusedHazard: HazardLevel
            get() = combineHazardLevels(rideContext.hazardLevel, weather?.riskLevel ?: HazardLevel.NORMAL)

        /** Whether the flag control should show for a transcript item at all
         *  (mirrors canFlagTurn in useHelmetAgent.ts). The connection check
         *  covers every disconnect path without each one resetting the floor. */
        fun canFlagTurn(item: TranscriptItem): Boolean {
            val live = connection == ConnectionState.RELAY ||
                connection == ConnectionState.PROVIDER ||
                connection == ConnectionState.READY
            return live && item.final && item.turnId != null && item.feedback == null && item.id > feedbackFloorId
        }
    }

    companion object {
        private const val TAG = "AgentSession"

        /** Mirrors MAX_RECONNECT_ATTEMPTS in src/main.tsx. */
        const val MAX_RECONNECT_ATTEMPTS = 6

        /** Mirrors IDLE_CLOSE_CODE in shared/agent.ts: the relay closed this idle
         * session to free its upstream slot; auto-reconnecting would defeat it. */
        const val IDLE_CLOSE_CODE = 4001
        const val ONE_SHOT_FIX_MS = 8_000L
        /** What the weather of a text chat needs to know: roughly where the rider is, and lately. */
        const val WEATHER_FIX_AGE_MS = 600_000L
        const val WEATHER_FIX_ACCURACY_M = 25_000f

        /** Mirrors USAGE_LIMIT_CLOSE_CODE in shared/agent.ts: the account's voice minutes are
         * spent, and every reconnect would be refused the same way. */
        const val USAGE_LIMIT_CLOSE_CODE = 4003

        /** Mirrors UNAUTHORIZED_CLOSE_CODE in shared/agent.ts: the relay refused the
         * credentials (signed out, expired, revoked or deleted). */
        const val UNAUTHORIZED_CLOSE_CODE = 1008

        /** Same prefs file the HUD settings use (MainViewModel.PREFS). */
        private const val PREFS = "max_helmet"
        private const val LEGACY_KEY_TRANSCRIPT_LOG = "transcript_log"
        private const val KEY_TRANSCRIPT_PREFIX = "transcript_log_v2_"

        /** Keep the stored conversation bounded (TRANSCRIPT_CAP in src/lib/persistence.ts). */
        private const val TRANSCRIPT_CAP = 200
        private const val VIDEO_TICK_MS = 250L
        private const val MAX_MIC_QUEUE_BYTES = 256L * 1024L

        /** Video yields to speech: a frame waits out a queue already half the microphone's limit,
         * so a slow uplink drops pictures, not what the rider says. */
        internal fun videoFitsQueue(queuedBytes: Long): Boolean = queuedBytes <= MAX_MIC_QUEUE_BYTES / 2

        /** Whether a live-video payload goes out now: a picture only when it [videoFitsQueue]; the
         * word that video has stopped is small and must arrive, so it always goes. */
        internal fun videoPayloadGoes(payload: String, queuedBytes: Long): Boolean =
            payload == VIDEO_STOP_EVENT || videoFitsQueue(queuedBytes)
    }

    private val syntheticCapture = BuildConfig.DEBUG && captureFactory != null
    /** The session arms the crash monitor and passes it what the relay says (see the constructor's switch). */
    private val crashHearsSession = !syntheticCapture || (BuildConfig.DEBUG && crashWithInjectedCapture)
    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    private var httpClient: OkHttpClient = buildHttpClient(allowSelfSigned = false)

    private var allowSelfSigned = false
    /** Connect over WebRTC when the relay offers it (the voice connection setting). */
    @Volatile private var preferWebRtc = false
    /**
     * When WebRTC was last found unusable on this relay, on the elapsed-realtime clock, and whether the relay said it
     * has WebRTC off. The WebSocket serves in its place; a connection [WEBRTC_RETRY_AFTER_MS] or more later tries
     * WebRTC again, unless the relay has it off. It outlives a stop, so tapping the Visor again soon after does not
     * wait out WebRTC's connect timeout on a network that lets no UDP through; another relay, or a new launch, starts
     * afresh.
     */
    private class WebRtcUnavailable(val at: Long, val relayHasItOff: Boolean)
    @Volatile private var webRtcUnavailable: WebRtcUnavailable? = null

    /** Whether the next connection asks for WebRTC. */
    internal fun wantsWebRtc(): Boolean {
        if (!preferWebRtc) return false
        val unavailable = webRtcUnavailable ?: return true
        return !unavailable.relayHasItOff &&
            android.os.SystemClock.elapsedRealtime() - unavailable.at >= WEBRTC_RETRY_AFTER_MS
    }

    // @Volatile: read from the mic capture thread (onFrame), written on OkHttp
    // listener threads and coroutine dispatchers.
    @Volatile
    private var webSocket: WebSocket? = null

    /** The socket already routed through handleSocketClosed, so a server-initiated
     * close that fires both onClosing (when we complete the handshake) and a later
     * onClosed for the same socket is processed exactly once. */
    private var closedSocket: WebSocket? = null

    /** The socket connect() created last, or null once stop() or a restart retired it. Unlike
     * [webSocket] it stays set while the session is merely between sockets after a drop, so a retired
     * socket's late terminal callback is told apart from the current one even while no socket is current. */
    private var latestSocket: WebSocket? = null

    /** True only after session.started confirms the upstream provider is ready.
     * The relay transport opening alone is not provider readiness. */
    @Volatile
    private var socketOpen = false

    /** The relay of the last start(): its address and the credential sent with every socket and crash post. */
    @Volatile private var relay = RelayEndpoint("", "")
    private var testerId: String = ""
    private var testingCampaignId: String = "release-readiness"
    private var testingTestCaseId: String = "baseline-live-session"
    private var testingRunId: String = ""
    private var testingAssignmentId: String = ""
    @Volatile
    private var reconnectJob: Job? = null
    /** The 150 ms deferred reconnect of a settings-change restart, so stop()
     * can cancel it — otherwise it would resurrect the session (and clobber
     * intentionalClose) after the rider ended hands-free inside that window. */
    private var restartJob: Job? = null
    /** The relay's id for the conversation (session.started.resume), sent back as session.start.resume
     *  on a reconnect inside this hands-free session so the conversation carries on instead of
     *  greeting again (docs/protocol.md, Resuming). Cleared when the session ends: the next one is
     *  a new conversation. Read and written on OkHttp threads and the main thread. */
    @Volatile
    private var resumeId: String? = null
    /** The newer-relay warning has been shown for this hands-free session. */
    @Volatile
    private var protocolWarned = false
    /** Pure generation gate for async location/microphone startup. */
    private val lifecycle = SessionLifecycle()
    /** Bumped on each hazard alert so a stale auto-clear can't dismiss a newer one. */
    private var hazardAlertGeneration = 0

    @Volatile
    private var intentionalClose = false

    @Volatile
    private var transmitting = false

    /** Plain mirror of `state.micMuted`, read off the audio thread alongside
     * `transmitting` so the mic callback never touches the StateFlow. */
    @Volatile
    private var micMuted = false

    private var transcriptTurn = 0
    private var transcriptOwnerId: String? = null
    @Volatile private var location: Pair<Double, Double>? = null
    @Volatile private var lastLocationFixAt = Long.MIN_VALUE / 2
    private val sessionLocation = LocationManagerSource(context)
    /** The phone's own speed, fed by [sessionLocation]; see RideSpeed for the precedence. */
    private val rideSpeed = RideSpeed(android.os.SystemClock::elapsedRealtime)
    private var speedExpiryJob: Job? = null
    private var lastLocationSentAt = Long.MIN_VALUE / 2
    /** Relay-issued speech deliveries already handed to device TTS. */
    private val spokenDeliveryIds = linkedSetOf<String>()

    private val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /** (count, last id) of the final turns last written, so partial updates skip the disk. */
    /** The turns on disk: what [persistTranscript] compares with. */
    private var persistedTranscript: List<TranscriptItem>? = null

    private val player = PcmPlayer()
    private val warningPlayer = PcmPlayer(verifyWarningRender = BuildConfig.DEBUG)
    private val warningAudio = SafetyWarningAudio(
        load = { SafetyWarningCatalog.load { path -> context.assets.open("adas/$path").use { it.readBytes() } } },
        sink = object : SafetyWarningSink {
            override fun prepare() = warningPlayer.prepare()
            override fun warmUp() = warningPlayer.warmUp()
            override fun play(pcm: ByteArray) = warningPlayer.play(pcm)
            override fun stop() = warningPlayer.stopPlayback()
            override fun release() = warningPlayer.release()
            override fun diagnostics() = warningPlayer.warningOutputState()
        }
    )

    fun syntheticWarningDiagnostics(): SafetyWarningDiagnostics {
        check(BuildConfig.DEBUG && syntheticCapture)
        return warningAudio.diagnostics()
    }

    /** Opt-in observations for synthetic diagnostics; no payload text or credentials. */
    var syntheticPipelineObserver: ((String, Int) -> Unit)? = null
        set(value) {
            check(BuildConfig.DEBUG && syntheticCapture)
            field = value
            player.syntheticPipelineObserver = value
            warningPlayer.syntheticPipelineObserver = value?.let { observer ->
                { stage, amount -> observer("warning.$stage", amount) }
            }
        }

    private fun observePipeline(stage: String, value: Int = 0) {
        if (syntheticCapture) syntheticPipelineObserver?.invoke(stage, value)
    }

    private fun pipelineEventName(event: AgentEvent): String = when (event) {
        is AgentEvent.Status -> when (event.detail) {
            "豆包语音识别完成" -> "asr-complete"
            "已收到豆包语音音频" -> "first-pcm-status"
            "豆包回复已完成" -> "provider-complete"
            else -> "Status:${event.state}"
        }
        is AgentEvent.Transcript -> "Transcript:${event.speaker.wire}:${event.final}"
        else -> event.javaClass.simpleName
    }
    private val deviceScope = CoroutineScope(scope.coroutineContext + Dispatchers.Main.immediate)
    private var stopAfterIncident = false
    private val crashRelay = CrashRelayClient()
    /** Tests only: the relay's socket, crash POSTs and the crash location, kept in memory on the test's clock. */
    @androidx.annotation.VisibleForTesting internal var socketFactoryForTest: WebSocket.Factory? = null
    @androidx.annotation.VisibleForTesting internal var crashPostForTest: ((io.github.henrycooper86.max.crash.CrashPost, String, io.github.henrycooper86.max.crash.CrashRoute,
        (io.github.henrycooper86.max.crash.CrashPostResult) -> Unit) -> Unit)? = null
    @androidx.annotation.VisibleForTesting internal var crashLocateForTest: (suspend () -> Pair<Double, Double>?)? = null
    /** Tests only: the phone's voice, with the session's own utterance callbacks. */
    @androidx.annotation.VisibleForTesting internal fun useVoiceForTest(engine: TextToSpeech) {
        tts = engine; ttsReady = true
        engine.setOnUtteranceProgressListener(utteranceListener)
    }
    val crash by lazy {
        io.github.henrycooper86.max.crash.CrashRuntime(context, deviceScope,
            speed = rideSpeed::forCrash,
            gateSpeed = rideSpeed::forCrashGate,
            locate = { crashLocateForTest.let { standIn -> if (standIn != null) standIn() else resolveCrashLocation() } },
            speak = ::speakCrashLine,
            // The relay takes crash events on the socket only after session.started; otherwise
            // (hands-free ended, or closed with 4001/4003) they go to its HTTP endpoints.
            // Only to the relay and credential the event is bound to: a socket opened elsewhere never carries it.
            send = { text, pair -> socketOpen && relay.crashRoute == pair && webSocket?.send(text) == true },
            post = { kind, json, pair, done ->
                crashPostForTest?.invoke(kind, json, pair, done) ?: crashRelay.post(RelayEndpoint(pair.url, pair.token), allowSelfSigned, kind, json, done)
            },
            route = { credential().crashRoute },
            resolved = {
                sayLinesHeldForTheIncident()
                if (stopAfterIncident || !state.value.handsFree) { stopAfterIncident = false; stop(force = true) }
            },
            // The voice service stayed up for a cancel still on its way; with that settled it can go.
            released = { if (!state.value.handsFree) VoiceAgentService.stop(context) },
            // A crash post's credential was refused while it is still the one the app presents (not after
            // a sign-out or a change of relay): the rider is asked to sign in again, once the incident is over.
            // A crash post never ended a hands-free session, so the sign-in does not start one; a request
            // still waiting for the same credential (one that did end hands-free) is kept as it is.
            refused = { pair -> _state.update { if (it.signIn?.refused == pair) it else it.copy(signIn = SignInRequest(pair, endedHandsFree = false)) } },
            // The relay took the credential a held-back sign-in request was for: nothing is left to ask.
            accepted = { pair -> _state.update { if (it.signIn?.refused == pair) it.copy(signIn = null) else it } },
            checkIn = ::incidentStarted,
            hush = ::hushCrashLines,
            offHook = ::phoneOffHook)
    }
    // ---- text chat ---------------------------------------------------------

    /**
     * The silent text chat (no microphone, audio, service or crash monitoring), which keeps its own socket
     * and writes into this session's transcript. Voice and text never hold a socket together: [start] ends it.
     */
    val textChat: TextChatSession =
        TextChatSession(scope, object : TextChatSession.Host {
            override fun pushTranscript(speaker: Speaker, text: String, final: Boolean, turnId: String, deliveryId: String) =
                this@AgentSession.pushTranscript(speaker, text, final, turnId, deliveryId)
            override fun finishTurn(turnId: String) = finishPartialTurns(turnId)
            override fun voiceActive() = _state.value.handsFree || lifecycle.current() != null
            override fun typingLocked() = crash.controller.active || (currentSpeedKmh() ?: 0.0) >= io.github.henrycooper86.max.actions.WALKING_PACE_KMH
            override fun memory() = _state.value.sessionMemory
            override fun voiceProvider() = _state.value.voiceProvider
            override fun lastFix() = lastKnownFix(WEATHER_FIX_AGE_MS, WEATHER_FIX_ACCURACY_M)
            override fun requestFix(onFix: (Pair<Double, Double>?) -> Unit) = oneShotFix(onFix)
            override fun credentialRefused(route: io.github.henrycooper86.max.crash.CrashRoute) {
                deviceScope.launch {
                    crash.controller.refusedBy(route)
                    val signIn = if (crash.controller.asksForSignIn(route)) SignInRequest(route, endedHandsFree = false) else null
                    _state.update { it.copy(signIn = signIn) }
                }
            }
            override fun deviceCommand(event: AgentEvent.DeviceCommand, isCurrent: () -> Boolean, send: (String) -> Boolean) =
                runTextChatDeviceCommand(event, isCurrent, send)
        }, clientInfo = { TextChatSession.ClientInfo(nativeAppVersion(), BuildConfig.GIT_COMMIT, nativeDeviceLabel()) })

    /** A device.command of a text chat: carried out as in voice, except navigation, which needs a voice session. */
    private fun runTextChatDeviceCommand(event: AgentEvent.DeviceCommand, isCurrent: () -> Boolean, send: (String) -> Boolean) {
        deviceScope.launch {
            if (!isCurrent() || !textChatCommandIds.add(event.commandId)) return@launch
            if (textChatCommandIds.size > 512) textChatCommandIds.remove(textChatCommandIds.first())
            if (incidentHandling(event.action, event.args, crash.controller.state.phase) == IncidentHandling.REFUSE) {
                send(DeviceResult.denied(CRASH_INCIDENT).json(event.commandId)); return@launch
            }
            if (event.action.startsWith("navigation.") || event.action == "destination.show") {
                send(textChatUnsupportedCommand(event.commandId)); return@launch
            }
            val result = deviceActions.execute(event, isCurrent = isCurrent, send = send)
            if (isCurrent()) send(result.json(event.commandId))
        }
    }
    private val textChatCommandIds = linkedSetOf<String>()

    /**
     * Reads one chat reply aloud in Max's live voice (the relay's, not the phone's), on request only. Nothing
     * of the phone's TextToSpeech is used here. The gate, in the one step that starts sound, is the one every
     * other sound of ours takes: never during hands-free, an incident or over a crash line.
     */
    internal var readAloud = ReadAloud(
        scope = deviceScope,
        fetcher = HttpSpeechFetcher { selfSigned -> readAloudClient(selfSigned) },
        player = WavReplyPlayer(context),
        mayRead = { !_state.value.handsFree && !crash.controller.active && !crashLineSpeaking() },
        playGate = { start -> synchronized(speechGate) { if (!crash.controller.active && !crashLineSpeaking()) start() } }
    )
    private var readAloudHttp: OkHttpClient? = null
    private var readAloudHttpSelfSigned = false
    private fun readAloudClient(selfSigned: Boolean): OkHttpClient = synchronized(this) {
        readAloudHttp?.takeIf { readAloudHttpSelfSigned == selfSigned }
            ?: relayHttpClient(selfSigned) {
            // The relay answers only once the whole reply is made in Max's voice, which can take longer than the usual read timeout.
            callTimeout(30, java.util.concurrent.TimeUnit.SECONDS).readTimeout(30, java.util.concurrent.TimeUnit.SECONDS)
        }.also { readAloudHttp = it; readAloudHttpSelfSigned = selfSigned }
    }

    /** The transcript item being played in Max's voice, or null. */
    val speakingMessage: StateFlow<Int?> get() = readAloud.playing
    /** The transcript item whose audio is being fetched, or null. */
    val loadingMessage: StateFlow<Int?> get() = readAloud.loading
    /** A short note on why a read-aloud did not happen, or null. */
    val readAloudNote: StateFlow<Str?> get() = readAloud.note

    /**
     * Tap on a reply's speaker: starts reading it, or ends the read it is already in. Another reply ends the
     * current one first. True when a read began.
     */
    fun speakMessage(item: TranscriptItem, relay: RelayEndpoint, allowSelfSigned: Boolean): Boolean =
        readAloud.toggle(item.id, item.text, relay, allowSelfSigned, _state.value.voiceGender.wire)

    fun stopMessageSpeech() = readAloud.stop()

    /**
     * The relay address and credential the app presents now, which can differ from the ones the
     * running session was started with. The view model supplies it; a new crash alert takes it.
     */
    @Volatile var credential: () -> RelayEndpoint = { relay }
    /** Tests only (see [AgentSessionHolder.resetForTest]): ends everything this session runs. */
    internal fun shutDownForTest() {
        crash.controller.cancel()
        crash.sessionEnded()
        textChat.stop()
        readAloud.release()
        stop(force = true)
        scope.cancel()
    }
    /** The relay refused [pair]: crash events bound to it stop (a cancel owed for an alert it took waits for another credential), and hands-free ends. */
    fun detachCrashAccount(pair: io.github.henrycooper86.max.crash.CrashRoute) {
        textChat.stop()
        deviceScope.launch { crash.controller.refusedBy(pair); stop(force = true) }
    }
    /** The relay accepted the credential in use (a sign-in there): a crash cancel owed on that relay goes out with it. */
    fun crashCredentialAccepted() {
        val pair = credential().crashRoute
        deviceScope.launch { crash.controller.credentialAccepted(pair) }
    }
    /**
     * The rider's sign-in replaced the session [pair] stood for (it is ended at its relay): like a sign-out of
     * it, a later refusal of [pair] asks for no sign-in. Hands-free is the caller's to stop.
     */
    fun sessionReplaced(pair: io.github.henrycooper86.max.crash.CrashRoute) {
        deviceScope.launch { crash.controller.riderSignedOut(pair) }
    }
    /** The rider signed out of the credential in use: hands-free ends; what is owed for a crash alert the relay took still goes. */
    fun riderSignedOut() {
        val pair = credential().crashRoute
        textChat.forget()
        readAloud.release()
        deviceScope.launch { crash.controller.riderSignedOut(pair); stop(force = true) }
    }
    val music = MusicController(context, deviceScope)
    val captures = CaptureStore(context)
    val camera = CameraController(context, captures, deviceScope)
    val deviceActions = DeviceActions(context, player, music, camera,
        speed = ::currentSpeedKmh,
        load = { loadGuard.load },
        crashPhase = { crash.controller.state.phase })
    private val deviceCommandIds = linkedSetOf<String>()
    private val deviceJobs = mutableSetOf<Job>()
    /** A device command being carried out, and where its answer goes. */
    private class InFlightCommand(val event: AgentEvent.DeviceCommand, val source: WebSocket, val job: Job)
    /** Device commands being carried out, by id; main thread only. */
    private val commandsInFlight = linkedMapOf<String, InFlightCommand>()
    /** Commands given up when a check-in began, already answered: nothing else is sent for them. */
    private val abandonedCommands: MutableSet<String> = java.util.Collections.synchronizedSet(linkedSetOf())
    private val audioRouter = AudioRouter(context)
    private val mic: PcmCapture = (captureFactory?.also {
        require(BuildConfig.DEBUG) { "Injected capture is restricted to debug builds" }
    } ?: { frame, level, error -> MicStreamer(frame, level, error) })(
        { frame ->
            val socket = webSocket
            if (
                transmitting && !micMuted && socketOpen &&
                socket != null && socket.queueSize() + frame.size < MAX_MIC_QUEUE_BYTES
            ) {
                observePipeline("capture.frame.send.begin", frame.size)
                if (syntheticPipelineObserver != null) observePipeline("capture.socket.queue.bytes", socket.queueSize().toInt())
                val accepted = socket.send(frame.toByteString())
                observePipeline("capture.frame.send.end", if (accepted) frame.size else 0)
            }
        },
        { level -> _state.update { it.copy(voiceLevel = if (transmitting && !micMuted) level else 0f) } },
        {
            // Capture died on its own (dead mic / unrecoverable read error).
            // Marshal off the capture thread. A headset change or a phone call
            // makes AudioRecord fail just before its own callback arrives, so the
            // environment decides: recover the mic, wait for the call, or end
            // hands-free rather than leave the HUD pulsing "listening" behind a
            // mic that will never emit another frame (mirrors web/iOS).
            deviceScope.launch {
                if (!_state.value.handsFree || lifecycle.current() == null) return@launch
                synchronized(captureLock) { captureRunning = false }
                if (syntheticCapture) endForCaptureFailure() else environment.onCaptureFailed()
            }
        }
    )

    /** Serialises AudioRecord start/stop between the startup coroutine and main-thread callbacks. */
    private val captureLock = Any()
    @Volatile private var captureRunning = false

    /** Mirror of state.audioPaused for the socket reader threads. */
    @Volatile private var audioPaused = false

    /** audio.start for the microphone in use. */
    private fun audioStart(): String = buildAudioStart(mic.cancelsEcho, mic.suppressesNoise)

    /** A call ended, or the rider unmuted, before session.started: audio.start is owed once the provider is ready. */
    @Volatile private var audioStartPending = false

    private val environmentControls = EnvironmentControls()
    private val environment = SessionEnvironment(
        focus = AndroidVoiceFocus(context),
        devices = AndroidAudioDeviceWatch(context),
        network = AndroidNetworkWatch(context),
        controls = environmentControls,
        scope = deviceScope,
        clock = android.os.SystemClock::elapsedRealtime,
        media = AndroidMediaPlaybackWatch(context),
        calls = AndroidCallStateWatch(context)
    )
    private val loadGuard = DeviceLoadGuard(AndroidDeviceLoadSource(context), ::onLoadNotice, ::shedLoad,
        onLoad = { load -> _state.update { it.copy(extrasShed = !load.extrasAllowed) } })
    private val toolTracker = ToolActivityTracker()
    private var toolRefreshJob: Job? = null
    /** tool.call ids already answered: the protocol allows exactly one tool.result per call. */
    private val answeredToolCalls = linkedSetOf<String>()

    private fun startCapture(generation: Int): Boolean = synchronized(captureLock) {
        if (!lifecycle.accepts(generation) || audioPaused || !_state.value.handsFree) return false
        if (!captureRunning) {
            mic.start()
            captureRunning = true
        }
        true
    }

    private fun stopCapture() = synchronized(captureLock) {
        captureRunning = false
        mic.stop()
    }

    // ---- navigation ---------------------------------------------------------

    val hudCast = io.github.henrycooper86.max.navigation.HudCastClient(context)

    /** Relay-backed route search: turns navigation.start/reroute into a
     *  nav.request over the same socket, matched back through handleEvent's
     *  NavRoute/NavError forwarding. */
    private val navSearch = RelayNavigationSearch(send = { webSocket?.send(it) })

    /** Long-lived, constructed once — never rebuilt per hands-free cycle.
     *  teardown() (called from stop()) is what resets it between sessions;
     *  see NavigationController's class doc for why re-construction here
     *  would be wrong. */
    private val navController = NavigationController(
        search = navSearch,
        locationSource = LocationManagerSource(context),
        speaker = this,
        // A start given up when a check-in began has been answered already.
        sendResult = { result -> if (deviceResultCommandId(result) !in abandonedCommands) webSocket?.send(result) },
        onGuidance = { guidance ->
            hudCast.update(guidance)
            _state.update { it.copy(navGuidance = guidance) }
        },
        hasLocationPermission = ::hasFineLocationPermission,
        sendRelayPrompt = { webSocket?.send(it) },
        dispatcher = navDispatcher
    )

    fun confirmNavigation(id: String, accepted: Boolean) { navController.confirmDestination(id, accepted) }

    // Device-TTS fallback, the counterpart of the browser speechSynthesis path:
    // speaks agent reply text when there is no synthesized audio (always the
    // case for the mock provider).
    private var tts: TextToSpeech? = null
    private var ttsReady = false

/** The crash line the voice has (its utterance id): a rider's speech or a stop does not cut it. One at a time; the others wait. */
    private val crashLines: MutableSet<String> = java.util.Collections.synchronizedSet(mutableSetOf())
    private var crashLineCount = 0
    /** A crash line given to the phone's voice: its words and the incident it belongs to (null: none was open). */
    private class CrashLine(val text: String, val incident: Int?)
    /** When the voice last began a crash line with none before it, or reported one done. */
    @Volatile private var crashLineProgressAt = 0L
    /** Each crash line being said, by utterance id, so a phone call can hold what it cut. */
    private val crashLineTexts: MutableMap<String, CrashLine> = java.util.Collections.synchronizedMap(LinkedHashMap())
    /** Crash lines a phone call cut or kept from being said, to be said once it is over. Main thread. */
    private val heldCrashLines = mutableListOf<CrashLine>()
    /** Crash lines waiting for the one the voice has. Under the speech gate. */
    private val waitingCrashLines = mutableListOf<CrashLine>()
    /** The crash line the voice has begun (its utterance id). Set from the voice's own thread. */
    @Volatile private var crashLineBegun: String? = null
    /**
     * Lines said after an earlier incident (the "may not know" line) that a new incident found not yet begun:
     * said once that incident is over, while their notice still stands. Under the speech gate.
     */
    private val heldForIncident = mutableListOf<CrashLine>()

    /**
     * Held by whoever starts or stops what the phone says or plays, on whatever thread, and by a crash
     * line's start: checking that nothing of ours may sound over a crash line, and sounding it, are one
     * step, so a line that begins in between has stopped what was just played, or keeps it from being played.
     */
    private val speechGate = Any()
    /** Counts incidents from their check-in, so a line held through a call is said only for the incident it was for. */
    private var incidentSerial = 0
    /** The phone was off-hook in a call at the last look. Main thread. */
    private var callOffHook = false
    private var callWatch: Job? = null
    private val audioManager = context.getSystemService(AudioManager::class.java)
    /** The utterance callbacks: a crash line is no longer being said once it is done, stopped or failed. */
    private val utteranceListener = object : android.speech.tts.UtteranceProgressListener() {
        override fun onStart(utteranceId: String?) { synchronized(speechGate) { if (utteranceId != null && utteranceId in crashLines) crashLineBegun = utteranceId } }
        override fun onDone(utteranceId: String?) { crashLineEnded(utteranceId) }
        @Deprecated("Deprecated in Java")
        override fun onError(utteranceId: String?) { crashLineEnded(utteranceId) }
        override fun onError(utteranceId: String?, errorCode: Int) { crashLineEnded(utteranceId) }
        override fun onStop(utteranceId: String?, interrupted: Boolean) { crashLineEnded(utteranceId) }
    }

    init {
        tts = TextToSpeech(context) { status -> ttsReady = status == TextToSpeech.SUCCESS }
        tts?.setOnUtteranceProgressListener(utteranceListener)
        // The legacy cache was device-global and cannot be assigned safely to
        // whichever account logs in first after an upgrade.
        prefs.edit().remove(LEGACY_KEY_TRANSCRIPT_LOG).apply()
    }

    // ---- public API --------------------------------------------------------

    /**
     * Activates hands-free: route audio, resolve location, open the relay, and
     * start the mic. `allowSelfSignedTls` allows debug builds to trust device-installed
     * CAs for wss:// URLs. A non-empty `authToken` (or, with none, a `token` pasted into `url`)
     * is sent in the Authorization header, never in the URL (see [relayEndpoint]).
     */
    fun start(
        url: String,
        allowSelfSignedTls: Boolean,
        authToken: String = "",
        testerId: String = "",
        testingCampaignId: String = "release-readiness",
        testingTestCaseId: String = "baseline-live-session",
        testingRunId: String = "",
        testingAssignmentId: String = "",
        preferWebRtc: Boolean = false
    ) {
        val generation = lifecycle.begin() ?: return
        // One /agent socket at a time: a text chat ends before a voice session opens its own, and its voice is ours.
        textChat.stop()
        stopMessageSpeech()
        val endpoint = relayEndpoint(url, authToken)
        if (endpoint.url != relay.url) webRtcUnavailable = null
        relay = endpoint
        this.preferWebRtc = preferWebRtc
        this.testerId = testerId.trim()
        this.testingCampaignId = testingCampaignId.trim().take(80)
        this.testingTestCaseId = testingTestCaseId.trim().take(80)
        this.testingRunId = testingRunId.trim().take(80)
        this.testingAssignmentId = testingAssignmentId.trim().take(80)

        if (allowSelfSignedTls != allowSelfSigned) {
            allowSelfSigned = allowSelfSignedTls
            httpClient = buildHttpClient(allowSelfSigned)
        }

        stopAfterIncident = false
        if (crashHearsSession) crash.arm()
        intentionalClose = false
        environment.reconnect.reset()
        transmitting = true
        micMuted = false
        audioPaused = false
        audioStartPending = false
        rideSpeed.reset()
        spokenDeliveryIds.clear()
        protocolWarned = false
        // Nothing of the last conversation carries over, its resume id included: one can be left
        // behind by a session.started that was handled after the last stop() cleared it.
        resumeId = null
        deviceScope.launch { deviceCommandIds.clear(); answeredToolCalls.clear() }

        // In-helmet Bluetooth headset routing; playback follows the same path.
        val bluetoothRouted = audioRouter.startVoiceRouting()
        player.useVoiceCall = true
        warningPlayer.useVoiceCall = true
        // Arm playback for this session. stop() release()s the player; arming here
        // is what lets a late frame from a previous session be dropped instead of
        // resurrecting a track nothing would release.
        player.prepare()
        warningAudio.prepare(generation)

        _state.update {
            it.copy(
                handsFree = true,
                turnState = TurnState.LISTENING,
                micMuted = false,
                bluetoothRouted = bluetoothRouted,
                signIn = null,
                startRefusal = null,
                hasRideContext = false,
                speedKmh = null,
                audioPaused = false,
                voiceCaptureDown = false,
                toolStatus = null,
                extrasShed = false,
                activeAgent = null,
                protocolWarning = null
            )
        }
        if (!syntheticCapture) {
            // Focus, device, network and heat watchers live exactly as long as
            // this generation; stop() releases them. In-app music plays under
            // the session's focus rather than competing with it.
            music.underVoiceFocus = true
            environment.start()
            loadGuard.start()
        }
        scope.launch {
            val resolvedLocation = if (syntheticCapture) null else resolveLocation()
            if (!lifecycle.accepts(generation)) return@launch
            val locationStarted = withContext(Dispatchers.Main.immediate) {
                if (!lifecycle.accepts(generation)) return@withContext false
                location = resolvedLocation
                lastLocationFixAt = android.os.SystemClock.elapsedRealtime()
                refreshPhoneLocation(clearLocation = false)
                true
            }
            if (!locationStarted || !lifecycle.accepts(generation)) return@launch
            // AudioTrack creation may take hundreds of milliseconds. Complete it
            // off the reader/main threads before any provider PCM can arrive.
            val playbackReady = try {
                withContext(Dispatchers.IO) {
                    lifecycle.accepts(generation) && warningAudio.warmUp() &&
                        lifecycle.accepts(generation) && player.warmUp()
                }
            } catch (cancelled: kotlinx.coroutines.CancellationException) {
                // The blocking platform constructor can finish after its owner was
                // cancelled. Release its acquired output even though deviceScope
                // shares that cancelled Job; a newer generation must stay intact.
                withContext(kotlinx.coroutines.NonCancellable + Dispatchers.Main.immediate) {
                    if (lifecycle.accepts(generation)) stop(force = true)
                }
                throw cancelled
            } catch (error: Exception) {
                Log.w(TAG, "Playback preparation failed", error)
                failHandsFreeStart(generation, tr(Str.STATUS_AUDIO_UNAVAILABLE))
                return@launch
            }
            if (!playbackReady || !lifecycle.accepts(generation)) return@launch
            connect()
            if (webSocket == null) {
                failHandsFreeStart(generation, tr(Str.STATUS_RELAY_BAD))
                return@launch
            }
            try {
                // A session started during a phone call waits for the call to end;
                // resumeAudio() starts capture then. The generation is checked under
                // the capture lock, and stop() invalidates it before stopping capture,
                // so a stop racing this start always releases the microphone.
                startCapture(generation)
            } catch (error: Exception) {
                Log.w(TAG, "Mic start failed", error)
                // A dead microphone must not take crash detection down with it:
                // voice stays off and is retried; only synthetic QA ends the session.
                if (syntheticCapture) failHandsFreeStart(generation, tr(Str.STATUS_MIC_UNAVAILABLE))
                else deviceScope.launch { if (lifecycle.accepts(generation)) environment.onCaptureStartFailed() }
            }
        }
    }

    /** Retry after returning from Settings or granting precise location. */
    fun refreshPhoneLocation(clearLocation: Boolean = true) {
        val generation = lifecycle.current() ?: return
        if (!_state.value.handsFree || syntheticCapture) return
        sessionLocation.stop()
        if (clearLocation) location = null
        if (clearLocation) lastLocationFixAt = Long.MIN_VALUE / 2
        lastLocationSentAt = Long.MIN_VALUE / 2
        sessionLocation.start(onFix = { fix ->
            if (lifecycle.accepts(generation)) {
                location = fix.lat to fix.lon
                val now = android.os.SystemClock.elapsedRealtime()
                lastLocationFixAt = now
                if (_state.value.connection == ConnectionState.READY && now - lastLocationSentAt >= 10_000) {
                    lastLocationSentAt = now
                    webSocket?.send(buildLocationUpdate(fix.lat, fix.lon, rideSpeed.freshGpsKmh()))
                }
            }
        }, onSpeed = { kmh, fixAtMs, fromGps ->
            if (lifecycle.accepts(generation)) {
                rideSpeed.onGps(kmh, fixAtMs, fromGps)
                publishSpeed()
            }
        })
    }

    /** Tears down every resource acquired before an async start failed. */
    private fun failHandsFreeStart(generation: Int, message: String) {
        lifecycle.finishOn(deviceScope, generation, teardown = { stop() }, publish = {
            _state.update { it.copy(connection = ConnectionState.DEGRADED, statusText = message) }
        })
    }

    /** Hands-free was not started: the idle screen says why, as it does for a session that ended. */
    fun refuseStart(reason: Str) {
        if (!state.value.handsFree) _state.update { it.copy(startRefusal = reason) }
    }

    /** The cause of the refusal has gone away (see MainViewModel.recheckStartRefusal). */
    fun clearStartRefusal() {
        _state.update { it.copy(startRefusal = null) }
    }

    /** Deactivates hands-free: stop the mic, restore routing, close the relay. */
    fun stop(force: Boolean = false) {
        resumeId = null
        hudCast.stop()
        if (android.os.Looper.myLooper() != android.os.Looper.getMainLooper()) { deviceScope.launch { stop(force) }; return }
        music.stopPlayback()
        sessionLocation.stop()
        location = null
        crash.sessionEnded()
        stopVideo()
        if (crash.controller.active && !force) {
            stopAfterIncident = true
            transmitting = false; micMuted = false; stopCapture(); stopAgentSpeech(sparingCrashLines = true)
            // Our voice has the route no longer: the communication mode from now on is another app's call.
            audioRouter.stopVoiceRouting()
            webSocket?.send(AUDIO_STOP_EVENT)
            // The socket stays for the incident: each command still being carried out is answered once.
            for (command in commandsInFlight.values.toList()) {
                commandsInFlight.remove(command.event.commandId)
                abandonedCommands += command.event.commandId
                if (command.source === webSocket) command.source.send(DeviceResult.failed(ACTION_CANCELLED).json(command.event.commandId))
            }
            deviceJobs.forEach { it.cancel() }; deviceJobs.clear(); camera.stopForSession()
            navSearch.failPending(); navController.teardown()
            _state.update { it.copy(handsFree = false, micMuted = false, turnState = TurnState.IDLE, voiceLevel = 0f) }
            return
        }
        if (!lifecycle.stop()) {
            if (!crash.controller.active) crash.sessionEnded()
            if (!crash.keepsAlive) VoiceAgentService.stop(context)
            return
        }
        deviceScope.launch {
            deviceJobs.forEach { it.cancel() }; deviceJobs.clear()
            camera.stopForSession()
        }
        transmitting = false
        micMuted = false
        intentionalClose = true
        reconnectJob?.cancel()
        restartJob?.cancel()
        environment.stop()
        loadGuard.stop()
        music.underVoiceFocus = false
        audioPaused = false
        audioStartPending = false
        toolRefreshJob?.cancel()
        toolTracker.clear()
        speedExpiryJob?.cancel()
        rideSpeed.reset()
        webSocket?.send(AUDIO_STOP_EVENT)
        webSocket?.close(1000, "rider stopped")
        socketOpen = false
        webSocket = null
        retireLatestSocket()
        // Cleared again now that the socket is retired, so a session.started handled on its thread
        // between the first clear and here does not outlive the session.
        resumeId = null
        stopCapture()
        // A crash line still being said (the check-in, the call-for-help or the ack line) is finished.
        if (!crashLineSpeaking()) tts?.stop()
        // Release (not just flush) so the next session can pick a new audio route.
        player.release()
        warningAudio.release()
        audioRouter.stopVoiceRouting()
        // stop() is also called internally on idle/auth/startup failures, not
        // only through MainViewModel, so it owns foreground-service cleanup.
        // A cancel still on its way keeps it too, until the relay takes it (see CrashRuntime.keepAlive).
        if (!crash.keepsAlive) VoiceAgentService.stop(context)
        // A dead/closing socket delivers no route: resolve any in-flight
        // nav.request as an honest failure and retire the active route
        // (silently — there is no rider-facing turn left to answer or speak
        // it to). Every abnormal handleSocketClosed branch that ends the
        // session (idle close, used-up minutes, refused credentials, rejected
        // upgrade, exhausted reconnects) routes through this same stop(), so
        // they inherit the same teardown.
        navSearch.failPending()
        navController.teardown()
        _state.update {
            it.copy(
                handsFree = false,
                connection = ConnectionState.OFFLINE,
                statusText = tr(Str.CONN_OFFLINE),
                turnState = TurnState.IDLE,
                voiceLevel = 0f,
                micMuted = false,
                bluetoothRouted = false,
                speedKmh = null,
                audioPaused = false,
                voiceCaptureDown = false,
                toolStatus = null,
                extrasShed = false,
                hazardAlert = null,
                navGuidance = null,
                feedbackFloorId = Int.MAX_VALUE
            )
        }
    }

    /**
     * Tester flags a transcript turn as bad (mirrors sendTurnFeedback in
     * useHelmetAgent.ts). The relay attaches the reason to the matching turn
     * of its CURRENT session, so only turns above feedbackFloorId qualify —
     * State.canFlagTurn gates the UI and this re-checks before sending.
     */
    fun sendTurnFeedback(item: TranscriptItem, reason: String) {
        if (!socketOpen || !_state.value.canFlagTurn(item)) return
        val turnId = item.turnId ?: return
        webSocket?.send(buildTurnFeedback(turnId, item.speaker, item.text, reason))
        _state.update { state ->
            state.copy(
                transcript = state.transcript.map { turn ->
                    if (turn.id == item.id) turn.copy(feedback = reason) else turn
                }
            )
        }
    }

    /**
     * Mutes/unmutes the rider's microphone without ending the session, so Max can
     * keep talking while the rider's audio is withheld (the bottom mute control).
     */
    fun toggleMute() {
        if (!_state.value.handsFree) return
        val muted = !micMuted
        // The relay is told, so that it can end a question asked just before the mute: no silence will come to do
        // it. Frames go out only between audio.start and audio.stop.
        val sending = transmitting && !audioPaused
        if (!muted && sending) { if (socketOpen) webSocket?.send(audioStart()) else audioStartPending = true }
        micMuted = muted
        if (muted && sending && socketOpen) webSocket?.send(AUDIO_STOP_EVENT)
        _state.update { it.copy(micMuted = muted, voiceLevel = if (muted) 0f else it.voiceLevel) }
    }

    /**
     * Switches the live speaker. Mirrors restartSession in src/main.tsx: the
     * Doubao speaker is fixed at session start, so reconnect for a fresh session.
     * The mic keeps running across the restart.
     */
    fun setVoiceGender(gender: VoiceGender) {
        if (_state.value.voiceGender == gender) return
        _state.update {
            it.copy(
                voiceGender = gender,
                statusText = if (gender == VoiceGender.MALE) tr(Str.STATUS_MALE) else tr(Str.STATUS_FEMALE)
            )
        }
        restartIfConnected()
    }

    /** The app language changed: a live session restarts so the assistant follows it, like a voice change. */
    fun languageChanged() {
        textChat.languageChanged()
        restartIfConnected()
    }

    /** Selects the relay voice backend; restarts the session like a gender change. */
    fun setVoiceProvider(id: String?) {
        if (_state.value.voiceProvider == id) return
        _state.update { it.copy(voiceProvider = id) }
        textChat.voiceProviderChanged()
        restartIfConnected()
    }

    /** Mirrors setVoicePersonality in src/main.tsx. */
    fun setVoicePersonality(personality: VoicePersonality) {
        if (_state.value.voicePersonality == personality) return
        _state.update {
            it.copy(voicePersonality = personality, statusText = tr(Str.STATUS_TONE, "label" to personality.label))
        }
        restartIfConnected()
    }

    /** Mirrors setRideMode in src/main.tsx, including the hazard fusion. */
    fun setRideMode(mode: RideMode) {
        if (_state.value.rideContext.mode == mode) return
        _state.update {
            val hazardLevel = combineHazardLevels(rideModeHazard(mode), it.rideContext.scenario.hazard)
            it.copy(rideContext = it.rideContext.copy(mode = mode, hazardLevel = hazardLevel))
        }
        restartIfConnected()
    }

    /** Mirrors setScenario in src/main.tsx — the scenario also picks a default mode. */
    fun setScenario(scenario: DemoScenario) {
        if (_state.value.rideContext.scenario == scenario) return
        _state.update {
            val mode = scenarioDefaultMode(scenario)
            val hazardLevel = combineHazardLevels(rideModeHazard(mode), scenario.hazard)
            it.copy(
                rideContext = it.rideContext.copy(scenario = scenario, mode = mode, hazardLevel = hazardLevel)
            )
        }
        restartIfConnected()
    }

    /** Builds the transcript export JSON (port of exportTranscriptLog in src/main.tsx). */
    fun buildTranscriptExport(): String = buildTranscriptExportJson(_state.value.transcript)

    /**
     * Toggles the guided demo ride (mock provider only — the live provider
     * ignores it). Mirrors setGuidedDemo in useHelmetAgent.ts: send now when the
     * socket is up; onOpen re-sends it for fresh sessions.
     */
    fun setGuidedDemo(enabled: Boolean) {
        _state.update {
            it.copy(
                guidedDemo = enabled,
                statusText = if (enabled && it.connection != ConnectionState.READY) {
                    tr(Str.STATUS_TOUR_ON)
                } else {
                    it.statusText
                }
            )
        }
        webSocket?.send(buildGuidedDemo(enabled))
    }

    /**
     * The UI handled the 401 (opened the account settings): consume the flag
     * so recomposition (rotation, process restore) can't re-open the sheet the
     * rider just dismissed. A fresh 401 sets it true again.
     */
    fun acknowledgeAuthRequired() {
        _state.update { it.copy(signIn = null) }
    }

    /** Selects the immutable account that owns the on-device transcript cache.
     * Signing out hides the log; another account loads a different record. */
    fun selectTranscriptOwner(userId: String?) {
        val owner = userId?.trim()?.lowercase()?.takeIf {
            it.matches(Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"))
        }
        if (transcriptOwnerId == owner) return
        // Another account (or none) is another chat: the relay's resume id of this one is of no use to it.
        textChat.ownerChanged(owner)
        readAloud.release()
        transcriptOwnerId = owner
        prefs.edit().remove(LEGACY_KEY_TRANSCRIPT_LOG).apply()
        val restored = owner
            ?.let { decodeStoredTranscript(prefs.getString("$KEY_TRANSCRIPT_PREFIX$it", null)) }
            .orEmpty()
        transcriptTurn = restored.maxOfOrNull { it.id } ?: 0
        persistedTranscript = restored
        _state.update {
            it.copy(transcript = restored, feedbackFloorId = Int.MAX_VALUE, sessionMemory = SessionMemory())
        }
    }

    /** Clears both the live transcript and its persisted copy (清空对话记录). */
    fun clearTranscript() {
        _state.update { it.copy(transcript = emptyList()) }
        persistedTranscript = null
        transcriptOwnerId?.let { prefs.edit().remove("$KEY_TRANSCRIPT_PREFIX$it").apply() }
    }

    // ---- relay connection --------------------------------------------------

    private fun buildHttpClient(allowSelfSigned: Boolean): OkHttpClient =
        relayHttpClient(allowSelfSigned) { pingInterval(20, TimeUnit.SECONDS) }

    private fun restartIfConnected() {
        if (_state.value.handsFree && webSocket != null) restartSession()
    }

    private fun nativeDeviceLabel(): String =
        "${if (BuildConfig.DEBUG && syntheticCapture) "Android emulator instrumentation synthetic audio" else "Android"} ${Build.MANUFACTURER} ${Build.MODEL}"
            .replace(Regex("\\s+"), " ")
            .trim()
            .take(120)

    private fun nativeNetworkType(): String =
        if (BuildConfig.DEBUG && syntheticCapture) {
            when (testingTestCaseId) {
                "wind-noise-robustness" -> "synthetic field wind"
                "degraded-network-recovery" -> "synthetic degraded outage"
                else -> "android-native synthetic"
            }
        } else "android-native"

    private fun nativeAppVersion(): String =
        runCatching {
            context.packageManager.getPackageInfo(context.packageName, 0).versionName ?: BuildConfig.VERSION_NAME
        }.getOrDefault(BuildConfig.VERSION_NAME).take(40)

    private fun restartSession() {
        val socket = webSocket
        webSocket = null
        retireLatestSocket()
        warningAudio.stop()
        intentionalClose = true
        socket?.close(1000, "session restart")
        restartJob?.cancel()
        restartJob = scope.launch {
            delay(150)
            // The rider may have ended hands-free inside the delay window;
            // reconnecting anyway would open a zombie session with no mic.
            if (!_state.value.handsFree) return@launch
            intentionalClose = false
            environment.reconnect.onConnected()
            connect()
        }
    }

    // Synchronized: a network handover reconnects from the main thread while a
    // backoff retry may fire on a worker; only one socket may be current.
    @Synchronized
    private fun connect() {
        if (intentionalClose) return
        socketOpen = false
        rideSpeed.onSocketClosed()
        environment.onSocketChanged()
        val attempts = environment.reconnect.attempts
        _state.update {
            it.copy(
                connection = ConnectionState.CONNECTING,
                statusText = if (attempts > 0) tr(Str.STATUS_RECONNECTING, "n" to attempts) else tr(Str.CONN_CONNECTING)
            )
        }

        // The relay address is a free-text settings field: an invalid or
        // scheme-less URL throws here, and an uncaught exception in the
        // connect coroutine would crash the whole app (the iOS client guards
        // its URL parse the same way).
        val endpoint = relay
        val request = runCatching {
            Request.Builder().url(endpoint.url).apply { endpoint.authorization?.let { header("Authorization", it) } }.build()
        }.getOrElse { error ->
            Log.w(TAG, "Invalid relay URL", error)
            _state.update {
                it.copy(connection = ConnectionState.DEGRADED, statusText = tr(Str.STATUS_RELAY_BAD))
            }
            return
        }
        val superseded = webSocket
        val factory = socketFactoryForTest
            ?: if (wantsWebRtc()) WebRtcRelaySocket.Factory(httpClient, context) else httpClient
        webSocket = factory.newWebSocket(request, object : WebSocketListener() {

            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (webSocket !== this@AgentSession.webSocket) return
                environment.reconnect.onConnected()
                // Only turns appended from here on belong to this relay session
                // and are eligible for turn.feedback.
                _state.update {
                    it.copy(
                        connection = ConnectionState.RELAY,
                        overWebRtc = webSocket is WebRtcRelaySocket,
                        statusText = tr(Str.STATUS_READY),
                        feedbackFloorId = transcriptTurn
                    )
                }
                val current = _state.value
                webSocket.send(
                    buildSessionStart(
                        voiceGender = current.voiceGender,
                        language = io.github.henrycooper86.max.ui.Localization.language.wire,
                        voicePersonality = current.voicePersonality,
                        rideMode = current.rideContext.mode,
                        scenario = current.rideContext.scenario,
                        lat = location?.first?.takeIf { android.os.SystemClock.elapsedRealtime() - lastLocationFixAt <= 15_000 },
                        lon = location?.second?.takeIf { android.os.SystemClock.elapsedRealtime() - lastLocationFixAt <= 15_000 },
                        testerId = this@AgentSession.testerId.ifEmpty { "android-native" },
                        testerRegion = TimeZone.getDefault().id,
                        testingCampaignId = testingCampaignId,
                        testingTestCaseId = testingTestCaseId,
                        testingRunId = testingRunId,
                        testingAssignmentId = testingAssignmentId,
                        appVersion = nativeAppVersion(),
                        gitCommit = BuildConfig.GIT_COMMIT,
                        deviceLabel = nativeDeviceLabel(),
                        browserLanguage = Locale.getDefault().toLanguageTag(),
                        networkType = nativeNetworkType(),
                        memory = current.sessionMemory,
                        voiceProvider = current.voiceProvider,
                        resume = resumeId
                    )
                )
                // The guided tour lives in the provider instance, so a fresh session
                // must be told about it again (mirrors the web client's open handler).
                if (current.guidedDemo) webSocket.send(buildGuidedDemo(enabled = true))
                // Resume the audio stream if the rider was transmitting before a drop
                // (not while a phone call holds the audio: resumeAudio() sends it).
                if (transmitting && !audioPaused && !micMuted) { audioStartPending = false; webSocket.send(audioStart()) }
                // Mic frames wait for session.started, not merely the relay handshake.
                socketOpen = false
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (webSocket !== this@AgentSession.webSocket) return
                environment.onRelayTraffic()
                observePipeline("socket.text.received", text.length)
                val event = runCatching { parseAgentEvent(text) }.getOrElse {
                    _state.update { state -> state.copy(statusText = tr(Str.STATUS_BAD_PROVIDER)) }
                    observePipeline("socket.text.invalid", text.length)
                    return
                }
                val tracedEvent = if (syntheticPipelineObserver != null) pipelineEventName(event) else ""
                if (syntheticPipelineObserver != null) observePipeline("socket.event.parsed:$tracedEvent", text.length)
                try {
                    handleEvent(event, webSocket)
                } finally {
                    if (syntheticPipelineObserver != null) observePipeline("socket.event.handled:$tracedEvent", text.length)
                }
            }

            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                if (webSocket !== this@AgentSession.webSocket) return
                environment.onRelayTraffic()
                // AudioTrack setup can throw (unsupported config / bad state); keep it
                // from escaping onto the reader thread and tearing down the listener.
                observePipeline("socket.binary.received", bytes.size)
                runCatching {
                    // While a phone call has the audio, the reply is dropped, not queued
                    // to blare out when the call ends; so is one during an incident or a crash line.
                    playAgentAudio(speechGate, { crash.controller.active || crashLineSpeaking() || audioPaused }) {
                        player.play(bytes.toByteArray()) { webSocket === this@AgentSession.webSocket && lifecycle.current() != null }
                    }
                }
                    .onFailure { Log.w(TAG, "PCM playback failed", it) }
                observePipeline("socket.binary.handled", bytes.size)
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                if (webSocket !== this@AgentSession.webSocket) return
                // Unlike a browser, OkHttp does NOT auto-complete the closing
                // handshake or deliver onClosed for a server-initiated close unless
                // we close our side. Without this, the relay's graceful closes —
                // idle 4001, auth-revoke/expire 1008, shutdown 1001 — would only
                // surface ~pingInterval later as an onFailure (code 0) and wrongly
                // auto-reconnect into the session the relay just shed. Handle the
                // close with the server's code now, then complete the handshake.
                handleSocketClosed(webSocket, code)
                runCatching { webSocket.close(1000, null) }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (isStaleTerminalCallback(webSocket)) return
                handleSocketClosed(webSocket, code)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (isStaleTerminalCallback(webSocket)) return
                Log.w(TAG, "Relay socket failure", t)
                // A non-null response means the relay answered but refused the
                // upgrade (e.g. 401 login required) — surface that instead of
                // retrying into the same rejection.
                handleSocketClosed(webSocket, httpStatus = response?.code, webRtcUnavailable = t as? WebRtcUnavailableException)
            }
        })
        latestSocket = webSocket
        // A reconnect that raced another one: the older socket must not linger open.
        if (superseded != null) runCatching { superseded.cancel() }
    }

    @Synchronized
    private fun retireLatestSocket() { latestSocket = null }

    /**
     * True for a terminal callback of a socket that was retired and whose end is no longer the
     * rider's own doing: a stop() followed by a new start() before connect() has opened its socket
     * would otherwise take the old one's close for a drop and reconnect on top of the new start.
     * Synchronized with connect(), so a callback cannot overtake the assignment of latestSocket.
     */
    @Synchronized
    private fun isStaleTerminalCallback(socket: WebSocket): Boolean = socket !== latestSocket && !intentionalClose

    private fun handleSocketClosed(
        socket: WebSocket,
        closeCode: Int = 0,
        httpStatus: Int? = null,
        webRtcUnavailable: WebRtcUnavailableException? = null,
    ) {
        // Ignore a socket already superseded by a newer one (e.g. a restart).
        if (webSocket != null && socket !== webSocket) return
        // Process each socket's terminal callback once: onClosing (which completes
        // the server's close handshake) and the onClosed it then triggers both land
        // here for the same socket, and after the first run webSocket is null so the
        // guard above no longer distinguishes them.
        if (socket === closedSocket) return
        closedSocket = socket
        socketOpen = false
        webSocket = null
        // A reply cut off with the link stays as it was shown, not partial for ever.
        finishPartialTurns()
        if (_state.value.overWebRtc) _state.update { it.copy(overWebRtc = false) }
        // The socket is gone, so there is no one to show: the camera goes off, and is not left on unseen.
        stopVideo()
        rideSpeed.onSocketClosed()
        environment.onSocketChanged()
        warningAudio.stop()
        if (intentionalClose) {
            if (_state.value.handsFree) return // restartSession() will reconnect
            _state.update { it.copy(connection = ConnectionState.OFFLINE, statusText = tr(Str.CONN_OFFLINE)) }
            return
        }
        val generation = lifecycle.current() ?: return

        // WebRTC could not be used here (the relay has it off or is full, or the network lets no UDP through): the
        // session goes on over the WebSocket at once, as the web SDK does (see webRtcUnavailable for when it tries
        // WebRTC again). It is not a dropped connection, so it spends nothing of the reconnect budget.
        if (webRtcUnavailable != null) {
            this.webRtcUnavailable =
                WebRtcUnavailable(android.os.SystemClock.elapsedRealtime(), webRtcUnavailable.relayHasItOff)
            connect()
            return
        }

        // The relay closed the session for good (docs/protocol.md, Close
        // codes): reconnecting with the same account would only be refused
        // again, so hands-free ends instead and the status says why. An idle
        // close ends it entirely (mirrors the web client's stopMic on 4001):
        // leaving it half-alive kept the mic capturing, Bluetooth SCO routed,
        // and the orb pulsing "listening" with no session behind it.
        val finalClose = FinalRelayClose.from(closeCode, crashActive = crash.controller.active)
        if (finalClose != null) {
            endHandsFree(generation, finalClose)
            return
        }
        // 4001 ends the conversation for good (docs/protocol.md): what reconnects after it, a crash
        // alert's retries included, starts a new conversation rather than resuming the ended one.
        if (closeCode == IDLE_CLOSE_CODE) resumeId = null

        // The relay answered but refused the WebSocket upgrade. Retrying can't
        // fix most refusals: 401 means a login token is required (accounts are
        // active on the shared relay — see the web HUD's 复制令牌 button), 403 that
        // the origin is not allowed, anything else a configuration problem
        // (e.g. wrong path → 400). A busy relay (408, 429, 5xx) says to try again
        // (docs/protocol.md, Refusals), so those fall through to the backoff below.
        if (httpStatus != null && httpStatus != 101 && !upgradeRefusalIsTemporary(httpStatus)) {
            environment.reconnect.onConnected()
            val refusedPair = relay.crashRoute
            // End hands-free entirely, like the idle-close branch: a rejected
            // upgrade left a zombie session (mic capturing, audio routed, no
            // reconnect) and the next helmet tap STOPPED the zombie instead of
            // retrying with the fresh login.
            lifecycle.finishOn(deviceScope, generation,
                teardown = {
                    // Only a refused credential means the account can no longer reach the relay. A 403 on the
                    // upgrade is the relay's origin rule or a proxy, not the credential: crash posts keep it.
                    if (httpStatus == 401) crash.controller.refusedBy(refusedPair)
                    stop(force = true)
                }, publish = {
                    // A sign-in is asked for only while the refused credential is still the one in use.
                    val signIn = if (httpStatus == 401 && crash.controller.asksForSignIn(refusedPair)) SignInRequest(refusedPair, endedHandsFree = true) else null
                    _state.update {
                        it.copy(
                            connection = ConnectionState.DEGRADED,
                            signIn = signIn,
                            statusText = if (httpStatus == 401) {
                                tr(Str.STATUS_LOGIN_REQUIRED)
                            } else {
                                tr(Str.STATUS_RELAY_REFUSED, "status" to httpStatus)
                            }
                        )
                    }
                })
            return
        }

        // What is left of the reply would play on with nobody able to interrupt it. The phone's voice is left alone:
        // it may be saying a crash line.
        player.stopPlayback()
        deviceScope.launch { clearToolStatus() }
        // Unexpected drop: reconnect with exponential backoff (mirrors src/main.tsx),
        // except while the phone has no network: the network callback reconnects
        // the moment it returns, without spending the retry budget on a tunnel.
        when (val decision = environment.reconnect.onDrop(keepTrying = crash.controller.active)) {
            ReconnectPolicy.Decision.GiveUp -> lifecycle.finishOn(deviceScope, generation, teardown = { stop() }, publish = {
                _state.update {
                    it.copy(connection = ConnectionState.DEGRADED, statusText = tr(Str.STATUS_RELAY_FAILED))
                }
            })
            ReconnectPolicy.Decision.WaitForNetwork -> _state.update {
                it.copy(connection = ConnectionState.OFFLINE, statusText = tr(Str.STATUS_WAITING_NETWORK))
            }
            is ReconnectPolicy.Decision.Retry -> {
                _state.update {
                    it.copy(connection = ConnectionState.OFFLINE, statusText = tr(Str.STATUS_RECONNECT_IN, "n" to decision.delayMs / 1000))
                }
                // A newer drop supersedes any still-pending backoff, so two reconnect
                // coroutines never race to open (and supersede) sockets — mirrors
                // scheduleReconnect's reconnectWorkItem?.cancel() in the iOS session,
                // and restartJob?.cancel() above.
                reconnectJob?.cancel()
                reconnectJob = scope.launch {
                    delay(decision.delayMs)
                    connect()
                }
            }
        }
    }

    /**
     * Ends hands-free for a close the rider cannot reconnect past (see
     * [FinalRelayClose]) and leaves its reason on the HUD. Nothing retries, so
     * the reconnect budget starts afresh for the next session.
     */
    private fun endHandsFree(generation: Int, close: FinalRelayClose) {
        environment.reconnect.onConnected()
        // Refused credentials take the HTTP 401 route: a crash alert could not
        // reach the relay without them either.
        val accountRefused = close.authRequired
        val refusedPair = relay.crashRoute
        lifecycle.finishOn(deviceScope, generation,
            teardown = {
                if (accountRefused) crash.controller.refusedBy(refusedPair)
                stop(force = accountRefused)
            },
            publish = {
                // A sign-in is asked for only while the refused credential is still the one in use.
                val signIn = if (accountRefused && crash.controller.asksForSignIn(refusedPair)) SignInRequest(refusedPair, endedHandsFree = true) else null
                _state.update {
                    it.copy(
                        connection = if (close.failed) ConnectionState.DEGRADED else it.connection,
                        signIn = signIn,
                        statusText = tr(close.status)
                    )
                }
            })
    }

    /** Mirrors the web SDK's protocol_mismatch warning (docs/protocol.md, Versions): a relay
     *  ahead of this app may send events it ignores, so the rider is told to update, once per
     *  hands-free session. A relay that is behind, or too old to say, needs nothing from the app.
     *  Returns the line to show, or null when there is nothing to say. */
    private fun protocolMismatchWarning(relayProtocol: Int?): String? {
        val relay = relayProtocol ?: return null
        if (protocolWarned || relay <= PROTOCOL_VERSION) return null
        protocolWarned = true
        return tr(Str.STATUS_PROTOCOL_MISMATCH, "relay" to relay, "ours" to PROTOCOL_VERSION)
    }

    // ---- event handling ----------------------------------------------------

    private fun handleEvent(event: AgentEvent, sourceSocket: WebSocket) {
        when (event) {
            is AgentEvent.SessionStarted -> {
                socketOpen = true
                // The relay counts pictures per connection.
                imageLimiter.reset()
                // A reconnect to a session that takes no video ends it, here and on the relay.
                if (video.sessionStarted(event.capabilities.videoInput)) videoEnded()
                // A live relay's ride.context speed is the phone's own echo: only a mock relay's counts.
                rideSpeed.onSessionMode(event.mode)
                if (audioStartPending && transmitting && !audioPaused && !micMuted) { audioStartPending = false; sourceSocket.send(audioStart()) }
                val accepted = relay.crashRoute
                deviceScope.launch { if (sourceSocket === webSocket && crashHearsSession) crash.controller.ready(accepted) }
                // A reconnect sends this back, so the conversation carries on (docs/protocol.md, Resuming).
                resumeId = event.resume
                // Said in the same update as READY: a status read right after READY already shows it.
                val warning = protocolMismatchWarning(event.relayProtocol)
                _state.update {
                    it.copy(
                        provider = event.provider,
                        isLive = event.mode != "mock",
                        capabilities = event.capabilities,
                        connection = ConnectionState.READY,
                        statusText = warning
                            ?: if (event.mode == "mock") tr(Str.STATUS_MOCK_ON) else tr(Str.STATUS_DOUBAO_ON),
                        protocolWarning = warning ?: it.protocolWarning
                    )
                }
            }

            is AgentEvent.Connection -> _state.update {
                it.copy(connection = mapConnectionState(event.state, it.connection), statusText = event.detail)
            }

            is AgentEvent.Status -> {
                // Barge-in: the rider talking silences the agent, but not a crash line (only a reply that calls the
                // incident off stops that, through the controller).
                if (event.state == "hearing") stopAgentSpeech(sparingCrashLines = true)
                _state.update {
                    val connection = when (event.state) {
                        "connecting" -> ConnectionState.PROVIDER
                        "ready" -> ConnectionState.READY
                        "closed" -> ConnectionState.OFFLINE
                        else -> it.connection
                    }
                    it.copy(
                        statusText = event.detail,
                        connection = connection,
                        turnState = if (transmitting) mapTurnState(event.state, it.turnState) else it.turnState
                    )
                }
                // Only the relay's own status says its audio should be streaming (relay watchdog).
                if (sourceSocket === webSocket) environment.onRelayStatus(event.state)
                // Natural points for audio focus when another app keeps it (see VoiceFocusPolicy).
                when (event.state) {
                    "speaking" -> deviceScope.launch { if (sourceSocket === webSocket) environment.onAssistantSpeaking() }
                    "listening", "ready", "hearing", "closed" -> deviceScope.launch {
                        if (sourceSocket === webSocket && _state.value.hazardAlert == null) environment.onAssistantQuiet()
                    }
                }
            }

            is AgentEvent.CrashAck -> deviceScope.launch { if (sourceSocket === webSocket && crashHearsSession) crash.controller.ack(event.incidentId, event.status, event.detail) }
            AgentEvent.CrashSimulate -> deviceScope.launch { if (sourceSocket === webSocket && BuildConfig.DEBUG && crashHearsSession) crash.controller.simulate() }
            is AgentEvent.Transcript -> {
                // A check-in declines a destination awaiting confirmation and refuses new starts, so
                // during an incident there is no route for a reply to confirm.
                crashReplyText(event)?.let { reply -> deviceScope.launch { if (sourceSocket === webSocket && crashHearsSession) { crash.controller.transcript(reply); navController.handleConfirmationReply(reply) } } }
                // The rider's words cut nothing: `hearing` did when the speech began, and by now what plays may be the
                // answer to them.
                pushTranscript(event.speaker, event.text, event.final, event.turnId, event.deliveryId)
                val shouldSpeak = event.useBrowserSpeech ?: event.final
                if (!crash.controller.active && !crashLineSpeaking() && !audioPaused && event.speaker == Speaker.AGENT && shouldSpeak && spokenDeliveryIds.add(event.deliveryId)) {
                    if (spokenDeliveryIds.size > 512) spokenDeliveryIds.remove(spokenDeliveryIds.first())
                    ttsSpeak(event.text)
                }
            }

            is AgentEvent.Metric -> event.latencyMs?.let { latency ->
                _state.update { it.copy(latencyMs = latency) }
            }

            is AgentEvent.WeatherUpdate -> _state.update {
                // rideContext.hazardLevel is owned by ride.context events (already fused
                // with weather server-side); fusedHazard folds the current weather in at
                // read time. Mutating hazardLevel here would only ever raise it (max),
                // so an improving weather reading could leave the HUD stuck high.
                it.copy(weather = event.weather)
            }

            is AgentEvent.RideContextUpdate -> {
                _state.update { it.copy(rideContext = event.rideContext, hasRideContext = true) }
                if (sourceSocket === webSocket) rideSpeed.onRelay(event.rideContext.speedKmh?.toDouble())
                deviceScope.launch { publishSpeed() }
            }

            is AgentEvent.SessionMemoryUpdate -> _state.update { it.copy(sessionMemory = event.memory) }

            is AgentEvent.TelemetryUpdate -> _state.update { it.copy(telemetry = event.telemetry) }

            // Safety warnings play even while a phone call has paused the session.
            is AgentEvent.HazardAlert -> handleHazardAlert(event, sourceSocket)

            is AgentEvent.ErrorEvent -> _state.update { it.copy(statusText = event.message) }

            is AgentEvent.DeviceCommand -> {
                // During a crash incident what would cover the crash screen or sound over it is refused
                // (navigation here; the rest in DeviceActions), whatever else this session runs.
                val refusedForIncident = { incidentHandling(event.action, event.args, crash.controller.state.phase) == IncidentHandling.REFUSE }
                if (syntheticCapture && !refusedForIncident()) {
                    sourceSocket.send(buildDeviceResult(event.commandId, "failed", "synthetic-disabled", "Device actions are disabled for synthetic QA"))
                    return
                }
                val source = sourceSocket
                val job = deviceScope.launch {
                    if (source !== webSocket) return@launch
                    if (!state.value.handsFree) {
                        // Hands-free ended during an incident, its socket kept: the command is answered, once.
                        if (stopAfterIncident && deviceCommandIds.add(event.commandId)) source.send(DeviceResult.failed(ACTION_CANCELLED).json(event.commandId))
                        return@launch
                    }
                    if (!deviceCommandIds.add(event.commandId)) return@launch
                    if (deviceCommandIds.size > 512) deviceCommandIds.remove(deviceCommandIds.first())
                    if (refusedForIncident()) {
                        source.send(DeviceResult.denied(CRASH_INCIDENT).json(event.commandId))
                        return@launch
                    }
                    commandsInFlight[event.commandId] = InFlightCommand(event, source, coroutineContext[Job]!!)
                    try {
                        if (event.action.startsWith("navigation.") || event.action == "destination.show") {
                            navController.handleCommand(event.commandId,
                                if (event.action == "destination.show") "navigation.start" else event.action, event.query)
                        } else {
                            val result = deviceActions.execute(event,
                                isCurrent = { source === webSocket && state.value.handsFree && event.commandId !in abandonedCommands }, send = source::send)
                            if (source === webSocket && state.value.handsFree && event.commandId !in abandonedCommands) source.send(result.json(event.commandId))
                        }
                    } finally {
                        commandsInFlight.remove(event.commandId)
                    }
                }
                // The dispatch scope is the session's main scope; mutations stay
                // on it even though socket callbacks arrive from OkHttp threads.
                deviceScope.launch { deviceJobs.removeAll { it.isCompleted }; if (!job.isCompleted) deviceJobs.add(job) }
            }

            is AgentEvent.NavRoute -> navSearch.handleNavRoute(event.data)

            is AgentEvent.NavError -> navSearch.handleNavError(event.commandId, event.code)

            is AgentEvent.ToolActivity -> deviceScope.launch { if (sourceSocket === webSocket) showToolActivity(event) }

            is AgentEvent.ToolCall -> {
                val reply = unexpectedToolCallReply(event) ?: return
                deviceScope.launch {
                    if (sourceSocket !== webSocket || !answeredToolCalls.add(event.callId)) return@launch
                    if (answeredToolCalls.size > 512) answeredToolCalls.remove(answeredToolCalls.first())
                    sourceSocket.send(reply)
                }
            }

            is AgentEvent.SessionEnded -> {
                // The relay ends the conversation itself (docs/protocol.md, session.ended) and
                // closes with 4001 right after, once the last of its speech has had time to play:
                // nothing is left to reconnect to, so hands-free ends as for a final close, with
                // the reason the event carries. Under a crash incident its alert still needs the
                // relay, so the close that follows takes the reconnect path, as a bare 4001 does.
                val close = FinalRelayClose.forSessionEnd(event.reason, crashActive = crash.controller.active) ?: return
                val generation = lifecycle.current() ?: return
                // This socket's end is settled here, so its own close callback must not overwrite
                // the reason with the idle line.
                closedSocket = sourceSocket
                endHandsFree(generation, close)
            }

            is AgentEvent.AgentChanged -> _state.update {
                it.copy(activeAgent = event.agent, statusText = tr(Str.STATUS_AGENT_CHANGED, "agent" to event.agent))
            }

            AgentEvent.Unhandled -> Unit
        }
    }

    /** Upserts partial/final transcript events by their relay-issued turn id. */
    private fun pushTranscript(speaker: Speaker, text: String, final: Boolean, turnId: String, deliveryId: String) {
        val clean = text.trim()
        if (clean.isEmpty()) return
        val now = System.currentTimeMillis()
        val language = detectLanguage(clean)
        val existingIndex = _state.value.transcript.indexOfFirst { it.turnId == turnId }
        if (existingIndex >= 0) {
            _state.update { state ->
                state.copy(
                    transcript = state.transcript.mapIndexed { index, item ->
                        if (index == existingIndex) {
                            item.copy(at = now, text = clean, final = final, language = language, deliveryId = deliveryId)
                        } else item
                    }
                )
            }
            persistTranscript()
            return
        }

        _state.update { state ->
            val items = state.transcript
            val last = items.lastOrNull()

            // New turn: finalize any dangling in-progress entry, then append.
            val finalized = if (last != null && !last.final) {
                items.dropLast(1) + last.copy(final = true)
            } else {
                items
            }
            state.copy(
                transcript = finalized + TranscriptItem(
                    id = ++transcriptTurn,
                    turnId = turnId,
                    deliveryId = deliveryId,
                    at = now,
                    speaker = speaker,
                    text = clean,
                    final = final,
                    language = language
                )
            )
        }
        persistTranscript()
    }

    /**
     * Ends the assistant's partial turn [turnId] (every partial one when null) as it was shown: a relay that marks
     * partials sends no final for a reply its link lost, and a partial turn is neither kept on disk nor read aloud.
     */
    private fun finishPartialTurns(turnId: String? = null) {
        val open = { item: TranscriptItem -> !item.final && item.speaker == Speaker.AGENT && (turnId == null || item.turnId == turnId) }
        if (_state.value.transcript.none(open)) return
        _state.update { state -> state.copy(transcript = state.transcript.map { if (open(it)) it.copy(final = true) else it }) }
        persistTranscript()
    }

    /**
     * Persists the finished turns so the conversation survives restarts (the
     * counterpart of saveStoredTranscript in src/lib/persistence.ts). The relay
     * may leave `final` out of a partial, which then counts as final here, so a
     * finished turn can still grow: the turns themselves are compared, and only
     * an update that changes none of them skips the disk write.
     */
    private fun persistTranscript() {
        val owner = transcriptOwnerId ?: return
        val finals = _state.value.transcript.filter { it.final }.takeLast(TRANSCRIPT_CAP)
        if (finals == persistedTranscript) return
        persistedTranscript = finals
        prefs.edit().putString("$KEY_TRANSCRIPT_PREFIX$owner", encodeStoredTranscript(finals)).apply()
    }

    // ---- ADAS hazard alerts ------------------------------------------------

    /**
     * A proactive ADAS alert: cut any in-progress agent speech so the warning is
     * heard immediately, surface the banner, speak it, then auto-clear it.
     */
    data class SyntheticHazardPlayback(
        val hazardGeneration: Int,
        val before: PcmPlayer.PlaybackDiagnostics,
        val after: PcmPlayer.PlaybackDiagnostics,
        val warningText: String,
        val voiceGender: String,
        val threat: String,
        val warningSessionEpoch: Long
    )

    @Volatile
    var syntheticHazardPlayback: SyntheticHazardPlayback? = null
        private set

    private fun handleHazardAlert(alert: AgentEvent.HazardAlert, sourceSocket: WebSocket) {
        val owner = lifecycle.current() ?: return
        // Nothing talks over a crash incident (its screen is on top and its lines are being said), nor over
        // a crash line said after one. The warning sounds under the speech gate, with the warning audio's own
        // lock inside it, and is looked for again there: a line that began in between is never cut, never talked over.
        if (crash.controller.active || crashLineSpeaking()) return
        deviceScope.launch { if (sourceSocket === webSocket) environment.onAssistantSpeaking() }
        synchronized(speechGate) {
            warningAudio.withCurrentOwner(owner, { sourceSocket === webSocket && lifecycle.accepts(owner) }) {
                if (!lifecycle.accepts(owner) || crash.controller.active || crashLineSpeaking()) return@withCurrentOwner
                val text = "${alert.message} ${alert.advice}"
                val gender = _state.value.voiceGender.wire
                val before = if (BuildConfig.DEBUG && syntheticCapture) player.playbackDiagnostics() else null
                if (alert.interrupt) stopAgentSpeech()
                hazardAlertGeneration += 1
                if (before != null) {
                    syntheticHazardPlayback = SyntheticHazardPlayback(hazardAlertGeneration, before, player.playbackDiagnostics(),
                        text, gender, alert.threat, warningAudio.diagnostics().sessionEpoch)
                }
                val generation = hazardAlertGeneration
                _state.update {
                    it.copy(hazardAlert = alert, turnState = TurnState.SPEAKING, statusText = "⚠️ ${alert.label}")
                }
                try {
                    tts?.stop()
                    // English mode: speak the event's English message with device TTS (the bundled clips are
                    // Chinese). If TTS is unavailable, fall through to the clip so a warning is never silent.
                    val spokenByTts = hazardSpeechPath(Localization.language, alert.message) == HazardSpeech.DEVICE_TTS &&
                        ttsSpeak(alert.message, utteranceId = if (syntheticCapture) "synthetic-hazard-$generation" else "max-reply")
                    if (spokenByTts) {
                        warningAudio.stop()
                    } else if (!warningAudio.play(alert.threat, text, gender, generation, owner)) {
                        check(!warningAudio.isKnown(alert.threat, text, gender)) {
                            "Prepared bundled safety warning is unavailable"
                        }
                        // Unknown future vocabulary must never substitute a different bundled warning.
                        warningAudio.stop()
                        if (lifecycle.accepts(owner)) check(ttsSpeak(text,
                            utteranceId = if (syntheticCapture) "synthetic-hazard-$generation" else "max-reply")) {
                            "Device safety speech is unavailable"
                        }
                    }
                } catch (error: Exception) {
                    Log.w(TAG, "Safety warning playback failed", error)
                    if (lifecycle.accepts(owner)) _state.update { it.copy(statusText = tr(Str.STATUS_SAFETY_SOUND_FAILED)) }
                }
                scope.launch {
                    delay((alert.ttcSeconds + 2) * 1000L)
                    warningAudio.withCurrentOwner(owner, { sourceSocket === webSocket && lifecycle.accepts(owner) }) {
                        if (lifecycle.accepts(owner) && hazardAlertGeneration == generation) {
                            _state.update { it.copy(hazardAlert = null) }
                            deviceScope.launch { if (_state.value.turnState != TurnState.SPEAKING) environment.onAssistantQuiet() }
                        }
                    }
                }
            }
        }
    }

    // ---- speed ----------------------------------------------------------------

    /** Fresh phone GPS, else a mock relay's scenario speed, else unknown (see RideSpeed). */
    private fun currentSpeedKmh(): Double? = rideSpeed.current()

    /** Main thread: mirrors the effective speed into state and expires a GPS reading when it goes stale. */
    private fun publishSpeed() {
        _state.update { it.copy(speedKmh = currentSpeedKmh()) }
        speedExpiryJob?.cancel()
        val until = rideSpeed.freshUntilMs() ?: return
        speedExpiryJob = deviceScope.launch {
            delay((until - android.os.SystemClock.elapsedRealtime()).coerceAtLeast(0) + 1)
            _state.update { it.copy(speedKmh = currentSpeedKmh()) }
        }
    }

    // ---- typed turns and tool activity --------------------------------------

    /**
     * Sends a typed turn (text.input). The relay shows it as a final rider line
     * and the assistant answers aloud, so nothing is added to the transcript
     * here. False when the backend does not accept typed turns or the session
     * is not ready.
     */
    fun sendTextInput(text: String): Boolean {
        if (!socketOpen || typedInputMode(_state.value) != TypedInputMode.READY) return false
        val payload = buildTextInput(text) ?: return false
        if (webSocket?.send(payload) != true) return false
        // Typing interrupts like speaking does. The relay says so too, but an older one only while it is replying.
        stopAgentSpeech(sparingCrashLines = true)
        return true
    }

    private val imageLimiter = ImageInputLimiter()

    /**
     * Shows the model a picture (image.input): a JPEG as base64, already
     * scaled to fit. With [text] it is a typed turn with the picture attached;
     * without, the model sees it with the user's next turn. Null when it went
     * out, else why it did not.
     */
    fun sendImageInput(jpegBase64: String, text: String? = null): ImageRefusal? {
        if (!socketOpen || !imageInputReady(_state.value)) return ImageRefusal.NOT_READY
        val now = android.os.SystemClock.elapsedRealtime()
        imageLimiter.refusal(now)?.let { return it }
        val payload = buildImageInput(jpegBase64, text) ?: return ImageRefusal.TOO_LARGE
        if (webSocket?.send(payload) != true) return ImageRefusal.NOT_READY
        imageLimiter.sent(now)
        return null
    }

    // Live video: the newest camera frame is encoded and sent about once a second, off the main thread.
    // takesVideo reads the state, which holds the capabilities of the current session.started.
    private val video = LiveVideo<Bitmap>(
        connected = { socketOpen },
        takesVideo = { _state.value.capabilities.videoInput },
        send = { payload ->
            val socket = webSocket
            socket != null && videoPayloadGoes(payload, socket.queueSize()) && socket.send(payload)
        },
        encode = ::encodeVideoBitmap,
        now = { android.os.SystemClock.elapsedRealtime() }
    )
    private var videoJob: Job? = null

    /** Turns live video on. False when the session cannot take it now. */
    @Synchronized
    fun startVideo(): Boolean {
        if (!video.start()) return false
        _state.update { it.copy(videoActive = true) }
        videoJob?.cancel()
        videoJob = deviceScope.launch(Dispatchers.Default) {
            // Often, so the frame sent is a fresh one; LiveVideo keeps the pace.
            while (isActive) {
                video.sendNewest()
                delay(VIDEO_TICK_MS)
            }
        }
        return true
    }

    /** Turns live video off and tells the relay. Safe to call when it is off. */
    fun stopVideo() {
        video.stop()
        videoEnded()
    }

    // Turned on from the main thread, ended from there or from the socket's: one at a time.
    @Synchronized
    private fun videoEnded() {
        videoJob?.cancel()
        videoJob = null
        if (_state.value.videoActive) _state.update { it.copy(videoActive = false) }
    }

    /** The camera's newest frame, from its own thread. */
    fun offerVideoFrame(frame: Bitmap) = video.offer(frame)

    /** Main thread only, like the refresh job it schedules. */
    private fun showToolActivity(event: AgentEvent.ToolActivity) {
        val now = android.os.SystemClock.elapsedRealtime()
        val status = toolTracker.apply(event, now)
        _state.update { it.copy(toolStatus = status) }
        scheduleToolRefresh(now)
    }

    /** Re-reads the tracker when a failure line or a stale call expires, so the line never sticks. */
    private fun scheduleToolRefresh(now: Long) {
        toolRefreshJob?.cancel()
        val wait = toolTracker.nextExpiryIn(now) ?: return
        toolRefreshJob = deviceScope.launch {
            delay(wait)
            val later = android.os.SystemClock.elapsedRealtime()
            _state.update { it.copy(toolStatus = toolTracker.current(later)) }
            scheduleToolRefresh(later)
        }
    }

    private fun clearToolStatus() {
        toolRefreshJob?.cancel()
        toolTracker.clear()
        _state.update { it.copy(toolStatus = null) }
    }

    // ---- heat and battery saver ----------------------------------------------

    private fun onLoadNotice(notice: LoadNotice) {
        val text = loadNoticeText(notice)
        _state.update { it.copy(statusText = text) }
        // Heat warnings are spoken, queued behind any reply and never into a phone call.
        if (notice.spoken && !audioPaused) ttsSpeak(text, flush = false, utteranceId = "max-load")
    }

    /** Stops what the new load forbids; the voice session, crash detection and guidance keep running. */
    private fun shedLoad(load: DeviceLoad) {
        if (load.recordingMustStop && camera.isRecording.value) deviceScope.launch { camera.stopRecording() }
        if (!load.extrasAllowed) {
            music.stopOwnPlayback()
            hudCast.stop()
            deviceScope.launch { camera.setTorch(false) }
        }
    }

    // ---- focus, devices and network (SessionEnvironment) ----------------------

    /** Runs on the main thread; every entry point re-checks that a session is still current. */
    private inner class EnvironmentControls : SessionEnvironment.Controls {
        override fun pauseAudio() {
            if (lifecycle.current() == null) return
            audioPaused = true
            stopCapture()
            // A crash line carries on while the phone only rings; an answered call stops it (see checkCall).
            stopAgentSpeech(sparingCrashLines = true)
            checkCall()
            music.stopOwnPlayback()
            if (socketOpen) webSocket?.send(AUDIO_STOP_EVENT)
            _state.update {
                it.copy(audioPaused = true, voiceLevel = 0f,
                    statusText = tr(Str.STATUS_AUDIO_PAUSED, "name" to AssistantBranding.name))
            }
        }

        override fun resumeAudio(): Boolean {
            val generation = lifecycle.current() ?: return true
            audioPaused = false
            checkCall()
            // While a dead-mic episode is open the "microphone unavailable" status stays.
            _state.update {
                if (it.voiceCaptureDown) it.copy(audioPaused = false)
                else it.copy(audioPaused = false, statusText = tr(Str.STATUS_AUDIO_RESUMED, "name" to AssistantBranding.name))
            }
            return try {
                if (startCapture(generation) && transmitting && !micMuted) {
                    if (socketOpen) webSocket?.send(audioStart()) else audioStartPending = true
                }
                true
            } catch (error: Exception) {
                Log.w(TAG, "Mic restart after a pause failed", error)
                false
            }
        }

        // Another app taking the audio silences the agent, not a crash line.
        override fun silenceOutput() = stopAgentSpeech(sparingCrashLines = true)
        override fun audioYielded() {
            if (lifecycle.current() == null) return
            val text = tr(Str.STATUS_AUDIO_YIELDED, "name" to AssistantBranding.name)
            _state.update { it.copy(statusText = text) }
            if (!audioPaused) ttsSpeak(text, flush = false, utteranceId = "max-focus")
        }

        override val relayConnected: Boolean get() = webSocket != null

        override fun rerouteAudio() {
            // The environment never calls this during a call; the router also refuses in call modes.
            if (lifecycle.current() == null) return
            val change = audioRouter.refreshRouting() ?: return
            _state.update { it.copy(bluetoothRouted = change.bluetooth) }
            // The relay session is untouched; only capture moves to the new device.
            if (change.changed && captureRunning && !restartCapture()) environment.onCaptureStartFailed()
        }

        override fun restartCapture(): Boolean {
            val generation = lifecycle.current() ?: return true
            if (audioPaused || !_state.value.handsFree) return true
            return try {
                stopCapture()
                startCapture(generation)
                true
            } catch (error: Exception) {
                Log.w(TAG, "Mic restart failed", error)
                runCatching { stopCapture() }
                false
            }
        }

        override fun voiceCaptureLost() {
            if (lifecycle.current() == null) return
            runCatching { stopCapture() }
            _state.update {
                it.copy(voiceCaptureDown = true, voiceLevel = 0f,
                    statusText = tr(Str.STATUS_VOICE_DOWN, "name" to AssistantBranding.name))
            }
            // Said once, through whatever output still works; crash detection stays armed.
            ttsSpeak(tr(Str.STATUS_VOICE_DOWN, "name" to AssistantBranding.name), flush = false, utteranceId = "max-mic")
        }

        override fun voiceCaptureRestored() {
            if (lifecycle.current() == null) return
            _state.update {
                it.copy(voiceCaptureDown = false, statusText = tr(Str.STATUS_AUDIO_RESUMED, "name" to AssistantBranding.name))
            }
        }

        override fun replaceSocket() {
            if (lifecycle.current() == null || webSocket == null) return
            if (_state.value.handsFree) restartSession() else {
                // Crash-alarm tail: drop the silent socket and connect again directly.
                webSocket?.cancel()
            }
        }

        override fun reconnectNow() {
            if (lifecycle.current() == null) return
            // Only called with no socket: an open one is never restarted over a
            // network change (it fails on its own if the network took it down).
            if (webSocket != null) return
            reconnectJob?.cancel()
            connect()
        }

        override fun waitForNetwork() {
            if (lifecycle.current() == null) return
            reconnectJob?.cancel()
            _state.update { it.copy(statusText = tr(Str.STATUS_WAITING_NETWORK)) }
        }
    }

    /** Synthetic QA only: its injected capture has no retries to wait for. */
    private fun endForCaptureFailure() {
        if (!_state.value.handsFree) return
        stop()
        _state.update {
            it.copy(connection = ConnectionState.DEGRADED, statusText = tr(Str.STATUS_MIC_INTERRUPTED))
        }
    }

    // ---- speech output -----------------------------------------------------

    /**
     * Barge-in: silence whatever the agent is currently saying. With [sparingCrashLines] (the rider
     * speaking, or hands-free ending) a crash line being said is left to finish; nothing else speaks
     * through the phone's voice during an incident. Under the speech gate: a crash line that is being
     * started just now is marked there first, so it is spared, and what was played just before is stopped.
     */
    private fun stopAgentSpeech(sparingCrashLines: Boolean = false) = synchronized(speechGate) {
        if (speechStopCutsTts(sparingCrashLines, crashLineSpeaking = crashLineSpeaking())) { tts?.stop(); crashLines.clear() }
        warningAudio.stop()
        player.stopPlayback()
        // Over WebRTC the relay holds the speech still to come: it is told to drop it.
        (webSocket as? WebRtcRelaySocket)?.clearSpeech()
        if (transmitting) {
            _state.update { it.copy(turnState = TurnState.LISTENING, statusText = tr(Str.STATUS_INTERRUPTED, "name" to AssistantBranding.name)) }
        }
    }

    /**
     * A crash line: said over anything else of ours, after any crash line still being said, and kept to the
     * end. While the phone is off-hook in a call it is held, and said once the call is over.
     */
    private fun speakCrashLine(text: String) {
        // The "may not know" line belongs to its notice, never to an incident: it can come due during a later
        // one, and is said once no incident is open, while its notice stands.
        giveOrHoldCrashLine(CrashLine(text, incidentSerial.takeIf { crash.controller.active && text != tr(Str.CRASH_CANCEL_UNCONFIRMED) }))
        // After the line is given or held: the watch starts at once and stops when nothing needs it.
        watchCalls()
    }

    /** While the phone is off-hook in a call the line is held for after it; else it is said (behind one still being said). */
    private fun giveOrHoldCrashLine(line: CrashLine) { if (callOffHook || phoneOffHook()) holdForCall(line) else sayCrashLine(line) }

    /** Under the speech gate: the voice has one crash line at a time, and a line that comes before it is done waits. */
    private fun sayCrashLine(line: CrashLine) = synchronized(speechGate) {
        if (crashLineSpeaking()) waitingCrashLines += line else giveCrashLineToVoice(line)
    }

    /** Under the speech gate, from the mark on: nothing of ours sounds over the line from the moment it is marked. */
    private fun giveCrashLineToVoice(line: CrashLine) {
        stopAgentSpeech(sparingCrashLines = true)
        readAloud.stop()
        if (music.state.value.playing) music.stopPlayback()
        val id = "$CRASH_UTTERANCE_PREFIX${++crashLineCount}"
        crashLines += id; crashLineTexts[id] = line; crashLineBegun = null
        crashLineProgressAt = android.os.SystemClock.elapsedRealtime()
        if (!ttsSpeak(line.text, utteranceId = id)) crashLineEnded(id)
    }

    /**
     * From the voice's own thread, or from the main one when the voice refuses a line: the line is no longer
     * being said. The next one, if it waits, is given from the main thread, where lines are given.
     */
    private fun crashLineEnded(utteranceId: String?) {
        synchronized(speechGate) {
            if (crashLineBegun == utteranceId) crashLineBegun = null
            crashLines.remove(utteranceId); crashLineTexts.remove(utteranceId)
            crashLineProgressAt = android.os.SystemClock.elapsedRealtime()
            if (waitingCrashLines.isEmpty() || crashLines.isNotEmpty()) return
        }
        deviceScope.launch { nextCrashLine() }
    }

    /** Gives the voice the next waiting crash line, if it has none. Main thread. */
    private fun nextCrashLine() = synchronized(speechGate) {
        if (crashLines.isNotEmpty() || waitingCrashLines.isEmpty()) return
        // The voice's own callback can release a line between two watch ticks: a call that has just
        // started holds what waits, exactly as it holds a line that comes due during it.
        if (callOffHook || phoneOffHook()) {
            val waiting = waitingCrashLines.toList()
            waitingCrashLines.clear()
            waiting.forEach(::holdForCall)
            return
        }
        giveCrashLineToVoice(waitingCrashLines.removeAt(0))
    }

    /**
     * Whether a crash line is being said or waits for the voice. When the voice has reported no crash line
     * done for [CRASH_LINE_MAX_MS] the line it has is given up and the next one is said, so a voice engine
     * that drops its callbacks cannot silence the app for good.
     */
    private fun crashLineSpeaking(): Boolean = synchronized(speechGate) {
        if (crashLines.isEmpty() && waitingCrashLines.isEmpty()) return false
        if (android.os.SystemClock.elapsedRealtime() - crashLineProgressAt > CRASH_LINE_MAX_MS) {
            // Only the line the voice never finished is given up; what waits behind it is said next.
            crashLines.clear(); crashLineTexts.clear(); crashLineBegun = null
            crashLineProgressAt = android.os.SystemClock.elapsedRealtime()
            if (waitingCrashLines.isNotEmpty()) deviceScope.launch { nextCrashLine() }
        }
        crashLines.isNotEmpty() || waitingCrashLines.isNotEmpty()
    }

    /**
     * The incident was called off: its crash lines stop, the one being said and those waiting, and none of
     * them is held for after a call. A line said after an earlier incident, which this one found waiting, is
     * said now that no incident is open, while its notice still stands; one of those already begun is left to finish.
     */
    private fun hushCrashLines() = synchronized(speechGate) {
        heldCrashLines.removeAll { it.incident != null }
        waitingCrashLines.removeAll { it.incident != null }
        if (crashLines.firstOrNull()?.let { crashLineTexts[it] }?.incident != null) {
            tts?.stop(); crashLines.clear(); crashLineTexts.clear(); crashLineBegun = null
        }
        sayLinesHeldForTheIncident()
        nextCrashLine()
    }

    /**
     * Lines said after an earlier incident, held while this one was open: said now, each once, while their
     * notice still stands. Main thread, once no incident is open.
     */
    private fun sayLinesHeldForTheIncident() {
        val held = heldForIncident.toList()
        heldForIncident.clear()
        for (line in held) if (crash.ui.value.notice != null) { giveOrHoldCrashLine(line); watchCalls() }
    }

    /**
     * A line said after an earlier incident (the "may not know" line, usually) is not heard over this one. One
     * that has not begun is held for after the incident: nothing of it has been heard, so the voice is told to
     * forget it. One already begun is left to finish, and the check-in waits for it. Main thread, once the
     * check-in has begun and before its line is given.
     */
    private fun holdLinesOfEarlierIncidents() = synchronized(speechGate) {
        heldForIncident += waitingCrashLines.filter { it.incident == null }
        waitingCrashLines.removeAll { it.incident == null }
        // One a call is holding is not said into this incident when that call ends either.
        heldForIncident += heldCrashLines.filter { it.incident == null }
        heldCrashLines.removeAll { it.incident == null }
        val id = crashLines.firstOrNull() ?: return
        val line = crashLineTexts[id] ?: return
        if (line.incident != null || crashLineBegun != null) return
        heldForIncident += line
        tts?.stop(); crashLines.clear(); crashLineTexts.clear(); crashLineBegun = null
    }

    // The communication mode is Max's own only when its router put the phone in it (released when hands-free
    // ends); a call in another app that uses that mode, including one Max started in, is a call like any other.
    private fun phoneOffHook(): Boolean = runCatching { isOffHookMode(audioManager.mode, own = audioRouter.ownsCommunicationMode) }.getOrDefault(false)

    private fun holdForCall(line: CrashLine) { if (heldCrashLines.none { it.text == line.text }) heldCrashLines += line }

    /**
     * Watches for a phone call while the crash lines need it: an incident open, a crash line being said, or
     * one held. Ringing is not a call: the lines and the siren carry on until the rider answers.
     */
    private fun watchCalls() {
        if (callWatch?.isActive == true) return
        callWatch = deviceScope.launch {
            while (isActive) {
                checkCall()
                // Read every tick, not only when the incident is over: a voice that never finishes a line
                // is given up on it after a minute, during an incident too, and the next line goes to it.
                val speaking = crashLineSpeaking()
                if (!callOffHook && !crash.controller.active && !speaking && heldCrashLines.isEmpty()) break
                delay(CALL_WATCH_MS)
            }
        }
    }

    /**
     * The phone went off-hook: the crash lines being said and waiting stop and are held. It went back on-hook:
     * what was held is said, each line once, if it still stands (its incident still open, or for the line
     * said after an incident, its notice still up).
     */
    private fun checkCall() = synchronized(speechGate) {
        val offHook = phoneOffHook()
        if (offHook == callOffHook) return
        callOffHook = offHook
        if (offHook) {
            val cut = crashLines.mapNotNull { crashLineTexts[it] } + waitingCrashLines
            waitingCrashLines.clear()
            if (crashLines.isNotEmpty()) tts?.stop()
            crashLines.clear(); crashLineTexts.clear(); crashLineBegun = null
            cut.forEach(::holdForCall)
            return
        }
        val held = heldCrashLines.toList()
        heldCrashLines.clear()
        for (line in held) {
            if (line.incident == null) {
                // A line said after an incident is not said into a later one: it waits for it, while its notice stands.
                if (crash.controller.active) heldForIncident += line else if (crash.ui.value.notice != null) sayCrashLine(line)
                continue
            }
            if (crash.controller.active && line.incident == incidentSerial) sayCrashLine(line)
        }
        nextCrashLine()
    }

    /**
     * A check-in has begun (the rule both phone apps follow): every device command still being carried
     * out that the incident table refuses is abandoned and answered `denied` / `crash.incident` (its late
     * completion does nothing); a permission prompt a command waits on is refused; a destination
     * awaiting confirmation is not confirmed; and music the app is playing is paused, not resumed.
     */
    private fun incidentStarted() {
        incidentSerial += 1
        watchCalls()
        // A line of an earlier incident that has not begun is not heard over this one (see [holdLinesOfEarlierIncidents]).
        holdLinesOfEarlierIncidents()
        deviceActions.incidentStarted()
        val phase = crash.controller.state.phase
        val refused = commandsInFlight.values.filter { incidentHandling(it.event.action, it.event.args, phase) == IncidentHandling.REFUSE }
        for (command in refused) {
            commandsInFlight.remove(command.event.commandId)
            abandonedCommands += command.event.commandId
            if (command.source === webSocket) command.source.send(DeviceResult.denied(CRASH_INCIDENT).json(command.event.commandId))
        }
        synchronized(abandonedCommands) { while (abandonedCommands.size > 512) abandonedCommands.remove(abandonedCommands.first()) }
        navController.abandonStart()
        refused.forEach { it.job.cancel() }
        music.stopPlayback()
    }

    /**
     * Device-TTS speech, generalized to take a queueing mode: `flush = true` (agent replies, ADAS hazards)
     * cuts whatever is currently queued; `flush = false` (nav far/near prompts) appends behind it instead,
     * so a turn-by-turn prompt never cuts an in-flight agent reply. Under the speech gate: a line of ours
     * may begin, or be queued, only while no crash line is being said.
     */
    private fun ttsSpeak(text: String, flush: Boolean = true, utteranceId: String = "max-reply"): Boolean = synchronized(speechGate) {
        val engine = tts ?: return false
        if (!ttsReady || text.isBlank()) return false
        // While an incident is open or a crash line is being said only crash lines are said: a heat warning or
        // a focus or microphone note is dropped, not queued.
        if (!crashLineSpoken(utteranceId, crash.controller.active || crashLineSpeaking())) return false
        if (engine.setLanguage(ttsLocaleFor(text)) < 0) return false
        engine.speak(text, if (flush) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD, null, utteranceId) == TextToSpeech.SUCCESS
    }

    // ---- NavSpeaker (NavigationController's speech + hazard-suppression seam) ----

    /** Read-only: NavigationController checks this before speaking a
     *  maneuver prompt (a suppressed prompt is DROPPED, not queued — see
     *  NavSpeaker's doc). Never calls back into navController — onFix holds
     *  NavigationController's lock across this whole speaker path, so any
     *  such call would deadlock. */
    override val hazardActive: Boolean
        get() = _state.value.hazardAlert != null

    /** Pre-route locating feedback is visible in the UI. Route prompts use
     *  sendRelayPrompt so only MAX's selected relay voice reaches playback. */
    override fun speak(text: String, interrupt: Boolean) {
        _state.update { it.copy(statusText = text) }
    }

    // ---- location ----------------------------------------------------------

    /**
     * The newest cached fix no older than [maxAgeMs] and no coarser than [maxAccuracyM]; null without permission.
     * The defaults suit a session start, whose continuous stream supplies later fixes. Never logged.
     */
    @SuppressLint("MissingPermission")
    private fun lastKnownFix(maxAgeMs: Long = 15_000, maxAccuracyM: Float = 100f): Pair<Double, Double>? {
        if (!hasLocationPermission()) return null
        return runCatching {
            val manager = context.getSystemService(LocationManager::class.java) ?: return@runCatching null
            listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER, LocationManager.PASSIVE_PROVIDER)
                .mapNotNull { provider -> runCatching { manager.getLastKnownLocation(provider) }.getOrNull() }
                .filter {
                    val age = android.os.SystemClock.elapsedRealtimeNanos() - it.elapsedRealtimeNanos
                    age in 0..maxAgeMs * 1_000_000 && it.hasAccuracy() && it.accuracy in 0f..maxAccuracyM
                }.maxByOrNull { it.elapsedRealtimeNanos }?.let { it.latitude to it.longitude }
        }.getOrNull()
    }

    /**
     * One current-location request for a text chat: coarse is fine, up to [ONE_SHOT_FIX_MS]. No stream, no service,
     * no prompt. Answers once, with null when there is no permission, no provider or no fix in time. The returned
     * function cancels it, and then there is no answer.
     */
    @SuppressLint("MissingPermission")
    private fun oneShotFix(onFix: (Pair<Double, Double>?) -> Unit): () -> Unit {
        val manager = if (hasLocationPermission()) context.getSystemService(LocationManager::class.java) else null
        val provider = manager?.let {
            listOf(LocationManager.NETWORK_PROVIDER, LocationManager.GPS_PROVIDER)
                .firstOrNull { name -> runCatching { it.isProviderEnabled(name) }.getOrDefault(false) }
        }
        if (manager == null || provider == null) { onFix(null); return {} }
        val cancellation = android.os.CancellationSignal()
        val done = java.util.concurrent.atomic.AtomicBoolean()
        val deliver = { location: android.location.Location? ->
            if (done.compareAndSet(false, true)) onFix(location?.let { it.latitude to it.longitude })
        }
        val timeout = scope.launch { delay(ONE_SHOT_FIX_MS); cancellation.cancel(); deliver(null) }
        runCatching {
            if (android.os.Build.VERSION.SDK_INT >= 30) {
                manager.getCurrentLocation(provider, cancellation, context.mainExecutor) { location -> deliver(location) }
            } else {
                val listener = android.location.LocationListener { location -> deliver(location) }
                manager.requestSingleUpdate(provider, listener, android.os.Looper.getMainLooper())
                cancellation.setOnCancelListener { runCatching { manager.removeUpdates(listener) } }
            }
        }.onFailure { timeout.cancel(); deliver(null) }
        return { done.set(true); timeout.cancel(); cancellation.cancel() }
    }

    private suspend fun resolveLocation(): Pair<Double, Double>? = withContext(Dispatchers.IO) { lastKnownFix() }

    @SuppressLint("MissingPermission")
    private suspend fun resolveCrashLocation(): Pair<Double, Double>? = withContext(Dispatchers.IO) {
        if (!hasLocationPermission()) return@withContext null
        val manager = context.getSystemService(LocationManager::class.java) ?: return@withContext null
        listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER).mapNotNull {
            runCatching { manager.getLastKnownLocation(it) }.getOrNull()
        }.filter { android.os.SystemClock.elapsedRealtimeNanos() - it.elapsedRealtimeNanos in 0..30_000_000_000L }
            .maxByOrNull { it.elapsedRealtimeNanos }?.let { it.latitude to it.longitude }
    }

    private fun hasLocationPermission(): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED

    /** navigation.start's permission gate — deliberately FINE-only, unlike
     *  [hasLocationPermission] above (which also accepts COARSE for the
     *  best-effort weather fix). LocationManagerSource requests only
     *  GPS_PROVIDER and itself requires FINE; a COARSE-accepting check here
     *  would report permission granted while the location stream silently
     *  never starts, so navigation.start would time out after
     *  firstFixTimeoutMillis and answer unsupported/route.unavailable
     *  instead of the truthful denied/permission.location. */
    private fun hasFineLocationPermission(): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED
}

/** Process-wide owner of the single AgentSession instance. */
object AgentSessionHolder {
    @Volatile
    private var session: AgentSession? = null

    fun get(context: Context): AgentSession =
        session ?: synchronized(this) {
            session ?: AgentSession(
                context.applicationContext,
                CoroutineScope(SupervisorJob() + Dispatchers.Default)
            ).also { session = it }
        }

    /**
     * Tests only: ends the shared session (hands-free, an open incident, cancels on their way) and
     * forgets it, so the next [get] builds a clean session and crash controller. Call on the main thread.
     */
    internal fun resetForTest() {
        val old = synchronized(this) { session.also { session = null } } ?: return
        old.shutDownForTest()
    }
}

/** How a hazard warning is voiced: the bundled Chinese clip, or the event's English message through device TTS. */
internal enum class HazardSpeech { CLIP, DEVICE_TTS }

internal fun hazardSpeechPath(language: io.github.henrycooper86.max.ui.AppLanguage, message: String): HazardSpeech =
    if (language == io.github.henrycooper86.max.ui.AppLanguage.EN && message.isNotBlank()) HazardSpeech.DEVICE_TTS else HazardSpeech.CLIP

/** Statuses a relay uses to say "try again" for a refused upgrade (docs/protocol.md, Refusals). */
internal fun upgradeRefusalIsTemporary(status: Int): Boolean = status == 408 || status == 429 || status in 500..599

/** The TTS voice for a line of text: any Han character selects Chinese, otherwise US English. */
internal fun ttsLocaleFor(text: String): Locale =
    if (detectLanguage(text) == "zh") Locale.SIMPLIFIED_CHINESE else Locale.US

/**
 * A relay close that ends hands-free instead of reconnecting, and how the HUD is left
 * (docs/protocol.md, Close codes; shouldReconnect in sdk/src/protocol.ts). Reconnecting
 * with the same account would only be refused again. Mirrors FinalRelayClose in
 * ios/.../AgentSession.swift.
 */
internal enum class FinalRelayClose(val status: Str, val authRequired: Boolean = false) {
    /** 4001: the session sat idle, or the relay ended the conversation without saying so first. */
    IDLE_ENDED(Str.STATUS_IDLE_ENDED),
    /** 4003: the account's voice minutes are used up until next month. */
    MINUTES_USED_UP(Str.STATUS_MINUTES_USED_UP),
    /** 1008: the relay refused the credentials (signed out, expired or revoked). */
    CREDENTIALS_REJECTED(Str.STATUS_SIGN_IN_AGAIN, authRequired = true),
    /** session.ended: the assistant ended a finished conversation. */
    ENDED_BY_AGENT(Str.STATUS_ENDED_BY_AGENT),
    /** session.ended: the conversation reached its maximum duration. */
    ENDED_AT_MAX_DURATION(Str.STATUS_ENDED_AT_MAX_DURATION),
    /** session.ended with a reason this build does not know (a newer relay's). */
    ENDED(Str.STATUS_ENDED);

    /** A conversation that ended is not a failure; the refused closes are. */
    val failed: Boolean get() = this == MINUTES_USED_UP || this == CREDENTIALS_REJECTED

    companion object {
        /**
         * The final close a code stands for, or null when the reconnect budget decides.
         * Only an idle close is not final under a crash incident: reconnecting keeps a voice
         * session up for the check-in's spoken answer. Used-up minutes end the voice session
         * for good (the alert then goes to the relay's HTTP endpoint, which minutes do not
         * limit), and refused credentials would be refused on every path, so reconnecting
         * gains nothing for either.
         */
        fun from(closeCode: Int, crashActive: Boolean): FinalRelayClose? = when (closeCode) {
            AgentSession.IDLE_CLOSE_CODE -> IDLE_ENDED.takeUnless { crashActive }
            AgentSession.USAGE_LIMIT_CLOSE_CODE -> MINUTES_USED_UP
            AgentSession.UNAUTHORIZED_CLOSE_CODE -> CREDENTIALS_REJECTED
            else -> null
        }

        /**
         * The final close a session.ended event announces, or null when the close that follows it
         * should still go to the reconnect budget: under a crash incident the alert needs the
         * relay, as with a bare idle close. Only the reasons this build knows are worded; the
         * relay's own text is never shown.
         */
        fun forSessionEnd(reason: String, crashActive: Boolean): FinalRelayClose? = when (reason) {
            "idle" -> IDLE_ENDED
            "agent" -> ENDED_BY_AGENT
            "max_duration" -> ENDED_AT_MAX_DURATION
            else -> ENDED
        }.takeUnless { crashActive }
    }
}

/**
 * A sign-in the relay's refusal asks for: the relay and credential it refused, and whether the refusal
 * ended a running hands-free session (only then does hands-free start again after the sign-in).
 */
data class SignInRequest(val refused: io.github.henrycooper86.max.crash.CrashRoute, val endedHandsFree: Boolean)

/** Whether the phone's voice says [utteranceId] now: while an incident is open or a crash line is being said, only crash lines. */
internal fun crashLineSpoken(utteranceId: String, crashLinesOnly: Boolean): Boolean = !crashLinesOnly || utteranceId.startsWith(CRASH_UTTERANCE_PREFIX)

/**
 * Plays assistant audio unless [muted] says by then that it may not sound (an incident open, a crash line
 * being said, audio paused). The check and the play are one step under the session's [gate], which a crash
 * line's start takes too: a line that begins in between has stopped what was just played, or keeps it from
 * being played.
 */
internal inline fun playAgentAudio(gate: Any, muted: () -> Boolean, play: () -> Unit): Unit = synchronized(gate) { if (!muted()) play() }

/** The utterance ids of crash lines. */
internal const val CRASH_UTTERANCE_PREFIX = "max-crash-"

/** The longest a crash line counts as being said without its voice saying it is done. */
internal const val CRASH_LINE_MAX_MS = 60_000L

/** How often the phone's call state is looked at while the crash lines need it. */
internal const val CALL_WATCH_MS = 500L

/**
 * After WebRTC could not be used, how long a session keeps to the WebSocket before a reconnect tries WebRTC again (as
 * the web SDK does): a network that blocks UDP costs a reconnect the WebRTC connect timeout at most once a minute.
 */
internal const val WEBRTC_RETRY_AFTER_MS = 60_000L

/** Whether stopping speech stops the phone's voice: a crash line being said is spared when asked to be. */
internal fun speechStopCutsTts(sparingCrashLines: Boolean, crashLineSpeaking: Boolean): Boolean = !(sparingCrashLines && crashLineSpeaking)

/** The command a device.result answers, or null when it names none. */
internal fun deviceResultCommandId(result: String): String? =
    runCatching { org.json.JSONObject(result).optString("commandId").ifEmpty { null } }.getOrNull()

/** The pair crash events bound to this relay and credential carry. */
internal val RelayEndpoint.crashRoute: io.github.henrycooper86.max.crash.CrashRoute
    get() = io.github.henrycooper86.max.crash.CrashRoute(url, token)

/**
 * What the rider said, for the crash check-in and the navigation confirmation: final transcripts only.
 * A partial hypothesis of the check-in line heard back starts with the bare answer ("我没事", "I'm OK").
 */
internal fun crashReplyText(event: AgentEvent.Transcript): String? =
    event.text.takeIf { event.speaker == Speaker.RIDER && event.final }
