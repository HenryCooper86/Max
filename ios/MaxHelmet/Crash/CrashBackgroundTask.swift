import UIKit

/// An opaque handle for background time that was granted.
struct CrashBackgroundTaskToken: Equatable {
    let raw: Int
}

/// Asks iOS for time to finish work after the app leaves the screen. The
/// expiration handler runs when the system takes the time back; it must end
/// the task.
@MainActor
protocol CrashBackgroundTasking {
    func begin(expiration: @escaping () -> Void) -> CrashBackgroundTaskToken?
    func end(_ token: CrashBackgroundTaskToken)
}

/// The app's real background time.
@MainActor
struct UIApplicationCrashBackgroundTime: CrashBackgroundTasking {
    nonisolated init() {}
    func begin(expiration: @escaping () -> Void) -> CrashBackgroundTaskToken? {
        let id = UIApplication.shared.beginBackgroundTask(withName: "crash.cancel") {
            MainActor.assumeIsolated { expiration() }
        }
        return id == .invalid ? nil : CrashBackgroundTaskToken(raw: id.rawValue)
    }

    func end(_ token: CrashBackgroundTaskToken) {
        UIApplication.shared.endBackgroundTask(UIBackgroundTaskIdentifier(rawValue: token.raw))
    }
}

/// No background time: for a controller that never runs in the app.
@MainActor
struct NoCrashBackgroundTime: CrashBackgroundTasking {
    nonisolated init() {}
    func begin(expiration: @escaping () -> Void) -> CrashBackgroundTaskToken? { nil }
    func end(_ token: CrashBackgroundTaskToken) {}
}
