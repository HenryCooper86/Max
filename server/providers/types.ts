import type {
  ClientEvent,
  DeviceResultEvent,
  SessionStartEvent,
  ToolResultEvent,
  VisionFramesEvent
} from "../../shared/agent";
import type { ProfileItem } from "../../shared/profile";
import type { UserMemoryTurn } from "../user-memory";
import type { NavPromptSpeech } from "../routing";
import type { ResumeState } from "../session-resume";
import type { ToolDefinition } from "../tools";

export type { ClientEvent, SessionStartEvent, VoiceGender } from "../../shared/agent";

/** How a line of speakNavLine's waits: the longest it waits for an answer under way to end before it
 *  cuts what is left of it. Left out: the provider's own longest wait. */
export type NavLineOptions = { waitMs?: number };

// shared/agent.ts's hazard.report variant has no standalone exported name (it
// is inline in the ClientEvent union) — same situation crash-escalation.ts
// solved for crash.alert/crash.cancel, and the same fix: derive it here with
// Extract rather than duplicating the field list. Export when a consumer imports it by name.
type HazardReportEvent = Extract<ClientEvent, { type: "hazard.report" }>;

export type ProviderTelemetry = {
  serverEvent(payload: unknown, bytes: number): void;
  /** Something the relay did that the client is not told, for the conversation's record. */
  relayEvent?(payload: unknown): void;
  serverAudio(bytes: number): void;
  ttsFallback(): void;
};

export type ProviderSessionContext = {
  /** Optional admission check for a model or deterministic flow tool call. */
  allowToolCall?(name: string, kind: "builtin" | "external" | "unavailable"): boolean;
  /** Final model reply after any tool follow-ups for a typed Studio replay. */
  onTurnAnswer?(text: string): void;
  /** The relay's id for this session (tools receive it). */
  sessionId?: string;
  /** Who the session belongs to: the signed-in account, or the `userId` the
   *  owner's backend stamped on the session token. */
  userId?: string;
  /** Facts the owner's backend stamped on the session token. Unlike the
   *  client's own `context`, the client cannot change these. */
  trustedContext?: string;
  /** Nobody will say where the user is (a visitor of the homepage demo). The weather of the relay's default place,
   *  which other sessions start with, would be taken for the weather where they are: there is none. */
  placeUnknown?: boolean;
  /** Bounded, server-owned history for the authenticated user. */
  previousConversation?: {
    updatedAt: number;
    turns: UserMemoryTurn[];
    /** What the user said about themselves. Reaches the prompt even when there are no turns. */
    profile: ProfileItem[];
    /** What was said before `turns`, in a few sentences a model wrote. */
    summary?: string;
  };
  /** How the session reaches its user. A phone call has no screen and can be
   *  hung up; a web session has neither property. */
  channel?: "web" | "phone";
  /** Tools that exist only for this session (a phone call's transfer and
   *  keypad tools). Offered alongside the relay's own. */
  sessionTools?: readonly ToolDefinition[];
  /** Where the conversation left off, when this session resumes an earlier
   *  one (server/session-resume.ts). */
  resume?: ResumeState;
  /** Called whenever the conversation's resumable state changes. */
  saveResume?(state: ResumeState): void;
  /** Ends the session from the relay's side: the client is told why
   *  (`session.ended`) and the connection closes. */
  endSession?(reason: string): void;
  /** Live read of whether the relay currently has a route planned — backed by
   *  server/routing.ts's createNavHandler().activeRoute(), the same signal
   *  createNavPromptHandler already trusts to gate relay nav prompts. Not a
   *  snapshot: call it fresh each time, since the underlying route can start
   *  or clear over the life of the session. A provider with no fabrication
   *  guard (or any other reason to know route state) omits reading it;
   *  session-controller.ts passes it unconditionally. */
  routeActive?: () => boolean;
  /** The address the user gave for a place ("home", "work", or a name they used), or undefined when they have not
   *  said. Live, so a place said earlier in this conversation counts. Present only where Max remembers the user:
   *  an anonymous session has none, and a navigation request for "home" there asks for the address instead. */
  savedPlace?: (label: string) => string | undefined;
  /** Captures the route generation being stopped. Invoke the returned callback
   * only when the device confirms it stopped; a newer route must survive a
   * delayed acknowledgment for this command. */
  captureNavigationStop?: () => () => void;
};

export type AgentProvider = {
  start(event: SessionStartEvent, context?: ProviderSessionContext): Promise<void>;
  startAudio(): Promise<void>;
  sendAudio(chunk: Buffer): Promise<void>;
  stopAudio(): Promise<void>;
  close(): Promise<void>;
  /** Toggles the guided demo ride. Providers without a demo tour omit this. */
  setGuidedDemo?(enabled: boolean): Promise<void>;
  /**
   * False while the voice backend is disconnected or reconnecting, so nothing
   * said can be heard or answered. Max Cloud bills only while this is not
   * false. Providers that cannot tell omit this.
   */
  upstreamUsable?(): boolean | undefined;
  /** Mid-ride rider position update; `speedKmh` is the phone's GPS speed, or undefined when it has none.
   *  Providers without location context omit this. */
  updateLocation?(lat: number, lon: number, speedKmh?: number): Promise<void>;
  /** Result of a dispatched device command. Providers without a device-action
   *  path omit this. */
  deviceResult?(event: DeviceResultEvent): Promise<void>;
  /** A hazard the embedded board detected and already announced — flows
   *  upward only (see shared/agent.ts's hazard.report doc comment). Every
   *  provider gates its watch governor on this. */
  hazardReport?(event: HazardReportEvent): Promise<void>;
  /** One frame the rider asked Max to look at. Providers without a vision path
   *  omit this. */
  cameraFrame?(event: { commandId: string; image: string }): Promise<void>;
  /** One chunk of a multi-frame gallery understanding request. Providers
   *  without a vision path omit this. */
  visionFrames?(event: VisionFramesEvent): Promise<void>;
  /** Attaches the relay-spoken route summary to the most recently issued
   *  navigation.start command, once server/routing.ts's createNavHandler has
   *  resolved a destination and planned a route (see its onRouteAnnounced
   *  option, wired in session-controller.ts). Providers without a navigation
   *  confirmation path omit this. */
  attachNavOkSpeech?(speech: string): void;
  /** Speaks a relay-composed navigation line that has no associated
   *  device.command to reconcile against — the reroute-success
   *  confirmation (server/routing.ts's onRerouteAnnounced option, wired in
   *  session-controller.ts) and the helmet's pairing prompts. One transcript send, mirroring
   *  applyDeviceReconciliation's own delivery shape
   *  (transcriptEvent(..., "agent", text, { final: true, useBrowserSpeech:
   *  true }) → send). Providers without a navigation confirmation path omit
   *  this. */
  speakNavLine?(text: string, options?: NavLineOptions): void;
  /** Speaks relay-validated, relay-composed RDK guidance. */
  speakNavPrompt?(speech: NavPromptSpeech): void;
  /** A turn the user typed. Resolves `false` when the backend cannot take
   *  typed turns. Providers without typed input omit this. */
  textInput?(text: string): Promise<boolean | void>;
  /** The user wants no more of the answer being made. Providers that cannot stop one omit this. */
  stopReply?(): Promise<void>;
  /** A picture the user showed, with or without words. Resolves `false` when
   *  the backend cannot take pictures. Providers without image input omit this. */
  imageInput?(image: { data: string; mimeType: string }, text?: string): Promise<boolean | void>;
  /** A frame of the user's live video. Resolves `false` when the backend
   *  cannot take video. Providers without it omit this. */
  videoFrame?(image: { data: string; mimeType: string }): Promise<boolean | void>;
  /** The user's video has stopped: the last frame is forgotten. */
  videoStop?(): Promise<void>;
  /** A client's answer to a `tool.call`. Providers without tools omit this. */
  toolResult?(event: ToolResultEvent): Promise<void>;
};
