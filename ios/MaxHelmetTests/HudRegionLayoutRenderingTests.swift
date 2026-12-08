import SwiftUI
import UIKit
import XCTest
@testable import MaxHelmet

/// Renderer-level contracts for the production HUD region component. These
/// tests inspect actual UIKit scroll views and rendered fixture bounds instead
/// of reasserting the allocator's return values.
@MainActor
final class HudRegionLayoutRenderingTests: XCTestCase {
    private let phone15Portrait = CGSize(width: 390, height: 751)
    private let phone15Landscape = CGSize(width: 734, height: 342)
    private let phoneSEPortrait = CGSize(width: 375, height: 647)
    private let phoneSELandscape = CGSize(width: 667, height: 355)

    private let topBarProbe = "test.topBar"
    private let active = HudLayoutInputs(captionsRequested: true, handsFreeActive: true)

    func testActualHudRegionsKeepHelmetAndViewportStableWhileRenderedContentGrows() {
        var helmetFrames: [CGRect] = []
        var utilityContentHeights: [CGFloat] = []

        // Each fixture changes real rendered utility content (where the
        // banners and the route card live), not an unused loop variable.
        // Taller content must grow the scroll content only.
        for utilityContentHeight in [CGFloat(0), 232, 320, 500] {
            let rendered = render(
                layout: .portrait,
                outerSize: phone15Portrait,
                inputs: active,
                utilityContentHeight: utilityContentHeight
            )
            let helmet = requiredRenderedView(HudAccessibilityID.helmetButton, in: rendered.controller.view)
            let topBar = requiredRenderedView(topBarProbe, in: rendered.controller.view)
            let utilityViewport = requiredScrollView(HudAccessibilityID.utilityViewport, in: rendered.controller.view)

            helmetFrames.append(helmet.convert(helmet.bounds, to: rendered.controller.view))
            utilityContentHeights.append(utilityViewport.contentSize.height)
            XCTAssertEqual(topBar.bounds.height, 44, accuracy: 0.5)
            XCTAssertEqual(helmet.bounds.height, 240, accuracy: 0.5)
            // 723 after padding: 44 top bar, 12 gap, 240 stage, 12 gap, 415 utility.
            XCTAssertEqual(utilityViewport.bounds.height, 415, accuracy: 0.5)
            XCTAssertTrue(utilityViewport.isScrollEnabled)
            XCTAssertNotNil(HudRenderProbe.find(HudAccessibilityID.muteUtility, in: rendered.controller.view))
            XCTAssertNotNil(HudRenderProbe.find(HudAccessibilityID.secondaryAction, in: rendered.controller.view))
            assertRenderedAction(HudAccessibilityID.muteUtility, belongsTo: utilityViewport, in: rendered.controller.view, minimumHeight: 44)
            assertRenderedAction(HudAccessibilityID.secondaryAction, belongsTo: utilityViewport, in: rendered.controller.view)
            XCTAssertEqual(allScrollViews(in: rendered.controller.view).count, 1, "captions must not introduce a nested vertical scroll view")
        }

        XCTAssertEqual(helmetFrames, Array(repeating: helmetFrames[0], count: helmetFrames.count), "the visor never moves")
        XCTAssertGreaterThan(utilityContentHeights[3], utilityContentHeights[0])

        let overflowing = render(
            layout: .portrait,
            outerSize: phone15Portrait,
            inputs: active,
            utilityContentHeight: 500
        )
        let utilityViewport = requiredScrollView(HudAccessibilityID.utilityViewport, in: overflowing.controller.view)
        XCTAssertGreaterThan(utilityViewport.contentSize.height, utilityViewport.bounds.height)
    }

    func testActualHudRegionsUseOuterDeviceSizesAfterProductionPadding() {
        // In landscape the helmet's stage is the whole row, so its rendered
        // height is the row's: everything under the 44-point top bar and its
        // 8-point gap.
        let fixtures: [(String, HudLayout, CGSize, CGSize, CGFloat, CGFloat)] = [
            ("iPhone 15 portrait", .portrait, phone15Portrait, CGSize(width: 350, height: 723), 240, 415),
            ("iPhone SE portrait", .portrait, phoneSEPortrait, CGSize(width: 335, height: 619), 240, 311),
            ("iPhone 15 landscape", .landscape, phone15Landscape, CGSize(width: 702, height: 322), 270, 270),
            ("iPhone SE landscape", .landscape, phoneSELandscape, CGSize(width: 635, height: 335), 283, 283),
        ]

        for (name, layout, outerSize, expectedProposal, expectedStage, expectedUtility) in fixtures {
            let padding = HudMetrics.contentPadding(for: layout)
            XCTAssertEqual(
                CGSize(
                    width: outerSize.width - padding.leading - padding.trailing,
                    height: outerSize.height - padding.top - padding.bottom
                ),
                expectedProposal,
                "\(name): the padding AgentScreen applies"
            )

            let rendered = render(
                layout: layout,
                outerSize: outerSize,
                inputs: active,
                utilityContentHeight: 500
            )
            let helmet = requiredRenderedView(HudAccessibilityID.helmetButton, in: rendered.controller.view)
            let utility = requiredScrollView(HudAccessibilityID.utilityViewport, in: rendered.controller.view)
            XCTAssertEqual(helmet.bounds.height, expectedStage, accuracy: 0.5, "\(name)")
            XCTAssertEqual(utility.bounds.height, expectedUtility, accuracy: 0.5, "\(name)")
            XCTAssertGreaterThanOrEqual(helmet.bounds.height, 116, "\(name)")
        }
    }

    /// At the largest accessibility text size the real top bar is taller than
    /// its 44-point minimum. It used to sit in a 44-point region that could
    /// not scroll, so the wordmark and connection state were cut off; now it
    /// takes its height and the regions under it start below it.
    func testTheRealTopBarGrowsWithDynamicTypeInsteadOfClipping() {
        let state = AgentSession.State()
        for layout in [HudLayout.portrait, .landscape] {
            let outer = layout == .portrait ? phone15Portrait : phone15Landscape
            let rendered = render(
                layout: layout,
                outerSize: outer,
                inputs: active,
                utilityContentHeight: 100,
                dynamicTypeSize: .accessibility5,
                topBar: AnyView(TopBar(state: state))
            )
            let root = rendered.controller.view!
            let topBar = requiredRenderedView(topBarProbe, in: root)
            let helmet = requiredRenderedView(HudAccessibilityID.helmetButton, in: root)
            let utility = requiredScrollView(HudAccessibilityID.utilityViewport, in: root)
            let topBarFrame = topBar.convert(topBar.bounds, to: root)
            let helmetFrame = helmet.convert(helmet.bounds, to: root)

            XCTAssertGreaterThan(topBarFrame.height, 44.5, "\(layout): the top bar must take the height its text needs")
            XCTAssertGreaterThanOrEqual(helmetFrame.minY, topBarFrame.maxY - 0.5, "\(layout): the helmet must start below the top bar, not under it")
            XCTAssertGreaterThanOrEqual(helmet.bounds.height, 116, "\(layout)")
            XCTAssertLessThanOrEqual(
                utility.convert(utility.bounds, to: root).maxY,
                root.bounds.height + 0.5,
                "\(layout): nothing is allocated past the screen"
            )
        }
    }

    func testActiveMuteEnlargesTheUtilityMinimumAndIsReachable() {
        let inactive = HudLayoutInputs(captionsRequested: true, handsFreeActive: false)

        XCTAssertTrue(active.muteUtilityVisible)
        XCTAssertFalse(inactive.muteUtilityVisible)
        XCTAssertGreaterThan(
            hudUtilityViewportMinimum(for: active),
            hudUtilityViewportMinimum(for: inactive),
            "an active mute control has a larger minimum utility region"
        )

        let rendered = render(
            layout: .landscape,
            outerSize: phoneSELandscape,
            inputs: active,
            utilityContentHeight: 500
        )
        let utility = requiredScrollView(HudAccessibilityID.utilityViewport, in: rendered.controller.view)
        assertRenderedAction(HudAccessibilityID.muteUtility, belongsTo: utility, in: rendered.controller.view, minimumHeight: 44)
    }

    func testRenderedGeometryDoesNotDependOnSwiftUIAccessibilityExposure() {
        let rendered = render(
            layout: .portrait,
            outerSize: phone15Portrait,
            inputs: active,
            utilityContentHeight: 500,
            accessibilityHidden: true
        )
        let utility = requiredScrollView(HudAccessibilityID.utilityViewport, in: rendered.controller.view)
        let helmet = requiredRenderedView(HudAccessibilityID.helmetButton, in: rendered.controller.view)
        XCTAssertEqual(helmet.bounds.height, 240, accuracy: 0.5)
        XCTAssertEqual(utility.bounds.height, 415, accuracy: 0.5)
        XCTAssertGreaterThan(utility.contentSize.height, utility.bounds.height)
        XCTAssertEqual(allScrollViews(in: rendered.controller.view).count, 1)
        assertRenderedAction(HudAccessibilityID.muteUtility, belongsTo: utility, in: rendered.controller.view, minimumHeight: 44)
    }

    private func render(
        layout: HudLayout,
        outerSize: CGSize,
        inputs: HudLayoutInputs,
        utilityContentHeight: CGFloat,
        accessibilityHidden: Bool = false,
        dynamicTypeSize: DynamicTypeSize = .large,
        topBar: AnyView? = nil
    ) -> RenderedHud {
        let probe = topBarProbe
        let root = AnyView(
            HudRegionLayout(
                layout: layout,
                inputs: inputs,
                topBar: {
                    (topBar ?? AnyView(Text("Max").frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)))
                        .background(HudRenderProbe(identifier: probe))
                },
                helmetContent: { _ in
                    Button("开始或停止免提") {}
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .contentShape(Rectangle())
                        .background(HudRenderProbe(identifier: HudAccessibilityID.helmetButton))
                },
                utilityContent: { _ in
                    VStack(alignment: .leading, spacing: 8) {
                        Text("会话状态")
                        Color.clear.frame(height: utilityContentHeight)
                        if inputs.muteUtilityVisible {
                            Button("静音") {}
                                .frame(minHeight: 44)
                                .accessibilityIdentifier(HudAccessibilityID.muteUtility)
                                .background(HudRenderProbe(identifier: HudAccessibilityID.muteUtility))
                        }
                        Button("设置") {}
                            .accessibilityIdentifier(HudAccessibilityID.secondaryAction)
                            .background(HudRenderProbe(identifier: HudAccessibilityID.secondaryAction))
                    }
                    .background(HudRenderProbe(identifier: HudAccessibilityID.utilityViewport))
                }
            )
            // This is the same outer padding AgentScreen applies before the
            // production component receives its proposal.
            .padding(HudMetrics.contentPadding(for: layout))
            .accessibilityHidden(accessibilityHidden)
            .environment(\.dynamicTypeSize, dynamicTypeSize)
        )
        let controller = UIHostingController(rootView: root)
        let window = UIWindow(frame: CGRect(origin: .zero, size: outerSize))
        window.rootViewController = controller
        window.makeKeyAndVisible()
        controller.view.frame = window.bounds
        // The fixtures are HUD-safe outer rectangles. A newly created window
        // otherwise injects the simulator's status-bar inset a second time;
        // this public UIKit test-host setting removes only that host artifact.
        let systemSafeArea = controller.view.safeAreaInsets
        controller.additionalSafeAreaInsets = UIEdgeInsets(
            top: -systemSafeArea.top,
            left: -systemSafeArea.left,
            bottom: -systemSafeArea.bottom,
            right: -systemSafeArea.right
        )
        controller.view.setNeedsLayout()
        controller.view.layoutIfNeeded()
        HudRenderProbe.waitForLayout(HudAccessibilityID.utilityViewport, in: controller.view)
        controller.view.layoutIfNeeded()
        return RenderedHud(window: window, controller: controller)
    }

    private func requiredScrollView(_ identifier: String, in root: UIView) -> UIScrollView {
        guard let scrollView = HudRenderProbe.scrollView(identifier, in: root) else {
            XCTFail("Missing physical UIScrollView for fixture \(identifier): \(viewTree(root))")
            return UIScrollView()
        }
        return scrollView
    }

    private func requiredRenderedView(_ identifier: String, in root: UIView) -> UIView {
        guard let view = HudRenderProbe.find(identifier, in: root) else {
            XCTFail("Missing rendered fixture \(identifier): \(viewTree(root))")
            return UIView()
        }
        return view
    }

    private func allScrollViews(in root: UIView) -> [UIScrollView] {
        let here = (root as? UIScrollView).map { [$0] } ?? []
        return here + root.subviews.flatMap(allScrollViews)
    }

    private func assertRenderedAction(_ identifier: String, belongsTo viewport: UIScrollView, in root: UIView, minimumHeight: CGFloat = 1) {
        let action = requiredRenderedView(identifier, in: root)
        XCTAssertTrue(HudRenderProbe.scrollView(identifier, in: root) === viewport)
        XCTAssertGreaterThan(action.bounds.width, 0, identifier)
        XCTAssertGreaterThanOrEqual(action.bounds.height, minimumHeight, identifier)
        let contentFrame = action.convert(action.bounds, to: viewport)
        XCTAssertGreaterThanOrEqual(contentFrame.minY, -0.5, identifier)
        XCTAssertLessThanOrEqual(contentFrame.maxY, viewport.contentSize.height + 0.5, identifier)
        viewport.scrollRectToVisible(contentFrame, animated: false)
        viewport.layoutIfNeeded()
        let visibleFrame = action.convert(action.bounds, to: root)
            .intersection(viewport.convert(viewport.bounds, to: root))
        XCTAssertGreaterThanOrEqual(visibleFrame.height, minimumHeight - 0.5, "\(identifier) must be reachable by scrolling")
    }

    private func viewTree(_ root: UIView) -> String {
        let label = "\(type(of: root))(frame: \(root.frame), id: \(root.accessibilityIdentifier ?? "nil"), children: \(root.subviews.count))"
        return ([label] + root.subviews.map(viewTree)).joined(separator: " | ")
    }
}

private struct RenderedHud {
    let window: UIWindow
    let controller: UIViewController
}
