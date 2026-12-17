import Foundation

/// `/updates/ios/manifest.json` from the relay: says which build is on TestFlight.
/// Apple forbids an app updating itself, so this only tells the rider that a newer
/// build exists and where to get it. Unknown fields are ignored.
struct IOSUpdateManifest: Equatable {
    let version: String
    let build: Int
    let url: URL
    let notesEn: String?
    let notesZh: String?

    /// The notes in the app's language, falling back to the other one.
    func notes(in language: AppLanguage) -> String? {
        language == .zh ? (notesZh ?? notesEn) : (notesEn ?? notesZh)
    }

    /// True when TestFlight has a strictly higher build than the running one.
    func isNewer(thanBuild installed: Int?) -> Bool {
        guard let installed else { return false }
        return build > installed
    }

    /// Only a TestFlight link may be opened from a manifest: https on
    /// testflight.apple.com, or the `itms-beta` scheme TestFlight registers.
    static func isAllowedURL(_ url: URL) -> Bool {
        switch url.scheme?.lowercased() {
        case "https": return url.host?.lowercased() == "testflight.apple.com"
        case "itms-beta": return true
        default: return false
        }
    }

    /// Nil for anything that is not a schema 1 iOS manifest with a usable build and URL.
    static func parse(data: Data) -> IOSUpdateManifest? {
        guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              (root["schema"] as? Int) == 1,
              (root["platform"] as? String) == "ios",
              let build = root["build"] as? Int, build > 0,
              let version = root["version"] as? String, !version.isEmpty,
              let urlString = root["url"] as? String,
              let url = URL(string: urlString.trimmingCharacters(in: .whitespacesAndNewlines)),
              isAllowedURL(url) else { return nil }
        let notes = root["notes"] as? [String: Any]
        func note(_ key: String) -> String? {
            (notes?[key] as? String).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.flatMap { $0.isEmpty ? nil : $0 }
        }
        return IOSUpdateManifest(version: version, build: build, url: url, notesEn: note("en"), notesZh: note("zh"))
    }
}

/// What the "App updates" row shows.
enum UpdateNoticeState: Equatable {
    /// Not checked yet, or the relay could not be reached: nothing is claimed.
    case unknown
    case upToDate
    case available(IOSUpdateManifest)
}

/// Decides when a check may run: on launch, then at most every six hours.
struct UpdateCheckSchedule {
    static let interval: TimeInterval = 6 * 60 * 60
    private(set) var lastCheck: Date?

    func isDue(now: Date) -> Bool {
        guard let lastCheck else { return true }
        return now.timeIntervalSince(lastCheck) >= Self.interval || now < lastCheck
    }

    mutating func record(_ now: Date) { lastCheck = now }
}

extension Bundle {
    /// `CFBundleVersion` as a number; nil if it is not one.
    var buildNumber: Int? {
        (infoDictionary?["CFBundleVersion"] as? String).flatMap { Int($0.trimmingCharacters(in: .whitespaces)) }
    }
}
