import XCTest
@testable import MaxHelmet

/// The crash path as a live session drives it: the rider's transcripts, the
/// relay accepting or refusing the credential, and what the rider hears.
@MainActor
final class SessionCrashDeliveryTests: XCTestCase {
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
        // The synthetic session takes no motion; the crash path is armed as a rider's is.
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
            self.session.state.transcript.contains { $0.text == text }
        }
    }

    /// The recogniser's partials grow word by word: the check-in line heard
    /// back starts as a bare "我没事". Only a final transcript answers.
    func testAPartialTranscriptNeverCancelsTheCheckIn() async throws {
        try await startedSession()
        session.crashController.handleSimulate()
        guard case .checkIn = session.state.crashPhase else { return XCTFail("the check-in started") }

        try await riderSays("我没事", final: false, turn: 1)
        try await riderSays("我没事或点一下屏幕", final: true, turn: 1)
        guard case .checkIn = session.state.crashPhase else {
            return XCTFail("the line heard back, partial then final, does not cancel")
        }

        try await riderSays("我没事", final: true, turn: 2)
        try await waitUntil("the rider's own answer cancels") { self.session.state.crashPhase == .hidden }
    }

    /// The crash screen's "sign-in refused, call for help" line comes after
    /// hands-free is stopped, so the stop does not cut it.
    func testTheSignedOutLineIsSpokenAfterTheSessionStops() async throws {
        try await startedSession()
        let crash = session.crashController
        crash.handleSimulate()
        session.debugAdvanceCrashClock(by: 15)
        crash.handleTick()
        session.debugAdvanceCrashClock(by: 30)
        crash.handleTick()
        guard case .escalated = session.state.crashPhase else { return XCTFail("the incident escalated") }
        session.debugSpeechLog = []

        session.debugEndHandsFree(for: .credentialsRejected)

        let line = CrashController.Lines().signedOut
        let said = session.debugSpeechLog.filter { $0 == "speak:" + line || $0 == "queue:" + line }
        XCTAssertEqual(said.count, 1, "\(session.debugSpeechLog)")
        XCTAssertFalse(session.debugSpeechLog.contains("stop"), "the stop must not cut the line: \(session.debugSpeechLog)")
    }

    /// A credential refused earlier is accepted again when a session starts on it.
    func testASessionStartingOnARefusedCredentialClearsTheRefusal() async throws {
        session.start(url: relay.agentURL.absoluteString, allowSelfSignedTls: false)
        try await waitUntil("session.start") { self.relay.sessionStarts().count == 1 }
        session.crashController.credentialsRefused(session.debugCrashEndpoint)
        XCTAssertTrue(session.debugCrashRefusesCurrentCredential)

        relay.current?.send(text: LoopbackRelay.sessionStarted())
        try await waitUntil("ready") { self.session.state.connection == .ready }
        XCTAssertFalse(session.debugCrashRefusesCurrentCredential, "the relay just took it")
    }

    /// Device commands from the relay during a check-in, through the session's
    /// own router wiring: what would cover the crash screen is refused, a call
    /// goes through.
    func testDuringACheckInTheGalleryIsRefusedAndACallGoesThrough() async throws {
        final class Opener: URLOpening, @unchecked Sendable {
            var opened: [URL] = []
            func open(_ url: URL) async -> Bool { opened.append(url); return true }
        }
        final class Gallery: DeviceActionHandler, @unchecked Sendable {
            var received: [DeviceAction] = []
            func perform(_ action: DeviceAction) async -> DeviceActionResult { received.append(action); return .ok }
        }
        let opener = Opener()
        let gallery = Gallery()
        session.debugUseDeviceHandlers([
            .camera: gallery,
            .call: CallDialer(opener: opener, region: { "CN" }, incidentShowing: { [flag = session.incidentShowing] in flag.value }),
        ])
        try await startedSession()
        session.crashController.handleSimulate()
        guard case .checkIn = session.state.crashPhase else { return XCTFail("the check-in started") }
        let galleryToken = session.state.galleryRequestToken

        relay.current?.send(text: #"{"type":"device.command","commandId":"g1","action":"gallery.open","args":{},"tier":"low"}"#)
        try await waitUntil("gallery.open answered") { self.relay.deviceResults().count == 1 }
        let refused = try XCTUnwrap(relay.deviceResults().first)
        XCTAssertEqual(refused["commandId"] as? String, "g1")
        XCTAssertEqual(refused["status"] as? String, "denied")
        XCTAssertEqual(refused["reason"] as? String, "crash.incident")
        XCTAssertEqual(gallery.received, [], "the gallery handler never ran")
        XCTAssertEqual(session.state.galleryRequestToken, galleryToken, "nothing asked the screen to open the gallery")
        XCTAssertTrue(PresentationGate.shared.isClosed, "and nothing can be presented")

        relay.current?.send(text: #"{"type":"device.command","commandId":"d1","action":"call.dial","args":{"number":"120"},"tier":"high"}"#)
        try await waitUntil("call.dial answered") { self.relay.deviceResults().count == 2 }
        let dialled = try XCTUnwrap(relay.deviceResults().last)
        XCTAssertEqual(dialled["commandId"] as? String, "d1")
        XCTAssertEqual(dialled["status"] as? String, "ok")
        XCTAssertEqual(opener.opened, [URL(string: "tel://120")!])
    }
}
