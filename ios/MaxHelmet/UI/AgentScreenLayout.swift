import CoreGraphics
import SwiftUI

/// How the HUD arranges itself for the space it has.
enum HudLayout {
    case portrait
    /// Phone held sideways: helmet beside the utility/readout region.
    case landscape
}

enum HudMetrics {
    /// Height of the hero stage (the Visor lens plus its vignette); it never
    /// grows past this. The lens itself is a 2.4:1 capsule that spans the stage
    /// width, so the stage is far shorter than it is wide.
    static let helmetMaxDiameter: CGFloat = 240
    /// The minimum visible and tappable diameter for the sole session control.
    static let helmetMinDiameter: CGFloat = 116

    /// The top status strip's minimum height. It sizes itself above the
    /// allocated regions, so larger Dynamic Type grows it instead of clipping.
    static let topBarHeight: CGFloat = 44
    /// Active mute is at least 44 points; this adds its normal breathing room.
    static let utilityViewportMinimum: CGFloat = 52
    /// A useful captions card needs at least two turns beyond utility controls.
    static let captionsMinimumRoom: CGFloat = 96
    /// The gap under the top bar, and in portrait the one between the helmet
    /// and the utility region. Fixed view hierarchy gaps, not measured content.
    static let portraitStackGap: CGFloat = 12
    static let landscapeStackGap: CGFloat = 8
    /// Between the helmet column and the utility column in landscape.
    static let landscapeColumnSpacing: CGFloat = 18
    /// Width / height of the Visor lens.
    static let visorAspect: CGFloat = 2.4
    /// Share of width reserved for the hero stage in landscape.
    static let landscapeHelmetColumn: CGFloat = 0.42

    /// AgentScreen applies this padding outside its layout GeometryReader.
    /// The pure allocation therefore receives this smaller proposal, not an
    /// outer safe-area/window size.
    static func contentPadding(for layout: HudLayout) -> EdgeInsets {
        switch layout {
        case .portrait:
            return EdgeInsets(top: 10, leading: 20, bottom: 18, trailing: 20)
        case .landscape:
            return EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16)
        }
    }
}

/// Inputs that may select visibility, but deliberately contain no intrinsic
/// alert, captions, or readout measurement. Those views scroll within their
/// allocated regions instead of feeding geometry back to the parent. Safety
/// banners and the route card live in the utility region under the pill row,
/// so they change nothing here: the visor never moves for them.
struct HudLayoutInputs: Equatable {
    let captionsRequested: Bool
    let handsFreeActive: Bool
    /// The keyboard is up over the chat: the card must stay (it holds the field being typed in), so the
    /// helmet gives way to its minimum and the card takes the room.
    var typing = false

    /// The mute utility is distinct from the session Button and only exists
    /// for a real active session. It alters the minimum utility space because
    /// its reachable 44-point target must fit in the scroll region.
    var muteUtilityVisible: Bool { handsFreeActive }
}

/// The complete, deterministic set of frames AgentScreen applies under the
/// top bar.
struct HudDeterministicAllocation: Equatable {
    let helmetDiameter: CGFloat
    let utilityViewportHeight: CGFloat
    let captionsVisible: Bool
}

/// Landscape whenever vertical space is compact. This remains UIKit-free so
/// all allocation behavior is unit-testable.
func hudLayout(verticalSizeClassIsCompact: Bool) -> HudLayout {
    verticalSizeClassIsCompact ? .landscape : .portrait
}

/// The fixed minimum that leaves active mute's 44-point target reachable.
func hudUtilityViewportMinimum(for inputs: HudLayoutInputs) -> CGFloat {
    inputs.muteUtilityVisible ? HudMetrics.utilityViewportMinimum : 0
}

/// The landscape hero column: the documented share of the width, never
/// narrower than the helmet it holds.
func hudLandscapeStageWidth(availableWidth: CGFloat, helmetDiameter: CGFloat) -> CGFloat {
    max(helmetDiameter, availableWidth * HudMetrics.landscapeHelmetColumn)
}

/// The width the landscape utility column (readout, banners, route card) gets.
func hudLandscapeUtilityWidth(availableWidth: CGFloat, helmetDiameter: CGFloat) -> CGFloat {
    max(0, availableWidth
        - hudLandscapeStageWidth(availableWidth: availableWidth, helmetDiameter: helmetDiameter)
        - HudMetrics.landscapeColumnSpacing)
}

/// Allocates safe HUD regions under the top bar without asking SwiftUI to
/// measure any text.
///
/// Utility content may be arbitrarily tall at Dynamic Type sizes; it gets a
/// finite ScrollView viewport. Captions are optional utility content and yield
/// before the helmet's semantic 116-point Button does.
func hudDeterministicAllocation(
    layout: HudLayout,
    available: CGSize,
    inputs: HudLayoutInputs
) -> HudDeterministicAllocation {
    let height = max(0, available.height)
    let utilityMinimum = hudUtilityViewportMinimum(for: inputs)

    switch layout {
    case .portrait:
        let helmet = inputs.typing && inputs.captionsRequested
            ? HudMetrics.helmetMinDiameter
            : min(
                HudMetrics.helmetMaxDiameter,
                max(HudMetrics.helmetMinDiameter, height - HudMetrics.portraitStackGap - utilityMinimum)
            )
        let utility = max(0, height - helmet - HudMetrics.portraitStackGap)
        let captionsVisible = inputs.captionsRequested
            && (inputs.typing || utility >= utilityMinimum + HudMetrics.captionsMinimumRoom)

        return HudDeterministicAllocation(
            helmetDiameter: helmet,
            utilityViewportHeight: utility,
            captionsVisible: captionsVisible
        )

    case .landscape:
        let widthCap = available.width * HudMetrics.landscapeHelmetColumn
        // A very narrow future device still gets the accessible floor. Current
        // supported phones permit the documented 0.42 cap.
        let horizontalHelmetCap = max(HudMetrics.helmetMinDiameter, widthCap)
        let helmet = min(
            HudMetrics.helmetMaxDiameter,
            max(HudMetrics.helmetMinDiameter, min(height, horizontalHelmetCap))
        )
        let captionsVisible = inputs.captionsRequested
            && (inputs.typing || height >= utilityMinimum + HudMetrics.captionsMinimumRoom)

        return HudDeterministicAllocation(
            helmetDiameter: helmet,
            utilityViewportHeight: height,
            captionsVisible: captionsVisible
        )
    }
}

/// The Canvas never receives a degenerate size. Layout provides a valid value;
/// this guard is defense in depth for any future direct HelmetVisual caller.
func helmetCanvasDiameter(_ diameter: CGFloat) -> CGFloat? {
    guard diameter.isFinite,
          diameter >= HudMetrics.helmetMinDiameter,
          diameter <= HudMetrics.helmetMaxDiameter
    else { return nil }
    return diameter
}

enum HudAccessibilityID {
    static let utilityViewport = "hud.utilityViewport"
    static let helmetButton = "hud.helmetButton"
    static let guidanceMapAction = "hud.guidanceMapAction"
    static let muteUtility = "hud.muteUtility"
    static let secondaryAction = "hud.secondaryAction"
}

/// The production layout boundary: the top bar, the helmet frame, the utility
/// `ScrollView` and their accessibility regions are shared by AgentScreen and
/// renderer tests. The top bar takes the height its text needs (it grows with
/// Dynamic Type rather than clipping); the regions under it are allocated
/// from what is left, so content can grow without feeding intrinsic geometry
/// into the allocation.
struct HudRegionLayout<TopBarContent: View, HelmetContent: View, UtilityContent: View>: View {
    let layout: HudLayout
    let inputs: HudLayoutInputs
    @ViewBuilder let topBar: () -> TopBarContent
    /// Receives the hero stage's size: full available width in portrait, the
    /// landscape column in landscape, and the allocated height.
    @ViewBuilder let helmetContent: (_ stage: CGSize) -> HelmetContent
    @ViewBuilder let utilityContent: (_ captionsVisible: Bool) -> UtilityContent
    /// When this changes to a new non-nil value the utility region scrolls
    /// back to its top, where something urgent (the crash check-in) just
    /// appeared.
    var utilityTopRequest: AnyHashable? = nil

    var body: some View {
        VStack(spacing: 0) {
            topBar()
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
                .frame(height: layout == .portrait ? HudMetrics.portraitStackGap : HudMetrics.landscapeStackGap)
            regions
        }
    }

    private var regions: some View {
        GeometryReader { proxy in
            // AgentScreen owns the outer padding and the top bar sits above
            // this reader, so its proposal is exactly what the regions have.
            let available = proxy.size
            let allocation = hudDeterministicAllocation(
                layout: layout,
                available: available,
                inputs: inputs
            )

            Group {
                switch layout {
                case .portrait:
                    VStack(spacing: 0) {
                        helmetContent(CGSize(width: available.width, height: allocation.helmetDiameter))
                            .frame(width: available.width, height: allocation.helmetDiameter)
                            .accessibilityIdentifier(HudAccessibilityID.helmetButton)
                        Spacer(minLength: 0).frame(height: HudMetrics.portraitStackGap)
                        utilityViewport(
                            height: allocation.utilityViewportHeight,
                            captionsVisible: allocation.captionsVisible
                        )
                    }
                case .landscape:
                    HStack(spacing: HudMetrics.landscapeColumnSpacing) {
                        let stageWidth = hudLandscapeStageWidth(
                            availableWidth: available.width,
                            helmetDiameter: allocation.helmetDiameter
                        )
                        helmetContent(CGSize(width: stageWidth, height: allocation.utilityViewportHeight))
                        .frame(
                            width: stageWidth,
                            height: allocation.utilityViewportHeight,
                            alignment: .center
                        )
                        .accessibilityIdentifier(HudAccessibilityID.helmetButton)
                        utilityViewport(
                            height: allocation.utilityViewportHeight,
                            captionsVisible: allocation.captionsVisible
                        )
                        .frame(width: hudLandscapeUtilityWidth(
                            availableWidth: available.width,
                            helmetDiameter: allocation.helmetDiameter
                        ))
                    }
                    .frame(height: allocation.utilityViewportHeight)
                }
            }
            .frame(width: available.width, height: available.height)
        }
    }

    private func utilityViewport(height: CGFloat, captionsVisible: Bool) -> some View {
        ScrollViewReader { reader in
            ScrollView(.vertical) {
                VStack(spacing: 0) {
                    Color.clear.frame(height: 0).id(HudUtilityTopAnchor.id)
                    utilityContent(captionsVisible)
                        // A scroll view proposes no height to its content, so a
                        // child that wants "the rest of the region" (the captions
                        // card) reads the granted height from here.
                        .environment(\.hudUtilityViewportHeight, height)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        // Offer the whole region, so content that wants to sit at
                        // the bottom can reach it instead of being top-aligned with
                        // a dead band beneath. Taller content still grows and
                        // scrolls, since this is a minimum rather than a fixed size.
                        .frame(minHeight: height, alignment: .top)
                }
            }
            .scrollIndicators(.automatic)
            .onChange(of: utilityTopRequest) { _, request in
                if request != nil { withAnimation { reader.scrollTo(HudUtilityTopAnchor.id, anchor: .top) } }
            }
        }
        .frame(height: height)
        .accessibilityIdentifier(HudAccessibilityID.utilityViewport)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(L("a11y.utility.label"))
        .accessibilityHint(L("a11y.utility.hint"))
    }
}

private enum HudUtilityTopAnchor {
    static let id = "hud.utility.top"
}

private struct HudUtilityViewportHeightKey: EnvironmentKey {
    static let defaultValue: CGFloat? = nil
}

extension EnvironmentValues {
    /// Height the HUD granted the utility region, when inside one.
    var hudUtilityViewportHeight: CGFloat? {
        get { self[HudUtilityViewportHeightKey.self] }
        set { self[HudUtilityViewportHeightKey.self] = newValue }
    }
}
