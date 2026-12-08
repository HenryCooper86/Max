import Foundation
import MessageUI
import UIKit

/// Presents the system message sheet. Returns true once the sheet has been
/// shown — iOS requires the rider to tap Send, so "presented" is the most we
/// can ever truthfully report.
protocol MessagePresenting {
    /// `number` nil opens the composer with the body and no recipient.
    func present(number: String?, body: String) async -> Bool
}

/// Non-isolated entry point so `AgentSession` (which is not main-actor) can hold
/// it. Every call hops to the main actor and drives a fresh isolated presenter.
struct MainActorMessagePresenter: MessagePresenting {
    func present(number: String?, body: String) async -> Bool {
        await SystemMessagePresenter.present(number: number, body: body)
    }
}

/// Real presenter, backed by MFMessageComposeViewController. It pre-fills the
/// recipient and body; only the rider can send it. Instances retain themselves
/// until the sheet is dismissed, because MFMessageComposeViewController has no
/// built-in dismiss — its delegate must do it, so the delegate must outlive the
/// `present` call that returned once the sheet was shown. MessageUI calls that
/// delegate on the main thread, so the conformance is `@preconcurrency`: the
/// main-actor delegate method is checked to be on the main actor at runtime.
/// (An isolated conformance, `@MainActor MFMessageComposeViewControllerDelegate`,
/// needs Swift 6.2; CI builds with Xcode 16.4.)
@MainActor
final class SystemMessagePresenter: NSObject, @preconcurrency MFMessageComposeViewControllerDelegate {
    private static var live = Set<SystemMessagePresenter>()
    static var liveCountForTesting: Int { live.count }

    /// What `show` needs from MessageUI and the window, replaceable by tests:
    /// MFMessageComposeViewController cannot send on the simulator.
    struct Surface {
        var canSendText: () -> Bool
        var root: () -> UIViewController?
        var makeComposer: (_ number: String?, _ body: String, _ delegate: SystemMessagePresenter) -> UIViewController
        var gate: PresentationGate

        static var system: Surface {
            Surface(
                canSendText: { MFMessageComposeViewController.canSendText() },
                root: {
                    UIApplication.shared.connectedScenes
                        .compactMap({ ($0 as? UIWindowScene)?.keyWindow })
                        .first?.rootViewController
                },
                makeComposer: { number, body, delegate in
                    let composer = MFMessageComposeViewController()
                    composer.recipients = number.map { [$0] } ?? []
                    composer.body = body
                    composer.messageComposeDelegate = delegate
                    return composer
                },
                gate: .shared
            )
        }
    }

    private let surface: Surface

    private init(surface: Surface) {
        self.surface = surface
    }

    static func present(number: String?, body: String, surface: Surface = .system) async -> Bool {
        let presenter = SystemMessagePresenter(surface: surface)
        return await presenter.show(number: number, body: body)
    }

    private func show(number: String?, body: String) async -> Bool {
        guard !Task.isCancelled else { return false }
        guard surface.canSendText() else { return false }
        guard let root = surface.root() else { return false }

        Self.live.insert(self)   // stay alive until didFinish dismisses the sheet
        let composer = surface.makeComposer(number, body, self)

        // The rider asked for it by voice: it opens during a crash incident too.
        // A composer the gate closes never hears didFinish: let go of it then.
        let shown = await Self.presentSheet(composer, from: root, gate: surface.gate, riderAsked: true,
                                            onClosedByGate: { [weak self] in
                                                if let self { Self.live.remove(self) }
                                            })
        if !shown { Self.live.remove(self) }   // no sheet, so no didFinish will come
        return shown
    }

    /// Presents `sheet` from the end of root's presented chain and says whether
    /// it is showing. Always returns: UIKit refuses to present from a controller
    /// that is already presenting or on its way out, or that is off screen, and
    /// then never runs the completion, so after `timeout` the answer is whether
    /// the sheet actually got a presenter. `presenting` is replaced only by tests.
    static func presentSheet(
        _ sheet: UIViewController,
        from root: UIViewController,
        timeout: TimeInterval = 5,
        gate: PresentationGate = .shared,
        riderAsked: Bool = false,
        onClosedByGate: @escaping () -> Void = {},
        presenting: @escaping @MainActor (_ presenter: UIViewController, _ sheet: AdmittedPresentation, _ completion: @escaping () -> Void) -> Void = {
            $1.present(from: $0, completion: $2)
        }
    ) async -> Bool {
        let top = topmostPresenter(from: root)
        guard !top.isBeingDismissed, !top.isBeingPresented else { return false }
        // Nothing covers a crash incident unless the rider asked for it; the
        // gate closes this sheet if one starts.
        guard let admitted = gate.admit(sheet, riderAsked: riderAsked, onClose: onClosedByGate) else { return false }

        final class Once {
            private var continuation: CheckedContinuation<Bool, Never>?
            init(_ continuation: CheckedContinuation<Bool, Never>) { self.continuation = continuation }
            func resume(_ shown: Bool) {
                continuation?.resume(returning: shown)
                continuation = nil
            }
        }
        let shown = await withCheckedContinuation { continuation in
            let once = Once(continuation)
            presenting(top, admitted) { once.resume(true) }
            DispatchQueue.main.asyncAfter(deadline: .now() + timeout) {
                MainActor.assumeIsolated { once.resume(sheet.presentingViewController != nil) }
            }
        }
        if !shown { gate.release(sheet) }
        return shown
    }

    /// The controller a new sheet can be presented from: the end of the
    /// `presentedViewController` chain.
    static func topmostPresenter(from root: UIViewController) -> UIViewController {
        var top = root
        while let presented = top.presentedViewController { top = presented }
        return top
    }

    func messageComposeViewController(
        _ controller: MFMessageComposeViewController,
        didFinishWith result: MessageComposeResult
    ) {
        controller.dismiss(animated: true)
        surface.gate.release(controller)
        Self.live.remove(self)
    }
}

struct MessageComposer: DeviceActionHandler {
    /// A message the rider must read and tap has no safe use in motion.
    static let maximumSpeedKmh: Double = 5

    private let presenter: MessagePresenting
    private let speedProvider: () -> Double?
    private let resolver: ContactResolving
    /// True while the crash UI is up; see `incidentRule(for:duringIncident:)`.
    private let incidentShowing: () -> Bool

    init(presenter: MessagePresenting, speedProvider: @escaping () -> Double?, resolver: ContactResolving,
         incidentShowing: @escaping () -> Bool = { false }) {
        self.presenter = presenter
        self.speedProvider = speedProvider
        self.resolver = resolver
        self.incidentShowing = incidentShowing
    }

    func perform(_ action: DeviceAction) async -> DeviceActionResult {
        guard case let .smsCompose(name, body) = action else { return .unsupported("action.mismatch") }
        let rule = incidentRule(for: action, duringIncident: incidentShowing())
        // Unknown speed is refused, not allowed: a missing reading is not
        // evidence the bike is stopped. During a crash incident it is let
        // through: a rider who is down often has no speed reading.
        if let speed = speedProvider() {
            guard speed < Self.maximumSpeedKmh else { return .denied("unsafe.speed") }
        } else if rule.unknownSpeedRefuses {
            return .denied("unsafe.speed")
        }
        guard await resolver.isAuthorized(mayAsk: rule.mayAskPermission) else {
            guard !rule.mayAskPermission, !Task.isCancelled else { return .denied("permission.contacts") }
            // During an incident no prompt: the composer opens with the body
            // and the rider picks the recipient.
            _ = await presenter.present(number: nil, body: body)
            return .denied("permission.contacts")
        }
        guard !Task.isCancelled else { return .failed("device.cancelled") }
        guard let number = await resolver.number(matching: name) else { return .failed("contact.notFound") }
        guard !Task.isCancelled else { return .failed("device.cancelled") }
        let presented = await presenter.present(number: number, body: body)
        return presented ? .ok : .failed("compose.dismissed")
    }
}
