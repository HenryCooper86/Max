import AVFoundation
import Foundation
import WebRTC

/// The relay over WebRTC (docs/webrtc.md), behind the same `RelaySocket` the
/// session already drives, so that sessions, reconnects, tools and tokens work
/// unchanged.
///
/// - JSON events travel on a data channel named "events".
/// - The microphone frames the session sends as binary messages (PCM16 at
///   16 kHz) go out on the audio track instead, as Opus.
/// - The agent's voice arrives on the relay's track. WebRTC's jitter buffer
///   and loss concealment have it, and it comes back to the session as binary
///   messages (PCM16 at 24 kHz), exactly as the WebSocket delivers it.
///
/// WebRTC never touches the audio hardware here. `RelayAudioDevice` is its
/// audio device, fed and drained by this socket, so the app's own engine keeps
/// echo cancellation, volume, the limiter and the siren as they are.
///
/// When WebRTC cannot be used (the relay has it off or is full, or the network
/// lets no UDP through), the socket closes with `unavailableCode` before it
/// opens, and the session connects over the WebSocket instead.
final class WebRTCRelaySocket: NSObject, RelaySocket {

    /// Close code for "WebRTC could not be used here": never sent by a relay.
    /// The same as the web SDK's WEBRTC_UNAVAILABLE_CODE.
    static let unavailableCode = 4990
    /// The close reason when the relay answered that it has WebRTC off, which does not change while a session runs.
    static let offReason = "webrtc refused (404)"
    /// After WebRTC could not be used, how long a session keeps to the WebSocket before a reconnect tries WebRTC
    /// again, as the web SDK does: a network that blocks UDP costs a reconnect the connect timeout at most once a minute.
    static let retryAfter: TimeInterval = 60

    /// How long the connection may take to open before the WebSocket is used instead.
    static let connectTimeout: TimeInterval = 8
    /// Candidates are sent with the offer; gathering is not waited for longer than this.
    static let gatherTimeout: TimeInterval = 1.5
    /// A network change shows as "disconnected" and often recovers. After this long it is a lost connection.
    static let disconnectGrace: TimeInterval = 5
    /// After the relay says goodbye, the agent's last words still play for this long.
    static let closeLinger: TimeInterval = 0.4
    /// How often the relay is told how the agent's voice reaches the phone.
    static let qualityInterval: TimeInterval = 10

    /// The signalling endpoint for a relay URL: `wss://host/agent` → `https://host/agent/webrtc`.
    static func signallingURL(for socketURL: URL) -> URL? {
        guard var components = URLComponents(url: socketURL, resolvingAgainstBaseURL: false),
              let scheme = components.scheme?.lowercased() else { return nil }
        switch scheme {
        case "wss", "https": components.scheme = "https"
        case "ws", "http": components.scheme = "http"
        default: return nil
        }
        var path = components.path
        while path.hasSuffix("/") { path.removeLast() }
        if path.isEmpty { path = "/agent" }
        components.path = path + "/webrtc"
        components.query = nil
        components.fragment = nil
        return components.url
    }

    /// The close code and reason in a relay's `transport.close` message, or nil when it is not one.
    static func relayClose(in text: String) -> (code: Int, reason: String)? {
        guard text.count < 256, text.contains("\"transport.close\""),
              let object = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
              object["type"] as? String == "transport.close" else { return nil }
        return ((object["code"] as? Int) ?? 1000, (object["reason"] as? String) ?? "")
    }

    // MARK: RelaySocket

    private(set) var closeCode: URLSessionWebSocketTask.CloseCode = .invalid
    /// The signalling request's answer when the relay refused it (401, 403), as an upgrade's would be.
    private(set) var response: URLResponse?
    /// Why it closed, for the log.
    private(set) var closeReason = ""
    /// It closed before opening because WebRTC cannot be used: the session falls back to the WebSocket.
    var unavailable: Bool { closeCode.rawValue == Self.unavailableCode }
    /// It was unavailable because the relay has WebRTC off.
    var relayHasItOff: Bool { unavailable && closeReason == Self.offReason }

    /// Called once, off the main thread, when the events channel opens: the session can start.
    var onOpen: (() -> Void)?

    private enum State { case idle, connecting, open, closing, closed }

    private let request: URLRequest
    private let signallingURL: URL?
    private let urlSession: URLSession
    private let iceServers: [RTCIceServer]
    private let queue = DispatchQueue(label: "webrtc-relay-socket")
    private let lock = NSLock()

    private var state = State.idle
    private var inbox: [URLSessionWebSocketTask.Message] = []
    private var waiting: ((Result<URLSessionWebSocketTask.Message, Error>) -> Void)?
    private var factory: RTCPeerConnectionFactory?
    private var peer: RTCPeerConnection?
    private var channel: RTCDataChannel?
    /// Made with the socket, not when it connects: the session's microphone
    /// frames and cuts arrive on other threads, and always find the same device.
    private var audioDevice: RelayAudioDevice!
    private var connectTimer: DispatchWorkItem?
    private var graceTimer: DispatchWorkItem?
    private var qualityTimer: DispatchSourceTimer?
    /// What the last quality report was measured against. On the queue.
    private var received = ReceivedTotals()
    private var gatherDone: (() -> Void)?
    private var signalling: URLSessionDataTask?

    /// `request` is the WebSocket upgrade the session would have made: its URL
    /// names the relay, and its Authorization header carries the credential.
    /// `urlSession` is the session's own, so a self-signed relay it trusts is
    /// trusted here too.
    init(request: URLRequest, urlSession: URLSession, iceServers: [RTCIceServer] = []) {
        self.request = request
        self.signallingURL = request.url.flatMap(Self.signallingURL(for:))
        self.urlSession = urlSession
        self.iceServers = iceServers
        super.init()
        audioDevice = RelayAudioDevice { [weak self] pcm in self?.deliver(.data(pcm)) }
    }

    /// The agent's voice is coming in, or was a moment ago: the session's player
    /// holds little of it, because WebRTC hands it over as it plays.
    var agentSpeaking: Bool { audioDevice.agentSpeaking }

    func resume() {
        queue.async { self.start() }
    }

    func send(_ message: URLSessionWebSocketTask.Message, completionHandler: @escaping @Sendable (Error?) -> Void) {
        switch message {
        case .data(let pcm):
            // Microphone audio goes out on the track.
            audioDevice.record(pcm)
            completionHandler(nil)
        case .string(let text):
            queue.async {
                guard self.state == .open, let channel = self.channel, channel.readyState == .open else {
                    completionHandler(Self.notOpen)
                    return
                }
                let sent = channel.sendData(RTCDataBuffer(data: Data(text.utf8), isBinary: false))
                completionHandler(sent ? nil : Self.notOpen)
            }
        @unknown default:
            completionHandler(Self.notOpen)
        }
    }

    func receive(completionHandler: @escaping @Sendable (Result<URLSessionWebSocketTask.Message, Error>) -> Void) {
        lock.lock()
        if !inbox.isEmpty {
            let message = inbox.removeFirst()
            lock.unlock()
            completionHandler(.success(message))
            return
        }
        let finished = state == .closed
        if !finished { waiting = completionHandler }
        lock.unlock()
        if finished { completionHandler(.failure(Self.closed)) }
    }

    func cancel(with closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        queue.async {
            guard self.state != .closed else { return }
            if self.state == .open, let channel = self.channel, channel.readyState == .open {
                // Leaving on purpose: without this the relay sees a lost connection.
                _ = channel.sendData(RTCDataBuffer(data: Data(#"{"type":"transport.close"}"#.utf8), isBinary: false))
            }
            let reasonText = reason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            // A moment for the goodbye to leave; the agent is silenced at once.
            self.audioDevice.stopDelivering()
            self.finish(code: closeCode.rawValue, reason: reasonText, after: self.state == .open ? 0.1 : 0)
        }
    }

    func sendPing(pongReceiveHandler: @escaping @Sendable (Error?) -> Void) {
        // The data channel and ICE keep the connection alive and report its loss themselves.
        queue.async { pongReceiveHandler(self.state == .open ? nil : Self.notOpen) }
    }

    /// The user silenced the agent: the relay drops the speech it has not sent,
    /// and what is already decoded here is not delivered.
    func clearSpeech() {
        audioDevice.dropPlayout()
        send(.string(#"{"type":"transport.clear"}"#)) { _ in }
    }

    // MARK: connecting

    private static let notOpen = NSError(domain: "WebRTCRelaySocket", code: 1, userInfo: [NSLocalizedDescriptionKey: "not open"])
    private static let closed = NSError(domain: "WebRTCRelaySocket", code: 2, userInfo: [NSLocalizedDescriptionKey: "closed"])

    private func start() {
        guard state == .idle else { return }
        lock.lock()
        state = .connecting
        lock.unlock()
        let timer = DispatchWorkItem { [weak self] in
            self?.finish(code: Self.unavailableCode, reason: "webrtc connect timeout")
        }
        connectTimer = timer
        queue.asyncAfter(deadline: .now() + Self.connectTimeout, execute: timer)
        guard signallingURL != nil else {
            finish(code: Self.unavailableCode, reason: "no signalling address for this relay")
            return
        }

        RTCInitializeSSL()
        let device: RelayAudioDevice = audioDevice
        let factory = RTCPeerConnectionFactory(encoderFactory: nil, decoderFactory: nil, audioDevice: device)
        self.factory = factory

        let configuration = RTCConfiguration()
        configuration.sdpSemantics = .unifiedPlan
        configuration.bundlePolicy = .maxBundle
        configuration.rtcpMuxPolicy = .require
        configuration.continualGatheringPolicy = .gatherOnce
        configuration.iceServers = iceServers
        let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        guard let peer = factory.peerConnection(with: configuration, constraints: constraints, delegate: self) else {
            finish(code: Self.unavailableCode, reason: "webrtc setup failed")
            return
        }
        self.peer = peer

        // The app's engine already cancels echo and the relay's speech
        // recogniser wants the voice as it is: WebRTC's own processing stays off.
        let sourceConstraints = RTCMediaConstraints(
            mandatoryConstraints: [
                "googEchoCancellation": "false",
                "googAutoGainControl": "false",
                "googNoiseSuppression": "false",
                "googHighpassFilter": "false"
            ],
            optionalConstraints: nil
        )
        let source = factory.audioSource(with: sourceConstraints)
        let track = factory.audioTrack(with: source, trackId: "microphone")
        let transceiverInit = RTCRtpTransceiverInit()
        transceiverInit.direction = .sendRecv
        peer.addTransceiver(with: track, init: transceiverInit)

        let channelConfiguration = RTCDataChannelConfiguration()
        channelConfiguration.isOrdered = true
        guard let channel = peer.dataChannel(forLabel: "events", configuration: channelConfiguration) else {
            finish(code: Self.unavailableCode, reason: "webrtc setup failed")
            return
        }
        channel.delegate = self
        self.channel = channel

        peer.offer(for: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)) { [weak self] offer, error in
            guard let self else { return }
            self.queue.async {
                guard self.state == .connecting, let offer, error == nil else {
                    self.finish(code: Self.unavailableCode, reason: "webrtc setup failed")
                    return
                }
                peer.setLocalDescription(offer) { [weak self] error in
                    guard let self else { return }
                    self.queue.async {
                        guard self.state == .connecting, error == nil else {
                            self.finish(code: Self.unavailableCode, reason: "webrtc setup failed")
                            return
                        }
                        self.whenGathered { self.signal() }
                    }
                }
            }
        }
    }

    /// Runs `then` once the candidates are gathered, or after `gatherTimeout`.
    private func whenGathered(_ then: @escaping () -> Void) {
        var ran = false
        let once = { [weak self] in
            guard !ran else { return }
            ran = true
            // Whichever comes first, the wait is over: nothing holds on to `then`, nor to this socket through it.
            self?.gatherDone = nil
            then()
        }
        if peer?.iceGatheringState == .complete { return once() }
        gatherDone = once
        queue.asyncAfter(deadline: .now() + Self.gatherTimeout) { once() }
    }

    /// Sends the offer to the relay and applies its answer.
    private func signal() {
        guard state == .connecting, let url = signallingURL, let sdp = peer?.localDescription?.sdp else { return }
        var post = URLRequest(url: url)
        post.httpMethod = "POST"
        post.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let authorization = request.value(forHTTPHeaderField: "Authorization") {
            post.setValue(authorization, forHTTPHeaderField: "Authorization")
        }
        post.timeoutInterval = Self.connectTimeout
        post.httpBody = try? JSONSerialization.data(withJSONObject: ["sdp": sdp])
        let task = urlSession.dataTask(with: post) { [weak self] data, response, error in
            guard let self else { return }
            self.queue.async { self.answered(data: data, response: response, error: error) }
        }
        signalling = task
        task.resume()
    }

    private func answered(data: Data?, response: URLResponse?, error: Error?) {
        guard state == .connecting else { return }
        guard error == nil, let http = response as? HTTPURLResponse else {
            finish(code: Self.unavailableCode, reason: "webrtc signalling failed")
            return
        }
        switch http.statusCode {
        case 401:
            // Refused as an upgrade would be, with no close code: the session asks for a sign-in, exactly as it does
            // when the WebSocket is refused.
            self.response = http
            finish(code: URLSessionWebSocketTask.CloseCode.invalid.rawValue, reason: "unauthorized")
            return
        case 403:
            // The relay itself refuses only browser origins with 403, and the app sends none: this is a proxy or a
            // firewall in front of the WebRTC address. The WebSocket may well get through, and says so if not.
            finish(code: Self.unavailableCode, reason: "webrtc forbidden (403)")
            return
        case 429:
            finish(code: 1013, reason: "too many connection attempts")
            return
        default:
            break
        }
        guard (200..<300).contains(http.statusCode),
              let data,
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let answer = object["sdp"] as? String else {
            // 404: the relay has WebRTC off. 503: it has no room. Either way the WebSocket still works.
            finish(code: Self.unavailableCode, reason: "webrtc refused (\(http.statusCode))")
            return
        }
        peer?.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: answer)) { [weak self] error in
            guard let self, error != nil else { return }
            self.queue.async { self.finish(code: Self.unavailableCode, reason: "webrtc answer not accepted") }
        }
    }

    // MARK: delivering and closing

    /// A message for the session's receive loop.
    private func deliver(_ message: URLSessionWebSocketTask.Message) {
        lock.lock()
        guard state == .open || state == .closing else {
            lock.unlock()
            return
        }
        if let handler = waiting {
            waiting = nil
            lock.unlock()
            handler(.success(message))
            return
        }
        // A session that stopped reading has a bounded backlog: old audio is the first to go.
        if inbox.count >= 500, let index = inbox.firstIndex(where: { if case .data = $0 { return true } else { return false } }) {
            inbox.remove(at: index)
        }
        inbox.append(message)
        lock.unlock()
    }

    private func opened() {
        guard state == .connecting else { return }
        lock.lock()
        state = .open
        lock.unlock()
        connectTimer?.cancel()
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + Self.qualityInterval, repeating: Self.qualityInterval)
        timer.setEventHandler { [weak self] in self?.reportQuality() }
        timer.resume()
        qualityTimer = timer
        onOpen?()
    }

    /// Tells the relay how the agent's voice reached the phone since the last report (docs/webrtc.md). On the queue.
    private func reportQuality() {
        guard state == .open, let peer else { return }
        peer.statistics { [weak self] report in
            let stats = report.statistics.mapValues { stat -> [String: Any] in
                var values: [String: Any] = stat.values
                values["type"] = stat.type
                return values
            }
            self?.queue.async {
                guard let self, self.state == .open, let channel = self.channel else { return }
                let (totals, measured) = QualityReport.measure(stats, since: self.received)
                self.received = totals
                guard var event: [String: Any] = measured else { return }
                event["type"] = "transport.quality"
                event["platform"] = "ios"
                guard let data = try? JSONSerialization.data(withJSONObject: event, options: [.sortedKeys]) else { return }
                _ = channel.sendData(RTCDataBuffer(data: data, isBinary: false))
            }
        }
    }

    /// Ends the socket once: after `delay` the connection closes and the session hears of it.
    private func finish(code: Int, reason: String, after delay: TimeInterval = 0) {
        guard state != .closed, state != .closing || delay == 0 else { return }
        connectTimer?.cancel()
        graceTimer?.cancel()
        qualityTimer?.cancel()
        qualityTimer = nil
        if delay > 0 {
            lock.lock()
            state = .closing
            lock.unlock()
            closeCode = URLSessionWebSocketTask.CloseCode(rawValue: code) ?? .abnormalClosure
            closeReason = reason
            queue.asyncAfter(deadline: .now() + delay) { [weak self] in self?.finish(code: code, reason: reason) }
            return
        }
        // A close already under way keeps the code the relay gave it.
        if state != .closing {
            closeCode = URLSessionWebSocketTask.CloseCode(rawValue: code) ?? .abnormalClosure
            closeReason = reason
        }
        signalling?.cancel()
        audioDevice.stopDelivering()
        channel?.delegate = nil
        channel?.close()
        peer?.close()
        lock.lock()
        state = .closed
        let handler = waiting
        waiting = nil
        lock.unlock()
        handler?(.failure(Self.closed))
    }
}

// MARK: - peer connection and data channel

extension WebRTCRelaySocket: RTCPeerConnectionDelegate, RTCDataChannelDelegate {
    func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
    func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {}

    func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {
        guard newState == .complete else { return }
        queue.async {
            let done = self.gatherDone
            self.gatherDone = nil
            done?()
        }
    }

    func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCPeerConnectionState) {
        queue.async {
            self.graceTimer?.cancel()
            // The relay said goodbye and closes its side: the linger ends the socket.
            if self.state == .closing { return }
            switch newState {
            case .failed, .closed:
                // Before the session opened, a failure means this network will not carry WebRTC.
                self.finish(code: self.state == .open ? 1006 : Self.unavailableCode, reason: "connection \(newState.rawValue)")
            case .disconnected:
                let grace = DispatchWorkItem { [weak self] in
                    guard let self else { return }
                    self.finish(code: self.state == .open ? 1006 : Self.unavailableCode, reason: "disconnected")
                }
                self.graceTimer = grace
                self.queue.asyncAfter(deadline: .now() + Self.disconnectGrace, execute: grace)
            default:
                break
            }
        }
    }

    func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
        let now = dataChannel.readyState
        queue.async {
            switch now {
            case .open:
                self.opened()
            case .closed:
                if self.state == .closing { return }
                self.finish(code: self.state == .open ? 1006 : Self.unavailableCode, reason: "channel closed")
            default:
                break
            }
        }
    }

    func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
        guard !buffer.isBinary, let text = String(data: buffer.data, encoding: .utf8) else { return }
        if let close = Self.relayClose(in: text) {
            // The relay's close code and reason, which a peer connection cannot carry.
            // Its last words are still in the jitter buffer: they play out first.
            queue.async { self.finish(code: close.code, reason: close.reason, after: Self.closeLinger) }
            return
        }
        // After the channel's open, which went the same way.
        queue.async { self.deliver(.string(text)) }
    }
}

// MARK: - the audio device

/// WebRTC's audio device, with no hardware behind it: the microphone frames
/// the session sends are handed to WebRTC, and the agent's voice is taken from
/// WebRTC at the pace it plays, on one thread of its own as WebRTC requires.
final class RelayAudioDevice: NSObject, RTCAudioDevice {

    /// The rate the session's microphone frames come at.
    static let inputRate = 16_000.0
    /// The rate the session plays the agent's voice at.
    static let outputRate = 24_000.0
    /// WebRTC works in 10 ms buffers.
    static let tick: TimeInterval = 0.01
    /// The agent's voice is handed over in 20 ms pieces.
    static let playoutChunkTicks = 2
    /// At most this much microphone audio waits; older audio is dropped.
    static let maxQueuedInput = 16_000 * 2

    /// A reply's first moment is held back, so the player always has this much in hand.
    static let primeBytes = Int(outputRate * 0.06) * 2
    /// Samples this quiet are silence.
    static let silenceLevel: Int16 = 8
    /// Silence this long ends a reply; a shorter pause is part of it, and is handed over as it is.
    static let replyEndPieces = 15
    /// The most of a cut reply that is dropped, in ticks: a second.
    static let maxStaleTicks = Int(1 / tick)

    private let onPlayout: (Data) -> Void
    private let lock = NSLock()
    private weak var delegate: RTCAudioDeviceDelegate?

    // Guarded by `lock`.
    private var playing = false
    private var recording = false
    private var running = false
    /// Which clock thread may run: one that sees another number stops.
    private var generation = 0
    private var clockThread: Thread?
    private var clockStopped: DispatchSemaphore?
    private var queuedInput = Data()
    private var playoutChunk = Data()
    private var chunkTicks = 0
    /// The start of a reply, held until it reaches `primeBytes`.
    private var held = Data()
    private var primed = false
    /// Silent pieces in a row since the voice was last heard.
    private var quietPieces = 0
    /// The user silenced the agent: what is still in flight is dropped until the voice goes quiet.
    private var droppingStale = false
    private var staleQuietTicks = 0
    /// How much more of the voice may be dropped, in 10 ms ticks of it: a second at most.
    private var staleTicksLeft = 0
    private var lastVoiceAt = Date.distantPast
    private var delivering = true

    private(set) var isInitialized = false
    private(set) var isPlayoutInitialized = false
    private(set) var isRecordingInitialized = false
    var isPlaying: Bool { locked { playing } }
    var isRecording: Bool { locked { recording } }

    var deviceInputSampleRate: Double { Self.inputRate }
    var inputIOBufferDuration: TimeInterval { Self.tick }
    var inputNumberOfChannels: Int { 1 }
    var inputLatency: TimeInterval { 0 }
    var deviceOutputSampleRate: Double { Self.outputRate }
    var outputIOBufferDuration: TimeInterval { Self.tick }
    var outputNumberOfChannels: Int { 1 }
    var outputLatency: TimeInterval { 0 }

    init(onPlayout: @escaping (Data) -> Void) {
        self.onPlayout = onPlayout
        super.init()
    }

    private func locked<T>(_ body: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body()
    }

    /// Microphone audio from the session: PCM16 mono at 16 kHz.
    func record(_ pcm: Data) {
        lock.lock()
        defer { lock.unlock() }
        guard recording else { return }
        queuedInput.append(pcm)
        if queuedInput.count > Self.maxQueuedInput {
            let extra = queuedInput.count - Self.maxQueuedInput
            queuedInput.removeFirst(extra + extra % 2)
        }
    }

    /// The user silenced the agent. What is decoded and not yet handed over is
    /// dropped, and so is what is still on its way and in WebRTC's jitter
    /// buffer: until the voice has been quiet for a moment (the relay sends
    /// nothing more of the reply), or a second of it at most. The second is
    /// counted in audio, not on the clock: when playout runs late (the phone
    /// was busy), more of the cut reply waits in the jitter buffer, and a
    /// second of wall time would let the rest of it play.
    func dropPlayout() {
        lock.lock()
        playoutChunk.removeAll()
        chunkTicks = 0
        held.removeAll()
        primed = false
        quietPieces = 0
        droppingStale = true
        staleQuietTicks = 0
        staleTicksLeft = Self.maxStaleTicks
        lastVoiceAt = .distantPast
        lock.unlock()
    }

    /// No more of the agent's voice is handed over.
    func stopDelivering() {
        lock.lock()
        delivering = false
        lock.unlock()
    }

    /// The agent's voice is coming in, or was a moment ago.
    var agentSpeaking: Bool {
        locked { !held.isEmpty || Date().timeIntervalSince(lastVoiceAt) < 0.3 }
    }

    func initialize(with delegate: RTCAudioDeviceDelegate) -> Bool {
        self.delegate = delegate
        isInitialized = true
        return true
    }

    func terminateDevice() -> Bool {
        lock.lock()
        playing = false
        recording = false
        lock.unlock()
        stopThread()
        isInitialized = false
        return true
    }

    func initializePlayout() -> Bool {
        isPlayoutInitialized = true
        return true
    }

    func startPlayout() -> Bool {
        lock.lock()
        playing = true
        lock.unlock()
        startThread()
        return true
    }

    func stopPlayout() -> Bool {
        lock.lock()
        playing = false
        // What was held back is never followed by more: it goes now, and the agent is not taken to be speaking.
        let rest = held
        held = Data()
        primed = false
        playoutChunk.removeAll()
        chunkTicks = 0
        lock.unlock()
        if !rest.isEmpty, locked({ delivering && !droppingStale }) { onPlayout(rest) }
        stopThreadIfIdle()
        return true
    }

    func initializeRecording() -> Bool {
        isRecordingInitialized = true
        return true
    }

    func startRecording() -> Bool {
        lock.lock()
        recording = true
        lock.unlock()
        startThread()
        return true
    }

    func stopRecording() -> Bool {
        lock.lock()
        recording = false
        queuedInput.removeAll()
        lock.unlock()
        stopThreadIfIdle()
        return true
    }

    // MARK: the clock

    private func startThread() {
        lock.lock()
        defer { lock.unlock() }
        guard !running else { return }
        running = true
        generation += 1
        let mine = generation
        let stopped = DispatchSemaphore(value: 0)
        let thread = Thread { [weak self] in
            self?.run(generation: mine)
            stopped.signal()
        }
        thread.name = "webrtc-relay-audio"
        thread.qualityOfService = .userInteractive
        clockThread = thread
        clockStopped = stopped
        thread.start()
    }

    private func stopThreadIfIdle() {
        if locked({ !playing && !recording }) { stopThread() }
    }

    /// Returns once the clock thread is out of WebRTC's callbacks: WebRTC
    /// resets and frees the buffers they use as soon as stop returns.
    private func stopThread() {
        lock.lock()
        running = false
        let thread = clockThread
        let stopped = clockStopped
        clockThread = nil
        clockStopped = nil
        lock.unlock()
        guard let stopped, Thread.current !== thread else { return }
        // A tick takes well under this; the bound only keeps a stuck thread from holding WebRTC up.
        _ = stopped.wait(timeout: .now() + 0.2)
    }

    private func mayRun(_ generation: Int) -> Bool {
        locked { running && self.generation == generation }
    }

    /// Every 10 ms: the microphone audio that waits goes to WebRTC, and 10 ms of the agent's voice comes out.
    private func run(generation: Int) {
        var next = Date()
        let inputBytes = Int(Self.inputRate * Self.tick) * 2
        let outputFrames = UInt32(Self.outputRate * Self.tick)
        var output = [Int16](repeating: 0, count: Int(outputFrames))
        while mayRun(generation) {
            guard let delegate else {
                // WebRTC let go of the device: a later start runs the clock again.
                lock.lock()
                if self.generation == generation { running = false }
                lock.unlock()
                break
            }
            recordTick(delegate: delegate, bytes: inputBytes)
            if isPlaying { playoutTick(delegate: delegate, frames: outputFrames, into: &output) }
            next = next.addingTimeInterval(Self.tick)
            let wait = next.timeIntervalSinceNow
            if wait > 0 {
                Thread.sleep(forTimeInterval: wait)
            } else if wait < -0.2 {
                // Far behind (the app was suspended): start the clock again from now.
                next = Date()
            }
        }
    }

    private func recordTick(delegate: RTCAudioDeviceDelegate, bytes: Int) {
        lock.lock()
        // Up to two buffers a tick, so a backlog drains without flooding the encoder.
        var chunks: [Data] = []
        while chunks.count < 2, queuedInput.count >= bytes {
            chunks.append(queuedInput.prefix(bytes))
            queuedInput.removeFirst(bytes)
        }
        let isRecording = recording
        lock.unlock()
        guard isRecording else { return }
        for chunk in chunks {
            var flags = AudioUnitRenderActionFlags()
            var timestamp = AudioTimeStamp()
            chunk.withUnsafeBytes { raw in
                var list = AudioBufferList(
                    mNumberBuffers: 1,
                    mBuffers: AudioBuffer(
                        mNumberChannels: 1,
                        mDataByteSize: UInt32(raw.count),
                        mData: UnsafeMutableRawPointer(mutating: raw.baseAddress)
                    )
                )
                _ = delegate.deliverRecordedData(&flags, &timestamp, 1, UInt32(raw.count / 2), &list, nil, nil)
            }
        }
    }

    private static func isSilent(_ samples: UnsafeBufferPointer<Int16>) -> Bool {
        !samples.contains { $0 > silenceLevel || $0 < -silenceLevel }
    }

    #if DEBUG
    /// One tick of the clock's playout, for tests, without the clock thread.
    func playoutTickForTesting() {
        guard let delegate else { return }
        var output = [Int16](repeating: 0, count: Int(Self.outputRate * Self.tick))
        playoutTick(delegate: delegate, frames: UInt32(output.count), into: &output)
    }
    #endif

    private func playoutTick(delegate: RTCAudioDeviceDelegate, frames: UInt32, into output: inout [Int16]) {
        var flags = AudioUnitRenderActionFlags()
        var timestamp = AudioTimeStamp()
        let status = output.withUnsafeMutableBytes { raw -> OSStatus in
            var list = AudioBufferList(
                mNumberBuffers: 1,
                mBuffers: AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32(raw.count), mData: raw.baseAddress)
            )
            return delegate.getPlayoutData(&flags, &timestamp, 0, frames, &list)
        }
        guard status == noErr else { return }
        let quiet = output.withUnsafeBufferPointer(Self.isSilent)
        let now = Date()
        lock.lock()
        if droppingStale {
            staleQuietTicks = quiet ? staleQuietTicks + 1 : 0
            staleTicksLeft -= 1
            // 50 ms of quiet: the cut reply has played out of WebRTC's buffers.
            if staleQuietTicks >= 5 || staleTicksLeft <= 0 { droppingStale = false }
            lock.unlock()
            return
        }
        guard delivering else {
            lock.unlock()
            return
        }
        output.withUnsafeBytes { playoutChunk.append(contentsOf: $0) }
        chunkTicks += 1
        guard chunkTicks >= Self.playoutChunkTicks else {
            lock.unlock()
            return
        }
        chunkTicks = 0
        let piece = playoutChunk
        playoutChunk = Data()
        let silent = piece.withUnsafeBytes { Self.isSilent($0.bindMemory(to: Int16.self)) }
        var ready: Data?
        if silent {
            quietPieces += 1
            if primed && quietPieces <= Self.replyEndPieces {
                // A pause inside a reply keeps its length.
                ready = piece
            } else if !held.isEmpty && quietPieces <= Self.replyEndPieces {
                // A pause in the reply's first moment is part of what is held back.
                held.append(piece)
                if held.count >= Self.primeBytes {
                    ready = held
                    held = Data()
                    primed = true
                }
            } else {
                // Silence between replies is not handed over: the player would take it for speech. A reply shorter
                // than the held moment goes out now.
                if !held.isEmpty {
                    ready = held
                    held = Data()
                }
                primed = false
            }
        } else {
            quietPieces = 0
            lastVoiceAt = now
            if primed {
                ready = piece
            } else {
                // The first moment of a reply waits for the next, so the player has some in hand while main-thread
                // hiccups and clock jitter come and go.
                held.append(piece)
                if held.count >= Self.primeBytes {
                    ready = held
                    held = Data()
                    primed = true
                }
            }
        }
        lock.unlock()
        if let ready { onPlayout(ready) }
    }
}

// MARK: - quality reports

/// Running totals of the agent's voice, which the next quality report is measured against.
struct ReceivedTotals: Equatable {
    var packetsReceived = 0.0
    var packetsLost = 0.0
    var concealedSamples = 0.0
    var silentConcealedSamples = 0.0
    var totalSamplesReceived = 0.0
}

/// What WebRTC's stats say of the agent's voice: the same measures the web SDK and the Android app report.
enum QualityReport {
    /// Packets lost, audio concealed that could be heard, and jitter, since `previous`, measured from what arrived.
    /// `stats` holds each stat's values by id, with its type under "type". The report is nil unless the voice arrived:
    /// between replies the relay sends nothing, and the silence WebRTC fills that with is not counted.
    static func measure(_ stats: [String: [String: Any]], since previous: ReceivedTotals) -> (ReceivedTotals, [String: Double]?) {
        let inbound = stats.values.first { $0["type"] as? String == "inbound-rtp" && $0["kind"] as? String == "audio" }
        func number(_ name: String) -> Double? {
            guard let value = (inbound?[name] as? NSNumber)?.doubleValue, value.isFinite else { return nil }
            return value
        }
        let totals = ReceivedTotals(
            packetsReceived: number("packetsReceived") ?? previous.packetsReceived,
            packetsLost: number("packetsLost") ?? previous.packetsLost,
            concealedSamples: number("concealedSamples") ?? previous.concealedSamples,
            silentConcealedSamples: number("silentConcealedSamples") ?? previous.silentConcealedSamples,
            totalSamplesReceived: number("totalSamplesReceived") ?? previous.totalSamplesReceived
        )
        let received = max(0, totals.packetsReceived - previous.packetsReceived)
        guard received > 0 else { return (totals, nil) }
        // Lost can go down: a packet counted lost may still arrive.
        let lost = max(0, totals.packetsLost - previous.packetsLost)
        let silent = max(0, totals.silentConcealedSamples - previous.silentConcealedSamples)
        let audible = max(0, totals.concealedSamples - previous.concealedSamples - silent)
        let played = max(0, totals.totalSamplesReceived - previous.totalSamplesReceived - silent)
        var report = ["lossPercent": rounded(100 * lost / (received + lost), 2)]
        if played > 0 { report["concealedPercent"] = rounded(min(100, 100 * audible / played), 2) }
        if let jitter = number("jitter") { report["jitterMs"] = rounded(jitter * 1000, 1) }
        return (totals, report)
    }

    private static func rounded(_ value: Double, _ places: Int) -> Double {
        let scale = pow(10, Double(places))
        return (value * scale).rounded() / scale
    }
}
