import SwiftUI

// The hero of the agent screen: a device-agnostic live voice visual. A wide
// visor lens (2.4:1 capsule) with a thin rim, carrying one waveform line that
// reads the session state. It replaces the helmet artwork and is the session
// toggle: tap once to start, again to stop. Mute is a separate control.

/// What the waveform is doing.
enum VisorMode: Equatable {
    /// Flat line, slow breathing.
    case idle
    /// A bright segment sweeping along a dim flat line.
    case connecting
    /// Accent line driven by the mic level.
    case listening
    /// The line settles and three dots pulse in sequence.
    case thinking
    /// A fuller, livelier waveform.
    case speaking
    /// Dimmed line with a danger tick.
    case offline
}

/// The Visor is the only place the session's progress is shown, so each mode
/// has to be true: the lens does not listen before the assistant can hear.
func visorMode(_ state: AgentSession.State) -> VisorMode {
    guard state.handsFree else { return .idle }
    switch state.connection {
    case .offline, .degraded: return .offline
    // The relay socket opens before the assistant's own session does: until
    // `session.started` it is still connecting, not listening.
    case .connecting, .relay, .provider: return .connecting
    case .ready:
        switch state.turnState {
        case .thinking: return .thinking
        case .speaking: return .speaking
        case .hearing: return .listening
        // A lookup in progress is the assistant at work, whatever turn the
        // relay last reported; the wearer's own voice still shows at once.
        case .listening: return state.toolActivityBusy ? .thinking : .listening
        case .idle: return state.toolActivityBusy ? .thinking : .idle
        }
    }
}

/// What the Visor is showing, in words, for VoiceOver: the lens says it to
/// everyone else. Nil when the words under the Visor already cover it.
func visorSpokenState(_ state: AgentSession.State, name: String) -> String? {
    guard state.handsFree else { return nil }
    switch visorMode(state) {
    case .connecting: return L("conn.connecting")
    case .listening: return state.turnState == .hearing ? L("turn.hearing") : L("turn.listening")
    case .thinking: return state.toolActivityBusy ? L("tool.activity.busy") : L("turn.thinking", ("name", name))
    case .speaking: return L("turn.speaking", ("name", name))
    case .idle, .offline: return nil
    }
}

/// Semantic hazard colour (also used by settings and the hazard banner).
func hazardColor(_ hazard: HazardLevel) -> Color {
    switch hazard {
    case .normal: return Visor.ok
    case .caution: return Visor.warn
    case .critical: return Visor.danger
    }
}

/// The waveform tint: the fused hazard (ride + weather) always wins over the
/// conversational palette, mirroring the web client; otherwise the accent.
func visorTint(_ state: AgentSession.State) -> Color {
    if isHazardPresentationActive(state) { return hazardColor(state.fusedHazard) }
    return Visor.accent
}

struct VisorView: View {
    let mode: VisorMode
    let tint: Color
    let voiceLevel: Float
    let dimmed: Bool
    /// Fused ride + weather hazard; critical adds a ~0.9s opacity pulse.
    let hazard: HazardLevel
    /// Whether a hands-free session is active, including a connection attempt.
    let handsFree: Bool
    /// What the lens is showing, in words, for VoiceOver (see `visorSpokenState`).
    var spokenState: String?
    /// The stage this view fills (also its hit target).
    let stage: CGSize
    /// Drawing style of the live voice display (wave is the original line).
    var style: VoiceVisualizer = .wave
    /// A critically hot phone stops the 30 fps redraw; the visor holds still
    /// exactly as it does under Reduce Motion.
    var animationsPaused = false
    var onTap: () -> Void

    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
    private var reduceMotion: Bool { systemReduceMotion || animationsPaused }
    @State private var spectrum = SpectrumState()

    /// The stage always has a real size from the layout; never draw into a
    /// degenerate or non-finite coordinate system.
    private var drawable: Bool {
        stage.width.isFinite && stage.height.isFinite && stage.width >= 40 && stage.height >= 40
    }

    var body: some View {
        // Read the theme here (not inside Canvas) so a template change redraws.
        let palette = VisorPalette.current
        Button(action: onTap) {
            if drawable {
                TimelineView(.animation(minimumInterval: 1.0 / 30.0, paused: reduceMotion)) { timeline in
                    let t = helmetMotionTime(
                        elapsed: timeline.date.timeIntervalSinceReferenceDate,
                        reduceMotion: reduceMotion
                    )
                    let hazardPulse = hazard == .critical
                        ? 0.86 + 0.14 * (0.5 + 0.5 * sin(t * (2 * .pi / 0.9)))
                        : 1.0
                    Canvas { context, size in
                        drawVisor(
                            in: &context, size: size, mode: mode, tint: tint,
                            level: Double(max(0, min(1, voiceLevel))), t: t,
                            lensAspect: HudMetrics.visorAspect,
                            palette: palette, style: style, spectrum: spectrum,
                            reduceMotion: reduceMotion,
                            clock: timeline.date.timeIntervalSinceReferenceDate
                        )
                    }
                    .opacity(hazardPulse)
                }
            } else {
                Color.clear
            }
        }
        .buttonStyle(.plain)
        .frame(width: stage.width, height: stage.height)
        .opacity(dimmed ? 0.55 : 1)
        .contentShape(Rectangle())
        .accessibilityLabel(helmetToggleAccessibilityLabel(handsFree: handsFree))
        .accessibilityHint(helmetToggleAccessibilityHint(handsFree: handsFree))
        .accessibilityValue(helmetToggleAccessibilityValue(handsFree: handsFree, spokenState: spokenState))
    }
}

/// Something is loading: the Visor's connecting sweep on its own, in place of
/// a written "Loading…". `label` is what VoiceOver reads.
struct VisorSweep: View {
    let label: String
    var width: CGFloat = 72

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        // Read the theme here (not inside Canvas) so a template change redraws.
        let baseline = Visor.lineStrong
        let bright = Visor.accent
        TimelineView(.animation(minimumInterval: 1.0 / 30.0, paused: reduceMotion)) { timeline in
            let t = helmetMotionTime(elapsed: timeline.date.timeIntervalSinceReferenceDate, reduceMotion: reduceMotion)
            Canvas { context, size in
                let lineW: CGFloat = 2.5
                let x0 = lineW, x1 = size.width - lineW, y = size.height / 2
                guard x1 > x0 else { return }
                let stroke = StrokeStyle(lineWidth: lineW, lineCap: .round)
                var base = Path()
                base.move(to: CGPoint(x: x0, y: y))
                base.addLine(to: CGPoint(x: x1, y: y))
                context.stroke(base, with: .color(baseline), style: stroke)
                // The same bright segment the lens sweeps while it connects; at rest mid-line with motion reduced.
                let span = 0.24
                let head = reduceMotion ? 0.5 + span / 2 : (t * 0.7).truncatingRemainder(dividingBy: 1 + span)
                let from = max(0, head - span), to = min(1, head)
                guard to > from else { return }
                var segment = Path()
                segment.move(to: CGPoint(x: x0 + (x1 - x0) * from, y: y))
                segment.addLine(to: CGPoint(x: x0 + (x1 - x0) * to, y: y))
                context.stroke(segment, with: .color(bright), style: stroke)
            }
        }
        .frame(width: width, height: 12)
        .accessibilityElement()
        .accessibilityLabel(label)
    }
}

// MARK: - drawing

/// The lens rectangle inside a stage: widest 2.4:1 box that fits, centred.
func visorLensRect(in size: CGSize, aspect: CGFloat = HudMetrics.visorAspect) -> CGRect {
    let maxW = max(0, size.width - 8)
    let maxH = max(0, size.height - 8)
    let w = min(maxW, maxH * aspect)
    let h = w / aspect
    return CGRect(x: (size.width - w) / 2, y: (size.height - h) / 2, width: w, height: h)
}

/// The template colours the hero draws with, captured in `body`.
struct VisorPalette {
    let rim, glass, rimStroke, glassStroke, textSecondary, textTertiary, text, danger: Color
    let glow: Double

    static var current: VisorPalette {
        VisorPalette(
            rim: Visor.surface2, glass: Visor.bg, rimStroke: Visor.lineStrong, glassStroke: Visor.line,
            textSecondary: Visor.textSecondary, textTertiary: Visor.textTertiary, text: Visor.text,
            danger: Visor.danger, glow: Visor.glow
        )
    }
}

func spectrumMode(_ mode: VisorMode) -> SpectrumMode {
    switch mode {
    case .idle: return .idle
    case .connecting: return .connecting
    case .listening: return .listening
    case .thinking: return .thinking
    case .speaking: return .speaking
    case .offline: return .offline
    }
}

private func drawVisor(
    in context: inout GraphicsContext, size: CGSize, mode: VisorMode, tint: Color,
    level: Double, t: Double, lensAspect: CGFloat,
    palette: VisorPalette, style: VoiceVisualizer, spectrum: SpectrumState,
    reduceMotion: Bool, clock: Double
) {
    let lens = visorLensRect(in: size, aspect: lensAspect)
    guard lens.width > 0, lens.height > 0 else { return }
    let live = mode == .listening || mode == .speaking || mode == .thinking

    // The one allowed effect: a faint accent-tinted radial vignette.
    do {
        var c = context
        let vignetteA = (0.07 + (live ? 0.05 : 0) + 0.06 * level) * palette.glow
        c.translateBy(x: size.width / 2, y: size.height / 2)
        c.scaleBy(x: size.width / max(size.height, 1), y: 1)
        let r = size.height / 2
        c.fill(
            Path(ellipseIn: CGRect(x: -r, y: -r, width: r * 2, height: r * 2)),
            with: .radialGradient(
                Gradient(colors: [tint.opacity(vignetteA), tint.opacity(0)]),
                center: .zero, startRadius: 0, endRadius: r
            )
        )
    }

    // Rim + lens: flat fills, hairline strokes.
    let rim = Path(roundedRect: lens, cornerRadius: lens.height / 2, style: .continuous)
    context.fill(rim, with: .color(palette.rim))
    context.stroke(rim, with: .color(live ? tint.opacity(0.55) : palette.rimStroke), lineWidth: Visor.hairline)

    let rimWidth = max(4, lens.height * 0.055)
    let glass = lens.insetBy(dx: rimWidth, dy: rimWidth)
    let glassPath = Path(roundedRect: glass, cornerRadius: glass.height / 2, style: .continuous)
    context.fill(glassPath, with: .color(palette.glass))
    context.stroke(glassPath, with: .color(palette.glassStroke), lineWidth: Visor.hairline)

    // Spectrum styles replace the waveform; everything else is shared.
    if style != .wave {
        drawSpectrumStyle(
            in: &context, lens: lens, mode: mode, tint: tint, level: level, style: style,
            spectrum: spectrum, reduceMotion: reduceMotion, clock: clock, palette: palette
        )
        return
    }

    // Waveform.
    let inset = glass.height * 0.55
    let x0 = glass.minX + inset
    let x1 = glass.maxX - inset
    guard x1 > x0 else { return }
    let midY = glass.midY
    let halfH = glass.height / 2 * 0.82
    let steps = 120
    let lineW = max(2, lens.height * 0.02)

    func envelope(_ u: Double) -> Double { pow(sin(.pi * u), 1.3) }

    func wave(_ amp: (Double) -> Double) -> [CGPoint] {
        (0...steps).map { i in
            let u = Double(i) / Double(steps)
            return CGPoint(x: x0 + (x1 - x0) * u, y: midY - halfH * amp(u))
        }
    }

    func polyline(_ pts: [CGPoint]) -> Path {
        var p = Path()
        for (i, pt) in pts.enumerated() { i == 0 ? p.move(to: pt) : p.addLine(to: pt) }
        return p
    }

    let style = StrokeStyle(lineWidth: lineW, lineCap: .round, lineJoin: .round)
    let breathe = 0.5 + 0.5 * sin(t * 0.9)

    switch mode {
    case .idle:
        let pts = wave { u in 0.035 * envelope(u) * sin(u * 7 + t * 0.6) * (0.4 + 0.6 * breathe) }
        context.stroke(polyline(pts), with: .color(palette.textSecondary.opacity(0.45 + 0.30 * breathe)), style: style)

    case .connecting:
        let flat = wave { _ in 0 }
        context.stroke(polyline(flat), with: .color(palette.textTertiary.opacity(0.7)), style: style)
        let span = 0.24
        // With motion reduced the bright segment rests mid-lens, so the still
        // frame is not mistaken for an idle or a dropped line.
        let head = reduceMotion ? 0.5 + span / 2 : (t * 0.7).truncatingRemainder(dividingBy: 1 + span)
        let seg = (0...steps).compactMap { i -> CGPoint? in
            let u = Double(i) / Double(steps)
            guard u >= head - span, u <= head else { return nil }
            return flat[i]
        }
        if seg.count > 1 {
            context.stroke(polyline(seg), with: .color(palette.text), style: style)
        }

    case .listening:
        let drive = 0.07 + 0.88 * min(1, level * 1.6)
        let main = wave { u in
            envelope(u) * drive * (0.55 * sin(u * 15 + t * 7.5) + 0.45 * sin(u * 24 - t * 5.2))
        }
        let ghost = wave { u in
            envelope(u) * drive * 0.7 * (0.6 * sin(u * 11 - t * 4.1) + 0.4 * sin(u * 19 + t * 6.3))
        }
        context.stroke(polyline(ghost), with: .color(tint.opacity(0.28)), style: style)
        context.stroke(polyline(main), with: .color(tint), style: style)

    case .thinking:
        // The line settles to a dim baseline and three dots pulse in sequence,
        // the same figure as the web client's. With motion reduced, `still`
        // draws them all lit: thinking stays unmistakable as a still frame.
        let flat = wave { _ in 0 }
        context.stroke(polyline(flat), with: .color(palette.textTertiary.opacity(0.5)), style: style)
        let dotR = max(3, glass.height * 0.05)
        let gap = dotR * 3.75
        for i in 0..<3 {
            let lift = thinkingDotLift(index: i, t: t, still: reduceMotion)
            let cx = glass.midX + (CGFloat(i) - 1) * gap
            let cy = midY - CGFloat(lift) * dotR * 0.9
            // Clear the baseline behind each dot so the line reads as passing through them.
            let halo = dotR + lineW
            context.fill(Path(ellipseIn: CGRect(x: cx - halo, y: cy - halo, width: halo * 2, height: halo * 2)), with: .color(palette.glass))
            context.fill(
                Path(ellipseIn: CGRect(x: cx - dotR, y: cy - dotR, width: dotR * 2, height: dotR * 2)),
                with: .color(tint.opacity(0.3 + 0.7 * lift))
            )
        }

    case .speaking:
        let swell = 0.78 + 0.22 * sin(t * 2.3)
        let main = wave { u in
            envelope(u) * 0.62 * swell
                * (0.5 * sin(u * 11 + t * 6.5) + 0.3 * sin(u * 19 - t * 4.3) + 0.2 * sin(u * 5 + t * 3.1))
        }
        let ghost = wave { u in
            envelope(u) * 0.46 * swell
                * (0.55 * sin(u * 13 - t * 5.1) + 0.45 * sin(u * 7 + t * 2.7))
        }
        context.stroke(polyline(ghost), with: .color(tint.opacity(0.30)), style: style)
        context.stroke(polyline(main), with: .color(tint), style: style)

    case .offline:
        let flat = wave { _ in 0 }
        context.stroke(polyline(flat), with: .color(palette.textTertiary.opacity(0.4)), style: style)
        var tick = Path()
        tick.move(to: CGPoint(x: x0 - inset * 0.05, y: midY - halfH * 0.55))
        tick.addLine(to: CGPoint(x: x0 - inset * 0.05, y: midY + halfH * 0.55))
        context.stroke(tick, with: .color(palette.danger), style: StrokeStyle(lineWidth: lineW * 1.4, lineCap: .round))
    }
}

/// How far (0...1) a thinking dot is into its rise: the three take turns, 0.15 s
/// apart on a 1.1 s cycle, as on the web. `still` is the Reduce Motion frame.
func thinkingDotLift(index: Int, t: Double, still: Bool) -> Double {
    if still { return 1 }
    let cycle = 1.1
    let local = ((t - Double(index) * 0.15).truncatingRemainder(dividingBy: cycle) + cycle)
        .truncatingRemainder(dividingBy: cycle) / cycle
    // Up by 40% of the cycle, back down by 80%, at rest for the remainder.
    if local < 0.4 { return 0.5 - 0.5 * cos(.pi * local / 0.4) }
    if local < 0.8 { return 0.5 + 0.5 * cos(.pi * (local - 0.4) / 0.4) }
    return 0
}

// MARK: - spectrum styles (bars, mirror, dots, ring)

// Geometry in the web's 480x200 lens space, scaled to the lens rect.
private enum SpectrumGeometry {
    static let w = 480.0, h = 200.0, mid = 100.0
    static let left = 96.0, step = 12.0, barWidth = 8.0
    static let barBase = 152.0, barMax = 106.0, mirrorHalf = 66.0
    static let dotRows = 9, dotStep = 12.0
    static let spokes = Spectrum.bins * 2
    static let ringInner = 36.0, ringReach = 46.0
    static func columnX(_ i: Int) -> Double { left + Double(i) * step + (step - barWidth) / 2 }
    static func spokeAngle(_ k: Int) -> Double { Double(k) / Double(spokes) * 2 * .pi - .pi / 2 }
    /// Spokes mirror the bins left/right so low frequencies sit at the top.
    static func spokeBin(_ k: Int) -> Int { k < Spectrum.bins ? k : spokes - 1 - k }
}

private func drawSpectrumStyle(
    in context: inout GraphicsContext, lens: CGRect, mode: VisorMode, tint: Color, level: Double,
    style: VoiceVisualizer, spectrum: SpectrumState, reduceMotion: Bool, clock: Double,
    palette: VisorPalette
) {
    typealias G = SpectrumGeometry
    let sMode = spectrumMode(mode)
    let values: [Double]
    let peaks: [Double]
    if reduceMotion {
        // One still, representative frame per state.
        values = Spectrum.synthesize(mode: sMode, level: level, t: 1.2)
        peaks = values
    } else {
        spectrum.advance(mode: sMode, level: level, t: clock)
        values = spectrum.display
        peaks = spectrum.peaks
    }
    let k = lens.width / G.w
    func px(_ x: Double) -> CGFloat { lens.minX + CGFloat(x) * k }
    func py(_ y: Double) -> CGFloat { lens.minY + CGFloat(y) * k }

    switch style {
    case .wave:
        break
    case .bars:
        for i in 0..<Spectrum.bins {
            let height = max(2, values[i] * G.barMax)
            let r = CGRect(x: px(G.columnX(i)), y: py(G.barBase - height), width: CGFloat(G.barWidth) * k, height: CGFloat(height) * k)
            context.fill(Path(roundedRect: r, cornerRadius: 2 * k), with: .color(tint))
            let capY = G.barBase - max(2, peaks[i] * G.barMax) - 6
            let cap = CGRect(x: px(G.columnX(i)), y: py(capY), width: CGFloat(G.barWidth) * k, height: 3 * k)
            context.fill(Path(roundedRect: cap, cornerRadius: 1.5 * k), with: .color(tint.opacity(0.7)))
        }
    case .mirror:
        var base = Path()
        base.move(to: CGPoint(x: px(G.left - 8), y: py(G.mid)))
        base.addLine(to: CGPoint(x: px(G.left + Double(Spectrum.bins) * G.step + 8), y: py(G.mid)))
        context.stroke(base, with: .color(palette.glassStroke), lineWidth: 1)
        for i in 0..<Spectrum.bins {
            let half = max(1, values[i] * G.mirrorHalf)
            let r = CGRect(x: px(G.columnX(i)), y: py(G.mid - half), width: CGFloat(G.barWidth) * k, height: CGFloat(half * 2) * k)
            context.fill(Path(roundedRect: r, cornerRadius: 2 * k), with: .color(tint))
        }
    case .dots:
        for i in 0..<Spectrum.bins {
            let lit = Int((values[i] * Double(G.dotRows)).rounded())
            let peak = min(G.dotRows - 1, Int((peaks[i] * Double(G.dotRows)).rounded()) - 1)
            for row in 0..<G.dotRows {
                let opacity = row < lit ? 1.0 : (row == peak ? 0.7 : 0.14)
                let cx = G.columnX(i) + G.barWidth / 2
                let cy = G.barBase - 4 - Double(row) * G.dotStep
                let r = 3.6 * k
                context.fill(
                    Path(ellipseIn: CGRect(x: px(cx) - r, y: py(cy) - r, width: r * 2, height: r * 2)),
                    with: .color(tint.opacity(opacity))
                )
            }
        }
    case .ring:
        var sum = 0.0
        let centre = CGPoint(x: px(G.w / 2), y: py(G.mid))
        for s in 0..<G.spokes {
            let value = values[G.spokeBin(s)]
            sum += value
            let a = G.spokeAngle(s)
            let outer = G.ringInner + 4 + value * G.ringReach
            var p = Path()
            p.move(to: CGPoint(x: centre.x + CGFloat(cos(a) * G.ringInner) * k, y: centre.y + CGFloat(sin(a) * G.ringInner) * k))
            p.addLine(to: CGPoint(x: centre.x + CGFloat(cos(a) * outer) * k, y: centre.y + CGFloat(sin(a) * outer) * k))
            context.stroke(p, with: .color(tint), style: StrokeStyle(lineWidth: max(1.5, 3 * k), lineCap: .round))
        }
        let coreR = (G.ringInner - 10 + sum / Double(G.spokes) * 10) * k
        context.fill(
            Path(ellipseIn: CGRect(x: centre.x - coreR, y: centre.y - coreR, width: coreR * 2, height: coreR * 2)),
            with: .color(tint.opacity(0.35))
        )
    }

    if mode == .offline {
        var tick = Path()
        tick.move(to: CGPoint(x: px(58), y: py(G.mid - 22)))
        tick.addLine(to: CGPoint(x: px(58), y: py(G.mid + 22)))
        context.stroke(tick, with: .color(palette.danger), style: StrokeStyle(lineWidth: max(2, 4 * k), lineCap: .round))
    }
}
