import CoreLocation
import XCTest
@testable import MaxHelmet

private final class ParityMotion: MotionStreaming, @unchecked Sendable {
    var onSample: ((CrashSample) -> Void)?
    func start() {}
    func stop() {}
}

private func parityAck(_ id: String, _ status: String = "notified") -> String {
    #"{"type":"crash.ack","incidentId":"\#(id)","status":"\#(status)"}"#
}

// The coordinator's world in a test that only needs the session's clock to stand still.
@MainActor
private final class QuietAudioEvents: AudioSessionEventSource {
    func start(_ handler: @escaping @MainActor (AudioSessionEvent) -> Void) {}
    func stop() {}
}

@MainActor
private final class QuietNetwork: NetworkPathSource {
    func start(_ handler: @escaping @MainActor (NetworkPathSnapshot) -> Void) {}
    func stop() {}
}

@MainActor
private final class NoCall: CallStateSource { var callInProgress = false }

/// A clock that moves only when the test says so: what was scheduled on it,
/// and when.
@MainActor
private final class HeldClock: ResilienceScheduling {
    private final class Timer: ResilienceTimer { func cancel() {} }
    private(set) var armed: [(after: TimeInterval, fire: @MainActor () -> Void)] = []
    func schedule(after delay: TimeInterval, _ work: @escaping @MainActor () -> Void) -> ResilienceTimer {
        armed.append((delay, work))
        return Timer()
    }
}

// MARK: - the controller: alert re-acceptance, the socket, and the cap

@MainActor
final class CrashDeliveryParityControllerTests: XCTestCase {
    private var now: TimeInterval = 1_000
    private var wall = Date(timeIntervalSince1970: 1_800_000_000)
    private var posts: [(route: CrashRelayRoute, json: String, endpoint: CrashRelayEndpoint, done: (CrashRelayOutcome) -> Void)] = []
    private var spoken: [String] = []
    private var sends: [String] = []
    private var ready = false
    private var store: MemoryOwedCrashCancelStore!
    private let pair = CrashRelayEndpoint(relayURL: "wss://relay-a.example.com/agent", authToken: "t1")
    private let pair2 = CrashRelayEndpoint(relayURL: "wss://relay-a.example.com/agent", authToken: "t2")
    private let lines = CrashController.Lines()

    override func setUp() {
        super.setUp()
        store = MemoryOwedCrashCancelStore()
    }

    private func make() -> CrashController {
        CrashController(
            motion: ParityMotion(), locate: { $0(nil) }, speak: { [unowned self] in self.spoken.append($0) },
            interruptPlayback: {}, siren: SirenPlayer(play: { _ in }, stop: {}, queued: { 2 }),
            send: { [unowned self] in self.sends.append($0) }, socketReady: { [unowned self] in self.ready },
            endpoint: { [unowned self] in self.pair },
            post: { [unowned self] route, json, endpoint, done in self.posts.append((route, json, endpoint, done)) },
            settings: { CrashSettings(contactNumber: nil, relayOptIn: false, logOnly: false) },
            now: { [unowned self] in self.now },
            owedStore: store, wallClock: { [unowned self] in self.wall }
        )
    }

    private func escalate(_ c: CrashController) {
        c.handleSimulate()
        now += 15; c.handleTick()
        now += 30; c.handleTick()
    }

    /// I5: a 2xx on another incident's cancel POST with the same pair is a
    /// re-acceptance: the held alert goes again at once.
    func testACancelPostTakenWithThePairSendsTheHeldAlertAtOnce() throws {
        let c = make()
        c.arm()
        escalate(c)
        let first = try XCTUnwrap(c.activeIncidentIdForTesting)
        posts[0].done(.acknowledged(parityAck(first)))
        c.riderTapCancelled()
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel])
        c.credentialsRefused(pair)            // a 1008 while A's cancel POST is out
        now += 1
        escalate(c)                           // B: refused pair, its alert is held
        XCTAssertEqual(posts.count, 2)
        posts[1].done(.accepted)              // A's cancel taken: the relay accepted the pair
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel, .alert], "the held alert goes at once")
    }

    /// I5: a 2xx answering an earlier incident's alert POST, after a refusal
    /// that held the next incident's alert, is a re-acceptance too: only the
    /// answered incident's own alert is left alone; the held one goes at once.
    func testAnEarlierIncidentsAlertAnswerAfterARefusalSendsTheHeldAlertAtOnce() throws {
        let c = make()
        c.arm()
        escalate(c)
        let first = try XCTUnwrap(c.activeIncidentIdForTesting)
        c.credentialsRefused(pair)            // a 1008 while A's alert POST is out
        c.riderTapCancelled()                  // A is called off before its alert is answered: nothing is owed yet
        now += 1
        escalate(c)                            // B: refused pair, its alert is held
        let second = try XCTUnwrap(c.activeIncidentIdForTesting)
        XCTAssertEqual(posts.map(\.route), [.alert])
        posts[0].done(.acknowledged(parityAck(first)))   // the relay answers A's alert: the pair is taken again
        XCTAssertEqual(posts.map(\.route), [.alert, .alert, .cancel],
                       "B's held alert goes at once, then A's cancel with the pair it was owed on")
        if posts.count == 3 {
            XCTAssertTrue(posts[1].json.contains(second), "the second alert is B's, not A's again")
            XCTAssertTrue(posts[2].json.contains(first), "and the cancel is A's")
        }
    }

    /// I5 exception: the 2xx answering the alert's own POST, after a refusal
    /// that came while it was out, makes it taken; nothing more goes.
    func testTheAlertsOwnAnswerAfterARefusalSendsNothingMore() throws {
        let c = make()
        c.arm()
        escalate(c)
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        c.credentialsRefused(pair)
        posts[0].done(.acknowledged(parityAck(id)))
        now += 60; c.handleTick()
        XCTAssertEqual(posts.map(\.route), [.alert])
        XCTAssertEqual(spoken.last, lines.ackNotified)
    }

    /// alertWentOut: an alert handed to a socket that then closed may have
    /// reached the relay: calling it off owes a cancel.
    func testAnAlertSentOnASocketThatThenClosedOwesItsCancel() throws {
        ready = true
        let c = make()
        c.arm()
        escalate(c)
        XCTAssertEqual(sends.filter { $0.contains("crash.alert") }.count, 1)
        XCTAssertTrue(posts.isEmpty, "socket only on the first send")
        ready = false                         // the socket closed
        c.riderTapCancelled()
        XCTAssertEqual(posts.map(\.route), [.cancel], "the cancel is owed and posted")
    }

    /// I8/D1: at a session start that re-accepts a refused pair, the held
    /// alert is one attempt, not two socket sends at the same instant.
    func testASessionStartAfterARefusalSendsTheAlertOnce() throws {
        ready = false
        let c = make()
        c.arm()
        c.credentialsRefused(pair)
        escalate(c)
        XCTAssertTrue(posts.isEmpty)
        ready = true
        c.credentialAccepted(pair)
        c.socketBecameReady()
        XCTAssertEqual(sends.filter { $0.contains("crash.alert") }.count, 1)
        now += 1; c.handleTick()
        XCTAssertTrue(posts.isEmpty, "posted after only one real attempt on the socket")
    }

    /// The per-minute cap with the relay flapping: while it is spent, no more
    /// than the cap posts in any 60 s window, and posting resumes once the
    /// window frees a slot.
    func testTheCapWithTheRelayFlapping() throws {
        let c = make()
        c.arm()
        escalate(c)
        var alertPostTimes: [TimeInterval] = [now]
        for _ in 0..<40 {
            if let index = posts.indices.last { posts[index].done(.retryLater) }
            c.credentialsRefused(pair)
            now += 0.2
            let before = posts.count
            c.credentialAccepted(pair)
            if posts.count > before { alertPostTimes.append(now) }
        }
        let start = alertPostTimes[0]
        var answered = posts.count
        while now < start + 150 {
            now += 0.5
            c.handleTick()
            while answered < posts.count {
                alertPostTimes.append(now)
                posts[answered].done(.retryLater)
                answered += 1
            }
        }
        var window: [TimeInterval] = []
        for t in alertPostTimes {
            window.removeAll { t - $0 >= 60 }
            window.append(t)
            XCTAssertLessThanOrEqual(window.count, 30)
        }
        XCTAssertGreaterThan(alertPostTimes.count, 30, "posting resumes once the minute frees a slot")
    }

    /// I4: with an earlier incident's record still kept, a credential the
    /// relay accepted before this alert's credential was first used is not
    /// one the cancel may move to.
    func testAnOwedCancelDoesNotMoveToAnOlderCredentialWhileAnEarlierRecordIsKept() throws {
        let c = make()
        c.arm()
        escalate(c)                           // incident A: taken, called off, its cancel lands
        let a = try XCTUnwrap(c.activeIncidentIdForTesting)
        posts[0].done(.acknowledged(parityAck(a)))
        c.riderTapCancelled()
        posts[1].done(.accepted)              // A's record is kept 11 minutes
        now += 5
        c.credentialAccepted(pair2)           // accepted before B's alert goes
        now += 5
        escalate(c)                           // B, with pair
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        posts[2].done(.acknowledged(parityAck(id)))
        c.riderTapCancelled()
        posts[3].done(.unauthorised)
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel, .alert, .cancel], "not with the credential accepted before the alert's was used")
    }

    /// A cancel restored from disk with no credential for its relay waits for
    /// one, and moves to the relay's credential once it is accepted.
    func testARestoredCancelWithNoCredentialWaitsForOne() {
        store.save([OwedCrashCancel(incidentId: "INC-9", relayURL: pair.relayURL,
                                    incidentStartedAt: wall - 60, owedSince: wall - 30)])
        let c = make()
        c.resumeOwedCancels { _ in nil }       // the app has no credential for that relay
        XCTAssertTrue(posts.isEmpty, "nothing is posted without a credential")
        XCTAssertEqual(c.pendingCancelCountForTesting, 1, "still owed")
        c.credentialAccepted(pair)             // the relay takes the pair
        XCTAssertEqual(posts.map(\.route), [.cancel])
        XCTAssertEqual(posts.first?.endpoint, pair)
    }
}

// MARK: - the session: held told lines, reply audio, and the watchdog

@MainActor
final class CrashDeliveryParitySessionTests: XCTestCase {
    private var relay: LoopbackRelay!
    private var session: AgentSession!
    private let lines = CrashController.Lines()
    private var now: TimeInterval = 1_000
    private var posts: [(route: CrashRelayRoute, done: (CrashRelayOutcome) -> Void)] = []
    private let pair = CrashRelayEndpoint(relayURL: "wss://relay-a.example.com/agent", authToken: "t1")

    override func setUp() async throws {
        relay = try LoopbackRelay()
        try await relay.start()
        session = AgentSession()
        try session.prepareSyntheticAudioQA()
        PresentationGate.shared.setIncidentShowing(false)
    }

    override func tearDown() async throws {
        session.crashController.disarm()
        session.stop()
        session.finishSyntheticAudioQA()
        relay.stop()
        PresentationGate.shared.setIncidentShowing(false)
    }

    private func startedSession() async throws {
        session.start(url: relay.agentURL.absoluteString, allowSelfSignedTls: false)
        try await waitUntil("session.start") { self.relay.sessionStarts().count == 1 }
        relay.current?.send(text: LoopbackRelay.sessionStarted())
        try await waitUntil("ready") { self.session.state.connection == .ready }
        session.crashController.arm()
    }

    private func fakeController() -> CrashController {
        session.debugSetCrashEndpoint(pair)
        session.debugReplaceCrashController(
            motion: ParityMotion(), locate: { $0(nil) },
            siren: SirenPlayer(play: { _ in }, stop: {}, queued: { 2 }),
            send: { _ in }, socketReady: { false },
            post: { [unowned self] route, _, _, done in self.posts.append((route, done)) },
            now: { [unowned self] in self.now },
            backgroundTask: NoCrashBackgroundTime(), ticking: ManualCrashTicking(), wallClock: Date.init
        )
        return session.crashController
    }

    private func takenIncident(_ crash: CrashController) throws -> String {
        crash.arm()
        crash.handleSimulate()
        now += 15; crash.handleTick()
        now += 30; crash.handleTick()
        let id = try XCTUnwrap(crash.activeIncidentIdForTesting)
        posts[0].done(.acknowledged(parityAck(id)))
        return id
    }

    /// D8: the ack line arriving while the check-in line is still being said
    /// waits behind it.
    func testTheAckLineWaitsBehindTheCheckInLine() throws {
        let crash = fakeController()
        crash.arm()
        crash.handleSimulate()
        now += 15; crash.handleTick()
        now += 30; crash.handleTick()
        let id = try XCTUnwrap(crash.activeIncidentIdForTesting)
        session.debugSpeechLog = []
        posts[0].done(.acknowledged(parityAck(id)))
        XCTAssertEqual(session.debugSpeechLog, ["queue:" + lines.ackNotified])
        crash.riderTapCancelled()
    }

    /// D8 extended: the assistant's reply already playing does not play over
    /// the told line: it is cut when the line starts.
    func testReplyAudioAlreadyQueuedDoesNotPlayOverTheToldLine() async throws {
        try await startedSession()
        let crash = fakeController()
        _ = try takenIncident(crash)
        session.debugUtteranceFinished(lines.checkIn)       // the check-in was said in full
        session.debugUtteranceFinished(lines.ackNotified)   // and its ack
        crash.riderTapCancelled()
        posts[1].done(.retryLater)               // the cancel is still owed
        XCTAssertEqual(session.state.crashPhase, .hidden)
        session.debugReceive(pcm: Data(count: 240_000))
        try await waitUntil("the reply is playing") { self.session.syntheticAudioQAPlayback.pendingBytes > 0 }
        let interruptedBefore = session.syntheticAudioQAPlayback.interruptedAudio
        let cutsBefore = session.debugReplyAudioCuts
        session.debugSpeechLog = []
        crash.credentialsRefused(pair)           // the cancel cannot go: the rider is told now
        XCTAssertEqual(session.debugSpeechLog.last, "speak:" + lines.cancelUnconfirmed)
        let playback = session.syntheticAudioQAPlayback
        XCTAssertTrue(session.debugReplyAudioCuts > cutsBefore || playback.interruptedAudio > interruptedBefore,
                      "the assistant's reply already queued keeps playing over the told line")
    }

    /// D9: hands-free is off, a call has the audio, and the rider ends the
    /// incident by a tap during the call. The told line is held for the call's
    /// end; the session goes on listening for the call even though the
    /// incident's end tore hands-free down.
    func testToldLineHeldByACallAfterTheIncidentEndsWithHandsFreeOff() throws {
        let crash = fakeController()
        session.debugBeginHandsFree()
        _ = try takenIncident(crash)
        crash.credentialsRefused(pair)          // its cancel will have no credential
        session.stop()                          // hands-free off, the incident goes on
        XCTAssertTrue(crash.hasActiveIncident)
        session.suspendAudio()                  // a call takes the audio
        session.debugSpeechLog = []
        crash.riderTapCancelled()               // a tap during the call
        XCTAssertEqual(session.state.crashPhase, .hidden)
        XCTAssertEqual(session.debugSpeechLog.filter { $0 != "stop" }, ["hold:" + lines.cancelUnconfirmed])
        XCTAssertTrue(session.debugWatchingForCallEnd,
                      "the call is still on, and the session is listening for it to end")
    }

    /// I1: two cancels are owed when a call takes the audio, and both are
    /// told during it (their credential is refused). One of them lands before
    /// the call ends. The line is said exactly once, when the call ends: not
    /// during it, and not never because the other cancel landed.
    func testTwoToldLinesHeldByACallAreSaidOnceWhenTheCallEnds() throws {
        let crash = fakeController()
        session.debugBeginHandsFree()
        for _ in 0..<2 {
            crash.arm()
            crash.handleSimulate()
            now += 15; crash.handleTick()
            now += 30; crash.handleTick()
            let id = try XCTUnwrap(crash.activeIncidentIdForTesting)
            posts[posts.count - 1].done(.acknowledged(parityAck(id)))   // this incident's alert, just out
            crash.riderTapCancelled()                                    // taken and cancelled: its cancel is owed
        }
        XCTAssertEqual(crash.pendingCancelCountForTesting, 2)
        session.suspendAudio()                      // a call takes the audio
        session.debugSpeechLog = []
        posts[1].done(.unauthorised)                // both cancels' credential is refused:
        posts[3].done(.unauthorised)                // the rider is told about each one
        XCTAssertEqual(session.state.crashCancelNotice, lines.cancelUnconfirmed)
        XCTAssertTrue(session.debugSpeechLog.filter { $0.hasPrefix("speak:") || $0.hasPrefix("queue:") }.isEmpty,
                      "nothing is said during the call")
        // The relay accepts the credential again: both go once more, in the
        // order the incidents are kept, and the second one lands.
        crash.credentialAccepted(pair)
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel, .alert, .cancel, .cancel, .cancel])
        posts[4].done(.retryLater)
        posts[5].done(.accepted)
        XCTAssertEqual(crash.pendingCancelCountForTesting, 1, "the first cancel is still owed")
        session.debugSpeechLog = []
        session.debugAudioCameBack()
        XCTAssertEqual(session.debugSpeechLog.filter { $0.hasPrefix("speak:") || $0.hasPrefix("queue:") },
                       ["speak:" + lines.cancelUnconfirmed])
    }

    /// Two incidents are told while a third is open and a call has the audio: the one line said when the third
    /// ends answers for both. The first cancel landing before the call ends must not take the line away from
    /// the second, whose notice is still up.
    func testAHeldToldLineStillStandsForTheOtherIncidentWhenOneCancelLands() throws {
        let crash = fakeController()
        session.debugBeginHandsFree()
        for _ in 0..<2 {
            crash.arm()
            crash.handleSimulate()
            now += 15; crash.handleTick()
            now += 30; crash.handleTick()
            let id = try XCTUnwrap(crash.activeIncidentIdForTesting)
            posts[posts.count - 1].done(.acknowledged(parityAck(id)))
            crash.riderTapCancelled()
        }
        crash.arm()                                 // a third incident opens before any credential is refused
        crash.handleSimulate()
        now += 15; crash.handleTick()
        now += 30; crash.handleTick()
        XCTAssertNotNil(crash.activeIncidentIdForTesting)
        session.suspendAudio()                      // a call takes the audio
        posts[1].done(.unauthorised)                // both are told while the third is open
        posts[3].done(.unauthorised)
        crash.riderTapCancelled()                   // never taken: the third's cancel is dropped, not told
        now += 60
        let retries = posts.count
        crash.credentialAccepted(pair)              // the owed cancels go again, the oldest first
        crash.handleTick()
        let landed = try XCTUnwrap(posts.dropFirst(retries).first { $0.route == .cancel },
                                   "the owed cancels are posted again: \(posts.map(\.route))")
        landed.done(.accepted)                      // the first cancel lands before the call is over
        session.debugSpeechLog = []
        session.debugAudioCameBack()
        XCTAssertEqual(session.debugSpeechLog.filter { $0.hasPrefix("speak:") || $0.hasPrefix("queue:") },
                       ["speak:" + lines.cancelUnconfirmed],
                       "the second incident's line is still owed")
    }

    /// D9: a call has the audio while an incident runs its whole course, and
    /// another opens before the call is over. The first incident's lines,
    /// held for the call, are dropped when it ends: they are not said about
    /// the second one when the call is over.
    func testLinesHeldAboutAnEndedIncidentAreNotSaidAboutTheNextOne() throws {
        let crash = fakeController()
        session.debugBeginHandsFree()
        session.suspendAudio()                      // a call takes the audio before anything is said
        session.debugSpeechLog = []
        crash.arm()
        crash.handleSimulate()                      // the first incident: its check-in line is held
        now += 15; crash.handleTick()
        now += 30; crash.handleTick()
        let first = try XCTUnwrap(crash.activeIncidentIdForTesting)
        posts[0].done(.acknowledged(parityAck(first)))   // the contact is told: that line is held too
        XCTAssertEqual(session.debugSpeechLog.filter { $0.hasPrefix("hold:") },
                       ["hold:" + lines.checkIn, "hold:" + lines.ackNotified])
        crash.riderTapCancelled()                   // the first incident ends during the call
        posts[1].done(.accepted)                    // its cancel lands: nothing is owed, no line is told
        XCTAssertFalse(crash.hasActiveIncident)
        crash.arm()
        crash.handleSimulate()                      // a second incident opens before the call is over
        now += 15; crash.handleTick()
        now += 30; crash.handleTick()
        session.debugSpeechLog = []
        session.debugAudioCameBack()                // the call ends
        XCTAssertEqual(session.debugSpeechLog.filter { $0.hasPrefix("speak:") || $0.hasPrefix("queue:") },
                       ["speak:" + lines.checkIn],
                       "the first incident's lines are said about the second")
    }

    /// D9: the told line is cut by a call (no incident open); the rider then
    /// ends hands-free during the call. The line must still be said once the
    /// audio is back.
    func testToldLineCutByACallIsLostWhenHandsFreeStopsDuringTheCall() throws {
        let crash = fakeController()
        session.debugBeginHandsFree()
        _ = try takenIncident(crash)
        crash.credentialsRefused(pair)
        crash.riderTapCancelled()
        XCTAssertEqual(session.debugSpeechLog.last, "speak:" + lines.cancelUnconfirmed)
        session.suspendAudio()                  // a call cuts it
        session.stop()                          // the rider ends hands-free during the call
        // Stopped means silent: the simulator's real synthesizer can take a moment to say so,
        // and a line said while it still claims to speak is logged as cutting it.
        session.debugSynthesizerSpeaking = false
        session.debugSpeechLog = []
        session.debugAudioCameBack()            // even were the audio to come back
        XCTAssertEqual(session.debugSpeechLog, ["speak:" + lines.cancelUnconfirmed])
    }

    /// A crash line whose finish never comes counts as finished after its
    /// bound, so nothing waits behind a lost callback for ever. The bound is a
    /// second to start, the reading time, and a grace for a slow voice.
    func testTheCrashLineFinishWatchdogBound() {
        XCTAssertEqual(AgentSession.crashLineBound(""), 11, accuracy: 0.001)
        XCTAssertEqual(AgentSession.crashLineBound("ok"), 11.2, accuracy: 0.001)
        XCTAssertGreaterThan(AgentSession.crashLineBound("安全"), AgentSession.crashLineBound("ok"))
    }

    /// A crash line whose finish callback never comes counts as finished once
    /// its bound has passed: it is not said again after a later call, as a
    /// line still being said would be.
    func testALineWhoseFinishNeverComesCountsAsFinishedAfterItsBound() {
        let clock = HeldClock()
        session.debugUseResilience(events: QuietAudioEvents(), network: QuietNetwork(), scheduler: clock, calls: NoCall())
        let crash = fakeController()
        crash.arm()
        crash.handleSimulate()                        // the check-in is given; no finish is ever reported
        XCTAssertEqual(clock.armed.count, 1, "one watchdog is armed, for the line given")
        XCTAssertEqual(clock.armed[0].after, AgentSession.crashLineBound(lines.checkIn), accuracy: 0.001)
        XCTAssertTrue(session.debugCrashLineSpeaking, "still being said: a call now would have it said again")
        clock.armed[0].fire()                         // the bound passed with no finish report
        XCTAssertFalse(session.debugCrashLineSpeaking)
        session.suspendAudio()
        session.debugSpeechLog = []
        session.debugAudioCameBack()
        XCTAssertEqual(session.debugSpeechLog, [], "a finished line is not said again after a call")
        crash.riderTapCancelled()
    }
}

// MARK: - device commands over an in-memory socket

private final class InMemoryRelaySocket: RelaySocket {
    var closeCode: URLSessionWebSocketTask.CloseCode = .normalClosure
    var response: URLResponse?
    var sent: [String] = []
    private var onReceive: ((Result<URLSessionWebSocketTask.Message, Error>) -> Void)?

    func resume() {}
    func send(_ message: URLSessionWebSocketTask.Message, completionHandler: @escaping @Sendable (Error?) -> Void) {
        if case .string(let text) = message { sent.append(text) }
        completionHandler(nil)
    }
    func receive(completionHandler: @escaping @Sendable (Result<URLSessionWebSocketTask.Message, Error>) -> Void) {
        onReceive = completionHandler
    }
    func cancel(with closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {}
    func sendPing(pongReceiveHandler: @escaping @Sendable (Error?) -> Void) { pongReceiveHandler(nil) }

    func deliver(text: String) {
        let handler = onReceive
        onReceive = nil
        handler?(.success(.string(text)))
    }
}

@MainActor
final class SessionDeviceCommandLifecycleTests: XCTestCase {
    private var session: AgentSession!
    private var socket: InMemoryRelaySocket!

    private final class Held: DeviceActionHandler, @unchecked Sendable {
        var received: [DeviceAction] = []
        private var waiter: CheckedContinuation<DeviceActionResult, Never>?
        func perform(_ action: DeviceAction) async -> DeviceActionResult {
            received.append(action)
            return await withCheckedContinuation { waiter = $0 }
        }
        func finish(_ result: DeviceActionResult = .ok) {
            waiter?.resume(returning: result)
            waiter = nil
        }
    }

    private final class AtOnce: DeviceActionHandler, @unchecked Sendable {
        func perform(_ action: DeviceAction) async -> DeviceActionResult { .ok }
    }

    override func setUp() async throws {
        session = AgentSession()
        try session.prepareSyntheticAudioQA()
    }

    override func tearDown() async throws {
        session.stop()
        session.finishSyntheticAudioQA()
    }

    private func connect() async throws {
        socket = InMemoryRelaySocket()
        session.debugUseSockets { [unowned self] _ in self.socket }
        session.start(url: "wss://relay-a.example.com/agent", allowSelfSignedTls: false)
        session.debugSocketOpened(socket)
        socket.deliver(text: LoopbackRelay.sessionStarted())
        try await waitUntil("ready") { self.session.state.connection == .ready }
    }

    private let torchCommand = #"{"type":"device.command","commandId":"c1","action":"torch.set","args":{"on":true},"tier":"low"}"#

    /// Every command gets exactly one result, and a repeated id in the same
    /// session is not run again.
    func testEveryCommandGetsExactlyOneResultThroughTheLifecycle() async throws {
        try await connect()
        let held = Held()
        session.debugUseDeviceHandlers([.torch: held])
        socket.deliver(text: torchCommand)
        try await waitUntil("handler ran") { held.received.count == 1 }
        held.finish(.ok)
        try await waitUntil("result sent") { self.socket.sent.contains { $0.contains("\"commandId\":\"c1\"") } }
        XCTAssertEqual(self.socket.sent.filter { $0.contains("\"commandId\":\"c1\"") }.count, 1,
                       "exactly one result per command")
        socket.deliver(text: torchCommand)   // the same id again: not run again
        try await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertEqual(held.received.count, 1)
        XCTAssertEqual(self.socket.sent.filter { $0.contains("\"commandId\":\"c1\"") }.count, 1)
    }

    /// A command held across a socket close is answered once, on the socket it
    /// was asked in, and its late completion sends nothing on the new socket.
    func testACommandHeldAcrossASocketCloseSendsNothingOnTheNewSocket() async throws {
        try await connect()
        let held = Held()
        session.debugUseDeviceHandlers([.torch: held])
        socket.deliver(text: torchCommand)
        try await waitUntil("handler ran") { held.received.count == 1 }
        let oldSocket = socket!
        session.stop()                         // the session ends: its answer goes out now
        let answered = oldSocket.sent.filter { $0.contains("\"commandId\":\"c1\"") }
        XCTAssertEqual(answered.count, 1, "answered exactly once, on the socket it was asked in")
        XCTAssertTrue(answered.first?.contains("action.cancelled") ?? false, "\(answered)")
        try await connect()                    // a new session on a new socket
        held.finish(.ok)                       // the late completion arrives now
        try await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertFalse(socket.sent.contains { $0.contains("\"commandId\":\"c1\"") },
                       "the closed session sent its result on the new socket")
    }

    /// Through an incident's start, `stop()` (which closes the socket) and a
    /// restart, every command gets exactly one result, on the socket it was
    /// asked in: one the incident refuses is answered `denied` / `crash.incident`
    /// at once, one it allows and that is still under way when hands-free ends
    /// is answered `failed` / `action.cancelled`, and neither late completion
    /// sends anything, on the old socket or the new one.
    func testEveryCommandGetsExactlyOneResultThroughIncidentStartStopAndRestart() async throws {
        try await connect()
        let music = Held()
        let torch = Held()
        session.debugUseDeviceHandlers([.music: music, .torch: torch])
        let first = socket!
        socket.deliver(text: try command("m1", "music.control", ["control": "play"]))
        socket.deliver(text: try command("t1", "torch.set", ["on": true]))
        try await waitUntil("both under way") { music.received.count == 1 && torch.received.count == 1 }

        session.crashController.arm()
        session.crashController.handleSimulate()               // an incident starts
        try await waitUntil("the refused command is answered") { self.results(first, "m1").count == 1 }
        XCTAssertTrue(results(first, "m1").first?.contains("crash.incident") ?? false, "\(results(first, "m1"))")
        XCTAssertTrue(results(first, "t1").isEmpty, "the torch is allowed: it carries on")

        session.stop()                                         // hands-free ends mid-incident
        XCTAssertEqual(results(first, "m1").count, 1)
        XCTAssertEqual(results(first, "t1").count, 1)
        XCTAssertTrue(results(first, "t1").first?.contains("action.cancelled") ?? false, "\(results(first, "t1"))")
        session.crashController.riderTapCancelled()

        try await connect()                                    // a restart, on a new socket
        music.finish(.ok)                                      // both late completions arrive now
        torch.finish(.ok)
        try await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertEqual(results(first, "m1").count + results(first, "t1").count, 2, "one result each, on the socket they were asked in")
        XCTAssertTrue(results(socket, "m1").isEmpty && results(socket, "t1").isEmpty, "nothing for them on the new socket")
    }

    /// A command id may be sent again once 512 other ids have
    /// followed it. The first command, still under way, then loses its place
    /// to the second, and the session's end cancels only the second. The
    /// first's late completion, in a later session, must leave alone the
    /// command of that id now under way: that one is still answered exactly
    /// once, and never with the other's result.
    func testTheLateCompletionOfAReplacedCommandLeavesTheCommandOfItsIdAlone() async throws {
        try await connect()
        let first = Held()
        session.debugUseDeviceHandlers([.torch: first])
        socket.deliver(text: torchCommand)                          // c1, held
        try await waitUntil("the first handler ran") { first.received.count == 1 }
        session.debugUseDeviceHandlers([.torch: AtOnce()])
        for index in 0..<512 {                                      // 512 other ids: c1 is forgotten
            socket.deliver(text: try command("fill-\(index)", "torch.set", ["on": true]))
        }
        try await waitUntil("they are all answered") {
            self.socket.sent.filter { $0.contains("\"commandId\":\"fill-") }.count == 512
        }
        let second = Held()
        session.debugUseDeviceHandlers([.torch: second])
        socket.deliver(text: torchCommand)                          // c1 again: it takes the first's place
        try await waitUntil("the second handler ran") { second.received.count == 1 }
        let old = socket!
        session.stop()                                              // the second is answered now; the first never was
        XCTAssertEqual(results(old, "c1").count, 1, "answered once, on the socket it was asked in")
        try await connect()                                         // a later session, and c1 once more
        let third = Held()
        session.debugUseDeviceHandlers([.torch: third])
        socket.deliver(text: torchCommand)
        try await waitUntil("the third handler ran") { third.received.count == 1 }
        first.finish(.ok)                                           // the first's late completion arrives now
        try await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertTrue(results(socket, "c1").isEmpty, "nothing comes of it on the new socket")
        session.stop()
        XCTAssertEqual(results(socket, "c1").count, 1, "the third is still answered exactly once")
        XCTAssertTrue(results(socket, "c1").first?.contains("action.cancelled") ?? false, "\(results(socket, "c1"))")
        second.finish(.ok)                                          // its cancelled task ends too
        third.finish(.ok)
        try await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertEqual(results(socket, "c1").count, 1, "and its late completion adds nothing")
    }

    private func command(_ id: String, _ action: String, _ args: [String: Any]) throws -> String {
        let event: [String: Any] = ["type": "device.command", "commandId": id, "action": action, "args": args, "tier": "low"]
        return String(decoding: try JSONSerialization.data(withJSONObject: event), as: UTF8.self)
    }

    private func results(_ socket: InMemoryRelaySocket?, _ id: String) -> [String] {
        (socket?.sent ?? []).filter { $0.contains("\"commandId\":\"\(id)\"") }
    }
}
