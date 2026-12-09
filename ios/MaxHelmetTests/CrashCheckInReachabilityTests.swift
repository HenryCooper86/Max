import SwiftUI
import UIKit
import XCTest
@testable import MaxHelmet

/// The crash check-in asks the rider to answer within seconds. Its banner must
/// be on screen without scrolling, even on the smallest phone at the largest
/// accessibility text size, where the readout, the controls and other banners
/// fill the utility region on their own.
@MainActor
final class CrashCheckInReachabilityTests: XCTestCase {
    func testTheCheckInBannerIsVisibleOnASmallPhoneAtTheLargestTextSize() throws {
        // On before the screen is built, so SwiftUI builds the banner's element with the view
        // instead of only after something first asks for it.
        AccessibilityTree.enable()
        let session = AgentSession()
        let crash = session.crashController
        crash.arm()
        defer { crash.disarm() }
        crash.handleSimulate()
        guard case .checkIn = session.state.crashPhase else { return XCTFail("the check-in started") }

        let model = MainViewModel()
        model.relaySetupRequired = true   // one more banner in the column
        let root = AgentScreen(viewModel: model, session: session)
            .environment(\.dynamicTypeSize, .accessibility5)
        let controller = UIHostingController(rootView: root)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 568))
        window.rootViewController = controller
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        controller.view.frame = window.bounds
        // A busy CI simulator can take seconds to lay out the largest text size; the loop
        // stops as soon as the banner is there, so the limit costs nothing when it is quick.
        let deadline = Date().addingTimeInterval(10)
        var banner: NSObject?
        while banner == nil, Date() < deadline {
            controller.view.layoutIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
            banner = accessibilityElement(labelPrefix: L("crash.banner.a11y", ("n", "")).prefix(8), in: controller.view)
        }
        let element = try XCTUnwrap(banner, "the check-in banner is in the accessibility tree")
        let frame = element.accessibilityFrame
        let scroll = try XCTUnwrap(
            scrollViews(in: controller.view).first { $0.convert($0.bounds, to: nil).contains(CGPoint(x: frame.midX, y: frame.minY + 1)) },
            "the banner sits in the utility region"
        )
        let visible = scroll.convert(scroll.bounds, to: nil).intersection(window.bounds)
        XCTAssertGreaterThanOrEqual(frame.minY, visible.minY - 0.5, "its top is not scrolled away")
        XCTAssertGreaterThanOrEqual(
            frame.intersection(visible).height, 44,
            "at least a full 44-point target of \"I'm OK\" shows without scrolling: \(frame) in \(visible)"
        )
    }

    private func accessibilityElement(labelPrefix: Substring, in root: NSObject) -> NSObject? {
        AccessibilityTree.enable()
        if let label = root.accessibilityLabel, label.hasPrefix(labelPrefix) { return root }
        if let elements = root.accessibilityElements as? [NSObject] {
            for element in elements {
                if let found = accessibilityElement(labelPrefix: labelPrefix, in: element) { return found }
            }
        }
        let count = root.accessibilityElementCount()
        if count != NSNotFound, count > 0 {
            for index in 0..<count {
                if let element = root.accessibilityElement(at: index) as? NSObject,
                   let found = accessibilityElement(labelPrefix: labelPrefix, in: element) { return found }
            }
        }
        if let view = root as? UIView {
            for subview in view.subviews {
                if let found = accessibilityElement(labelPrefix: labelPrefix, in: subview) { return found }
            }
        }
        return nil
    }

    private func scrollViews(in root: UIView) -> [UIScrollView] {
        ((root as? UIScrollView).map { [$0] } ?? []) + root.subviews.flatMap(scrollViews)
    }
}
