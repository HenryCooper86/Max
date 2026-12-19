import Foundation
import AVFoundation
import CoreLocation
import Combine
import UIKit

/// Owns one hands-free voice session end to end: relay WebSocket, mic streaming,
/// voice playback, audio routing, TTS fallback, and the HUD state. This is the
/// iOS counterpart of android/.../AgentSession.kt and the useHelmetAgent hook in
/// src/main.tsx. An ObservableObject so the SwiftUI HUD re-renders on state change.
final class AgentSession: NSObject, ObservableObject {

    struct State: Equatable {
        var handsFree = false
        var connection: ConnectionState = .offline
        /// The session's audio goes over WebRTC (docs/webrtc.md), not the WebSocket.
        var overWebRTC = false
        var statusText = L("conn.offline")
        var provider = ""
        var isLive = false
        /// Provider capabilities advertised by session.started (mirror of
        /// ProviderCapabilities in shared/agent.ts). Defaults match the web's
        /// DEFAULT_CAPABILITIES (all off) until the relay reports the real set.
        var capabilities = ProviderCapabilities()
        /// The camera is on and the assistant is being sent what it shows.
        var liveVideo = false
        /// Live video comes from the back camera, not the front one.
        var liveVideoBackCamera = false
        var turnState: TurnState = .idle
        /// Mic muted mid-session: the relay stays open and Max can keep speaking,
        /// but rider audio frames are withheld (ChatGPT-style mute).
        var micMuted = false
        var voiceGender: VoiceGender = .female
        /// The listener's own speaking style; nil follows the owner's (`/health` assistant.voiceStyle).
        var voicePersonality: VoicePersonality?
        var voiceLevel: Float = 0
        /// Voice backend id the rider picked (relay `/health.voice.providers`),
        /// sent as `voiceProvider` in session.start. Nil = relay default.
        var voiceProvider: String? = UserDefaults.standard.string(forKey: "voice_provider")
        var latencyMs = 0
        var transcript: [TranscriptItem] = []
        var weather: Weather? = nil
        var rideContext = RideContext()
        var sessionMemory = SessionMemory()
        var telemetry: Telemetry? = nil
        var bluetoothRouted = false
        /// The active ADAS hazard alert, shown as a banner until it auto-clears.
        var hazardAlert: HazardAlert? = nil
        /// Live guidance, or nil when not navigating. Cleared on session start.
        var guidance: GuidanceState? = nil
        /// True while a video is recording; drives the HUD indicator.
        var recording = false
        /// When the current recording began, for the elapsed timer.
        var recordingStartedAt: Double? = nil
        /// Bumped by a `gallery.open` command so the UI presents the gallery.
        var galleryRequestToken = 0
        /// False until the first ride.context event.
        var hasRideContext = false
        /// The ride speed the safety gates use (fresh GPS, else a relay value
        /// that was actually sent), nil when unknown. Refreshed on every fix.
        var speedKmh: Double? = nil
        /// Guided demo ride: the mock provider auto-tours the scenario catalog.
        var guidedDemo = false
        /// The relay refused the credentials — HTTP 401 on the upgrade, or close
        /// code 1008 once connected — so a login (or token) is required. The UI
        /// opens the account settings when this flips on.
        var authRequired = false
        /// A sign-in asked for now may restart hands-free by itself: only when
        /// the refusal ended a running session (a 401 upgrade, a 1008), never
        /// for a refused crash POST.
        var authRequiredRestartsHandsFree = false
        /// The relay and credential the sign-in is asked for because they were refused.
        var authRequiredCredential: CrashRelayEndpoint?
        /// Transcript ids above this floor belong to the CURRENT relay session
        /// and may be flagged via turn.feedback (the relay matches inside its
        /// live session transcript, so a restored/previous-session turn could
        /// tag the wrong turn). Int.max = nothing flaggable (offline).
        var feedbackFloorId = Int.max
        /// Crash-detection UI phase, owned entirely by CrashController.onUIChange.
        var crashPhase: CrashUIPhase = .hidden
        /// A call, Siri or another app took the audio; capture and playback are
        /// paused while the relay session stays open.
        var audioInterrupted = false
        /// Recovery after an interruption or route change gave up; the rider
        /// has to restart hands-free.
        var audioRecoveryFailed = false
        /// The relay dropped while the phone had no network at all; reconnect
        /// waits for the network instead of spending its retry budget.
        var networkWaiting = false
        /// A relay-side tool (a lookup) is running for the current turn.
        var toolActivityBusy = false
        /// The assistant's agent the conversation is with (agent.changed); nil until the
        /// relay names one, so nil while it is with the one every conversation starts with.
        var activeAgent: String? = nil
        /// Said once a hands-free session when the relay speaks a newer protocol than this
        /// app (docs/protocol.md, Versions), and kept for 设置 → 诊断.
        var protocolWarning: String? = nil
        /// A short-lived line for the HUD (device heat, Low Power Mode).
        var transientNotice: String? = nil
        /// The phone is critically hot: decorative animation stops too.
        var thermalShedding = false
        /// Human-readable coordinates for the active incident, or nil.
        var crashLocationText: String?
        /// A cancel owed to the emergency contact did not reach them: the
        /// contact may not know the rider is safe. Shown on the main screen
        /// until that cancel lands or the rider dismisses it.
        var crashCancelNotice: String?
        /// Counts each time the rider is told: the same text for a second
        /// incident is announced again.
        var crashCancelNoticeSerial = 0

        // MARK: text chat (typing to the assistant with no voice session)

        /// A text chat's socket is open or opening. Never the same as `handsFree`: a text
        /// chat has no microphone, no audio session and no spoken reply.
        var textChatActive = false
        /// Typed messages not yet echoed back by the relay, oldest first.
        var textOutbox: [TextOutboxItem] = []
        /// A text message went out and its answer has not finished: the assistant is thinking.
        var awaitingReply = false
        /// The last problem with the text chat (the relay's `error`, a refusal), shown in the chat.
        var textNotice: String? = nil
        /// The transcript item being read aloud, if any.
        var readingAloudId: Int? = nil
        /// The reply whose speech is being fetched.
        var loadingAloudId: Int? = nil

        /// The text chat's answer can be stopped now: the relay takes `reply.stop`, its session has started, and
        /// everything typed has reached it (echoed). A message still queued or not yet echoed is not stoppable.
        var canStopReply: Bool {
            textChatActive && connection == .ready && capabilities.replyStop && awaitingReply
                && !textOutbox.contains { $0.status != .failed && !$0.echoed }
        }

        /// Whether the flag control should show for a transcript item at all
        /// (mirrors canFlagTurn in useHelmetAgent.ts). The connection check
        /// covers every disconnect path without each one resetting the floor.
        func canFlagTurn(_ item: TranscriptItem) -> Bool {
            let live = connection == .relay || connection == .provider || connection == .ready
            // The tester's flag belongs to a voice ride; a text chat has none.
            return live && !textChatActive && item.final && item.turnId != nil && item.feedback == nil && item.id > feedbackFloorId
        }

        /// 态势摘要 fusion: ride hazard + weather risk (fusedHazard in src/main.tsx).
        var fusedHazard: HazardLevel {
            combineHazardLevels(rideContext.hazardLevel, weather?.riskLevel ?? .normal)
        }
    }

    /// Mirrors MAX_RECONNECT_ATTEMPTS in src/main.tsx.
    static let maxReconnectAttempts = ReconnectPolicy.maxAttempts
    /// Past the normal give-up point, an active incident with an un-acked
    /// crash.alert keeps retrying at this slower, indefinite cadence instead
    /// of giving up — the alert queues and survives reconnect; the network
    /// is delivery-only, and an unconscious rider can't re-toggle hands-free.
    /// CrashController resends an un-acked alert on the same steps, over the
    /// socket or, while no session is started, by HTTP
    /// (`CrashController.alertRetryDelay(afterAttempts:)`).
    static let crashOutageRetryDelayS: TimeInterval = ReconnectPolicy.outageRetryDelayS

    /// Process-wide owner of the single session, mirroring AgentSessionHolder in
    /// android/.../AgentSession.kt.
    /// The app's own session: an owed crash cancel it records outlives the app.
    static let shared = AgentSession(owedCancelStore: UserDefaultsOwedCrashCancelStore())

    @Published private(set) var state = State()

    #if DEBUG
    func installAMapDeviceValidationGuidance(_ guidance: GuidanceState) {
        update { $0.guidance = guidance }
    }

    /// Screenshot aid (`--debug-chat-sample`): a short conversation, yesterday's and today's, in the Chat card.
    func installChatSample(now: Date = Date()) {
        let lines: [(Speaker, String, TimeInterval)] = [
            (.rider, "What's the weather like today?", -86_400 - 300),
            (.agent, "Clear and 20 degrees, with a light wind from the north. A good day for a ride.", -86_400 - 290),
            (.rider, "Any tips for today's ride?", -240),
            (.agent, "Check the tyre pressure before you set off, and plan a fuel stop every 150 km. More at https://example.com/riding/checklist.", -230),
            (.rider, "今天骑行有什么建议？", -60),
            (.agent, "出发前检查胎压，路上每 150 公里加一次油。", -50),
        ]
        let items = lines.enumerated().map { index, line in
            TranscriptItem(
                id: index + 1, turnId: "sample-\(index)", deliveryId: "sample-\(index)",
                at: now.addingTimeInterval(line.2), speaker: line.0, text: line.1, final: true, language: "en"
            )
        }
        update { $0.transcript = items }
    }

    /// XCTest-only synthetic capture source. Transport, event parsing, published
    /// HUD state and PCM playback use the same paths as a rider session.
    private var syntheticAudioQA = false
    private var qaReceivedPCMBytes = 0
    private var qaSpeechAttempts = 0
    private var qaSpeechStarts = 0
    private var qaNextHazardSpeechGeneration: Int?
    private var qaHazardUtterances: [ObjectIdentifier: (utterance: AVSpeechUtterance, generation: Int)] = [:]
    private var qaStartedHazardGenerations = Set<Int>()
    var syntheticAudioQAHazardSpeechStarts: Set<Int> { qaStartedHazardGenerations }
    var syntheticAudioQASpeech: (receivedPCMBytes: Int, attempts: Int, starts: Int, isSpeaking: Bool) {
        (qaReceivedPCMBytes, qaSpeechAttempts, qaSpeechStarts, synthesizer.isSpeaking)
    }
    var syntheticAudioQAEvent: ((String) -> Void)?
    var syntheticAudioQAHazardInterrupt: ((_ pendingBefore: Int, _ pendingAfter: Int, _ interruptionsBefore: Int, _ interruptionsAfter: Int, _ hazardGeneration: Int) -> Void)?
    var syntheticAudioQACaptureRunning: Bool { mic.syntheticAudioQARunning }
    var syntheticAudioQAOutputRunning: Bool { voiceEngine.isRunning }
    var syntheticAudioQAPlayback: (scheduledBytes: Int, playedBackBytes: Int, interruptedAudio: Int, pendingBytes: Int, discardedBytes: Int, playerArmed: Bool, nodePlaying: Bool) {
        player.syntheticAudioQASnapshot
    }

    func prepareSyntheticAudioQA() throws {
        precondition(!state.handsFree)
        syntheticAudioQA = true
        let outputSession = AVAudioSession.sharedInstance()
        try outputSession.setCategory(.playback, mode: .default, options: [.mixWithOthers])
        try outputSession.setActive(true)
        prepareOutput()
        voiceEngine.prepare()
        try voiceEngine.start()
        flushOutput()
    }

    func finishSyntheticAudioQA() {
        stop()
        releaseOutput()
        voiceEngine.stop()
        try? AVAudioSession.sharedInstance().setActive(false)
        syntheticAudioQAEvent = nil
        syntheticAudioQAHazardInterrupt = nil
        qaHazardUtterances.removeAll()
        qaNextHazardSpeechGeneration = nil
        syntheticAudioQA = false
    }

    @discardableResult
    func sendSyntheticAudioQAFrame(_ frame: Data) -> Bool {
        guard syntheticAudioQA, frame.count == MicStreamer.frameBytes,
              let target = micSendTarget() else { return false }
        sendMicFrame(frame, on: target)
        return true
    }

    /// Local ordering regression uses the identical transport dispatcher without
    /// opening a relay or enabling microphone/location capture.
    func deliverSyntheticAudioQAMessage(_ message: URLSessionWebSocketTask.Message) {
        precondition(syntheticAudioQA)
        dispatchReceivedMessage(message, accepts: { [weak self] in self?.syntheticAudioQA == true })
    }

    /// Drops the actual live WebSocket; the production receive/delegate close
    /// callbacks must observe the outage and reconnect without test intervention.
    func dropSyntheticAudioQATransport() {
        precondition(syntheticAudioQA)
        webSocket?.cancel(with: .goingAway, reason: nil)
    }
    #endif

    private var urlSession: URLSession!
    private var allowSelfSigned = false

    private var webSocket: (any RelaySocket)?
    /// Connect over WebRTC when the relay offers it (the WebRTC audio setting).
    private var preferWebRTC = false
    /// When WebRTC was last found unusable on this relay, on the uptime clock, and whether the relay said it has
    /// WebRTC off. The WebSocket serves in its place; a connection `WebRTCRelaySocket.retryAfter` or more later tries
    /// WebRTC again, unless the relay has it off. It outlives a stop, so tapping the Visor again soon after does not
    /// wait out WebRTC's 8 s on a network that lets no UDP through; another relay, or a new launch, starts afresh.
    private var webRTCUnavailable: (at: TimeInterval, relayHasItOff: Bool)?
    private var webRTCClockOffset: TimeInterval = 0
    private var webRTCNow: TimeInterval { ProcessInfo.processInfo.systemUptime + webRTCClockOffset }

    /// Whether the next connection asks for WebRTC.
    var wantsWebRTC: Bool {
        guard preferWebRTC else { return false }
        guard let unavailable = webRTCUnavailable else { return true }
        return !unavailable.relayHasItOff && webRTCNow - unavailable.at >= WebRTCRelaySocket.retryAfter
    }
    private var relayURL = ""
    /// Optional relay credential, sent as `Authorization: Bearer …` on the
    /// /agent upgrade and on the crash endpoints.
    private var authToken = ""
    private var testerId = ""
    private var testingCampaignId = "release-readiness"
    private var testingTestCaseId = "baseline-live-session"
    private var testingRunId = ""
    private var testingAssignmentId = ""
    private var reconnectPolicy = ReconnectPolicy()
    private var reconnectWorkItem: DispatchWorkItem?
    /// The relay's id for the conversation (session.started.resume), sent back as
    /// session.start.resume on a reconnect inside this hands-free session so the conversation
    /// carries on instead of greeting again (docs/protocol.md, Resuming). Cleared when the
    /// session ends: the next one is a new conversation.
    private var resumeId: String?
    /// The newer-relay warning has been shown for this hands-free session.
    private var protocolWarned = false
    /// True once the microphone actually started for this session; recovery
    /// restarts capture only if there was capture to restart.
    private var captureStarted = false
    /// Agent audio that arrives while a call holds the audio is stale by the
    /// time it ends; drop it rather than queue it for later.
    private var audioSuspended = false
    private var toolActivity = ToolActivityTracker()
    private var transientNoticeGeneration = 0
    /// A media-services reset happened while no audio was running; the engine
    /// object is dead and is replaced before audio next starts.
    private var engineRebuildPending = false
    @MainActor private lazy var mediaResetObserver = MediaServicesResetObserver()
    /// The socket session.start (and any audio.start) went out on. Pausing
    /// and resuming the microphone sends audio.stop/audio.start only on it.
    private weak var handshakeSocket: (any RelaySocket)?
    /// The 150 ms deferred reconnect of a settings-change restart, so stop()
    /// can cancel it — otherwise it would resurrect the session (and clobber
    /// intentionalClose) after the rider ended hands-free inside that window.
    private var restartWorkItem: DispatchWorkItem?
    /// Pure generation gate for async location/permission startup.
    private var lifecycle = SessionLifecycle()

    private var intentionalClose = false
    /// The socket in use (or being opened) belongs to a text chat, not to hands-free.
    private var textMode = false
    /// The relay's `resume` of the text conversation; kept apart from hands-free's, which ends with it.
    private var textResumeId: String?
    /// The one reconnect a text message gets when the socket drops before the relay echoed it.
    private var textReconnectUsed = false
    private var textCloseWork: DispatchWorkItem?
    /// The words of the last rider turn the relay echoed, for a reply that never finished.
    private var lastEchoedText = ""
    /// The relay echoed a message and no reply text has come since.
    private var replyPending = false
    /// The rider stopped the answer: until the relay's `ready`, its `hearing` or `thinking` does not bring the dots back.
    private var textReplyStopped = false
    /// The relay ended the text conversation (`session.ended`): its 4001 close is not reconnected past.
    private var textConversationEnded = false
    /// Drops the text chat's connection when the relay stays silent while an answer is awaited.
    private var textSilenceWork: DispatchWorkItem?
    /// How long the relay may send nothing at all while an answer is awaited before the connection counts as dropped.
    var textReplySilenceLimit: TimeInterval = 90
    /// How long a text chat's connection may take to open.
    static let textChatConnectTimeout: TimeInterval = 15
    /// The text chat's own one-shot position (weather), and where it stands for the current socket.
    private lazy var textLocator: TextChatLocating = TextChatLocator()
    private var textLocation: CLLocationCoordinate2D?
    private var textStartSent = false
    private var textLocationInStart = false
    private var textLocationOwed = false
    /// The lookup under way, if any: an answer to an older one is not its answer.
    private var textLookup: UUID?
    /// The last signed-in account the text chat belonged to (nil: none yet).
    private var textChatOwnerId: String?
    /// Relay address, credential, certificate rule and voice choice the open (or last) text chat used.
    private var textChatKey: String?
    /// Reading a reply aloud: the fetch, the player, and the audio already fetched (newest last).
    /// On the session in use when the reply is asked for, never one kept from earlier: the session is replaced
    /// when the trust setting changes (see `start` and `openTextChat`), and a request made on the one that was
    /// invalidated raises an exception.
    private lazy var readAloudFetch: ReadAloudFetch = { [unowned self] request, completion in
        ReadAloudHTTP.fetch(on: self.urlSession)(request, completion)
    }
    private lazy var readAloudPlayer: ReadAloudPlaying = AudioReadAloudPlayer()
    private var readAloudCancel: (() -> Void)?
    private var readAloudPlaying = false
    private var readAloudGeneration = 0
    private var readAloudCache: [(key: String, audio: Data)] = []
    private static let readAloudCacheLimit = 8
    /// How long a text chat stays open after Chat is left or the app leaves the front.
    var textChatCloseGrace: TimeInterval = 30
    private var transmitting = false
    /// True only after session.started confirms the upstream provider is ready.
    /// A transport-level open is not enough: streaming earlier builds a burst
    /// in the relay while Doubao is still starting its session.
    private var socketOpen = false
    /// The relay's limits on pictures, counted per connection. Main thread.
    fileprivate var imageLimiter = ImageInputLimiter()
    /// Live video: pacing and when it stops (VideoInput.swift), the camera, and
    /// the once-a-second tick. Frames are not pictures and use none of the
    /// imageLimiter's budget. Main thread.
    fileprivate var liveVideoState = LiveVideoState()
    let videoCamera = VideoCamera()
    fileprivate var videoTimer: Timer?
    fileprivate var videoEncoding = false
    private let micSendLock = NSLock()
    private var micSendsInFlight = 0
    /// One second of audio. The tap hands over about 100 ms at once, five frames,
    /// so a limit near that drops speech on a link that has nothing wrong with it.
    static let maxMicSendsInFlight = 50
    /// Plain mirror of `state.micMuted`, read off the audio thread alongside
    /// `transmitting` so the mic callback never touches `@Published` state.
    private var micMuted = false
    /// Ride speed from the phone's GPS (primary) and the relay (only when it
    /// sent one). Read by CrashController's motion feed on CoreMotion's
    /// background queue at ~100 Hz, so it carries its own lock — never touch
    /// `@Published` state off-main.
    private let rideSpeed = RideSpeedTracker()
    /// Serializes the transport-gate fields (`webSocket`, `transmitting`,
    /// `micMuted`, `socketOpen`): the main thread writes them,
    /// but the audio-render thread (mic callbacks, `sendMicFrame`), the URLSession
    /// delegate queue (`receive`), and the ping queue read them. The key hazard is
    /// the `webSocket` reference — an off-main read otherwise races ARC
    /// retain/release against a main-thread reassignment (ThreadSanitizer-flagged;
    /// rare use-after-free / over-release). All writes go through
    /// `withTransportLock`; off-main reads go through the gate helpers below.
    private let transportLock = NSLock()

    private var transcriptTurn = 0
    private var transcriptOwnerId: String?
    /// Relay-issued speech deliveries already handed to device TTS.
    private var spokenDeliveryIds = Set<String>()
    private var spokenDeliveryOrder: [String] = []
    /// Bumped on each hazard alert so a stale auto-clear can't dismiss a newer one.
    private var hazardAlertGeneration = 0
    private var location: CLLocationCoordinate2D?
    private var lastLocationFixAt: TimeInterval = -.infinity
    private var lastLocationSentAt: TimeInterval = -.infinity
    /// The session.start on the current socket went without a position (there was no fresh fix yet): the first one
    /// goes to the relay as soon as the session has started.
    private var locationOwedToRelay = false

    /// One AVAudioEngine shared by mic capture and agent playback. iOS only
    /// cancels echo across a single engine (see MicStreamer/PcmPlayer), so this
    /// is what stops the built-in speaker from feeding the agent's own voice back
    /// into the mic. Mirrors the web's single shared AudioContext.
    private var voiceEngine = AVAudioEngine()
    private lazy var player = PcmPlayer(engine: voiceEngine)
    /// The crash siren's own node on the same engine, so barge-in, a new reply
    /// or the check-in's cut of agent speech never silences the siren, and
    /// stopping the siren never cuts speech.
    private lazy var sirenPlayback = PcmPlayer.siren(engine: voiceEngine)
    private lazy var siren = SirenPlayer(
        play: { [weak self] pcm in self?.sirenPlayback.play(pcm, gain: PcmPlayer.playbackGain) },
        stop: { [weak self] in self?.sirenPlayback.stopPlayback() },
        queued: { [weak self] in self?.sirenPlayback.queuedChunkCount ?? 0 }
    )
    /// The one capture store shared by the camera handler (writes) and the
    /// gallery UI (reads).
    let captureStore = CaptureStore()
    /// Supplied by MainViewModel (Task 12); safe defaults until then.
    var crashSettingsProvider: () -> CrashSettings = {
        CrashSettings(contactNumber: nil, relayOptIn: false, logOnly: false)
    }
    private let audioRouter = AudioRouter()
    /// The clock the session's timers run on: a crash line's finish watchdog,
    /// and the coordinator's own. The main queue's, or a test's.
    @MainActor private var timers: any ResilienceScheduling = MainQueueResilienceScheduler()
    @MainActor private lazy var resilience: VoiceSessionResilience = {
        let resilience = VoiceSessionResilience(
            audioEvents: SystemAudioSessionEvents(),
            network: SystemNetworkPathMonitor(),
            scheduler: timers,
            calls: SystemCallState()
        )
        resilience.actions = self
        return resilience
    }()
    /// Watches heat and Low Power Mode for the whole app lifetime: camera work
    /// can be asked for by voice only during a session, but a recording
    /// started then must still stop if the phone heats up.
    @MainActor private(set) lazy var thermalGovernor: ThermalGovernor = {
        let governor = ThermalGovernor(source: SystemThermalStateSource())
        governor.onAnnouncement = { [weak self] in self?.announceThermal($0) }
        governor.onPolicyChange = { [weak self] in self?.applyCapturePolicy($0) }
        return governor
    }()
    @MainActor lazy var music = MusicPlaybackModel()
    private lazy var mic = MicStreamer(
        engine: voiceEngine,
        onFrame: { [weak self] frame in
            guard let self, let task = self.micSendTarget() else { return }
            self.sendMicFrame(frame, on: task)
        },
        onLevel: { [weak self] level in
            guard let self else { return }
            let active = self.captureActive()
            self.update { $0.voiceLevel = active ? level : 0 }
        }
    )

    private let synthesizer = AVSpeechSynthesizer()
    /// Where speech goes: the synthesizer, or a test's recorder.
    private lazy var speechOutput: SpeechOutput = synthesizer
    private let locationProvider = LocationProvider()

    /// One-shot location resolver for crash escalation, separate from the
    /// session-start `locationProvider` so a stale ride-start fix never
    /// substitutes for the rider's actual position at the moment of impact.
    private lazy var crashLocationProvider = LocationProvider()
    /// `CrashController` is `@MainActor` (Task 10 spec); `AgentSession` predates
    /// Swift concurrency isolation and is not itself an actor, so constructing
    /// and driving it from here is a synchronous call into main-actor-isolated
    /// code from a nonisolated type. Every touch point below (`init()`,
    /// `start()`, `stop()`, and `handleEvent()`'s cases) already runs on the
    /// main thread in practice — `handleEvent` is always invoked from inside a
    /// `DispatchQueue.main.async` — so `onCrash` asserts that isolation rather
    /// than restructuring the class. This is the one deviation Step 5 forced;
    /// see the task report.
    private lazy var productionCrashController: CrashController = MainActor.assumeIsolated {
        makeCrashController(
            motion: SystemMotionFeed(
                speedProvider: { [weak self] in self?.rideSpeed.crashSpeedKmh },
                gateSpeedProvider: { [weak self] in self?.rideSpeed.crashGateSpeedKmh }
            ),
            locate: { [weak self] completion in
                self?.crashLocationProvider.resolveOnce(completion) ?? completion(nil)
            },
            siren: self.siren,
            send: { [weak self] json in self?.webSocket?.send(.string(json)) { _ in } },
            // A session is started on the socket only once session.started arrived:
            // the relay takes crash.alert on /agent only after session.start.
            socketReady: { [weak self] in
                guard let self else { return false }
                return self.socketOpen && self.webSocket != nil
            },
            // Without a started session to its relay, an alert (or its cancel)
            // goes by HTTP to the relay it was first sent to, with the
            // credential it first carried, and the TLS setting of the socket.
            post: { [weak self] route, json, endpoint, completion in
                guard let self, let request = CrashRelayHTTP.request(
                    route: route, json: json, relayURL: endpoint.relayURL, authToken: endpoint.authToken
                ) else {
                    completion(.retryLater)
                    return
                }
                CrashRelayHTTP.post(request, on: self.urlSession, completion: completion)
            },
            now: { [weak self] in ProcessInfo.processInfo.systemUptime + (self?.crashClockOffset ?? 0) },
            backgroundTask: UIApplicationCrashBackgroundTime(),
            ticking: RunLoopCrashTicking(),
            wallClock: Date.init
        )
    }

    #if DEBUG
    /// A controller a test built from fakes (see `debugReplaceCrashController`).
    private var replacedCrashController: CrashController?
    #endif

    /// The crash controller: speech, crash screen, notice and sign-in wired to
    /// this session (`wireCrashController`).
    var crashController: CrashController {
        #if DEBUG
        if let replacedCrashController { return replacedCrashController }
        #endif
        return productionCrashController
    }

    /// A controller whose speech, interruption, settings and relay endpoint
    /// are this session's; the rest is given.
    @MainActor
    private func makeCrashController(
        motion: MotionStreaming,
        locate: @escaping (@escaping (CLLocationCoordinate2D?) -> Void) -> Void,
        siren: SirenPlayer,
        send: @escaping (String) -> Void,
        socketReady: @escaping () -> Bool,
        post: @escaping CrashRelayPost,
        now: @escaping () -> TimeInterval,
        backgroundTask: CrashBackgroundTasking,
        ticking: CrashTicking,
        wallClock: @escaping () -> Date
    ) -> CrashController {
        CrashController(
            motion: motion,
            locate: locate,
            speak: { [weak self] line in self?.speakCrashLine(line) },
            interruptPlayback: { [weak self] in self?.stopAgentSpeech() },
            siren: siren,
            send: send,
            socketReady: socketReady,
            // The relay and credential hands-free last used: where a new alert goes.
            endpoint: { [weak self] in
                self?.crashEndpoint ?? CrashRelayEndpoint(relayURL: "", authToken: "")
            },
            post: post,
            settings: { [weak self] in self?.crashSettingsProvider() ?? CrashSettings(contactNumber: nil, relayOptIn: false, logOnly: false) },
            now: now,
            backgroundTask: backgroundTask,
            ticking: ticking,
            owedStore: owedCancelStore,
            wallClock: wallClock
        )
    }

    #if DEBUG
    /// Tests: this session's crash controller, wired to it as in the app, with
    /// the world around it (motion, location, siren, socket, HTTP, clocks,
    /// background time, tick) replaced by fakes.
    @MainActor
    func debugReplaceCrashController(
        motion: MotionStreaming,
        locate: @escaping (@escaping (CLLocationCoordinate2D?) -> Void) -> Void,
        siren: SirenPlayer,
        send: @escaping (String) -> Void,
        socketReady: @escaping () -> Bool,
        post: @escaping CrashRelayPost,
        now: @escaping () -> TimeInterval,
        backgroundTask: CrashBackgroundTasking,
        ticking: CrashTicking,
        wallClock: @escaping () -> Date
    ) {
        crashController.disarm()
        let controller = makeCrashController(
            motion: motion, locate: locate, siren: siren, send: send, socketReady: socketReady, post: post,
            now: now, backgroundTask: backgroundTask, ticking: ticking, wallClock: wallClock
        )
        replacedCrashController = controller
        wireCrashController(controller)
        signInDeferred = nil
        incidentShowing.value = false
        PresentationGate.shared.setIncidentShowing(false)
        update {
            $0.crashPhase = .hidden
            $0.crashCancelNotice = nil
            $0.authRequired = false
            $0.authRequiredCredential = nil
        }
    }

    /// Tests: the relay and credential hands-free uses, as a start would set them.
    func debugSetCrashEndpoint(_ endpoint: CrashRelayEndpoint) {
        // As `start` does: a sign-in still waiting is for the old credential.
        if endpoint != crashEndpoint { signInDeferred = nil }
        relayURL = endpoint.relayURL
        authToken = endpoint.authToken
    }

    /// Tests: speech goes to `output` instead of the synthesizer.
    func debugUseSpeechOutput(_ output: SpeechOutput) {
        speechOutput = output
    }

    /// Tests: a relay event handled at once, as the socket's receive loop
    /// would hand it over.
    func debugReceive(text: String) {
        handleEvent(parseAgentEvent(text))
    }

    /// Tests: the assistant's PCM, as the socket would hand it over.
    func debugReceive(pcm: Data) {
        handleReceivedPCM(pcm)
    }

    /// Tests: the assistant's audio goes here instead of the player.
    var debugReplyAudioSink: ((Data) -> Void)?
    #endif

    /// Runs `body` against `crashController` while asserting the main-actor
    /// isolation its every call site already guarantees at runtime (see the
    /// comment on `crashController` above).
    private func onCrash<T>(_ body: @MainActor (CrashController) -> T) -> T {
        MainActor.assumeIsolated { body(crashController) }
    }

    /// Relay-backed nav search, shared by the `.navigation` route (as the
    /// origin of `nav.request`) and `handleEvent`'s `.navRoute`/`.navError`
    /// cases (which forward the relay's answer back into it). The send
    /// closure mirrors `crashController`'s: write straight to the live
    /// socket, dropping the send if there isn't one.
    private lazy var relayNavigationSearch = RelayNavigationSearch(
        send: { [weak self] json in self?.webSocket?.send(.string(json)) { _ in } }
    )

    @MainActor let hudCast = HUDCastClient()
    @MainActor private let deviceCommands = DeviceCommandSession()
    @MainActor private lazy var cameraController = CameraController(
        session: AVFoundationCaptureSession(), store: captureStore,
        onRecordingChange: { [weak self] recording in
            self?.update {
                $0.recording = recording
                $0.recordingStartedAt = recording ? Date().timeIntervalSince1970 : nil
            }
        },
        onOpenGallery: { [weak self] in self?.update { $0.galleryRequestToken += 1 } },
        onAutoStopped: { [weak self] in self?.speak(L("st.recordingSaved")) },
        capturePolicy: { [weak self] in self?.thermalGovernor.policy ?? .unrestricted },
        incidentShowing: { [flag = self.incidentShowing] in flag.value }
    )

    func stopCameraForSession() {
        Task { @MainActor in await cameraController.stopForSession() }
    }

    private func invalidateDeviceCommands() {
        MainActor.assumeIsolated { deviceCommands.invalidate() }
    }

    /// Held as its own typed property (rather than reached for only through
    /// `deviceRouter`'s handler dictionary) so `stop()` can call its
    /// `teardown()` directly — `DeviceActionHandler` has no such method, and
    /// the dictionary's values are erased to that protocol.
    @MainActor private lazy var navigationController = NavigationController(
        search: relayNavigationSearch,
        stream: SystemLocationStream(),
        onGuidance: { [weak self] guidance in
            self?.hudCast.update(guidance)
            self?.update { $0.guidance = guidance }
        },
        speak: { [weak self] line in self?.update { $0.statusText = line } },
        interruptPlayback: { [weak self] in self?.player.stopPlayback() },
        now: { ProcessInfo.processInfo.systemUptime },
        sendRelayPrompt: { [weak self] json in self?.webSocket?.send(.string(json)) { _ in } }
    )

    /// True while the crash UI is up (check-in, alarm, escalated). Read by the
    /// device router and by handlers off the main actor, hence the lock.
    let incidentShowing = IncidentFlag()

    /// Routes relay-issued device commands to one handler each. Built lazily so
    /// `player` (the volume handler's gain target) is available. The message
    /// presenter is main-actor isolated, so it is created on demand inside its
    /// own handler rather than here.
    @MainActor private lazy var deviceRouter = makeDeviceRouter(handlers: [
        .torch: TorchController(device: torchDevice),
        .volume: PlaybackVolumeController(gain: player),
        .music: MusicController(player: music),
        .sms: MessageComposer(
            presenter: MainActorMessagePresenter(),
            // Unknown speed is refused by the composer itself.
            speedProvider: { [weak self] in self?.rideSpeed.currentSpeedKmh },
            resolver: SystemContactResolver(),
            incidentShowing: { [flag = self.incidentShowing] in flag.value }
        ),
        .call: CallDialer(incidentShowing: { [flag = self.incidentShowing] in flag.value }),
        .navigation: navigationController,
        .camera: cameraController,
        .galleryDescribe: GalleryDescribeController(
            store: captureStore,
            send: { [weak self] json in
                guard !Task.isCancelled else { return }
                self?.webSocket?.send(.string(json)) { _ in }
            },
            capturePolicy: { [snapshot = thermalGovernor.snapshot] in snapshot.value }
        )
    ])

    @MainActor private func makeDeviceRouter(handlers: [DeviceActionRoute: DeviceActionHandler]) -> DeviceActionRouter {
        DeviceActionRouter(
            handlers: handlers,
            isDeviceUnlocked: { UIApplication.shared.isProtectedDataAvailable },
            loadRefusal: { [snapshot = thermalGovernor.snapshot] action in loadRefusal(for: action, policy: snapshot.value) },
            incidentShowing: { [flag = incidentShowing] in flag.value }
        )
    }

    #if DEBUG
    /// Device commands in a synthetic session go to these handlers, through
    /// the same router wiring as the real ones. Nil: refused as before.
    @MainActor private var debugDeviceHandlersInstalled = false
    @MainActor func debugUseDeviceHandlers(_ handlers: [DeviceActionRoute: DeviceActionHandler]) {
        deviceRouter = makeDeviceRouter(handlers: handlers)
        debugDeviceHandlersInstalled = true
    }

    /// The navigation controller the session confirms routes with and stops
    /// at a crash check-in.
    @MainActor func debugUseNavigation(_ controller: NavigationController) {
        navigationController = controller
    }

    /// How many times the agent's reply audio was cut.
    var debugReplyAudioCuts = 0
    #endif
    private let torchDevice = SystemTorchDevice()

    /// Where an owed crash cancel is kept (see `OwedCrashCancel`).
    private let owedCancelStore: OwedCrashCancelStoring

    init(owedCancelStore: OwedCrashCancelStoring = MemoryOwedCrashCancelStore()) {
        self.owedCancelStore = owedCancelStore
        super.init()
        synthesizer.delegate = self
        urlSession = makeSession()
        // The legacy cache was device-global and cannot be assigned safely to
        // whichever account logs in first after an upgrade.
        UserDefaults.standard.removeObject(forKey: Self.legacyTranscriptStoreKey)
        onCrash { wireCrashController($0) }
        MainActor.assumeIsolated {
            thermalGovernor.start()
            mediaResetObserver.onReset = { [weak self] in
                guard let self else { return }
                // During a session the coordinator receives the same
                // notification and rebuilds; otherwise remember it.
                if mediaServicesResetAction(sessionAudioActive: self.resilience.isActive) == .rebuildOnNextStart {
                    self.engineRebuildPending = true
                }
            }
        }
    }

    /// The crash controller's hooks into this session: the crash screen, the
    /// sign-in, the notice and the speech it cuts.
    @MainActor
    private func wireCrashController(_ controller: CrashController) {
        controller.onUIChange = { [weak self] phase in
            guard let self else { return }
            // From check-in to resolution nothing may cover the crash screen.
            let showing = phase != .hidden
            let started = showing && !self.incidentShowing.value
            self.incidentShowing.value = showing
            MainActor.assumeIsolated {
                PresentationGate.shared.setIncidentShowing(showing)
                if started { self.incidentStarted() }
            }
            self.update { $0.crashPhase = phase }
        }
        controller.onLocationText = { [weak self] text in self?.update { $0.crashLocationText = text } }
        controller.onIncidentResolved = { [weak self] in
            guard let self else { return }
            // What a call held about this incident is not said about the next.
            self.dropHeldIncidentLines()
            // A sign-in refused during the incident is asked for now that
            // nothing is left on screen for the request to cover.
            if let deferred = self.signInDeferred {
                self.signInDeferred = nil
                self.update {
                    $0.authRequired = true
                    $0.authRequiredRestartsHandsFree = deferred.restartsHandsFree
                    $0.authRequiredCredential = deferred.endpoint
                    $0.statusText = L("st.signInAgain")
                }
            }
            guard !self.state.value.handsFree else { return }
            // stop() skipped this teardown while the incident was active
            // (see stop()'s hasActiveIncident branch) so the siren could
            // keep sounding through a dead session. The incident has now
            // resolved and the session is still dead, so finish what
            // stop() deferred — otherwise the engine, the AVAudioSession,
            // the mic tap, and CrashController's 0.5 s tick timer would
            // all keep running forever with no session behind them.
            self.mic.stop()
            self.releaseOutput()
            self.audioRouter.stopVoiceRouting()
            self.stopWatchingForTheCall()
            self.onCrash { $0.disarm() }
        }
        // A 401/403 on a crash POST: the controller has stopped delivery
        // with that credential and, mid-incident, said so on the crash
        // screen. Hands-free is not ended by it; the sign-in is asked for
        // once no incident is on screen.
        controller.onCredentialsRefused = { [weak self] in
            guard let self else { return }
            // A refused crash POST never starts a voice session: the
            // sign-in it asks for does not restart hands-free.
            if self.requestSignIn(for: self.crashEndpoint, restartsHandsFree: false) {
                self.update { $0.statusText = L("st.signInAgain") }
            }
        }
        // The relay accepted the credential a held-back sign-in was for:
        // the session is valid, and the request is dropped.
        controller.onCredentialAccepted = { [weak self] accepted in
            guard let self, self.signInDeferred?.endpoint == accepted else { return }
            self.signInDeferred = nil
        }
        controller.onCancelUnconfirmed = { [weak self] line in
            self?.update {
                $0.crashCancelNotice = line
                $0.crashCancelNoticeSerial += 1
            }
        }
        controller.onCancelNoticeCleared = { [weak self] in
            self?.update { $0.crashCancelNotice = nil }
        }
        // A cancelling tap or answer ends the crash line being spoken,
        // before anything the cancel itself has to say.
        controller.onRiderCancelling = { [weak self] in
            self?.silenceSpeech()
            self?.dropHeldIncidentLines()
        }
    }

    /// Cancels owed when the app last stopped: shown again, and tried again
    /// within their ten minutes with the credential the app now has for
    /// their relay.
    func resumeOwedCrashCancels(credentialFor: @escaping (String) -> CrashRelayEndpoint?) {
        onCrash { $0.resumeOwedCancels(credentialFor: credentialFor) }
    }

    // MARK: - public API

    /// Activates hands-free: route audio, resolve location, open the relay, and
    /// start the mic. `authToken`, when non-empty, is sent in the upgrade's
    /// Authorization header (relays without a configured token ignore it); a
    /// `token` pasted into `url` is moved there too, never left in the URL.
    /// `allowSelfSignedTls` opts into trusting the test server's self-signed
    /// certificate for wss:// URLs.
    func start(
        url: String,
        authToken: String = "",
        allowSelfSignedTls: Bool,
        testerId: String = "",
        testingCampaignId: String = "release-readiness",
        testingTestCaseId: String = "baseline-live-session",
        testingRunId: String = "",
        testingAssignmentId: String = "",
        preferWebRTC: Bool = false
    ) {
        // One /agent socket at a time: a text chat ends before hands-free begins.
        closeTextChat()
        stopReadingAloud()
        guard let generation = lifecycle.begin() else { return }
        self.preferWebRTC = preferWebRTC
        if url != relayURL { webRTCUnavailable = nil }
        // A sign-in still waiting from a refusal is for the old credential.
        if url != relayURL || authToken != self.authToken { signInDeferred = nil }
        relayURL = url
        self.authToken = authToken
        self.testerId = testerId.trimmingCharacters(in: .whitespacesAndNewlines)
        self.testingCampaignId = String(testingCampaignId.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
        self.testingTestCaseId = String(testingTestCaseId.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
        self.testingRunId = String(testingRunId.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
        self.testingAssignmentId = String(testingAssignmentId.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
        reconnectWorkItem?.cancel()
        reconnectWorkItem = nil

        let trustedSelfSigned = allowSelfSignedTls
        if trustedSelfSigned != allowSelfSigned {
            allowSelfSigned = trustedSelfSigned
            // URLSession retains its delegate until invalidated — replacing
            // without this leaked the old session (and pinned self) each time
            // the trust toggle changed.
            urlSession.finishTasksAndInvalidate()
            urlSession = makeSession()
        }

        intentionalClose = false
        // A stale ride's speed must not outlive it — otherwise
        // CrashController's speed gate could see a leftover fast reading
        // before the first fix of the new session arrives.
        rideSpeed.reset()
        reconnectPolicy.reset()
        protocolWarned = false
        captureStarted = false
        // A call that still has the audio keeps it until the call ends (the
        // coordinator is waiting for that): crash lines are held until then.
        if !(MainActor.assumeIsolated { resilience.isActive && resilience.isInterrupted }) { audioSuspended = false }
        toolActivity.reset()
        withTransportLock {
            transmitting = true
            micMuted = false
        }
        spokenDeliveryIds.removeAll(keepingCapacity: true)
        spokenDeliveryOrder.removeAll(keepingCapacity: true)

        #if DEBUG
        let bluetoothRouted = syntheticAudioQA ? false : audioRouter.startVoiceRouting()
        #else
        let bluetoothRouted = audioRouter.startVoiceRouting()
        #endif
        update {
            $0.handsFree = true
            // Connecting from the first frame: the first start waits on the
            // location question before it opens the relay, and the Visor
            // behind that question must not read as a dropped connection.
            $0.connection = .connecting
            $0.turnState = .listening
            $0.micMuted = false
            $0.bluetoothRouted = bluetoothRouted
            $0.authRequired = false
            // A stale route or ride context must not outlive its ride.
            $0.guidance = nil
            $0.hasRideContext = false
            $0.speedKmh = nil
            $0.audioInterrupted = false
            $0.audioRecoveryFailed = false
            $0.networkWaiting = false
            $0.toolActivityBusy = false
            $0.activeAgent = nil
            $0.protocolWarning = nil
        }
        #if DEBUG
        if syntheticAudioQA {
            // No location, motion, microphone permission or capture occurs.
            if !connect() {
                failHandsFreeStart(generation: generation, message: L("st.badRelayURL"))
            }
            return
        }
        #endif
        onCrash { $0.arm() }
        MainActor.assumeIsolated { resilience.activate() }

        lastLocationSentAt = -.infinity
        // The session's own location stream doubles as the speed source for
        // crash detection and the SMS gate: it runs for as long as crash
        // detection is armed and location permission allows, so no second
        // high-accuracy stream is started.
        rideSpeed.observe(locationProvider)
        locationProvider.onUpdate = { [weak self] coordinate in
            guard let self, self.lifecycle.accepts(generation) else { return }
            self.handleLocationFix(coordinate)
        }
        // The first time, iOS asks for location permission: the microphone's question waits until it is answered,
        // so the two never stack. After that the relay connection does not wait for a GPS fix (up to 2.5 s with a
        // cold GPS): a fix that comes later follows in a location.update once the session has started.
        if locationProvider.asksPermission {
            locationProvider.resolve { [weak self] coordinate in
                guard let self else { return }
                guard self.lifecycle.accepts(generation) else { return }
                self.location = coordinate
                self.connectAndStartMic(generation: generation)
            }
        } else {
            locationProvider.resolve { [weak self] coordinate in
                guard let self, self.lifecycle.accepts(generation) else { return }
                self.location = coordinate
            }
            connectAndStartMic(generation: generation)
        }
    }

    private func connectAndStartMic(generation: Int) {
        guard connect() else {
            failHandsFreeStart(generation: generation, message: L("st.badRelayURLSettings"))
            return
        }
        requestMicAndStart(generation: generation)
    }

    private func handleLocationFix(_ coordinate: CLLocationCoordinate2D) {
        location = coordinate
        let now = ProcessInfo.processInfo.systemUptime
        lastLocationFixAt = now
        publishRideSpeed()
        if locationOwedToRelay { return sendOwedLocation() }
        guard state.value.connection == .ready, now - lastLocationSentAt >= 10 else { return }
        lastLocationSentAt = now
        let json = buildLocationUpdate(
            lat: coordinate.latitude, lon: coordinate.longitude, speedKmh: rideSpeed.freshGpsSpeedKmh
        )
        webSocket?.send(.string(json)) { _ in }
    }

    /// A fix that came after session.start went out goes to the relay now, so its weather, place and route
    /// context do not wait for the next periodic update.
    private func sendOwedLocation() {
        guard locationOwedToRelay, state.value.connection == .ready, let location,
              ProcessInfo.processInfo.systemUptime - lastLocationFixAt <= 15 else { return }
        locationOwedToRelay = false
        lastLocationSentAt = ProcessInfo.processInfo.systemUptime
        let json = buildLocationUpdate(
            lat: location.latitude, lon: location.longitude, speedKmh: rideSpeed.freshGpsSpeedKmh
        )
        webSocket?.send(.string(json)) { _ in }
    }

    /// Requests microphone permission (the iOS analogue of the Android RECORD_AUDIO
    /// runtime grant) and starts capture only once granted.
    private func requestMicAndStart(generation: Int) {
        AVAudioApplication.requestRecordPermission { [weak self] granted in
            DispatchQueue.main.async {
                guard let self,
                      self.lifecycle.accepts(generation) else { return }
                guard granted else {
                    self.failHandsFreeStart(generation: generation, message: L("st.micPermission"))
                    return
                }
                do {
                    // Attach the playback node first so it renders through the
                    // shared engine before the mic starts it — the engine's output
                    // is the echo-cancellation reference signal.
                    if self.engineRebuildPending { self.replaceVoiceEngine() }
                    self.prepareOutput()
                    try self.mic.start()
                    self.captureStarted = true
                    // Any agent audio that arrived while the permission dialog was
                    // up (e.g. the opening greeting) was buffered — play it now
                    // that the shared engine is running.
                    self.flushOutput()
                } catch {
                    self.failHandsFreeStart(generation: generation, message: L("st.micUnavailable"))
                }
            }
        }
    }

    /// Tears down every resource acquired before an async start failed.
    private func failHandsFreeStart(generation: Int, message: String) {
        guard lifecycle.accepts(generation) else { return }
        stop()
        update {
            $0.connection = .degraded
            $0.statusText = message
        }
    }

    /// Deactivates hands-free: stop the mic, restore routing, close the relay.
    func stop() {
        guard lifecycle.stop() else { return }
        resumeId = nil
        invalidateDeviceCommands()
        stopCameraForSession()
        // Before the socket goes: the relay is told the video is over.
        MainActor.assumeIsolated { stopLiveVideo() }
        locationProvider.stop()
        location = nil
        withTransportLock {
            transmitting = false
            micMuted = false
        }
        intentionalClose = true
        reconnectWorkItem?.cancel()
        reconnectWorkItem = nil
        restartWorkItem?.cancel()
        webSocket?.send(.string(audioStopEvent)) { _ in }
        webSocket?.cancel(with: .normalClosure, reason: nil)
        withTransportLock {
            socketOpen = false
            webSocket = nil
        }
        // A dead socket delivers no route: resolve any suspended nav.request
        // now rather than leaving NavigationController's perform() — and the
        // device slot it holds — suspended until its own 7 s watchdog fires.
        relayNavigationSearch.failPending()
        // The session is ending: resolve any pending first-fix wait too, and
        // silently — without this, an in-flight `awaitFirstFix` (a nav
        // command with no fix yet, stopped hands-free before 1.5s/8s) would
        // still speak 正在定位… or fail route.unavailable into a session
        // nobody is listening to anymore. Mirrors Android's
        // `navController.teardown()` call right beside its own
        // `navSearch.failPending()` in `stop()`.
        //
        // `teardown()` is synchronous and `@MainActor`-isolated (unlike
        // `perform()`, which is `async` and so needs no isolation proof at
        // its call site — Swift just hops actors). `stop()` is one of the
        // touch points documented above `crashController` as already always
        // running on the main thread, so this asserts that isolation the
        // same way `onCrash` does rather than restructuring the class.
        MainActor.assumeIsolated {
            hudCast.stop()
            music.stopPlayback()
            navigationController.teardown()
        }
        // Ending hands-free does not cut a crash line: the rider is still told.
        if crashLineSpeaking { stopAgentReplyAudio() } else { silenceSpeech() }
        // An incident past check-in owns the shared engine until it resolves:
        // the siren renders through the same AVAudioEngine as agent speech
        // (on its own node, `sirenPlayback`), and both
        // `releaseOutput()` and `audioRouter.stopVoiceRouting()` (which
        // deactivates the whole AVAudioSession) would silence it along with
        // everything else. `mic.stop()` would too — it calls `engine.stop()`,
        // halting every node on the engine — so this uses `pauseCapture()`
        // instead, which removes the tap (capture genuinely stops) without
        // touching the engine. Consulted before any of that teardown runs.
        let hasActiveIncident = onCrash { $0.hasActiveIncident }
        captureStarted = false
        // With no incident open only the "contact may not know" line can be
        // owed. A call that has the audio goes on holding it, and the session
        // goes on listening for the call to end, so that it is said then.
        if !hasActiveIncident, audioSuspended {
            crashLinesHeldByCall.removeAll { $0 != CrashController.Lines().cancelUnconfirmed }
        }
        toolActivity.reset()
        if hasActiveIncident {
            mic.pauseCapture()
        } else {
            // A call that has the audio is listened for to its end, so that a
            // line it holds is said then; otherwise the coordinator is let go.
            self.stopWatchingForTheCall()
            #if DEBUG
            if syntheticAudioQA { voiceEngine.stop() } else { mic.stop() }
            #else
            mic.stop()
            #endif
            releaseOutput()
            audioRouter.stopVoiceRouting()
        }
        // Not disarm(): an incident past check-in outlives the session — its
        // countdowns, siren, and UI keep running. onUIChange is the only
        // writer of crashPhase, so the teardown update below leaves it alone.
        onCrash { $0.sessionEnded() }
        update {
            $0.handsFree = false
            $0.connection = .offline
            $0.statusText = L("conn.offline")
            $0.turnState = .idle
            $0.voiceLevel = 0
            $0.micMuted = false
            $0.bluetoothRouted = false
            $0.hazardAlert = nil
            $0.feedbackFloorId = Int.max
            $0.audioInterrupted = false
            $0.audioRecoveryFailed = false
            $0.networkWaiting = false
            $0.toolActivityBusy = false
        }
    }

    /// The rider closed the "contact may not know the rider is safe" notice.
    func dismissCrashCancelNotice() {
        onCrash { $0.cancelNoticeDismissed() }
        update { $0.crashCancelNotice = nil }
    }

    /// The UI handled the 401 (opened the account settings): consume the flag
    /// so re-composition or repeated observation can't re-trigger it. A fresh
    /// 401 sets it true again.
    func acknowledgeAuthRequired() {
        update { $0.authRequired = false }
    }

    /// Toggles the guided demo ride (mock provider only — the live provider
    /// ignores it). Mirrors setGuidedDemo in useHelmetAgent.ts: send now when the
    /// socket is up, and handleSocketOpened re-sends it for fresh sessions.
    func setGuidedDemo(_ enabled: Bool) {
        update {
            $0.guidedDemo = enabled
            if enabled && $0.connection != .ready {
                $0.statusText = L("st.demoTour")
            }
        }
        webSocket?.send(.string(buildGuidedDemo(enabled: enabled))) { _ in }
    }

    /// Tester flags a transcript turn as bad (mirrors sendTurnFeedback in
    /// useHelmetAgent.ts). The relay attaches the reason to the matching turn
    /// of its CURRENT session, so only turns above feedbackFloorId qualify —
    /// State.canFlagTurn gates the UI and this re-checks before sending.
    func sendTurnFeedback(item: TranscriptItem, reason: String) {
        guard socketOpen, state.value.canFlagTurn(item), let turnId = item.turnId else { return }
        webSocket?.send(.string(buildTurnFeedback(
            turnId: turnId, speaker: item.speaker, text: item.text, reason: reason
        ))) { _ in }
        update {
            if let index = $0.transcript.firstIndex(where: { $0.id == item.id }) {
                $0.transcript[index].feedback = reason
            }
        }
    }

    /// Mutes/unmutes the rider's microphone without ending the session, so Max can
    /// keep talking while the rider's audio is withheld (the bottom mute control).
    func toggleMute() {
        guard state.value.handsFree else { return }
        let muted = !micMuted
        // The relay is told, so that it can end a question asked just before the
        // mute: no silence will come to do it. Frames go out only between
        // audio.start and audio.stop.
        let tellsRelay = transmitting && relayHandshakeSent
        if !muted && tellsRelay {
            webSocket?.send(.string(audioStartEvent(cleaned: mic.cleansItsAudio))) { _ in }
        }
        withTransportLock { micMuted = muted }
        if muted && tellsRelay { webSocket?.send(.string(audioStopEvent)) { _ in } }
        update {
            $0.micMuted = muted
            if muted { $0.voiceLevel = 0 }
        }
    }

    /// Switches the live speaker. Mirrors restartSession in src/main.tsx: the
    /// Doubao speaker is fixed at session start, so reconnect for a fresh session.
    /// The mic keeps running across the restart.
    func setVoiceGender(_ gender: VoiceGender) {
        guard state.value.voiceGender != gender else { return }
        update {
            $0.voiceGender = gender
            $0.statusText = gender == .male ? L("st.voiceMale") : L("st.voiceFemale")
        }
        restartIfConnected()
    }

    static let voiceProviderDefaultsKey = "voice_provider"

    /// Switches the relay's voice backend. Like the voice gender, it is fixed at
    /// session.start, so a live session reconnects to pick it up.
    func setVoiceProvider(_ id: String) {
        guard !id.isEmpty, state.value.voiceProvider != id else { return }
        UserDefaults.standard.set(id, forKey: Self.voiceProviderDefaultsKey)
        update { $0.voiceProvider = id }
        restartIfConnected()
    }

    func setVoicePersonality(_ personality: VoicePersonality) {
        guard state.value.voicePersonality != personality else { return }
        update {
            $0.voicePersonality = personality
            $0.statusText = L("st.persona", ("p", personality.label))
        }
        restartIfConnected()
    }

    /// Mirrors setRideMode in src/main.tsx, including the hazard fusion.
    func setRideMode(_ mode: RideMode) {
        guard state.value.rideContext.mode != mode else { return }
        update {
            let hazard = combineHazardLevels(rideModeHazard(mode), $0.rideContext.scenario.hazard)
            $0.rideContext.mode = mode
            $0.rideContext.hazardLevel = hazard
        }
        restartIfConnected()
    }

    /// Mirrors setScenario in src/main.tsx — the scenario also picks a default mode.
    func setScenario(_ scenario: DemoScenario) {
        guard state.value.rideContext.scenario != scenario else { return }
        update {
            let mode = scenarioDefaultMode(scenario)
            let hazard = combineHazardLevels(rideModeHazard(mode), scenario.hazard)
            $0.rideContext.scenario = scenario
            $0.rideContext.mode = mode
            $0.rideContext.hazardLevel = hazard
        }
        restartIfConnected()
    }

    /// Builds the transcript export JSON (port of exportTranscriptLog in src/main.tsx).
    func buildTranscriptExport() -> String { buildTranscriptExportJSON(state.value.transcript) }

    /// Selects the immutable account that owns the on-device transcript cache.
    /// Signing out hides the log; another account loads a different record.
    func selectTranscriptOwner(_ userId: String?) {
        let candidate = userId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let owner = candidate?.range(
            of: "^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
            options: .regularExpression
        ) == nil ? nil : candidate
        guard transcriptOwnerId != owner else { return }
        // Another account does not carry on the text conversation of the last one.
        closeTextChat()
        textResumeId = nil
        // Words never move from one known account to another: only the same account signing back in (or the
        // first sign-in after typing while signed out) keeps what was not sent.
        if let owner {
            if let known = textChatOwnerId, known != owner { discardTextChatWords() }
            textChatOwnerId = owner
        }
        transcriptOwnerId = owner
        UserDefaults.standard.removeObject(forKey: Self.legacyTranscriptStoreKey)
        let restored = owner.map { loadStoredTranscript(for: $0) } ?? []
        transcriptTurn = restored.map(\.id).max() ?? 0
        update {
            $0.transcript = restored
            $0.feedbackFloorId = .max
            $0.sessionMemory = SessionMemory()
        }
    }

    /// Empties the conversation log and its persisted copy (设置 → 诊断 → 清空).
    func clearTranscript() {
        stopReadingAloud()
        // The conversation ends with its messages: the assistant must not go on from words the rider deleted.
        closeTextChat()
        textResumeId = nil
        discardTextChatWords()
        update { $0.transcript = [] }
        if let owner = transcriptOwnerId {
            UserDefaults.standard.removeObject(forKey: Self.transcriptStoreKeyPrefix + owner)
        }
    }

    @MainActor func confirmNavigation(id: UUID, accepted: Bool) {
        navigationController.confirmDestination(id: id, accepted: accepted)
    }

    // MARK: - transcript persistence

    /// The most recent final turns survive app restarts, stored as JSON in
    /// UserDefaults and refreshed on every transcript change (see update()).
    private static let legacyTranscriptStoreKey = "transcript_log"
    private static let transcriptStoreKeyPrefix = "transcript_log_v2_"
    private static let transcriptStoreLimit = 200

    private func loadStoredTranscript(for owner: String) -> [TranscriptItem] {
        guard let data = UserDefaults.standard.data(forKey: Self.transcriptStoreKeyPrefix + owner),
              var items = try? JSONDecoder().decode([TranscriptItem].self, from: data) else {
            return []
        }
        // Only final turns are stored, but normalize anyway: a restored turn can
        // never resume streaming, so it always counts as final.
        for index in items.indices { items[index].final = true }
        return items
    }

    private func storeTranscript(_ items: [TranscriptItem]) {
        guard let owner = transcriptOwnerId else { return }
        let finals = Array(items.filter(\.final).suffix(Self.transcriptStoreLimit))
        guard let data = try? JSONEncoder().encode(finals) else { return }
        UserDefaults.standard.set(data, forKey: Self.transcriptStoreKeyPrefix + owner)
    }

    // MARK: - relay connection

    private func makeSession() -> URLSession {
        let config = URLSessionConfiguration.default
        config.waitsForConnectivity = false
        return URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }

    /// The app language changed: a live session restarts so the assistant
    /// speaks the new language (same as changing the voice).
    func languageChanged() {
        // A text chat does not go on in the old language: it closes (unsent words stay as not sent, to tap
        // again) and the next message starts a new conversation in the new one.
        if textMode { closeTextChat() }
        textResumeId = nil
        restartIfConnected()
    }

    private func restartIfConnected() {
        if state.value.handsFree && webSocket != nil { restartSession() }
    }

    private func nativeDeviceLabel() -> String {
        let device = UIDevice.current
        #if DEBUG
        if syntheticAudioQA { return "\(device.model) \(device.systemName) \(device.systemVersion) Simulator / XCTest synthetic audio" }
        #endif
        return "\(device.model) \(device.systemName) \(device.systemVersion)"
    }

    private func nativeBrowserLanguage() -> String {
        #if DEBUG
        if syntheticAudioQA { return "zh-CN" }
        #endif
        return Locale.current.identifier
    }

    private func nativeNetworkType() -> String {
        #if DEBUG
        if syntheticAudioQA {
            switch testingTestCaseId {
            case "wind-noise-robustness": return "ios-native synthetic field wind"
            case "degraded-network-recovery": return "ios-native synthetic degraded outage"
            default: return "ios-native synthetic"
            }
        }
        #endif
        return "ios-native"
    }

    private func nativeAppVersion() -> String {
        let info = Bundle.main.infoDictionary ?? [:]
        let version = info["CFBundleShortVersionString"] as? String ?? "unknown"
        let build = info["CFBundleVersion"] as? String ?? "unknown"
        return "\(version)+\(build)"
    }

    private func nativeGitCommit() -> String {
        let value = (Bundle.main.infoDictionary?["MaxGitCommit"] as? String ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty, !value.contains("$(") else { return "unknown" }
        let isGitCommit = value.range(of: "^[0-9a-fA-F]{7,40}$", options: .regularExpression) != nil
        return isGitCommit ? String(value.prefix(12)).lowercased() : String(value.prefix(80))
    }

    private func restartSession() {
        invalidateDeviceCommands()
        MainActor.assumeIsolated { stopLiveVideo() }
        let socket = webSocket
        withTransportLock {
            webSocket = nil
            socketOpen = false
        }
        intentionalClose = true
        socket?.cancel(with: .normalClosure, reason: nil)
        restartWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            // The rider may have ended hands-free inside the delay window;
            // reconnecting anyway would open a zombie session with no mic.
            guard self.state.value.handsFree else { return }
            self.intentionalClose = false
            self.reconnectPolicy.connected()
            self.connect()
        }
        restartWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15, execute: work)
    }

    /// The upgrade request for the relay endpoint: the credential (the app's, or
    /// one pasted into the URL) goes in the Authorization header, and no `token`
    /// stays in the URL (see RelayCredential).
    static func relayEndpointRequest(relayURL: String, authToken: String) -> URLRequest? {
        guard let (components, token) = RelayCredential.split(relayURL: relayURL, appToken: authToken),
              let scheme = components.scheme?.lowercased(),
              scheme == "ws" || scheme == "wss",
              components.host != nil,
              let url = components.url else { return nil }
        var request = URLRequest(url: url)
        RelayCredential.authorize(&request, token: token)
        return request
    }

    @discardableResult
    private func connect() -> Bool {
        guard !intentionalClose,
              var request = Self.relayEndpointRequest(relayURL: relayURL, authToken: authToken) else { return false }
        // Someone is looking at a message that says "Sending…": a relay that cannot be reached is given up on
        // in seconds, not the minute a request is allowed by default.
        if textMode { request.timeoutInterval = Self.textChatConnectTimeout }
        withTransportLock { socketOpen = false }
        rideSpeed.relayConnectionLost()
        update {
            $0.connection = .connecting
            $0.statusText = self.reconnectPolicy.attempts > 0 ? L("st.reconnecting", ("n", String(self.reconnectPolicy.attempts))) : L("conn.connecting")
            $0.networkWaiting = false
        }

        let task = relaySocket(request)
        withTransportLock { webSocket = task }
        task.resume()

        // The relay handshake is sent from handleSocketOpened() once the upgrade
        // actually completes — claiming "就绪" here would mask a rejected connection.
        receive(on: task)
        schedulePing(on: task)
        return true
    }

    /// The relay accepted the WebSocket upgrade: report ready and run the
    /// handshake — session.start, then resume audio if transmitting.
    private func handleSocketOpened(_ task: any RelaySocket) {
        assert(Thread.isMainThread)
        guard task === webSocket else { return }
        reconnectPolicy.connected()
        let overWebRTC = task is WebRTCRelaySocket
        update {
            $0.connection = .relay
            $0.overWebRTC = overWebRTC
            $0.statusText = L("st.ready")
            // Only turns appended from here on belong to this relay session
            // and are eligible for turn.feedback.
            $0.feedbackFloorId = self.transcriptTurn
        }
        let current = state.value
        // A text chat's position is its own one-shot (see startTextLocation): there if it came in time, never waited for.
        let startLocation = textMode
            ? textLocation
            : (ProcessInfo.processInfo.systemUptime - lastLocationFixAt <= 15 ? location : nil)
        locationOwedToRelay = !textMode && startLocation == nil
        if textMode {
            textStartSent = true
            textLocationInStart = startLocation != nil
        }
        task.send(.string(buildSessionStart(
            voiceGender: current.voiceGender,
            voicePersonality: current.voicePersonality,
            rideMode: current.rideContext.mode,
            scenario: current.rideContext.scenario,
            lat: startLocation?.latitude,
            lon: startLocation?.longitude,
            testerId: testerId.isEmpty ? "ios-native" : testerId,
            testerRegion: TimeZone.current.identifier,
            testingCampaignId: testingCampaignId,
            testingTestCaseId: testingTestCaseId,
            testingRunId: testingRunId,
            testingAssignmentId: testingAssignmentId,
            appVersion: nativeAppVersion(),
            gitCommit: nativeGitCommit(),
            deviceLabel: nativeDeviceLabel(),
            browserLanguage: nativeBrowserLanguage(),
            networkType: nativeNetworkType(),
            memory: current.sessionMemory,
            voiceProvider: current.voiceProvider,
            language: VisorTheme.shared.language.rawValue,
            resume: textMode ? textResumeId : resumeId,
            modality: textMode ? "text" : nil
        ))) { _ in }
        // The guided tour lives in the provider instance, so a fresh session
        // must be told about it again (mirrors the web client's open handler).
        if current.guidedDemo, !textMode { task.send(.string(buildGuidedDemo(enabled: true))) { _ in } }
        // Muted, it is sent when the rider unmutes.
        if transmitting && !micMuted && !textMode {
            task.send(.string(audioStartEvent(cleaned: mic.cleansItsAudio))) { _ in }
        }
        handshakeSocket = task
        toolActivity.reset()
        update { $0.toolActivityBusy = false }
        // Mic frames wait for session.started, not merely the relay handshake.
        withTransportLock { socketOpen = false }
    }

    private func receive(on task: any RelaySocket) {
        task.receive { [weak self] result in
            guard let self, self.isCurrentSocket(task) else { return }
            switch result {
            case .success(let message):
                self.dispatchReceivedMessage(message, accepts: { [weak self] in
                    self?.isCurrentSocket(task) == true
                })
                self.receive(on: task)
            case .failure:
                DispatchQueue.main.async { [weak self] in
                    guard let self, task === self.webSocket else { return }
                    self.handleSocketClosed(task)
                }
            }
        }
    }

    private func dispatchReceivedMessage(_ message: URLSessionWebSocketTask.Message, accepts: @escaping () -> Bool) {
        switch message {
        case .string(let text):
            let event = parseAgentEvent(text)
            DispatchQueue.main.async { [weak self] in
                guard let self, accepts() else { return }
                if case .unhandled = event, !text.contains("\"type\"") {
                    self.update { $0.statusText = L("st.badAgent") }
                } else {
                    #if DEBUG
                    self.syntheticAudioQAEvent?(text)
                    #endif
                    self.handleEvent(event)
                }
            }
        case .data(let data):
            // Use the same serial main queue as preceding text events. Otherwise
            // later PCM can play before an earlier queued rider ASR event runs,
            // and that ASR event then cuts the agent's own new response.
            DispatchQueue.main.async { [weak self] in
                guard let self, accepts() else { return }
                self.handleReceivedPCM(data)
            }
        @unknown default:
            break
        }
    }

    /// The assistant's reply audio from the relay.
    private func handleReceivedPCM(_ data: Data) {
        #if DEBUG
        if syntheticAudioQA { qaReceivedPCMBytes += data.count }
        #endif
        guard !audioSuspended else { return }
        // The assistant is not heard during an incident (see the transcript
        // case), nor over a crash line said after one: it is dropped.
        guard !incidentShowing.value, !crashLineSpeaking else { return }
        #if DEBUG
        if let debugReplyAudioSink {
            debugReplyAudioSink(data)
            return
        }
        #endif
        // Conversion/scheduling still runs on PcmPlayer's own queue.
        player.play(data)
    }

    private func schedulePing(on task: any RelaySocket) {
        DispatchQueue.global().asyncAfter(deadline: .now() + 20) { [weak self] in
            guard let self, self.isCurrentSocket(task) else { return }
            task.sendPing { _ in }
            self.schedulePing(on: task)
        }
    }

    private func handleSocketClosed(_ task: any RelaySocket) {
        assert(Thread.isMainThread)
        // Ignore a socket already superseded by a newer one (e.g. a restart).
        if let current = webSocket, task !== current { return }
        invalidateDeviceCommands()
        stopCameraForSession()
        withTransportLock {
            socketOpen = false
            webSocket = nil
        }
        if textMode {
            handleTextSocketClosed(task)
            return
        }
        if state.overWebRTC { update { $0.overWebRTC = false } }
        // WebRTC could not be used here (the relay has it off or is full, or
        // the network lets no UDP through): the session goes on over the
        // WebSocket at once, as the web SDK does (see webRTCUnavailable for
        // when it tries WebRTC again).
        if let rtc = task as? WebRTCRelaySocket, rtc.unavailable, !intentionalClose {
            webRTCUnavailable = (webRTCNow, rtc.relayHasItOff)
            connect()
            return
        }
        // The socket is gone, so there is no one to tell: the camera goes off.
        MainActor.assumeIsolated { stopLiveVideo() }
        rideSpeed.relayConnectionLost()
        publishRideSpeed()
        // This socket is gone — whatever nav.request it might have carried
        // will never get an answer on it (even a reconnect starts a fresh
        // relay session that doesn't know the old commandId). Resolve any
        // suspended request now rather than waiting out its own timeout.
        relayNavigationSearch.failPending()

        if intentionalClose {
            if state.value.handsFree { return } // restartSession() will reconnect
            update {
                $0.connection = .offline
                $0.statusText = L("conn.offline")
            }
            return
        }

        // The relay closed the session for good (docs/protocol.md, Close
        // codes): reconnecting with the same account would only be refused
        // again, so hands-free ends instead and the status says why. An idle
        // close ends it like the web client's stopMic on 4001: leaving the
        // session half-alive kept the mic capturing, the audio route claimed,
        // and the orb pulsing "listening" with no session behind it.
        if let close = FinalRelayClose(task.closeCode.rawValue) {
            endHandsFree(for: close)
            return
        }

        // The relay answered but refused the WebSocket upgrade. Retrying can't
        // fix a credential problem: 401 means the relay requires a login token
        // (accounts are active on the shared relay — see the web HUD's 复制令牌
        // button), and anything else outside the retryable statuses is a
        // configuration problem (e.g. wrong path → HTTP 400). Rate limiting (429),
        // a relay that is shutting down or full (503) and the like pass with time,
        // so those take the unexpected-drop path below, with its backoff and limit.
        if let status = (task.response as? HTTPURLResponse)?.statusCode, status != 101,
           !Self.isRetryableUpgradeRefusal(status) {
            reconnectPolicy.reset()
            // End hands-free entirely, like the idle-close branch: a rejected
            // upgrade left a zombie session (mic capturing, audio route
            // claimed, no reconnect), the token field hidden behind the
            // read-only 连接 view, and the next helmet tap STOPPING the
            // zombie instead of retrying with the fresh login.
            // Only a 401 refuses the credential. A 403 here is this relay's
            // "origin not allowed" (or a proxy's): crash delivery with the
            // credential carries on, on its own cadence, as for any failure.
            let refused = crashEndpoint
            stop()
            // After stop(), which silences speech: the crash screen's line is heard.
            if status == 401 { onCrash { $0.credentialsRefused(refused) } }
            update {
                $0.connection = .degraded
                $0.authRequired = false
                $0.statusText = status == 401
                    ? L("st.authRequired")
                    : L("st.relayRefused", ("status", String(status)))
            }
            if status == 401 { requestSignIn(for: refused, restartsHandsFree: true) }
            return
        }

        // What is left of the reply would play on with nobody able to interrupt
        // it. The synthesizer is left alone: it may be saying a crash line.
        player.stopPlayback()

        // Unexpected drop: reconnect with exponential backoff (mirrors src/main.tsx).
        switch reconnectPolicy.socketDropped(hasActiveIncident: onCrash({ $0.hasActiveIncident })) {
        case .waitForNetwork:
            // No network at all is not the relay's fault: keep the budget and
            // let networkBecameAvailable() reconnect the moment it returns. A
            // slow check stays scheduled in case the path monitor is wrong.
            update {
                $0.connection = .offline
                $0.networkWaiting = true
                $0.statusText = L("st.networkWaiting", ("name", Visor.assistantName))
            }
            scheduleReconnect(after: .seconds(Int(Self.crashOutageRetryDelayS)))

        case .crashOutageRetry:
            // The alert queues and survives reconnect — the network is
            // delivery-only. ANY active incident (check-in, alarm, or
            // escalated) must keep the session retrying, not only once a
            // crash.alert is already pending: the give-up threshold (~31 s of
            // backoff) lands well before escalation (~45 s: 15 s check-in +
            // 30 s alarm) can even build one. An unconscious rider can't
            // re-toggle hands-free, so keep retrying at a slow, indefinite
            // cadence instead of giving up; once the incident resolves the
            // next failure falls through to the normal give-up.
            update {
                $0.connection = .offline
                $0.statusText = L("st.networkLost")
            }
            scheduleReconnect(after: .seconds(Int(Self.crashOutageRetryDelayS)))

        case .giveUp:
            stop()
            update {
                $0.connection = .degraded
                $0.statusText = L("st.relayFailed")
            }

        case let .retry(delayMs):
            update {
                $0.connection = .offline
                $0.statusText = L("st.disconnected", ("n", String(delayMs / 1000)))
            }
            scheduleReconnect(after: .milliseconds(delayMs))
        }
    }

    /// Refusals of the WebSocket upgrade that docs/protocol.md says to retry
    /// with backoff (429, 503), plus the other statuses that mean "not now".
    static func isRetryableUpgradeRefusal(_ status: Int) -> Bool {
        status == 408 || status == 429 || (500...599).contains(status)
    }

    private func scheduleReconnect(after delay: DispatchTimeInterval) {
        reconnectWorkItem?.cancel()
        reconnectWorkItem = nil
        let work = DispatchWorkItem { [weak self] in
            self?.reconnectWorkItem = nil
            self?.connect()
        }
        reconnectWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    /// Ends hands-free for a close the rider cannot reconnect past (see
    /// FinalRelayClose) and leaves its reason on the HUD.
    private func endHandsFree(for close: FinalRelayClose) {
        reconnectPolicy.reset()
        let refused = crashEndpoint
        stop()
        // After stop(), which silences speech: the crash screen's line is heard.
        if close == .credentialsRejected { onCrash { $0.credentialsRefused(refused) } }
        update {
            if close.isFailure { $0.connection = .degraded }
            $0.statusText = close.statusText
            $0.authRequired = false
        }
        // Refused credentials get the HTTP 401 treatment: the UI opens the
        // account settings, and a sign-in restarts hands-free.
        if close == .credentialsRejected { requestSignIn(for: refused, restartsHandsFree: true) }
    }

    /// A sign-in the relay refused while a crash incident was on screen. The
    /// request waits for the incident to resolve (`onIncidentResolved`); a new
    /// credential (`start` with another one, `accountChanged`) drops it, and so
    /// does the relay accepting the same credential again (the session is valid).
    private var signInDeferred: (endpoint: CrashRelayEndpoint, restartsHandsFree: Bool)?

    /// The relay and credential hands-free uses: the socket's when one is up.
    private var crashEndpoint: CrashRelayEndpoint {
        CrashRelayEndpoint(relayURL: relayURL, authToken: authToken)
    }

    /// The rider signed in at `relay`: a sign-in waiting from an earlier
    /// refusal is done, and that relay has accepted `token` (a cancel owed
    /// there whose credential was refused goes out with it).
    func accountChanged(relay: String, token: String) {
        signInDeferred = nil
        let accepted = CrashRelayEndpoint(relayURL: relay, authToken: token)
        onCrash { $0.credentialAccepted(accepted) }
    }

    /// The rider signed out of `token` at `relay` on purpose: a refusal of it
    /// never asks for a sign-in, and nothing owed with it is dropped.
    func riderSignedOut(relay: String, token: String) {
        let ended = CrashRelayEndpoint(relayURL: relay, authToken: token)
        onCrash { $0.riderSignedOut(ended) }
        // Whoever has the phone next does not read what this rider typed and never sent.
        closeTextChat()
        discardTextChatWords()
        // A sign-in held back during an incident for this credential is not
        // asked for: the rider ended it.
        if signInDeferred?.endpoint == ended { signInDeferred = nil }
    }

    /// A crash check-in has started. What is under way and may not go on
    /// over it stops: device commands the incident table refuses are answered
    /// `crash.incident` and their late completion does nothing; a destination
    /// waiting for the rider's yes is not confirmed; music the app plays is
    /// paused and not resumed by the app afterwards. (The keyboard, menus and
    /// sheets are closed by the presentation gate.)
    @MainActor private func incidentStarted() {
        deviceCommands.abandon { incidentRule(for: $0, duringIncident: true).refusal }
        navigationController.abandonPendingStart()
        music.stopPlayback()
    }
    /// Always zero in the app; DEBUG builds let tests move the crash clock on.
    private var crashClockOffset: TimeInterval = 0
    #if DEBUG
    /// What was said ("speak:<line>") and every cut of speech ("stop"), oldest first.
    var debugSpeechLog: [String] = []
    #endif

    /// Asks the rider to sign in again: the UI opens the account settings and
    /// drops the refused session. Never over a crash incident, whose alarm and
    /// buttons must stay on top: then it waits. Returns whether it was asked now.
    /// `restartsHandsFree`: whether the sign-in may restart hands-free by
    /// itself, true only when the refusal ended a running session (a 401
    /// upgrade, a 1008).
    @discardableResult
    private func requestSignIn(for refused: CrashRelayEndpoint, restartsHandsFree: Bool) -> Bool {
        // A later refusal of the same pair never downgrades an earlier request
        // that may restart hands-free.
        // A credential the rider ended (a sign-out, or a sign-in elsewhere that
        // replaced it) being refused asks for nothing.
        if onCrash({ $0.riderEnded(refused) }) { return false }
        let restarts = restartsHandsFree || (signInDeferred?.endpoint == refused && signInDeferred?.restartsHandsFree == true)
        if onCrash({ $0.hasActiveIncident }) {
            signInDeferred = (refused, restarts)
            return false
        }
        update {
            $0.authRequired = true
            $0.authRequiredRestartsHandsFree = restarts
            $0.authRequiredCredential = refused
        }
        return true
    }

    // MARK: - event handling

    private func handleEvent(_ event: AgentEvent) {
        // Anything from the relay shows the text chat's connection is alive: the silence clock starts again.
        let heardOnTextChat = textMode
        defer { if heardOnTextChat { watchTextSilence() } }
        switch event {
        case let .sessionStarted(provider, mode, capabilities, resume, relayProtocol, modality):
            if textMode {
                textChatStarted(provider: provider, capabilities: capabilities, resume: resume, modality: modality)
                return
            }
            withTransportLock { socketOpen = true }
            imageLimiter.reset()
            // A session that takes no video ends what is on; one that does starts its pacing afresh.
            if liveVideoState.sessionStarted(videoInput: capabilities.videoInput) {
                webSocket?.send(.string(videoStopEvent)) { _ in }
                liveVideoEnded()
            }
            // Only the mock demo's ride.context speed is a real scenario value;
            // a live relay just echoes the phone's own earlier GPS speed.
            rideSpeed.sessionStarted(mock: mode == "mock")
            publishRideSpeed()
            update {
                $0.provider = provider
                $0.isLive = mode != "mock"
                $0.capabilities = capabilities
                $0.connection = .ready
                $0.statusText = mode == "mock" ? L("st.mockRoute") : L("st.doubaoLive")
            }
            sendOwedLocation()
            // A reconnect sends this back, so the conversation carries on (docs/protocol.md, Resuming).
            resumeId = resume
            warnIfRelayIsAhead(relayProtocol)
            // The relay just accepted this credential: it is not refused any more.
            let accepted = crashEndpoint
            onCrash {
                $0.credentialAccepted(accepted)
                $0.socketBecameReady()
            }

        case .connection where textMode:
            break

        case let .connection(connState, detail):
            update {
                $0.connection = mapConnectionState(connState, previous: $0.connection)
                $0.statusText = detail
            }

        case let .status(connState, _) where textMode:
            // Only the typing indicator: a text chat has no listening, no barge-in and no connection to show.
            // After a stop the relay may still say it is cutting the reply: that is not a new answer.
            if connState == "hearing" || connState == "thinking", !textReplyStopped { update { $0.awaitingReply = true } }
            // The relay is ready again: the answer is over, whether it came whole, was cut or stopped, or never came.
            // What showed of it stays, as final. Only a message it has not echoed yet still waits.
            if connState == "ready" {
                replyPending = false
                textReplyStopped = false
                settleTextReply()
                update { $0.awaitingReply = $0.textOutbox.contains { $0.status != .failed && !$0.echoed } }
            }

        case let .status(connState, detail):
            // The relay's detector heard speech: the agent's reply stops, but a
            // crash line goes on. Its own echo may be what was heard (the
            // synthesizer is outside echo cancellation), and the rider must hear
            // how to answer. Only a cancel cuts it (through the controller's
            // onRiderCancelling, before the cancel speaks).
            if connState == "hearing" { cutAgentSpeech() }
            update {
                let connection: ConnectionState
                switch connState {
                case "connecting": connection = .provider
                case "ready": connection = .ready
                case "closed": connection = .offline
                default: connection = $0.connection
                }
                $0.statusText = detail
                $0.connection = connection
                if self.transmitting {
                    $0.turnState = mapTurnState(connState, previous: $0.turnState)
                }
            }

        case let .transcript(turnId, deliveryId, speaker, text, final, _) where textMode:
            handleTextChatTranscript(turnId: turnId, deliveryId: deliveryId, speaker: speaker, text: text, final: final)

        case let .transcript(turnId, deliveryId, speaker, text, final, useBrowserSpeech):
            if speaker == .rider {
                // The rider's words cut nothing: `hearing` did when the speech
                // began, and by now what plays may be the answer to them.
                let duringIncident = incidentShowing.value
                // Only a final transcript can answer the check-in. The
                // recogniser's partials grow word by word, so the check-in
                // line heard back starts as a bare "我没事" or "I'm OK".
                if final { onCrash { _ = $0.riderTranscript(text) } }
                // During an incident nothing the rider says confirms a route.
                if final, !duringIncident {
                    Task { @MainActor [weak self] in self?.navigationController.handleConfirmationReply(text) }
                }
            }
            pushTranscript(
                speaker: speaker, text: text, final: final,
                turnId: turnId, deliveryId: deliveryId
            )
            let shouldSpeak = useBrowserSpeech ?? final
            // During an incident the assistant is not heard: it would talk over
            // the check-in, the alarm and the crash lines (it is answering the
            // check-in line's own echo). Its words still show in the transcript.
            if speaker == .agent && shouldSpeak && !incidentShowing.value
                && spokenDeliveryIds.insert(deliveryId).inserted {
                spokenDeliveryOrder.append(deliveryId)
                if spokenDeliveryOrder.count > 512 {
                    let oldest = spokenDeliveryOrder.removeFirst()
                    spokenDeliveryIds.remove(oldest)
                }
                speak(text)
            }

        case let .metric(latencyMs):
            update { $0.latencyMs = latencyMs }

        case let .weatherUpdate(weather):
            // rideContext.hazardLevel is owned by the server's ride.context events
            // (already fused with weather there), and fusedHazard folds the current
            // weather in at read time. Mutating hazardLevel here would only ever
            // raise it (combineHazardLevels takes the max), so an improving weather
            // reading could leave the HUD stuck high between ride.context events.
            update { $0.weather = weather }

        case let .rideContextUpdate(rideContext):
            rideSpeed.recordRelay(speedKmh: rideContext.speedKmh.map(Double.init))
            update {
                $0.rideContext = rideContext
                $0.hasRideContext = true
            }
            publishRideSpeed()

        case let .sessionMemoryUpdate(memory):
            update { $0.sessionMemory = memory }

        case let .telemetryUpdate(telemetry):
            update { $0.telemetry = telemetry }

        case .hazardAlert where textMode:
            break

        case let .hazardAlert(alert):
            handleHazardAlert(alert)

        case let .deviceCommand(command):
            #if DEBUG
            // Synthetic QA cannot operate real device actions, including calls
            // or message composition. Report a real command-result failure.
            if syntheticAudioQA, !MainActor.assumeIsolated({ debugDeviceHandlersInstalled }) {
                let json = buildDeviceResult(commandId: command.commandId, result: .failed("device.synthetic-qa-disabled"))
                webSocket?.send(.string(json)) { _ in }
                return
            }
            #endif
            guard let source = webSocket, state.handsFree || textMode else { return }
            // Guidance needs a location stream, a route socket and speech: a text chat has none of them, so
            // starting a route is refused at once (the relay tells the rider to turn on hands-free).
            if textMode {
                switch command.action {
                case .navigationStart, .destinationShow:
                    source.send(.string(buildDeviceResult(commandId: command.commandId, result: .unsupported("text.chat")))) { _ in }
                    return
                default:
                    break
                }
            }
            MainActor.assumeIsolated {
                deviceCommands.submit(command, perform: { [weak self] command in
                    guard let self, source === self.webSocket, self.state.handsFree || self.textMode else {
                        return .failed("device.cancelled")
                    }
                    return await self.deviceRouter.handle(command)
                }, send: { [weak self] json in
                    guard let self, source === self.webSocket, self.state.handsFree || self.textMode else { return }
                    source.send(.string(json)) { _ in }
                })
            }

        case let .error(message) where textMode:
            textChatError(message)

        case let .error(message):
            update { $0.statusText = message }

        case let .crashAck(incidentId, status, detail):
            onCrash { $0.handleAck(incidentId: incidentId, status: status, detail: detail) }

        case .crashSimulate where textMode:
            break

        case .crashSimulate:
            #if DEBUG
            if syntheticAudioQA { return }
            #endif
            onCrash { $0.handleSimulate() }

        case let .navRoute(data):
            relayNavigationSearch.handleNavRoute(data)

        case let .navError(commandId, code):
            relayNavigationSearch.handleNavError(commandId: commandId, code: code)

        case let .toolActivity(activity):
            let now = ProcessInfo.processInfo.systemUptime
            toolActivity.apply(activity, now: now)
            update { $0.toolActivityBusy = self.toolActivity.isBusy }
            if activity.state == .started {
                DispatchQueue.main.asyncAfter(deadline: .now() + ToolActivityTracker.staleAfter) { [weak self] in
                    guard let self else { return }
                    self.toolActivity.expire(now: ProcessInfo.processInfo.systemUptime)
                    self.update { $0.toolActivityBusy = self.toolActivity.isBusy }
                }
            }

        case let .toolCall(callId, name):
            if let reply = unexpectedToolCallReply(callId: callId, name: name) {
                webSocket?.send(.string(reply)) { _ in }
            }

        case let .unsupportedDeviceCommand(commandId, reason):
            // Answered at once: nothing is run, so nothing can be locked, hot or refused.
            webSocket?.send(.string(buildDeviceResult(commandId: commandId, result: .unsupported(reason)))) { _ in }

        case .sessionEnded where textMode:
            // The relay ended this conversation on purpose (4001 follows): the next chat starts fresh,
            // while a bare 4001 (idle) keeps the resume id. A message it had not echoed is not sent again into a new
            // conversation by itself: it is left as not sent, for the rider to tap.
            textResumeId = nil
            textConversationEnded = true

        case let .sessionEnded(reason):
            // The relay ends the conversation itself (docs/protocol.md, session.ended) and
            // closes with 4001 right after, once the last of its speech has had time to play.
            // Nothing is left to reconnect to, so hands-free ends as for a final close, with
            // the reason the event carries.
            endHandsFree(for: .conversationEnded(reason: reason))

        case let .agentChanged(agent):
            update {
                $0.activeAgent = agent
                $0.statusText = L("st.agentChanged", ("agent", agent))
            }

        case .unhandled:
            break
        }
    }

    /// Mirrors the web SDK's protocol_mismatch warning (docs/protocol.md, Versions): a relay
    /// ahead of this app may send events it ignores, so the rider is told to update, once per
    /// hands-free session. A relay that is behind, or too old to say, needs nothing from the app.
    private func warnIfRelayIsAhead(_ relayProtocol: Int?) {
        guard !protocolWarned, let relay = relayProtocol, relay > protocolVersion else { return }
        protocolWarned = true
        let warning = L("st.protocolMismatch", ("relay", String(relay)), ("ours", String(protocolVersion)))
        update { $0.protocolWarning = warning }
        showTransientNotice(warning)
    }

    /// Runs `body` while holding the transport lock. Every write to `webSocket`,
    /// `transmitting`, `micMuted`, or `socketOpen` goes through here so the
    /// off-main gate helpers observe a consistent value (and, for `webSocket`, a
    /// safely retained reference). Bodies are leaf field assignments — never take
    /// the lock recursively.
    private func withTransportLock(_ body: () -> Void) {
        transportLock.lock()
        defer { transportLock.unlock() }
        body()
    }

    /// Audio-thread mic gate: the socket to send this frame on — retained under
    /// the lock so a concurrent main-thread teardown can't over-release it — or
    /// nil to stay silent (not transmitting / muted / provider not yet ready).
    private func micSendTarget() -> (any RelaySocket)? {
        transportLock.lock()
        defer { transportLock.unlock() }
        return (transmitting && !micMuted && socketOpen) ? webSocket : nil
    }

    /// Audio-thread visualizer gate: whether capture is actively feeding frames.
    private func captureActive() -> Bool {
        transportLock.lock()
        defer { transportLock.unlock() }
        return transmitting && !micMuted
    }

    /// Mirrors the resolved ride speed into the HUD state (main thread only).
    private func publishRideSpeed() {
        let speed = rideSpeed.currentSpeedKmh
        update { $0.speedKmh = speed }
    }

    /// Off-main identity check (URLSession delegate / ping queues) against the
    /// socket currently owned by the session.
    private func isCurrentSocket(_ task: any RelaySocket) -> Bool {
        transportLock.lock()
        defer { transportLock.unlock() }
        return task === webSocket
    }

    /// URLSession has no public buffered-byte counter. Bound concurrent sends
    /// so slow links shed 20 ms frames instead of growing without limit.
    /// The target socket is captured on the audio thread via `micSendTarget()`.
    private func sendMicFrame(_ frame: Data, on task: any RelaySocket) {
        micSendLock.lock()
        guard micSendsInFlight < Self.maxMicSendsInFlight else {
            micSendLock.unlock()
            return
        }
        micSendsInFlight += 1
        micSendLock.unlock()

        task.send(.data(frame)) { [weak self] _ in
            guard let self else { return }
            self.micSendLock.lock()
            self.micSendsInFlight = max(0, self.micSendsInFlight - 1)
            self.micSendLock.unlock()
        }
    }

    /// Upserts partial/final transcript events by their relay-issued turn id.
    private func pushTranscript(
        speaker: Speaker, text: String, final: Bool,
        turnId: String, deliveryId: String
    ) {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        let now = Date()
        let language = detectLanguage(clean)

        update {
            var items = $0.transcript
            if let existingIndex = items.firstIndex(where: { $0.turnId == turnId }) {
                var updated = items[existingIndex]
                updated.at = now
                updated.text = clean
                updated.final = final
                updated.language = language
                updated.deliveryId = deliveryId
                items[existingIndex] = updated
                $0.transcript = items
                return
            }

            // New turn: finalize any dangling in-progress entry, then append.
            if let last = items.last, !last.final {
                items[items.count - 1].final = true
            }
            self.transcriptTurn += 1
            items.append(TranscriptItem(
                id: self.transcriptTurn, turnId: turnId, deliveryId: deliveryId,
                at: now, speaker: speaker,
                text: clean, final: final, language: language
            ))
            $0.transcript = items
        }
    }

    // MARK: - ADAS hazard alerts

    /// A proactive ADAS alert: cut any in-progress agent speech so the warning is
    /// heard immediately, surface the banner, speak it, then auto-clear it.
    private func handleHazardAlert(_ alert: HazardAlert) {
        // Nothing is said or shown over a crash incident: the hazard is dropped,
        // not kept for later (the Android app does the same).
        guard !incidentShowing.value else { return }
        #if DEBUG
        let qaBefore = syntheticAudioQA ? player.syntheticAudioQASnapshot : nil
        #endif
        if alert.interrupt { stopAgentSpeech() }
        #if DEBUG
        let qaAfter = syntheticAudioQA ? player.syntheticAudioQASnapshot : nil
        #endif
        hazardAlertGeneration += 1
        let generation = hazardAlertGeneration
        #if DEBUG
        if syntheticAudioQA, alert.interrupt, let qaBefore, let qaAfter {
            // Synchronous around this exact hazard's stop; another main-thread
            // hearing/rider event cannot be mistaken for this interruption.
            syntheticAudioQAHazardInterrupt?(qaBefore.pendingBytes, qaAfter.pendingBytes, qaBefore.interruptedAudio, qaAfter.interruptedAudio, generation)
        }
        #endif
        update {
            $0.hazardAlert = alert
            $0.turnState = .speaking
            $0.statusText = "⚠️ \(alert.label)"
        }
        #if DEBUG
        if syntheticAudioQA { qaNextHazardSpeechGeneration = generation }
        #endif
        speak("\(alert.message) \(alert.advice)")
        // Dismiss after the reaction window unless a newer alert has replaced it.
        DispatchQueue.main.asyncAfter(deadline: .now() + Double(alert.ttcSeconds) + 2) { [weak self] in
            guard let self, self.hazardAlertGeneration == generation else { return }
            self.update { $0.hazardAlert = nil }
        }
    }

    // MARK: - speech output

    /// Cuts whatever the synthesizer is saying. A crash line cut here is over
    /// for good: it is not said again after a call.
    private func silenceSpeech() {
        #if DEBUG
        debugSpeechLog.append("stop")
        #endif
        forgetCrashLinesUnderWay()
        speechOutput.stopAll()
    }

    /// A crash line given to the synthesizer and not finished yet.
    private struct CrashLineUnderWay {
        /// Tells entries with the same words apart: a watchdog fires for its own.
        let id: Int
        /// Kept, so that the synthesizer's callback is matched to this very utterance.
        let utterance: AVSpeechUtterance
        /// Fires when the synthesizer has not reported the line finished by
        /// the end of its bound.
        var watchdog: ResilienceTimer?
        var text: String { utterance.speechString }
    }
    /// The crash lines given to the synthesizer and not finished: the one
    /// being said and those waiting behind it. One leaves when the synthesizer
    /// reports it finished, or when its watchdog gives up on that report. It
    /// is not read off the synthesizer's `isSpeaking`: a call can cancel an
    /// utterance before the app is told the audio was taken, and that line is
    /// still to be said again.
    private var crashLinesUnderWay: [CrashLineUnderWay] = []
    private var nextCrashLineId = 0
    /// Crash lines a call cut, or that came due while it had the audio: said
    /// once the audio is back.
    private var crashLinesHeldByCall: [String] = []
    #if DEBUG
    /// Tests: whether the synthesizer is audibly speaking, in place of asking
    /// it (for the log of what a new line cuts).
    var debugSynthesizerSpeaking: Bool?
    /// Tests: makes the relay's socket, so a whole relay session runs without
    /// the network.
    private var debugSocketFactory: ((URLRequest) -> any RelaySocket)?
    #endif

    /// How long a crash line is given to be said: a second to start, about
    /// three Chinese characters or ten Latin letters a second, and a grace
    /// period for a slow voice. Past it a line counts as finished.
    static func crashLineBound(_ text: String) -> TimeInterval {
        var seconds: TimeInterval = 1 + crashLineGrace
        for scalar in text.unicodeScalars {
            if (0x3400...0x9FFF).contains(scalar.value) { seconds += 0.35 }
            else if CharacterSet.alphanumerics.contains(scalar) { seconds += 0.1 }
        }
        return seconds
    }
    static let crashLineGrace: TimeInterval = 10

    /// A crash line (the check-in, "not notified, call now", the ack) is being
    /// said, or waits behind one that is.
    private var crashLineSpeaking: Bool { !crashLinesUnderWay.isEmpty }

    /// Whether anything is being said now.
    private var speechOutputSpeaking: Bool {
        #if DEBUG
        if let debugSynthesizerSpeaking { return debugSynthesizerSpeaking }
        #endif
        return speechOutput.isSpeaking
    }

    /// The audio is back after a call: the crash lines it cut or held are
    /// said, in order. Those about an incident (the check-in, its ack or
    /// signed-out line) only while an incident is still open; the "contact
    /// may not know" line once no incident is open, while the notice of the
    /// incident it was said for is still up.
    private func sayCrashLinesHeldByCall() {
        let held = crashLinesHeldByCall
        crashLinesHeldByCall = []
        let open = onCrash { $0.hasActiveIncident }
        let told = CrashController.Lines().cancelUnconfirmed
        for line in held {
            if line == told {
                onCrash { $0.sayToldLineWhenNoIncidentIsOpen() }
            } else if open {
                speakCrashLine(line)
            }
        }
    }

    /// The synthesizer finished an utterance: a call can no longer cut that
    /// line, so it is not said again after one.
    private func utteranceFinished(_ utterance: AVSpeechUtterance) {
        finishCrashLine(where: { $0.utterance === utterance })
    }

    /// The synthesizer has not reported a line finished by the end of its
    /// bound: it counts as finished, so that nothing waits for it for ever.
    private func crashLineTimedOut(_ id: Int) {
        finishCrashLine(where: { $0.id == id })
    }

    private func finishCrashLine(where matches: (CrashLineUnderWay) -> Bool) {
        guard let index = crashLinesUnderWay.firstIndex(where: matches) else { return }
        crashLinesUnderWay.remove(at: index).watchdog?.cancel()
    }

    /// The crash lines under way are over: their watchdogs go with them.
    private func forgetCrashLinesUnderWay() {
        for line in crashLinesUnderWay { line.watchdog?.cancel() }
        crashLinesUnderWay = []
    }

    /// The incident a call held lines about has ended: only the "contact may
    /// not know" line is still to be said.
    private func dropHeldIncidentLines() {
        let told = CrashController.Lines().cancelUnconfirmed
        crashLinesHeldByCall.removeAll { $0 != told }
    }

    private func speakCrashLine(_ line: String) {
        speak(line, crashLine: true)
    }

    /// Barge-in: silence whatever the agent is currently saying. A crash line
    /// is not the agent's: it is stopped only by a cancel.
    private func stopAgentSpeech() {
        cutAgentSpeech()
    }

    /// Cuts the agent's reply audio and whatever the synthesizer says, except
    /// a crash line: that is stopped only by a cancelling tap or answer.
    private func cutAgentSpeech() {
        if !crashLineSpeaking { silenceSpeech() }
        stopAgentReplyAudio()
    }

    /// Cuts the agent's reply audio, leaving the synthesizer alone.
    private func stopAgentReplyAudio() {
        #if DEBUG
        debugReplyAudioCuts += 1
        #endif
        player.stopPlayback()
        clearRelaySpeech()
        if transmitting {
            update {
                $0.turnState = .listening
                $0.statusText = L("st.interrupted", ("name", Visor.assistantName))
            }
        }
    }

    private func speak(_ text: String, crashLine: Bool = false) {
        #if DEBUG
        if syntheticAudioQA { qaSpeechAttempts += 1 }
        #endif
        guard !text.isEmpty else { return }
        // A call has the audio: a crash line waits for it to end.
        if crashLine, audioSuspended {
            if !crashLinesHeldByCall.contains(text) { crashLinesHeldByCall.append(text) }
            #if DEBUG
            debugSpeechLog.append("hold:" + text)
            #endif
            return
        }
        // While an incident is open, or a crash line is being said, nothing
        // else is said at all: it is dropped, not kept for later.
        if !crashLine, incidentShowing.value || crashLineSpeaking {
            #if DEBUG
            debugSpeechLog.append("drop:" + text)
            #endif
            return
        }
        // A crash line never cuts another: it waits behind it, in order.
        let queuedBehindCrashLine = crashLine && crashLineSpeaking
        #if DEBUG
        // A line that starts at once cuts whatever is being said: logged, so a
        // test can see a crash line cut.
        if !queuedBehindCrashLine, speechOutputSpeaking { debugSpeechLog.append("stop") }
        debugSpeechLog.append((queuedBehindCrashLine ? "queue:" : "speak:") + text)
        #endif
        // What is being said now cuts a reply being read aloud.
        stopReadingAloud()
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = AVSpeechSynthesisVoice(language: speechVoiceLanguage(for: text))
        #if DEBUG
        if syntheticAudioQA, let generation = qaNextHazardSpeechGeneration {
            qaHazardUtterances[ObjectIdentifier(utterance)] = (utterance, generation)
            qaNextHazardSpeechGeneration = nil
        }
        #endif
        if !queuedBehindCrashLine { speechOutput.stopAll() }
        speechOutput.speak(utterance)
        // The assistant's reply already queued does not play over a crash line.
        if crashLine, !queuedBehindCrashLine, player.queuedChunkCount > 0 || relaySpeaking { stopAgentReplyAudio() }
        if crashLine {
            // Watched here, so that a finish report that never comes is not
            // waited for for ever.
            nextCrashLineId += 1
            let id = nextCrashLineId
            let watchdog = MainActor.assumeIsolated {
                timers.schedule(after: Self.crashLineBound(text)) { [weak self] in self?.crashLineTimedOut(id) }
            }
            crashLinesUnderWay.append(CrashLineUnderWay(id: id, utterance: utterance, watchdog: watchdog))
        }
    }

    // MARK: - state plumbing

    /// Applies a mutation on the main thread and publishes only if it changed.
    private func update(_ transform: @escaping (inout State) -> Void) {
        let apply = { [weak self] in
            guard let self else { return }
            var copy = self.state
            transform(&copy)
            if copy != self.state {
                if copy.transcript != self.state.transcript { self.storeTranscript(copy.transcript) }
                self.state = copy
            }
        }
        if Thread.isMainThread { apply() } else { DispatchQueue.main.async(execute: apply) }
    }
}

// MARK: - relay close codes

/// A relay close code that ends hands-free instead of reconnecting
/// (docs/protocol.md, Close codes; shouldReconnect in sdk/src/protocol.ts):
/// reconnecting with the same account would only be refused again. Mirrors
/// FinalRelayClose in android/.../AgentSession.kt.
enum FinalRelayClose: Equatable {
    /// 4001: the session sat idle, or the relay ended the conversation without saying so first.
    case idleEnded
    /// 4003: the account's voice minutes are used up until next month.
    case minutesUsedUp
    /// 1008: the relay refused the credentials (signed out, expired or revoked).
    case credentialsRejected
    /// The relay ended the conversation itself and said why (docs/protocol.md, session.ended),
    /// then closes with 4001.
    case conversationEnded(reason: String)

    init?(_ closeCode: Int) {
        switch closeCode {
        case 4001: self = .idleEnded
        case 4003: self = .minutesUsedUp
        case 1008: self = .credentialsRejected
        default: return nil
        }
    }

    /// An idle session, or a conversation the relay ended, is not a failure; the refused
    /// closes are.
    var isFailure: Bool {
        switch self {
        case .idleEnded, .conversationEnded: return false
        case .minutesUsedUp, .credentialsRejected: return true
        }
    }

    /// What the HUD says once the session has ended.
    var statusText: String {
        switch self {
        case .idleEnded: return L("st.idleEnded")
        case .minutesUsedUp: return L("st.minutesUsedUp")
        case .credentialsRejected: return L("st.signInAgain")
        case let .conversationEnded(reason): return relayEndedStatusText(reason)
        }
    }
}

/// What the HUD says for why the relay ended a conversation (docs/protocol.md, session.ended).
/// Only the reasons this build knows are worded; the relay's own text is never shown.
func relayEndedStatusText(_ reason: String) -> String {
    switch reason {
    case "idle": return L("st.idleEnded")
    case "agent": return L("st.endedByAgent")
    case "max_duration": return L("st.endedMaxDuration")
    // A reason from a newer relay is still an end; only the wording is general.
    default: return L("st.endedByRelay")
    }
}

// Reads like the Kotlin `_state.value`; `state` is already the current snapshot.
extension AgentSession: AVSpeechSynthesizerDelegate {
    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) {
        #if DEBUG
        DispatchQueue.main.async { [weak self] in
            guard let self, self.syntheticAudioQA else { return }
            self.qaSpeechStarts += 1
            if let entry = self.qaHazardUtterances.removeValue(forKey: ObjectIdentifier(utterance)) {
                self.qaStartedHazardGenerations.insert(entry.generation)
            }
        }
        #endif
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        #if DEBUG
        DispatchQueue.main.async { [weak self] in self?.qaHazardUtterances.removeValue(forKey: ObjectIdentifier(utterance)) }
        #endif
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        DispatchQueue.main.async { [weak self] in
            self?.utteranceFinished(utterance)
            #if DEBUG
            self?.qaHazardUtterances.removeValue(forKey: ObjectIdentifier(utterance))
            #endif
        }
    }
}

extension AgentSession.State {
    var value: AgentSession.State { self }
}

// MARK: - WebSocket lifecycle

extension AgentSession: URLSessionWebSocketDelegate {
    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didOpenWithProtocol protocol: String?
    ) {
        DispatchQueue.main.async { [weak self] in
            self?.handleSocketOpened(webSocketTask)
        }
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        DispatchQueue.main.async { [weak self] in
            guard let self, webSocketTask === self.webSocket else { return }
            self.handleSocketClosed(webSocketTask)
        }
    }
}

// MARK: - URLSession delegate (self-signed TLS opt-in)

extension AgentSession: URLSessionDelegate {
    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        #if DEBUG
        guard allowSelfSigned,
              challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust else {
            completionHandler(.performDefaultHandling, nil)
            return
        }
        // Demo relay support: a test relay may use a self-signed
        // certificate. Keep this gated behind the explicit settings toggle.
        completionHandler(.useCredential, URLCredential(trust: trust))
        #else
        completionHandler(.performDefaultHandling, nil)
        #endif
    }
}

// MARK: - text chat location

/// The one position a text chat sends for its weather: found only when location is already allowed, once, for
/// a few seconds, with its own manager, so it cannot disturb the voice, crash, companion or navigation location.
protocol TextChatLocating: AnyObject {
    /// Location is already allowed: finding the position raises no permission question.
    var isAllowed: Bool { get }
    /// One lookup; nil when no fix comes in time or the lookup is stopped.
    func locate(_ done: @escaping (CLLocationCoordinate2D?) -> Void)
    func cancel()
}

final class TextChatLocator: TextChatLocating {
    private let provider: LocationProvider

    init(provider: LocationProvider = LocationProvider()) {
        self.provider = provider
        provider.lookupTimeout = 8
        provider.accuracyLimit = 25_000
        provider.maximumAge = 600
    }

    var isAllowed: Bool { provider.isAuthorized }

    func locate(_ done: @escaping (CLLocationCoordinate2D?) -> Void) {
        guard provider.isAuthorized else { done(nil); return }
        provider.resolveOnce(done)
    }

    func cancel() { provider.stop() }
}

// MARK: - session location

/// The startup callback is bounded, but fresh fixes continue throughout the
/// hands-free session. A slow first fix must not become a permanently missing location.
final class LocationProvider: NSObject, CLLocationManagerDelegate, RideLocationSource {
    private let manager: CLLocationManager
    var onUpdate: ((CLLocationCoordinate2D) -> Void)?
    /// Every accepted fix, speed included, for the ride-speed tracker.
    var onFix: ((CLLocation) -> Void)?
    private var completion: ((CLLocationCoordinate2D?) -> Void)?
    private var generation = 0
    private var tracking = false
    /// How long one lookup waits, and what a fix may be: the defaults suit navigation and crash; the weather
    /// lookup of a text chat accepts a coarse, older position.
    var lookupTimeout: TimeInterval = 2.5
    var accuracyLimit: Double = 100
    var maximumAge: TimeInterval = 15

    /// `manager` is replaced only by tests.
    init(manager: CLLocationManager = CLLocationManager()) {
        self.manager = manager
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyBest
        manager.distanceFilter = kCLDistanceFilterNone
    }

    /// iOS has not asked for location permission yet: the next lookup shows its question.
    var asksPermission: Bool { manager.authorizationStatus == .notDetermined }

    /// Location is already allowed (reduced accuracy included): a lookup raises no question.
    var isAuthorized: Bool {
        manager.authorizationStatus == .authorizedWhenInUse || manager.authorizationStatus == .authorizedAlways
    }

    func resolve(_ completion: @escaping (CLLocationCoordinate2D?) -> Void) {
        generation += 1
        let owner = generation
        self.completion = completion
        tracking = true
        switch manager.authorizationStatus {
        case .notDetermined: manager.requestWhenInUseAuthorization()
        case .authorizedWhenInUse, .authorizedAlways: requestCurrentLocation()
        default: finish(nil)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + lookupTimeout) { [weak self] in
            guard let self, self.generation == owner else { return }
            self.finish(nil)
        }
    }

    /// A single lookup: location updates stop as soon as it ends, however it
    /// ends (a fix, a failure, the timeout); the next resolve starts them again.
    func resolveOnce(_ completion: @escaping (CLLocationCoordinate2D?) -> Void) {
        resolve { [weak self] coordinate in
            self?.stop()
            completion(coordinate)
        }
    }

    func stop() {
        generation += 1
        tracking = false
        completion = nil
        onUpdate = nil
        onFix = nil
        manager.stopUpdatingLocation()
    }

    static func isFresh(_ location: CLLocation, now: Date = Date(), accuracyLimit: Double = 100, maximumAge: TimeInterval = 15) -> Bool {
        let age = now.timeIntervalSince(location.timestamp)
        return age >= -5 && age <= maximumAge && location.horizontalAccuracy.isFinite
            && location.horizontalAccuracy >= 0 && location.horizontalAccuracy <= accuracyLimit
            && CLLocationCoordinate2DIsValid(location.coordinate)
    }

    private func requestCurrentLocation() {
        guard tracking else { return }
        manager.startUpdatingLocation()
        if let cached = manager.location, isAcceptable(cached) { accept(cached) }
    }

    private func isAcceptable(_ location: CLLocation) -> Bool {
        Self.isFresh(location, accuracyLimit: accuracyLimit, maximumAge: maximumAge)
    }

    private func accept(_ location: CLLocation) {
        guard tracking, isAcceptable(location) else { return }
        onFix?(location)
        onUpdate?(location.coordinate)
        finish(location.coordinate)
    }

    private func finish(_ coordinate: CLLocationCoordinate2D?) {
        let callback = completion
        completion = nil
        callback?(coordinate)
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        if let fix = locations.last(where: { isAcceptable($0) }) { accept(fix) }
    }
    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        // Core Location keeps trying after "location unknown"; the timeout in
        // resolve() still ends the wait.
        if (error as? CLError)?.code == .locationUnknown { return }
        finish(nil)
    }
    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        guard tracking else { return }
        switch manager.authorizationStatus {
        case .authorizedWhenInUse, .authorizedAlways: requestCurrentLocation()
        case .denied, .restricted: manager.stopUpdatingLocation(); finish(nil)
        default: break
        }
    }
}

// MARK: - interruption, route and network recovery

extension AgentSession: VoiceResilienceActions {
    /// True once handleSocketOpened has run for the current socket, which is
    /// when audio.start/audio.stop may go out on it. A socket still opening
    /// sends audio.start itself if `transmitting` is set by then.
    private var relayHandshakeSent: Bool {
        guard let webSocket, let handshakeSocket else { return false }
        return webSocket === handshakeSocket
    }

    /// A call or Siri took the audio and the system has stopped the engine.
    /// Take the tap off so nothing is captured, drop what the agent was saying,
    /// and tell the relay the microphone paused: binary frames outside
    /// audio.start/audio.stop are a protocol error. The relay session stays.
    func suspendAudio() {
        audioSuspended = true
        // A crash line the call cuts is said again once the call is over. The
        // lines under way are kept track of here, not read off the
        // synthesizer: it may have cancelled the utterance already, before the
        // app is told the audio was taken.
        let cut = crashLinesUnderWay.map(\.text).filter { !crashLinesHeldByCall.contains($0) }
        crashLinesHeldByCall = cut + crashLinesHeldByCall
        silenceSpeech()
        player.stopPlayback()
        clearRelaySpeech()
        if captureStarted { mic.pauseCapture() }
        let wasTransmitting = transmitting
        withTransportLock { transmitting = false }
        if wasTransmitting && relayHandshakeSent { webSocket?.send(.string(audioStopEvent)) { _ in } }
        update {
            $0.audioInterrupted = true
            $0.audioRecoveryFailed = false
            $0.voiceLevel = 0
            $0.turnState = .idle
            $0.statusText = L("st.audioInterrupted", ("name", Visor.assistantName))
        }
    }

    func resumeAudio() -> Bool {
        guard restoreAudioPath() else { return false }
        resumeTransmitting()
        return true
    }

    func rerouteAudio() -> Bool {
        restoreAudioPath()
    }

    /// After a media-services reset every audio object is dead, the shared
    /// engine included. Build a new engine, move capture and playback onto it,
    /// and start again as on a first start.
    func rebuildAudio() -> Bool {
        guard audioPathWanted.playback else {
            // Nothing to restart now; build the new engine when audio next
            // starts, and never leave a suspended state behind.
            engineRebuildPending = true
            resumeTransmitting()
            return true
        }
        replaceVoiceEngine()
        guard restoreAudioPath(forceCategory: true) else { return false }
        resumeTransmitting()
        return true
    }

    /// Attaches both output nodes (agent speech and the siren) to the shared
    /// engine; runs before the engine starts.
    private func prepareOutput() {
        player.prepare()
        sirenPlayback.prepare()
    }

    /// Plays what either output held while the engine was down.
    private func flushOutput() {
        player.flushPending()
        sirenPlayback.flushPending()
    }

    private func releaseOutput() {
        player.release()
        sirenPlayback.release()
    }

    private func replaceVoiceEngine() {
        let engine = AVAudioEngine()
        voiceEngine = engine
        mic.rebind(to: engine)
        player.rebind(to: engine)
        sirenPlayback.rebind(to: engine)
        engineRebuildPending = false
    }

    /// The relay's socket for `request`: the session's own, or one in memory in a test.
    private func relaySocket(_ request: URLRequest) -> any RelaySocket {
        #if DEBUG
        if let debugSocketFactory { return debugSocketFactory(request) }
        #endif
        if wantsWebRTC {
            let socket = WebRTCRelaySocket(request: request, urlSession: urlSession)
            socket.onOpen = { [weak self, weak socket] in
                DispatchQueue.main.async {
                    guard let self, let socket else { return }
                    self.handleSocketOpened(socket)
                }
            }
            return socket
        }
        return urlSession.webSocketTask(with: request)
    }

    /// Over WebRTC the relay holds the speech still to come: when the agent is
    /// cut, it is told to drop it. Over a WebSocket there is nothing to say.
    private func clearRelaySpeech() {
        (webSocket as? WebRTCRelaySocket)?.clearSpeech()
    }

    /// Over WebRTC the player holds only a moment of the reply: the rest is
    /// still with WebRTC, and this says it is coming.
    private var relaySpeaking: Bool {
        (webSocket as? WebRTCRelaySocket)?.agentSpeaking ?? false
    }

    #if DEBUG
    var debugAudioSuspended: Bool { audioSuspended }
    /// The siren and the agent's speech, each on its own player, for tests.
    var debugSiren: SirenPlayer { siren }
    /// Moves the crash controller's clock on, so a test can walk an incident
    /// through its check-in and alarm windows.
    func debugAdvanceCrashClock(by seconds: TimeInterval) { crashClockOffset += seconds }
    /// Moves the clock on that says when WebRTC may be tried again.
    func debugAdvanceWebRTCClock(by seconds: TimeInterval) { webRTCClockOffset += seconds }
    /// WebRTC found unusable, as a socket that closed for that reason would have it.
    func debugWebRTCUnavailable(relayHasItOff: Bool) { webRTCUnavailable = (webRTCNow, relayHasItOff) }
    var debugSirenPendingChunks: Int { sirenPlayback.pendingChunkCount }
    var debugSpeechPendingChunks: Int { player.pendingChunkCount }
    func debugQueueSpeech(_ pcm: Data) { player.play(pcm) }
    func debugStopAgentSpeech() { stopAgentSpeech() }
    func debugEndHandsFree(for close: FinalRelayClose) { endHandsFree(for: close) }
    /// Tests: the audio is back after a call (what `resumeAudio` does once the
    /// engine runs again).
    func debugAudioCameBack() { resumeTransmitting() }

    /// Tests: the synthesizer finished `utterance` (what its delegate reports).
    func debugUtteranceFinished(_ utterance: AVSpeechUtterance) { utteranceFinished(utterance) }

    /// Tests: the synthesizer finished the line `text`, where the utterance
    /// itself is not at hand (the first one under way with that text).
    func debugUtteranceFinished(_ text: String) { finishCrashLine(where: { $0.text == text }) }

    /// Tests: hands-free running as far as `stop()` and the crash screen are
    /// concerned, with no socket, microphone or location behind it, and the
    /// coordinator watching as a start makes it. Mirrors `start()`'s rule for
    /// a call that still holds the audio: a fresh start clears the suspension
    /// unless the coordinator is still active and interrupted.
    func debugBeginHandsFree() {
        guard lifecycle.begin() != nil else { return }
        if !(MainActor.assumeIsolated { resilience.isActive && resilience.isInterrupted }) { audioSuspended = false }
        update { $0.handsFree = true }
        MainActor.assumeIsolated { resilience.activate() }
    }

    /// Tests: the coordinator with `events`, `network`, `scheduler` and
    /// `calls` in place of the system's, from the next hands-free start; the
    /// session's own timers (a crash line's finish watchdog) run on `scheduler`
    /// from now on.
    @MainActor func debugUseResilience(events: AudioSessionEventSource, network: NetworkPathSource,
                                       scheduler: ResilienceScheduling, calls: CallStateSource) {
        timers = scheduler
        let coordinator = VoiceSessionResilience(audioEvents: events, network: network, scheduler: scheduler, calls: calls)
        coordinator.actions = self
        resilience = coordinator
    }

    /// Tests: a call still has the audio, and the session is listening for
    /// the call to end.
    var debugWatchingForCallEnd: Bool {
        audioSuspended && MainActor.assumeIsolated { resilience.isActive }
    }

    #if DEBUG
    /// Tests: the relay's socket is made by `factory` (one in memory), so that
    /// a whole relay session runs without the network.
    func debugUseSockets(_ factory: @escaping (URLRequest) -> any RelaySocket) {
        debugSocketFactory = factory
    }
    /// Tests: a GPS fix, as the session's location stream delivers it.
    func debugLocationFix(latitude: Double, longitude: Double) {
        handleLocationFix(CLLocationCoordinate2D(latitude: latitude, longitude: longitude))
    }
    /// Tests: the relay socket that was opened (the upgrade finished).
    func debugSocketOpened(_ task: any RelaySocket) { handleSocketOpened(task) }
    /// Tests: the relay socket that closed.
    func debugSocketClosed(_ task: any RelaySocket) { handleSocketClosed(task) }
    #endif
    var debugCrashEndpoint: CrashRelayEndpoint { crashEndpoint }
    /// Whether a crash line is being spoken now.
    var debugCrashLineSpeaking: Bool { crashLineSpeaking }
    /// Whether the crash path refuses the relay and credential in use now.
    var debugCrashRefusesCurrentCredential: Bool { onCrash { $0.refuses(crashEndpoint) } }
    var debugEngineRebuildPending: Bool { engineRebuildPending }
    #endif

    func networkBecameUnavailable() {
        _ = reconnectPolicy.networkChanged(available: false)
        guard lifecycle.active, webSocket == nil else { return }
        update {
            $0.networkWaiting = true
            $0.statusText = L("st.networkWaiting", ("name", Visor.assistantName))
        }
    }

    func networkBecameAvailable(interfaceChanged: Bool) {
        let restored = reconnectPolicy.networkChanged(available: true)
        update { $0.networkWaiting = false }
        guard lifecycle.active, !intentionalClose else { return }
        if webSocket == nil {
            // Only a reconnect that is already waiting is brought forward; a
            // session still resolving its first location will connect itself.
            guard reconnectWorkItem != nil else { return }
            reconnectWorkItem?.cancel()
            reconnectWorkItem = nil
            reconnectPolicy.connected()
            connect()
        } else if restored || interfaceChanged {
            probeRelaySocket()
        }
    }

    func voiceAudioStatusChanged(_ status: VoiceAudioStatus) {
        switch status {
        case .failed:
            update {
                $0.audioRecoveryFailed = true
                $0.statusText = L("st.audioResumeFailed")
            }
        case .live:
            update { $0.audioRecoveryFailed = false }
        case .interrupted, .recovering:
            break
        }
    }

    private var audioPathWanted: (capture: Bool, playback: Bool) {
        let capture = lifecycle.active && captureStarted
        return (capture, capture || onCrash { $0.hasActiveIncident })
    }

    /// Re-activates the voice session and gets the shared engine running with
    /// whatever this session needs from it: capture plus playback for a live
    /// ride, playback alone for the siren of an incident that outlived it.
    @discardableResult
    private func restoreAudioPath(forceCategory: Bool = false) -> Bool {
        let wanted = audioPathWanted
        guard wanted.playback else { return true }
        guard audioRouter.reassertVoiceRouting(forceCategory: forceCategory) else { return false }
        do {
            if wanted.capture {
                if mic.isCapturing {
                    guard mic.ensureRunning() else { return false }
                } else {
                    prepareOutput()
                    try mic.start()
                }
            } else if !voiceEngine.isRunning {
                prepareOutput()
                voiceEngine.prepare()
                try voiceEngine.start()
            }
        } catch {
            return false
        }
        flushOutput()
        update { $0.bluetoothRouted = self.audioRouter.hasBluetoothHeadset }
        return true
    }

    /// Hands-free is off and no incident is open. A call that still has the
    /// audio keeps the coordinator on until it ends, so that a line the call
    /// holds is said then; otherwise the coordinator is let go.
    private func stopWatchingForTheCall() {
        MainActor.assumeIsolated {
            if !(audioSuspended && resilience.isActive) { resilience.deactivate() }
        }
    }

    private func resumeTransmitting() {
        audioSuspended = false
        sayCrashLinesHeldByCall()
        // With hands-free off and no incident open, the coordinator was kept
        // only for a call that held lines: it is let go now.
        if !lifecycle.active, !onCrash({ $0.hasActiveIncident }) { stopWatchingForTheCall() }
        guard lifecycle.active else { return }
        let wasTransmitting = transmitting
        // audio.start goes out before frames can: the mic callback only sends
        // once `transmitting` is set below.
        if !wasTransmitting && !micMuted && relayHandshakeSent { webSocket?.send(.string(audioStartEvent(cleaned: mic.cleansItsAudio))) { _ in } }
        withTransportLock { transmitting = true }
        update {
            $0.audioInterrupted = false
            $0.audioRecoveryFailed = false
            $0.turnState = .listening
            if !wasTransmitting { $0.statusText = L("st.audioResumed") }
        }
    }

    /// After a handover the socket may be bound to an interface that is gone,
    /// and TCP can take minutes to notice. A ping that fails, or gets no pong
    /// within a few seconds, cancels it; the receive loop then reports the
    /// drop and the normal reconnect takes over.
    private func probeRelaySocket() {
        guard let task = webSocket else { return }
        final class Answer { var received = false }
        let answer = Answer()
        task.sendPing { [weak self] error in
            DispatchQueue.main.async {
                guard let self, task === self.webSocket, !answer.received else { return }
                answer.received = true
                if error != nil { task.cancel(with: .goingAway, reason: nil) }
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
            guard let self, task === self.webSocket, !answer.received else { return }
            answer.received = true
            task.cancel(with: .goingAway, reason: nil)
        }
    }
}

// MARK: - typed turns, device heat

/// A camera frame handed from the main actor to the queue that encodes it.
/// `CVPixelBuffer` is not `Sendable` only because Core Video is unannotated: a
/// frame is not written again once the camera has delivered it, and the capture
/// pool cannot recycle a buffer that is still retained, as it is here.
private struct CameraFrame: @unchecked Sendable {
    let buffer: CVPixelBuffer
}

extension AgentSession {
    /// Sends a typed turn. The relay echoes it back as a final rider
    /// transcript, so nothing is added to the captions here.
    @discardableResult
    func sendTextInput(_ raw: String) -> Result<Void, TextInputRejection> {
        let current = state
        let ready = socketOpen && current.connection == .ready
        // Typing at speed is refused like composing an SMS; an unknown speed
        // is allowed so a phone with no GPS fix (indoors) can still type.
        switch prepareTextInput(raw, textInputSupported: current.capabilities.textInput, ready: ready, speedKmh: rideSpeed.currentSpeedKmh) {
        case let .success(json):
            // A new turn supersedes whatever the agent was still saying.
            stopAgentSpeech()
            webSocket?.send(.string(json)) { _ in }
            return .success(())
        case let .failure(reason):
            return .failure(reason)
        }
    }

    /// Shows the model a picture: a JPEG as base64, already scaled to fit
    /// (see jpegBase64ForImageInput). With `text` it is a typed turn with the
    /// picture attached; without, the model sees it with the user's next turn.
    @MainActor @discardableResult
    func sendImageInput(jpegBase64: String, text: String? = nil) -> Result<Void, ImageInputRejection> {
        let current = state
        let ready = socketOpen && current.connection == .ready
        let now = ProcessInfo.processInfo.systemUptime
        switch prepareImageInput(
            jpegBase64: jpegBase64,
            text: text,
            imageInputSupported: current.capabilities.imageInput,
            ready: ready,
            speedKmh: rideSpeed.currentSpeedKmh
        ) {
        case let .success(json):
            // A picture that cannot go is not counted, and is not said to have gone.
            guard let webSocket else { return .failure(.notReady) }
            if let refused = imageLimiter.rejection(at: now) { return .failure(refused) }
            imageLimiter.didSend(at: now)
            // With words it is a turn of the user's, which supersedes whatever the agent was still saying.
            if !(text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { stopAgentSpeech() }
            webSocket.send(.string(json)) { _ in }
            return .success(())
        case let .failure(reason):
            return .failure(reason)
        }
    }

    /// Turns the camera on and sends the assistant a frame a second until
    /// `stopLiveVideo`. The assistant sees the newest frame with the user's
    /// next turn; a frame starts nothing. Says why when it could not start.
    @MainActor
    func startLiveVideo() async -> VideoStartResult {
        guard !liveVideoState.active else { return .started }
        guard liveVideoReady() else { return .notReady }
        // One camera at a time: a recording keeps it, and a photo or a recording asked for later takes it.
        guard !state.recording else { return .busy }
        cameraController.willUseCamera = { [weak self] in self?.stopLiveVideo() }
        videoCamera.onLost = { [weak self] in self?.stopLiveVideo() }
        let result = await videoCamera.start(position: .front)
        guard result == .started else { return result }
        // The session may have ended while the user was asked for the camera.
        guard liveVideoState.begin(supported: state.capabilities.videoInput, ready: liveVideoReadyNow()) else {
            videoCamera.stop()
            return .notReady
        }
        update {
            $0.liveVideo = true
            $0.liveVideoBackCamera = false
        }
        let timer = Timer(timeInterval: videoInputInterval, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.sendLiveVideoFrame() }
        }
        // In the common modes, so frames keep going while the conversation is being scrolled.
        RunLoop.main.add(timer, forMode: .common)
        videoTimer = timer
        // The first frame as soon as the camera has one, not a whole second later.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in
            MainActor.assumeIsolated { self?.sendLiveVideoFrame() }
        }
        return .started
    }

    /// Turns the camera off and tells the relay (`video.stop`). Also on session
    /// end, a lost connection and the app going to the background.
    @MainActor
    func stopLiveVideo() {
        guard liveVideoState.active else { return }
        if liveVideoState.end(ready: liveVideoReadyNow()) {
            webSocket?.send(.string(videoStopEvent)) { _ in }
        }
        liveVideoEnded()
    }

    /// Switches between the front and the back camera.
    @MainActor
    func switchLiveVideoCamera() async {
        guard liveVideoState.active, await videoCamera.switchCamera() else { return }
        update { $0.liveVideoBackCamera = self.videoCamera.position == .back }
    }

    private func liveVideoEnded() {
        videoTimer?.invalidate()
        videoTimer = nil
        videoCamera.stop()
        update { $0.liveVideo = false }
    }

    private func liveVideoReadyNow() -> Bool { socketOpen && state.connection == .ready }

    @MainActor private func liveVideoReady() -> Bool { state.capabilities.videoInput && liveVideoReadyNow() }

    /// Takes the newest frame, makes its JPEG off the main thread (one at a
    /// time) and sends it. A frame that cannot be made to fit is skipped; the
    /// next is a second away.
    @MainActor private func sendLiveVideoFrame() {
        guard liveVideoState.active else { return }
        videoCamera.keepLevel()
        guard !videoEncoding, let buffer = videoCamera.takeNewestFrame() else { return }
        videoEncoding = true
        let frame = CameraFrame(buffer: buffer)
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let jpeg = jpegBase64ForVideoFrame(frame.buffer)
            DispatchQueue.main.async {
                guard let self else { return }
                self.videoEncoding = false
                guard let jpeg else { return }
                self.sendVideoFrame(jpegBase64: jpeg)
            }
        }
    }

    @MainActor @discardableResult
    func sendVideoFrame(jpegBase64: String, now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Result<Void, VideoInputRejection> {
        switch liveVideoState.frameEvent(
            jpegBase64: jpegBase64,
            supported: state.capabilities.videoInput,
            ready: liveVideoReadyNow(),
            now: now
        ) {
        case let .success(json):
            webSocket?.send(.string(json)) { _ in }
            return .success(())
        case let .failure(reason):
            return .failure(reason)
        }
    }

    @MainActor fileprivate func announceThermal(_ announcement: ThermalAnnouncement) {
        let line = L(announcement.messageKey)
        if announcement.spoken && state.handsFree { speak(line) }
        showTransientNotice(line)
    }

    @MainActor fileprivate func applyCapturePolicy(_ policy: CapturePolicy) {
        update { $0.thermalShedding = policy.shedNonEssential }
        shedExtrasForHeat(policy, torch: torchDevice, music: music, hudCast: hudCast)
        guard state.recording else { return }
        Task { @MainActor [weak self] in
            guard let self else { return }
            _ = await self.cameraController.enforce(policy)
        }
    }

    private func showTransientNotice(_ text: String) {
        transientNoticeGeneration += 1
        let generation = transientNoticeGeneration
        update {
            $0.transientNotice = text
            $0.statusText = text
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
            guard let self, self.transientNoticeGeneration == generation else { return }
            self.update { $0.transientNotice = nil }
        }
    }
}

// MARK: - text chat

/// Typing to the assistant with no voice session: no microphone, no audio session, no permission
/// prompt and no spoken reply. It reuses the session's socket, credential, reconnect, transcript and
/// device-command code in a "text mode" instead of a second protocol client: the one `/agent` socket
/// is opened by the first message, asks for `modality: "text"` in `session.start`, and is closed when
/// Chat is left, after an idle close from the relay, or before hands-free starts.
extension AgentSession {
    /// Sends one typed message in a text chat, connecting first when no text chat is open. The message
    /// shows as sending at once and goes out when the relay has started the session. Returns why it
    /// was refused (the field keeps its words), or success once it is queued.
    @discardableResult
    func sendTextChatMessage(_ raw: String, url: String, authToken: String, allowSelfSignedTls: Bool) -> Result<Void, TextChatRejection> {
        guard !lifecycle.active else { return .failure(.handsFree) }
        let text: String
        switch validateTextChatMessage(raw, speedKmh: rideSpeed.currentSpeedKmh, incident: incidentShowing.value) {
        case .failure(let reason): return .failure(reason)
        case .success(let valid): text = valid
        }
        guard Self.relayEndpointRequest(relayURL: url, authToken: authToken) != nil else { return .failure(.badRelay) }
        textReconnectUsed = false
        queueTextChat(text, url: url, authToken: authToken, allowSelfSignedTls: allowSelfSignedTls)
        return .success(())
    }

    /// Tap to retry: the failed message (or an answer that never finished) is sent again, on purpose.
    @discardableResult
    func retryTextChatMessage(id: UUID, url: String, authToken: String, allowSelfSignedTls: Bool) -> Result<Void, TextChatRejection> {
        guard let item = state.textOutbox.first(where: { $0.id == id && $0.status == .failed }) else { return .success(()) }
        let result = sendTextChatMessage(item.text, url: url, authToken: authToken, allowSelfSignedTls: allowSelfSignedTls)
        if case .success = result { update { $0.textOutbox.removeAll { $0.id == id } } }
        return result
    }

    /// Chat is open and the app is in front (or it is not): a text chat lives on only while it is, for a
    /// short grace after that, and then closes. Nothing is kept alive in the background.
    func setTextChatVisible(_ visible: Bool) {
        textCloseWork?.cancel()
        textCloseWork = nil
        guard !visible else { return }
        stopReadingAloud()
        guard textMode else { return }
        let work = DispatchWorkItem { [weak self] in
            self?.textCloseWork = nil
            self?.closeTextChat()
        }
        textCloseWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + textChatCloseGrace, execute: work)
    }

    /// Closes the text chat's socket on purpose. What was not yet echoed stays, marked as not sent.
    func closeTextChat() {
        textCloseWork?.cancel()
        textCloseWork = nil
        guard textMode else { return }
        textMode = false
        stopTextLocation()
        intentionalClose = true
        reconnectWorkItem?.cancel()
        reconnectWorkItem = nil
        invalidateDeviceCommands()
        let socket = webSocket
        withTransportLock {
            socketOpen = false
            webSocket = nil
        }
        socket?.cancel(with: .normalClosure, reason: nil)
        relayNavigationSearch.failPending()
        finishTextChatOffline(failing: true)
    }

    // MARK: connecting

    private var textSocketReady: Bool {
        textMode && socketOpen && state.connection == .ready && webSocket != nil
    }

    private func queueTextChat(_ text: String, url: String, authToken: String, allowSelfSignedTls: Bool) {
        stopReadingAloud()
        // A changed relay, credential, certificate rule or voice choice starts a new conversation on the new one.
        let key = [url, authToken, allowSelfSignedTls ? "1" : "0", state.voiceProvider ?? "", VisorTheme.shared.language.rawValue].joined(separator: "\n")
        if let old = textChatKey, old != key {
            closeTextChat()
            textResumeId = nil
        }
        // The relay ended this conversation and is closing: the message starts a new one instead of going into it.
        if textConversationEnded { closeTextChat() }
        textChatKey = key
        textReplyStopped = false
        update {
            // An answer that was cut off is let go with the next message: below the newest answer its line
            // would read as that answer's. Its words are in the transcript.
            $0.textOutbox.removeAll { $0.status == .failed && $0.echoed }
            $0.textOutbox.append(TextOutboxItem(id: UUID(), text: text, status: .queued))
            $0.textNotice = nil
            $0.awaitingReply = true
        }
        if textSocketReady {
            // Location may have been off, or not allowed, when the chat connected: each message looks again
            // until it is known.
            lookForTextLocation()
            flushTextOutbox()
        } else if !textMode || webSocket == nil {
            openTextChat(url: url, authToken: authToken, allowSelfSignedTls: allowSelfSignedTls)
        }
        // Otherwise the socket is still connecting: the message goes out when the session starts.
        watchTextSilence()
    }

    private func openTextChat(url: String, authToken: String, allowSelfSignedTls: Bool) {
        relayURL = url
        self.authToken = authToken
        if allowSelfSignedTls != allowSelfSigned {
            allowSelfSigned = allowSelfSignedTls
            urlSession.finishTasksAndInvalidate()
            urlSession = makeSession()
        }
        signInDeferred = nil
        preferWebRTC = false
        textMode = true
        textConversationEnded = false
        intentionalClose = false
        reconnectWorkItem?.cancel()
        reconnectWorkItem = nil
        reconnectPolicy.reset()
        update {
            $0.textChatActive = true
            $0.authRequired = false
        }
        if connect() {
            startTextLocation()
        } else {
            textMode = false
            finishTextChatOffline(failing: true, notice: L("st.badRelayURL"))
        }
    }

    /// session.started on a text chat's socket: it must say it is a text chat, or it is a voice session
    /// that must not be left running.
    fileprivate func textChatStarted(provider: String, capabilities: ProviderCapabilities, resume: String?, modality: String?) {
        guard modality == "text" else {
            failTextChat(L("chat.unavailableRelay"))
            return
        }
        withTransportLock { socketOpen = true }
        textResumeId = resume
        update {
            $0.provider = provider
            $0.isLive = true
            $0.capabilities = capabilities
            $0.connection = .ready
            $0.statusText = L("st.ready")
        }
        sendTextLocationIfOwed()
        flushTextOutbox()
    }

    // MARK: weather position

    /// One position for the relay's weather, only when location is already allowed: typing never raises the
    /// permission question and never leaves a location stream running. Not logged, and it feeds nothing else.
    private func startTextLocation() {
        textLocator.cancel()
        textLocation = nil
        textStartSent = false
        textLocationInStart = false
        textLocationOwed = false
        textLookup = nil
        lookForTextLocation()
    }

    /// One lookup, unless the position is known or already being looked for.
    private func lookForTextLocation() {
        guard textLocation == nil, textLookup == nil, textLocator.isAllowed else { return }
        let lookup = UUID()
        textLookup = lookup
        textLocator.locate { [weak self] coordinate in
            DispatchQueue.main.async {
                guard let self, self.textLookup == lookup else { return }
                self.textLookup = nil
                self.textLocationArrived(coordinate)
            }
        }
    }

    private func textLocationArrived(_ coordinate: CLLocationCoordinate2D?) {
        guard textMode, let coordinate, !textLocationInStart else { return }
        textLocation = coordinate
        // session.start already went out without it: one location.update once the session has started.
        if textStartSent {
            textLocationOwed = true
            sendTextLocationIfOwed()
        }
    }

    private func sendTextLocationIfOwed() {
        guard textLocationOwed, textSocketReady, let socket = webSocket, let coordinate = textLocation else { return }
        textLocationOwed = false
        textLocationInStart = true
        socket.send(.string(buildLocationUpdate(lat: coordinate.latitude, lon: coordinate.longitude, speedKmh: nil))) { _ in }
    }

    private func stopTextLocation() {
        textLocator.cancel()
        textLookup = nil
        textLocationOwed = false
        textStartSent = false
    }

    /// Writes every queued message to the socket, oldest first, once each.
    private func flushTextOutbox() {
        guard textSocketReady, let socket = webSocket else { return }
        let waiting = state.textOutbox.filter { $0.status == .queued }
        guard !waiting.isEmpty else { return }
        for item in waiting { socket.send(.string(buildTextInputEvent(item.text))) { _ in } }
        let ids = Set(waiting.map(\.id))
        update {
            for index in $0.textOutbox.indices where ids.contains($0.textOutbox[index].id) { $0.textOutbox[index].status = .sent }
        }
    }

    // MARK: events

    fileprivate func handleTextChatTranscript(turnId: String, deliveryId: String, speaker: Speaker, text: String, final: Bool) {
        pushTranscript(speaker: speaker, text: text, final: final, turnId: turnId, deliveryId: deliveryId)
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        switch speaker {
        case .rider where final:
            // The echo is the message: it replaces the sending entry, so nothing shows twice.
            lastEchoedText = clean
            replyPending = true
            update {
                let index = $0.textOutbox.firstIndex { $0.status == .sent && $0.text == clean }
                    ?? $0.textOutbox.firstIndex { $0.status == .failed && !$0.echoed && $0.text == clean }
                    ?? $0.textOutbox.firstIndex { $0.status == .sent }
                if let index { $0.textOutbox.remove(at: index) }
            }
        case .agent:
            replyPending = false
            guard final else { break }
            update {
                if !$0.textOutbox.contains(where: { $0.status != .failed && !$0.echoed }) { $0.awaitingReply = false }
            }
        default:
            break
        }
    }

    fileprivate func textChatError(_ message: String) {
        // The rider's own message was echoed but never answered: it can be tapped to send again.
        let lost = replyPending && !lastEchoedText.isEmpty ? lastEchoedText : nil
        let answering = replyPending || state.transcript.last.map { $0.speaker == .agent && !$0.final } == true
        replyPending = false
        textReplyStopped = false
        settleTextReply()
        update {
            if let lost { $0.textOutbox.append(TextOutboxItem(id: UUID(), text: lost, status: .failed, echoed: true)) }
            if !answering, let index = $0.textOutbox.firstIndex(where: { $0.status == .sent }) {
                // The relay answered with an error where the echo of the oldest message should have come (it
                // refuses one message per error). With an answer pending the error is that answer's: the messages
                // after it are still with the relay, which echoes them, so they are not offered to send twice.
                $0.textOutbox[index].status = .failed
            }
            $0.textNotice = message
            $0.awaitingReply = $0.textOutbox.contains { $0.status != .failed && !$0.echoed }
        }
    }

    /// Stops the text chat's answer: `reply.stop` goes out once, and the dots go at once. The relay then sends the
    /// final of what showed and `ready`; neither is a lost answer. Nothing is sent to a relay without `replyStop`.
    @discardableResult
    func stopTextChatReply() -> Bool {
        guard state.canStopReply, textSocketReady, let socket = webSocket else { return false }
        socket.send(.string(replyStopEvent)) { _ in }
        replyPending = false
        textReplyStopped = true
        update { $0.awaitingReply = false }
        return true
    }

    /// A reply that will not grow any more (the relay is ready, it failed, or the connection ended) stays as it
    /// stands: final, so it loses its "…", can be read aloud, and is stored with the history.
    private func settleTextReply() {
        update {
            for index in $0.transcript.indices where !$0.transcript[index].final { $0.transcript[index].final = true }
        }
    }

    /// While an answer is awaited the relay must be heard from: after `textReplySilenceLimit` of nothing at all the
    /// connection is taken as dropped and goes the way of any drop (one reconnect for what was not echoed, else a
    /// lost answer to tap). The socket is pinged, but an unanswered ping is not noticed by itself.
    private func watchTextSilence() {
        textSilenceWork?.cancel()
        textSilenceWork = nil
        guard textMode, state.awaitingReply, let socket = webSocket else { return }
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.textMode, self.state.awaitingReply, socket === self.webSocket else { return }
            self.textSilenceWork = nil
            socket.cancel(with: .goingAway, reason: nil)
            self.handleSocketClosed(socket)
        }
        textSilenceWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + textReplySilenceLimit, execute: work)
    }

    /// The text chat cannot go on (the relay did not honor it): the socket is closed, never left as a voice session.
    private func failTextChat(_ notice: String) {
        textMode = false
        stopTextLocation()
        intentionalClose = true
        reconnectWorkItem?.cancel()
        reconnectWorkItem = nil
        invalidateDeviceCommands()
        let socket = webSocket
        withTransportLock {
            socketOpen = false
            webSocket = nil
        }
        socket?.cancel(with: .normalClosure, reason: nil)
        finishTextChatOffline(failing: true, notice: notice)
    }

    /// Forgets every word of the text chat that is not in the stored transcript.
    private func discardTextChatWords() {
        lastEchoedText = ""
        replyPending = false
        update {
            $0.textOutbox.removeAll()
            $0.textNotice = nil
            $0.awaitingReply = false
        }
    }

    /// Back to "not connected": nothing connects until the next send.
    private func finishTextChatOffline(failing: Bool, notice: String? = nil, keepWaiting: Bool = false) {
        replyPending = false
        textReplyStopped = false
        textSilenceWork?.cancel()
        textSilenceWork = nil
        // The connection is gone, so a reply that was streaming ends here.
        settleTextReply()
        update {
            $0.textChatActive = false
            $0.connection = .offline
            $0.statusText = L("conn.offline")
            $0.capabilities = ProviderCapabilities()
            $0.toolActivityBusy = false
            $0.overWebRTC = false
            if !keepWaiting { $0.awaitingReply = false }
            if let notice { $0.textNotice = notice }
            if failing {
                for index in $0.textOutbox.indices where $0.textOutbox[index].status != .failed { $0.textOutbox[index].status = .failed }
            }
        }
    }

    // MARK: closing

    fileprivate func handleTextSocketClosed(_ task: any RelaySocket) {
        relayNavigationSearch.failPending()
        let unechoed = state.textOutbox.contains { $0.status != .failed && !$0.echoed }
        let answerLost = state.awaitingReply && !unechoed
        let close = FinalRelayClose(task.closeCode.rawValue)
        let status = (task.response as? HTTPURLResponse).map(\.statusCode)
        textMode = false
        stopTextLocation()

        func offline(notice: String? = nil) {
            finishTextChatOffline(failing: true, notice: notice)
            if answerLost, !lastEchoedText.isEmpty {
                let text = lastEchoedText
                update { $0.textOutbox.append(TextOutboxItem(id: UUID(), text: text, status: .failed, echoed: true)) }
            }
        }

        // The relay refuses the credential: the sign-in the app already has goes ahead; the words stay as not sent.
        if close == .credentialsRejected || status == 401 {
            offline()
            requestSignIn(for: crashEndpoint, restartsHandsFree: false)
            return
        }
        if let status, status != 101, !Self.isRetryableUpgradeRefusal(status) {
            offline(notice: L("chat.relayRefused", ("status", String(status))))
            return
        }
        switch close {
        case .idleEnded?, .conversationEnded?:
            // The relay closes an idle text chat: normal, with no error. The next send reconnects and resumes.
            // After session.ended the conversation is over: what it did not echo is left to tap, never resent.
            if unechoed && !textReconnectUsed && !textConversationEnded { reconnectTextChat() } else { offline() }
        case .minutesUsedUp?:
            offline(notice: close?.statusText)
        case .credentialsRejected?:
            offline()
        case nil:
            if unechoed && !textReconnectUsed {
                reconnectTextChat()
            } else {
                offline()
            }
        }
    }

    /// The socket dropped before the relay echoed a message: one reconnect, and what was not echoed goes out
    /// again. Anything the relay did echo is never sent a second time.
    private func reconnectTextChat() {
        textReconnectUsed = true
        textReplyStopped = false
        // Nothing more comes on the socket that dropped: a reply it was streaming ends as it stands.
        settleTextReply()
        update {
            for index in $0.textOutbox.indices where $0.textOutbox[index].status == .sent { $0.textOutbox[index].status = .queued }
            $0.connection = .connecting
        }
        withTransportLock { webSocket = nil }
        textMode = true
        intentionalClose = false
        if connect() {
            startTextLocation()
            watchTextSilence()
        } else {
            textMode = false
            finishTextChatOffline(failing: true)
        }
    }

    // MARK: reading a message aloud

    /// Reads one assistant message in Max's live voice, fetched from the relay; tap again, while it loads
    /// or plays, to stop. Never automatic, and not during hands-free or a crash incident. Never the
    /// platform's text-to-speech: when the voice cannot be had, the rider is told and nothing is said.
    func toggleReadAloud(_ item: TranscriptItem, relay: ReadAloudRelay? = nil) {
        if state.readingAloudId == item.id || state.loadingAloudId == item.id {
            stopReadingAloud()
            return
        }
        guard !lifecycle.active, !incidentShowing.value, !crashLineSpeaking, item.speaker == .agent else { return }
        let words = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !words.isEmpty else { return }
        stopReadingAloud()
        speechOutput.stopAll()
        let gender = state.voiceGender
        let key = gender.wire + "\n" + words
        if let hit = readAloudCache.first(where: { $0.key == key }) {
            playReadAloud(hit.audio, id: item.id)
            return
        }
        let relay = relay ?? ReadAloudRelay(url: relayURL, authToken: authToken, allowSelfSignedTls: allowSelfSigned)
        guard let request = ReadAloudHTTP.request(relay: relay, text: words, voiceGender: gender) else {
            update { $0.textNotice = L("chat.speak.failed") }
            return
        }
        update { $0.loadingAloudId = item.id }
        let generation = readAloudGeneration
        readAloudCancel = readAloudFetch(request) { [weak self] result in
            guard let self, generation == self.readAloudGeneration else { return }
            self.readAloudCancel = nil
            switch result {
            case .success(let audio):
                self.readAloudCache.removeAll { $0.key == key }
                self.readAloudCache.append((key, audio))
                if self.readAloudCache.count > Self.readAloudCacheLimit { self.readAloudCache.removeFirst() }
                self.playReadAloud(audio, id: item.id)
            case .failure(let failure):
                self.readAloudFailed(failure)
            }
        }
    }

    private func playReadAloud(_ audio: Data, id: Int) {
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .spokenAudio, options: [.interruptSpokenAudioAndMixWithOthers])
        try? session.setActive(true)
        let generation = readAloudGeneration
        let started = readAloudPlayer.play(audio) { [weak self] in
            guard let self, generation == self.readAloudGeneration else { return }
            self.stopReadingAloud()
        }
        guard started else {
            readAloudFailed(.failed)
            return
        }
        readAloudPlaying = true
        update {
            $0.loadingAloudId = nil
            $0.readingAloudId = id
        }
    }

    private func readAloudFailed(_ failure: ReadAloudFailure) {
        stopReadingAloud()
        update { $0.textNotice = L(failure == .unavailable ? "chat.speak.unavailable" : "chat.speak.failed") }
    }

    /// Stops the fetch or the playback, whichever is under way.
    func stopReadingAloud() {
        guard readAloudPlaying || readAloudCancel != nil || state.readingAloudId != nil || state.loadingAloudId != nil else { return }
        readAloudGeneration += 1
        readAloudCancel?()
        readAloudCancel = nil
        let wasPlaying = readAloudPlaying
        readAloudPlaying = false
        readAloudPlayer.stop()
        update {
            $0.readingAloudId = nil
            $0.loadingAloudId = nil
        }
        if wasPlaying, !lifecycle.active {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    #if DEBUG
    /// Tests: what a text chat must never have: audio capture, a transmitting mic, a voice session.
    var debugTextChatAudioIdle: Bool { !captureStarted && !transmitting && !lifecycle.active && !state.handsFree }
    var debugTextMode: Bool { textMode }
    /// Tests: the text chat's position finder.
    func debugUseTextLocator(_ locator: any TextChatLocating) { textLocator = locator }
    var debugTextResumeId: String? { textResumeId }
    /// Tests: the bike's speed, as a mock relay session reports it.
    func debugSetRideSpeed(_ kmh: Double) {
        rideSpeed.sessionStarted(mock: true)
        rideSpeed.recordRelay(speedKmh: kmh)
    }
    /// Tests: the voice fetch and the player, instead of the relay and the speaker.
    func debugUseReadAloud(fetch: @escaping ReadAloudFetch, player: ReadAloudPlaying) {
        readAloudFetch = fetch
        readAloudPlayer = player
    }
    #endif
}
