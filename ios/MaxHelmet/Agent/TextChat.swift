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
    /// The relay has not answered `/health` and nothing is remembered of it: whether it takes text chats is
    /// not known. The app keeps asking.
    case unreachable

    var textKey: String {
        switch self {
        case .endHandsFree: return "chat.disabled.endHandsFree"
        case .noTextChat: return "chat.disabled.noTextChat"
        case .unreachable: return "chat.disabled.unreachable"
        }
    }
}

/// The composer's state from what the app knows. Opening Chat connects nothing:
/// with no voice session it only needs the relay to say it takes text chats.
func composerMode(
    handsFree: Bool, connection: ConnectionState, capabilities: ProviderCapabilities,
    relayHasTextChat: Bool, relayUnreachable: Bool = false
) -> ComposerMode {
    if handsFree {
        // Until the session has started its capabilities are not known: nothing can be typed into it yet.
        return connection == .ready && capabilities.textInput ? .voiceSession : .disabled(.endHandsFree)
    }
    if relayHasTextChat { return .textChat }
    // A relay that could not be asked is not one that said no.
    return .disabled(relayUnreachable ? .unreachable : .noTextChat)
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

/// `reply.stop`: the relay cuts the reply in progress (or the tools it waits for), then sends the final
/// transcript of what showed and `status` `ready`. Sent only to a relay whose session has `replyStop`.
let replyStopEvent = #"{"type":"\#(ClientEventTypes.replyStop)"}"#

// MARK: - the Return key

/// What an edit of the composer's text does. A vertical text field takes the software keyboard's Return as a
/// typed "\n" and never calls `onSubmit`, so one newline typed on its own, with nothing else changed, sends:
/// `text` is the words without it. A newline that comes with other text (pasted), or one asked for with
/// Shift+Return on a hardware keyboard (`newlineAsked`), stays. An input method that confirms a candidate
/// with Return types the candidate, not "\n", so composing Chinese never sends.
struct ComposerEdit: Equatable {
    let send: Bool
    let text: String
}

func composerEdit(old: String, new: String, newlineAsked: Bool) -> ComposerEdit {
    let kept = ComposerEdit(send: false, text: new)
    guard !newlineAsked, new.count == old.count + 1 else { return kept }
    // The one character that is new: the first place the two differ.
    let same = zip(old, new).prefix { $0 == $1 }.count
    let index = new.index(new.startIndex, offsetBy: same)
    guard new[index].isNewline else { return kept }
    var without = new
    without.remove(at: index)
    return without == old ? ComposerEdit(send: true, text: old) : kept
}

// MARK: - day separators

/// Which day a chat message belongs to, as the separator above it names it.
enum ChatDay: Equatable {
    case today, yesterday
    /// Any other day (any moment of it).
    case date(Date)
}

/// The separator each message gets, in order (nil: none). A message gets one when its calendar day
/// differs from the previous message's; the first gets one only when it is not from today.
func chatDaySeparators(_ times: [Date], now: Date, calendar: Calendar) -> [ChatDay?] {
    func day(_ date: Date) -> ChatDay {
        if calendar.isDate(date, inSameDayAs: now) { return .today }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(date, inSameDayAs: yesterday) { return .yesterday }
        return .date(date)
    }
    var result: [ChatDay?] = []
    for (index, time) in times.enumerated() {
        let shown = day(time)
        if index == 0 {
            result.append(shown == .today ? nil : shown)
        } else {
            result.append(calendar.isDate(time, inSameDayAs: times[index - 1]) ? nil : shown)
        }
    }
    return result
}

/// "Today", "Yesterday", "Dec 17" / "12月17日", or with the year when it is not this one.
func chatDayLabel(_ day: ChatDay, now: Date, calendar: Calendar, language: AppLanguage) -> String {
    switch day {
    case .today: return L("chat.day.today", in: language)
    case .yesterday: return L("chat.day.yesterday", in: language)
    case .date(let date):
        let sameYear = calendar.component(.year, from: date) == calendar.component(.year, from: now)
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = calendar
        formatter.timeZone = calendar.timeZone
        switch language {
        case .zh: formatter.dateFormat = sameYear ? "M月d日" : "yyyy年M月d日"
        case .en: formatter.dateFormat = sameYear ? "MMM d" : "MMM d, yyyy"
        }
        return formatter.string(from: date)
    }
}

// MARK: - composer helpers

/// The draft counter shows from 90% of the limit (same UTF-16 units the clamp counts).
func textInputCounterVisible(units: Int) -> Bool {
    units * 10 >= textInputMaxUTF16Units * 9
}

/// Localization keys of the empty Chat card's suggestions.
func chatSuggestionKeys(helmet: Bool) -> [String] {
    helmet
        ? ["chat.suggest.what", "chat.suggest.weather", "chat.suggest.ride"]
        : ["chat.suggest.what", "chat.suggest.about"]
}

/// Suggestions send a message, so they show only where the composer can.
func chatSuggestionsAvailable(composer: ComposerMode, locked: Bool, gateClosed: Bool) -> Bool {
    composer.isEnabled && !locked && !gateClosed
}

/// What the rider has typed and not sent. It lives on the view model, not in the composer, so closing
/// the Chat card keeps it; a separate object so each keystroke redraws only the composer.
final class ChatDraft: ObservableObject {
    @Published var text = ""
}
