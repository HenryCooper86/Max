import CoreLocation
import SwiftUI
import XCTest
@testable import MaxHelmet

/// The route card sits in the utility column under the pill row. In landscape
/// that column is short (about 270 points under the top bar) but as wide as a
/// portrait screen, so the map goes beside the summary. With a fixed 300-point
/// map the summary was left about 50 points: the maneuver line wrapped a
/// character or two per line and the card grew to 370-460 points, wider than
/// the SE's column. The two now share the width.
final class GuidanceCardLandscapeTests: XCTestCase {
    private let phone15Landscape = CGSize(width: 734, height: 342)
    private let phoneSELandscape = CGSize(width: 667, height: 355)

    private let guidance = GuidanceState(
        destinationName: "上海外滩验证路线",
        polyline: [
            CLLocationCoordinate2D(latitude: 31.2304, longitude: 121.4737),
            CLLocationCoordinate2D(latitude: 31.2320, longitude: 121.4753),
        ],
        currentLocation: CLLocationCoordinate2D(latitude: 31.2304, longitude: 121.4737),
        maneuverInstruction: "沿中山东一路向北",
        distanceToManeuverMeters: 180,
        remainingDistanceMeters: 1_400,
        remainingSeconds: 360,
        offRoute: false
    )

    /// The landscape utility column's width, as HudRegionLayout lays it out:
    /// the outer width less AgentScreen's padding, less the helmet's stage.
    private func landscapeColumnWidth(_ size: CGSize) -> CGFloat {
        let padding = HudMetrics.contentPadding(for: .landscape)
        let width = size.width - padding.leading - padding.trailing
        let height = size.height - padding.top - padding.bottom - HudMetrics.topBarHeight - HudMetrics.landscapeStackGap
        let allocation = hudDeterministicAllocation(
            layout: .landscape,
            available: CGSize(width: width, height: height),
            inputs: HudLayoutInputs(captionsRequested: true, handsFreeActive: true)
        )
        return hudLandscapeUtilityWidth(availableWidth: width, helmetDiameter: allocation.helmetDiameter)
    }

    func testLandscapePutsTheMapBesideTheSummary() {
        XCTAssertEqual(guidanceCardArrangement(for: .landscape), .sideBySide)
    }

    func testPortraitKeepsTheStackedCard() {
        XCTAssertEqual(guidanceCardArrangement(for: .portrait), .stacked)
    }

    /// Side by side in the real column, the 120-point map sets the card's
    /// height (plus its 14 + 14 padding) and the card stays inside the column.
    func testTheLandscapeCardFitsTheUtilityColumnItSitsIn() {
        for (name, size) in [("15", phone15Landscape), ("SE", phoneSELandscape)] {
            let column = landscapeColumnWidth(size)
            let controller = UIHostingController(
                rootView: GuidanceCard(guidance: guidance, arrangement: .sideBySide)
            )
            let rendered = controller.sizeThatFits(in: CGSize(width: column, height: CGFloat.greatestFiniteMagnitude))

            XCTAssertLessThanOrEqual(rendered.height, 120 + 28 + 1, "\(name): column \(column), card \(rendered)")
            XCTAssertLessThanOrEqual(rendered.width, column + 0.5, "\(name): column \(column), card \(rendered)")
        }
    }

    /// On a wider screen the map stops at its designed width and the summary
    /// takes the rest.
    func testTheSideBySideMapStopsAtItsDesignedWidth() {
        let controller = UIHostingController(
            rootView: GuidanceCard(guidance: guidance, arrangement: .sideBySide)
        )
        let rendered = controller.sizeThatFits(in: CGSize(width: 702, height: CGFloat.greatestFiniteMagnitude))

        XCTAssertGreaterThan(rendered.width, 420)
        XCTAssertLessThanOrEqual(rendered.height, 120 + 28 + 1)
    }
}
