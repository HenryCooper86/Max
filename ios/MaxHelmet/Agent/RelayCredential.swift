import Foundation

/// How the app presents its relay credential: in an `Authorization: Bearer`
/// header, never in the URL, where proxies and server logs record it
/// (docs/protocol.md, Authentication). Used by every socket and HTTP request the
/// app opens to the relay.
enum RelayCredential {
    /// Splits a relay URL as the rider typed it into the URL to open, with every
    /// `token` query item taken out, and the credential to present: the app's own
    /// when it has one, otherwise a token the rider pasted into the URL, otherwise
    /// none. Nil when the URL cannot be parsed.
    static func split(relayURL: String, appToken: String) -> (components: URLComponents, token: String?)? {
        guard var components = URLComponents(string: relayURL.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            return nil
        }
        let items = components.queryItems ?? []
        let pasted = items.first { $0.name == "token" && !($0.value ?? "").isEmpty }?.value
        let kept = items.filter { $0.name != "token" }
        components.queryItems = kept.isEmpty ? nil : kept
        let own = appToken.trimmingCharacters(in: .whitespacesAndNewlines)
        return (components, own.isEmpty ? pasted : own)
    }

    /// Adds the credential to `request`; a request without one carries no header.
    static func authorize(_ request: inout URLRequest, token: String?) {
        guard let token, !token.isEmpty else { return }
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
}
