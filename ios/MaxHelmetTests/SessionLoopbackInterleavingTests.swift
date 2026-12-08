import CoreLocation
import XCTest
@testable import MaxHelmet

// MARK: - the session over a real socket (on request only)

// Device commands during an incident (I11) need the session's own socket: this
// generator drives a real AgentSession over a loopback relay in its
// synthetic-audio mode. It needs real time and a real socket, so it is not in
// the default suite: TEST_RUNNER_CRASH_SESSION_INTERLEAVINGS=<n> runs it. Its
// checks for I11 are ordinary tests too (IncidentDeviceActionTests,
// SessionCrashRegressionTests). The deterministic generators are in
// CrashDeliveryInterleavingTests.swift.

enum SessionInterleavingEvent: CustomStringConvertible {
    case crash, escalate, tapCancel, riderFinal(String), riderPartial, hearing, agentTranscript, agentAudio
    case synthesizerSpeaking(Bool), torch, music(slow: Bool), navigationStart, releaseSearch, socketAck
    case close1008, stop, restart

    var description: String {
        switch self {
        case .crash: return ".crash"
        case .escalate: return ".escalate"
        case .tapCancel: return ".tapCancel"
        case let .riderFinal(text): return ".riderFinal(\"\(text)\")"
        case .riderPartial: return ".riderPartial"
        case .hearing: return ".hearing"
        case .agentTranscript: return ".agentTranscript"
        case .agentAudio: return ".agentAudio"
        case let .synthesizerSpeaking(on): return ".synthesizerSpeaking(\(on))"
        case .torch: return ".torch"
        case let .music(slow): return ".music(slow: \(slow))"
        case .navigationStart: return ".navigationStart"
        case .releaseSearch: return ".releaseSearch"
        case .socketAck: return ".socketAck"
        case .close1008: return ".close1008"
        case .stop: return ".stop"
        case .restart: return ".restart"
        }
    }

    static func events(seed: UInt64, length: Int = 18) -> [SessionInterleavingEvent] {
        var rng = SplitMix64(seed: seed)
        var events: [SessionInterleavingEvent] = []
        for _ in 0..<length {
            events.append(rng.pick([
                (4, .crash), (3, .escalate), (2, .tapCancel),
                (2, .riderFinal(["我没事", "你好", "取消"][rng.int(3)])), (1, .riderPartial),
                (2, .hearing), (2, .agentTranscript), (2, .agentAudio),
                (2, .synthesizerSpeaking(rng.int(3) != 0)),
                (2, .torch), (2, .music(slow: rng.int(2) == 0)), (2, .navigationStart), (2, .releaseSearch),
                (2, .socketAck), (1, .close1008), (1, .stop), (2, .restart),
            ]))
        }
        return events
    }
}

private final class SessionMusic: DeviceActionHandler, @unchecked Sendable {
    private let lock = NSLock()
    private var _received: [String] = []
    var received: [String] { lock.withLock { _received } }
    func perform(_ action: DeviceAction) async -> DeviceActionResult {
        switch action {
        case let .musicControl(_, app):
            lock.withLock { _received.append(app ?? "") }
            if app?.hasSuffix("slow") == true { try? await Task.sleep(nanoseconds: 300_000_000) }
        case let .torchSet(on):
            lock.withLock { _received.append(on ? "torch" : "torch-off") }
        default:
            break
        }
        return .ok
    }
}

private final class SessionSearch: NavigationRouteSearching, @unchecked Sendable {
    private let lock = NSLock()
    private var waiters: [CheckedContinuation<NavigationRoute?, Never>] = []
    var waiting: Int { lock.withLock { waiters.count } }
    func route(to query: String, from origin: CLLocationCoordinate2D) async -> NavigationRoute? {
        await withCheckedContinuation { continuation in lock.withLock { waiters.append(continuation) } }
    }
    func release() {
        let destination = CLLocationCoordinate2D(latitude: 39.918, longitude: 116.40)
        let origin = CLLocationCoordinate2D(latitude: 39.90, longitude: 116.40)
        let all = lock.withLock { () -> [CheckedContinuation<NavigationRoute?, Never>] in
            defer { waiters = [] }
            return waiters
        }
        for waiter in all {
            waiter.resume(returning: NavigationRoute(
                destinationName: "外滩", destinationCoordinate: destination, polyline: [origin, destination],
                steps: [ManeuverStep(instruction: "到达终点", coordinate: destination, alongRouteMeters: 2000)],
                totalDistanceMeters: 2000, totalEtaSeconds: 400
            ))
        }
    }
    func reroute(to destination: CLLocationCoordinate2D, from origin: CLLocationCoordinate2D) async -> NavigationRoute? { nil }
    func failPending() {}
}

@MainActor
private final class SessionFixStream: LocationStreaming {
    var onUpdate: ((CLLocationCoordinate2D) -> Void)?
    var onFailure: ((String) -> Void)?
    func authorization() -> LocationAuthorization { .authorized }
    func requestAccess() async -> Bool { true }
    func start() { onUpdate?(CLLocationCoordinate2D(latitude: 39.90, longitude: 116.40)) }
    func stop() {}
}

@MainActor
final class SessionInterleavingRun {
    private let relay: LoopbackRelay
    private let session = AgentSession()
    private let search = SessionSearch()
    private let handler = SessionMusic()
    private var navigation: NavigationController!
    private let lines = CrashController.Lines()
    private var step = 0
    private var violation: String?
    private var marker = 0
    private var commandNumber = 0
    /// Commands sent, and whether the incident was showing when each was.
    private var commands: [(id: String, kind: String, duringIncident: Bool, connection: Int)] = []
    /// Which session (counted from 1) a command was sent on.
    private var connection = 0
    /// Navigation starts answered while an incident showed: their searches must come to nothing.
    private var navigationAnsweredDuringIncident = false
    private var navigationStartedSinceIncident = false
    private var guidanceShown = false

    init(relay: LoopbackRelay) throws {
        self.relay = relay
        try session.prepareSyntheticAudioQA()
        PresentationGate.shared.setIncidentShowing(false)
        navigation = NavigationController(
            search: search, stream: SessionFixStream(), onGuidance: { [unowned self] guidance in
                if guidance != nil { self.guidanceShown = true }
            },
            speak: { _ in }, interruptPlayback: {}, now: { 0 }, requiresDestinationConfirmation: true
        )
        session.debugUseNavigation(navigation)
        session.debugUseDeviceHandlers([.navigation: navigation, .music: handler, .torch: handler])
    }

    func finish() {
        session.crashController.disarm()
        session.stop()
        session.finishSyntheticAudioQA()
        search.release()
        PresentationGate.shared.setIncidentShowing(false)
    }

    private var showing: Bool { session.state.crashPhase != .hidden }
    private var connected: Bool { session.state.connection == .ready && relay.current != nil }

    private func fail(_ text: String) {
        if violation == nil { violation = "step \(step): \(text)" }
    }

    private func poll(_ seconds: TimeInterval = 3, _ condition: () -> Bool) async -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        while !condition(), Date() < deadline { try? await Task.sleep(nanoseconds: 10_000_000) }
        return condition()
    }

    private func json(_ object: [String: Any]) -> String {
        String(decoding: (try? JSONSerialization.data(withJSONObject: object)) ?? Data(), as: UTF8.self)
    }

    /// Lets everything sent so far be handled.
    private func settle() async {
        if connected {
            marker += 1
            let detail = "marker-\(marker)"
            relay.current?.send(text: json(["type": "status", "state": "ready", "detail": detail]))
            _ = await poll { self.session.state.statusText == detail }
        }
        try? await Task.sleep(nanoseconds: 20_000_000)
    }

    private func start() async -> Bool {
        let before = relay.sessionStarts().count
        session.start(url: relay.agentURL.absoluteString, allowSelfSignedTls: false)
        guard await poll(5, { self.relay.sessionStarts().count > before }) else { return false }
        relay.current?.send(text: LoopbackRelay.sessionStarted())
        guard await poll(5, { self.session.state.connection == .ready }) else { return false }
        connection += 1
        session.crashController.arm()
        return true
    }

    private func command(_ action: String, _ args: [String: Any], kind: String) {
        guard connected else { return }
        commandNumber += 1
        let id = "c\(commandNumber)"
        commands.append((id, kind, showing, connection))
        if kind == "navigation" {
            if !showing { navigationStartedSinceIncident = true }
        }
        relay.current?.send(text: json(["type": "device.command", "commandId": id, "action": action, "args": args, "tier": "low"]))
    }

    func run(_ events: [SessionInterleavingEvent]) async -> String? {
        // The loopback link can drop while it is set up (the simulator's
        // network stack, not the app): try that a second time before the run.
        var started = await start()
        if !started {
            session.stop()
            started = await start()
        }
        guard started else { return "the session did not start" }
        for event in events {
            await perform(event)
            if violation != nil { break }
        }
        if violation == nil { await quiesce() }
        finish()
        return violation
    }

    private func perform(_ event: SessionInterleavingEvent) async {
        step += 1
        let crash = session.crashController
        let showingBefore = showing
        let lineSpeakingBefore = session.debugCrashLineSpeaking
        let bytesBefore = session.syntheticAudioQAPlayback.scheduledBytes
        let logBefore = session.debugSpeechLog.count
        var cancelling = false
        switch event {
        case .crash:
            crash.handleSimulate()
        case .escalate:
            session.debugAdvanceCrashClock(by: 15); crash.handleTick()
            session.debugAdvanceCrashClock(by: 30); crash.handleTick()
        case .tapCancel:
            cancelling = crash.hasActiveIncident
            crash.riderTapCancelled()
        case let .riderFinal(text):
            guard connected else { break }
            cancelling = crash.hasActiveIncident && riderCancelsCrashCheckIn(text)
            commandNumber += 1
            relay.current?.send(text: json([
                "type": "transcript", "turnId": UUID().uuidString.lowercased(), "deliveryId": UUID().uuidString.lowercased(),
                "speaker": "rider", "text": text, "final": true,
            ]))
        case .riderPartial:
            relay.current?.send(text: json([
                "type": "transcript", "turnId": UUID().uuidString.lowercased(), "deliveryId": UUID().uuidString.lowercased(),
                "speaker": "rider", "text": "我", "final": false,
            ]))
        case .hearing:
            relay.current?.send(text: json(["type": "status", "state": "hearing", "detail": "hearing"]))
        case .agentTranscript:
            relay.current?.send(text: json([
                "type": "transcript", "turnId": UUID().uuidString.lowercased(), "deliveryId": UUID().uuidString.lowercased(),
                "speaker": "agent", "text": "AGENT-\(step)", "final": true, "useBrowserSpeech": true,
            ]))
        case .agentAudio:
            relay.current?.send(binary: Data(count: 4_800))
        case let .synthesizerSpeaking(on):
            session.debugSynthesizerSpeaking = on
        case .torch:
            command("torch.set", ["on": true], kind: "torch")
        case let .music(slow):
            command("music.control", ["control": "play", "app": "c\(commandNumber + 1)" + (slow ? "-slow" : "")], kind: "music")
        case .navigationStart:
            command("navigation.start", ["query": "外滩"], kind: "navigation")
        case .releaseSearch:
            search.release()
        case .socketAck:
            if connected, let id = crash.activeIncidentIdForTesting,
               relay.events(ofType: "crash.alert").contains(where: { $0["incidentId"] as? String == id }) {
                relay.current?.send(text: #"{"type":"crash.ack","incidentId":"\#(id)","status":"notified"}"#)
            }
        case .close1008:
            guard connected else { break }
            relay.current?.close(code: 1008, reason: "signed out")
            _ = await poll { !self.session.state.handsFree }
        case .stop:
            session.stop()
        case .restart:
            if !session.state.handsFree, !connected {
                if await !start() { fail("the session did not restart") }
            }
        }
        await settle()
        check(showingBefore: showingBefore, lineSpeakingBefore: lineSpeakingBefore, bytesBefore: bytesBefore,
              logBefore: logBefore, cancelling: cancelling)
    }

    private func check(showingBefore: Bool, lineSpeakingBefore: Bool, bytesBefore: Int, logBefore: Int, cancelling: Bool) {
        let added = Array(session.debugSpeechLog.dropFirst(logBefore))
        // I7: a crash line is cut only by a cancel (or the next crash line, which needs no "stop").
        if lineSpeakingBefore, !cancelling, showingBefore, added.contains("stop") {
            fail("I7: a crash line was stopped by something other than a cancel: \(added)")
        }
        // I7 / D7: nothing of the assistant is heard while an incident is open.
        if showingBefore || showing {
            if let agent = added.first(where: { $0.contains("AGENT-") }) {
                fail("I7: the assistant's transcript was spoken during an incident: \(agent)")
            }
        }
        if showingBefore, showing, session.syntheticAudioQAPlayback.scheduledBytes != bytesBefore {
            fail("I7: the assistant's audio was played during an incident")
        }
        // I9: no sign-in prompt during an incident.
        if showing, session.state.authRequired { fail("I9: the sign-in prompt during an incident") }
        // I11: one result per command; nothing refused shows, then or later.
        let results = relay.deviceResults()
        for command in commands {
            let mine = results.filter { $0["commandId"] as? String == command.id }
            if mine.count > 1 { fail("I11: \(command.id) answered \(mine.count) times") }
            if command.kind == "music", command.duringIncident,
               handler.received.contains(where: { $0.hasPrefix(command.id) && ($0 == command.id || $0 == command.id + "-slow") }) {
                fail("I11: a refused music command reached the player")
            }
            if command.kind == "torch", command.duringIncident, let result = mine.first,
               result["status"] as? String != "ok" {
                fail("I11: the torch, allowed during an incident, was not carried out: \(result)")
            }
            if command.kind == "navigation", let result = mine.first, result["status"] as? String != "ok",
               result["status"] as? String != nil {
                if showingBefore || showing || command.duringIncident { navigationAnsweredDuringIncident = true }
            }
        }
        if showing {
            if navigation.awaitingConfirmationForTesting { fail("I11: a destination card during an incident") }
            if guidanceShown { fail("I11: guidance during an incident") }
            navigationStartedSinceIncident = false
        } else if navigationAnsweredDuringIncident, !navigationStartedSinceIncident,
                  navigation.awaitingConfirmationForTesting || guidanceShown {
            fail("I11: a route search answered during the incident showed later")
        }
        if !showing { guidanceShown = false }
    }

    private func quiesce() async {
        step += 1
        if session.crashController.hasActiveIncident { session.crashController.riderTapCancelled() }
        search.release()
        session.debugSynthesizerSpeaking = false
        await settle()
        if !connected {
            // Commands to a closed session are answered by nobody; only check the rest.
            try? await Task.sleep(nanoseconds: 350_000_000)
        } else {
            // Every command answered, but a destination waiting for the rider's yes.
            _ = await poll(2) {
                let waiting = self.navigation.awaitingConfirmationForTesting
                    ? self.commands.last { $0.kind == "navigation" }?.id : nil
                return self.commands.allSatisfy { c in
                    c.id == waiting || self.relay.deviceResults().contains { $0["commandId"] as? String == c.id }
                }
            }
        }
        let results = relay.deviceResults()
        // A destination still waiting for the rider's yes is answered once he
        // answers (or the wait times out), not before.
        let waiting = navigation.awaitingConfirmationForTesting ? commands.last { $0.kind == "navigation" }?.id : nil
        for command in commands {
            let mine = results.filter { $0["commandId"] as? String == command.id }
            if command.id == waiting, mine.isEmpty { continue }
            // Exactly one answer, for every command a running session took.
            // A command on a session the relay closed cannot be answered on it.
            if mine.count != 1, (connected && command.connection == connection) || mine.count > 1 {
                return fail("I11: \(command.id) (\(command.kind)) answered \(mine.count) times")
            }
        }
        if PresentationGate.shared.isClosed { fail("I10: the gate is still closed") }
    }
}

@MainActor
final class SessionLoopbackInterleavingTests: XCTestCase {

    private func check(seeds: [UInt64]) async throws {
        var failures = 0
        for seed in seeds {
            let relay = try LoopbackRelay()
            try await relay.start()
            defer { relay.stop() }
            let events = SessionInterleavingEvent.events(seed: seed)
            guard let violation = await (try SessionInterleavingRun(relay: relay)).run(events) else { continue }
            failures += 1
            XCTFail("seed \(seed): \(violation)\n[\(events.map(\.description).joined(separator: ", "))]")
            if failures >= 3 { return }
        }
    }

    func testRandomSeedsOnRequest() async throws {
        guard let raw = ProcessInfo.processInfo.environment["CRASH_SESSION_INTERLEAVINGS"], let count = Int(raw) else {
            throw XCTSkip("set TEST_RUNNER_CRASH_SESSION_INTERLEAVINGS=<n> to run n random sequences")
        }
        let base = UInt64(ProcessInfo.processInfo.environment["CRASH_INTERLEAVINGS_BASE"] ?? "") ?? UInt64(Date().timeIntervalSince1970)
        let start = Date()
        try await check(seeds: (0..<UInt64(count)).map { base &+ $0 })
        print("[session interleavings] \(count) sequences from seed \(base) in \(Date().timeIntervalSince(start)) s")
    }
}
