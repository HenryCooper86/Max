import CryptoKit
import Foundation

/// One selectable voice backend advertised by the relay's `/health`.
struct VoiceProviderInfo: Equatable, Identifiable {
    let id: String
    let label: String
    /// "demo" | "live" | "pipeline" (kept as the wire string so new kinds degrade gracefully).
    let kind: String
    let configured: Bool
    let description: String?
    /// The same line in Chinese; nil when the relay predates it or sends it empty.
    let descriptionZh: String?
    /// True for a backend that runs locally and needs no API key, only a relay setting.
    let local: Bool

    /// The relay's own line for this backend in the app's language: the Chinese
    /// one when the interface is Chinese and the relay sent one, the English one
    /// otherwise (a relay that predates `descriptionZh` sends only that).
    func description(in language: AppLanguage) -> String? {
        language == .zh ? (descriptionZh ?? description) : description
    }

    /// The line an unconfigured backend shows: a local one needs no API key.
    func missingLineKey() -> String {
        local ? "set.needsSetup" : "set.needsKey"
    }
}

/// `/health.voice`: which backend is active and whether the rider may switch.
struct VoiceHealth: Equatable {
    let active: String
    let switching: Bool
    let providers: [VoiceProviderInfo]

    var activeLabel: String {
        providers.first(where: { $0.id == active })?.label ?? active
    }
}

/// The optional branding + voice sections of the relay `/health` JSON. Every
/// field is optional; a relay that predates them parses to an empty value.
struct RelayHealth: Equatable {
    var branding = AssistantBranding()
    var voice: VoiceHealth?
    /// `/health.textChat`: the relay takes text chats. Absent on older relays, so false there.
    var textChat = false
    /// `/health.readAloud`: the relay reads replies in Max's voice. Absent on older relays, so false there.
    var readAloud = false
}

/// How long to wait before asking `/health` again after it failed `failures` times in a row: soon at first (a
/// phone's network often comes back within seconds), then every half minute for as long as it stays away.
func healthRetryDelay(afterFailures failures: Int) -> TimeInterval {
    let first: [TimeInterval] = [2, 5, 10, 20]
    return failures >= 1 && failures <= first.count ? first[failures - 1] : 30
}

/// Best-effort `GET /health` against the relay base URL (same ws→http
/// derivation and self-signed opt-in as `AuthClient`). Failures are silent:
/// the caller simply keeps its defaults.
final class RelayHealthClient: NSObject {
    private var allowSelfSigned = false
    private var sessionStorage: URLSession?
    private var session: URLSession {
        if let sessionStorage { return sessionStorage }
        let created = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: nil)
        sessionStorage = created
        return created
    }

    deinit {
        sessionStorage?.finishTasksAndInvalidate()
    }

    /// The completion runs on the main thread, only on success. `failure` runs there too, when the request was
    /// made and no health came of it: no answer in time, a refusal, or an answer that is not a health.
    func fetch(
        relayURL: String, allowSelfSignedTls: Bool,
        completion: @escaping (RelayHealth) -> Void, failure: (() -> Void)? = nil
    ) {
        guard let request = Self.healthRequest(relayURL: relayURL) else { return }
        allowSelfSigned = allowSelfSignedTls
        session.dataTask(with: request) { data, response, _ in
            guard let data,
                  (response as? HTTPURLResponse).map({ (200..<300).contains($0.statusCode) }) ?? false,
                  let health = Self.parse(data: data) else {
                if let failure { DispatchQueue.main.async(execute: failure) }
                return
            }
            DispatchQueue.main.async { completion(health) }
        }.resume()
    }

    /// GET /updates/ios/manifest.json. Public, no credential, like /health.
    static func updateManifestRequest(relayURL: String) -> URLRequest? {
        guard let base = AuthClient.authBaseURL(fromRelay: relayURL) else { return nil }
        var request = URLRequest(url: base.appendingPathComponent("updates/ios/manifest.json"))
        request.httpMethod = "GET"
        request.timeoutInterval = 8
        request.cachePolicy = .reloadIgnoringLocalCacheData
        return request
    }

    /// Best-effort fetch of the iOS update manifest with the same base URL and TLS
    /// handling as `fetch`. Completion on main, only when a valid manifest came back.
    func fetchUpdateManifest(relayURL: String, allowSelfSignedTls: Bool, completion: @escaping (IOSUpdateManifest) -> Void) {
        guard let request = Self.updateManifestRequest(relayURL: relayURL) else { return }
        allowSelfSigned = allowSelfSignedTls
        session.dataTask(with: request) { data, response, _ in
            guard let data, data.count <= 64_000,
                  (response as? HTTPURLResponse).map({ (200..<300).contains($0.statusCode) }) ?? false,
                  let manifest = IOSUpdateManifest.parse(data: data) else { return }
            DispatchQueue.main.async { completion(manifest) }
        }.resume()
    }

    /// What `/brand/logo` returned.
    enum LogoResult: Equatable {
        case png(Data)
        /// Max's own mark, which the app carries in its assets.
        case hummingbird
        /// Another SVG (or anything else): not renderable natively; use the bundled mark.
        case unsupported
    }

    /// GET /health. Public, so it carries no credential: neither the login
    /// session nor the operator token is presented to whatever relay is typed.
    static func healthRequest(relayURL: String) -> URLRequest? {
        guard let base = AuthClient.authBaseURL(fromRelay: relayURL) else { return nil }
        var request = URLRequest(url: base.appendingPathComponent("health"))
        request.httpMethod = "GET"
        request.timeoutInterval = 6
        return request
    }

    /// GET of the owner's logo; like /health, it carries no credential.
    static func logoRequest(relayURL: String, path: String) -> URLRequest? {
        guard let base = AuthClient.authBaseURL(fromRelay: relayURL),
              let url = logoURL(base: base, path: path) else { return nil }
        var request = URLRequest(url: url)
        request.timeoutInterval = 8
        return request
    }

    /// Resolves a relay-served logo path against the relay origin. Only a plain
    /// absolute path on the relay is accepted (never another host).
    static func logoURL(base: URL, path: String) -> URL? {
        let p = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard p.hasPrefix("/"), !p.hasPrefix("//"), !p.contains("\\") else { return nil }
        var comps = URLComponents(url: base, resolvingAgainstBaseURL: false)
        guard let q = URLComponents(string: "http://x" + p) else { return nil }
        comps?.path = q.path
        comps?.percentEncodedQuery = q.percentEncodedQuery
        return comps?.url
    }

    static let pngSignature: [UInt8] = [0x89, 0x50, 0x4E, 0x47]
    static let maxLogoBytes = 2_000_000

    /// SHA-256 of brand/hummingbird.svg, the same file as the `hummingbird`
    /// asset. tests/brand-logo.test.ts keeps them in step.
    static let hummingbirdSHA256 = "cfa1c5aa132df53c4d2c9a3f673866e45e19b81eb7da96e5c511874888a075f9"

    /// Classifies a logo response by Content-Type, then verifies the PNG magic.
    /// An SVG cannot be drawn from its data, but Max's own is recognised.
    static func classifyLogo(contentType: String?, data: Data) -> LogoResult {
        let type = (contentType ?? "").split(separator: ";").first?.trimmingCharacters(in: .whitespaces).lowercased()
        if type == "image/svg+xml" {
            let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
            return digest == hummingbirdSHA256 ? .hummingbird : .unsupported
        }
        guard type == "image/png", data.count <= maxLogoBytes,
              Array(data.prefix(4)) == pngSignature else { return .unsupported }
        return .png(data)
    }

    /// Best-effort GET of the owner's logo with the same relay base-URL and TLS
    /// handling as `fetch`. Completion on main; failures are silent (no call).
    func fetchLogo(relayURL: String, allowSelfSignedTls: Bool, path: String, completion: @escaping (LogoResult) -> Void) {
        guard let request = Self.logoRequest(relayURL: relayURL, path: path) else { return }
        allowSelfSigned = allowSelfSignedTls
        session.dataTask(with: request) { data, response, _ in
            guard let data, let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else { return }
            let result = Self.classifyLogo(contentType: http.value(forHTTPHeaderField: "Content-Type"), data: data)
            DispatchQueue.main.async { completion(result) }
        }.resume()
    }

    static func parse(data: Data) -> RelayHealth? {
        guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
        var health = RelayHealth()
        health.textChat = root["textChat"] as? Bool ?? false
        health.readAloud = root["readAloud"] as? Bool ?? false
        if let assistant = root["assistant"] as? [String: Any] {
            health.branding = AssistantBranding(
                name: assistant["name"] as? String,
                device: assistant["device"] as? String,
                wakePhrase: assistant["wakePhrase"] as? String,
                accentColor: assistant["accentColor"] as? String,
                deviceProfile: assistant["deviceProfile"] as? String,
                deviceLabel: assistant["deviceLabel"] as? String,
                template: assistant["template"] as? String,
                templateSwitching: assistant["templateSwitching"] as? Bool,
                theme: (assistant["theme"] as? [String: Any])?.compactMapValues { $0 as? String },
                logoUrl: assistant["logoUrl"] as? String,
                visualizer: assistant["visualizer"] as? String,
                voiceStyle: assistant["voiceStyle"] as? String
            )
        }
        if let voice = root["voice"] as? [String: Any], let active = voice["active"] as? String {
            let providers = (voice["providers"] as? [[String: Any]] ?? []).compactMap { item -> VoiceProviderInfo? in
                guard let id = item["id"] as? String, !id.isEmpty else { return nil }
                return VoiceProviderInfo(
                    id: id,
                    label: (item["label"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? id,
                    kind: item["kind"] as? String ?? "live",
                    configured: item["configured"] as? Bool ?? false,
                    description: (item["description"] as? String).flatMap { $0.isEmpty ? nil : $0 },
                    descriptionZh: (item["descriptionZh"] as? String).flatMap { $0.isEmpty ? nil : $0 },
                    local: item["local"] as? Bool ?? false
                )
            }
            health.voice = VoiceHealth(
                active: active,
                switching: voice["switching"] as? Bool ?? false,
                providers: providers
            )
        }
        return health
    }
}

extension RelayHealthClient: URLSessionDelegate {
    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        #if DEBUG
        guard allowSelfSigned,
              challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust else {
            completionHandler(.performDefaultHandling, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
        #else
        completionHandler(.performDefaultHandling, nil)
        #endif
    }
}
