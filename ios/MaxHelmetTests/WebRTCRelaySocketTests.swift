import WebRTC
import XCTest
@testable import MaxHelmet

/// The WebRTC transport: its pure parts always, and a whole session against a
/// real relay when one is named (scripts/ios-webrtc-relay.sh runs these):
///
/// - `MAX_WEBRTC_RELAY`: a relay with WEBRTC=on whose voice backend answers
///   each turn with audio, as a `ws://` URL, for example `ws://127.0.0.1:18790/agent`.
/// - `MAX_WEBSOCKET_ONLY_RELAY`: a relay with WEBRTC off, for the fallback.
/// - `MAX_RELAY_TOKEN`: the relays' RELAY_AUTH_TOKEN.
///
/// xcodebuild passes them through as `TEST_RUNNER_MAX_WEBRTC_RELAY` and so on.
final class WebRTCRelaySocketTests: XCTestCase {

    func testSignallingAddressFollowsTheRelayURL() {
        XCTAssertEqual(
            WebRTCRelaySocket.signallingURL(for: URL(string: "wss://relay.example.com/agent")!)?.absoluteString,
            "https://relay.example.com/agent/webrtc"
        )
        XCTAssertEqual(
            WebRTCRelaySocket.signallingURL(for: URL(string: "ws://127.0.0.1:8787/agent/?x=1")!)?.absoluteString,
            "http://127.0.0.1:8787/agent/webrtc"
        )
        XCTAssertEqual(
            WebRTCRelaySocket.signallingURL(for: URL(string: "wss://relay.example.com")!)?.absoluteString,
            "https://relay.example.com/agent/webrtc"
        )
        XCTAssertNil(WebRTCRelaySocket.signallingURL(for: URL(string: "ftp://relay.example.com/agent")!))
    }

    func testReadsTheRelaysCloseMessage() {
        let close = WebRTCRelaySocket.relayClose(in: #"{"type":"transport.close","code":4001,"reason":"agent"}"#)
        XCTAssertEqual(close?.code, 4001)
        XCTAssertEqual(close?.reason, "agent")
        XCTAssertEqual(WebRTCRelaySocket.relayClose(in: #"{"type":"transport.close"}"#)?.code, 1000)
        XCTAssertNil(WebRTCRelaySocket.relayClose(in: #"{"type":"transcript","text":"transport.close"}"#))
    }

    // MARK: against a relay

    /// A phone's stats as WebRTC gives them: NSNumbers, and a candidate pair that has nothing to do with the voice.
    private func stats(_ inbound: [String: Double]) -> [String: [String: Any]] {
        var values: [String: Any] = ["type": "inbound-rtp", "kind": "audio"]
        for (name, value) in inbound { values[name] = NSNumber(value: value) }
        return [
            "IT01A": values,
            "CP1": ["type": "candidate-pair", "state": "succeeded", "nominated": NSNumber(value: true), "currentRoundTripTime": NSNumber(value: 0.04)]
        ]
    }

    private let first: [String: Double] = [
        "packetsReceived": 490, "packetsLost": 10, "concealedSamples": 9_600, "silentConcealedSamples": 4_800,
        "totalSamplesReceived": 484_800, "jitter": 0.0123
    ]

    func testAQualityReportMeasuresWhatChangedSinceTheLastOne() {
        let (totals, report) = QualityReport.measure(stats(first), since: ReceivedTotals())
        // 4,800 audible samples made up, out of 480,000 that were not silence filled in.
        XCTAssertEqual(report, ["lossPercent": 2, "concealedPercent": 1, "jitterMs": 12.3])
        let next = first.merging(["packetsReceived": 990, "totalSamplesReceived": 964_800, "jitter": 0.004]) { $1 }
        XCTAssertEqual(QualityReport.measure(stats(next), since: totals).1, ["lossPercent": 0, "concealedPercent": 0, "jitterMs": 4])
    }

    func testAQualityReportDoesNotCountTheSilenceFilledInBetweenReplies() {
        let (totals, _) = QualityReport.measure(stats(first), since: ReceivedTotals())
        // A short reply, then 9.6 s with nothing sent: WebRTC fills it with silence, and makes up 960 audible samples.
        let filled: Double = 460_800
        var quiet = first
        quiet["packetsReceived"] = 500
        quiet["concealedSamples"] = 9_600 + filled + 960
        quiet["silentConcealedSamples"] = 4_800 + filled
        quiet["totalSamplesReceived"] = 484_800 + 480_000
        XCTAssertEqual(QualityReport.measure(stats(quiet), since: totals).1?["concealedPercent"], 5)
    }

    func testAQualityReportSaysNothingWhileNoVoiceArrives() {
        let (totals, _) = QualityReport.measure(stats(first), since: ReceivedTotals())
        XCTAssertNil(QualityReport.measure(stats(first.merging(["concealedSamples": 999_999, "jitter": 0.5]) { $1 }), since: totals).1)
        XCTAssertEqual(QualityReport.measure(stats(first.merging(["packetsReceived": 500, "packetsLost": 8]) { $1 }), since: totals).1?["lossPercent"], 0)
        XCTAssertNil(QualityReport.measure([:], since: ReceivedTotals()).1)
    }

    /// The WebRTC relay's count of quality reports from iPhones, from its /metrics.
    private func iosQualityReports(_ relay: String, token: String) throws -> Int {
        let base = relay.replacingOccurrences(of: "ws://", with: "http://").replacingOccurrences(of: "wss://", with: "https://")
        var request = URLRequest(url: URL(string: String(base.dropLast("/agent".count)) + "/metrics")!)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let done = DispatchSemaphore(value: 0)
        var text = ""
        URLSession(configuration: .ephemeral).dataTask(with: request) { data, _, _ in
            text = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            done.signal()
        }.resume()
        _ = done.wait(timeout: .now() + 5)
        let pattern = try NSRegularExpression(pattern: #"^max_webrtc_client_quality_reports_total\{platform="ios"\} (\d+)$"#, options: .anchorsMatchLines)
        guard let match = pattern.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              let range = Range(match.range(at: 1), in: text) else { return 0 }
        return Int(text[range]) ?? 0
    }

    /// Every 10 seconds the phone tells the relay how the agent's voice reached it, and the relay counts it.
    func testQualityReportsReachTheRelay() throws {
        guard let relay = environment("MAX_WEBRTC_RELAY"), let token = environment("MAX_METRICS_TOKEN") else {
            throw XCTSkip("Set MAX_WEBRTC_RELAY and MAX_METRICS_TOKEN to run this.")
        }
        let before = try iosQualityReports(relay, token: token)
        let socket = WebRTCRelaySocket(request: request(relay), urlSession: URLSession(configuration: .ephemeral))
        var opened = false
        let openLock = NSLock()
        socket.onOpen = { openLock.lock(); opened = true; openLock.unlock() }
        let reader = Reader()
        reader.start(on: socket)
        socket.resume()
        waitFor("the events channel to open") { openLock.lock(); defer { openLock.unlock() }; return opened }
        socket.send(.string(#"{"type":"session.start","sampleRate":16000,"channels":1}"#)) { _ in }
        waitFor("session.started") { reader.saw("session.started") }
        socket.send(.string(#"{"type":"text.input","text":"hello"}"#)) { _ in }
        waitFor("the agent's voice", timeout: 15) { reader.loud > 24_000 }
        // The first report goes 10 seconds after the channel opened. Asked twice a second, under the relay's rate limit.
        let end = Date().addingTimeInterval(15)
        while try iosQualityReports(relay, token: token) <= before {
            if Date() > end { return XCTFail("timed out waiting for a quality report") }
            RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        }
        // A report is the relay's business: the session never hears of one.
        XCTAssertFalse(reader.saw("error"))
        socket.cancel(with: .normalClosure, reason: nil)
        waitFor("the socket to close") { reader.failed }
    }

    private func environment(_ name: String) -> String? {
        let value = ProcessInfo.processInfo.environment[name]?.trimmingCharacters(in: .whitespaces)
        return value?.isEmpty == false ? value : nil
    }

    private func request(_ url: String) -> URLRequest {
        var request = URLRequest(url: URL(string: url)!)
        if let token = environment("MAX_RELAY_TOKEN") {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        return request
    }

    /// Collects what the socket delivers, the way the session's receive loop reads it.
    private final class Reader: @unchecked Sendable {
        private let lock = NSLock()
        private var texts: [String] = []
        private var audioBytes = 0
        private var loudBytes = 0
        private(set) var failed = false

        func start(on socket: WebRTCRelaySocket) {
            socket.receive { [weak self] result in
                guard let self else { return }
                switch result {
                case .success(.string(let text)):
                    self.lock.lock(); self.texts.append(text); self.lock.unlock()
                    self.start(on: socket)
                case .success(.data(let data)):
                    let loud = data.withUnsafeBytes { raw in
                        raw.bindMemory(to: Int16.self).contains { abs(Int32($0)) > 200 }
                    }
                    self.lock.lock()
                    self.audioBytes += data.count
                    if loud { self.loudBytes += data.count }
                    self.lock.unlock()
                    self.start(on: socket)
                case .success:
                    self.start(on: socket)
                case .failure:
                    self.lock.lock(); self.failed = true; self.lock.unlock()
                }
            }
        }

        func heard(_ words: String) -> Bool {
            lock.lock(); defer { lock.unlock() }
            return texts.contains { $0.contains(words) }
        }

        func saw(_ type: String) -> Bool {
            lock.lock(); defer { lock.unlock() }
            return texts.contains { $0.contains("\"type\":\"\(type)\"") }
        }

        var loud: Int {
            lock.lock(); defer { lock.unlock() }
            return loudBytes
        }
    }

    private func waitFor(_ what: String, timeout: TimeInterval = 10, _ check: () -> Bool) {
        let end = Date().addingTimeInterval(timeout)
        while !check() {
            if Date() > end { return XCTFail("timed out waiting for \(what)") }
            RunLoop.current.run(until: Date().addingTimeInterval(0.05))
        }
    }

    /// 20 ms of a 440 Hz tone, PCM16 mono at 16 kHz: one microphone frame as the session sends it.
    private func micFrame(_ index: Int) -> Data {
        var samples = [Int16](repeating: 0, count: 320)
        for sample in 0..<320 {
            let t = Double(index * 320 + sample) / 16_000
            samples[sample] = Int16(6_000 * sin(2 * .pi * 440 * t))
        }
        return samples.withUnsafeBytes { Data($0) }
    }

    func testASessionOverWebRTC() throws {
        guard let relay = environment("MAX_WEBRTC_RELAY") else {
            throw XCTSkip("Set MAX_WEBRTC_RELAY to a relay with WEBRTC=on to run this.")
        }
        let socket = WebRTCRelaySocket(request: request(relay), urlSession: URLSession(configuration: .ephemeral))
        var opened = false
        let openLock = NSLock()
        socket.onOpen = { openLock.lock(); opened = true; openLock.unlock() }
        let reader = Reader()
        reader.start(on: socket)
        socket.resume()
        waitFor("the events channel to open") { openLock.lock(); defer { openLock.unlock() }; return opened }
        XCTAssertFalse(socket.unavailable)

        socket.send(.string(#"{"type":"session.start","sampleRate":16000,"channels":1}"#)) { _ in }
        waitFor("session.started") { reader.saw("session.started") }

        // The microphone: frames sent as binary messages go out on the track, and the relay hears them.
        socket.send(.string(#"{"type":"audio.start"}"#)) { _ in }
        for index in 0..<150 {
            socket.send(.data(micFrame(index))) { _ in }
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
        }
        waitFor("the backend to hear the microphone") { reader.heard("microphone heard") }
        socket.send(.string(#"{"type":"audio.stop"}"#)) { _ in }

        // The agent's voice comes back as PCM, through WebRTC's jitter buffer. Each reply is a second of tone.
        socket.send(.string(#"{"type":"text.input","text":"hello"}"#)) { _ in }
        waitFor("the agent's voice", timeout: 15) { reader.loud > 24_000 }
        XCTAssertTrue(socket.agentSpeaking)

        // Cut short a moment in: the rest of that second never arrives, and the next reply is heard in full.
        waitFor("the first reply to end", timeout: 5) { !socket.agentSpeaking }
        let beforeSecond = reader.loud
        socket.send(.string(#"{"type":"text.input","text":"again"}"#)) { _ in }
        waitFor("the second reply's voice", timeout: 15) { reader.loud > beforeSecond + 4_800 }
        socket.clearSpeech()
        let atCut = reader.loud
        RunLoop.current.run(until: Date().addingTimeInterval(1.2))
        XCTAssertLessThan(reader.loud - atCut, 9_600, "more than 200 ms of the cut reply played on")
        XCTAssertFalse(socket.agentSpeaking)
        let beforeThird = reader.loud
        socket.send(.string(#"{"type":"text.input","text":"once more"}"#)) { _ in }
        waitFor("the next reply after a cut", timeout: 15) { reader.loud > beforeThird + 38_400 }

        socket.cancel(with: .normalClosure, reason: nil)
        waitFor("the socket to close") { reader.failed }
        XCTAssertEqual(socket.closeCode, .normalClosure)
    }

    /// The audio device's clock thread is stopped and waited for on every close: connecting and closing again and
    /// again leaves nothing running and nothing freed under it.
    func testSessionsOneAfterAnother() throws {
        guard let relay = environment("MAX_WEBRTC_RELAY") else {
            throw XCTSkip("Set MAX_WEBRTC_RELAY to a relay with WEBRTC=on to run this.")
        }
        for _ in 0..<5 {
            let socket = WebRTCRelaySocket(request: request(relay), urlSession: URLSession(configuration: .ephemeral))
            let opened = DispatchSemaphore(value: 0)
            socket.onOpen = { opened.signal() }
            let reader = Reader()
            reader.start(on: socket)
            socket.resume()
            waitFor("the events channel to open") { opened.wait(timeout: .now()) == .success }
            socket.send(.string(#"{"type":"session.start","sampleRate":16000,"channels":1}"#)) { _ in }
            waitFor("session.started") { reader.saw("session.started") }
            // Closed while the agent is speaking, with the clock thread inside WebRTC's callbacks.
            socket.send(.string(#"{"type":"text.input","text":"hello"}"#)) { _ in }
            waitFor("the agent's voice", timeout: 15) { reader.loud > 0 }
            socket.cancel(with: .normalClosure, reason: nil)
            waitFor("the socket to close") { reader.failed }
            XCTAssertEqual(socket.closeCode, .normalClosure)
        }
    }

    func testARelayWithoutWebRTCMakesTheSocketUnavailable() throws {
        guard let relay = environment("MAX_WEBSOCKET_ONLY_RELAY") else {
            throw XCTSkip("Set MAX_WEBSOCKET_ONLY_RELAY to a relay with WEBRTC off to run this.")
        }
        let socket = WebRTCRelaySocket(request: request(relay), urlSession: URLSession(configuration: .ephemeral))
        let reader = Reader()
        reader.start(on: socket)
        socket.resume()
        waitFor("the socket to give up") { reader.failed }
        XCTAssertTrue(socket.unavailable)
        XCTAssertEqual(socket.closeCode.rawValue, WebRTCRelaySocket.unavailableCode)
        // The relay said it has WebRTC off: a session does not ask it again until the next start.
        XCTAssertTrue(socket.relayHasItOff)
    }

    func testARefusedTokenIsAnswerNotAFallback() throws {
        guard let relay = environment("MAX_WEBRTC_RELAY"), environment("MAX_RELAY_TOKEN") != nil else {
            throw XCTSkip("Set MAX_WEBRTC_RELAY and MAX_RELAY_TOKEN to run this.")
        }
        var refused = URLRequest(url: URL(string: relay)!)
        refused.setValue("Bearer not-the-token", forHTTPHeaderField: "Authorization")
        let socket = WebRTCRelaySocket(request: refused, urlSession: URLSession(configuration: .ephemeral))
        let reader = Reader()
        reader.start(on: socket)
        socket.resume()
        waitFor("the refusal") { reader.failed }
        XCTAssertFalse(socket.unavailable)
        // As a refused upgrade: no close code, and the answer to read the status from.
        XCTAssertEqual(socket.closeCode, .invalid)
        XCTAssertEqual((socket.response as? HTTPURLResponse)?.statusCode, 401)
    }

    // MARK: cutting the agent short, without a relay

    /// WebRTC's buffers can hold more of a cut reply than a second of wall time lets the device drop, when playout
    /// runs late on a busy phone. A second of the voice is dropped however late it comes.
    func testACutReplyIsDroppedForASecondOfVoiceEvenWhenPlayoutRunsLate() {
        let webrtc = AlwaysSpeaking()
        let delivered = Delivered()
        let device = RelayAudioDevice { delivered.add($0) }
        withExtendedLifetime(webrtc) {
            XCTAssertTrue(device.initialize(with: webrtc))
            device.dropPlayout()
            // The phone was busy for longer than a second, and the cut reply still waits in WebRTC's buffers.
            Thread.sleep(forTimeInterval: 1.1)
            for _ in 0..<(RelayAudioDevice.maxStaleTicks - 1) { device.playoutTickForTesting() }
            XCTAssertEqual(delivered.bytes, 0, "the cut reply played on")
            // A second of it is the most that is dropped: what comes after is the next reply.
            for _ in 0..<20 { device.playoutTickForTesting() }
            XCTAssertGreaterThan(delivered.bytes, 0)
        }
    }

    func testACutReplyStopsBeingDroppedOnceTheVoiceGoesQuiet() {
        let webrtc = AlwaysSpeaking()
        let delivered = Delivered()
        let device = RelayAudioDevice { delivered.add($0) }
        withExtendedLifetime(webrtc) {
            XCTAssertTrue(device.initialize(with: webrtc))
            device.dropPlayout()
            for _ in 0..<10 { device.playoutTickForTesting() }
            XCTAssertEqual(delivered.bytes, 0, "the cut reply played on")
            // 50 ms of quiet: the cut reply is over, and the next one is heard.
            webrtc.level = 0
            for _ in 0..<5 { device.playoutTickForTesting() }
            webrtc.level = 3_000
            for _ in 0..<20 { device.playoutTickForTesting() }
            XCTAssertGreaterThan(delivered.bytes, 0)
        }
    }

    /// What the device hands over to the session.
    private final class Delivered: @unchecked Sendable {
        private let lock = NSLock()
        private var count = 0
        func add(_ pcm: Data) { lock.lock(); count += pcm.count; lock.unlock() }
        var bytes: Int { lock.lock(); defer { lock.unlock() }; return count }
    }

    /// WebRTC's side of the audio device: its jitter buffer always has the agent's voice, at `level`.
    private final class AlwaysSpeaking: NSObject, RTCAudioDeviceDelegate, @unchecked Sendable {
        var level: Int16 = 3_000

        var deliverRecordedData: RTCAudioDeviceDeliverRecordedDataBlock { { _, _, _, _, _, _, _ in noErr } }
        var preferredInputSampleRate: Double { RelayAudioDevice.inputRate }
        var preferredInputIOBufferDuration: TimeInterval { RelayAudioDevice.tick }
        var preferredOutputSampleRate: Double { RelayAudioDevice.outputRate }
        var preferredOutputIOBufferDuration: TimeInterval { RelayAudioDevice.tick }
        var getPlayoutData: RTCAudioDeviceGetPlayoutDataBlock {
            let level = self.level
            return { _, _, _, frames, list in
                for buffer in UnsafeMutableAudioBufferListPointer(list) {
                    guard let samples = buffer.mData?.assumingMemoryBound(to: Int16.self) else { continue }
                    for index in 0..<Int(frames) { samples[index] = index % 2 == 0 ? level : -level }
                }
                return noErr
            }
        }

        func notifyAudioInputParametersChange() {}
        func notifyAudioOutputParametersChange() {}
        func notifyAudioInputInterrupted() {}
        func notifyAudioOutputInterrupted() {}
        func dispatchAsync(_ block: @escaping () -> Void) { DispatchQueue.main.async(execute: block) }
        func dispatchSync(_ block: () -> Void) { block() }
    }
}
