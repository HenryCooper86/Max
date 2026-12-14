import XCTest
@testable import MaxHelmet

/// When the rider's words stop the reply, and what the relay is told about the
/// microphone, in a live session.
@MainActor
final class SessionAudioTests: XCTestCase {
    private var relay: LoopbackRelay!
    private var session: AgentSession!

    override func setUp() async throws {
        relay = try LoopbackRelay()
        try await relay.start()
        session = AgentSession()
        try session.prepareSyntheticAudioQA()
        session.start(url: relay.agentURL.absoluteString, allowSelfSignedTls: false)
        try await waitUntil("session.start") { self.relay.sessionStarts().count == 1 }
        relay.current?.send(text: LoopbackRelay.sessionStarted())
        try await waitUntil("ready") { self.session.state.connection == .ready }
    }

    override func tearDown() async throws {
        session.stop()
        session.finishSyntheticAudioQA()
        relay.stop()
    }

    private func riderSays(_ text: String, turn: Int) async throws {
        relay.current?.send(text: """
        {"type":"transcript","turnId":"turn-\(turn)","deliveryId":"delivery-\(turn)","speaker":"rider",\
        "text":"\(text)","final":true}
        """)
        try await waitUntil("the transcript \(text)") {
            self.session.state.transcript.contains { $0.text == text }
        }
    }

    private func microphoneEvents() -> [String] {
        relay.eventTypes().filter { $0.hasPrefix("audio.") }
    }

    func testWordsThatComeAfterTheAnswerBeganDoNotCutIt() async throws {
        let before = session.debugReplyAudioCuts
        relay.current?.send(text: #"{"type":"status","state":"hearing","detail":""}"#)
        try await waitUntil("the cut") { self.session.debugReplyAudioCuts == before + 1 }
        try await riderSays("前面怎么走", turn: 1)
        XCTAssertEqual(session.debugReplyAudioCuts, before + 1)
    }

    /// A question asked just before the mute is answered only if the relay is
    /// told that no more sound is coming.
    func testMutingTellsTheRelay() async throws {
        try await waitUntil("audio.start") { self.microphoneEvents() == ["audio.start"] }
        session.toggleMute()
        try await waitUntil("audio.stop") { self.microphoneEvents() == ["audio.start", "audio.stop"] }
        session.toggleMute()
        try await waitUntil("audio.start again") {
            self.microphoneEvents() == ["audio.start", "audio.stop", "audio.start"]
        }
    }

    /// The tap hands over about 100 ms at once.
    func testTheSendLimitHoldsSeveralBurstsOfTheMicrophone() {
        XCTAssertGreaterThanOrEqual(AgentSession.maxMicSendsInFlight, 25)
    }

    func testTheRelayIsToldWhatTheMicrophoneCleans() throws {
        func event(_ cleaned: Bool) throws -> [String: Any] {
            try XCTUnwrap(JSONSerialization.jsonObject(with: Data(audioStartEvent(cleaned: cleaned).utf8)) as? [String: Any])
        }
        XCTAssertEqual(try event(true)["audio"] as? [String: Bool], ["echoCancellation": true, "noiseSuppression": true])
        XCTAssertNil(try event(false)["audio"])
    }
}
