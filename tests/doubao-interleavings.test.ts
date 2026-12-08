import { afterEach, describe, expect, it, vi } from "vitest";

// Seeded, deterministic interleavings of what Doubao, the relay's own lines, the client's link and
// the rider can do to a Doubao session, on a phone (Max Speech) and on the board (the relay's
// speaker), each checked against the invariants below. Every sequence runs on fake time.
//
// DOUBAO_INTERLEAVINGS sets the number of sequences per platform (default 2000) and
// INTERLEAVING_FIRST_SEED moves the seeds on; a failure names its seed and the steps that led to it,
// and INTERLEAVING_SEED runs that one seed alone. The seeds of FOUND, past the default run, go every time.
//
// Invariants, as encoded:
//  (i)    No line's audio lies strictly inside an answer's audio: between the first and last frame
//         sent of an answer there is no frame of a line. (An answer cut where a line began has no
//         frame after it, so it is not inside.)
//  (ii)   Nothing of an answer is sent after it was dropped: after the rider speaks again, after a
//         reconnected upstream session starts, and after the session closes, no frame of an answer
//         that began before.
//  (iii)  An answer with audio sent has exactly one final caption, and it is its first k sentences
//         (k >= 1). An answer with none of its audio sent has no final caption but the one it was
//         shown as it went on, finished (ix), unless Doubao sent no audio for it at all: then the
//         relay has it said (the board's own speech, Max Speech on a phone), and it has one caption at
//         most. (What is kept as said is written in the same place as that caption.)
//  (iv)   A truncate never says more was heard than was sent of the answer it truncates.
//  (v)    Once all is quiet, the last status is not "speaking" or "thinking".
//  (vi)   No timer of the relay is left once the session is closed.
//  (vii)  A turn prompt is said (its audio and its caption, once each), shown without audio when it
//         could not be synthesized or the client's link was too far behind to take it (its words are
//         then all there is of it), or, out of date or cancelled by then (by the rider speaking, or a
//         prompt that interrupts), dropped with neither. A device result's line and a reroute line
//         are shown when they come (they report what happened), once; their audio is sent once at
//         most. A prompt or a reroute line, when said, is said within its synthesis
//         (SYNTHESIS_BOUND_MS) and its wait for an answer to end (none for a line that interrupts, as a
//         device result's does; LINE_WAIT_MS, or until it expires, for one that does not), after the
//         same for each line still pending ahead of it when it was asked for (for a line that
//         interrupts, each such line that interrupts: it is not queued behind the others), unless the client's
//         link fell behind meanwhile (audio goes as fast as the client takes it). Doubao's answer may
//         stall past that wait.
//  (viii) A prompt with an expiry is neither said nor shown at or after it.
//  (ix)   Once all is quiet, no caption is left partial: each one shown is finished.

const { MockWebSocket, sockets, hooks } = vi.hoisted(() => {
  const sockets: MockWebSocket[] = [];
  // Set by each sequence.
  const hooks: { created: (socket: MockWebSocket) => void; sent: (socket: MockWebSocket, data: unknown) => void } = {
    created: () => {},
    sent: () => {}
  };
  class MockWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    readyState = 1;
    handlers: Record<string, (...args: unknown[]) => unknown> = {};
    sent: unknown[] = [];
    constructor(
      public url: string,
      public opts: { handshakeTimeout?: number }
    ) {
      sockets.push(this);
      hooks.created(this);
    }
    on(event: string, cb: (...args: unknown[]) => unknown) {
      this.handlers[event] = cb;
      return this;
    }
    send(data: unknown) {
      this.sent.push(data);
      hooks.sent(this, data);
    }
    terminate() {
      this.close();
    }
    close() {
      if (this.readyState === MockWebSocket.CLOSED) return;
      this.readyState = MockWebSocket.CLOSED;
      this.handlers.close?.();
    }
    emit(event: string, ...args: unknown[]) {
      return this.handlers[event]?.(...args);
    }
  }
  return { MockWebSocket, sockets, hooks };
});

vi.mock("ws", () => ({ WebSocket: MockWebSocket }));

const { synth } = vi.hoisted(() => ({
  synth: { speak: (async () => null) as (text: string) => Promise<Buffer | null> }
}));
vi.mock("../server/speech", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../server/speech")>();
  return { ...actual, createSynthesizer: () => (text: string) => synth.speak(text) };
});

import { createDoubaoProvider } from "../server/providers/doubao";
import { AgentSessionController, type ProviderFactory } from "../server/session-controller";
import { metrics } from "../server/metrics";

const CONNECTION_STARTED = 50;
const SESSION_STARTED = 150;
const TTS_SENTENCE_START = 350;
const TTS_RESPONSE = 352;
const TTS_ENDED = 359;
const ASR_INFO = 450;
const ASR_RESPONSE = 451;
const ASR_ENDED = 459;
const FRAME = 960; // 20 ms of 24 kHz PCM16
const SYNTHESIS_TIMEOUT_MS = 2_000; // the board's synthesizer gives up after this
const CONGESTED_BYTES = 512 * 1024; // the relay's MAX_CLIENT_BUFFERED_BYTES
const LINE_WAIT_MS = 20_000; // the longest a line that does not interrupt waits for an answer to end
const SYNTHESIS_BOUND_MS = { ios: 8_000, embedded: 3_000 }; // Max Speech gives up at 8 s; a slow board 3 s
const LINE_SLACK_MS = 1_000;
const SEQUENCES = Number(process.env.DOUBAO_INTERLEAVINGS ?? 2000);
const ONLY_SEED = process.env.INTERLEAVING_SEED ? Number(process.env.INTERLEAVING_SEED) : undefined;

function uint32(value: number) {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value);
  return buffer;
}

function jsonFrame(event: number, payload: Record<string, unknown>) {
  const header = Buffer.from([0x11, (0b1001 << 4) | 0b0100, 0b0001 << 4, 0x00]);
  const session = Buffer.from("s");
  const body = Buffer.from(JSON.stringify(payload));
  return Buffer.concat([header, uint32(event), uint32(session.length), session, uint32(body.length), body]);
}

function audioFrame(event: number, payload: Buffer) {
  return Buffer.concat([
    Buffer.from([0x11, 0xb4, 0, 0]),
    uint32(event),
    uint32(1),
    Buffer.from("s"),
    uint32(payload.length),
    payload
  ]);
}

function frameEvent(frame: unknown): number | undefined {
  return Buffer.isBuffer(frame) && frame.length >= 8 ? frame.readUInt32BE(4) : undefined;
}

function requestPayload(frame: Buffer): Record<string, unknown> {
  const sessionLength = frame.readUInt32BE(8);
  try {
    return JSON.parse(frame.subarray(16 + sessionLength).toString()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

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

const silentLog = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;

type Synthesis = "fast" | "slow" | "failing" | "hanging";
type LineKind = "prompt" | "navLine" | "device" | "fallback";
type Line = {
  kind: LineKind;
  text: string;
  tag: number;
  synthesis: Synthesis;
  askedAt: number;
  expiresAt?: number;
  /** Waits for an answer to end (a line that interrupts does not). */
  waits: boolean;
  /** The latest it may be said, from when it was asked: its synthesis and its wait, after those of the
   *  lines still pending ahead of it. */
  bound: number;
  /** The client's link fell behind while it was pending: its audio goes as fast as the client takes it. */
  linkBehind?: boolean;
  /** Asked for before the rider spoke, or before a prompt that interrupts: it may be cancelled. */
  cancelled?: boolean;
};
type Entry =
  | { kind: "audio"; tag: number; at: number }
  | { kind: "event"; event: Record<string, unknown>; at: number; backlog: number }
  | { kind: "mark"; what: "rider" | "session" | "closed"; answersBefore: number; at: number }
  | { kind: "truncate"; audioEndMs: number; at: number };

/** One sequence: the session, the scripted world around it, and what the client received. */
async function runSequence(platform: "ios" | "embedded", seed: number) {
  const random = mulberry32(seed);
  const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]!;
  const steps: string[] = [];
  const log: Entry[] = [];
  const lines: Line[] = [];
  const answerSentences = new Map<number, string[]>();
  /** Answers Doubao sent some audio of (whether or not the relay passed it on). */
  const soundedAnswers = new Set<number>();
  const mockTimers = new Set<ReturnType<typeof setTimeout>>();
  const later = (ms: number, run: () => void) => {
    const timer = setTimeout(() => {
      mockTimers.delete(timer);
      run();
    }, ms);
    mockTimers.add(timer);
  };

  // The client's link: how much it has not yet taken, and how fast it takes it (bytes per ms).
  let backlog = 0;
  let rate = Infinity;
  let drainedAt = Date.now();
  const buffered = () => {
    const now = Date.now();
    backlog = Math.max(0, backlog - (rate === Infinity ? backlog : rate * (now - drainedAt)));
    drainedAt = now;
    return backlog;
  };
  const client = {
    readyState: 1,
    OPEN: 1,
    get bufferedAmount() {
      return buffered();
    },
    send: (data: unknown) => {
      buffered();
      if (Buffer.isBuffer(data)) {
        backlog += data.length;
        log.push({ kind: "audio", tag: data[0]!, at: Date.now() });
      } else {
        log.push({
          kind: "event",
          event: JSON.parse(String(data)) as Record<string, unknown>,
          at: Date.now(),
          backlog
        });
        backlog += String(data).length;
      }
    },
    close: vi.fn()
  };

  let nextLineTag = 100;
  let answerCount = 0;
  const lineFor = (text: string) => [...lines].reverse().find((line) => line.text === text);
  const speechFor = (text: string): Line => {
    const known = lineFor(text);
    if (known) return known;
    // The relay saying an answer Doubao gave no sound for.
    const line: Line = {
      kind: "fallback",
      text,
      tag: 250,
      synthesis: "fast",
      askedAt: Date.now(),
      waits: false,
      bound: Infinity
    };
    lines.push(line);
    return line;
  };
  const pcmOf = (line: Line) => Buffer.alloc(FRAME * 3, line.tag);

  // The board's synthesizer.
  synth.speak = (text: string) => {
    const line = speechFor(text);
    // A synthesis that hangs gives up when the synthesizer's own timeout does.
    const delay = line.synthesis === "hanging" ? SYNTHESIS_TIMEOUT_MS : line.synthesis === "slow" ? 3_000 : 0;
    const fails = line.synthesis === "failing" || line.synthesis === "hanging";
    return new Promise<Buffer | null>((resolve) => later(delay, () => resolve(fails ? null : pcmOf(line))));
  };

  let upstream: InstanceType<typeof MockWebSocket> | undefined;
  /** Doubao sends nothing on a connection before its session has started. */
  let upstreamReady = false;
  hooks.created = (socket) => {
    const speech = socket.opts?.handshakeTimeout === 5_000;
    if (!speech) {
      upstream = socket;
      upstreamReady = false;
    }
    later(0, () => socket.emit("open"));
  };
  hooks.sent = (socket, data) => {
    if (!Buffer.isBuffer(data) || socket.readyState !== MockWebSocket.OPEN) return;
    const event = frameEvent(data);
    if (event === 1) later(0, () => void socket.emit("message", jsonFrame(CONNECTION_STARTED, {})));
    if (event === 100) {
      later(0, () => {
        if (socket.readyState !== MockWebSocket.OPEN) return;
        if (socket === upstream)
          log.push({ kind: "mark", what: "session", answersBefore: answerCount, at: Date.now() });
        void socket.emit("message", jsonFrame(SESSION_STARTED, { dialog_id: "dialog" }));
        if (socket === upstream) upstreamReady = true;
      });
    }
    if (event === 513 && socket === upstream) {
      log.push({ kind: "truncate", audioEndMs: Number(requestPayload(data).audio_end_ms ?? 0), at: Date.now() });
    }
    if (event === 300) {
      // Max Speech, asked to say a line.
      const line = speechFor(String(requestPayload(data).content ?? ""));
      if (line.synthesis === "hanging") return;
      later(line.synthesis === "slow" ? 3_000 : 0, () => {
        if (socket.readyState !== MockWebSocket.OPEN) return;
        if (line.synthesis === "failing") {
          void socket.emit("message", jsonFrame(153, {}));
          return;
        }
        const pcm = pcmOf(line);
        for (let offset = 0; offset < pcm.length; offset += FRAME) {
          void socket.emit("message", audioFrame(352, pcm.subarray(offset, offset + FRAME)));
        }
        void socket.emit("message", jsonFrame(TTS_ENDED, {}));
      });
    }
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({ current: { temperature_2m: 21, weather_code: 0, wind_speed_10m: 5, is_day: 1 } })
    }))
  );
  let captured: ReturnType<typeof createDoubaoProvider> | undefined;
  const factory: ProviderFactory = (connection, telemetry) =>
    (captured = createDoubaoProvider(connection, silentLog, telemetry));
  const session = new AgentSessionController(client as never, factory, silentLog);
  await session.handleMessage(
    Buffer.from(JSON.stringify({ type: "session.start", sampleRate: 16000, channels: 1, platform })),
    false
  );
  await vi.advanceTimersByTimeAsync(10);
  await session.handleMessage(Buffer.from(JSON.stringify({ type: "audio.start" })), false);

  // The world's state as the script sees it.
  let riderSpeaking = false;
  let answer: { id: number; sentences: number; replyId: string } | undefined;
  let awaitingAnswer = false;
  let closed = false;
  const commandsAnswered = new Set<string>();
  const emit = async (event: number, payload: Record<string, unknown> | Buffer) => {
    const socket = upstream;
    if (!socket || !upstreamReady || socket.readyState !== MockWebSocket.OPEN) return;
    await socket.emit("message", Buffer.isBuffer(payload) ? audioFrame(event, payload) : jsonFrame(event, payload));
  };
  /** A line asked for and not yet said (nor, for a prompt, shown without being said), expired, given up
   *  by its synthesis, or past its bound. (A device result's line and a reroute line are shown first.) */
  const pending = (line: Line) =>
    line.kind !== "fallback" &&
    line.synthesis !== "failing" &&
    Number.isFinite(line.bound) &&
    Date.now() - line.askedAt <= line.bound &&
    (line.expiresAt === undefined || Date.now() < line.expiresAt) &&
    !log.some(
      (entry) =>
        entry.at >= line.askedAt &&
        ((entry.kind === "audio" && entry.tag === line.tag) ||
          (line.kind === "prompt" &&
            entry.kind === "event" &&
            entry.event.type === "transcript" &&
            entry.event.final === true &&
            entry.event.text === line.text))
    );
  /** When a line asked now may be said by at the latest. */
  const boundFor = (waits: boolean, expiresAt?: number) => {
    // A line that interrupts is not queued behind lines that wait for an answer to end.
    const ahead = lines
      .filter((line) => pending(line) && (waits || !line.waits))
      .reduce((sum, line) => sum + line.bound - (Date.now() - line.askedAt), 0);
    const wait = waits ? Math.min(LINE_WAIT_MS, (expiresAt ?? Infinity) - Date.now()) : 0;
    return ahead + SYNTHESIS_BOUND_MS[platform] + wait + LINE_SLACK_MS;
  };
  const askLine = (kind: LineKind, text: string, synthesis: Synthesis, expiresAt?: number, waits = true) => {
    const line: Line = {
      kind,
      text,
      tag: nextLineTag,
      synthesis,
      askedAt: Date.now(),
      expiresAt,
      waits,
      bound: boundFor(waits, expiresAt),
      linkBehind: rate !== Infinity
    };
    nextLineTag += 1;
    lines.push(line);
    return line;
  };
  for (const text of ["手电筒开了。", "手电筒操作没成功。"]) askLine("device", text, "fast").bound = Infinity;

  const actions: Array<[number, () => boolean | Promise<boolean>]> = [
    [
      3,
      async () => {
        // The rider starts a turn (talking over whatever is being said).
        if (riderSpeaking || !upstreamReady) return false;
        riderSpeaking = true;
        answer = undefined;
        awaitingAnswer = false;
        log.push({ kind: "mark", what: "rider", answersBefore: answerCount, at: Date.now() });
        const text = pick(["Max 讲个故事", "Max 打开手电筒", "Max 现在几点"]);
        steps.push(`rider: ${text}`);
        // The rider speaking cancels the lines still waiting to be said.
        for (const line of lines) line.cancelled = true;
        await emit(ASR_INFO, {});
        await emit(ASR_RESPONSE, { results: [{ text }] });
        return true;
      }
    ],
    [
      3,
      async () => {
        if (!riderSpeaking) return false;
        riderSpeaking = false;
        awaitingAnswer = true;
        steps.push("rider done");
        await emit(ASR_ENDED, {});
        return true;
      }
    ],
    [
      5,
      async () => {
        // A sentence of Doubao's answer, and some of its audio.
        if (riderSpeaking || (!awaitingAnswer && !answer)) return false;
        if (!answer) {
          answerCount += 1;
          answer = { id: answerCount, sentences: 0, replyId: `reply-${answerCount}` };
          answerSentences.set(answer.id, []);
          awaitingAnswer = false;
        }
        if (answer.sentences >= 3 || (answer.sentences > 0 && random() < 0.6)) {
          const frames = random() < 0.3 ? 100 + Math.floor(random() * 500) : 1 + Math.floor(random() * 40);
          steps.push(`answer ${answer.id}: ${frames} frames`);
          for (let frame = 0; frame < frames; frame += 1) await emit(TTS_RESPONSE, Buffer.alloc(FRAME, answer.id));
          soundedAnswers.add(answer.id);
          return true;
        }
        answer.sentences += 1;
        const text = `答${answer.id}之${answer.sentences}。`;
        answerSentences.get(answer.id)!.push(text);
        steps.push(`answer ${answer.id}: sentence ${text}`);
        await emit(TTS_SENTENCE_START, { reply_id: answer.replyId, text });
        if (random() < 0.8) {
          await emit(TTS_RESPONSE, Buffer.alloc(FRAME, answer.id));
          soundedAnswers.add(answer.id);
        }
        return true;
      }
    ],
    [
      2,
      async () => {
        if (!answer) return false;
        steps.push(`answer ${answer.id}: TtsEnded`);
        const replyId = answer.replyId;
        answer = undefined;
        await emit(TTS_ENDED, { reply_id: replyId });
        return true;
      }
    ],
    [
      4,
      () => {
        const interrupt = random() < 0.5;
        const synthesis = pick(["fast", "fast", "slow", "failing", "hanging"] as const);
        const expiresAt = random() < 0.3 ? Date.now() + 500 + Math.floor(random() * 6_000) : undefined;
        // A prompt that interrupts cancels the lines still waiting to be said.
        if (interrupt) for (const line of lines) line.cancelled = true;
        const line = askLine("prompt", `提示${nextLineTag}：前方右转`, synthesis, expiresAt, !interrupt);
        steps.push(
          `prompt ${line.tag} (${interrupt ? "interrupts" : "waits"}, ${synthesis}${expiresAt ? `, expires in ${expiresAt - Date.now()} ms` : ""})`
        );
        captured?.speakNavPrompt?.({ text: line.text, interrupt, ...(expiresAt ? { expiresAt } : {}) });
        return true;
      }
    ],
    [
      1,
      () => {
        const line = askLine("navLine", `路线${nextLineTag}已重新规划。`, pick(["fast", "slow", "failing"] as const));
        steps.push(`reroute line ${line.tag} (${line.synthesis})`);
        captured?.speakNavLine?.(line.text);
        return true;
      }
    ],
    [
      2,
      async () => {
        const command = log.find(
          (entry) =>
            entry.kind === "event" &&
            entry.event.type === "device.command" &&
            !commandsAnswered.has(String(entry.event.commandId))
        ) as { event: Record<string, unknown> } | undefined;
        if (!command) return false;
        const commandId = String(command.event.commandId);
        commandsAnswered.add(commandId);
        const status = pick(["ok", "failed"] as const);
        const synthesis = pick(["fast", "slow", "failing"] as const);
        for (const text of ["手电筒开了。", "手电筒操作没成功。", "现在几点？"]) {
          const known = lineFor(text);
          // The result's own line is asked for now, and its bound counts from now; the others are
          // not asked for (said, if at all, at no time the script knows).
          const asked = text === (status === "ok" ? "手电筒开了。" : "手电筒操作没成功。");
          // A result's line interrupts: it waits for no answer.
          const bound = asked ? boundFor(false) : Infinity;
          if (known) Object.assign(known, { synthesis, askedAt: Date.now(), waits: false, bound });
          else Object.assign(askLine("device", text, synthesis, undefined, false), { bound });
        }
        steps.push(`device.result ${status} (${synthesis})`);
        await session.handleMessage(
          Buffer.from(
            JSON.stringify({
              type: "device.result",
              commandId,
              status,
              ...(status === "failed" ? { reason: "unsupported" } : {})
            })
          ),
          false
        );
        return true;
      }
    ],
    [
      3,
      () => {
        const mode = pick(["fast", "slow", "slow", "stalled"] as const);
        buffered();
        rate = mode === "fast" ? Infinity : mode === "slow" ? pick([6, 24]) : 0;
        if (mode !== "fast") for (const line of lines) line.linkBehind = true;
        steps.push(`link ${mode}`);
        return true;
      }
    ],
    [
      1,
      async () => {
        // Doubao's answer stalls: neither more of it nor its end, past the longest a line waits.
        if (!answer) return false;
        steps.push(`answer ${answer.id} stalls`);
        await vi.advanceTimersByTimeAsync(LINE_WAIT_MS + 1_000);
        return true;
      }
    ],
    [
      4,
      async () => {
        const ms = pick([20, 100, 500, 1_500, 4_000, 12_000]);
        steps.push(`+${ms} ms`);
        await vi.advanceTimersByTimeAsync(ms);
        return true;
      }
    ],
    [
      1,
      async () => {
        if (!upstream || !upstreamReady) return false;
        steps.push("upstream closes");
        upstreamReady = false;
        riderSpeaking = false;
        answer = undefined;
        awaitingAnswer = false;
        upstream.close();
        return true;
      }
    ]
  ];
  const total = actions.reduce((sum, [weight]) => sum + weight, 0);

  const length = 15 + Math.floor(random() * 45);
  for (let step = 0; step < length; step += 1) {
    let roll = random() * total;
    for (const [weight, act] of actions) {
      roll -= weight;
      if (roll > 0) continue;
      await act();
      break;
    }
    await vi.advanceTimersByTimeAsync(0);
    if (random() < 0.02) {
      steps.push("client closes");
      closed = true;
      break;
    }
  }

  if (!closed) {
    // Everything that was going on comes to its end, and the link catches up.
    if (riderSpeaking) await emit(ASR_ENDED, {});
    if (answer) await emit(TTS_ENDED, { reply_id: answer.replyId });
    buffered();
    rate = Infinity;
    steps.push("quiet");
    for (let tick = 0; tick < 12; tick += 1) await vi.advanceTimersByTimeAsync(10_000);
  }
  const quietStatus = [...log].reverse().find((entry) => entry.kind === "event" && entry.event.type === "status") as
    { event: Record<string, unknown> } | undefined;

  log.push({ kind: "mark", what: "closed", answersBefore: answerCount, at: Date.now() });
  await session.close();
  await vi.advanceTimersByTimeAsync(0);
  for (const timer of mockTimers) clearTimeout(timer);
  const timersLeft = vi.getTimerCount();
  // What the relay might still send once its own pending work comes back, after the close.
  await vi.advanceTimersByTimeAsync(60_000);

  return {
    steps,
    log,
    lines,
    answerSentences,
    soundedAnswers,
    quietStatus: closed ? undefined : quietStatus,
    timersLeft
  };
}

type Result = Awaited<ReturnType<typeof runSequence>>;

function violations(platform: string, result: Result): string[] {
  const { log, lines, answerSentences, soundedAnswers } = result;
  const found: string[] = [];
  const audio = log.map((entry, index) => ({ entry, index })).filter(({ entry }) => entry.kind === "audio") as Array<{
    entry: { tag: number; at: number };
    index: number;
  }>;
  const isAnswer = (tag: number) => tag < 100;

  // (i)
  for (const id of answerSentences.keys()) {
    const frames = audio.filter(({ entry }) => entry.tag === id);
    if (frames.length < 2) continue;
    const first = frames[0]!.index;
    const last = frames.at(-1)!.index;
    const inside = audio.find(({ entry, index }) => !isAnswer(entry.tag) && index > first && index < last);
    if (inside) found.push(`(i) line ${inside.entry.tag} is inside answer ${id}`);
  }

  // (ii)
  for (const [index, entry] of log.entries()) {
    if (entry.kind !== "mark") continue;
    const after = audio.find(
      ({ entry: frame, index: at }) => at > index && isAnswer(frame.tag) && frame.tag <= entry.answersBefore
    );
    if (after) found.push(`(ii) answer ${after.entry.tag} is sent after the ${entry.what} mark at ${index}`);
  }

  // (iii)
  const finals = log.filter(
    (entry) =>
      entry.kind === "event" &&
      entry.event.type === "transcript" &&
      entry.event.speaker === "agent" &&
      entry.event.final
  ) as Array<{ event: Record<string, unknown>; backlog: number }>;
  for (const [id, sentences] of answerSentences) {
    const sent = audio.some(({ entry }) => entry.tag === id);
    const own = finals.filter((entry) => String(entry.event.text).includes(`答${id}之`));
    if (sent) {
      if (own.length !== 1) {
        found.push(`(iii) answer ${id} had audio sent and ${own.length} final captions`);
        continue;
      }
      const text = String(own[0]!.event.text);
      const prefixes = sentences.map((_, k) => sentences.slice(0, k + 1).join(""));
      if (!prefixes.includes(text)) found.push(`(iii) answer ${id}'s caption "${text}" is not its first sentences`);
    } else if (soundedAnswers.has(id) && own.length > 0) {
      // Only the caption it was shown while it went on, finished (ix).
      const partial = log.find(
        (entry) =>
          entry.kind === "event" &&
          entry.event.type === "transcript" &&
          entry.event.speaker === "agent" &&
          !entry.event.final &&
          entry.event.deliveryId === own[0]!.event.deliveryId &&
          entry.event.text === own[0]!.event.text
      );
      if (!partial || own.length > 1)
        found.push(`(iii) answer ${id} had no audio sent but a caption: "${String(own[0]!.event.text)}"`);
    } else if (own.length > 1) {
      found.push(`(iii) answer ${id}, said by the relay, has ${own.length} final captions`);
    }
  }

  // (iv)
  for (const [index, entry] of log.entries()) {
    if (entry.kind !== "truncate") continue;
    const before = audio.filter(({ index: at, entry: frame }) => at < index && isAnswer(frame.tag));
    const last = before.at(-1)?.entry.tag;
    const sentMs = last === undefined ? 0 : before.filter(({ entry: frame }) => frame.tag === last).length * 20;
    if (entry.audioEndMs > sentMs)
      found.push(`(iv) truncate says ${entry.audioEndMs} ms were heard of ${sentMs} ms sent`);
  }

  // (v)
  const state = result.quietStatus?.event.state;
  if (state === "speaking" || state === "thinking") found.push(`(v) the last status once quiet is "${String(state)}"`);

  // (vi)
  if (result.timersLeft > 0) found.push(`(vi) ${result.timersLeft} timer(s) left after close`);

  // (vii), (viii)
  for (const line of lines) {
    if (line.kind === "fallback") continue;
    const frames = audio.filter(({ entry }) => entry.tag === line.tag);
    const shown = finals.filter((entry) => entry.event.text === line.text);
    if (line.kind === "prompt") {
      if (shown.length > 1) found.push(`(vii) prompt ${line.tag} shown ${shown.length} times`);
      if (frames.length > 0 && shown.length === 0) found.push(`(vii) prompt ${line.tag} said but not shown`);
      if (frames.length > 3) found.push(`(vii) prompt ${line.tag} said twice`);
      if (frames.length > 0 && line.synthesis === "failing")
        found.push(`(vii) prompt ${line.tag} said without synthesis`);
      const congested = shown.some((entry) => entry.backlog >= CONGESTED_BYTES);
      if (
        shown.length > 0 &&
        frames.length === 0 &&
        line.synthesis !== "failing" &&
        line.synthesis !== "hanging" &&
        !congested
      ) {
        found.push(`(vii) prompt ${line.tag} shown but not said`);
      }
      // One that cannot go out of date is not dropped: once all is quiet, it was said, or shown.
      if (result.quietStatus !== undefined && line.expiresAt === undefined && !line.cancelled && shown.length === 0)
        found.push(`(vii) prompt ${line.tag}, which does not expire, neither said nor shown`);
      const said = frames[0]?.entry.at;
      if (line.expiresAt !== undefined) {
        if (said !== undefined && said >= line.expiresAt) found.push(`(viii) prompt ${line.tag} said after it expired`);
        const shownAt = (shown[0] as { at?: number } | undefined)?.at;
        if (shownAt !== undefined && shownAt >= line.expiresAt)
          found.push(`(viii) prompt ${line.tag} shown after it expired`);
      }
    } else if (frames.length > 3 * Math.max(1, shown.length)) {
      found.push(`(vii) ${line.kind} line ${line.tag} said more often than shown`);
    }
    // Said within its synthesis and its wait, after the lines still pending ahead of it. (Not a device
    // result's line: the same words come of a command that timed out, at no time the script knows.)
    const said = frames.find(({ entry }) => entry.at >= line.askedAt)?.entry.at;
    if (line.kind !== "device" && !line.linkBehind && said !== undefined && said - line.askedAt > line.bound) {
      found.push(
        `(vii) ${line.kind} line ${line.tag} said ${said - line.askedAt} ms after it was asked for (bound ${line.bound} ms)`
      );
    }
  }

  // (ix)
  if (result.quietStatus !== undefined) {
    const captions = new Map<string, boolean>();
    for (const entry of log) {
      if (entry.kind !== "event" || entry.event.type !== "transcript") continue;
      const delivery = String(entry.event.deliveryId);
      captions.set(delivery, captions.get(delivery) === true || entry.event.final === true);
    }
    for (const [delivery, final] of captions) {
      if (!final) {
        const shown = log.find((entry) => entry.kind === "event" && entry.event.deliveryId === delivery) as
          { event: Record<string, unknown> } | undefined;
        found.push(`(ix) caption "${String(shown?.event.text)}" (${String(shown?.event.speaker)}) was left partial`);
      }
    }
  }
  void platform;
  return found;
}

afterEach(() => {
  sockets.length = 0;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  metrics.reset();
});

const FIRST_SEED = Number(process.env.INTERLEAVING_FIRST_SEED ?? 1);
const seeds =
  ONLY_SEED !== undefined ? [ONLY_SEED] : Array.from({ length: SEQUENCES }, (_, index) => FIRST_SEED + index);

/** Seeds past the default run that found a fault in longer runs, kept (for their platform). */
const FOUND: Record<"ios" | "embedded", Record<number, string>> = {
  ios: {},
  embedded: {
    2094: "a turn prompt said more than 4 seconds after it was asked for, behind a line being made"
  }
};

describe.each(["ios", "embedded"] as const)("Doubao on %s, interleaved", (platform) => {
  it(`keeps every invariant over ${seeds.length} seeded sequences`, async () => {
    const failures: string[] = [];
    const kept = ONLY_SEED !== undefined ? [] : Object.keys(FOUND[platform]).map(Number);
    for (const seed of [...seeds, ...kept.filter((seed) => !seeds.includes(seed))]) {
      vi.useFakeTimers();
      vi.setSystemTime(1_000_000);
      sockets.length = 0;
      const result = await runSequence(platform, seed);
      const found = violations(platform, result);
      if (found.length > 0)
        failures.push(`${platform}, seed ${seed}: ${found.join("; ")}\n  steps: ${result.steps.join(" | ")}`);
      vi.useRealTimers();
    }
    expect(failures, failures.slice(0, 3).join("\n")).toEqual([]);
  }, 120_000);
});
