import Foundation

/// What Max remembers about the signed-in user, as GET /auth/memory sends it.
struct UserMemory: Equatable {
    enum Kind: String, CaseIterable {
        case name, place, person, preference, fact
    }

    struct Item: Equatable, Identifiable {
        let id: String
        let kind: Kind
        let label: String?
        let value: String
        let said: String
        let at: Double
        /// True when the model picked it out after a conversation, not a clear statement.
        let learned: Bool
    }

    var enabled: Bool
    var turnCount: Int
    var factCount: Int
    var items: [Item]

    /// Decodes the response body. An older server sends no `items`: the list
    /// is then empty. Items of a kind this build does not know are listed as
    /// facts, and an item without an id or a value is dropped.
    static func decode(_ data: Data) -> UserMemory? {
        guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              object["ok"] as? Bool == true,
              let memory = object["memory"] as? [String: Any]
        else { return nil }
        let rows = memory["items"] as? [[String: Any]] ?? []
        let items: [Item] = rows.compactMap { row in
            guard let id = row["id"] as? String, !id.isEmpty,
                  let value = row["value"] as? String, !value.isEmpty
            else { return nil }
            let label = (row["label"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            return Item(
                id: id,
                kind: Kind(rawValue: row["kind"] as? String ?? "") ?? .fact,
                label: label,
                value: value,
                said: row["said"] as? String ?? "",
                at: (row["at"] as? NSNumber)?.doubleValue ?? 0,
                learned: row["source"] as? String == "learned"
            )
        }
        return UserMemory(
            enabled: memory["enabled"] as? Bool ?? true,
            turnCount: (memory["turnCount"] as? NSNumber)?.intValue ?? 0,
            factCount: (memory["factCount"] as? NSNumber)?.intValue ?? 0,
            items: items
        )
    }

    // Groups, in the order the screen shows them.
    var name: [Item] { items.filter { $0.kind == .name } }
    var homeAndWork: [Item] { items.filter { $0.kind == .place && Self.isHomeOrWork($0.label) } }
    var otherPlaces: [Item] { items.filter { $0.kind == .place && !Self.isHomeOrWork($0.label) } }
    var places: [Item] { homeAndWork + otherPlaces }
    var people: [Item] { items.filter { $0.kind == .person } }
    var preferences: [Item] { items.filter { $0.kind == .preference } }
    var other: [Item] { items.filter { $0.kind == .fact } }

    /// Home first, then work, as the user thinks of them.
    private static func isHomeOrWork(_ label: String?) -> Bool {
        ["home", "work"].contains(label?.lowercased() ?? "")
    }
}

/// The memory routes of the relay.
protocol UserMemoryServing {
    func fetch() async -> Result<UserMemory, UserMemoryFailure>
    func remove(id: String) async -> Result<Void, UserMemoryFailure>
    func removeAll() async -> Result<Void, UserMemoryFailure>
}

enum UserMemoryFailure: Error, Equatable {
    /// The relay could not be reached.
    case unreachable
    /// The session is not accepted any more.
    case signedOut
    case failed
}

/// The relay's memory routes over the app's auth client.
struct RelayUserMemory: UserMemoryServing {
    let relayURL: String
    let token: String
    let allowSelfSigned: Bool
    var client = AuthClient()

    func fetch() async -> Result<UserMemory, UserMemoryFailure> {
        let (status, data) = await send("GET", "auth/memory")
        if let failure = Self.failure(status) { return .failure(failure) }
        guard let data, let memory = UserMemory.decode(data) else { return .failure(.failed) }
        return .success(memory)
    }

    func remove(id: String) async -> Result<Void, UserMemoryFailure> {
        let allowed = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))
        guard let encoded = id.addingPercentEncoding(withAllowedCharacters: allowed) else { return .failure(.failed) }
        return await done(await send("DELETE", "auth/memory/items/\(encoded)"))
    }

    func removeAll() async -> Result<Void, UserMemoryFailure> {
        await done(await send("DELETE", "auth/memory"))
    }

    private func done(_ reply: (Int?, Data?)) async -> Result<Void, UserMemoryFailure> {
        if let failure = Self.failure(reply.0) { return .failure(failure) }
        let object = reply.1.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]
        return object?["ok"] as? Bool == true ? .success(()) : .failure(.failed)
    }

    static func failure(_ status: Int?) -> UserMemoryFailure? {
        guard let status else { return .unreachable }
        if status == 401 { return .signedOut }
        return (200..<300).contains(status) ? nil : .failed
    }

    private func send(_ method: String, _ path: String) async -> (Int?, Data?) {
        await withCheckedContinuation { continuation in
            client.authorized(
                method: method, path: path, relayURL: relayURL, token: token,
                allowSelfSignedTls: allowSelfSigned
            ) { continuation.resume(returning: ($0, $1)) }
        }
    }
}
