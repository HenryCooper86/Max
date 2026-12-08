import CoreLocation
import UIKit
import XCTest
@testable import MaxHelmet

private final class RecordingOpener: URLOpening, @unchecked Sendable {
    var opened: [URL] = []
    func open(_ url: URL) async -> Bool {
        opened.append(url)
        return true
    }
}

/// Contacts as the rider has left them: granted, refused, or never asked.
private final class Contacts: ContactResolving, @unchecked Sendable {
    var state: ContactAuthorization
    var prompts = 0
    init(_ state: ContactAuthorization) { self.state = state }
    func authorization() -> ContactAuthorization { state }
    func requestAccess() async -> Bool {
        prompts += 1
        state = .authorized
        return true
    }
    func number(matching name: String) async -> String? { "13800000000" }
}

private final class StillMotion: MotionStreaming, @unchecked Sendable {
    var onSample: ((CrashSample) -> Void)?
    func start() {}
    func stop() {}
}

private final class Handler: DeviceActionHandler, @unchecked Sendable {
    var received: [DeviceAction] = []
    func perform(_ action: DeviceAction) async -> DeviceActionResult {
        received.append(action)
        return .ok
    }
}

private final class Composer: MessagePresenting, @unchecked Sendable {
    var presented: [(number: String?, body: String)] = []
    func present(number: String?, body: String) async -> Bool {
        presented.append((number, body))
        return true
    }
}

private final class Camera: CaptureSessioning, @unchecked Sendable {
    var auth: CameraAuthorization
    var prompts = 0
    var photos = 0
    var recordings = 0
    init(_ auth: CameraAuthorization) { self.auth = auth }
    func authorization() -> CameraAuthorization { auth }
    func requestAccess() async -> Bool {
        prompts += 1
        auth = .authorized
        return true
    }
    func capturePhoto() async throws -> Data {
        photos += 1
        return Data([1])
    }
    func startRecording(to url: URL) async throws { recordings += 1 }
    func stopRecording() async throws -> URL { URL(fileURLWithPath: "/tmp/clip.mov") }
}

private final class Store: CaptureStoring, @unchecked Sendable {
    func hasSpace() -> Bool { true }
    func captures() -> [Capture] { [] }
    func newVideoURL() -> URL { URL(fileURLWithPath: "/tmp/\(UUID().uuidString).mov") }
    func addPhoto(_ data: Data) throws -> Capture {
        Capture(id: "p", type: .photo, filename: "p.heic", createdAt: 0, durationSec: nil, exported: false, thumbnailName: "t.jpg")
    }
    func indexVideo(at url: URL) async throws -> Capture {
        Capture(id: "v", type: .video, filename: "v.mov", createdAt: 0, durationSec: 1, exported: false, thumbnailName: "t.jpg")
    }
    func markExported(_ id: String) {}
    func delete(_ id: String) {}
    func fileURL(for capture: Capture) -> URL { URL(fileURLWithPath: "/tmp/x") }
    func thumbnailURL(for capture: Capture) -> URL { URL(fileURLWithPath: "/tmp/t") }
}

/// The one rule both phone apps follow for device commands during a crash
/// incident (check-in, alarm, escalated): the crash screen stays on top, no
/// permission is asked for, and a call or message the rider asks for goes
/// through.
@MainActor
final class IncidentDeviceActionTests: XCTestCase {
    private var now: TimeInterval = 1000
    private var window: UIWindow!

    override func setUp() {
        super.setUp()
        window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
        window.rootViewController = UIViewController()
        window.makeKeyAndVisible()
    }

    override func tearDown() {
        window.rootViewController?.dismiss(animated: false)
        window.isHidden = true
        window = nil
        super.tearDown()
    }

    /// A crash controller wired the way `AgentSession` wires it: the gate for
    /// presentations and the flag device commands read.
    private func makeCrash(gate: PresentationGate, flag: IncidentFlag) -> CrashController {
        let crash = CrashController(
            motion: StillMotion(),
            locate: { $0(.init(latitude: 31.23, longitude: 121.47)) },
            speak: { _ in },
            interruptPlayback: {},
            siren: SirenPlayer(play: { _ in }, stop: {}, queued: { 0 }),
            send: { _ in },
            settings: { CrashSettings(contactNumber: nil, relayOptIn: false, logOnly: false) },
            now: { [unowned self] in self.now }
        )
        crash.onUIChange = { phase in
            flag.value = phase != .hidden
            gate.setIncidentShowing(phase != .hidden)
        }
        return crash
    }

    /// Runs `body` in each crash-UI phase in turn, then once the incident is over.
    private func inEachPhase(_ crash: CrashController, _ body: (_ phase: String, _ incident: Bool) async throws -> Void) async rethrows {
        crash.arm()
        crash.handleSimulate()
        try await body("check-in", true)
        now += 15
        crash.handleTick()
        try await body("alarm", true)
        now += 30
        crash.handleTick()
        XCTAssertTrue(crash.hasActiveIncident)
        try await body("escalated", true)
        crash.riderTapCancelled()
        try await body("after the incident", false)
    }

    /// Every row of the table, as the pure function gives it.
    private let carriedOut: [DeviceAction] = [
        .callDial(name: nil, number: "120"), .callDial(name: "老婆", number: nil), .smsCompose(name: "老婆", body: "我摔车了"),
        .torchSet(on: true), .torchSet(on: false), .volumeSet(direction: .up), .volumeSet(direction: .down),
        .musicControl(control: .pause, app: nil), .musicControl(control: .pause, app: "QQ音乐"),
        .cameraPhoto, .cameraRecord(start: true), .cameraRecord(start: false),
        .galleryDescribe(kind: "photo", question: nil), .navigationStop,
    ]
    private let refused: [DeviceAction] = [
        .musicControl(control: .play, app: nil), .musicControl(control: .next, app: nil),
        .musicControl(control: .previous, app: nil), .musicControl(control: .play, app: "QQ音乐"),
        .galleryOpen, .destinationShow(query: "外滩"), .navigationStart(query: "外滩"),
    ]

    func testTheTableInEachPhaseAndOutsideAnIncident() async {
        let gate = PresentationGate()
        let flag = IncidentFlag()
        let crash = makeCrash(gate: gate, flag: flag)
        let handler = Handler()
        let routes: [DeviceActionRoute] = [.torch, .volume, .music, .sms, .call, .camera, .navigation, .galleryDescribe]
        let router = DeviceActionRouter(
            handlers: Dictionary(uniqueKeysWithValues: routes.map { ($0, handler as DeviceActionHandler) }),
            isDeviceUnlocked: { true },
            incidentShowing: { flag.value }
        )
        await inEachPhase(crash) { phase, incident in
            XCTAssertEqual(flag.value, incident, phase)
            for action in carriedOut {
                let rule = incidentRule(for: action, duringIncident: incident)
                XCTAssertNil(rule.refusal, "\(action) in the \(phase)")
                XCTAssertEqual(rule.mayAskPermission, !incident, "no permission prompt during an incident: \(action), \(phase)")
                XCTAssertEqual(rule.unknownSpeedRefuses, !incident, "\(action), \(phase)")
            }
            for action in refused {
                let rule = incidentRule(for: action, duringIncident: incident)
                XCTAssertEqual(rule.refusal, incident ? .denied("crash.incident") : nil, "\(action) in the \(phase)")
            }

            handler.received.removeAll()
            for action in carriedOut + refused {
                let result = await router.handle(DeviceCommand(commandId: "c", action: action, tier: .low))
                let expected: DeviceActionResult = incident && refused.contains(action) ? .denied("crash.incident") : .ok
                XCTAssertEqual(result, expected, "\(action) in the \(phase)")
            }
            XCTAssertEqual(handler.received, incident ? carriedOut : carriedOut + refused,
                           "a refused command never reaches its handler (\(phase))")
        }
    }

    func testACallByNumberGoesThroughInEveryPhaseWithTheLocalEmergencyNumber() async {
        let flag = IncidentFlag()
        let crash = makeCrash(gate: PresentationGate(), flag: flag)
        let opener = RecordingOpener()
        let dialer = CallDialer(opener: opener, resolver: Contacts(.denied), region: { "US" }, incidentShowing: { flag.value })
        await inEachPhase(crash) { phase, _ in
            opener.opened.removeAll()
            let result = await dialer.perform(.callDial(name: nil, number: "120"))
            XCTAssertEqual(result, .ok, phase)
            XCTAssertEqual(opener.opened, [URL(string: "tel://911")!], phase)
        }
    }

    func testACallByNameNeverAsksForContactsDuringAnIncident() async {
        let flag = IncidentFlag()
        let crash = makeCrash(gate: PresentationGate(), flag: flag)
        let opener = RecordingOpener()
        await inEachPhase(crash) { phase, incident in
            opener.opened.removeAll()
            let unasked = Contacts(.notDetermined)
            let dialer = CallDialer(opener: opener, resolver: unasked, region: { "CN" }, incidentShowing: { flag.value })
            let result = await dialer.perform(.callDial(name: "老婆", number: nil))
            if incident {
                XCTAssertEqual(result, .denied("permission.contacts"), phase)
                XCTAssertEqual(unasked.prompts, 0, "no prompt in the \(phase)")
                XCTAssertEqual(opener.opened, [], "no number, so no dialer (\(phase))")
            } else {
                XCTAssertEqual(unasked.prompts, 1, "asked as at any other time")
                XCTAssertEqual(result, .ok)
            }

            // Access already held: the call goes through.
            opener.opened.removeAll()
            let granted = CallDialer(opener: opener, resolver: Contacts(.authorized), region: { "CN" }, incidentShowing: { flag.value })
            let call = await granted.perform(.callDial(name: "老婆", number: nil))
            XCTAssertEqual(call, .ok, phase)
            XCTAssertEqual(opener.opened, [URL(string: "tel://13800000000")!], phase)
        }
    }

    func testAMessageDuringAnIncidentOpensWithAnUnknownSpeedButNotAtSpeedAndAsksForNothing() async {
        let flag = IncidentFlag()
        let crash = makeCrash(gate: PresentationGate(), flag: flag)
        let action = DeviceAction.smsCompose(name: "老婆", body: "我摔车了")
        await inEachPhase(crash) { phase, incident in
            func compose(speed: Double?, contacts: Contacts) async -> (DeviceActionResult, Composer) {
                let composer = Composer()
                let handler = MessageComposer(presenter: composer, speedProvider: { speed }, resolver: contacts,
                                              incidentShowing: { flag.value })
                return (await handler.perform(action), composer)
            }

            let (unknown, unknownComposer) = await compose(speed: nil, contacts: Contacts(.authorized))
            if incident {
                XCTAssertEqual(unknown, .ok, "a rider who is down often has no speed reading (\(phase))")
                XCTAssertEqual(unknownComposer.presented.first?.number, "13800000000")
                XCTAssertEqual(unknownComposer.presented.first?.body, "我摔车了")
            } else {
                XCTAssertEqual(unknown, .denied("unsafe.speed"), "outside an incident an unknown speed refuses")
                XCTAssertTrue(unknownComposer.presented.isEmpty)
            }

            let (moving, movingComposer) = await compose(speed: MessageComposer.maximumSpeedKmh, contacts: Contacts(.authorized))
            XCTAssertEqual(moving, .denied("unsafe.speed"), "a known 5 km/h or more still refuses (\(phase))")
            XCTAssertTrue(movingComposer.presented.isEmpty)

            let unasked = Contacts(.notDetermined)
            let (noContacts, bodyOnly) = await compose(speed: 0, contacts: unasked)
            if incident {
                XCTAssertEqual(noContacts, .denied("permission.contacts"), phase)
                XCTAssertEqual(unasked.prompts, 0, "no prompt in the \(phase)")
                XCTAssertEqual(bodyOnly.presented.count, 1, "the composer still opens (\(phase))")
                XCTAssertNil(bodyOnly.presented.first?.number ?? nil, "with no recipient")
                XCTAssertEqual(bodyOnly.presented.first?.body, "我摔车了")
            } else {
                XCTAssertEqual(unasked.prompts, 1, "asked as at any other time")
                XCTAssertEqual(noContacts, .ok)
            }
        }
    }

    /// The camera is video-only and leaves the audio session alone, so a
    /// photo or a recording does not touch the siren or the check-in voice.
    func testAPhotoOrRecordingDuringAnIncidentUsesOnlyAPermissionAlreadyHeld() async {
        let flag = IncidentFlag()
        let crash = makeCrash(gate: PresentationGate(), flag: flag)
        await inEachPhase(crash) { phase, incident in
            let unasked = Camera(.notDetermined)
            let camera = CameraController(session: unasked, store: Store(), onRecordingChange: { _ in },
                                          onOpenGallery: {}, onAutoStopped: {}, incidentShowing: { flag.value })
            let photo = await camera.perform(.cameraPhoto)
            if incident {
                XCTAssertEqual(photo, .denied("permission.camera"), phase)
                let record = await camera.perform(.cameraRecord(start: true))
                XCTAssertEqual(record, .denied("permission.camera"), phase)
                XCTAssertEqual(unasked.prompts, 0, "no prompt in the \(phase)")
                XCTAssertEqual(unasked.photos + unasked.recordings, 0)
            } else {
                XCTAssertEqual(unasked.prompts, 1, "asked as at any other time")
                XCTAssertEqual(photo, .ok)
            }

            let held = Camera(.authorized)
            let granted = CameraController(session: held, store: Store(), onRecordingChange: { _ in },
                                           onOpenGallery: {}, onAutoStopped: {}, incidentShowing: { flag.value })
            let shot = await granted.perform(.cameraPhoto)
            XCTAssertEqual(shot, .ok, phase)
            XCTAssertEqual(held.photos, 1, phase)
            let start = await granted.perform(.cameraRecord(start: true))
            XCTAssertEqual(start, .ok, phase)
            XCTAssertEqual(held.recordings, 1, phase)
            XCTAssertNil(window.rootViewController?.presentedViewController, "nothing is presented (\(phase))")
        }
    }

    /// The real composer call site, with MessageUI replaced: the composer the
    /// rider asked for opens past a closed gate, with or without a recipient.
    func testTheRealComposerCallSiteOpensDuringAnIncident() async throws {
        let gate = PresentationGate()
        gate.setIncidentShowing(true)
        let host = try XCTUnwrap(window.rootViewController)
        var made: [(String?, String)] = []
        let surface = SystemMessagePresenter.Surface(
            canSendText: { true },
            root: { host },
            makeComposer: { number, body, _ in
                made.append((number, body))
                return UIViewController()
            },
            gate: gate
        )

        let shown = await SystemMessagePresenter.present(number: "13800000000", body: "我摔车了", surface: surface)
        XCTAssertTrue(shown)
        XCTAssertNotNil(host.presentedViewController)
        await dismissPresented()

        let bodyOnly = await SystemMessagePresenter.present(number: nil, body: "我摔车了", surface: surface)
        XCTAssertTrue(bodyOnly)
        XCTAssertEqual(made.map(\.0), ["13800000000", nil])
        XCTAssertEqual(made.map(\.1), ["我摔车了", "我摔车了"])
        await dismissPresented()

        // A sheet nobody asked for stays shut, and one asked for before an
        // incident is closed when it starts, like the rest.
        let other = await SystemMessagePresenter.presentSheet(UIViewController(), from: host, timeout: 0.2, gate: gate)
        XCTAssertFalse(other)
        XCTAssertNil(host.presentedViewController)
        gate.setIncidentShowing(false)
        _ = await SystemMessagePresenter.present(number: "13800000000", body: "到了", surface: surface)
        XCTAssertNotNil(host.presentedViewController)
        gate.setIncidentShowing(true)
        let deadline = Date().addingTimeInterval(3)
        while host.presentedViewController != nil, Date() < deadline {
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTAssertNil(host.presentedViewController)
    }

    /// A composer the gate closes never hears didFinish: it must not stay
    /// held for the life of the app.
    func testAComposerTheGateClosesIsLetGo() async throws {
        let gate = PresentationGate()
        let host = try XCTUnwrap(window.rootViewController)
        let surface = SystemMessagePresenter.Surface(
            canSendText: { true }, root: { host },
            makeComposer: { _, _, _ in UIViewController() }, gate: gate
        )
        let before = SystemMessagePresenter.liveCountForTesting
        let shown = await SystemMessagePresenter.present(number: "13800000000", body: "到了", surface: surface)
        XCTAssertTrue(shown)
        XCTAssertEqual(SystemMessagePresenter.liveCountForTesting, before + 1, "held while it is up")
        gate.setIncidentShowing(true)
        XCTAssertEqual(SystemMessagePresenter.liveCountForTesting, before, "let go when the gate closes it")
        let deadline = Date().addingTimeInterval(3)
        while host.presentedViewController != nil, Date() < deadline {
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
    }

    // MARK: - a locked phone

    func testOnALockedPhoneTheIncidentRefusalComesFirstAndTheLockStillAppliesToTheRest() async {
        let handler = Handler()
        let routes: [DeviceActionRoute] = [.torch, .volume, .music, .sms, .call, .camera, .navigation, .galleryDescribe]
        var incident = true
        let router = DeviceActionRouter(
            handlers: Dictionary(uniqueKeysWithValues: routes.map { ($0, handler as DeviceActionHandler) }),
            isDeviceUnlocked: { false },
            incidentShowing: { incident }
        )
        for action in refused {
            let result = await router.handle(DeviceCommand(commandId: "r", action: action, tier: .low))
            XCTAssertEqual(result, .denied("crash.incident"), "unlocking would not help: \(action)")
        }
        for action in carriedOut where action != .navigationStop {
            let result = await router.handle(DeviceCommand(commandId: "a", action: action, tier: .low))
            XCTAssertEqual(result, .failed("device.locked"), "\(action)")
        }
        XCTAssertEqual(handler.received, [])

        // Stopping guidance needs no screen: carried out locked, in an incident or not.
        for showing in [true, false] {
            incident = showing
            let stop = await router.handle(DeviceCommand(commandId: "s", action: .navigationStop, tier: .low))
            XCTAssertEqual(stop, .ok)
        }
        XCTAssertEqual(handler.received, [.navigationStop, .navigationStop])

        // Outside an incident the lock answers first, as before.
        incident = false
        let gallery = await router.handle(DeviceCommand(commandId: "g", action: .galleryOpen, tier: .low))
        XCTAssertEqual(gallery, .failed("device.locked"))
    }

    private func dismissPresented() async {
        guard let root = window.rootViewController, root.presentedViewController != nil else { return }
        await withCheckedContinuation { continuation in
            root.dismiss(animated: false) { continuation.resume() }
        }
    }
}
