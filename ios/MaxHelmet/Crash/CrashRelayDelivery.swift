import Foundation

/// The relay's HTTP crash endpoints (docs/protocol.md, Wearable extensions): the
/// way a crash.alert, and a crash.cancel that follows it, still reach the relay
/// when no voice session is started — the rider stopped hands-free, or the relay
/// closed the session (4001 idle, 4003 minutes used up).
enum CrashRelayRoute: Equatable {
    case alert
    case cancel

    var path: String {
        switch self {
        case .alert: return "crash/alert"
        case .cancel: return "crash/cancel"
        }
    }
}

/// What a POST to a crash endpoint came to.
enum CrashRelayOutcome: Equatable {
    /// 200: the relay's crash.ack, as the socket would have sent it.
    case acknowledged(String)
    /// 204: a cancel was taken.
    case accepted
    /// 400: the body is not a valid event. Sending it again cannot help.
    case refused
    /// 401/403: the credential was refused. Sending it again with the same one cannot help.
    case unauthorised
    /// 429, 5xx, no answer, or an answer this build does not understand: try again later.
    case retryLater
}

extension CrashRelayOutcome {
    /// The relay read the request with its credential (an answer or a 204).
    var isTaken: Bool {
        switch self {
        case .acknowledged, .accepted: return true
        case .refused, .unauthorised, .retryLater: return false
        }
    }
}

/// A relay and the credential presented to it. An alert, and the cancel that
/// follows it, keep the one they were first sent with. Two are the same when
/// they reach the same server (scheme, host and port) with the same credential.
struct CrashRelayEndpoint: Hashable {
    /// As the rider typed it; the request is built from it.
    let relayURL: String
    let authToken: String
    private let origin: String
    private let credential: String

    init(relayURL: String, authToken: String) {
        self.relayURL = relayURL
        self.authToken = authToken
        origin = AuthClient.relayOrigin(relayURL) ?? relayURL.trimmingCharacters(in: .whitespacesAndNewlines)
        credential = RelayCredential.split(relayURL: relayURL, appToken: authToken)?.token ?? ""
    }

    /// Whether `other` reaches the same server, whatever its credential.
    func sameRelay(as other: CrashRelayEndpoint) -> Bool {
        origin == other.origin
    }
    /// Whether the relay was given a credential at all. Without one there is
    /// no sign-in to ask the rider to renew, so a refusal means the relay takes
    /// no alerts from anyone unauthenticated.
    var hasCredential: Bool { !credential.isEmpty }

    static func == (a: CrashRelayEndpoint, b: CrashRelayEndpoint) -> Bool {
        a.origin == b.origin && a.credential == b.credential
    }

    func hash(into hasher: inout Hasher) {
        hasher.combine(origin)
        hasher.combine(credential)
    }
}

/// Posts `json` to a crash endpoint of `endpoint`'s relay with its credential;
/// the completion runs on the main thread.
typealias CrashRelayPost = (
    _ route: CrashRelayRoute, _ json: String, _ endpoint: CrashRelayEndpoint,
    _ completion: @escaping (CrashRelayOutcome) -> Void
) -> Void

enum CrashRelayHTTP {
    /// The POST for `route` on the relay's http(s) origin (derived from the
    /// socket URL as for /auth and /health), carrying the same credential the
    /// app presents on /agent. Nil when the relay URL is unusable.
    static func request(route: CrashRelayRoute, json: String, relayURL: String, authToken: String) -> URLRequest? {
        guard let base = AuthClient.authBaseURL(fromRelay: relayURL),
              let (_, token) = RelayCredential.split(relayURL: relayURL, appToken: authToken) else { return nil }
        var request = URLRequest(url: base.appendingPathComponent(route.path))
        request.httpMethod = "POST"
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        RelayCredential.authorize(&request, token: token)
        request.httpBody = Data(json.utf8)
        return request
    }

    /// Reads the relay's answer. A transport error comes through as a nil status.
    static func outcome(status: Int?, body: Data?) -> CrashRelayOutcome {
        guard let status else { return .retryLater }
        switch status {
        case 200:
            guard let body, let text = String(data: body, encoding: .utf8),
                  case .crashAck = parseAgentEvent(text) else { return .retryLater }
            return .acknowledged(text)
        case 204: return .accepted
        case 400: return .refused
        case 401, 403: return .unauthorised
        default: return .retryLater
        }
    }

    /// Sends the request on `session` (the voice session's, so the self-signed
    /// TLS setting applies here as it does to the socket).
    static func post(_ request: URLRequest, on session: URLSession, completion: @escaping (CrashRelayOutcome) -> Void) {
        session.dataTask(with: request) { data, response, error in
            let status = error == nil ? (response as? HTTPURLResponse)?.statusCode : nil
            let result = outcome(status: status, body: data)
            DispatchQueue.main.async { completion(result) }
        }.resume()
    }
}
