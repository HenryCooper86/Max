import Contacts
import Foundation

/// Resolves a spoken name to a phone number entirely on-device. The number
/// never leaves the phone; the relay only ever sends the spoken name.
enum ContactAuthorization {
    case authorized
    case denied
    case notDetermined
}

protocol ContactResolving {
    func authorization() -> ContactAuthorization
    /// Shows the system prompt. Only `isAuthorized(mayAsk:)` calls it.
    func requestAccess() async -> Bool
    func number(matching name: String) async -> String?
}

extension ContactResolving {
    /// Whether contacts may be read. The rider is asked (a system prompt) only
    /// when `mayAsk` and they have not answered yet; otherwise an unanswered
    /// permission counts as refused.
    func isAuthorized(mayAsk: Bool = true) async -> Bool {
        switch authorization() {
        case .authorized: return true
        case .denied: return false
        case .notDetermined: return mayAsk ? await requestAccess() : false
        }
    }
}

/// Folds a spoken name to a comparable form: trims CJK and Latin punctuation,
/// lowercases, and converts fullwidth Latin (ASR emits Ｗａｎｇ) to halfwidth.
func normalizeContactName(_ name: String) -> String {
    let folded = name.applyingTransform(.fullwidthToHalfwidth, reverse: false) ?? name
    return folded
        .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
        .lowercased()
}

struct SystemContactResolver: ContactResolving {
    private let store = CNContactStore()

    func authorization() -> ContactAuthorization {
        switch CNContactStore.authorizationStatus(for: .contacts) {
        case .authorized, .limited: return .authorized
        case .notDetermined: return .notDetermined
        default: return .denied
        }
    }

    func requestAccess() async -> Bool {
        (try? await store.requestAccess(for: .contacts)) ?? false
    }

    func number(matching name: String) async -> String? {
        let target = normalizeContactName(name)
        guard !target.isEmpty else { return nil }
        let keys = [CNContactGivenNameKey, CNContactFamilyNameKey, CNContactNicknameKey, CNContactPhoneNumbersKey]
        let request = CNContactFetchRequest(keysToFetch: keys as [CNKeyDescriptor])

        var exact: String?
        var partial: String?
        try? store.enumerateContacts(with: request) { contact, stop in
            guard let number = contact.phoneNumbers.first?.value.stringValue else { return }
            for candidate in [contact.nickname, contact.familyName + contact.givenName, contact.givenName] {
                let normalized = normalizeContactName(candidate)
                guard !normalized.isEmpty else { continue }
                if normalized == target {
                    exact = number
                    stop.pointee = true
                    return
                }
                if partial == nil, normalized.contains(target) || target.contains(normalized) {
                    partial = number
                }
            }
        }
        return exact ?? partial
    }
}
