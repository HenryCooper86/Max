import SwiftUI

/// Lays its children out in centered rows and wraps onto a new row when one does not fit.
struct CenteredFlowLayout: Layout {
    var spacing: CGFloat = Visor.Space.s2

    private func rows(_ subviews: Subviews, width: CGFloat) -> [[Int]] {
        var rows: [[Int]] = [[]]
        var used: CGFloat = 0
        for index in subviews.indices {
            let size = subviews[index].sizeThatFits(.unspecified)
            let needed = rows[rows.count - 1].isEmpty ? size.width : used + spacing + size.width
            if needed > width, !rows[rows.count - 1].isEmpty {
                rows.append([index])
                used = size.width
            } else {
                rows[rows.count - 1].append(index)
                used = needed
            }
        }
        return rows
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        var height: CGFloat = 0
        var widest: CGFloat = 0
        for row in rows(subviews, width: width) {
            let sizes = row.map { subviews[$0].sizeThatFits(.unspecified) }
            height += (sizes.map(\.height).max() ?? 0)
            widest = max(widest, sizes.map(\.width).reduce(0, +) + spacing * CGFloat(max(sizes.count - 1, 0)))
        }
        let rowCount = rows(subviews, width: width).count
        return CGSize(width: widest, height: height + spacing * CGFloat(max(rowCount - 1, 0)))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in rows(subviews, width: bounds.width) {
            let sizes = row.map { subviews[$0].sizeThatFits(.unspecified) }
            let rowWidth = sizes.map(\.width).reduce(0, +) + spacing * CGFloat(max(sizes.count - 1, 0))
            var x = bounds.minX + (bounds.width - rowWidth) / 2
            let rowHeight = sizes.map(\.height).max() ?? 0
            for (offset, index) in row.enumerated() {
                subviews[index].place(at: CGPoint(x: x, y: y + (rowHeight - sizes[offset].height) / 2), proposal: ProposedViewSize(sizes[offset]))
                x += sizes[offset].width + spacing
            }
            y += rowHeight + spacing
        }
    }
}

/// Things to ask Max, under the empty Chat card's text. A tap sends the words as if they were typed.
struct ChatSuggestionChips: View {
    let helmet: Bool
    let onPick: (String) -> Void

    var body: some View {
        CenteredFlowLayout {
            ForEach(chatSuggestionKeys(helmet: helmet), id: \.self) { key in
                let text = L(key)
                Button { onPick(text) } label: {
                    Text(text)
                        .visorFont(.footnote)
                        .foregroundStyle(Visor.text)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, Visor.Space.s4)
                        .frame(minHeight: Visor.hit)
                        .overlay(Capsule().strokeBorder(Visor.lineStrong, lineWidth: Visor.hairline))
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
            }
        }
        .frame(maxWidth: .infinity)
    }
}
