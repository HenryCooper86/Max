import { createMusicController, EMPTY_MUSIC, type MusicControl } from "../lib/music";
// The hands-free session brain: relay WebSocket lifecycle (connect, reconnect,
// event fan-out), session settings, and the start/stop hands-free flow. Audio
// I/O lives in useAudioPlayback / useMicCapture.

import { useCallback, useEffect, useRef, useState } from "react";
import type { TurnState } from "../components/VisorVisual";
import { useLanguage } from "../components/LanguageToggle";
import {
  IDLE_CLOSE_CODE,
  UNAUTHORIZED_CLOSE_CODE,
  USAGE_LIMIT_CLOSE_CODE,
  type AgentHealth,
  type AudioPlan,
  type ConnectionState,
  type ProviderCapabilities,
  type SessionModality,
  type VoiceEqualizer,
  type VoiceEqualizerOptions,
  type VoicePersonality
} from "../../shared/agent";
import { createBargeInGuard } from "../../shared/barge-in";
import { validateAgentEvent } from "../../shared/events";
import { detectLanguage } from "../../shared/language";
import { NAV_FABRICATION_CLEAR_DETAIL } from "../../shared/nav-fabrication";
import { MOCK_ROUTE } from "../../shared/nav-fixtures";
import {
  defaultTestCaseForCampaign,
  findTestingCampaign,
  findTestingTestCase,
  type TestingTestCase
} from "../../shared/testing";
import {
  approxDistanceKm,
  combineHazardLevels,
  scenarioDefaultMode,
  scenarioLabel,
  type DemoScenario,
  type RideMode
} from "../../shared/ride";
import type { Weather } from "../types";
import {
  BARGE_IN_HEARD_WITHIN_MS,
  BARGE_IN_MIC_RMS,
  DEFAULT_CAPABILITIES,
  DEFAULT_MEMORY,
  DEFAULT_PACKET_STATS,
  DEFAULT_RIDE_CONTEXT,
  MAX_RECONNECT_ATTEMPTS,
  RIDE_MODE_LABELS,
  SAMPLE_RATE,
  SCENARIO_HAZARDS
} from "../lib/constants";
import {
  clearStoredTranscript,
  loadStoredSettings,
  loadStoredTranscript,
  saveStoredSettings,
  saveStoredTranscript
} from "../lib/persistence";
import {
  createAgentSocket,
  RtcFirstSocket,
  socketTransport,
  WEBRTC_CONNECT_MS,
  type AgentSocket,
  type VoiceTransport
} from "../lib/agent-socket";
import { WEBRTC_RETRY_AFTER_MS } from "../../sdk/src/webrtc";
import type { TranslationKey } from "../lib/i18n";
import { fetchMaxVoice } from "../lib/read-aloud";
import { equalizerForSession, normalizeEqualizer, usableEqualizerOptions } from "../lib/equalizer";
import { createNavigationController, MAX_FIX_ACCURACY_M, FIX_MAX_AGE_MS, type NavPhase } from "../lib/navigation";
import { createRideSimulator } from "../lib/nav-simulator";
import { deviceAudioDeclaration, fetchAgentHealth, getRiderLocation, mapTurnState } from "../lib/utils";
import type {
  HazardAlertState,
  PermissionStateLabel,
  RideHudContext,
  RiderLocation,
  SessionMemoryState,
  Telemetry,
  TranscriptItem,
  VoiceGender
} from "../types";
import { useAudioPlayback } from "./useAudioPlayback";
import { displayedMetricLatency } from "../lib/metric-latency";
import { CHAT_IDLE_GRACE_MS, CHAT_MAX_CHARS, turnWaiting, type ChatTurn } from "../lib/text-chat";
import { useMicCapture } from "./useMicCapture";

const storedSettings = loadStoredSettings();
const initialTesterId = storedSettings.testerId ?? `tester-${Math.random().toString(36).slice(2, 8)}`;
const LOCATION_START_GRACE_MS = 900;
// Equaliser changes restart a live session (the relay sets the filters at
// session start); a slider drag waits this long after its last tick.
export const EQUALIZER_RESTART_DEBOUNCE_MS = 400;
const HEALTH_POLL_MS = 5000;
// Mid-ride location updates: send at most one per interval, and only after
// real movement — the relay only refetches weather past ~20 km anyway.
const LOCATION_UPDATE_MIN_INTERVAL_MS = 60_000;
const LOCATION_UPDATE_MIN_MOVE_KM = 0.25;
const clientEnv = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env ?? {};

/**
 * Something the rider needs to be told and cannot see from the rest of the
 * screen. The relay words its own errors; the client's are translation keys, so
 * they follow the interface language if it changes while they are shown.
 * `info` is the end of a conversation; `error` is a failure.
 */
export type VoiceNotice = ({ kind: "error" | "info"; key: TranslationKey } | { kind: "error"; text: string }) & {
  /** The conversation carries on after this one (a refused picture, a retry): it is taken down after a while. */
  passing?: true;
};

/** How long something the conversation carries on after stays on screen. */
const PASSING_NOTICE_MS = 8_000;

/** How long the connection of a start may take to open. */
const OPEN_TIMEOUT_MS = 8_000;

/** Why hands-free could not start, in words the rider can act on. */
class StartFailure extends Error {
  constructor(readonly key: TranslationKey) {
    super(key);
  }
}

/**
 * The notice for a conversation the relay ended and then closed, with `reason` from its
 * `session.ended`. Without one the close is the relay's idle timeout. A reason this client
 * does not know (a newer relay's) is an ended conversation, and no more is claimed.
 */
function endedNotice(reason: string | null): VoiceNotice {
  const key: TranslationKey =
    reason === null
      ? "voice.notice.idle"
      : reason === "idle"
        ? "voice.notice.endedIdle"
        : reason === "max_duration"
          ? "voice.notice.endedLimit"
          : "voice.notice.endedAgent";
  return { kind: "info", key };
}

/** A fix that is well formed but too imprecise for guidance, and current enough to use for weather. */
function isCoarseFix(
  point: RiderLocation,
  accuracy: number,
  timestamp: number,
  lastAcceptedAt: number | null
): boolean {
  const now = Date.now();
  return (
    Number.isFinite(point.lat) &&
    Number.isFinite(point.lon) &&
    Math.abs(point.lat) <= 90 &&
    Math.abs(point.lon) <= 180 &&
    Number.isFinite(accuracy) &&
    accuracy > MAX_FIX_ACCURACY_M &&
    Number.isFinite(timestamp) &&
    now - timestamp < FIX_MAX_AGE_MS &&
    timestamp <= now + 1000 &&
    (lastAcceptedAt === null || timestamp >= lastAcceptedAt)
  );
}

function delay(ms: number) {
  return new Promise<void>((resolve) => window.setTimeout(resolve, ms));
}

function stripControlChars(value: string) {
  return value
    .split("")
    .filter((char) => {
      const code = char.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .join("");
}

function testerRegionLabel(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || navigator.language || "browser";
  } catch {
    return "browser";
  }
}

function deviceLabel(): string {
  const userAgent = navigator.userAgent || "browser";
  if (/iPhone/i.test(userAgent)) return "iPhone Safari";
  if (/iPad/i.test(userAgent)) return "iPad Safari";
  if (/Android/i.test(userAgent)) return "Android browser";
  if (/Macintosh/i.test(userAgent)) return "macOS browser";
  if (/Windows/i.test(userAgent)) return "Windows browser";
  return userAgent.slice(0, 120);
}

function networkType(): string {
  const connection = (navigator as Navigator & { connection?: { effectiveType?: string; type?: string } }).connection;
  return connection?.effectiveType || connection?.type || "unknown";
}

export function useHelmetAgent() {
  const [connected, setConnected] = useState(false);
  const [listening, setListening] = useState(false);
  const [notice, setNotice] = useState<VoiceNotice | null>(null);
  // Counts the relay's "this session is no longer valid" closes, so the app
  // checks the sign-in at once instead of at its next periodic check.
  const [authRejections, setAuthRejections] = useState(0);
  useEffect(() => {
    if (!notice?.passing) return;
    const timer = window.setTimeout(
      () => setNotice((current) => (current === notice ? null : current)),
      PASSING_NOTICE_MS
    );
    return () => window.clearTimeout(timer);
  }, [notice]);
  const [provider, setProvider] = useState("mock");
  const [connectionState, setConnectionState] = useState<ConnectionState>("offline");
  const [health, setHealth] = useState<AgentHealth | null>(null);
  const [capabilities, setCapabilities] = useState<ProviderCapabilities>(DEFAULT_CAPABILITIES);
  const [latencyMs, setLatencyMs] = useState(0);
  // Transcripts remain hidden until App resolves the authenticated account.
  // The selected owner is an immutable account UUID, never a mutable username.
  const [transcript, setTranscript] = useState<TranscriptItem[]>([]);
  const [voiceGender, setVoiceGenderState] = useState<VoiceGender>(storedSettings.voiceGender ?? "female");
  // The style the listener picked, or undefined to follow the owner's default.
  const [voicePersonality, setVoicePersonalityState] = useState<VoicePersonality | undefined>(
    storedSettings.voiceStyle
  );
  // Voice backend the wearer picked (an AgentHealth.voice.providers id), or ""
  // for the relay default. Sent with every session.start.
  const [voiceProvider, setVoiceProviderState] = useState(storedSettings.voiceProvider ?? "");
  // The wearer's equaliser choice (null = relay default). Sent with
  // session.start when the relay reports an adjustable equaliser.
  const [equalizer, setEqualizerState] = useState<VoiceEqualizer | null>(storedSettings.equalizer ?? null);
  // The equaliser's on/off switch; off asks the relay for a flat curve while
  // keeping the wearer's choice for when it is switched back on.
  const [equalizerEnabled, setEqualizerEnabledState] = useState(storedSettings.equalizerOff !== true);
  // Backend the current relay session reported in session.started.
  const [sessionProvider, setSessionProvider] = useState<string | null>(null);
  const [transport, setTransportState] = useState<VoiceTransport>(storedSettings.transport ?? "websocket");
  const [sessionTransport, setSessionTransport] = useState<VoiceTransport | null>(null);
  const [testerId, setTesterIdState] = useState(initialTesterId);
  const [testingCampaignId, setTestingCampaignIdState] = useState(
    findTestingCampaign(storedSettings.testingCampaignId).id
  );
  const [testingTestCaseId, setTestingTestCaseIdState] = useState(
    findTestingTestCase(storedSettings.testingTestCaseId).id
  );
  const [turnState, setTurnState] = useState<TurnState>("idle");
  const [weather, setWeather] = useState<Weather | null>(null);
  const [rideContext, setRideContext] = useState<RideHudContext>(DEFAULT_RIDE_CONTEXT);
  const [hazardAlert, setHazardAlert] = useState<HazardAlertState | null>(null);
  const [telemetry, setTelemetry] = useState<Telemetry>({ asrMs: 0, thinkMs: 0, firstAudioMs: 0, totalMs: 0 });
  const [sessionMemory, setSessionMemory] = useState<SessionMemoryState>(DEFAULT_MEMORY);
  const [micPermission, setMicPermission] = useState<PermissionStateLabel>("unknown");
  const [locationPermission, setLocationPermission] = useState<PermissionStateLabel>("unknown");
  const [guidedDemo, setGuidedDemoState] = useState(false);
  // Guidance HUD state, owned by the navigation controller below via its
  // `onState` callback. reset() (on socket close) does NOT emit through
  // onState, so every reset() call site also sets this back to idle itself —
  // otherwise a stale "guiding" card would survive a disconnect.
  const [navState, setNavState] = useState<NavPhase>({ phase: "idle" });
  // Transcript ids above this floor belong to the current relay session and
  // may be flagged via turn.feedback. MAX_SAFE_INTEGER = nothing flaggable.
  const [feedbackFloorId, setFeedbackFloorId] = useState(Number.MAX_SAFE_INTEGER);

  const [starting, setStarting] = useState(false);

  // Text chat: the same socket and session code, started with `modality: "text"`. Nothing here is a voice
  // session, so none of the voice state (connected, connectionState, turnState) is touched by it.
  /** The socket in `socketRef` is a text chat. */
  const textModeRef = useRef(false);
  /** The text chat's relay session has started (`session.started` with `modality: "text"`). */
  const textReadyRef = useRef(false);
  const [textConnected, setTextConnected] = useState(false);
  const [chatTurn, setChatTurnState] = useState<ChatTurn | null>(null);
  const chatTurnRef = useRef<ChatTurn | null>(null);
  const chatKeyRef = useRef(0);
  const [chatNotice, setChatNotice] = useState<VoiceNotice | null>(null);
  /** Turns that failed, each with its own retry. Nothing a rider typed is dropped because another message followed. */
  const [chatFailed, setChatFailedState] = useState<ChatTurn[]>([]);
  const chatFailedRef = useRef<ChatTurn[]>([]);
  /** Text the relay never took, waiting to go back in front of the composer's draft. */
  const unsentRef = useRef<string[]>([]);
  const [unsentSeq, setUnsentSeq] = useState(0);
  /** An assistant line has come for the turn that is waiting. */
  const replyTextRef = useRef(false);
  /** The failed turn that failed because the relay said `ready` with no answer: a late answer takes it back. */
  const readyFailedKeyRef = useRef<number | null>(null);
  /** What the running voice session can do, apart from the `/health` of the default backend. */
  const [sessionCapabilities, setSessionCapabilities] = useState<ProviderCapabilities | null>(null);
  const sessionCapabilitiesRef = useRef<ProviderCapabilities | null>(null);
  const endChatRef = useRef<() => void>(() => {});
  const chatOpenRef = useRef(false);
  const chatIdleTimerRef = useRef<number | null>(null);
  const textOpenTimerRef = useRef<number | null>(null);
  const [speakingId, setSpeakingId] = useState<number | null>(null);
  const speakingRef = useRef<number | null>(null);
  // The message whose voice is still being fetched, so its button can show that.
  const [speechLoadingId, setSpeechLoadingId] = useState<number | null>(null);
  // What reads a message aloud now: the request for Max's voice, then its player.
  const readingRef = useRef<{ stop: AbortController; audio: HTMLAudioElement | null; url: string | null } | null>(null);
  // Replies already fetched in Max's voice, so reading one again starts at once. A few, newest last.
  const voiceCacheRef = useRef(new Map<string, Blob>());
  const setSessionCaps = useCallback((next: ProviderCapabilities | null) => {
    sessionCapabilitiesRef.current = next;
    setSessionCapabilities(next);
  }, []);
  const setChatFailed = useCallback((next: ChatTurn[]) => {
    chatFailedRef.current = next.slice(-20);
    setChatFailedState(chatFailedRef.current);
  }, []);
  const setChatTurn = useCallback((next: ChatTurn | null) => {
    chatTurnRef.current = next;
    setChatTurnState(next);
  }, []);
  // The relay of the session that carries the chat stops an answer when asked (`capabilities.replyStop`).
  const [replyStop, setReplyStopState] = useState(false);
  const replyStopRef = useRef(false);
  const setReplyStop = useCallback((next: boolean) => {
    replyStopRef.current = next;
    setReplyStopState(next);
  }, []);

  const socketRef = useRef<AgentSocket | null>(null);
  const transmittingRef = useRef(false);
  // Mic frames are accepted only after the relay confirms the upstream
  // provider session. The WebSocket opening alone is not provider readiness.
  const providerReadyRef = useRef(false);
  // Re-entrancy guard + cancellation token for startMic: a second toggle while
  // the (multi-await) start is in flight must not launch a parallel start, and
  // stopMic must be able to cancel a start already past its awaits.
  const startingRef = useRef(false);
  const startAttemptRef = useRef(0);
  const intentionalCloseRef = useRef(false);
  const reconnectAttemptsRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const connectRef = useRef<(resume?: boolean, text?: boolean) => void>(() => {});
  const isLiveRef = useRef(false);
  const voiceGenderRef = useRef<VoiceGender>(storedSettings.voiceGender ?? "female");
  const voicePersonalityRef = useRef<VoicePersonality | undefined>(storedSettings.voiceStyle);
  const voiceProviderRef = useRef(storedSettings.voiceProvider ?? "");
  const transportRef = useRef<VoiceTransport>(storedSettings.transport ?? "websocket");
  // Whether the relay takes WebRTC, from the latest /health; unknown until the first one, or from an older relay.
  const webRtcOfferedRef = useRef<boolean | undefined>(undefined);
  // When WebRTC last failed to connect here, so that reconnects do not wait for it again at once.
  const webRtcFailedAtRef = useRef<number | null>(null);
  const equalizerRef = useRef<VoiceEqualizer | null>(storedSettings.equalizer ?? null);
  // The app's UI language ("zh" / "en"); the assistant answers in it when it
  // speaks it. Sent with every session.start.
  const { language: uiLanguage } = useLanguage();
  const sessionLanguage: "zh" | "en" = uiLanguage === "en-US" ? "en" : "zh";
  const sessionLanguageRef = useRef(sessionLanguage);
  const equalizerEnabledRef = useRef(storedSettings.equalizerOff !== true);
  // What the relay offers, from the latest /health; read at session start.
  const equalizerOptionsRef = useRef<VoiceEqualizerOptions | undefined>(undefined);
  const equalizerRestartTimerRef = useRef<number | null>(null);
  const testerIdRef = useRef(initialTesterId);
  const testingCampaignIdRef = useRef(findTestingCampaign(storedSettings.testingCampaignId).id);
  const testingTestCaseIdRef = useRef(findTestingTestCase(storedSettings.testingTestCaseId).id);
  const testingRunIdRef = useRef(storedSettings.testingRunId ?? "");
  const testingAssignmentIdRef = useRef(storedSettings.testingAssignmentId ?? "");
  const locationRef = useRef<RiderLocation | null>(null);
  /** What this relay session was told: a location found after session.start is still owed to it. */
  const relayLocationRef = useRef<RiderLocation | null>(null);
  // The text chat connection that has the user's position, or that it is being looked up for.
  const textLocationSocketRef = useRef<AgentSocket | null>(null);
  // Timestamp of the newest fix accepted into locationRef. Survives hands-free
  // restarts, so an older cached fix can never roll the position back.
  const lastLocationAtRef = useRef<number | null>(null);
  // Mirrors `locationPermission` state for `navController`'s
  // `hasLocationPermission` closure, captured once at controller creation
  // (see the `useState(() => createNavigationController(...))` below) — a
  // plain read of the state variable there would close over its
  // first-render value ("unknown") forever. Kept current at every site that
  // sets `locationPermission`.
  const locationPermissionRef = useRef<PermissionStateLabel>("unknown");
  const rideModeRef = useRef<RideMode>(DEFAULT_RIDE_CONTEXT.mode);
  const scenarioRef = useRef<DemoScenario>(DEFAULT_RIDE_CONTEXT.scenario);
  const transcriptTurnRef = useRef(0);
  const hazardClearTimerRef = useRef<number | null>(null);
  const guidedDemoRef = useRef(false);
  // Latest server-issued session memory, echoed back in session.start so a
  // settings-change restart keeps the agent's short-term memory.
  const sessionMemoryRef = useRef<SessionMemoryState>(DEFAULT_MEMORY);
  // Relay-issued delivery ids already spoken by browser TTS. Unlike text/time
  // heuristics, these never suppress identical words from a genuine new turn.
  const spokenDeliveryIdsRef = useRef(new Set<string>());
  const lastQualityReportAtRef = useRef(0);
  const transcriptOwnerRef = useRef<string | null>(null);
  // Why the relay said it was ending the conversation (`session.ended`), for the
  // notice shown when the close that follows arrives.
  const endedReasonRef = useRef<string | null>(null);
  // The relay's handle on the conversation in progress (`session.started.resume`).
  // Only an automatic reconnect sends it back; a start the rider asked for begins
  // a new conversation, and anything that ends the conversation drops it.
  const resumeIdRef = useRef<string | null>(null);
  // The 演示导航/演示偏航 ride simulator, if one is currently running.
  const navSimulatorRef = useRef<{ start(detour: boolean): void; stop(): void } | null>(null);

  const onInterrupted = useCallback(() => {
    setTurnState("listening");
  }, []);

  const {
    playPcm16,
    playStream,
    stopStream,
    stopAgentSpeech,
    dropReplyAudio,
    speak,
    speakWarning,
    ensurePlaybackContext,
    closePlayback,
    getPlaybackAnalyser
  } = useAudioPlayback({
    voiceGenderRef,
    transmittingRef,
    onInterrupted
  });

  // Keep a stable controller for event handlers; its commands and route ids
  // belong to one relay session. Both socket close and settings replacement
  // reset it before another session can receive navigation output.
  const [musicState, setMusicState] = useState(EMPTY_MUSIC);
  const [musicController] = useState(() =>
    createMusicController({
      createAudio: () => new Audio(),
      onState: setMusicState,
      revokeUrl: (url) => URL.revokeObjectURL(url),
      language: () => sessionLanguageRef.current
    })
  );
  useEffect(() => () => musicController.clear(), [musicController]);

  const [navController] = useState(() =>
    createNavigationController({
      sendJson: (payload) => {
        const socket = socketRef.current;
        if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
      },
      onState: setNavState,
      // Only a KNOWN denial blocks the start — "prompt"/"unknown" (location
      // never yet requested this session) must not be treated as a denial,
      // or the very first hands-free nav command of a session would wrongly
      // fail before geolocation ever got a chance to prompt.
      hasLocationPermission: () => locationPermissionRef.current !== "denied",
      language: () => sessionLanguageRef.current
    })
  );

  // How the current relay session wants an interruption confirmed
  // (session.started.audio.bargeIn): "relay", its word is final, until a
  // session announces otherwise. That is also what a relay without the audio
  // contract gets.
  const bargeInModeRef = useRef<AudioPlan["bargeIn"]>("relay");
  // `bargeIn: "confirm"`: the relay asks for it when the browser reports no
  // echo cancellation, because its detector may then be hearing our own
  // speaker. The cut waits for our microphone to hear the wearer as well.
  const [bargeInGuard] = useState(() =>
    createBargeInGuard({ rmsThreshold: BARGE_IN_MIC_RMS, windowMs: BARGE_IN_HEARD_WITHIN_MS })
  );
  // Stable, so the capture graph's message handler is built once.
  const observeMicFrame = useCallback((rms: number) => bargeInGuard.observe(rms), [bargeInGuard]);
  const micReplacedRef = useRef<(replaced: boolean) => void>(() => undefined);
  const onMicReplaced = useCallback((replaced: boolean) => micReplacedRef.current(replaced), []);
  const {
    voiceLevel,
    getMicAnalyser,
    getMicTrack,
    packetStats,
    setPacketStats,
    audioProcessing,
    readAudioProcessing,
    ensureMic,
    releaseMic,
    setTrackEnabled,
    resetFrameWindow
  } = useMicCapture({ socketRef, transmittingRef, providerReadyRef, onFrameRms: observeMicFrame, onMicReplaced });
  // The first session.start of a page goes out before the microphone is open, so it cannot say what the
  // browser does to the audio. audio.start is sent with the track open: it carries the declaration, and
  // the relay then leaves audio the browser has already cleaned alone.
  const sendAudioStart = useCallback(
    (socket: AgentSocket) => {
      socket.send(JSON.stringify({ type: "audio.start", ...deviceAudioDeclaration(readAudioProcessing()) }));
    },
    [readAudioProcessing]
  );
  /** WebRTC sends the microphone as a track: the one that is open now, if any. */
  const attachMicrophone = useCallback(
    (socket: AgentSocket | null) => {
      if (socket instanceof RtcFirstSocket) socket.setMicrophone(getMicTrack());
    },
    [getMicTrack]
  );
  const audioProcessingRef = useRef(audioProcessing);
  useEffect(() => {
    audioProcessingRef.current = audioProcessing;
  }, [audioProcessing]);

  // Live spectrum taps for the voice display: the wearer's microphone, or the
  // assistant's PCM playback. Either may be absent (not started, browser
  // TTS, test doubles); the display then synthesises its spectrum.
  const getVoiceAnalyser = useCallback(
    (source: "mic" | "playback"): AnalyserNode | null =>
      (source === "mic" ? getMicAnalyser?.() : getPlaybackAnalyser?.()) ?? null,
    [getMicAnalyser, getPlaybackAnalyser]
  );

  // Persist the browser-side transport/signal quality with the session
  // evidence. One report per second is enough for QA without adding noisy
  // control traffic to the real-time audio stream.
  useEffect(() => {
    const socket = socketRef.current;
    if (!transmittingRef.current || socket?.readyState !== WebSocket.OPEN) return;
    const now = Date.now();
    if (now - lastQualityReportAtRef.current < 900) return;
    lastQualityReportAtRef.current = now;
    socket.send(JSON.stringify({ type: "testing.metric", ...packetStats }));
  }, [packetStats]);

  /** Switches the local ride log to the authenticated account. A logout hides
   * it without deleting it; a different user receives only their own cache. */
  const selectTranscriptOwner = useCallback((userId: string | null) => {
    if (transcriptOwnerRef.current === userId) return;
    transcriptOwnerRef.current = userId;
    // Another account never sees this one's chat: its text chat, failed turns and unsent text end here.
    endChatRef.current();
    const restored = userId ? loadStoredTranscript(userId) : [];
    transcriptTurnRef.current = restored.at(-1)?.id ?? 0;
    // The carried-over destination and intent belong to the account that made
    // them; the next account's first session must not start with them.
    sessionMemoryRef.current = DEFAULT_MEMORY;
    resumeIdRef.current = null;
    setSessionMemory(DEFAULT_MEMORY);
    setFeedbackFloorId(Number.MAX_SAFE_INTEGER);
    setTranscript(restored);
  }, []);

  // Persist the conversation so a refresh or crash doesn't lose the ride log.
  // Debounced: live ASR revises the last item several times a second, and each
  // write is a synchronous JSON.stringify of up to 200 items on the same main
  // thread doing 16 kHz audio work. Restored items are forced final anyway, so
  // trailing-edge writes lose nothing.
  useEffect(() => {
    const ownerId = transcriptOwnerRef.current;
    if (!ownerId) return;
    const timer = window.setTimeout(() => saveStoredTranscript(ownerId, transcript), 400);
    return () => window.clearTimeout(timer);
  }, [transcript]);

  const pushTranscript = useCallback(
    (speaker: "rider" | "agent", text: string, final: boolean, turnId: string, deliveryId: string) => {
      const cleanText = text.trim();
      if (!cleanText) return;
      const language = detectLanguage(cleanText);
      const now = Date.now();
      setTranscript((items) => {
        const last = items.at(-1);
        const existingIndex = items.findIndex((item) => item.turnId === turnId);
        if (existingIndex >= 0) {
          const existing = items[existingIndex]!;
          if (existing.text === cleanText && existing.final === final && existing.deliveryId === deliveryId) {
            return items;
          }
          return items.map((item, index) =>
            index === existingIndex ? { ...item, at: now, text: cleanText, final, language, deliveryId } : item
          );
        }

        transcriptTurnRef.current += 1;
        const finalizedItems = last && !last.final ? [...items.slice(0, -1), { ...last, final: true }] : items;
        return [
          ...finalizedItems,
          {
            id: transcriptTurnRef.current,
            turnId,
            deliveryId,
            at: now,
            speaker,
            text: cleanText,
            final,
            language
          }
        ];
      });
    },
    []
  );

  const clearTranscript = useCallback(() => {
    setTranscript([]);
    const ownerId = transcriptOwnerRef.current;
    if (ownerId) clearStoredTranscript(ownerId);
  }, []);

  // Persist the settings refs in one place. The tester id keeps its last
  // non-empty value: persisting "" (a field cleared mid-edit) would generate a
  // fresh random id on the next load and orphan the tester's server-side stats.
  const lastNonEmptyTesterIdRef = useRef(initialTesterId);
  const persistSettings = useCallback(() => {
    if (testerIdRef.current) lastNonEmptyTesterIdRef.current = testerIdRef.current;
    saveStoredSettings({
      voiceGender: voiceGenderRef.current,
      ...(voicePersonalityRef.current ? { voiceStyle: voicePersonalityRef.current } : {}),
      ...(voiceProviderRef.current ? { voiceProvider: voiceProviderRef.current } : {}),
      ...(transportRef.current === "webrtc" ? { transport: "webrtc" } : {}),
      ...(equalizerRef.current ? { equalizer: equalizerRef.current } : {}),
      ...(equalizerEnabledRef.current ? {} : { equalizerOff: true }),
      testerId: lastNonEmptyTesterIdRef.current,
      testingCampaignId: testingCampaignIdRef.current,
      testingTestCaseId: testingTestCaseIdRef.current,
      testingRunId: testingRunIdRef.current,
      testingAssignmentId: testingAssignmentIdRef.current
    });
  }, []);

  useEffect(() => {
    if (!storedSettings.testerId) persistSettings();
    // Run once on mount to persist the generated id only when needed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Shared with the admin panel so a clear action can refresh the dashboard
  // immediately instead of waiting out the poll interval.
  // Monotonic: a slow token-less poll must not overwrite the fresh post-login
  // response (last-write-wins made the locked-stats banner flash after login).
  const healthRequestSeqRef = useRef(0);
  const healthRequestsInFlightRef = useRef(0);
  const refreshHealth = useCallback(async () => {
    const seq = ++healthRequestSeqRef.current;
    healthRequestsInFlightRef.current += 1;
    try {
      const nextHealth = await fetchAgentHealth();
      if (!nextHealth || seq !== healthRequestSeqRef.current) return;
      // Only the ten-band shape is usable; an older relay's offer is ignored.
      equalizerOptionsRef.current = usableEqualizerOptions(nextHealth.voice?.equalizer);
      webRtcOfferedRef.current = nextHealth.webrtc;
      setHealth(nextHealth);
      setProvider(nextHealth.provider);
      setCapabilities(nextHealth.capabilities);
    } finally {
      healthRequestsInFlightRef.current -= 1;
    }
  }, []);

  useEffect(() => {
    // Skip polls while the tab is hidden — a backgrounded HUD refreshing the
    // QA dashboard 12×/min serves nobody. Refresh immediately on return.
    const poll = () => {
      if (!document.hidden && healthRequestsInFlightRef.current === 0) void refreshHealth();
    };
    const onVisibility = () => {
      poll();
    };
    void refreshHealth();
    const timer = window.setInterval(poll, HEALTH_POLL_MS);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refreshHealth]);

  // Warm the speech-synthesis voice list. `getVoices()` is empty until the async
  // `voiceschanged` event fires in Chrome, so the first TTS-fallback reply on a
  // cold load would otherwise miss gender/locale selection. Touching it on mount
  // kicks off the load so voices are ready by the time a reply arrives.
  useEffect(() => {
    if (!("speechSynthesis" in window)) return;
    const synth = window.speechSynthesis;
    synth.getVoices();
    const onVoicesChanged = () => synth.getVoices();
    synth.addEventListener("voiceschanged", onVoicesChanged);
    return () => synth.removeEventListener("voiceschanged", onVoicesChanged);
  }, []);

  useEffect(() => {
    if (!navigator.permissions?.query) return;
    // The query is async, so guard against the effect being torn down (e.g. a
    // StrictMode remount) before it resolves, and remove every "change" listener
    // on cleanup so they don't accumulate across mounts.
    let active = true;
    const cleanups: Array<() => void> = [];
    const trackPermission = async (name: PermissionName, setter: (state: PermissionStateLabel) => void) => {
      try {
        const status = await navigator.permissions.query({ name });
        if (!active) return;
        const update = () => setter(status.state);
        update();
        status.addEventListener("change", update);
        cleanups.push(() => status.removeEventListener("change", update));
      } catch {
        setter("unknown");
      }
    };
    void trackPermission("microphone" as PermissionName, setMicPermission);
    void trackPermission("geolocation", (state) => {
      locationPermissionRef.current = state;
      setLocationPermission(state);
    });
    return () => {
      active = false;
      for (const cleanup of cleanups) cleanup();
    };
  }, []);

  // Stops transmitting but keeps the audio graph alive (the track is disabled,
  // so no real audio is captured) for an instant restart next time. Declared
  // before connect() so the close-handler paths that end hands-free can use it.
  const stopMic = useCallback(() => {
    // Invalidate any in-flight startMic so it can't re-enable transmission
    // after its awaits resolve.
    startAttemptRef.current += 1;
    startingRef.current = false;
    setStarting(false);
    transmittingRef.current = false;
    setTrackEnabled(false);
    resetFrameWindow();
    setListening(false);
    setTurnState("idle");
    // Cancel any reconnect armed by an earlier unexpected drop. stopMic is the
    // rider's explicit "stop hands-free"; letting a backed-off reconnect fire
    // afterwards would silently re-open the relay (and a live upstream slot)
    // against that stop — the same reason disconnect() clears it.
    if (reconnectTimerRef.current) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    reconnectAttemptsRef.current = 0;
    // A stopped session is over: there is nothing to carry on.
    resumeIdRef.current = null;
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "audio.stop" }));
    }
  }, [resetFrameWindow, setTrackEnabled]);

  // The headset was disconnected, or the microphone unplugged, in the middle of a session.
  useEffect(() => {
    micReplacedRef.current = (replaced) => {
      const socket = socketRef.current;
      attachMicrophone(socket);
      if (!replaced) {
        stopMic();
        setNotice({ kind: "error", key: "voice.notice.micUnavailable" });
      } else if (providerReadyRef.current && socket?.readyState === WebSocket.OPEN) {
        // Another device may treat its signal differently.
        sendAudioStart(socket);
      }
    };
  }, [attachMicrophone, sendAudioStart, stopMic]);

  /** No more is coming of a reply still marked as being written: what is shown of it is all there is. */
  const settleTranscript = useCallback(() => {
    setTranscript((items) =>
      items.some((item) => !item.final) ? items.map((item) => (item.final ? item : { ...item, final: true })) : items
    );
  }, []);

  /** A waiting chat turn that cannot go on: shown as failed, with a tap to retry. */
  const failChatTurn = useCallback(() => {
    const turn = chatTurnRef.current;
    if (!turn) return;
    settleTranscript();
    setChatTurn(null);
    setChatFailed([
      ...chatFailedRef.current,
      { ...turn, phase: "failed", failure: turn.phase === "echoed" ? "interrupted" : "notSent" }
    ]);
  }, [setChatFailed, setChatTurn, settleTranscript]);

  /** Gives a turn the relay never took back to the composer, so nothing the rider typed is lost. */
  const restoreChatDraft = useCallback(() => {
    const turn = chatTurnRef.current;
    if (!turn) return;
    if (turn.phase === "echoed") {
      failChatTurn();
      return;
    }
    setChatTurn(null);
    unsentRef.current.push(turn.text);
    setUnsentSeq((count) => count + 1);
  }, [failChatTurn, setChatTurn]);

  /** The text handed back to the composer, to go in front of whatever is typed there. */
  const takeUnsentDraft = useCallback((): string => {
    const text = unsentRef.current.join("\n");
    unsentRef.current = [];
    return text;
  }, []);

  const clearTextTimers = useCallback(() => {
    if (chatIdleTimerRef.current !== null) window.clearTimeout(chatIdleTimerRef.current);
    if (textOpenTimerRef.current !== null) window.clearTimeout(textOpenTimerRef.current);
    chatIdleTimerRef.current = null;
    textOpenTimerRef.current = null;
  }, []);

  /** Closes the text chat, if one is open. `keepResume`: the next one carries the conversation on. */
  const closeTextChat = useCallback(
    (keepResume = false) => {
      clearTextTimers();
      const socket = socketRef.current;
      if (textModeRef.current && socket) {
        intentionalCloseRef.current = true;
        socketRef.current = null;
        socket.close();
        navController.reset();
        setNavState({ phase: "idle" });
        if (!keepResume) resumeIdRef.current = null;
        failChatTurn();
      }
      textModeRef.current = false;
      textReadyRef.current = false;
      setTextConnected(false);
    },
    [clearTextTimers, failChatTurn, navController]
  );

  /** Ends the conversation: the text chat, its resume id, every waiting or failed turn, the notice and the speech. */
  /** Stops reading a message aloud: the voice still being fetched is not wanted, and playing stops. */
  const stopReadAloud = useCallback(() => {
    const reading = readingRef.current;
    readingRef.current = null;
    if (reading) {
      reading.stop.abort();
      reading.audio?.pause();
      if (reading.url) URL.revokeObjectURL(reading.url);
    }
    speakingRef.current = null;
    setSpeakingId(null);
    setSpeechLoadingId(null);
  }, []);

  const endChat = useCallback(() => {
    closeTextChat(false);
    // The conversation a text chat would carry on is over; a running voice session keeps its own.
    if (!socketRef.current) resumeIdRef.current = null;
    setChatTurn(null);
    setChatFailed([]);
    unsentRef.current = [];
    readyFailedKeyRef.current = null;
    setChatNotice(null);
    stopReadAloud();
  }, [closeTextChat, setChatFailed, setChatTurn, stopReadAloud]);
  useEffect(() => {
    endChatRef.current = endChat;
  }, [endChat]);

  /** The text chat stays open only while Chat is showing and the page is in front, plus a short grace. */
  const evaluateChatIdle = useCallback(() => {
    if (!textModeRef.current || !socketRef.current) return;
    const inFront = chatOpenRef.current && !(typeof document !== "undefined" && document.hidden);
    if (inFront) {
      if (chatIdleTimerRef.current !== null) window.clearTimeout(chatIdleTimerRef.current);
      chatIdleTimerRef.current = null;
      return;
    }
    if (chatIdleTimerRef.current !== null) return;
    chatIdleTimerRef.current = window.setTimeout(() => {
      chatIdleTimerRef.current = null;
      closeTextChat(true);
    }, CHAT_IDLE_GRACE_MS);
  }, [closeTextChat]);

  const setChatOpen = useCallback(
    (open: boolean) => {
      chatOpenRef.current = open;
      // Reading aloud belongs to the open Chat.
      if (!open) stopReadAloud();
      evaluateChatIdle();
    },
    [evaluateChatIdle, stopReadAloud]
  );

  useEffect(() => {
    document.addEventListener("visibilitychange", evaluateChatIdle);
    return () => document.removeEventListener("visibilitychange", evaluateChatIdle);
  }, [evaluateChatIdle]);

  /**
   * Tells a text chat where the user is, for the weather: once a connection, and only where location is allowed
   * already. Typing a message is no moment for a permission prompt. While the position is not known, each message looks
   * again: location may have been off, or not allowed, when the chat connected.
   */
  const shareTextChatLocation = useCallback((socket: AgentSocket) => {
    if (locationPermissionRef.current !== "granted" || textLocationSocketRef.current === socket) return;
    textLocationSocketRef.current = socket;
    void getRiderLocation().then((location) => {
      if (!location) {
        if (textLocationSocketRef.current === socket) textLocationSocketRef.current = null;
        return;
      }
      locationRef.current = location;
      if (socketRef.current !== socket || socket.readyState !== WebSocket.OPEN) return;
      relayLocationRef.current = location;
      socket.send(JSON.stringify({ type: "location.update", lat: location.lat, lon: location.lon }));
    });
  }, []);

  const connect = useCallback(
    (resume = false, text = false) => {
      const existing = socketRef.current;
      if (existing && (existing.readyState === WebSocket.OPEN || existing.readyState === WebSocket.CONNECTING)) {
        return;
      }
      intentionalCloseRef.current = false;
      const isText = text;
      // Only a reconnect after a drop carries the conversation on; a start the
      // rider asked for (or a settings restart) begins a new one.
      if (!resume) resumeIdRef.current = null;
      const resumeId = resume ? resumeIdRef.current : null;
      if (!isText) setConnectionState("connecting");

      const failedAt = webRtcFailedAtRef.current;
      const webRtc =
        !isText &&
        transportRef.current === "webrtc" &&
        webRtcOfferedRef.current !== false &&
        (failedAt === null || Date.now() - failedAt >= WEBRTC_RETRY_AFTER_MS);
      const socket = createAgentSocket(
        webRtc
          ? {
              onStream: playStream,
              onStreamEnd: stopStream,
              onUnavailable: () => (webRtcFailedAtRef.current = Date.now())
            }
          : undefined
      );
      // Open already when a settings change or a reconnect replaces a live session.
      if (!isText) attachMicrophone(socket);
      socket.binaryType = "arraybuffer";
      socketRef.current = socket;
      textModeRef.current = isText;
      textReadyRef.current = false;
      providerReadyRef.current = false;
      if (isText) {
        // A chat that never starts is not left waiting: its turn is shown as not sent.
        if (textOpenTimerRef.current !== null) window.clearTimeout(textOpenTimerRef.current);
        textOpenTimerRef.current = window.setTimeout(() => {
          textOpenTimerRef.current = null;
          if (socketRef.current !== socket || textReadyRef.current) return;
          intentionalCloseRef.current = true;
          socketRef.current = null;
          textModeRef.current = false;
          setTextConnected(false);
          socket.close();
          navController.reset();
          setNavState({ phase: "idle" });
          failChatTurn();
          setChatNotice({ kind: "error", key: "chat.notice.connectFailed" });
        }, OPEN_TIMEOUT_MS);
      }
      // Each session announces its own plan.
      bargeInModeRef.current = "relay";

      /** Barge-in: the relay heard the wearer over the agent's speech. Under
       *  `bargeIn: "confirm"` the cut waits for our microphone to agree. */
      const requestBargeIn = () => {
        if (bargeInModeRef.current !== "confirm") {
          stopAgentSpeech();
          return;
        }
        // The guard confirms at once when the microphone has already heard the
        // wearer, and from a later frame when it has not. By then the relay has
        // often moved on to "thinking": cut the leftover reply, and leave the
        // turn's state and status to the relay's events.
        let confirmedAtOnce = true;
        bargeInGuard.request(() => stopAgentSpeech(confirmedAtOnce));
        confirmedAtOnce = false;
      };

      /** The text chat's socket closed. Only a turn still waiting for its answer is worth a word. */
      const closedTextChat = (code: number) => {
        clearTextTimers();
        textReadyRef.current = false;
        textModeRef.current = false;
        socketRef.current = null;
        setTextConnected(false);
        navController.reset();
        setNavState({ phase: "idle" });
        if (intentionalCloseRef.current) return;
        const turn = chatTurnRef.current;
        if (code === UNAUTHORIZED_CLOSE_CODE || code === USAGE_LIMIT_CLOSE_CODE) {
          resumeIdRef.current = null;
          restoreChatDraft();
          if (code === UNAUTHORIZED_CLOSE_CODE) setAuthRejections((count) => count + 1);
          setChatNotice((current) =>
            current && "text" in current
              ? current
              : {
                  kind: "error",
                  key: code === USAGE_LIMIT_CLOSE_CODE ? "voice.notice.usageLimit" : "voice.notice.sessionExpired"
                }
          );
          return;
        }
        // An idle close, or any drop with nothing waiting, is just "not connected": the next send reconnects
        // and carries the conversation on.
        if (!turn || !turnWaiting(turn)) return;
        // Its words were shown back, so the relay has the turn: sending it again could ask twice.
        if (turn.phase === "echoed") {
          failChatTurn();
          return;
        }
        if (turn.retried) {
          failChatTurn();
          setChatNotice({ kind: "error", key: "chat.notice.connectFailed" });
          return;
        }
        // Not echoed, so it may not have arrived: one reconnect, and the turn goes out again only from there.
        setChatTurn({ ...turn, phase: "connecting", retried: true });
        connectRef.current(true, true);
      };

      socket.addEventListener("open", () => {
        reconnectAttemptsRef.current = 0;
        // A pending backoff retry is moot once a connection is open.
        if (reconnectTimerRef.current) {
          window.clearTimeout(reconnectTimerRef.current);
          reconnectTimerRef.current = null;
        }
        if (isText) {
          setTextConnected(true);
        } else {
          setConnected(true);
          setSessionTransport(socketTransport(socket));
          setConnectionState("relay");
          // Only turns from THIS relay session are flaggable: the relay matches
          // turn.feedback against its current session transcript, so flagging a
          // restored/previous-session turn could tag the wrong turn.
          setFeedbackFloorId(transcriptTurnRef.current);
        }
        const location = locationRef.current;
        relayLocationRef.current = location;
        const sessionEqualizer = equalizerForSession(
          equalizerRef.current,
          equalizerOptionsRef.current,
          equalizerEnabledRef.current
        );
        socket.send(
          JSON.stringify({
            type: "session.start",
            sampleRate: SAMPLE_RATE,
            channels: 1,
            // What the browser is already doing to the microphone, when it has
            // told us (see docs/audio/contract.md). Left out until it has.
            // A text chat has no microphone.
            ...(isText
              ? { modality: "text" satisfies SessionModality }
              : deviceAudioDeclaration(audioProcessingRef.current)),
            // Mid-edit (field cleared) the last real id keeps stats continuity.
            testerId: testerIdRef.current || lastNonEmptyTesterIdRef.current,
            testerRegion: testerRegionLabel(),
            testingCampaignId: testingCampaignIdRef.current,
            testingTestCaseId: testingTestCaseIdRef.current,
            ...(testingRunIdRef.current ? { testingRunId: testingRunIdRef.current } : {}),
            ...(testingAssignmentIdRef.current ? { testingAssignmentId: testingAssignmentIdRef.current } : {}),
            appVersion: clientEnv.VITE_APP_VERSION ?? "0.1.0",
            gitCommit: clientEnv.VITE_GIT_COMMIT ?? "local",
            deviceLabel: deviceLabel(),
            browserLanguage: navigator.language || "unknown",
            networkType: networkType(),
            platform: "web",
            voiceGender: voiceGenderRef.current,
            ...(voicePersonalityRef.current ? { voicePersonality: voicePersonalityRef.current } : {}),
            ...(voiceProviderRef.current ? { voiceProvider: voiceProviderRef.current } : {}),
            ...(sessionEqualizer ? { equalizer: sessionEqualizer } : {}),
            language: sessionLanguageRef.current,
            rideMode: rideModeRef.current,
            scenario: scenarioRef.current,
            ...(location ? { lat: location.lat, lon: location.lon } : {}),
            ...(resumeId ? { resume: resumeId } : {}),
            memory: sessionMemoryRef.current
          })
        );
        // The guided tour and audio stream live in the provider instance, so a
        // fresh session must be told about both again.
        if (isText) return;
        if (guidedDemoRef.current) socket.send(JSON.stringify({ type: "demo.guided", enabled: true }));
        if (transmittingRef.current) sendAudioStart(socket);
      });

      socket.addEventListener("message", (message) => {
        // Ignore a socket already superseded by a newer one (same guard as the
        // close/error handlers): after a settings-change restart, messages
        // queued on the old socket still dispatch and would play stale PCM and
        // mutate the fresh session's transcript/turn state.
        if (socketRef.current !== socket) return;
        if (message.data instanceof ArrayBuffer) {
          // playPcm16 can throw (e.g. AudioContext creation limits); keep it from
          // escaping the WebSocket message handler as an unhandled error.
          try {
            playPcm16(message.data);
          } catch (error) {
            console.error("PCM playback failed", error);
          }
          return;
        }

        try {
          // Validate instead of blind-casting: a malformed event from a skewed
          // relay is dropped here rather than rendering NaN/undefined in the HUD.
          // Unknown event types (newer relay) are ignored silently.
          const event = validateAgentEvent(JSON.parse(String(message.data)));
          if (!event) return;
          // Only tells why the close that follows is not a drop.
          if (event.type === "session.ended") {
            endedReasonRef.current = event.reason;
            resumeIdRef.current = null;
            return;
          }
          if (event.type === "session.started" && isText) {
            // A relay that did not honor the text chat would have started a voice session: end it.
            if (event.modality !== "text") {
              clearTextTimers();
              intentionalCloseRef.current = true;
              socketRef.current = null;
              textModeRef.current = false;
              setTextConnected(false);
              socket.close();
              navController.reset();
              setNavState({ phase: "idle" });
              restoreChatDraft();
              setChatNotice({ kind: "error", key: "chat.notice.unavailable" });
              return;
            }
            textReadyRef.current = true;
            setReplyStop(event.capabilities?.replyStop === true);
            shareTextChatLocation(socket);
            if (textOpenTimerRef.current !== null) window.clearTimeout(textOpenTimerRef.current);
            textOpenTimerRef.current = null;
            resumeIdRef.current = event.resume ?? null;
            endedReasonRef.current = null;
            setChatNotice(null);
            // The turn that asked for this connection goes out now, once.
            const waiting = chatTurnRef.current;
            if (waiting?.phase === "connecting") {
              setChatTurn({ ...waiting, phase: "sent" });
              socket.send(JSON.stringify({ type: "text.input", text: waiting.text }));
            }
            evaluateChatIdle();
            return;
          }
          if (event.type === "session.started") {
            providerReadyRef.current = true;
            setProvider(event.provider);
            setSessionProvider(event.provider);
            setCapabilities(event.capabilities);
            setSessionCaps(event.capabilities);
            setReplyStop(event.capabilities?.replyStop === true);
            // Over WebRTC the relay drops the rest of the reply as it says `hearing`: nothing is left to confirm.
            bargeInModeRef.current = socketTransport(socket) === "webrtc" ? "relay" : (event.audio?.bargeIn ?? "relay");
            isLiveRef.current = event.mode !== "mock";
            setConnectionState("ready");
            endedReasonRef.current = null;
            resumeIdRef.current = event.resume ?? null;
            setNotice(null);
          }
          if (event.type === "connection" && !isText) {
            setConnectionState(event.state);
          }
          if (event.type === "status" && isText && event.state === "ready") {
            // The relay is done with the turn. An echoed turn with no assistant line is an empty answer: the
            // composer must not wait for it for ever. A `ready` before the echo (or at session start) is not about it.
            const waiting = chatTurnRef.current;
            if (waiting?.phase === "echoed") {
              if (replyTextRef.current) {
                // A relay older than the mark on a reply's last piece ends one this way.
                settleTranscript();
                setChatTurn(null);
              } else {
                readyFailedKeyRef.current = waiting.key;
                failChatTurn();
              }
            }
          }
          if (event.type === "status" && !isText) {
            if (event.state === "hearing") {
              // A reply the relay cut itself has no wearer's voice behind it to
              // confirm: stop now, whatever the plan says.
              if (event.cause === "relay" || event.detail === NAV_FABRICATION_CLEAR_DETAIL) stopAgentSpeech();
              else requestBargeIn();
            }
            if (event.state === "connecting") setConnectionState("provider");
            if (event.state === "ready") setConnectionState("ready");
            if (event.state === "closed") setConnectionState("offline");
            if (transmittingRef.current) setTurnState((prev) => mapTurnState(event.state, prev));
          }
          if (event.type === "transcript") {
            // The user's words cut nothing: `hearing` did when the speech began, and by now what plays may be the
            // answer to them.
            pushTranscript(event.speaker, event.text, event.final !== false, event.turnId, event.deliveryId);
            // The relay showing the typed words back means it has the turn; its answer finishes the wait.
            const waiting = chatTurnRef.current;
            if (event.speaker === "agent") {
              replyTextRef.current = true;
              // An answer that came after `ready` already marked its turn failed: it was not failed after all.
              if (readyFailedKeyRef.current !== null) {
                const key = readyFailedKeyRef.current;
                readyFailedKeyRef.current = null;
                setChatFailed(chatFailedRef.current.filter((turn) => turn.key !== key));
              }
            }
            if (waiting && event.final !== false) {
              if (event.speaker === "rider" && waiting.phase !== "echoed") {
                replyTextRef.current = false;
                readyFailedKeyRef.current = null;
                setChatTurn({ ...waiting, phase: "echoed" });
              }
              // Only of the turn the relay has shown back: the end of an answer the rider stopped
              // can still arrive after the next message has gone out.
              if (event.speaker === "agent" && waiting.phase === "echoed") setChatTurn(null);
            }
            // Nothing is spoken on its own in a text chat; the rider taps a message to hear it.
            if (!isText && event.speaker === "agent" && (event.useBrowserSpeech ?? event.final !== false)) {
              const spoken = spokenDeliveryIdsRef.current;
              if (!spoken.has(event.deliveryId)) {
                spoken.add(event.deliveryId);
                if (spoken.size > 512) {
                  const oldest = spoken.values().next().value;
                  if (oldest) spoken.delete(oldest);
                }
                speak(event.text);
              }
            }
          }
          if (event.type === "hazard.alert") {
            // Proactive ADAS warning: cut any in-progress agent speech so the
            // alert is heard immediately, speak it, then surface it and auto-dismiss.
            if (event.interrupt && !isText) {
              stopAgentSpeech();
              // After `hearing` the relay has dropped the reply itself; here it goes on sending it.
              if (socket instanceof RtcFirstSocket) socket.clearSpeech();
            }
            if (!isText) {
              void speakWarning(`${event.message} ${event.advice}`, { language: sessionLanguageRef.current }).then(
                (result) => {
                  if (socketRef.current === socket && result === "unavailable") {
                    setNotice({ kind: "error", key: "voice.notice.safetyTone", passing: true });
                  }
                }
              );
            }
            // Only status events (gated on transmittingRef) ever map turnState
            // back, so don't set "speaking" when hands-free is off — it would
            // stick until the next mic toggle.
            if (transmittingRef.current && !isText) setTurnState("speaking");
            // A non-numeric TTC would make the auto-dismiss timeout NaN, which
            // fires immediately — flashing the safety banner for one frame.
            const ttcSeconds = Number.isFinite(event.ttcSeconds) ? event.ttcSeconds : 6;
            setHazardAlert({
              threat: event.threat,
              direction: event.direction,
              severity: event.severity,
              label: event.label,
              message: event.message,
              advice: event.advice,
              ttcSeconds
            });
            if (hazardClearTimerRef.current) window.clearTimeout(hazardClearTimerRef.current);
            hazardClearTimerRef.current = window.setTimeout(() => setHazardAlert(null), (ttcSeconds + 2) * 1000);
          }
          if (event.type === "metric") {
            const measuredLatency = displayedMetricLatency(event);
            if (measuredLatency !== undefined) setLatencyMs(measuredLatency);
            setPacketStats((stats) => ({
              ...stats,
              outgoingFps: event.outgoingFps ?? stats.outgoingFps,
              droppedFrames: event.droppedFrames ?? stats.droppedFrames
            }));
          }
          if (event.type === "weather") {
            setWeather({
              description: event.description,
              temperatureC: event.temperatureC,
              windSpeedKmh: event.windSpeedKmh,
              isDay: event.isDay,
              riskLevel: event.riskLevel ?? "normal",
              riderAdvice: event.riderAdvice ?? "天气风险较低，保持正常安全骑行。"
            });
            // The ride context's hazardLevel is owned by the server's ride.context
            // events (already fused with weather there). Don't fold weather in again
            // here: combineHazardLevels only raises, so a weather event that *lowers*
            // the risk would leave rideContext.hazardLevel stuck high — and the live
            // path can go a whole session between ride.context events. The helmet and
            // ride-pulse tints fuse the current weather at render time (App.tsx), so
            // weather risk is reflected without ratcheting this state.
          }
          if (event.type === "ride.context") {
            setRideContext({
              mode: event.mode,
              modeLabel: event.modeLabel,
              scenario: event.scenario,
              scenarioLabel: event.scenarioLabel,
              speedKmh: event.speedKmh ?? 0,
              // Treat an empty string as missing too, matching the iOS/Android
              // parsers (routePhase.isEmpty / ifEmpty) — all three clients then
              // show the fallback instead of a blank field for a server that
              // ever sends "".
              routePhase: event.routePhase || "等待路线信息",
              network: event.network || "online",
              batteryPct: event.batteryPct ?? 0,
              hazardLevel: event.hazardLevel,
              glanceableFocus: event.glanceableFocus
            });
            // The guided tour drives scenario/mode server-side; mirror them so the
            // toggles and a later restartSession stay in sync with the tour.
            scenarioRef.current = event.scenario;
            rideModeRef.current = event.mode;
          }
          if (event.type === "session.memory") {
            const memory = {
              language: event.language,
              destination: event.destination,
              lastIntent: event.lastIntent,
              responseMode: event.responseMode
            };
            sessionMemoryRef.current = memory;
            setSessionMemory(memory);
          }
          if (event.type === "telemetry") {
            setTelemetry({
              asrMs: Math.max(0, event.asrMs),
              thinkMs: Math.max(0, event.thinkMs),
              firstAudioMs: Math.max(0, event.firstAudioMs),
              totalMs: Math.max(0, event.totalMs)
            });
          }
          if (event.type === "device.command") {
            if (isText && event.action !== "music.control") {
              // A text chat has no route to guide and no screen of a phone's: say so at once.
              socket.send(
                JSON.stringify({
                  type: "device.result",
                  commandId: event.commandId,
                  status: "unsupported",
                  reason: "text.chat"
                })
              );
            } else if (event.action === "music.control") {
              const control = event.args.control;
              if (["play", "pause", "next", "previous"].includes(String(control))) {
                void musicController
                  .perform(control as MusicControl, typeof event.args.app === "string" ? event.args.app : undefined)
                  .then((result) => {
                    if (socketRef.current === socket && socket.readyState === WebSocket.OPEN) {
                      socket.send(JSON.stringify({ type: "device.result", commandId: event.commandId, ...result }));
                    }
                  });
              } else {
                socket.send(
                  JSON.stringify({
                    type: "device.result",
                    commandId: event.commandId,
                    status: "unsupported",
                    reason: "action.mismatch"
                  })
                );
              }
            } else {
              navController.handleDeviceCommand(event);
            }
          }
          if (!isText && (event.type === "nav.route" || event.type === "nav.error")) {
            navController.handleAgentEvent(event);
          }
          // Most of the relay's errors are about one request, and the conversation goes on. One that
          // ends it is followed by a close, which decides what stays on screen.
          if (event.type === "error") {
            // The turn it answers is over, and the message asks the rider to send again: it can be retried.
            if (chatTurnRef.current) failChatTurn();
            if (isText) setChatNotice({ kind: "error", text: event.message });
            else setNotice({ kind: "error", text: event.message, passing: true });
          }
        } catch {
          // A message this client cannot handle is dropped; the next one still counts.
        }
      });

      socket.addEventListener("close", (event) => {
        // Ignore a socket already superseded by a newer one (e.g. a restart).
        if (socketRef.current !== socket) return;
        if (isText) {
          closedTextChat(event.code);
          return;
        }
        // A typed turn waiting on a voice session that is gone is not answered by the next one.
        if (turnWaiting(chatTurnRef.current)) failChatTurn();
        setSessionCaps(null);
        // Speech still buffered would play on with nobody able to interrupt it: no `hearing` can come any more.
        // After a goodbye, and the close the relay follows it with, it is heard out.
        if (!intentionalCloseRef.current && event.code !== IDLE_CLOSE_CODE) dropReplyAudio();
        setConnected(false);
        setConnectionState("offline");
        setFeedbackFloorId(Number.MAX_SAFE_INTEGER);
        socketRef.current = null;
        isLiveRef.current = false;
        providerReadyRef.current = false;
        // reset() clears the controller's own navigation state but never calls
        // onState (see its doc comment) — without this explicit setNavState,
        // the last "guiding"/"requesting" card would survive the disconnect as
        // a phantom HUD element.
        navController.reset();
        setNavState({ phase: "idle" });
        if (intentionalCloseRef.current) return;
        // The relay closed us for inactivity to free the upstream slot; an
        // auto-reconnect would immediately re-open it, so stay offline until the
        // rider starts hands-free again. stopMic also halts transmission — leaving
        // transmittingRef set would keep the mic hot and burn a dropped-frame
        // state update per 20 ms captured frame.
        if (event.code === IDLE_CLOSE_CODE) {
          stopMic();
          setNotice(endedNotice(endedReasonRef.current));
          return;
        }
        // Voice minutes used up, or the sign-in is gone: the relay would refuse
        // every retry with the same credentials, so stop for good and let the
        // microphone go instead of holding it open against a dead session.
        if (event.code === USAGE_LIMIT_CLOSE_CODE || event.code === UNAUTHORIZED_CLOSE_CODE) {
          stopMic();
          releaseMic();
          if (event.code === UNAUTHORIZED_CLOSE_CODE) setAuthRejections((count) => count + 1);
          const key = event.code === USAGE_LIMIT_CLOSE_CODE ? "voice.notice.usageLimit" : "voice.notice.sessionExpired";
          // The relay says why before it refuses (an expired test link, a token already used):
          // its own words stay. Ours are for a close that came with none.
          setNotice((current) =>
            current && "text" in current ? { kind: "error", text: current.text } : { kind: "error", key }
          );
          return;
        }

        // Unexpected drop: reconnect with exponential backoff.
        reconnectAttemptsRef.current += 1;
        if (reconnectAttemptsRef.current > MAX_RECONNECT_ATTEMPTS) {
          reconnectAttemptsRef.current = 0;
          stopMic();
          setConnectionState("degraded");
          setNotice({ kind: "error", key: "voice.notice.connectFailed" });
          return;
        }
        const delay = Math.min(8000, 1000 * 2 ** (reconnectAttemptsRef.current - 1));
        reconnectTimerRef.current = window.setTimeout(() => connectRef.current(true), delay);
      });

      socket.addEventListener("error", () => {
        // Ignore a socket already superseded by a newer one (e.g. a restart);
        // its abort error would otherwise flip the fresh session to "degraded".
        if (socketRef.current !== socket || isText) return;
        setConnectionState("degraded");
      });
    },
    [
      sendAudioStart,
      attachMicrophone,
      bargeInGuard,
      navController,
      musicController,
      playPcm16,
      playStream,
      stopStream,
      pushTranscript,
      releaseMic,
      setPacketStats,
      speak,
      speakWarning,
      stopAgentSpeech,
      dropReplyAudio,
      stopMic,
      clearTextTimers,
      evaluateChatIdle,
      shareTextChatLocation,
      failChatTurn,
      restoreChatDraft,
      setChatTurn,
      setChatFailed,
      setSessionCaps,
      setReplyStop,
      settleTranscript
    ]
  );

  useEffect(() => {
    connectRef.current = connect;
  }, [connect]);

  const cancelEqualizerRestart = useCallback(() => {
    if (equalizerRestartTimerRef.current === null) return;
    window.clearTimeout(equalizerRestartTimerRef.current);
    equalizerRestartTimerRef.current = null;
  }, []);
  useEffect(() => cancelEqualizerRestart, [cancelEqualizerRestart]);

  // Reopen the relay so a fresh realtime session picks up changed settings
  // (e.g. the voice gender). The mic graph is untouched, so capture continues.
  const restartSession = useCallback(() => {
    // Any restart carries the latest equaliser too; a pending one is moot.
    cancelEqualizerRestart();
    // A text chat has no voice settings to pick up: it ends, and the next message starts a new one.
    if (textModeRef.current && socketRef.current) {
      closeTextChat(false);
      return;
    }
    if (!socketRef.current) {
      // A reconnect may be waiting out its backoff with no socket open. A live session would start a new
      // conversation on this change, so the reconnect must not carry the old one on under new settings; nor may
      // the next text chat carry on one that ran on the old backend.
      resumeIdRef.current = null;
      return;
    }
    // The old socket's close event is ignored once connect() replaces it.
    // Cancel its timers and route ids here, just as the normal close path does.
    navController.reset();
    setNavState({ phase: "idle" });
    socketRef.current.close();
    connect();
  }, [cancelEqualizerRestart, closeTextChat, connect, navController]);

  // Switching the app's language mid-session restarts it, like a new voice,
  // so the assistant changes language too.
  useEffect(() => {
    if (sessionLanguageRef.current === sessionLanguage) return;
    sessionLanguageRef.current = sessionLanguage;
    restartSession();
  }, [sessionLanguage, restartSession]);

  // Switch the assistant voice. The live Doubao speaker is fixed at session
  // start, so restart the session; the mock path just uses browser TTS.
  const setVoiceGender = useCallback(
    (gender: VoiceGender) => {
      voiceGenderRef.current = gender;
      setVoiceGenderState(gender);
      persistSettings();
      // Without a socket the switch simply takes effect at the next session start.
      restartSession();
    },
    [persistSettings, restartSession]
  );

  const setVoicePersonality = useCallback(
    (personality: VoicePersonality) => {
      voicePersonalityRef.current = personality;
      setVoicePersonalityState(personality);
      persistSettings();
      restartSession();
    },
    [persistSettings, restartSession]
  );

  // Switch the voice backend. Like the voice gender, the backend is chosen at
  // session start, so a live session restarts on the same path.
  const setVoiceProvider = useCallback(
    (providerId: string) => {
      voiceProviderRef.current = providerId;
      setVoiceProviderState(providerId);
      persistSettings();
      restartSession();
    },
    [persistSettings, restartSession]
  );

  // Choose how the voice travels. A live session moves over by restarting.
  const setTransport = useCallback(
    (next: VoiceTransport) => {
      if (next === transportRef.current) return;
      transportRef.current = next;
      webRtcFailedAtRef.current = null;
      setTransportState(next);
      persistSettings();
      restartSession();
    },
    [persistSettings, restartSession]
  );

  // Choose the voice equaliser (null = the relay default). Like the backend
  // it is fixed at session start, so a live session restarts — debounced, so
  // dragging a slider restarts once, after the last change.
  const scheduleEqualizerRestart = useCallback(() => {
    cancelEqualizerRestart();
    if (!equalizerOptionsRef.current?.adjustable) return;
    if (!socketRef.current) {
      if (reconnectTimerRef.current) resumeIdRef.current = null;
      return;
    }
    equalizerRestartTimerRef.current = window.setTimeout(() => {
      equalizerRestartTimerRef.current = null;
      restartSession();
    }, EQUALIZER_RESTART_DEBOUNCE_MS);
  }, [cancelEqualizerRestart, restartSession]);

  const setEqualizer = useCallback(
    (choice: VoiceEqualizer | null) => {
      const next = choice ? normalizeEqualizer(choice) : null;
      equalizerRef.current = next;
      setEqualizerState(next);
      persistSettings();
      scheduleEqualizerRestart();
    },
    [persistSettings, scheduleEqualizerRestart]
  );

  const setEqualizerEnabled = useCallback(
    (enabled: boolean) => {
      equalizerEnabledRef.current = enabled;
      setEqualizerEnabledState(enabled);
      persistSettings();
      scheduleEqualizerRestart();
    },
    [persistSettings, scheduleEqualizerRestart]
  );

  const setTesterId = useCallback(
    (value: string) => {
      const next = stripControlChars(value.normalize("NFKC")).replace(/\s+/g, " ").trim().slice(0, 80);
      testerIdRef.current = next;
      setTesterIdState(next);
      persistSettings();
    },
    [persistSettings]
  );

  const applyTestingRideContext = useCallback((testCase: TestingTestCase) => {
    scenarioRef.current = testCase.scenario;
    rideModeRef.current = testCase.rideMode;
    const hazardLevel = combineHazardLevels(
      testCase.rideMode === "emergency" ? "critical" : testCase.rideMode === "navigation" ? "caution" : "normal",
      SCENARIO_HAZARDS[testCase.scenario]
    );
    setRideContext((context) => ({
      ...context,
      scenario: testCase.scenario,
      scenarioLabel: scenarioLabel(testCase.scenario),
      mode: testCase.rideMode,
      modeLabel: RIDE_MODE_LABELS[testCase.rideMode],
      hazardLevel
    }));
  }, []);

  const setTestingCampaignId = useCallback(
    (campaignId: string) => {
      const campaign = findTestingCampaign(campaignId);
      const currentCase = findTestingTestCase(testingTestCaseIdRef.current);
      const nextCase: TestingTestCase =
        currentCase.campaignId === campaign.id ? currentCase : defaultTestCaseForCampaign(campaign.id);
      testingCampaignIdRef.current = campaign.id;
      testingTestCaseIdRef.current = nextCase.id;
      setTestingCampaignIdState(campaign.id);
      setTestingTestCaseIdState(nextCase.id);
      persistSettings();
      applyTestingRideContext(nextCase);
      restartSession();
    },
    [applyTestingRideContext, persistSettings, restartSession]
  );

  const setTestingTestCaseId = useCallback(
    (testCaseId: string) => {
      const testCase = findTestingTestCase(testCaseId);
      const campaign = findTestingCampaign(testCase.campaignId);
      testingCampaignIdRef.current = campaign.id;
      testingTestCaseIdRef.current = testCase.id;
      setTestingCampaignIdState(campaign.id);
      setTestingTestCaseIdState(testCase.id);
      persistSettings();
      applyTestingRideContext(testCase);
      restartSession();
    },
    [applyTestingRideContext, persistSettings, restartSession]
  );

  const setTestingAssignmentContext = useCallback(
    (runId: string, assignmentId: string, testCaseId: string) => {
      const testCase = findTestingTestCase(testCaseId);
      const campaign = findTestingCampaign(testCase.campaignId);
      testingRunIdRef.current = runId.normalize("NFKC").trim().slice(0, 80);
      testingAssignmentIdRef.current = assignmentId.normalize("NFKC").trim().slice(0, 80);
      testingCampaignIdRef.current = campaign.id;
      testingTestCaseIdRef.current = testCase.id;
      setTestingCampaignIdState(campaign.id);
      setTestingTestCaseIdState(testCase.id);
      persistSettings();
      applyTestingRideContext(testCase);
      restartSession();
    },
    [applyTestingRideContext, persistSettings, restartSession]
  );

  const setRideMode = useCallback(
    (mode: RideMode) => {
      rideModeRef.current = mode;
      const hazardLevel = combineHazardLevels(
        mode === "emergency" ? "critical" : mode === "navigation" ? "caution" : "normal",
        SCENARIO_HAZARDS[scenarioRef.current]
      );
      setRideContext((context) => ({
        ...context,
        mode,
        modeLabel: RIDE_MODE_LABELS[mode],
        hazardLevel
      }));
      restartSession();
    },
    [restartSession]
  );

  const setScenario = useCallback(
    (scenario: DemoScenario) => {
      scenarioRef.current = scenario;
      const mode = scenarioDefaultMode(scenario);
      rideModeRef.current = mode;
      const hazardLevel = combineHazardLevels(
        mode === "emergency" ? "critical" : mode === "navigation" ? "caution" : "normal",
        SCENARIO_HAZARDS[scenario]
      );
      setRideContext((context) => ({
        ...context,
        scenario,
        scenarioLabel: scenarioLabel(scenario),
        mode,
        modeLabel: RIDE_MODE_LABELS[mode],
        hazardLevel
      }));
      restartSession();
    },
    [restartSession]
  );

  // Guided demo ride: the mock provider tours the scenario catalog hands-off.
  const setGuidedDemo = useCallback((enabled: boolean) => {
    guidedDemoRef.current = enabled;
    setGuidedDemoState(enabled);
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "demo.guided", enabled }));
  }, []);

  // 演示导航/演示偏航: walks a route without a real GPS fix, for QA and demos.
  // Uses the currently guided route's polyline when one exists, so a demo
  // started mid-ride continues on the real destination; otherwise falls back
  // to MOCK_ROUTE (the manual-QA flow starts the walk before the rider has
  // asked for a destination at all).
  const startNavDemo = useCallback(
    (detour: boolean) => {
      navSimulatorRef.current?.stop();
      const route = navState.phase === "guiding" ? navState.route : MOCK_ROUTE;
      const simulator = createRideSimulator({ route, onPosition: navController.updatePosition });
      navSimulatorRef.current = simulator;
      simulator.start(detour);
    },
    [navController, navState]
  );

  const stopNavDemo = useCallback(() => {
    navSimulatorRef.current?.stop();
    navSimulatorRef.current = null;
  }, []);

  // Tester flags a bad turn. Works only while the relay session is live (the
  // relay attaches the flag to the matching server-side transcript turn);
  // returns false so the UI can explain instead of silently dropping it.
  const sendTurnFeedback = useCallback((item: TranscriptItem, reason: string): boolean => {
    const socket = socketRef.current;
    if (socket?.readyState !== WebSocket.OPEN) return false;
    if (!item.turnId) return false;
    socket.send(
      JSON.stringify({ type: "turn.feedback", turnId: item.turnId, speaker: item.speaker, text: item.text, reason })
    );
    setTranscript((items) => items.map((turn) => (turn.id === item.id ? { ...turn, feedback: reason } : turn)));
    return true;
  }, []);

  /** Whether the flag control should show for a transcript item at all. */
  const canFlagTurn = useCallback(
    (item: TranscriptItem) =>
      connected && item.final && Boolean(item.turnId) && !item.feedback && item.id > feedbackFloorId,
    [connected, feedbackFloorId]
  );

  const waitForSocket = useCallback(async () => {
    const opened = async (socket: AgentSocket) => {
      if (socket.readyState === WebSocket.OPEN) return socket;
      if (socket.readyState === WebSocket.CLOSING || socket.readyState === WebSocket.CLOSED) {
        throw new Error("语音连接已关闭，请重试");
      }

      return new Promise<AgentSocket>((resolve, reject) => {
        const timeout = window.setTimeout(
          () => {
            cleanup();
            reject(new Error("语音连接打开超时"));
          },
          OPEN_TIMEOUT_MS + (socket instanceof RtcFirstSocket ? WEBRTC_CONNECT_MS : 0)
        );
        const handleOpen = () => {
          cleanup();
          resolve(socket);
        };
        const handleError = () => {
          cleanup();
          reject(new Error("语音连接打开失败"));
        };
        const handleClose = () => {
          cleanup();
          reject(new Error("语音连接已关闭，请重试"));
        };
        const cleanup = () => {
          window.clearTimeout(timeout);
          socket.removeEventListener("open", handleOpen);
          socket.removeEventListener("error", handleError);
          socket.removeEventListener("close", handleClose);
        };

        socket.addEventListener("open", handleOpen);
        socket.addEventListener("error", handleError);
        socket.addEventListener("close", handleClose);
      });
    };

    connect();
    for (;;) {
      const socket = socketRef.current;
      if (!socket) throw new Error("语音连接未创建");
      try {
        return await opened(socket);
      } catch (error) {
        // A setting changed meanwhile, such as the connection itself: wait for the socket that took this one's place.
        if (!socketRef.current || socketRef.current === socket) throw error;
      }
    }
  }, [connect]);

  /** Ends a voice socket that is still warm after hands-free stopped: a typed message must not be answered aloud. */
  const dropWarmVoiceSocket = useCallback(() => {
    const socket = socketRef.current;
    if (!socket || textModeRef.current) return;
    intentionalCloseRef.current = true;
    if (reconnectTimerRef.current) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    reconnectAttemptsRef.current = 0;
    navController.reset();
    setNavState({ phase: "idle" });
    socketRef.current = null;
    socket.close();
    resumeIdRef.current = null;
    providerReadyRef.current = false;
    setSessionCaps(null);
    setConnected(false);
    setConnectionState("offline");
  }, [navController, setSessionCaps]);

  /**
   * Sends a typed message. While hands-free runs it is a typed turn in that session; otherwise it goes to a silent
   * text chat, which is connected first if need be, and the turn goes out once the relay has started it.
   * @returns false when nothing was taken (empty, another turn still waiting, or the session cannot take it).
   */
  const sendChat = useCallback(
    (raw: string): boolean => {
      const text = raw.trim().slice(0, CHAT_MAX_CHARS);
      if (!text) return false;
      if (turnWaiting(chatTurnRef.current)) return false;
      // A reply that was cut off is let go with the next message: under the newest answer its line would read as
      // that answer's. A message that was never sent stays, being nowhere else.
      const moveOn = () => {
        setChatNotice(null);
        const unsent = chatFailedRef.current.filter((turn) => turn.failure !== "interrupted");
        if (unsent.length < chatFailedRef.current.length) setChatFailed(unsent);
      };
      const voiceRunning = startingRef.current || transmittingRef.current;
      if (voiceRunning) {
        const socket = socketRef.current;
        if (
          !socket ||
          socket.readyState !== WebSocket.OPEN ||
          textModeRef.current ||
          !providerReadyRef.current ||
          sessionCapabilitiesRef.current?.textInput !== true
        ) {
          return false;
        }
        moveOn();
        setChatTurn({ key: ++chatKeyRef.current, text, phase: "sent" });
        socket.send(JSON.stringify({ type: "text.input", text }));
        return true;
      }
      moveOn();
      const turn: ChatTurn = { key: ++chatKeyRef.current, text, phase: "connecting" };
      replyTextRef.current = false;
      dropWarmVoiceSocket();
      const socket = socketRef.current;
      if (socket && textModeRef.current) {
        // The chat is already open: straight out when it has started, or with the start still under way.
        if (textReadyRef.current && socket.readyState === WebSocket.OPEN) {
          setChatTurn({ ...turn, phase: "sent" });
          shareTextChatLocation(socket);
          socket.send(JSON.stringify({ type: "text.input", text }));
        } else {
          setChatTurn(turn);
        }
        return true;
      }
      setChatTurn(turn);
      connect(true, true);
      return true;
    },
    [connect, dropWarmVoiceSocket, setChatFailed, setChatTurn, shareTextChatLocation]
  );

  /**
   * Stops the answer being waited for or written. The relay writes no more of it and keeps what it had shown;
   * the composer takes the next message at once. Nothing happens where the relay cannot stop one, or before the
   * turn has gone out.
   */
  const stopChat = useCallback(() => {
    const turn = chatTurnRef.current;
    const socket = socketRef.current;
    if (!turn || (turn.phase !== "sent" && turn.phase !== "echoed")) return;
    if (!replyStopRef.current || !socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ type: "reply.stop" }));
    // Not failed, and nothing to ask again: the rider chose to hear no more.
    setChatTurn(null);
    settleTranscript();
  }, [setChatTurn, settleTranscript]);

  /** Sends a failed turn's words again, as a new turn the rider asked for. The others stay as they are. */
  const retryChat = useCallback(
    (key: number) => {
      const turn = chatFailedRef.current.find((failed) => failed.key === key);
      if (!turn || !sendChat(turn.text)) return false;
      setChatFailed(chatFailedRef.current.filter((failed) => failed.key !== key));
      return true;
    },
    [sendChat, setChatFailed]
  );

  /** "Clear chat": the history on this device goes, and so does the conversation the assistant would answer from. */
  const clearChat = useCallback(() => {
    endChat();
    sessionMemoryRef.current = DEFAULT_MEMORY;
    setSessionMemory(DEFAULT_MEMORY);
    clearTranscript();
  }, [clearTranscript, endChat]);

  /**
   * Reads one message aloud in Max's own voice, made by the relay; the same call again stops it. Never automatic,
   * and never in the browser's voice: when Max's voice cannot be had, the chat says so.
   */
  const toggleReadAloud = useCallback(
    (id: number, text: string) => {
      const again = speakingRef.current === id;
      stopReadAloud();
      if (again) return;
      const reading = {
        stop: new AbortController(),
        audio: null as HTMLAudioElement | null,
        url: null as string | null
      };
      readingRef.current = reading;
      speakingRef.current = id;
      setSpeakingId(id);
      const voiceGender = voiceGenderRef.current;
      const key = `${voiceGender}\n${text.trim()}`;
      const current = () => readingRef.current === reading;
      const fail = (key: TranslationKey) => {
        if (!current()) return;
        stopReadAloud();
        setChatNotice({ kind: "error", key });
      };
      void (async () => {
        let audio = voiceCacheRef.current.get(key);
        if (!audio) {
          setSpeechLoadingId(id);
          const result = await fetchMaxVoice(text.trim(), voiceGender, reading.stop.signal);
          if (!current()) return;
          setSpeechLoadingId(null);
          if (!result.ok) {
            if (result.reason !== "stopped")
              fail(result.reason === "unavailable" ? "chat.voice.unavailable" : "chat.voice.failed");
            return;
          }
          audio = result.audio;
          const cache = voiceCacheRef.current;
          cache.set(key, audio);
          while (cache.size > 12) cache.delete(cache.keys().next().value!);
        }
        reading.url = URL.createObjectURL(audio);
        const player = new Audio(reading.url);
        reading.audio = player;
        player.onended = () => {
          if (current()) stopReadAloud();
        };
        player.onerror = () => fail("chat.voice.failed");
        try {
          await player.play();
        } catch {
          fail("chat.voice.failed");
        }
      })();
    },
    [stopReadAloud]
  );

  // Start the hands-free session: grab geolocation (for live weather), open the
  // relay, and stream the mic continuously — Doubao's VAD handles turn-taking.
  const startMic = useCallback(async () => {
    if (startingRef.current) return; // a start is already in flight
    // One /agent socket at a time: a text chat ends before the voice session opens.
    closeTextChat(false);
    stopReadAloud();
    startingRef.current = true;
    setStarting(true);
    setNotice(null);
    const attempt = ++startAttemptRef.current;
    try {
      // The playback context must be created inside THIS user gesture — after
      // the location grace, socket open, and a possible mic-permission prompt
      // below, transient activation has expired and Safari would keep the
      // context suspended, muting the first agent reply.
      const warningsReady = await ensurePlaybackContext().catch(() => false);
      if (attempt !== startAttemptRef.current) return;
      if (!warningsReady) throw new StartFailure("voice.notice.safetyClips");
      // Geolocation is best-effort for live weather; fire it in parallel so a slow
      // or pending GPS prompt never blocks opening the relay or the mic. A short
      // grace window lets cached/fast coordinates make the first session.start.
      if (!locationRef.current) {
        const locationLookup = getRiderLocation().then((location) => {
          if (location) {
            locationRef.current = location;
            locationPermissionRef.current = "granted";
            setLocationPermission("granted");
          }
          // On null (denied/timeout) we leave the label to the navigator.permissions
          // tracker, which reports "denied" accurately — don't clobber it here.
          return location;
        });
        await Promise.race([locationLookup, delay(LOCATION_START_GRACE_MS)]);
      }
      const openMic = () =>
        ensureMic().catch(() => {
          throw new StartFailure("voice.notice.micUnavailable");
        });
      // First, for WebRTC: until a page may use the microphone, a browser connects it over the default route only,
      // and a relay on the local network may not be reached that way.
      if (transportRef.current === "webrtc") {
        await openMic();
        if (attempt !== startAttemptRef.current) return;
      }
      const socket = await waitForSocket().catch(() => {
        throw new StartFailure("voice.notice.connectFailed");
      });
      await openMic();
      attachMicrophone(socketRef.current);
      // stopMic ran while we were awaiting: honor the rider's stop.
      if (attempt !== startAttemptRef.current) return;
      // A settings-change restart or a backoff reconnect during the (multi-second)
      // mic-permission prompt can replace socketRef with a newer socket. Don't
      // arm transmission against the socket we opened once it's no longer current
      // — audio.start would land on the dead socket while the live one never gets
      // it, and the catch below would tear down the wrong (newer) socket.
      if (socketRef.current !== socket) return;
      stopAgentSpeech();
      setTrackEnabled(true);
      transmittingRef.current = true;
      setMicPermission("granted");
      resetFrameWindow();
      setPacketStats(DEFAULT_PACKET_STATS);
      setListening(true);
      setTurnState("listening");
      sendAudioStart(socket);
    } catch (error) {
      if (attempt !== startAttemptRef.current) return; // superseded, not a failure
      // waitForSocket starts the upstream session before getUserMedia asks for
      // permission. If mic/worklet setup fails, close that socket immediately
      // instead of holding a live Doubao slot until the 10-minute idle timer;
      // also cancel any reconnect that the failed open may have scheduled.
      intentionalCloseRef.current = true;
      if (reconnectTimerRef.current) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      reconnectAttemptsRef.current = 0;
      const failedSocket = socketRef.current;
      socketRef.current = null;
      providerReadyRef.current = false;
      failedSocket?.close();
      setSessionCaps(null);
      // Over WebRTC it was opened first. Nothing is listening, so the browser should not say that something is.
      releaseMic();
      resetFrameWindow();
      setConnected(false);
      setConnectionState("offline");
      setListening(false);
      setTurnState("idle");
      setNotice((current) => {
        // A final close that came in during the attempt has said why.
        if (current && !current.passing) return current;
        // What the rider can put right themselves (the microphone) comes before anything the relay said.
        if (error instanceof StartFailure) return { kind: "error", key: error.key };
        // The relay's own words for what went wrong stay, now that nothing follows them.
        if (current && "text" in current) return { kind: "error", text: current.text };
        return { kind: "error", key: "voice.notice.connectFailed" };
      });
    } finally {
      // Only the latest attempt owns the guard. A superseded start (bumped by a
      // newer start/stop) must not clear startingRef / flip `starting` off while
      // the newer attempt is still awaiting — nor setState after unmount.
      if (attempt === startAttemptRef.current) {
        startingRef.current = false;
        setStarting(false);
      }
    }
  }, [
    stopReadAloud,
    attachMicrophone,
    sendAudioStart,
    ensureMic,
    ensurePlaybackContext,
    releaseMic,
    resetFrameWindow,
    setPacketStats,
    setTrackEnabled,
    stopAgentSpeech,
    waitForSocket,
    closeTextChat,
    setSessionCaps
  ]);

  const disconnect = useCallback(() => {
    intentionalCloseRef.current = true;
    cancelEqualizerRestart();
    if (reconnectTimerRef.current) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    reconnectAttemptsRef.current = 0;
    if (hazardClearTimerRef.current) {
      window.clearTimeout(hazardClearTimerRef.current);
      hazardClearTimerRef.current = null;
    }
    setHazardAlert(null);
    stopMic();
    releaseMic();
    stopAgentSpeech();
    closePlayback();
    stopNavDemo();
    // The close-event handler's own navController.reset()/setNavState is
    // gated on `socketRef.current !== socket` (stale-socket guard), but this
    // function nulls socketRef.current synchronously below, BEFORE that
    // async close event fires — so the guard trips and the handler's reset
    // never runs. Every other piece of state this function tears down
    // (setConnected/setConnectionState/setTurnState) is
    // re-implemented here for the identical reason; the nav reset must be
    // too, or a logout mid-guidance leaves a phantom "guiding" card until
    // the next full page reload.
    navController.reset();
    setNavState({ phase: "idle" });
    socketRef.current?.close();
    socketRef.current = null;
    resumeIdRef.current = null;
    providerReadyRef.current = false;
    clearTextTimers();
    textModeRef.current = false;
    textReadyRef.current = false;
    setTextConnected(false);
    setChatTurn(null);
    setChatFailed([]);
    unsentRef.current = [];
    readyFailedKeyRef.current = null;
    setChatNotice(null);
    setSessionCaps(null);
    stopReadAloud();
    setConnected(false);
    setConnectionState("offline");
    setTurnState("idle");
    setNotice(null);
  }, [
    stopReadAloud,
    cancelEqualizerRestart,
    clearTextTimers,
    closePlayback,
    navController,
    releaseMic,
    setChatFailed,
    setChatTurn,
    setSessionCaps,
    stopAgentSpeech,
    stopMic,
    stopNavDemo
  ]);

  useEffect(() => () => disconnect(), [disconnect]);

  // Track the rider mid-ride so live weather follows the bike instead of the
  // start point: while hands-free is active, watch geolocation and push
  // throttled location.update events to the relay (which refetches weather
  // when the rider has moved far enough). The watch only runs while listening,
  // so a stopped session sends nothing and the relay's idle timeout still works.
  useEffect(() => {
    if (!listening) return;
    if (typeof navigator === "undefined" || !navigator.geolocation?.watchPosition) return;

    let lastSentAt = 0;
    const watchId = navigator.geolocation.watchPosition(
      (position) => {
        const next = { lat: position.coords.latitude, lon: position.coords.longitude };
        const timestamp = position.timestamp ?? Date.now();
        // Every real fix feeds guidance, independent of the throttled
        // location.update send below (which exists only to refetch weather).
        const accepted = navController.updatePosition({
          ...next,
          timestamp,
          accuracy: position.coords.accuracy
        });
        // Guidance refuses a fix coarser than a turn instruction needs, but a
        // Wi-Fi or desktop position still tells weather (and the next
        // session.start) where the rider is: the relay refetches only past ~20 km.
        // A fix the controller threw out for its timestamp (stale, future, or
        // older than one it already took) must not roll locationRef back either.
        if (!accepted && !isCoarseFix(next, position.coords.accuracy, timestamp, lastLocationAtRef.current)) return;
        // Future session.starts (settings-change restarts) carry fresh coords too.
        lastLocationAtRef.current = timestamp;
        locationRef.current = next;
        const now = Date.now();
        const lastSent = relayLocationRef.current;
        if (lastSent && now - lastSentAt < LOCATION_UPDATE_MIN_INTERVAL_MS) return;
        if (lastSent && approxDistanceKm(lastSent, next) < LOCATION_UPDATE_MIN_MOVE_KM) return;
        const socket = socketRef.current;
        if (socket?.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: "location.update", lat: next.lat, lon: next.lon }));
          lastSentAt = now;
          relayLocationRef.current = next;
        }
      },
      () => {
        /* denied/unavailable — session-start coordinates, if any, stay in effect */
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 10_000 }
    );

    return () => navigator.geolocation.clearWatch(watchId);
  }, [listening, navController]);

  // Keep the screen awake while a hands-free session is active. Mobile browsers
  // (iOS Safari 16.4+, Android Chrome) dim and then lock the screen on idle,
  // which suspends the audio context and cuts the conversation mid-ride. The
  // Wake Lock is auto-released whenever the tab is hidden, so re-acquire it when
  // the page returns to the foreground. Best-effort: unsupported browsers no-op.
  useEffect(() => {
    if (!listening) return;
    if (typeof navigator === "undefined" || !("wakeLock" in navigator)) return;

    let cancelled = false;
    let sentinel: WakeLockSentinel | null = null;

    const acquire = async () => {
      try {
        const lock = await navigator.wakeLock.request("screen");
        if (cancelled) {
          void lock.release();
          return;
        }
        sentinel = lock;
        // The browser releases the lock on its own when the tab is hidden; drop
        // our handle then, or the visibility handler would see a stale sentinel
        // and never re-acquire.
        lock.addEventListener("release", () => {
          if (sentinel === lock) sentinel = null;
        });
      } catch {
        /* lost user activation or unsupported — leave the screen on its default */
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible" && !sentinel) void acquire();
    };

    void acquire();
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibility);
      void sentinel?.release();
      sentinel = null;
    };
  }, [listening]);

  return {
    connected,
    listening,
    starting,
    notice,
    authRejections,
    packetStats,
    provider,
    connectionState,
    health,
    capabilities,
    latencyMs,
    voiceLevel,
    getVoiceAnalyser,
    transcript,
    voiceGender,
    voicePersonality,
    voiceProvider,
    equalizer,
    equalizerEnabled,
    sessionProvider: connectionState === "ready" ? sessionProvider : null,
    transport,
    setTransport,
    /** The connection the running session is on, which is the WebSocket where WebRTC could not be used. */
    sessionTransport: connected ? sessionTransport : null,
    testerId,
    testingCampaignId,
    testingTestCaseId,
    testerRegion: testerRegionLabel(),
    turnState,
    weather,
    rideContext,
    hazardAlert,
    telemetry,
    sessionMemory,
    micPermission,
    locationPermission,
    audioProcessing,
    guidedDemo,
    navState,
    musicState,
    musicController,
    startNavDemo,
    stopNavDemo,
    setVoiceGender,
    setVoicePersonality,
    setVoiceProvider,
    setEqualizer,
    setEqualizerEnabled,
    setTesterId,
    setTestingCampaignId,
    setTestingTestCaseId,
    setTestingAssignmentContext,
    setRideMode,
    setScenario,
    setGuidedDemo,
    selectTranscriptOwner,
    clearTranscript,
    /** A silent text chat is connected (never a voice session). */
    textConnected,
    /** The one typed turn waiting for its answer, or failed. */
    chatTurn,
    /** The answer being waited for can be stopped (`stopChat`). */
    chatCanStop: replyStop && (chatTurn?.phase === "sent" || chatTurn?.phase === "echoed"),
    chatFailed,
    chatNotice,
    unsentSeq,
    takeUnsentDraft,
    /** What the running voice session can do (null with none); `capabilities` is the default backend's `/health`. */
    sessionCapabilities: connected ? sessionCapabilities : null,
    clearChat,
    speakingId,
    speechLoadingId,
    sendChat,
    stopChat,
    retryChat,
    setChatOpen,
    toggleReadAloud,
    sendTurnFeedback,
    canFlagTurn,
    refreshHealth,
    startMic,
    stopMic,
    disconnect
  };
}

/** The full agent surface, for components that receive the hook's return. */
export type HelmetAgent = ReturnType<typeof useHelmetAgent>;
