import Foundation

/// Dispatches a relay-issued command to exactly one handler and always produces
/// exactly one result. A locked or pocketed phone is refused before any handler
/// runs: iOS blocks URL opening, camera, and torch from the background, so
/// attempting the action would fail opaquely instead of telling the rider why.
struct DeviceActionRouter {
    /// Commands that need no screen and none of what a locked phone blocks:
    /// stopping guidance only stops the phone's own location updates and
    /// prompts.
    static func runsLocked(_ action: DeviceAction) -> Bool {
        action == .navigationStop
    }

    private let handlers: [DeviceActionRoute: DeviceActionHandler]
    private let isDeviceUnlocked: () -> Bool
    /// A refusal the phone's current load imposes (critical heat), checked
    /// before the handler so a refused action never starts.
    private let loadRefusal: (DeviceAction) -> DeviceActionResult?
    /// True while the crash UI is up (check-in, alarm, escalated).
    private let incidentShowing: () -> Bool

    init(
        handlers: [DeviceActionRoute: DeviceActionHandler],
        isDeviceUnlocked: @escaping () -> Bool,
        loadRefusal: @escaping (DeviceAction) -> DeviceActionResult? = { _ in nil },
        incidentShowing: @escaping () -> Bool = { false }
    ) {
        self.handlers = handlers
        self.isDeviceUnlocked = isDeviceUnlocked
        self.loadRefusal = loadRefusal
        self.incidentShowing = incidentShowing
    }

    @MainActor func handle(_ command: DeviceCommand) async -> DeviceActionResult {
        guard !Task.isCancelled else { return .failed("device.cancelled") }
        // Before the lock: unlocking would not let a refused command run, so
        // "unlock and I'll do it" would be untrue.
        if let refusal = incidentRule(for: command.action, duringIncident: incidentShowing()).refusal { return refusal }
        guard isDeviceUnlocked() || Self.runsLocked(command.action) else {
            return .failed("device.locked")
        }
        guard let handler = handlers[DeviceActionRoute(command.action)] else {
            return .unsupported("handler.missing")
        }
        if let refusal = loadRefusal(command.action) { return refusal }
        if let identified = handler as? IdentifiedDeviceActionHandler {
            return await identified.perform(command.action, commandId: command.commandId)
        }
        return await handler.perform(command.action)
    }
}

/// How a device command runs: as at any other time, or under the crash
/// incident rule (crash UI up: check-in, alarm or escalated).
struct IncidentRule: Equatable {
    /// The answer given without running the command, if it may not run.
    let refusal: DeviceActionResult?
    /// Whether the command may raise a system permission prompt. When not, a
    /// permission not already held counts as refused.
    let mayAskPermission: Bool
    /// Whether an unknown speed refuses a message, as a known 5 km/h or more does.
    let unknownSpeedRefuses: Bool

    static let ordinary = IncidentRule(refusal: nil, mayAskPermission: true, unknownSpeedRefuses: true)
    fileprivate static let carriedOut = IncidentRule(refusal: nil, mayAskPermission: false, unknownSpeedRefuses: false)
    fileprivate static let refused = IncidentRule(refusal: .denied("crash.incident"), mayAskPermission: false, unknownSpeedRefuses: false)
}

/// The one table for device commands during a crash incident, the same on
/// both phone apps. Nothing may cover the crash screen or sound over the
/// check-in and the siren, and no permission is asked for; a call and a
/// message the rider asks for go through (a rider who cannot reach the phone
/// says "call 120" or "text my wife"), as does what shows nothing: the torch,
/// the volume, a photo or a recording (evidence a rider may want; the camera
/// is video-only and leaves the audio session alone), pausing music,
/// stopping guidance, describing a capture. The relay speaks the refusal's
/// line for `crash.incident`.
func incidentRule(for action: DeviceAction, duringIncident: Bool) -> IncidentRule {
    guard duringIncident else { return .ordinary }
    switch action {
    case .callDial, .smsCompose, .torchSet, .volumeSet, .musicControl(control: .pause, app: _),
         .cameraPhoto, .cameraRecord, .galleryDescribe, .navigationStop:
        return .carriedOut
    case .musicControl, .galleryOpen, .destinationShow, .navigationStart:
        return .refused
    }
}

/// A flag read from any thread: the crash UI's state, for device handlers that
/// run off the main actor.
final class IncidentFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var current = false

    var value: Bool {
        get { lock.withLock { current } }
        set { lock.withLock { current = newValue } }
    }
}
