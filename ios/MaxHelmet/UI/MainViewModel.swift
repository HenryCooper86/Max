import SwiftUI
import Combine
import CoreLocation

protocol CompanionClientControlling: AnyObject {
    var onState: ((CompanionConnectionState) -> Void)? { get set }
    func connect(relayURL: String, sessionToken: String, allowSelfSignedTLS: Bool)
    func pair(code: String)
    func pairDiscover(token: String)
    func startRide()
    func stopRide()
    func stopRide(completion: @escaping (CompanionActionResult) -> Void)
    func unpair()
    func unpair(completion: @escaping (CompanionActionResult) -> Void)
    func sendLatest(_ fix: CompanionFix)
    func disconnect()
}

extension RDKCompanionClient: CompanionClientControlling {}

protocol CompanionLocationStreaming: AnyObject {
    var onFix: ((CLLocation) -> Void)? { get set }
    var onPermission: ((CompanionLocationPermission) -> Void)? { get set }
    func startFromForeground() -> Bool
    func stop()
}

extension CompanionLocationStream: CompanionLocationStreaming {}

struct MainViewModelVoiceActions {
    let acknowledgeAuthRequired: () -> Void
    let selectTranscriptOwner: (String?) -> Void
    let isHandsFree: () -> Bool
    let stop: () -> Void
    /// The rider signed in at a relay with a token: anything waiting on the
    /// old credential is done with, and that relay has accepted this one.
    var accountChanged: (_ relay: String, _ token: String) -> Void = { _, _ in }
    /// The rider signed out of a token at a relay on purpose.
    var riderSignedOut: (_ relay: String, _ token: String) -> Void = { _, _ in }
    /// Whether the sign-in being asked for may restart hands-free by itself
    /// (the refusal ended a running session), read when it is asked for.
    var signInRestartsHandsFree: () -> Bool = { true }
    /// Whether the app is in front, so hands-free may restart by itself.
    var appIsActive: () -> Bool = { true }
    /// The relay and token the sign-in being asked for was refused with; nil
    /// when not known (the stored session is then taken to be the refused one).
    var refusedCredential: () -> (relay: String, token: String)? = { nil }
    /// Restarts hands-free after a sign-in; nil: the view model's own toggle.
    var resumeHandsFreeAfterSignIn: (() -> Void)?
}

/// A hands-free session is considered active as soon as its start begins, so a
/// second helmet tap stops a live session or cancels a connection attempt.
func shouldStopHandsFreeSession(handsFree: Bool) -> Bool {
    handsFree
}

/// Bridges the process-wide AgentSession and rider preferences to the SwiftUI HUD.
/// The iOS counterpart of android/.../ui/MainViewModel.kt.
final class MainViewModel: ObservableObject {
    private enum PendingUnpairPhase: Equatable {
        case stoppingLocation
        case stoppingCompanion
        case sendingUnpair
    }

    private enum RideTeardownPhase {
        case stoppingLocation
        case stoppingCompanion
    }

    private struct CompanionStatePublication {
        let ticket: Int
        let epoch: Int
        let state: CompanionConnectionState
        let publishesValue: Bool
        let completion: () -> Void
    }

    private struct CompanionTerminalAuthority {
        let epoch: Int
    }

    /// On the iOS Simulator, `localhost` reaches the host machine where the relay
    /// listens on :8787. On a physical device, `localhost` is the phone itself, so
    /// the default is your own relay: set MAX_RELAY_HOST in
    /// ios/Config/Secrets.xcconfig (a host name or address, such as
    /// relay.example.com), which reaches the app as the MaxRelayHost
    /// Info.plist key. Either default can be overridden in the HUD's 语音中继地址 field.
    static let defaultRelayURL: String = {
        #if targetEnvironment(simulator)
        return "ws://localhost:8787/agent"
        #else
        return deviceRelayURL()
        #endif
    }()

    /// `wss://<MAX_RELAY_HOST>/agent`, or a placeholder when no host is configured.
    static func deviceRelayURL(infoDictionary: [String: Any] = Bundle.main.infoDictionary ?? [:]) -> String {
        let host = (infoDictionary["MaxRelayHost"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        // An unset build setting reaches the plist as "" or as the literal "$(MAX_RELAY_HOST)".
        guard !host.isEmpty, !host.contains("$(") else { return "wss://\(placeholderRelayHost)/agent" }
        return "wss://\(host)/agent"
    }

    /// Debug device builds can opt into the self-signed test relay. Release builds
    /// always use normal platform certificate and hostname validation.
    static let defaultAllowSelfSigned: Bool = {
        #if DEBUG && !targetEnvironment(simulator)
        return true
        #else
        return false
        #endif
    }()

    private enum Keys {
        static let relayURL = "relay_url"
        static let relayOffer = "relay_offer_v1"
        static let authToken = "auth_token"
        static let sessionToken = "auth_session_token"
        /// Where an earlier build kept the session's relay; read once, then removed.
        static let sessionRelay = "auth_session_relay"
        static let authUserId = "auth_user_id"
        static let authUsername = "auth_username"
        static let authDisplayName = "auth_display_name"
        static let authRole = "auth_role"
        static let allowSelfSigned = "allow_self_signed"
        static let webRTC = "relay_webrtc"
        static let testingCampaignId = "testing_campaign_id"
        static let testingTestCaseId = "testing_test_case_id"
        static let testingRunId = "testing_run_id"
        static let testingAssignmentId = "testing_assignment_id"
        static let crashContact = "crash_contact_number"   // SecureTokenStore account, not a defaults key
        static let crashRelayOptIn = "crash_relay_opt_in"
        static let crashCallTarget = "crash_call_target"
        static let crashLogOnly = "crash_log_only"
    }

    let session = AgentSession.shared
    private let defaults: UserDefaults
    /// POST /auth/login: relay, username, password, self-signed trust.
    /// Ends a session at a relay; the completion says whether the relay was
    /// reached, on the main thread.
    typealias AuthLogoutReporting = (String, String, Bool, @escaping (Bool) -> Void) -> Void
    typealias AuthLogin = (String, String, String, Bool, @escaping (Result<AuthClient.Login, AuthClient.Failure>) -> Void) -> Void
    private let authLogin: AuthLogin?
    private let authLogout: (String, String, Bool) -> Void
    /// Ends a session at its relay and says whether the relay was reached.
    /// Used for the rider's own sign-out, which is tried again when not.
    private let authLogoutReporting: AuthLogoutReporting?
    /// Writes a Keychain value; false when the write failed.
    private let persistSecret: (String, String) -> Bool
    private let companionClient: CompanionClientControlling
    private let locationStream: CompanionLocationStreaming
    private let helmetDiscovery: HelmetDiscovering
    private let monotonicNow: () -> TimeInterval
    private let wallClock: () -> Date
    private let schedule: (@escaping () -> Void, TimeInterval) -> Void
    private let voiceActions: MainViewModelVoiceActions

    private var companionGeneration = 0
    private var rideOwned = false
    private var fixThrottle = CompanionFixThrottle()
    private var lastThrottleEmissionTime: TimeInterval?
    private var nextFlushTicket = 0
    private var scheduledFlushTicket: Int?
    private var rideTeardownDepth = 0
    private var rideTeardownOwner: Int?
    private var rideTeardownPhase: RideTeardownPhase?
    private var pendingHelmetRideStart = false
    private var sessionTokenTransitionActive = false
    private var pendingSessionTokenIntent: SessionIntent?
    private var drainingSessionTokenTransition = false
    private var companionAccountTeardownActive = false
    private var companionAccountStopOwner: Int?
    private var logoutRequestActive = false
    private var logoutRequestRelayURL = ""
    private var logoutRequestToken = ""
    private var logoutRequestAllowsSelfSigned = false
    private var logoutRequestElsewhere = false
    /// A rider-initiated pair (manual code or discovery tap) is awaiting its
    /// outcome; used to consume the typed code only on a real binding.
    private var pairingSubmissionActive = false
    private var pendingUnpairOwner: Int?
    private var pendingUnpairSendOwner: Int?
    private var pendingUnpairPhase: PendingUnpairPhase?
    private var companionStatePublicationEpoch = 0
    private var nextCompanionStatePublicationTicket = 0
    private var newestCompanionStatePublicationTicket = 0
    private var companionStatePublicationActive = false
    private var companionStateAssignmentInProgress: CompanionConnectionState?
    private var pendingCompanionStatePublications: [CompanionStatePublication] = []
    private var companionTerminalAuthority: CompanionTerminalAuthority?
    private var authoritativeCompanionState: CompanionConnectionState = .signedOut

    /// Branding (assistant name, device kind, accent) shared with every view.
    /// Read-through so callers can use either the view model or the theme.
    var theme: VisorTheme { VisorTheme.shared }
    var assistantName: String { VisorTheme.shared.assistantName }
    var deviceKind: DeviceKind { VisorTheme.shared.deviceKind }

    /// `/health.voice` from the relay, when it advertises selectable backends.
    @Published var voiceHealth: VoiceHealth?
    /// `/health.textChat`: this relay takes text chats. False until it says so (and for any relay
    /// that has not been reached), which keeps the Chat composer disabled.
    @Published var relayHasTextChat = false
    /// `/health.readAloud`: this relay reads replies in Max's voice; the speaker button shows only then.
    @Published var relayHasReadAloud = false
    /// Nothing is known of this relay (no `/health` answer in this run, none remembered) and the last one asked
    /// for did not come: Chat says the server cannot be reached, not that it has no text chat.
    @Published private(set) var relayUnreachable = false
    private let healthClient = RelayHealthClient()
    private var healthRequestGeneration = 0
    /// What this relay offers is known: it answered in this run, or its last answer is remembered.
    private var relayOfferKnown = false
    private var healthFailures = 0
    /// Asks a relay for its `/health`: the answer, or that none came. Tests put their own in its place.
    typealias HealthFetch = (_ relayURL: String, _ allowSelfSignedTls: Bool, _ answer: @escaping (RelayHealth) -> Void, _ failed: @escaping () -> Void) -> Void
    lazy var healthFetch: HealthFetch = { [healthClient] url, allowSelfSigned, answer, failed in
        healthClient.fetch(relayURL: url, allowSelfSignedTls: allowSelfSigned, completion: answer, failure: failed)
    }

    /// Fetches the relay `/health`: branding, voice backends, and whether it takes text chats and reads replies
    /// aloud. When no answer comes the last good values stay in effect and it is asked again by itself, sooner
    /// at first (see `healthRetryDelay`), until one does: a phone's network comes and goes.
    func refreshRelayHealth() {
        healthFailures = 0
        fetchRelayHealth()
    }

    private func fetchRelayHealth() {
        healthRequestGeneration += 1
        let generation = healthRequestGeneration
        let url = relayURL.trimmingCharacters(in: .whitespacesAndNewlines)
        healthFetch(url, allowSelfSigned, { [weak self] health in
            guard let self, generation == self.healthRequestGeneration else { return }
            self.healthFailures = 0
            self.relayOfferKnown = true
            self.relayUnreachable = false
            VisorTheme.shared.apply(health.branding)
            self.voiceHealth = health.voice
            self.relayHasTextChat = health.textChat
            self.relayHasReadAloud = health.readAloud
            self.defaults.set(
                [RelayOfferKeys.relay: url, RelayOfferKeys.textChat: health.textChat, RelayOfferKeys.readAloud: health.readAloud],
                forKey: Keys.relayOffer
            )
            self.refreshLogo(path: health.branding.logoUrl, relayURL: url)
        }, { [weak self] in
            guard let self, generation == self.healthRequestGeneration else { return }
            self.healthFailures += 1
            self.relayUnreachable = !self.relayOfferKnown
            // Asked again unless something else asked in the meantime (that one has its own turn at this).
            self.schedule({ [weak self] in
                guard let self, generation == self.healthRequestGeneration else { return }
                self.fetchRelayHealth()
            }, healthRetryDelay(afterFailures: self.healthFailures))
        })
    }

    private enum RelayOfferKeys {
        static let relay = "relay"
        static let textChat = "textChat"
        static let readAloud = "readAloud"
    }

    /// What the relay at the current address said it offers the last time it answered, in any run of the app:
    /// Chat and the speaker are there at once, before `/health` has answered, and when it does not. Nothing is
    /// offered for an address that never answered.
    private func applyRememberedRelayOffer() {
        let offer = Self.rememberedRelayOffer(in: defaults, for: relayURL)
        relayOfferKnown = offer.known
        relayHasTextChat = offer.textChat
        relayHasReadAloud = offer.readAloud
        relayUnreachable = false
        healthFailures = 0
    }

    private static func rememberedRelayOffer(in defaults: UserDefaults, for relayURL: String) -> (known: Bool, textChat: Bool, readAloud: Bool) {
        let url = relayURL.trimmingCharacters(in: .whitespacesAndNewlines)
        let remembered = defaults.dictionary(forKey: Keys.relayOffer)
        guard (remembered?[RelayOfferKeys.relay] as? String) == url else { return (false, false, false) }
        return (true, remembered?[RelayOfferKeys.textChat] as? Bool ?? false, remembered?[RelayOfferKeys.readAloud] as? Bool ?? false)
    }

    /// Fetches the relay's logo: the owner's PNG, or Max's hummingbird. Another
    /// SVG leaves the bundled device mark. One attempt per relay+path.
    private func refreshLogo(path: String?, relayURL: String) {
        let theme = VisorTheme.shared
        guard let path, !path.isEmpty else {
            theme.applyLogo(nil)
            theme.logoAttemptKey = nil
            return
        }
        let key = relayURL + path
        guard theme.logoAttemptKey != key else { return }
        theme.logoAttemptKey = key
        theme.applyLogo(nil)
        healthClient.fetchLogo(relayURL: relayURL, allowSelfSignedTls: allowSelfSigned, path: path) { result in
            guard theme.logoAttemptKey == key else { return }
            theme.applyLogo(result)
        }
    }

    /// What the settings "App updates" row shows; only ever a hint, never a modal.
    @Published var updateNotice: UpdateNoticeState = .unknown
    private var updateSchedule = UpdateCheckSchedule()
    private var updateCheckGeneration = 0

    /// True when a newer build is on TestFlight (drives the badge on the settings pill).
    var updateAvailable: Bool {
        if case .available = updateNotice { return true }
        return false
    }

    /// Checks the relay for a newer TestFlight build: at launch, then at most every
    /// six hours while the app is in the foreground. Silent on failure.
    func checkForAppUpdate(now: Date = Date()) {
        guard !Loc.isRunningTests, updateSchedule.isDue(now: now) else { return }
        let url = relayURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard AuthClient.authBaseURL(fromRelay: url) != nil else { return }
        updateSchedule.record(now)
        updateCheckGeneration += 1
        let generation = updateCheckGeneration
        let installed = Bundle.main.buildNumber
        healthClient.fetchUpdateManifest(relayURL: url, allowSelfSignedTls: allowSelfSigned) { [weak self] manifest in
            guard let self, generation == self.updateCheckGeneration else { return }
            self.updateNotice = manifest.isNewer(thanBuild: installed) ? .available(manifest) : .upToDate
        }
    }

    func setVoiceProvider(_ id: String) { session.setVoiceProvider(id) }

    /// Presents the gallery sheet.
    @Published var showGallery = false

    /// Reads the same capture store the camera handler writes to.
    lazy var galleryModel = GalleryModel(
        store: session.captureStore,
        exporter: SystemPhotoLibraryExporter()
    )

    @Published var relayURL: String {
        didSet {
            defaults.set(relayURL, forKey: Keys.relayURL)
            // Another address, another relay: what the last one offered is not known of this one.
            if relayURL != oldValue { applyRememberedRelayOffer() }
            if relaySetupRequired, relaySetupProblem(relayURL: relayURL) == nil { relaySetupRequired = false }
        }
    }

    /// Optional shared auth token for the relay; sent as `Authorization: Bearer …`
    /// when non-empty. Empty means the relay requires no token.
    @Published var authToken: String {
        didSet { persistSecret(Keys.authToken, authToken) }
    }

    /// Send the voice over WebRTC when the relay offers it (docs/webrtc.md): it
    /// copes better with a poor mobile network. The WebSocket is used wherever it cannot be.
    @Published var preferWebRTC: Bool {
        didSet { defaults.set(preferWebRTC, forKey: Keys.webRTC) }
    }

    /// Trust the test relay's self-signed certificate for wss:// (prototype only).
    @Published var allowSelfSigned: Bool {
        didSet { defaults.set(allowSelfSigned, forKey: Keys.allowSelfSigned) }
    }

    /// The login session token, stored SEPARATELY from the manual 认证令牌
    /// field so signing in/out never destroys a pasted operator relay token.
    @Published private var committedSessionToken: String
    var sessionToken: String {
        get { committedSessionToken }
        set { transitionSessionToken(to: newValue, relay: committedSessionRelay) }
    }

    /// The relay address that issued `sessionToken`. The session is presented
    /// only to that relay: typing another server's address does not hand it
    /// the rider's login. A session stored before this was kept belongs to the
    /// address the app had then.
    @Published private var committedSessionRelay: String

    /// `sessionToken` when the current relay is the one that issued it, else empty.
    private var relaySessionToken: String {
        AuthClient.sameRelay(committedSessionRelay, relayURL)
            ? committedSessionToken.trimmingCharacters(in: .whitespacesAndNewlines)
            : ""
    }

    /// What the WebSocket presents: the login session first, when this relay
    /// issued it (a dead one is cleared on 401 by handleAuthRequired, so it
    /// can't shadow a valid manual token for long), the manual field as
    /// fallback. The manual token is the operator's and is not bound.
    var effectiveToken: String {
        let session = relaySessionToken
        return session.isEmpty ? authToken.trimmingCharacters(in: .whitespacesAndNewlines) : session
    }

    /// The credential the app would present to `relay` now: the login session
    /// that relay issued, or else the operator token. For a crash cancel owed
    /// there when the app last stopped.
    func crashCredential(forRelay relay: String) -> CrashRelayEndpoint {
        let session = AuthClient.sameRelay(committedSessionRelay, relay)
            ? committedSessionToken.trimmingCharacters(in: .whitespacesAndNewlines)
            : ""
        let token = session.isEmpty ? authToken.trimmingCharacters(in: .whitespacesAndNewlines) : session
        return CrashRelayEndpoint(relayURL: relay, authToken: token)
    }


    /// Set when a 401 or 1008 ended a running hands-free session; a sign-in
    /// made from the prompt it opened then restarts the session instead of
    /// demanding another helmet tap. It lasts only as long as that prompt:
    /// closing it without signing in ends it, so a sign-in made later never
    /// opens the microphone by itself.
    private(set) var pendingHandsFreeRetry = false

    // The signed-in account (empty when signed out). Persisted so the identity
    // row survives relaunches, like the web HUD's stored session.
    @Published var authUserId: String {
        didSet {
            defaults.set(authUserId, forKey: Keys.authUserId)
            // Words typed and not sent never go to another account: signing out or in as someone else clears them.
            // (The first sign-in after typing while signed out keeps them, like the text chat's own words.)
            if !oldValue.isEmpty, oldValue != authUserId { chatDraft.text = "" }
        }
    }
    /// The Chat composer's unsent words. Kept here so closing the Chat card does not lose them.
    let chatDraft = ChatDraft()
    @Published var authUsername: String {
        didSet { defaults.set(authUsername, forKey: Keys.authUsername) }
    }
    @Published var authDisplayName: String {
        didSet { defaults.set(authDisplayName, forKey: Keys.authDisplayName) }
    }
    @Published var authRole: String {
        didSet { defaults.set(authRole, forKey: Keys.authRole) }
    }
    @Published var loginBusy = false
    @Published var loginError: String?
    /// After the rider signed out: a relay that could not be reached, and so
    /// whose session ends when it expires. One per relay, each cleared by its
    /// own retry reaching it.
    @Published private var signOutNotices: [String: String] = [:]
    var signOutNotice: String? {
        signOutNotices.isEmpty ? nil : signOutNotices.keys.sorted().compactMap { signOutNotices[$0] }.joined(separator: "\n")
    }

    @Published var testingCampaignId: String {
        didSet { defaults.set(testingCampaignId, forKey: Keys.testingCampaignId) }
    }
    @Published var testingTestCaseId: String {
        didSet { defaults.set(testingTestCaseId, forKey: Keys.testingTestCaseId) }
    }
    @Published var testingRunId: String {
        didSet { defaults.set(testingRunId, forKey: Keys.testingRunId) }
    }
    @Published var testingAssignmentId: String {
        didSet { defaults.set(testingAssignmentId, forKey: Keys.testingAssignmentId) }
    }

    /// Emergency contact number (or name — resolved via Contacts, see
    /// `resolveCrashContactIfNeeded`). Quasi-secret, so it lives in the
    /// Keychain via `SecureTokenStore`, not UserDefaults.
    @Published var crashContactNumber: String {
        didSet { persistSecret(Keys.crashContact, crashContactNumber) }
    }
    /// Off by default — the rider must explicitly opt in to sending the
    /// contact's number to the relay on an escalated crash.
    @Published var crashRelayOptIn: Bool {
        didSet { defaults.set(crashRelayOptIn, forKey: Keys.crashRelayOptIn) }
    }
    /// Who the crash alarm view dials: `"contact"`, or `"120"` for the emergency
    /// services (shown and dialled as the local number, see EmergencyNumber).
    @Published var crashCallTarget: String {
        didSet { defaults.set(crashCallTarget, forKey: Keys.crashCallTarget) }
    }
    /// Detect and log crash candidates without alarming or escalating —
    /// for collecting false-positive data.
    @Published var crashLogOnly: Bool {
        didSet { defaults.set(crashLogOnly, forKey: Keys.crashLogOnly) }
    }

    @Published private(set) var companionState: CompanionConnectionState = .signedOut
    @Published private(set) var helmetRideActive = false
    @Published private(set) var companionPermission: CompanionLocationPermission = .notDetermined
    @Published private(set) var lastForwardedAt: Date?
    @Published var pairCode = ""
    /// True while a discovery-pair token has been sent and the rider is
    /// waiting on the helmet's spoken 确认 (or a pair.* error/timeout).
    @Published private(set) var isAwaitingHelmetConfirm = false
    /// Helmets currently visible on the local network, refreshed by
    /// `helmetDiscovery` while the pairing section is on screen.
    @Published private(set) var discoveredHelmets: [DiscoveredHelmet] = []

    var helmetRideOwned: Bool { rideOwned }

    /// Signed in on the current relay: a session it issued.
    var isLoggedIn: Bool {
        !authUsername.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !relaySessionToken.isEmpty
    }

    /// Where a kept session belongs when it is not the current relay's: its
    /// host, shown with a sign-out that ends it there. Nil when there is none
    /// or it is the current relay's.
    var signedInElsewhere: String? {
        guard hasStoredSession, !AuthClient.sameRelay(committedSessionRelay, relayURL) else { return nil }
        return Self.displayHost(committedSessionRelay)
    }

    /// The username `session.start` carries: only to the relay that issued the
    /// session, never to an address typed since.
    var handsFreeTesterId: String { isLoggedIn ? authUsername : "" }

    /// A session is kept, whichever relay issued it.
    private var hasStoredSession: Bool {
        !authUsername.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !committedSessionToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// A 401 from the relay: the session (if any) is dead — drop the stale
    /// identity so the login form shows, consume the flag, and open settings
    /// on the 账号 section. Called by the screen when authRequired flips on.
    func handleAuthRequired() {
        // Read before it is acknowledged: whether the refusal ended a running session.
        let restartsHandsFree = voiceActions.signInRestartsHandsFree()
        let refused = voiceActions.refusedCredential()
        voiceActions.acknowledgeAuthRequired()
        // Only the stored session's own refusal ends it: a credential the app
        // already replaced (a sign-in on another relay ended it there) being
        // refused leaves the session the rider has just signed in with alone.
        if refused.map({ refusesCommittedSession(relay: $0.relay, token: $0.token) }) ?? true {
            endCompanionAccountSession()
            if isLoggedIn {
                sessionToken = ""
                authUserId = ""
                authUsername = ""
                authDisplayName = ""
                authRole = ""
            }
            voiceActions.selectTranscriptOwner(nil)
        }
        // A later refusal of the same session (a refused crash POST) while the
        // prompt is still open never takes back a restart the first one allowed.
        pendingHandsFreeRetry = restartsHandsFree || (showPreferences && pendingHandsFreeRetry)
        showPreferences = true
    }

    /// Whether `token` at `relay` is the stored session (same token, same relay).
    private func refusesCommittedSession(relay: String, token: String) -> Bool {
        let committed = committedSessionToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !committed.isEmpty, committed == token.trimmingCharacters(in: .whitespacesAndNewlines) else { return false }
        return AuthClient.sameRelay(committedSessionRelay, relay)
    }

    /// POST /auth/login against the configured relay; on success the account
    /// token lands in `sessionToken`, separate from the manual operator token.
    func login(username: String, password: String) {
        let name = username.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, !password.isEmpty else {
            loginError = L("auth.needCreds")
            return
        }
        guard let authLogin else {
            loginError = L("auth.unavailable")
            return
        }
        loginBusy = true
        loginError = nil
        let url = relayURL.trimmingCharacters(in: .whitespacesAndNewlines)
        authLogin(url, name, password, allowSelfSigned) { [weak self] result in
            guard let self else { return }
            self.loginBusy = false
            switch result {
            case .success(let login):
                // A session from another relay is replaced: it is ended there,
                // at the relay that issued it.
                let earlier = self.committedSessionToken.trimmingCharacters(in: .whitespacesAndNewlines)
                if !earlier.isEmpty, earlier != login.token {
                    // Ended by the rider's own sign-in: a later refusal of it
                    // (an owed cancel still carrying it, or the relay's 1008
                    // closing a socket on it) never asks for a sign-in.
                    self.voiceActions.riderSignedOut(self.committedSessionRelay, earlier)
                    self.authLogout(self.committedSessionRelay, earlier, self.allowSelfSigned)
                }
                // Signed in there again: that relay's sign-out notice is over.
                self.signOutNotices[AuthClient.relayOrigin(url) ?? url] = nil
                self.transitionSessionToken(to: login.token, relay: url)
                self.voiceActions.accountChanged(url, login.token)
                self.authUserId = login.user.id
                self.authUsername = login.user.username
                self.authDisplayName = login.user.displayName
                self.authRole = login.user.role
                self.voiceActions.selectTranscriptOwner(login.user.id)
                self.loginError = nil
                // A refusal ended the running session — resume hands-free with
                // the fresh session instead of demanding another tap, while the
                // app is in front. A refused crash POST never starts one.
                if self.pendingHandsFreeRetry, !self.voiceActions.isHandsFree(), self.voiceActions.appIsActive() {
                    self.pendingHandsFreeRetry = false
                    if let resume = self.voiceActions.resumeHandsFreeAfterSignIn { resume() } else { self.toggleHandsFree() }
                }
            case .failure(let failure):
                self.loginError = failure.message
            }
        }
    }

    /// Invalidates the session on the relay that issued it (best-effort;
    /// never the address typed since) and drops the local identity + token.
    /// An active hands-free session is stopped — the login that authorized it
    /// just ended. A session another relay issued (`signedInElsewhere`) is
    /// only ended there: hands-free here, and its transcript, are not its.
    func logout() {
        guard !logoutRequestActive else { return }
        guard hasStoredSession || ownsCompanionAccountSession else { return }
        logoutRequestActive = true
        logoutRequestElsewhere = signedInElsewhere != nil
        logoutRequestRelayURL = committedSessionRelay
        logoutRequestToken = sessionToken.trimmingCharacters(in: .whitespacesAndNewlines)
        logoutRequestAllowsSelfSigned = allowSelfSigned
        endCompanionAccountSession()
        if !companionAccountTeardownActive {
            finalizePendingLogout()
        }
    }

    /// A transcript export ready to share. Wrapping the URL keeps it usable with
    /// SwiftUI's `.sheet(item:)` without a retroactive Identifiable conformance.
    struct ExportFile: Identifiable {
        let id = UUID()
        let url: URL
    }

    /// Set when the rider exports the transcript; the view presents a share sheet.
    @Published var exportFile: ExportFile?

    /// Rider preferences panel (voice / tone / ride mode), toggled by the gear.
    @Published var showPreferences = false {
        // The sign-in prompt closed without a sign-in: the restart it held is over.
        didSet { if !showPreferences { pendingHandsFreeRetry = false } }
    }

    /// The rider tried to start with no relay configured (the build had no
    /// MAX_RELAY_HOST and nobody typed an address). The HUD explains the fix
    /// instead of showing a generic connection failure.
    @Published var relaySetupRequired = false

    /// Captions overlay under the orb. Off by default for the clean voice-mode
    /// look; toggled by the 字幕 button (like ChatGPT's optional captions).
    @Published var showCaptions = false

    convenience init() {
        let defaults = UserDefaults.standard
        let authClient = AuthClient()
        let session = AgentSession.shared
        self.init(
            defaults: defaults,
            initialAuthToken: SecureTokenStore.migrate(account: Keys.authToken, defaults: defaults),
            initialSessionToken: SecureTokenStore.migrate(account: Keys.sessionToken, defaults: defaults),
            initialCrashContactNumber: SecureTokenStore.read(account: Keys.crashContact) ?? "",
            companionClient: RDKCompanionClient(),
            locationStream: CompanionLocationStream(),
            helmetDiscovery: BonjourHelmetDiscovery(),
            authLogin: { relayURL, username, password, allowSelfSigned, completion in
                authClient.login(
                    relayURL: relayURL, username: username, password: password,
                    allowSelfSignedTls: allowSelfSigned, completion: completion
                )
            },
            authLogout: { relayURL, token, allowSelfSigned in
                authClient.logout(relayURL: relayURL, token: token, allowSelfSignedTls: allowSelfSigned)
            },
            persistSecret: { account, value in SecureTokenStore.write(value, account: account) },
            authLogoutReporting: { relayURL, token, allowSelfSigned, reached in
                authClient.logout(relayURL: relayURL, token: token, allowSelfSignedTls: allowSelfSigned, completion: reached)
            },
            monotonicNow: { ProcessInfo.processInfo.systemUptime },
            wallClock: Date.init,
            schedule: { callback, delay in
                DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: callback)
            },
            voiceActions: MainViewModelVoiceActions(
                acknowledgeAuthRequired: { session.acknowledgeAuthRequired() },
                selectTranscriptOwner: { session.selectTranscriptOwner($0) },
                isHandsFree: { session.state.handsFree },
                stop: { session.stop() },
                accountChanged: { relay, token in session.accountChanged(relay: relay, token: token) },
                riderSignedOut: { relay, token in session.riderSignedOut(relay: relay, token: token) },
                signInRestartsHandsFree: { session.state.authRequiredRestartsHandsFree },
                appIsActive: { UIApplication.shared.applicationState == .active },
                refusedCredential: {
                    session.state.authRequiredCredential.map { ($0.relayURL, $0.authToken) }
                }
            )
        )
    }

    init(
        defaults: UserDefaults,
        initialAuthToken: String,
        initialSessionToken: String,
        initialCrashContactNumber: String = "",
        companionClient: CompanionClientControlling,
        locationStream: CompanionLocationStreaming,
        helmetDiscovery: HelmetDiscovering = BonjourHelmetDiscovery(),
        authLogin: AuthLogin? = nil,
        authLogout: @escaping (String, String, Bool) -> Void,
        persistSecret: @escaping (String, String) -> Bool,
        authLogoutReporting: AuthLogoutReporting? = nil,
        monotonicNow: @escaping () -> TimeInterval,
        wallClock: @escaping () -> Date,
        schedule: @escaping (@escaping () -> Void, TimeInterval) -> Void,
        voiceActions: MainViewModelVoiceActions
    ) {
        self.defaults = defaults
        self.authLogin = authLogin
        self.authLogout = authLogout
        self.authLogoutReporting = authLogoutReporting
        self.persistSecret = persistSecret
        self.companionClient = companionClient
        self.locationStream = locationStream
        self.helmetDiscovery = helmetDiscovery
        self.monotonicNow = monotonicNow
        self.wallClock = wallClock
        self.schedule = schedule
        self.voiceActions = voiceActions

        let initialRelayURL = defaults.string(forKey: Keys.relayURL) ?? Self.defaultRelayURL
        relayURL = initialRelayURL
        let offer = Self.rememberedRelayOffer(in: defaults, for: initialRelayURL)
        relayOfferKnown = offer.known
        relayHasTextChat = offer.textChat
        relayHasReadAloud = offer.readAloud
        authToken = initialAuthToken
        // The token and the relay that issued it, from one Keychain record. A
        // session an earlier build kept (the token alone, its relay in
        // UserDefaults or nowhere) is written back as a record at once.
        let restored = StoredSession.restore(
            stored: initialSessionToken,
            defaultsRelay: defaults.string(forKey: Keys.sessionRelay),
            appRelay: initialRelayURL
        )
        committedSessionToken = restored.session.token
        committedSessionRelay = restored.session.relay
        // The old relay entry goes only once the record is safely written: a
        // failed write leaves the earlier form to be read the same way again.
        if restored.migrated,
           persistSecret(Keys.sessionToken, StoredSession.record(token: restored.session.token, relay: restored.session.relay)) {
            defaults.removeObject(forKey: Keys.sessionRelay)
        }
        authUserId = defaults.string(forKey: Keys.authUserId) ?? ""
        authUsername = defaults.string(forKey: Keys.authUsername) ?? ""
        authDisplayName = defaults.string(forKey: Keys.authDisplayName) ?? ""
        authRole = defaults.string(forKey: Keys.authRole) ?? ""
        #if DEBUG
        allowSelfSigned = defaults.object(forKey: Keys.allowSelfSigned) as? Bool ?? Self.defaultAllowSelfSigned
        #else
        allowSelfSigned = false
        #endif
        preferWebRTC = defaults.bool(forKey: Keys.webRTC)
        testingCampaignId = defaults.string(forKey: Keys.testingCampaignId) ?? "release-readiness"
        testingTestCaseId = defaults.string(forKey: Keys.testingTestCaseId) ?? "baseline-live-session"
        testingRunId = defaults.string(forKey: Keys.testingRunId) ?? ""
        testingAssignmentId = defaults.string(forKey: Keys.testingAssignmentId) ?? ""
        crashContactNumber = initialCrashContactNumber
        crashRelayOptIn = defaults.bool(forKey: Keys.crashRelayOptIn)          // default OFF — the privacy carve-out is opt-in
        crashCallTarget = defaults.string(forKey: Keys.crashCallTarget) ?? EmergencyNumber.emergencyServicesTarget
        crashLogOnly = defaults.bool(forKey: Keys.crashLogOnly)
        voiceActions.selectTranscriptOwner(isLoggedIn && !authUserId.isEmpty ? authUserId : nil)

        bindCompanionState(owner: companionGeneration)

        self.helmetDiscovery.onUpdate = { [weak self] helmets in
            self?.onMain { [weak self] in self?.discoveredHelmets = helmets }
        }

        session.crashSettingsProvider = { [weak self] in
            guard let self else { return CrashSettings(contactNumber: nil, relayOptIn: false, logOnly: false) }
            let number = self.crashContactNumber.trimmingCharacters(in: .whitespaces)
            return CrashSettings(
                contactNumber: number.isEmpty ? nil : number,
                relayOptIn: self.crashRelayOptIn,
                logOnly: self.crashLogOnly
            )
        }
    }

    func pairHelmet() {
        onMain { [weak self] in self?.performPairHelmet() }
    }

    /// Ask the relay what it knows, when the app knows nothing.
    ///
    /// Companion state is not persisted, so a relaunched app starts at
    /// `.signedOut` while the relay may still hold a binding, leaving the
    /// rider with nothing to pair to (see the spec for the board's discovery
    /// behaviour once paired). Connecting is enough: the relay syncs the
    /// binding on attach.
    func syncCompanionStateIfNeeded() {
        onMain { [weak self] in self?.performSyncCompanionState() }
    }

    /// Pairs via a discovered helmet's beacon token (Bonjour, Task 11) rather
    /// than the six-digit HUD code — same lifecycle action, different message.
    func pairDiscoveredHelmet(token: String) {
        onMain { [weak self] in self?.performPairDiscoverHelmet(token: token) }
    }

    /// Starts the local-network scan for nearby helmet beacons. Owned by the
    /// pairing section's lifetime — call from `onAppear`; never runs in the
    /// background.
    func startHelmetDiscovery() {
        onMain { [weak self] in self?.helmetDiscovery.start() }
    }

    /// Stops the scan and clears `discoveredHelmets` (via the discovery's own
    /// `onUpdate([])` on stop). Call from the pairing section's `onDisappear`.
    func stopHelmetDiscovery() {
        onMain { [weak self] in self?.helmetDiscovery.stop() }
    }

    /// Rider-facing copy for `companion.error` codes introduced by discovery
    /// pairing; `nil` for codes the existing status/error paths already cover
    /// (e.g. "auth", "connection") so callers can fall back to their copy.
    static func companionErrorCopy(code: String) -> String? {
        switch code {
        case "pair.busy": return L("pair.busy")
        case "pair.declined": return L("pair.declined")
        case "pair.timeout": return L("pair.timeout")
        default: return nil
        }
    }

    func startHelmetRide() {
        onMain { [weak self] in self?.performStartHelmetRide() }
    }

    func stopHelmetRide() {
        onMain { [weak self] in
            self?.performStopHelmetRide()
        }
    }

    func unpairHelmet() {
        onMain { [weak self] in self?.performUnpairHelmet() }
    }

    private func performPairHelmet() {
        dispatchPrecondition(condition: .onQueue(.main))
        let code = pairCode.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !sessionTokenTransitionActive,
              !companionAccountTeardownActive,
              pendingUnpairOwner == nil,
              hasAccountSession,
              isSixASCIIDigitCode(code),
              !rideOwned,
              canPair(from: authoritativeCompanionState) else {
            return
        }

        let owner = advanceCompanionGeneration()
        advanceCompanionStatePublicationEpoch()
        bindCompanionState(owner: owner)
        companionClient.connect(
            relayURL: relayURL.trimmingCharacters(in: .whitespacesAndNewlines),
            sessionToken: relaySessionToken,
            allowSelfSignedTLS: allowSelfSigned
        )
        guard ownsCompanionGeneration(owner), hasAccountSession, !rideOwned else { return }
        pairingSubmissionActive = true
        companionClient.pair(code: code)
    }

    private func performSyncCompanionState() {
        dispatchPrecondition(condition: .onQueue(.main))
        // `.signedOut` is the only state that cannot have come from the relay.
        // Anything else was pushed by it and is either correct or a failure the
        // rider can already act on, so re-syncing would reconnect for nothing.
        guard !sessionTokenTransitionActive,
              !companionAccountTeardownActive,
              pendingUnpairOwner == nil,
              hasAccountSession,
              !rideOwned,
              authoritativeCompanionState == .signedOut else {
            return
        }

        let owner = advanceCompanionGeneration()
        advanceCompanionStatePublicationEpoch()
        bindCompanionState(owner: owner)
        companionClient.connect(
            relayURL: relayURL.trimmingCharacters(in: .whitespacesAndNewlines),
            sessionToken: relaySessionToken,
            allowSelfSignedTLS: allowSelfSigned
        )
        // Nothing follows the connect. The relay answers with `ready`,
        // `helmetOffline`, or `unpaired` — never `paired` — so an `unpaired`
        // answer retires the transport, but a bound answer (`ready` /
        // `helmetOffline`) leaves this socket open: `closePairOnlySocketIfIdle`
        // only fires on a `paired` transport state, which this path can never
        // reach. Closing it properly is a known follow-up that touches the
        // shared pair-only path (see the spec).
    }

    private func performPairDiscoverHelmet(token: String) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard !sessionTokenTransitionActive,
              !companionAccountTeardownActive,
              pendingUnpairOwner == nil,
              hasAccountSession,
              RDKCompanionProtocol.pairDiscoverMessage(token: token) != nil,
              !rideOwned,
              canPair(from: authoritativeCompanionState) else {
            return
        }

        let owner = advanceCompanionGeneration()
        advanceCompanionStatePublicationEpoch()
        bindCompanionState(owner: owner)
        companionClient.connect(
            relayURL: relayURL.trimmingCharacters(in: .whitespacesAndNewlines),
            sessionToken: relaySessionToken,
            allowSelfSignedTLS: allowSelfSigned
        )
        guard ownsCompanionGeneration(owner), hasAccountSession, !rideOwned else { return }
        isAwaitingHelmetConfirm = true
        pairingSubmissionActive = true
        companionClient.pairDiscover(token: token)
    }

    private func performStartHelmetRide() {
        dispatchPrecondition(condition: .onQueue(.main))
        if rideTeardownDepth > 0 || sessionTokenTransitionActive || companionAccountTeardownActive {
            pendingHelmetRideStart = true
            return
        }
        guard pendingUnpairOwner == nil else { return }
        guard hasAccountSession,
              !rideOwned,
              !helmetRideActive,
              canStartRide(from: authoritativeCompanionState) else {
            return
        }
        settleRideTeardownForNewStart()

        let owner = advanceCompanionGeneration()
        rideOwned = true
        helmetRideActive = false
        lastForwardedAt = nil
        fixThrottle.reset()
        lastThrottleEmissionTime = nil
        scheduledFlushTicket = nil
        advanceCompanionStatePublicationEpoch()
        bindCompanionState(owner: owner)
        bindLocationStream(owner: owner)

        companionClient.connect(
            relayURL: relayURL.trimmingCharacters(in: .whitespacesAndNewlines),
            sessionToken: relaySessionToken,
            allowSelfSignedTLS: allowSelfSigned
        )
        guard ownsRide(owner), canContinueStart(from: authoritativeCompanionState) else {
            abortOwnedStart(owner: owner, clientRideStarted: false)
            return
        }

        companionClient.startRide()
        guard ownsRide(owner), canContinueStart(from: authoritativeCompanionState) else {
            abortOwnedStart(owner: owner, clientRideStarted: true)
            return
        }

        let foregroundStartAccepted = locationStream.startFromForeground()
        guard ownsRide(owner), canContinueStart(from: authoritativeCompanionState) else {
            abortOwnedStart(owner: owner, clientRideStarted: true)
            return
        }
        guard foregroundStartAccepted,
              companionPermission != .denied,
              companionPermission != .reduced else {
            terminateOwnedRide(sendStop: true)
            return
        }

        helmetRideActive = true
    }

    private func performStopHelmetRide() {
        dispatchPrecondition(condition: .onQueue(.main))
        if rideTeardownDepth > 0 || sessionTokenTransitionActive || companionAccountTeardownActive {
            pendingHelmetRideStart = false
            return
        }
        guard rideOwned || helmetRideActive else { return }
        terminateOwnedRide(sendStop: true, resumePendingStart: true)
    }

    private func performUnpairHelmet() {
        dispatchPrecondition(condition: .onQueue(.main))
        guard pendingUnpairOwner == nil,
              !sessionTokenTransitionActive,
              !companionAccountTeardownActive,
              hasAccountSession,
              canUnpair(from: authoritativeCompanionState) || rideOwned else {
            return
        }
        let pairOnlySocketWasClosed: Bool
        if case .paired = authoritativeCompanionState {
            pairOnlySocketWasClosed = !rideOwned && !helmetRideActive
        } else {
            pairOnlySocketWasClosed = false
        }

        let shouldStopRide = rideOwned || helmetRideActive
        let owner = invalidateRideWithoutSocketStop()
        pendingUnpairOwner = owner
        pendingUnpairSendOwner = nil
        pendingUnpairPhase = .stoppingLocation
        rideTeardownDepth += 1
        locationStream.stop()
        rideTeardownDepth -= 1
        pendingHelmetRideStart = false
        guard ownsPendingUnpair(owner),
              hasAccountSession || companionAccountTeardownActive else {
            cancelPendingUnpairTransaction()
            return
        }

        if shouldStopRide {
            pendingUnpairPhase = .stoppingCompanion
            companionClient.stopRide { [weak self] result in
                self?.onMain { [weak self] in
                    self?.handleUnpairStopResult(
                        result,
                        owner: owner,
                        reconnectBeforeUnpair: false
                    )
                }
            }
        } else if companionAccountTeardownActive {
            cancelPendingUnpairTransaction()
            finishCompanionAccountTeardown()
        } else {
            continueUnpair(owner: owner, reconnectBeforeUnpair: pairOnlySocketWasClosed)
        }
    }

    private func handleUnpairStopResult(
        _ result: CompanionActionResult,
        owner: Int,
        reconnectBeforeUnpair: Bool
    ) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard ownsPendingUnpair(owner) else { return }
        if companionAccountTeardownActive {
            cancelPendingUnpairTransaction()
            finishCompanionAccountTeardown()
            return
        }
        guard result == .accepted, canSendUnpair(from: authoritativeCompanionState) else {
            cancelPendingUnpairTransaction()
            return
        }
        continueUnpair(owner: owner, reconnectBeforeUnpair: reconnectBeforeUnpair)
    }

    private func continueUnpair(owner: Int, reconnectBeforeUnpair: Bool) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard ownsPendingUnpair(owner), hasAccountSession else { return }
        if reconnectBeforeUnpair {
            advanceCompanionStatePublicationEpoch()
            bindCompanionState(owner: owner)
            companionClient.connect(
                relayURL: relayURL.trimmingCharacters(in: .whitespacesAndNewlines),
                sessionToken: relaySessionToken,
                allowSelfSignedTLS: allowSelfSigned
            )
            guard ownsPendingUnpair(owner), hasAccountSession else { return }
        }
        guard canSendUnpair(from: authoritativeCompanionState) else {
            cancelPendingUnpairTransaction()
            return
        }
        pendingUnpairPhase = .sendingUnpair
        pendingUnpairSendOwner = owner
        companionClient.unpair { [weak self] result in
            self?.onMain { [weak self] in self?.finishUnpair(result, owner: owner) }
        }
    }

    private func finishUnpair(_ result: CompanionActionResult, owner: Int) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard ownsPendingUnpair(owner),
              pendingUnpairSendOwner == owner,
              pendingUnpairPhase == .sendingUnpair else {
            return
        }
        cancelPendingUnpairTransaction()
        guard result == .accepted, canCompleteUnpair(from: authoritativeCompanionState) else { return }
        pairCode = ""
    }

    private func bindCompanionState(owner: Int) {
        let publicationEpoch = companionStatePublicationEpoch
        companionClient.onState = { [weak self] state in
            self?.onMain { [weak self] in
                self?.handleCompanionState(
                    state,
                    owner: owner,
                    publicationEpoch: publicationEpoch
                )
            }
        }
    }

    private func bindLocationStream(owner: Int) {
        locationStream.onPermission = { [weak self] permission in
            self?.onMain { [weak self] in self?.handlePermission(permission, owner: owner) }
        }
        locationStream.onFix = { [weak self] location in
            self?.onMain { [weak self] in self?.handleLocation(location, owner: owner) }
        }
    }

    private func handleCompanionState(
        _ state: CompanionConnectionState,
        owner: Int,
        publicationEpoch: Int
    ) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard ownsCompanionGeneration(owner),
              ownsCompanionStatePublicationEpoch(publicationEpoch) else {
            return
        }
        if !hasAccountSession, state != .signedOut { return }

        publishCompanionState(
            state,
            owner: owner,
            publicationEpoch: publicationEpoch
        ) { [weak self] in
            self?.handleCommittedCompanionState(state)
        }
    }

    private func handleCommittedCompanionState(_ state: CompanionConnectionState) {
        dispatchPrecondition(condition: .onQueue(.main))
        if resolvesPairingAction(state) {
            isAwaitingHelmetConfirm = false
            // A rider-initiated pairing that reached a binding consumes the
            // typed code. Leaving it in the field arms a replay: a
            // disconnected app is not `.paired`, so the pairing controls
            // re-enable, and each tap re-pairs an already-bound helmet with a
            // stale code — the relay answers `pair.code` and the client drops
            // the socket (bench 2026-08-12: five such cycles in 54 s).
            // Scoped to an in-flight submission so an ordinary status resync
            // never wipes what the rider is typing, and to a bound outcome so
            // a rejected code stays put to be corrected.
            if pairingSubmissionActive {
                pairingSubmissionActive = false
                if isBound(state) { pairCode = "" }
            }
        }

        let terminalState = isCompanionTerminal(state)
        if interruptsCompanionAction(state) {
            if companionAccountTeardownActive {
                switch pendingUnpairPhase {
                case .stoppingLocation:
                    return
                case .stoppingCompanion:
                    finishJoinedUnpairAccountTeardown()
                    return
                case .sendingUnpair, nil:
                    break
                }
                if companionAccountStopOwner != nil || rideTeardownPhase != nil {
                    companionAccountStopOwner = nil
                    settleRideTeardown()
                    finishCompanionAccountTeardown()
                    return
                }
            } else if rideTeardownPhase != nil {
                settleRideTeardown()
            }
        }

        if terminalState {
            settleRideTeardown()
        }

        switch state {
        case .failed(code: "auth", detail: _):
            if rideOwned || helmetRideActive {
                terminateOwnedRide(sendStop: true)
            } else {
                let replacementOwner = advanceCompanionGeneration()
                bindCompanionState(owner: replacementOwner)
            }
        case .unpaired:
            if let owner = pendingUnpairOwner,
               pendingUnpairSendOwner == owner,
               pendingUnpairPhase == .sendingUnpair,
               ownsPendingUnpair(owner) {
                cancelPendingUnpairTransaction()
                pairCode = ""
            } else if pendingUnpairOwner != nil {
                cancelPendingUnpairTransaction()
            }
            if rideOwned || helmetRideActive {
                terminateOwnedRide(sendStop: true)
            }
        default:
            if case .failed = state {
                cancelPendingUnpairTransaction()
            }
            break
        }
    }

    private func handlePermission(_ permission: CompanionLocationPermission, owner: Int) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard ownsRide(owner) else { return }
        companionPermission = permission
        guard ownsRide(owner) else { return }
        if permission == .denied || permission == .reduced {
            terminateOwnedRide(sendStop: true)
        }
    }

    /// How old a fix may be before the phone stops bothering to send it.
    ///
    /// The relay drops anything past its own staleness window with
    /// `location.timestamp`, so forwarding a stale fix spends the rider's
    /// per-second rate budget on a rejection. Kept well inside that window so
    /// transit time can never push an otherwise-good fix over the line, and
    /// far above the ~1 s cadence of live updates so only genuinely cached
    /// samples are caught.
    private static let maximumFixAge: TimeInterval = 5

    private func handleLocation(_ location: CLLocation, owner: Int) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard ownsRide(owner), helmetRideActive, companionPermission == .precise else { return }

        // CoreLocation's first callbacks after a cold start routinely deliver a
        // CACHED fix minutes old — on the 2026-08-12 bench that was two sends,
        // two relay rejections, and then nothing. A negative age (a fix stamped
        // ahead of this clock) is left to the relay, which owns that boundary.
        let age = wallClock().timeIntervalSince(location.timestamp)
        guard age.isFinite, age <= Self.maximumFixAge else { return }

        let now = monotonicNow()
        guard ownsRide(owner) else { return }
        if let fix = fixThrottle.accept(location, now: now) {
            scheduledFlushTicket = nil
            lastThrottleEmissionTime = now
            forward(fix, owner: owner)
            return
        }

        guard now.isFinite,
              let lastThrottleEmissionTime,
              now >= lastThrottleEmissionTime,
              scheduledFlushTicket == nil else {
            return
        }
        scheduleNewestFlush(owner: owner, delay: max(0, 1 - (now - lastThrottleEmissionTime)))
    }

    private func scheduleNewestFlush(owner: Int, delay: TimeInterval) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard ownsRide(owner), scheduledFlushTicket == nil else { return }
        nextFlushTicket &+= 1
        let ticket = nextFlushTicket
        scheduledFlushTicket = ticket
        schedule({ [weak self] in
            self?.onMain { [weak self] in self?.flushNewest(owner: owner, ticket: ticket) }
        }, delay)
    }

    private func flushNewest(owner: Int, ticket: Int) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard ownsRide(owner), scheduledFlushTicket == ticket else { return }
        let now = monotonicNow()
        guard now.isFinite, let lastEmissionTime = lastThrottleEmissionTime else {
            scheduledFlushTicket = nil
            return
        }
        let elapsed = now - lastEmissionTime
        if elapsed < 1 {
            scheduledFlushTicket = nil
            scheduleNewestFlush(owner: owner, delay: max(0, 1 - elapsed))
            return
        }
        scheduledFlushTicket = nil
        guard ownsRide(owner), let fix = fixThrottle.flushNewest(now: now) else { return }
        lastThrottleEmissionTime = now
        forward(fix, owner: owner)
    }

    private func forward(_ fix: CompanionFix, owner: Int) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard ownsRide(owner), helmetRideActive, companionPermission == .precise else { return }
        companionClient.sendLatest(fix)
        guard ownsRide(owner), helmetRideActive else { return }
        let forwardedAt = wallClock()
        guard ownsRide(owner), helmetRideActive else { return }
        lastForwardedAt = forwardedAt
    }

    @discardableResult
    private func terminateOwnedRide(sendStop: Bool, resumePendingStart: Bool = false) -> Int {
        dispatchPrecondition(condition: .onQueue(.main))
        let owner = advanceCompanionGeneration()
        rideOwned = false
        helmetRideActive = false
        fixThrottle.reset()
        lastThrottleEmissionTime = nil
        scheduledFlushTicket = nil
        locationStream.onFix = nil
        locationStream.onPermission = nil
        bindCompanionState(owner: owner)

        rideTeardownOwner = owner
        rideTeardownPhase = .stoppingLocation
        rideTeardownDepth += 1
        defer {
            rideTeardownDepth -= 1
            if rideTeardownDepth == 0 {
                let shouldResume = resumePendingStart && pendingHelmetRideStart
                pendingHelmetRideStart = false
                if shouldResume { performStartHelmetRide() }
            }
        }
        locationStream.stop()
        guard ownsCompanionGeneration(owner) else {
            if rideTeardownOwner == owner {
                rideTeardownOwner = nil
                rideTeardownPhase = nil
            }
            return owner
        }
        if sendStop {
            rideTeardownPhase = .stoppingCompanion
            companionClient.stopRide { [weak self] _ in
                self?.onMain { [weak self] in self?.handleRideTeardownStop(owner: owner) }
            }
        } else {
            rideTeardownOwner = nil
            rideTeardownPhase = nil
            if companionAccountTeardownActive {
                finishCompanionAccountTeardown()
            }
        }
        return owner
    }

    private func handleRideTeardownStop(owner: Int) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard rideTeardownOwner == owner else { return }
        settleRideTeardown()
        if companionAccountTeardownActive {
            finishCompanionAccountTeardown()
        }
    }

    private func settleRideTeardownForNewStart() {
        guard rideTeardownPhase != nil else { return }
        settleRideTeardown()
    }

    private func settleRideTeardown() {
        rideTeardownOwner = nil
        rideTeardownPhase = nil
    }

    private func abortOwnedStart(owner: Int, clientRideStarted: Bool) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard ownsRide(owner) else { return }
        if clientRideStarted {
            terminateOwnedRide(sendStop: true)
        } else {
            _ = invalidateRideWithoutSocketStop()
        }
    }

    @discardableResult
    private func invalidateRideWithoutSocketStop() -> Int {
        let owner = advanceCompanionGeneration()
        rideOwned = false
        helmetRideActive = false
        fixThrottle.reset()
        lastThrottleEmissionTime = nil
        scheduledFlushTicket = nil
        locationStream.onFix = nil
        locationStream.onPermission = nil
        bindCompanionState(owner: owner)
        return owner
    }

    private func endCompanionAccountSession() {
        dispatchPrecondition(condition: .onQueue(.main))
        guard !companionAccountTeardownActive else { return }
        companionAccountTeardownActive = true
        advanceCompanionStatePublicationEpoch()
        bindCompanionState(owner: companionGeneration)

        switch pendingUnpairPhase {
        case .stoppingLocation, .stoppingCompanion:
            return
        case .sendingUnpair:
            cancelPendingUnpairTransaction()
            finishCompanionAccountTeardown()
            return
        case nil:
            break
        }

        if rideTeardownPhase != nil {
            return
        }

        let shouldStopCompanion = rideOwned || helmetRideActive
        let owner = invalidateRideWithoutSocketStop()
        companionAccountStopOwner = shouldStopCompanion ? owner : nil
        locationStream.stop()
        guard companionAccountTeardownActive else { return }

        if shouldStopCompanion {
            companionClient.stopRide { [weak self] _ in
                self?.onMain { [weak self] in self?.handleCompanionAccountStop(owner: owner) }
            }
        } else {
            finishCompanionAccountTeardown()
        }
    }

    private func handleCompanionAccountStop(owner: Int) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard companionAccountTeardownActive, companionAccountStopOwner == owner else { return }
        companionAccountStopOwner = nil
        finishCompanionAccountTeardown()
    }

    private func finishCompanionAccountTeardown() {
        dispatchPrecondition(condition: .onQueue(.main))
        guard companionAccountTeardownActive else { return }
        companionAccountStopOwner = nil
        cancelPendingUnpairTransaction()
        let owner = advanceCompanionGeneration()
        advanceCompanionStatePublicationEpoch()
        companionClient.disconnect()
        guard ownsCompanionGeneration(owner), companionAccountTeardownActive else { return }
        bindCompanionState(owner: owner)
        publishCompanionState(.signedOut, owner: owner, coalescesIdenticalState: true) { [weak self] in
            self?.finishCompanionAccountTeardownAfterState(owner: owner)
        }
    }

    private func finishCompanionAccountTeardownAfterState(owner: Int) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard ownsCompanionGeneration(owner), companionAccountTeardownActive else { return }
        companionAccountTeardownActive = false
        // This path publishes .signedOut directly (its own completion), bypassing
        // handleCommittedCompanionState's funnel — clear both pairing-action
        // flags here too. `pairingSubmissionActive` matters as much as its
        // sibling: left set, it survives the teardown into an unrelated session,
        // where the next resolving-and-bound state consumes whatever code is in
        // the field by then.
        isAwaitingHelmetConfirm = false
        pairingSubmissionActive = false

        finalizePendingLogout()
        if sessionTokenTransitionActive {
            drainSessionTokenTransition()
        } else {
            pendingHelmetRideStart = false
        }
    }

    private func publishCompanionState(
        _ state: CompanionConnectionState,
        owner: Int,
        publicationEpoch: Int? = nil,
        coalescesIdenticalState: Bool = false,
        completion: @escaping () -> Void = {}
    ) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard ownsCompanionGeneration(owner) else { return }
        let publicationEpoch = publicationEpoch ?? companionStatePublicationEpoch
        guard ownsCompanionStatePublicationEpoch(publicationEpoch) else { return }
        if !hasAccountSession, state != .signedOut { return }
        let terminalState = isCompanionTerminal(state)
        if let companionTerminalAuthority,
           companionTerminalAuthority.epoch == publicationEpoch,
           !terminalState {
            return
        }
        let publishesValue: Bool
        if coalescesIdenticalState {
            if let companionStateAssignmentInProgress {
                publishesValue = companionStateAssignmentInProgress != state
            } else {
                publishesValue = companionState != state
            }
        } else {
            publishesValue = true
        }
        if terminalState {
            companionTerminalAuthority = CompanionTerminalAuthority(epoch: publicationEpoch)
        }
        authoritativeCompanionState = state
        nextCompanionStatePublicationTicket &+= 1
        let publication = CompanionStatePublication(
            ticket: nextCompanionStatePublicationTicket,
            epoch: publicationEpoch,
            state: state,
            publishesValue: publishesValue,
            completion: completion
        )
        newestCompanionStatePublicationTicket = publication.ticket
        pendingCompanionStatePublications.append(publication)
        guard !companionStatePublicationActive else { return }

        companionStatePublicationActive = true
        defer { companionStatePublicationActive = false }
        while !pendingCompanionStatePublications.isEmpty {
            let next = pendingCompanionStatePublications.removeFirst()
            guard ownsCompanionStatePublicationEpoch(next.epoch) else { continue }
            if !hasAccountSession, next.state != .signedOut { continue }

            if next.publishesValue {
                companionStateAssignmentInProgress = next.state
                companionState = next.state
                companionStateAssignmentInProgress = nil
            }
            guard next.ticket == newestCompanionStatePublicationTicket,
                  ownsCompanionStatePublicationEpoch(next.epoch) else {
                continue
            }
            next.completion()
        }
    }

    private struct SessionIntent {
        let token: String
        let relay: String
    }

    private func transitionSessionToken(to newToken: String, relay: String) {
        dispatchPrecondition(condition: .onQueue(.main))
        pendingSessionTokenIntent = SessionIntent(token: newToken, relay: relay)
        if !sessionTokenTransitionActive {
            sessionTokenTransitionActive = true
        }
        drainSessionTokenTransition()
    }

    private func drainSessionTokenTransition() {
        dispatchPrecondition(condition: .onQueue(.main))
        guard sessionTokenTransitionActive,
              !drainingSessionTokenTransition,
              !companionAccountTeardownActive else {
            return
        }

        drainingSessionTokenTransition = true
        defer { drainingSessionTokenTransition = false }
        while sessionTokenTransitionActive, let intent = pendingSessionTokenIntent {
            pendingSessionTokenIntent = nil
            let oldAccount = committedSessionToken.trimmingCharacters(in: .whitespacesAndNewlines)
            let newAccount = intent.token.trimmingCharacters(in: .whitespacesAndNewlines)
            if oldAccount != newAccount, ownsCompanionAccountSession {
                endCompanionAccountSession()
                if companionAccountTeardownActive {
                    if pendingSessionTokenIntent == nil {
                        pendingSessionTokenIntent = intent
                    }
                    return
                }
                guard sessionTokenTransitionActive else { return }
            }
            guard pendingSessionTokenIntent == nil else { continue }
            commitSession(token: intent.token, relay: intent.relay)
        }

        guard sessionTokenTransitionActive, pendingSessionTokenIntent == nil else { return }
        sessionTokenTransitionActive = false
        let shouldStart = pendingHelmetRideStart
        pendingHelmetRideStart = false
        if shouldStart { performStartHelmetRide() }
    }

    /// The token and the relay that issued it change together, in one
    /// Keychain write, so the token is never paired with an address it was not
    /// issued by.
    private func commitSession(token: String, relay: String) {
        committedSessionRelay = relay
        committedSessionToken = token
        _ = persistSecret(Keys.sessionToken, StoredSession.record(token: token, relay: relay))
    }

    private func finalizePendingLogout() {
        dispatchPrecondition(condition: .onQueue(.main))
        guard logoutRequestActive, !companionAccountTeardownActive else { return }

        voiceActions.riderSignedOut(logoutRequestRelayURL, logoutRequestToken)
        if let authLogoutReporting {
            endSessionAtRelay(
                relay: logoutRequestRelayURL, token: logoutRequestToken,
                allowSelfSigned: logoutRequestAllowsSelfSigned, report: authLogoutReporting, attempt: 0
            )
        } else {
            authLogout(logoutRequestRelayURL, logoutRequestToken, logoutRequestAllowsSelfSigned)
        }
        pendingSessionTokenIntent = nil
        sessionTokenTransitionActive = false
        commitSession(token: "", relay: "")
        authUserId = ""
        authUsername = ""
        authDisplayName = ""
        authRole = ""
        loginError = nil
        if !logoutRequestElsewhere {
            pendingHandsFreeRetry = false
            pendingHelmetRideStart = false
            voiceActions.selectTranscriptOwner(nil)
            if voiceActions.isHandsFree() { voiceActions.stop() }
        }

        logoutRequestActive = false
        logoutRequestElsewhere = false
        logoutRequestRelayURL = ""
        logoutRequestToken = ""
        logoutRequestAllowsSelfSigned = false
    }

    /// How long after each failed try the rider's sign-out is tried again at
    /// its relay, while the app runs. The token is held only in this closure
    /// chain, never written back.
    static let logoutRetryDelays: [TimeInterval] = [30, 120, 600]

    /// Ends the session at its relay. When the relay cannot be reached the
    /// rider is told the session there ends when it expires, and it is tried
    /// again a few times while the app runs.
    private func endSessionAtRelay(relay: String, token: String, allowSelfSigned: Bool,
                                   report: @escaping AuthLogoutReporting, attempt: Int) {
        report(relay, token, allowSelfSigned) { [weak self] reached in
            guard let self else { return }
            let key = AuthClient.relayOrigin(relay) ?? relay
            if reached {
                if attempt > 0 { self.signOutNotices[key] = nil }
                return
            }
            if attempt == 0 {
                self.signOutNotices[key] = L("set.signOut.unreached", ("host", Self.displayHost(relay)))
            }
            guard attempt < Self.logoutRetryDelays.count else { return }
            self.schedule({ [weak self] in
                self?.endSessionAtRelay(relay: relay, token: token, allowSelfSigned: allowSelfSigned,
                                        report: report, attempt: attempt + 1)
            }, Self.logoutRetryDelays[attempt])
        }
    }

    /// Host and port of a relay as the account rows show it. An
    /// internationalised host shows as punycode (xn--…), as URL gives it:
    /// that form cannot be made to look like another host.
    static func displayHost(_ relay: String) -> String {
        guard let base = AuthClient.authBaseURL(fromRelay: relay)?.absoluteString,
              let range = base.range(of: "://") else { return relay }
        return String(base[range.upperBound...])
    }

    private func advanceCompanionGeneration() -> Int {
        companionGeneration &+= 1
        if let pendingUnpairOwner, pendingUnpairOwner != companionGeneration {
            cancelPendingUnpairTransaction()
        }
        return companionGeneration
    }

    private func ownsCompanionGeneration(_ owner: Int) -> Bool {
        companionGeneration == owner
    }

    private func advanceCompanionStatePublicationEpoch() {
        companionStatePublicationEpoch &+= 1
        companionTerminalAuthority = nil
    }

    private func ownsCompanionStatePublicationEpoch(_ epoch: Int) -> Bool {
        companionStatePublicationEpoch == epoch
    }

    private func ownsRide(_ owner: Int) -> Bool {
        rideOwned && ownsCompanionGeneration(owner)
    }

    private func ownsPendingUnpair(_ owner: Int) -> Bool {
        pendingUnpairOwner == owner && ownsCompanionGeneration(owner)
    }

    private func cancelPendingUnpairTransaction() {
        pendingUnpairOwner = nil
        pendingUnpairSendOwner = nil
        pendingUnpairPhase = nil
    }

    private func finishJoinedUnpairAccountTeardown() {
        cancelPendingUnpairTransaction()
        finishCompanionAccountTeardown()
    }

    private func interruptsCompanionAction(_ state: CompanionConnectionState) -> Bool {
        if state == .unpaired { return true }
        if case .failed = state { return true }
        return false
    }

    /// States and errors that RESOLVE a pairing action (code or discovery) one
    /// way or another, so the 等待头盔确认 row may stop waiting.
    ///
    /// `.connecting` and `.unpaired` are not resolutions: after a discovery tap
    /// the wire order is the transport's own `.connecting` and then the relay's
    /// attach-time `unpaired` sync for the still-unbound account — both land
    /// about a second into the helmet's 30 s confirm window. (The client defers
    /// that sync while a bind attempt is pending, so it normally never commits
    /// here at all; this funnel stays honest either way.)
    private func resolvesPairingAction(_ state: CompanionConnectionState) -> Bool {
        switch state {
        case .connecting, .unpaired:
            return false
        case .signedOut, .paired, .helmetOffline, .ready, .sharing, .failed:
            return true
        }
    }

    /// The helmet is bound as far as the relay is concerned.
    private func isBound(_ state: CompanionConnectionState) -> Bool {
        switch state {
        case .paired, .helmetOffline, .ready, .sharing:
            return true
        case .signedOut, .connecting, .unpaired, .failed:
            return false
        }
    }

    private func isCompanionTerminal(_ state: CompanionConnectionState) -> Bool {
        if state == .unpaired { return true }
        if case let .failed(code, _) = state { return code == "auth" }
        return false
    }

    /// A session the current relay issued: the only one the companion socket presents.
    private var hasAccountSession: Bool { isLoggedIn }

    private var ownsCompanionAccountSession: Bool {
        rideOwned || helmetRideActive || authoritativeCompanionState != .signedOut
    }

    private func canPair(from state: CompanionConnectionState) -> Bool {
        switch state {
        case .signedOut, .unpaired:
            return true
        case let .failed(code, _):
            return code != "auth"
        default:
            return false
        }
    }

    private func canStartRide(from state: CompanionConnectionState) -> Bool {
        switch state {
        case .paired, .ready:
            return true
        // Recovering from a dropped transport (board reboot, relay restart,
        // network blip). `connect()` reopens the socket and the relay replays
        // the authoritative binding, so `canContinueStart` still refuses if the
        // helmet turns out to be genuinely unpaired. An auth failure stays
        // terminal — only a fresh login clears it.
        case let .failed(code, _):
            return code != "auth"
        default:
            return false
        }
    }

    private func canContinueStart(from state: CompanionConnectionState) -> Bool {
        switch state {
        case .paired, .connecting, .ready, .sharing:
            return true
        default:
            return false
        }
    }

    private func canUnpair(from state: CompanionConnectionState) -> Bool {
        switch state {
        case .paired, .helmetOffline, .ready, .sharing:
            return true
        default:
            return false
        }
    }

    private func canSendUnpair(from state: CompanionConnectionState) -> Bool {
        switch state {
        case .signedOut, .failed:
            return false
        default:
            return true
        }
    }

    private func canCompleteUnpair(from state: CompanionConnectionState) -> Bool {
        canSendUnpair(from: state) || state == .unpaired
    }

    private func isSixASCIIDigitCode(_ code: String) -> Bool {
        let scalars = code.unicodeScalars
        return scalars.count == 6 && scalars.allSatisfy { (48...57).contains($0.value) }
    }

    private func onMain(_ work: @escaping () -> Void) {
        if Thread.isMainThread {
            work()
        } else {
            DispatchQueue.main.async(execute: work)
        }
    }

    /// One toggle, like the web HUD's 开启免提 / 结束免提 button. On iOS, microphone
    /// (and best-effort location) permission prompts are surfaced by the system on
    /// first use; background audio keeps the session alive when backgrounded.
    func toggleHandsFree() {
        if shouldStopHandsFreeSession(handsFree: session.state.handsFree) {
            session.stop()
        } else {
            pendingHandsFreeRetry = false
            if relaySetupProblem(relayURL: relayURL) == .notConfigured {
                relaySetupRequired = true
                return
            }
            relaySetupRequired = false
            refreshRelayHealth()
            session.start(url: relayURL.trimmingCharacters(in: .whitespacesAndNewlines),
                          authToken: effectiveToken,
                          allowSelfSignedTls: allowSelfSigned,
                          testerId: handsFreeTesterId,
                          testingCampaignId: testingCampaignId,
                          testingTestCaseId: testingTestCaseId,
                          testingRunId: testingRunId,
                          testingAssignmentId: testingAssignmentId,
                          preferWebRTC: preferWebRTC)
        }
    }

    /// Sends a message typed in Chat when no voice session runs: the first one connects a text chat.
    /// Returns whether it was taken (the field clears); a refusal leaves the words in the field.
    func sendTextChat(_ text: String) -> Bool {
        if relaySetupProblem(relayURL: relayURL) == .notConfigured {
            relaySetupRequired = true
            return false
        }
        let sent = session.sendTextChatMessage(
            text,
            url: relayURL.trimmingCharacters(in: .whitespacesAndNewlines),
            authToken: effectiveToken,
            allowSelfSignedTls: allowSelfSigned
        )
        if case .success = sent { return true }
        return false
    }

    /// The speaker on a reply: it is read in Max's voice by the relay the app is signed in to.
    func toggleReadAloud(_ item: TranscriptItem) {
        session.toggleReadAloud(item, relay: ReadAloudRelay(
            url: relayURL.trimmingCharacters(in: .whitespacesAndNewlines),
            authToken: effectiveToken,
            allowSelfSignedTls: allowSelfSigned
        ))
    }

    /// Tap to retry on a message that did not go.
    func retryTextChat(_ id: UUID) {
        _ = session.retryTextChatMessage(
            id: id,
            url: relayURL.trimmingCharacters(in: .whitespacesAndNewlines),
            authToken: effectiveToken,
            allowSelfSignedTls: allowSelfSigned
        )
    }

    /// Mutes/unmutes the mic mid-session (bottom mute control).
    func toggleMute() { session.toggleMute() }

    /// A name in the contact field resolves to its number via Contacts, the
    /// same resolver the dial action uses. Numbers pass through untouched.
    func resolveCrashContactIfNeeded() {
        let raw = crashContactNumber.trimmingCharacters(in: .whitespaces)
        guard !raw.isEmpty, raw.rangeOfCharacter(from: .decimalDigits) == nil else { return }
        Task { @MainActor in
            let resolver = SystemContactResolver()
            guard await resolver.isAuthorized(), let number = await resolver.number(matching: raw) else { return }
            self.crashContactNumber = number
        }
    }

    /// Empties the conversation log and its persisted copy (设置 → 诊断 → 清空).
    func clearTranscript() { session.clearTranscript() }

    /// Tester flags a bad turn in the captions overlay (字幕 → 有问题?).
    func flagTurn(_ item: TranscriptItem, reason: String) {
        session.sendTurnFeedback(item: item, reason: reason)
    }

    func setVoiceGender(_ gender: VoiceGender) { session.setVoiceGender(gender) }
    func setVoicePersonality(_ personality: VoicePersonality) { session.setVoicePersonality(personality) }
    func setRideMode(_ mode: RideMode) { session.setRideMode(mode) }
    func setScenario(_ scenario: DemoScenario) { session.setScenario(scenario) }
    func setGuidedDemo(_ enabled: Bool) { session.setGuidedDemo(enabled) }

    /// Exports the conversation log as JSON to a temp file and triggers the share
    /// sheet — the iOS counterpart of exportTranscriptLog's file download.
    func exportTranscript() {
        let transcript = session.state.transcript
        guard !transcript.isEmpty else { return }

        let json = session.buildTranscriptExport()
        let formatter = DateFormatter()
        formatter.dateFormat = "yyyy-MM-dd'T'HH-mm-ss"
        formatter.locale = Locale(identifier: "en_US_POSIX")
        let stamp = formatter.string(from: Date())

        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("exports", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let file = dir.appendingPathComponent("max-session-log-\(stamp).json")
        do {
            try json.data(using: .utf8)?.write(to: file)
            exportFile = ExportFile(url: file)
        } catch {
            // Best-effort; nothing to share on failure.
        }
    }
}
