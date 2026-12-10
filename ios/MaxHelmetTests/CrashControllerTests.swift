import XCTest
import CoreLocation
@testable import MaxHelmet

private final class FakeMotion: MotionStreaming, @unchecked Sendable {
    var onSample: ((CrashSample) -> Void)?
    var started = false
    func start() { started = true }
    func stop() { started = false }
}

@MainActor
final class CrashControllerTests: XCTestCase {

    private var sent: [String] = []
    private var spoken: [String] = []
    private var sirenOn = 0
    private var sirenOff = 0
    private var interrupted = 0
    private var phases: [CrashUIPhase] = []
    private var now: TimeInterval = 100
    private var settings = CrashSettings(contactNumber: "+8613800000000", relayOptIn: true, logOnly: false)
    private var motion = FakeMotion()
    /// Siren loops queued and not played through: nothing plays them here.
    private var sirenQueued = 0

    private func makeSiren() -> SirenPlayer {
        SirenPlayer(
            play: { [weak self] _ in self?.sirenOn += 1; self?.sirenQueued += 1 },
            stop: { [weak self] in self?.sirenOff += 1; self?.sirenQueued = 0 },
            queued: { [weak self] in self?.sirenQueued ?? 0 }
        )
    }

    private func makeController() -> CrashController {
        let controller = CrashController(
            motion: motion,
            locate: { completion in completion(.init(latitude: 31.23, longitude: 121.47)) },
            speak: { [weak self] line in self?.spoken.append(line) },
            interruptPlayback: { [weak self] in self?.interrupted += 1 },
            siren: makeSiren(),
            send: { [weak self] json in self?.sent.append(json) },
            settings: { [weak self] in self!.settings },
            now: { [weak self] in self!.now }
        )
        controller.onUIChange = { [weak self] phase in self?.phases.append(phase) }
        return controller
    }

    func testArmStartsMotionAndSimulateSpeaksCheckIn() {
        let controller = makeController()
        controller.arm()
        XCTAssertTrue(motion.started)
        controller.handleSimulate()
        XCTAssertEqual(interrupted, 1, "check-in cuts agent speech first")
        XCTAssertEqual(spoken.count, 1)
        XCTAssertTrue(spoken[0].contains("你还好吗"))
        guard case .checkIn = phases.last else { return XCTFail("UI must show check-in") }
    }

    func testFullTimeoutFlowEscalatesWithOptedInContact() throws {
        let controller = makeController()
        controller.arm()
        controller.handleSimulate()
        now += 15
        controller.handleTick()
        XCTAssertEqual(sirenOn, 2, "alarm starts the siren: its first loop and the one queued behind it")
        guard case .alarm = phases.last else { return XCTFail("UI must show alarm") }
        now += 30
        controller.handleTick()
        XCTAssertEqual(sent.count, 1)
        let parsed = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(sent[0].utf8)) as? [String: Any])
        XCTAssertEqual(parsed["type"] as? String, ClientEventTypes.crashAlert)
        XCTAssertEqual(parsed["contactOptIn"] as? Bool, true)
        XCTAssertEqual(parsed["contactNumber"] as? String, "+8613800000000")
        XCTAssertEqual(parsed["lat"] as? Double ?? 0, 31.23, accuracy: 0.001)
    }

    /// Advance the staged countdowns: 15 s check-in → alarm, then 30 s alarm → escalated.
    private func escalate(_ controller: CrashController) {
        now += 15
        controller.handleTick()
        now += 30
        controller.handleTick()
    }

    func testAckOutcomesSpeakTheTruth() {
        // One incident each: an incident takes only its first answer.
        let notified = makeController()
        notified.arm()
        notified.handleSimulate()
        escalate(notified)
        notified.handleAck(incidentId: notified.activeIncidentIdForTesting ?? "", status: .notified, detail: nil)
        XCTAssertTrue(spoken.last?.contains("已通知紧急联系人") ?? false)
        notified.disarm()

        spoken = []
        let unconfigured = makeController()
        unconfigured.arm()
        unconfigured.handleSimulate()
        escalate(unconfigured)
        unconfigured.handleAck(incidentId: unconfigured.activeIncidentIdForTesting ?? "", status: .unconfigured, detail: nil)
        XCTAssertTrue(spoken.last?.contains("手动拨打") ?? false, "unconfigured must never sound like success")
    }

    func testAnIncidentsAnswerIsSpokenOnceHoweverManyCopiesAreAnswered() {
        let controller = makeController()
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        let incidentId = controller.activeIncidentIdForTesting ?? ""
        // The alert was resent on its cadence; the relay answers every copy.
        now += 1
        controller.handleTick()
        XCTAssertEqual(sent.count, 2)
        spoken = []
        phases = []
        controller.handleAck(incidentId: incidentId, status: .notified, detail: nil)
        controller.handleAck(incidentId: incidentId, status: .notified, detail: nil)
        controller.handleAck(incidentId: incidentId, status: .failed, detail: nil)
        XCTAssertEqual(spoken, [CrashController.Lines().ackNotified])
        XCTAssertEqual(phases, [.escalated(ackText: CrashController.Lines().ackNotified)])
    }

    func testAnAnswerAfterTheRiderCancelledIsNeitherSpokenNorShown() {
        // Hands-free on: the socket is up and nothing disarms the controller.
        let controller = makeController()
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        let incidentId = controller.activeIncidentIdForTesting ?? ""
        controller.riderTapCancelled()
        spoken = []
        phases = []
        controller.handleAck(incidentId: incidentId, status: .notified, detail: nil)
        XCTAssertTrue(spoken.isEmpty, "no \"your contact has been notified\" after \"I'm OK\"")
        XCTAssertTrue(phases.isEmpty)
    }

    func testUnconfiguredAckAppendsTheServersDetail() {
        let controller = makeController()
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        let incidentId = controller.activeIncidentIdForTesting ?? ""
        controller.handleAck(incidentId: incidentId, status: .unconfigured, detail: "未开启紧急联系人通知")
        XCTAssertTrue(spoken.last?.contains("未开启紧急联系人通知") ?? false, "the server's actual reason must reach the rider")
    }

    func testTapCancelDuringAlarmStopsSirenAndNeverEscalates() {
        let controller = makeController()
        controller.arm()
        controller.handleSimulate()
        now += 15
        controller.handleTick()
        controller.riderTapCancelled()
        XCTAssertEqual(sirenOff, 1)
        XCTAssertEqual(phases.last, .hidden)
        now += 60
        controller.handleTick()
        XCTAssertTrue(sent.isEmpty, "cancelled incident must not escalate")
    }

    func testVoiceCancelMatchesMeiShi() {
        let controller = makeController()
        controller.arm()
        controller.handleSimulate()
        controller.riderTranscript("我没事，刚才手滑了")
        XCTAssertEqual(phases.last, .hidden)
    }

    func testVoiceCancelUnderstandsEnglishAndChinese() {
        for phrase in ["I'm OK", "I\u{2019}m okay.", "I\u{2018}m OK", "I`m ok", "cancel", "please cancel it",
                       "I am fine, false alarm", "no crash, cancel", "我没事", "取消", "没事，取消吧"] {
            XCTAssertTrue(riderCancelsCrashCheckIn(phrase), phrase)
        }
        let controller = makeController()
        controller.arm()
        controller.handleSimulate()
        controller.riderTranscript("I'm OK")
        XCTAssertEqual(phases.last, .hidden, "an English rider can call off the check-in")
    }

    func testVoiceCancelIgnoresNegationsAndOtherSentences() {
        for phrase in ["I'm not OK", "I\u{2019}m not okay", "don't cancel", "do not cancel", "I don't want to cancel",
                       "never cancel", "I can't cancel this", "不要取消", "别取消", "不用取消", "不是没事", "我不是没事",
                       "你没事吧", "cancellation policy", "okra", "help me", "", "I'm OKAY but not fine",
                       // The check-in line itself, picked up by the microphone.
                       "检测到疑似摔车。你还好吗？没事请回答“我没事”，或点一下屏幕。",
                       "Possible crash detected. Are you OK? If you're fine, say I'm OK, or tap the screen."] {
            XCTAssertFalse(riderCancelsCrashCheckIn(phrase), phrase)
        }
        let controller = makeController()
        controller.arm()
        controller.handleSimulate()
        controller.riderTranscript("I'm not OK")
        guard case .checkIn = phases.last else { return XCTFail("a negation must not cancel") }
    }

    func testPiecesOfTheCheckInLineHeardBackNeverCancel() {
        // The lines as spoken: 检测到疑似摔车。你还好吗？没事请回答“我没事”，或点一下屏幕。
        // and "Possible crash detected. Are you OK? If you're fine, say I'm OK, or tap the screen."
        let echoes = [
            // Chinese: start, middle, a piece ending in the answer (the recogniser drops the quotation marks), end, whole.
            "检测到疑似摔车", "你还好吗？没事", "还好吗没事", "回答我没事", "请回答“我没事”", "我没事，或点一下屏幕",
            "检测到疑似摔车。你还好吗？没事请回答我没事，或点一下屏幕。",
            // English: start, middle, a piece ending in the answer, end, whole.
            "Possible crash detected", "are you OK? If you're fine", "fine, say I'm OK", "I'm OK, or tap the screen",
            "Possible crash detected. Are you OK? If you're fine, say I'm OK, or tap the screen."
        ]
        for echo in echoes {
            XCTAssertFalse(riderCancelsCrashCheckIn(echo), echo)
        }
        // The answers on their own are still the rider's.
        for answer in ["我没事", "没事", "取消", "我没事。", "I'm OK", "I am OK", "cancel", "Cancel."] {
            XCTAssertTrue(riderCancelsCrashCheckIn(answer), answer)
        }
        // Both lines are checked whatever the app's language is.
        let theme = VisorTheme.shared
        let before = theme.languageChoice
        defer { theme.selectLanguage(before) }
        theme.selectLanguage(.en)
        XCTAssertFalse(riderCancelsCrashCheckIn("回答我没事"))
        theme.selectLanguage(.zh)
        XCTAssertFalse(riderCancelsCrashCheckIn("I'm OK, or tap the screen"))

        let controller = makeController()
        controller.arm()
        controller.handleSimulate()
        controller.riderTranscript("回答我没事")
        guard case .checkIn = phases.last else { return XCTFail("the line's own echo must not cancel the check-in") }
        controller.riderTranscript("我没事")
        XCTAssertEqual(phases.last, .hidden, "the rider's answer still cancels")
    }

    /// The one rule both apps implement, with the cases both must decide the same way.
    func testTheSharedCancelRuleDecidesEveryAgreedCase() {
        let cancels = [
            "我没事", "没事", "我没事了", "取消", "我，没事", "我……没事", "我 没事", "没事没事", "没事 我没事", "我没事，不用打电话",
            "I'm OK", "I'm okay", "im ok", "I am fine", "cancel", "false alarm", "I said I'm OK", "yes I'm fine", "I'm OK, cancel it",
            // Just under the echo runs: 4 characters of the Chinese line, 11 of the English one.
            "我没事 你还好吗", "I am fine, if you're fine",
        ]
        let echoes = [
            "检测到疑似摔车。你还好吗？没事请回答我没事，或点一下屏幕。", "你还好吗没事", "还好吗？没事", "回答我没事", "请回答“我没事”",
            "回答，我没事", "没事请回答我没事", "没事。请回答我没事", "没事，请回答", "请回答 我没事", "我没事或", "我没事，或点一下屏幕",
            "回答我没事或点一下屏幕", "我没事或者点一下屏幕",
            "Possible crash detected. Are you OK? If you're fine, say I'm OK, or tap the screen.", "say I'm OK",
            "If you're fine, say I'm OK", "I'm OK, or tap the screen", "I'm okay, or tap the screen", "I'm OK or tap the screen um",
            "are you OK", "fine, say I'm OK",
            // At the echo runs: 5 characters of the Chinese line, 13 of the English one.
            "我没事点一下屏幕", "I'm OK if you're fine",
        ]
        let others = ["不是没事", "没事吧", "没事吗", "不要取消", "I'm not OK", "I don't want to cancel", "ok", "不用了", "don't call", ""]
        for text in cancels { XCTAssertTrue(riderCancelsCrashCheckIn(text), "should cancel: \(text)") }
        for text in echoes { XCTAssertFalse(riderCancelsCrashCheckIn(text), "the line heard back: \(text)") }
        for text in others { XCTAssertFalse(riderCancelsCrashCheckIn(text), "not a cancel: \(text)") }
        XCTAssertEqual(crashEchoRunChinese, 5)
        XCTAssertEqual(crashEchoRunEnglish, 12)
    }

    func testEnglishAckDetailUsesAsciiBrackets() {
        let theme = VisorTheme.shared
        let before = theme.languageChoice
        defer { theme.selectLanguage(before) }
        theme.selectLanguage(.en)
        let controller = makeController()
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        controller.handleAck(incidentId: controller.activeIncidentIdForTesting ?? "", status: .failed, detail: "no route")
        XCTAssertTrue(spoken.last?.hasSuffix(" (no route)") ?? false, spoken.last ?? "")
    }

    func testCancelAfterEscalationSendsCrashCancel() throws {
        let controller = makeController()
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        controller.riderTapCancelled()
        XCTAssertEqual(sent.count, 2)
        let parsed = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(sent[1].utf8)) as? [String: Any])
        XCTAssertEqual(parsed["type"] as? String, ClientEventTypes.crashCancel)
    }

    func testUnackedAlertResendsWhenSocketBecomesReady() {
        let controller = makeController()
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        XCTAssertEqual(sent.count, 1)
        controller.socketBecameReady()
        XCTAssertEqual(sent.count, 2, "pending crash.alert resends on reconnect")
        let incidentId = controller.activeIncidentIdForTesting ?? ""
        controller.handleAck(incidentId: incidentId, status: .notified, detail: nil)
        controller.socketBecameReady()
        XCTAssertEqual(sent.count, 2, "acked alert must not resend")
    }

    func testCancelledIncidentNeverResendsItsAlert() throws {
        let controller = makeController()
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        controller.riderTapCancelled()
        XCTAssertEqual(sent.count, 2, "one alert, one cancel")
        controller.socketBecameReady()
        // A socket send never settles a cancel, so the cancel may go again; the alert never does.
        XCTAssertEqual(sent.filter { $0.contains(ClientEventTypes.crashAlert) }.count, 1,
                       "a cancelled incident must never resend its crash.alert")
        let alert = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(sent[0].utf8)) as? [String: Any])
        XCTAssertEqual(alert["type"] as? String, ClientEventTypes.crashAlert)
        let cancel = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(sent[1].utf8)) as? [String: Any])
        XCTAssertEqual(cancel["type"] as? String, ClientEventTypes.crashCancel)
    }

    func testCancelDuringLocateResolutionNeverSendsTheQueuedAlert() {
        // A real locate() takes up to ~2.5 s; hold the completion so the test
        // controls exactly when it resolves, after the rider has cancelled.
        var deferredLocate: ((CLLocationCoordinate2D?) -> Void)?
        let controller = CrashController(
            motion: motion,
            locate: { completion in deferredLocate = completion },
            speak: { [weak self] line in self?.spoken.append(line) },
            interruptPlayback: { [weak self] in self?.interrupted += 1 },
            siren: makeSiren(),
            send: { [weak self] json in self?.sent.append(json) },
            settings: { [weak self] in self!.settings },
            now: { [weak self] in self!.now }
        )
        controller.onUIChange = { [weak self] phase in self?.phases.append(phase) }

        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        XCTAssertTrue(sent.isEmpty, "escalate() must wait on locate() resolving before sending anything")
        XCTAssertNotNil(deferredLocate, "escalate() must have called locate()")

        controller.riderTapCancelled()
        XCTAssertEqual(sent.count, 1, "the cancel's own crash.cancel sends immediately")

        deferredLocate?(.init(latitude: 31.23, longitude: 121.47))
        XCTAssertEqual(sent.count, 1, "a cancelled incident's crash.alert must never send once location finally resolves")
        XCTAssertNil(controller.pendingAlertJsonForTesting, "pendingAlertJson must not be repopulated for a later resend")
    }

    func testHasActiveIncidentAcrossPhases() {
        let controller = makeController()
        XCTAssertFalse(controller.hasActiveIncident, "no incident before arming")
        controller.arm()
        XCTAssertFalse(controller.hasActiveIncident, "armed alone carries no incident")
        controller.handleSimulate()
        XCTAssertTrue(controller.hasActiveIncident, "check-in is an active incident")
        now += 15
        controller.handleTick()
        XCTAssertTrue(controller.hasActiveIncident, "alarm is an active incident")
        now += 30
        controller.handleTick()
        XCTAssertTrue(controller.hasActiveIncident, "escalated is an active incident")
        controller.riderTapCancelled()
        XCTAssertFalse(controller.hasActiveIncident, "cancelling returns to armed")
    }

    func testLogOnlyModeDetectsButStaysSilent() {
        settings.logOnly = true
        let controller = makeController()
        controller.arm()
        controller.handleSimulate()
        XCTAssertTrue(spoken.isEmpty)
        XCTAssertTrue(sent.isEmpty)
        XCTAssertTrue(phases.isEmpty || phases.last == .hidden)
    }

    func testDisarmClearsEverything() {
        let controller = makeController()
        controller.arm()
        controller.handleSimulate()
        now += 15
        controller.handleTick()
        controller.disarm()
        XCTAssertFalse(motion.started)
        XCTAssertEqual(sirenOff, 1)
        XCTAssertEqual(phases.last, .hidden)
    }

    func testNoAckShowsManualDialNotice() {
        let controller = makeController()
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        now += 10
        controller.handleTick()
        guard case let .escalated(ackText) = phases.last else { return XCTFail("expected escalated") }
        XCTAssertTrue(ackText?.contains("服务器没有确认") ?? false, "nobody may believe a notification that didn't happen")
    }

    func testSessionEndDuringAlarmKeepsTheAlarmRunning() {
        let controller = makeController()
        controller.arm()
        controller.handleSimulate()
        now += 15
        controller.handleTick()
        controller.sessionEnded()
        XCTAssertFalse(motion.started, "detection stops with the session")
        XCTAssertEqual(sirenOff, 0, "but an active alarm keeps running")
        now += 30
        controller.handleTick()
        XCTAssertEqual(sent.count, 1, "escalation still fires after session death")
    }

    func testSessionEndWhileMerelyArmedDisarms() {
        let controller = makeController()
        controller.arm()
        controller.sessionEnded()
        XCTAssertFalse(motion.started)
        XCTAssertEqual(phases.last ?? .hidden, .hidden)
    }

    func testOnIncidentResolvedFiresWhenCancellingAnActiveAlarm() {
        let controller = makeController()
        var resolvedCount = 0
        controller.onIncidentResolved = { resolvedCount += 1 }
        controller.arm()
        controller.handleSimulate()
        now += 15
        controller.handleTick()
        controller.riderTapCancelled()
        XCTAssertEqual(resolvedCount, 1, "cancelling an active alarm must resolve the incident exactly once")
    }

    // MARK: delivery without a started session

    private var socketReady = true
    private var posts: [(route: CrashRelayRoute, json: String)] = []
    /// Where each POST went, with which credential, in step with `posts`.
    private var postEndpoints: [CrashRelayEndpoint] = []
    private var postCompletions: [(CrashRelayOutcome) -> Void] = []
    private let relayA = CrashRelayEndpoint(relayURL: "wss://relay-a.example.com/agent", authToken: "tA")
    private let relayB = CrashRelayEndpoint(relayURL: "wss://relay-b.example.com/agent", authToken: "tB")
    /// The relay and credential the app uses now (the socket's, when it is up).
    private lazy var currentEndpoint = relayA

    /// A controller whose socket is ready only while `socketReady` is, and whose
    /// HTTP posts wait in `postCompletions` for the test to answer them.
    private func makeDeliveringController(
        locate: @escaping (@escaping (CLLocationCoordinate2D?) -> Void) -> Void = { $0(.init(latitude: 31.23, longitude: 121.47)) }
    ) -> CrashController {
        let controller = CrashController(
            motion: motion,
            locate: locate,
            speak: { [weak self] line in self?.spoken.append(line) },
            interruptPlayback: {},
            siren: SirenPlayer(play: { _ in }, stop: {}, queued: { 2 }),
            send: { [weak self] json in self?.sent.append(json) },
            socketReady: { [weak self] in self?.socketReady ?? false },
            endpoint: { [weak self] in self?.currentEndpoint ?? CrashRelayEndpoint(relayURL: "", authToken: "") },
            post: { [weak self] route, json, endpoint, completion in
                self?.posts.append((route, json))
                self?.postEndpoints.append(endpoint)
                self?.postCompletions.append(completion)
            },
            settings: { [weak self] in self!.settings },
            now: { [weak self] in self!.now }
        )
        controller.onUIChange = { [weak self] phase in self?.phases.append(phase) }
        return controller
    }

    private func ack(_ incidentId: String, status: String = "notified") -> String {
        #"{"type":"crash.ack","incidentId":"\#(incidentId)","status":"\#(status)"}"#
    }

    func testWithoutAStartedSessionTheAlertIsPostedAndTheAnswerIsTheAck() throws {
        socketReady = false
        let controller = makeDeliveringController()
        controller.arm()
        controller.handleSimulate()
        controller.sessionEnded()   // the rider stopped hands-free during the check-in
        escalate(controller)

        XCTAssertTrue(sent.isEmpty, "nothing is written to a socket with no session")
        XCTAssertEqual(posts.count, 1)
        XCTAssertEqual(posts[0].route, .alert)
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(posts[0].json.utf8)) as? [String: Any])
        XCTAssertEqual(body["type"] as? String, ClientEventTypes.crashAlert)
        let incidentId = try XCTUnwrap(controller.activeIncidentIdForTesting)
        XCTAssertEqual(body["incidentId"] as? String, incidentId)

        postCompletions[0](.acknowledged(ack(incidentId)))
        XCTAssertTrue(spoken.last?.contains("已通知紧急联系人") ?? false, "a 200 is handled as the socket's crash.ack")
        XCTAssertNil(controller.pendingAlertJsonForTesting)
        now += 60
        controller.handleTick()
        XCTAssertEqual(posts.count, 1, "an acknowledged alert is not sent again")
    }

    func testTheRetryCadenceIsTheReconnectStepsThenEveryThirtySeconds() {
        XCTAssertEqual((1...9).map(CrashController.alertRetryDelay(afterAttempts:)), [1, 2, 4, 8, 8, 8, 30, 30, 30])
        // The reconnect steps it borrows are unchanged.
        XCTAssertEqual((1...6).map(ReconnectPolicy.retryDelayMs(attempt:)), [1_000, 2_000, 4_000, 8_000, 8_000, 8_000])
        XCTAssertEqual(AgentSession.crashOutageRetryDelayS, 30)
    }

    func testAnUnansweredAlertIsTriedAgainOnTheStepsOnWhicheverPathIsUp() {
        socketReady = false
        let controller = makeDeliveringController()
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        XCTAssertEqual(posts.count, 1)
        postCompletions[0](.retryLater)

        // A rider whose first POST failed waits a second, not half a minute.
        for (index, delay) in [1.0, 2, 4, 8, 8, 8, 30, 30].enumerated() {
            now += delay - 0.5
            controller.handleTick()
            XCTAssertEqual(posts.count, index + 1, "not before \(delay) s")
            now += 0.5
            controller.handleTick()
            XCTAssertEqual(posts.count, index + 2, "a 5xx, 429 or lost network is retried after \(delay) s")
            postCompletions[index + 1](.retryLater)
        }

        // Hands-free came back: the next attempt takes the socket, on the same cadence.
        socketReady = true
        now += 30
        controller.handleTick()
        XCTAssertEqual(posts.count, 9)
        XCTAssertEqual(sent.count, 1)
        controller.handleAck(incidentId: controller.activeIncidentIdForTesting ?? "", status: .notified, detail: nil)
        now += 60
        controller.handleTick()
        XCTAssertEqual(sent.count, 1, "acknowledged: no more attempts")
    }

    func testAPostStillWaitingIsNotDoubledUp() {
        socketReady = false
        let controller = makeDeliveringController()
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        now += 60
        controller.handleTick()
        XCTAssertEqual(posts.count, 1, "the first POST has not answered yet")
        postCompletions[0](.retryLater)
        now += 60
        controller.handleTick()
        XCTAssertEqual(posts.count, 2)
    }

    func testAnAlertTheRelayCannotReadIsNotSentAgainAndTheRiderIsToldToCall() {
        socketReady = false
        let controller = makeDeliveringController()
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        spoken = []
        postCompletions[0](.refused)

        XCTAssertEqual(spoken, [CrashController.Lines().ackFailed], "a 400 says what a failed crash.ack says")
        XCTAssertEqual(phases.last, .escalated(ackText: CrashController.Lines().ackFailed))
        XCTAssertNil(controller.pendingAlertJsonForTesting)
        now += 90
        controller.handleTick()
        socketReady = true
        controller.socketBecameReady()
        XCTAssertEqual(posts.count, 1, "a 400 is not retried")
        XCTAssertTrue(sent.isEmpty, "nor sent over the socket: the relay cannot read it either way")

        // Nothing is open at the relay, so a cancel has nothing to call off.
        socketReady = false
        controller.riderTapCancelled()
        XCTAssertEqual(posts.map(\.route), [.alert])
    }

    func testARefusedCredentialStopsDeliveryAndTheCrashScreenSaysToCall() {
        for status in [401, 403] {
            socketReady = false
            posts = []
            postCompletions = []
            sent = []
            spoken = []
            let controller = makeDeliveringController()
            var refusals = 0
            controller.onCredentialsRefused = { refusals += 1 }
            controller.arm()
            controller.handleSimulate()
            escalate(controller)
            spoken = []   // the check-in's question is not what is checked here
            postCompletions[0](CrashRelayHTTP.outcome(status: status, body: nil))

            let line = CrashController.Lines().signedOut
            XCTAssertEqual(refusals, 1, "\(status): the caller is told, to ask for a sign-in later")
            XCTAssertEqual(spoken, [line], "\(status): said once")
            XCTAssertEqual(phases.last, .escalated(ackText: line), "\(status): shown on the crash screen")
            XCTAssertNil(controller.pendingAlertJsonForTesting, "\(status)")

            // Nothing more with that credential: no POST, no socket send, no cancel.
            now += 90
            controller.handleTick()
            socketReady = true
            controller.socketBecameReady()
            now += 30
            controller.handleTick()
            XCTAssertEqual(posts.count, 1, "\(status)")
            XCTAssertTrue(sent.isEmpty, "\(status)")
            controller.riderTapCancelled()
            socketReady = false
            controller.riderTapCancelled()
            XCTAssertEqual(posts.map(\.route), [.alert], "\(status)")
            XCTAssertTrue(sent.isEmpty, "\(status)")
            XCTAssertEqual(spoken, [line], "\(status): the line is not repeated")
            controller.disarm()
        }
    }

    func testARefusedCredentialIsNotPresentedForTheNextIncidentEither() {
        socketReady = false
        let controller = makeDeliveringController()
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        postCompletions[0](.unauthorised)
        controller.riderTapCancelled()
        controller.disarm()

        // The next crash, with no new sign-in.
        spoken = []
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        XCTAssertEqual(posts.count, 1, "the refused credential is not posted again")
        XCTAssertEqual(spoken.last, CrashController.Lines().signedOut, "the rider is told to call")
        controller.disarm()

        // After a new sign-in it is: the new credential goes.
        currentEndpoint = relayB
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        XCTAssertEqual(posts.map(\.route), [.alert, .alert])
        XCTAssertEqual(postEndpoints, [relayA, relayB])
    }

    /// A credential the relay has just accepted is not refused: a session
    /// started on it, or a crash POST made with it that was taken.
    func testACredentialTheRelayTakesAgainIsNoLongerRefused() {
        socketReady = false
        let controller = makeDeliveringController()
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        postCompletions[0](.unauthorised)
        XCTAssertTrue(controller.refuses(relayA))
        controller.riderTapCancelled()
        controller.disarm()

        // Hands-free starts again with the same relay and credential, and the
        // relay starts a session on it.
        controller.credentialAccepted(relayA)
        XCTAssertFalse(controller.refuses(relayA))
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        XCTAssertEqual(posts.map(\.route), [.alert, .alert], "the next incident's alert goes with it")

        // A refusal arrives while that POST is out; then the POST is taken.
        controller.credentialsRefused(relayA)
        XCTAssertTrue(controller.refuses(relayA))
        spoken = []
        phases = []
        postCompletions[1](.acknowledged(ack(controller.activeIncidentIdForTesting ?? "")))
        XCTAssertFalse(controller.refuses(relayA), "a crash POST made with it was taken")
        // The rider heard "not notified" and somebody was: the answer wins.
        XCTAssertEqual(spoken, [CrashController.Lines().ackNotified])
        XCTAssertEqual(phases, [.escalated(ackText: CrashController.Lines().ackNotified)])
        controller.disarm()
    }

    // MARK: - D1: a socket send is not a delivery

    func testACancelSentOnASocketIsStillPostedAndPendingUntilTheRelayTakesIt() throws {
        socketReady = true
        let controller = makeDeliveringController()
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        let incident = try XCTUnwrap(controller.activeIncidentIdForTesting)
        XCTAssertEqual(sent.count, 1, "the alert on the socket")
        controller.handleAck(incidentId: incident, status: .notified, detail: nil)

        controller.riderTapCancelled()
        XCTAssertEqual(sent.filter { $0.contains(ClientEventTypes.crashCancel) }.count, 1, "one socket send")
        XCTAssertEqual(posts.map(\.route), [.cancel], "and one POST")
        XCTAssertEqual(controller.pendingCancelCountForTesting, 1, "still pending: the socket gives no answer")
        now += 60
        controller.handleTick()
        XCTAssertEqual(posts.count, 1, "the POST is still out: not sent twice at once")
        postCompletions[0](.accepted)
        XCTAssertEqual(controller.pendingCancelCountForTesting, 0, "a 204 settles it")
        now += 60
        controller.handleTick()
        XCTAssertEqual(posts.count, 1)
        controller.disarm()
    }

    func testAnAlertOnASilentSocketIsPostedFromTheThirdAttemptAndAnsweredOnce() throws {
        socketReady = true
        let controller = makeDeliveringController()
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        let incident = try XCTUnwrap(controller.activeIncidentIdForTesting)
        XCTAssertEqual(sent.count, 1)
        XCTAssertTrue(posts.isEmpty, "the first attempt goes on the socket only")
        now += 1
        controller.handleTick()
        XCTAssertEqual(sent.count, 2)
        XCTAssertTrue(posts.isEmpty, "so does the second")
        now += 2
        controller.handleTick()
        XCTAssertEqual(sent.count, 3)
        XCTAssertEqual(posts.map(\.route), [.alert], "no crash.ack after two socket sends: POSTed too")

        spoken = []
        controller.handleAck(incidentId: incident, status: .notified, detail: nil)
        postCompletions[0](.acknowledged(ack(incident)))
        XCTAssertEqual(spoken, [CrashController.Lines().ackNotified], "whichever ack comes first, once")
        now += 30
        controller.handleTick()
        XCTAssertEqual(sent.count, 3, "and nothing more goes")
        XCTAssertEqual(posts.count, 1)
        controller.disarm()
    }

    // MARK: - D2: a refusal never un-sends an alert the relay took

    func testARefusalAfterTheAlertWasTakenStillOwesTheCancelAndItGoesWithTheNextCredential() throws {
        socketReady = false
        let controller = makeDeliveringController()
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        let incident = try XCTUnwrap(controller.activeIncidentIdForTesting)
        postCompletions[0](.acknowledged(ack(incident)))
        XCTAssertEqual(spoken.last, CrashController.Lines().ackNotified)

        // The relay ends the session (1008: expired or revoked).
        controller.credentialsRefused(relayA)
        spoken = []
        controller.riderTapCancelled()
        XCTAssertEqual(spoken, [CrashController.Lines().cancelUnconfirmed], "told at once, aloud")
        XCTAssertEqual(posts.map(\.route), [.alert], "nothing goes with the refused credential")
        XCTAssertEqual(controller.pendingCancelCountForTesting, 1, "not silently dropped")
        controller.disarm()
        now += 60
        controller.handleTick()
        XCTAssertEqual(posts.count, 1)

        // The rider signs in again at the same relay: the cancel goes with it.
        let renewed = CrashRelayEndpoint(relayURL: relayA.relayURL, authToken: "renewed")
        controller.credentialAccepted(renewed)
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel])
        XCTAssertEqual(postEndpoints.last, renewed)
        XCTAssertTrue(posts[1].json.contains(incident))
        postCompletions[1](.accepted)
        XCTAssertEqual(controller.pendingCancelCountForTesting, 0)

        // Another relay's credential does not carry it.
        XCTAssertEqual(spoken.filter { $0 == CrashController.Lines().cancelUnconfirmed }.count, 1, "said once")
    }

    func testAnotherRelaysCredentialNeverCarriesAnOwedCancel() {
        socketReady = false
        let controller = makeDeliveringController()
        cancelAfterAnAlert(controller)
        postCompletions[1](.unauthorised)
        XCTAssertEqual(controller.pendingCancelCountForTesting, 1)
        controller.credentialAccepted(relayB)
        XCTAssertEqual(posts.count, 2, "B never gets A's cancel")
        controller.credentialAccepted(relayA)
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel, .cancel], "A accepting it again does")
        XCTAssertEqual(postEndpoints.last, relayA)
    }

    /// I4: a cancel owed goes only with a credential its relay accepted after
    /// the alert's first send. One accepted while the alert was held back by a
    /// refusal is not newer than the alert's own, refused or not.
    func testACredentialAcceptedWhileTheAlertWasHeldIsNotNewerThanTheAlerts() throws {
        socketReady = false
        let controller = makeDeliveringController()
        controller.arm()
        controller.handleSimulate()
        // The relay refuses the credential before the alert is made: the rider
        // is told to call for help, and the alert waits.
        controller.credentialsRefused(relayA)
        escalate(controller)
        XCTAssertTrue(posts.isEmpty, "the alert is held back")
        let incident = try XCTUnwrap(controller.activeIncidentIdForTesting)

        // Another credential of the same relay is accepted meanwhile. The
        // alert has not used its own yet, and stays with it.
        let meanwhile = CrashRelayEndpoint(relayURL: relayA.relayURL, authToken: "meanwhile")
        controller.credentialAccepted(meanwhile)
        XCTAssertTrue(posts.isEmpty, "the alert stays with the credential it was made for")

        // The relay accepts that one again: the alert goes out and is taken.
        controller.credentialAccepted(relayA)
        XCTAssertEqual(posts.map(\.route), [.alert])
        postCompletions[0](.acknowledged(ack(incident)))
        controller.riderTapCancelled()
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel])

        // Its own credential refused: the cancel does not move to the one
        // accepted while the alert was held. The rider is told.
        spoken = []
        postCompletions[1](.unauthorised)
        XCTAssertEqual(spoken, [CrashController.Lines().cancelUnconfirmed])
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel], "not to the older acceptance")
        XCTAssertEqual(controller.pendingCancelCountForTesting, 1)

        // One accepted after the first send does carry it.
        let renewed = CrashRelayEndpoint(relayURL: relayA.relayURL, authToken: "renewed")
        controller.credentialAccepted(renewed)
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel, .cancel])
        XCTAssertEqual(postEndpoints.last, renewed)
    }

    func testADeliberateSignOutsRefusalNeverAsksForASignInAndDropsNothing() {
        socketReady = false
        let controller = makeDeliveringController()
        var refusals = 0
        controller.onCredentialsRefused = { refusals += 1 }
        cancelAfterAnAlert(controller)
        // The rider signs out of A's session on purpose; the cancel was on its way.
        controller.riderSignedOut(relayA)
        spoken = []
        postCompletions[1](.unauthorised)
        XCTAssertEqual(refusals, 0, "no sign-in prompt for a session the rider ended")
        XCTAssertEqual(spoken, [CrashController.Lines().cancelUnconfirmed])
        XCTAssertEqual(controller.pendingCancelCountForTesting, 1)
    }

    /// A refusal while the location resolves (the alert not built yet) and the
    /// locate answer that follows say "not notified" once between them.
    func testARefusalWhileTheLocationResolvesIsSaidOnce() {
        socketReady = false
        var deferredLocate: ((CLLocationCoordinate2D?) -> Void)?
        let controller = makeDeliveringController(locate: { deferredLocate = $0 })
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        spoken = []
        phases = []

        controller.credentialsRefused(relayA)   // a 1008 close, say
        deferredLocate?(nil)

        let line = CrashController.Lines().signedOut
        XCTAssertEqual(spoken, [line])
        XCTAssertEqual(phases, [.escalated(ackText: line)])
        XCTAssertTrue(posts.isEmpty, "the refused credential is not presented")
        controller.disarm()
    }

    /// An alert and its cancel go to the relay that took the alert, with its
    /// credential, whatever hands-free has used since.
    func testAnAlertAndItsCancelStayWithTheRelayAndCredentialThatTookTheAlert() {
        socketReady = false
        let controller = makeDeliveringController()
        var refusals = 0
        controller.onCredentialsRefused = { refusals += 1 }
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        postCompletions[0](.retryLater)

        // The rider starts hands-free on relay B: its socket carries nothing of A's.
        currentEndpoint = relayB
        socketReady = true
        controller.credentialAccepted(relayB)
        controller.socketBecameReady()
        XCTAssertTrue(sent.isEmpty, "B's socket does not carry A's alert")
        now += 1
        controller.handleTick()
        XCTAssertEqual(posts.map(\.route), [.alert, .alert])
        XCTAssertEqual(postEndpoints, [relayA, relayA], "the alert is tried again at A")
        postCompletions[1](.acknowledged(ack(controller.activeIncidentIdForTesting ?? "")))

        controller.riderTapCancelled()
        XCTAssertTrue(sent.isEmpty, "nor its cancel")
        XCTAssertEqual(posts.map(\.route), [.alert, .alert, .cancel])
        XCTAssertEqual(postEndpoints.last, relayA, "the cancel goes where the alert went")
        postCompletions[2](.retryLater)
        controller.socketBecameReady()
        XCTAssertTrue(sent.isEmpty)
        now += 1
        controller.handleTick()
        XCTAssertEqual(postEndpoints.last, relayA)

        // Signing in on B ended A's session at A, so A's cancel meets a 401.
        // B is the app's relay now: its fresh sign-in is left alone. A took
        // the alert, so the cancel is still owed: kept, and the rider is told.
        postCompletions[3](.unauthorised)
        XCTAssertEqual(refusals, 0)
        XCTAssertEqual(controller.pendingCancelCountForTesting, 1)
        XCTAssertEqual(spoken.last, CrashController.Lines().cancelUnconfirmed)
        XCTAssertFalse(controller.refuses(relayB))
        controller.disarm()
    }

    /// Log-only stops new incidents; switched on during one, it does not keep
    /// the rider from ending it.
    func testLogOnlySwitchedOnDuringAnIncidentStillLetsTheRiderEndIt() {
        let controller = makeController()
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        XCTAssertEqual(sent.count, 1, "the alert went")
        let sirenStops = sirenOff

        settings.logOnly = true
        controller.riderTapCancelled()

        XCTAssertGreaterThan(sirenOff, sirenStops, "the siren stops")
        XCTAssertEqual(phases.last, .hidden, "the alarm screen goes")
        XCTAssertEqual(sent.count, 2, "the cancel goes to the relay")
        XCTAssertTrue(sent.last?.contains("crash.cancel") ?? false)
        XCTAssertFalse(controller.hasActiveIncident)

        // A new incident is only recorded.
        spoken = []
        controller.handleSimulate()
        XCTAssertTrue(spoken.isEmpty)
        XCTAssertFalse(controller.hasActiveIncident)
    }

    /// A refusal is for a relay and credential, whichever request met it: an
    /// old incident's cancel refused with the pair the new incident uses means
    /// nothing more goes with that pair, the new alert included.
    func testARefusedCancelMarksItsPairForTheNextIncidentToo() {
        let controller = makeDeliveringController()
        var refusals = 0
        controller.onCredentialsRefused = { refusals += 1 }
        cancelAfterAnAlert(controller)

        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel, .alert])
        spoken = []
        phases = []
        postCompletions[1](.unauthorised)   // the old incident's cancel, with the pair in use

        XCTAssertEqual(refusals, 1)
        XCTAssertTrue(controller.refuses(relayA))
        XCTAssertEqual(controller.pendingCancelCountForTesting, 1, "the refused cancel waits for a credential")
        XCTAssertNil(controller.pendingAlertJsonForTesting, "the new alert stops with the refused pair")
        // The old incident's "contact may not know" line waits for this one to
        // end: it is not said over it, nor heard back as an answer to it.
        XCTAssertEqual(spoken, [CrashController.Lines().signedOut])
        XCTAssertEqual(phases, [.escalated(ackText: CrashController.Lines().signedOut)])
        postCompletions[2](.retryLater)
        now += 60
        controller.handleTick()
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel, .alert], "nothing more with that pair")
        controller.riderTapCancelled()
        XCTAssertEqual(spoken.last, CrashController.Lines().cancelUnconfirmed, "said once no incident is open")
    }

    /// A pair that is not the one refused is left alone.
    func testARefusedCancelLeavesAnIncidentOnAnotherPairAlone() {
        let controller = makeDeliveringController()
        cancelAfterAnAlert(controller)

        currentEndpoint = relayB
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel, .alert])
        spoken = []
        phases = []
        postCompletions[1](.unauthorised)   // the old incident's cancel, relay A

        XCTAssertTrue(controller.refuses(relayA))
        XCTAssertFalse(controller.refuses(relayB))
        XCTAssertNotNil(controller.pendingAlertJsonForTesting, "the new incident's alert is still on its way")
        XCTAssertEqual(spoken, [], "the old incident's line waits for this one to end")
        XCTAssertTrue(phases.isEmpty, "nothing on the crash screen changes")
        postCompletions[2](.retryLater)
        now += 1
        controller.handleTick()
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel, .alert, .alert], "and is retried as before")
        XCTAssertEqual(postEndpoints.last, relayB)
    }

    func testABackgroundTaskIsHeldWhileACancelIsOnItsWay() {
        let tasks = FakeBackgroundTime()
        socketReady = false
        let controller = CrashController(
            motion: motion,
            locate: { $0(nil) },
            speak: { _ in },
            interruptPlayback: {},
            siren: makeSiren(),
            send: { [weak self] json in self?.sent.append(json) },
            socketReady: { [weak self] in self?.socketReady ?? false },
            endpoint: { [weak self] in self?.currentEndpoint ?? CrashRelayEndpoint(relayURL: "", authToken: "") },
            post: { [weak self] route, json, endpoint, completion in
                self?.posts.append((route, json))
                self?.postEndpoints.append(endpoint)
                self?.postCompletions.append(completion)
            },
            settings: { [weak self] in self!.settings },
            now: { [weak self] in self!.now },
            backgroundTask: tasks
        )
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        XCTAssertTrue(tasks.begun.isEmpty, "only a cancel holds background time")
        controller.riderTapCancelled()
        controller.disarm()
        XCTAssertEqual(tasks.begun.count, 1)
        XCTAssertTrue(tasks.ended.isEmpty)
        postCompletions[1](.retryLater)
        now += 1
        controller.handleTick()
        XCTAssertEqual(tasks.begun.count, 1, "one task for as long as cancels are pending")
        postCompletions[2](.accepted)
        XCTAssertEqual(tasks.ended, tasks.begun, "ended when the last cancel lands")

        // The system taking the time back ends it too.
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        controller.riderTapCancelled()
        XCTAssertEqual(tasks.begun.count, 2)
        tasks.expire()
        XCTAssertEqual(tasks.ended.count, 2)
        XCTAssertEqual(controller.pendingCancelCountForTesting, 1, "the cancel itself carries on while the app runs")
    }

    func testTheTickRunsWhileTheMainRunLoopTracksAScroll() {
        socketReady = false
        let controller = makeDeliveringController()
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        postCompletions[0](.retryLater)
        now += 1
        // UIKit runs the main run loop in tracking mode while a scroll view
        // follows a finger; a default-mode timer would not fire there. The
        // timer ticks every 0.5 s; the limit is only for a busy machine.
        let deadline = Date().addingTimeInterval(10)
        while posts.count < 2, Date() < deadline {
            RunLoop.main.run(mode: .tracking, before: Date().addingTimeInterval(0.1))
        }
        XCTAssertEqual(posts.count, 2, "the retry went out during the scroll")
        controller.disarm()
    }

    func testACancelFollowsAnAlertOverHTTPWhenThereIsNoSession() throws {
        socketReady = false
        let controller = makeDeliveringController()
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        let incidentId = controller.activeIncidentIdForTesting
        controller.riderTapCancelled()

        XCTAssertEqual(posts.map(\.route), [.alert, .cancel])
        let cancel = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(posts[1].json.utf8)) as? [String: Any])
        XCTAssertEqual(cancel["type"] as? String, ClientEventTypes.crashCancel)
        XCTAssertEqual(cancel["incidentId"] as? String, incidentId)
        XCTAssertTrue(sent.isEmpty)

        // The alert's answer arrives after the cancel: it is old news, not something to say.
        spoken = []
        postCompletions[0](.acknowledged(ack(incidentId ?? "")))
        XCTAssertTrue(spoken.isEmpty)
        now += 60
        controller.handleTick()
        XCTAssertEqual(posts.count, 2, "a cancelled incident's alert is never retried")
    }

    /// An alert that went out, then a cancel with no session behind it.
    private func cancelAfterAnAlert(_ controller: CrashController) {
        socketReady = false
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        postCompletions[0](.acknowledged(ack(controller.activeIncidentIdForTesting ?? "")))
        controller.riderTapCancelled()
        // As AgentSession does once the incident resolves with hands-free off.
        controller.disarm()
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel])
    }

    func testACancelWhosePostFailedIsSentAgainUntilTheRelayTakesIt() {
        let controller = makeDeliveringController()
        cancelAfterAnAlert(controller)
        postCompletions[1](.retryLater)

        now += 0.5
        controller.handleTick()
        XCTAssertEqual(posts.count, 2, "not before the first step")
        now += 0.5
        controller.handleTick()
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel, .cancel], "retried after 1 s, though the controller is disarmed")
        XCTAssertEqual(posts[2].json, posts[1].json)
        postCompletions[2](.retryLater)
        now += 2
        controller.handleTick()
        XCTAssertEqual(posts.count, 4, "then after 2 s")

        postCompletions[3](.accepted)
        XCTAssertEqual(controller.pendingCancelCountForTesting, 0)
        now += 60
        controller.handleTick()
        XCTAssertEqual(posts.count, 4, "a 204 ends it")
    }

    func testACancelStopsWhenTheRelayRefusesIt() {
        for status in [400, 401, 403] {
            posts = []
            postCompletions = []
            let controller = makeDeliveringController()
            var refusals = 0
            controller.onCredentialsRefused = { refusals += 1 }
            cancelAfterAnAlert(controller)
            postCompletions[1](CrashRelayHTTP.outcome(status: status, body: nil))
            now += 60
            controller.handleTick()
            XCTAssertEqual(posts.count, 2, "\(status) is not retried")
            // A 400 ends it. After a 401 or 403 the relay took the alert, so
            // the cancel is still owed: it waits for a credential that relay
            // accepts (or the give-up), and is not retried with this one.
            XCTAssertEqual(controller.pendingCancelCountForTesting, status == 400 ? 0 : 1, "\(status)")
            XCTAssertEqual(refusals, status == 400 ? 0 : 1, "\(status)")
        }
    }

    func testACancelGivesUpAfterTenMinutes() {
        let controller = makeDeliveringController()
        cancelAfterAnAlert(controller)
        var answered = 1
        for _ in 0..<40 {
            while answered < posts.count {
                postCompletions[answered](.retryLater)
                answered += 1
            }
            now += 30
            controller.handleTick()
        }
        // 10 minutes: the six short steps, then one every 30 s.
        XCTAssertEqual(controller.pendingCancelCountForTesting, 0)
        let sent = posts.count
        XCTAssertLessThanOrEqual(sent, 2 + 24)
        now += 300
        controller.handleTick()
        XCTAssertEqual(posts.count, sent, "nothing runs forever")
    }

    func testACancelStillTryingDoesNotHoldUpTheNextIncidentsAlert() throws {
        let controller = makeDeliveringController()
        cancelAfterAnAlert(controller)
        let oldIncident = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(posts[1].json.utf8)) as? [String: Any])["incidentId"] as? String

        // The old cancel's POST is still waiting when the rider crashes again.
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel, .alert], "the new alert goes at once")
        let newIncident = controller.activeIncidentIdForTesting
        XCTAssertNotEqual(newIncident, oldIncident)

        // And the old cancel carries on, about the old incident only.
        postCompletions[1](.retryLater)
        postCompletions[2](.acknowledged(ack(newIncident ?? "")))
        now += 8
        controller.handleTick()
        let retried = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(posts[3].json.utf8)) as? [String: Any])
        XCTAssertEqual(posts[3].route, .cancel)
        XCTAssertEqual(retried["incidentId"] as? String, oldIncident)
        XCTAssertNotNil(controller.activeIncidentIdForTesting, "the new incident is untouched")
    }

    func testACancelWaitingWithNoSessionGoesOnTheSocketWhenOneStarts() {
        let controller = makeDeliveringController()
        cancelAfterAnAlert(controller)
        postCompletions[1](.retryLater)
        socketReady = true
        controller.socketBecameReady()
        XCTAssertEqual(sent.count, 1)
        // A socket gives no answer to a cancel: it stays pending until a POST is taken.
        XCTAssertEqual(controller.pendingCancelCountForTesting, 1)
        now += 2
        controller.handleTick()
        XCTAssertEqual(posts.map(\.route), [.alert, .cancel, .cancel], "and is POSTed again")
        postCompletions[2](.accepted)
        XCTAssertEqual(controller.pendingCancelCountForTesting, 0)
    }

    func testACancelBeforeTheAlertLeftSendsNothingWithoutASession() {
        socketReady = false
        var deferredLocate: ((CLLocationCoordinate2D?) -> Void)?
        let controller = makeDeliveringController(locate: { deferredLocate = $0 })
        controller.arm()
        controller.handleSimulate()
        escalate(controller)
        controller.riderTapCancelled()
        deferredLocate?(nil)
        XCTAssertTrue(posts.isEmpty, "the relay never heard of the incident, so there is nothing to call off")
        XCTAssertTrue(sent.isEmpty)
    }

    func testOnIncidentResolvedDoesNotFireOnLogOnlySilentRearm() {
        settings.logOnly = true
        let controller = makeController()
        var resolvedCount = 0
        controller.onIncidentResolved = { resolvedCount += 1 }
        controller.arm()
        controller.handleSimulate()
        XCTAssertEqual(resolvedCount, 0, "a log-only silent re-arm was never really active, so it must not resolve")
    }
}

@MainActor
private final class FakeBackgroundTime: CrashBackgroundTasking {
    private(set) var begun: [CrashBackgroundTaskToken] = []
    private(set) var ended: [CrashBackgroundTaskToken] = []
    private var expirations: [() -> Void] = []

    func begin(expiration: @escaping () -> Void) -> CrashBackgroundTaskToken? {
        let token = CrashBackgroundTaskToken(raw: begun.count + 1)
        begun.append(token)
        expirations.append(expiration)
        return token
    }

    func end(_ token: CrashBackgroundTaskToken) { ended.append(token) }

    func expire() { expirations.last?() }
}
