import AVFoundation
import CoreLocation
import XCTest
@testable import MaxHelmet

// Seeded, deterministic interleavings of everything that can happen around a
// crash incident. A real AgentSession is driven with its crash controller
// wired to it exactly as in the app (`debugReplaceCrashController` builds it
// with the session's own wiring); only the world around it is fake: the clock
// and the controller's own timer, the socket, HTTP, location, siren, speech
// output, background time and the on-disk record. Relay events reach the
// session through its own event handling.
//
// The oracle is built from what the fakes saw (what the relay received and
// answered, what was said and cut, what was shown) and from the test's own
// model: which incident an alert, a line or an answer belongs to, the
// cadence, the 10-minute limit and the cancel rule are this file's, never
// read from the code under test. The invariants I1-I12 and D7/D8 of the crash
// delivery rules are checked after every step and once everything is quiet.
//
// A fixed list of seeds runs in the suite, in two mixes (delivery and
// speech). TEST_RUNNER_CRASH_INTERLEAVINGS=<n> runs n more of each;
// TEST_RUNNER_CRASH_INTERLEAVINGS_BASE=<seed> picks the first.

// MARK: - deterministic randomness

struct SplitMix64 {
    private var state: UInt64
    init(seed: UInt64) { state = seed }
    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
    mutating func int(_ bound: Int) -> Int { Int(next() % UInt64(bound)) }
    mutating func pick<T>(_ items: [(Int, T)]) -> T {
        let total = items.reduce(0) { $0 + $1.0 }
        var roll = int(total)
        for (weight, item) in items {
            if roll < weight { return item }
            roll -= weight
        }
        return items[items.count - 1].1
    }
}

// MARK: - the test's own rules

/// The rules as this test states them, independently of the code.
enum CrashModel {
    /// Seconds after the n-th attempt (1-based) before the next: 1, 2, 4, 8, 8, 8, then 30.
    static func retryDelay(afterAttempts n: Int) -> TimeInterval {
        let steps: [TimeInterval] = [1, 2, 4, 8, 8, 8]
        return n >= 1 && n <= steps.count ? steps[n - 1] : 30
    }
    static let cancelLimit: TimeInterval = 600
    static let checkInS: TimeInterval = 15
    static let alarmS: TimeInterval = 30
    static let postsPerMinute = 30
    /// `CrashRelayDelivery`'s request timeout.
    static let postTimeout: TimeInterval = 15
    static let cancelPostsPerMinute = 24
    /// How long a crash line is given to be said before it counts as finished
    /// with no report: a second to start, its reading time (three Chinese
    /// characters or ten Latin letters a second), and ten seconds of grace.
    static func lineBound(_ text: String) -> TimeInterval {
        11 + text.unicodeScalars.reduce(0.0) { total, scalar in
            total + ((0x3400...0x9FFF).contains(scalar.value) ? 0.35
                : CharacterSet.alphanumerics.contains(scalar) ? 0.1 : 0)
        }
    }

    /// Rider transcripts with what they must do during a check-in (echo-rule.md).
    static let cancels = ["我没事", "没事", "我没事了", "取消", "我，没事", "没事 我没事", "我没事，不用打电话",
                          "I'm OK", "I'm okay", "I am fine", "cancel", "false alarm", "I'm OK, cancel it",
                          "我没事 你还好吗", "I am fine, if you're fine"]
    static let notCancels = ["你还好吗没事", "回答我没事", "请回答“我没事”", "我没事或", "我没事，或点一下屏幕",
                             "say I'm OK", "I'm OK, or tap the screen", "are you OK", "不是没事", "没事吧", "不要取消",
                             "I'm not OK", "I don't want to cancel", "ok", "don't call", "我没事点一下屏幕",
                             "I'm OK if you're fine", "你好"]
    /// The phone's own lines: none of them, heard back, cancels.
    static let lineKeys = ["crash.line.checkIn", "crash.ack.notified", "crash.ack.failed", "crash.ack.unconfigured",
                           "crash.ack.none", "crash.ack.signedOut", "crash.cancel.unconfirmed"]
}

// MARK: - the world's parts

/// A relay (0 = A, 1 = B) and a credential (0 = none, 1, 2).
struct InterleavingPair: Hashable, CustomStringConvertible {
    var relay: Int
    var token: Int
    var endpoint: CrashRelayEndpoint {
        CrashRelayEndpoint(relayURL: Self.url(relay), authToken: token == 0 ? "" : "t\(token)")
    }
    static func url(_ relay: Int) -> String {
        relay == 0 ? "wss://relay-a.example.com/agent" : "wss://relay-b.example.com/agent"
    }
    var description: String { "\(relay == 0 ? "A" : "B")\(token)" }
    init(relay: Int, token: Int) { self.relay = relay; self.token = token }
    init?(_ endpoint: CrashRelayEndpoint) {
        for relay in 0...1 {
            for token in 0...2 where InterleavingPair(relay: relay, token: token).endpoint == endpoint {
                self.init(relay: relay, token: token)
                return
            }
        }
        return nil
    }
}

/// What is said: the utterances given, what was cut, and what is being said now.
final class RecordingSpeech: SpeechOutput {
    struct Given { let text: String; let step: Int; let afterCrashLine: Bool; let incidentOpen: Bool }
    private(set) var queue: [String] = []
    private(set) var given: [Given] = []
    private(set) var cuts: [(text: String, step: Int)] = []
    private var elapsed: TimeInterval = 0
    /// When each line in the queue was given: the bound of one whose finish report is lost.
    private var givenAt: [TimeInterval] = []
    var now: () -> TimeInterval = { 0 }
    var step = 0
    var isCrashLine: (String) -> Bool = { _ in false }
    var incidentOpen: () -> Bool = { false }
    /// The utterances in the queue, in step with it: what the synthesizer's
    /// delegate is told when a line is finished.
    private var utterances: [AVSpeechUtterance] = []
    var finished: (AVSpeechUtterance) -> Void = { _ in }
    var isSpeaking: Bool { !queue.isEmpty }

    func speak(_ utterance: AVSpeechUtterance) {
        let text = utterance.speechString
        given.append(Given(text: text, step: step, afterCrashLine: queue.last.map(isCrashLine) ?? false,
                           incidentOpen: incidentOpen()))
        if queue.isEmpty { elapsed = 0 }
        givenAt.append(now())
        utterances.append(utterance)
        queue.append(text)
    }

    func stopAll() {
        if let head = queue.first { cuts.append((head, step)) }
        queue.removeAll()
        givenAt = []
        utterances.removeAll()
    }

    /// Time passes: each utterance takes 2.5 s.
    func advance(_ seconds: TimeInterval) {
        elapsed += seconds
        while let _ = queue.first, elapsed >= 2.5 {
            finished(utterances.removeFirst())
            queue.removeFirst()
            givenAt.removeFirst()
            elapsed -= 2.5
        }
        if queue.isEmpty { elapsed = 0 }
    }

    func finishCurrent() {
        if !queue.isEmpty { finished(utterances.removeFirst()); queue.removeFirst(); givenAt.removeFirst() }
        elapsed = 0
    }

    /// The synthesizer's finish report for the line being said never comes.
    func loseFinish() -> (text: String, givenAt: TimeInterval)? {
        guard !queue.isEmpty else { return nil }
        utterances.removeFirst()
        return (queue.removeFirst(), givenAt.removeFirst())
    }
}

private final class InterleavingMotion: MotionStreaming, @unchecked Sendable {
    var onSample: ((CrashSample) -> Void)?
    func start() {}
    func stop() {}
}

private final class InterleavingLocationStream: LocationStreaming {
    var onUpdate: ((CLLocationCoordinate2D) -> Void)?
    var onFailure: ((String) -> Void)?
    func authorization() -> LocationAuthorization { .authorized }
    func requestAccess() async -> Bool { true }
    func start() { onUpdate?(CLLocationCoordinate2D(latitude: 31.23, longitude: 121.47)) }
    func stop() {}
}

private final class InterleavingRouteSearch: NavigationRouteSearching, @unchecked Sendable {
    func route(to query: String, from origin: CLLocationCoordinate2D) async -> NavigationRoute? {
        let destination = CLLocationCoordinate2D(latitude: 31.24, longitude: 121.49)
        return NavigationRoute(
            destinationName: query, destinationCoordinate: destination, polyline: [origin, destination],
            steps: [ManeuverStep(instruction: "到达终点", coordinate: destination, alongRouteMeters: 2000)],
            totalDistanceMeters: 2000, totalEtaSeconds: 400
        )
    }
    func reroute(to destination: CLLocationCoordinate2D, from origin: CLLocationCoordinate2D) async -> NavigationRoute? { nil }
    func failPending() {}
}

private final class InterleavingBackgroundTime: CrashBackgroundTasking {
    var open: [Int: () -> Void] = [:]
    private var next = 0
    func begin(expiration: @escaping () -> Void) -> CrashBackgroundTaskToken? {
        next += 1
        open[next] = expiration
        return CrashBackgroundTaskToken(raw: next)
    }
    func end(_ token: CrashBackgroundTaskToken) { open[token.raw] = nil }
    func expire() { for expiration in Array(open.values) { expiration() } }
}

// The resilience coordinator's world, so D9 drives the call through the
// coordinator's own entry points (interruption events), not `suspendAudio` /
// `debugAudioCameBack` directly. All fakes are deterministic: the scheduler
// runs only when the run advances it, on the same clock as everything else.
@MainActor
private final class InterleavingAudioEvents: AudioSessionEventSource {
    private var handler: (@MainActor (AudioSessionEvent) -> Void)?
    func start(_ handler: @escaping @MainActor (AudioSessionEvent) -> Void) { self.handler = handler }
    func stop() { handler = nil }
    func send(_ event: AudioSessionEvent) { handler?(event) }
}

@MainActor
private final class InterleavingNetwork: NetworkPathSource {
    private var handler: (@MainActor (NetworkPathSnapshot) -> Void)?
    func start(_ handler: @escaping @MainActor (NetworkPathSnapshot) -> Void) { self.handler = handler }
    func stop() { handler = nil }
    func send(_ satisfied: Bool, _ interface: NetworkInterface? = .wifi) {
        handler?(NetworkPathSnapshot(satisfied: satisfied, interface: interface))
    }
}

@MainActor
private final class InterleavingScheduler: ResilienceScheduling {
    private final class Entry: ResilienceTimer {
        let deadline: TimeInterval
        let work: @MainActor () -> Void
        var cancelled = false
        init(deadline: TimeInterval, work: @escaping @MainActor () -> Void) { self.deadline = deadline; self.work = work }
        func cancel() { cancelled = true }
    }
    private(set) var now: TimeInterval = 0
    private var entries: [Entry] = []
    var pending: Int { entries.filter { !$0.cancelled }.count }
    func schedule(after delay: TimeInterval, _ work: @escaping @MainActor () -> Void) -> ResilienceTimer {
        let entry = Entry(deadline: now + delay, work: work)
        entries.append(entry)
        return entry
    }
    func advance(by seconds: TimeInterval) {
        let target = now + seconds
        while let next = entries.filter({ !$0.cancelled && $0.deadline <= target }).min(by: { $0.deadline < $1.deadline }) {
            now = next.deadline
            next.cancelled = true
            next.work()
        }
        now = target
        entries.removeAll { $0.cancelled }
    }
}

@MainActor
private final class InterleavingCalls: CallStateSource {
    var callInProgress = false
}

// MARK: - events

enum InterleavingOutcome: CustomStringConvertible {
    case ack(CrashAckStatus), accepted, badRequest, unauthorised, forbidden, retryLater
    var description: String {
        switch self {
        case let .ack(status): return ".ack(.\(status))"
        case .accepted: return ".accepted"
        case .badRequest: return ".badRequest"
        case .unauthorised: return ".unauthorised"
        case .forbidden: return ".forbidden"
        case .retryLater: return ".retryLater"
        }
    }
}

enum InterleavingEvent: CustomStringConvertible {
    case startHandsFree, sessionStarted, close(Int), upgradeRefused(Int), socketSilent(Bool), stopHandsFree
    case crash, wait(Double), locate(Bool), tapCancel, say(String, final: Bool), hearBack(Int, zh: Bool, part: Int)
    case socketAck(Int, CrashAckStatus), answerPost(Int, InterleavingOutcome)
    case answerPostFor(cancel: Bool, incident: Int, InterleavingOutcome), speechFinished
    case editRelay, editToken, signOut, signOutOther, signInHere, signInElsewhere
    case logOnly(Bool), dismissNotice
    case hearing, agentTranscript, agentAudio, hazard
    /// A destination asked for (with no incident open) and waiting for the rider's yes.
    case navigationWaiting
    case suspend, killAndRelaunch
    /// A phone call takes the audio (the audio-session interruption), and gives it back.
    case callBegins, callEnds
    /// The synthesizer's finish report for the crash line being said never
    /// comes: it counts as said until its bound has passed.
    case finishLost
    /// Every POST out answered "try again later".
    case retryAll
    /// Only in generation: the relay refusing and accepting the pair again
    /// many times in a row, every POST answered "try again later".
    case relayFlaps

    var description: String {
        switch self {
        case .startHandsFree: return ".startHandsFree"
        case .sessionStarted: return ".sessionStarted"
        case let .close(code): return ".close(\(code))"
        case let .upgradeRefused(code): return ".upgradeRefused(\(code))"
        case let .socketSilent(on): return ".socketSilent(\(on))"
        case .stopHandsFree: return ".stopHandsFree"
        case .crash: return ".crash"
        case let .wait(s): return ".wait(\(s))"
        case let .locate(fix): return ".locate(\(fix))"
        case .tapCancel: return ".tapCancel"
        case let .say(text, final): return ".say(\"\(text)\", final: \(final))"
        case let .hearBack(key, zh, part): return ".hearBack(\(key), zh: \(zh), part: \(part))"
        case let .socketAck(i, status): return ".socketAck(\(i), .\(status))"
        case let .answerPost(i, outcome): return ".answerPost(\(i), \(outcome))"
        case let .answerPostFor(cancel, incident, outcome): return ".answerPostFor(cancel: \(cancel), incident: \(incident), \(outcome))"
        case .speechFinished: return ".speechFinished"
        case .editRelay: return ".editRelay"
        case .editToken: return ".editToken"
        case .signOut: return ".signOut"
        case .signOutOther: return ".signOutOther"
        case .signInHere: return ".signInHere"
        case .signInElsewhere: return ".signInElsewhere"
        case let .logOnly(on): return ".logOnly(\(on))"
        case .dismissNotice: return ".dismissNotice"
        case .hearing: return ".hearing"
        case .agentTranscript: return ".agentTranscript"
        case .agentAudio: return ".agentAudio"
        case .hazard: return ".hazard"
        case .navigationWaiting: return ".navigationWaiting"
        case .suspend: return ".suspend"
        case .killAndRelaunch: return ".killAndRelaunch"
        case .callBegins: return ".callBegins"
        case .finishLost: return ".finishLost"
        case .callEnds: return ".callEnds"
        case .retryAll: return ".retryAll"
        case .relayFlaps: return ".relayFlaps"
        }
    }
}

// MARK: - one run

@MainActor
final class InterleavingRun {
    struct Violation: Error, CustomStringConvertible {
        let step: Int
        let text: String
        var description: String { "step \(step): \(text)" }
    }

    /// Rare states each run reached, counted across runs.
    static var coverage: [String: Int] = [:]

    private struct Post {
        let id: Int
        let route: CrashRelayRoute
        let incident: String
        let pair: InterleavingPair
        let completion: (CrashRelayOutcome) -> Void
        var at: TimeInterval = 0
    }

    /// What the test knows of one incident (the k-th crash screen).
    private final class Inc {
        let k: Int
        var id: String?
        var escalatedAtStep = -1
        var cancelledAt: TimeInterval?
        /// Owed (I1): the alert was taken, or went out and was not answered 400
        /// untaken. Latched when the incident ends: a 400 on its alert arriving
        /// later does not un-owe a cancel already pending, and an ack for one
        /// never owed makes it owed.
        var cancelOwed = false
        /// Its pair was accepted again (a session started, or a 2xx on a crash
        /// POST): its cancel goes at once, off the cadence, until it has.
        var goAtOnce = false
        var taken = false
        var landed = false
        var alertRejected = false
        var cancelRejected = false
        var resumed = false
        /// The process that knew it is gone and it was not taken up again.
        var gone = false
        /// Owed when the rider closed a notice: the app may not have kept it.
        var mayBeDismissed = false
        /// Gone at a kill, but the app may have kept it (dismissed, or at the
        /// edge of its ten minutes): taken up again if its cancel goes.
        var mayResume = false
        var oneShotCancel = false
        var cancelPair: InterleavingPair?
        /// Its credential was refused: its cancel may move to another one at
        /// once (when the POST still out with the old one is answered).
        var rebindDue = false
        var firstPair: InterleavingPair?
        var firstUseOrder = Int.max
        var alertAttempts: [TimeInterval] = []
        var cancelAttempts: [TimeInterval] = []
        /// When the incident's alert POST last left flight (answered or timed
        /// out): while no socket reaches it, a POST in flight pauses the cadence.
        var alertInFlightEnded: TimeInterval = -.infinity
        /// When the incident's cancel POST last left flight (answered or timed
        /// out): the cadence is paused while a POST is out, and resumes from here.
        var cancelInFlightEnded: TimeInterval = -.infinity
        /// The cancel was dropped because its credential was refused while the
        /// alert was never taken (I6): it is not retried unless an ack revives it.
        var cancelDropped = false
        var alertSocketSends = 0
        var alertPosted = false
        var lastAttemptStep: [CrashRelayRoute: Int] = [:]
    var lastAttemptAt: [CrashRelayRoute: TimeInterval] = [:]
        /// The pair its alert was built for, once the location answered.
        var alertPair: InterleavingPair?
        var ackLines = 0
        var signedOutLines = 0
        var signedOutStep = -1
        /// The status of the ack that arrived for this incident, so the ack
        /// line's content can be checked against it.
        var ackStatus: CrashAckStatus?
        /// The rider was told the contact may not know they are safe: the
        /// notice was raised for this incident, at most once.
        var unconfirmedSaid = false
        /// The step the notice was raised for it: its told line is owed from there.
        var toldStep = -1
        init(k: Int) { self.k = k }
    }

    private let lines = CrashController.Lines()
    private var crashLineTexts: [String] = []
    private var step = 0
    private var violation: Violation?
    private let store = MemoryOwedCrashCancelStore()
    private var session: AgentSession!
    private var speech: RecordingSpeech!
    private var ticking: ManualCrashTicking!
    private var background: InterleavingBackgroundTime!
    private var resilienceAudio: InterleavingAudioEvents!
    private var resilienceCalls: InterleavingCalls!
    private var resilienceClock: InterleavingScheduler!
    private var now: TimeInterval = 1_000
    private var wallBase = Date(timeIntervalSince1970: 1_800_000_000)
    private var pcmDuringIncident = 0
    private var navigation: NavigationController!
    private var navigationTasks: [Task<Void, Never>] = []
    private var navigationFinished = 0

    // The world.
    private var handsFree = false
    private var armed = false
    private var socketStarted = false
    private var socketSilent = false
    private var handsFreePair = InterleavingPair(relay: 0, token: 1)
    private var appPair = InterleavingPair(relay: 0, token: 1)
    private var logOnly = false
    private var pendingLocate: ((CLLocationCoordinate2D?) -> Void)?
    private var posts: [Post] = []
    private var nextPostId = 0
    private var siren = false
    /// Which process of the run is alive: a kill abandons the old one's timers.
    private var processGeneration = 0
    /// Spins the run loop for two refill intervals before the kill step is
    /// checked, so the dead process's siren timer does fire. Real time, used
    /// by one fixed scenario only.
    private let runsAbandonedSirenTimerAfterKill: Bool
    private var sirenStarts = 0

    // The model.
    private var incs: [Inc] = []
    private var screen: Inc?
    private var refused: Set<InterleavingPair> = []
    private var acceptedOrder: [InterleavingPair: Int] = [:]
    private var order = 0
    private var endedByRider: Set<InterleavingPair> = []
    private var postTimes: [TimeInterval] = []
    private var dismissedEver = false
    // A call holding the audio, and what must be said once it is back.
    private var inCall = false
    private var heldByCall: [String] = []
    /// Crash lines whose finish report was lost: still being said as far as
    /// the app is concerned, until the bound since they were given has passed.
    private var zombies: [(text: String, until: TimeInterval)] = []
    private var checkInDueAfterCall: Inc?
    private var ackDueAfterCall: Inc?
    /// The incident whose told line came due while a call had the audio: said
    /// once the call ends, while its notice is up and its cancel has not landed.
    private var toldDueAfterCall: Inc?
    private var callEndsStep = false
    private var callBeginsStep = false
    /// Tellings in this process, and told lines said as a call ended (a line
    /// the call cut is said again then): the line is said at most once per telling.
    private var tells = 0
    private var toldRepeats = 0
    /// An alert a refusal held, whose pair the relay has just accepted again.
    private var alertDueAgain: Inc?
    private var pcmOverCrashLine = 0
    private var toldLines = 0
    /// `crashCancelNoticeSerial` the run has already attributed to an incident.
    private var lastNoticeSerial = 0
    // Per step.
    private var unblocked: Set<InterleavingPair> = []
    private var socketBecameReady = false
    /// Incidents this step's events made due for a telling (their cancel
    /// refused, given up, or its credential refused): a notice raised in the
    /// step is theirs before any other incident still owed a telling.
    private var toldNow: [Inc] = []
    private var cancellingStep = false
    private var screenBefore: Inc?
    private var reached: Set<String> = []

    init(runsAbandonedSirenTimerAfterKill: Bool = false) {
        self.runsAbandonedSirenTimerAfterKill = runsAbandonedSirenTimerAfterKill
        crashLineTexts = CrashModel.lineKeys.map { L($0) }
        launch()
    }

    // MARK: the app

    private func launch() {
        let session = AgentSession(owedCancelStore: store)
        let speech = RecordingSpeech()
        let ticking = ManualCrashTicking()
        let background = InterleavingBackgroundTime()
        // A dead process's siren must never sound in the new one: the abandoned
        // player's loop timer (a real RunLoop timer) goes on firing, so its
        // callbacks are ignored once the generation has moved on.
        let generation = processGeneration
        let player = SirenPlayer(play: { [weak self] _ in
            guard let self, self.processGeneration == generation else { return }
            if !self.siren { self.sirenStarts += 1 }
            self.siren = true
        }, stop: { [weak self] in
            guard let self, self.processGeneration == generation else { return }
            self.siren = false
        }, queued: { 0 })
        // Weak: the session and its controller may outlive this run (a task
        // or a timer of theirs still holding them).
        speech.isCrashLine = { [weak self] text in self?.isCrashLine(text) ?? false }
        speech.incidentOpen = { [weak self] in self.map { $0.session.state.crashPhase != .hidden } ?? false }
        speech.finished = { [weak self] utterance in self?.session.debugUtteranceFinished(utterance) }
        speech.now = { [weak self] in self?.now ?? 0 }
        session.debugUseSpeechOutput(speech)
        session.debugReplyAudioSink = { [weak self] _ in
            guard let self else { return }
            if self.session.state.crashPhase != .hidden { self.pcmDuringIncident += 1 }
            if self.speech.isSpeaking, self.speech.queue.last.map(self.isCrashLine) == true { self.pcmOverCrashLine += 1 }
        }
        session.crashSettingsProvider = { [weak self] in
            CrashSettings(contactNumber: "+8613800000000", relayOptIn: true, logOnly: self?.logOnly ?? false)
        }
        let resilienceAudio = InterleavingAudioEvents()
        let resilienceCalls = InterleavingCalls()
        let resilienceClock = InterleavingScheduler()
        session.debugUseResilience(events: resilienceAudio, network: InterleavingNetwork(), scheduler: resilienceClock, calls: resilienceCalls)
        self.resilienceAudio = resilienceAudio
        self.resilienceCalls = resilienceCalls
        self.resilienceClock = resilienceClock
        session.debugReplaceCrashController(
            motion: InterleavingMotion(),
            locate: { [weak self] completion in self?.pendingLocate = completion },
            siren: player,
            send: { [weak self] json in self?.socketSend(json) },
            socketReady: { [weak self] in self?.socketStarted ?? false },
            post: { [weak self] route, json, endpoint, completion in self?.posted(route, json, endpoint, completion) },
            now: { [weak self] in self?.now ?? 0 },
            backgroundTask: background,
            ticking: ticking,
            wallClock: { [weak self] in self.map { $0.wallBase.addingTimeInterval($0.now) } ?? Date(timeIntervalSince1970: 0) }
        )
        session.debugSetCrashEndpoint(handsFreePair.endpoint)
        let navigation = NavigationController(
            search: InterleavingRouteSearch(), stream: InterleavingLocationStream(),
            onGuidance: { _ in }, speak: { _ in }, interruptPlayback: {}, now: { 0 },
            requiresDestinationConfirmation: true
        )
        session.debugUseNavigation(navigation)
        self.navigation = navigation
        self.session = session
        self.speech = speech
        self.ticking = ticking
        self.background = background
        lastNoticeSerial = 0
    }

    private func isCrashLine(_ text: String) -> Bool {
        crashLineTexts.contains { text.hasPrefix($0) }
    }

    private var phase: CrashUIPhase { session.state.crashPhase }

    private func fail(_ text: String) {
        if violation == nil { violation = Violation(step: step, text: text + "\n  trace: " + trace.suffix(14).joined(separator: " | ")) }
    }

    /// What happened, for a failure's message.
    private(set) var trace: [String] = []
    static var lastTrace: [String] = []

    private func note(_ state: String) { reached.insert(state) }

    // MARK: what the relay receives

    private func incidentId(in json: String) -> String {
        guard let object = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any] else { return "" }
        return object["incidentId"] as? String ?? ""
    }

    private func inc(forAlert id: String) -> Inc? {
        if let known = incs.first(where: { $0.id == id }) { return known }
        // A new alert belongs to the incident on screen.
        guard let screen, screen.id == nil else { return nil }
        screen.id = id
        return screen
    }

    private func attempt(_ route: CrashRelayRoute, _ id: String, _ pair: InterleavingPair, viaSocket: Bool) {
        trace.append("\(route)\(viaSocket ? "~ws" : "~post")(\(id.prefix(4)),\(pair),t=\(now))")
        var found = route == .alert ? inc(forAlert: id) : incs.first { $0.id == id }
        // A cancel on the socket for an incident called off before its alert
        // was built: said once to a session that may have heard of it.
        if found == nil, route == .cancel, viaSocket, cancellingStep, let screen = screenBefore, screen.id == nil {
            screen.id = id
            screen.oneShotCancel = true
            return
        }
        if let inc = found, inc.oneShotCancel { return fail("a cancel for an alert never built went again") }
        if let inc = found, inc.gone, route == .cancel, inc.mayResume {
            inc.gone = false
            inc.mayResume = false
            inc.resumed = true
        }
        found = found.flatMap { $0.gone ? nil : $0 }
        guard let inc = found else { return fail("\(route) for an incident the test does not know (any more): \(id.prefix(4))") }
        let previousPair = inc.cancelPair
        if route == .cancel { inc.cancelPair = pair }
        let rebound = route == .cancel && inc.rebindDue && previousPair != pair
        if rebound { inc.rebindDue = false }
        if refused.contains(pair) { fail("I5: \(route) sent with refused \(pair)") }
        if route == .alert {
            if inc.cancelledAt != nil { fail("I2: crash.alert after its cancel") }
            if inc.taken { fail("crash.alert again after the relay took it") }
            if inc.alertRejected { fail("crash.alert again after the relay answered it 400") }
            if inc.firstPair == nil {
                inc.firstPair = pair
                order += 1
                inc.firstUseOrder = order
            } else if inc.firstPair != pair {
                fail("I4: the alert with another relay or credential")
            }
            if viaSocket { inc.alertSocketSends += 1 } else { inc.alertPosted = true }
        } else if !inc.resumed, let first = inc.firstPair {
            if first.relay != pair.relay { fail("I4: the cancel to another relay") }
            if first != pair, (acceptedOrder[pair] ?? 0) <= inc.firstUseOrder {
                fail("I4: the cancel with a credential its relay did not accept after the alert's was used")
            }
        }
        // None owed: no cancel POST for it, and no cadence. A session that may
        // have heard of the alert is told once on the socket, at the cancel.
        if route == .cancel, inc.cancelledAt != nil, !inc.cancelOwed, !inc.oneShotCancel,
           !(viaSocket && cancellingStep) {
            fail("a cancel sent though none is owed (alert refused untaken, or never sent)")
        }
        // I8: attempts on the cadence. A socket send and a POST of the same
        // incident inside one event at one instant are a single attempt; a
        // credential-accepted resend in a later event, or a cadence step that
        // passes inside a long `wait`, is its own attempt even at the same
        // instant, because the production counter advances on each of them.
        if inc.lastAttemptStep[route] == step, inc.lastAttemptAt[route] == now { return }
        inc.lastAttemptStep[route] = step
        inc.lastAttemptAt[route] = now
        var times = route == .alert ? inc.alertAttempts : inc.cancelAttempts
        let excused = rebound || unblocked.contains(pair) || (socketBecameReady && viaSocket)
            || inc.goAtOnce || (route == .cancel && times.isEmpty)
        if let last = times.last, !excused {
            let due = CrashModel.retryDelay(afterAttempts: times.count) - 0.001
            if now - last < due { fail("I8: \(route) attempt \(times.count + 1) after \(now - last) s, due after \(due) s") }
        }
        times.append(now)
        inc.goAtOnce = false
        if route == .alert { inc.alertAttempts = times } else { inc.cancelAttempts = times }
    }

    private func socketSend(_ json: String) {
        guard socketStarted else { return fail("a socket send with no session started") }
        attempt(json.contains("crash.cancel") ? .cancel : .alert, incidentId(in: json), handsFreePair, viaSocket: true)
    }

    private func posted(_ route: CrashRelayRoute, _ json: String, _ endpoint: CrashRelayEndpoint,
                        _ completion: @escaping (CrashRelayOutcome) -> Void) {
        guard let pair = InterleavingPair(endpoint) else { return fail("a POST to an unknown relay or credential") }
        let id = incidentId(in: json)
        attempt(route, id, pair, viaSocket: false)
        if posts.contains(where: { $0.route == route && $0.incident == id }) { fail("I8: two \(route) POSTs in flight") }
        postTimes.removeAll { now - $0 >= 60 }
        postTimes.append(now)
        if postTimes.count > CrashModel.postsPerMinute { fail("I8: more than 30 crash POSTs in a minute") }
        if postTimes.count == CrashModel.postsPerMinute { note("30 crash POSTs in a minute") }
        posts.append(Post(id: nextPostId, route: route, incident: id, pair: pair, completion: completion, at: now))
        nextPostId += 1
    }

    // MARK: the model's credentials

    /// The relay accepted `pair`. A cancel owed whose credential was refused
    /// may go with it at once: when `pair` itself was refused, or when the
    /// acceptance is a session start or a sign-in (a crash POST answered with
    /// a pair that was never refused unblocks nothing).
    private func accept(_ pair: InterleavingPair, explicit: Bool = true) {
        if refused.remove(pair) != nil {
            unblocked.insert(pair)
            // I5: a refusal pauses the open incident's alert; this sends it again.
            // (A crash POST answered 2xx is checked by its own answer.)
            if explicit, let screen, screen.alertPair == pair, screen.cancelledAt == nil, !screen.taken, !screen.alertRejected {
                alertDueAgain = screen
                note("an alert held by a refusal, then its pair accepted")
            }
        }
        if explicit, incs.contains(where: { inc in
            guard let owed = inc.cancelPair ?? inc.firstPair else { return false }
            return inc.cancelledAt != nil && !inc.landed && owed.relay == pair.relay && refused.contains(owed)
        }) {
            unblocked.insert(pair)
        }
        endedByRider.remove(pair)
        order += 1
        acceptedOrder[pair] = order
        for inc in incs where inc.cancelOwed && !inc.landed && !inc.cancelRejected && !inc.gone
            && (inc.cancelPair ?? inc.firstPair) == pair {
            inc.goAtOnce = true
        }
    }

    private func refuse(_ pair: InterleavingPair) {
        refused.insert(pair)
        for inc in incs where inc.cancelPair == pair {
            // A cancel for an alert the relay never took is dropped for good
            // (I6); one for a taken alert may move to another credential.
            if inc.taken {
                inc.rebindDue = true
                // With no other credential its relay accepted after the
                // alert's was first used, the rider is told at once.
                if !canRebind(inc) { telling(inc) }
            } else {
                dropIfRefusedUntaken(inc)
            }
        }
        // An owed cancel may move to another credential at once.
        for other in acceptedOrder.keys where other.relay == pair.relay { unblocked.insert(other) }
    }

    /// Whether a cancel whose credential is refused can go with another one its
    /// relay accepted after the alert's was first used, and not signed out of.
    private func canRebind(_ inc: Inc) -> Bool {
        guard let owed = inc.cancelPair ?? inc.firstPair else { return false }
        return acceptedOrder.contains {
            $0.key.relay == owed.relay && $0.key != owed && $0.value > inc.firstUseOrder
                && !refused.contains($0.key) && !endedByRider.contains($0.key)
        }
    }

    /// A cancel owed whose credential is refused, once no POST of it is out:
    /// with another credential, or (the alert taken) the rider is told.
    private func reviewRefused(_ inc: Inc) {
        guard let owed = inc.cancelPair ?? inc.firstPair, refused.contains(owed) else { return }
        if !canRebind(inc) { telling(inc) }
    }

    /// I6: a cancel for an alert the relay never took is dropped once its
    /// credential is refused and no POST of it is still out (production's
    /// `reviewRefusedCancel`): while a POST is out the relay may still take it,
    /// so the cancel stays owed.
    private func dropIfRefusedUntaken(_ inc: Inc) {
        guard inc.cancelledAt != nil, !inc.taken, !inc.landed, !inc.gone, !inc.cancelRejected,
              !posts.contains(where: { $0.route == .cancel && $0.incident == inc.id }) else { return }
        let owed = inc.cancelPair ?? inc.alertPair ?? inc.firstPair ?? handsFreePair
        guard refused.contains(owed) else { return }
        inc.cancelDropped = true
        inc.cancelOwed = false
    }

    /// The rider is told in this step that `inc`'s cancel did not reach the
    /// contact (a 400, the give-up, a refused credential). Not while a POST
    /// of the cancel is out: the relay may still take it.
    private func telling(_ inc: Inc) {
        guard inc.taken, inc.cancelledAt != nil, !inc.landed, !inc.gone,
              !posts.contains(where: { $0.route == .cancel && $0.incident == inc.id }) else { return }
        if !toldNow.contains(where: { $0 === inc }) { toldNow.append(inc) }
    }

    // MARK: running

    func run(_ events: [InterleavingEvent], quiesce: Bool = true, counted: Bool = true) async -> Violation? {
        for event in events {
            if case .navigationWaiting = event { await askForDestination() }
            perform(event)
            if violation != nil { break }
        }
        if quiesce, violation == nil { drain() }
        // A destination still waiting is declined; its task ends without waiting for time.
        navigation.declinePendingConfirmation()
        for _ in 0..<200 where navigationFinished < navigationTasks.count { await Task.yield() }
        Self.lastTrace = trace
        if counted {
            for state in reached { Self.coverage[state, default: 0] += 1 }
            Self.coverage["sequences", default: 0] += 1
        }
        return violation
    }

    /// A route asked for and found: it waits for the rider's yes. Driven by
    /// yielding to the tasks it starts, never by waiting for time.
    private func askForDestination() async {
        guard phase == .hidden, !navigation.awaitingConfirmationForTesting else { return }
        let navigation: NavigationController = self.navigation
        navigationTasks.append(Task { [weak self] in
            _ = await navigation.perform(.navigationStart(query: "外滩"))
            self?.navigationFinished += 1
        })
        for _ in 0..<500 where !navigation.awaitingConfirmationForTesting { await Task.yield() }
        if navigation.awaitingConfirmationForTesting { note("a destination waiting when a crash starts") }
    }

    private func advance(by seconds: Double) {
        var left = seconds
        while left > 0 {
            let slice = min(0.5, left)
            now += slice
            left -= slice
            speech.advance(slice)
            // A POST unanswered for 15 s times out (the request's limit): a
            // transport error, "try again later".
            var unused: Inc?
            while let index = posts.firstIndex(where: { now - $0.at >= CrashModel.postTimeout }) {
                answer(posts.remove(at: index), .retryLater, expect: &unused)
            }
            // A cancel past its ten minutes is given up on this tick: the
            // rider is told, unless a POST of it is still out.
            for inc in owedIncidents
                where now - (inc.cancelledAt ?? now) >= CrashModel.cancelLimit
                && now - (inc.cancelledAt ?? now) < CrashModel.cancelLimit + slice {
                telling(inc)
            }
            ticking.fire()
            resilienceClock.advance(by: slice)
            // A crash line whose finish report never came counts as finished once its bound has passed.
            zombies.removeAll { $0.until <= now }
        }
    }

    private func relayText(_ object: [String: Any]) {
        let data = (try? JSONSerialization.data(withJSONObject: object)) ?? Data()
        session.debugReceive(text: String(decoding: data, as: UTF8.self))
    }

    private func transcript(_ text: String, speaker: String, final: Bool, browserSpeech: Bool = false) {
        relayText([
            "type": "transcript", "turnId": UUID().uuidString.lowercased(), "deliveryId": UUID().uuidString.lowercased(),
            "speaker": speaker, "text": text, "final": final, "useBrowserSpeech": browserSpeech,
        ])
    }

    private var owedIncidents: [Inc] {
        incs.filter { $0.taken && $0.cancelledAt != nil && !$0.landed && !$0.cancelRejected && !$0.gone }
    }

    func perform(_ event: InterleavingEvent) {
        step += 1
        trace.append("\(step):\(event)")
        speech.step = step
        unblocked = []
        socketBecameReady = false
        toldNow = []
        cancellingStep = false
        callEndsStep = false
        callBeginsStep = false
        alertDueAgain = nil
        let phaseBefore = phase
        let screenBefore = screen
        self.screenBefore = screenBefore
        let givenBefore = speech.given.count
        let speechBefore = speech
        let sirenStartsBefore = sirenStarts
        var expectCheckIn = false
        var expectAckLineFor: Inc?
        var expectAlertFor: Inc?
        var expectCancelFor: Inc?
        var echoStep = false
        var expectAgentLine = false
        if phase != .hidden {
            switch event {
            case .hazard: note("a hazard during an incident")
            case .hearing, .agentTranscript, .agentAudio: note("other speech during an incident")
            case .hearBack: note("own line heard back during an incident")
            default: break
            }
        }
        let cancelPendingBefore = owedIncidents.contains { CrashModel.cancelLimit > now - ($0.cancelledAt ?? 0) }
            || incs.contains { $0.cancelledAt != nil && !$0.landed && !$0.cancelAttempts.isEmpty }

        switch event {
        case .startHandsFree:
            if !handsFree {
                handsFree = true
                handsFreePair = appPair
                socketStarted = false
                session.debugSetCrashEndpoint(handsFreePair.endpoint)
                session.debugBeginHandsFree()
            }
            // Armed again after an incident's end disarmed it with hands-free off.
            session.crashController.arm()
            armed = true
        case .sessionStarted:
            guard handsFree, !socketStarted else { break }
            socketStarted = true
            socketSilent = false
            socketBecameReady = true
            accept(handsFreePair)
            session.debugReceive(text: LoopbackRelay.sessionStarted())
        case let .close(code):
            guard socketStarted else { break }
            socketStarted = false
            if code == 1006 { break }
            handsFree = false
            if code == 1008 {
                refuse(handsFreePair)
                session.debugEndHandsFree(for: .credentialsRejected)
            } else {
                session.debugEndHandsFree(for: code == 4003 ? .minutesUsedUp : .idleEnded)
            }
            if screen == nil { armed = false }
        case let .upgradeRefused(status):
            guard handsFree, !socketStarted else { break }
            if status >= 500 { break }
            handsFree = false
            if status == 401 {
                refuse(handsFreePair)
                session.debugEndHandsFree(for: .credentialsRejected)
            } else {
                session.stop()
            }
            if screen == nil { armed = false }
        case let .socketSilent(on):
            socketSilent = on
        case .stopHandsFree:
            guard handsFree else { break }
            handsFree = false
            // The call keeps the audio with hands-free off: the session must
            // go on listening for its end while a line is held.
            if inCall { note("hands-free ended during a call") }
            socketStarted = false
            session.stop()
            if screen == nil { armed = false }
        case .crash:
            expectCheckIn = armed && screen == nil && !logOnly
            relayText(["type": "crash.simulate"])
        case let .wait(seconds):
            advance(by: seconds)
        case let .locate(fix):
            guard let locate = pendingLocate else { break }
            pendingLocate = nil
            if let screen, screen.cancelledAt == nil, case .escalated = phase {
                screen.alertPair = handsFreePair
                if !refused.contains(handsFreePair) { expectAlertFor = screen }
            }
            locate(fix ? CLLocationCoordinate2D(latitude: 31.2, longitude: 121.4) : nil)
        case .tapCancel:
            if let screen {
                cancel(screen)
                if screen.id != nil, !refused.contains(screen.firstPair ?? handsFreePair) { expectCancelFor = screen }
            }
            session.crashController.riderTapCancelled()
        case let .say(text, final):
            let cancels = final && CrashModel.cancels.contains(text)
            if cancels, let screen {
                cancel(screen)
                if screen.id != nil, !refused.contains(screen.firstPair ?? handsFreePair) { expectCancelFor = screen }
            }
            transcript(text, speaker: "rider", final: final)
        case let .hearBack(index, zh, part):
            echoStep = true
            let line = L(CrashModel.lineKeys[index % CrashModel.lineKeys.count], in: zh ? .zh : .en)
            let characters = Array(line)
            let half = characters.count / 2
            // Parts 3 to 6: the line, or a half of it long enough to share a
            // run with it (5 characters, 12 in English), run together with a
            // cancel phrase in one transcript: it still repeats the line, so
            // it never cancels. (A half that is too short is heard whole.)
            let phrase = zh ? "我没事" : "I'm OK"
            let first = String(characters[..<half]), second = String(characters[half...])
            let long: (String) -> Bool = { piece in
                piece.filter { $0.isLetter || $0.isNumber }.count >= (zh ? 7 : 16)
            }
            // Part 7 and up: a run of the line's letters as long as makes it an
            // echo (5, or 12 in English), wherever in the line, with a cancel
            // phrase: an echo of that line, even where no other line shares
            // the run.
            let letters = Array(line.lowercased().filter { $0.isLetter || $0.isNumber })
            let size = zh ? 5 : 12
            let start = max(0, part - 7) % max(1, letters.count - size + 1)
            let run = String(letters[start..<min(letters.count, start + size)])
            let heard = part >= 7 ? run + " " + phrase : [line, first, second, line + " " + phrase, phrase + " " + line,
                         (long(first) ? first : line) + " " + phrase,
                         phrase + " " + (long(second) ? second : line)][part]
            transcript(heard, speaker: "rider", final: true)
        case let .socketAck(index, status):
            guard socketStarted, !socketSilent else { break }
            // Only an alert the relay was sent can be answered.
            let sent = incs.filter { $0.alertSocketSends > 0 || $0.alertPosted }
            guard !sent.isEmpty else { break }
            let target = sent[index % sent.count]
            ackArrived(target, status: status, expect: &expectAckLineFor)
            relayText(["type": "crash.ack", "incidentId": target.id!, "status": status.rawValue])
        case let .answerPost(index, outcome):
            guard !posts.isEmpty else { break }
            answer(posts.remove(at: index % posts.count), outcome, expect: &expectAckLineFor)
        case .retryAll:
            // Those out now: an answer can make the next POST at once.
            let out = posts
            posts = []
            for post in out { answer(post, .retryLater, expect: &expectAckLineFor) }
        case .relayFlaps:
            break
        case let .answerPostFor(cancel, k, outcome):
            guard let index = posts.firstIndex(where: { post in
                post.route == (cancel ? .cancel : .alert) && incs.first { $0.id == post.incident }?.k == k
            }) else { break }
            answer(posts.remove(at: index), outcome, expect: &expectAckLineFor)
        case .speechFinished:
            speech.finishCurrent()
        case .editRelay:
            if cancelPendingBefore { note("relay edited while a cancel is pending") }
            appPair.relay = 1 - appPair.relay
        case .editToken:
            appPair.token = appPair.token == 2 ? 1 : 2
        case .signOut:
            endedByRider.insert(appPair)
            session.riderSignedOut(relay: appPair.endpoint.relayURL, token: appPair.endpoint.authToken)
            if handsFree, handsFreePair == appPair {
                handsFree = false
                socketStarted = false
                session.stop()
                if screen == nil { armed = false }
            }
            appPair.token = 0
        case .signOutOther:
            let other = InterleavingPair(relay: 1 - appPair.relay, token: 1)
            endedByRider.insert(other)
            session.riderSignedOut(relay: other.endpoint.relayURL, token: other.endpoint.authToken)
        case .signInHere:
            appPair.token = appPair.token == 1 ? 2 : 1
            accept(appPair)
            session.accountChanged(relay: appPair.endpoint.relayURL, token: appPair.endpoint.authToken)
        case .signInElsewhere:
            appPair = InterleavingPair(relay: 1 - appPair.relay, token: 1)
            accept(appPair)
            session.accountChanged(relay: appPair.endpoint.relayURL, token: appPair.endpoint.authToken)
        case let .logOnly(on):
            logOnly = on
        case .dismissNotice:
            if session.state.crashCancelNotice != nil {
                dismissedEver = true
                // The notice covers every incident it told (production's
                // `unconfirmedShown`), including a cancel the relay already
                // refused with a 400 — not just the ones still owed. A dismissed
                // cancel stays silent by design, so it needs no spoken line.
                // A never-told incident is left owed, so I1 still catches it.
                for inc in incs where inc.unconfirmedSaid && !inc.landed { inc.mayBeDismissed = true }
            }
            session.dismissCrashCancelNotice()
        case .hearing:
            relayText(["type": "status", "state": "hearing", "detail": "hearing"])
        case .agentTranscript:
            transcript("AGENT-\(step)", speaker: "agent", final: true, browserSpeech: true)
            // Said unless an incident is open, a call has the audio, or a crash
            // line is being said: given to the synthesizer, or waiting for a
            // finish report that never came (until its bound has passed).
            expectAgentLine = phase == .hidden && !inCall && zombies.isEmpty && !speech.queue.contains(where: isCrashLine)
        case .finishLost:
            // The synthesizer's finish report for the line being said never
            // comes: the line counts as being said until its bound has passed.
            if let lost = speech.loseFinish(), isCrashLine(lost.text) {
                zombies.append((lost.text, lost.givenAt + CrashModel.lineBound(lost.text)))
                note("a crash line's finish report lost")
            }
        case .agentAudio:
            session.debugReceive(pcm: Data(count: 4_800))
        case .hazard:
            relayText(["type": "hazard.alert", "threat": "vehicle", "direction": "rear", "severity": "danger",
                       "label": "后方来车", "message": "HAZARD-\(step)", "advice": "靠边", "ttcSeconds": 3, "interrupt": true])
        case .suspend:
            let owed = owedIncidents.filter { now - ($0.cancelledAt ?? now) < CrashModel.cancelLimit }
            if !owed.isEmpty { note("suspended with a cancel owed") }
            background.expire()
            if !owed.isEmpty, !dismissedEver, session.state.crashCancelNotice == nil {
                fail("I12: the app is suspended with a cancel owed and the rider was not told")
            }
        case .killAndRelaunch:
            if owedIncidents.contains(where: { now - ($0.cancelledAt ?? now) < CrashModel.cancelLimit - 1 }) {
                note("killed with a cancel owed")
            }
            killAndRelaunch()
            // The dead process's player is abandoned, not stopped: its loop timer goes on firing.
            if runsAbandonedSirenTimerAfterKill { letTheAbandonedTimerFire() }
        case .navigationWaiting:
            break
        case .callBegins:
            guard !inCall else { break }
            callBeginsStep = true
            // The call is driven through the coordinator's own entry points
            // (an interruption event), so the coordinator's decision to
            // suspend and its watching for the call's end are exercised. A
            // call that begins while the coordinator is not watching (before
            // hands-free started) is a no-op.
            // What the call cuts: the crash lines being said and those waiting
            // behind them. Read before the interruption is delivered: the
            // suspension it causes clears the synthesizer's queue.
            let underWay = speech.queue.filter(isCrashLine) + zombies.map(\.text)
            resilienceCalls.callInProgress = true
            resilienceAudio.send(.interruptionBegan(appWasSuspended: false))
            inCall = session.debugAudioSuspended
            if inCall {
                if phase != .hidden { note("a call during an incident") }
                heldByCall = underWay
                zombies = []
            }
        case .callEnds:
            guard inCall else {
                // The call began before the coordinator was watching and took
                // nothing: let the fake call state go.
                resilienceCalls.callInProgress = false
                break
            }
            callEndsStep = true
            inCall = false
            resilienceCalls.callInProgress = false
            resilienceAudio.send(.interruptionEnded(shouldResume: true))
        }
        // A cancel cuts the crash line being said: nothing waits for its finish report.
        if cancellingStep { zombies = [] }
        observe(phaseBefore: phaseBefore, screenBefore: screenBefore)
        if case .hazard = event, phaseBefore != .hidden, session.state.hazardAlert?.message == "HAZARD-\(step)" {
            fail("D8: a hazard alert shown during an incident")
        }
        if phase != .hidden, navigation.awaitingConfirmationForTesting {
            fail("I11: a destination still waits for the rider's yes during an incident")
        }
        checkStep(givenBefore: speech === speechBefore ? givenBefore : 0, sirenStartsBefore: sirenStartsBefore, phaseBefore: phaseBefore,
                  expectCheckIn: expectCheckIn, expectAckLineFor: expectAckLineFor, expectAlertFor: expectAlertFor,
                  expectCancelFor: expectCancelFor, echoStep: echoStep, screenBefore: screenBefore, expectAgentLine: expectAgentLine)
    }

    private func cancel(_ inc: Inc) {
        cancellingStep = true
        inc.cancelOwed = inc.taken || (inc.alertSocketSends > 0 || inc.alertPosted) && !inc.alertRejected
        inc.cancelledAt = now
        dropIfRefusedUntaken(inc)
        if inc.taken { note("taken, then cancelled") }
    }

    private func ackArrived(_ inc: Inc, status: CrashAckStatus, expect: inout Inc?) {
        if inc.gone { return }
        // Bounds: a record with nothing owed is dropped 11 minutes after its
        // incident ended; an ack for it then does nothing.
        if let ended = inc.cancelledAt, now - ended >= 659, inc.landed || inc.cancelRejected || !inc.taken {
            inc.gone = true
            return
        }
        if let screen, screen !== inc { note("an ack for another incident while one is on screen") }
        if inc.signedOutLines > 0 { note("an ack after the signed-out line") }
        // An ack for a cancel that was not owed (dropped, or its alert refused
        // untaken) makes it owed: it goes again at once, on the same counter.
        if inc.cancelledAt != nil, !inc.cancelOwed, inc.alertPair != nil {
            inc.goAtOnce = true
            inc.cancelOwed = true
        }
        if inc === screen, inc.cancelledAt == nil, inc.ackLines == 0 { expect = inc }
        inc.ackStatus = status
        inc.taken = true
        inc.cancelDropped = false
        // An ack for a cancelled incident whose alert went out: a cancel the
        // relay rejected, or one given up, has the rider told; one whose
        // credential is refused goes with another, or has the rider told.
        if let ended = inc.cancelledAt, inc.alertSocketSends > 0 || inc.alertPosted {
            if inc.cancelRejected || now - ended >= CrashModel.cancelLimit { telling(inc) } else { reviewRefused(inc) }
        }
    }

    private func answer(_ post: Post, _ outcome: InterleavingOutcome, expect: inout Inc?) {
        guard let inc = incs.first(where: { $0.id == post.incident }) else { return }
        let reply: CrashRelayOutcome
        switch outcome {
        case let .ack(status):
            reply = .acknowledged(#"{"type":"crash.ack","incidentId":"\#(post.incident)","status":"\#(status.rawValue)"}"#)
        case .accepted: reply = .accepted
        case .badRequest: reply = .refused
        case .unauthorised, .forbidden: reply = .unauthorised
        case .retryLater: reply = .retryLater
        }
        if !endedByRider.isEmpty { note("a POST answered after a sign-out") }
        if post.route == .alert { inc.alertInFlightEnded = now }
        if reply.isTaken { accept(post.pair, explicit: false) }
        if case .acknowledged = reply, post.route == .alert, case let .ack(status) = outcome {
            ackArrived(inc, status: status, expect: &expect)
        }
        if post.route == .cancel {
            inc.cancelInFlightEnded = now
            if reply.isTaken { inc.landed = true }
            if case .refused = reply {
                // A 400: the rider is told the contact may not know.
                telling(inc)
                inc.cancelRejected = true
            }
            // A refusal that came while this POST was out, and the give-up
            // (told once its last POST is back), are acted on now.
            if case .retryLater = reply { reviewRefused(inc) }
            if now - (inc.cancelledAt ?? now) >= CrashModel.cancelLimit { telling(inc) }
            if case .unauthorised = reply { note("a cancel POST answered 401") }
        } else if case .refused = reply, !inc.taken {
            inc.alertRejected = true
            // A 400 on the alert: the rider hears the contact could not be
            // notified (after the signed-out line too: the answer wins).
            inc.ackStatus = .failed
            if inc === screen, inc.cancelledAt == nil, inc.ackLines == 0 { expect = inc }
        }
        if case .unauthorised = reply { refuse(post.pair) }
        post.completion(reply)
        if post.route == .cancel { dropIfRefusedUntaken(inc) }
    }

    private func killAndRelaunch() {
        // The process is gone: nothing it had in flight is answered, nothing ticks.
        posts.removeAll()
        pendingLocate = nil
        handsFree = false
        socketStarted = false
        armed = false
        // The dead process's siren is off; its abandoned player's timer can no
        // longer restart it (the generation guard in `launch`).
        processGeneration += 1
        siren = false
        if let screen, screen.cancelledAt == nil { screen.cancelledAt = nil }
        screen = nil
        PresentationGate.shared.setIncidentShowing(false)
        let owed = owedIncidents.filter { now - ($0.cancelledAt ?? now) < CrashModel.cancelLimit - 1 }
        // Given up: the rider was told, or (its last POST still out) is told
        // on the next launch.
        var untold = false
        for inc in owedIncidents where now - (inc.cancelledAt ?? now) >= CrashModel.cancelLimit + 1 {
            if !dismissedEver, session.state.crashCancelNotice == nil { untold = true }
        }
        for inc in incs {
            if owed.contains(where: { $0 === inc }) && !inc.mayBeDismissed {
                inc.resumed = true
                // Its notice is re-shown on the next launch (resumeOwedCrashCancels).
                inc.unconfirmedSaid = true
            } else if !inc.landed {
                inc.mayResume = inc.mayBeDismissed || owedIncidents.contains { $0 === inc }
                inc.gone = true
            }
            inc.cancelAttempts = []
            inc.lastAttemptStep = [:]
            inc.lastAttemptAt = [:]
        }
        // The per-minute count of POSTs is the process's own.
        postTimes = []
        // A new process knows of no call.
        inCall = false
        heldByCall = []
        zombies = []
        checkInDueAfterCall = nil
        toldDueAfterCall = nil
        ackDueAfterCall = nil
        // What the app knew of refused and ended credentials was in memory.
        refused = []
        acceptedOrder = [:]
        endedByRider = []
        launch()
        session.resumeOwedCrashCancels { relay in
            let token = self.appPair.relay == (relay == InterleavingPair.url(0) ? 0 : 1) ? self.appPair.token : 0
            return InterleavingPair(relay: relay == InterleavingPair.url(0) ? 0 : 1, token: token).endpoint
        }
        // The notices re-shown for restored cancels are not new tells: each
        // incident was told once already (before the kill).
        lastNoticeSerial = session.state.crashCancelNoticeSerial
        if untold, session.state.crashCancelNotice == nil {
            fail("I1: a cancel given up and the rider not told, before the app was killed or after")
        }
        let resumed = owed.filter { !$0.mayBeDismissed }
        if !resumed.isEmpty, session.state.crashCancelNotice == nil {
            fail("I12: relaunched with a cancel owed and no notice")
        }
        // A restored cancel is tried again on relaunch only when the app has a
        // credential for its relay; with none it waits for one (never POST
        // without a credential). The notice is up in both cases.
        for inc in resumed {
            let relay = inc.firstPair?.relay ?? -1
            let hasCredential = relay == appPair.relay && appPair.token != 0
            if hasCredential, !posts.contains(where: { $0.route == .cancel && $0.incident == inc.id }) {
                fail("I12: an owed cancel was not tried again on relaunch")
            }
        }
    }

    /// Counts the turns of a run-loop timer made to probe it.
    @MainActor private final class TickProbe {
        var fires = 0
    }

    /// Gives the dead process's timers real time to fire: spins the run loop
    /// until a timer of the siren's own interval has gone round twice, and
    /// fails if that has not happened within five seconds.
    private func letTheAbandonedTimerFire() {
        let probe = TickProbe()
        let timer = Timer(timeInterval: SirenPlayer.refillIntervalS, repeats: true) { _ in
            MainActor.assumeIsolated { probe.fires += 1 }
        }
        RunLoop.main.add(timer, forMode: .common)
        let deadline = Date().addingTimeInterval(5)
        while probe.fires < 2, Date() < deadline {
            RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        }
        timer.invalidate()
        if probe.fires < 2 { fail("the run loop got fewer than two timer ticks after the kill") }
    }

    /// Follows the crash screen: a new incident when it opens, the end of one when it closes.
    private func observe(phaseBefore: CrashUIPhase, screenBefore: Inc?) {
        if phaseBefore == .hidden, phase != .hidden {
            let inc = Inc(k: incs.count)
            incs.append(inc)
            screen = inc
        }
        if case .escalated = phase, let screen, screen.escalatedAtStep < 0 { screen.escalatedAtStep = step }
        if phase == .hidden, screen != nil {
            screen = nil
            // What a call held about it is not said about the next incident.
            heldByCall.removeAll { $0 != lines.cancelUnconfirmed }
            // With hands-free off the incident's end disarms; with it on, detection goes on.
            if !handsFree { armed = false }
        }
    }

    // MARK: invariants after each step

    private func checkStep(givenBefore: Int, sirenStartsBefore: Int, phaseBefore: CrashUIPhase,
                           expectCheckIn: Bool, expectAckLineFor: Inc?, expectAlertFor: Inc?,
                           expectCancelFor: Inc?, echoStep: Bool, screenBefore: Inc?, expectAgentLine: Bool) {
        // Each newly raised notice is one incident told: attribute it, so the
        // told line can be checked once per incident (and a re-tell of one
        // already told — the guard gone — is caught).
        let serial = session.state.crashCancelNoticeSerial
        while lastNoticeSerial < serial {
            lastNoticeSerial += 1
            // Told-able: taken and cancelled, not landed, not dropped. (A
            // rejected cancel is still told.) Each is told at most once.
            let tellable: (Inc) -> Bool = { inc in
                inc.taken && inc.cancelledAt != nil && !inc.landed && !inc.gone && !inc.unconfirmedSaid
            }
            // The notice goes first to an incident this step made due for a
            // telling, in the order the records are kept; a cancel only being
            // retried is not told for a 400 on another incident's.
            var told: Inc?
            for inc in incs where tellable(inc) && toldNow.contains(where: { $0 === inc }) {
                told = inc
                break
            }
            if told == nil { told = incs.first(where: tellable) }
            guard let inc = told else {
                fail("I3: a notice raised again for an incident already told")
                continue
            }
            tells += 1
            inc.unconfirmedSaid = true
            if !toldNow.contains(where: { $0 === inc }) { toldNow.append(inc) }
            inc.toldStep = step
        }
        let said = speech.given[givenBefore...]
        for given in said {
            let text = given.text
            if isCrashLine(text), inCall { fail("D9: \"\(text.prefix(20))\" said during a call") }
            if isCrashLine(text), callEndsStep, text != lines.cancelUnconfirmed {
                // Said again after the call: counted once already, or due during it.
                if text == lines.checkIn || heldByCall.contains(text) { continue }
            }
            if isCrashLine(text) {
                if text == lines.cancelUnconfirmed {
                    toldLines += 1
                    if given.incidentOpen { fail("D8: the told line said while an incident is open") }
                } else if [lines.ackNotified, lines.ackFailed, lines.ackUnconfigured].contains(where: { text.hasPrefix($0) }) {
                    guard let inc = screen ?? screenBefore else { fail("an ack line with no incident on screen"); continue }
                    // D9: an ack line the call cut is said again when the call
                    // ends, while its incident is still open (like the check-in
                    // and signed-out lines). That re-speak is not a fresh ack.
                    if callEndsStep, phase != .hidden { continue }
                    if inc.cancelledAt != nil { fail("I2: an ack line for a cancelled incident") }
                    if expectAckLineFor !== inc, !(callEndsStep && ackDueAfterCall === inc) {
                        fail("I3: an ack line said with no ack for the incident on screen (another incident's?)")
                    }
                    // The ack line's content must match the status that arrived.
                    if let status = inc.ackStatus {
                        let expected: String
                        switch status {
                        case .notified: expected = lines.ackNotified
                        case .failed: expected = lines.ackFailed
                        case .unconfigured: expected = lines.ackUnconfigured
                        }
                        if !text.hasPrefix(expected) {
                            fail("R5: the ack line (\(text.prefix(20))) does not match its status (\(status))")
                        }
                    }
                    inc.ackLines += 1
                    if inc.ackLines > 1 { fail("I3: the ack line twice") }
                } else if text == lines.signedOut {
                    guard let inc = screen ?? screenBefore else { fail("the signed-out line with no incident"); continue }
                    // D9: a signed-out line the call cut is said again when the
                    // call ends, while its incident is still open (the same
                    // treatment the check-in line gets above). That re-speak is
                    // not a second telling; a repeat on any other step is.
                    if callEndsStep, phase != .hidden { continue }
                    inc.signedOutLines += 1
                    inc.signedOutStep = step
                    if inc.signedOutLines > 1 { fail("I3: the signed-out line twice") }
                }
            } else {
                // D7 / D8: nothing else is said while an incident is open or a crash line is being said.
                if given.incidentOpen { fail("D8: \"\(text)\" said while an incident is open") }
                if given.afterCrashLine { fail("D8: \"\(text)\" queued behind a crash line") }
                if !zombies.isEmpty, !isCrashLine(text) { fail("D8: \"\(text)\" said over a crash line whose finish report is still owed") }
            }
        }
        for cut in speech.cuts where cut.step == step && isCrashLine(cut.text) && !cancellingStep && !callBeginsStep {
            fail("I7/D8: the crash line \"\(cut.text.prefix(20))\" cut by something other than a cancel")
        }
        // Liveness: with nothing being said and no incident open, the
        // assistant's line is said; a crash line whose finish report never came
        // does not hold speech for ever past its bound.
        if expectAgentLine, !said.contains(where: { $0.text == "AGENT-\(step)" }) {
            fail("the assistant's line was not said, with no incident open and no crash line being said")
        }
        if pcmDuringIncident > 0 { fail("D7: the assistant's audio played during an incident") }
        if pcmOverCrashLine > 0 { fail("D8: the assistant's audio played over a crash line") }
        if toldLines > 0 { note("the told line said") }
        // D9: what a call held is said when it ends, while its incident is open.
        if inCall {
            if expectCheckIn { checkInDueAfterCall = screen }
            if let inc = expectAckLineFor { ackDueAfterCall = inc }
        }
        // The told line that came due during the call is owed once it ends.
        if inCall, let inc = toldNow.first(where: { $0.toldStep == step }) { toldDueAfterCall = inc }
        if callEndsStep {
            let open = phase != .hidden
            var due = heldByCall.filter { open || $0 == lines.cancelUnconfirmed }
            if open, checkInDueAfterCall != nil, checkInDueAfterCall === screen, !due.contains(lines.checkIn) { due.append(lines.checkIn) }
            if open, let inc = ackDueAfterCall, inc === screen, inc.cancelledAt == nil, inc.ackLines == 0 {
                inc.ackLines = 1   // said now, below
                if !said.contains(where: { [lines.ackNotified, lines.ackFailed, lines.ackUnconfigured].contains(where: $0.text.hasPrefix) }) {
                    fail("D9: an ack line due during the call was not said after it")
                }
            }
            for line in due where line != lines.cancelUnconfirmed && !said.contains(where: { $0.text == line }) {
                fail("D9: \"\(line.prefix(20))\" cut or held by the call was not said after it")
            }
            // Each told line the call cut is said again now or, with an
            // incident still open, once that ends: a re-say, not a second telling.
            let toldSaid = said.filter { $0.text == lines.cancelUnconfirmed }.count
            toldRepeats += toldSaid
            if open, heldByCall.contains(lines.cancelUnconfirmed), toldSaid == 0 { toldRepeats += 1 }
            heldByCall = []
            checkInDueAfterCall = nil
            ackDueAfterCall = nil
            // The told line that came due during the call, hands-free on or
            // off, is said once the call ends, while its notice is up and its
            // cancel has not landed; with an incident still open it waits for
            // that to end.
            if let inc = toldDueAfterCall {
                if phase == .hidden, !inc.landed, !inc.mayBeDismissed, session.state.crashCancelNotice != nil,
                   !said.contains(where: { $0.text == lines.cancelUnconfirmed }) {
                    fail("D9: the told line due during the call was not said after it")
                }
                toldDueAfterCall = nil
            }
        }
        // I5: the held alert goes again at once (unless a POST of it is still out).
        if let inc = alertDueAgain, inc.lastAttemptAt[.alert] != now,
           !posts.contains(where: { $0.route == .alert && $0.incident == inc.id }),
           postTimes.filter({ now - $0 < 60 }).count < CrashModel.postsPerMinute {
            fail("I5: an alert held by a refusal was not sent again when its pair was accepted")
        }
        // Liveness.
        if expectCheckIn, !inCall {
            if case .checkIn = phase {} else { fail("the check-in did not start") }
            if !said.contains(where: { $0.text == lines.checkIn }) { fail("the check-in line was not said") }
        }
        if case .alarm = phase, !siren { fail("the siren is not sounding during the alarm") }
        if phase == .hidden, siren { fail("the siren sounds with no incident") }
        if case .alarm = phase, case .checkIn = phaseBefore, sirenStarts == sirenStartsBefore { fail("the siren did not start") }
        if let inc = expectAlertFor, inc.id == nil, postTimes.filter({ now - $0 < 60 }).count < CrashModel.postsPerMinute {
            fail("the alert was not sent once the location answered")
        }
        if let inc = expectAckLineFor, inc.ackLines == 0, !inCall { fail("I3: an ack for the incident on screen was not said") }
        if let inc = expectCancelFor, !inc.alertRejected || inc.taken {
            let budget = postTimes.filter { now - $0 < 60 }.count >= CrashModel.cancelPostsPerMinute
            if !budget, !posts.contains(where: { $0.route == .cancel && $0.incident == inc.id }) {
                fail("the cancel was not posted")
            }
        }
        for inc in incs where inc.alertSocketSends >= 3 && !inc.alertPosted && !inc.taken && inc.cancelledAt == nil
            && !refused.contains(inc.firstPair ?? handsFreePair) {
            if postTimes.filter({ now - $0 < 60 }).count < CrashModel.postsPerMinute {
                fail("the alert was never POSTed after socket sends with no answer")
            }
        }
        if echoStep, phaseBefore != .hidden, phase == .hidden { fail("D8: the phone's own line heard back cancelled the check-in") }
        // I9: no sign-in prompt during an incident; only for the pair in use, never one the rider ended.
        if session.state.authRequired {
            if phase != .hidden { fail("I9: the sign-in prompt during an incident") }
            if let credential = session.state.authRequiredCredential, let pair = InterleavingPair(credential) {
                if pair != handsFreePair { fail("I9: a sign-in asked for \(pair), not the pair in use") }
                if endedByRider.contains(pair) { fail("I9: a sign-in asked for a credential the rider ended") }
            }
            session.acknowledgeAuthRequired()
        }
        // I12: whenever a cancel is owed, the timer runs.
        if owedIncidents.contains(where: { now - ($0.cancelledAt ?? now) < CrashModel.cancelLimit - 1 }), !ticking.running {
            fail("I12: a cancel is owed and the timer is not running")
        }
        // The notice clears once every taken-and-cancelled incident's cancel landed.
        let takenCancelled = incs.filter { $0.taken && $0.cancelledAt != nil }
        if session.state.crashCancelNotice != nil, !takenCancelled.isEmpty, takenCancelled.allSatisfy(\.landed) {
            fail("I1: every owed cancel landed and the notice is still up")
        }
        // Coverage.
        if incs.filter({ $0.cancelledAt != nil && !$0.landed && !$0.cancelAttempts.isEmpty
            && now - ($0.cancelledAt ?? now) < CrashModel.cancelLimit && !$0.cancelRejected }).count >= 2 {
            note("two cancels pending at once")
        }
        checkCadenceUpperBound()
    }

    /// I8's upper bound: an attempt is due by its cadence step, plus one tick's
    /// grace, while a path is available. The lower bound is enforced as each
    /// attempt is recorded; this catches delivery that has stopped ticking.
    private func checkCadenceUpperBound() {
        let tolerance: TimeInterval = 1.0
        let alertBudget = postTimes.filter { now - $0 < 60 }.count < CrashModel.postsPerMinute
        let cancelBudget = postTimes.filter { now - $0 < 60 }.count < CrashModel.cancelPostsPerMinute
        for inc in incs {
            // The alert's retry cadence while it is still to be delivered.
            if inc.cancelledAt == nil, !inc.taken, !inc.alertRejected, !inc.gone, let first = inc.firstPair,
               !refused.contains(first), let last = inc.alertAttempts.last,
               !posts.contains(where: { $0.route == .alert && $0.incident == inc.id }) {
                let socketPath = socketStarted && handsFreePair == first
                if socketPath || alertBudget {
                    let due = CrashModel.retryDelay(afterAttempts: inc.alertAttempts.count)
                    // A POST in flight pauses the POST path for up to the
                    // request timeout; socket sends keep their own cadence.
                    let readyAt = max(last + due, inc.alertInFlightEnded)
                    if now - readyAt > tolerance { fail("I8: the alert retry is overdue") }
                }
            }
            // The cancel's retry cadence while it is owed and can still be sent.
            if inc.cancelledAt != nil, !inc.landed, !inc.cancelRejected, !inc.gone, !inc.cancelDropped,
               inc.cancelOwed,
               now - (inc.cancelledAt ?? now) < CrashModel.cancelLimit,
               let pair = inc.cancelPair ?? inc.firstPair, !refused.contains(pair),
               appPair.relay == pair.relay, appPair.token != 0, cancelBudget,
               !posts.contains(where: { $0.route == .cancel && $0.incident == inc.id }),
               let last = inc.cancelAttempts.last {
                let due = CrashModel.retryDelay(afterAttempts: inc.cancelAttempts.count)
                // A POST still in flight pauses the cadence; it resumes from
                // the moment the last one left flight (answered or timed out).
                let readyAt = max(last + due, inc.cancelInFlightEnded)
                if now - readyAt > tolerance { fail("I8: the cancel retry is overdue") }
            }
        }
    }

    // MARK: quiescence

    private func drain() {
        perform(.callEnds)
        if screen != nil { perform(.tapCancel) }
        var rng = SplitMix64(seed: UInt64(step))
        for _ in 0..<45 {
            while !posts.isEmpty, violation == nil {
                perform(.answerPost(0, rng.pick([(3, InterleavingOutcome.retryLater), (2, .accepted), (1, .unauthorised)])))
            }
            perform(.wait(30))
            if violation != nil { return }
        }
        while !posts.isEmpty, violation == nil { perform(.answerPost(0, .retryLater)) }
        perform(.stopHandsFree)
        advance(by: 30)
        guard violation == nil else { return }
        checkQuiet()
    }

    private func checkQuiet() {
        // I1, per incident: a cancel owed was landed, or the rider was told —
        // the notice raised, and the told line spoken aloud once. A dismissed
        // cancel stays silent by design and needs neither.
        let unlanded = incs.filter { $0.taken && $0.cancelledAt != nil && !$0.landed && !$0.gone && !$0.mayBeDismissed }
        for inc in unlanded {
            if !inc.unconfirmedSaid {
                return fail("I1: a cancel owed and the rider was never told (no notice)")
            }
        }
        // A tell in this process is spoken aloud: the told line is a liveness
        // where it is owed, per incident, not just a coverage floor. (A
        // restored cancel shows the notice again without re-speaking the
        // line; one the rider dismissed has no line owed.)
        for inc in unlanded where !inc.resumed {
            guard speech.given.contains(where: { $0.text == lines.cancelUnconfirmed && $0.step >= inc.toldStep }) else {
                return fail("I1: the told line for incident \(inc.k) was never spoken after it was told (step \(inc.toldStep))")
            }
        }
        // I3: the told line at most once per incident told in this process
        // (beyond a line a call cut, said again when the call ends).
        if toldLines - toldRepeats > tells {
            return fail("I3: the told line said \(toldLines) times for \(tells) tellings (\(toldRepeats) after a call)")
        }
        if !unlanded.isEmpty, session.state.crashCancelNotice == nil,
            // A 400 settles the cancel for good (the rule's "204 or 400"), so
            // its "call them yourself" notice may be dismissed; the told line
            // above is still required for it.
            unlanded.contains(where: { !$0.cancelRejected }) {
            return fail("I1: an owed cancel never landed and its notice is gone")
        }
        // I10.
        if ticking.running { return fail("I10: the timer still runs") }
        if !background.open.isEmpty { return fail("I10: background time still held") }
        if phase != .hidden { return fail("I10: the crash screen is still up") }
        if PresentationGate.shared.isClosed { return fail("I10: the gate is still closed") }
        // A new crash starts clean: the check-in, the siren, the alert, its ack heard, the cancel.
        let fresh = InterleavingPair(relay: 1, token: 2)
        appPair = fresh
        logOnly = false
        perform(.signInHere)
        appPair = InterleavingPair(relay: 1, token: 2)
        accept(appPair)
        session.accountChanged(relay: appPair.endpoint.relayURL, token: appPair.endpoint.authToken)
        perform(.startHandsFree)
        perform(.crash)
        perform(.wait(CrashModel.checkInS))
        perform(.wait(CrashModel.alarmS + 1))
        perform(.locate(true))
        guard violation == nil else { return }
        guard let inc = incs.last, let id = inc.id else { return fail("I10: a new crash sent no alert") }
        if sirenStarts == 0 { return fail("I10: the siren never started") }
        guard posts.contains(where: { $0.incident == id && $0.route == .alert }) else {
            return fail("I10: the new alert was not POSTed")
        }
        perform(.answerPostFor(cancel: false, incident: inc.k, .ack(.notified)))
        guard violation == nil else { return }
        if inc.ackLines != 1 { return fail("I10: the new incident's ack was not heard") }
        perform(.tapCancel)
        if !posts.contains(where: { $0.incident == id && $0.route == .cancel }) { return fail("I10: the new cancel was not posted") }
        while !posts.isEmpty, violation == nil { perform(.answerPost(0, .accepted)) }
        perform(.wait(1))
    }
}

// MARK: - generation

enum InterleavingGenerator {
    /// A start that puts the run straight into a state the rules care most about.
    static func prefix(_ kind: Int) -> [InterleavingEvent] {
        let escalate: [InterleavingEvent] = [.crash, .wait(15), .wait(31), .locate(true)]
        let takenCancelled: [InterleavingEvent] = [.startHandsFree, .sessionStarted, .navigationWaiting] + escalate
            + [.socketAck(0, .notified), .tapCancel]
        switch kind % 8 {
        case 0: return takenCancelled
        // Two cancels pending at once.
        case 1: return takenCancelled + [.answerPostFor(cancel: true, incident: 0, .retryLater), .startHandsFree]
            + escalate + [.socketAck(1, .notified), .tapCancel]
        // An ack for incident 0 while incident 1 is on screen.
        case 2: return takenCancelled + [.startHandsFree, .crash, .wait(15), .socketAck(0, .notified)]
        // The relay edited while a cancel is pending.
        case 3: return takenCancelled + [.editRelay, .editToken]
        // A cancel POST answered 401.
        case 4: return takenCancelled + [.answerPostFor(cancel: true, incident: 0, .unauthorised)]
        // The alert's POST answered after the signed-out line.
        case 5: return [.startHandsFree] + escalate + [.upgradeRefused(401), .answerPostFor(cancel: false, incident: 0, .ack(.notified))]
        // I4: an owed cancel's credential is refused while another credential
        // for the same relay was accepted BEFORE the alert's first use — the
        // cancel must not move to that older credential (R1's order rule).
        case 6: return [.signInHere, .signInHere, .startHandsFree, .sessionStarted] + escalate
            + [.socketAck(0, .notified), .tapCancel, .answerPostFor(cancel: true, incident: 0, .unauthorised)]
        // An alert held by a refusal, then its pair accepted again, many times
        // over: past the per-minute cap. Half the time the refusal comes
        // before the location answers, so the alert is built while refused.
        case 7 where kind % 16 == 15:
            return [.startHandsFree, .crash, .wait(15), .wait(31), .upgradeRefused(401), .locate(true),
                    .startHandsFree, .sessionStarted] + flaps
        case 7: return [.startHandsFree] + escalate + [.upgradeRefused(401), .startHandsFree, .sessionStarted] + flaps
        default: return [.startHandsFree] + escalate + [.upgradeRefused(401), .tapCancel,
                                                         .answerPostFor(cancel: false, incident: 0, .ack(.notified))]
        }
    }

    /// The relay refusing and accepting the pair again, many times in one
    /// instant, every POST answered "try again later": about 70 POSTs' worth.
    static let flaps: [InterleavingEvent] = (0..<35).flatMap { _ -> [InterleavingEvent] in
        [.retryAll, .close(1008), .startHandsFree, .sessionStarted]
    }

    /// A line of the phone's heard back with a cancel phrase run into it, right
    /// as a check-in starts: an echo still, so no cancel.
    static func echoDuringCheckIn(_ rng: inout SplitMix64) -> InterleavingEvent {
        .hearBack(rng.int(CrashModel.lineKeys.count), zh: rng.int(2) == 0,
                  part: rng.int(2) == 0 ? 3 + rng.int(4) : 7 + rng.int(60))
    }

    static func events(seed: UInt64, length: Int = 60) -> [InterleavingEvent] {
        var rng = SplitMix64(seed: seed)
        var events = prefix(Int(seed % 16))
        // Every eighth seed: the told line the prefix just had the rider told
        // (a cancel POST answered 401) loses its finish report. Nothing is said
        // over it until its bound has passed; once it has, speech goes on.
        if seed % 8 == 4 { events += [.finishLost, .agentTranscript, .wait(31), .agentTranscript] }
        let statuses: [CrashAckStatus] = [.notified, .failed, .unconfigured]
        for _ in 0..<length {
            let event: InterleavingEvent = rng.pick([
                (5, .crash),
                (14, .wait([0.5, 1, 1, 2, 3, 4, 8, 15, 15, 30, 31, 60, 120, 600][rng.int(14)])),
                (5, .locate(rng.int(4) != 0)),
                (4, .tapCancel),
                (3, .say(rng.int(2) == 0 ? CrashModel.cancels[rng.int(CrashModel.cancels.count)]
                         : CrashModel.notCancels[rng.int(CrashModel.notCancels.count)], final: rng.int(4) != 0)),
                (3, .hearBack(rng.int(CrashModel.lineKeys.count), zh: rng.int(2) == 0, part: rng.int(7))),
                (6, .socketAck(rng.int(4), statuses[rng.int(3)])),
                (12, .answerPost(rng.int(4), [
                    InterleavingOutcome.ack(statuses[rng.int(3)]), .ack(.notified), .accepted, .badRequest,
                    .unauthorised, .forbidden, .retryLater, .retryLater,
                ][rng.int(8)])),
                (4, .sessionStarted),
                (3, .close([1008, 1008, 4001, 4003, 1006][rng.int(5)])),
                (2, .upgradeRefused([401, 403, 503][rng.int(3)])),
                (1, .socketSilent(rng.int(2) == 0)),
                (2, .stopHandsFree),
                (5, .startHandsFree),
                (2, .speechFinished),
                (1, .editRelay), (1, .editToken), (1, .signOut), (1, .signOutOther),
                (2, .signInHere), (1, .signInElsewhere),
                (1, .logOnly(rng.int(3) == 0)),
                (1, .dismissNotice),
                (1, .hearing), (1, .agentTranscript), (1, .agentAudio), (1, .hazard),
                (1, .suspend), (1, .killAndRelaunch), (2, .navigationWaiting), (2, .callBegins), (2, .callEnds),
                (1, .relayFlaps),
            ])
            if case .relayFlaps = event {
                events += flaps
                continue
            }
            events.append(event)
            if case .crash = event, rng.int(2) == 0 { events.append(echoDuringCheckIn(&rng)) }
        }
        return events
    }

    /// The speech mix: what is said and heard around an incident.
    static func speechEvents(seed: UInt64, length: Int = 40) -> [InterleavingEvent] {
        var rng = SplitMix64(seed: seed &+ 0x5EED)
        var events = prefix(Int(seed % 16))
        // Every eighth seed: the told line the prefix just had the rider told
        // (a cancel POST answered 401) loses its finish report. Nothing is said
        // over it until its bound has passed; once it has, speech goes on.
        if seed % 8 == 4 { events += [.finishLost, .agentTranscript, .wait(31), .agentTranscript] }
        for _ in 0..<length {
            let event: InterleavingEvent = rng.pick([
                (4, .crash), (6, .wait([0.5, 1, 2, 3, 15, 31][rng.int(6)])), (3, .locate(true)), (3, .tapCancel),
                (3, .say(rng.int(2) == 0 ? CrashModel.cancels[rng.int(CrashModel.cancels.count)]
                         : CrashModel.notCancels[rng.int(CrashModel.notCancels.count)], final: rng.int(4) != 0)),
                (5, .hearBack(rng.int(CrashModel.lineKeys.count), zh: rng.int(2) == 0, part: rng.int(7))),
                (4, .hearing), (4, .agentTranscript), (4, .agentAudio), (4, .hazard), (4, .speechFinished),
                (3, .socketAck(rng.int(3), .notified)), (3, .answerPost(rng.int(3), [.retryLater, .unauthorised, .accepted][rng.int(3)])),
                (3, .startHandsFree), (2, .sessionStarted), (1, .close(1008)), (1, .stopHandsFree),
                (1, .signInHere), (1, .dismissNotice), (1, .suspend), (2, .navigationWaiting),
                (3, .callBegins), (3, .callEnds), (1, .wait(600)), (2, .finishLost),
            ])
            events.append(event)
            if case .crash = event, rng.int(2) == 0 { events.append(echoDuringCheckIn(&rng)) }
        }
        return events
    }

    /// The shortest sublist found that still fails (one event removed at a time).
    @MainActor
    static func minimise(_ events: [InterleavingEvent]) async -> [InterleavingEvent] {
        var current = events
        var changed = true
        while changed {
            changed = false
            var index = 0
            while index < current.count {
                var candidate = current
                candidate.remove(at: index)
                if await InterleavingRun().run(candidate, counted: false) != nil {
                    current = candidate
                    changed = true
                } else {
                    index += 1
                }
            }
        }
        return current
    }
}

// MARK: - the tests

@MainActor
final class CrashDeliveryInterleavingTests: XCTestCase {
    /// Seeds that run in every suite; more run on request.
    /// The default runs, and the seeds the 20,000-sequence runs failed on.
    static let fixedSeeds: [UInt64] = Array(1...300) + [1800000335, 1800002664, 1800003331, 1800004203]
    static let speechSeeds: [UInt64] = Array(1...150) + [1800002305, 1800006185]

    /// Two cancels owed are told while a third incident is open (background
    /// time runs out), one of them lands, then the third incident ends. I1:
    /// the rider hears the line once for both; the cancel still owed is not
    /// left untold because another was told with it.
    static let twoToldWhileAnIncidentIsOpen: [InterleavingEvent] = [
        .startHandsFree, .sessionStarted, .crash, .wait(15), .wait(31), .locate(true), .socketAck(0, .notified), .tapCancel,
        .crash, .wait(15), .wait(31), .locate(true), .socketAck(1, .notified), .tapCancel,
        .crash, .suspend, .answerPostFor(cancel: true, incident: 1, .accepted), .tapCancel,
    ]

    /// A credential the relay accepted while the incident's alert was held
    /// back by a refusal is not newer than the alert's: when the alert's own
    /// credential is refused on the cancel POST, the cancel does not move to
    /// it; the rider is told (I4, I1).
    static let credentialAcceptedWhileTheAlertWasHeldIsNotNewer: [InterleavingEvent] = [
        .startHandsFree, .crash, .wait(15), .wait(31), .locate(true), .tapCancel, .answerPost(3, .unauthorised),
        .crash, .wait(30), .wait(15), .locate(false), .editToken, .stopHandsFree, .startHandsFree, .sessionStarted,
        .signInHere, .answerPost(2, .ack(.unconfigured)),
    ]

    /// An ack for a cancel that was owed all along starts nothing afresh: the
    /// cancel goes on from the step it had reached, and no retry is due early
    /// (I8).
    static let ackForAOwedCancelKeepsTheCadence: [InterleavingEvent] = [
        .startHandsFree, .crash, .wait(15), .wait(31), .locate(true), .tapCancel, .answerPostFor(cancel: true, incident: 0, .retryLater),
        .wait(15), .wait(31), .answerPost(0, .unauthorised), .sessionStarted, .socketAck(2, .notified),
        .wait(15), .wait(2), .wait(15),
    ]

    /// An untaken alert's cancel whose credential is refused is dropped (I6);
    /// when its ack then arrives it is owed again and goes at once with the
    /// newer credential the relay accepted meanwhile — off the cadence (I8).
    static let ackRevivesADroppedCancelWithANewerCredential: [InterleavingEvent] = [
        .editToken, .startHandsFree, .signInHere, .signOut, .sessionStarted, .crash, .wait(60), .locate(true),
        .tapCancel, .answerPost(3, .forbidden), .signInHere, .socketAck(1, .unconfigured),
    ]

    /// A refusal while the cancel's own POST is still out drops nothing: the
    /// relay may still take that POST, and once the pair is accepted again the
    /// cancel goes on its cadence (I6's drop needs no POST in flight).
    static let aRefusalWithACancelPostOutDropsNothing: [InterleavingEvent] = [
        .startHandsFree, .crash, .wait(60), .locate(true), .tapCancel, .answerPost(0, .unauthorised), .sessionStarted, .wait(31),
    ]

    /// A process death silences the siren: the abandoned player's loop timer
    /// must not start it again in the new process. The kill step spins the run
    /// loop for two refill intervals before it is checked, so that timer fires.
    static let aKillSilencesTheSiren: [InterleavingEvent] = [
        .startHandsFree, .crash, .wait(15), .wait(31), .killAndRelaunch,
    ] + InterleavingGenerator.flaps

    override func tearDown() {
        PresentationGate.shared.setIncidentShowing(false)
        super.tearDown()
    }

    private func check(seeds: [UInt64], events: (UInt64) -> [InterleavingEvent], minimise: Bool = true,
                      runsAbandonedSirenTimerAfterKill: Bool = false) async {
        InterleavingRun.coverage = [:]
        var failures = 0
        for seed in seeds {
            let sequence = events(seed)
            guard let violation = await InterleavingRun(runsAbandonedSirenTimerAfterKill: runsAbandonedSirenTimerAfterKill).run(sequence) else { continue }
            failures += 1
            if failures == 1 { print("[interleaving trace seed \(seed)]\n" + InterleavingRun.lastTrace.joined(separator: "\n")) }
            let minimal = minimise ? await InterleavingGenerator.minimise(sequence) : sequence
            let replay = await InterleavingRun(runsAbandonedSirenTimerAfterKill: runsAbandonedSirenTimerAfterKill).run(minimal, counted: false)
            XCTFail("""
            seed \(seed): \(violation)
            minimised (\(minimal.count) events, \(replay.map(String.init(describing:)) ?? "passes")):
            [\(minimal.map(\.description).joined(separator: ", "))]
            """)
            if failures >= 3 { break }
        }
        let total = max(1, InterleavingRun.coverage["sequences"] ?? 1)
        let report = InterleavingRun.coverage.sorted { $0.key < $1.key }
            .map { "\($0.value)/\(total) \($0.key)" }.joined(separator: "\n")
        print("[interleavings coverage]\n\(report)")
    }

    /// The rare states the rules care most about are reached by many runs.
    static let deliveryStates = [
        "two cancels pending at once", "an ack for another incident while one is on screen",
        "relay edited while a cancel is pending", "a cancel POST answered 401",
        "an ack after the signed-out line", "taken, then cancelled", "a POST answered after a sign-out",
        "suspended with a cancel owed", "killed with a cancel owed", "a destination waiting when a crash starts",
        "an alert held by a refusal, then its pair accepted", "the told line said", "30 crash POSTs in a minute",
    ]
    static let speechStates = [
        "a hazard during an incident", "other speech during an incident", "own line heard back during an incident",
        "a call during an incident", "the told line said",
        "taken, then cancelled", "an ack for another incident while one is on screen",
    ]

    private func checkCoverage(of seeds: [UInt64], states: [String]) {
        let total = Double(InterleavingRun.coverage["sequences"] ?? 0)
        for state in states {
            let share = Double(InterleavingRun.coverage[state] ?? 0) / max(1, total)
            XCTAssertGreaterThanOrEqual(share, 0.10, "\(state): \(Int(share * 100))% of \(seeds.count) runs")
        }
    }

    func testFixedSeeds() async {
        await check(seeds: [1], events: { _ in Self.twoToldWhileAnIncidentIsOpen }, minimise: false)
        await check(seeds: [2], events: { _ in Self.credentialAcceptedWhileTheAlertWasHeldIsNotNewer }, minimise: false)
        await check(seeds: [3], events: { _ in Self.ackForAOwedCancelKeepsTheCadence }, minimise: false)
        await check(seeds: [4], events: { _ in Self.ackRevivesADroppedCancelWithANewerCredential }, minimise: false)
        await check(seeds: [5], events: { _ in Self.aRefusalWithACancelPostOutDropsNothing }, minimise: false)
        await check(seeds: [6], events: { _ in Self.aKillSilencesTheSiren }, minimise: false, runsAbandonedSirenTimerAfterKill: true)
        await check(seeds: Self.fixedSeeds, events: { InterleavingGenerator.events(seed: $0) })
        checkCoverage(of: Self.fixedSeeds, states: Self.deliveryStates)
    }

    func testSpeechSeeds() async {
        await check(seeds: Self.speechSeeds, events: { InterleavingGenerator.speechEvents(seed: $0) })
        checkCoverage(of: Self.speechSeeds, states: Self.speechStates)
    }

    /// The same seed gives the same sequence and verdict every time: the full
    /// trace, not only the verdict, must match (incident ids are UUIDs, so the
    /// four-hex prefix each trace shows is normalised away).
    func testASeedIsDeterministic() async {
        for seed in [UInt64(7), 42, 99] {
            _ = await InterleavingRun().run(InterleavingGenerator.events(seed: seed), counted: false)
            let first = Self.normalisedTrace(InterleavingRun.lastTrace)
            _ = await InterleavingRun().run(InterleavingGenerator.events(seed: seed), counted: false)
            let second = Self.normalisedTrace(InterleavingRun.lastTrace)
            XCTAssertEqual(first, second, "seed \(seed) is not deterministic")
        }
    }

    private static func normalisedTrace(_ trace: [String]) -> [String] {
        trace.map { $0.replacingOccurrences(of: #"[0-9A-Fa-f]{4}"#, with: "#", options: .regularExpression) }
    }

    func testRandomSeedsOnRequest() async throws {
        guard let raw = ProcessInfo.processInfo.environment["CRASH_INTERLEAVINGS"], let count = Int(raw) else {
            throw XCTSkip("set TEST_RUNNER_CRASH_INTERLEAVINGS=<n> to run n random sequences of each mix")
        }
        let base = UInt64(ProcessInfo.processInfo.environment["CRASH_INTERLEAVINGS_BASE"] ?? "") ?? UInt64(Date().timeIntervalSince1970)
        let start = Date()
        let seeds = (0..<UInt64(count)).map { base &+ $0 }
        await check(seeds: seeds, events: { InterleavingGenerator.events(seed: $0) })
        checkCoverage(of: seeds, states: Self.deliveryStates)
        await check(seeds: seeds, events: { InterleavingGenerator.speechEvents(seed: $0) })
        checkCoverage(of: seeds, states: Self.speechStates)
        print("[interleavings] \(count) sequences of each mix from seed \(base) in \(Date().timeIntervalSince(start)) s")
    }
}
