import XCTest
@testable import MaxHelmet

/// The HUD is deliberately allocated from safe-area dimensions and fixed
/// control regions. Intrinsic alert/readout text belongs inside scroll views,
/// never in the arithmetic that protects the sole session Button.
final class AgentScreenLayoutTests: XCTestCase {
    // What the regions under the top bar get on the reference phones: the
    // outer safe area, less AgentScreen's padding, a 44-point top bar and the
    // gap under it (12 in portrait, 8 in landscape).
    private let phone15Portrait = CGSize(width: 350, height: 751 - 28 - 44 - 12)
    private let phoneSEPortrait = CGSize(width: 335, height: 647 - 28 - 44 - 12)
    private let phone15Landscape = CGSize(width: 702, height: 342 - 20 - 44 - 8)
    private let phoneSELandscape = CGSize(width: 635, height: 355 - 20 - 44 - 8)

    private let active = HudLayoutInputs(captionsRequested: true, handsFreeActive: true)

    func testCompactVerticalSpaceSelectsLandscape() {
        XCTAssertEqual(hudLayout(verticalSizeClassIsCompact: true), .landscape)
        XCTAssertEqual(hudLayout(verticalSizeClassIsCompact: false), .portrait)
    }

    // MARK: - deterministic allocation under the top bar

    func testPortraitKeepsTheFullHelmetUnderTheTopBar() {
        // 667: the 240 stage, a 12 gap and 415 of utility, which clears
        // captions' 52 + 96 requirement.
        XCTAssertEqual(
            hudDeterministicAllocation(layout: .portrait, available: phone15Portrait, inputs: active),
            HudDeterministicAllocation(helmetDiameter: 240, utilityViewportHeight: 415, captionsVisible: true)
        )
    }

    func testPortraitDropsCaptionsBeforeTheHelmetOrControls() {
        let se = hudDeterministicAllocation(layout: .portrait, available: phoneSEPortrait, inputs: active)
        // 563: 240 stage + 12 gap + 311 utility.
        XCTAssertEqual(se, HudDeterministicAllocation(helmetDiameter: 240, utilityViewportHeight: 311, captionsVisible: true))

        // Captions need 96 points beyond the 52-point active mute/control
        // minimum, so on a shorter screen they yield instead of hiding either
        // control or shrinking the stage below its floor.
        let short = hudDeterministicAllocation(
            layout: .portrait,
            available: CGSize(width: 335, height: 380),
            inputs: active
        )
        XCTAssertEqual(short, HudDeterministicAllocation(helmetDiameter: 240, utilityViewportHeight: 128, captionsVisible: false))

        // Shorter still, the stage gives way down to its floor so active mute
        // keeps its 52 points.
        let tiny = hudDeterministicAllocation(
            layout: .portrait,
            available: CGSize(width: 335, height: 200),
            inputs: active
        )
        XCTAssertEqual(tiny.helmetDiameter, 136)
        XCTAssertEqual(tiny.utilityViewportHeight, 52)
    }

    func testLandscapeGivesTheRowEverythingUnderTheTopBar() {
        for (name, available) in [("iPhone 15", phone15Landscape), ("iPhone SE", phoneSELandscape)] {
            let allocation = hudDeterministicAllocation(layout: .landscape, available: available, inputs: active)
            XCTAssertEqual(allocation.helmetDiameter, 240, name)
            XCTAssertEqual(allocation.utilityViewportHeight, available.height, name)
            XCTAssertTrue(allocation.captionsVisible, name)
        }
    }

    func testLandscapeHelmetStaysWithinItsWidthColumnOnBothSupportedPhones() {
        for available in [phone15Landscape, phoneSELandscape] {
            for captionsRequested in [false, true] {
                let allocation = hudDeterministicAllocation(
                    layout: .landscape,
                    available: available,
                    inputs: HudLayoutInputs(captionsRequested: captionsRequested, handsFreeActive: true)
                )
                XCTAssertLessThanOrEqual(
                    allocation.helmetDiameter,
                    available.width * 0.42 + 0.01,
                    "helmet exceeded the 0.42 landscape column at \(available), captions=\(captionsRequested)"
                )
            }
        }
    }

    func testTheLandscapeUtilityColumnIsWhatTheStageLeaves() {
        // 702 wide after padding: a 294.84 stage (0.42), 18 of spacing, the rest.
        XCTAssertEqual(hudLandscapeStageWidth(availableWidth: 702, helmetDiameter: 240), 294.84, accuracy: 0.01)
        XCTAssertEqual(hudLandscapeUtilityWidth(availableWidth: 702, helmetDiameter: 240), 389.16, accuracy: 0.01)
        // A stage never narrower than the helmet it holds.
        XCTAssertEqual(hudLandscapeStageWidth(availableWidth: 200, helmetDiameter: 116), 116)
    }

    func testNarrowLandscapePrioritizesTheAccessibleHelmetFloorOverTheWidthCap() {
        let allocation = hudDeterministicAllocation(
            layout: .landscape,
            available: CGSize(width: 200, height: 355),
            inputs: active
        )

        // 200 × 0.42 is only 84 points, but the physical HUD can still fit a
        // 116-point helmet. The semantic session control takes precedence over
        // the usual landscape width proportion on a constrained future device.
        XCTAssertEqual(allocation.helmetDiameter, 116)
        XCTAssertLessThanOrEqual(allocation.utilityViewportHeight, 355)
    }

    /// The top bar grows with Dynamic Type; whatever it takes, the helmet
    /// keeps its floor and nothing is allocated past what is left.
    func testEveryTopBarHeightAndActiveMuteCombinationFits() {
        let fixtures: [(HudLayout, CGSize, CGFloat)] = [
            (.portrait, phone15Portrait, 12), (.portrait, phoneSEPortrait, 12),
            (.landscape, phone15Landscape, 8), (.landscape, phoneSELandscape, 8),
        ]
        for (layout, atDefault, _) in fixtures {
            for extraTopBar in [CGFloat(0), 20, 46, 76] {
                for captionsRequested in [false, true] {
                    for handsFreeActive in [false, true] {
                        let available = CGSize(width: atDefault.width, height: atDefault.height - extraTopBar)
                        let allocation = hudDeterministicAllocation(
                            layout: layout,
                            available: available,
                            inputs: HudLayoutInputs(captionsRequested: captionsRequested, handsFreeActive: handsFreeActive)
                        )
                        let used = layout == .portrait
                            ? allocation.helmetDiameter + HudMetrics.portraitStackGap + allocation.utilityViewportHeight
                            : allocation.utilityViewportHeight
                        let label = "\(layout) \(available)"
                        XCTAssertGreaterThanOrEqual(allocation.helmetDiameter, 116, label)
                        XCTAssertGreaterThanOrEqual(allocation.utilityViewportHeight, 0, label)
                        XCTAssertLessThanOrEqual(used, available.height + 0.01, label)
                    }
                }
            }
        }
    }

    func testCanvasGuardRejectsImpossibleHelmetSizesInsteadOfDrawingThem() {
        XCTAssertEqual(helmetCanvasDiameter(116), 116)
        XCTAssertNil(helmetCanvasDiameter(115))
        XCTAssertNil(helmetCanvasDiameter(-1))
        XCTAssertNil(helmetCanvasDiameter(.infinity))
    }

    // MARK: - crash countdown arithmetic (uptime clock, never wall-clock)

    func testCrashCountdownShowsTheFullWindowAtTheStart() {
        XCTAssertEqual(crashCountdownSeconds(windowS: 30, sinceT: 1000, now: 1000), 30)
    }

    func testCrashCountdownCountsDownAsTimeElapses() {
        XCTAssertEqual(crashCountdownSeconds(windowS: 30, sinceT: 1000, now: 1012), 18)
    }

    func testCrashCountdownClampsToZeroPastExpiry() {
        XCTAssertEqual(crashCountdownSeconds(windowS: 15, sinceT: 1000, now: 1015), 0)
        XCTAssertEqual(crashCountdownSeconds(windowS: 15, sinceT: 1000, now: 9999), 0)
    }
}
