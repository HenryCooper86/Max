import XCTest
@testable import MaxHelmet

/// A session that asked for WebRTC and could not have it goes on over the
/// WebSocket at once, without counting it as a dropped connection.
@MainActor
final class AgentSessionWebRTCTests: XCTestCase {
    private var session: AgentSession!

    override func setUp() async throws {
        session = AgentSession()
        try session.prepareSyntheticAudioQA()
    }

    override func tearDown() async throws {
        session.stop()
        session.finishSyntheticAudioQA()
    }

    func testAnUnavailableWebRTCSocketFallsBackToTheWebSocket() async throws {
        let fallback = FakeRelaySocket()
        var requests: [URLRequest] = []
        var webRTC: WebRTCRelaySocket?
        var statusOnFallback = ""
        var askedWebRTC: [Bool] = []
        session.debugUseSockets { [unowned self] request in
            requests.append(request)
            askedWebRTC.append(self.session.wantsWebRTC)
            if requests.count == 2 { statusOnFallback = self.session.state.statusText }
            if requests.count == 1 {
                // Nothing listens on port 9: the signalling request fails, as on a relay that cannot be reached.
                let socket = WebRTCRelaySocket(request: request, urlSession: URLSession(configuration: .ephemeral))
                webRTC = socket
                return socket
            }
            return fallback
        }
        session.start(url: "ws://127.0.0.1:9/agent", allowSelfSignedTls: false, preferWebRTC: true)

        try await waitUntil("the session to try again") { requests.count == 2 }
        XCTAssertEqual(webRTC?.unavailable, true)
        XCTAssertEqual(requests[1].url, requests[0].url)
        // At once, and not as a reconnect after a lost connection.
        XCTAssertEqual(statusOnFallback, L("conn.connecting"))
        session.debugSocketOpened(fallback)
        fallback.deliver(LoopbackRelay.sessionStarted())
        try await waitUntil("ready") { self.session.state.connection == .ready }
        XCTAssertFalse(session.state.overWebRTC)
        XCTAssertTrue(fallback.sent.contains { $0.contains("\"type\":\"session.start\"") })
        XCTAssertEqual(askedWebRTC, [true, false])

        // A reconnect soon after stays on the WebSocket; one a minute or more later tries WebRTC again.
        session.debugAdvanceWebRTCClock(by: WebRTCRelaySocket.retryAfter - 1)
        XCTAssertFalse(session.wantsWebRTC)
        session.debugAdvanceWebRTCClock(by: 1)
        XCTAssertTrue(session.wantsWebRTC)
    }

    func testARelayWithWebRTCOffIsNotAskedAgain() {
        session.debugUseSockets { _ in FakeRelaySocket() }
        session.start(url: "ws://127.0.0.1:9/agent", allowSelfSignedTls: false, preferWebRTC: true)
        XCTAssertTrue(session.wantsWebRTC)
        session.debugWebRTCUnavailable(relayHasItOff: true)
        session.debugAdvanceWebRTCClock(by: 10 * 60)
        XCTAssertFalse(session.wantsWebRTC)
        // Not by the next start on the same relay either.
        session.stop()
        session.start(url: "ws://127.0.0.1:9/agent", allowSelfSignedTls: false, preferWebRTC: true)
        XCTAssertFalse(session.wantsWebRTC)
        // Another relay is asked.
        session.stop()
        session.start(url: "ws://127.0.0.1:10/agent", allowSelfSignedTls: false, preferWebRTC: true)
        XCTAssertTrue(session.wantsWebRTC)
    }

    func testTappingAgainSoonAfterWebRTCTimedOutGoesStraightToTheWebSocket() {
        session.debugUseSockets { _ in FakeRelaySocket() }
        session.start(url: "ws://127.0.0.1:9/agent", allowSelfSignedTls: false, preferWebRTC: true)
        // The network let no UDP through: WebRTC gave up after its 8 s.
        session.debugWebRTCUnavailable(relayHasItOff: false)
        session.stop()
        session.start(url: "ws://127.0.0.1:9/agent", allowSelfSignedTls: false, preferWebRTC: true)
        XCTAssertFalse(session.wantsWebRTC, "a new start within a minute does not wait for WebRTC again")
        session.debugAdvanceWebRTCClock(by: WebRTCRelaySocket.retryAfter)
        XCTAssertTrue(session.wantsWebRTC, "a minute later it tries WebRTC again")
    }
}

private final class FakeRelaySocket: RelaySocket {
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

    func deliver(_ text: String) {
        let handler = onReceive
        onReceive = nil
        handler?(.success(.string(text)))
    }
}
