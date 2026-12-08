import Foundation

/// A repeating tick the crash controller runs on while it has anything to
/// count down or retry.
protocol CrashTick: AnyObject {
    func invalidate()
}

/// Starts the crash controller's tick. The app's runs on the main run loop;
/// tests drive a fake one from a fake clock.
@MainActor
protocol CrashTicking {
    func start(every interval: TimeInterval, _ fire: @escaping @MainActor () -> Void) -> CrashTick
}

/// In the common run-loop modes, so scrolling or a busy main thread delays
/// the tick that drives the countdowns and retries rather than dropping it.
@MainActor
struct RunLoopCrashTicking: CrashTicking {
    nonisolated init() {}

    private final class Tick: CrashTick {
        let timer: Timer
        init(_ timer: Timer) { self.timer = timer }
        func invalidate() { timer.invalidate() }
    }

    func start(every interval: TimeInterval, _ fire: @escaping @MainActor () -> Void) -> CrashTick {
        let timer = Timer(timeInterval: interval, repeats: true) { _ in
            MainActor.assumeIsolated { fire() }
        }
        RunLoop.main.add(timer, forMode: .common)
        return Tick(timer)
    }
}

/// A cancel owed to a relay (its alert was taken and the rider called it
/// off), as kept on disk so it outlives the app: which incident, which relay,
/// when. Never the credential, never the contact.
struct OwedCrashCancel: Codable, Equatable {
    var incidentId: String
    /// The relay's address, as the app had it; no credential is ever in it.
    var relayURL: String
    var incidentStartedAt: Date
    var owedSince: Date
    /// The rider closed the notice about this cancel. The cancel is still
    /// tried, but the line for it is not said or shown again.
    var dismissed: Bool

    init(incidentId: String, relayURL: String, incidentStartedAt: Date, owedSince: Date, dismissed: Bool = false) {
        self.incidentId = incidentId
        self.relayURL = relayURL
        self.incidentStartedAt = incidentStartedAt
        self.owedSince = owedSince
        self.dismissed = dismissed
    }

    /// A record from before the notice could be closed has no `dismissed`: its
    /// notice was still open.
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        incidentId = try values.decode(String.self, forKey: .incidentId)
        relayURL = try values.decode(String.self, forKey: .relayURL)
        incidentStartedAt = try values.decode(Date.self, forKey: .incidentStartedAt)
        owedSince = try values.decode(Date.self, forKey: .owedSince)
        dismissed = try values.decodeIfPresent(Bool.self, forKey: .dismissed) ?? false
    }
}

/// Where owed cancels are kept between launches.
protocol OwedCrashCancelStoring: AnyObject {
    func load() -> [OwedCrashCancel]
    func save(_ cancels: [OwedCrashCancel])
}

/// Kept for this run of the app only.
final class MemoryOwedCrashCancelStore: OwedCrashCancelStoring {
    private var cancels: [OwedCrashCancel]
    init(_ cancels: [OwedCrashCancel] = []) { self.cancels = cancels }
    func load() -> [OwedCrashCancel] { cancels }
    func save(_ cancels: [OwedCrashCancel]) { self.cancels = cancels }
}

/// Kept in the app's preferences: they hold no secret.
final class UserDefaultsOwedCrashCancelStore: OwedCrashCancelStoring {
    static let key = "crash.owedCancels"
    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    func load() -> [OwedCrashCancel] {
        guard let data = defaults.data(forKey: Self.key),
              let cancels = try? JSONDecoder().decode([OwedCrashCancel].self, from: data) else { return [] }
        return cancels
    }

    func save(_ cancels: [OwedCrashCancel]) {
        if cancels.isEmpty {
            defaults.removeObject(forKey: Self.key)
        } else if let data = try? JSONEncoder().encode(cancels) {
            defaults.set(data, forKey: Self.key)
        }
    }
}
