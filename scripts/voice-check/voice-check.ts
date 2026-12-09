import { spawn } from "node:child_process";
import { WebSocket, type RawData } from "ws";

/**
 * Speaks one recorded question to a running relay over the real `/agent`
 * WebSocket (docs/protocol.md), the way a microphone would, and records what
 * came back: what the relay heard, what the assistant answered, how much
 * synthesized speech arrived and how long the first sound took. Unlike
 * `agent:test`, which types its turns, this goes through speech recognition,
 * turn detection and speech synthesis of the backend under test.
 */

/** 20 ms of 16 kHz PCM16 mono, the frame size the protocol asks for. */
const FRAME_BYTES = 640;
const FRAME_MS = 20;
/** Bytes per second of the 24 kHz PCM16 mono the relay sends. */
const DOWNSTREAM_BYTES_PER_SECOND = 48_000;
/** Silence sent before the question, so a detector that keeps a little audio from before speech has some. */
const LEAD_IN_MS = 400;
/** How long the reply's audio must have stopped before the turn counts as over. */
const AUDIO_QUIET_MS = 1_200;
/** The least time to give a greeting to begin before the question is spoken, and the most to let it finish. */
const GREETING_MIN_MS = 1_500;
const GREETING_MAX_MS = 20_000;

const quietStates = new Set(["ready", "listening"]);

export type VoiceCheckOptions = {
  /** `ws://`, `wss://`, `http://` or `https://` base of the relay, without `/agent`. */
  relayUrl: string;
  token?: string;
  /** The question as 16 kHz PCM16 mono, little-endian. */
  speech: Buffer;
  language?: string;
  /** Gives up when no complete answer has arrived this long after the question ended. Default 45000. */
  timeoutMs?: number;
  /** How long to wait for `session.started`. Default 15000. */
  connectTimeoutMs?: number;
  log?: (line: string) => void;
};

export type VoiceCheckResult = {
  provider: string;
  mode: string;
  /** False when the backend sends text only (`capabilities.synthesizedAudio`), as the keyless demo does. */
  speaks: boolean;
  /** What the relay transcribed of the question (final transcripts of the user's side). */
  heard: string;
  /** What the assistant answered (final transcripts of its side). */
  replied: string;
  /** Seconds of synthesized speech received. */
  audioSeconds: number;
  /** From the end of the question to the first byte of the answer's audio, as this client saw it. */
  firstAudioMs?: number;
  /** The relay's own `metric.latencyMs`: the end of the user's turn to the first sound of the answer. */
  relayLatencyMs?: number;
  /** The last `telemetry` event, if the backend sends one. */
  telemetry?: Record<string, unknown>;
  errors: string[];
  /** Why the run could not finish, if it could not. */
  failure?: string;
};

type RelayEvent = { type: string } & Record<string, unknown>;

const str = (value: unknown): string => (typeof value === "string" ? value : "");

function agentUrl(relayUrl: string): string {
  const base = relayUrl.replace(/\/+$/, "").replace(/^http(s?):\/\//, "ws$1://");
  return `${base}/agent`;
}

/** Decodes any audio file FFmpeg can read into 16 kHz PCM16 mono. */
export function decodeAudio(file: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "ffmpeg",
      ["-hide_banner", "-loglevel", "error", "-i", file, "-ar", "16000", "-ac", "1", "-f", "s16le", "-"],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error: Error & { code?: string }) =>
      reject(
        new Error(
          error.code === "ENOENT" ? "ffmpeg is needed to read the audio file; install it and try again" : error.message
        )
      )
    );
    child.on("close", (code) => {
      const pcm = Buffer.concat(out);
      if (code !== 0) reject(new Error(`ffmpeg could not read ${file}: ${Buffer.concat(err).toString().trim()}`));
      else if (pcm.length < FRAME_BYTES * 10) reject(new Error(`${file} holds less than 0.2 s of audio`));
      else resolve(pcm);
    });
  });
}

/** Checks a result against what the run expects; returns the problems, empty when it passed. */
export function evaluate(
  result: VoiceCheckResult,
  expect: { heard?: readonly string[]; minAudioSeconds?: number; maxFirstAudioMs?: number }
): string[] {
  if (result.failure) return [result.failure];
  const problems: string[] = [];
  if (!result.speaks)
    problems.push(
      `the "${result.provider}" backend sends text only (capabilities.synthesizedAudio is false), so it has no spoken answer to check`
    );
  const heard = result.heard.toLowerCase();
  if (!result.heard.trim()) problems.push("the relay sent no final transcript of the question");
  else if (expect.heard?.length && !expect.heard.some((word) => heard.includes(word.toLowerCase())))
    problems.push(`heard "${result.heard}", which contains none of ${expect.heard.map((w) => `"${w}"`).join(", ")}`);
  if (!result.replied.trim()) problems.push("the assistant gave no final transcript of an answer");
  const minAudio = expect.minAudioSeconds ?? 0.3;
  if (result.speaks && result.audioSeconds < minAudio)
    problems.push(`${result.audioSeconds.toFixed(2)} s of answer audio arrived, less than ${minAudio} s`);
  if (
    expect.maxFirstAudioMs !== undefined &&
    result.firstAudioMs !== undefined &&
    result.firstAudioMs > expect.maxFirstAudioMs
  )
    problems.push(
      `the first sound came ${result.firstAudioMs} ms after the question, over ${expect.maxFirstAudioMs} ms`
    );
  return problems;
}

/** Runs one spoken turn. Never rejects: a failure is on the result. */
export function runVoiceCheck(options: VoiceCheckOptions): Promise<VoiceCheckResult> {
  const result: VoiceCheckResult = {
    provider: "",
    mode: "",
    speaks: true,
    heard: "",
    replied: "",
    audioSeconds: 0,
    errors: []
  };
  const heard = new Map<string, string>();
  const replied = new Map<string, string>();
  let audioBytes = 0;
  let status = "";
  let started = false;
  let speechEndedAt: number | undefined;
  let lastAudioAt = 0;
  const timeoutMs = options.timeoutMs ?? 45_000;
  const log = options.log;

  return new Promise<VoiceCheckResult>((resolve) => {
    const ws = new WebSocket(agentUrl(options.relayUrl), {
      headers: options.token ? { Authorization: `Bearer ${options.token}` } : {}
    });
    let finished = false;
    let pump: NodeJS.Timeout | undefined;
    let poll: NodeJS.Timeout | undefined;
    let greeting: NodeJS.Timeout | undefined;
    let deadline: NodeJS.Timeout | undefined;

    const finish = (failure?: string) => {
      if (finished) return;
      finished = true;
      clearInterval(pump);
      clearInterval(poll);
      clearInterval(greeting);
      clearTimeout(deadline);
      clearTimeout(connectTimer);
      result.heard = [...heard.values()].join(" ").trim();
      result.replied = [...replied.values()].join(" ").trim();
      result.audioSeconds = Math.round((audioBytes / DOWNSTREAM_BYTES_PER_SECOND) * 100) / 100;
      if (failure) result.failure = failure;
      ws.removeAllListeners();
      ws.on("error", () => {});
      if (ws.readyState === WebSocket.OPEN) ws.close(1000);
      else ws.terminate();
      resolve(result);
    };

    const describe = () =>
      [
        `status "${status || "none"}"`,
        heard.size ? `heard "${[...heard.values()].join(" ")}"` : "nothing heard",
        replied.size ? `replied "${[...replied.values()].join(" ")}"` : "no answer",
        `${(audioBytes / DOWNSTREAM_BYTES_PER_SECOND).toFixed(2)} s of audio`,
        ...(result.errors.length ? [`errors: ${result.errors.join("; ")}`] : [])
      ].join("; ");

    const connectTimer = setTimeout(
      () => finish(`no session.started within ${options.connectTimeoutMs ?? 15_000} ms`),
      options.connectTimeoutMs ?? 15_000
    );

    const send = (payload: unknown) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
    };

    /** Streams lead-in silence, the question, then silence for as long as the session lasts, at the speed of speech. */
    const speak = () => {
      // Whatever the assistant said before the question (a greeting) is not the answer.
      replied.clear();
      heard.clear();
      send({ type: "audio.start" });
      const silence = Buffer.alloc(FRAME_BYTES);
      const leadFrames = Math.round(LEAD_IN_MS / FRAME_MS);
      let frame = 0;
      let offset = 0;
      pump = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (frame < leadFrames) {
          frame++;
          ws.send(silence);
          return;
        }
        if (offset < options.speech.length) {
          const chunk = options.speech.subarray(offset, offset + FRAME_BYTES);
          offset += FRAME_BYTES;
          ws.send(chunk.length === FRAME_BYTES ? chunk : Buffer.concat([chunk, silence.subarray(chunk.length)]));
          if (offset >= options.speech.length) {
            speechEndedAt = Date.now();
            deadline = setTimeout(
              () => finish(`no complete answer within ${timeoutMs} ms of the question (${describe()})`),
              timeoutMs
            );
          }
          return;
        }
        ws.send(silence);
      }, FRAME_MS);
      // The turn is over once an answer is final, its audio has stopped and the relay is idle again.
      poll = setInterval(() => {
        if (speechEndedAt === undefined || !replied.size || (result.speaks && !audioBytes)) return;
        if (!quietStates.has(status) || Date.now() - lastAudioAt < AUDIO_QUIET_MS) return;
        if (!heard.size && Date.now() - lastAudioAt < AUDIO_QUIET_MS * 3) return; // a late transcript of the question
        finish();
      }, 100);
    };

    ws.on("unexpected-response", (_request, response) => {
      response.resume();
      finish(`the relay refused the connection with HTTP ${response.statusCode ?? 0}`);
    });
    ws.on("error", (error: Error & { code?: string }) =>
      finish(`cannot connect to the relay: ${error.code === "ECONNREFUSED" ? "connection refused" : error.message}`)
    );
    ws.on("open", () =>
      send({
        type: "session.start",
        sampleRate: 16000,
        channels: 1,
        protocol: 1,
        appVersion: "voice-check",
        // Nothing is played back here, so nothing can echo; sealed tells the relay as much.
        audio: { echoCancellation: true, noiseSuppression: false, microphones: 1, speaker: "sealed" },
        ...(options.language ? { language: options.language } : {})
      })
    );
    ws.on("close", (code, reason) => {
      const why = `close code ${code}${reason.length ? `, reason "${reason.toString()}"` : ""}`;
      finish(
        started
          ? `the relay closed the connection during the turn (${why}; ${describe()})`
          : `the relay closed the connection before the session started (${why})`
      );
    });
    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        const bytes = Buffer.isBuffer(data) ? data.length : Buffer.concat(data as Buffer[]).length;
        lastAudioAt = Date.now();
        if (speechEndedAt === undefined) return; // a greeting, not the answer
        if (result.firstAudioMs === undefined) result.firstAudioMs = Date.now() - speechEndedAt;
        audioBytes += bytes;
        return;
      }
      let event: RelayEvent;
      try {
        event = JSON.parse(data.toString()) as RelayEvent;
      } catch {
        return;
      }
      if (typeof event.type !== "string") return;
      log?.(
        `${event.type}${event.type === "transcript" || event.type === "status" ? ` ${JSON.stringify(event)}` : ""}`
      );
      switch (event.type) {
        case "session.started":
          clearTimeout(connectTimer);
          started = true;
          result.provider = str(event.provider);
          result.mode = str(event.mode);
          result.speaks = (event.capabilities as Record<string, unknown> | undefined)?.synthesizedAudio !== false;
          {
            // Let a greeting play out first, so the question is not spoken over it and its words are not taken
            // for the answer.
            const startedAt = Date.now();
            greeting = setInterval(() => {
              const now = Date.now();
              const greeted = now - startedAt >= GREETING_MIN_MS && quietStates.has(status);
              if ((greeted && now - lastAudioAt >= AUDIO_QUIET_MS) || now - startedAt >= GREETING_MAX_MS) {
                clearInterval(greeting);
                speak();
              }
            }, 100);
          }
          break;
        case "status":
          status = str(event.state);
          break;
        case "transcript":
          // An answer cannot come before the question has ended.
          if (event.final !== true || (speechEndedAt === undefined && event.speaker === "agent")) break;
          if (!str(event.text).trim()) break;
          (event.speaker === "agent" ? replied : heard).set(
            str(event.turnId) || `t${heard.size + replied.size}`,
            str(event.text)
          );
          break;
        case "metric":
          if (typeof event.latencyMs === "number") result.relayLatencyMs = event.latencyMs;
          break;
        case "telemetry": {
          const rest = { ...event } as Record<string, unknown>;
          delete rest.type;
          result.telemetry = rest;
          break;
        }
        case "error":
          result.errors.push(str(event.message) || "unknown error");
          if (!started) finish(`the relay refused the session: ${str(event.message)}`);
          break;
        case "session.ended":
          finish(`the relay ended the conversation (${str(event.reason) || "no reason"}; ${describe()})`);
          break;
      }
    });
  });
}
