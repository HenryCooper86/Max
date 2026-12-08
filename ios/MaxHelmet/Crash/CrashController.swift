import CoreLocation
import Foundation

struct CrashSettings {
    var contactNumber: String?
    var relayOptIn: Bool
    var logOnly: Bool
}

enum CrashUIPhase: Equatable {
    case hidden
    case checkIn(sinceT: TimeInterval)
    case alarm(sinceT: TimeInterval)
    case escalated(ackText: String?)
}

/// The glue between the pure CrashEngine and the world: motion samples in,
/// speech/siren/UI/relay events out. Owns nothing safety-critical itself —
/// every decision comes back from CrashEngine as an effect.
@MainActor
final class CrashController {
    struct Lines {
        var checkIn: String { L("crash.line.checkIn") }
        var ackNotified: String { L("crash.ack.notified") }
        var ackFailed: String { L("crash.ack.failed") }
        var ackUnconfigured: String { L("crash.ack.unconfigured") }
        var noAck: String { L("crash.ack.none") }
        var signedOut: String { L("crash.ack.signedOut") }
        var cancelUnconfirmed: String { L("crash.cancel.unconfirmed") }

        /// Every line the phone says during or about an incident. None of
        /// them, heard back by the microphone, may cancel a check-in.
        static let keys = [
            "crash.line.checkIn", "crash.ack.notified", "crash.ack.failed", "crash.ack.unconfigured",
            "crash.ack.none", "crash.ack.signedOut", "crash.cancel.unconfirmed",
        ]
    }

    private let motion: MotionStreaming
    private let locate: (@escaping (CLLocationCoordinate2D?) -> Void) -> Void
    private let speak: (String) -> Void
    private let interruptPlayback: () -> Void
    private let siren: SirenPlayer
    private let send: (String) -> Void
    private let socketReady: () -> Bool
    private let endpoint: () -> CrashRelayEndpoint
    private let post: CrashRelayPost
    private let settings: () -> CrashSettings
    private let now: () -> TimeInterval
    private let tuning: CrashTuning
    private let backgroundTask: CrashBackgroundTasking
    private let ticking: CrashTicking
    private let owedStore: OwedCrashCancelStoring
    private let wallClock: () -> Date
    private let lines = Lines()

    private var state = CrashState.armed
    private var armed = false
    private var tickTimer: CrashTick?
    private let ackTimeoutS: TimeInterval = 10

    /// Everything the phone knows about one escalated incident's delivery, in
    /// one place: where its alert went, whether the relay took it, whether the
    /// rider called it off, how its cancel stands and what the rider was told.
    /// A cancel waiting to go is this record; nothing copies a part of it, so a
    /// fact learnt late (an ack after a refusal, or after the cancel) is seen
    /// by everything that depends on it.
    private final class Incident {
        let id: String
        /// When it escalated, on the controller's clock and on the wall clock.
        var startedAt: TimeInterval = 0
        var startedWall = Date()
        /// When the rider called it off (or it ended otherwise), for retiring the record.
        var endedAt: TimeInterval?
        var cancelSinceWall = Date()
        /// When its own credential was first used (the alert's first send),
        /// in the order of acceptances: only a credential its relay accepted
        /// after that may carry its cancel.
        var firstUseOrder = Int.max
        /// The rider closed the notice about it: it is not kept on disk any more.
        var noticeDismissed = false
        /// Taken up from the last run's record (I12).
        var restored = false
        /// Taken up from the last run before the app had a credential for its
        /// relay: its cancel waits for one.
        var needsCredential = false
        /// The alert as built, once the location answered.
        var alertJson: String?
        /// The relay and credential the alert first went with; every retry goes there.
        var alertEndpoint: CrashRelayEndpoint?
        var alertSentAt: TimeInterval?
        var alertAttempts = 0
        var alertLastAttemptAt: TimeInterval?
        /// A socket gives no answer of its own: after two socket sends with no
        /// `crash.ack`, every later attempt is POSTed too.
        var alertSocketSends = 0
        var alertPostInFlight = false
        /// The alert was sent at least once (socket or POST). One built but
        /// held (refused pair, no POST slot) owes no cancel when called off.
        var alertWentOut = false
        /// The relay answered 400: it could not read the alert, so took nothing.
        var alertRejected = false
        /// An ack for it arrived, by socket or HTTP, at any time: the contact
        /// may have been told, so a cancel is owed whatever happens later.
        var taken = false
        /// Its one answer was said: an ack, or the 400 that stands for a failed one.
        var ackSaid = false
        var signedOutSaid = false
        var noAckShown = false
        /// The rider called it off.
        var cancelled = false
        var cancel = CancelState.none
        var cancelJson = ""
        /// The relay the alert went to, with the credential the cancel goes
        /// with: the alert's, until it is refused and that relay accepts another.
        var cancelEndpoint: CrashRelayEndpoint?
        var cancelSince: TimeInterval = 0
        var cancelAttempts = 0
        var cancelLastAttemptAt: TimeInterval = 0
        var cancelPostInFlight = false
        /// The rider was told the contact may not know the rider is safe.
        var unconfirmedSaid = false

        init(id: String) { self.id = id }
    }

    private enum CancelState: Equatable {
        /// Not called off, or nothing was sent that needs calling off.
        case none
        /// Owed: tried on the alert's cadence until a POST is taken.
        case pending
        /// A POST of it was taken (2xx).
        case landed
        /// Its credential was refused and the relay never took the alert:
        /// not tried again, unless an ack for the alert still arrives.
        case droppedUntaken
        /// The relay answered 400: it cannot read it.
        case rejected
        /// Ten minutes went by without it being taken.
        case givenUp
    }

    /// The incident on screen past its escalation, if any.
    private var active: Incident?
    /// The active incident and every earlier one still to be heard from: its
    /// cancel is owed, a POST of it is out, or an ack for it may still arrive.
    private var incidents: [Incident] = []
    /// Incidents whose rider was told the contact may not know they are safe
    /// and whose cancel has not landed since: their notice is up.
    private var unconfirmedShown: Set<String> = []

    /// Credentials the rider signed out of on purpose. A refusal of one never
    /// asks the rider to sign in again.
    private var endedByRider: Set<CrashRelayEndpoint> = []
    /// Relays that refused the credential presented to them (a 401 or 403 on
    /// any crash POST, a 1008 close, a 401 upgrade). Nothing goes to them with
    /// it, for any incident, until that relay accepts it again: a session
    /// starts on it (`credentialAccepted`) or a crash POST made with it is taken.
    private var refusedEndpoints: Set<CrashRelayEndpoint> = []
    /// When each crash POST of the last minute went. At most 30 go in any
    /// minute, and cancels never take the last 6 of them: an alert is never
    /// held up by older incidents' cancels.
    private var recentPosts: [TimeInterval] = []
    static let postsPerMinute = 30
    static let postsKeptForAlerts = 6

    /// Takes a slot for one crash POST, or says none is free this minute (the
    /// next attempt on the cadence tries again).
    private func takePostSlot(_ route: CrashRelayRoute) -> Bool {
        let current = now()
        recentPosts.removeAll { current - $0 >= 60 }
        let limit = route == .alert ? Self.postsPerMinute : Self.postsPerMinute - Self.postsKeptForAlerts
        guard recentPosts.count < limit else { return false }
        recentPosts.append(current)
        return true
    }
    /// Credentials relays accepted since the oldest incident kept started, the
    /// most recent last, with when: an owed cancel whose own credential is
    /// refused goes with the newest one its relay accepted after its own was
    /// first used, not refused and not signed out of. In memory only.
    private var acceptedCredentials: [(endpoint: CrashRelayEndpoint, at: TimeInterval, order: Int)] = []
    /// Orders acceptances and first uses of a credential, which can share an instant.
    private var eventOrder = 0
    private func nextOrder() -> Int {
        eventOrder += 1
        return eventOrder
    }
    /// At most this many incident records are kept.
    static let maxIncidentRecords = 32
    /// A record whose incident ended this long ago, with nothing owed for it, is dropped.
    static let incidentRecordLifetimeS: TimeInterval = 660
    /// The incidents whose "contact may not know" line is held back while
    /// another incident is open: said once for all of them when it ends.
    private var toldLinesHeld: [String] = []
    /// The incident whose "contact may not know" line was last given to the
    /// synthesizer, and before it every other one whose line was given and
    /// not landed since: a call that cuts the line has the session ask for it
    /// again, and it is said again while any of their notices is still up and
    /// that cancel has not landed.
    private var toldLineGiven: [String] = []
    /// The alert the relay's re-acceptance of its pair has just sent again. A
    /// session start reports both (the relay took the credential, and the
    /// socket is ready): the alert is sent once for the two.
    private var alertResentOnAcceptance: Incident?

    /// The incident the "contact may not know" line was last said for.
    private(set) var unconfirmedIncidentForTesting: String?
    var incidentRecordCountForTesting: Int { incidents.count }
    var pendingCancelCountForTesting: Int { incidents.filter { $0.cancel == .pending }.count }
    private var hasPendingCancel: Bool { incidents.contains { $0.cancel == .pending } }
    /// Held while a cancel is on its way, so a suspended app keeps retrying it.
    private var cancelBackgroundTask: CrashBackgroundTaskToken?

    /// How long a cancel keeps trying before it is given up.
    static let cancelRetryLimitS: TimeInterval = 600

    /// How long after its `attempts`-th try an un-acked alert goes out again,
    /// over the socket or by POST: the reconnect steps (1, 2, 4, 8, 8, 8 s),
    /// then every 30 s until the relay acknowledges it or the rider cancels.
    /// The Android app uses the same steps.
    static func alertRetryDelay(afterAttempts attempts: Int) -> TimeInterval {
        guard attempts >= 1, attempts <= ReconnectPolicy.maxAttempts else {
            return ReconnectPolicy.outageRetryDelayS
        }
        return TimeInterval(ReconnectPolicy.retryDelayMs(attempt: attempts)) / 1000
    }

    var onUIChange: ((CrashUIPhase) -> Void)?
    var onLocationText: ((String?) -> Void)?
    /// Fires whenever an active incident leaves the checkIn/alarm/escalated
    /// phases (i.e. a cancel resolves it) — see `apply()`. Lets the caller
    /// finish any teardown it deferred while the incident kept the audio
    /// path alive (see `hasActiveIncident`).
    var onIncidentResolved: (() -> Void)?
    /// The relay refused the credential on the HTTP crash path (401/403), for
    /// the alert or for a cancel, and that relay and credential are still the
    /// current ones. The rider is asked to sign in again, but only once no
    /// incident is on screen: nothing may cover the alarm.
    var onCredentialsRefused: (() -> Void)?
    /// The relay accepted a credential again (a session started on it, or a
    /// crash POST made with it was taken).
    var onCredentialAccepted: ((CrashRelayEndpoint) -> Void)?
    /// A cancel owed to a contact did not reach them: the rider has been told
    /// aloud; this shows the same line until the cancel lands or the rider
    /// dismisses it.
    var onCancelUnconfirmed: ((String) -> Void)?
    /// Every cancel the rider was told about has landed after all: the notice goes.
    var onCancelNoticeCleared: (() -> Void)?
    /// The rider is cancelling the incident on screen (a tap or a final
    /// transcript): the crash line being spoken may stop now, before anything
    /// the cancel itself says.
    var onRiderCancelling: (() -> Void)?
    var activeIncidentIdForTesting: String? { active?.id }
    var pendingAlertJsonForTesting: String? {
        guard let inc = active, isSendingAlert(inc), let target = inc.alertEndpoint,
              !refusedEndpoints.contains(target) else { return nil }
        return inc.alertJson
    }

    /// True once an incident has passed check-in and is still running
    /// (check-in, alarm, or escalated) — the point past which the incident
    /// outlives the session (see `sessionEnded()`) and the caller must keep
    /// the audio path (siren) alive even while tearing everything else down.
    /// Also the veto AgentSession uses to keep retrying a dead relay
    /// connection instead of giving up (see its handleSocketClosed): any
    /// active incident qualifies, not only one that has already built its
    /// crash.alert (escalation, and the alert with it, can still be ~30 s
    /// away when the give-up threshold is reached).
    var hasActiveIncident: Bool {
        switch state.phase {
        case .checkIn, .alarm, .escalated: return true
        case .armed, .impactCandidate: return false
        }
    }

    /// `send` writes to the voice socket and `socketReady` says whether a
    /// session is started on it; `endpoint` is the relay and credential the app
    /// uses now (the socket's, when one is up); `post` reaches a relay's HTTP
    /// crash endpoints. Each attempt to deliver uses the socket when a session
    /// is started on it with the alert's relay and credential, and HTTP to that
    /// relay when not, so an alert gets out after hands-free has ended too.
    init(motion: MotionStreaming,
         locate: @escaping (@escaping (CLLocationCoordinate2D?) -> Void) -> Void,
         speak: @escaping (String) -> Void,
         interruptPlayback: @escaping () -> Void,
         siren: SirenPlayer,
         send: @escaping (String) -> Void,
         socketReady: @escaping () -> Bool = { true },
         endpoint: @escaping () -> CrashRelayEndpoint = { CrashRelayEndpoint(relayURL: "", authToken: "") },
         post: @escaping CrashRelayPost = { _, _, _, completion in completion(.retryLater) },
         settings: @escaping () -> CrashSettings,
         now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
         tuning: CrashTuning = .standard,
         backgroundTask: CrashBackgroundTasking = NoCrashBackgroundTime(),
         ticking: CrashTicking = RunLoopCrashTicking(),
         owedStore: OwedCrashCancelStoring = MemoryOwedCrashCancelStore(),
         wallClock: @escaping () -> Date = Date.init) {
        self.motion = motion
        self.locate = locate
        self.speak = speak
        self.interruptPlayback = interruptPlayback
        self.siren = siren
        self.send = send
        self.socketReady = socketReady
        self.endpoint = endpoint
        self.post = post
        self.settings = settings
        self.now = now
        self.tuning = tuning
        self.backgroundTask = backgroundTask
        self.ticking = ticking
        self.owedStore = owedStore
        self.wallClock = wallClock
        motion.onSample = { [weak self] sample in self?.handleSample(sample) }
    }

    /// Idempotent: a new session while an old incident is still alarming
    /// restarts detection without touching the incident.
    func arm() {
        armed = true
        motion.start()
        startTicking()
    }

    func disarm() {
        armed = false
        motion.stop()
        siren.stop()
        state = .armed
        if let inc = active, inc.endedAt == nil { inc.endedAt = now() }
        active = nil
        sayHeldToldLine()
        // A cancel still on its way keeps its record and the tick until it
        // lands or gives up.
        housekeeping()
        onUIChange?(.hidden)
        onLocationText?(nil)
    }

    /// Every half second while armed or while a cancel is owed.
    private func startTicking() {
        guard tickTimer == nil else { return }
        tickTimer = ticking.start(every: 0.5) { [weak self] in self?.handleTick() }
    }

    private func stopTicking() {
        tickTimer?.invalidate()
        tickTimer = nil
    }

    /// Whether the tick timer runs, for tests.
    var tickingForTesting: Bool { tickTimer != nil }
    /// Whether background time is held for a cancel, for tests.
    var holdsBackgroundTimeForTesting: Bool { cancelBackgroundTask != nil }

    /// Drops what nothing can come of any more, holds background time while a
    /// cancel is owed, and stops the tick once nothing needs it.
    private func housekeeping() {
        let current = now()
        // A record is kept while its incident is on screen, a POST of it is
        // out or its cancel is owed, and for 11 minutes after the incident
        // ended (an ack for its alert can still arrive, and then the rider must
        // be told); never more than 32 of them.
        incidents.removeAll { inc in
            inc !== active && !inc.alertPostInFlight && !inc.cancelPostInFlight && inc.cancel != .pending
                && current - (inc.endedAt ?? current) >= Self.incidentRecordLifetimeS
        }
        while incidents.count > Self.maxIncidentRecords,
              let index = incidents.firstIndex(where: { $0 !== active }) {
            let dropped = incidents.remove(at: index)
            // An owed cancel given up for room: the rider is told.
            if dropped.cancel == .pending, dropped.taken {
                dropped.cancel = .givenUp
                tellCancelUnconfirmed(dropped)
            }
        }
        // Accepted credentials older than every incident kept are of no use.
        if let oldest = incidents.map(\.startedAt).min() {
            acceptedCredentials.removeAll { $0.at < oldest }
        } else {
            acceptedCredentials.removeAll()
        }
        persistOwedCancels()
        holdBackgroundTimeForCancels()
        // Whenever a cancel is owed the tick runs, armed or not.
        if hasPendingCancel { startTicking() } else if !armed { stopTicking() }
    }

    /// What is written to disk: every cancel owed for an alert the relay took,
    /// whether or not the rider closed its notice (one they closed is tried
    /// again after a relaunch, without the rider being told of it again).
    private lazy var lastPersisted: [OwedCrashCancel] = owedStore.load()
    /// Records from the last run not yet taken up (`resumeOwedCancels`): kept
    /// on disk until they are.
    private lazy var unresumed: [OwedCrashCancel] = owedStore.load()
    private func persistOwedCancels() {
        // Kept too: one given up whose rider is not told yet (its last POST is
        // still out), so a relaunch tells him.
        let owed = incidents.filter {
            ($0.cancel == .pending || ($0.cancel == .givenUp && !$0.unconfirmedSaid)) && $0.taken
        }.map {
            OwedCrashCancel(incidentId: $0.id, relayURL: ($0.cancelEndpoint ?? $0.alertEndpoint)?.relayURL ?? "",
                            incidentStartedAt: $0.startedWall, owedSince: $0.cancelSinceWall,
                            dismissed: $0.noticeDismissed)
        }
        let all = unresumed.filter { record in !owed.contains { $0.incidentId == record.incidentId } } + owed
        guard all != lastPersisted else { return }
        lastPersisted = all
        owedStore.save(all)
    }

    /// Whether the rider ended `credential` on purpose (a sign-out, or a
    /// sign-in that replaced it).
    func riderEnded(_ credential: CrashRelayEndpoint) -> Bool {
        endedByRider.contains(credential)
    }

    /// Cancels owed when the app last stopped (suspended, or killed). Each
    /// shows the notice until it lands or the rider closes it, unless the
    /// rider closed it before; within the 10 minutes it is tried again, with
    /// the credential the app has now for that relay (`credentialFor`), and
    /// waits for one when the app has none.
    func resumeOwedCancels(credentialFor: (String) -> CrashRelayEndpoint?) {
        let current = now()
        let wall = wallClock()
        let records = unresumed
        unresumed = []
        for record in records where !incidents.contains(where: { $0.id == record.incidentId }) {
            let inc = Incident(id: record.incidentId)
            let owed = credentialFor(record.relayURL) ?? CrashRelayEndpoint(relayURL: record.relayURL, authToken: "")
            inc.startedAt = current
            inc.startedWall = record.incidentStartedAt
            inc.endedAt = current
            inc.taken = true
            inc.cancelled = true
            inc.alertEndpoint = owed
            inc.alertSentAt = current
            inc.firstUseOrder = nextOrder()
            inc.cancelEndpoint = owed
            inc.cancelJson = buildCrashCancel(incidentId: inc.id)
            inc.cancelSinceWall = record.owedSince
            inc.cancelSince = current - max(0, wall.timeIntervalSince(record.owedSince))
            inc.cancelLastAttemptAt = current
            inc.unconfirmedSaid = true
            inc.restored = true
            inc.noticeDismissed = record.dismissed
            // Nothing tells the rider of a cancel whose notice they closed.
            if !record.dismissed {
                unconfirmedShown.insert(inc.id)
                onCancelUnconfirmed?(lines.cancelUnconfirmed)
            }
            if !owed.hasCredential { inc.needsCredential = true }
            incidents.append(inc)
            if current - inc.cancelSince < Self.cancelRetryLimitS {
                inc.cancel = .pending
                deliverCancel(inc)
            } else {
                inc.cancel = .givenUp
            }
        }
        housekeeping()
    }

    /// Whether `candidate` is refused: nothing goes to that relay with it.
    func refuses(_ candidate: CrashRelayEndpoint) -> Bool {
        refusedEndpoints.contains(candidate)
    }

    /// The relay took this credential: a session started on it, a sign-in
    /// there succeeded, or a crash POST made with it was answered. It is no
    /// longer refused, and a cancel owed on that relay whose credential was
    /// refused goes out with this one.
    func credentialAccepted(_ accepted: CrashRelayEndpoint) {
        credentialAccepted(accepted, answered: nil)
    }

    /// `answered`: the incident whose alert POST this acceptance answers (its
    /// alert is not sent again for that).
    private func credentialAccepted(_ accepted: CrashRelayEndpoint, answered: Incident?) {
        let wasRefused = refusedEndpoints.remove(accepted) != nil
        endedByRider.remove(accepted)
        acceptedCredentials.removeAll { $0.endpoint == accepted }
        acceptedCredentials.append((accepted, now(), nextOrder()))
        var due: [Incident] = []
        for inc in incidents where inc.cancel == .pending {
            guard let owed = inc.cancelEndpoint, owed.sameRelay(as: accepted) else { continue }
            if inc.needsCredential {
                // Brought back from disk with no credential: the relay has
                // taken this one, so the cancel goes with it now.
                inc.cancelEndpoint = accepted
                inc.needsCredential = false
                due.append(inc)
            } else if owed == accepted {
                // Held back by the refusal: it goes now.
                if wasRefused { due.append(inc) }
            } else if inc.taken, refusedEndpoints.contains(owed), !endedByRider.contains(accepted) {
                inc.cancelEndpoint = accepted
                due.append(inc)
            }
        }
        onCredentialAccepted?(accepted)
        // An alert the refusal held goes again at once, then on its steps.
        alertResentOnAcceptance = nil
        if wasRefused, let inc = active, inc !== answered, inc.alertEndpoint == accepted, deliverAlert(inc) {
            alertResentOnAcceptance = inc
        }
        for inc in due { deliverCancel(inc) }
        housekeeping()
    }

    /// The rider signed out of `ended` on purpose. Nothing owed for a taken
    /// alert is dropped: its cancel is tried with this credential until the
    /// relay refuses it, and that refusal never asks for a sign-in.
    func riderSignedOut(_ ended: CrashRelayEndpoint) {
        endedByRider.insert(ended)
    }

    /// Whether a refusal of `endpoint` should ask the rider to sign in again:
    /// only for the app's own relay and credential, never for one the rider
    /// just signed out of.
    private func asksForSignIn(_ refused: CrashRelayEndpoint) -> Bool {
        refused == endpoint() && !endedByRider.contains(refused)
    }

    /// The relay refused `refused`. Nothing more goes to it with that
    /// credential, for any incident. A cancel owed for an alert the relay took
    /// goes with another credential that relay accepted, or waits for one (the
    /// rider is told at once that the contact may not know they are safe,
    /// unless a POST of it is still out and may yet be taken); one for
    /// an alert it never took is dropped. An escalated incident whose alert
    /// has had no answer says so on the crash screen (not notified, sign in
    /// again later, call now), once; an answer from a POST already on its way
    /// still wins. Asking for the sign-in is left to the caller, once the
    /// incident is over.
    func credentialsRefused(_ refused: CrashRelayEndpoint) {
        refusedEndpoints.insert(refused)
        for inc in incidents where inc.cancel == .pending && inc.cancelEndpoint == refused {
            reviewRefusedCancel(inc)
        }
        if let inc = active, !inc.cancelled, (inc.alertEndpoint ?? endpoint()) == refused {
            announceSignedOut(inc)
        }
        housekeeping()
    }

    /// A pending cancel whose credential is refused, once no POST of it is out:
    /// sent with another credential its relay accepted when the alert was
    /// taken; otherwise the rider is told (taken) or it is dropped (not taken).
    private func reviewRefusedCancel(_ inc: Incident) {
        guard inc.cancel == .pending, let owed = inc.cancelEndpoint, refusedEndpoints.contains(owed),
              !inc.cancelPostInFlight else { return }
        if inc.taken {
            if let other = acceptedCredentials.last(where: {
                $0.endpoint.sameRelay(as: owed) && $0.endpoint != owed && $0.order > inc.firstUseOrder
                    && !refusedEndpoints.contains($0.endpoint) && !endedByRider.contains($0.endpoint)
            })?.endpoint {
                inc.cancelEndpoint = other
                deliverCancel(inc)
            } else {
                tellCancelUnconfirmed(inc)
            }
        } else {
            inc.cancel = .droppedUntaken
        }
    }

    /// Tells the rider once per incident that the contact may not know they
    /// are safe: the notice at once, and the line aloud, unless another
    /// incident is open (the line then waits for it to end, so it is neither
    /// talked over nor heard back as an answer to the check-in).
    private func tellCancelUnconfirmed(_ inc: Incident) {
        guard !inc.unconfirmedSaid else { return }
        inc.unconfirmedSaid = true
        unconfirmedIncidentForTesting = inc.id
        unconfirmedShown.insert(inc.id)
        onCancelUnconfirmed?(lines.cancelUnconfirmed)
        if hasActiveIncident {
            if !toldLinesHeld.contains(inc.id) { toldLinesHeld.append(inc.id) }
        } else {
            giveToldLine(of: inc.id)
        }
    }

    /// The "contact may not know" line a call cut, or that came due while the
    /// call had the audio: said again once no incident is open, while the
    /// notice of the incident it was said for is still up and that cancel has
    /// not landed.
    func sayToldLineWhenNoIncidentIsOpen() {
        // Every incident whose line was given, so may have been cut or held
        // by the call, while its notice is still up.
        let owed = toldLineGiven.filter(unconfirmedShown.contains)
        guard !owed.isEmpty else { return }
        if hasActiveIncident {
            for id in owed where !toldLinesHeld.contains(id) { toldLinesHeld.append(id) }
        } else {
            giveToldLine(of: owed[0])
        }
    }

    /// The line held back while an incident was open, now that none is: said
    /// once for every incident told then, while any of their notices is up.
    private func sayHeldToldLine() {
        guard !hasActiveIncident else { return }
        let held = toldLinesHeld
        toldLinesHeld = []
        // The one line answers every incident told while it was held: each of them counts as given,
        // so one of their cancels landing later cannot take the line away from the others.
        let eligible = held.filter(unconfirmedShown.contains)
        for id in eligible {
            toldLineGiven.removeAll { $0 == id }
            toldLineGiven.append(id)
        }
        if !eligible.isEmpty { speak(lines.cancelUnconfirmed) }
    }

    /// Says the line for `id` while its notice is still up and its cancel has
    /// not landed.
    private func giveToldLine(of id: String) {
        guard unconfirmedShown.contains(id) else { return }
        toldLineGiven.removeAll { $0 == id }
        toldLineGiven.append(id)
        speak(lines.cancelUnconfirmed)
    }

    private func cancelLanded(_ inc: Incident) {
        inc.cancel = .landed
        toldLinesHeld.removeAll { $0 == inc.id }
        toldLineGiven.removeAll { $0 == inc.id }
        if unconfirmedShown.remove(inc.id) != nil, unconfirmedShown.isEmpty { onCancelNoticeCleared?() }
    }

    /// The rider closed the notice: what it said stays said, and the cancels
    /// it was about are still kept on disk and tried, silently.
    func cancelNoticeDismissed() {
        for inc in incidents where unconfirmedShown.contains(inc.id) { inc.noticeDismissed = true }
        unconfirmedShown.removeAll()
        toldLinesHeld = []
        toldLineGiven = []
        housekeeping()
    }

    /// The crash screen's "your sign-in was refused, call for help" line, said
    /// once per incident and only while its alert is unanswered.
    private func announceSignedOut(_ inc: Incident) {
        guard case .escalated = state.phase, inc === active, !inc.taken, !inc.ackSaid, !inc.signedOutSaid else { return }
        inc.signedOutSaid = true
        speak(lines.signedOut)
        onUIChange?(.escalated(ackText: lines.signedOut))
    }

    /// Whether a session is started on the socket with `target`'s relay and credential.
    private func socketReaches(_ target: CrashRelayEndpoint) -> Bool {
        socketReady() && endpoint() == target
    }

    /// Begins background time when the first cancel is owed and ends it
    /// when the last one lands or gives up (or the system takes the time back).
    private func holdBackgroundTimeForCancels() {
        if !hasPendingCancel {
            if let token = cancelBackgroundTask {
                cancelBackgroundTask = nil
                backgroundTask.end(token)
            }
        } else if cancelBackgroundTask == nil {
            cancelBackgroundTask = backgroundTask.begin { [weak self] in
                guard let self, let token = self.cancelBackgroundTask else { return }
                // The app is about to be suspended with a cancel still owed:
                // the rider is told now, not silently later.
                for inc in self.incidents where inc.cancel == .pending && inc.taken {
                    self.tellCancelUnconfirmed(inc)
                }
                self.cancelBackgroundTask = nil
                self.backgroundTask.end(token)
            }
        }
    }

    /// The alarm outlives the session: detection stops (no more samples), but
    /// an incident past check-in keeps its countdowns, siren, and UI.
    func sessionEnded() {
        switch state.phase {
        case .armed, .impactCandidate:
            disarm()
        case .checkIn, .alarm, .escalated:
            motion.stop()
        }
    }

    func handleSample(_ sample: CrashSample) {
        guard armed else { return }
        apply(CrashEngine.step(sample: sample, state: state, tuning: tuning))
    }

    func handleTick() {
        serviceCancels()
        guard armed else { return }
        apply(CrashEngine.tick(now: now(), state: state, tuning: tuning))
        guard let inc = active, isSendingAlert(inc) else { return }
        if case .escalated = state.phase, let sentAt = inc.alertSentAt, !inc.signedOutSaid, !inc.noAckShown,
           now() - sentAt >= ackTimeoutS {
            inc.noAckShown = true
            onUIChange?(.escalated(ackText: lines.noAck))
        }
        if let last = inc.alertLastAttemptAt {
            if now() - last >= Self.alertRetryDelay(afterAttempts: inc.alertAttempts) { deliverAlert(inc) }
        } else {
            // Never sent (no room among the minute's POSTs): tried again on
            // the next tick, not a whole step later.
            deliverAlert(inc)
        }
    }

    func handleSimulate() {
        guard armed else { return }
        apply(CrashEngine.simulate(now: now(), state: state))
    }

    func riderTapCancelled() {
        if hasActiveIncident { onRiderCancelling?() }
        apply(CrashEngine.riderCancelled(state: state))
    }

    /// Whether `text` cancelled the incident on screen.
    @discardableResult
    func riderTranscript(_ text: String) -> Bool {
        guard hasActiveIncident, riderCancelsCrashCheckIn(text) else { return false }
        onRiderCancelling?()
        apply(CrashEngine.riderCancelled(state: state))
        return true
    }

    /// An ack for `incidentId`, by socket or HTTP. Whenever it comes, the relay
    /// took that alert: a cancel is owed for it if the rider called it off. Its
    /// line is said and shown once, and only while that incident is on screen
    /// (the alert is resent on a cadence and on both paths, so the relay may
    /// answer several copies). It wins over the signed-out line: a POST
    /// already on its way when the sign-in was refused can still be answered.
    func handleAck(incidentId: String, status: CrashAckStatus, detail: String?) {
        guard let inc = incidents.first(where: { $0.id == incidentId }) else { return }
        inc.taken = true
        if inc.cancelled {
            switch inc.cancel {
            case .droppedUntaken:
                inc.cancel = .pending
                if refusedEndpoints.contains(inc.cancelEndpoint ?? endpoint()) {
                    reviewRefusedCancel(inc)
                } else {
                    deliverCancel(inc)
                }
            case .pending:
                reviewRefusedCancel(inc)
            case .rejected, .givenUp:
                // Told now, unless a POST of it is out and may still be taken.
                if !inc.cancelPostInFlight { tellCancelUnconfirmed(inc) }
            case .none:
                // Not owed when called off (the relay could not read the
                // alert), but it was answered after all: owed now.
                if inc.alertJson != nil { startCancel(inc) }
            case .landed:
                break
            }
            housekeeping()
            return
        }
        guard inc === active, !inc.ackSaid else { return }
        inc.ackSaid = true
        let line: String
        switch status {
        case .notified: line = lines.ackNotified
        case .failed: line = detail.map { "\(lines.ackFailed)\(Self.parenthesized($0))" } ?? lines.ackFailed
        case .unconfigured: line = detail.map { "\(lines.ackUnconfigured)\(Self.parenthesized($0))" } ?? lines.ackUnconfigured
        }
        speak(line)
        if case .escalated = state.phase { onUIChange?(.escalated(ackText: line)) }
    }

    /// The server's detail in brackets, in the style of the line's language.
    private static func parenthesized(_ detail: String) -> String {
        VisorTheme.shared.language == .zh ? "（\(detail)）" : " (\(detail))"
    }

    /// A session started on the socket: what is waiting for its relay and
    /// credential goes out on it. Anything bound to another relay or
    /// credential keeps going there by HTTP.
    func socketBecameReady() {
        if let inc = active, isSendingAlert(inc), let target = inc.alertEndpoint, socketReaches(target),
           alertResentOnAcceptance !== inc {
            deliverAlert(inc)
        }
        alertResentOnAcceptance = nil
        for inc in incidents where inc.cancel == .pending {
            if let owed = inc.cancelEndpoint, socketReaches(owed) { deliverCancel(inc) }
        }
    }

    /// Gives up cancels past the time limit and sends again those that are
    /// due, on the alert's cadence.
    private func serviceCancels() {
        let current = now()
        for inc in incidents where inc.cancel == .pending {
            if current - inc.cancelSince >= Self.cancelRetryLimitS {
                inc.cancel = .givenUp
                // Told now, unless a POST of it is out and may still be taken.
                if inc.taken, !inc.cancelPostInFlight { tellCancelUnconfirmed(inc) }
                continue
            }
            // One never sent (no room among the minute's POSTs) is tried again
            // on the next tick, not a whole step later.
            if inc.cancelAttempts == 0
                || current - inc.cancelLastAttemptAt >= Self.alertRetryDelay(afterAttempts: inc.cancelAttempts) {
                deliverCancel(inc)
            }
        }
        housekeeping()
    }

    /// One attempt to get a cancel to the relay: POSTed every time, and on the
    /// socket too when a session is started there with its relay and
    /// credential. Only a POST settles it: taken (2xx), refused (400), or the
    /// cancel given up. A repeated cancel is handled once at the relay. One
    /// brought back from disk with no credential waits for one. Kept back by
    /// the minute's limit on POSTs, it is not an attempt: it goes at the next
    /// tick with room for it, not a whole step later.
    private func deliverCancel(_ inc: Incident) {
        guard inc.cancel == .pending, let owed = inc.cancelEndpoint, !inc.needsCredential else { return }
        guard !refusedEndpoints.contains(owed) else {
            reviewRefusedCancel(inc)
            return
        }
        guard !inc.cancelPostInFlight, takePostSlot(.cancel) else { return }
        inc.cancelLastAttemptAt = now()
        inc.cancelAttempts += 1
        if socketReaches(owed) { send(inc.cancelJson) }
        inc.cancelPostInFlight = true
        post(.cancel, inc.cancelJson, owed) { [weak self] outcome in
            guard let self else { return }
            inc.cancelPostInFlight = false
            switch outcome {
            case .accepted, .acknowledged:
                self.cancelLanded(inc)
            case .refused:
                if inc.cancel == .pending { inc.cancel = .rejected }
                if inc.taken { self.tellCancelUnconfirmed(inc) }
            case .unauthorised:
                // Marks the pair for every incident; this cancel goes with
                // another credential its relay accepted, or waits (told), or
                // is dropped when the relay never took the alert.
                self.credentialsRefused(owed)
            case .retryLater:
                // A refusal that came while this POST was out is acted on now.
                self.reviewRefusedCancel(inc)
            }
            if inc.cancel == .givenUp, inc.taken { self.tellCancelUnconfirmed(inc) }
            if outcome.isTaken { self.credentialAccepted(owed) }
            // The sign-in is asked for only for the app's own relay and
            // credential, never for a session the rider ended on purpose.
            // Nor for a cancel restored from the last run: its notice is up already.
            if outcome == .unauthorised, !inc.restored, self.asksForSignIn(owed) { self.onCredentialsRefused?() }
            self.housekeeping()
        }
    }

    /// Whether the incident's alert is still to be delivered.
    private func isSendingAlert(_ inc: Incident) -> Bool {
        inc === active && inc.alertJson != nil && !inc.taken && !inc.alertRejected && !inc.cancelled
    }

    /// One attempt to get the pending alert to the relay: over the voice
    /// socket when a session is started on it with the alert's relay and
    /// credential, and by POST when not, or when two socket sends have had no
    /// `crash.ack` (a socket can look ready and be dead). Nothing here starts
    /// or keeps alive a voice session. The relay takes a repeated incidentId
    /// as the same incident and answers it the same, so a retry, or a POST
    /// that overlaps a socket send, is safe; the first answer is the one used.
    /// An attempt is counted only when something went. With its POST still
    /// out or the minute's POSTs used up nothing goes, so the moment is not
    /// an attempt and the cadence does not run on: the alert is tried again
    /// at the next tick.
    @discardableResult
    private func deliverAlert(_ inc: Incident) -> Bool {
        guard isSendingAlert(inc), let json = inc.alertJson, let target = inc.alertEndpoint,
              !refusedEndpoints.contains(target) else { return false }
        var onSocket = false
        if socketReaches(target) {
            send(json)
            inc.alertWentOut = true
            inc.alertSocketSends += 1
            onSocket = true
        }
        // A socket can look ready and be dead: after two sends with no answer
        // every attempt is posted too.
        var posted = false
        if !onSocket || inc.alertSocketSends > 2 {
            if !inc.alertPostInFlight, takePostSlot(.alert) { posted = true }
        }
        // Its credential is first used when the alert first goes out, on
        // either path: not when the alert is made or held back by a refusal.
        // A credential its relay accepted before that is not newer than it.
        if inc.firstUseOrder == .max { inc.firstUseOrder = nextOrder() }
        guard onSocket || posted else { return false }
        inc.alertLastAttemptAt = now()
        inc.alertAttempts += 1
        guard posted else { return true }
        inc.alertWentOut = true
        inc.alertPostInFlight = true
        post(.alert, json, target) { [weak self] outcome in
            guard let self else { return }
            inc.alertPostInFlight = false
            if outcome.isTaken { self.credentialAccepted(target, answered: inc) }
            switch outcome {
            case let .acknowledged(text):
                if case let .crashAck(ackId, status, detail) = parseAgentEvent(text), ackId == inc.id {
                    self.handleAck(incidentId: ackId, status: status, detail: detail)
                }
            case .refused:
                // The relay cannot read this alert, and sending it again
                // cannot change that: say so, as a failed crash.ack does, so
                // the rider calls for help. The relay took nothing, so there
                // is nothing for a cancel to call off.
                guard !inc.taken else { break }
                inc.alertRejected = true
                if inc === self.active, !inc.cancelled, !inc.ackSaid {
                    inc.ackSaid = true
                    self.speak(self.lines.ackFailed)
                    if case .escalated = self.state.phase { self.onUIChange?(.escalated(ackText: self.lines.ackFailed)) }
                }
            case .unauthorised:
                self.credentialsRefused(target)
                if self.asksForSignIn(target) { self.onCredentialsRefused?() }
            case .accepted, .retryLater:
                break
            }
            self.housekeeping()
        }
        return true
    }

    private func apply(_ update: CrashUpdate) {
        // Captured before `state` is overwritten below, and checked again
        // only after every effect for this update has been processed — a
        // cancelled escalation's `.sendCancel` (which still needs the active
        // incident) runs before `onIncidentResolved` fires, so a caller that
        // reacts to it (e.g. by disarming) can never unset what `.sendCancel`
        // hasn't read yet.
        let wasActive = hasActiveIncident
        state = update.state
        for effect in update.effects { perform(effect) }
        if wasActive && !hasActiveIncident {
            sayHeldToldLine()
            onIncidentResolved?()
        }
    }

    private func perform(_ effect: CrashEffect) {
        // Harvest mode: a new incident is recorded, never spoken, shown or
        // escalated. It is decided where an incident starts, so switching it
        // on never blocks ending one already under way (siren, screen, cancel).
        if effect == .speakCheckIn, settings().logOnly {
            print("[crash] log-only: \(effect) at \(now())")
            state = .armed
            return
        }
        switch effect {
        case .speakCheckIn:
            interruptPlayback()
            speak(lines.checkIn)
            onUIChange?(.checkIn(sinceT: now()))
        case .showAlarm:
            siren.start()
            onUIChange?(.alarm(sinceT: now()))
        case .escalate:
            escalate()
        case .dismiss:
            siren.stop()
            onUIChange?(.hidden)
            onLocationText?(nil)
        case .logNearMiss:
            print("[crash] near-miss cancelled at \(now())")
        case .sendCancel:
            // Once called off, nothing resends this incident's alert by any
            // path; its cancel goes where the alert went (or was about to go),
            // with its credential.
            guard let inc = active else { break }
            inc.cancelled = true
            inc.cancelSince = now()
            inc.cancelSinceWall = wallClock()
            inc.endedAt = now()
            inc.cancelJson = buildCrashCancel(incidentId: inc.id)
            let target = inc.alertEndpoint ?? endpoint()
            // Owed when the alert was sent, unless the relay could not read it
            // (400) and never answered it otherwise.
            if inc.alertJson != nil, inc.alertWentOut, !inc.alertRejected || inc.taken {
                active = nil
                startCancel(inc)
            } else {
                active = nil
                if !refusedEndpoints.contains(target), socketReaches(target) {
                    // An alert never built: nothing at the relay to call off,
                    // but a session that may have heard of it is told.
                    send(inc.cancelJson)
                }
            }
            housekeeping()
        }
    }

    /// The cancel is owed: it is POSTed until the relay takes it, socket or not.
    private func startCancel(_ inc: Incident) {
        inc.cancel = .pending
        inc.cancelEndpoint = inc.alertEndpoint ?? endpoint()
        inc.cancelLastAttemptAt = now()
        startTicking()
        deliverCancel(inc)
    }

    private func escalate() {
        let inc = Incident(id: UUID().uuidString)
        inc.startedAt = now()
        inc.startedWall = wallClock()
        active = inc
        incidents.append(inc)
        let current = settings()
        // The impact-window speed, captured by the engine at the moment of
        // promotion — by escalation time the rolling buffer holds only
        // stationary post-crash samples, so recomputing from `state.recent`
        // here would report ~0 km/h regardless of how fast the rider was going.
        let speedRecent = state.peakSpeedKmh
        onUIChange?(.escalated(ackText: nil))
        // Nothing can go with a refused pair: the rider hears so now, not once
        // the location has answered.
        if refusedEndpoints.contains(endpoint()) { announceSignedOut(inc) }
        locate { [weak self] coordinate in
            guard let self else { return }
            // The rider may have cancelled (我没事 / tap) while location was
            // resolving (up to ~2.5 s) — a cancelled incident must never send
            // its crash.alert after the crash.cancel already sent.
            guard case .escalated = self.state.phase, self.active === inc, !inc.cancelled else { return }
            if let coordinate {
                self.onLocationText?(String(format: "%.5f, %.5f", coordinate.latitude, coordinate.longitude))
            }
            // The alert is bound here to the relay and credential it first goes
            // to. One the relay refused is not presented again until the relay
            // accepts it again: the rider hears that no one was notified and
            // calls themselves, and the alert waits (a refusal pauses it).
            let target = self.endpoint()
            if self.refusedEndpoints.contains(target) { self.announceSignedOut(inc) }
            inc.alertJson = buildCrashAlert(
                incidentId: inc.id,
                lat: coordinate?.latitude,
                lon: coordinate?.longitude,
                speedKmhRecent: speedRecent,
                contactNumber: current.relayOptIn ? current.contactNumber : nil,
                contactOptIn: current.relayOptIn,
                detectedAt: Date().timeIntervalSince1970 * 1000
            )
            inc.alertSentAt = self.now()
            inc.alertEndpoint = target
            self.deliverAlert(inc)
        }
    }
}

private let crashNotCancelPhrases = [
    "不要取消", "别取消", "不取消", "不用取消", "不能取消", "不是没事", "不算没事", "没事吗", "没事吧",
    "not ok", "not okay", "not fine", "not all right", "not alright",
    // The check-in line itself, heard back through the microphone, is not the rider's answer.
    "没事请回答", "say im ok"
]
/// Words that turn a following "cancel" into its opposite ("I don't want to cancel").
private let crashNegators: Set<String> = ["not", "never", "dont", "cant", "cannot", "wont", "didnt", "shouldnt"]
/// How many words back from "cancel" a negator still governs it.
private let crashNegationReach = 4
/// Apostrophes as speech recognisers write them; "I'm" is one word however it is spelt.
private let crashApostrophes: Set<Unicode.Scalar> = ["'", "\u{2018}", "\u{2019}", "\u{02BC}", "`"]
private let crashCancelSubstrings = ["没事", "取消"]
private let crashCancelWords = [
    "im ok", "im okay", "i am ok", "i am okay", "im fine", "i am fine", "im all right", "im alright",
    "i am all right", "i am alright", "cancel", "false alarm", "no crash"
]
/// The answers on their own: a transcript that is exactly one of these is the
/// rider answering, even though the spoken check-in line contains it too.
private let crashBareAnswers = crashCancelSubstrings + crashCancelWords + ["我没事"]

/// The words of `text` as the cancel rule compares them: lower case, apostrophes
/// dropped (so "I'm" is one word however it is spelt), anything that is not a
/// letter or a digit a word break, and the word "okay" written "ok".
private func crashTranscriptWords(_ text: String) -> [String] {
    var normalised = ""
    for scalar in text.lowercased().unicodeScalars where !crashApostrophes.contains(scalar) {
        normalised.unicodeScalars.append(CharacterSet.alphanumerics.contains(scalar) ? scalar : " ")
    }
    return normalised.split(separator: " ").map { $0 == "okay" ? "ok" : String($0) }
}

/// `text` normalised, with every word break removed.
private func crashCompact(_ text: String) -> String {
    crashTranscriptWords(text).joined()
}

private let crashBareAnswersCompact = Set(crashBareAnswers.map(crashCompact))

/// How long a run shared with the check-in line gives the transcript away as
/// the line heard back: Chinese characters carry far more than Latin letters.
/// The Android app uses the same two values.
let crashEchoRunChinese = 5
let crashEchoRunEnglish = 12

/// The length of the longest run of characters `a` and `b` share.
private func crashLongestCommonRun(_ a: String, _ b: String) -> Int {
    let x = Array(a), y = Array(b)
    guard !x.isEmpty, !y.isEmpty else { return 0 }
    var previous = [Int](repeating: 0, count: y.count + 1)
    var longest = 0
    for i in 1...x.count {
        var current = [Int](repeating: 0, count: y.count + 1)
        for j in 1...y.count where x[i - 1] == y[j - 1] {
            current[j] = previous[j - 1] + 1
            longest = max(longest, current[j])
        }
        previous = current
    }
    return longest
}

/// Every line the phone says during or about an incident, in both languages
/// (whatever the app's language is), compacted, with the run that gives a
/// transcript away as that line heard back.
private let crashPhoneLines: [(line: String, run: Int)] = CrashController.Lines.keys.flatMap { key in
    [(crashCompact(L(key, in: .zh)), crashEchoRunChinese), (crashCompact(L(key, in: .en)), crashEchoRunEnglish)]
}

/// Whether `compact` is one of the phone's own lines heard back through the
/// microphone: a piece of a line, or a long enough run of one. Compared
/// without word breaks or marks, because the Chinese check-in line puts
/// quotation marks around the answer ("回答“我没事”") that a recogniser does
/// not write.
private func crashTranscriptEchoesPhoneLine(_ compact: String) -> Bool {
    crashPhoneLines.contains { line, run in
        line.contains(compact) || crashLongestCommonRun(compact, line) >= run
    }
}

/// Whether what the rider said during a crash check-in means "I'm fine, stand
/// down". One rule for both languages and both apps, decided in this order:
/// nothing said is not a cancel; a negation ("I'm not OK", "I don't want to
/// cancel", "不是没事") or a question ("没事吧") never cancels, because calling
/// off help by mistake costs far more than asking once more; a bare answer
/// ("我没事", "我，没事", "I'm okay") cancels; any line the phone itself says
/// about an incident, heard back, never cancels (the check-in line contains
/// the answer it asks for); otherwise a
/// Chinese cancel word anywhere, or an English cancel phrase as whole words
/// (so "cancellation" and "okra" do not count), cancels.
func riderCancelsCrashCheckIn(_ text: String) -> Bool {
    let words = crashTranscriptWords(text)
    let compact = words.joined()
    guard !compact.isEmpty else { return false }
    let spaced = " " + words.joined(separator: " ") + " "
    if crashNotCancelPhrases.contains(where: { spaced.contains($0) }) { return false }
    // A recogniser's space or comma inside a Chinese one must not defeat it.
    if crashNotCancelPhrases.contains(where: { crashCompact($0) == $0 && compact.contains($0) }) { return false }
    for (index, word) in words.enumerated() where word == "cancel" {
        if words[max(0, index - crashNegationReach)..<index].contains(where: crashNegators.contains) { return false }
    }
    if crashBareAnswersCompact.contains(compact) { return true }
    if crashTranscriptEchoesPhoneLine(compact) { return false }
    if crashCancelSubstrings.contains(where: { compact.contains($0) }) { return true }
    return crashCancelWords.contains { spaced.contains(" \($0) ") }
}
