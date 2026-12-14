import CoreLocation
import MediaPlayer
import XCTest
@testable import MaxHelmet

/// A device handler that holds its command until the test lets it finish.
private final class HeldHandler: DeviceActionHandler, @unchecked Sendable {
    var received: [DeviceAction] = []
    private var waiter: CheckedContinuation<DeviceActionResult, Never>?
    var holding: Bool { waiter != nil }
    func perform(_ action: DeviceAction) async -> DeviceActionResult {
        received.append(action)
        return await withCheckedContinuation { waiter = $0 }
    }
    func finish(_ result: DeviceActionResult = .ok) {
        waiter?.resume(returning: result)
        waiter = nil
    }
}

@MainActor
private final class Driver: MusicPlaybackDriving {
    var title: String? = "Song"
    var artist: String? = "Artist"
    var hasItem = true
    var itemIdentity: String? = "one"
    var isPlaying = false
    var notificationObject: AnyObject { self }
    var plays = 0
    var pauses = 0
    var starts = true
    var pending: (@Sendable (Error?) -> Void)?
    func beginObserving() {}
    func endObserving() {}
    func setQueue(_ collection: MPMediaItemCollection) { isPlaying = false }
    func prepare(_ completion: @escaping @Sendable (Error?) -> Void) { pending = completion }
    func play() { plays += 1; isPlaying = starts }
    func pause() { pauses += 1; isPlaying = false }
    func next() {}
    func previous() {}
}

@MainActor
private final class Stream: LocationStreaming {
    var onUpdate: ((CLLocationCoordinate2D) -> Void)?
    var onFailure: ((String) -> Void)?
    var started = false
    func authorization() -> LocationAuthorization { .authorized }
    func requestAccess() async -> Bool { true }
    func start() {
        started = true
        onUpdate?(CLLocationCoordinate2D(latitude: 39.90, longitude: 116.40))
    }
    func stop() { started = false }
}

private final class Search: NavigationRouteSearching, @unchecked Sendable {
    func route(to query: String, from origin: CLLocationCoordinate2D) async -> NavigationRoute? {
        let destination = CLLocationCoordinate2D(latitude: 39.918, longitude: 116.40)
        return NavigationRoute(
            destinationName: query, destinationCoordinate: destination,
            polyline: [origin, destination],
            steps: [ManeuverStep(instruction: "到达终点", coordinate: destination, alongRouteMeters: 2000)],
            totalDistanceMeters: 2000, totalEtaSeconds: 400
        )
    }
    func reroute(to destination: CLLocationCoordinate2D, from origin: CLLocationCoordinate2D) async -> NavigationRoute? { nil }
    func failPending() {}
}

/// What a crash check-in's start does to what is already under way, and how
/// rider speech meets the crash lines, in a live session.
@MainActor
final class SessionIncidentStartTests: XCTestCase {
    private var relay: LoopbackRelay!
    private var session: AgentSession!

    override func setUp() async throws {
        relay = try LoopbackRelay()
        try await relay.start()
        session = AgentSession()
        try session.prepareSyntheticAudioQA()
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

    private func riderSays(_ text: String, final: Bool, turn: Int) async throws {
        let event: [String: Any] = [
            "type": "transcript",
            "turnId": String(format: "11111111-1111-4111-8111-%012d", turn),
            "deliveryId": String(format: "22222222-2222-4222-8222-%012d", turn),
            "speaker": "rider", "text": text, "final": final,
        ]
        let json = String(decoding: try JSONSerialization.data(withJSONObject: event), as: UTF8.self)
        relay.current?.send(text: json)
        try await waitUntil("the transcript \(text)") {
            self.session.state.transcript.contains { $0.text == text && $0.final == final }
        }
    }

    private func command(_ id: String, _ action: String, _ args: [String: Any] = [:], tier: String = "low") throws -> String {
        let event: [String: Any] = ["type": "device.command", "commandId": id, "action": action, "args": args, "tier": tier]
        return String(decoding: try JSONSerialization.data(withJSONObject: event), as: UTF8.self)
    }

    private func results(for id: String) -> [[String: Any]] {
        relay.deviceResults().filter { $0["commandId"] as? String == id }
    }

    // MARK: - D6

    /// The check-in line is spoken by the synthesizer, which echo cancellation
    /// does not see: the recogniser hears it back. Its echo must not cut it.
    func testTheCheckInLineIsNotCutByItsOwnEchoButIsByACancel() async throws {
        try await startedSession()
        session.debugSynthesizerSpeaking = true
        session.crashController.handleSimulate()
        XCTAssertEqual(session.debugSpeechLog.last, "speak:" + CrashController.Lines().checkIn)
        session.debugSpeechLog = []
        let cutsBefore = session.debugReplyAudioCuts

        relay.current?.send(text: #"{"type":"status","state":"hearing","detail":""}"#)
        try await riderSays("我没事", final: false, turn: 1)
        try await riderSays("检测到疑似摔车。你还好吗", final: true, turn: 1)
        XCTAssertFalse(session.debugSpeechLog.contains("stop"), "\(session.debugSpeechLog)")
        XCTAssertEqual(session.debugReplyAudioCuts, cutsBefore + 1, "the agent's reply audio is still cut")
        guard case .checkIn = session.state.crashPhase else { return XCTFail("still asking") }

        try await riderSays("我没事", final: true, turn: 2)
        try await waitUntil("cancelled") { self.session.state.crashPhase == .hidden }
        XCTAssertEqual(session.debugSpeechLog.last, "stop", "a cancel ends the line")
    }

    func testOutsideACrashLineRiderSpeechStillSilencesTheAgent() async throws {
        try await startedSession()
        session.debugSynthesizerSpeaking = true
        session.debugSpeechLog = []
        relay.current?.send(text: #"{"type":"status","state":"hearing","detail":""}"#)
        try await riderSays("你好", final: false, turn: 1)
        XCTAssertEqual(session.debugSpeechLog, ["stop"])
    }

    // MARK: - D5

    func testACommandUnderWayThatTheIncidentRefusesIsAbandonedAndAnsweredCrashIncident() async throws {
        let music = HeldHandler()
        let torch = HeldHandler()
        session.debugUseDeviceHandlers([.music: music, .torch: torch])
        try await startedSession()
        relay.current?.send(text: try command("m1", "music.control", ["control": "play"]))
        relay.current?.send(text: try command("t1", "torch.set", ["on": true]))
        try await waitUntil("both under way") { music.holding && torch.holding }

        session.crashController.handleSimulate()
        try await waitUntil("music answered") { !self.results(for: "m1").isEmpty }
        XCTAssertEqual(results(for: "m1").first?["status"] as? String, "denied")
        XCTAssertEqual(results(for: "m1").first?["reason"] as? String, "crash.incident")
        XCTAssertTrue(results(for: "t1").isEmpty, "the torch is allowed: it carries on")

        music.finish(.ok)
        torch.finish(.ok)
        try await waitUntil("torch answered") { !self.results(for: "t1").isEmpty }
        XCTAssertEqual(results(for: "t1").first?["status"] as? String, "ok")
        XCTAssertEqual(results(for: "m1").count, 1, "the abandoned command's late completion sends nothing")
    }

    /// Play admitted just before a check-in, still preparing: it never starts.
    func testMusicStillPreparingWhenACheckInStartsNeverPlays() async throws {
        let driver = Driver()
        let model = MusicPlaybackModel(prefersQQMusic: false, player: driver, requestAuthorization: { .authorized })
        session.music = model
        let selection = Task { await model.select(MPMediaItemCollection(items: [MPMediaItem()])) }
        while driver.pending == nil { await Task.yield() }
        try await startedSession()

        session.crashController.handleSimulate()
        driver.pending?(nil)   // the preparation answers late
        _ = await selection.value
        XCTAssertEqual(driver.plays, 0, "nothing starts during the check-in")
        XCTAssertFalse(model.isPlaying)
    }

    func testMusicPlayingWhenACheckInStartsIsPausedAndNotResumedAfterwards() async throws {
        let driver = Driver()
        let model = MusicPlaybackModel(prefersQQMusic: false, player: driver, requestAuthorization: { .authorized })
        session.music = model
        _ = await model.perform(.play)
        XCTAssertTrue(model.isPlaying)
        try await startedSession()

        session.crashController.handleSimulate()
        XCTAssertFalse(driver.isPlaying, "paused at the check-in")
        XCTAssertGreaterThanOrEqual(driver.pauses, 1)
        let plays = driver.plays

        session.crashController.riderTapCancelled()
        XCTAssertEqual(session.state.crashPhase, .hidden)
        try await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertEqual(driver.plays, plays, "the app does not resume it")
        XCTAssertFalse(driver.isPlaying)
    }

    /// Hands-free ends during an incident with a command still being carried
    /// out: it is answered once, `failed` / `action.cancelled`, and its late
    /// completion sends nothing.
    func testACommandUnderWayWhenHandsFreeEndsDuringAnIncidentIsAnsweredOnce() async throws {
        let torch = HeldHandler()
        session.debugUseDeviceHandlers([.torch: torch])
        try await startedSession()
        relay.current?.send(text: try command("t9", "torch.set", ["on": true]))
        try await waitUntil("under way") { torch.holding }
        session.crashController.handleSimulate()
        session.stop()
        try await waitUntil("answered") { !self.results(for: "t9").isEmpty }
        torch.finish(.ok)
        try await Task.sleep(nanoseconds: 200_000_000)
        XCTAssertEqual(results(for: "t9").count, 1)
        XCTAssertEqual(results(for: "t9").first?["status"] as? String, "failed")
        XCTAssertEqual(results(for: "t9").first?["reason"] as? String, "action.cancelled")
        session.crashController.riderTapCancelled()
    }

    func testARouteWaitingForConfirmationIsNotConfirmedByAnythingSaidDuringTheCheckIn() async throws {
        var guidance: GuidanceState?
        let navigation = NavigationController(
            search: Search(), stream: Stream(),
            onGuidance: { guidance = $0 },
            speak: { _ in }, interruptPlayback: {}, now: { 0 },
            requiresDestinationConfirmation: true
        )
        session.debugUseNavigation(navigation)
        session.debugUseDeviceHandlers([.navigation: navigation])
        try await startedSession()

        relay.current?.send(text: try command("n1", "navigation.start", ["query": "外滩"]))
        try await waitUntil("waiting for the rider's yes") { navigation.awaitingConfirmationForTesting }

        session.crashController.handleSimulate()
        XCTAssertFalse(navigation.awaitingConfirmationForTesting, "resolved as not confirmed")
        try await waitUntil("answered") { !self.results(for: "n1").isEmpty }
        XCTAssertEqual(results(for: "n1").first?["reason"] as? String, "crash.incident")

        // A route asked for some other way during the check-in: "ok" does not confirm it.
        let held = Task { await navigation.perform(.navigationStart(query: "人民广场")) }
        try await waitUntil("waiting again") { navigation.awaitingConfirmationForTesting }
        try await riderSays("好的", final: true, turn: 1)
        try await riderSays("ok", final: true, turn: 2)
        try await Task.sleep(nanoseconds: 200_000_000)
        XCTAssertTrue(navigation.awaitingConfirmationForTesting, "nothing said during the incident confirms a route")
        XCTAssertNotNil(guidance?.confirmationID)
        if case .checkIn = session.state.crashPhase {} else { XCTFail("and \"ok\" alone does not cancel the crash") }
        navigation.declinePendingConfirmation()
        _ = await held.value
    }

    // MARK: - D3, D4

    func testARefusedCrashPostAsksForASignInThatDoesNotRestartHandsFree() {
        let session = AgentSession()
        session.crashController.onCredentialsRefused?()
        XCTAssertTrue(session.state.authRequired)
        XCTAssertFalse(session.state.authRequiredRestartsHandsFree)
    }

    func testARefusalThatEndedHandsFreeAsksForASignInThatRestartsIt() {
        let session = AgentSession()
        session.debugEndHandsFree(for: .credentialsRejected)
        XCTAssertTrue(session.state.authRequired)
        XCTAssertTrue(session.state.authRequiredRestartsHandsFree)
    }

    func testAHeldBackSignInIsDroppedWhenTheRelayAcceptsTheCredentialAgain() async throws {
        try await startedSession()
        let crash = session.crashController
        crash.handleSimulate()
        crash.onCredentialsRefused?()   // a refused crash POST, held back for the incident
        XCTAssertFalse(session.state.authRequired)

        relay.current?.send(text: LoopbackRelay.sessionStarted())   // the relay accepts it again
        try await Task.sleep(nanoseconds: 200_000_000)
        crash.riderTapCancelled()
        XCTAssertEqual(session.state.crashPhase, .hidden)
        XCTAssertFalse(session.state.authRequired, "the session is valid: no sign-in is asked for")
    }

    func testAHeldBackSignInIsStillAskedForWhenNothingAcceptedTheCredential() async throws {
        try await startedSession()
        let crash = session.crashController
        crash.handleSimulate()
        crash.onCredentialsRefused?()
        crash.riderTapCancelled()
        XCTAssertTrue(session.state.authRequired)
        XCTAssertFalse(session.state.authRequiredRestartsHandsFree)
    }
}
