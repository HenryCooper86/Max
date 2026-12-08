import XCTest
@testable import MaxHelmet

/// The HTTP crash endpoints (docs/protocol.md, Wearable extensions) as the app calls them.
final class CrashRelayDeliveryTests: XCTestCase {
    func testTheRequestGoesToTheRelaysOriginWithTheCredentialInTheHeader() throws {
        let json = #"{"type":"crash.alert","incidentId":"i-1"}"#
        let request = try XCTUnwrap(CrashRelayHTTP.request(
            route: .alert, json: json, relayURL: "wss://relay.example:9443/agent?token=pasted", authToken: "own"
        ))
        XCTAssertEqual(request.url?.absoluteString, "https://relay.example:9443/crash/alert")
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer own")
        XCTAssertEqual(request.httpBody, Data(json.utf8), "the event exactly as the socket would carry it")

        let cancel = try XCTUnwrap(CrashRelayHTTP.request(
            route: .cancel, json: "{}", relayURL: "ws://10.0.0.2:8787/agent?token=pasted", authToken: ""
        ))
        XCTAssertEqual(cancel.url?.absoluteString, "http://10.0.0.2:8787/crash/cancel")
        XCTAssertEqual(cancel.value(forHTTPHeaderField: "Authorization"), "Bearer pasted")

        let anonymous = try XCTUnwrap(CrashRelayHTTP.request(route: .alert, json: "{}", relayURL: "ws://r.example/agent", authToken: ""))
        XCTAssertNil(anonymous.value(forHTTPHeaderField: "Authorization"), "no credential, no header")
        XCTAssertNil(CrashRelayHTTP.request(route: .alert, json: "{}", relayURL: "not a url", authToken: ""))
    }

    func testTheAnswerDecidesWhetherToTryAgain() {
        let ack = #"{"type":"crash.ack","incidentId":"i-1","status":"notified"}"#
        XCTAssertEqual(CrashRelayHTTP.outcome(status: 200, body: Data(ack.utf8)), .acknowledged(ack))
        XCTAssertEqual(CrashRelayHTTP.outcome(status: 200, body: Data("<html>".utf8)), .retryLater,
                       "a 200 that is not a crash.ack (a captive portal) proves nothing")
        XCTAssertEqual(CrashRelayHTTP.outcome(status: 204, body: nil), .accepted)
        XCTAssertEqual(CrashRelayHTTP.outcome(status: 400, body: nil), .refused)
        XCTAssertEqual(CrashRelayHTTP.outcome(status: 401, body: nil), .unauthorised)
        XCTAssertEqual(CrashRelayHTTP.outcome(status: 403, body: nil), .unauthorised)
        for status in [408, 429, 500, 502, 503] {
            XCTAssertEqual(CrashRelayHTTP.outcome(status: status, body: nil), .retryLater, "\(status)")
        }
        XCTAssertEqual(CrashRelayHTTP.outcome(status: nil, body: nil), .retryLater, "no answer at all")
    }

    /// A 401/403 on the crash path with no incident on screen (a cancel's,
    /// after the incident resolved) asks the rider to sign in at once.
    @MainActor
    func testARefusedCrashCredentialWithNoIncidentAsksForASignIn() {
        let session = AgentSession()
        XCTAssertFalse(session.state.authRequired)
        session.crashController.onCredentialsRefused?()
        XCTAssertTrue(session.state.authRequired)
        XCTAssertEqual(session.state.statusText, L("st.signInAgain"))
    }

    /// During an incident nothing covers the alarm: the crash screen keeps its
    /// call and "I'm OK" buttons and says why no one was notified, and the
    /// sign-in (which opens the settings sheet and drops the session) waits
    /// until the incident is over.
    @MainActor
    func testARefusedCrashCredentialDuringAnIncidentWaitsUntilItIsOver() {
        let session = AgentSession()
        let crash = session.crashController
        crash.arm()
        defer { crash.disarm() }
        crash.handleSimulate()
        session.debugAdvanceCrashClock(by: 15)
        crash.handleTick()
        session.debugAdvanceCrashClock(by: 30)
        crash.handleTick()
        guard case .escalated = session.state.crashPhase else { return XCTFail("the incident escalated") }

        // What the alert POST's 401 does.
        crash.credentialsRefused(session.debugCrashEndpoint)
        crash.onCredentialsRefused?()

        let line = CrashController.Lines().signedOut
        XCTAssertEqual(session.state.crashPhase, .escalated(ackText: line), "the alarm screen stays, with the reason")
        XCTAssertTrue(isAlarmPhase(session.state.crashPhase), "so CrashAlarmView and its buttons stay on top")
        XCTAssertFalse(session.state.authRequired, "nothing opens the settings sheet over the alarm")

        crash.riderTapCancelled()
        XCTAssertEqual(session.state.crashPhase, .hidden)
        XCTAssertTrue(session.state.authRequired, "the sign-in is asked for once the incident is over")
        XCTAssertEqual(session.state.statusText, L("st.signInAgain"))
    }

    /// A sign-in waiting for the incident to end is dropped once the rider has
    /// signed in: the incident's end must not clear the fresh session.
    @MainActor
    func testASignInMadeDuringTheIncidentIsNotUndoneWhenItEnds() {
        let session = AgentSession()
        let crash = session.crashController
        crash.arm()
        defer { crash.disarm() }
        crash.handleSimulate()
        crash.onCredentialsRefused?()
        XCTAssertFalse(session.state.authRequired, "waiting for the incident to end")

        session.accountChanged(relay: "ws://relay.example/agent", token: "new-session")
        crash.riderTapCancelled()
        XCTAssertFalse(session.state.authRequired, "the new sign-in stands")
    }
}
