import CoreLocation
import XCTest
@testable import MaxHelmet

final class SessionLocationTests: XCTestCase {
    func testOldAndImpreciseCachedFixesCannotBecomeCurrentLocation() {
        let now = Date()
        func fix(age: Double, accuracy: Double) -> CLLocation {
            CLLocation(coordinate: .init(latitude: 31.23, longitude: 121.47), altitude: 0,
                horizontalAccuracy: accuracy, verticalAccuracy: 1, timestamp: now.addingTimeInterval(-age))
        }
        XCTAssertTrue(LocationProvider.isFresh(fix(age: 1, accuracy: 10), now: now))
        XCTAssertFalse(LocationProvider.isFresh(fix(age: 600, accuracy: 10), now: now))
        XCTAssertFalse(LocationProvider.isFresh(fix(age: 1, accuracy: 5000), now: now))
        XCTAssertFalse(LocationProvider.isFresh(fix(age: 1, accuracy: -1), now: now))
    }
}

/// The relay connection does not wait for GPS: a fix that comes after session.start goes out as soon as the
/// session has started.
@MainActor
final class LateLocationTests: XCTestCase {
    private var session: AgentSession!
    private var socket: RecordingRelaySocket!

    override func setUp() async throws {
        session = AgentSession()
        try session.prepareSyntheticAudioQA()
        socket = RecordingRelaySocket()
        session.debugUseSockets { [unowned self] _ in self.socket }
        session.start(url: "ws://127.0.0.1:9/agent", allowSelfSignedTls: false)
    }

    override func tearDown() async throws {
        session.stop()
        session.finishSyntheticAudioQA()
    }

    private var locationUpdates: [String] { socket.sent.filter { $0.contains("\"type\":\"location.update\"") } }
    private var sessionStart: String? { socket.sent.first { $0.contains("\"type\":\"session.start\"") } }

    func testAFixAfterSessionStartGoesToTheRelayOnceTheSessionHasStarted() async throws {
        session.debugSocketOpened(socket)
        XCTAssertFalse(try XCTUnwrap(sessionStart).contains("\"lat\""), "no fix yet: session.start goes without one")

        session.debugLocationFix(latitude: 31.23, longitude: 121.47)
        XCTAssertTrue(locationUpdates.isEmpty, "the relay takes positions once the session has started")

        socket.deliver(LoopbackRelay.sessionStarted())
        try await waitUntil("ready") { self.session.state.connection == .ready }
        XCTAssertEqual(locationUpdates.count, 1)
        XCTAssertTrue(locationUpdates[0].contains("31.23"))

        // After that, the usual pace: no second update within 10 s.
        session.debugLocationFix(latitude: 31.24, longitude: 121.47)
        XCTAssertEqual(locationUpdates.count, 1)
    }

    func testAFixAfterTheSessionStartedGoesOutAtOnce() async throws {
        session.debugSocketOpened(socket)
        socket.deliver(LoopbackRelay.sessionStarted())
        try await waitUntil("ready") { self.session.state.connection == .ready }
        XCTAssertTrue(locationUpdates.isEmpty)
        session.debugLocationFix(latitude: 31.23, longitude: 121.47)
        XCTAssertEqual(locationUpdates.count, 1)
    }

    func testAFixBeforeSessionStartTravelsInIt() async throws {
        session.debugLocationFix(latitude: 31.23, longitude: 121.47)
        session.debugSocketOpened(socket)
        XCTAssertTrue(try XCTUnwrap(sessionStart).contains("31.23"))
        socket.deliver(LoopbackRelay.sessionStarted())
        try await waitUntil("ready") { self.session.state.connection == .ready }
        XCTAssertTrue(locationUpdates.isEmpty, "the relay already has it")
    }
}

private final class RecordingRelaySocket: RelaySocket {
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
