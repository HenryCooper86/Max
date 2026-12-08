import XCTest
@testable import MaxHelmet

/// The relay credential travels in an `Authorization: Bearer` header and never in a URL
/// (docs/protocol.md, Authentication), on the first connection and on every reconnect.
final class RelayCredentialTests: XCTestCase {
    func testTheAppsCredentialGoesInTheHeaderAndAPastedOneIsStripped() throws {
        let request = try XCTUnwrap(AgentSession.relayEndpointRequest(
            relayURL: "wss://relay.example/agent?token=pasted&debug=1", authToken: "own"
        ))
        XCTAssertEqual(request.url?.absoluteString, "wss://relay.example/agent?debug=1")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer own")
    }

    func testAPastedCredentialMovesToTheHeaderWhenTheAppHasNone() throws {
        let request = try XCTUnwrap(AgentSession.relayEndpointRequest(
            relayURL: "ws://relay.example:8787/agent?token=pasted", authToken: "  "
        ))
        XCTAssertEqual(request.url?.absoluteString, "ws://relay.example:8787/agent")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer pasted")
    }

    func testNoCredentialMeansNoHeader() throws {
        let request = try XCTUnwrap(AgentSession.relayEndpointRequest(relayURL: "ws://relay.example/agent", authToken: ""))
        XCTAssertEqual(request.url?.absoluteString, "ws://relay.example/agent")
        XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
        XCTAssertNil(AgentSession.relayEndpointRequest(relayURL: "https://relay.example/agent", authToken: "own"))
    }

    func testSplitKeepsOtherQueryItemsAndIgnoresAnEmptyPastedToken() throws {
        let split = try XCTUnwrap(RelayCredential.split(relayURL: "ws://r.example/agent?token=&a=1&token=x", appToken: ""))
        XCTAssertEqual(split.components.queryItems, [URLQueryItem(name: "a", value: "1")])
        XCTAssertEqual(split.token, "x")
    }

    #if DEBUG
    /// The real socket, against a loopback relay: the upgrade, and the reconnect after a drop,
    /// both carry the header and neither carries a token in the request line.
    @MainActor
    func testTheUpgradeAndTheReconnectSendTheHeader() async throws {
        let relay = try LoopbackRelay()
        try await relay.start()
        defer { relay.stop() }
        let session = AgentSession()
        try session.prepareSyntheticAudioQA()
        defer { session.finishSyntheticAudioQA() }
        session.start(url: relay.agentURL.absoluteString + "?token=pasted", authToken: "own-token", allowSelfSignedTls: false)
        try await waitUntil("the first upgrade") { relay.upgradeRequests.count >= 1 }
        try await waitUntil("session.start") { relay.sessionStarts().count >= 1 }
        relay.current?.drop()
        try await waitUntil("the reconnect") { relay.upgradeRequests.count >= 2 }

        let upgrades = relay.upgradeRequests
        XCTAssertGreaterThanOrEqual(upgrades.count, 2)
        for upgrade in upgrades {
            let lines = upgrade.components(separatedBy: "\r\n")
            XCTAssertEqual(lines.first, "GET /agent HTTP/1.1", "no token in the URL")
            XCTAssertTrue(lines.contains { $0.lowercased() == "authorization: bearer own-token" }, upgrade)
        }
        session.stop()
    }
    #endif
}
