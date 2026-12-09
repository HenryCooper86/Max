import SwiftUI
import UIKit
import XCTest
@testable import MaxHelmet

/// The keyboard is closed when a crash check-in starts, and the alarm's two
/// buttons are on screen in full right after, on the smallest phone at the
/// largest text size.
@MainActor
final class KeyboardAtCheckInTests: XCTestCase {
    private var relay: LoopbackRelay!
    private var session: AgentSession!
    private var window: UIWindow!

    override func setUp() async throws {
        relay = try LoopbackRelay()
        try await relay.start()
        session = AgentSession()
        try session.prepareSyntheticAudioQA()
        PresentationGate.shared.setIncidentShowing(false)
        // A window in the app's scene, so it can be key and hold the keyboard.
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 320, height: 568)
    }

    override func tearDown() async throws {
        window.isHidden = true
        window = nil
        session.crashController.disarm()
        session.stop()
        session.finishSyntheticAudioQA()
        relay.stop()
        PresentationGate.shared.setIncidentShowing(false)
    }

    private func textInputs(in view: UIView) -> [UIView] {
        var found: [UIView] = []
        if view is UITextField || view is UITextView { found.append(view) }
        for subview in view.subviews { found += textInputs(in: subview) }
        return found
    }

    private func element(labelled label: String, in root: NSObject) -> NSObject? {
        AccessibilityTree.enable()
        if root.accessibilityLabel == label { return root }
        if let elements = root.accessibilityElements as? [NSObject] {
            for element in elements { if let found = self.element(labelled: label, in: element) { return found } }
        }
        let count = root.accessibilityElementCount()
        if count != NSNotFound, count > 0 {
            for index in 0..<count {
                if let child = root.accessibilityElement(at: index) as? NSObject,
                   let found = element(labelled: label, in: child) { return found }
            }
        }
        if let view = root as? UIView {
            for subview in view.subviews { if let found = element(labelled: label, in: subview) { return found } }
        }
        return nil
    }

    private func spin(_ seconds: TimeInterval = 0.3, until condition: () -> Bool = { false }) {
        let deadline = Date().addingTimeInterval(seconds)
        while !condition(), Date() < deadline {
            window.rootViewController?.view.layoutIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        }
    }

    func testTheKeyboardClosesAtTheCheckInAndTheAlarmButtonsShowInFull() async throws {
        session.start(url: relay.agentURL.absoluteString, allowSelfSignedTls: false)
        try await waitUntil("session.start") { self.relay.sessionStarts().count == 1 }
        relay.current?.send(text: #"{"type":"session.started","provider":"mock","mode":"mock","capabilities":{"textInput":true}}"#)
        try await waitUntil("ready") { self.session.state.connection == .ready }

        let model = MainViewModel()
        model.showCaptions = true
        let host = UIHostingController(rootView: AgentScreen(viewModel: model, session: session)
            .environment(\.dynamicTypeSize, .accessibility5))
        window.rootViewController = host
        window.makeKeyAndVisible()
        host.view.frame = window.bounds
        spin(3) { !textInputs(in: host.view).isEmpty }
        let field = try XCTUnwrap(textInputs(in: host.view).first, "the typed input is on screen")
        field.becomeFirstResponder()
        spin(1) { field.isFirstResponder }
        XCTAssertTrue(field.isFirstResponder, "the keyboard is up")

        let crash = session.crashController
        crash.arm()
        crash.handleSimulate()
        spin(2) { !field.isFirstResponder }
        XCTAssertFalse(field.isFirstResponder, "the check-in closes the keyboard")
        session.debugAdvanceCrashClock(by: 15)
        crash.handleTick()
        XCTAssertTrue(isAlarmPhase(session.state.crashPhase))
        spin(1)
        let cancel = try XCTUnwrap(element(labelled: crashAlarmCancelAccessibilityLabel(), in: host.view), "I'm OK")
        let callLabel = L("crash.alarm.call", ("number", EmergencyNumber.current))
        let call = element(labelled: callLabel, in: host.view)
        let bounds = window.bounds
        XCTAssertTrue(bounds.contains(cancel.accessibilityFrame), "I'm OK in full: \(cancel.accessibilityFrame)")
        if let call {
            XCTAssertTrue(bounds.contains(call.accessibilityFrame), "the call button in full: \(call.accessibilityFrame)")
        } else {
            XCTFail("the call button is on screen")
        }
    }
}
