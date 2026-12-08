import WebSocket, { type RawData } from "ws";
import { createTurnTaking, type TurnTaking, type TurnTakingHooks } from "./turn-watcher";
import type { VoiceGender } from "../../../shared/agent";
import type { Logger } from "../../logger";
import { openAiInputSettings } from "./turn-settings";
import {
  CLIENT_INPUT_RATE,
  CLIENT_OUTPUT_RATE,
  env,
  resamplePcm16,
  type EngineConfig,
  type EngineImage,
  type EngineEvents,
  type EngineResponseMode,
  type VoiceEngine
} from "./engine";

/**
 * Engine for realtime APIs that speak the OpenAI Realtime event protocol:
 * OpenAI itself and xAI's Grok Voice Agent, which is wire-compatible apart
 * from the handful of differences captured in `RealtimeDialect`.
 *
 * Event names are matched generously (the beta and GA names, and xAI's
 * aliases) so a vendor renaming `response.audio.delta` to
 * `response.output_audio.delta` does not silence the assistant.
 */
export type RealtimeDialect = {
  name: string;
  url: string;
  apiKey: string;
  responseMode: EngineResponseMode;
  /** PCM16 rate this upstream wants for microphone audio. */
  inputRate: number;
  voice(gender: VoiceGender): string;
  /** Builds the `session` object for `session.update`. */
  session(config: EngineConfig, voice: string): Record<string, unknown>;
  /** Builds the event that makes the model speak one exact line. */
  say(text: string): Record<string, unknown>[];
  /** Role used for silent context notes. */
  contextRole: "system" | "user";
  /** `session.type` the upstream requires on every session.update, if any. */
  sessionType?: string;
  /** The upstream and its configured model take `input_image` content. */
  images?: boolean;
  /** The session with the upstream's own turn detection switched off: the
   *  relay then says where each turn of the user's ends (./turn-watcher.ts).
   *  Dialects without it always use the upstream's detection. */
  manualTurns?(session: Record<string, unknown>): Record<string, unknown>;
};

const SAY_INSTRUCTION = "Say exactly the following line and nothing else, in the language it is written in: ";

/** The `tools` part of a realtime `session` object. Every OpenAI-compatible
 *  realtime server takes the same flat function shape. */
export function realtimeTools(config: EngineConfig): Record<string, unknown> {
  if (!config.tools.length) return {};
  return {
    tools: config.tools.map((tool) => ({
      type: "function",
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters
    })),
    tool_choice: "auto"
  };
}

/** OpenAI documents image input for gpt-realtime and later, and not for the
 *  preview models. A name without "preview" is taken to be a model that can. */
export function openAiModelTakesImages(model: string): boolean {
  return !/preview/i.test(model);
}

/** Whether the OpenAI Realtime backend, as configured, can see pictures. */
export function openAiImageInputEnabled(): boolean {
  return openAiModelTakesImages(env("OPENAI_REALTIME_MODEL") ?? "gpt-realtime");
}

/** `apiKey` overrides OPENAI_API_KEY (a Max Cloud project brings its own). */
/** `voiceName` overrides the gender-based voice (a Max Cloud project picks one). */
export function openAiDialect(apiKey?: string, voiceName?: string): RealtimeDialect {
  const model = env("OPENAI_REALTIME_MODEL") ?? "gpt-realtime";
  const base = (env("OPENAI_REALTIME_URL") ?? "wss://api.openai.com/v1/realtime").replace(/\/+$/, "");
  return {
    name: "OpenAI Realtime",
    url: `${base}?model=${encodeURIComponent(model)}`,
    apiKey: apiKey ?? env("OPENAI_API_KEY") ?? "",
    responseMode: "manual-capable",
    inputRate: 24_000,
    voice: (gender) =>
      voiceName ??
      (gender === "male"
        ? (env("OPENAI_VOICE_MALE") ?? "cedar")
        : (env("OPENAI_VOICE", "OPENAI_VOICE_FEMALE") ?? "marin")),
    session: (config, voice) => ({
      type: "realtime",
      model,
      output_modalities: ["audio"],
      instructions: config.instructions,
      audio: {
        input: {
          format: { type: "audio/pcm", rate: 24_000 },
          transcription: {
            model: env("OPENAI_TRANSCRIBE_MODEL") ?? "gpt-4o-mini-transcribe",
            ...(config.keyterms.length ? { prompt: config.keyterms.join(", ") } : {})
          },
          // Turn detection, and noise reduction when one is asked for.
          ...openAiInputSettings(config.manualResponse).settings
        },
        output: { format: { type: "audio/pcm", rate: CLIENT_OUTPUT_RATE }, voice }
      },
      ...realtimeTools(config)
    }),
    say: (text) => [
      // Out-of-band: the line is the relay's, not part of the model's own
      // conversation, so it must not steer later answers.
      { type: "response.create", response: { conversation: "none", instructions: SAY_INSTRUCTION + text } }
    ],
    contextRole: "system",
    sessionType: "realtime",
    images: openAiModelTakesImages(model),
    manualTurns: (session) => {
      const audio = (session.audio ?? {}) as Record<string, unknown>;
      const input = (audio.input ?? {}) as Record<string, unknown>;
      return { ...session, audio: { ...audio, input: { ...input, turn_detection: null } } };
    }
  };
}

/** `apiKey` overrides XAI_API_KEY (a Max Cloud project brings its own). */
export function grokDialect(apiKey?: string, voiceName?: string): RealtimeDialect {
  const model = env("XAI_VOICE_MODEL", "GROK_VOICE_MODEL") ?? "grok-voice-latest";
  const base = (env("XAI_REALTIME_URL") ?? "wss://api.x.ai/v1/realtime").replace(/\/+$/, "");
  return {
    name: "Grok Voice",
    url: `${base}?model=${encodeURIComponent(model)}`,
    apiKey: apiKey ?? env("XAI_API_KEY", "GROK_API_KEY") ?? "",
    // xAI documents server VAD without a way to defer the reply, so the relay
    // withholds unaddressed replies instead of preventing them.
    responseMode: "auto",
    inputRate: CLIENT_INPUT_RATE,
    voice: (gender) =>
      voiceName ??
      (gender === "male" ? (env("XAI_VOICE_MALE") ?? "rex") : (env("XAI_VOICE", "XAI_VOICE_FEMALE") ?? "eve")),
    session: (config, voice) => ({
      voice,
      instructions: config.instructions,
      turn_detection: { type: "server_vad" },
      audio: {
        input: {
          format: { type: "audio/pcm", rate: CLIENT_INPUT_RATE },
          transcription: {
            model: "grok-transcribe",
            ...(config.languages[0] && !["es", "pt"].includes(config.languages[0])
              ? { language_hint: config.languages[0] }
              : {}),
            ...(config.keyterms.length ? { keyterms: config.keyterms.slice(0, 100) } : {})
          }
        },
        output: { format: { type: "audio/pcm", rate: CLIENT_OUTPUT_RATE } }
      },
      ...realtimeTools(config)
    }),
    say: (text) => [
      {
        type: "conversation.item.create",
        item: { type: "force_message", role: "assistant", content: [{ type: "output_text", text }] }
      }
    ],
    contextRole: "user",
    // xAI documents `turn_detection.type` as "server_vad" or null, and
    // `input_audio_buffer.commit` for when it is null.
    manualTurns: (session) => ({ ...session, turn_detection: { type: null } })
  };
}

/**
 * Any self-hosted server that implements the OpenAI Realtime protocol in
 * front of open-weight models (Speaches, LocalAI and similar). These grew up
 * against the original, flat `session` shape, so that is what is sent; the
 * event names in both generations are already understood on the way back.
 */
export function localRealtimeDialect(): RealtimeDialect {
  const model = env("LOCAL_REALTIME_MODEL") ?? "";
  const base = (env("LOCAL_REALTIME_URL") ?? "ws://localhost:8000/v1/realtime").replace(/\/+$/, "");
  return {
    name: "Local realtime",
    url: model ? `${base}?model=${encodeURIComponent(model)}` : base,
    // Local servers rarely check the key, but the header must not be empty.
    apiKey: env("LOCAL_REALTIME_API_KEY", "LOCAL_API_KEY") ?? "local",
    responseMode: "manual-capable",
    inputRate: 24_000,
    voice: (gender) =>
      gender === "male"
        ? (env("LOCAL_REALTIME_VOICE_MALE") ?? "am_michael")
        : (env("LOCAL_REALTIME_VOICE", "LOCAL_REALTIME_VOICE_FEMALE") ?? "af_heart"),
    session: (config, voice) => ({
      modalities: ["audio", "text"],
      instructions: config.instructions,
      voice,
      input_audio_format: "pcm16",
      output_audio_format: "pcm16",
      input_audio_transcription: {
        model: env("LOCAL_REALTIME_TRANSCRIBE_MODEL") ?? "Systran/faster-whisper-small",
        ...(config.languages.length === 1 ? { language: config.languages[0] } : {})
      },
      turn_detection: { type: "server_vad", create_response: !config.manualResponse },
      ...realtimeTools(config)
    }),
    say: (text) => [{ type: "response.create", response: { instructions: SAY_INSTRUCTION + text } }],
    contextRole: "system"
  };
}

/** Offered once the owner points at a local realtime server. */
export function localRealtimeEnabled(): boolean {
  return Boolean(env("LOCAL_REALTIME_URL"));
}

type FunctionCallItem = { type?: string; call_id?: string; name?: string; arguments?: string };

type UpstreamEvent = {
  type?: string;
  delta?: string;
  transcript?: string;
  item_id?: string;
  error?: { message?: string; code?: string };
  response?: { status?: string; output?: FunctionCallItem[] };
  item?: FunctionCallItem;
  call_id?: string;
  name?: string;
  arguments?: string;
};

const AUDIO_DELTA = new Set(["response.output_audio.delta", "response.audio.delta"]);
const TEXT_DELTA = new Set([
  "response.output_audio_transcript.delta",
  "response.audio_transcript.delta",
  "response.output_text.delta",
  "response.text.delta"
]);
const TRANSCRIPTION = "conversation.item.input_audio_transcription.";

function rawToString(raw: RawData): string {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw as ArrayBuffer).toString("utf8");
}

export function createRealtimeEngine(
  dialect: RealtimeDialect,
  log: Logger,
  createSocket: (url: string, headers: Record<string, string>) => WebSocket = (url, headers) =>
    new WebSocket(url, { headers }),
  /** The relay's own turn detector, when one is set up. Replaced in tests. */
  turnTaking: (log: Logger, hooks: TurnTakingHooks) => TurnTaking = createTurnTaking
): VoiceEngine {
  let socket: WebSocket | undefined;
  let events: EngineEvents | undefined;
  let closedByRelay = false;
  let ready = false;
  let responseActive = false;
  /** `response.cancel` went out for the reply under way: a second one would only draw an error. */
  let cancelSent = false;
  /** With the relay taking the turns: whether a turn's end is answered at once, or waits for `respond()`. */
  let answerTurns = true;
  /** The user began to speak while a reply had been asked for and had not begun: it is cancelled as it begins. */
  let cancelWhenCreated = false;
  /** Where the relay asks for every reply: what the reply asked for and not begun yet answers, a typed
   *  turn or a spoken one (respond()); and what a reply asked for while another was under way, and
   *  not asked yet (respondWhenIdle), will. */
  let askedForTyped = false;
  let askedForSpoken = false;
  let waitingForTyped = false;
  let waitingForSpoken = false;
  /** A turn the relay ended is waiting behind the reply under way for its own. Cancelling that reply
   *  does not take the turn's answer with it: the upstream would have answered it by itself. */
  let turnWaiting = false;
  /** The detector went away before the upstream was ready, which had already been told to detect nothing. */
  let lostEarly: string | undefined;
  /** The newest frame of live video, until a turn of the user's begins. */
  let frame: EngineImage | undefined;
  /** The frames the conversation holds, oldest first, by the item ids given to them. */
  const frameItems: string[] = [];
  let framesShown = 0;
  // Transcript of the wearer's turn in progress, by upstream item.
  let riderItem: string | undefined;
  let riderText = "";
  let riderPending = false;
  /** The user is speaking a turn: from its speech start until its speech stops (or its transcript
   *  is complete). A turn whose speech has stopped is finished, whatever its transcript is doing. */
  let riderTurnOpen = false;
  /** A typed turn replaced the spoken one in progress: that item's transcript, which the upstream still
   *  sends, is not reported. Known by its item id, or, when none of it had come yet, as the next item
   *  transcribed before the user speaks again (for an upstream that gives no item ids, the transcript
   *  that comes until then, up to its completed one). */
  let supersededItem: string | undefined;
  let supersedeNext = false;
  // Tool calls of the current reply. The model continues only once every one
  // has its output and the reply that asked for them has finished.
  const announcedCalls = new Set<string>();
  const awaitingCalls = new Set<string>();
  let continueAfterTools = false;
  /** A `response.create` that must wait for the active reply to finish. */
  let respondWhenIdle = false;
  /** A `response.create` was sent and the upstream has not answered it yet:
   *  `responseActive` only turns true on `response.created`, a round trip later. */
  let createPending = false;

  function sendEvent(event: Record<string, unknown>): void {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event));
  }

  /** Asks for a reply now, or as soon as the current one has finished:
   *  realtime APIs reject a second concurrent response. */
  function createResponse(): void {
    createPending = true;
    turnWaiting = false;
    // A reply that is asked for answers whatever was waiting for one.
    respondWhenIdle = false;
    askedForTyped ||= waitingForTyped;
    askedForSpoken ||= waitingForSpoken;
    waitingForTyped = waitingForSpoken = false;
    sendEvent({ type: "response.create" });
  }

  /**
   * Puts the newest frame of live video into the conversation, ahead of the
   * turn that is beginning. The conversation keeps the last two: an older
   * frame is no longer what the user is showing, and every one is paid for
   * again with each reply.
   */
  function showFrame(): void {
    if (!ready || !frame) return;
    framesShown += 1;
    const id = `frame_${framesShown}`;
    sendEvent({
      type: "conversation.item.create",
      item: {
        id,
        type: "message",
        role: "user",
        content: [{ type: "input_image", image_url: `data:${frame.mimeType};base64,${frame.data}` }]
      }
    });
    frame = undefined;
    frameItems.push(id);
    while (frameItems.length > 2) sendEvent({ type: "conversation.item.delete", item_id: frameItems.shift() });
  }

  /** `kind`: what the reply is asked for, where the relay asks for every reply. */
  function requestResponse(kind?: "typed" | "spoken"): void {
    if (responseActive || createPending) {
      respondWhenIdle = true;
      if (kind === "typed") waitingForTyped = true;
      if (kind === "spoken") waitingForSpoken = true;
      return;
    }
    if (kind === "typed") askedForTyped = true;
    if (kind === "spoken") askedForSpoken = true;
    createResponse();
  }

  function cancelResponse(): void {
    if (!ready || !responseActive || cancelSent) return;
    cancelSent = true;
    sendEvent({ type: "response.cancel" });
  }

  function sendMicrophone(pcm: Buffer): void {
    const audio = resamplePcm16(pcm, CLIENT_INPUT_RATE, dialect.inputRate);
    sendEvent({ type: "input_audio_buffer.append", audio: audio.toString("base64") });
  }

  /** The user began to speak: the upstream said so, or the relay's detector did. */
  function speechStarted(): void {
    // An answer asked for an earlier spoken turn, not yet begun, would now be made with this speech in
    // the conversation after it, whoever it is for: it is not asked for. (One for a message still is.)
    if (respondWhenIdle && waitingForSpoken && !waitingForTyped && !answerTurns) {
      respondWhenIdle = false;
      waitingForSpoken = false;
    }
    // The upstream cuts the reply under way short (interrupt_response), whether or not anything of it was
    // heard: the results of its calls go back as context, and resume nothing.
    if (responseActive) continueAfterTools = false;
    riderPending = false;
    riderText = "";
    riderItem = undefined;
    riderTurnOpen = true;
    supersedeNext = false;
    // With live video on, the turn that begins is about what the camera or the screen shows now.
    showFrame();
    events?.onSpeechStarted();
  }

  /** The detector is gone: a new connection, with whichever detector is there then. Simpler and
   *  surer than changing how a running session takes its turns. */
  function loseDetector(reason: string): void {
    if (closedByRelay || !ready) return;
    ready = false;
    closedByRelay = true;
    try {
      socket?.close();
    } catch {
      /* already gone */
    }
    socket = undefined;
    events?.onClosed(`the turn detector went away (${reason})`);
  }

  const turns = turnTaking(log, {
    forward: sendMicrophone,
    onStart() {
      if (!ready) return;
      // Nothing from before this turn is part of it.
      sendEvent({ type: "input_audio_buffer.clear" });
      // What the upstream's own detection does when it hears the user: the reply under way stops,
      // and so does one that was asked for a moment ago and is still on its way.
      if (createPending && !responseActive) cancelWhenCreated = true;
      else cancelResponse();
      speechStarted();
    },
    onEnd() {
      if (!ready) return;
      riderTurnOpen = false;
      events?.onSpeechEnded?.();
      sendEvent({ type: "input_audio_buffer.commit" });
      if (!answerTurns) return;
      turnWaiting = responseActive || createPending;
      requestResponse();
    },
    onAbandon() {
      if (!ready) return;
      // Never committed, so never part of the conversation: there is nothing to answer.
      sendEvent({ type: "input_audio_buffer.clear" });
      riderPending = false;
      riderText = "";
      riderTurnOpen = false;
      events?.onRiderTranscript("", true, true);
    },
    onLost(reason) {
      // Not ready yet: the upstream is connecting, told to detect nothing. It is let go the
      // moment it is ready, rather than left to hear a user it will never answer.
      if (!closedByRelay && !ready) lostEarly = reason;
      loseDetector(reason);
    }
  });

  function functionCall(call: { call_id?: string; name?: string; arguments?: string }): void {
    if (!call.call_id || !call.name || announcedCalls.has(call.call_id)) return;
    announcedCalls.add(call.call_id);
    awaitingCalls.add(call.call_id);
    continueAfterTools = true;
    if (events?.onToolCall) {
      events.onToolCall({ callId: call.call_id, name: call.name, arguments: call.arguments ?? "" });
    } else {
      awaitingCalls.delete(call.call_id);
      sendEvent({
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: call.call_id,
          output: JSON.stringify({ error: "tools are not available" })
        }
      });
    }
  }

  function afterReply(): void {
    if (responseActive || createPending) return;
    if (continueAfterTools && awaitingCalls.size === 0) {
      continueAfterTools = false;
      respondWhenIdle = false;
      createResponse();
      return;
    }
    if (respondWhenIdle && !continueAfterTools && awaitingCalls.size === 0) {
      // A cut reply never resumes, but its calls still hold the next turn's answer until the session
      // gives them up or their results are back; only then is the waiting turn answered.
      respondWhenIdle = false;
      createResponse();
    }
  }

  /** A typed turn takes the place of the spoken one whose words are still being transcribed. */
  function supersedeSpokenTurn(): void {
    if (!riderTurnOpen) return;
    riderTurnOpen = false;
    if (riderItem) supersededItem = riderItem;
    // With no item id to know it by, what comes of its transcript is the next that comes.
    else supersedeNext = true;
    riderItem = undefined;
    riderText = "";
    riderPending = false;
  }

  function riderTranscript(event: UpstreamEvent, kind: string): void {
    if (supersedeNext && !event.item_id) {
      if (kind === "completed") supersedeNext = false;
      return;
    }
    if (supersedeNext && event.item_id) {
      supersededItem = event.item_id;
      supersedeNext = false;
    }
    if (event.item_id !== undefined && event.item_id === supersededItem) {
      if (kind === "completed") supersededItem = undefined;
      return;
    }
    if (event.item_id && event.item_id !== riderItem) {
      riderItem = event.item_id;
      riderText = "";
    }
    if (kind === "delta") riderText += event.delta ?? "";
    // "updated" (xAI) and "completed" both carry the whole transcript so far.
    else riderText = event.transcript ?? riderText;
    const final = kind === "completed";
    riderPending = !final;
    if (final) riderTurnOpen = false;
    // A completed transcription that is empty: the transcriber heard no words.
    events?.onRiderTranscript(riderText, final, final && !riderText.trim());
    if (final) riderText = "";
  }

  function handle(event: UpstreamEvent, settle: { resolve(): void; reject(error: Error): void }): void {
    const type = event.type ?? "";
    if (type === "session.updated" || (type === "session.created" && ready)) {
      ready = true;
      settle.resolve();
      if (lostEarly !== undefined) {
        const reason = lostEarly;
        lostEarly = undefined;
        // After the session has taken this connection for ready: it then asks for another.
        setImmediate(() => loseDetector(reason));
      }
      return;
    }
    if (type === "error") {
      const message = event.error?.message ?? "upstream error";
      // Cancelling a reply that already finished is routine, not a fault.
      if (event.error?.code === "response_cancel_not_active" || /no active response/i.test(message)) return;
      if (!ready) settle.reject(new Error(`${dialect.name}: ${message}`));
      else events?.onError(message);
      // A refused response.create will never be answered with response.created.
      if (createPending) {
        createPending = false;
        cancelWhenCreated = false;
        afterReply();
      }
      return;
    }
    if (type === "input_audio_buffer.speech_started") {
      // With the relay taking the turns its detector has said so already.
      if (!turns.on) speechStarted();
      return;
    }
    if (type === "input_audio_buffer.speech_stopped") {
      riderTurnOpen = false;
      if (!turns.on) events?.onSpeechEnded?.();
      return;
    }
    if (type.startsWith(TRANSCRIPTION)) {
      const kind = type.slice(TRANSCRIPTION.length);
      if (kind === "delta" || kind === "updated" || kind === "completed") riderTranscript(event, kind);
      return;
    }
    if (type === "response.created") {
      responseActive = true;
      cancelSent = false;
      createPending = false;
      if (cancelWhenCreated) {
        cancelWhenCreated = false;
        cancelResponse();
      }
      // Upstreams that never send a "completed" transcript (cumulative
      // "updated" only) mark the end of the wearer's turn by answering it.
      if (riderPending && dialect.responseMode === "auto" && riderText.trim()) {
        riderPending = false;
        events?.onRiderTranscript(riderText, true);
        riderText = "";
      }
      // Where the relay asks for every reply, each answers what it was asked for, whoever has begun to
      // speak meanwhile: a typed turn, or what the relay itself found meant for the assistant.
      const asked = askedForTyped && !askedForSpoken ? "typed" : "asked";
      askedForTyped = askedForSpoken = false;
      events?.onResponseStarted(answerTurns ? undefined : { answers: asked });
      return;
    }
    if (AUDIO_DELTA.has(type)) {
      if (event.delta) events?.onAgentAudio(Buffer.from(event.delta, "base64"));
      return;
    }
    if (TEXT_DELTA.has(type)) {
      if (event.delta) events?.onAgentText(event.delta);
      return;
    }
    if (type === "response.output_item.done" && event.item?.type === "function_call") {
      functionCall(event.item);
      return;
    }
    if (type === "response.function_call_arguments.done") {
      functionCall(event);
      return;
    }
    if (type === "response.done") {
      // Some servers only list function calls in the finished response.
      for (const item of event.response?.output ?? []) if (item.type === "function_call") functionCall(item);
      const cancelled = event.response?.status === "cancelled";
      // Cut short (the user spoke over it, though nothing of it was heard to stop): its calls' results go
      // back as context, and resume nothing. The user's turn has its own reply.
      if (cancelled) continueAfterTools = false;
      responseActive = false;
      cancelSent = false;
      events?.onResponseDone({ cancelled });
      afterReply();
    }
  }

  function openUpstream(config: EngineConfig, relayTakesTurns: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = {
        resolve: () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        },
        reject: (error: Error) => {
          if (!settled) {
            settled = true;
            reject(error);
          }
        }
      };
      const upstream = createSocket(dialect.url, { Authorization: `Bearer ${dialect.apiKey}` });
      socket = upstream;
      upstream.on("open", () => {
        const session = dialect.session(config, dialect.voice(config.voiceGender));
        sendEvent({
          type: "session.update",
          session: relayTakesTurns && dialect.manualTurns ? dialect.manualTurns(session) : session
        });
      });
      upstream.on("message", (raw, isBinary) => {
        // A socket the relay has closed still delivers what was on its way, and the session
        // that was told the connection is gone would take it for the start of a new reply.
        if (isBinary || upstream !== socket) return;
        let event: UpstreamEvent;
        try {
          event = JSON.parse(rawToString(raw)) as UpstreamEvent;
        } catch {
          return;
        }
        handle(event, settle);
      });
      upstream.on("unexpected-response", (_request, response) => {
        const hint = response.statusCode === 401 || response.statusCode === 403 ? " — check the API key" : "";
        settle.reject(new Error(`${dialect.name}: HTTP ${response.statusCode}${hint}`));
      });
      upstream.on("error", (error) => {
        log.warn("realtime socket error", { backend: dialect.name, message: error.message });
        settle.reject(new Error(`${dialect.name}: ${error.message}`));
      });
      upstream.on("close", (code, reason) => {
        const detail = `closed (${code}${reason.length ? ` ${reason.toString("utf8").slice(0, 120)}` : ""})`;
        settle.reject(new Error(`${dialect.name}: ${detail}`));
        if (closedByRelay) return;
        const wasReady = ready;
        ready = false;
        // The detector listened for this connection alone: its place on the speech server is given back now,
        // not when the session gets round to closing an engine that is already gone.
        turns.close();
        if (wasReady) events?.onClosed(detail);
      });
    });
  }

  return {
    responseMode: dialect.responseMode,
    answersToolsInNewReply: true,
    dropsReplacedWords: true,
    connect(config, engineEvents) {
      events = engineEvents;
      if (!dialect.apiKey) return Promise.reject(new Error(`${dialect.name}: API key is not configured on the relay`));
      answerTurns = !config.manualResponse;
      if (!dialect.manualTurns || !turns.wanted) return openUpstream(config, false);
      // The detector first: what the upstream is told about turns depends on whether it is there.
      return turns.connect(config.languages).then((relayTakesTurns) => {
        if (closedByRelay) throw new Error(`${dialect.name}: closed before it connected`);
        return openUpstream(config, relayTakesTurns);
      });
    },
    sendAudio(pcm) {
      if (ready) turns.audio(pcm);
    },
    endInput() {
      if (ready) turns.endInput();
    },
    respond() {
      if (!ready) return;
      requestResponse("spoken");
    },
    cancel() {
      // Tool calls in flight belong to the reply being cancelled: their
      // results must not make the model resume it.
      continueAfterTools = false;
      awaitingCalls.clear();
      // A turn of the user's that ended behind this reply is still owed its own: when the reply
      // has let go, or now, when only its tools were still being waited for. (Left waiting then,
      // nothing would ever come to answer it, and it would be answered after some later reply.)
      if (turnWaiting && !responseActive && !createPending) createResponse();
      else respondWhenIdle = turnWaiting;
      if (!respondWhenIdle) waitingForTyped = waitingForSpoken = false;
      cancelResponse();
    },
    forgetTurn() {
      turnWaiting = false;
      respondWhenIdle = false;
      waitingForTyped = waitingForSpoken = false;
    },
    sendToolResult(callId, output) {
      if (!ready || !announcedCalls.has(callId)) return;
      sendEvent({ type: "conversation.item.create", item: { type: "function_call_output", call_id: callId, output } });
      if (!awaitingCalls.delete(callId)) return;
      if (!responseActive) afterReply();
    },
    sendText(text) {
      if (!ready) return;
      supersedeSpokenTurn();
      continueAfterTools = false;
      awaitingCalls.clear();
      showFrame();
      sendEvent({
        type: "conversation.item.create",
        item: { type: "message", role: "user", content: [{ type: "input_text", text }] }
      });
      requestResponse("typed");
    },
    // Pictures only where the dialect says its model takes them.
    ...(dialect.images
      ? {
          sendImage(image: EngineImage, text?: string) {
            if (!ready) return;
            // With words it is a typed turn and supersedes pending tool calls,
            // as in sendText. A silent picture must not disturb them.
            if (text) {
              supersedeSpokenTurn();
              continueAfterTools = false;
              awaitingCalls.clear();
            }
            sendEvent({
              type: "conversation.item.create",
              item: {
                type: "message",
                role: "user",
                content: [
                  { type: "input_image", image_url: `data:${image.mimeType};base64,${image.data}` },
                  ...(text ? [{ type: "input_text", text }] : [])
                ]
              }
            });
            if (!text) return;
            requestResponse("typed");
          },
          sendVideoFrame(image: EngineImage | undefined) {
            frame = image;
          }
        }
      : {}),
    say(text) {
      if (!ready) return;
      for (const event of dialect.say(text)) sendEvent(event);
    },
    updateInstructions(instructions) {
      if (!ready) return;
      sendEvent({
        type: "session.update",
        session: { ...(dialect.sessionType ? { type: dialect.sessionType } : {}), instructions }
      });
    },
    updateTools(tools) {
      if (!ready) return;
      // An empty list must be sent as such: leaving `tools` out keeps the old ones.
      sendEvent({
        type: "session.update",
        session: {
          ...(dialect.sessionType ? { type: dialect.sessionType } : {}),
          tools: tools.map((tool) => ({
            type: "function",
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters
          })),
          tool_choice: "auto"
        }
      });
    },
    addContext(text) {
      if (!ready) return;
      sendEvent({
        type: "conversation.item.create",
        item: { type: "message", role: dialect.contextRole, content: [{ type: "input_text", text }] }
      });
    },
    close() {
      closedByRelay = true;
      ready = false;
      turns.close();
      try {
        socket?.close();
      } catch {
        /* already gone */
      }
      socket = undefined;
    }
  };
}
