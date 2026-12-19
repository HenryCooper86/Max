import CoreLocation
import XCTest
@testable import MaxHelmet

// Text chat: typing to Max with no microphone, no audio session and no spoken reply.

/// A relay socket in memory that records what is sent and delivers what a test hands it.
private final class ChatSocket: RelaySocket {
    var closeCode: URLSessionWebSocketTask.CloseCode = .normalClosure
    var response: URLResponse?
    private(set) var sent: [String] = []
    private(set) var cancelled = false
    private var onReceive: ((Result<URLSessionWebSocketTask.Message, Error>) -> Void)?

    func resume() {}
    func send(_ message: URLSessionWebSocketTask.Message, completionHandler: @escaping @Sendable (Error?) -> Void) {
        if case .string(let text) = message { sent.append(text) }
        completionHandler(nil)
    }
    func receive(completionHandler: @escaping @Sendable (Result<URLSessionWebSocketTask.Message, Error>) -> Void) { onReceive = completionHandler }
    func cancel(with closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) { cancelled = true }
    func sendPing(pongReceiveHandler: @escaping @Sendable (Error?) -> Void) { pongReceiveHandler(nil) }

    func deliver(_ text: String) {
        let handler = onReceive
        onReceive = nil
        handler?(.success(.string(text)))
    }

    func sent(type: String) -> [String] { sent.filter { $0.contains("\"type\":\"\(type)\"") } }
}

/// The text chat's position finder in memory: whether location is allowed, and when a fix arrives.
private final class FakeLocator: TextChatLocating {
    var isAllowed = false
    private(set) var lookups = 0
    private(set) var cancels = 0
    private var done: ((CLLocationCoordinate2D?) -> Void)?
    func locate(_ done: @escaping (CLLocationCoordinate2D?) -> Void) { lookups += 1; self.done = done }
    func cancel() { cancels += 1; done = nil }
    func deliver(_ coordinate: CLLocationCoordinate2D?) { let handler = done; done = nil; handler?(coordinate) }
}

private func textStarted(resume: String? = "rsm_text", modality: String? = "text", replyStop: Bool = false) -> String {
    var event = #"{"type":"session.started","provider":"chat","mode":"live","capabilities":{"textInput":true,"synthesizedAudio":false,"replyStop":\#(replyStop)}"#
    if let resume { event += #","resume":"\#(resume)""# }
    if let modality { event += #","modality":"\#(modality)""# }
    return event + #","protocol":1}"#
}

private func transcript(_ speaker: String, _ text: String, final: Bool, turn: String, delivery: String = "d1") -> String {
    #"{"type":"transcript","turnId":"\#(turn)","deliveryId":"\#(delivery)","speaker":"\#(speaker)","text":"\#(text)","final":\#(final),"useBrowserSpeech":false}"#
}

@MainActor
final class TextChatSessionTests: XCTestCase {
    private var session: AgentSession!
    private var sockets: [ChatSocket] = []
    private var requests: [URLRequest] = []
    private let locator = FakeLocator()
    private let url = "ws://127.0.0.1:9/agent"

    override func setUp() async throws {
        session = AgentSession()
        session.debugUseTextLocator(locator)
        session.debugUseSockets { [unowned self] request in
            let socket = ChatSocket()
            self.sockets.append(socket)
            self.requests.append(request)
            return socket
        }
    }

    override func tearDown() async throws {
        session.closeTextChat()
        session.stop()
    }

    /// Why the message was refused, or nil when it was taken.
    private func send(_ text: String, token: String = "tok") -> TextChatRejection? {
        if case let .failure(reason) = session.sendTextChatMessage(text, url: url, authToken: token, allowSelfSignedTls: false) { return reason }
        return nil
    }

    /// Opens, starts, and leaves a ready text chat on the first socket.
    private func readyChat(replyStop: Bool = false) async throws -> ChatSocket {
        XCTAssertNil(send("hello"))
        let socket = try XCTUnwrap(sockets.last)
        session.debugSocketOpened(socket)
        socket.deliver(textStarted(replyStop: replyStop))
        try await waitUntil("ready") { self.session.state.connection == .ready }
        return socket
    }

    // MARK: composer state (behaviour 1)

    func testComposerStateForEveryCase() {
        var caps = ProviderCapabilities()
        // No voice session and the relay takes text chats: enabled, and opening Chat connects nothing.
        XCTAssertEqual(composerMode(handsFree: false, connection: .offline, capabilities: caps, relayHasTextChat: true), .textChat)
        XCTAssertTrue(sockets.isEmpty)
        // No voice session and no text chat on the relay: disabled with its reason.
        XCTAssertEqual(composerMode(handsFree: false, connection: .offline, capabilities: caps, relayHasTextChat: false), .disabled(.noTextChat))
        XCTAssertEqual(L(ComposerDisabledReason.noTextChat.textKey, in: .en), "This relay has no text chat")
        XCTAssertEqual(L(ComposerDisabledReason.noTextChat.textKey, in: .zh), "此中继不支持文字聊天")
        // The relay could not be asked and nothing is remembered of it: that is not a relay that said no.
        XCTAssertEqual(
            composerMode(handsFree: false, connection: .offline, capabilities: caps, relayHasTextChat: false, relayUnreachable: true),
            .disabled(.unreachable)
        )
        XCTAssertEqual(L(ComposerDisabledReason.unreachable.textKey, in: .en), "Can't reach the server. Trying again…")
        XCTAssertEqual(L(ComposerDisabledReason.unreachable.textKey, in: .zh), "无法连接服务器，正在重试…")
        // What it offered last time still stands while it cannot be reached.
        XCTAssertEqual(
            composerMode(handsFree: false, connection: .offline, capabilities: caps, relayHasTextChat: true, relayUnreachable: true),
            .textChat
        )
        // Hands-free on a backend that takes typed turns: today's behaviour.
        caps.textInput = true
        XCTAssertEqual(composerMode(handsFree: true, connection: .ready, capabilities: caps, relayHasTextChat: true), .voiceSession)
        // Hands-free without typed turns (Doubao): shown but disabled.
        caps.textInput = false
        XCTAssertEqual(composerMode(handsFree: true, connection: .ready, capabilities: caps, relayHasTextChat: true), .disabled(.endHandsFree))
        XCTAssertEqual(L(ComposerDisabledReason.endHandsFree.textKey, in: .en), "End hands-free to type")
        XCTAssertEqual(L(ComposerDisabledReason.endHandsFree.textKey, in: .zh), "结束免提后可打字")
        // Still connecting: its capabilities are not known yet.
        caps.textInput = true
        XCTAssertEqual(composerMode(handsFree: true, connection: .connecting, capabilities: caps, relayHasTextChat: true), .disabled(.endHandsFree))
    }

    func testRelayHealthReadsTextChat() {
        XCTAssertTrue(RelayHealthClient.parse(data: Data(#"{"textChat":true}"#.utf8))?.textChat == true)
        XCTAssertTrue(RelayHealthClient.parse(data: Data(#"{"textChat":false}"#.utf8))?.textChat == false)
        XCTAssertTrue(RelayHealthClient.parse(data: Data(#"{"ok":true}"#.utf8))?.textChat == false, "absent means no")
    }

    // MARK: connecting

    func testSessionStartCarriesTextModalityAndNoAudioStarts() async throws {
        let socket = try await readyChat()
        let start = try XCTUnwrap(socket.sent(type: "session.start").first)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(start.utf8)) as? [String: Any])
        XCTAssertEqual(json["modality"] as? String, "text")
        XCTAssertEqual(json["sampleRate"] as? Int, 16000)
        XCTAssertEqual(json["channels"] as? Int, 1)
        XCTAssertEqual(json["platform"] as? String, "ios")
        XCTAssertNil(json["lat"], "no position when location is not allowed")
        XCTAssertEqual(locator.lookups, 0, "and no lookup, so no permission question")
        XCTAssertTrue(socket.sent(type: "audio.start").isEmpty)
        XCTAssertTrue(session.debugTextChatAudioIdle, "no capture, no transmitting, no voice session")
        XCTAssertFalse(session.state.handsFree)
        XCTAssertTrue(session.state.textChatActive)
        XCTAssertEqual(session.state.capabilities.synthesizedAudio, false)
        // The credential goes in the header, as for voice.
        XCTAssertEqual(requests.first?.value(forHTTPHeaderField: "Authorization"), "Bearer tok")
    }

    func testVoiceSessionStartCarriesNoModality() throws {
        let json = buildSessionStart(voiceGender: .female, voicePersonality: nil, rideMode: .navigation, scenario: .commute, lat: nil, lon: nil)
        XCTAssertFalse(json.contains("modality"))
    }

    func testConnectsOnFirstSendThenFlushesOnce() async throws {
        XCTAssertTrue(sockets.isEmpty, "nothing connects before a send")
        XCTAssertNil(send("  first  "))
        XCTAssertEqual(sockets.count, 1)
        XCTAssertEqual(session.state.textOutbox.map(\.status), [.queued])
        XCTAssertTrue(session.state.awaitingReply)
        let socket = sockets[0]
        session.debugSocketOpened(socket)
        XCTAssertTrue(socket.sent(type: "text.input").isEmpty, "not before the relay has started the session")
        socket.deliver(textStarted())
        try await waitUntil("flushed") { socket.sent(type: "text.input").count == 1 }
        XCTAssertTrue(socket.sent(type: "text.input")[0].contains("\"text\":\"first\""))
        XCTAssertEqual(session.state.textOutbox.map(\.status), [.sent])
        // A second message goes straight out on the open socket; the first is not sent again.
        XCTAssertNil(send("second"))
        XCTAssertEqual(socket.sent(type: "text.input").count, 2)
        XCTAssertEqual(sockets.count, 1)
    }

    func testTheEchoReplacesTheSendingMessageAndTheReplyStreams() async throws {
        let socket = try await readyChat()
        socket.deliver(#"{"type":"status","state":"thinking","detail":""}"#)
        socket.deliver(transcript("rider", "hello", final: true, turn: "t1", delivery: "r1"))
        try await waitUntil("echo") { self.session.state.transcript.count == 1 }
        XCTAssertTrue(session.state.textOutbox.isEmpty, "the echo is the message: nothing shows twice")
        socket.deliver(transcript("agent", "Hi", final: false, turn: "t2", delivery: "a1"))
        socket.deliver(transcript("agent", "Hi there", final: false, turn: "t2", delivery: "a1"))
        try await waitUntil("streamed") { self.session.state.transcript.last?.text == "Hi there" }
        XCTAssertTrue(session.state.awaitingReply)
        socket.deliver(transcript("agent", "Hi there", final: true, turn: "t2", delivery: "a1"))
        try await waitUntil("answered") { !self.session.state.awaitingReply }
        XCTAssertEqual(session.state.transcript.count, 2)
        XCTAssertEqual(session.state.transcript.last?.final, true)
    }

    func testNothingIsSpokenAutomatically() async throws {
        let speech = RecordingSpeech()
        session.debugUseSpeechOutput(speech)
        let socket = try await readyChat()
        socket.deliver(#"{"type":"transcript","turnId":"t2","deliveryId":"a1","speaker":"agent","text":"Hello","final":true}"#)
        try await waitUntil("shown") { self.session.state.transcript.count == 1 }
        XCTAssertTrue(speech.given.isEmpty, "even with useBrowserSpeech absent a text chat never speaks")
    }

    func testAnUnhonoredModalityClosesTheSocketAndSaysSo() async throws {
        XCTAssertNil(send("hi"))
        let socket = sockets[0]
        session.debugSocketOpened(socket)
        socket.deliver(textStarted(modality: nil))
        try await waitUntil("closed") { socket.cancelled }
        XCTAssertEqual(session.state.textNotice, L("chat.unavailableRelay"))
        XCTAssertEqual(L("chat.unavailableRelay", in: .en), "Text chat is not available on this relay")
        XCTAssertFalse(session.debugTextMode)
        XCTAssertEqual(session.state.connection, .offline)
        XCTAssertTrue(socket.sent(type: "text.input").isEmpty, "the message never went to a voice session")
        XCTAssertEqual(session.state.textOutbox.map(\.status), [.failed])
    }

    // MARK: idle close, reconnect, no double send

    func testAnIdleCloseIsSilentAndTheNextSendResumes() async throws {
        let socket = try await readyChat()
        socket.deliver(transcript("rider", "hello", final: true, turn: "t1", delivery: "r1"))
        socket.deliver(transcript("agent", "Hi", final: true, turn: "t2", delivery: "a1"))
        try await waitUntil("answered") { !self.session.state.awaitingReply && self.session.state.transcript.count == 2 }
        socket.closeCode = .init(rawValue: 4001)!
        session.debugSocketClosed(socket)
        XCTAssertNil(session.state.textNotice, "no error")
        XCTAssertEqual(session.state.connection, .offline)
        XCTAssertFalse(session.state.textChatActive)
        XCTAssertTrue(session.state.textOutbox.isEmpty)
        XCTAssertEqual(sockets.count, 1, "an idle close does not reconnect by itself")

        XCTAssertNil(send("again"))
        XCTAssertEqual(sockets.count, 2)
        let second = sockets[1]
        session.debugSocketOpened(second)
        let start = try XCTUnwrap(second.sent(type: "session.start").first)
        XCTAssertTrue(start.contains("\"resume\":\"rsm_text\""), "the last resume id from session.started")
        XCTAssertTrue(start.contains("\"modality\":\"text\""))
        second.deliver(textStarted(resume: "rsm_text2"))
        try await waitUntil("sent") { second.sent(type: "text.input").count == 1 }
    }

    func testADropBeforeTheEchoReconnectsOnceAndResendsOnce() async throws {
        let first = try await readyChat()
        XCTAssertEqual(first.sent(type: "text.input").count, 1)
        // The socket drops with no echo for "hello".
        session.debugSocketClosed(first)
        XCTAssertEqual(sockets.count, 2, "one reconnect")
        let second = sockets[1]
        XCTAssertEqual(session.state.textOutbox.map(\.status), [.queued])
        session.debugSocketOpened(second)
        second.deliver(textStarted())
        try await waitUntil("resent") { second.sent(type: "text.input").count == 1 }
        XCTAssertTrue(second.sent(type: "text.input")[0].contains("hello"))
        // It drops again before the echo: no second reconnect, the message is marked failed with a retry.
        session.debugSocketClosed(second)
        XCTAssertEqual(sockets.count, 2)
        XCTAssertEqual(session.state.textOutbox.map(\.status), [.failed])
        XCTAssertFalse(session.state.awaitingReply)
    }

    func testADropAfterTheEchoNeverResendsAndOffersARetry() async throws {
        let socket = try await readyChat()
        socket.deliver(transcript("rider", "hello", final: true, turn: "t1", delivery: "r1"))
        socket.deliver(transcript("agent", "Hi", final: false, turn: "t2", delivery: "a1"))
        try await waitUntil("streaming") { self.session.state.transcript.count == 2 }
        session.debugSocketClosed(socket)
        XCTAssertEqual(sockets.count, 1, "no reconnect and no resend")
        XCTAssertEqual(socket.sent(type: "text.input").count, 1)
        let failed = try XCTUnwrap(session.state.textOutbox.first)
        XCTAssertEqual(failed.status, .failed)
        XCTAssertTrue(failed.echoed)
        // Tapping retry is the rider's own act: it sends again, on a new connection.
        _ = session.retryTextChatMessage(id: failed.id, url: url, authToken: "tok", allowSelfSignedTls: false)
        XCTAssertEqual(sockets.count, 2)
        XCTAssertEqual(session.state.textOutbox.count, 1)
        XCTAssertEqual(session.state.textOutbox.first?.status, .queued)
    }

    func testARelayErrorShowsInTheChatAndTheSessionGoesOn() async throws {
        let socket = try await readyChat()
        socket.deliver(#"{"type":"error","message":"Something went wrong"}"#)
        try await waitUntil("notice") { self.session.state.textNotice == "Something went wrong" }
        XCTAssertEqual(session.state.connection, .ready)
        XCTAssertFalse(socket.cancelled)
        XCTAssertFalse(session.state.awaitingReply)
    }

    func testARefusedLoginKeepsTheWordsAndAsksForSignIn() async throws {
        XCTAssertNil(send("keep me"))
        let socket = sockets[0]
        socket.response = HTTPURLResponse(url: URL(string: "http://127.0.0.1:9/agent")!, statusCode: 401, httpVersion: nil, headerFields: nil)
        session.debugSocketClosed(socket)
        XCTAssertTrue(session.state.authRequired)
        XCTAssertFalse(session.state.authRequiredRestartsHandsFree, "a sign-in never starts hands-free by itself")
        let kept = try XCTUnwrap(session.state.textOutbox.first)
        XCTAssertEqual(kept.text, "keep me")
        XCTAssertEqual(kept.status, .failed)
        XCTAssertEqual(sockets.count, 1)
    }

    // MARK: device commands, session.ended, errors

    func testRoutesAreRefusedInATextChat() async throws {
        let socket = try await readyChat()
        for command in [
            #"{"type":"device.command","commandId":"c1","action":"navigation.start","args":{"query":"the park"},"tier":"normal"}"#,
            #"{"type":"device.command","commandId":"c2","action":"destination.show","args":{"query":"the park"},"tier":"normal"}"#,
        ] {
            socket.deliver(command)
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        let results = socket.sent(type: "device.result")
        XCTAssertEqual(results.count, 2)
        for result in results {
            XCTAssertTrue(result.contains("\"status\":\"unsupported\""))
            XCTAssertTrue(result.contains("\"reason\":\"text.chat\""))
        }
        XCTAssertTrue(socket.sent(type: "nav.request").isEmpty)
        XCTAssertNil(session.state.guidance)
    }

    func testSessionEndedClearsTheResumeIdButABare4001KeepsIt() async throws {
        let socket = try await readyChat()
        XCTAssertEqual(session.debugTextResumeId, "rsm_text")
        socket.closeCode = .init(rawValue: 4001)!
        session.debugSocketClosed(socket)
        XCTAssertEqual(session.debugTextResumeId, "rsm_text", "an idle close keeps it")

        XCTAssertNil(send("again"))
        let second = sockets[1]
        session.debugSocketOpened(second)
        second.deliver(textStarted(resume: "rsm_two"))
        try await waitUntil("ready") { self.session.state.connection == .ready }
        second.deliver(#"{"type":"session.ended","reason":"done"}"#)
        try await waitUntil("cleared") { self.session.debugTextResumeId == nil }
    }

    func testAnErrorAfterTheEchoStopsTheDotsAndNeverResends() async throws {
        let socket = try await readyChat()
        socket.deliver(transcript("rider", "hello", final: true, turn: "t1", delivery: "r1"))
        try await waitUntil("echo") { self.session.state.transcript.count == 1 }
        XCTAssertTrue(session.state.awaitingReply)
        socket.deliver(#"{"type":"error","message":"model failed"}"#)
        try await waitUntil("error") { self.session.state.textNotice == "model failed" }
        XCTAssertFalse(session.state.awaitingReply)
        // The echoed message is offered again, for the rider's own tap.
        XCTAssertEqual(session.state.textOutbox.map(\.status), [.failed])
        XCTAssertEqual(session.state.textOutbox.first?.text, "hello")
        session.debugSocketClosed(socket)
        XCTAssertEqual(sockets.count, 1, "no reconnect")
        XCTAssertEqual(socket.sent(type: "text.input").count, 1, "never sent twice")
        XCTAssertEqual(session.state.textOutbox.count, 1)
        // The next message lets go of it: under a newer answer it would read as that answer's.
        XCTAssertNil(send("something else"))
        XCTAssertEqual(session.state.textOutbox.map(\.text), ["something else"])
    }

    // MARK: weather position and language

    private let place = CLLocationCoordinate2D(latitude: 31.23, longitude: 121.47)

    private func sentJSON(_ text: String) throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
    }

    func testNoPermissionMeansNoLookupNoPositionNoUpdate() async throws {
        locator.isAllowed = false
        let socket = try await readyChat()
        XCTAssertEqual(locator.lookups, 0)
        XCTAssertNil(try sentJSON(try XCTUnwrap(socket.sent(type: "session.start").first))["lat"])
        XCTAssertTrue(socket.sent(type: "location.update").isEmpty)
    }

    func testAPositionThereBeforeSessionStartGoesInIt() async throws {
        locator.isAllowed = true
        XCTAssertNil(send("hello"))
        XCTAssertEqual(locator.lookups, 1)
        locator.deliver(place)
        try await Task.sleep(nanoseconds: 100_000_000)
        let socket = try XCTUnwrap(sockets.last)
        session.debugSocketOpened(socket)
        let start = try sentJSON(try XCTUnwrap(socket.sent(type: "session.start").first))
        XCTAssertEqual(start["lat"] as? Double, 31.23)
        XCTAssertEqual(start["lon"] as? Double, 121.47)
        socket.deliver(textStarted())
        try await waitUntil("ready") { self.session.state.connection == .ready }
        XCTAssertTrue(socket.sent(type: "location.update").isEmpty, "already sent in session.start")
    }

    func testALatePositionIsOneUpdateAfterTheSessionStartedWithNoSpeed() async throws {
        locator.isAllowed = true
        let socket = try await readyChat()
        XCTAssertNil(try sentJSON(try XCTUnwrap(socket.sent(type: "session.start").first))["lat"])
        XCTAssertTrue(socket.sent(type: "location.update").isEmpty)
        locator.deliver(place)
        try await waitUntil("update") { !socket.sent(type: "location.update").isEmpty }
        let update = try sentJSON(try XCTUnwrap(socket.sent(type: "location.update").first))
        XCTAssertEqual(update["lat"] as? Double, 31.23)
        XCTAssertNil(update["speedKmh"])
        XCTAssertEqual(socket.sent(type: "location.update").count, 1)
    }

    func testAPositionBetweenStartAndStartedWaitsForTheSession() async throws {
        locator.isAllowed = true
        XCTAssertNil(send("hello"))
        let socket = try XCTUnwrap(sockets.last)
        session.debugSocketOpened(socket)
        locator.deliver(place)
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertTrue(socket.sent(type: "location.update").isEmpty, "not before session.started")
        socket.deliver(textStarted())
        try await waitUntil("update") { !socket.sent(type: "location.update").isEmpty }
        XCTAssertEqual(socket.sent(type: "location.update").count, 1)
    }

    /// Echoes the first message, so the next one can be sent into the same chat.
    private func echo(_ socket: ChatSocket, _ text: String, turn: String) async throws {
        socket.deliver(transcript("rider", text, final: true, turn: turn))
        socket.deliver(transcript("agent", "OK", final: true, turn: turn + "a"))
        try await waitUntil("echo of \(text)") { self.session.state.textOutbox.isEmpty }
    }

    func testLocationAllowedDuringAChatIsFoundWithTheNextMessageAndOnlyOnce() async throws {
        locator.isAllowed = false
        let socket = try await readyChat()
        try await echo(socket, "hello", turn: "t1")
        locator.isAllowed = true
        XCTAssertNil(send("weather here?"))
        XCTAssertEqual(locator.lookups, 1)
        locator.deliver(place)
        try await waitUntil("update") { !socket.sent(type: "location.update").isEmpty }
        try await echo(socket, "weather here?", turn: "t2")
        XCTAssertNil(send("thanks"))
        XCTAssertEqual(locator.lookups, 1, "known: not looked for again")
        XCTAssertEqual(socket.sent(type: "location.update").count, 1)
        XCTAssertEqual(sockets.count, 1, "one connection throughout")
    }

    func testAMessageLooksAgainOnlyAfterALookupThatFoundNothing() async throws {
        locator.isAllowed = true
        let socket = try await readyChat()
        try await echo(socket, "hello", turn: "t1")
        XCTAssertNil(send("one"))
        XCTAssertEqual(locator.lookups, 1, "still looking")
        try await echo(socket, "one", turn: "t2")
        locator.deliver(nil)
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertNil(send("two"))
        XCTAssertEqual(locator.lookups, 2)
    }

    func testClosingTheChatBeforeTheFixSendsNothingAndStopsTheLookup() async throws {
        locator.isAllowed = true
        let socket = try await readyChat()
        let cancels = locator.cancels
        session.closeTextChat()
        XCTAssertGreaterThan(locator.cancels, cancels)
        locator.deliver(place)
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertTrue(socket.sent(type: "location.update").isEmpty)
    }

    func testStartingHandsFreeStopsTheLookup() async throws {
        locator.isAllowed = true
        _ = try await readyChat()
        let cancels = locator.cancels
        session.closeTextChat()
        XCTAssertGreaterThan(locator.cancels, cancels)
        XCTAssertFalse(session.debugTextMode)
    }

    func testEachChoiceOfLanguageSendsItsResolvedLanguage() async throws {
        let theme = VisorTheme.shared
        let before = theme.languageChoice
        defer { theme.selectLanguage(before) }
        let cases: [(AppLanguageChoice, String)] = [(.system, "zh"), (.zh, "zh"), (.en, "en")]  // system is Chinese under test
        for (choice, expected) in cases {
            theme.selectLanguage(choice)
            session.closeTextChat()
            sockets.removeAll()
            XCTAssertNil(send("hi"))
            let socket = try XCTUnwrap(sockets.last)
            session.debugSocketOpened(socket)
            let start = try sentJSON(try XCTUnwrap(socket.sent(type: "session.start").first))
            XCTAssertEqual(start["language"] as? String, expected, "\(choice)")
        }
        // "Follow the system" with an English or a Chinese system language, outside the test shortcut.
        XCTAssertEqual(Loc.resolve(choice: .system, preferred: ["en-US"], underTest: false), .en)
        XCTAssertEqual(Loc.resolve(choice: .system, preferred: ["zh-Hans-CN"], underTest: false), .zh)
    }

    func testALanguageChangeClosesTheOpenChatAndTheNextMessageStartsFresh() async throws {
        let theme = VisorTheme.shared
        let before = theme.languageChoice
        defer { theme.selectLanguage(before) }
        theme.selectLanguage(.zh)
        let first = try await readyChat()
        XCTAssertEqual(session.debugTextResumeId, "rsm_text")
        XCTAssertNil(send("unsent one"))   // sent, not yet echoed
        theme.selectLanguage(.en)
        session.languageChanged()
        XCTAssertTrue(first.cancelled)
        XCTAssertFalse(session.debugTextMode)
        XCTAssertFalse(session.state.handsFree, "no voice session")
        XCTAssertNil(session.debugTextResumeId)
        XCTAssertTrue(session.state.textOutbox.contains { $0.text == "unsent one" }, "nothing unsent is lost")
        XCTAssertNil(send("next"))
        let second = try XCTUnwrap(sockets.last)
        session.debugSocketOpened(second)
        let start = try sentJSON(try XCTUnwrap(second.sent(type: "session.start").first))
        XCTAssertEqual(start["language"] as? String, "en")
        XCTAssertNil(start["resume"])
    }

    // MARK: accounts, relay changes, ready, clear

    private let accountA = "11111111-1111-4111-8111-111111111111"
    private let accountB = "22222222-2222-4222-8222-222222222222"

    private func queueUnsent() {
        // Queued with no socket going anywhere: stays as words that were not sent.
        XCTAssertNil(send("unsent words"))
        session.closeTextChat()
    }

    func testTheSameAccountKeepsUnsentWordsAcrossASignOut() {
        session.selectTranscriptOwner(accountA)
        queueUnsent()
        session.selectTranscriptOwner(nil)
        session.selectTranscriptOwner(accountA)
        XCTAssertEqual(session.state.textOutbox.map(\.text), ["unsent words"])
    }

    func testSigningOutOnPurposeForgetsThem() {
        session.selectTranscriptOwner(accountA)
        queueUnsent()
        session.riderSignedOut(relay: "wss://relay.example", token: "t")
        XCTAssertTrue(session.state.textOutbox.isEmpty)
    }

    func testAnotherAccountNeverSeesThem() {
        session.selectTranscriptOwner(accountA)
        queueUnsent()
        session.selectTranscriptOwner(nil)
        session.selectTranscriptOwner(accountB)
        XCTAssertTrue(session.state.textOutbox.isEmpty)
        XCTAssertNil(session.state.textNotice)
        session.selectTranscriptOwner(accountA)
        session.selectTranscriptOwner(accountB)
        XCTAssertTrue(session.state.textOutbox.isEmpty)
    }

    func testDirectSwitchClears() {
        session.selectTranscriptOwner(accountA)
        queueUnsent()
        session.selectTranscriptOwner(accountB)
        XCTAssertTrue(session.state.textOutbox.isEmpty)
    }

    func testWordsTypedSignedOutSurviveTheFirstSignIn() {
        session.selectTranscriptOwner(nil)
        queueUnsent()
        session.selectTranscriptOwner(accountA)
        XCTAssertEqual(session.state.textOutbox.map(\.text), ["unsent words"])
    }

    func testTheVoiceChoiceGoesInTheTextChatStartAndAChangeStartsANewChat() async throws {
        session.setVoiceProvider("local-a")
        let first = try await readyChat()
        let start = try XCTUnwrap(first.sent(type: "session.start").first)
        XCTAssertTrue(start.contains("\"voiceProvider\":\"local-a\""))
        session.setVoiceProvider("local-b")
        XCTAssertNil(send("next"))
        XCTAssertTrue(first.cancelled, "the open chat closes")
        XCTAssertNil(session.debugTextResumeId)
        XCTAssertEqual(sockets.count, 2)
        session.debugSocketOpened(sockets[1])
        XCTAssertTrue(try XCTUnwrap(sockets[1].sent(type: "session.start").first).contains("\"voiceProvider\":\"local-b\""))
        XCTAssertFalse(try XCTUnwrap(sockets[1].sent(type: "session.start").first).contains("\"resume\""))
    }

    func testAChangedRelayOrCredentialConnectsAnew() async throws {
        let first = try await readyChat()
        XCTAssertEqual(session.debugTextResumeId, "rsm_text")
        XCTAssertNil(send("again", token: "other"))
        XCTAssertTrue(first.cancelled)
        XCTAssertEqual(sockets.count, 2)
        XCTAssertEqual(requests[1].value(forHTTPHeaderField: "Authorization"), "Bearer other")
        XCTAssertNil(session.debugTextResumeId)
        // Same settings: the open socket is reused.
        sockets[1].closeCode = .normalClosure
        session.debugSocketOpened(sockets[1])
        sockets[1].deliver(textStarted(resume: "rsm_2"))
        try await waitUntil("ready") { self.session.state.connection == .ready }
        XCTAssertNil(send("same", token: "other"))
        XCTAssertEqual(sockets.count, 2)
        // A changed self-signed rule also does.
        if case .success = session.sendTextChatMessage("x", url: url, authToken: "other", allowSelfSignedTls: true) {}
        XCTAssertEqual(sockets.count, 3)
    }

    func testReadyWithoutReplyTextEndsTheWaitButNotEarly() async throws {
        let socket = try await readyChat()
        // A ready before the echo of the message just sent does not remove the dots.
        socket.deliver(#"{"type":"status","state":"ready","detail":""}"#)
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertTrue(session.state.awaitingReply)
        socket.deliver(transcript("rider", "hello", final: true, turn: "t1", delivery: "r1"))
        try await waitUntil("echo") { self.session.state.transcript.count == 1 }
        XCTAssertTrue(session.state.awaitingReply)
        try await Task.sleep(nanoseconds: 150_000_000)
        socket.deliver(#"{"type":"status","state":"ready","detail":""}"#)
        try await waitUntil("dots off") { !self.session.state.awaitingReply }
    }

    func testClearingTheChatEndsTheConversation() async throws {
        let socket = try await readyChat()
        socket.deliver(transcript("rider", "hello", final: true, turn: "t1", delivery: "r1"))
        try await waitUntil("echo") { self.session.state.transcript.count == 1 }
        socket.deliver(#"{"type":"error","message":"boom"}"#)
        try await waitUntil("error") { self.session.state.textNotice == "boom" }
        session.clearTranscript()
        XCTAssertTrue(socket.cancelled)
        XCTAssertNil(session.debugTextResumeId)
        XCTAssertTrue(session.state.textOutbox.isEmpty)
        XCTAssertNil(session.state.textNotice)
        XCTAssertFalse(session.state.awaitingReply)
        XCTAssertNil(send("fresh"))
        session.debugSocketOpened(sockets[1])
        XCTAssertFalse(try XCTUnwrap(sockets[1].sent(type: "session.start").first).contains("\"resume\""))
    }

    // MARK: safety and lifecycle

    func testTypingLocksWhileMoving() {
        session.debugSetRideSpeed(30)
        XCTAssertEqual(send("hi"), .moving)
        XCTAssertTrue(sockets.isEmpty)
        XCTAssertTrue(session.state.textOutbox.isEmpty)
        session.debugSetRideSpeed(2)
        XCTAssertNil(send("hi"))
    }

    func testTypingLocksDuringACrashCheckIn() {
        if case .failure = validateTextChatMessage("hi", speedKmh: nil, incident: true) {} else { XCTFail("a check-in locks typing") }
        XCTAssertEqual(validateTextChatMessage("  ", speedKmh: nil, incident: false), .failure(.empty))
        XCTAssertEqual(validateTextChatMessage(String(repeating: "a", count: 2001), speedKmh: nil, incident: false), .failure(.tooLong))
        XCTAssertEqual(validateTextChatMessage(String(repeating: "a", count: 2000), speedKmh: nil, incident: false), .success(String(repeating: "a", count: 2000)))
    }

    func testStartingVoiceClosesTheTextChat() async throws {
        try session.prepareSyntheticAudioQA()
        defer { session.finishSyntheticAudioQA() }
        let chat = try await readyChat()
        session.start(url: url, authToken: "tok", allowSelfSignedTls: false)
        XCTAssertTrue(chat.cancelled, "one /agent socket at a time")
        XCTAssertFalse(session.debugTextMode)
        XCTAssertFalse(session.state.textChatActive)
        XCTAssertTrue(session.state.handsFree)
        // While hands-free runs, a text chat message is refused: it goes into the voice session instead.
        XCTAssertEqual(send("nope"), .handsFree)
    }

    func testTheChatClosesAfterTheGraceWhenLeft() async throws {
        session.textChatCloseGrace = 0.05
        let socket = try await readyChat()
        session.setTextChatVisible(false)
        try await waitUntil("closed") { socket.cancelled }
        XCTAssertFalse(session.state.textChatActive)
        // Coming back inside the grace keeps it.
        let again = try await { () -> ChatSocket in
            XCTAssertNil(self.send("two"))
            let next = try XCTUnwrap(self.sockets.last)
            self.session.debugSocketOpened(next)
            next.deliver(textStarted())
            try await waitUntil("ready") { self.session.state.connection == .ready }
            return next
        }()
        session.setTextChatVisible(false)
        session.setTextChatVisible(true)
        try await Task.sleep(nanoseconds: 150_000_000)
        XCTAssertFalse(again.cancelled)
    }

    func testClearingTheChatEmptiesTheLog() async throws {
        let socket = try await readyChat()
        socket.deliver(transcript("rider", "hello", final: true, turn: "t1", delivery: "r1"))
        try await waitUntil("echo") { self.session.state.transcript.count == 1 }
        session.clearTranscript()
        XCTAssertTrue(session.state.transcript.isEmpty)
    }

    // MARK: partial replies (final: false), stopping, silence

    /// Echoes "hello" and starts a reply that is still being written.
    private func streamingReply(_ socket: ChatSocket) async throws {
        socket.deliver(transcript("rider", "hello", final: true, turn: "t1", delivery: "r1"))
        socket.deliver(transcript("agent", "Part of the", final: false, turn: "t2", delivery: "a1"))
        try await waitUntil("streaming") { self.session.state.transcript.last?.text == "Part of the" }
    }

    func testAPartialReplyKeepsTheChatAnsweringUntilItsFinal() async throws {
        let socket = try await readyChat()
        try await streamingReply(socket)
        XCTAssertTrue(session.state.awaitingReply, "still answering")
        XCTAssertEqual(session.state.transcript.last?.final, false, "the card hides the dots for a non-final reply")
        socket.deliver(transcript("agent", "Part of the answer", final: true, turn: "t2", delivery: "a1"))
        try await waitUntil("final") { !self.session.state.awaitingReply }
        XCTAssertEqual(session.state.transcript.last?.final, true)
    }

    func testAnOlderRelayWithoutFinalStillEndsTheWait() async throws {
        let socket = try await readyChat()
        socket.deliver(transcript("rider", "hello", final: true, turn: "t1", delivery: "r1"))
        socket.deliver(#"{"type":"transcript","turnId":"t2","deliveryId":"a1","speaker":"agent","text":"Hi"}"#)
        try await waitUntil("answered") { !self.session.state.awaitingReply }
        XCTAssertEqual(session.state.transcript.last?.final, true, "a missing final reads as true")
    }

    func testReadyEndsAStreamingReplyAndKeepsWhatShowed() async throws {
        let socket = try await readyChat()
        try await streamingReply(socket)
        socket.deliver(#"{"type":"status","state":"ready","detail":""}"#)
        try await waitUntil("settled") { !self.session.state.awaitingReply }
        XCTAssertEqual(session.state.transcript.last?.text, "Part of the")
        XCTAssertEqual(session.state.transcript.last?.final, true, "no \"…\" for ever")
        XCTAssertTrue(session.state.textOutbox.isEmpty, "a reply that ended is not a lost one")
    }

    func testADropSettlesAStreamingReplyAndStoresIt() async throws {
        session.selectTranscriptOwner(accountA)
        defer { session.clearTranscript() }
        let socket = try await readyChat()
        try await streamingReply(socket)
        session.debugSocketClosed(socket)
        XCTAssertEqual(session.state.transcript.last?.final, true)
        XCTAssertEqual(session.state.textOutbox.map(\.echoed), [true], "the rest of the answer is offered again")
        // Stored with the history: it comes back with the account.
        session.selectTranscriptOwner(nil)
        session.selectTranscriptOwner(accountA)
        XCTAssertEqual(session.state.transcript.map(\.text), ["hello", "Part of the"])
    }

    func testAnErrorSettlesAStreamingReply() async throws {
        let socket = try await readyChat()
        try await streamingReply(socket)
        socket.deliver(#"{"type":"error","message":"model failed"}"#)
        try await waitUntil("error") { self.session.state.textNotice == "model failed" }
        XCTAssertEqual(session.state.transcript.last?.final, true)
        XCTAssertFalse(session.state.awaitingReply)
    }

    func testTheRelaySaysWhetherItTakesReplyStop() {
        guard case let .sessionStarted(_, _, on, _, _, _) = parseAgentEvent(textStarted(replyStop: true)),
              case let .sessionStarted(_, _, absent, _, _, _) = parseAgentEvent(#"{"type":"session.started","provider":"p","mode":"live","capabilities":{}}"#)
        else { return XCTFail("session.started") }
        XCTAssertTrue(on.replyStop)
        XCTAssertFalse(absent.replyStop, "older relays do not say it: never sent to them")
        XCTAssertEqual(replyStopEvent, #"{"type":"reply.stop"}"#)
        XCTAssertEqual(L("chat.stop", in: .en), "Stop the answer")
        XCTAssertEqual(L("chat.stop", in: .zh), "停止回答")
    }

    func testStopSendsOnceClearsTheDotsAndWhatFollowsIsNoLostAnswer() async throws {
        let socket = try await readyChat(replyStop: true)
        try await streamingReply(socket)
        XCTAssertTrue(session.state.canStopReply)
        XCTAssertTrue(session.stopTextChatReply())
        XCTAssertEqual(socket.sent(type: "reply.stop").count, 1)
        XCTAssertFalse(session.state.awaitingReply, "the dots go at once")
        XCTAssertFalse(session.state.canStopReply)
        XCTAssertFalse(session.stopTextChatReply(), "a second tap sends nothing")
        XCTAssertEqual(socket.sent(type: "reply.stop").count, 1)
        // The relay cuts the reply: its hearing, the final of what showed, then ready.
        socket.deliver(#"{"type":"status","state":"hearing","detail":"","cause":"relay"}"#)
        socket.deliver(transcript("agent", "Part of the", final: true, turn: "t2", delivery: "a1"))
        socket.deliver(#"{"type":"status","state":"ready","detail":""}"#)
        try await waitUntil("final") { self.session.state.transcript.last?.final == true }
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertFalse(session.state.awaitingReply)
        XCTAssertTrue(session.state.textOutbox.isEmpty, "no lost answer, no failed message")
        XCTAssertNil(session.state.textNotice)
        // Nor when the chat closes afterwards.
        session.debugSocketClosed(socket)
        XCTAssertTrue(session.state.textOutbox.isEmpty)
    }

    func testAStopBeforeAnyReplyTextEndsWithReadyAndNoLostAnswer() async throws {
        let socket = try await readyChat(replyStop: true)
        socket.deliver(transcript("rider", "hello", final: true, turn: "t1", delivery: "r1"))
        try await waitUntil("echo") { self.session.state.canStopReply }
        XCTAssertTrue(session.stopTextChatReply())
        // The relay saying it cuts the reply is not a new answer: the dots stay away.
        socket.deliver(#"{"type":"status","state":"hearing","detail":"","cause":"relay"}"#)
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertFalse(session.state.awaitingReply)
        socket.deliver(#"{"type":"status","state":"ready","detail":""}"#)
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertFalse(session.state.awaitingReply)
        XCTAssertTrue(session.state.textOutbox.isEmpty)
        socket.deliver(#"{"type":"error","message":"late"}"#)
        try await waitUntil("error") { self.session.state.textNotice == "late" }
        XCTAssertTrue(session.state.textOutbox.isEmpty, "a stopped answer is never offered as lost")
    }

    func testNoStopWithoutTheCapability() async throws {
        let socket = try await readyChat()
        try await streamingReply(socket)
        XCTAssertTrue(session.state.awaitingReply)
        XCTAssertFalse(session.state.canStopReply)
        XCTAssertFalse(session.stopTextChatReply())
        XCTAssertTrue(socket.sent(type: "reply.stop").isEmpty)
        XCTAssertTrue(session.state.awaitingReply)
    }

    func testNoStopWhenNothingIsAwaitedOrNothingHasReachedTheRelay() async throws {
        // Queued while the socket connects: not stoppable.
        XCTAssertNil(send("hello"))
        XCTAssertTrue(session.state.awaitingReply)
        XCTAssertFalse(session.state.canStopReply)
        XCTAssertFalse(session.stopTextChatReply())
        let socket = try XCTUnwrap(sockets.last)
        session.debugSocketOpened(socket)
        socket.deliver(textStarted(replyStop: true))
        try await waitUntil("ready") { self.session.state.connection == .ready }
        // Written but not yet echoed: not yet.
        XCTAssertFalse(session.state.canStopReply)
        try await echo(socket, "hello", turn: "t1")
        XCTAssertFalse(session.state.awaitingReply)
        XCTAssertFalse(session.stopTextChatReply(), "nothing to stop")
        XCTAssertTrue(socket.sent(type: "reply.stop").isEmpty)
    }

    func testSilenceWhileAnAnswerIsAwaitedIsADrop() async throws {
        session.textReplySilenceLimit = 0.5
        let first = try await readyChat()
        // Nothing comes for "hello": the connection counts as dropped, and it gets its one reconnect.
        try await waitUntil("dropped") { self.sockets.count == 2 }
        XCTAssertTrue(first.cancelled)
        let second = try XCTUnwrap(sockets.dropFirst().first)
        session.debugSocketOpened(second)
        second.deliver(textStarted())
        try await waitUntil("resent") { second.sent(type: "text.input").count == 1 }
        second.deliver(transcript("rider", "hello", final: true, turn: "t1", delivery: "r1"))
        try await waitUntil("echo") { self.session.state.textOutbox.isEmpty }
        // Echoed, then silence again: no second reconnect, the answer is offered as lost.
        try await waitUntil("lost") { self.session.state.textOutbox.first?.echoed == true }
        XCTAssertTrue(second.cancelled)
        XCTAssertEqual(sockets.count, 2)
        XCTAssertFalse(session.state.awaitingReply)
        XCTAssertEqual(second.sent(type: "text.input").count, 1, "never sent twice")
    }

    func testEventsKeepTheConnectionAndNothingAwaitedNeedsNone() async throws {
        session.textReplySilenceLimit = 0.6
        let socket = try await readyChat()
        socket.deliver(transcript("rider", "hello", final: true, turn: "t1", delivery: "r1"))
        for _ in 0..<4 {
            try await Task.sleep(nanoseconds: 150_000_000)
            socket.deliver(#"{"type":"status","state":"thinking","detail":""}"#)
        }
        XCTAssertFalse(socket.cancelled, "the relay is heard from")
        socket.deliver(transcript("agent", "Hi", final: true, turn: "t2", delivery: "a1"))
        try await waitUntil("answered") { !self.session.state.awaitingReply }
        try await Task.sleep(nanoseconds: 900_000_000)
        XCTAssertFalse(socket.cancelled, "an open chat with nothing awaited stays open")
    }

    func testAnErrorWhileAnAnswerIsPendingLeavesTheNextMessageWithTheRelay() async throws {
        let socket = try await readyChat()
        socket.deliver(transcript("rider", "hello", final: true, turn: "t1", delivery: "r1"))
        try await waitUntil("echo") { self.session.state.textOutbox.isEmpty }
        XCTAssertNil(send("second"))
        socket.deliver(#"{"type":"error","message":"model failed"}"#)
        try await waitUntil("error") { self.session.state.textNotice == "model failed" }
        // The error was the first answer's: "second" is still with the relay, never offered to send twice.
        XCTAssertEqual(session.state.textOutbox.map(\.text), ["second", "hello"])
        XCTAssertEqual(session.state.textOutbox.map(\.status), [.sent, .failed])
        XCTAssertTrue(session.state.awaitingReply, "an answer to \"second\" is still to come")
        socket.deliver(transcript("rider", "second", final: true, turn: "t3", delivery: "r3"))
        try await waitUntil("echo of second") { !self.session.state.textOutbox.contains { $0.text == "second" } }
        XCTAssertEqual(socket.sent(type: "text.input").count, 2)
    }

    func testAnErrorInPlaceOfAnEchoFailsOnlyTheOldestMessage() async throws {
        let socket = try await readyChat()
        XCTAssertNil(send("second"))
        socket.deliver(#"{"type":"error","message":"refused"}"#)
        try await waitUntil("error") { self.session.state.textNotice == "refused" }
        XCTAssertEqual(session.state.textOutbox.map(\.status), [.failed, .sent])
        XCTAssertTrue(session.state.awaitingReply)
        socket.deliver(#"{"type":"error","message":"refused"}"#)
        try await waitUntil("both") { self.session.state.textOutbox.allSatisfy { $0.status == .failed } }
        XCTAssertFalse(session.state.awaitingReply)
    }

    func testSessionEndedNeverResendsWhatItDidNotEcho() async throws {
        let socket = try await readyChat()
        socket.deliver(#"{"type":"session.ended","reason":"guardrail"}"#)
        try await waitUntil("ended") { self.session.debugTextResumeId == nil }
        socket.closeCode = .init(rawValue: 4001)!
        session.debugSocketClosed(socket)
        XCTAssertEqual(sockets.count, 1, "no reconnect into a new conversation by itself")
        XCTAssertEqual(session.state.textOutbox.map(\.status), [.failed], "left for the rider to tap")
        XCTAssertFalse(session.state.awaitingReply)
        // The rider's tap starts a fresh conversation.
        let failed = try XCTUnwrap(session.state.textOutbox.first)
        _ = session.retryTextChatMessage(id: failed.id, url: url, authToken: "tok", allowSelfSignedTls: false)
        let second = try XCTUnwrap(sockets.dropFirst().first)
        session.debugSocketOpened(second)
        XCTAssertFalse(try XCTUnwrap(second.sent(type: "session.start").first).contains("\"resume\""))
    }

    func testAMessageAfterSessionEndedStartsANewConversation() async throws {
        let socket = try await readyChat()
        try await echo(socket, "hello", turn: "t1")
        socket.deliver(#"{"type":"session.ended","reason":"agent"}"#)
        try await waitUntil("ended") { self.session.debugTextResumeId == nil }
        XCTAssertNil(send("one more thing"))
        XCTAssertTrue(socket.cancelled, "not written into the conversation that is closing")
        XCTAssertEqual(socket.sent(type: "text.input").count, 1)
        let second = try XCTUnwrap(sockets.dropFirst().first)
        session.debugSocketOpened(second)
        second.deliver(textStarted(resume: "rsm_new"))
        try await waitUntil("sent") { second.sent(type: "text.input").count == 1 }
        XCTAssertFalse(try XCTUnwrap(second.sent(type: "session.start").first).contains("\"resume\""))
    }

    // MARK: reading aloud

    // The relay's speech and the player are faked: no network, no sound.

    private final class FakeVoice {
        private(set) var requests: [URLRequest] = []
        private(set) var cancels = 0
        private var pending: [(Result<Data, ReadAloudFailure>) -> Void] = []
        func fetch(_ request: URLRequest, _ done: @escaping (Result<Data, ReadAloudFailure>) -> Void) -> () -> Void {
            requests.append(request)
            pending.append(done)
            return { [unowned self] in self.cancels += 1 }
        }
        func answer(_ result: Result<Data, ReadAloudFailure>) { pending.removeFirst()(result) }
    }

    private final class FakePlayer: ReadAloudPlaying {
        private(set) var played: [Data] = []
        private(set) var stops = 0
        var accepts = true
        private var finished: (() -> Void)?
        func play(_ data: Data, finished: @escaping () -> Void) -> Bool {
            guard accepts else { return false }
            played.append(data)
            self.finished = finished
            return true
        }
        func stop() { stops += 1; finished = nil }
        func finish() { let done = finished; finished = nil; done?() }
    }

    private struct VoiceRig {
        let voice = FakeVoice()
        let player = FakePlayer()
        let speech = RecordingSpeech()
    }

    private func voiceRig(_ texts: [String] = ["Read me"]) async throws -> (VoiceRig, [TranscriptItem]) {
        let rig = VoiceRig()
        session.debugUseSpeechOutput(rig.speech)
        session.debugUseReadAloud(fetch: { rig.voice.fetch($0, $1) }, player: rig.player)
        let socket = try await readyChat()
        for (index, text) in texts.enumerated() {
            socket.deliver(transcript("agent", text, final: true, turn: "t\(index + 2)", delivery: "a\(index)"))
        }
        try await waitUntil("shown") { self.session.state.transcript.count == texts.count }
        return (rig, session.state.transcript)
    }

    private let relay = ReadAloudRelay(url: "wss://max.example.com/agent?x=1", authToken: "session-token", allowSelfSignedTls: false)
    private func read(_ item: TranscriptItem) { session.toggleReadAloud(item, relay: relay) }
    private let wav = Data("RIFFwave".utf8)

    func testTheRequestIsBuiltForTheRelay() async throws {
        let (rig, items) = try await voiceRig()
        read(items[0])
        let request = try XCTUnwrap(rig.voice.requests.first)
        XCTAssertEqual(request.url?.absoluteString, "https://max.example.com/auth/speech")
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer session-token")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
        let body = try XCTUnwrap(try JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: String])
        XCTAssertEqual(body, ["text": "Read me", "voiceGender": "female"])
        session.setVoiceGender(.male)
        session.stopReadingAloud()
        read(items[0])
        let second = try XCTUnwrap(rig.voice.requests.last)
        let secondBody = try XCTUnwrap(try JSONSerialization.jsonObject(with: XCTUnwrap(second.httpBody)) as? [String: String])
        XCTAssertEqual(secondBody["voiceGender"], "male")
    }

    func testAChatConnectionIsGivenUpOnInSecondsNotAMinute() {
        XCTAssertNil(send("hello"))
        XCTAssertEqual(requests.last?.timeoutInterval, 15)
        XCTAssertEqual(AgentSession.textChatConnectTimeout, 15)
    }

    func testAReplyIsStillAskedForAfterTheTrustSettingReplacedTheSession() async throws {
        // The relay's own fetch, not a stand-in: what is under test is which URLSession it runs on. Nothing
        // listens on the port, so each request is refused at once.
        let socket = try await readyChat()
        socket.deliver(transcript("agent", "Read me", final: true, turn: "t2", delivery: "a0"))
        try await waitUntil("shown") { self.session.state.transcript.count == 1 }
        let item = session.state.transcript[0]
        let nowhere = ReadAloudRelay(url: "ws://127.0.0.1:9/agent", authToken: "session-token", allowSelfSignedTls: false)
        session.toggleReadAloud(item, relay: nowhere)
        try await waitUntil("refused") { self.session.state.loadingAloudId == nil && self.session.state.textNotice == L("chat.speak.failed") }
        // A message with "trust self-signed" on: the session is invalidated and a new one takes its place.
        XCTAssertNotNil(try? session.sendTextChatMessage("again", url: url, authToken: "session-token", allowSelfSignedTls: true).get())
        XCTAssertNil(session.state.textNotice)
        // On the old session this raised "task created in a session that has been invalidated".
        session.toggleReadAloud(item, relay: nowhere)
        try await waitUntil("refused again") { self.session.state.loadingAloudId == nil && self.session.state.textNotice == L("chat.speak.failed") }
    }

    func testLoadingThenPlayingThenIdle() async throws {
        let (rig, items) = try await voiceRig()
        read(items[0])
        XCTAssertEqual(session.state.loadingAloudId, items[0].id)
        XCTAssertNil(session.state.readingAloudId)
        rig.voice.answer(.success(wav))
        XCTAssertNil(session.state.loadingAloudId)
        XCTAssertEqual(session.state.readingAloudId, items[0].id)
        XCTAssertEqual(rig.player.played, [wav])
        rig.player.finish()
        XCTAssertNil(session.state.readingAloudId)
        XCTAssertNil(session.state.loadingAloudId)
        XCTAssertTrue(rig.speech.given.isEmpty, "the platform voice is never used for it")
    }

    func testASecondTapWhileLoadingCancelsTheFetch() async throws {
        let (rig, items) = try await voiceRig()
        read(items[0])
        read(items[0])
        XCTAssertEqual(rig.voice.cancels, 1)
        XCTAssertNil(session.state.loadingAloudId)
        rig.voice.answer(.success(wav))
        XCTAssertTrue(rig.player.played.isEmpty, "an answer that comes after the cancel is not played")
        XCTAssertNil(session.state.readingAloudId)
    }

    func testASecondTapWhilePlayingStops() async throws {
        let (rig, items) = try await voiceRig()
        read(items[0])
        rig.voice.answer(.success(wav))
        let stops = rig.player.stops
        read(items[0])
        XCTAssertGreaterThan(rig.player.stops, stops)
        XCTAssertNil(session.state.readingAloudId)
        XCTAssertEqual(rig.voice.requests.count, 1)
    }

    func testAnotherMessagesSpeakerStopsTheCurrentOne() async throws {
        let (rig, items) = try await voiceRig(["One", "Two"])
        read(items[0])
        rig.voice.answer(.success(wav))
        read(items[1])
        XCTAssertNil(session.state.readingAloudId)
        XCTAssertEqual(session.state.loadingAloudId, items[1].id)
        XCTAssertGreaterThanOrEqual(rig.player.stops, 1)
        // Switching while loading cancels that fetch.
        read(items[0])
        XCTAssertEqual(rig.voice.cancels, 1)
        XCTAssertEqual(session.state.readingAloudId, items[0].id, "the first one is cached, so it plays at once")
    }

    func testAFailureEndsLoadingWithANoteAndNeverFallsBack() async throws {
        let (rig, items) = try await voiceRig()
        read(items[0])
        rig.voice.answer(.failure(.failed))
        XCTAssertNil(session.state.loadingAloudId)
        XCTAssertNil(session.state.readingAloudId)
        XCTAssertEqual(session.state.textNotice, L("chat.speak.failed"))
        XCTAssertEqual(L("chat.speak.failed", in: .en), "Couldn't play Max's voice")
        XCTAssertEqual(L("chat.speak.failed", in: .zh), "无法播放 Max 的声音")
        read(items[0])
        rig.voice.answer(.failure(.unavailable))
        XCTAssertEqual(session.state.textNotice, L("chat.speak.unavailable"))
        XCTAssertEqual(L("chat.speak.unavailable", in: .en), "Max's voice isn't available on this relay")
        XCTAssertEqual(L("chat.speak.unavailable", in: .zh), "这个中继没有 Max 的声音")
        XCTAssertTrue(rig.speech.given.isEmpty)
        // Audio that does not play is a failure too.
        rig.player.accepts = false
        read(items[0])
        rig.voice.answer(.success(wav))
        XCTAssertNil(session.state.readingAloudId)
        XCTAssertEqual(session.state.textNotice, L("chat.speak.failed"))
        XCTAssertTrue(rig.speech.given.isEmpty)
    }

    func testNothingStartsDuringHandsFreeAndHandsFreeStopsIt() async throws {
        let (rig, items) = try await voiceRig()
        read(items[0])
        rig.voice.answer(.success(wav))
        XCTAssertNotNil(session.state.readingAloudId)
        session.debugBeginHandsFree()
        session.stopReadingAloud()
        XCTAssertNil(session.state.readingAloudId)
        read(items[0])
        XCTAssertEqual(rig.voice.requests.count, 1, "no request while hands-free runs")
        XCTAssertNil(session.state.loadingAloudId)
    }

    func testReplayComesFromTheCache() async throws {
        let (rig, items) = try await voiceRig()
        read(items[0])
        rig.voice.answer(.success(wav))
        rig.player.finish()
        read(items[0])
        XCTAssertEqual(rig.voice.requests.count, 1)
        XCTAssertEqual(rig.player.played, [wav, wav])
        XCTAssertEqual(session.state.readingAloudId, items[0].id)
    }

    func testHealthSaysWhetherTheRelayReadsAloud() {
        XCTAssertTrue(RelayHealthClient.parse(data: Data(#"{"readAloud":true}"#.utf8))?.readAloud == true)
        XCTAssertFalse(RelayHealthClient.parse(data: Data("{}".utf8))?.readAloud ?? true)
        XCTAssertEqual(ReadAloudHTTP.result(data: Data(), response: HTTPURLResponse(url: URL(string: "https://a")!, statusCode: 503, httpVersion: nil, headerFields: nil)), .failure(.unavailable))
        XCTAssertEqual(ReadAloudHTTP.result(data: Data(), response: HTTPURLResponse(url: URL(string: "https://a")!, statusCode: 429, httpVersion: nil, headerFields: nil)), .failure(.failed))
    }

    func testLinksAreTappableAndRepliesStayPlain() {
        let text = linkedMessage("see https://example.com/a and **not bold** or ftp://x.y")
        XCTAssertEqual(text.runs.compactMap(\.link).map(\.absoluteString), ["https://example.com/a"])
        XCTAssertEqual(String(text.characters), "see https://example.com/a and **not bold** or ftp://x.y")
    }
}

/// While the keyboard is up over the chat the card keeps its room, so the field being typed in never disappears.
final class TextChatLayoutTests: XCTestCase {
    func testTheChatCardSurvivesTheKeyboardOnASmallScreen() {
        let size = CGSize(width: 335, height: 330)
        let closed = hudDeterministicAllocation(layout: .portrait, available: size, inputs: HudLayoutInputs(captionsRequested: true, handsFreeActive: false))
        XCTAssertFalse(closed.captionsVisible, "without the keyboard a card this short yields, as before")
        let typing = hudDeterministicAllocation(layout: .portrait, available: size, inputs: HudLayoutInputs(captionsRequested: true, handsFreeActive: false, typing: true))
        XCTAssertTrue(typing.captionsVisible)
        XCTAssertEqual(typing.helmetDiameter, HudMetrics.helmetMinDiameter)
        let off = hudDeterministicAllocation(layout: .portrait, available: size, inputs: HudLayoutInputs(captionsRequested: false, handsFreeActive: false, typing: true))
        XCTAssertFalse(off.captionsVisible, "typing never opens a chat that is closed")
    }
}
