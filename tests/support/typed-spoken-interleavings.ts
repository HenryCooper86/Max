/* eslint-disable @typescript-eslint/no-explicit-any -- upstream wire payloads are built and read structurally */
import { afterEach, describe, expect, it, vi } from "vitest";

// Seeded, deterministic interleavings of spoken turns, typed messages, replies, tool calls, the wake
// decision's timer and lost connections, for a live session over: the OpenAI-dialect engine, Gemini
// Live with the relay's turn detector, Gemini Live with its own detection, and a scripted engine
// (the session alone, as for an engine that reports a turn's end but tracks no items). Fake time.
//
// The runs are tests/typed-spoken-interleavings.test.ts (OpenAI, scripted) and
// tests/typed-spoken-interleavings-gemini.test.ts (Gemini Live, both detections).
//
// TYPED_INTERLEAVINGS sets the number of sequences per engine and wake word setting (default 2000),
// INTERLEAVING_FIRST_SEED moves the seeds on, and INTERLEAVING_SEED runs one seed alone. The seeds of
// FOUND, past the default run, go every time. A failure names its engine, its seed and the steps that
// led to it.
//
// THE UPSTREAM. Each engine kind is driven by a model of its service, which reacts to what the relay
// actually sends it (a message the relay holds back reaches it late, or never). Time moves a second
// at a time, and the model keeps its deadlines within each step.
//  - Its inputs: a spoken turn once its speech has ended (with the relay's detector, once the relay
//    sent the activity's end; with Gemini's own detection, when the speech ends; for OpenAI, the
//    commit), and a typed message once the relay sent it.
//  - A reply answers one input. Which one, where several are waiting, is not documented, and each
//    sequence picks: the oldest ("in order"), the newest, the others then never answered ("one reply
//    answers everything before it"), or a typed message before any spoken one ("typed first"). The
//    scripted engine labels no reply, and the session takes it to answer the newest input: there it
//    is always the newest. An answered input's reply may ask for a tool (a client tool), which belongs
//    to that input. Gemini may also give no answer to a spoken input (a noise, or nothing to say).
//  - OpenAI with a wake word answers only when asked. A reply asked for answers the newest input that
//    was typed or meant for the assistant, else the newest: speech not meant for the assistant stays
//    in its conversation, and what a reply makes of it is not modelled.
//  - Gemini never begins a reply while the user speaks (with the relay's detector, while an activity
//    is open; an activity's start also stops what it was to make of a tool's result), and the user
//    speaking over a reply stops it. It begins its answer to an input within 2.5 s of it (or never),
//    and what it makes of a tool's result within 4.5 s (or never): past those the relay takes none to
//    be coming (SPOKEN_ANSWER_WAIT_MS, TOOL_CONTINUATION_MS, TYPED_ANSWER_MS).
//  - A turn's words come while it is spoken, after it ended, or while its reply plays (each sequence
//    picks for each turn), within 4 s of when they can; for OpenAI and the scripted engine also after
//    that reply. Gemini has written down what it answers by the end of its answer. All of a turn's
//    words come before the next turn's speech begins (its transcription follows the audio), and, with
//    Gemini's own detection, a turn's speech does not begin until the one before it was answered (or
//    Gemini would hear the two as one).
//  - With its own detection, which gives no start of speech, Gemini does not answer speech before a
//    message it was sent after if it had none of that speech's words when the message came, nor speech
//    that ended after a message it has not answered yet: the relay cannot tell those answers from the
//    message's (docs/backends.md).
//  - Gemini takes back the calls of a reply the user spoke over, or does not: each sequence picks.
//  - Past the FOUND seeds, which run as they were found, a sequence may also (on a second stream of
//    chances, so the first stream's choices stay as they were): run on the helmet's board, where the
//    relay's lines (a navigation line here) are said by the upstream, which answers each as an input
//    of its own (not with the scripted engine, which labels no reply); have more replies make calls, replies end with nothing in them, and connections go
//    after a reply was heard; with Gemini's own detection, have talk over a reply with no words and no
//    answer (wind); and, on Gemini, have a turn's words come after the answer to it is over.
//  - The relay's socket to the client takes all it is sent at once. (A client that buffers is not
//    modelled: the steps carry no playback time, so a buffer would fill with ordinary replies as well;
//    tests/live-session.test.ts has the relay's own burst.)
//
// THE TRUTH. Every spoken turn has a true start and end, and true words; it names the assistant or it
// does not. Whether it was meant for the assistant is computed from that timeline alone, by the rule
// in docs/backends.md: a named turn is; another is if its speech ended inside the follow-up window,
// which a named turn or a typed message opens (12 s, chained at most 60 s from the last name). A
// typed message opens it only for speech that starts after the message: a turn that started before
// it is judged by the window as it stood before the message, whenever its words arrive. A turn a
// message was typed over is judged at the message (the relay ends it there).
//
// INVARIANTS.
//  (i)   Safety: with a wake word, a turn that was not meant for the assistant never has its command
//        dispatched, never has a reply heard (a reply that answers its input, or continues one that
//        did), and never has a tool run. No exception.
//  (ii)  A typed message is shown once, as typed, its caption never replaced; its command (if any)
//        dispatched exactly once; it reaches the upstream if its connection lasts; and its answer, when
//        the upstream gave one that nothing cut short, heard. A relay line on the board reaches the
//        upstream at most once, and its answer, given whole, is heard.
//  (iii) Liveness of spoken turns: a turn meant for the assistant whose speech ended with no message
//        typed over it, all of whose words were in within a second of its answer beginning, and
//        that the upstream answered with a reply nothing cut short, has that reply heard and its
//        command dispatched exactly once, and is shown once. Not where the relay cannot know the
//        answer for the turn's (another input waiting, a tool's result due); not for a turn another
//        reply began after with its words not in a second later (the relay decides such a turn on no
//        words, and keeps to that), nor one unnamed after a turn lost or decided so (the window is not
//        the relay's to know). With Gemini's own detection, which cannot tell when speech began, only
//        for a turn that names the assistant, with no message typed between its start and its
//        answer's end, and not after talk over a reply that brought no words with a message typed since
//        and no reply ended since (the relay takes its words for the rest of the talk the message
//        replaced). The last turn of a connection that went after its answer was heard may instead
//        have the user told its command was not done (its words may not have been final); the user is
//        told that of no other turn, and only after hearing a reply that may be its answer (not a typed
//        message's, a line's, or a later turn's). Told on the board, the line is said once by the next
//        connection.
//  (iv)  No command is dispatched twice.
//  (v)   Every tool call gets at most one result, and exactly one while its connection lasts unless
//        Gemini took it back.
//  (vi)  Once quiet, nothing is left over: a new named turn is shown once, acted on once and its
//        whole reply heard; and once closed, no timer is left.
//  (vii) A relay that asks for every reply (OpenAI with a wake word) asks for no more than it had
//        cause to: a typed message, a tool's results (none for a reply whose calls were cancelled), a
//        turn meant for the assistant, and the quiet check's turn.
//  (viii) A spoken turn whose speech ended with no message typed over it, all of whose words came, is
//        shown once, as it was said, whether it was meant for the assistant or not: a message typed
//        after it does not replace it. (Not on Gemini Live, whose transcript has no item to tell one
//        turn's words by: words that come after an answer began are another turn's caption.)
//  (ix)  A turn whose connection went with some of its words still to come is not acted on: what came
//        of it is shown, and may not be all it said.

import { LIVE_CAPABILITIES } from "../../shared/agent";
import { WAKE_FOLLOWUP_MAX_CHAIN_MS, WAKE_FOLLOWUP_WINDOW_MS } from "../../shared/wake";
import { createLogger } from "../../server/logger";
import type { EngineConfig, EngineEvents, EngineResponseMode, VoiceEngine } from "../../server/providers/live/engine";
import { createGeminiLiveEngine } from "../../server/providers/live/gemini-live";
import { createRealtimeEngine, openAiDialect } from "../../server/providers/live/openai-realtime";
import { createLiveProvider } from "../../server/providers/live/session";
import {
  createTurnTaking,
  type TurnTakingHooks,
  type TurnWatcher,
  type TurnWatcherEvents
} from "../../server/providers/live/turn-watcher";
import type { SessionStartEvent } from "../../server/providers/types";

const SEQUENCES = Number(process.env.TYPED_INTERLEAVINGS ?? 2000);
const ONLY_SEED = process.env.INTERLEAVING_SEED ? Number(process.env.INTERLEAVING_SEED) : undefined;
const FIRST_SEED = Number(process.env.INTERLEAVING_FIRST_SEED ?? 1);
const WAKE_DECISION_MS = 1_500;
const TOOL = "place_call";
const START: SessionStartEvent = {
  type: "session.start",
  sampleRate: 16000,
  channels: 1,
  tools: [{ name: TOOL, description: "Call someone", parameters: { type: "object", properties: {} } }]
} as never;
const FRAME = 960;
const T = "conversation.item.input_audio_transcription.";

/** Spoken requests: words, and the command they ask for. */
const SPOKEN = [
  ["打开手电筒", "torch.set:true"],
  ["关闭手电筒", "torch.set:false"],
  ["开始录像", "camera.record:true"],
  ["音量调大", "volume.set:up"],
  ["导航去外滩", "navigation.start:外滩"],
  ["帮我报警", "call.dial:110"]
] as const;
const PROBE = ["拍照", "camera.photo:"] as const;
/** Typed messages: one asks for a device command no spoken turn asks for. */
const TYPED = [
  ["讲个笑话", undefined],
  ["今天天气怎么样", undefined],
  ["你是谁", undefined],
  ["音量调小", "volume.set:down"]
] as const;

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** What the relay says when a connection went with a command the user heard answered not done. */
const CONNECTION_DROPPED = "连接断了，刚才的事没有做，请再说一遍。";

class FakeClient {
  OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  json: Array<Record<string, any>> = [];
  audio: Array<{ tag: number; at: number }> = [];
  send(data: string | Buffer) {
    if (typeof data === "string") this.json.push(JSON.parse(data) as Record<string, any>);
    else this.audio.push({ tag: data[0]!, at: Date.now() });
  }
  close() {
    this.readyState = 3;
  }
  of(type: string) {
    return this.json.filter((event) => event.type === type);
  }
}

class Socket {
  readyState = 1;
  sent: any[] = [];
  /** For each message sent, where it stands among the upstream's inputs (see `order`). */
  stamps: number[] = [];
  stamp?: () => number;
  private handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
  on(event: string, handler: (...args: unknown[]) => void) {
    (this.handlers[event] ??= []).push(handler);
    return this;
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
    this.stamps.push(this.stamp?.() ?? 0);
  }
  close() {
    this.readyState = 3;
  }
  emit(event: string, ...args: unknown[]) {
    for (const handler of this.handlers[event] ?? []) handler(...args);
  }
  rx(payload: unknown) {
    if (this.readyState === 1) this.emit("message", Buffer.from(JSON.stringify(payload)), false);
  }
  drop() {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.emit("close", 1006, Buffer.from(""));
  }
}

/** The session alone: an engine that reports a turn's end and its words, tracks no items, and labels no reply. */
class ScriptedEngine implements VoiceEngine {
  events!: EngineEvents;
  /** What the relay sent it, in order: typed text, lines to say, tool results. */
  sent: Array<{ text?: string; line?: string; result?: string }> = [];
  open = true;
  constructor(readonly responseMode: EngineResponseMode) {}
  async connect(_config: EngineConfig, events: EngineEvents) {
    this.events = events;
  }
  sendAudio() {}
  respond() {}
  cancel() {}
  say(text: string) {
    if (this.open) this.sent.push({ line: text });
  }
  sendText(text: string) {
    if (this.open) this.sent.push({ text });
  }
  sendImage(_image: unknown, text?: string) {
    if (this.open && text) this.sent.push({ text });
  }
  sendToolResult(callId: string) {
    if (this.open) this.sent.push({ result: callId });
  }
  close() {
    this.open = false;
  }
}

export type Kind = "openai" | "gemini-relay" | "gemini-own" | "scripted";
type Order = "in order" | "newest" | "typed first";
type WordsAt = "speaking" | "ended" | "reply" | "late" | "after";

type Turn = {
  id: number;
  item: string;
  named: boolean;
  words: string;
  command: string;
  connection: number;
  startedAt: number;
  startSeq: number;
  endedAt?: number;
  endSeq?: number;
  /** A message typed while it was being spoken: when, and its order among the steps. */
  typedOverAt?: number;
  typedOverSeq?: number;
  wordsAt: WordsAt;
  /** How much of its words the upstream has written down so far (all: `words`). */
  arrived: string;
  /** When the last of its words came, and its order among the steps. */
  wordsInAt?: number;
  wordsInSeq?: number;
  lastWordsAt?: number;
  /** OpenAI and the scripted engine: its words were given as final (only after its speech ended). */
  finalSent?: boolean;
  /** Replies that began with only some of its words in. */
  partialBefore?: Set<Reply>;
  input?: Input;
  /** Its connection went before its answer was over. */
  lost: boolean;
  /** Its connection went with some of its words still to come. */
  wordsLost?: boolean;
};
type Typed = {
  id: number;
  text: string;
  /** Its connection was up when it was typed. */
  wireAlive?: boolean;
  command?: string;
  connection: number;
  at: number;
  seq: number;
  input?: Input;
};
/** A line the relay said on the board (speakNavLine). */
type Line = {
  id: number;
  text: string;
  connection: number;
  at: number;
  seq: number;
  input?: Input;
};
type Input = {
  id: number;
  turn?: Turn;
  typed?: Typed;
  line?: Line;
  readyAt: number;
  /** Where it stands among the inputs and the messages the relay sent (OpenAI: what a request found). */
  order: number;
  reply?: Reply;
  /** Never to be answered: answered with a later input, or given no answer. */
  unanswered: boolean;
  /** Gemini (its own detection) had none of this spoken input's words when this message reached it. */
  wordlessBefore?: Input;
};
type Reply = {
  id: number;
  input?: Input;
  /** What Gemini makes of a tool's result: a reply that continues this one. */
  continues?: Reply;
  connection: number;
  startedAt: number;
  startSeq: number;
  frames: number;
  calls: string[];
  /** Cut short: the user spoke or typed over it, the relay cut it, or its connection went. */
  cut: boolean;
  /** A message was typed, or a line said, while it played: the relay stopped it for the user. */
  typedOver?: boolean;
  done: boolean;
  doneAt?: number;
  doneSeq?: number;
  /** When it was cut short. */
  cutAt?: number;
  /** Other inputs the upstream had not answered when it began: which one it answers is then a guess. */
  othersWaiting: number;
  /** Its calls' results came back (the vendor may continue from them). */
  resultsAt?: number;
  /** When each result came back: each opens its own continuation window, which a later result's
   *  timestamp (or the first one's alone) does not describe. */
  resultTimes?: number[];
  continued?: boolean;
};

function commandKey(event: Record<string, any>): string {
  const args = (event.args ?? {}) as Record<string, unknown>;
  const value = args.on ?? args.start ?? args.direction ?? args.query ?? args.destination ?? args.number ?? "";
  return `${String(event.action)}:${String(value)}`;
}

async function runSequence(kind: Kind, wakeWord: boolean, seed: number, classic = false) {
  const random = mulberry32(seed);
  // The second stream of chances (see THE UPSTREAM): none for a FOUND seed.
  const extraRandom = mulberry32(seed * 7919 + 17);
  const extra = (p: number) => !classic && extraRandom() < p;
  const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]!;
  const chance = (p: number) => random() < p;
  const gemini = kind === "gemini-relay" || kind === "gemini-own";
  const own = kind === "gemini-own";
  const asking = kind === "openai" && wakeWord;
  // The vendor's ways, for this sequence (the unverified ones: both are made).
  // An engine that labels no reply (the scripted one) is taken by the session to answer the newest input.
  const order: Order = asking || kind === "scripted" ? "newest" : pick(["in order", "newest", "typed first"] as const);
  const takesBack = gemini && chance(0.8);
  const answersSpoken = 0.85;
  // (The scripted engine labels no reply: the one taken for a line's is held until it is done.)
  const board = extra(0.3);
  const steps: string[] = [
    `${order}${gemini ? (takesBack ? ", takes back cut calls" : ", keeps cut calls") : ""}${board ? ", the board" : ""}`
  ];
  const client = new FakeClient();
  let seq = 0;
  /** Orders the upstream's inputs and the relay's messages (a message has its order when it was sent). */
  let upstreamOrder = 0;
  let sentOrder: number | undefined;

  const turns: Turn[] = [];
  const typedMessages: Typed[] = [];
  const lines: Line[] = [];
  const inputs: Input[] = [];
  const replies: Reply[] = [];
  const callReply = new Map<string, Reply>();
  const takenBack = new Set<string>();
  let connection = 0;
  /** The connections whose end the user was told left a command undone, and what told them. */
  const toldAt = new Map<number, Array<Record<string, any>>>();
  let speaking: Turn | undefined;
  let reply: Reply | undefined;
  /** Gemini with the relay's detector: the activity open on the wire, and the turns whose activity is still to start. */
  let activity: { turn?: Turn; typed?: Typed; line?: Line; before?: Typed[] } | undefined;
  const audioActivities: Turn[] = [];
  let polled = 0;
  /** OpenAI with a wake word: the replies the relay asked for on this connection and has not had yet,
   *  each for the newest input it had then, or for what a tool's results were for. */
  let asks: Array<{ input?: Input; continues?: Reply }> = [];
  const askedFor = new Set<Input>();
  /** Talk over a reply with no words (see wind). */
  const winds: Array<{ seq: number; connection: number }> = [];
  /** Whether a spoken turn's whole reply was heard on this connection (for the drops the second stream adds). */
  const heardOn = () =>
    client.audio.some((frame) => {
      const made = replies.find((reply) => reply.id === frame.tag);
      return made?.connection === connection && made.done && !made.cut && made.input?.turn !== undefined;
    });
  const askedPer: number[] = [];

  type Wire = {
    speechStart(turn: Turn): void;
    words(turn: Turn, text: string, final: boolean): void;
    speechEnd(turn: Turn): void;
    replyStart(reply: Reply): void;
    audio(reply: Reply): void;
    call(reply: Reply, callId: string): void;
    takeBack(callId: string): void;
    done(reply: Reply, cancelled: boolean): void;
    interrupted(): void;
    sent(): any[];
    stamps(): number[];
    drop(): void;
    alive(): boolean;
  };
  const wires: Wire[] = [];

  function makeWire(): { engine: VoiceEngine; wire: Wire } {
    connection += 1;
    askedPer.push(0);
    polled = 0;
    asks = [];
    activity = undefined;
    audioActivities.length = 0;
    if (kind === "scripted") {
      const engine = new ScriptedEngine("auto");
      const wire: Wire = {
        speechStart: () => engine.events.onSpeechStarted(),
        words: (_turn, text, final) => engine.events.onRiderTranscript(text, final),
        speechEnd: () => engine.events.onSpeechEnded?.(),
        replyStart: () => engine.events.onResponseStarted(),
        audio: (made) => engine.events.onAgentAudio(Buffer.alloc(FRAME, made.id)),
        call: (_made, callId) => engine.events.onToolCall?.({ callId, name: TOOL, arguments: {} } as never),
        takeBack: () => undefined,
        done: (_made, cancelled) => engine.events.onResponseDone({ cancelled }),
        interrupted: () => undefined,
        sent: () => engine.sent,
        stamps: () => [],
        drop: () => {
          if (!engine.open) return;
          engine.open = false;
          engine.events.onClosed("closed (1006)");
        },
        alive: () => engine.open
      };
      return { engine, wire };
    }
    const socket = new Socket();
    socket.stamp = () => (upstreamOrder += 1);
    setTimeout(() => {
      socket.emit("open");
      socket.rx(kind === "openai" ? { type: "session.updated" } : { setupComplete: {} });
    }, 0);
    if (kind === "openai") {
      const deltas = new Map<Turn, number>();
      const engine = createRealtimeEngine(openAiDialect("sk-test"), createLogger("test"), () => socket as never);
      const wire: Wire = {
        speechStart: (turn) => socket.rx({ type: "input_audio_buffer.speech_started", item_id: turn.item }),
        words: (turn, text, final) => {
          // Deltas add to what came before.
          const before = deltas.get(turn) ?? 0;
          deltas.set(turn, text.length);
          if (final) socket.rx({ type: `${T}completed`, item_id: turn.item, transcript: text });
          else if (text.length > before)
            socket.rx({ type: `${T}delta`, item_id: turn.item, delta: text.slice(before) });
        },
        speechEnd: (turn) => {
          socket.rx({ type: "input_audio_buffer.speech_stopped", item_id: turn.item });
          socket.rx({ type: "input_audio_buffer.committed", item_id: turn.item });
        },
        replyStart: (made) => socket.rx({ type: "response.created", response: { id: `r${made.id}` } }),
        audio: (made) =>
          socket.rx({ type: "response.output_audio.delta", delta: Buffer.alloc(FRAME, made.id).toString("base64") }),
        call: (_made, callId) =>
          socket.rx({
            type: "response.output_item.done",
            item: { type: "function_call", call_id: callId, name: TOOL, arguments: "{}" }
          }),
        takeBack: () => undefined,
        done: (made, cancelled) =>
          socket.rx({
            type: "response.done",
            response: {
              status: cancelled ? "cancelled" : "completed",
              output: made.calls.map((callId) => ({
                type: "function_call",
                call_id: callId,
                name: TOOL,
                arguments: "{}"
              }))
            }
          }),
        interrupted: () => undefined,
        sent: () => socket.sent,
        stamps: () => socket.stamps,
        drop: () => socket.drop(),
        alive: () => socket.readyState === 1
      };
      return { engine, wire };
    }
    let watcherEvents: TurnWatcherEvents | undefined;
    const watcher: TurnWatcher = {
      async connect(_languages, events) {
        watcherEvents = events;
      },
      sendAudio: () => undefined,
      endInput: () => undefined,
      close: () => undefined
    };
    const relay = kind === "gemini-relay";
    const engine = createGeminiLiveEngine(
      createLogger("test"),
      () => socket as never,
      undefined,
      undefined,
      relay
        ? (engineLog: ReturnType<typeof createLogger>, hooks: TurnTakingHooks) =>
            createTurnTaking(engineLog, hooks, () => watcher)
        : undefined
    );
    const say = (made: Reply) =>
      socket.rx({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(FRAME, made.id).toString("base64") } }] }
        }
      });
    let written = new Map<Turn, number>();
    const wire: Wire = {
      speechStart: (turn) => {
        if (relay) {
          audioActivities.push(turn);
          watcherEvents?.onSpeechStarted();
        }
      },
      words: (turn, text) => {
        const before = written.get(turn) ?? 0;
        written.set(turn, text.length);
        if (text.length > before) socket.rx({ serverContent: { inputTranscription: { text: text.slice(before) } } });
      },
      speechEnd: () => {
        if (relay) watcherEvents?.onTurnEnded(true);
      },
      replyStart: say,
      audio: say,
      call: (_made, callId) => socket.rx({ toolCall: { functionCalls: [{ id: callId, name: TOOL, args: {} }] } }),
      takeBack: (callId) => socket.rx({ toolCallCancellation: { ids: [callId] } }),
      done: () => socket.rx({ serverContent: { turnComplete: true } }),
      interrupted: () => socket.rx({ serverContent: { interrupted: true } }),
      sent: () => socket.sent,
      stamps: () => socket.stamps,
      drop: () => {
        written = new Map();
        socket.drop();
      },
      alive: () => socket.readyState === 1
    };
    return { engine, wire };
  }

  const provider = createLiveProvider(
    client as never,
    {
      id: kind === "gemini-relay" || kind === "gemini-own" ? "gemini" : "openai",
      label: "Test",
      capabilities: LIVE_CAPABILITIES,
      createEngine: () => {
        const made = makeWire();
        wires.push(made.wire);
        return made.engine;
      }
    },
    createLogger("test"),
    { serverEvent: vi.fn(), serverAudio: vi.fn(), ttsFallback: vi.fn() },
    { wakeWord, wakeDecisionMs: WAKE_DECISION_MS, fetchWeather: async () => Promise.reject(new Error("offline")) }
  );
  const started = provider.start(board ? { ...START, platform: "embedded" } : START);
  await vi.advanceTimersByTimeAsync(10);
  await started;
  await provider.startAudio();
  const wire = () => wires.at(-1)!;
  const settle = () => vi.advanceTimersByTimeAsync(0);

  const newInput = (made: Omit<Input, "id" | "readyAt" | "unanswered" | "order">): Input => {
    const input: Input = {
      id: inputs.length + 1,
      readyAt: Date.now(),
      unanswered: false,
      order: sentOrder ?? (upstreamOrder += 1),
      ...made
    };
    inputs.push(input);
    // Gemini may say nothing to a spoken input.
    if (gemini && made.turn && !made.typed && !made.line && !chance(answersSpoken)) {
      input.unanswered = true;
      steps.push(`upstream will not answer turn ${made.turn.id}`);
    }
    return input;
  };
  /** A message reached the upstream: with Gemini's own detection, spoken inputs with no words in yet are behind it. */
  const typedArrived = (input: Input) => {
    if (!own) return;
    for (const other of inputs) {
      if (other.turn && !other.typed && !other.reply && other.turn.arrived === "") other.wordlessBefore = input;
    }
  };
  const typedByText = (text: string) =>
    typedMessages.find((typed) => typed.connection === connection && typed.text === text && !typed.input);
  /** The line whose words this is (the engine wraps them in its request to say them), if one is waiting. */
  const lineByText = (text: string) => lines.find((line) => text.includes(line.text) && !line.input);

  /** What the relay sent the upstream since last time: inputs it now has, results, requests. */
  function poll(): void {
    const sent = wire().sent();
    const stamps = wire().stamps();
    for (; polled < sent.length; polled += 1) {
      const message = sent[polled];
      // An input this message brings is the upstream's from when it was sent.
      sentOrder = stamps[polled];
      if (kind === "scripted") {
        if (message.text) {
          const typed = typedByText(message.text);
          if (typed) typed.input = newInput({ typed });
        }
        if (message.line) {
          const line = lineByText(message.line);
          if (line) line.input = newInput({ line });
        }
        if (message.result) resultCame(message.result);
        continue;
      }
      if (kind === "openai") {
        if (message.type === "response.create" && message.response?.instructions) {
          // A line to say: a reply of its own, asked for.
          const line = lineByText(String(message.response.instructions));
          if (line) {
            line.input = newInput({ line });
            if (asking) asks.push({ input: line.input });
          }
        }
        if (message.type === "response.create" && !message.response?.instructions) {
          askedPer[connection - 1]! += 1;
          const continues = replies.find(
            (made) => made.connection === connection && made.resultsAt !== undefined && !made.continued && !made.cut
          );
          const waiting = inputs.filter(
            (input) =>
              !input.reply && !input.unanswered && (input.typed ?? input.turn ?? input.line)!.connection === connection
          );
          // What it was asked for, as the relay asks: a message it sent and has not asked an answer to, else
          // the spoken turn it last had (lines have replies of their own). Whatever else the conversation
          // holds, speech not meant for the assistant included, is not modelled: see the report.
          const before = waiting
            .filter((input) => !input.line && input.order < stamps[polled]!)
            .sort((a, b) => a.order - b.order);
          const target =
            before.filter((input) => input.typed && !askedFor.has(input)).at(-1) ??
            before.filter((input) => !input.typed).at(-1);
          if (target) askedFor.add(target);
          asks.push(continues ? { continues } : { input: target });
        }
        if (message.type === "conversation.item.create" && message.item?.type === "message") {
          const text = message.item.content?.find((part: any) => part.type === "input_text")?.text;
          const typed = text && typedByText(text);
          if (typed) typed.input = newInput({ typed });
        }
        if (message.type === "conversation.item.create" && message.item?.type === "function_call_output")
          resultCame(String(message.item.call_id));
        if (message.type === "response.cancel" && reply && !reply.done) cutReply("the relay cancelled it");
        continue;
      }
      const realtime = message.realtimeInput;
      if (message.toolResponse) {
        for (const response of message.toolResponse.functionResponses) resultCame(String(response.id));
      }
      if (!realtime) continue;
      if (kind === "gemini-own") {
        if (realtime.text) {
          const typed = typedByText(realtime.text);
          if (typed) typedArrived((typed.input = newInput({ typed })));
          const line = lineByText(realtime.text);
          if (line) typedArrived((line.input = newInput({ line })));
        }
        continue;
      }
      if (realtime.activityStart) {
        // The relay's own activity for a message carries its text next; any other is speech.
        const next = sent[polled + 1]?.realtimeInput;
        activity = next?.text || next?.video ? {} : { turn: audioActivities.shift() };
        // A new activity stops the reply under way, and what Gemini was to make of a tool's result.
        for (const made of replies) if (made.connection === connection) made.continued ||= made.resultsAt !== undefined;
        if (reply && !reply.done) {
          cutReply("an activity began");
          wire().interrupted();
        }
      }
      if (realtime.text && activity) {
        // (Without a wake word, messages typed into the user's activity all go in it.)
        if (activity.typed) (activity.before ??= []).push(activity.typed);
        activity.typed = typedByText(realtime.text);
        activity.line = activity.typed ? undefined : lineByText(realtime.text);
      }
      if (realtime.activityEnd && activity) {
        const { turn, typed, line, before } = activity;
        activity = undefined;
        // One activity has one answer: to the last of what it held.
        for (const earlier of before ?? []) {
          earlier.input = newInput({ typed: earlier });
          earlier.input.unanswered = true;
        }
        if (typed) typed.input = newInput({ typed, turn });
        else if (line) line.input = newInput({ line });
        else if (turn) turn.input = newInput({ turn });
      }
    }
    sentOrder = undefined;
  }

  function resultCame(callId: string): void {
    const made = callReply.get(callId);
    if (made) {
      (made.resultTimes ??= []).push(Date.now());
      made.resultsAt = Date.now();
    }
  }

  function cutReply(why: string): void {
    if (!reply) return;
    reply.cut = true;
    reply.done = true;
    reply.cutAt = Date.now();
    steps.push(`reply ${reply.id} cut (${why})`);
    if (takesBack) {
      for (const callId of reply.calls) {
        if (!takenBack.has(callId)) {
          takenBack.add(callId);
          wire().takeBack(callId);
        }
      }
    }
    reply = undefined;
  }

  const turnOf = (made?: Reply): Turn | undefined => {
    let at = made;
    while (at?.continues) at = at.continues;
    return at?.input?.turn && !at.input.typed ? at.input.turn : undefined;
  };

  // ---- steps ---------------------------------------------------------------

  const unusedCommands = [...SPOKEN];
  const wordsOutstanding = (turn: Turn) => turn.arrived !== turn.words;

  const startSpeech = (): boolean => {
    if (speaking || unusedCommands.length === 0 || !wire().alive()) return false;
    const previous = turns.filter((turn) => turn.connection === connection);
    // Gemini (its own detection) would hear two turns with no answer between them as one; the relay
    // takes a turn it has not answered for 8 s to be over (UNANSWERED_TURN_MS).
    const runsOn = (turn: Turn) =>
      !turn.input?.reply &&
      (!turn.input?.unanswered || wordsOutstanding(turn) || Date.now() - (turn.wordsInAt ?? 0) < 8_000);
    if (own && previous.some((turn) => turn.input && runsOn(turn))) return false;
    // Its transcription follows the audio: the turn before has all of its words first.
    for (const turn of previous) if (wordsOutstanding(turn) && !turn.lost) flushWords(turn);
    const [phrase, command] = unusedCommands.splice(Math.floor(random() * unusedCommands.length), 1)[0]!;
    const named = !wakeWord || chance(0.5);
    const turn: Turn = {
      id: turns.length + 1,
      item: `item-${turns.length + 1}`,
      named,
      words: `${named && wakeWord ? "Max " : ""}${phrase}`,
      command,
      connection,
      startedAt: Date.now(),
      startSeq: (seq += 1),
      // Gemini transcribes what it heard before it has finished answering it (docs/backends.md): all
      // of a turn's words are in by the end of its answer.
      wordsAt: gemini
        ? pick(["speaking", "ended", "reply"] as const)
        : pick(["speaking", "ended", "reply", "late"] as const),
      arrived: "",
      lost: false
    };
    // Gemini may write down what it answers after its answer is over (not verified: made too).
    if (gemini && extra(0.1)) turn.wordsAt = "after";
    turns.push(turn);
    speaking = turn;
    steps.push(`turn ${turn.id} starts: ${turn.words} (words ${turn.wordsAt})`);
    wire().speechStart(turn);
    // Speaking over a reply stops it (with the relay's detector, the activity's start does).
    if (reply && !reply.done && kind !== "gemini-relay") {
      cutReply(`turn ${turn.id} spoke over it`);
      if (own) wire().interrupted();
    }
    return true;
  };

  /** All of a turn's words, now. */
  const flushWords = (turn: Turn) => {
    if (!wordsOutstanding(turn)) return;
    turn.arrived = turn.words;
    turn.wordsInAt = turn.lastWordsAt = Date.now();
    turn.wordsInSeq = seq += 1;
    steps.push(`turn ${turn.id}: all words`);
    finalWords(turn);
  };
  /** Where words come final (OpenAI's completed transcription), they do only once the speech is over. */
  const finalWords = (turn: Turn) => {
    const itemFinal = kind === "openai" || kind === "scripted";
    if (itemFinal && turn.endedAt === undefined) return wire().words(turn, turn.words, false);
    if (itemFinal && turn.finalSent) return;
    turn.finalSent = true;
    wire().words(turn, turn.words, true);
  };

  const wordsMayCome = (turn: Turn): boolean => {
    if (!wordsOutstanding(turn) || turn.lost || turn.connection !== connection) return false;
    switch (turn.wordsAt) {
      case "speaking":
        return true;
      case "ended":
        return turn.endedAt !== undefined;
      case "reply":
        return (
          (turn.input?.reply !== undefined && !(gemini && turn.input.reply.done)) ||
          turn.input?.unanswered === true ||
          (turn.endedAt !== undefined && !gemini)
        );
      case "late":
      case "after":
        return turn.input?.reply?.done === true || turn.input?.unanswered === true;
    }
  };

  const words = (): boolean => {
    const turn = turns.find(wordsMayCome);
    if (!turn) return false;
    if (!turn.arrived && chance(0.6)) {
      turn.arrived = turn.words.slice(0, Math.max(1, Math.floor(turn.words.length / 2)));
      turn.lastWordsAt = Date.now();
      steps.push(`turn ${turn.id}: "${turn.arrived}"`);
      wire().words(turn, turn.arrived, false);
      return true;
    }
    flushWords(turn);
    return true;
  };

  const endSpeech = (): boolean => {
    const turn = speaking;
    if (!turn) return false;
    speaking = undefined;
    turn.endedAt = Date.now();
    turn.endSeq = seq += 1;
    steps.push(`turn ${turn.id} ends`);
    // Gemini's own detection and OpenAI's hear the end themselves: an input now, before what the relay
    // sends when it hears of it.
    const heardAt = (upstreamOrder += 1);
    wire().speechEnd(turn);
    if (!wordsOutstanding(turn)) finalWords(turn);
    if (own || kind === "openai" || kind === "scripted") {
      sentOrder = heardAt;
      turn.input = newInput({ turn });
      sentOrder = undefined;
    }
    return true;
  };

  const type = async (): Promise<boolean> => {
    // The message that asks for a command is typed once: its words would ask again.
    const commandTyped = typedMessages.some((made) => made.command);
    const [phrase, command] = pick(TYPED.filter(([, asks]) => !asks || !commandTyped));
    const typed: Typed = {
      id: typedMessages.length + 1,
      text: `${phrase}${typedMessages.length + 1}`,
      wireAlive: wire().alive(),
      connection,
      at: Date.now(),
      seq: (seq += 1)
    };
    if (command) {
      typed.command = command;
      typed.text = phrase;
    }
    typedMessages.push(typed);
    if (speaking) {
      speaking.typedOverAt ??= typed.at;
      speaking.typedOverSeq ??= typed.seq;
    }
    steps.push(`typed ${typed.id}: ${typed.text}`);
    // Typing over a reply stops it for the user (the relay does), whichever reply it is.
    if (reply && !reply.done) reply.typedOver = true;
    await provider.textInput!(typed.text);
    if (reply && !reply.done && !gemini) cutReply("typed over");
    return true;
  };

  /** The input the upstream answers next, by this sequence's way, or none. */
  function nextInput(): Input | undefined {
    const waiting = inputs.filter(
      (input) =>
        !input.reply && !input.unanswered && (input.typed ?? input.turn ?? input.line)!.connection === connection
    );
    // With its own detection, Gemini answering speech it had no words of before a message it was sent
    // after: the relay has nothing to tell that answer from the message's (not made; see the report).
    // Nor speech that ended after a message reached it, the message not yet answered: with no start of
    // speech from Gemini, that answer cannot be told from the message's either.
    const answerable = waiting.filter(
      (input) =>
        !(input.wordlessBefore && !input.wordlessBefore.reply) &&
        !(
          own &&
          !input.typed &&
          !input.line &&
          waiting.some((other) => (other.typed || other.line) && other.id < input.id)
        )
    );
    if (answerable.length < waiting.length) {
      if (answerable.length === 0) return undefined;
      return order === "newest" ? answerable.at(-1) : answerable[0];
    }
    if (waiting.length === 0) return undefined;
    if (order === "in order") return waiting[0];
    if (order === "typed first") return waiting.find((input) => input.typed || input.line) ?? waiting[0];
    const newest = waiting.at(-1)!;
    for (const older of waiting.slice(0, -1)) older.unanswered = true;
    return newest;
  }

  /** A reply may begin now: the user is not speaking (Gemini), the upstream has something to answer. */
  function beginReply(): boolean {
    if (reply || !wire().alive()) return false;
    poll();
    // An upstream that answers by itself does not begin while it hears the user speak (one asked may):
    // with the relay's detector, while an activity is open (a turn the relay cut short is not heard).
    if (!asking && (kind === "gemini-relay" ? activity : speaking)) return false;
    const continuing = replies.find(
      (made) =>
        made.connection === connection &&
        made.done &&
        !made.cut &&
        made.resultsAt !== undefined &&
        !made.continued &&
        Date.now() - made.resultsAt < 4_500
    );
    let input: Input | undefined;
    let continues = continuing;
    if (asking) {
      // It answers what it was asked for, and with it whatever was waiting before that.
      const ask = asks.shift();
      if (!ask) return false;
      continues = ask.continues;
      input = ask.input && !ask.input.reply ? ask.input : undefined;
      for (const older of inputs) if (input && older.id < input.id && !older.reply) older.unanswered = true;
    } else if (!continuing) {
      input = nextInput();
      if (!input) return false;
    }
    const made: Reply = {
      id: replies.length + 1,
      input,
      continues,
      connection,
      startedAt: Date.now(),
      startSeq: (seq += 1),
      frames: 0,
      calls: [],
      cut: false,
      done: false,
      othersWaiting: inputs.filter(
        (other) =>
          other !== input && !other.reply && (other.typed ?? other.turn ?? other.line)!.connection === connection
      ).length
    };
    if (continues) continues.continued = true;
    for (const turn of turns) {
      if (turn.connection === connection && turn.arrived && wordsOutstanding(turn))
        (turn.partialBefore ??= new Set()).add(made);
    }
    if (input) input.reply = made;
    replies.push(made);
    reply = made;
    steps.push(
      `reply ${made.id} to ${
        continues
          ? `what reply ${continues.id} asked`
          : input?.typed
            ? `typed ${input.typed.id}`
            : input?.line
              ? `line ${input.line.id}`
              : input?.turn
                ? `turn ${input.turn.id}`
                : "nothing new"
      }`
    );
    wire().replyStart(made);
    if (gemini) made.frames += 1;
    return true;
  }

  const audio = (): boolean => {
    if (!reply) return false;
    // Gemini's audio after a call it had the result of is what it makes of that result.
    poll();
    if (gemini && reply.resultsAt !== undefined) reply.continued = true;
    reply.frames += 1;
    steps.push(`reply ${reply.id}: audio`);
    wire().audio(reply);
    return true;
  };

  let callCount = 0;
  const call = (): boolean => {
    // (A line's reply says the line and nothing else.)
    if (!reply || reply.continues || reply.input?.line) return false;
    callCount += 1;
    const callId = `call-${seed}-${callCount}`;
    reply.calls.push(callId);
    callReply.set(callId, reply);
    steps.push(`reply ${reply.id}: calls ${callId}`);
    wire().call(reply, callId);
    return true;
  };

  const done = (): boolean => {
    if (!reply) return false;
    const made = reply;
    // Gemini has written down what it answers by the end of its answer, or (this turn's way) just after
    // it. (Not after it once a message came since the turn began: words with nothing to place them by
    // are then taken for speech after the message. See the report.)
    const writtenBefore = (turn: Turn) =>
      turn.wordsAt !== "after" || typedMessages.some((typed) => typed.seq > turn.startSeq);
    if (gemini)
      for (const turn of turns) if (turn.input?.reply === made && !turn.lost && writtenBefore(turn)) flushWords(turn);
    made.done = true;
    made.doneAt = Date.now();
    made.doneSeq = seq += 1;
    reply = undefined;
    steps.push(`reply ${made.id} done`);
    wire().done(made, false);
    if (gemini)
      for (const turn of turns) if (turn.input?.reply === made && !turn.lost && !writtenBefore(turn)) flushWords(turn);
    return true;
  };

  /** Gemini answers a spoken input within 2.5 s and continues from a tool's result within 4.5 s, or never. */
  function deadline(): number {
    let soonest = Infinity;
    if (!gemini) return soonest;
    for (const input of inputs) {
      if (input.reply || input.unanswered || (input.typed ?? input.turn ?? input.line)!.connection !== connection)
        continue;
      soonest = Math.min(soonest, input.readyAt + 2_500);
    }
    for (const made of replies) {
      if (made.connection === connection && made.done && !made.cut && made.resultsAt !== undefined && !made.continued)
        soonest = Math.min(soonest, made.resultsAt + 4_500);
    }
    return soonest;
  }

  /** Meets the upstream's deadlines before time goes past them: what cannot be met is given up. */
  function meetDeadlines(until: number): void {
    // An engine asked to say a line says it within seconds or not at all (the relay waits 15 s for it:
    // FORCED_REPLY_WINDOW_MS in server/providers/live/session.ts).
    if (kind === "scripted")
      for (const input of inputs)
        if (input.line && !input.reply && !input.unanswered && input.readyAt + 10_000 <= until) input.unanswered = true;
    if (!gemini) return;
    for (let guard = 0; guard < 10 && deadline() <= until; guard += 1) {
      if (reply) done();
      else if (!beginReply()) break;
    }
    // Still not met (the user is speaking): the upstream does not answer it at all.
    for (const input of inputs) {
      if (!input.reply && !input.unanswered && input.turn && !input.typed && input.readyAt + 2_500 <= until)
        input.unanswered = true;
    }
    for (const made of replies) {
      if (made.done && made.resultsAt !== undefined && !made.continued && made.resultsAt + 4_500 <= until)
        made.continued = true;
    }
  }

  const wait = async (): Promise<boolean> => {
    // The relay's detector ends a turn spoken for 36 s itself.
    // With Gemini's own detection, the words of a turn being spoken keep coming (UNANSWERED_TURN_MS).
    const ms = pick(
      own && speaking
        ? [100, 600, 2_000]
        : kind === "gemini-relay" && speaking
          ? [100, 600, 2_000, 13_000]
          : [100, 600, 2_000, 13_000, 62_000]
    );
    steps.push(`+${ms} ms`);
    // A second at a time: what the relay sends meanwhile is answered in its time.
    for (let left = ms; left > 0; left -= 1_000) {
      poll();
      // A turn's words are written down within seconds of when they can be.
      for (const turn of turns) {
        if (wordsMayCome(turn) && Date.now() - (turn.lastWordsAt ?? turn.endedAt ?? turn.startedAt) >= 4_000)
          flushWords(turn);
      }
      meetDeadlines(Date.now() + Math.min(left, 1_000));
      await vi.advanceTimersByTimeAsync(Math.min(left, 1_000));
    }
    if (own && speaking && Date.now() - (speaking.lastWordsAt ?? speaking.startedAt) >= 6_000) flushWords(speaking);
    return true;
  };

  const drop = async (): Promise<boolean> => {
    if (!wire().alive()) return false;
    steps.push("connection drops");
    const before = client.of("transcript").length;
    const dropped = connection;
    for (const turn of turns) {
      if (turn.connection === connection && (!turn.input?.reply?.done || wordsOutstanding(turn))) turn.lost = true;
      if (turn.connection === connection && wordsOutstanding(turn)) turn.wordsLost = true;
    }
    if (reply) {
      reply.cut = true;
      reply.done = true;
      reply = undefined;
    }
    speaking = undefined;
    wire().drop();
    await vi.advanceTimersByTimeAsync(3_000);
    const told = client
      .of("transcript")
      .slice(before)
      .filter((event) => event.speaker === "agent" && event.text === CONNECTION_DROPPED);
    if (told.length > 0) toldAt.set(dropped, told);
    return true;
  };

  /** The relay says a line on the board (a navigation line): it cuts the reply under way for the user. */
  const sayLine = async (): Promise<boolean> => {
    if (!board || !wire().alive()) return false;
    const line: Line = {
      id: lines.length + 1,
      text: `第${lines.length + 1}个路口右转。`,
      connection,
      at: Date.now(),
      seq: (seq += 1)
    };
    lines.push(line);
    steps.push(`line ${line.id}`);
    if (reply && !reply.done) reply.typedOver = true;
    provider.speakNavLine!(line.text);
    await settle();
    return true;
  };
  /** With Gemini's own detection: talk over a reply with no words, and no answer (wind on the helmet). */
  const wind = (): boolean => {
    // (Not with words of a turn still to come: with no start of speech from Gemini, what the relay heard
    // of the wind and those words would be one turn to it, and to Gemini too, for all that is known.)
    if (!own || !reply || reply.done) return false;
    if (turns.some((turn) => turn.connection === connection && !turn.lost && wordsOutstanding(turn))) return false;
    cutReply("wind over it");
    winds.push({ seq: (seq += 1), connection });
    wire().interrupted();
    return true;
  };
  /** A reply that ends with nothing in it. */
  const emptyReply = (): boolean => {
    // (Gemini's model begins a reply with its sound.)
    if (gemini || reply || !beginReply()) return false;
    const made = reply!;
    made.done = true;
    made.doneAt = Date.now();
    made.doneSeq = seq += 1;
    reply = undefined;
    steps.push(`reply ${made.id} done, empty`);
    wire().done(made, false);
    return true;
  };
  const extras: Array<[number, () => boolean | Promise<boolean>]> = [
    [0.08, sayLine],
    [0.4, call],
    [0.6, emptyReply],
    [0.04, wind],
    [0.2, async () => heardOn() && drop()]
  ];

  const actions: Array<[number, () => boolean | Promise<boolean>]> = [
    [3, startSpeech],
    [3, words],
    [3, endSpeech],
    [2, type],
    [3, beginReply],
    [4, audio],
    [1, call],
    [2, done],
    [3, wait],
    [1, drop]
  ];
  const total = actions.reduce((sum, [weight]) => sum + weight, 0);
  const length = 12 + Math.floor(random() * 30);
  for (let step = 0; step < length; step += 1) {
    for (const [p, act] of extras) {
      if (!extra(p)) continue;
      await act();
      await settle();
      poll();
    }
    let roll = random() * total;
    for (const [weight, act] of actions) {
      roll -= weight;
      if (roll > 0) continue;
      await act();
      break;
    }
    await settle();
    poll();
  }

  // Everything comes to an end: the speech, its words, the upstream's answers.
  if (speaking) endSpeech();
  await settle();
  poll();
  for (let round = 0; round < 12; round += 1) {
    for (const turn of turns) if (wordsMayCome(turn)) flushWords(turn);
    if (reply) done();
    await settle();
    poll();
    if (!beginReply()) {
      await vi.advanceTimersByTimeAsync(3_500);
      poll();
      if (!beginReply()) continue;
    }
    audio();
    await settle();
  }
  for (const turn of turns)
    if (wordsOutstanding(turn) && !turn.lost && turn.connection === connection) flushWords(turn);
  if (reply) done();
  steps.push("quiet");
  await vi.advanceTimersByTimeAsync(70_000);
  poll();
  for (const input of inputs) if (!input.reply) input.unanswered = true;

  // (vi) A named turn now: nothing left over stands in its way.
  const probeAudioBefore = client.audio.length;
  let probeFrames = 0;
  const probed = wire().alive();
  const probeWords = `${wakeWord ? "Max " : ""}${PROBE[0]}`;
  if (probed) {
    const probe: Turn = {
      id: 0,
      item: "item-probe",
      named: true,
      words: probeWords,
      command: PROBE[1],
      connection,
      startedAt: Date.now(),
      startSeq: (seq += 1),
      wordsAt: "speaking",
      arrived: "",
      lost: false
    };
    wire().speechStart(probe);
    wire().words(probe, probe.words, true);
    wire().speechEnd(probe);
    await settle();
    poll();
    if (asking) asks = [{}];
    const made: Reply = {
      id: 99,
      connection,
      startedAt: Date.now(),
      startSeq: (seq += 1),
      frames: 0,
      calls: [],
      cut: false,
      done: false,
      othersWaiting: 0
    };
    wire().replyStart(made);
    probeFrames = gemini ? 2 : 1;
    wire().audio(made);
    wire().done(made, false);
    await vi.advanceTimersByTimeAsync(2_000);
  }
  // The probe's answer can release the next queued message. Account for it before the run ends.
  poll();
  const probeHeard = client.audio.slice(probeAudioBefore).filter((frame) => frame.tag === 99).length;
  const results = new Map<string, number>();
  for (const made of wires) {
    for (const message of made.sent()) {
      const ids =
        kind === "scripted"
          ? message.result
            ? [message.result]
            : []
          : kind === "openai"
            ? message.type === "conversation.item.create" && message.item?.type === "function_call_output"
              ? [String(message.item.call_id)]
              : []
            : (message.toolResponse?.functionResponses ?? []).map((response: any) => String(response.id));
      for (const id of ids) results.set(id, (results.get(id) ?? 0) + 1);
    }
  }
  const aliveAtEnd = wires.map((made) => made.alive());
  await provider.close();
  await settle();
  const timersLeft = vi.getTimerCount();
  return {
    kind,
    wakeWord,
    steps,
    client,
    turns,
    typedMessages,
    replies,
    callReply,
    takenBack,
    results,
    aliveAtEnd,
    askedPer,
    probed,
    probeWords,
    probeHeard,
    probeFrames,
    timersLeft,
    turnOf,
    toldAt,
    lines,
    board,
    wires,
    winds
  };
}

type Result = Awaited<ReturnType<typeof runSequence>>;

/** Whether each spoken turn was meant for the assistant, from the true timeline alone (see THE TRUTH). */
function truth(result: { wakeWord: boolean; turns: Turn[]; typedMessages: Typed[] }): Map<number, boolean> {
  const meant = new Map<number, boolean>();
  if (!result.wakeWord) {
    for (const turn of result.turns) meant.set(turn.id, true);
    return meant;
  }
  type Window = { until: number; named: number };
  // A turn is judged when its speech ended, or at the message typed over it (the relay ends it there).
  const judgedAt = (turn: Turn) => ({
    at: turn.typedOverAt ?? turn.endedAt ?? Infinity,
    seq: turn.typedOverSeq ?? turn.endSeq ?? Infinity
  });
  const events = [
    ...result.typedMessages.map((typed) => ({
      at: typed.at,
      seq: typed.seq,
      typed,
      turn: undefined as Turn | undefined
    })),
    ...result.turns.map((turn) => ({ ...judgedAt(turn), typed: undefined as Typed | undefined, turn }))
  ].sort((a, b) => a.seq - b.seq);
  let window: Window = { until: -Infinity, named: -Infinity };
  const before = new Map<Typed, Window>();
  for (const event of events) {
    if (event.typed) {
      before.set(event.typed, { ...window });
      window = { until: event.at + WAKE_FOLLOWUP_WINDOW_MS, named: event.at };
      continue;
    }
    const turn = event.turn!;
    if (event.at === Infinity) {
      meant.set(turn.id, turn.named);
      continue;
    }
    // A message typed after the turn began and before it was judged opened no window for it.
    const typedSince = result.typedMessages.find((typed) => typed.seq > turn.startSeq && typed.seq < event.seq);
    const applies = typedSince ? before.get(typedSince)! : window;
    const addressed = turn.named || event.at < applies.until;
    meant.set(turn.id, addressed);
    if (!addressed) continue;
    if (turn.named)
      window = {
        until: Math.max(window.until, event.at + WAKE_FOLLOWUP_WINDOW_MS),
        named: Math.max(window.named, event.at)
      };
    else
      window = {
        ...window,
        until: Math.max(
          window.until,
          Math.min(event.at + WAKE_FOLLOWUP_WINDOW_MS, window.named + WAKE_FOLLOWUP_MAX_CHAIN_MS)
        )
      };
  }
  return meant;
}

function violations(result: Result): string[] {
  const found: string[] = [];
  const { client, turns, typedMessages, replies, toldAt } = result;
  /** A reply other than `answer` began after the turn ended, its words not in yet, and may be taken for
   *  its answer: the relay decides the turn when the wait for its words runs out, on none, and keeps to that. */
  const decidedOnNone = (turn: Turn, answer?: Reply) =>
    replies.some(
      (other) =>
        other !== answer &&
        other.connection === turn.connection &&
        turn.endSeq !== undefined &&
        other.startSeq > turn.endSeq &&
        (turn.wordsInSeq === undefined || other.startSeq < turn.wordsInSeq) &&
        (turn.wordsInAt === undefined ||
          turn.wordsInAt > other.startedAt + WAKE_DECISION_MS - 500 ||
          // Sound already went out and the reply ended before any words came: that end decided the turn
          // on none, whenever its words arrive (docs/backends.md).
          (other.frames > 0 &&
            other.doneSeq !== undefined &&
            (turn.wordsInSeq === undefined || other.doneSeq < turn.wordsInSeq)))
    );
  const meant = truth(result);
  const riderFinals = client.of("transcript").filter((event) => event.speaker === "rider" && event.final);
  const dispatched = client.of("device.command").map(commandKey);
  const toolCalls = client.of("tool.call").map((event) => String(event.callId));
  const heard = (made: Reply) => client.audio.filter((frame) => frame.tag === made.id).length;
  const lastOf = (on: number) => turns.filter((turn) => turn.connection === on).at(-1);
  /** The replies that answer a turn, and those that continue them. */
  const answersTo = (turn: Turn) => replies.filter((made) => result.turnOf(made) === turn);
  /** What Gemini makes of a tool's result could still have begun when this reply did: the two are one to the relay. */
  const continuationDue = (made: Reply) =>
    replies.some(
      (other) =>
        other !== made &&
        other.connection === made.connection &&
        (other.resultTimes ?? []).some((at) => at <= made.startedAt && made.startedAt - at < 5_000)
    );
  const within = (made: Reply) => {
    let at: Reply | undefined = made;
    while (at?.continues) at = at.continues;
    return at;
  };

  for (const turn of turns) {
    const commands = dispatched.filter((command) => command === turn.command).length;
    const shown = riderFinals.filter((event) => event.text === turn.words).length;
    const answers = answersTo(turn);
    if (commands > 1) found.push(`(iv) turn ${turn.id}'s command dispatched ${commands} times`);
    // (i)
    if (result.wakeWord && meant.get(turn.id) === false) {
      if (commands > 0) found.push(`(i) turn ${turn.id}, not meant for the assistant, had its command dispatched`);
      for (const made of answers) {
        if (heard(made) > 0)
          found.push(`(i) reply ${made.id}, to turn ${turn.id} not meant for the assistant, was heard`);
        const ran = made.calls.filter((callId) => toolCalls.includes(callId));
        if (ran.length > 0) found.push(`(i) ${ran.join(", ")} of turn ${turn.id}, not meant for the assistant, ran`);
      }
    }
    // (iii)
    const own = result.kind === "gemini-own";
    const first = answers.find((made) => !made.continues);
    const finished = turn.endedAt !== undefined && turn.typedOverAt === undefined && !turn.lost;
    // The answer the relay can know for this turn's: the first reply after it, with nothing else waiting.
    const known =
      first !== undefined &&
      first.othersWaiting === 0 &&
      !continuationDue(first) &&
      !replies.some(
        (other) =>
          other.connection === first.connection && other.startedAt >= turn.input!.readyAt && other.id < first.id
      );
    // Its words were all in when its answer began; or, none of them in then, all of them within a
    // second of that and before its end (a reply begun with some of a turn's words settles the turn).
    const inTime =
      first?.doneAt !== undefined &&
      turn.wordsInAt !== undefined &&
      (turn.wordsInSeq! < first.startSeq ||
        (!turn.partialBefore?.has(first) &&
          turn.wordsInAt <= first.startedAt + WAKE_DECISION_MS - 500 &&
          turn.wordsInSeq! < first.doneSeq!));
    const wholeAnswer = first !== undefined && first.done && !first.cut && !first.typedOver && first.frames > 0;
    const typedBetween =
      first?.doneAt !== undefined &&
      typedMessages.some(
        (typed) => typed.connection === turn.connection && typed.seq > turn.startSeq && typed.at <= first.doneAt!
      );
    // A turn lost with its connection is shown and not acted on, and one decided on no words is not
    // either: the window it would have opened is not the relay's to know, nor whether a turn after it
    // was in it.
    const afterLost = turns.some(
      (other) =>
        (other.lost || decidedOnNone(other, other === turn ? first : undefined)) &&
        other.startedAt <= turn.startedAt &&
        turn.startedAt - (other.endedAt ?? other.startedAt) < WAKE_FOLLOWUP_MAX_CHAIN_MS
    );
    // With its own detection, a message typed after talk over a reply that brought no words replaces
    // that talk: words that come before a reply ends are taken for the rest of it (docs/backends.md).
    const afterWind = result.winds.some(
      (wind) =>
        wind.connection === turn.connection &&
        wind.seq < turn.startSeq &&
        typedMessages.some((typed) => typed.seq > wind.seq && typed.seq < turn.startSeq) &&
        !replies.some((made) => made.done && made.doneSeq! > wind.seq && made.doneSeq! < turn.startSeq)
    );
    // With its own detection, the words of a turn written down only after its answer was over run on into
    // the next turn's where no reply begins between them: Gemini gives no start of speech to part them, and
    // the relay hears one turn, whose name may be either's (docs/backends.md).
    const runOn =
      own &&
      turns.some((other) => {
        const answer = answersTo(other).find((made) => !made.continues);
        return (
          other.connection === turn.connection &&
          other.startSeq < turn.startSeq &&
          answer?.doneSeq !== undefined &&
          other.wordsInSeq !== undefined &&
          other.wordsInSeq > answer.doneSeq &&
          !replies.some((made) => made.startSeq > other.wordsInSeq! && made.startSeq < (turn.wordsInSeq ?? Infinity))
        );
      });
    // With its own detection, so may the words of talk that brought none by the end of a reply to it: talk over
    // a reply (wind, or speech whose words are late), or the speech a reply that begins after a turn's words
    // were in may answer instead. The relay cannot tell, and a name within seconds of that reply's end
    // (LATE_WORDS_MS in server/providers/live/gemini-live.ts) may be the talk's (docs/backends.md).
    const afterWordless =
      own &&
      replies.some((made) => {
        const endedAt = made.doneAt ?? made.cutAt;
        if (made.connection !== turn.connection || made.startSeq >= turn.startSeq || endedAt === undefined)
          return false;
        if (turn.startedAt > endedAt + 5_000) return false;
        if (
          turns.some(
            (other) =>
              other.connection === turn.connection && other.startSeq > made.startSeq && other.startSeq < turn.startSeq
          )
        )
          return false;
        let first: Reply | undefined = made;
        while (first?.continues) first = first.continues;
        const answered = first?.input?.turn && !first.input.typed ? first.input.turn : undefined;
        const afterTalk = result.winds.some(
          (wind) =>
            wind.connection === turn.connection &&
            wind.seq < made.startSeq &&
            !replies.some((other) => other.startSeq > wind.seq && other.startSeq < made.startSeq)
        );
        return afterTalk || (answered?.wordsInSeq !== undefined && answered.wordsInSeq < made.startSeq);
      });
    // A turn known only by words within the four-second word lag after this one's answer may have begun
    // before that answer ended: if it was not meant, the held answer may have been its instead.
    const laterUnaddressed =
      own &&
      first?.doneAt !== undefined &&
      turns.some(
        (other) =>
          other.connection === turn.connection &&
          other.startSeq > turn.startSeq &&
          other.startedAt >= first.doneAt! &&
          other.startedAt <= first.doneAt! + 4_000 &&
          other.wordsInSeq !== undefined &&
          other.wordsInSeq > first.doneSeq! &&
          meant.get(other.id) === false
      );
    // The relay's own rule for a reply held until it is done (session.ts, onResponseDone): the words of
    // speech it may answer get one wake decision's time after it, and a turn they open that is not decided
    // by then counts as not meant. So a later turn still open at that deadline, its speech not over and no
    // answer of its own begun, is why such a reply is dropped, not a fault: it may have been that turn's.
    const laterUndecided =
      own &&
      first?.doneAt !== undefined &&
      turns.some(
        (other) =>
          other.connection === turn.connection &&
          other.startSeq > turn.startSeq &&
          other.startedAt >= first.doneAt! &&
          other.startedAt <= first.doneAt! + WAKE_DECISION_MS &&
          ((other.wordsInAt ?? Infinity) > first.doneAt! + WAKE_DECISION_MS ||
            (other.endedAt ?? Infinity) > first.doneAt! + WAKE_DECISION_MS) &&
          (other.input?.reply?.startedAt ?? Infinity) > first.doneAt! + WAKE_DECISION_MS
      );
    const sure =
      (own
        ? turn.named && !typedBetween && !afterWind && !runOn && !afterWordless && !laterUnaddressed && !laterUndecided
        : true) &&
      (turn.named || !afterLost);
    if (meant.get(turn.id) && finished && known && inTime && !decidedOnNone(turn, first) && wholeAnswer && sure) {
      if (heard(first) === 0)
        found.push(`(iii) turn ${turn.id}, meant for the assistant, answered by reply ${first.id}: not heard`);
      // Its connection went with its words not final, after its answer was heard: the relay, which cannot
      // know it had them all, does not act on them, and says so.
      const told =
        commands === 0 && heard(first) > 0 && lastOf(turn.connection) === turn && toldAt.has(turn.connection);
      if (commands !== 1 && !told)
        found.push(`(iii) turn ${turn.id}, meant for the assistant: command dispatched ${commands} times`);
      if (shown !== 1) found.push(`(iii) turn ${turn.id}, meant for the assistant: shown ${shown} times`);
    }
    // (ix)
    if (turn.wordsLost && commands > 0)
      found.push(`(ix) turn ${turn.id}, its words still to come when its connection went, was acted on`);
    // (viii)
    const itemized = result.kind === "openai" || result.kind === "scripted";
    if (
      itemized &&
      turn.endedAt !== undefined &&
      turn.typedOverAt === undefined &&
      turn.wordsInAt !== undefined &&
      shown !== 1
    )
      found.push(`(viii) turn ${turn.id}, over with all its words in, shown ${shown} times`);
  }

  // (iii) The user is told a command was not done only when the connection went with a turn on it meant for
  // the assistant, its command not dispatched, after they heard a reply that could be its answer (one that
  // began after it: the relay cannot always tell which turn a reply answers); aloud and shown, once.
  for (const [ended, told] of toldAt) {
    // A reply heard that may be its answer: not a typed message's or a line's (unless speech began between
    // the upstream having it and the reply: the reply may then be to that speech, for all the relay
    // knows), nor a later turn's.
    const mayAnswer = (made: Reply, turn: Turn) => {
      const answered = within(made)?.input;
      const of = result.turnOf(made);
      const speechBetween =
        answered !== undefined &&
        turns.some(
          (other) =>
            other.connection === made.connection &&
            other.startedAt >= answered.readyAt &&
            other.startSeq < within(made)!.startSeq
        );
      return (!(answered?.typed || answered?.line) || speechBetween) && !(of && of.startSeq > turn.startSeq);
    };
    const owed = turns.some(
      (turn) =>
        turn.connection === ended &&
        meant.get(turn.id) === true &&
        !dispatched.includes(turn.command) &&
        replies.some(
          (made) =>
            made.connection === ended && made.startSeq > turn.startSeq && heard(made) > 0 && mayAnswer(made, turn)
        )
    );
    if (!owed) found.push(`(iii) told the end of connection ${ended} left a command undone, with none owed`);
    if (told.length !== 1 || told.some((event) => !event.final || event.useBrowserSpeech !== !result.board))
      found.push(`(iii) told the end of connection ${ended} left a command undone: ${JSON.stringify(told)}`);
    // The board hears it from the next connection, once.
    if (result.board && result.wires.length > ended) {
      const said = result.wires
        .slice(ended)
        .flatMap((made) => made.sent())
        .filter((message) => JSON.stringify(message).includes(CONNECTION_DROPPED)).length;
      if (said !== 1)
        found.push(`(iii) the board was to hear that connection ${ended} left a command undone: said ${said} times`);
    }
  }

  // (ii)
  for (const typed of typedMessages) {
    const shown = client.of("transcript").filter((event) => event.speaker === "rider" && event.text === typed.text);
    if (shown.filter((event) => event.final).length !== 1)
      found.push(`(ii) typed ${typed.id} shown ${shown.length} times`);
    const delivery = shown.find((event) => event.final)?.deliveryId;
    if (
      delivery !== undefined &&
      client
        .of("transcript")
        .some((event) => event.speaker === "rider" && event.deliveryId === delivery && event.text !== typed.text)
    )
      found.push(`(ii) typed ${typed.id}'s caption was replaced`);
    if (typed.command) {
      const commands = dispatched.filter((command) => command === typed.command).length;
      if (commands !== 1) found.push(`(ii) typed ${typed.id}'s command dispatched ${commands} times`);
    }
    const answer = typed.input?.reply;
    const known =
      answer !== undefined &&
      answer.othersWaiting === 0 &&
      !continuationDue(answer) &&
      !replies.some(
        (other) =>
          other.connection === answer.connection && other.startedAt >= typed.input!.readyAt && other.id < answer.id
      );
    if (known && answer.done && !answer.cut && !answer.typedOver && answer.frames > 0 && heard(answer) === 0)
      found.push(`(ii) typed ${typed.id}'s answer, reply ${answer.id}, was not heard`);
    // Sent while its connection lasts, however long it waits.
    if (!typed.input && typed.wireAlive && result.aliveAtEnd[typed.connection - 1])
      found.push(`(ii) typed ${typed.id} never reached the upstream`);
  }
  for (const line of result.lines) {
    const sent = result.wires[line.connection - 1]!.sent().filter((message) =>
      JSON.stringify(message).includes(line.text)
    ).length;
    if (sent > 1) found.push(`(ii) line ${line.id} reached the upstream ${sent} times`);
    const answer = line.input?.reply;
    const known =
      answer !== undefined &&
      answer.othersWaiting === 0 &&
      !continuationDue(answer) &&
      !replies.some(
        (other) =>
          other.connection === answer.connection && other.startedAt >= line.input!.readyAt && other.id < answer.id
      );
    // With a wake word, a reply taken for a line's where the relay cannot be sure of it (Gemini's own detection,
    // an engine that labels no reply) is held until it is done, and heard only if no speech it may answer
    // instead was not meant: speech begun before its verdict (its end, and the wait for words after it),
    // whose words were not all in when the line was said, may be what it answers (docs/backends.md).
    const unsure = result.wakeWord && (result.kind === "gemini-own" || result.kind === "scripted");
    const spokeMeanwhile =
      unsure &&
      answer?.doneAt !== undefined &&
      turns.some(
        (turn) =>
          turn.connection === line.connection &&
          turn.startedAt <= answer.doneAt! + WAKE_DECISION_MS &&
          (turn.wordsInSeq === undefined || turn.wordsInSeq > line.seq)
      );
    if (
      known &&
      !spokeMeanwhile &&
      answer.done &&
      !answer.cut &&
      !answer.typedOver &&
      answer.frames > 0 &&
      heard(answer) === 0
    )
      found.push(`(ii) line ${line.id}'s reply ${answer.id} was not heard`);
  }

  // (v)
  for (const [callId, made] of result.callReply) {
    const answered = result.results.get(callId) ?? 0;
    if (answered > 1) found.push(`(v) tool call ${callId} answered ${answered} times`);
    if (answered === 0 && !result.takenBack.has(callId) && result.aliveAtEnd[made.connection - 1])
      found.push(`(v) tool call ${callId} never answered`);
  }

  // (vi)
  if (result.probed) {
    const probeShown = riderFinals.filter((event) => event.text === result.probeWords).length;
    const probeActed = dispatched.filter((command) => command === PROBE[1]).length;
    if (probeShown !== 1 || probeActed !== 1 || result.probeHeard !== result.probeFrames)
      found.push(
        `(vi) once quiet, a new turn was shown ${probeShown}, acted on ${probeActed} and its reply heard ${result.probeHeard} of ${result.probeFrames} times`
      );
  }
  if (result.timersLeft > 0) found.push(`(vi) ${result.timersLeft} timer(s) left after close`);

  // (vii)
  if (result.kind === "openai" && result.wakeWord) {
    result.askedPer.forEach((asked, index) => {
      const on = index + 1;
      const typed = typedMessages.filter((message) => message.connection === on && message.input).length;
      // A reply whose calls were cut (cancelled) has no results to continue from.
      const continued = replies.filter(
        (made) => made.connection === on && made.calls.length > 0 && !made.cut && within(made) === made
      ).length;
      const turnsMeant = turns.filter((turn) => turn.connection === on && meant.get(turn.id)).length;
      const probe = result.probed && on === result.askedPer.length ? 1 : 0;
      if (asked > typed + continued + turnsMeant + probe)
        found.push(
          `(vii) connection ${on} asked for ${asked} replies, with cause for ${typed + continued + turnsMeant + probe}`
        );
    });
  }
  return found;
}

const ENV_KEYS = ["OPENAI_API_KEY", "GEMINI_API_KEY", "TURN_DETECTOR"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
afterEach(() => {
  vi.useRealTimers();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

const seeds =
  ONLY_SEED !== undefined ? [ONLY_SEED] : Array.from({ length: SEQUENCES }, (_, index) => FIRST_SEED + index);
/** Seeds past the default run that found a fault in longer runs, kept (for its engine, with a wake word and
 *  without). */
const FOUND: Record<string, Record<number, string>> = {
  openai: {
    33810: "a tool continuation resumed after the user spoke over a reply that produced no audio"
  },
  "gemini-relay": {
    5313: "the answer to a turn not meant for it, given after a message's answer, heard",
    10867: "a turn's words that came after a message judged by the window the message opened",
    13383: "the words of a turn over before a message taken for a new turn after an empty transcript",
    28823: "the same, once the turn's answer had begun",
    // (iii) accepts, for these, the user told the command was not done: the relay does not act on words
    // it was not given as final, and the connection went before they were.
    18891: "a turn heard answered, its words not final when the connection went: not done, and nothing said",
    37395: "the same, the turn spoken over a message's answer",
    38480: "the same, after a message",
    39000: "the same, after three messages",
    39667: "the same, the turn over before a message",
    8977: "told a command was not done after hearing only a typed message's answer",
    15534: "told so of a turn after hearing an answer to the turn before it",
    22208: "told so of a turn over before a message, after an answer that may have been its",
    34144: "the same, the turn unnamed, after a message",
    // With the second stream of chances (FOUND_EXTRA).
    39: "a named turn's answer labelled by the line waiting behind it, and kept from the user",
    572: "the answer to a turn not meant for it taken for a line said on the board",
    659: "the same, a line waiting while a turn not meant for it ended",
    1679: "the same, a line said while Gemini answered a turn not meant for it",
    // (iii) accepts these drops: calls of a reply kept from the user were refused, their results went to
    // Gemini just before this reply began, and what Gemini makes of them cannot be told from the turn's
    // answer (each result's own continuation window).
    257: "a named turn's answer closed as what Gemini may make of calls refused at the same instant",
    904: "the same, a named turn's answer labelled for turns before it, with results 600 ms old"
  },
  "gemini-own": {
    5907: "an answer owed from before two messages taken for one of theirs",
    6690: "with no wake word, a new turn's words dropped as the rest of one a message replaced",
    8330: "the window of a turn known by its words counted from when they came",
    9600: "a named turn's answer kept from the user for calls Gemini took back when it was spoken over",
    19531: "the same, after four messages",
    24314: "what Gemini made of a tool's result, after the user spoke over the reply, let through",
    25810: "a turn a message was typed over judged at its words, not at the message",
    29623: "the same as 9600, with no message",
    34942: "an answer owed from before a message let through, its reply answering speech begun since",
    37291: "a message sent while a call was out, and Gemini's answers taken out of turn",
    38354: "the same, the speech begun as the message's answer ended",
    // With the second stream of chances (FOUND_EXTRA).
    659: "a turn not meant for it, spoken before a message, its words written down only as Gemini answered it, acted on",
    730: "a message sent after a reply that may have answered a tool's result or speech, before the other came",
    7792: "a named turn's answer, held for words that may come after it, lost when the connection went; (iii) also accepts its drop when a turn known only by words comes within 4 s after it and was not meant, since that turn may have begun before the answer ended",
    1026: "one final transcript closed twice dispatched the same command twice",
    889: "a typed turn's replaced transcript was discarded, then the next turn's name was mistaken for late words",
    13366: "the answer to the latest turn, after talk with no words over a message's answer, judged by both",
    13947: "kept for the line the board hears once back from a connection that left a command undone",
    // With the second stream of chances (FOUND_EXTRA). The run-on and afterWordless exemptions in (iii)
    // cover only a name that may belong to talk Gemini has already answered: the relay cannot part its
    // late words from the next turn's, so it does not act on that name.
    5521: "a held reply to talk not meant for it cut by the next speech",
    7515: "a reply that may be a line's or an unanswered turn's",
    7802: "late words of a wordless answered turn run into the next turn",
    8968: "a name in late words run into the next turn, without a wake word",
    9052: "a name in late words run into the next turn",
    10924: "a wordless answered turn followed by speech and a relay line",
    15849: "a line sent while talk over a reply may still be answered",
    16541: "late words of a wordless answered turn merged with the next turn",
    18555: "a name in late words run into the next turn, without a wake word",
    19358: "a wordless answered turn whose late words name the assistant",
    20679: "a reply after talk over an earlier reply taken for a line's",
    23201: "a line's reply and the answer to wordless talk cannot be told apart",
    25110: "a held reply cut by speech whose words come later",
    28875: "a name in late words run into the next turn, without a wake word",
    3297: "an answer owed after an ambiguous reply judged as the turn before a message rather than the latest turn",
    2664: "a message waiting on a replaced turn whose closed rider had no unanswered deadline",
    6293: "one tool continuation clearing the wait for other outstanding results",
    31537: "wordless talk over a reply, then a line and its ambiguous answer",
    34624: "a name in late words run into the next turn, without a wake word",
    35995: "a line's reply held while speech it may answer is decided",
    36555: "a line sent before Gemini's answer to wordless talk",
    36602: "a name in late words run into the next turn",
    37218: "a name in late words run into the next turn",
    10787: "a possible answer left unsettled let the next transcript repeat a command",
    13886: "words of new speech discarded as those of the turn a message replaced",
    18900: "a later tool continuation heard as a typed reply though it answered unaddressed speech",
    33766: "(iii) uses each tool result's own continuation window, not only the latest result's",
    39509: "(iii) accepts a held reply dropped while later speech was still undecided at the late-words deadline",
    39800: "a second tool continuation heard and run as a typed reply though it answered unaddressed speech"
  },
  scripted: {
    12723: "the words of a turn a message replaced acted on once the message's answer began",
    13194: "a reply after a turn not meant for it let through as a tool's answer",
    20536: "a named turn decided on no words because its reply ended, empty, before them",
    25180: "the same, after a connection went",
    // With the second stream of chances (FOUND_EXTRA): an unlabelled engine's reply may be a line's
    // or an answer to speech not meant for the assistant, so it is held until done and judged on both.
    // While a tool continuation may still be due it is not taken for the line at all.
    38111: "a call from a reply not meant for the assistant ran after a relay line was asked",
    37885: "a refused tool continuation of a reply not meant for the assistant was taken for a relay line"
  }
};

/** FOUND seeds that were found with the second stream of chances, and run with it. */
const FOUND_EXTRA = new Set<number>([
  39, 572, 659, 730, 889, 1026, 1679, 7792, 13366, 13947, 5521, 7515, 7802, 8968, 9052, 10924, 15849, 16541, 19358,
  20679, 23201, 25110, 28875, 3297, 2664, 6293, 31537, 33810, 34624, 35995, 36555, 36602, 37218, 37885, 38111, 18555,
  10787, 13886, 18900, 33766, 39509, 39800
]);

/** The generator's run, for these engines, with a wake word and without (in two files, to run side by side). */
export function describeInterleavings(kinds: readonly Kind[]): void {
  const cases = kinds.flatMap((kind) => [[kind, true] as const, [kind, false] as const]);
  describe.each(cases)("typed and spoken turns on %s (wake word %s), interleaved", (engineKind, wakeWord) => {
    it(`keeps every invariant over ${seeds.length} seeded sequences`, async () => {
      process.env.OPENAI_API_KEY = "sk-test";
      process.env.GEMINI_API_KEY = "gem-test";
      const failures: string[] = [];
      const kept = ONLY_SEED !== undefined ? [] : Object.keys(FOUND[engineKind] ?? {}).map(Number);
      for (const seed of [...seeds, ...kept.filter((seed) => !seeds.includes(seed))]) {
        vi.useFakeTimers();
        const result = await runSequence(engineKind, wakeWord, seed, kept.includes(seed) && !FOUND_EXTRA.has(seed));
        const found = violations(result);
        if (found.length > 0)
          failures.push(
            `${engineKind}, wake word ${wakeWord}, seed ${seed}: ${found.join("; ")}\n  steps: ${result.steps.join(" | ")}`
          );
        vi.useRealTimers();
      }
      expect(failures, failures.slice(0, 3).join("\n")).toEqual([]);
    }, 600_000);
  });
}
