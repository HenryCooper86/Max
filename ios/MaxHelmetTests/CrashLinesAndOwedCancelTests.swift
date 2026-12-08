import CoreLocation
import XCTest
@testable import MaxHelmet

private final class QuietMotion: MotionStreaming, @unchecked Sendable {
    var onSample: ((CrashSample) -> Void)?
    func start() {}
    func stop() {}
}

/// A tick the test fires by hand, and can see is running.
@MainActor
final class ManualCrashTicking: CrashTicking {
    private final class Tick: CrashTick {
        var fire: (@MainActor () -> Void)?
        func invalidate() { fire = nil }
    }
    private var ticks: [Tick] = []
    var running: Bool { ticks.contains { $0.fire != nil } }
    func start(every interval: TimeInterval, _ fire: @escaping @MainActor () -> Void) -> CrashTick {
        let tick = Tick()
        tick.fire = fire
        ticks.append(tick)
        return tick
    }
    func fire() { for tick in ticks { tick.fire?() } }
}

private final class ExpiringBackgroundTime: CrashBackgroundTasking {
    var expiration: (() -> Void)?
    var open = 0
    func begin(expiration: @escaping () -> Void) -> CrashBackgroundTaskToken? {
        self.expiration = expiration
        open += 1
        return CrashBackgroundTaskToken(raw: open)
    }
    func end(_ token: CrashBackgroundTaskToken) { open -= 1 }
}

// MARK: - D8: the phone's own lines

@MainActor
final class CrashLineEchoTests: XCTestCase {
    /// Every line the phone says during or about an incident, in both
    /// languages, heard back by the recogniser as a final transcript, whole or
    /// as either half: none cancels a check-in.
    func testNoLineThePhoneSaysCancelsACheckInWholeOrInPart() {
        var cancels: [String] = []
        for key in CrashController.Lines.keys {
            for language in [AppLanguage.zh, .en] {
                let line = L(key, in: language)
                let characters = Array(line)
                let half = characters.count / 2
                for heard in [line, String(characters[..<half]), String(characters[half...])]
                    where riderCancelsCrashCheckIn(heard) {
                    cancels.append("\(key) [\(language)]: \(heard)")
                }
            }
        }
        XCTAssertEqual(cancels, [])
    }

    /// The rule the lines are walked through: a bare answer still cancels.
    func testABareAnswerStillCancels() {
        for answer in ["我没事", "没事", "取消", "I'm OK", "false alarm", "cancel"] {
            XCTAssertTrue(riderCancelsCrashCheckIn(answer), answer)
        }
    }

    /// Both wordings of the "contact may not know" line name no cause that may
    /// be wrong: it is also said after a 400 and after the give-up.
    func testTheToldLineSaysTheRiderIsSafe() {
        XCTAssertEqual(L("crash.cancel.unconfirmed", in: .en), "Your emergency contact may not know you are safe. Call them.")
        XCTAssertEqual(L("crash.cancel.unconfirmed", in: .zh), "紧急联系人可能还不知道你没事，请打电话告诉他们。")
    }

    /// Every line the phone says or shows about an incident has the wording
    /// both phone apps share, in both languages, and every line that can be
    /// heard goes through the echo test.
    func testTheCrashLinesAreWordedTheSameOnBothPhones() {
        let shared: [(key: String, zh: String, en: String)] = [
            ("crash.line.checkIn", "检测到疑似摔车。你还好吗？没事请回答“我没事”，或点一下屏幕。",
             "Possible crash detected. Are you OK? If you're fine, say I'm OK, or tap the screen."),
            ("crash.ack.notified", "已通知紧急联系人。", "Your emergency contact has been notified."),
            ("crash.ack.failed", "紧急联系人通知失败，请立即手动拨打求助电话。",
             "Couldn't notify your emergency contact. Call for help yourself now."),
            ("crash.ack.unconfigured", "服务器没有配置通知通道，请立即手动拨打求助电话。",
             "The server has no notification channel set up. Call for help yourself now."),
            ("crash.ack.none", "服务器没有确认，请立即手动拨打求助电话。", "The server didn't confirm. Call for help yourself now."),
            ("crash.ack.signedOut", "登录已失效，未能通知紧急联系人。请立即手动拨打求助电话，事后再重新登录。",
             "Your sign-in was refused, so your emergency contact was not notified. Call for help yourself now; sign in again later."),
            ("crash.cancel.unconfirmed", "紧急联系人可能还不知道你没事，请打电话告诉他们。",
             "Your emergency contact may not know you are safe. Call them."),
        ]
        for line in shared {
            XCTAssertEqual(L(line.key, in: .zh), line.zh, line.key)
            XCTAssertEqual(L(line.key, in: .en), line.en, line.key)
        }
        XCTAssertEqual(Set(shared.map(\.key)), Set(CrashController.Lines.keys), "every line is checked as the phone's own")
        XCTAssertEqual(L("crash.cancel.notice.dismiss", in: .zh), "关闭提醒")
        XCTAssertEqual(L("crash.cancel.notice.dismiss", in: .en), "Dismiss notice")
    }
}

// MARK: - the controller: D8, I12 and the bounds

@MainActor
final class CrashOwedCancelTests: XCTestCase {
    private var now: TimeInterval = 1_000
    private var wall = Date(timeIntervalSince1970: 1_800_000_000)
    private var posts: [(route: CrashRelayRoute, json: String, endpoint: CrashRelayEndpoint, done: (CrashRelayOutcome) -> Void)] = []
    private var spoken: [String] = []
    private var notices: [String] = []
    private var phases: [CrashUIPhase] = []
    private let pair = CrashRelayEndpoint(relayURL: "wss://relay-a.example.com/agent", authToken: "t1")
    private let pair2 = CrashRelayEndpoint(relayURL: "wss://relay-a.example.com/agent", authToken: "t2")
    private let lines = CrashController.Lines()
    private var ticking: ManualCrashTicking!
    private var store: MemoryOwedCrashCancelStore!
    private var background: ExpiringBackgroundTime!

    override func setUp() {
        super.setUp()
        ticking = ManualCrashTicking()
        store = MemoryOwedCrashCancelStore()
        background = ExpiringBackgroundTime()
    }

    private func make(contact: String? = "+8613800000000") -> CrashController {
        let c = CrashController(
            motion: QuietMotion(), locate: { $0(nil) }, speak: { [unowned self] in self.spoken.append($0) },
            interruptPlayback: {}, siren: SirenPlayer(play: { _ in }, stop: {}, queued: { 2 }),
            send: { _ in }, socketReady: { false }, endpoint: { [unowned self] in self.pair },
            post: { [unowned self] route, json, endpoint, done in self.posts.append((route, json, endpoint, done)) },
            settings: { CrashSettings(contactNumber: contact, relayOptIn: contact != nil, logOnly: false) },
            now: { [unowned self] in self.now },
            backgroundTask: background, ticking: ticking, owedStore: store,
            wallClock: { [unowned self] in self.wall }
        )
        c.onCancelUnconfirmed = { [unowned self] in self.notices.append($0) }
        return c
    }

    private func escalate(_ c: CrashController) {
        c.handleSimulate()
        now += 15; c.handleTick()
        now += 30; c.handleTick()
    }

    private func ack(_ id: String) -> String { #"{"type":"crash.ack","incidentId":"\#(id)","status":"notified"}"# }

    /// I12: a cancel revived by a late ack after the controller was disarmed
    /// runs on the tick: it is retried, and given up and told at ten minutes.
    func testACancelRevivedByALateAckAfterTheDisarmKeepsTicking() throws {
        let c = make()
        c.arm()
        escalate(c)
        XCTAssertEqual(posts.map(\.route), [.alert])
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        c.credentialsRefused(pair)                 // a 1008 while the alert's POST is out
        c.riderTapCancelled()
        c.disarm()                                 // hands-free off: the incident's end disarms it
        XCTAssertFalse(ticking.running)
        posts[0].done(.acknowledged(ack(id)))      // the relay took it after all (and so accepted the pair)
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel], "the revived cancel goes at once")
        posts[1].done(.retryLater)
        XCTAssertEqual(c.pendingCancelCountForTesting, 1, "still owed")
        XCTAssertTrue(ticking.running, "an owed cancel with no tick is never tried again, nor given up and told")
        now += 1; ticking.fire()
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel, .cancel], "tried again on the tick")
    }

    /// I12, with the controller still armed: a cancel revived by a late answer
    /// may be told and given up during that same call (the clock is already
    /// past its limit). The tick the monitor runs on is not taken down with
    /// it: a crash is still detected afterwards.
    func testACancelGivenUpAsItIsRevivedKeepsTheTickRunning() throws {
        let c = make()
        c.arm()
        escalate(c)
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        posts[0].done(.retryLater)              // the alert's answer is still out
        c.riderTapCancelled()                   // called off: its cancel goes out
        posts[1].done(.unauthorised)            // the credential is refused: dropped, unless an answer turns up
        XCTAssertEqual(c.pendingCancelCountForTesting, 0)
        XCTAssertTrue(ticking.running, "armed: the monitor ticks")
        c.onCancelUnconfirmed = { [unowned self] line in
            self.notices.append(line)
            self.now += 601                     // told past its ten-minute limit by the clock, and the tick runs now
            c.handleTick()
        }
        c.handleAck(incidentId: id, status: .notified, detail: nil)   // the answer turns up after all
        XCTAssertEqual(c.pendingCancelCountForTesting, 0, "given up at its limit")
        XCTAssertEqual(notices.count, 1, "told once")
        XCTAssertTrue(ticking.running, "the monitor is armed: its tick goes on")
        c.onUIChange = { [unowned self] in self.phases.append($0) }
        c.handleSimulate()
        now += 15; ticking.fire()
        guard case .alarm = phases.last else { return XCTFail("a new crash is still detected: \(phases)") }
    }

    /// The sign-in-refused line is said only while the incident is on the
    /// crash screen: a refusal heard while the rider's cancelling tap is still
    /// taking that screen down is not said or shown about an incident that is
    /// over.
    func testARefusalHeardWhileTheIncidentIsBeingCalledOffIsNotAnnounced() throws {
        let c = make()
        c.arm()
        escalate(c)
        _ = try XCTUnwrap(c.activeIncidentIdForTesting)
        spoken = []
        phases = []
        c.onUIChange = { [unowned self, unowned c] phase in
            self.phases.append(phase)
            if case .hidden = phase { c.credentialsRefused(self.pair) }   // heard during the tap
        }
        c.riderTapCancelled()
        XCTAssertFalse(spoken.contains(lines.signedOut), "said about an incident that is over: \(spoken)")
        XCTAssertFalse(phases.contains { if case .escalated(let text) = $0 { text == lines.signedOut } else { false } },
                       "shown about an incident that is over: \(phases)")
    }

    /// The answer to an earlier incident's alert, arriving while a later one
    /// is on screen, is not said as though it were about the later one: each
    /// incident's line is said for its own answer, while it is on screen.
    func testAnAnswerToAnEarlierIncidentIsNotSaidAboutTheOneOnScreen() throws {
        let c = make()
        c.arm()
        escalate(c)                             // the first incident, its alert's POST out
        let first = try XCTUnwrap(c.activeIncidentIdForTesting)
        c.disarm()                              // hands-free off: that incident is over, its POST is still out
        c.arm()
        escalate(c)                             // a second incident, on screen
        let second = try XCTUnwrap(c.activeIncidentIdForTesting)
        XCTAssertNotEqual(first, second)
        spoken = []
        posts[0].done(.acknowledged(ack(first)))    // the relay answers the first incident's alert
        XCTAssertFalse(spoken.contains(lines.ackNotified),
                       "said about the incident on screen, whose alert is unanswered: \(spoken)")
        posts[1].done(.acknowledged(ack(second)))   // its own answer
        XCTAssertEqual(spoken.filter { $0 == lines.ackNotified }.count, 1, "said once, for its own incident")
    }

    /// D8: the told line for an earlier incident waits while another is open;
    /// its notice shows at once. The new incident's signed-out line is said.
    func testTheToldLineForAnEarlierIncidentWaitsForTheOpenOneToEnd() throws {
        let c = make()
        c.arm()
        escalate(c)
        let first = try XCTUnwrap(c.activeIncidentIdForTesting)
        posts[0].done(.acknowledged(ack(first)))
        c.riderTapCancelled()
        posts[1].done(.retryLater)
        now += 1; c.handleSimulate()
        now += 15; c.handleTick()
        now += 30; c.handleTick()
        for index in posts.indices.dropFirst(2) where posts[index].route == .cancel { posts[index].done(.retryLater) }
        spoken = []
        c.credentialsRefused(pair)
        XCTAssertEqual(spoken, [lines.signedOut], "only the open incident's line")
        XCTAssertEqual(notices, [lines.cancelUnconfirmed], "the notice shows at once")
        c.riderTapCancelled()
        XCTAssertEqual(spoken, [lines.signedOut, lines.cancelUnconfirmed], "said once no incident is open")
    }

    /// D8: the told line heard back during a new incident does not cancel it.
    func testTheToldLineHeardBackDuringANewIncidentDoesNotCancelIt() throws {
        let c = make()
        c.arm()
        escalate(c)
        let first = try XCTUnwrap(c.activeIncidentIdForTesting)
        posts[0].done(.acknowledged(ack(first)))
        c.riderTapCancelled()
        posts[1].done(.retryLater)
        now += 1
        c.handleSimulate()                  // a real crash: check-in
        c.credentialsRefused(pair)          // the old cancel cannot go: the rider is told
        XCTAssertEqual(notices, [lines.cancelUnconfirmed])
        for language in [AppLanguage.en, .zh] {
            XCTAssertFalse(c.riderTranscript(L("crash.cancel.unconfirmed", in: language)))
        }
        XCTAssertTrue(c.hasActiveIncident, "the phone's own line did not call off a real crash")
    }

    /// I12: an owed cancel is kept on disk, with neither credential nor
    /// contact, and goes when it lands.
    func testAnOwedCancelIsKeptOnDiskUntilItLands() throws {
        let c = make()
        c.arm()
        escalate(c)
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        posts[0].done(.acknowledged(ack(id)))
        XCTAssertEqual(store.load(), [], "nothing is owed before the cancel")
        wall += 50
        c.riderTapCancelled()
        let record = try XCTUnwrap(store.load().first)
        XCTAssertEqual(record.incidentId, id)
        XCTAssertEqual(record.relayURL, pair.relayURL)
        XCTAssertEqual(record.owedSince, wall)
        let written = String(decoding: try JSONEncoder().encode(record), as: UTF8.self)
        XCTAssertFalse(written.contains("t1"), "no credential")
        XCTAssertFalse(written.contains("13800000000"), "no contact")
        posts[1].done(.accepted)
        XCTAssertEqual(store.load(), [])
    }

    /// I12: the system taking back the background time with a cancel still
    /// owed tells the rider then.
    func testTheRiderIsToldWhenTheBackgroundTimeRunsOut() throws {
        let c = make()
        c.arm()
        escalate(c)
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        posts[0].done(.acknowledged(ack(id)))
        c.riderTapCancelled()
        XCTAssertTrue(notices.isEmpty)
        background.expiration?()
        XCTAssertEqual(notices, [lines.cancelUnconfirmed])
        XCTAssertEqual(spoken.last, lines.cancelUnconfirmed)
        XCTAssertEqual(background.open, 0, "the time is handed back")
        XCTAssertEqual(store.load().count, 1, "still owed: kept for the next launch")
    }

    /// I1: two cancels owed are told while a third incident is open (the
    /// background time runs out), and one of them lands before that incident
    /// ends. The line is said exactly once, when the incident ends: not over
    /// it, and not never because the other cancel landed.
    func testTwoCancelsToldWhileAnIncidentIsOpenGetTheLineOnceWhenItEnds() throws {
        let c = make()
        var owed: [String] = []
        for _ in 0..<2 {
            c.arm()
            escalate(c)
            let id = try XCTUnwrap(c.activeIncidentIdForTesting)
            posts.first { $0.route == .alert && $0.json.contains(id) }?.done(.acknowledged(ack(id)))
            c.riderTapCancelled()
            owed.append(id)
        }
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel, .alert, .cancel])
        // A third incident is open when the rider is told about both.
        c.arm()
        c.handleSimulate()
        background.expiration?()
        XCTAssertEqual(notices, [lines.cancelUnconfirmed, lines.cancelUnconfirmed])
        XCTAssertFalse(spoken.contains(lines.cancelUnconfirmed), "not said over the open incident")
        // The second one lands. The first is still owed.
        let landed = try XCTUnwrap(posts.lastIndex { $0.route == .cancel && $0.json.contains(owed[1]) })
        posts[landed].done(.accepted)
        XCTAssertFalse(spoken.contains(lines.cancelUnconfirmed), "still not said over the open incident")
        XCTAssertFalse(store.load().isEmpty, "the first cancel is still owed")
        // The incident ends: said once, for the cancel still owed.
        c.riderTapCancelled()
        XCTAssertEqual(spoken.filter { $0 == lines.cancelUnconfirmed }.count, 1)
        XCTAssertEqual(notices.count, 2)
    }

    /// I12: on the next launch, within the ten minutes, the owed cancel is
    /// shown and tried again with the credential the app has for its relay.
    func testAnOwedCancelIsTriedAgainOnTheNextLaunch() throws {
        store.save([OwedCrashCancel(incidentId: "INC-1", relayURL: pair.relayURL,
                                    incidentStartedAt: wall - 120, owedSince: wall - 60)])
        let c = make()
        c.resumeOwedCancels { [unowned self] relay in relay == self.pair.relayURL ? self.pair2 : nil }
        XCTAssertEqual(notices, [lines.cancelUnconfirmed], "shown until it lands or is dismissed")
        XCTAssertEqual(posts.map(\.route), [.cancel])
        XCTAssertEqual(posts.first?.endpoint, pair2)
        XCTAssertTrue(posts.first?.json.contains("INC-1") ?? false)
        XCTAssertTrue(ticking.running)
        var cleared = 0
        c.onCancelNoticeCleared = { cleared += 1 }
        posts[0].done(.accepted)
        XCTAssertEqual(cleared, 1)
        XCTAssertEqual(store.load(), [])
    }

    /// I12: a cancel given up while its last POST is out is not told yet (the
    /// POST may still land); it stays on disk until he is, so a relaunch in
    /// that window still shows the notice.
    func testACancelGivenUpWhileItsPostIsOutStaysOnDiskUntilTheRiderIsTold() throws {
        let c = make()
        c.arm()
        escalate(c)
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        c.riderTapCancelled()
        var answered = 1                      // the alert's POST stays out
        for _ in 0..<640 {
            now += 1
            c.handleTick()
            while posts.count - 1 > answered {    // all but the newest cancel POST answered
                posts[answered].done(.retryLater)
                answered += 1
            }
        }
        c.handleAck(incidentId: id, status: .notified, detail: nil)   // taken after all
        XCTAssertTrue(notices.isEmpty, "its last POST is still out")
        XCTAssertEqual(store.load().map(\.incidentId), [id])
        let relaunched = make()                  // the app is killed here
        relaunched.resumeOwedCancels { _ in nil }
        XCTAssertEqual(notices, [lines.cancelUnconfirmed])
    }

    /// I12: past the ten minutes it is not tried, but the rider is still shown it.
    func testAnOwedCancelPastTheTenMinutesIsShownAndForgotten() {
        store.save([OwedCrashCancel(incidentId: "INC-2", relayURL: pair.relayURL,
                                    incidentStartedAt: wall - 900, owedSince: wall - 700)])
        let c = make()
        c.resumeOwedCancels { _ in nil }
        XCTAssertEqual(notices, [lines.cancelUnconfirmed])
        XCTAssertTrue(posts.isEmpty)
        XCTAssertEqual(store.load(), [])
    }

    /// I12: a record from the last run stays on disk until it is taken up,
    /// whatever the controller does first.
    func testARecordFromTheLastRunSurvivesUntilItIsTakenUp() {
        let record = OwedCrashCancel(incidentId: "INC-3", relayURL: pair.relayURL,
                                     incidentStartedAt: wall - 100, owedSince: wall - 30)
        store.save([record])
        let c = make()
        c.arm()
        c.credentialAccepted(pair)
        c.disarm()
        XCTAssertEqual(store.load(), [record])
        c.resumeOwedCancels { _ in nil }       // no credential for that relay: it waits
        XCTAssertTrue(posts.isEmpty, "nothing is posted without a credential")
        XCTAssertEqual(store.load(), [record], "still on disk while it waits")
        c.credentialAccepted(pair)
        XCTAssertEqual(posts.map(\.route), [.cancel])
    }

    /// Dismissing the notice closes the reminder, not the cancel: the record
    /// stays on disk, flagged dismissed, and is retried silently; a 401 on it
    /// shows no notice.
    func testDismissingTheNoticeKeepsTheRecordSilent() throws {
        let c = make()
        c.arm()
        escalate(c)
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        posts[0].done(.acknowledged(ack(id)))
        c.credentialsRefused(pair)
        c.riderTapCancelled()
        XCTAssertEqual(notices, [lines.cancelUnconfirmed])
        XCTAssertEqual(store.load().count, 1)
        c.cancelNoticeDismissed()
        XCTAssertEqual(store.load().count, 1, "the cancel is still owed")
        XCTAssertTrue(try XCTUnwrap(store.load().first).dismissed, "flagged dismissed")
        c.credentialAccepted(pair)                   // the relay takes the pair again: it is retried
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel], "retried silently")
        posts[1].done(.unauthorised)
        XCTAssertEqual(notices.count, 1, "a 401 on a dismissed cancel shows no notice")
    }

    /// Bounds: a record is dropped 11 minutes after its incident ended, once
    /// nothing is owed for it; a late ack after that does nothing.
    func testARecordIsDroppedElevenMinutesAfterItsIncidentEnded() throws {
        let c = make()
        c.arm()
        escalate(c)
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        c.riderTapCancelled()
        posts[1].done(.accepted)
        posts[0].done(.retryLater)
        now += 600; ticking.fire()
        XCTAssertEqual(c.incidentRecordCountForTesting, 1)
        now += 61; ticking.fire()
        XCTAssertEqual(c.incidentRecordCountForTesting, 0)
        c.handleAck(incidentId: id, status: .notified, detail: nil)
        XCTAssertEqual(posts.count, 2)
    }

    /// I5: a refusal pauses the open incident's alert, it never stops it: the
    /// relay accepting the pair again sends it at once, then on its steps.
    func testAnAlertHeldByARefusalGoesAgainAtOnceWhenThePairIsAccepted() throws {
        let c = make()
        c.arm()
        c.credentialsRefused(pair)          // refused before the incident
        escalate(c)
        XCTAssertEqual(spoken.last, lines.signedOut)
        XCTAssertTrue(posts.isEmpty, "nothing goes with a refused pair")
        c.credentialAccepted(pair)          // a session started with it again
        XCTAssertEqual(posts.map(\.route), [.alert], "sent at once")
        posts[0].done(.retryLater)
        now += 1; c.handleTick()
        XCTAssertEqual(posts.map(\.route), [.alert, .alert], "then on its steps")
        XCTAssertEqual(spoken.filter { $0 == lines.signedOut }.count, 1, "the signed-out line stays said once")
    }

    /// An alert built while its pair is refused, and never sent, is called
    /// off with nothing owed: the relay has nothing to cancel, and the rider
    /// is not told the contact may not know.
    func testAnAlertHeldByARefusalAndNeverSentOwesNoCancel() {
        let c = make()
        c.arm()
        c.credentialsRefused(pair)
        escalate(c)
        XCTAssertTrue(posts.isEmpty)
        c.riderTapCancelled()
        XCTAssertEqual(c.pendingCancelCountForTesting, 0)
        c.credentialAccepted(pair)
        XCTAssertTrue(posts.isEmpty, "\(posts.map(\.route))")
        XCTAssertFalse(spoken.contains(lines.cancelUnconfirmed))
        XCTAssertTrue(notices.isEmpty)
    }

    /// I5: the same when the refusal comes while the alert's POST is out.
    func testAnAlertRefusedOnItsWayGoesAgainWhenThePairIsAccepted() throws {
        let c = make()
        c.arm()
        escalate(c)
        XCTAssertEqual(posts.map(\.route), [.alert])
        c.credentialsRefused(pair)
        posts[0].done(.retryLater)
        now += 30; c.handleTick()
        XCTAssertEqual(posts.count, 1, "paused")
        c.credentialAccepted(pair)
        XCTAssertEqual(posts.map(\.route), [.alert, .alert])
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        posts[1].done(.acknowledged(ack(id)))
        XCTAssertEqual(spoken.last, lines.ackNotified, "a later ack still wins")
    }

    /// A refusal of the credential a cancel restored from the last run goes
    /// with asks for no sign-in: its notice is up already.
    func testARefusalOfARestoredCancelsCredentialAsksForNoSignIn() {
        store.save([OwedCrashCancel(incidentId: "INC-4", relayURL: pair.relayURL,
                                    incidentStartedAt: wall - 60, owedSince: wall - 30)])
        let c = make()
        var asked = 0
        c.onCredentialsRefused = { asked += 1 }
        c.resumeOwedCancels { [unowned self] _ in self.pair }   // the pair hands-free uses as well
        XCTAssertEqual(posts.map(\.route), [.cancel])
        posts[0].done(.unauthorised)
        XCTAssertEqual(asked, 0)
        XCTAssertEqual(notices, [lines.cancelUnconfirmed])
    }

    /// Bounds: never more than 32 records.
    func testAtMostThirtyTwoRecordsAreKept() {
        let c = make()
        c.arm()
        for _ in 0..<40 {
            escalate(c)
            c.riderTapCancelled()
            now += 1
        }
        XCTAssertLessThanOrEqual(c.incidentRecordCountForTesting, CrashController.maxIncidentRecords)
    }

    /// Bounds: an owed cancel moves only to a credential its relay accepted
    /// after its own was first used.
    func testAnOwedCancelDoesNotMoveToACredentialAcceptedBeforeItsOwnWasUsed() throws {
        let c = make()
        c.arm()
        c.credentialAccepted(pair2)     // accepted before the incident
        escalate(c)
        let id = try XCTUnwrap(c.activeIncidentIdForTesting)
        posts[0].done(.acknowledged(ack(id)))
        c.riderTapCancelled()
        posts[1].done(.unauthorised)
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel], "not with the older credential")
        XCTAssertEqual(notices, [lines.cancelUnconfirmed])
        c.credentialAccepted(pair2)     // accepted again, now after
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel, .cancel])
        XCTAssertEqual(posts.last?.endpoint, pair2)
    }
}

// MARK: - the session: D8 speech

@MainActor
final class SessionCrashSpeechTests: XCTestCase {
    private var relay: LoopbackRelay!
    private var session: AgentSession!

    override func setUp() async throws {
        relay = try LoopbackRelay()
        try await relay.start()
        session = AgentSession()
        try session.prepareSyntheticAudioQA()
        PresentationGate.shared.setIncidentShowing(false)
    }

    override func tearDown() async throws {
        session.crashController.disarm()
        session.stop()
        session.finishSyntheticAudioQA()
        relay.stop()
        PresentationGate.shared.setIncidentShowing(false)
    }

    private func startedSession() async throws {
        session.start(url: relay.agentURL.absoluteString, allowSelfSignedTls: false)
        try await waitUntil("session.start") { self.relay.sessionStarts().count == 1 }
        relay.current?.send(text: LoopbackRelay.sessionStarted())
        try await waitUntil("ready") { self.session.state.connection == .ready }
        session.crashController.arm()
    }

    private let hazard = #"{"type":"hazard.alert","threat":"vehicle","direction":"rear","severity":"danger","label":"后方来车","message":"HAZARD-LINE","advice":"靠边","ttcSeconds":3,"interrupt":true}"#

    /// D8: a hazard alert during an incident is dropped: not said, not shown,
    /// and it does not cut the check-in line.
    func testAHazardAlertDuringAnIncidentIsDropped() async throws {
        try await startedSession()
        session.debugSynthesizerSpeaking = true
        session.crashController.handleSimulate()
        session.debugSpeechLog = []
        session.debugReceive(text: hazard)
        XCTAssertFalse(session.debugSpeechLog.contains("stop"), "the check-in line was cut: \(session.debugSpeechLog)")
        XCTAssertFalse(session.debugSpeechLog.contains { $0.contains("HAZARD-LINE") })
        XCTAssertNil(session.state.hazardAlert)
    }

    /// A typed turn during the check-in does not cut its line.
    func testATypedTurnDoesNotCutTheCheckInLine() async throws {
        try await startedSession()
        session.debugSynthesizerSpeaking = true
        session.crashController.handleSimulate()
        session.debugSpeechLog = []
        _ = session.sendTextInput("你好")
        XCTAssertFalse(session.debugSpeechLog.contains("stop"), "\(session.debugSpeechLog)")
    }

    /// D8: a crash line never cuts another: a new incident's check-in waits
    /// behind the told line still being said.
    func testANewCheckInWaitsBehindTheToldLine() async throws {
        let crash = session.crashController
        crash.arm()
        crash.handleSimulate()
        session.debugAdvanceCrashClock(by: 15); crash.handleTick()
        session.debugAdvanceCrashClock(by: 30); crash.handleTick()
        let first = try XCTUnwrap(crash.activeIncidentIdForTesting)
        try await waitUntil(timeout: 10, "the alert is built") { crash.pendingAlertJsonForTesting != nil }
        crash.handleAck(incidentId: first, status: .notified, detail: nil)
        crash.credentialsRefused(session.debugCrashEndpoint)
        session.debugSynthesizerSpeaking = true
        session.debugSpeechLog = []
        crash.riderTapCancelled()
        XCTAssertEqual(session.debugSpeechLog.last, "speak:" + CrashController.Lines().cancelUnconfirmed)
        session.debugSpeechLog = []
        crash.arm()
        crash.handleSimulate()
        XCTAssertEqual(session.debugSpeechLog, ["queue:" + CrashController.Lines().checkIn], "not cut: queued")
    }

    /// D8: anything else said while a crash line is being said, with no
    /// incident open, is dropped (it would otherwise be said under the crash
    /// line's protection).
    func testOtherSpeechBehindTheToldLineIsDropped() async throws {
        let crash = session.crashController
        crash.arm()
        crash.handleSimulate()
        session.debugAdvanceCrashClock(by: 15); crash.handleTick()
        session.debugAdvanceCrashClock(by: 30); crash.handleTick()
        let first = try XCTUnwrap(crash.activeIncidentIdForTesting)
        try await waitUntil(timeout: 10, "the alert is built") { crash.pendingAlertJsonForTesting != nil }
        crash.handleAck(incidentId: first, status: .notified, detail: nil)
        crash.credentialsRefused(session.debugCrashEndpoint)
        session.debugSynthesizerSpeaking = true
        crash.riderTapCancelled()
        session.debugSpeechLog = []
        session.debugReceive(text: hazard)
        XCTAssertEqual(session.debugSpeechLog, ["drop:HAZARD-LINE 靠边"])
    }

    /// A sign-in held back during an incident is not asked for once the rider
    /// has signed out of that credential.
    func testASignInHeldDuringAnIncidentIsDroppedWhenTheRiderSignsOutOfIt() {
        let pair = CrashRelayEndpoint(relayURL: "wss://relay-a.example.com/agent", authToken: "t1")
        session.debugSetCrashEndpoint(pair)
        let crash = session.crashController
        crash.arm()
        crash.handleSimulate()
        session.debugEndHandsFree(for: .credentialsRejected)
        XCTAssertFalse(session.state.authRequired, "held while the check-in is up")
        session.riderSignedOut(relay: pair.relayURL, token: pair.authToken)
        crash.riderTapCancelled()
        XCTAssertFalse(session.state.authRequired, "the rider ended that credential")
    }

    /// The first incident's told line and the second's signed-out line come
    /// in one step: only the open incident's line is said then, and the told
    /// line once it has ended, not cut by anything.
    func testTheToldLineDuringASecondIncidentWaitsAndIsNotCut() async throws {
        let crash = session.crashController
        crash.arm()
        crash.handleSimulate()
        session.debugAdvanceCrashClock(by: 15); crash.handleTick()
        session.debugAdvanceCrashClock(by: 30); crash.handleTick()
        let first = try XCTUnwrap(crash.activeIncidentIdForTesting)
        try await waitUntil(timeout: 10, "the alert is built") { crash.pendingAlertJsonForTesting != nil }
        crash.handleAck(incidentId: first, status: .notified, detail: nil)
        crash.riderTapCancelled()   // its cancel cannot go: no relay URL here
        XCTAssertEqual(crash.pendingCancelCountForTesting, 1)
        crash.arm()   // hands-free off: the first incident's end disarmed it
        crash.handleSimulate()
        session.debugAdvanceCrashClock(by: 15); crash.handleTick()
        session.debugAdvanceCrashClock(by: 30); crash.handleTick()
        session.debugSynthesizerSpeaking = true
        session.debugSpeechLog = []
        crash.credentialsRefused(session.debugCrashEndpoint)
        let lines = CrashController.Lines()
        // Said, or queued behind the check-in line still being said; never the told line.
        XCTAssertEqual(session.debugSpeechLog.filter { $0 != "stop" }.map { $0.replacingOccurrences(of: "queue:", with: "speak:") },
                       ["speak:" + lines.signedOut], "the told line waits for the second incident to end")
        XCTAssertEqual(session.state.crashCancelNotice, lines.cancelUnconfirmed, "its notice shows at once")
        session.debugSpeechLog = []
        crash.riderTapCancelled()
        XCTAssertEqual(session.debugSpeechLog.last, "speak:" + lines.cancelUnconfirmed)
        XCTAssertEqual(session.debugSpeechLog.filter { $0.hasPrefix("speak:") || $0.hasPrefix("queue:") }.count, 1)
    }

    /// D9: a call takes the audio while the check-in line is said: the line is
    /// cut, nothing crash-related is said during the call, and the check-in
    /// line is said again once the audio is back, the incident still open.
    func testACheckInLineCutByACallIsSaidAgainWhenItEnds() {
        let crash = session.crashController
        crash.arm()
        session.debugSynthesizerSpeaking = true
        crash.handleSimulate()
        session.debugSpeechLog = []
        session.suspendAudio()                       // the call takes the audio
        XCTAssertEqual(session.debugSpeechLog, ["stop"])
        let lines = CrashController.Lines()
        session.debugSpeechLog = []
        session.debugSynthesizerSpeaking = false
        session.debugAudioCameBack()
        XCTAssertEqual(session.debugSpeechLog, ["speak:" + lines.checkIn])
    }

    /// D9: a crash line due during the call is held and said after it, once.
    func testACrashLineDueDuringACallIsSaidAfterIt() async throws {
        let crash = session.crashController
        crash.arm()
        crash.handleSimulate()
        session.debugAdvanceCrashClock(by: 15); crash.handleTick()
        session.debugAdvanceCrashClock(by: 30); crash.handleTick()
        let id = try XCTUnwrap(crash.activeIncidentIdForTesting)
        try await waitUntil(timeout: 10, "the alert is built") { crash.pendingAlertJsonForTesting != nil }
        let lines = CrashController.Lines()
        session.debugUtteranceFinished(lines.checkIn)    // the check-in was said in full before the call
        session.suspendAudio()
        session.debugSpeechLog = []
        crash.handleAck(incidentId: id, status: .notified, detail: nil)
        XCTAssertEqual(session.debugSpeechLog, ["hold:" + lines.ackNotified], "nothing said during the call")
        session.debugSpeechLog = []
        session.debugAudioCameBack()
        XCTAssertEqual(session.debugSpeechLog, ["speak:" + lines.ackNotified])
    }

    /// D9: of the crash lines given to the synthesizer, only those not yet
    /// finished when the call takes the audio are said again after it.
    func testALineFinishedBeforeACallIsNotSaidAgainAfterIt() async throws {
        let crash = session.crashController
        crash.credentialsRefused(session.debugCrashEndpoint)
        crash.arm()
        session.debugSynthesizerSpeaking = true
        crash.handleSimulate()
        let lines = CrashController.Lines()
        session.debugAdvanceCrashClock(by: 15); crash.handleTick()
        session.debugAdvanceCrashClock(by: 30); crash.handleTick()
        try await waitUntil(timeout: 10, "the signed-out line queued") {
            self.session.debugSpeechLog.contains("queue:" + lines.signedOut)
        }
        session.debugUtteranceFinished(lines.checkIn)    // said in full; the signed-out line is being said
        session.suspendAudio()
        session.debugSpeechLog = []
        session.debugSynthesizerSpeaking = false
        session.debugAudioCameBack()
        XCTAssertEqual(session.debugSpeechLog, ["speak:" + lines.signedOut])
        crash.riderTapCancelled()
    }

    /// D9: a check-in held by a call is not said once the incident is over.
    func testALineHeldByACallIsDroppedIfTheIncidentEndedMeanwhile() {
        let crash = session.crashController
        crash.arm()
        session.debugSynthesizerSpeaking = true
        crash.handleSimulate()
        session.suspendAudio()
        crash.riderTapCancelled()                    // a tap still cancels during the call
        XCTAssertEqual(session.state.crashPhase, .hidden)
        session.debugSpeechLog = []
        session.debugSynthesizerSpeaking = false
        session.debugAudioCameBack()
        XCTAssertFalse(session.debugSpeechLog.contains { $0.hasPrefix("speak:") }, "\(session.debugSpeechLog)")
    }

    /// D8: the assistant's audio is not played over the "contact may not know"
    /// line said after an incident: it is dropped.
    func testTheAssistantsAudioIsNotPlayedOverTheToldLine() async throws {
        let crash = session.crashController
        crash.arm()
        crash.handleSimulate()
        session.debugAdvanceCrashClock(by: 15); crash.handleTick()
        session.debugAdvanceCrashClock(by: 30); crash.handleTick()
        let first = try XCTUnwrap(crash.activeIncidentIdForTesting)
        try await waitUntil(timeout: 10, "the alert is built") { crash.pendingAlertJsonForTesting != nil }
        crash.handleAck(incidentId: first, status: .notified, detail: nil)
        crash.credentialsRefused(session.debugCrashEndpoint)
        session.debugSynthesizerSpeaking = true
        crash.riderTapCancelled()
        XCTAssertEqual(session.debugSpeechLog.last, "speak:" + CrashController.Lines().cancelUnconfirmed)
        var played = 0
        session.debugReplyAudioSink = { _ in played += 1 }
        session.debugReceive(pcm: Data(count: 4_800))
        XCTAssertEqual(played, 0)
        session.debugUtteranceFinished(CrashController.Lines().cancelUnconfirmed)
        session.debugReceive(pcm: Data(count: 4_800))
        XCTAssertEqual(played, 1, "played once the line is over")
    }

    /// A second incident's notice, with the same words, is announced again.
    func testASecondTellingIsAnnouncedAgain() async throws {
        let crash = session.crashController
        var serials: [Int] = []
        for _ in 0..<2 {
            crash.arm()
            crash.handleSimulate()
            session.debugAdvanceCrashClock(by: 15); crash.handleTick()
            session.debugAdvanceCrashClock(by: 30); crash.handleTick()
            let id = try XCTUnwrap(crash.activeIncidentIdForTesting)
            try await waitUntil(timeout: 10, "the alert is built") { crash.pendingAlertJsonForTesting != nil }
            crash.handleAck(incidentId: id, status: .notified, detail: nil)
            crash.credentialsRefused(session.debugCrashEndpoint)
            crash.riderTapCancelled()
            serials.append(session.state.crashCancelNoticeSerial)
            crash.credentialAccepted(session.debugCrashEndpoint)
        }
        XCTAssertEqual(session.state.crashCancelNotice, CrashController.Lines().cancelUnconfirmed)
        XCTAssertEqual(serials.count, 2)
        XCTAssertGreaterThan(serials[1], serials[0], "the view announces on each change of the serial")
    }
}
