import Foundation
import UIKit

protocol URLOpening {
    func open(_ url: URL) async -> Bool
}

struct SystemURLOpener: URLOpening {
    @MainActor
    func open(_ url: URL) async -> Bool {
        guard !Task.isCancelled else { return false }
        return await UIApplication.shared.open(url)
    }
}

/// Dials via `tel:`. Since iOS 10.3 the system always shows its own
/// confirmation alert before connecting, so a successful open means the rider
/// has been *asked*, not that a call is connected. Max must say it is placing
/// the call, never that it has connected one.
/// The relay's Chinese emergency numbers (110/120/122) are dialled as the
/// local emergency number when the phone is known to be elsewhere
/// (EmergencyNumber.numberToDial).
struct CallDialer: DeviceActionHandler {
    private let opener: URLOpening
    private let resolver: ContactResolving
    private let region: () -> String?
    /// True while the crash UI is up; see `incidentRule(for:duringIncident:)`.
    private let incidentShowing: () -> Bool

    init(opener: URLOpening = SystemURLOpener(), resolver: ContactResolving = SystemContactResolver(),
         region: @escaping () -> String? = { EmergencyNumber.currentRegion() },
         incidentShowing: @escaping () -> Bool = { false }) {
        self.opener = opener
        self.resolver = resolver
        self.region = region
        self.incidentShowing = incidentShowing
    }

    /// Turns a number as a person writes it ("138 0013 8000", "+86 138-0013-8000")
    /// into one the dialler accepts: ASCII digits only, with a single leading
    /// "+" kept. `nil` when no digit is left. `Character.isNumber` is not used
    /// because it also accepts "①", "½" and Arabic-Indic digits.
    static func dialableNumber(_ text: String) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let digits = trimmed.filter { ("0"..."9").contains($0) }
        guard !digits.isEmpty else { return nil }
        return trimmed.hasPrefix("+") ? "+" + digits : digits
    }

    func perform(_ action: DeviceAction) async -> DeviceActionResult {
        guard case let .callDial(name, number) = action else { return .unsupported("action.mismatch") }
        let rule = incidentRule(for: action, duringIncident: incidentShowing())

        // A number with nothing in it is no number: the name is what there is to go on.
        var target = number.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
        // Only a number the relay gave can be its emergency number; one looked up from a name is the rider's contact.
        let relayGaveNumber = target != nil
        if target == nil, let name {
            // During an incident no prompt: without contacts access there is no
            // number, and iOS cannot open the dialer without one.
            guard await resolver.isAuthorized(mayAsk: rule.mayAskPermission) else { return .denied("permission.contacts") }
            guard !Task.isCancelled else { return .failed("device.cancelled") }
            guard let resolved = await resolver.number(matching: name) else { return .failed("contact.notFound") }
            target = resolved
        }
        guard !Task.isCancelled else { return .failed("device.cancelled") }
        guard let target, let written = Self.dialableNumber(target) else { return .failed("dial.failed") }
        let dialable = relayGaveNumber ? EmergencyNumber.numberToDial(forRelayNumber: written, region: region()) : written
        guard let url = URL(string: "tel://\(dialable)") else { return .failed("dial.failed") }
        return await opener.open(url) ? .ok : .failed("dial.failed")
    }
}
