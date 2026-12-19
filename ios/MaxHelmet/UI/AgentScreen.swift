import SwiftUI
import PhotosUI
import AVFoundation

// MARK: - presentation helpers

private func connectionLabel(_ state: ConnectionState) -> String {
    switch state {
    case .offline: return L("conn.offline")
    case .connecting: return L("conn.connecting")
    case .relay: return L("conn.relay")
    case .provider: return L("conn.provider")
    case .ready: return L("conn.ready")
    case .degraded: return L("conn.degraded")
    }
}

/// Whether the connection is still coming up (socket, then the assistant's session).
func connectionInProgress(_ state: ConnectionState) -> Bool {
    switch state {
    case .connecting, .relay, .provider: return true
    case .offline, .ready, .degraded: return false
    }
}

/// The connection badge's words. Before a session there is nothing to be
/// offline from: it says "not connected", in a neutral tone. While a session
/// connects it has no words (nil), only its dot: the Visor shows the progress.
func connectionBadgeLabel(_ state: AgentSession.State) -> String? {
    guard state.handsFree else { return L("conn.notStarted") }
    return connectionInProgress(state.connection) ? nil : connectionLabel(state.connection)
}

/// Dot colour for the connection badge.
private func connectionTone(_ state: AgentSession.State) -> Color {
    guard state.handsFree else { return Visor.textTertiary }
    switch state.connection {
    case .ready: return Visor.ok
    case .connecting, .relay, .provider: return Visor.warn
    case .offline, .degraded: return Visor.danger
    }
}

/// True once a crash incident is past check-in — the point at which the
/// full-screen alarm cover replaces the check-in banner in the alerts stack.
func isAlarmPhase(_ phase: CrashUIPhase) -> Bool {
    switch phase {
    case .alarm, .escalated: return true
    default: return false
    }
}

/// Whole seconds left in a crash countdown window (check-in or alarm),
/// clamped to zero once the window has fully elapsed. `now` and `sinceT`
/// must both be `ProcessInfo.processInfo.systemUptime` readings — never
/// `Date()` — so the countdown is immune to wall-clock adjustments.
func crashCountdownSeconds(windowS: Double, sinceT: TimeInterval, now: TimeInterval) -> Int {
    let remaining = windowS - (now - sinceT)
    return max(0, Int(remaining.rounded()))
}

/// The headline under the visor, for what the wearer has to read: the greeting
/// before a session, and during one only what the Visor cannot say by itself
/// (the microphone is muted or paused, the connection dropped, a hazard).
/// Connecting, listening, thinking and replying are the Visor's to show, so
/// they have no headline: nil.
func readoutHeadline(_ state: AgentSession.State, name: String) -> String? {
    let base: String?
    if !state.handsFree {
        base = L("main.hello", ("name", name))
    } else if state.audioRecoveryFailed {
        base = L("main.audioFailed")
    } else if state.audioInterrupted {
        base = L("main.audioPaused")
    } else if state.micMuted {
        base = L("main.muted")
    } else if state.networkWaiting {
        base = L("main.networkWaiting")
    } else if state.connection == .offline || state.connection == .degraded {
        base = connectionLabel(state.connection)
    } else {
        base = nil
    }
    let presentedHazard = isHazardPresentationActive(state) ? state.fusedHazard : .normal
    switch presentedHazard {
    case .normal: return base
    case .caution: return hazardHeadline(L("main.hazard.caution"), base)
    case .critical: return hazardHeadline(L("main.hazard.critical"), base)
    }
}

/// A hazard call-out leads whatever else the headline says. Its string ends in
/// the separator it uses before a second part, which a call-out alone drops.
private func hazardHeadline(_ callout: String, _ base: String?) -> String {
    if let base { return callout + base }
    return callout.trimmingCharacters(in: CharacterSet(charactersIn: " ·"))
}

/// The quiet line under the headline: how to start, how to stop, or why the
/// last session ended. It never reports progress; the Visor does.
func readoutHint(_ state: AgentSession.State, wakePhrase: String?) -> String {
    if !state.handsFree {
        // A session that ended in an error says why until the rider starts another.
        if state.connection == .degraded { return state.statusText }
        if let wakePhrase, !wakePhrase.isEmpty { return L("hint.wake", ("wake", wakePhrase)) }
        return L("hint.start")
    }
    if state.micMuted && !state.audioRecoveryFailed { return L("hint.unmute") }
    return L("hint.end")
}

func helmetToggleAccessibilityLabel(handsFree: Bool) -> String {
    handsFree ? L("a11y.toggle.stop") : L("a11y.toggle.start")
}

func helmetToggleAccessibilityHint(handsFree: Bool) -> String {
    handsFree ? L("a11y.toggle.hint.stop") : L("a11y.toggle.hint.start")
}

/// The Visor's value for VoiceOver: whether hands-free is on and, since the
/// lens is the only place the session's progress is shown, what it is showing.
func helmetToggleAccessibilityValue(handsFree: Bool, spokenState: String? = nil) -> String {
    let base = handsFree ? L("a11y.toggle.value.on") : L("a11y.toggle.value.off")
    guard handsFree, let spokenState, !spokenState.isEmpty else { return base }
    return L("a11y.toggle.value.state", ("value", base), ("state", spokenState))
}

/// The voice-mode main screen: wordmark and connection state on top, the Visor
/// hero (also the session toggle), a greeting/hint, a utility pill row and the
/// optional transcript. Safety banners appear under the pill row so the visor never moves.
/// All rider + test settings live in the gear sheet.
struct AgentScreen: View {
    @State private var navigationDetailsPresented = false
    @ObservedObject var viewModel: MainViewModel
    @ObservedObject var session: AgentSession
    /// Compact vertical space means the phone is sideways. Info.plist has always
    /// permitted that; the layout never accounted for it.
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.scenePhase) private var scenePhase

    private var state: AgentSession.State { session.state }

    /// The software keyboard is up: while it is, the chat card gets the room and the greeting steps aside.
    @State private var keyboardUp = false

    private var chatInView: Bool { viewModel.showCaptions && scenePhase == .active }

    /// A new value each time a crash check-in starts, so the utility region
    /// scrolls back up to its banner.
    private var checkInScrollRequest: AnyHashable? {
        if case let .checkIn(sinceT) = state.crashPhase { return sinceT }
        return nil
    }

    var body: some View {
        let tint = visorTint(state)
        let presentedHazard = isHazardPresentationActive(state) ? state.fusedHazard : .normal
        let layout = hudLayout(verticalSizeClassIsCompact: verticalSizeClass == .compact)

        ZStack {
            GeometryReader { proxy in
                // Nothing but the top bar claims space above the visor.
                // Alerts and the navigation card arrive below the pill row
                // instead, so the visor — the one control the rider taps —
                // never moves.
                HudRegionLayout(
                    layout: layout,
                    inputs: HudLayoutInputs(
                        captionsRequested: viewModel.showCaptions,
                        handsFreeActive: state.handsFree,
                        typing: keyboardUp && viewModel.showCaptions
                    ),
                    topBar: {
                        TopBar(state: state)
                    },
                    helmetContent: { stage in
                        VisorView(
                            mode: visorMode(state),
                            tint: tint,
                            voiceLevel: state.voiceLevel,
                            dimmed: state.micMuted,
                            hazard: presentedHazard,
                            handsFree: state.handsFree,
                            spokenState: visorSpokenState(state, name: Visor.assistantName),
                            stage: stage,
                            style: Visor.visualizer,
                            animationsPaused: state.thermalShedding,
                            onTap: viewModel.toggleHandsFree
                        )
                        .overlay(alignment: .topLeading) {
                            let frame = mascotFrame(in: stage)
                            Mascot(
                                mood: mascotMood(visorMode(state), hazard: presentedHazard),
                                tiltEnabled: layout != .landscape,
                                animationsPaused: state.thermalShedding
                            )
                                .frame(width: frame.width, height: frame.height)
                                .offset(x: frame.minX, y: frame.minY)
                        }
                    },
                    utilityContent: { captionsVisible in
                        utilityContent(captionsVisible: captionsVisible, layout: layout)
                    },
                    utilityTopRequest: checkInScrollRequest
                )
            }
            .padding(HudMetrics.contentPadding(for: layout))
            .frame(maxWidth: layout == .landscape ? .infinity : 560)
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            if isAlarmPhase(state.crashPhase) {
                CrashAlarmView(
                    phase: state.crashPhase,
                    locationText: state.crashLocationText,
                    callNumber: crashCallNumber(target: viewModel.crashCallTarget, contactNumber: viewModel.crashContactNumber),
                    onCancel: { session.crashController.riderTapCancelled() }
                )
                .zIndex(10)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Visor.bg.ignoresSafeArea())
        .mascotFollowsTouches()
        .visorAnimation(viewModel.showCaptions)
        .visorAnimation(state.micMuted)
        .onAppear {
            viewModel.refreshRelayHealth()
            session.setTextChatVisible(chatInView)
        }
        // A text chat stays connected only while Chat is open and the app is in front.
        .onChange(of: chatInView) { _, inView in
            session.setTextChatVisible(inView)
            if inView { viewModel.refreshRelayHealth() }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in keyboardUp = true }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in keyboardUp = false }
        .onChange(of: viewModel.showPreferences) { _, showing in
            if !showing { viewModel.refreshRelayHealth() }
        }
        // The relay requires a login (HTTP 401): open the settings sheet on the
        // 账号 section so the rider can sign in right where the fix is.
        .onChange(of: state.authRequired) { _, required in
            // Handles the stale-identity case too: a 401 while "logged in"
            // means the stored session died server-side — the view model drops
            // it so the login form (not the identity row) is what opens.
            if required { viewModel.handleAuthRequired() }
        }
        .gatedSheet(isPresented: $viewModel.showPreferences) {
            SettingsSheet(title: L("pill.settings")) {
                SettingsPanel(state: state, viewModel: viewModel)
            }
            // Attached to the settings sheet so 导出日志 (tapped from inside it)
            // can present the share sheet stacked on top — a second .sheet on the
            // main screen would be blocked while the settings sheet is up.
            .gatedSheet(item: $viewModel.exportFile) { file in
                ActivityView(items: [file.url])
            }
        }
        .gatedSheet(isPresented: $viewModel.showGallery) {
            GalleryView(model: viewModel.galleryModel, onClose: { viewModel.showGallery = false })
        }
        .onChange(of: state.galleryRequestToken) { _, _ in
            viewModel.galleryModel.refresh()
            viewModel.showGallery = true
        }
    }

    // MARK: - the two arrangements

    /// The live route card. It sits under the pill row with the other alerts;
    /// its map keeps the designed height, and the column scrolls if a short
    /// screen cannot hold everything.
    @ViewBuilder private func navigationCard(layout: HudLayout) -> some View {
        if let guidance = state.guidance {
            GuidanceCard(
                guidance: guidance,
                arrangement: guidanceCardArrangement(for: layout),
                onConfirm: { id, accepted in session.confirmNavigation(id: id, accepted: accepted) },
                music: session.music,
                hudCast: session.hudCast,
                onDetailsPresentationChanged: { navigationDetailsPresented = $0 }
            )
            .transition(.opacity)
        }
    }

    /// Safety banners that come and go mid-ride. They sit directly under the
    /// pill row: a hazard already recolours the visor and leads the headline,
    /// so the banner adds the detail without displacing anything above it.
    @ViewBuilder private func transientAlerts() -> some View {
        if viewModel.relaySetupRequired && !state.handsFree {
            RelaySetupNotice(onOpenSettings: { viewModel.showPreferences = true })
        }
        if let notice = state.crashCancelNotice {
            CrashCancelNotice(text: notice, serial: state.crashCancelNoticeSerial,
                              onDismiss: { session.dismissCrashCancelNotice() })
        }
        if let alert = state.hazardAlert {
            HazardBanner(alert: alert)
        }
        if let notice = state.transientNotice {
            DeviceNoticeBanner(text: notice)
        }
        if state.recording {
            RecordingIndicator(startedAt: state.recordingStartedAt)
        }
    }

    @ViewBuilder private func captionsCard() -> some View {
        let mode = composerMode(
            handsFree: state.handsFree, connection: state.connection,
            capabilities: state.capabilities, relayHasTextChat: viewModel.relayHasTextChat,
            relayUnreachable: viewModel.relayUnreachable
        )
        CaptionsOverlay(
            items: state.transcript,
            assistantName: Visor.assistantName,
            canFlag: { state.canFlagTurn($0) },
            onFlag: { item, reason in viewModel.flagTurn(item, reason: reason) },
            composer: mode,
            typingLocked: typedInputLockedForSpeed(state.speedKmh),
            onSendText: { text in
                switch mode {
                case .voiceSession:
                    if case .success = session.sendTextInput(text) { return true }
                    return false
                case .textChat:
                    return viewModel.sendTextChat(text)
                case .disabled:
                    return false
                }
            },
            draft: viewModel.chatDraft,
            outbox: state.textOutbox,
            awaitingReply: state.awaitingReply,
            canStopReply: state.canStopReply,
            onStopReply: { session.stopTextChatReply() },
            notice: state.textNotice,
            handsFree: state.handsFree,
            readAloudOffered: viewModel.relayHasReadAloud,
            readingAloudId: state.readingAloudId,
            loadingAloudId: state.loadingAloudId,
            onToggleReadAloud: { viewModel.toggleReadAloud($0) },
            onRetry: { viewModel.retryTextChat($0) },
            onClear: { viewModel.clearTranscript() },
            picturesEnabled: mode == .voiceSession && imageInputVisible(capabilities: state.capabilities, connection: state.connection),
            onSendPicture: { jpegBase64, text in
                if case let .failure(reason) = session.sendImageInput(jpegBase64: jpegBase64, text: text) { return reason }
                return nil
            },
            videoEnabled: mode == .voiceSession && liveVideoVisible(capabilities: state.capabilities, connection: state.connection),
            videoOn: state.liveVideo,
            videoBack: state.liveVideoBackCamera,
            videoCamera: session.videoCamera,
            onStartVideo: { await session.startLiveVideo() },
            onStopVideo: { session.stopLiveVideo() },
            onSwitchVideoCamera: { await session.switchLiveVideoCamera() }
        )
        .transition(.move(edge: .bottom).combined(with: .opacity))
    }

    private func utilityContent(captionsVisible: Bool, layout: HudLayout) -> some View {
        // With a route card in the column there is not always room for the
        // transcript to take "the rest": it gets a fixed height and the column
        // scrolls instead.
        let navigating = state.guidance != nil
        return UtilityColumn(fillsViewport: captionsVisible && !navigating) {
            // First, above everything else: the check-in must be answerable
            // without scrolling, whatever the screen and the text size.
            if case let .checkIn(sinceT) = state.crashPhase {
                CrashCheckInBanner(sinceT: sinceT, onCancel: { session.crashController.riderTapCancelled() })
            }
            if !(keyboardUp && captionsVisible) {
                StateReadout(
                    headline: readoutHeadline(state, name: Visor.assistantName),
                    hint: readoutHint(state, wakePhrase: Visor.wakePhrase)
                )
            }
            SecondaryControls(state: state, viewModel: viewModel)
            transientAlerts()
            navigationCard(layout: layout)
            MusicPlaybackCard(model: session.music, presentsPicker: !navigationDetailsPresented)
            if captionsVisible {
                captionsCard()
                    .frame(height: navigating ? CaptionsOverlay.heightBesideRoute : nil)
            } else {
                Spacer(minLength: 0)
            }
        }
    }
}

/// The column under the visor. With captions on it is exactly as tall as the
/// region it was granted, so the captions card takes what is left under the
/// readout, pills and any banner, and ends on its own rounded edge on screen.
private struct UtilityColumn<Content: View>: View {
    @Environment(\.hudUtilityViewportHeight) private var viewportHeight
    let fillsViewport: Bool
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: Visor.Space.s4) { content }
            .frame(height: fillsViewport ? viewportHeight : nil, alignment: .top)
    }
}

// MARK: - top bar: wordmark + connection state

/// The wordmark and connection state above the visor. It takes the height its
/// text needs, so at large Dynamic Type it grows rather than clipping.
struct TopBar: View {
    let state: AgentSession.State

    var body: some View {
        HStack(spacing: Visor.Space.s3) {
            HStack(spacing: Visor.Space.s2) {
                AssistantMarkView(size: 28)
                Text(Visor.assistantName)
                    .visorFont(.body, .semibold)
                    .foregroundStyle(Visor.text)
                    .lineLimit(1)
                    .accessibilityAddTraits(.isHeader)
            }
            Spacer(minLength: 0)
            HStack(spacing: Visor.Space.s2) {
                if state.bluetoothRouted {
                    Image(systemName: "headphones")
                        .hudIcon(12, .medium, relativeTo: .caption)
                        .foregroundStyle(Visor.textSecondary)
                        .accessibilityLabel(L("a11y.bluetooth"))
                }
                HStack(spacing: 6) {
                    Circle()
                        .fill(connectionTone(state))
                        .frame(width: 6, height: 6)
                    // While it connects the badge is its dot alone: the Visor's
                    // sweep shows the progress, and VoiceOver still gets the words.
                    if let label = connectionBadgeLabel(state) {
                        Text(label)
                            .visorFont(.caption, .medium)
                            .foregroundStyle(Visor.textSecondary)
                            .lineLimit(1)
                    }
                }
                .padding(.horizontal, Visor.Space.s3 - 2)
                .frame(minHeight: 28)
                .overlay(Capsule().strokeBorder(Visor.line, lineWidth: Visor.hairline))
                .accessibilityElement(children: .combine)
                .accessibilityLabel(L("a11y.connection", ("state", connectionBadgeLabel(state) ?? L("conn.connecting"))))
            }
        }
        .frame(maxWidth: .infinity, minHeight: HudMetrics.topBarHeight)
        .visorAnimation(state.connection)
    }
}

// MARK: - alerts (safety-critical: kept on every screen)

/// A cancel owed to the emergency contact did not reach them: they may not
/// know the rider is safe. Shown whatever the hands-free and connection
/// state, until that cancel lands or the rider closes it; VoiceOver reads it
/// out when it appears and each time the rider is told again (another
/// incident's, with the same words).
struct CrashCancelNotice: View {
    let text: String
    let serial: Int
    let onDismiss: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: Visor.Space.s3) {
            Image(systemName: "phone.badge.exclamationmark")
                .hudIcon(18, .bold, relativeTo: .headline)
                .foregroundStyle(Visor.danger)
                .accessibilityHidden(true)
            Text(text)
                .visorFont(.subhead, .semibold)
                .foregroundStyle(Visor.text)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("crashCancelNotice")
            Spacer(minLength: 0)
            Button(action: onDismiss) {
                Text(L("crash.cancel.notice.dismiss"))
                    .visorFont(.footnote, .semibold)
                    .frame(minHeight: Visor.hit)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .foregroundStyle(Visor.textSecondary)
            .accessibilityLabel(L("crash.cancel.notice.dismiss"))
        }
        .padding(Visor.Space.s3)
        .background(Visor.soft(Visor.danger), in: RoundedRectangle(cornerRadius: Visor.Radius.card, style: .continuous))
        .accessibilityElement(children: .contain)
        .onAppear { UIAccessibility.post(notification: .announcement, argument: text) }
        .onChange(of: serial) { _, _ in UIAccessibility.post(notification: .announcement, argument: text) }
    }
}

private struct RecordingIndicator: View {
    let startedAt: Double?

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { _ in
            HStack(spacing: Visor.Space.s2) {
                Circle().fill(Visor.danger).frame(width: 8, height: 8)
                Text(L("rec.recording")).visorFont(.footnote, .semibold).foregroundStyle(Visor.text)
                Text(elapsed).visorFont(.footnote, .medium, mono: true).foregroundStyle(Visor.textSecondary)
            }
            .padding(.horizontal, Visor.Space.s3)
            .frame(minHeight: 32)
            .background(Capsule().fill(Visor.surface2))
            .overlay(Capsule().strokeBorder(Visor.line, lineWidth: Visor.hairline))
            .accessibilityElement(children: .combine)
        }
    }

    private var elapsed: String {
        guard let startedAt else { return "00:00" }
        let s = max(0, Int(Date().timeIntervalSince1970 - startedAt))
        return String(format: "%02d:%02d", s / 60, s % 60)
    }
}

private struct HazardBanner: View {
    let alert: HazardAlert

    var body: some View {
        let color = hazardColor(alert.severity)
        HStack(spacing: Visor.Space.s3) {
            Text(alert.directionLabel)
                .visorFont(.body, .bold)
                .foregroundStyle(color)
                .frame(minWidth: 56, minHeight: 40)
                .padding(.horizontal, Visor.Space.s2)
                .background(Visor.soft(color), in: RoundedRectangle(cornerRadius: Visor.Radius.control, style: .continuous))
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .hudIcon(13, relativeTo: .subheadline)
                        .foregroundStyle(color)
                        .accessibilityHidden(true)
                    Text(alert.label).visorFont(.subhead, .semibold).foregroundStyle(Visor.text)
                }
                Text("\(alert.message) \(alert.advice)")
                    .visorFont(.caption)
                    .foregroundStyle(Visor.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            Text("\(alert.ttcSeconds)s")
                .visorFont(.subhead, .bold, mono: true)
                .foregroundStyle(color)
        }
        .padding(Visor.Space.s3)
        .background(Visor.soft(color), in: RoundedRectangle(cornerRadius: Visor.Radius.card, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Visor.Radius.card, style: .continuous)
                .strokeBorder(color, lineWidth: Visor.hairline)
        )
        // One announcement for the whole warning, not four fragments.
        .accessibilityElement(children: .combine)
    }
}

/// Explains an unconfigured relay where a generic "connection failed" used
/// to appear, with the way out one tap away.
private struct RelaySetupNotice: View {
    let onOpenSettings: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Visor.Space.s2) {
            HStack(spacing: 6) {
                Image(systemName: "antenna.radiowaves.left.and.right.slash")
                    .hudIcon(13, relativeTo: .subheadline)
                    .foregroundStyle(Visor.warn)
                    .accessibilityHidden(true)
                Text(L("relay.unset.title"))
                    .visorFont(.subhead, .semibold)
                    .foregroundStyle(Visor.text)
                    .accessibilityAddTraits(.isHeader)
            }
            Text(L("relay.unset.body"))
                .visorFont(.caption)
                .foregroundStyle(Visor.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
            Button(L("relay.unset.action"), action: onOpenSettings)
                .buttonStyle(.visor(.plain, fullWidth: false))
                .frame(minHeight: Visor.hit)
        }
        .padding(Visor.Space.s3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Visor.soft(Visor.warn), in: RoundedRectangle(cornerRadius: Visor.Radius.card, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Visor.Radius.card, style: .continuous)
                .strokeBorder(Visor.warn, lineWidth: Visor.hairline)
        )
    }
}

/// A short-lived line about the phone itself (heat, Low Power Mode).
private struct DeviceNoticeBanner: View {
    let text: String

    var body: some View {
        HStack(alignment: .top, spacing: Visor.Space.s2) {
            Image(systemName: "thermometer.medium")
                .hudIcon(13, relativeTo: .footnote)
                .foregroundStyle(Visor.warn)
                .accessibilityHidden(true)
            Text(text)
                .visorFont(.footnote, .medium)
                .foregroundStyle(Visor.text)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(Visor.Space.s3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Visor.surface2, in: RoundedRectangle(cornerRadius: Visor.Radius.card, style: .continuous))
        .accessibilityElement(children: .combine)
    }
}

// MARK: - readout under the visor

/// The words under the visor: a headline when there is something to read
/// (see `readoutHeadline`) and a quiet hint. The Visor shows the session's
/// progress, so while a session runs normally only the hint is here.
private struct StateReadout: View {
    let headline: String?
    let hint: String

    var body: some View {
        VStack(spacing: 6) {
            // The headline's line is always laid out, so the hint and the pill
            // row keep their place as a headline comes and goes.
            Text(headline ?? " ")
                .visorFont(.title, .semibold)
                .foregroundStyle(Visor.text)
                .multilineTextAlignment(.center)
                // One line each, shrinking before truncating, so a long hazard
                // headline never pushes the pill row down.
                .lineLimit(1)
                .minimumScaleFactor(0.7)
                .opacity(headline == nil ? 0 : 1)
                .accessibilityHidden(headline == nil)
            Text(hint)
                .visorFont(.subhead)
                .foregroundStyle(Visor.textSecondary)
                .multilineTextAlignment(.center)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
        .visorAnimation(headline)
    }
}

// MARK: - optional captions (字幕)

private struct CaptionsOverlay: View {
    let items: [TranscriptItem]
    let assistantName: String
    let canFlag: (TranscriptItem) -> Bool
    let onFlag: (TranscriptItem, String) -> Void
    /// What the composer does: types into a voice session, starts a text chat, or says why it cannot.
    var composer: ComposerMode = .disabled(.noTextChat)
    /// The bike is known to be moving: the field stays visible but locked.
    var typingLocked = false
    /// Returns whether the turn went out, so the field keeps unsent text.
    var onSendText: (String) -> Bool = { _ in false }
    /// What is typed and not sent: it lives outside the card, so closing Chat keeps it.
    var draft = ChatDraft()
    /// Messages typed in a text chat that the relay has not echoed back yet (sending, or failed).
    var outbox: [TextOutboxItem] = []
    /// The assistant has not finished answering: it shows as typing.
    var awaitingReply = false
    /// The answer can be stopped now: the composer shows Stop in place of send.
    var canStopReply = false
    var onStopReply: () -> Void = {}
    var notice: String?
    /// Hands-free is on: nothing is read aloud by button then.
    var handsFree = false
    /// The relay reads replies in Max's voice (`/health.readAloud`); without it there is no speaker.
    var readAloudOffered = false
    var readingAloudId: Int?
    var loadingAloudId: Int?
    var onToggleReadAloud: (TranscriptItem) -> Void = { _ in }
    var onRetry: (UUID) -> Void = { _ in }
    var onClear: () -> Void = {}
    var picturesEnabled = false
    /// Sends a picture with the words typed so far; nil when it went, else why not.
    var onSendPicture: (String, String) -> ImageInputRejection? = { _, _ in .notReady }
    var videoEnabled = false
    var videoOn = false
    var videoBack = false
    var videoCamera: VideoCamera?
    var onStartVideo: () async -> VideoStartResult = { .notReady }
    var onStopVideo: () -> Void = {}
    var onSwitchVideoCamera: () async -> Void = {}
    @State private var confirmingClear = false
    /// Closed from a crash check-in to its end: nothing can be sent then.
    @ObservedObject private var gate = PresentationGate.shared

    /// The transcript scrolls inside its own card and follows the newest turn.
    /// It must never scroll the screen: that would carry the readout and the
    /// pill row (including the Chat pill that closes it) out of reach.
    var body: some View {
        VStack(spacing: 0) {
            if !items.isEmpty { header }
            transcript
            Rectangle().fill(Visor.line).frame(height: Visor.hairline)
            TypedInputBar(
                assistantName: assistantName,
                locked: typingLocked,
                disabledReason: disabledReason,
                draft: draft,
                onSend: onSendText,
                canStop: canStopReply,
                onStop: onStopReply,
                pictures: picturesEnabled,
                onSendPicture: onSendPicture,
                video: videoEnabled,
                videoOn: videoOn,
                videoBack: videoBack,
                videoCamera: videoCamera,
                onStartVideo: onStartVideo,
                onStopVideo: onStopVideo,
                onSwitchVideoCamera: onSwitchVideoCamera
            )
        }
        .frame(maxWidth: .infinity)
        // Fills whatever the region has left under the pills and any banner,
        // so the card always ends on its own rounded edge inside the screen.
        .frame(minHeight: CaptionsOverlay.minimumHeight, maxHeight: .infinity)
        .background(RoundedRectangle(cornerRadius: Visor.Radius.card, style: .continuous).fill(Visor.surface1))
        .overlay(RoundedRectangle(cornerRadius: Visor.Radius.card, style: .continuous).strokeBorder(Visor.line, lineWidth: Visor.hairline))
        .clipShape(RoundedRectangle(cornerRadius: Visor.Radius.card, style: .continuous))
    }

    private var disabledReason: String? {
        if case let .disabled(reason) = composer { return L(reason.textKey) }
        return nil
    }

    /// The one place to delete this device's history.
    private var header: some View {
        HStack {
            Spacer(minLength: 0)
            Button { confirmingClear = true } label: {
                Label(L("chat.clear"), systemImage: "trash")
                    .labelStyle(.titleAndIcon)
                    .visorFont(.caption, .medium)
                    .foregroundStyle(Visor.textSecondary)
                    .padding(.horizontal, Visor.Space.s2)
                    .frame(minHeight: Visor.hit)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .gatedConfirmationDialog(L("chat.clear.title"), isPresented: $confirmingClear) {
                Button(L("chat.clear.confirm"), role: .destructive, action: onClear)
            }
        }
        .padding(.horizontal, Visor.Space.s2)
    }

    private var showsTyping: Bool {
        // The reply's own text, once it streams in, shows that the assistant is busy.
        guard awaitingReply else { return false }
        if let last = items.last, last.speaker == .agent, !last.final { return false }
        return true
    }

    private var transcript: some View {
        // Days are read in the device's time zone, against the moment the card is drawn.
        let now = Date()
        let separators = chatDaySeparators(items.map(\.at), now: now, calendar: .current)
        return ScrollViewReader { proxy in
            ScrollView(.vertical) {
                if items.isEmpty && outbox.isEmpty && !showsTyping {
                    VStack(spacing: Visor.Space.s3) {
                        Text(L("captions.empty"))
                            .visorFont(.footnote)
                            .foregroundStyle(Visor.textTertiary)
                            .frame(maxWidth: .infinity, alignment: .center)
                        if chatSuggestionsAvailable(composer: composer, locked: typingLocked, gateClosed: gate.isClosed) {
                            ChatSuggestionChips(helmet: Visor.deviceKind == .helmet) { text in _ = onSendText(text) }
                        }
                    }
                    .padding(.vertical, Visor.Space.s5)
                    .padding(.horizontal, Visor.Space.s4)
                } else {
                    VStack(spacing: Visor.Space.s3) {
                        ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                            if let day = separators[index] {
                                Text(chatDayLabel(day, now: now, calendar: .current, language: VisorTheme.shared.language))
                                    .visorFont(.caption)
                                    .foregroundStyle(Visor.textTertiary)
                                    .frame(maxWidth: .infinity, alignment: .center)
                            }
                            ChatBubble(
                                item: item,
                                assistantName: assistantName,
                                time: captionTime(item.at),
                                flaggable: canFlag(item),
                                onFlag: { reason in onFlag(item, reason) },
                                canReadAloud: readAloudOffered && !handsFree && item.speaker == .agent && item.final,
                                reading: readingAloudId == item.id,
                                loading: loadingAloudId == item.id,
                                onToggleReadAloud: { onToggleReadAloud(item) }
                            )
                            .id(item.id)
                        }
                        ForEach(outbox) { entry in
                            OutboxBubble(entry: entry, assistantName: assistantName, onRetry: { onRetry(entry.id) })
                                .id(entry.id)
                        }
                        if showsTyping {
                            TypingBubble(assistantName: assistantName).id("typing")
                        }
                        if let notice {
                            Text(notice)
                                .visorFont(.caption)
                                .foregroundStyle(Visor.danger)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .id("notice")
                        }
                        // Where the end of the list is: seen inside the card again, new messages pull it along once more.
                        Color.clear.frame(height: 1).id(Self.endId)
                            .background(GeometryReader { end in
                                Color.clear.preference(key: ChatEndKey.self, value: end.frame(in: .named(Self.spaceName)).maxY)
                            })
                    }
                    .frame(maxWidth: .infinity)
                    .padding(Visor.Space.s4)
                }
            }
            .coordinateSpace(name: Self.spaceName)
            .background(GeometryReader { card in
                Color.clear
                    .onAppear { viewportHeight = card.size.height }
                    .onChange(of: card.size.height) { old, height in
                        viewportHeight = height
                        // The keyboard or a taller draft took room: the newest message stays in view.
                        guard height < old else { return }
                        DispatchQueue.main.async { follow(proxy, animated: false) }
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { follow(proxy, animated: false) }
                    }
            })
            .onPreferenceChange(ChatEndKey.self) { endY in
                if endY <= viewportHeight + 24 { followsNewest = true }
            }
            .scrollIndicators(.hidden)
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
            // Pulling the list down (to read earlier messages) stops it following the newest until the end is seen again.
            .simultaneousGesture(DragGesture(minimumDistance: 12).onChanged { drag in
                if drag.translation.height > 12 { followsNewest = false }
            })
            .onChange(of: items.last?.id) { _, _ in follow(proxy) }
            .onChange(of: items.last?.text) { _, _ in follow(proxy, animated: false) }
            .onChange(of: showsTyping) { _, _ in follow(proxy) }
            .onChange(of: notice) { _, _ in follow(proxy) }
            // What the rider has just sent is always shown, even from further up the list.
            .onChange(of: outbox.last?.id) { _, newest in
                guard newest != nil else { return }
                followsNewest = true
                follow(proxy)
            }
            .onAppear { proxy.scrollTo(Self.endId, anchor: .bottom) }
            .overlay(alignment: .bottom) {
                if !followsNewest {
                    Button {
                        followsNewest = true
                        follow(proxy)
                    } label: {
                        Image(systemName: "arrow.down")
                            .hudIcon(15, .semibold, relativeTo: .caption, maximum: 24)
                            .foregroundStyle(Visor.text)
                            .frame(width: Visor.hit, height: Visor.hit)
                            .background(Circle().fill(Visor.surface3))
                            .overlay(Circle().strokeBorder(Visor.line, lineWidth: Visor.hairline))
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .padding(.bottom, Visor.Space.s3)
                    .accessibilityLabel(L("chat.jumpToLatest"))
                    .transition(.opacity)
                }
            }
            .visorAnimation(followsNewest)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private static let endId = "chat.end"
    private static let spaceName = "chat.scroll"
    @State private var followsNewest = true
    @State private var viewportHeight: CGFloat = 0

    private func follow(_ proxy: ScrollViewProxy, animated: Bool = true) {
        guard followsNewest else { return }
        if animated { withAnimation { proxy.scrollTo(Self.endId, anchor: .bottom) } } else { proxy.scrollTo(Self.endId, anchor: .bottom) }
    }

    static let minimumHeight: CGFloat = 140
    static let heightBesideRoute: CGFloat = 220
}

private struct ChatEndKey: PreferenceKey {
    static var defaultValue: CGFloat = .infinity
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = nextValue() }
}

/// One line to type a turn. The relay shows the typed text back as the
/// rider's own transcript, so the field just clears once it is sent.
private struct TypedInputBar: View {
    let assistantName: String
    let locked: Bool
    /// Why the field cannot be used (hands-free without typed turns, a relay without text chat); nil when it can.
    var disabledReason: String?
    /// The words typed so far; kept by the view model so closing the card does not lose them.
    @ObservedObject var draft: ChatDraft
    let onSend: (String) -> Bool
    /// The answer under way can be stopped: Stop takes the send button's place. The field stays usable.
    var canStop = false
    var onStop: () -> Void = {}
    var pictures = false
    var onSendPicture: (String, String) -> ImageInputRejection? = { _, _ in .notReady }
    var video = false
    var videoOn = false
    var videoBack = false
    var videoCamera: VideoCamera?
    var onStartVideo: () async -> VideoStartResult = { .notReady }
    var onStopVideo: () -> Void = {}
    var onSwitchVideoCamera: () async -> Void = {}
    @State private var startingVideo = false
    /// Why the camera did not come on, said under the field until the next try.
    @State private var videoNote: String?
    private var text: String {
        get { draft.text }
        nonmutating set { draft.text = newValue }
    }
    @FocusState private var focused: Bool
    /// Closed from a crash check-in to its end: the field takes no focus then.
    @ObservedObject private var gate = PresentationGate.shared
    /// Shift+Return on a hardware keyboard asked for the newline that is being typed: it stays.
    @State private var newlineAsked = false
    @State private var picked: PhotosPickerItem?
    @State private var pickingPicture = false
    @State private var sendingPicture = false
    /// What became of the last picture, said under the field until the next one.
    @State private var pictureNote: String?

    private var unusable: Bool { locked || disabledReason != nil }
    private var sendable: Bool { !unusable && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        VStack(alignment: .leading, spacing: Visor.Space.s1) {
            if videoOn, let videoCamera {
                liveVideoRow(videoCamera)
            }
            bar
            if textInputCounterVisible(units: text.utf16.count) {
                Text(L("chat.counter", ("count", String(text.utf16.count)), ("max", String(textInputMaxUTF16Units))))
                    .visorFont(.caption)
                    .foregroundStyle(Visor.textSecondary)
                    .frame(maxWidth: .infinity, alignment: .trailing)
                    .padding(.horizontal, Visor.Space.s3)
            }
            if let videoNote, !videoOn {
                Text(videoNote)
                    .visorFont(.caption)
                    .foregroundStyle(Visor.textSecondary)
                    .padding(.horizontal, Visor.Space.s3)
            }
            if let pictureNote {
                Text(pictureNote)
                    .visorFont(.caption)
                    .foregroundStyle(Visor.textSecondary)
                    .padding(.horizontal, Visor.Space.s3)
            }
        }
        .onChange(of: picked) { _, item in
            guard let item else { return }
            picked = nil
            sendPicture(item)
        }
        .gatedPhotosPicker(isPresented: $pickingPicture, selection: $picked, matching: .images)
        .gatedFocus($focused)
    }

    private var bar: some View {
        // Bottom-aligned, so the buttons stay by the last line of a long draft.
        HStack(alignment: .bottom, spacing: Visor.Space.s2) {
            TextField(placeholder, text: $draft.text, axis: .vertical)
                .disabled(unusable || gate.isClosed)
                .lineLimit(1...5)
                .visorFont(.subhead)
                .foregroundStyle(Visor.text)
                .focused($focused)
                .submitLabel(.send)
                // A vertical field never calls this for the software keyboard's Return (see composerEdit); kept
                // for any keyboard that does submit.
                .onSubmit(send)
                .onKeyPress(.return, phases: .down) { press in
                    newlineAsked = press.modifiers.contains(.shift)
                    return .ignored
                }
                .onChange(of: text) { oldValue, newValue in
                    // Return sends, before the clamp: at the limit its newline would otherwise just be cut.
                    let edit = composerEdit(old: oldValue, new: newValue, newlineAsked: newlineAsked)
                    newlineAsked = false
                    if edit.send {
                        draft.text = edit.text
                        send()
                        return
                    }
                    let clamped = clampToTextInputLimit(newValue)
                    if clamped != newValue { draft.text = clamped }
                }
                .padding(.vertical, Visor.Space.s2)
                .frame(minHeight: Visor.hit)
                .accessibilityLabel(typedInputAccessibility.fieldLabel)
                .accessibilityValue(disabledReason ?? (locked ? L("typed.locked") : ""))
            if pictures {
                Button { pickingPicture = true } label: {
                    Image(systemName: "photo")
                        .hudIcon(20, .semibold, relativeTo: .title3, maximum: 32)
                        .foregroundStyle(locked || sendingPicture ? Visor.textTertiary : Visor.textSecondary)
                        .frame(minWidth: Visor.hit, minHeight: Visor.hit)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(locked || sendingPicture)
                .accessibilityLabel(L("picture.show", ("name", assistantName)))
            }
            if video {
                Button(action: toggleVideo) {
                    Image(systemName: videoOn ? "video.fill" : "video")
                        .hudIcon(20, .semibold, relativeTo: .title3, maximum: 32)
                        .foregroundStyle(videoOn ? Visor.accent : (locked || startingVideo ? Visor.textTertiary : Visor.textSecondary))
                        .frame(minWidth: Visor.hit, minHeight: Visor.hit)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                // Like the field and the picture button, it is not turned on while the bike moves; off always works.
                .disabled(startingVideo || (locked && !videoOn))
                .accessibilityLabel(videoOn ? L("video.off") : L("video.show", ("name", assistantName)))
            }
            if canStop {
                Button(action: onStop) {
                    Image(systemName: "stop.fill")
                        .hudIcon(20, .semibold, relativeTo: .title3, maximum: 32)
                        .foregroundStyle(Visor.text)
                        .frame(minWidth: Visor.hit, minHeight: Visor.hit)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L("chat.stop"))
            } else {
                Button(action: send) {
                    // Max's hummingbird, the mark in the top bar.
                    Image("hummingbird")
                        .resizable()
                        .scaledToFit()
                        .frame(width: 28, height: 28)
                        .opacity(sendable ? 1 : 0.35)
                        .frame(minWidth: Visor.hit, minHeight: Visor.hit)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!sendable)
                .accessibilityLabel(typedInputAccessibility.sendLabel)
            }
        }
        .padding(.horizontal, Visor.Space.s3)
    }

    private var placeholder: String {
        if let disabledReason { return disabledReason }
        return locked ? L("typed.locked") : L("typed.placeholder", ("name", assistantName))
    }

    private func send() {
        guard sendable, onSend(text) else { return }
        text = ""
    }

    /// What the assistant is being shown, with the ways to switch camera and to turn it off.
    private func liveVideoRow(_ camera: VideoCamera) -> some View {
        HStack(spacing: Visor.Space.s2) {
            CameraPreview(camera: camera, back: videoBack)
                .frame(width: 72, height: 96)
                .clipShape(RoundedRectangle(cornerRadius: Visor.Radius.control, style: .continuous))
                .accessibilityLabel(L("video.preview"))
            Text(L("video.live", ("name", assistantName)))
                .visorFont(.caption)
                .foregroundStyle(Visor.textSecondary)
            Spacer(minLength: 0)
            Button {
                Task { await onSwitchVideoCamera() }
            } label: {
                Image(systemName: "arrow.triangle.2.circlepath.camera")
                    .hudIcon(20, .semibold, relativeTo: .title3, maximum: 32)
                    .foregroundStyle(Visor.textSecondary)
                    .frame(minWidth: Visor.hit, minHeight: Visor.hit)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L("video.switch"))
            Button(action: onStopVideo) {
                Image(systemName: "xmark.circle.fill")
                    .hudIcon(20, .semibold, relativeTo: .title3, maximum: 32)
                    .foregroundStyle(Visor.textSecondary)
                    .frame(minWidth: Visor.hit, minHeight: Visor.hit)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L("video.off"))
        }
        .padding(.horizontal, Visor.Space.s3)
    }

    private func toggleVideo() {
        if videoOn {
            onStopVideo()
            return
        }
        guard !locked else { return }
        startingVideo = true
        videoNote = L("video.starting")
        Task {
            let result = await onStartVideo()
            startingVideo = false
            videoNote = videoNoteText(result)
            if let videoNote { UIAccessibility.post(notification: .announcement, argument: videoNote) }
        }
    }

    /// Reads and scales the picture off the main thread, then sends it with what is typed, as one turn.
    private func sendPicture(_ item: PhotosPickerItem) {
        sendingPicture = true
        pictureNote = L("picture.sending")
        let words = text
        Task {
            let data = try? await item.loadTransferable(type: Data.self)
            let jpeg = await Task.detached(priority: .userInitiated) { data.flatMap(jpegBase64ForImageInput) }.value
            let refused = jpeg.map { onSendPicture($0, words) } ?? .unreadable
            sendingPicture = false
            if refused == nil, !words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text == words { text = "" }
            pictureNote = pictureNoteText(refused, hadWords: !words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, assistantName: assistantName)
            if let pictureNote { UIAccessibility.post(notification: .announcement, argument: pictureNote) }
        }
    }
}

/// What the user is told about the picture they just chose. With words the
/// assistant answers at once, and there is nothing more to say.
func pictureNoteText(_ refused: ImageInputRejection?, hadWords: Bool, assistantName: String) -> String? {
    switch refused {
    case nil: return hadWords ? nil : L("picture.sent", ("name", assistantName))
    case .unsupported, .notReady: return L("picture.notReady")
    case .moving: return L("picture.moving")
    case .tooFast: return L("picture.tooFast")
    case .tooMany: return L("picture.tooMany")
    case .unreadable: return L("picture.unreadable")
    }
}

// MARK: - pill row (字幕 · 静音 · 相册 · 设置)

private struct SecondaryControls: View {
    let state: AgentSession.State
    @ObservedObject var viewModel: MainViewModel

    var body: some View {
        ViewThatFits(in: .horizontal) {
            controlsRow
            // Longer (English) labels: same single row, tighter pills.
            controlsRow(spacing: 6).environment(\.visorPillCompact, true)
            controlsGrid
        }
        .frame(maxWidth: .infinity)
    }

    private var captionsPill: some View {
        PillToggle(icon: "text.bubble", label: L("pill.captions"), on: viewModel.showCaptions) {
            viewModel.showCaptions.toggle()
        }
    }

    private var galleryPill: some View {
        PillToggle(icon: "photo.stack", label: L("pill.gallery"), on: false) {
            viewModel.galleryModel.refresh()
            viewModel.showGallery = true
        }
    }

    private var settingsPill: some View {
        PillToggle(icon: "gearshape", label: L("pill.settings"), on: false, accessibilityIdentifier: HudAccessibilityID.secondaryAction) {
            viewModel.showPreferences = true
        }
        // A light hint that a newer build is on TestFlight; nothing interrupts the conversation.
        .overlay(alignment: .topTrailing) {
            if viewModel.updateAvailable {
                Circle().fill(Visor.accent).frame(width: 9, height: 9)
                    .accessibilityHidden(true)
            }
        }
    }

    private var controlsRow: some View { controlsRow(spacing: Visor.Space.s2) }

    private func controlsRow(spacing: CGFloat) -> some View {
        HStack(spacing: spacing) {
            captionsPill
            if state.handsFree {
                MuteUtilityPill(muted: state.micMuted, action: viewModel.toggleMute)
            }
            galleryPill
            settingsPill
        }
        .frame(maxWidth: .infinity)
    }

    /// When the landscape utility column becomes narrow at Dynamic Type, the
    /// outer utility ScrollView owns the added vertical height. Every action
    /// stays reachable instead of compressing or clipping horizontally.
    private var controlsGrid: some View {
        VStack(spacing: Visor.Space.s2) {
            HStack(spacing: Visor.Space.s2) {
                captionsPill
                if state.handsFree {
                    MuteUtilityPill(muted: state.micMuted, action: viewModel.toggleMute)
                }
            }
            HStack(spacing: Visor.Space.s2) {
                galleryPill
                settingsPill
            }
        }
        .frame(maxWidth: .infinity)
    }
}

private struct PillToggle: View {
    let icon: String
    let label: String
    let on: Bool
    var accessibilityIdentifier = ""
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VisorPillLabel(icon: icon, label: label, active: on)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(accessibilityIdentifier)
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

// MARK: - conversation bubble (used by the captions)

private struct ChatBubble: View {
    let item: TranscriptItem
    let assistantName: String
    let time: String
    var flaggable = false
    var onFlag: (String) -> Void = { _ in }
    /// A small speaker reads this one message aloud (never automatically, never during hands-free).
    var canReadAloud = false
    var reading = false
    /// The reply's voice is being fetched.
    var loading = false
    var onToggleReadAloud: () -> Void = {}
    @State private var choosingFlag = false

    private var isRider: Bool { item.speaker == .rider }

    var body: some View {
        HStack {
            if isRider { Spacer(minLength: 40) }
            VStack(alignment: isRider ? .trailing : .leading, spacing: Visor.Space.s1) {
                Text(linkedMessage(item.text))
                    .visorFont(.subhead)
                    .foregroundStyle(Visor.text)
                    .tint(Visor.accent)
                    .textSelection(.enabled)
                    .padding(.horizontal, Visor.Space.s3)
                    .padding(.vertical, Visor.Space.s2)
                    .background(
                        RoundedRectangle(cornerRadius: Visor.Radius.card, style: .continuous)
                            .fill(isRider ? Visor.userSoft : Visor.surface2)
                    )
                HStack(spacing: Visor.Space.s2) {
                    Text(isRider ? L(Visor.deviceKind == .helmet ? "caption.rider.helmet" : "caption.rider.other") : assistantName)
                        .visorFont(.caption, .semibold)
                        .foregroundStyle(isRider ? Visor.user : Visor.textSecondary)
                    Text(time).visorFont(.caption, mono: true).foregroundStyle(Visor.textTertiary)
                    if !item.final {
                        Text("…").visorFont(.caption).foregroundStyle(Visor.textTertiary)
                    }
                    if canReadAloud {
                        Button(action: onToggleReadAloud) {
                            Group {
                                if loading {
                                    ProgressView().controlSize(.small).tint(Visor.accent)
                                } else {
                                    Image(systemName: reading ? "stop.circle.fill" : "speaker.wave.2")
                                        .hudIcon(15, .medium, relativeTo: .caption, maximum: 24)
                                        .foregroundStyle(reading ? Visor.accent : Visor.textSecondary)
                                }
                            }
                            .frame(minWidth: Visor.hit, minHeight: Visor.hit)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(reading || loading ? L("chat.speak.stop") : L("chat.speak"))
                    }
                    // A whole reply with one tap, as on the web; a part of one by selecting it in the bubble.
                    if !isRider && item.final { ChatCopyButton(text: item.text) }
                    if let feedback = item.feedback {
                        Text(L("caption.flagged", ("reason", turnFlagReasonLabel(feedback))))
                            .visorFont(.caption, .semibold)
                            .foregroundStyle(Visor.danger)
                    } else if flaggable {
                        // One tap opens the preset reasons — no typing mid-ride.
                        // A dialog, not a Menu: the gate closes it if a crash
                        // check-in starts, and an open menu cannot be closed.
                        Button { choosingFlag = true } label: {
                            Text(L("caption.flag"))
                                .visorFont(.caption, .semibold)
                                .foregroundStyle(Visor.danger)
                                .padding(.horizontal, Visor.Space.s2)
                                .frame(minHeight: Visor.Space.s6 + Visor.Space.s1)
                                .overlay(Capsule().strokeBorder(Visor.danger.opacity(0.4), lineWidth: Visor.hairline))
                                .frame(minHeight: Visor.hit)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .gatedConfirmationDialog(L("caption.flag"), isPresented: $choosingFlag) {
                            ForEach(turnFlagReasons, id: \.self) { reason in
                                Button(turnFlagReasonLabel(reason)) { onFlag(reason) }
                            }
                        }
                    }
                }
            }
            if !isRider { Spacer(minLength: 40) }
        }
    }
}

/// How long the copy button shows that it has copied.
let chatCopiedShownNanoseconds: UInt64 = 1_600_000_000

/// Puts a reply on the pasteboard as plain text.
func copyChatText(_ text: String, to pasteboard: UIPasteboard = .general) {
    pasteboard.string = text
}

/// Copies a reply, and shows for a moment that it has.
private struct ChatCopyButton: View {
    let text: String
    @State private var copied = false
    /// Ends the tick; a second tap while it shows starts its time again.
    @State private var reset: Task<Void, Never>?

    var body: some View {
        Button {
            copyChatText(text)
            copied = true
            reset?.cancel()
            reset = Task { @MainActor in
                try? await Task.sleep(nanoseconds: chatCopiedShownNanoseconds)
                if !Task.isCancelled { copied = false }
            }
        } label: {
            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                .hudIcon(15, .medium, relativeTo: .caption, maximum: 24)
                .foregroundStyle(copied ? Visor.accent : Visor.textSecondary)
                .frame(minWidth: Visor.hit, minHeight: Visor.hit)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copied ? L("chat.copied") : L("chat.copy"))
        .onDisappear { reset?.cancel() }
    }
}

/// Message text with bare http(s) links made tappable. Replies are plain text: nothing else is interpreted.
func linkedMessage(_ text: String) -> AttributedString {
    var result = AttributedString(text)
    guard let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue) else { return result }
    let whole = NSRange(text.startIndex..., in: text)
    for match in detector.matches(in: text, options: [], range: whole) {
        guard let url = match.url, let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let range = Range(match.range, in: text),
              let lower = AttributedString.Index(range.lowerBound, within: result),
              let upper = AttributedString.Index(range.upperBound, within: result) else { continue }
        result[lower..<upper].link = url
    }
    return result
}

/// A message typed in a text chat that the relay has not echoed back: sending, or not sent (tap to retry).
private struct OutboxBubble: View {
    let entry: TextOutboxItem
    let assistantName: String
    let onRetry: () -> Void

    var body: some View {
        if entry.echoed {
            // The words are already in the chat; what is missing is the answer.
            Button(action: onRetry) {
                Label(L("chat.replyLost", ("name", assistantName)), systemImage: "arrow.clockwise")
                    .visorFont(.caption, .semibold)
                    .foregroundStyle(Visor.danger)
                    .frame(maxWidth: .infinity, minHeight: Visor.hit, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L("chat.replyLost.a11y", ("name", assistantName)))
        } else {
            HStack {
                Spacer(minLength: 40)
                VStack(alignment: .trailing, spacing: Visor.Space.s1) {
                    Text(linkedMessage(entry.text))
                        .visorFont(.subhead)
                        .foregroundStyle(Visor.text)
                        .textSelection(.enabled)
                        .padding(.horizontal, Visor.Space.s3)
                        .padding(.vertical, Visor.Space.s2)
                        .background(
                            RoundedRectangle(cornerRadius: Visor.Radius.card, style: .continuous)
                                .fill(Visor.userSoft)
                                .opacity(entry.status == .failed ? 1 : 0.6)
                        )
                    if entry.status == .failed {
                        Button(action: onRetry) {
                            Label(L("chat.failed"), systemImage: "exclamationmark.circle")
                                .visorFont(.caption, .semibold)
                                .foregroundStyle(Visor.danger)
                                .frame(minHeight: Visor.hit)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L("chat.failed.a11y"))
                    } else {
                        Text(L("chat.sending"))
                            .visorFont(.caption)
                            .foregroundStyle(Visor.textTertiary)
                    }
                }
            }
        }
    }
}

/// The assistant is answering: three dots in its bubble, "Max is thinking" to screen readers.
private struct TypingBubble: View {
    let assistantName: String
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var phase = 0
    private let tick = Timer.publish(every: 0.4, on: .main, in: .common).autoconnect()

    var body: some View {
        HStack {
            HStack(spacing: Visor.Space.s1) {
                ForEach(0..<3, id: \.self) { index in
                    Circle()
                        .fill(Visor.textSecondary)
                        .frame(width: 6, height: 6)
                        .opacity(reduceMotion || phase == index ? 1 : 0.35)
                }
            }
            .padding(.horizontal, Visor.Space.s3)
            .padding(.vertical, Visor.Space.s3)
            .background(RoundedRectangle(cornerRadius: Visor.Radius.card, style: .continuous).fill(Visor.surface2))
            Spacer(minLength: 40)
        }
        .onReceive(tick) { _ in if !reduceMotion { phase = (phase + 1) % 3 } }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(L("chat.thinking", ("name", assistantName)))
    }
}

// MARK: - share sheet (transcript export)

private struct ActivityView: UIViewControllerRepresentable {
    let items: [Any]
    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: items, applicationActivities: nil)
    }
    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

/// What the camera sees, as the assistant is being shown it.
private struct CameraPreview: UIViewRepresentable {
    let camera: VideoCamera
    /// Which camera is on: a change makes the preview follow the other one.
    let back: Bool

    final class PreviewView: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var previewLayer: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
        private var rotation: AVCaptureDevice.RotationCoordinator?
        private var watching: NSKeyValueObservation?
        private var followed: String?

        /// Keeps the picture upright as the phone is turned (the app runs in landscape too), like the frames sent.
        func follow(_ device: AVCaptureDevice?) {
            // Asked with every redraw: only another camera is news.
            guard device?.uniqueID != followed else { return }
            followed = device?.uniqueID
            watching = nil
            guard let device else { return }
            let coordinator = AVCaptureDevice.RotationCoordinator(device: device, previewLayer: previewLayer)
            rotation = coordinator
            watching = coordinator.observe(\.videoRotationAngleForHorizonLevelPreview, options: [.initial, .new]) { [weak self] coordinator, _ in
                let angle = coordinator.videoRotationAngleForHorizonLevelPreview
                DispatchQueue.main.async { self?.turn(to: angle) }
            }
        }

        private func turn(to angle: CGFloat) {
            guard let connection = previewLayer.connection, connection.isVideoRotationAngleSupported(angle) else { return }
            connection.videoRotationAngle = angle
        }
    }

    func makeUIView(context: Context) -> PreviewView {
        let view = PreviewView()
        view.previewLayer.session = camera.session
        view.previewLayer.videoGravity = .resizeAspectFill
        view.isAccessibilityElement = true
        view.follow(camera.current)
        return view
    }

    func updateUIView(_ view: PreviewView, context: Context) {
        view.follow(camera.current)
    }
}

/// A caption's "HH:mm". The formatter is made once: the captions are rebuilt on
/// every voice-level update, and a DateFormatter is costly to create.
/// Caption times are 24-hour "HH:mm" whatever the region, as the captions
/// have always shown them: a narrow, fixed-width HUD stamp. The formatter
/// takes the current time zone before each use, so a time-zone change while
/// the app runs is shown at once.
private let captionTimeFormatter: DateFormatter = {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.dateFormat = "HH:mm"
    return formatter
}()

func captionTime(_ date: Date) -> String {
    let zone = NSTimeZone.default   // what a new formatter would take
    if captionTimeFormatter.timeZone != zone { captionTimeFormatter.timeZone = zone }
    return captionTimeFormatter.string(from: date)
}
