import CoreLocation
import SwiftUI
import XCTest
@testable import MaxHelmet

private final class StillMotion: MotionStreaming, @unchecked Sendable {
    var onSample: ((CrashSample) -> Void)?
    func start() {}
    func stop() {}
}

/// Sequences that broke crash delivery before, each pinned by name.
@MainActor
final class CrashDeliveryRegressionTests: XCTestCase {
    private var sent: [String] = []
    private var spoken: [String] = []
    private var notices: [String] = []
    private var noticeCleared = 0
    private var now: TimeInterval = 100
    private var socketReady = false
    private var posts: [(route: CrashRelayRoute, json: String, endpoint: CrashRelayEndpoint)] = []
    private var completions: [(CrashRelayOutcome) -> Void] = []
    private let relayA = CrashRelayEndpoint(relayURL: "wss://relay-a.example.com/agent", authToken: "tA")
    private let relayA2 = CrashRelayEndpoint(relayURL: "wss://relay-a.example.com/agent", authToken: "tA2")
    private lazy var current = relayA
    private let motion = StillMotion()
    private let lines = CrashController.Lines()

    private func make() -> CrashController {
        let controller = CrashController(
            motion: motion,
            locate: { $0(.init(latitude: 31.23, longitude: 121.47)) },
            speak: { [weak self] in self?.spoken.append($0) },
            interruptPlayback: {},
            siren: SirenPlayer(play: { _ in }, stop: {}, queued: { 2 }),
            send: { [weak self] in self?.sent.append($0) },
            socketReady: { [weak self] in self?.socketReady ?? false },
            endpoint: { [weak self] in self?.current ?? CrashRelayEndpoint(relayURL: "", authToken: "") },
            post: { [weak self] route, json, endpoint, completion in
                self?.posts.append((route, json, endpoint))
                self?.completions.append(completion)
            },
            settings: { CrashSettings(contactNumber: "+8613800000000", relayOptIn: true, logOnly: false) },
            now: { [weak self] in self?.now ?? 0 }
        )
        controller.onCancelUnconfirmed = { [weak self] in self?.notices.append($0) }
        controller.onCancelNoticeCleared = { [weak self] in self?.noticeCleared += 1 }
        return controller
    }

    private func escalate(_ c: CrashController) {
        c.arm(); c.handleSimulate()
        now += 15; c.handleTick()
        now += 30; c.handleTick()
    }

    private func ack(_ id: String) -> String { #"{"type":"crash.ack","incidentId":"\#(id)","status":"notified"}"# }

    // MARK: - an ack that wins after a refusal still owes the cancel

    func testASocketAckAfterARefusedPostStillOwesTheCancel() throws {
        socketReady = true
        let c = make()
        escalate(c)
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        now += 1; c.handleTick()
        now += 2; c.handleTick()
        XCTAssertEqual(posts.map(\.route), [.alert])
        completions[0](.unauthorised)
        XCTAssertEqual(spoken.last, lines.signedOut)
        c.handleAck(incidentId: id, status: .notified, detail: nil)
        XCTAssertEqual(spoken.last, lines.ackNotified, "the ack wins")
        spoken = []
        c.riderTapCancelled()
        XCTAssertEqual(c.pendingCancelCountForTesting, 1, "the contact was notified: a cancel is owed")
        XCTAssertEqual(spoken, [lines.cancelUnconfirmed], "and the rider is told it cannot go yet")
        XCTAssertEqual(notices, [lines.cancelUnconfirmed])
        XCTAssertFalse(sent.contains { $0.contains("crash.cancel") }, "nothing goes with the refused pair")
    }

    func testAPostAnsweredAfterA1008StillOwesTheCancel() throws {
        let c = make()
        escalate(c)
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        c.credentialsRefused(relayA)
        XCTAssertEqual(spoken.last, lines.signedOut)
        completions[0](.acknowledged(ack(id)))
        XCTAssertEqual(spoken.last, lines.ackNotified, "the ack wins")
        c.riderTapCancelled()
        XCTAssertEqual(c.pendingCancelCountForTesting, 1)
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel], "a 2xx with that pair accepted it again")
        completions[1](.accepted)
        XCTAssertEqual(c.pendingCancelCountForTesting, 0)
        XCTAssertTrue(notices.isEmpty)
    }

    // MARK: - a cancel queued before the alert's answer

    func testAnAckThatLandsAfterTheCancelMakesTheCancelOwed() throws {
        let c = make()
        escalate(c)
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        c.riderTapCancelled()
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel])
        completions[0](.acknowledged(ack(id)))
        spoken = []
        completions[1](.unauthorised)
        XCTAssertEqual(c.pendingCancelCountForTesting, 1)
        XCTAssertEqual(spoken, [lines.cancelUnconfirmed])
    }

    func testARefusalWhileTheAlertPostIsOutKeepsTheCancelForItsLateAck() throws {
        let c = make()
        escalate(c)
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        c.riderTapCancelled()
        c.credentialsRefused(relayA)
        completions[0](.acknowledged(ack(id)))
        XCTAssertEqual(c.pendingCancelCountForTesting, 1, "the alert was taken after all")
        XCTAssertFalse(spoken.contains(lines.ackNotified), "a cancelled incident's ack is not said")
    }

    /// An ack that arrives after the untaken alert's cancel was dropped brings it back.
    func testALateAckRevivesACancelDroppedForAnUntakenAlert() throws {
        let c = make()
        escalate(c)
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        completions[0](.retryLater)
        c.riderTapCancelled()
        completions[1](.unauthorised)
        XCTAssertEqual(c.pendingCancelCountForTesting, 0, "dropped: the relay never took the alert")
        c.handleAck(incidentId: id, status: .notified, detail: nil)   // a socket ack after all
        XCTAssertEqual(c.pendingCancelCountForTesting, 1)
        XCTAssertEqual(notices, [lines.cancelUnconfirmed])
    }

    // MARK: - told only when it did not land

    func testARefusalWhileTheCancelPostIsOutSaysNothingIfThatPostLands() throws {
        let c = make()
        escalate(c)
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        completions[0](.acknowledged(ack(id)))
        c.riderTapCancelled()
        spoken = []
        c.credentialsRefused(relayA)
        XCTAssertTrue(spoken.isEmpty, "its POST is out and may be taken")
        completions[1](.accepted)
        XCTAssertTrue(spoken.isEmpty)
        XCTAssertTrue(notices.isEmpty)
        XCTAssertEqual(c.pendingCancelCountForTesting, 0)
    }

    func testARefusalWhileTheCancelPostIsOutIsToldWhenThatPostFails() throws {
        let c = make()
        escalate(c)
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        completions[0](.acknowledged(ack(id)))
        c.riderTapCancelled()
        spoken = []
        c.credentialsRefused(relayA)
        completions[1](.retryLater)
        XCTAssertEqual(spoken, [lines.cancelUnconfirmed])
    }

    // MARK: - a credential the relay accepted before the refusal

    func testAnOwedCancelGoesWithACredentialTheRelayAcceptedBeforeItsOwnWasRefused() throws {
        let c = make()
        escalate(c)
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        completions[0](.acknowledged(ack(id)))
        c.riderTapCancelled()
        c.credentialAccepted(relayA2)   // the rider signed in again there
        completions[1](.unauthorised)   // then tA is refused
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel, .cancel])
        XCTAssertEqual(posts.last?.endpoint, relayA2)
        XCTAssertTrue(notices.isEmpty, "it is on its way: nothing to tell yet")
        completions[2](.accepted)
        XCTAssertEqual(c.pendingCancelCountForTesting, 0)
    }

    // MARK: - the notice clears when the cancel lands

    func testTheNoticeClearsWhenTheOwedCancelLandsWithANewCredential() throws {
        let c = make()
        escalate(c)
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        completions[0](.acknowledged(ack(id)))
        c.credentialsRefused(relayA)
        c.riderTapCancelled()
        XCTAssertEqual(notices, [lines.cancelUnconfirmed])
        c.credentialAccepted(relayA2)
        completions[1](.accepted)
        XCTAssertEqual(noticeCleared, 1)
    }

    func testACancelGivenUpForATakenAlertTellsTheRider() throws {
        let c = make()
        escalate(c)
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        completions[0](.acknowledged(ack(id)))
        c.riderTapCancelled()
        completions[1](.retryLater)
        spoken = []
        var answered = 2
        for _ in 0..<40 {
            now += 30
            c.handleTick()
            while answered < completions.count {
                completions[answered](.retryLater)
                answered += 1
            }
        }
        XCTAssertEqual(c.pendingCancelCountForTesting, 0, "given up")
        XCTAssertEqual(spoken, [lines.cancelUnconfirmed], "the rider is told, once")
    }

    func testACancelTheRelayCannotReadForATakenAlertTellsTheRider() throws {
        let c = make()
        escalate(c)
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        completions[0](.acknowledged(ack(id)))
        c.riderTapCancelled()
        spoken = []
        completions[1](.refused)
        XCTAssertEqual(spoken, [lines.cancelUnconfirmed])
    }

    // MARK: - found by the interleaving test

    /// A cancel the relay could not read (400), then the alert's late answer:
    /// the contact was told of a crash, so the rider is told it may not know.
    func testARejectedCancelThenTheAlertsLateAnswerTellsTheRider() throws {
        let c = make()
        escalate(c)
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        c.riderTapCancelled()
        completions[1](.refused)
        XCTAssertTrue(notices.isEmpty, "nobody was known to be told")
        completions[0](.acknowledged(ack(id)))
        XCTAssertEqual(notices, [lines.cancelUnconfirmed])
    }

    /// A cancel given up while its POST is out, then the alert's answer: the
    /// rider is told only if that POST does not land.
    func testAGivenUpCancelWithItsPostOutWaitsForThatPost() throws {
        for lands in [true, false] {
            notices = []
            posts = []
            completions = []
            let c = make()
            escalate(c)
            let id = try XCTUnwrap(c.activeIncidentIdForTesting)
            c.riderTapCancelled()
            now += 600
            c.handleTick()
            completions[0](.acknowledged(ack(id)))
            XCTAssertTrue(notices.isEmpty, "its POST is still out")
            completions[1](lands ? .accepted : .retryLater)
            XCTAssertEqual(notices, lands ? [] : [lines.cancelUnconfirmed])
        }
    }

    /// The alert answered 400, the rider called it off (nothing owed), then a
    /// socket ack: the relay took it after all, so the cancel goes.
    func testAnAckAfterARejectedAlertsCancelMakesTheCancelGo() throws {
        let c = make()
        escalate(c)
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        completions[0](.refused)
        c.riderTapCancelled()
        XCTAssertEqual(posts.map(\.route), [.alert])
        c.handleAck(incidentId: id, status: .failed, detail: nil)
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel])
        XCTAssertEqual(c.pendingCancelCountForTesting, 1)
    }

    /// The alert answered 400 and then acked on the socket: its cancel is owed.
    func testARejectedAlertAckedOnTheSocketOwesItsCancel() throws {
        let c = make()
        escalate(c)
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        completions[0](.refused)
        c.handleAck(incidentId: id, status: .failed, detail: nil)
        c.riderTapCancelled()
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel])
    }

    /// A refused pair at the moment of escalation: the rider hears at once
    /// that nobody can be told, not once the location has answered.
    func testEscalatingWithARefusedPairSaysSoAtOnce() throws {
        let c = CrashController(
            motion: motion, locate: { _ in }, speak: { [weak self] in self?.spoken.append($0) },
            interruptPlayback: {}, siren: SirenPlayer(play: { _ in }, stop: {}, queued: { 2 }),
            send: { _ in }, socketReady: { false }, endpoint: { [weak self] in self?.relayA ?? CrashRelayEndpoint(relayURL: "", authToken: "") },
            settings: { CrashSettings(contactNumber: nil, relayOptIn: false, logOnly: false) },
            now: { [weak self] in self?.now ?? 0 }
        )
        c.arm()
        c.handleSimulate()
        c.credentialsRefused(relayA)   // a 1008 during the check-in
        now += 15; c.handleTick()
        now += 30; c.handleTick()
        XCTAssertEqual(spoken.last, lines.signedOut, "the location has not answered")
    }

    /// Many incidents cancelled close together, every POST answered "try
    /// later": never more than 30 crash POSTs in a minute, and a new alert
    /// still goes.
    func testNoMoreThanThirtyCrashPostsInAnyMinute() throws {
        var postTimes: [TimeInterval] = []
        var tuning = CrashTuning.standard
        tuning.checkInWindowS = 1
        tuning.alarmWindowS = 1
        let c = CrashController(
            motion: motion, locate: { $0(nil) }, speak: { _ in }, interruptPlayback: {},
            siren: SirenPlayer(play: { _ in }, stop: {}, queued: { 2 }),
            send: { _ in }, socketReady: { false }, endpoint: { [weak self] in self?.relayA ?? CrashRelayEndpoint(relayURL: "", authToken: "") },
            post: { [weak self] route, json, _, completion in
                postTimes.append(self?.now ?? 0)
                self?.posts.append((route, json, CrashRelayEndpoint(relayURL: "", authToken: "")))
                completion(.retryLater)
            },
            settings: { CrashSettings(contactNumber: "+8613800000000", relayOptIn: true, logOnly: false) },
            now: { [weak self] in self?.now ?? 0 },
            tuning: tuning
        )
        c.arm()
        for _ in 0..<60 {
            c.handleSimulate()
            for _ in 0..<3 { now += 1; c.handleTick() }
            c.riderTapCancelled()
        }
        for _ in 0..<120 { now += 1; c.handleTick() }
        let alertsBefore = posts.filter { $0.route == .alert }.count
        c.handleSimulate()
        for _ in 0..<3 { now += 1; c.handleTick() }
        XCTAssertGreaterThan(posts.filter { $0.route == .alert }.count, alertsBefore, "the new alert goes")
        for (index, time) in postTimes.enumerated() {
            let inMinute = postTimes[index...].prefix { $0 - time < 60 }.count
            XCTAssertLessThanOrEqual(inMinute, 30, "from \(time)")
            if inMinute > 30 { break }
        }
        c.riderTapCancelled()
        c.disarm()
    }

    /// An alert built but held by the per-minute limit, and called off before
    /// it ever went, owes no cancel: the relay has nothing to call off.
    func testAnAlertHeldByThePerMinuteLimitAndCalledOffOwesNoCancel() throws {
        var tuning = CrashTuning.standard
        tuning.checkInWindowS = 0
        tuning.alarmWindowS = 0
        let c = CrashController(
            motion: motion, locate: { $0(nil) }, speak: { _ in }, interruptPlayback: {},
            siren: SirenPlayer(play: { _ in }, stop: {}, queued: { 2 }),
            send: { _ in }, socketReady: { false }, endpoint: { [weak self] in self?.relayA ?? CrashRelayEndpoint(relayURL: "", authToken: "") },
            post: { [weak self] route, json, _, completion in
                self?.posts.append((route, json, CrashRelayEndpoint(relayURL: "", authToken: "")))
                // Alerts are not taken; a cancel is answered 400 at once, so
                // none is left waiting for a slot.
                completion(route == .cancel ? .refused : .retryLater)
            },
            settings: { CrashSettings(contactNumber: "+8613800000000", relayOptIn: true, logOnly: false) },
            now: { [weak self] in self?.now ?? 0 },
            tuning: tuning
        )
        c.arm()
        // Incidents in one instant, each an alert and its cancel: the minute's
        // 30 POSTs spent (cancels may take 24 of them, alerts the rest).
        for _ in 0..<18 {
            c.handleSimulate()
            c.handleTick(); c.handleTick()
            c.riderTapCancelled()
        }
        XCTAssertEqual(posts.count, 30)
        c.handleSimulate()
        c.handleTick(); c.handleTick()
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        XCTAssertFalse(posts.contains { $0.json.contains(id) }, "no slot: the alert waits")
        c.riderTapCancelled()
        for _ in 0..<120 { now += 1; c.handleTick() }
        XCTAssertFalse(posts.contains { $0.route == .cancel && $0.json.contains(id) })
        c.disarm()
    }

    // MARK: - restored coverage

    /// A cancel refused for an alert the relay never took is dropped, and not
    /// tried again for ever.
    func testARefusedCancelForAnUntakenAlertIsDroppedAndNotRetried() throws {
        let c = make()
        escalate(c)
        completions[0](.retryLater)
        c.riderTapCancelled()
        completions[1](.unauthorised)
        XCTAssertEqual(c.pendingCancelCountForTesting, 0)
        c.credentialAccepted(relayA)   // even when the pair is accepted again
        for _ in 0..<30 {
            now += 30
            c.handleTick()
        }
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel])
        XCTAssertTrue(spoken.filter { $0 == lines.cancelUnconfirmed }.isEmpty, "nobody was notified")
        c.disarm()
        XCTAssertFalse(c.tickingForTesting)
    }

    /// An incident cancelled after its alert reached the POST stage, with the
    /// socket up, never sends that alert again by any path.
    func testACancelledIncidentWhoseAlertWasPostedNeverResendsIt() throws {
        socketReady = true
        let c = make()
        escalate(c)
        now += 1; c.handleTick()
        now += 2; c.handleTick()
        XCTAssertEqual(posts.map(\.route), [.alert], "POSTed from the third attempt")
        c.riderTapCancelled()
        let alertsBefore = sent.filter { $0.contains("crash.alert") }.count
        for _ in 0..<20 {
            now += 30
            c.handleTick()
            c.socketBecameReady()
            c.credentialAccepted(relayA)
        }
        completions[0](.retryLater)
        c.socketBecameReady()
        XCTAssertEqual(sent.filter { $0.contains("crash.alert") }.count, alertsBefore, "not on the socket")
        XCTAssertEqual(posts.filter { $0.route == .alert }.count, 1, "not by POST")
    }
}

private final class HeldSearch: NavigationRouteSearching, @unchecked Sendable {
    var waiter: CheckedContinuation<NavigationRoute?, Never>?
    func route(to query: String, from origin: CLLocationCoordinate2D) async -> NavigationRoute? {
        await withCheckedContinuation { waiter = $0 }
    }
    func release() {
        let destination = CLLocationCoordinate2D(latitude: 39.918, longitude: 116.40)
        let origin = CLLocationCoordinate2D(latitude: 39.90, longitude: 116.40)
        waiter?.resume(returning: NavigationRoute(
            destinationName: "外滩", destinationCoordinate: destination, polyline: [origin, destination],
            steps: [ManeuverStep(instruction: "到达终点", coordinate: destination, alongRouteMeters: 2000)],
            totalDistanceMeters: 2000, totalEtaSeconds: 400
        ))
        waiter = nil
    }
    func reroute(to destination: CLLocationCoordinate2D, from origin: CLLocationCoordinate2D) async -> NavigationRoute? { nil }
    func failPending() {}
}

@MainActor
private final class FixStream: LocationStreaming {
    var onUpdate: ((CLLocationCoordinate2D) -> Void)?
    var onFailure: ((String) -> Void)?
    func authorization() -> LocationAuthorization { .authorized }
    func requestAccess() async -> Bool { true }
    func start() { onUpdate?(CLLocationCoordinate2D(latitude: 39.90, longitude: 116.40)) }
    func stop() {}
}

/// The same, where the session's wiring is part of the sequence.
@MainActor
final class SessionCrashRegressionTests: XCTestCase {
    private var relay: LoopbackRelay!
    private var session: AgentSession!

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

    private func json(_ object: [String: Any]) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: object), as: UTF8.self)
    }

    private func escalatedAndAcked() async throws {
        try await startedSession()
        let crash = session.crashController
        crash.handleSimulate()
        session.debugAdvanceCrashClock(by: 15); crash.handleTick()
        session.debugAdvanceCrashClock(by: 30); crash.handleTick()
        try await waitUntil("alert") { !self.relay.events(ofType: "crash.alert").isEmpty }
        let id = try XCTUnwrap(relay.events(ofType: "crash.alert").first?["incidentId"] as? String)
        relay.current?.send(text: #"{"type":"crash.ack","incidentId":"\#(id)","status":"notified"}"#)
        // Said at once, or queued behind the check-in line still being said.
        try await waitUntil("acked") {
            ["speak:", "queue:"].contains { self.session.debugSpeechLog.last == $0 + CrashController.Lines().ackNotified }
        }
    }

    // MARK: - D7: the assistant is not heard during an incident

    func testTheRelaysHearingStatusDoesNotCutTheCheckInLine() async throws {
        try await startedSession()
        session.debugSynthesizerSpeaking = true
        session.crashController.handleSimulate()
        session.debugSpeechLog = []
        relay.current?.send(text: try json(["type": "status", "state": "hearing", "detail": "豆包检测到骑手语音"]))
        try await waitUntil("hearing handled") { self.session.state.statusText == "豆包检测到骑手语音" }
        XCTAssertFalse(session.debugSpeechLog.contains("stop"), "\(session.debugSpeechLog)")
    }

    func testTheAssistantsSpokenReplyDoesNotReplaceTheCheckInLine() async throws {
        try await startedSession()
        session.debugSynthesizerSpeaking = true
        session.crashController.handleSimulate()
        session.debugSpeechLog = []
        relay.current?.send(text: try json([
            "type": "transcript", "turnId": "11111111-1111-4111-8111-000000000009",
            "deliveryId": "22222222-2222-4222-8222-000000000009",
            "speaker": "agent", "text": "我在呢，有什么可以帮你？", "final": true, "useBrowserSpeech": true,
        ]))
        try await waitUntil("agent transcript") { self.session.state.transcript.contains { $0.text == "我在呢，有什么可以帮你？" } }
        XCTAssertTrue(session.debugSpeechLog.isEmpty, "\(session.debugSpeechLog)")
    }

    func testTheAssistantsAudioIsNotPlayedDuringAnIncident() async throws {
        try await startedSession()
        let pcm = Data(count: 4_800)
        let before = session.syntheticAudioQAPlayback.scheduledBytes
        session.crashController.handleSimulate()
        relay.current?.send(binary: pcm)
        relay.current?.send(text: try json(["type": "status", "state": "ready", "detail": "marker"]))
        try await waitUntil("after the audio") { self.session.state.statusText == "marker" }
        XCTAssertEqual(session.syntheticAudioQAPlayback.scheduledBytes, before, "not played over the check-in")
        session.crashController.riderTapCancelled()
        relay.current?.send(binary: pcm)
        try await waitUntil("played once the incident is over") { self.session.syntheticAudioQAPlayback.scheduledBytes > before }
    }

    func testEndingHandsFreeDuringTheCheckInDoesNotCutItsLine() async throws {
        try await startedSession()
        session.debugSynthesizerSpeaking = true
        session.crashController.handleSimulate()
        session.debugSpeechLog = []
        session.stop()
        XCTAssertFalse(session.debugSpeechLog.contains("stop"), "\(session.debugSpeechLog)")
    }

    /// A refused crash POST after a 1008 for the same pair, both held back
    /// for the incident, does not take back the 1008's restart.
    func testACrashPostRefusalAfterA1008DuringTheIncidentKeepsTheRestart() async throws {
        try await startedSession()
        session.crashController.handleSimulate()
        session.debugEndHandsFree(for: .credentialsRejected)
        session.crashController.onCredentialsRefused?()
        XCTAssertFalse(session.state.authRequired, "held back for the incident")
        session.crashController.riderTapCancelled()
        XCTAssertTrue(session.state.authRequired)
        XCTAssertTrue(session.state.authRequiredRestartsHandsFree)
    }

    // MARK: - D5: a route search under way at the check-in

    func testARouteStillSearchingAtTheCheckInNeverShowsLater() async throws {
        let search = HeldSearch()
        var guidance: GuidanceState?
        let navigation = NavigationController(
            search: search, stream: FixStream(), onGuidance: { guidance = $0 },
            speak: { _ in }, interruptPlayback: {}, now: { 0 }, requiresDestinationConfirmation: true
        )
        session.debugUseNavigation(navigation)
        session.debugUseDeviceHandlers([.navigation: navigation])
        try await startedSession()
        relay.current?.send(text: try json(["type": "device.command", "commandId": "n1", "action": "navigation.start",
                                            "args": ["query": "外滩"], "tier": "low"]))
        try await waitUntil("searching") { search.waiter != nil }
        guidance = nil
        session.crashController.handleSimulate()
        try await waitUntil("answered") { self.relay.deviceResults().contains { $0["commandId"] as? String == "n1" } }
        search.release()
        try await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertFalse(navigation.awaitingConfirmationForTesting, "no confirmation card")
        XCTAssertNil(guidance, "no guidance")
        XCTAssertEqual(relay.deviceResults().filter { $0["commandId"] as? String == "n1" }.count, 1)
        XCTAssertTrue(relay.events(ofType: "nav.prompt").isEmpty, "no prompt to the relay")
    }

    // MARK: - the owed cancel's notice

    func testTheUnconfirmedLineStaysOnTheMainScreen() async throws {
        try await escalatedAndAcked()
        session.crashController.riderTapCancelled()
        relay.current?.close(code: 1008, reason: "signed out")
        try await waitUntil("ended") { !self.session.state.handsFree }
        try await waitUntil("told") { self.session.state.crashCancelNotice != nil }
        XCTAssertTrue(session.debugSpeechLog.contains("speak:" + CrashController.Lines().cancelUnconfirmed))
        try await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertEqual(session.state.crashCancelNotice, CrashController.Lines().cancelUnconfirmed,
                       "not overwritten by the close's status")
        session.dismissCrashCancelNotice()
        XCTAssertNil(session.state.crashCancelNotice)
    }

    func testTheUnconfirmedLineIsNotCutByTheCancelThatCausedIt() async throws {
        try await escalatedAndAcked()
        session.debugSynthesizerSpeaking = true   // the ack line is still being said
        session.crashController.credentialsRefused(session.debugCrashEndpoint)
        session.debugSpeechLog = []
        relay.current?.send(text: #"{"type":"transcript","turnId":"11111111-1111-4111-8111-000000000077","deliveryId":"22222222-2222-4222-8222-000000000077","speaker":"rider","text":"我没事","final":true}"#)
        try await waitUntil("cancelled") { self.session.state.crashPhase == .hidden }
        XCTAssertEqual(session.debugSpeechLog.last, "speak:" + CrashController.Lines().cancelUnconfirmed, "\(session.debugSpeechLog)")
    }

    /// The notice is on the main screen with hands-free off and no connection.
    func testTheNoticeIsShownWithHandsFreeOffAndNoConnection() async throws {
        let crash = session.crashController
        crash.arm()
        crash.handleSimulate()
        session.debugAdvanceCrashClock(by: 15); crash.handleTick()
        session.debugAdvanceCrashClock(by: 30); crash.handleTick()
        let id = try XCTUnwrap(crash.activeIncidentIdForTesting)
        try await waitUntil(timeout: 10, "the alert is built") { crash.pendingAlertJsonForTesting != nil }
        crash.handleAck(incidentId: id, status: .notified, detail: nil)
        crash.credentialsRefused(session.debugCrashEndpoint)
        crash.riderTapCancelled()
        try await waitUntil("told") { self.session.state.crashCancelNotice != nil }
        XCTAssertFalse(session.state.handsFree)

        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        defer { window.isHidden = true }
        let host = UIHostingController(rootView: AgentScreen(viewModel: MainViewModel(), session: session))
        window.rootViewController = host
        window.makeKeyAndVisible()
        let deadline = Date().addingTimeInterval(3)
        var found = false
        while !found, Date() < deadline {
            host.view.layoutIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
            found = Self.element(labelled: CrashController.Lines().cancelUnconfirmed, in: host.view) != nil
        }
        XCTAssertTrue(found, "the notice is on the main screen")
    }

    private static func element(labelled label: String, in root: NSObject) -> NSObject? {
        AccessibilityTree.enable()
        if root.accessibilityLabel == label { return root }
        if let elements = root.accessibilityElements as? [NSObject] {
            for element in elements { if let found = self.element(labelled: label, in: element) { return found } }
        }
        let count = root.accessibilityElementCount()
        if count != NSNotFound, count > 0 {
            for index in 0..<count {
                if let child = root.accessibilityElement(at: index) as? NSObject,
                   let found = element(labelled: label, in: child) { return found }
            }
        }
        if let view = root as? UIView {
            for subview in view.subviews { if let found = element(labelled: label, in: subview) { return found } }
        }
        return nil
    }
}
