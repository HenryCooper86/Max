import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { appendSummary, parseArgs, summaryRow } from "../scripts/voice-check/cli";
import { evaluate, runVoiceCheck, type VoiceCheckResult } from "../scripts/voice-check/voice-check";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

/** 0.3 s of a 440 Hz tone as 16 kHz PCM16: loud enough to tell from the silence around it. */
function tone(seconds = 0.3): Buffer {
  const samples = Math.round(16000 * seconds);
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++)
    pcm.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 16000)), i * 2);
  return pcm;
}

type Behavior = {
  capabilities?: Record<string, unknown>;
  /** Greets with words and a second of audio before the question. */
  greet?: boolean;
  /** Answers the question: what it heard, and seconds of answer audio. */
  answer?: { heard: string; text: string; audioSeconds: number };
  reject?: number;
};

/**
 * A relay that speaks just enough of docs/protocol.md: it answers once it has
 * had some sound followed by half a second of silence, as a backend's
 * speech detector would.
 */
async function fakeRelay(behavior: Behavior) {
  const received: { start?: Record<string, unknown>; audioStarted: boolean; bytes: number } = {
    audioStarted: false,
    bytes: 0
  };
  const wss = new WebSocketServer({
    port: 0,
    verifyClient: (_info, done) => (behavior.reject ? done(false, behavior.reject, "Unauthorized") : done(true))
  });
  wss.on("connection", (ws) => {
    const send = (event: Record<string, unknown>) => ws.send(JSON.stringify(event));
    let heardSound = false;
    let silentFrames = 0;
    let answered = false;
    send({ type: "connection", state: "relay", detail: "" });
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const frame = data as Buffer;
        received.bytes += frame.length;
        const loud = frame.some((byte) => byte !== 0);
        if (loud) heardSound = true;
        else if (heardSound) silentFrames++;
        if (heardSound && silentFrames >= 25 && !answered && behavior.answer) {
          answered = true;
          const { heard, text, audioSeconds } = behavior.answer;
          send({ type: "status", state: "thinking", detail: "" });
          send({ type: "transcript", turnId: "q", speaker: "rider", text: heard, final: true });
          send({ type: "status", state: "speaking", detail: "" });
          ws.send(Buffer.alloc(Math.round(48000 * audioSeconds)));
          send({ type: "transcript", turnId: "a", speaker: "agent", text, final: true });
          send({ type: "metric", latencyMs: 640 });
          send({ type: "status", state: "listening", detail: "" });
        }
        return;
      }
      const event = JSON.parse(data.toString()) as Record<string, unknown>;
      if (event.type === "audio.start") received.audioStarted = true;
      if (event.type !== "session.start") return;
      received.start = event;
      send({
        type: "session.started",
        provider: "fake",
        mode: "live",
        capabilities: behavior.capabilities ?? { synthesizedAudio: true }
      });
      send({ type: "status", state: behavior.greet ? "speaking" : "ready", detail: "" });
      if (behavior.greet) {
        ws.send(Buffer.alloc(48000));
        send({ type: "transcript", turnId: "g", speaker: "agent", text: "Hi, I'm Ava.", final: true });
        send({ type: "status", state: "listening", detail: "" });
      }
    });
  });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const port = (wss.address() as AddressInfo).port;
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) client.terminate();
        wss.close(() => resolve());
      })
  );
  return { url: `http://127.0.0.1:${port}`, received };
}

describe("voice:check against a relay", () => {
  it("speaks the question after the greeting and records the spoken answer", async () => {
    const relay = await fakeRelay({
      greet: true,
      answer: { heard: "How far is the next fuel stop?", text: "Twelve kilometers.", audioSeconds: 1 }
    });
    const result = await runVoiceCheck({ relayUrl: relay.url, speech: tone(), language: "en", timeoutMs: 10_000 });

    expect(result.failure).toBeUndefined();
    expect(result).toMatchObject({
      provider: "fake",
      speaks: true,
      heard: "How far is the next fuel stop?",
      // The greeting is neither the answer nor counted in its audio.
      replied: "Twelve kilometers.",
      audioSeconds: 1,
      relayLatencyMs: 640
    });
    expect(result.firstAudioMs).toBeGreaterThanOrEqual(0);
    expect(relay.received.audioStarted).toBe(true);
    expect(relay.received.start).toMatchObject({ sampleRate: 16000, channels: 1, language: "en" });
    expect(relay.received.bytes % 640).toBe(0);
    expect(evaluate(result, { heard: ["fuel"] })).toEqual([]);
  }, 20_000);

  it("finishes at once on a backend that sends text only, and says why it fails", async () => {
    const relay = await fakeRelay({
      capabilities: { synthesizedAudio: false },
      answer: { heard: "(speech)", text: "I heard you.", audioSeconds: 0 }
    });
    const result = await runVoiceCheck({ relayUrl: relay.url, speech: tone(), timeoutMs: 10_000 });

    expect(result.failure).toBeUndefined();
    expect(result.speaks).toBe(false);
    expect(evaluate(result, {})).toEqual([
      'the "fake" backend sends text only (capabilities.synthesizedAudio is false), so it has no spoken answer to check'
    ]);
  }, 20_000);

  it("reports a refused connection and a backend that never answers", async () => {
    const refused = await fakeRelay({ reject: 401 });
    expect((await runVoiceCheck({ relayUrl: refused.url, speech: tone() })).failure).toBe(
      "the relay refused the connection with HTTP 401"
    );

    const silent = await fakeRelay({});
    const result = await runVoiceCheck({ relayUrl: silent.url, speech: tone(), timeoutMs: 800 });
    expect(result.failure).toMatch(/^no complete answer within 800 ms of the question \(status "ready"; nothing heard/);
  }, 20_000);
});

describe("voice:check results", () => {
  const passed: VoiceCheckResult = {
    provider: "openai",
    mode: "live",
    speaks: true,
    heard: "How far is the next fuel stop?",
    replied: "About twelve kilometers.",
    audioSeconds: 2.4,
    firstAudioMs: 900,
    errors: []
  };

  it("checks what was heard, the answer, its audio and how soon it came", () => {
    expect(evaluate(passed, { heard: ["fuel", "gas"], maxFirstAudioMs: 1000 })).toEqual([]);
    expect(
      evaluate(
        { ...passed, heard: "How far is the next few stop?", replied: " ", audioSeconds: 0.1, firstAudioMs: 3000 },
        { heard: ["fuel"], maxFirstAudioMs: 2000 }
      )
    ).toEqual([
      'heard "How far is the next few stop?", which contains none of "fuel"',
      "the assistant gave no final transcript of an answer",
      "0.10 s of answer audio arrived, less than 0.3 s",
      "the first sound came 3000 ms after the question, over 2000 ms"
    ]);
    expect(evaluate({ ...passed, heard: "" }, {})).toEqual(["the relay sent no final transcript of the question"]);
    expect(evaluate({ ...passed, failure: "connection refused" }, {})).toEqual(["connection refused"]);
  });

  it("writes one summary row with the problems, escaping table pipes", () => {
    expect(summaryRow("openai", { ...passed, replied: "a | b" }, [])).toBe(
      "| openai | ✅ | How far is the next fuel stop? | a \\| b | 2.4 s | 900 ms | – | – |"
    );
    expect(summaryRow("grok", { ...passed, firstAudioMs: undefined }, ["no answer"])).toContain("| ❌ |");
  });
});

describe("voice:check arguments", () => {
  it("takes the relay and token from the environment and repeats --expect", () => {
    expect(
      parseArgs(["--audio", "q.mp3", "--expect", "fuel", "--expect", "gas", "--timeout-ms", "5000"], {
        RELAY_URL: "ws://localhost:8787",
        RELAY_AUTH_TOKEN: "secret-token"
      })
    ).toEqual({
      options: {
        relay: "ws://localhost:8787",
        token: "secret-token",
        audio: "q.mp3",
        expect: ["fuel", "gas"],
        timeoutMs: 5000,
        verbose: false
      }
    });
  });

  it("refuses a missing relay or audio file and a bad number", () => {
    expect(parseArgs(["--audio", "q.mp3"], {})).toEqual({ error: "--relay is required (or set RELAY_URL)" });
    expect(parseArgs(["--relay", "localhost:8787", "--audio", "q.mp3"], {})).toHaveProperty("error");
    expect(parseArgs(["--relay", "ws://x"], {})).toEqual({ error: "--audio is required" });
    expect(parseArgs(["--relay", "ws://x", "--audio", "q", "--timeout-ms", "soon"], {})).toEqual({
      error: '--timeout-ms needs a positive number, not "soon"'
    });
  });

  it("writes the summary table's header once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-check-"));
    const summary = path.join(dir, "summary.md");
    fs.writeFileSync(summary, "## Live backends");
    appendSummary(summary, "| openai | ✅ |");
    appendSummary(summary, "| gemini | ❌ |");
    const lines = fs.readFileSync(summary, "utf8").split("\n");
    fs.rmSync(dir, { recursive: true, force: true });
    expect(lines[0]).toBe("## Live backends");
    expect(lines[1]).toBe("");
    expect(lines[2]).toMatch(/^\| Backend \| Result \|/);
    expect(lines.slice(4)).toEqual(["| openai | ✅ |", "| gemini | ❌ |", ""]);
  });
});
