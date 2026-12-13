import XCTest
@testable import MaxHelmet

final class HelmetPresentationTests: XCTestCase {
    func testHelmetToggleAccessibilityUsesSessionStateNotTurnState() {
        XCTAssertEqual(helmetToggleAccessibilityLabel(handsFree: false), "开启免提")
        XCTAssertEqual(helmetToggleAccessibilityLabel(handsFree: true), "结束免提")
        XCTAssertEqual(helmetToggleAccessibilityHint(handsFree: false), "开启免提会话")
        XCTAssertEqual(helmetToggleAccessibilityHint(handsFree: true), "结束免提会话，或取消正在进行的连接")
        XCTAssertEqual(helmetToggleAccessibilityValue(handsFree: false), "免提未开启")
        XCTAssertEqual(helmetToggleAccessibilityValue(handsFree: true), "免提已开启")
    }

    private func hazardState(handsFree: Bool, connection: ConnectionState) -> AgentSession.State {
        var state = AgentSession.State()
        state.handsFree = handsFree
        state.connection = connection
        state.rideContext.hazardLevel = .critical
        return state
    }

    func testOffSessionHazardDoesNotActivateHelmetPresentation() {
        let state = hazardState(handsFree: false, connection: .ready)
        XCTAssertFalse(isHazardPresentationActive(state))
    }

    func testConnectingHazardDoesNotActivateHelmetPresentation() {
        let state = hazardState(handsFree: true, connection: .connecting)
        XCTAssertFalse(isHazardPresentationActive(state))
    }

    func testReadyAndRelayHazardsActivateHelmetPresentation() {
        XCTAssertTrue(isHazardPresentationActive(hazardState(handsFree: true, connection: .ready)))
        XCTAssertTrue(isHazardPresentationActive(hazardState(handsFree: true, connection: .relay)))
    }

    func testReducedMotionUsesStableHelmetPhase() {
        XCTAssertEqual(helmetMotionTime(elapsed: 42, reduceMotion: true), 0)
        XCTAssertEqual(helmetMotionTime(elapsed: 42, reduceMotion: false), 42)
    }

    /// A final relay close (used-up minutes, refused credentials) leaves its
    /// reason on the idle screen; a session that ended normally keeps the start hint.
    func testAnIdleScreenSaysWhyTheLastSessionEndedOnlyWhenItFailed() {
        var state = AgentSession.State()
        state.statusText = L("st.minutesUsedUp")
        XCTAssertEqual(readoutHint(state, wakePhrase: "Max"), L("hint.wake", ("wake", "Max")))
        state.connection = .degraded
        XCTAssertEqual(readoutHint(state, wakePhrase: "Max"), L("st.minutesUsedUp"))
        state.handsFree = true
        XCTAssertEqual(readoutHint(state, wakePhrase: nil), L("hint.end"), "while live the hint stays about the session")
    }

    // MARK: - the Visor shows progress; the words under it do not

    private func liveState(_ connection: ConnectionState = .ready, turn: TurnState = .listening) -> AgentSession.State {
        var state = AgentSession.State()
        state.handsFree = true
        state.connection = connection
        state.turnState = turn
        return state
    }

    func testConnectingListeningThinkingAndReplyingAreNeverWritten() {
        for connection in [ConnectionState.connecting, .relay, .provider] {
            XCTAssertNil(readoutHeadline(liveState(connection), name: "Max"), "\(connection)")
        }
        for turn in [TurnState.idle, .listening, .hearing, .thinking, .speaking] {
            let state = liveState(turn: turn)
            XCTAssertNil(readoutHeadline(state, name: "Max"), "\(turn)")
            XCTAssertEqual(readoutHint(state, wakePhrase: "Max"), L("hint.end"), "one hint whatever the turn is doing")
        }
        var lookingUp = liveState()
        lookingUp.toolActivityBusy = true
        XCTAssertEqual(readoutHint(lookingUp, wakePhrase: nil), L("hint.end"), "a lookup is the Visor's to show")
    }

    func testWhatTheWearerMustReadKeepsItsHeadline() {
        XCTAssertEqual(readoutHeadline(AgentSession.State(), name: "Max"), L("main.hello", ("name", "Max")))
        XCTAssertEqual(readoutHeadline(liveState(.offline), name: "Max"), L("conn.offline"))
        var muted = liveState(turn: .thinking)
        muted.micMuted = true
        XCTAssertEqual(readoutHeadline(muted, name: "Max"), L("main.muted"))
        XCTAssertEqual(readoutHint(muted, wakePhrase: nil), L("hint.unmute"))
    }

    func testAHazardIsCalledOutWithoutTheTurnState() {
        var state = liveState(turn: .speaking)
        state.rideContext.hazardLevel = .critical
        let callout = L("main.hazard.critical")
        XCTAssertEqual(readoutHeadline(state, name: "Max"), callout.trimmingCharacters(in: CharacterSet(charactersIn: " ·")))
        XCTAssertEqual(L("main.hazard.critical", in: .en), "High risk · safety first · ")
        state.micMuted = true
        XCTAssertEqual(readoutHeadline(state, name: "Max"), callout + L("main.muted"))
    }

    func testTheVisorOnlyListensOnceTheAssistantsSessionHasStarted() {
        XCTAssertEqual(visorMode(liveState(.connecting)), .connecting)
        XCTAssertEqual(visorMode(liveState(.relay)), .connecting, "socket open, session not started")
        XCTAssertEqual(visorMode(liveState(.provider)), .connecting)
        XCTAssertEqual(visorMode(liveState(.ready)), .listening)
        XCTAssertEqual(visorMode(liveState(.offline)), .offline)
        XCTAssertEqual(visorMode(AgentSession.State()), .idle)
    }

    func testALookupShowsAsThinkingUnlessTheWearerIsSpeaking() {
        var state = liveState(turn: .listening)
        state.toolActivityBusy = true
        XCTAssertEqual(visorMode(state), .thinking)
        state.turnState = .hearing
        XCTAssertEqual(visorMode(state), .listening)
        state.turnState = .speaking
        XCTAssertEqual(visorMode(state), .speaking)
    }

    func testVoiceOverIsToldWhatTheVisorShows() {
        XCTAssertNil(visorSpokenState(AgentSession.State(), name: "Max"))
        XCTAssertEqual(visorSpokenState(liveState(.relay), name: "Max"), L("conn.connecting"))
        XCTAssertEqual(visorSpokenState(liveState(turn: .hearing), name: "Max"), L("turn.hearing"))
        XCTAssertEqual(visorSpokenState(liveState(turn: .thinking), name: "Max"), L("turn.thinking", ("name", "Max")))
        XCTAssertEqual(visorSpokenState(liveState(turn: .speaking), name: "Max"), L("turn.speaking", ("name", "Max")))
        var lookingUp = liveState()
        lookingUp.toolActivityBusy = true
        XCTAssertEqual(visorSpokenState(lookingUp, name: "Max"), L("tool.activity.busy"))
        XCTAssertNil(visorSpokenState(liveState(.offline), name: "Max"), "the headline already says it")
        XCTAssertEqual(
            helmetToggleAccessibilityValue(handsFree: true, spokenState: L("turn.hearing")),
            L("a11y.toggle.value.state", ("value", L("a11y.toggle.value.on")), ("state", L("turn.hearing")))
        )
        XCTAssertEqual(helmetToggleAccessibilityValue(handsFree: false, spokenState: "x"), L("a11y.toggle.value.off"))
    }

    func testTheConnectionBadgeShowsWordsOnlyOnceSettled() {
        XCTAssertEqual(connectionBadgeLabel(AgentSession.State()), L("conn.notStarted"), "nothing to be offline from yet")
        XCTAssertNil(connectionBadgeLabel(liveState(.relay)), "the dot alone while it connects")
        XCTAssertEqual(connectionBadgeLabel(liveState(.ready)), L("conn.ready"))
        XCTAssertEqual(connectionBadgeLabel(liveState(.offline)), L("conn.offline"))
        XCTAssertTrue(connectionInProgress(.connecting))
        XCTAssertTrue(connectionInProgress(.relay))
        XCTAssertTrue(connectionInProgress(.provider))
        XCTAssertFalse(connectionInProgress(.ready))
        XCTAssertFalse(connectionInProgress(.offline))
        XCTAssertFalse(connectionInProgress(.degraded))
    }

    func testThinkingDotsTakeTurnsAndHoldStillWithReducedMotion() {
        XCTAssertEqual(thinkingDotLift(index: 0, t: 0, still: false), 0, accuracy: 1e-9)
        XCTAssertEqual(thinkingDotLift(index: 0, t: 0.44, still: false), 1, accuracy: 1e-9, "at the top 40% in")
        XCTAssertEqual(thinkingDotLift(index: 1, t: 0.44 + 0.15, still: false), 1, accuracy: 1e-9, "the next dot follows 0.15 s later")
        XCTAssertEqual(thinkingDotLift(index: 0, t: 1.0, still: false), 0, accuracy: 1e-9, "at rest for the last fifth")
        for index in 0..<3 {
            XCTAssertEqual(thinkingDotLift(index: index, t: 0.7, still: true), 1)
            for step in 0..<40 {
                let lift = thinkingDotLift(index: index, t: Double(step) * 0.05, still: false)
                XCTAssertTrue((0...1).contains(lift))
            }
        }
    }
}
