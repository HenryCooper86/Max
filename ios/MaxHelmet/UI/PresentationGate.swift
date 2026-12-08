import PhotosUI
import SwiftUI
import UIKit

/// The one way the app presents anything over the HUD: sheets, alerts,
/// confirmation dialogs, and UIKit controllers presented by hand.
///
/// From a crash check-in to its resolution nothing may cover the crash screen
/// (the check-in banner, the alarm and its "I'm OK" and call buttons). When an
/// incident starts the gate closes: everything it admitted is closed, and
/// nothing opens until the incident is over. Nothing closed is restored
/// afterwards; the rider opens again what they want.
///
/// One exception: the message composer the rider asked for by voice opens
/// during an incident (a rider who cannot reach the phone says "text my
/// wife"), as the dialer does; see `admit(_:riderAsked:)`.
///
/// The keyboard goes too, and nothing focuses a text field during an
/// incident; the app has no `Menu` (its open menu would swallow the first tap
/// on the alarm and cannot be closed): choices are confirmation dialogs here.
///
/// System prompts the app does not present cannot be closed or held back by
/// it: the permission prompts (microphone, location, camera, contacts, photo
/// library, media library) and the call confirmation iOS shows for a `tel:`
/// link.
@MainActor
final class PresentationGate: ObservableObject {
    static let shared = PresentationGate()

    /// True from check-in to resolution: nothing may be presented.
    @Published private(set) var isClosed = false

    /// Closers for what was presented through UIKit, by controller.
    private var uikitClosers: [ObjectIdentifier: () -> Void] = [:]
    /// Ends text input. Replaced only by tests.
    var dismissKeyboard: () -> Void = {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }

    init() {}

    /// The crash UI appeared (check-in, alarm, escalated) or went away.
    func setIncidentShowing(_ showing: Bool) {
        guard showing != isClosed else { return }
        isClosed = showing
        guard showing else { return }
        dismissKeyboard()
        let closers = uikitClosers
        uikitClosers.removeAll()
        for close in closers.values { close() }
    }

    /// `controller`, admitted to be presented now, or nil. What is admitted
    /// is the only thing that can present it: the app never calls UIKit's
    /// `present` itself. The gate closes it if an incident starts while it is
    /// up. `riderAsked` is only for what the rider asked for by voice: it
    /// opens during an incident too. `onClose` runs when the gate closes it,
    /// which its own dismissal callbacks never hear of.
    func admit(_ controller: UIViewController, riderAsked: Bool = false,
               onClose: @escaping () -> Void = {}) -> AdmittedPresentation? {
        guard !isClosed || riderAsked else { return nil }
        uikitClosers[ObjectIdentifier(controller)] = { [weak controller] in
            controller?.presentingViewController?.dismiss(animated: true)
            onClose()
        }
        return AdmittedPresentation(controller: controller)
    }

    /// `controller` was dismissed by its own means.
    func release(_ controller: UIViewController) {
        uikitClosers[ObjectIdentifier(controller)] = nil
    }
}

/// A controller the gate admitted, and the one way to put it on screen.
@MainActor
struct AdmittedPresentation {
    let controller: UIViewController

    fileprivate init(controller: UIViewController) { self.controller = controller }

    /// Presents the admitted controller from `presenter`.
    func present(from presenter: UIViewController, animated: Bool = true, completion: (() -> Void)? = nil) {
        presenter.present(controller, animated: animated, completion: completion)
    }
}

/// Keeps a presentation's state in line with the gate: an incident starting
/// closes it, and a request to open it during one is refused, so nothing
/// comes back on its own when the incident is over.
private struct PresentationGateEnforcer: ViewModifier {
    @ObservedObject var gate: PresentationGate
    let isPresented: Binding<Bool>

    func body(content: Content) -> some View {
        content
            .onAppear { if gate.isClosed, isPresented.wrappedValue { isPresented.wrappedValue = false } }
            .onChange(of: gate.isClosed) { _, closed in
                if closed, isPresented.wrappedValue { isPresented.wrappedValue = false }
            }
            .onChange(of: isPresented.wrappedValue) { _, shown in
                if shown, gate.isClosed { isPresented.wrappedValue = false }
            }
    }
}

private struct PresentationGateFocusEnforcer: ViewModifier {
    @ObservedObject var gate: PresentationGate
    let focused: FocusState<Bool>.Binding

    func body(content: Content) -> some View {
        content
            .onChange(of: gate.isClosed) { _, closed in
                if closed, focused.wrappedValue { focused.wrappedValue = false }
            }
            .onChange(of: focused.wrappedValue) { _, isFocused in
                if isFocused, gate.isClosed { focused.wrappedValue = false }
            }
    }
}

@MainActor
private func gated(_ isPresented: Binding<Bool>, by gate: PresentationGate) -> Binding<Bool> {
    Binding(
        get: { isPresented.wrappedValue && !gate.isClosed },
        set: { shown in if !shown || !gate.isClosed { isPresented.wrappedValue = shown } }
    )
}

@MainActor
private func presence<Item>(_ item: Binding<Item?>) -> Binding<Bool> {
    Binding(
        get: { item.wrappedValue != nil },
        set: { if !$0 { item.wrappedValue = nil } }
    )
}

extension View {
    func gatedSheet<Sheet: View>(
        isPresented: Binding<Bool>,
        gate: PresentationGate = .shared,
        @ViewBuilder content: @escaping () -> Sheet
    ) -> some View {
        modifier(PresentationGateEnforcer(gate: gate, isPresented: isPresented))
            .sheet(isPresented: gated(isPresented, by: gate), content: content)
    }

    func gatedSheet<Item: Identifiable, Sheet: View>(
        item: Binding<Item?>,
        gate: PresentationGate = .shared,
        @ViewBuilder content: @escaping (Item) -> Sheet
    ) -> some View {
        modifier(PresentationGateEnforcer(gate: gate, isPresented: presence(item)))
            .sheet(
                item: Binding(
                    get: { gate.isClosed ? nil : item.wrappedValue },
                    set: { next in if next == nil || !gate.isClosed { item.wrappedValue = next } }
                ),
                content: content
            )
    }

    func gatedAlert<Actions: View, Message: View>(
        _ title: String,
        isPresented: Binding<Bool>,
        gate: PresentationGate = .shared,
        @ViewBuilder actions: () -> Actions,
        @ViewBuilder message: () -> Message
    ) -> some View {
        modifier(PresentationGateEnforcer(gate: gate, isPresented: isPresented))
            .alert(title, isPresented: gated(isPresented, by: gate), actions: actions, message: message)
    }

    func gatedConfirmationDialog<Actions: View, Message: View>(
        _ title: String,
        isPresented: Binding<Bool>,
        titleVisibility: Visibility = .automatic,
        gate: PresentationGate = .shared,
        @ViewBuilder actions: () -> Actions,
        @ViewBuilder message: () -> Message
    ) -> some View {
        modifier(PresentationGateEnforcer(gate: gate, isPresented: isPresented))
            .confirmationDialog(
                title, isPresented: gated(isPresented, by: gate), titleVisibility: titleVisibility,
                actions: actions, message: message
            )
    }

    func gatedPhotosPicker(
        isPresented: Binding<Bool>,
        selection: Binding<PhotosPickerItem?>,
        matching filter: PHPickerFilter,
        gate: PresentationGate = .shared
    ) -> some View {
        modifier(PresentationGateEnforcer(gate: gate, isPresented: isPresented))
            .photosPicker(isPresented: gated(isPresented, by: gate), selection: selection,
                          matching: filter, photoLibrary: .shared())
    }

    /// A text field's focus, kept off during an incident: the keyboard would
    /// push the alarm's buttons off screen.
    func gatedFocus(_ focused: FocusState<Bool>.Binding, gate: PresentationGate = .shared) -> some View {
        modifier(PresentationGateFocusEnforcer(gate: gate, focused: focused))
    }

    func gatedConfirmationDialog<Actions: View>(
        _ title: String,
        isPresented: Binding<Bool>,
        titleVisibility: Visibility = .automatic,
        gate: PresentationGate = .shared,
        @ViewBuilder actions: () -> Actions
    ) -> some View {
        modifier(PresentationGateEnforcer(gate: gate, isPresented: isPresented))
            .confirmationDialog(
                title, isPresented: gated(isPresented, by: gate), titleVisibility: titleVisibility,
                actions: actions
            )
    }
}

/// A link out of the app. During an incident nothing of the app's that leaves
/// it is there to tap (only the crash screen's own call button is): the link
/// is taken away until the incident is over.
struct GatedLink: View {
    let title: String
    let destination: URL
    @ObservedObject var gate: PresentationGate

    init(title: String, destination: URL, gate: PresentationGate = .shared) {
        self.title = title
        self.destination = destination
        self.gate = gate
    }

    var body: some View {
        if !gate.isClosed {
            Link(title, destination: destination)
        }
    }
}

