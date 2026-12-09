import SwiftUI
import UIKit
import XCTest
@testable import MaxHelmet

/// The notice that an emergency contact may not know the rider is safe shows
/// what happened, and its dismiss control shows and says its own name: the
/// rider may be wearing gloves or using VoiceOver. The control closes the
/// notice; the cancel it is about goes on being sent.
@MainActor
final class CrashCancelNoticeTests: XCTestCase {
    func testTheNoticeShowsItsTextAndItsDismissControlIsNamedAndWorks() async throws {
        let text = CrashController.Lines().cancelUnconfirmed
        let dismiss = L("crash.cancel.notice.dismiss")
        var dismissed = 0
        let controller = UIHostingController(
            rootView: CrashCancelNotice(text: text, serial: 1) { dismissed += 1 }
                .environment(\.dynamicTypeSize, .large)
        )
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 568))
        window.rootViewController = controller
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        controller.view.frame = window.bounds
        var notice: NSObject?
        var control: NSObject?
        try await waitUntil("the notice and its dismiss control are in the accessibility tree") {
            controller.view.layoutIfNeeded()
            notice = self.element(labelled: text, in: controller.view)
            control = self.element(labelled: dismiss, in: controller.view)
            return notice != nil && control != nil
        }
        let found = elements(in: controller.view).compactMap(\.accessibilityLabel)
        XCTAssertEqual(try XCTUnwrap(notice, "the notice; found: \(found)").accessibilityLabel, text,
                       "what is read out is what happened")
        let button = try XCTUnwrap(control, "the dismiss control under its own name; found: \(found)")
        XCTAssertTrue(button.accessibilityTraits.contains(.button), "it is announced as a button")
        XCTAssertGreaterThan(button.accessibilityFrame.width, 44, "it shows its words, not a bare icon target")
        XCTAssertTrue(button.accessibilityActivate(), "it can be activated")
        XCTAssertEqual(dismissed, 1, "activating it closes the notice")
    }

    private func element(labelled label: String, in root: NSObject) -> NSObject? {
        elements(in: root).first { $0.accessibilityLabel == label }
    }

    /// Every object in the accessibility tree, depth first.
    private func elements(in root: NSObject) -> [NSObject] {
        AccessibilityTree.enable()
        var all = [root]
        if let explicit = root.accessibilityElements as? [NSObject] { all += explicit.flatMap { elements(in: $0) } }
        let count = root.accessibilityElementCount()
        if count != NSNotFound, count > 0 {
            for index in 0..<count {
                if let element = root.accessibilityElement(at: index) as? NSObject { all += elements(in: element) }
            }
        }
        if let view = root as? UIView { all += view.subviews.flatMap { elements(in: $0) } }
        return all
    }
}
