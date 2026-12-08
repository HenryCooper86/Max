import Foundation

/// The login session as the Keychain keeps it: the token and the relay that
/// issued it, in one record, so one write changes both and nothing can pair a
/// token with a relay that did not issue it.
///
/// Earlier builds kept the token alone in the Keychain, at first with no relay
/// at all and later with the relay in UserDefaults. Such a session is read
/// once and written back as a record; anything that does not add up (a record
/// without a token or a relay, a relay that is not a relay address) is signed
/// out. A record a newer build wrote is left alone.
enum StoredSession {
    struct Session: Equatable {
        let token: String
        let relay: String

        static let signedOut = Session(token: "", relay: "")
    }

    private static let version = 1

    /// The Keychain value for `token` from `relay`; empty when signed out.
    static func record(token: String, relay: String) -> String {
        guard !token.isEmpty else { return "" }
        let object: [String: Any] = ["v": version, "token": token, "relay": relay]
        guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return "" }
        return String(decoding: data, as: UTF8.self)
    }

    /// The token in a Keychain value, record or not. For tests and logs.
    static func token(in stored: String) -> String {
        parseRecord(stored)?.token ?? stored
    }

    /// What a stored value comes to, and whether it should be written back
    /// (an earlier form, made a record or signed out once, at migration).
    /// - Parameters:
    ///   - stored: the Keychain value.
    ///   - defaultsRelay: the relay an earlier build kept in UserDefaults, if any.
    ///   - appRelay: the relay address the app has now, which an earlier build
    ///     that kept no relay at all used for the session.
    ///
    /// A record a newer build wrote (a higher `v`) is not this build's to
    /// read: the session is signed out here and the record left alone, so the
    /// newer build still has it. A session whose relay is not a relay address
    /// (none, or one no request can be made to) is signed out, never kept.
    static func restore(stored: String, defaultsRelay: String?, appRelay: String) -> (session: Session, migrated: Bool) {
        guard !stored.isEmpty else { return (.signedOut, false) }
        if looksLikeRecord(stored) {
            if let written = recordVersion(stored), written > version { return (.signedOut, false) }
            guard let session = parseRecord(stored),
                  !session.token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  isRelay(session.relay)
            else { return (.signedOut, true) }
            return (session, false)
        }
        // A bare token: the form before the record. Decided once, here.
        let relay = (defaultsRelay ?? appRelay).trimmingCharacters(in: .whitespacesAndNewlines)
        guard isRelay(relay) else { return (.signedOut, true) }
        return (Session(token: stored, relay: relay), true)
    }

    private static func isRelay(_ relay: String) -> Bool {
        AuthClient.relayOrigin(relay) != nil
    }

    private static func recordVersion(_ stored: String) -> Int? {
        ((try? JSONSerialization.jsonObject(with: Data(stored.utf8))) as? [String: Any])?["v"] as? Int
    }

    private static func looksLikeRecord(_ stored: String) -> Bool {
        stored.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("{")
    }

    private static func parseRecord(_ stored: String) -> Session? {
        guard looksLikeRecord(stored),
              let object = (try? JSONSerialization.jsonObject(with: Data(stored.utf8))) as? [String: Any],
              object["v"] as? Int == version,
              let token = object["token"] as? String,
              let relay = object["relay"] as? String
        else { return nil }
        return Session(token: token, relay: relay)
    }
}
