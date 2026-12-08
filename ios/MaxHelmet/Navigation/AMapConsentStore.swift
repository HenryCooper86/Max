import Combine
import Foundation

enum AMapConsentDecision: String, Equatable {
    case unknown
    case accepted
    case declined
}

/// The rider's map-consent decision. One store, `shared`, serves every map
/// host (the route card, the details sheet) and the HUD map, so agreeing in
/// one prompt is seen everywhere at once; a store per host read UserDefaults
/// once and kept prompting. One host at a time shows the prompt: the one the
/// rider is looking at, which is the one that appeared last (the details
/// sheet over the route card); when it goes, the prompt passes back to the
/// host that is left.
@MainActor
final class AMapConsentStore: ObservableObject {
    static let defaultsKey = "amap_map_consent"
    static let shared = AMapConsentStore()

    /// The prompt owner for callers that do not name one.
    nonisolated static let defaultPromptOwner = UUID()

    @Published private(set) var decision: AMapConsentDecision
    /// The host whose prompt is showing, if any.
    @Published private(set) var promptOwner: UUID?

    var isPromptPresented: Bool { promptOwner != nil }

    private let defaults: UserDefaults
    /// Map hosts on screen, oldest first.
    private var hosts: [UUID] = []

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        decision = defaults.string(forKey: Self.defaultsKey)
            .flatMap(AMapConsentDecision.init(rawValue:)) ?? .unknown
    }

    /// Reads the decision again after something outside the store changed it
    /// (the device-validation reset of a debug launch).
    func reload() {
        decision = defaults.string(forKey: Self.defaultsKey)
            .flatMap(AMapConsentDecision.init(rawValue:)) ?? .unknown
    }

    /// Asks once while the decision is unknown and no prompt is already showing.
    func requestIfNeeded(owner: UUID = AMapConsentStore.defaultPromptOwner) {
        if decision == .unknown, promptOwner == nil { promptOwner = owner }
    }

    func accept() {
        setDecision(.accepted)
    }

    func decline() {
        setDecision(.declined)
    }

    func reconsider(owner: UUID = AMapConsentStore.defaultPromptOwner) {
        promptOwner = owner
    }

    /// A map host appeared. While the decision is unknown it takes the prompt
    /// over: it is the host on top.
    func hostAppeared(_ host: UUID) {
        hosts.removeAll { $0 == host }
        hosts.append(host)
        if decision == .unknown { promptOwner = host }
    }

    /// A map host went away. A prompt it held passes to the newest host left,
    /// so it is never stuck with a host no one can see.
    func hostDisappeared(_ host: UUID) {
        hosts.removeAll { $0 == host }
        guard promptOwner == host else { return }
        promptOwner = decision == .unknown ? hosts.last : nil
    }

    /// The prompt went away without an answer (swiped down): the decision stays.
    func promptDismissed(by owner: UUID) {
        if promptOwner == owner { promptOwner = nil }
    }

    private func setDecision(_ next: AMapConsentDecision) {
        decision = next
        defaults.set(next.rawValue, forKey: Self.defaultsKey)
        promptOwner = nil
    }
}
