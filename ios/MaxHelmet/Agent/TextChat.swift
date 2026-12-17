import Foundation

// Text chat: typing to Max with no microphone, no audio session and no spoken
// reply. The pure parts live here (what the composer does, what a typed message
// is waiting for); AgentSession runs the socket (see its "text chat" section).

/// What the Chat card's composer does right now.
enum ComposerMode: Equatable {
    /// A voice session is running and its backend takes typed turns: the turn goes into that session.
    case voiceSession
    /// No voice session: the message goes over a text chat, connected on the first send.
    case textChat
    /// Shown, but cannot be used.
    case disabled(ComposerDisabledReason)

    var isEnabled: Bool {
        if case .disabled = self { return false }
        return true
    }
}

enum ComposerDisabledReason: Equatable {
    /// Hands-free is running on a backend that takes no typed turns.
    case endHandsFree
    /// The relay does not offer text chats (`/health` has no `textChat`).
    case noTextChat

    var textKey: String {
        switch self {
        case .endHandsFree: return "chat.disabled.endHandsFree"
        case .noTextChat: return "chat.disabled.noTextChat"
        }
    }
}

/// The composer's state from what the app knows. Opening Chat connects nothing:
/// with no voice session it only needs the relay to say it takes text chats.
func composerMode(handsFree: Bool, connection: ConnectionState, capabilities: ProviderCapabilities, relayHasTextChat: Bool) -> ComposerMode {
    if handsFree {
        // Until the session has started its capabilities are not known: nothing can be typed into it yet.
        return connection == .ready && capabilities.textInput ? .voiceSession : .disabled(.endHandsFree)
    }
    return relayHasTextChat ? .textChat : .disabled(.noTextChat)
}

/// Where a message the rider typed in a text chat stands until the relay echoes it back
/// (the echo is the rider's own transcript turn, which replaces this entry).
struct TextOutboxItem: Identifiable, Equatable {
    enum Status: Equatable {
        /// Waiting for the socket to be ready.
        case queued
        /// Written to the socket; the relay has not echoed it yet.
        case sent
        /// It did not go, or its answer was lost: the rider may tap to try again.
        case failed
    }

    let id: UUID
    let text: String
    var status: Status
    /// The relay echoed this turn (it is in the transcript) but the answer never finished.
    var echoed = false
}

/// A typed turn that was refused before it went anywhere.
enum TextChatRejection: Error, Equatable {
    case empty, tooLong
    /// The bike is known to be moving.
    case moving
    /// A crash check-in or alarm is on.
    case incident
    /// A voice session is running: type into it instead.
    case handsFree
    /// The relay address is not usable.
    case badRelay
}

/// A turn is trimmed and must fit the relay's limit (UTF-16 units, like `text.input`).
func validateTextChatMessage(_ raw: String, speedKmh: Double?, incident: Bool) -> Result<String, TextChatRejection> {
    let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return .failure(.empty) }
    guard text.utf16.count <= textInputMaxUTF16Units else { return .failure(.tooLong) }
    guard !incident else { return .failure(.incident) }
    guard !typedInputLockedForSpeed(speedKmh) else { return .failure(.moving) }
    return .success(text)
}

/// The `text.input` event for an already validated message.
func buildTextInputEvent(_ text: String) -> String {
    let payload: [String: Any] = ["type": ClientEventTypes.textInput, "text": text]
    guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return "{}" }
    return String(data: data, encoding: .utf8) ?? "{}"
}
