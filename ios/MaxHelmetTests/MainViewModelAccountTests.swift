import CoreLocation
import XCTest
@testable import MaxHelmet

/// The login session belongs to the relay that issued it: it is presented
/// only there, and ended there.
@MainActor
final class MainViewModelAccountTests: XCTestCase {
    private let issuer = "wss://relay-a.example.com/agent"
    private let other = "wss://relay-b.example.com/agent"

    private var suiteName = ""
    private var defaults: UserDefaults!
    private var logouts: [(relay: String, token: String)] = []
    private var logins: [String] = []
    private var companion: RecordingCompanionClient!
    private var secretWrites: [(account: String, value: String)] = []
    private var handsFree = false
    private var stops = 0
    private var ownerSelections: [String?] = []
    private var accountChanges = 0
    private var accepted: [(relay: String, token: String)] = []
    private var signedOut: [(relay: String, token: String)] = []
    private var persistSucceeds = true
    private var scheduled: [(callback: () -> Void, delay: TimeInterval)] = []
    /// Set to report whether each logout reached its relay.
    private var logoutReaches: [Bool]?
    /// Set instead to say, per relay, whether a logout reaches it.
    private var logoutReachable: ((String) -> Bool)?
    private var reportedLogouts: [(relay: String, token: String)] = []
    private var signInRestarts = true
    private var appActive = true
    private var resumes = 0
    /// What the session says the sign-in is asked for because it was refused.
    private var refusedCredential: (relay: String, token: String)?

    override func setUp() {
        super.setUp()
        suiteName = "MainViewModelAccountTests.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)
        logouts = []
        logins = []
        companion = RecordingCompanionClient()
        secretWrites = []
        handsFree = false
        stops = 0
        ownerSelections = []
        accountChanges = 0
        accepted = []
        signedOut = []
        persistSucceeds = true
        scheduled = []
        logoutReaches = nil
        logoutReachable = nil
        reportedLogouts = []
        signInRestarts = true
        appActive = true
        resumes = 0
        refusedCredential = nil
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: suiteName)
        super.tearDown()
    }

    /// What was typed in Chat and not sent is kept across closing the card, but never goes to another account.
    func testChatDraftIsClearedWhenTheAccountChanges() {
        let model = makeModel()
        model.chatDraft.text = "typed while signed out"
        model.authUserId = "11111111-1111-4111-8111-111111111111"
        XCTAssertEqual(model.chatDraft.text, "typed while signed out", "the first sign-in keeps what was typed")
        model.authUserId = "22222222-2222-4222-8222-222222222222"
        XCTAssertEqual(model.chatDraft.text, "", "another account does not read it")
        model.chatDraft.text = "again"
        model.authUserId = ""
        XCTAssertEqual(model.chatDraft.text, "", "signing out clears it")
    }

    private func makeModel(initialSessionToken: String = "") -> MainViewModel {
        MainViewModel(
            defaults: defaults,
            initialAuthToken: "",
            initialSessionToken: initialSessionToken,
            companionClient: companion,
            locationStream: IdleAccountLocationStream(),
            helmetDiscovery: IdleAccountDiscovery(),
            authLogin: { [unowned self] relay, username, _, _, completion in
                self.logins.append(relay)
                let token = AuthClient.sameRelay(relay, self.issuer) ? "tA" : "tB"
                completion(.success(AuthClient.Login(
                    token: token,
                    user: AuthClient.User(id: "u-\(token)", username: username, displayName: username, role: "tester")
                )))
            },
            authLogout: { [unowned self] relay, token, _ in self.logouts.append((relay, token)) },
            persistSecret: { [unowned self] account, value in
                self.secretWrites.append((account, value))
                return self.persistSucceeds
            },
            authLogoutReporting: logoutReaches == nil && logoutReachable == nil ? nil : { [unowned self] relay, token, _, reached in
                self.reportedLogouts.append((relay, token))
                if let reachable = self.logoutReachable { return reached(reachable(relay)) }
                reached(self.logoutReaches?.isEmpty == false ? self.logoutReaches!.removeFirst() : false)
            },
            monotonicNow: { 0 },
            wallClock: { Date(timeIntervalSince1970: 0) },
            schedule: { [unowned self] callback, delay in self.scheduled.append((callback, delay)) },
            voiceActions: MainViewModelVoiceActions(
                acknowledgeAuthRequired: {},
                selectTranscriptOwner: { [unowned self] in self.ownerSelections.append($0) },
                isHandsFree: { [unowned self] in self.handsFree },
                stop: { [unowned self] in self.stops += 1 },
                accountChanged: { [unowned self] relay, token in
                    self.accountChanges += 1
                    self.accepted.append((relay, token))
                },
                riderSignedOut: { [unowned self] relay, token in self.signedOut.append((relay, token)) },
                signInRestartsHandsFree: { [unowned self] in self.signInRestarts },
                appIsActive: { [unowned self] in self.appActive },
                refusedCredential: { [unowned self] in self.refusedCredential },
                resumeHandsFreeAfterSignIn: { [unowned self] in self.resumes += 1 }
            )
        )
    }

    private func signedInAtIssuer() -> MainViewModel {
        let model = makeModel()
        model.relayURL = issuer
        model.login(username: "rider", password: "secret")
        XCTAssertTrue(model.isLoggedIn)
        return model
    }

    func testTheSameRelayIsTheSameSchemeHostAndPort() {
        XCTAssertTrue(AuthClient.sameRelay("wss://relay.example.com/agent", "https://relay.example.com/other"))
        XCTAssertTrue(AuthClient.sameRelay("wss://relay.example.com/agent", "wss://RELAY.example.com:443/agent"))
        XCTAssertTrue(AuthClient.sameRelay("ws://relay.example.com/agent", "http://relay.example.com:80"))
        XCTAssertFalse(AuthClient.sameRelay("wss://relay.example.com/agent", "ws://relay.example.com/agent"))
        XCTAssertFalse(AuthClient.sameRelay("wss://relay.example.com/agent", "wss://relay.example.com:8443/agent"))
        XCTAssertFalse(AuthClient.sameRelay("wss://relay.example.com/agent", "wss://relay.example.org/agent"))
        XCTAssertFalse(AuthClient.sameRelay("", ""), "never for an invalid address")
        XCTAssertFalse(AuthClient.sameRelay("not a relay", "not a relay"))
    }

    func testAnotherRelaysAddressIsNotHandedTheSession() {
        let model = signedInAtIssuer()
        XCTAssertEqual(model.effectiveToken, "tA")

        model.relayURL = other
        XCTAssertFalse(model.isLoggedIn, "signed in on a relay that did not issue the session")
        XCTAssertEqual(model.effectiveToken, "")
        // The pasted operator token is not bound: it still reaches the socket.
        model.authToken = "operator"
        XCTAssertEqual(model.effectiveToken, "operator")

        // The companion socket is not opened with the session either.
        model.pairCode = "123456"
        model.pairHelmet()
        drainMain()
        XCTAssertTrue(companion.connects.isEmpty, "\(companion.connects)")

        // Back on the issuing relay (another path on the same server), the session is used again.
        model.relayURL = "wss://relay-a.example.com:443/agent2"
        XCTAssertTrue(model.isLoggedIn)
        XCTAssertEqual(model.effectiveToken, "tA")
        model.pairHelmet()
        drainMain()
        XCTAssertEqual(companion.connects.map(\.token), ["tA"])
    }

    func testSigningOutEndsTheSessionAtTheRelayThatIssuedIt() {
        let model = signedInAtIssuer()
        model.relayURL = other

        model.logout()

        XCTAssertEqual(logouts.map(\.relay), [issuer])
        XCTAssertEqual(logouts.map(\.token), ["tA"])
        XCTAssertEqual(model.effectiveToken, "")

        // Relaunched, nobody is signed in on either relay.
        let relaunched = makeModel()
        XCTAssertFalse(relaunched.isLoggedIn)
        relaunched.relayURL = issuer
        XCTAssertFalse(relaunched.isLoggedIn)
    }

    func testALoginOnAnotherRelayEndsTheEarlierSessionWhereItWasIssued() {
        let model = signedInAtIssuer()
        model.relayURL = other
        model.login(username: "rider", password: "secret")

        XCTAssertEqual(logins, [issuer, other])
        XCTAssertTrue(model.isLoggedIn)
        XCTAssertEqual(model.effectiveToken, "tB")
        XCTAssertEqual(logouts.map(\.relay), [issuer])
        XCTAssertEqual(logouts.map(\.token), ["tA"])

        // The session now belongs to the second relay.
        model.relayURL = issuer
        XCTAssertFalse(model.isLoggedIn)
        XCTAssertEqual(model.effectiveToken, "")
    }

    /// The Keychain value the last session commit wrote.
    private var storedSession: String {
        secretWrites.last { $0.account == "auth_session_token" }?.value ?? ""
    }

    func testTheSessionsRelaySurvivesARelaunch() {
        signedInAtIssuer().relayURL = other
        let relaunched = makeModel(initialSessionToken: storedSession)
        XCTAssertEqual(relaunched.relayURL, other)
        XCTAssertFalse(relaunched.isLoggedIn)
        XCTAssertEqual(relaunched.effectiveToken, "")
        relaunched.relayURL = issuer
        XCTAssertTrue(relaunched.isLoggedIn)
        XCTAssertEqual(relaunched.effectiveToken, "tA")
    }

    func testTheTokenAndItsRelayAreKeptInOneRecord() {
        let model = signedInAtIssuer()
        let writes = secretWrites.filter { $0.account == "auth_session_token" }
        XCTAssertEqual(writes.count, 1, "one write holds both")
        let restored = StoredSession.restore(stored: storedSession, defaultsRelay: nil, appRelay: other)
        XCTAssertEqual(restored.session, StoredSession.Session(token: "tA", relay: issuer))
        XCTAssertFalse(restored.migrated)
        XCTAssertNil(defaults.object(forKey: "auth_session_relay"), "nothing of it in UserDefaults")
        model.logout()
        XCTAssertEqual(storedSession, "", "signing out empties the record")
    }

    func testAnEarlierBuildsSessionIsMovedIntoTheRecordOrSignedOut() {
        // The token alone with its relay in UserDefaults: taken as that relay's.
        defaults.set(other, forKey: "relay_url")
        defaults.set(issuer, forKey: "auth_session_relay")
        defaults.set("rider", forKey: "auth_username")
        let model = makeModel(initialSessionToken: "tA")
        XCTAssertFalse(model.isLoggedIn, "it is the issuer's, not the address the app has")
        model.relayURL = issuer
        XCTAssertTrue(model.isLoggedIn)
        XCTAssertEqual(StoredSession.restore(stored: storedSession, defaultsRelay: nil, appRelay: "").session,
                       StoredSession.Session(token: "tA", relay: issuer), "written back as one record")
        XCTAssertNil(defaults.object(forKey: "auth_session_relay"), "the two-place form is gone")

        // What does not add up is signed out.
        let inconsistent = [
            StoredSession.restore(stored: "tA", defaultsRelay: " ", appRelay: issuer),
            StoredSession.restore(stored: #"{"v":1,"token":"tA"}"#, defaultsRelay: issuer, appRelay: issuer),
            StoredSession.restore(stored: #"{"v":1,"token":"","relay":"\#(issuer)"}"#, defaultsRelay: nil, appRelay: issuer),
            StoredSession.restore(stored: #"{"v":1,"token":"tA","relay":""}"#, defaultsRelay: issuer, appRelay: issuer),
            StoredSession.restore(stored: "{not json", defaultsRelay: issuer, appRelay: issuer),
        ]
        for result in inconsistent {
            XCTAssertEqual(result.session, .signedOut)
            XCTAssertTrue(result.migrated, "and the bad record is replaced")
        }
        XCTAssertEqual(StoredSession.restore(stored: "", defaultsRelay: issuer, appRelay: issuer).session, .signedOut)
    }

    func testTheUsernameGoesOnlyToTheRelayThatIssuedTheSession() {
        let model = signedInAtIssuer()
        XCTAssertEqual(model.handsFreeTesterId, "rider")
        model.relayURL = other
        XCTAssertEqual(model.handsFreeTesterId, "", "another relay is not told who the rider is")
    }

    func testASignInTellsTheVoiceSessionTheAccountChanged() {
        _ = signedInAtIssuer()
        XCTAssertEqual(accountChanges, 1)
    }

    func testAnotherRelaysSessionIsShownWithItsOwnSignOut() {
        let model = signedInAtIssuer()
        XCTAssertNil(model.signedInElsewhere)
        model.relayURL = other
        XCTAssertEqual(model.signedInElsewhere, "relay-a.example.com")
        model.relayURL = "wss://relay-a.example.com:8443/agent"
        XCTAssertEqual(model.signedInElsewhere, "relay-a.example.com", "the issuer's address as it was given")
    }

    func testSigningOutOfAnotherRelaysSessionLeavesHandsFreeAndCrashDeliveryHereAlone() {
        let model = signedInAtIssuer()
        model.relayURL = other
        model.authToken = "operator"
        handsFree = true
        ownerSelections = []

        model.logout()

        XCTAssertEqual(logouts.map(\.relay), [issuer], "ended at the relay that issued it")
        XCTAssertEqual(logouts.map(\.token), ["tA"])
        XCTAssertNil(model.signedInElsewhere)
        XCTAssertEqual(model.authUsername, "", "its identity is cleared")
        XCTAssertEqual(stops, 0, "hands-free here keeps going")
        XCTAssertTrue(ownerSelections.isEmpty, "the transcript is not touched")
        XCTAssertEqual(model.effectiveToken, "operator", "what this relay uses is unchanged")
        model.relayURL = issuer
        XCTAssertFalse(model.isLoggedIn)
    }

    func testSigningOutHereStillStopsHandsFree() {
        let model = signedInAtIssuer()
        handsFree = true
        model.logout()
        XCTAssertEqual(stops, 1)
        XCTAssertEqual(ownerSelections.last, .some(nil))
    }

    func testASessionKeptFromBeforeBelongsToTheRelayTheAppHadThen() {
        defaults.set(issuer, forKey: "relay_url")
        defaults.set("rider", forKey: "auth_username")
        defaults.set("u-tA", forKey: "auth_user_id")
        let model = makeModel(initialSessionToken: "tA")
        XCTAssertTrue(model.isLoggedIn)
        XCTAssertEqual(model.effectiveToken, "tA")
        model.relayURL = other
        XCTAssertFalse(model.isLoggedIn)
        XCTAssertEqual(model.effectiveToken, "")
    }

    // MARK: - D3: a refused crash POST never starts a voice session

    func testASignInAskedForByARefusedCrashPostStartsNothing() {
        let model = signedInAtIssuer()
        signInRestarts = false   // the session said: a crash POST was refused
        handsFree = false
        model.handleAuthRequired()
        model.login(username: "rider", password: "secret")
        XCTAssertEqual(resumes, 0, "the microphone stays off")
    }

    func testASignInAfterARefusalThatEndedHandsFreeRestartsIt() {
        let model = signedInAtIssuer()
        signInRestarts = true    // a 1008 or a 401 upgrade ended it
        handsFree = false
        model.handleAuthRequired()
        model.login(username: "rider", password: "secret")
        XCTAssertEqual(resumes, 1)
    }

    func testASignInWithTheAppInTheBackgroundRestartsNothing() {
        let model = signedInAtIssuer()
        signInRestarts = true
        appActive = false
        model.handleAuthRequired()
        model.login(username: "rider", password: "secret")
        XCTAssertEqual(resumes, 0)
    }

    func testASignInTellsTheSessionWhichRelayAcceptedWhichToken() {
        _ = signedInAtIssuer()
        XCTAssertEqual(accepted.map(\.relay), [issuer])
        XCTAssertEqual(accepted.map(\.token), ["tA"])
    }

    func testSigningOutTellsTheSessionTheRiderEndedThatCredential() {
        let model = signedInAtIssuer()
        model.relayURL = other
        model.logout()
        XCTAssertEqual(signedOut.map(\.relay), [issuer])
        XCTAssertEqual(signedOut.map(\.token), ["tA"])
    }

    // MARK: - signing out when the relay cannot be reached

    func testASignOutTheRelayNeverHeardIsToldAndTriedAgainAFewTimes() {
        logoutReaches = [false, false, false, false, false]
        let model = signedInAtIssuer()
        model.relayURL = other
        model.logout()
        XCTAssertNil(model.signedInElsewhere, "signed out here at once")
        XCTAssertEqual(model.signOutNotice, L("set.signOut.unreached", ("host", "relay-a.example.com")))
        var rounds = 0
        while let next = scheduled.first, rounds < 10 {
            scheduled.removeFirst()
            next.callback()
            rounds += 1
        }
        XCTAssertEqual(reportedLogouts.count, 1 + MainViewModel.logoutRetryDelays.count, "bounded")
        XCTAssertEqual(Set(reportedLogouts.map(\.token)), ["tA"])
        XCTAssertFalse(secretWrites.contains { StoredSession.token(in: $0.value) == "tA" && $0.value != secretWrites.first?.value },
                       "the token is never written back")
        XCTAssertEqual(storedSession, "")
    }

    func testASignOutThatReachesTheRelayLaterClearsTheNotice() {
        logoutReaches = [false, true]
        let model = signedInAtIssuer()
        model.logout()
        XCTAssertNotNil(model.signOutNotice)
        scheduled.removeFirst().callback()
        XCTAssertNil(model.signOutNotice)
        XCTAssertTrue(scheduled.isEmpty, "no more tries")
    }

    func testASignOutTheRelayHeardSaysNothingMore() {
        logoutReaches = [true]
        let model = signedInAtIssuer()
        model.logout()
        XCTAssertNil(model.signOutNotice)
        XCTAssertTrue(scheduled.isEmpty)
    }

    /// One notice per relay: an older sign-out that finally reaches its relay
    /// clears its own notice, not a newer one about another relay.
    func testEachRelaysSignOutNoticeIsClearedByItsOwnRetry() {
        var reachable: Set<String> = []
        logoutReachable = { reachable.contains($0) }
        let model = signedInAtIssuer()
        model.logout()
        model.relayURL = other
        model.login(username: "rider", password: "secret")
        model.logout()
        XCTAssertEqual(model.signOutNotice?.contains("relay-a.example.com"), true)
        XCTAssertEqual(model.signOutNotice?.contains("relay-b.example.com"), true)
        reachable = [issuer]
        scheduled.removeFirst().callback()   // A's first retry
        XCTAssertEqual(model.signOutNotice, L("set.signOut.unreached", ("host", "relay-b.example.com")),
                       "B is still not reached")
    }

    // MARK: - a restart held by a sign-in prompt lasts as long as that prompt

    func testClosingTheSignInPromptEndsTheRestartItHeld() {
        let model = signedInAtIssuer()
        signInRestarts = true      // a 1008 ended hands-free
        model.handleAuthRequired()
        XCTAssertTrue(model.showPreferences)
        model.showPreferences = false   // closed without signing in
        model.showPreferences = true    // days later, settings opened by hand
        model.login(username: "rider", password: "secret")
        XCTAssertEqual(resumes, 0, "an unrelated sign-in never opens the microphone")
    }

    func testALaterCrashPostRefusalDoesNotTakeBackTheRestart() {
        let model = signedInAtIssuer()
        signInRestarts = true
        model.handleAuthRequired()
        signInRestarts = false     // a refused crash POST for the same session, prompt still open
        model.handleAuthRequired()
        model.login(username: "rider", password: "secret")
        XCTAssertEqual(resumes, 1)
    }

    func testAnInternationalisedHostShowsAsPunycode() {
        XCTAssertEqual(MainViewModel.displayHost("wss://例子.example/agent"), "xn--fsqu00a.example")
    }

    // MARK: - the stored session

    func testARecordANewerBuildWroteIsLeftAlone() {
        let newer = #"{"relay":"\#(issuer)","token":"tA","v":2}"#
        let restored = StoredSession.restore(stored: newer, defaultsRelay: nil, appRelay: issuer)
        XCTAssertEqual(restored.session, .signedOut)
        XCTAssertFalse(restored.migrated, "not overwritten")
        defaults.set(issuer, forKey: "relay_url")
        let model = makeModel(initialSessionToken: newer)
        XCTAssertFalse(model.isLoggedIn, "signed out here")
        XCTAssertTrue(secretWrites.isEmpty, "the newer build keeps its session")
    }

    func testTheOldRelayEntryStaysWhenTheRecordCouldNotBeWritten() {
        defaults.set(other, forKey: "relay_url")
        defaults.set(issuer, forKey: "auth_session_relay")
        persistSucceeds = false
        _ = makeModel(initialSessionToken: "tA")
        XCTAssertEqual(defaults.string(forKey: "auth_session_relay"), issuer,
                       "the next launch still binds the token to the relay that issued it")
        persistSucceeds = true
        _ = makeModel(initialSessionToken: "tA")
        XCTAssertNil(defaults.object(forKey: "auth_session_relay"), "gone once the record is written")
    }

    func testABareTokenWithNoRelayToBindItToIsSignedOutOnce() {
        let restored = StoredSession.restore(stored: "tA", defaultsRelay: nil, appRelay: "")
        XCTAssertEqual(restored.session, .signedOut)
        XCTAssertTrue(restored.migrated, "decided at migration, written back as signed out")
        defaults.set("", forKey: "relay_url")
        let model = makeModel(initialSessionToken: "tA")
        XCTAssertFalse(model.isLoggedIn)
        XCTAssertEqual(secretWrites.last?.value, "", "nothing is kept for a later run to reconsider")
    }

    /// A stored session whose relay is not a relay address: signed out, its
    /// token cleared, and presented to no relay.
    func testAStoredSessionWithAnUnparseableRelayIsSignedOutAndPresentedNowhere() {
        let garbage = StoredSession.record(token: "tA", relay: "not a relay url")
        defaults.set(issuer, forKey: "relay_url")
        defaults.set("rider", forKey: "auth_username")
        let model = makeModel(initialSessionToken: garbage)
        XCTAssertFalse(model.isLoggedIn)
        XCTAssertNil(model.signedInElsewhere, "no row for a session that is not one")
        XCTAssertEqual(model.effectiveToken, "", "not presented to the app's relay")
        XCTAssertEqual(model.handsFreeTesterId, "")
        XCTAssertEqual(secretWrites.last?.value, "", "and not kept")
        model.relayURL = other
        XCTAssertEqual(model.effectiveToken, "", "nor to another")
        XCTAssertEqual(StoredSession.restore(stored: garbage, defaultsRelay: nil, appRelay: issuer).session, .signedOut)
    }

    func testHealthAndTheLogoCarryNoCredential() throws {
        let health = try XCTUnwrap(RelayHealthClient.healthRequest(relayURL: issuer))
        XCTAssertEqual(health.url?.absoluteString, "https://relay-a.example.com/health")
        XCTAssertNil(health.value(forHTTPHeaderField: "Authorization"))
        XCTAssertEqual(health.allHTTPHeaderFields ?? [:], [:])
        let logo = try XCTUnwrap(RelayHealthClient.logoRequest(relayURL: issuer, path: "/brand/logo"))
        XCTAssertEqual(logo.url?.absoluteString, "https://relay-a.example.com/brand/logo")
        XCTAssertNil(logo.value(forHTTPHeaderField: "Authorization"))
        XCTAssertEqual(logo.allHTTPHeaderFields ?? [:], [:])
    }

    private func drainMain() {
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
    }
}

private final class RecordingCompanionClient: CompanionClientControlling {
    var onState: ((CompanionConnectionState) -> Void)?
    var connects: [(relay: String, token: String)] = []
    func connect(relayURL: String, sessionToken: String, allowSelfSignedTLS: Bool) {
        connects.append((relayURL, sessionToken))
    }
    func pair(code: String) {}
    func pairDiscover(token: String) {}
    func startRide() {}
    func stopRide() {}
    func stopRide(completion: @escaping (CompanionActionResult) -> Void) {}
    func unpair() {}
    func unpair(completion: @escaping (CompanionActionResult) -> Void) {}
    func sendLatest(_ fix: CompanionFix) {}
    func disconnect() {}
}

private final class IdleAccountLocationStream: CompanionLocationStreaming {
    var onFix: ((CLLocation) -> Void)?
    var onPermission: ((CompanionLocationPermission) -> Void)?
    func startFromForeground() -> Bool { false }
    func stop() {}
}

private final class IdleAccountDiscovery: HelmetDiscovering {
    var onUpdate: (([DiscoveredHelmet]) -> Void)?
    func start() {}
    func stop() {}
}

extension MainViewModelAccountTests {
    /// Signing in on another relay ends the earlier session there on purpose:
    /// a refusal of that credential (an owed cancel still carrying it, or the
    /// 1008 the relay sends when it ends it) must never ask for a sign-in, and
    /// the crash controller learns that only as the rider's own sign-out.
    func testALoginThatEndsTheEarlierSessionMarksItEndedByTheRider() {
        let model = signedInAtIssuer()
        model.relayURL = other
        model.login(username: "rider", password: "secret")
        XCTAssertEqual(logouts.map(\.token), ["tA"])
        XCTAssertTrue(signedOut.contains { $0.relay == issuer && $0.token == "tA" },
                      "ended at the relay by the app, and marked as the rider's own: \(signedOut)")
    }

    /// A refusal of a credential that is not the stored session leaves the
    /// session the rider has just signed in with alone.
    func testARefusalOfAnotherCredentialDoesNotSignTheRiderOut() {
        let model = signedInAtIssuer()
        refusedCredential = (issuer, "an-older-token")
        model.handleAuthRequired()
        XCTAssertTrue(model.isLoggedIn, "the stored session was not the one refused")
        refusedCredential = (issuer, "tA")
        model.handleAuthRequired()
        XCTAssertFalse(model.isLoggedIn, "its own refusal ends it")
    }

    /// An owed crash cancel from before a relaunch goes with the credential the
    /// app would present to its relay now.
    func testACrashCancelOwedAtARelayGoesWithTheCredentialTheAppHasForIt() {
        let model = signedInAtIssuer()
        XCTAssertEqual(model.crashCredential(forRelay: issuer), CrashRelayEndpoint(relayURL: issuer, authToken: "tA"))
        XCTAssertEqual(model.crashCredential(forRelay: other).authToken, "", "the session is not handed to another relay")
    }

    // MARK: the relay's health, when the network comes and goes

    /// The health requests a model made, each with the way to answer it and the way to fail it.
    private final class HealthAsks {
        var asks: [(relay: String, answer: (RelayHealth) -> Void, fail: () -> Void)] = []
        func install(on model: MainViewModel) {
            model.healthFetch = { [unowned self] relay, _, answer, fail in self.asks.append((relay, answer, fail)) }
        }
    }

    private func health(textChat: Bool, readAloud: Bool = false) -> RelayHealth {
        var health = RelayHealth()
        health.textChat = textChat
        health.readAloud = readAloud
        return health
    }

    func testAHealthThatDoesNotComeIsAskedForAgainUntilItDoes() {
        let model = makeModel()
        let asked = HealthAsks()
        asked.install(on: model)
        model.relayURL = issuer
        let before = scheduled.count
        model.refreshRelayHealth()
        XCTAssertEqual(asked.asks.count, 1)
        XCTAssertFalse(model.relayUnreachable, "not said before it has failed")

        asked.asks[0].fail()
        XCTAssertTrue(model.relayUnreachable)
        XCTAssertFalse(model.relayHasTextChat)
        XCTAssertEqual(scheduled.count, before + 1)
        XCTAssertEqual(scheduled.last?.delay, 2)
        scheduled.last?.callback()
        XCTAssertEqual(asked.asks.count, 2, "asked again by itself")

        asked.asks[1].fail()
        XCTAssertEqual(scheduled.last?.delay, 5)
        scheduled.last?.callback()
        asked.asks[2].answer(health(textChat: true, readAloud: true))
        XCTAssertTrue(model.relayHasTextChat)
        XCTAssertTrue(model.relayHasReadAloud)
        XCTAssertFalse(model.relayUnreachable)
        XCTAssertEqual(scheduled.count, before + 2, "an answer ends the asking")
        XCTAssertEqual([1, 2, 3, 4, 5, 6, 40].map(healthRetryDelay(afterFailures:)), [2, 5, 10, 20, 30, 30, 30])
    }

    func testAskingAfreshLeavesTheEarlierRetryWithNothingToDo() {
        let model = makeModel()
        let asked = HealthAsks()
        asked.install(on: model)
        model.relayURL = issuer
        model.refreshRelayHealth()
        asked.asks[0].fail()
        let retry = scheduled.last?.callback
        // Chat was opened, say: asked at once, from the start of the sequence.
        model.refreshRelayHealth()
        XCTAssertEqual(asked.asks.count, 2)
        retry?()
        XCTAssertEqual(asked.asks.count, 2, "the old retry does not ask a third time")
        asked.asks[1].fail()
        XCTAssertEqual(scheduled.last?.delay, 2, "the sequence began again")
        // An answer to the request that was replaced is not this relay's news.
        asked.asks[0].answer(health(textChat: true))
        XCTAssertFalse(model.relayHasTextChat)
    }

    func testWhatARelayOfferedIsRememberedForThatRelayOnly() {
        let first = makeModel()
        let asked = HealthAsks()
        asked.install(on: first)
        first.relayURL = issuer
        first.refreshRelayHealth()
        asked.asks[0].answer(health(textChat: true, readAloud: true))

        // The app is opened again with no network: Chat and the speaker are there, and nothing says unreachable.
        let second = makeModel()
        XCTAssertTrue(second.relayHasTextChat)
        XCTAssertTrue(second.relayHasReadAloud)
        let again = HealthAsks()
        again.install(on: second)
        second.refreshRelayHealth()
        again.asks[0].fail()
        XCTAssertTrue(second.relayHasTextChat)
        XCTAssertFalse(second.relayUnreachable, "what it offered is known")
        XCTAssertEqual(scheduled.last?.delay, 2, "and it is still asked again")

        // Another relay is another matter, and going back finds the first one's answer again.
        second.relayURL = other
        XCTAssertFalse(second.relayHasTextChat)
        XCTAssertFalse(second.relayHasReadAloud)
        second.relayURL = issuer
        XCTAssertTrue(second.relayHasTextChat)

        // A relay that now says no is believed, and that is what is remembered.
        second.refreshRelayHealth()
        again.asks.last?.answer(health(textChat: false))
        XCTAssertFalse(second.relayHasTextChat)
        XCTAssertFalse(makeModel().relayHasTextChat)
    }
}
