import Foundation

/// The relay's socket as the session uses it: the system's WebSocket task, or,
/// in a test, one in memory so that a whole relay session can be driven without
/// the network.
protocol RelaySocket: AnyObject {
    /// How the relay closed the link, for the close-code handling.
    var closeCode: URLSessionWebSocketTask.CloseCode { get }
    /// The upgrade's answer, when the relay refused the connection.
    var response: URLResponse? { get }
    func resume()
    func send(_ message: URLSessionWebSocketTask.Message, completionHandler: @escaping @Sendable (Error?) -> Void)
    func receive(completionHandler: @escaping @Sendable (Result<URLSessionWebSocketTask.Message, Error>) -> Void)
    func cancel(with closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?)
    func sendPing(pongReceiveHandler: @escaping @Sendable (Error?) -> Void)
}

extension URLSessionWebSocketTask: RelaySocket {}
