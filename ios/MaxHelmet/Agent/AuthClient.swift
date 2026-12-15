import Foundation

/// Talks to the relay's /auth endpoints so riders sign in with username and
/// password instead of pasting a session token. The auth base URL is derived
/// from the relay WebSocket URL (ws→http, wss→https, path dropped), and the
/// self-signed trust toggle applies here exactly as it does to the socket.
/// The iOS counterpart of android/.../agent/AuthClient.kt.
final class AuthClient: NSObject {

    struct User {
        let id: String
        let username: String
        let displayName: String
        let role: String
    }

    struct Login {
        let token: String
        let user: User
    }

    struct Failure: Error {
        let message: String
    }

    private var allowSelfSigned = false
    private var sessionStorage: URLSession?
    private var session: URLSession {
        if let sessionStorage { return sessionStorage }
        let created = URLSession(configuration: .default, delegate: self, delegateQueue: nil)
        sessionStorage = created
        return created
    }

    deinit {
        // Never initialize a delegate-retaining URLSession during deinit: its
        // asynchronous invalidation would receive a pointer to a dead delegate.
        sessionStorage?.finishTasksAndInvalidate()
    }

    /// ws://host:8787/agent → http://host:8787 ; wss://host/agent → https://host
    static func authBaseURL(fromRelay relayURL: String) -> URL? {
        guard var components = URLComponents(string: relayURL.trimmingCharacters(in: .whitespacesAndNewlines)),
              components.host != nil else { return nil }
        switch components.scheme?.lowercased() {
        case "ws", "http": components.scheme = "http"
        case "wss", "https": components.scheme = "https"
        default: return nil
        }
        components.path = ""
        components.query = nil
        components.fragment = nil
        return components.url
    }

    /// The server a relay address reaches: scheme (ws and http alike), host
    /// and port, with a default port the same as leaving it out. Nil for an
    /// address that is not a relay's.
    static func relayOrigin(_ relayURL: String) -> String? {
        guard let base = authBaseURL(fromRelay: relayURL),
              let components = URLComponents(url: base, resolvingAgainstBaseURL: false),
              let scheme = components.scheme, let host = components.host?.lowercased(), !host.isEmpty
        else { return nil }
        let defaultPort = scheme == "https" ? 443 : 80
        return "\(scheme)://\(host):\(components.port ?? defaultPort)"
    }

    /// Whether two relay addresses reach the same server; never for an invalid one.
    static func sameRelay(_ a: String, _ b: String) -> Bool {
        guard let origin = relayOrigin(a) else { return false }
        return origin == relayOrigin(b)
    }

    /// POST /auth/login. The completion always runs on the main thread.
    func login(
        relayURL: String,
        username: String,
        password: String,
        allowSelfSignedTls: Bool,
        completion: @escaping (Result<Login, Failure>) -> Void
    ) {
        guard let base = Self.authBaseURL(fromRelay: relayURL) else {
            completion(.failure(Failure(message: L("auth.badURL"))))
            return
        }
        allowSelfSigned = allowSelfSignedTls

        var request = URLRequest(url: base.appendingPathComponent("auth/login"))
        request.httpMethod = "POST"
        request.timeoutInterval = 12
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        // The relay words its errors in the app's language, not the phone's.
        request.setValue(
            VisorTheme.shared.language == .en ? "en-US" : "zh-CN",
            forHTTPHeaderField: "Accept-Language"
        )
        request.httpBody = try? JSONSerialization.data(withJSONObject: [
            "username": username,
            "password": password
        ])

        session.dataTask(with: request) { data, _, error in
            let result = Self.parseLogin(data: data, transportError: error)
            DispatchQueue.main.async { completion(result) }
        }.resume()
    }

    /// POST /auth/logout — best-effort; the caller drops the token regardless.
    /// `completion` (main thread) says whether the relay was reached: it
    /// answered, other than with a server error. A session that is already
    /// gone there (401) counts as ended.
    func logout(relayURL: String, token: String, allowSelfSignedTls: Bool, completion: ((Bool) -> Void)? = nil) {
        guard !token.isEmpty, let base = Self.authBaseURL(fromRelay: relayURL) else {
            // Nothing to end there: no token, or no relay to reach.
            if let completion { DispatchQueue.main.async { completion(true) } }
            return
        }
        allowSelfSigned = allowSelfSignedTls

        var request = URLRequest(url: base.appendingPathComponent("auth/logout"))
        request.httpMethod = "POST"
        request.timeoutInterval = 12
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["token": token])
        session.dataTask(with: request) { _, response, _ in
            let status = (response as? HTTPURLResponse)?.statusCode
            guard let completion else { return }
            DispatchQueue.main.async { completion(Self.logoutReached(status: status)) }
        }.resume()
    }

    /// One signed-in request to the relay's /auth routes (the memory screen).
    /// `completion` (main thread) gets the HTTP status (nil when the relay was
    /// not reached) and the body.
    func authorized(
        method: String,
        path: String,
        relayURL: String,
        token: String,
        allowSelfSignedTls: Bool,
        completion: @escaping (Int?, Data?) -> Void
    ) {
        guard !token.isEmpty, let base = Self.authBaseURL(fromRelay: relayURL) else {
            DispatchQueue.main.async { completion(nil, nil) }
            return
        }
        allowSelfSigned = allowSelfSignedTls
        var url = base
        for part in path.split(separator: "/") { url.appendPathComponent(String(part)) }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = 12
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue(
            VisorTheme.shared.language == .en ? "en-US" : "zh-CN",
            forHTTPHeaderField: "Accept-Language"
        )
        session.dataTask(with: request) { data, response, _ in
            let status = (response as? HTTPURLResponse)?.statusCode
            DispatchQueue.main.async { completion(status, data) }
        }.resume()
    }

    /// Whether a logout reached its relay: any answer but a server error.
    static func logoutReached(status: Int?) -> Bool {
        guard let status else { return false }
        return status < 500
    }

    private static func parseLogin(data: Data?, transportError: Error?) -> Result<Login, Failure> {
        let object = data.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]
        if let object,
           object["ok"] as? Bool == true,
           let token = object["token"] as? String, !token.isEmpty,
           let userObject = object["user"] as? [String: Any],
           let id = userObject["id"] as? String, !id.isEmpty,
           let username = userObject["username"] as? String, !username.isEmpty {
            let displayName = (userObject["displayName"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? username
            let role = userObject["role"] as? String ?? "tester"
            return .success(Login(token: token, user: User(id: id, username: username, displayName: displayName, role: role)))
        }
        // The relay reports failures as {ok:false, error:"…"} (e.g. wrong
        // password, rate limited) — show its message verbatim.
        if let message = object?["error"] as? String, !message.isEmpty {
            return .failure(Failure(message: message))
        }
        return .failure(Failure(message: transportError == nil ? L("auth.loginFailed") : L("auth.unreachable")))
    }
}

// Self-signed TLS opt-in, mirroring AgentSession's delegate: a test relay may
// use a self-signed certificate, gated behind the settings toggle.
extension AuthClient: URLSessionDelegate {
    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        #if DEBUG
        guard allowSelfSigned,
              challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust else {
            completionHandler(.performDefaultHandling, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
        #else
        completionHandler(.performDefaultHandling, nil)
        #endif
    }
}
