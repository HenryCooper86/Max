import SwiftUI

enum GuidanceCardAccessibilityChildPolicy: Equatable {
    case contain
    case ignore
    case combine
}

struct GuidanceCardAccessibilityContract: Equatable {
    let enclosingCardChildren: GuidanceCardAccessibilityChildPolicy
    let navigationSummaryChildren: GuidanceCardAccessibilityChildPolicy

    var keepsMapControlsSeparate: Bool {
        enclosingCardChildren == .contain && navigationSummaryChildren == .ignore
    }
}

let guidanceCardAccessibilityContract = GuidanceCardAccessibilityContract(
    enclosingCardChildren: .contain,
    navigationSummaryChildren: .ignore
)

private let guidanceCardMapHeight: CGFloat = 120
private let guidanceCardStackSpacing: CGFloat = 10
private let guidanceCardVerticalPadding: CGFloat = 14

enum GuidanceCardArrangement: Equatable {
    /// Map beneath the summary. Portrait has the height for it.
    case stacked
    /// Map beside the summary. Landscape's utility column is short and about
    /// as wide as a portrait screen, so the two share its width.
    case sideBySide
}

func guidanceCardArrangement(for layout: HudLayout) -> GuidanceCardArrangement {
    switch layout {
    case .portrait: return .stacked
    case .landscape: return .sideBySide
    }
}

/// Side by side, the map's widest. In the landscape utility column (350-390
/// points) the summary and the map share the width instead, so the maneuver
/// line keeps a readable measure.
private let guidanceCardSideMapWidth: CGFloat = 300

private extension View {
    @ViewBuilder
    func applyingGuidanceCardAccessibilityPolicy(
        _ policy: GuidanceCardAccessibilityChildPolicy
    ) -> some View {
        switch policy {
        case .contain:
            accessibilityElement(children: .contain)
        case .ignore:
            accessibilityElement(children: .ignore)
        case .combine:
            accessibilityElement(children: .combine)
        }
    }
}

/// The live guidance surface, glanceable-first: the next maneuver and its
/// distance dominate; ETA and remaining distance sit below; the route map is
/// secondary. Replaces Spec 1's DestinationCard.
struct GuidanceCard: View {
    let guidance: GuidanceState
    var arrangement: GuidanceCardArrangement = .stacked
    @State private var showingDetails = false
    var onConfirm: (UUID, Bool) -> Void = { _, _ in }
    var music: MusicPlaybackModel? = nil
    var hudCast: HUDCastClient? = nil
    var onDetailsPresentationChanged: (Bool) -> Void = { _ in }

    private var distanceText: String {
        let m = guidance.distanceToManeuverMeters
        return navigationDistance(m, rounding: .towardZero)
    }

    private var etaText: String {
        navigationETA(guidance)
    }

    var body: some View {
        content
            .padding(.vertical, guidanceCardVerticalPadding)
            .padding(.horizontal, Visor.Space.s4 - 2)
            .background(Visor.surface1, in: RoundedRectangle(cornerRadius: Visor.Radius.card, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: Visor.Radius.card, style: .continuous)
                    .strokeBorder(Visor.line, lineWidth: Visor.hairline)
            )
            .frame(maxWidth: arrangement == .stacked ? 420 : .infinity)
            .applyingGuidanceCardAccessibilityPolicy(
                guidanceCardAccessibilityContract.enclosingCardChildren
            )
            .onAppear { if guidance.confirmationID == nil { showingDetails = true } }
            .onChange(of: guidance.confirmationID) { old, new in
                if old != nil && new == nil { showingDetails = true }
                if new != nil { showingDetails = false }
            }
            .onChange(of: showingDetails) { _, presented in onDetailsPresentationChanged(presented) }
            .onDisappear { onDetailsPresentationChanged(false) }
            .gatedSheet(isPresented: $showingDetails) {
                NavigationDetailsView(guidance: guidance, music: music, hudCast: hudCast).presentationDetents([.large])
            }
    }

    @ViewBuilder
    private var content: some View {
        switch arrangement {
        case .stacked:
            VStack(alignment: .leading, spacing: guidanceCardStackSpacing) {
                summaryWithConfirmation
                map
            }
        case .sideBySide:
            HStack(alignment: .center, spacing: guidanceCardStackSpacing) {
                summaryWithConfirmation
                    .frame(maxWidth: .infinity, alignment: .leading)
                map
                    .frame(maxWidth: guidanceCardSideMapWidth)
            }
        }
    }

    private var summaryWithConfirmation: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let id = guidance.confirmationID {
                Text(L("nav.confirmTitle", ("dest", guidance.destinationName)))
                    .visorFont(.body, .semibold).foregroundStyle(Visor.text)
                Text(etaText).visorFont(.subhead, mono: false).foregroundStyle(Visor.textSecondary)
                HStack(spacing: Visor.Space.s2) {
                    Button(L("common.cancel")) { onConfirm(id, false) }
                        .buttonStyle(.visor(.secondary))
                    Button(L("nav.confirmGo")) { onConfirm(id, true) }
                        .buttonStyle(.visor(.primary))
                }
            } else { guidanceSummary }
        }
    }

    private var map: some View {
        routeMap
            .frame(height: guidanceCardMapHeight)
            .clipShape(RoundedRectangle(cornerRadius: Visor.Radius.control, style: .continuous))
            .overlay(alignment: .topTrailing) {
                if guidance.confirmationID == nil {
                    Button { showingDetails = true } label: {
                        Label(L("nav.details"), systemImage: "arrow.up.left.and.arrow.down.right")
                            .visorFont(.footnote, .semibold)
                            .foregroundStyle(Visor.text)
                            .padding(.horizontal, Visor.Space.s3)
                            .frame(minHeight: Visor.hit)
                    }
                    .background(Visor.surface2, in: RoundedRectangle(cornerRadius: Visor.Radius.control, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: Visor.Radius.control, style: .continuous).strokeBorder(Visor.lineStrong, lineWidth: Visor.hairline))
                    .padding(Visor.Space.s1)
                }
            }
    }

    private var guidanceSummary: some View {
        VStack(alignment: .leading, spacing: 10) {
            if guidance.offRoute {
                Text(L("nav.rerouting"))
                    .visorFont(.body, .semibold)
                    .foregroundStyle(Visor.warn)
            } else {
                HStack(spacing: 12) {
                    Image(systemName: navigationManeuverSymbol(guidance.maneuverOriginalInstruction ?? guidance.maneuverInstruction ?? ""))
                        .font(.system(size: 30, weight: .bold))
                        .foregroundStyle(Visor.accent)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(guidance.maneuverInstruction ?? guidance.destinationName)
                            .visorFont(.title, .bold)
                            .foregroundStyle(Visor.text)
                        Text(distanceText)
                            .visorFont(.subhead, .semibold, mono: true)
                            .foregroundStyle(Visor.textSecondary)
                    }
                }
            }

            Text(etaText)
                .visorFont(.footnote, mono: true)
                .foregroundStyle(Visor.textSecondary)
        }
        .applyingGuidanceCardAccessibilityPolicy(
            guidanceCardAccessibilityContract.navigationSummaryChildren
        )
        .accessibilityLabel(guidanceCardAccessibilitySummary(guidance))
        .accessibilityAddTraits(.isStaticText)
    }

    private var routeMap: some View {
        GuidanceMapHost(guidance: guidance)
    }
}

func guidanceCardAccessibilitySummary(_ guidance: GuidanceState) -> String {
    let distance = navigationDistance(guidance.distanceToManeuverMeters, rounding: .towardZero)
    let eta = navigationETA(guidance)
    return L("nav.a11y", ("dest", guidance.destinationName), ("instr", guidance.maneuverInstruction ?? ""),
             ("dist", distance), ("eta", eta))
}
