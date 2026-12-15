import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIVE_CAPABILITIES } from "../shared/agent";
import { config as appConfig } from "../server/config";
import { createLogger } from "../server/logger";
import type { EngineConfig, EngineEvents, EngineResponseMode, VoiceEngine } from "../server/providers/live/engine";
import { createGeminiLiveEngine } from "../server/providers/live/gemini-live";
import { createRealtimeEngine, grokDialect, openAiDialect } from "../server/providers/live/openai-realtime";
import { buildLiveInstructions, createLiveProvider } from "../server/providers/live/session";
import { assistantProfileFrom, setAssistantProfileForTests } from "../server/assistant";
import type { ProviderSessionContext, SessionStartEvent } from "../server/providers/types";
import { createSessionMemory } from "../shared/session";

// Drives the vendor-neutral half of every live backend with a scripted engine:
// what reaches the wearer must not depend on which upstream is plugged in.

class FakeClient {
  OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  json: Array<Record<string, unknown>> = [];
  audio: Buffer[] = [];
  closed?: { code: number; reason: string };
  send(data: string | Buffer) {
    if (typeof data === "string") this.json.push(JSON.parse(data) as Record<string, unknown>);
    else this.audio.push(data);
  }
  close(code: number, reason: string) {
    this.closed = { code, reason };
    this.readyState = 3;
  }
  of(type: string) {
    return this.json.filter((event) => event.type === type);
  }
  statuses() {
    return this.of("status").map((event) => event.state);
  }
}

class FakeEngine implements VoiceEngine {
  events!: EngineEvents;
  config!: EngineConfig;
  responded = 0;
  cancelled = 0;
  said: string[] = [];
  typed: string[] = [];
  context: string[] = [];
  instructions: string[] = [];
  audioIn = 0;
  closedCount = 0;
  inputEnded = 0;
  connectError?: Error;
  constructor(readonly responseMode: EngineResponseMode) {}
  async connect(config: EngineConfig, events: EngineEvents) {
    if (this.connectError) throw this.connectError;
    this.config = config;
    this.events = events;
  }
  sendAudio(pcm: Buffer) {
    this.audioIn += pcm.length;
  }
  respond() {
    this.responded += 1;
  }
  cancel() {
    this.cancelled += 1;
  }
  say(text: string) {
    this.said.push(text);
  }
  sendText(text: string) {
    this.typed.push(text);
  }
  updateInstructions(text: string) {
    this.instructions.push(text);
  }
  addContext(text: string) {
    this.context.push(text);
  }
  endInput() {
    this.inputEnded += 1;
  }
  close() {
    this.closedCount += 1;
  }
}

const START: SessionStartEvent = { type: "session.start", sampleRate: 16000, channels: 1 };
/** What the relay says when the connection went with a command the user heard answered not done. */
const CONNECTION_DROPPED = "连接断了，刚才的事没有做，请再说一遍。";

async function open(
  mode: EngineResponseMode,
  overrides: {
    wakeWord?: boolean;
    start?: Partial<SessionStartEvent>;
    context?: ProviderSessionContext;
    engine?: FakeEngine;
    outage?: { down: boolean };
  } = {}
) {
  const client = new FakeClient();
  const engines: FakeEngine[] = [];
  const ttsFallback = vi.fn();
  const provider = createLiveProvider(
    client as never,
    {
      id: "openai",
      label: "Test Voice",
      capabilities: LIVE_CAPABILITIES,
      createEngine: () => {
        const engine = engines.length === 0 && overrides.engine ? overrides.engine : new FakeEngine(mode);
        if (overrides.outage?.down) engine.connectError = new Error("upstream down");
        engines.push(engine);
        return engine;
      }
    },
    createLogger("test"),
    { serverEvent: vi.fn(), serverAudio: vi.fn(), ttsFallback },
    {
      wakeWord: overrides.wakeWord ?? true,
      wakeDecisionMs: 500,
      fetchWeather: async () => ({
        description: "晴",
        temperatureC: 20,
        windSpeedKmh: 5,
        isDay: true,
        riskLevel: "normal",
        riderAdvice: "",
        summary: "晴，20°C。"
      })
    }
  );
  await provider.start({ ...START, ...overrides.start }, overrides.context);
  await provider.startAudio();
  return { client, provider, engines, engine: () => engines[engines.length - 1]!, ttsFallback };
}

function reply(engine: FakeEngine, text: string, audioBytes = 2000) {
  engine.events.onResponseStarted();
  engine.events.onAgentText(text);
  if (audioBytes) engine.events.onAgentAudio(Buffer.alloc(audioBytes, 1));
  engine.events.onResponseDone({ cancelled: false });
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  setAssistantProfileForTests();
});

describe("live voice session", () => {
  it("announces the backend and forwards microphone audio once listening", async () => {
    const { client, provider, engine } = await open("manual-capable");
    expect(client.of("session.started")[0]).toMatchObject({ provider: "openai", mode: "live" });
    expect(engine().config.manualResponse).toBe(true);
    expect(engine().config.instructions).toContain("你是 Max");
    expect(client.statuses()).toContain("listening");
    await provider.sendAudio(Buffer.alloc(640));
    expect(engine().audioIn).toBe(640);
    await provider.stopAudio();
    await provider.sendAudio(Buffer.alloc(640));
    expect(engine().audioIn).toBe(640);
  });

  it("tells the engine the input ended when the microphone stops, once", async () => {
    // An upstream that times turns by audio would otherwise hold a half-spoken turn open forever.
    const { provider, engine } = await open("manual-only");
    await provider.sendAudio(Buffer.alloc(640));
    await provider.stopAudio();
    expect(engine().inputEnded).toBe(1);
    await provider.stopAudio();
    expect(engine().inputEnded).toBe(1);
  });

  it("answers only when addressed, then keeps a follow-up window open", async () => {
    const { client, engine } = await open("manual-capable");
    engine().events.onSpeechStarted();
    engine().events.onRiderTranscript("今天吃什么", true);
    expect(engine().responded).toBe(0);

    engine().events.onSpeechStarted();
    engine().events.onRiderTranscript("Max，今天天气怎么样", true);
    expect(engine().responded).toBe(1);
    reply(engine(), "今天晴，二十度。");

    // No name this time, but inside the follow-up window.
    engine().events.onSpeechStarted();
    engine().events.onRiderTranscript("那明天呢", true);
    expect(engine().responded).toBe(2);

    const transcripts = client.of("transcript");
    expect(transcripts.filter((event) => event.speaker === "rider" && event.final)).toHaveLength(3);
    expect(transcripts.find((event) => event.speaker === "agent" && event.final)).toMatchObject({
      text: "今天晴，二十度。",
      useBrowserSpeech: false
    });
  });

  it("skips its own name check for a device that spots the wake word itself", async () => {
    const { engine } = await open("manual-capable", { start: { audio: { wakeWord: true } } });
    // The device only sends speech meant for the assistant, so a turn without
    // the name is answered and the instructions no longer mention the rule.
    expect(engine().config.instructions).not.toContain("唤醒规则");
    // With no name check to wait for, the backend answers on its own.
    expect(engine().config.manualResponse).toBe(false);
  });

  it("answers a turn whose words never arrive when no wake word is in use", async () => {
    // The backend answers on its own and writes the user's words down afterwards, or not at all.
    const { client, engine } = await open("manual-capable", { wakeWord: false });
    engine().events.onSpeechStarted();
    engine().events.onResponseStarted();
    engine().events.onAgentAudio(Buffer.alloc(960, 1));
    // Held while the words may still come, so the caption can go first.
    expect(client.audio).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(500);
    // They did not: the answer is let through, not thrown away.
    expect(engine().cancelled).toBe(0);
    expect(client.audio.reduce((sum, chunk) => sum + chunk.length, 0)).toBe(960);
    engine().events.onAgentAudio(Buffer.alloc(960, 1));
    expect(client.audio.reduce((sum, chunk) => sum + chunk.length, 0)).toBe(1920);
    // And the next reply is not refused for it either.
    engine().events.onResponseDone({ cancelled: false });
    engine().events.onResponseStarted();
    engine().events.onAgentAudio(Buffer.alloc(960, 1));
    expect(engine().cancelled).toBe(0);
    expect(client.audio.reduce((sum, chunk) => sum + chunk.length, 0)).toBe(2880);
  });

  it("does not answer a noise the transcriber found no words in when no wake word is in use", async () => {
    const { client, engine } = await open("manual-capable", { wakeWord: false });
    // A cough: the backend starts to answer it, then its transcript comes back finished and empty.
    engine().events.onSpeechStarted();
    engine().events.onResponseStarted();
    engine().events.onAgentText("Bless you!");
    engine().events.onAgentAudio(Buffer.alloc(960, 1));
    engine().events.onRiderTranscript("", true, true);
    expect(engine().cancelled).toBe(1);
    engine().events.onAgentAudio(Buffer.alloc(960, 1));
    engine().events.onResponseDone({ cancelled: true });
    expect(client.audio).toHaveLength(0);
    expect(client.of("transcript")).toHaveLength(0);
    // A reply that begins after the empty transcript is not let through either.
    engine().events.onSpeechStarted();
    engine().events.onRiderTranscript("", true, true);
    engine().events.onResponseStarted();
    engine().events.onAgentAudio(Buffer.alloc(960, 1));
    expect(engine().cancelled).toBe(2);
    expect(client.audio).toHaveLength(0);
    engine().events.onResponseDone({ cancelled: true });

    // A turn whose transcription failed is not a turn of no words: it is answered.
    engine().events.onSpeechStarted();
    engine().events.onResponseStarted();
    engine().events.onAgentAudio(Buffer.alloc(960, 1));
    engine().events.onRiderTranscript("", true);
    expect(engine().cancelled).toBe(2);
    expect(client.audio.reduce((sum, chunk) => sum + chunk.length, 0)).toBe(960);
  });

  it("still drops the answer to a turn with no words when a wake word is in use", async () => {
    const { client, engine } = await open("auto", { wakeWord: true });
    engine().events.onSpeechStarted();
    engine().events.onResponseStarted();
    engine().events.onAgentAudio(Buffer.alloc(960, 1));
    await vi.advanceTimersByTimeAsync(500);
    expect(engine().cancelled).toBe(1);
    expect(client.audio).toHaveLength(0);
  });

  it("sends reply audio in board-sized chunks without splitting a sample", async () => {
    const { client, engine } = await open("manual-capable", { wakeWord: false });
    engine().events.onSpeechStarted();
    engine().events.onRiderTranscript("hello", true);
    engine().events.onResponseStarted();
    engine().events.onAgentAudio(Buffer.alloc(2001, 1));
    engine().events.onAgentAudio(Buffer.alloc(959, 1));
    expect(client.audio.every((chunk) => chunk.length <= 960 && chunk.length % 2 === 0)).toBe(true);
    expect(client.audio.reduce((sum, chunk) => sum + chunk.length, 0)).toBe(2960);
    expect(client.statuses()).toContain("speaking");
    expect(client.of("telemetry")).toHaveLength(1);
  });

  it("counts the wait for an answer from when the turn was over, not from when its words were written down", async () => {
    const { client, engine } = await open("auto", { wakeWord: false });
    const waited = () => client.of("metric").at(-1)?.latencyMs;
    // A speech-to-speech backend: it says the user stopped, answers, and writes their words down last.
    engine().events.onSpeechStarted();
    await vi.advanceTimersByTimeAsync(2_000);
    engine().events.onSpeechEnded!();
    await vi.advanceTimersByTimeAsync(600);
    engine().events.onResponseStarted();
    engine().events.onAgentAudio(Buffer.alloc(1920, 1));
    await vi.advanceTimersByTimeAsync(300);
    expect(client.of("metric")).toHaveLength(0);
    engine().events.onRiderTranscript("what time is it", true);
    // Heard 900 ms after the turn ended, although the words and the first sound came at the same moment.
    expect(waited()).toBe(900);
    expect(client.of("telemetry").at(-1)).toMatchObject({ asrMs: 2_900, totalMs: 2_900 });
    engine().events.onResponseDone({ cancelled: false });

    // A second reply to the same turn (it follows a tool call) tells no wait of its own.
    await vi.advanceTimersByTimeAsync(4_000);
    engine().events.onResponseStarted();
    engine().events.onAgentAudio(Buffer.alloc(1920, 1));
    expect(client.of("metric")).toHaveLength(1);
    engine().events.onResponseDone({ cancelled: false });

    // An engine that does not say when the turn ended: the words are all there is to go by.
    engine().events.onSpeechStarted();
    await vi.advanceTimersByTimeAsync(1_000);
    engine().events.onRiderTranscript("and tomorrow", true);
    await vi.advanceTimersByTimeAsync(450);
    engine().events.onResponseStarted();
    engine().events.onAgentAudio(Buffer.alloc(1920, 1));
    expect(waited()).toBe(450);
    engine().events.onResponseDone({ cancelled: false });

    // Said after the words were final, the end is not news, and an end from the turn before is not carried over.
    engine().events.onSpeechStarted();
    await vi.advanceTimersByTimeAsync(1_000);
    engine().events.onRiderTranscript("thanks", true);
    await vi.advanceTimersByTimeAsync(200);
    engine().events.onSpeechEnded!();
    await vi.advanceTimersByTimeAsync(100);
    engine().events.onResponseStarted();
    engine().events.onAgentAudio(Buffer.alloc(1920, 1));
    expect(waited()).toBe(300);
  });

  it("withholds a reply from a self-answering backend until the wearer's words settle", async () => {
    const { client, engine } = await open("auto");
    expect(engine().config.manualResponse).toBe(false);

    // The upstream starts answering before its transcript of the wearer arrives.
    engine().events.onSpeechStarted();
    engine().events.onResponseStarted();
    engine().events.onAgentText("好的");
    engine().events.onAgentAudio(Buffer.alloc(1920, 1));
    expect(client.audio).toHaveLength(0);
    engine().events.onRiderTranscript("我们晚上去哪吃饭", true);
    engine().events.onAgentAudio(Buffer.alloc(1920, 1));
    engine().events.onResponseDone({ cancelled: false });
    expect(client.audio).toHaveLength(0);
    expect(engine().cancelled).toBe(1);
    expect(client.of("transcript").filter((event) => event.speaker === "agent")).toHaveLength(0);

    engine().events.onSpeechStarted();
    engine().events.onResponseStarted();
    engine().events.onAgentText("现在三点。");
    engine().events.onAgentAudio(Buffer.alloc(1920, 1));
    expect(client.audio).toHaveLength(0);
    engine().events.onRiderTranscript("Max 现在几点", true);
    expect(client.audio.reduce((sum, chunk) => sum + chunk.length, 0)).toBe(1920);
    engine().events.onResponseDone({ cancelled: false });
    expect(client.of("transcript").at(-1)).toMatchObject({ speaker: "agent", text: "现在三点。", final: true });
  });

  it("decides on what it has when the transcript never settles", async () => {
    const { client, engine } = await open("auto");
    engine().events.onSpeechStarted();
    engine().events.onRiderTranscript("Max 帮我", false);
    engine().events.onResponseStarted();
    engine().events.onAgentAudio(Buffer.alloc(960, 1));
    expect(client.audio).toHaveLength(0);
    vi.advanceTimersByTime(500);
    expect(client.audio).toHaveLength(1);
  });

  it("stops talking when the wearer barges in", async () => {
    const { client, engine } = await open("manual-capable", { wakeWord: false });
    engine().events.onSpeechStarted();
    engine().events.onRiderTranscript("讲个故事", true);
    engine().events.onResponseStarted();
    engine().events.onAgentAudio(Buffer.alloc(960, 1));
    engine().events.onSpeechStarted();
    expect(engine().cancelled).toBe(1);
    expect(client.statuses().at(-1)).toBe("hearing");
    engine().events.onAgentAudio(Buffer.alloc(960, 1));
    expect(client.audio).toHaveLength(1);
  });

  it("marks a hearing status of a reply it cut itself with cause relay, and the wearer's voice without it", async () => {
    const engine = Object.assign(new FakeEngine("manual-capable"), { sendText: vi.fn() });
    const { client, provider } = await open("manual-capable", { wakeWord: false, engine });
    engine.events.onSpeechStarted();
    engine.events.onRiderTranscript("讲个故事", true);
    engine.events.onResponseStarted();
    engine.events.onAgentAudio(Buffer.alloc(960, 1));
    // A typed turn cuts the reply under way: the relay's doing, not the wearer's voice.
    await provider.textInput!("别讲了");
    const hearing = client.of("status").filter((event) => event.state === "hearing");
    expect(hearing).toHaveLength(2);
    expect(hearing[0]).not.toHaveProperty("cause");
    expect(hearing[1]).toMatchObject({ cause: "relay" });
  });

  it("lets the client speak a reply that arrived as text only", async () => {
    const { client, engine, ttsFallback } = await open("manual-only", { wakeWord: false });
    engine().events.onRiderTranscript("hello", true);
    expect(engine().responded).toBe(1);
    reply(engine(), "Hi there.", 0);
    expect(client.of("transcript").at(-1)).toMatchObject({ text: "Hi there.", final: true, useBrowserSpeech: true });
    expect(ttsFallback).toHaveBeenCalledOnce();
  });

  it("turns off the torch it turned on, however the wearer says so", async () => {
    for (const words of ["Max，能帮我把手电筒关吗?", "Max, turn it off.", "Max 好嘞,那你现在帮我把它关。"]) {
      const { client, provider, engine } = await open("manual-capable");
      engine().events.onSpeechStarted();
      engine().events.onRiderTranscript("Max，打开手电筒", true);
      const on = client.of("device.command")[0]!;
      await provider.deviceResult?.({ type: "device.result", commandId: on.commandId as string, status: "ok" });
      engine().events.onSpeechStarted();
      engine().events.onRiderTranscript(words, true);
      expect(
        client.of("device.command").map((command) => command.args),
        words
      ).toEqual([{ on: true }, { on: false }]);
      await provider.close();
    }
  });

  it("never carries out what only the reply said", async () => {
    const { client, provider, engine } = await open("manual-capable");
    engine().events.onSpeechStarted();
    engine().events.onRiderTranscript("Max，别关手电筒", true);
    engine().events.onResponseStarted();
    engine().events.onAgentText("好的，正在关闭手电筒。");
    expect(client.of("device.command")).toEqual([]);
    expect(client.of("transcript").at(-1)).toMatchObject({ text: "我刚才没有真的执行这个操作，请再说一遍。" });
    await provider.close();
  });

  it("says a claimed action was not done, and never dials on the model's word", async () => {
    const { client, provider, engine } = await open("manual-capable");
    engine().events.onSpeechStarted();
    engine().events.onRiderTranscript("Max，今天风好大", true);
    engine().events.onResponseStarted();
    engine().events.onAgentText("好的，正在帮你拨打电话给妈妈。");
    expect(client.of("device.command")).toEqual([]);
    expect(engine().cancelled).toBe(1);
    expect(client.of("transcript").at(-1)).toMatchObject({
      speaker: "agent",
      text: "我刚才没有真的执行这个操作，请再说一遍。",
      final: true
    });
    await provider.close();
  });

  it("dispatches device actions and corrects the reply when one fails", async () => {
    const { client, provider, engine } = await open("manual-capable");
    engine().events.onSpeechStarted();
    engine().events.onRiderTranscript("Max，打开手电筒", true);
    const command = client.of("device.command")[0]!;
    expect(command).toMatchObject({ action: "torch.set", tier: "low" });

    engine().events.onResponseStarted();
    engine().events.onAgentAudio(Buffer.alloc(960, 1));
    await provider.deviceResult?.({
      type: "device.result",
      commandId: command.commandId as string,
      status: "failed",
      reason: "torch.unavailable"
    });
    expect(engine().cancelled).toBe(1);
    expect(engine().context[0]).toContain("torch.set: failed");
    const correction = client.of("transcript").at(-1)!;
    expect(correction).toMatchObject({ speaker: "agent", final: true, useBrowserSpeech: true });
    expect(String(correction.text)).not.toMatch(/已经打开/);
    // The interrupted reply's remaining audio is not played over the correction.
    engine().events.onAgentAudio(Buffer.alloc(960, 1));
    expect(client.audio).toHaveLength(1);
  });

  it("voices relay lines through the engine on the embedded board", async () => {
    const { client, provider, engine } = await open("manual-capable", { start: { platform: "embedded" } });
    provider.speakNavLine?.("前方 200 米右转");
    expect(engine().said).toEqual(["前方 200 米右转"]);
    expect(client.of("transcript").at(-1)).toMatchObject({ text: "前方 200 米右转", useBrowserSpeech: false });

    // The forced reply is audible even though nobody said the wake word, and
    // is not captioned a second time.
    engine().events.onResponseStarted();
    engine().events.onAgentText("前方 200 米右转");
    engine().events.onAgentAudio(Buffer.alloc(960, 1));
    // An engine that labels no reply: the one taken for the line's is held until it is done, and the
    // words of any speech it may answer instead are given their time after it.
    expect(client.audio).toHaveLength(0);
    engine().events.onResponseDone({ cancelled: false });
    await vi.advanceTimersByTimeAsync(600);
    expect(client.audio).toHaveLength(1);
    expect(client.of("transcript").filter((event) => event.text === "前方 200 米右转")).toHaveLength(1);

    provider.speakNavPrompt?.({ text: "过期提示", expiresAt: Date.now() - 1 } as never);
    expect(engine().said).toHaveLength(1);
  });

  it("does not take a refused tool continuation for an unlabelled engine's relay line", async () => {
    const { client, provider, engine } = await open("auto", {
      start: {
        platform: "embedded",
        tools: [{ name: "place_call", description: "Call someone", parameters: { type: "object" } }]
      } as never
    });
    const events = engine().events;
    events.onSpeechStarted();
    events.onRiderTranscript("音量调大", true);
    events.onResponseStarted();
    provider.speakNavLine?.("前方路口右转");
    // The reply to speech not meant for the assistant is closed; its refused call may still have a continuation.
    events.onToolCall?.({ callId: "c1", name: "place_call", arguments: {} });
    events.onResponseDone({ cancelled: false });

    // An engine that labels no reply cannot tell that continuation from the line's answer. It is not the line's.
    events.onResponseStarted();
    events.onAgentAudio(Buffer.alloc(960, 1));
    events.onResponseDone({ cancelled: false });
    await vi.advanceTimersByTimeAsync(600);
    expect(client.audio).toHaveLength(0);

    // The line remains pending, so its own later reply is still the one heard.
    events.onResponseStarted();
    events.onAgentAudio(Buffer.alloc(960, 2));
    events.onResponseDone({ cancelled: false });
    await vi.advanceTimersByTimeAsync(600);
    expect(client.audio).toHaveLength(1);
  });

  it("hands the assistant's chosen voice id to the engine", async () => {
    setAssistantProfileForTests(assistantProfileFrom({ voice: { id: "v_0123456789" } }));
    const withVoice = await open("auto");
    expect(withVoice.engine().config.voiceId).toBe("v_0123456789");
    setAssistantProfileForTests();
    const without = await open("auto");
    expect(without.engine().config).not.toHaveProperty("voiceId");
  });

  it("surfaces the upstream's own message when the backend cannot connect", async () => {
    const engine = new FakeEngine("auto");
    engine.connectError = new Error("OpenAI Realtime: HTTP 401 — check the API key");
    await expect(open("auto", { engine })).rejects.toThrow(/check the API key/);
    expect(engine.closedCount).toBe(1);
  });

  it("does not carry a line the upstream never said over to the next connection", async () => {
    const { client, provider, engine } = await open("manual-capable", { start: { platform: "embedded" } });
    provider.speakNavLine?.("前方 200 米右转");
    expect(engine().said).toHaveLength(1);
    // The upstream goes before it starts the line.
    engine().events.onClosed("closed (1006)");
    await vi.advanceTimersByTimeAsync(400);
    // Someone else is spoken to, and the new connection answers anyway: that is not the relay's line.
    engine().events.onSpeechStarted();
    engine().events.onRiderTranscript("我们下个路口见", true);
    engine().events.onResponseStarted();
    engine().events.onAgentAudio(Buffer.alloc(960, 1));
    expect(client.audio).toHaveLength(0);
    expect(engine().cancelled).toBe(1);
  });

  it("ends a turn whose words were still settling when the upstream drops", async () => {
    const { client, engine } = await open("auto");
    engine().events.onSpeechStarted();
    engine().events.onRiderTranscript("Max 现在几点", false);
    engine().events.onResponseStarted();
    engine().events.onAgentAudio(Buffer.alloc(960, 1));
    engine().events.onClosed("closed (1006)");
    // The words that did arrive are the turn's last, and the held answer is gone with its connection.
    expect(client.of("transcript").at(-1)).toMatchObject({ speaker: "rider", text: "Max 现在几点", final: true });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(client.audio).toHaveLength(0);
    expect(engine().cancelled).toBe(0);
  });

  it("reconnects in place when the upstream drops, then gives up loudly", async () => {
    const outage = { down: false };
    const { client, engines, engine } = await open("auto", { outage });
    engine().events.onClosed("closed (1006)");
    expect(client.statuses().at(-1)).toBe("connecting");
    await vi.advanceTimersByTimeAsync(400);
    expect(engines).toHaveLength(2);
    expect(client.statuses().at(-1)).toBe("listening");
    // The connection that dropped is closed, so it lets go of what it held besides its upstream
    // (a place on the turn detector's server); the one that took over is not.
    expect(engines.map((made) => made.closedCount)).toEqual([1, 0]);

    // The new connection held, so its loss is the first of a new run of tries.
    await vi.advanceTimersByTimeAsync(2_000);
    // From here on the upstream stays down: three attempts, then the client is told.
    outage.down = true;
    engine().events.onClosed("closed (1006)");
    await vi.advanceTimersByTimeAsync(400 + 800 + 1600);
    expect(engines).toHaveLength(5);
    // Each closed once: the one that dropped when it was replaced, the ones that never connected at once.
    expect(engines.map((made) => made.closedCount)).toEqual([1, 1, 1, 1, 1]);
    expect(client.of("error")).toHaveLength(1);
    expect(client.closed?.code).toBe(1011);
  });

  it("gives up on an upstream that comes up and goes at once, time after time", async () => {
    const { client, engines, engine } = await open("auto");
    // Up, and gone within the moment: a turn detector that is lost as soon as it is there does this.
    engine().events.onClosed("closed (1006)");
    await vi.advanceTimersByTimeAsync(400);
    engine().events.onClosed("closed (1006)");
    await vi.advanceTimersByTimeAsync(800);
    engine().events.onClosed("closed (1006)");
    await vi.advanceTimersByTimeAsync(1_600);
    expect(engines).toHaveLength(4);
    expect(client.closed).toBeUndefined();
    // The fourth loss in a row with no connection that held: no fifth connection is made.
    engine().events.onClosed("closed (1006)");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(engines).toHaveLength(4);
    expect(client.of("error")).toHaveLength(1);
    expect(client.closed?.code).toBe(1011);
  });

  it("says the backend is unusable while it reconnects, whatever status a mute reports", async () => {
    const { client, provider, engine } = await open("auto");
    expect(provider.upstreamUsable!()).toBe(true);
    engine().events.onClosed("closed (1006)");
    expect(provider.upstreamUsable!()).toBe(false);
    await provider.stopAudio();
    // The mute still reports "ready"; Max Cloud's billed clock goes by upstreamUsable.
    expect(client.statuses().at(-1)).toBe("ready");
    expect(provider.upstreamUsable!()).toBe(false);
    await vi.advanceTimersByTimeAsync(400);
    expect(provider.upstreamUsable!()).toBe(true);
    await provider.close();
    expect(provider.upstreamUsable!()).toBe(false);
  });

  it("has no weather for someone whose place nobody knows, now or at the next refresh", async () => {
    const { client, engine } = await open("manual-capable", { context: { placeUnknown: true } });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(client.of("weather")).toEqual([]);
    expect(engine().config.instructions).not.toContain("20°C");
  });

  it("says it has no weather until a location comes, then has the weather there at once", async () => {
    const { client, provider, engine } = await open("manual-capable");
    await vi.advanceTimersByTimeAsync(0);
    expect(client.of("weather")).toEqual([]);
    expect(engine().config.instructions).toContain("没有任何天气数据");

    await provider.updateLocation!(31.23, 121.47);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.of("weather")).toHaveLength(1);
    expect(engine().instructions.at(-1)).toContain("骑手当前位置晴，20°C。");
    expect(engine().instructions.at(-1)).not.toContain("没有任何天气数据");

    // Around the corner is the same weather; another city is not.
    await provider.updateLocation!(31.24, 121.47);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.of("weather")).toHaveLength(1);
    await provider.updateLocation!(39.9, 116.4);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.of("weather")).toHaveLength(2);
  });

  it("calls the weather of the owner's default place just that, also after a refresh", async () => {
    appConfig.defaultWeatherLocation = { lat: 1, lon: 2, source: "configured" };
    try {
      const { client, engine } = await open("manual-capable");
      await vi.advanceTimersByTimeAsync(appConfig.weatherRefreshMs);
      expect(client.of("weather")).toHaveLength(2);
      expect(engine().instructions.at(-1)).toContain("服务默认地点晴");
      expect(engine().instructions.at(-1)).not.toContain("骑手当前位置晴");
    } finally {
      appConfig.defaultWeatherLocation = undefined;
    }
  });

  it("folds weather into the instructions once it arrives", async () => {
    const { client, engine } = await open("manual-capable", { start: { lat: 31.23, lon: 121.47 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(client.of("weather")).toHaveLength(1);
    expect(engine().instructions.at(-1)).toContain("实时骑行情报");
  });
});

describe("live instructions", () => {
  const base = {
    event: START,
    rideContext: { mode: "ride", scenario: "commute" } as const,
    memory: createSessionMemory("ride"),
    weatherRole: "",
    locationRole: "",
    wakeWord: true
  };

  it("keeps Max's stock language rule by default", () => {
    const text = buildLiveInstructions(base);
    expect(text).toContain("你是 Max");
    expect(text).toContain("[语言与交互规则]");
    expect(text).toContain("[真实能力边界]");
    expect(text).toContain("“Max”");
  });

  it("drops the stock language rule for a customised assistant", () => {
    setAssistantProfileForTests(assistantProfileFrom({ name: "Nova", device: "glasses", languages: ["en"] }));
    const text = buildLiveInstructions({ ...base, wakeWord: false });
    expect(text).toContain("You are Nova");
    expect(text).toContain("written in Chinese");
    expect(text).not.toContain("[语言与交互规则]");
    expect(text).not.toContain("[唤醒规则]");
  });
});

describe("speed from the phone", () => {
  // No backend measures speed: the phone's GPS, sent with its position, is the only source.
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network in tests"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reaches the client's ride context and the model's safety rule", async () => {
    const { client, provider, engine } = await open("manual-capable");
    expect(client.of("ride.context").at(-1)).not.toHaveProperty("speedKmh");
    await provider.updateLocation!(31.23, 121.47, 72.4);
    expect(client.of("ride.context").at(-1)).toMatchObject({ speedKmh: 72 });
    expect(engine().instructions.at(-1)).toContain("估计速度：72 km/h");
    expect(engine().instructions.at(-1)).toContain("高速/较快移动");
  });

  it("is unknown again when a position arrives without it", async () => {
    const { client, provider, engine } = await open("manual-capable");
    await provider.updateLocation!(31.23, 121.47, 72);
    await provider.updateLocation!(31.24, 121.48);
    expect(client.of("ride.context").at(-1)).not.toHaveProperty("speedKmh");
    expect(engine().instructions.at(-1)).not.toContain("估计速度");
  });

  it("does not answer again the late words of a question whose answer is already playing", async () => {
    const { client, provider, engine } = await open("auto", { wakeWord: false });
    await provider.updateLocation!(31.23, 121.47);
    // The upstream answers before its transcription of the question has come.
    engine().events.onSpeechStarted();
    engine().events.onRiderTranscript("", true);
    engine().events.onResponseStarted();
    engine().events.onAgentAudio(Buffer.alloc(960, 1));
    engine().events.onRiderTranscript("我在哪", false);
    engine().events.onRiderTranscript("我在哪", true);
    engine().events.onResponseDone({ cancelled: false });
    expect(client.of("transcript").filter((event) => event.speaker === "agent")).toEqual([]);
    expect(client.of("transcript").at(-1)).toMatchObject({ speaker: "rider", text: "我在哪", final: true });
    expect(client.audio).toHaveLength(1);
    expect(client.statuses().at(-1)).toBe("listening");
  });

  it("does not repeat the ride context while the speed holds", async () => {
    const { client, provider } = await open("manual-capable");
    await provider.updateLocation!(31.23, 121.47, 40.2);
    const sent = client.of("ride.context").length;
    await provider.updateLocation!(31.231, 121.471, 39.8);
    expect(client.of("ride.context")).toHaveLength(sent);
  });
});

describe("a spoken turn the wake decision settled before all its words were in", () => {
  /** The gate's timer decides on the first words; the rest of them are still to come. */
  async function decidedEarly(words: string) {
    const opened = await open("auto");
    const events = opened.engine().events;
    events.onSpeechStarted();
    events.onRiderTranscript(words, false);
    events.onResponseStarted();
    events.onAgentAudio(Buffer.alloc(960, 1));
    await vi.advanceTimersByTimeAsync(600);
    return opened;
  }

  it("does not act on the late words of a turn not meant for it once a typed turn has replaced it", async () => {
    const { client, provider, engine } = await decidedEarly("关");
    expect(client.audio).toHaveLength(0);
    engine().events.onResponseDone({ cancelled: true });
    await provider.textInput!("Max 你好");
    // The spoken turn's transcript, final only now, inside the follow-up window the typing opened.
    engine().events.onRiderTranscript("关闭手电筒", true);
    expect(client.of("device.command")).toEqual([]);
    expect(client.of("transcript").filter((event) => event.speaker === "rider" && event.final)).toEqual([
      expect.objectContaining({ text: "关" }),
      expect.objectContaining({ text: "Max 你好" })
    ]);
    await provider.close();
  });

  it("does not act on the late words of a replaced spoken turn after a second typed message either", async () => {
    const { client, provider, engine } = await open("auto", { wakeWord: false });
    const events = engine().events;
    events.onSpeechStarted();
    events.onRiderTranscript("关", false);
    await provider.textInput!("你好");
    await provider.textInput!("今天天气怎么样");
    // The final words of the spoken turn the first typed message replaced.
    events.onRiderTranscript("关闭手电筒", true);
    expect(client.of("device.command")).toEqual([]);
    await provider.close();
  });

  it("acts on a typed turn once, also when the spoken turn it replaced never gets its final words", async () => {
    const { client, provider, engine } = await decidedEarly("Max 打");
    await provider.textInput!("打开手电筒");
    expect(client.of("device.command").map((command) => command.action)).toEqual(["torch.set"]);
    const events = engine().events;
    events.onResponseStarted();
    events.onAgentAudio(Buffer.alloc(960, 1));
    events.onResponseDone({ cancelled: false });
    events.onSpeechStarted();
    expect(client.of("device.command").map((command) => command.action)).toEqual(["torch.set"]);
    await provider.close();
  });

  it("judges the first turn on a new connection by its own words, not the old turn's decision", async () => {
    const { client, provider, engine } = await decidedEarly("Max 讲个");
    expect(client.audio).toHaveLength(1);
    engine().events.onClosed("closed (1001 goAway)");
    // Reconnected, and past the follow-up window.
    await vi.advanceTimersByTimeAsync(20_000);
    const events = engine().events;
    const before = client.audio.length;
    // A reply that comes before its turn's words: the turn opened without them.
    events.onRiderTranscript("", false);
    events.onResponseStarted();
    events.onAgentAudio(Buffer.alloc(960, 1));
    expect(client.audio.length - before).toBe(0);
    await provider.close();
  });

  // Sequences the interleaving generator (support/typed-spoken-interleavings.ts) found, minimised.

  it("completes a turn decided early whose speech ended before a message was typed, and acts on its words once", async () => {
    const { client, provider, engine } = await decidedEarly("Max 打");
    const events = engine().events;
    events.onSpeechEnded!();
    await provider.textInput!("你好");
    events.onRiderTranscript("Max 打开手电筒", true);
    const riders = client.of("transcript").filter((event) => event.speaker === "rider" && event.final);
    expect(riders.map((event) => event.text)).toEqual(["你好", "Max 打开手电筒"]);
    expect(client.of("device.command").map((command) => command.action)).toEqual(["torch.set"]);
    await provider.close();
  });

  it("shows, and does not act on, the words a turn over before a typed one had when the connection went", async () => {
    const { client, provider, engine } = await open("auto");
    const events = engine().events;
    events.onSpeechStarted();
    events.onRiderTranscript("Max 打开", false);
    events.onSpeechEnded!();
    await provider.textInput!("你好");
    events.onRiderTranscript("Max 打开手电筒", false);
    events.onClosed("closed (1006)");
    const riders = client.of("transcript").filter((event) => event.speaker === "rider" && event.final);
    expect(riders.map((event) => event.text)).toEqual(["你好", "Max 打开手电筒"]);
    expect(client.of("device.command")).toEqual([]);
    // No answer to it was heard: nothing is said of it.
    expect(client.of("transcript").filter((event) => event.text === CONNECTION_DROPPED)).toEqual([]);
    await provider.close();
  });

  it("shows, and does not act on, the words a turn decided early had when the connection went", async () => {
    const { client, provider, engine } = await decidedEarly("Max 打开手电筒");
    // Its reply was let through; its final transcript never comes.
    expect(client.audio).toHaveLength(1);
    engine().events.onClosed("closed (1006)");
    const riders = client.of("transcript").filter((event) => event.speaker === "rider" && event.final);
    expect(riders.map((event) => event.text)).toEqual(["Max 打开手电筒"]);
    expect(client.of("device.command")).toEqual([]);
    // The user heard it answered: they are told it was not done, aloud and shown.
    expect(client.of("transcript").filter((event) => event.speaker === "agent")).toEqual([
      expect.objectContaining({ text: CONNECTION_DROPPED, final: true, useBrowserSpeech: true })
    ]);
    await provider.close();
  });

  it("tells the user a command they heard answered was not done when the connection went, in the session's language", async () => {
    const { client, provider, engine } = await open("auto", { start: { language: "en" } });
    const events = engine().events;
    events.onSpeechStarted();
    events.onRiderTranscript("Max 打开", false);
    events.onSpeechEnded!();
    await provider.textInput!("你好");
    events.onResponseStarted({ answers: "typed" });
    events.onResponseDone({ cancelled: false });
    // The answer to the turn before the message, heard; its words not final when the connection goes.
    events.onResponseStarted({ answers: "spoken" });
    events.onAgentAudio(Buffer.alloc(960, 1));
    events.onRiderTranscript("Max 打开手电筒", false);
    events.onResponseDone({ cancelled: false });
    events.onClosed("closed (1006)");
    expect(client.of("device.command")).toEqual([]);
    expect(
      client
        .of("transcript")
        .filter((event) => event.speaker === "agent")
        .at(-1)
    ).toEqual(
      expect.objectContaining({
        text: "The connection dropped, so that wasn't done. Please say it again.",
        useBrowserSpeech: true
      })
    );
    await provider.close();
  });

  it("does not say a command was not done when the user heard no answer to it, or it asked for none", async () => {
    const unheard = await decidedEarly("Max 打开手");
    unheard.engine().events.onResponseDone({ cancelled: true });
    unheard.engine().events.onClosed("closed (1006)");
    const question = await decidedEarly("Max 现在几点");
    question.engine().events.onClosed("closed (1006)");
    const unnamed = await decidedEarly("打开手电筒");
    unnamed.engine().events.onClosed("closed (1006)");
    // The reply heard may answer a turn before it: the user may not have heard this one answered.
    const another = await open("auto");
    const events = another.engine().events;
    events.onSpeechStarted();
    events.onRiderTranscript("Max 打开手电筒", false);
    events.onResponseStarted({ answers: "earlier" });
    events.onAgentAudio(Buffer.alloc(960, 1));
    await vi.advanceTimersByTimeAsync(600);
    expect(another.client.audio).toHaveLength(1);
    events.onClosed("closed (1006)");
    // Or only a typed message's answer was heard after it.
    const typed = await open("auto");
    const typedEvents = typed.engine().events;
    typedEvents.onSpeechStarted();
    typedEvents.onRiderTranscript("Max 打开手电筒", false);
    typedEvents.onSpeechEnded!();
    typedEvents.onResponseStarted();
    await vi.advanceTimersByTimeAsync(600);
    typedEvents.onResponseDone({ cancelled: false });
    await typed.provider.textInput!("你好");
    typedEvents.onResponseStarted({ answers: "typed" });
    typedEvents.onAgentAudio(Buffer.alloc(960, 1));
    expect(typed.client.audio).toHaveLength(1);
    typedEvents.onClosed("closed (1006)");
    for (const { client, provider } of [unheard, question, unnamed, another, typed]) {
      expect(client.of("transcript").filter((event) => event.text === CONNECTION_DROPPED)).toEqual([]);
      await provider.close();
    }
  });

  it("has the embedded board hear that a command was not done once the connection is back", async () => {
    const { client, provider, engine } = await open("auto", { start: { platform: "embedded" } });
    const events = engine().events;
    events.onSpeechStarted();
    events.onRiderTranscript("Max 打开手电筒", false);
    events.onResponseStarted();
    events.onAgentAudio(Buffer.alloc(960, 1));
    await vi.advanceTimersByTimeAsync(600);
    expect(client.audio).toHaveLength(1);
    events.onClosed("closed (1006)");
    expect(client.of("transcript").filter((event) => event.text === CONNECTION_DROPPED)).toEqual([
      expect.objectContaining({ useBrowserSpeech: false })
    ]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(engine().said).toEqual([CONNECTION_DROPPED]);
    await provider.close();
  });

  it("has the embedded board hear the relay's lines of a gap once the connection is back, however many tries it takes", async () => {
    const outage = { down: false };
    const { client, provider, engine, engines } = await open("auto", { start: { platform: "embedded" }, outage });
    const events = engine().events;
    events.onSpeechStarted();
    events.onRiderTranscript("Max 打开手电筒", false);
    events.onResponseStarted();
    events.onAgentAudio(Buffer.alloc(960, 1));
    await vi.advanceTimersByTimeAsync(600);
    outage.down = true;
    events.onClosed("closed (1006)");
    // Said while the connection is away: one to be said, and a prompt out of date before it is back.
    provider.speakNavLine!("已重新规划路线。");
    provider.speakNavPrompt!({ text: "前方路口右转。", interrupt: false, expiresAt: Date.now() + 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    outage.down = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(engines.flatMap((each) => each.said)).toEqual([CONNECTION_DROPPED, "已重新规划路线。"]);
    expect(client.closed).toBeUndefined();
    // A later outage and recovery does not say the lines already heard again.
    outage.down = true;
    engine().events.onClosed("closed (1006)");
    await vi.advanceTimersByTimeAsync(100);
    outage.down = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(engines.flatMap((each) => each.said)).toEqual([CONNECTION_DROPPED, "已重新规划路线。"]);
    await provider.close();
  });

  it("answers a held tool call when the connection goes, and says nothing if the session is already closed", async () => {
    const sendToolResult = vi.fn();
    const engine = Object.assign(new FakeEngine("auto"), { sendToolResult });
    const {
      client,
      provider,
      engine: current
    } = await open("auto", {
      engine,
      start: { tools: [{ name: "place_call", description: "Call someone", parameters: { type: "object" } }] } as never
    });
    let events = current().events;
    events.onSpeechStarted();
    events.onRiderTranscript("Max 给我妈打电话", false);
    events.onResponseStarted({ answers: "earlier", earlier: 0, untilDone: true });
    events.onToolCall!({ callId: "c1", name: "place_call", arguments: {} });
    events.onClosed("closed (1006)");
    expect(sendToolResult).toHaveBeenCalledWith("c1", JSON.stringify({ error: "cancelled" }));

    // A late upstream close after the rider has closed the session cannot announce an undone command.
    events = current().events;
    events.onSpeechStarted();
    events.onRiderTranscript("Max 打开手电筒", false);
    events.onResponseStarted();
    events.onAgentAudio(Buffer.alloc(960, 1));
    await vi.advanceTimersByTimeAsync(600);
    await provider.close();
    const before = client.of("transcript").length;
    events.onClosed("closed (1006)");
    expect(client.of("transcript").length).toBe(before);
  });

  it("does not send a dropped-connection caption to a client that is already gone", async () => {
    const { client, provider, engine } = await open("auto");
    const events = engine().events;
    events.onSpeechStarted();
    events.onRiderTranscript("Max 打开手电筒", false);
    events.onResponseStarted();
    events.onAgentAudio(Buffer.alloc(960, 1));
    await vi.advanceTimersByTimeAsync(600);
    client.readyState = 3;
    const before = client.json.length;
    events.onClosed("closed (1006)");
    expect(client.json.length).toBe(before);
    await provider.close();
  });

  it("shows the embedded board the line it could not hear when the connection never comes back", async () => {
    const outage = { down: false };
    const { client, provider, engine, engines } = await open("auto", { start: { platform: "embedded" }, outage });
    const events = engine().events;
    events.onSpeechStarted();
    events.onRiderTranscript("Max 打开手电筒", false);
    events.onResponseStarted();
    events.onAgentAudio(Buffer.alloc(960, 1));
    await vi.advanceTimersByTimeAsync(600);
    outage.down = true;
    events.onClosed("closed (1006)");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(engines.flatMap((each) => each.said)).toEqual([]);
    expect(client.of("transcript").filter((event) => event.text === CONNECTION_DROPPED)).toHaveLength(1);
    expect(client.closed?.code).toBe(1011);
    await provider.close();
  });

  it("captions the embedded board's lines in the session's language", async () => {
    const { client, provider, engine } = await open("auto", { start: { platform: "embedded", language: "en" } });
    const events = engine().events;
    events.onSpeechStarted();
    events.onRiderTranscript("Max turn on the torch", false);
    events.onResponseStarted();
    events.onAgentAudio(Buffer.alloc(960, 1));
    await vi.advanceTimersByTimeAsync(600);
    events.onClosed("closed (1006)");
    await vi.advanceTimersByTimeAsync(5_000);
    const english = "The connection dropped, so that wasn't done. Please say it again.";
    expect(client.of("transcript").filter((event) => event.speaker === "agent")).toEqual([
      expect.objectContaining({ text: english, useBrowserSpeech: false })
    ]);
    expect(engine().said).toEqual([english]);
    await provider.close();
  });

  it("counts the follow-up window from when a turn was spoken, not from when the next turn settled it", async () => {
    const { client, provider, engine } = await open("auto");
    const events = engine().events;
    events.onSpeechStarted();
    events.onRiderTranscript("Max", false);
    events.onSpeechEnded!();
    // Its final transcript never comes; a minute on, the next turn settles it.
    await vi.advanceTimersByTimeAsync(62_000);
    events.onSpeechStarted();
    events.onRiderTranscript("开始录像", true);
    expect(client.of("device.command")).toEqual([]);
    await provider.close();
  });

  it("hears a turn's end when the turn opened with its words, after the last one was decided without any", async () => {
    const { client, provider, engine } = await open("auto");
    const events = engine().events;
    await provider.textInput!("讲个笑话");
    events.onSpeechStarted();
    // A reply begins and ends before any of the turn's words: decided with none.
    events.onResponseStarted();
    events.onResponseDone({ cancelled: false });
    events.onRiderTranscript("Max ", false);
    events.onSpeechEnded!();
    await provider.textInput!("说慢一点");
    events.onRiderTranscript("Max 关闭手电筒", true);
    const riders = client.of("transcript").filter((event) => event.speaker === "rider" && event.final);
    expect(riders.map((event) => event.text)).toContain("Max 关闭手电筒");
    expect(client.of("device.command").map((command) => command.action)).toEqual(["torch.set"]);
    await provider.close();
  });

  it("judges the answer to the spoken turn before a message by that turn, not by one decided after its answer began", async () => {
    const { client, provider, engine } = await open("auto");
    const events = engine().events;
    events.onSpeechStarted();
    events.onRiderTranscript("导航去外滩", false);
    events.onSpeechEnded!();
    await provider.textInput!("你是谁");
    events.onRiderTranscript("导航去外滩", true);
    events.onResponseStarted({ answers: "typed" });
    events.onAgentAudio(Buffer.alloc(960, 1));
    events.onResponseDone({ cancelled: false });
    // Someone speaks to the assistant now: their turn is decided before the owed answer comes.
    events.onSpeechStarted();
    events.onRiderTranscript("Max 打开手电筒", true);
    events.onSpeechEnded!();
    const before = client.audio.length;
    // The answer to the turn before the message, which was not meant for the assistant.
    events.onResponseStarted({ answers: "spoken" });
    events.onAgentAudio(Buffer.alloc(960, 2));
    events.onResponseDone({ cancelled: false });
    expect(client.audio.length - before).toBe(0);
    await provider.close();
  });

  it("acts once when an upstream repeats the final transcript of an already settled turn", async () => {
    const { client, provider, engine } = await open("auto");
    const events = engine().events;
    events.onSpeechStarted();
    events.onRiderTranscript("Max 打开手电筒", true);
    events.onRiderTranscript("Max 打开手电筒", true);
    expect(client.of("device.command").map((command) => command.action)).toEqual(["torch.set"]);
    await provider.close();
  });

  it("leaves a turn to the rest of its words when a reply held for it ends empty, whatever words are in", async () => {
    const { client, provider, engine } = await open("auto");
    const events = engine().events;
    events.onSpeechStarted();
    events.onRiderTranscript("嘿", false);
    events.onSpeechEnded!();
    events.onResponseStarted();
    events.onResponseDone({ cancelled: false });
    // The rest of its words hold the name.
    events.onRiderTranscript("嘿 Max 打开手电筒", true);
    expect(client.of("device.command").map((command) => command.action)).toEqual(["torch.set"]);
    await provider.close();
  });

  it("keeps the answer to a spoken turn not meant for it silent when it comes after the typed turn's", async () => {
    const { client, provider, engine } = await open("auto");
    const events = engine().events;
    events.onSpeechStarted();
    events.onRiderTranscript("导航去外滩", false);
    events.onSpeechEnded!();
    await provider.textInput!("你是谁");
    events.onRiderTranscript("导航去外滩", true);
    events.onResponseStarted({ answers: "typed" });
    events.onAgentAudio(Buffer.alloc(960, 1));
    events.onResponseDone({ cancelled: false });
    expect(client.audio).toHaveLength(1);
    events.onResponseStarted({ answers: "spoken" });
    events.onAgentAudio(Buffer.alloc(960, 2));
    events.onResponseDone({ cancelled: false });
    expect(client.audio).toHaveLength(1);
    expect(client.of("device.command")).toEqual([]);
    await provider.close();
  });
  it("does not act on the late words of a turn a typed one replaced once the typed turn's answer has begun", async () => {
    const { client, provider, engine } = await open("auto");
    const events = engine().events;
    events.onSpeechStarted();
    await provider.textInput!("讲个笑话");
    events.onSpeechEnded!();
    // The answer to the message begins; the replaced turn's words come only now. The engine says when
    // speech begins, and none has: they are still that turn's.
    events.onResponseStarted();
    events.onRiderTranscript("Max 导航去外滩", true);
    expect(client.of("device.command")).toEqual([]);
    await provider.close();
  });

  it("completes a turn over before a typed one with the words that come after a reply opened a turn without any", async () => {
    const { client, provider, engine } = await open("auto");
    const events = engine().events;
    events.onSpeechStarted();
    events.onSpeechEnded!();
    await provider.textInput!("你是谁");
    // A reply begins before the turn's words, and the engine opens a turn for them; no speech began since.
    events.onResponseStarted();
    events.onRiderTranscript("", false);
    events.onRiderTranscript("打开手电筒", true);
    // They are the turn over before the message, judged by the window before it: none was open.
    expect(client.of("device.command")).toEqual([]);
    await provider.close();
  });

  it("lets the answer to a named turn through after the upstream took back calls the relay had refused", async () => {
    for (const takenBack of [true, false]) {
      const { client, provider, engine } = await open("auto");
      const events = engine().events;
      events.onSpeechStarted();
      events.onRiderTranscript("打开手电筒", true);
      events.onSpeechEnded!();
      // Its reply is kept from the user, and its call refused at once.
      events.onResponseStarted();
      events.onToolCall!({ callId: "c1", name: "no_such_tool", arguments: "{}" });
      events.onSpeechStarted();
      if (takenBack) events.onToolCallsCancelled!(["c1"]);
      events.onResponseDone({ cancelled: true });
      events.onRiderTranscript("Max 关闭手电筒", true);
      events.onSpeechEnded!();
      const before = client.audio.length;
      events.onResponseStarted();
      events.onAgentAudio(Buffer.alloc(960, 1));
      events.onResponseDone({ cancelled: false });
      expect(client.audio.length - before, `taken back: ${takenBack}`).toBe(takenBack ? 1 : 0);
      await provider.close();
    }
  });

  it("judges a reply held until it is done by every turn it may answer", async () => {
    const run = async (info: { answers: "spoken" | "earlier"; earlier?: number }, second: string) => {
      const { client, provider, engine } = await open("auto");
      const events = engine().events;
      await provider.textInput!("讲个长故事");
      events.onResponseStarted({ answers: "typed" });
      events.onAgentAudio(Buffer.alloc(960, 1));
      // A long answer: past the window the message opened, someone else is spoken to.
      await vi.advanceTimersByTimeAsync(13_000);
      events.onSpeechStarted();
      events.onRiderTranscript("打开手电筒", true);
      events.onSpeechEnded!();
      events.onResponseDone({ cancelled: false });
      events.onSpeechStarted();
      events.onRiderTranscript(second, true);
      events.onSpeechEnded!();
      const before = client.audio.length;
      events.onResponseStarted({ ...info, untilDone: true });
      events.onAgentAudio(Buffer.alloc(960, 1));
      expect(client.audio.length - before).toBe(0);
      events.onResponseDone({ cancelled: false });
      // Words of speech it may answer are given their time after it.
      await vi.advanceTimersByTimeAsync(600);
      const heard = client.audio.length - before;
      await provider.close();
      return heard;
    };
    // An answer to the latest turn, named: it may answer that, or speech begun since (there was none).
    expect(await run({ answers: "earlier", earlier: 0 }, "Max 打开手电筒")).toBe(1);
    // One owed from before the message may answer any turn since it, one of which was not meant for it.
    expect(await run({ answers: "spoken" }, "Max 打开手电筒")).toBe(0);
  });

  it("lets all of a reply held until it is done through at once, however long, to a client that takes it", async () => {
    const { client, provider, engine } = await open("auto");
    // A client whose socket buffers what it is sent.
    const send = client.send.bind(client);
    client.send = (data: string | Buffer) => {
      if (typeof data !== "string") client.bufferedAmount += data.length;
      send(data);
    };
    const events = engine().events;
    events.onSpeechStarted();
    events.onRiderTranscript("Max 讲个故事", true);
    events.onSpeechEnded!();
    events.onResponseStarted({ answers: "earlier", earlier: 0, untilDone: true });
    // 30 seconds of audio, made faster than it plays.
    for (let second = 0; second < 30; second += 1) events.onAgentAudio(Buffer.alloc(48_000, 1));
    expect(client.audio).toEqual([]);
    events.onResponseDone({ cancelled: false });
    await vi.advanceTimersByTimeAsync(600);
    expect(client.audio.reduce((sum, chunk) => sum + chunk.length, 0)).toBe(30 * 48_000);
    expect(client.statuses()).not.toContain("degraded");
    await provider.close();
  });

  it("hears the next reply after a reply held until it is done was let through at once to a slow client", async () => {
    const { client, provider, engine } = await open("auto");
    // A client on a slow link: what it is sent stays in its socket's buffer, which drains in real time.
    const send = client.send.bind(client);
    client.send = (data: string | Buffer) => {
      if (typeof data !== "string") client.bufferedAmount += data.length;
      send(data);
    };
    const bytes = (tag: number) =>
      client.audio.filter((chunk) => chunk[0] === tag).reduce((sum, chunk) => sum + chunk.length, 0);
    const events = engine().events;
    events.onSpeechStarted();
    events.onRiderTranscript("Max 打开手电筒", true);
    events.onSpeechEnded!();
    events.onResponseStarted({ answers: "earlier", earlier: 0, untilDone: true });
    for (let second = 0; second < 15; second += 1) events.onAgentAudio(Buffer.alloc(48_000, 1));
    events.onResponseDone({ cancelled: false });
    await vi.advanceTimersByTimeAsync(600);
    expect(bytes(1)).toBe(15 * 48_000);
    client.bufferedAmount -= 48_000;
    // The next reply (a tool's answer) is the rider's to hear, on top of what the relay sent at once.
    events.onResponseStarted({ answers: "asked" });
    events.onAgentAudio(Buffer.alloc(9_600, 2));
    events.onResponseDone({ cancelled: false });
    expect(bytes(2)).toBe(9_600);
    expect(client.statuses()).not.toContain("degraded");
    // A client that does not take what comes after it is still let go of.
    for (let chunk = 0; chunk < 60; chunk += 1) events.onAgentAudio(Buffer.alloc(9_600, 3));
    events.onResponseStarted({ answers: "asked" });
    for (let chunk = 0; chunk < 60; chunk += 1) events.onAgentAudio(Buffer.alloc(9_600, 3));
    events.onResponseDone({ cancelled: false });
    expect(client.statuses()).toContain("degraded");
    // Once it has taken the burst down below the limit, the limit counts from there.
    client.bufferedAmount = 0;
    events.onResponseStarted({ answers: "asked" });
    for (let chunk = 0; chunk < 60; chunk += 1) events.onAgentAudio(Buffer.alloc(9_600, 4));
    events.onResponseDone({ cancelled: false });
    expect(bytes(4)).toBeLessThan(60 * 9_600);
    await provider.close();
  });

  it("gives up a reply held until it is done that is too long to hold, and refuses its calls", async () => {
    const { client, provider, engine } = await open("auto");
    const said: string[] = [];
    Object.assign(engine(), {
      sendToolResult: (callId: string, output: string) => said.push(`${callId}:${output}`)
    });
    const events = engine().events;
    events.onSpeechStarted();
    events.onRiderTranscript("Max 讲个很长的故事然后打电话", true);
    events.onSpeechEnded!();
    events.onResponseStarted({ answers: "earlier", earlier: 0, untilDone: true });
    events.onToolCall!({ callId: "c0", name: "place_call", arguments: "{}" });
    for (let second = 0; second < 100; second += 1) events.onAgentAudio(Buffer.alloc(48_000, 1));
    events.onAgentText("……很长的故事。我现在帮你打电话。");
    events.onToolCall!({ callId: "c1", name: "place_call", arguments: "{}" });
    events.onResponseDone({ cancelled: false });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(client.audio).toEqual([]);
    expect(client.of("tool.call")).toEqual([]);
    expect(client.of("device.command")).toEqual([]);
    expect(client.of("transcript").filter((event) => event.speaker === "agent")).toEqual([]);
    expect(said).toEqual(['c0:{"error":"cancelled"}', 'c1:{"error":"cancelled"}']);
    // The next turn's answer is heard (past what the upstream makes of the refusals).
    await vi.advanceTimersByTimeAsync(5_000);
    events.onSpeechStarted();
    events.onRiderTranscript("Max 现在几点", true);
    events.onSpeechEnded!();
    events.onResponseStarted();
    events.onAgentAudio(Buffer.alloc(960, 2));
    events.onResponseDone({ cancelled: false });
    expect(client.audio).toHaveLength(1);
    await provider.close();
  });

  it("lets a reply held until it is done through when the connection goes while it waits for words", async () => {
    const { client, provider, engine } = await open("auto");
    const events = engine().events;
    events.onSpeechStarted();
    events.onRiderTranscript("Max 讲个故事", true);
    events.onSpeechEnded!();
    events.onResponseStarted({ answers: "earlier", earlier: 0, untilDone: true });
    events.onAgentAudio(Buffer.alloc(960, 1));
    events.onResponseDone({ cancelled: false });
    // No words can come of it now.
    events.onClosed("closed (1006)");
    expect(client.audio).toHaveLength(1);
    await provider.close();
  });

  it("does not let a reply held until it is done through while words that came after it are of a turn not decided", async () => {
    for (const late of [undefined, "他说打开手电筒", "Max 打开手电筒"]) {
      const { client, provider, engine } = await open("auto");
      const events = engine().events;
      events.onSpeechStarted();
      events.onRiderTranscript("Max 讲个故事", true);
      events.onSpeechEnded!();
      events.onResponseStarted({ answers: "earlier", earlier: 0, untilDone: true });
      events.onAgentAudio(Buffer.alloc(960, 1));
      events.onResponseDone({ cancelled: false });
      // The words of speech it may answer, which the upstream wrote down after it was over.
      if (late) {
        events.onSpeechStarted({ byWords: true });
        events.onRiderTranscript(late, false);
      }
      await vi.advanceTimersByTimeAsync(600);
      expect(client.audio, `late words: ${late}`).toHaveLength(late ? 0 : 1);
      await provider.close();
    }
  });

  it("lets the answer to a named turn through after the upstream took back the calls of a reply it kept from the user", async () => {
    for (const takenBack of [true, false]) {
      const { client, provider, engine } = await open("auto");
      const events = engine().events;
      events.onSpeechStarted();
      events.onRiderTranscript("打开", false);
      events.onSpeechEnded!();
      events.onResponseStarted();
      events.onToolCall!({ callId: "c1", name: "no_such_tool", arguments: "{}" });
      // Someone speaks over the reply, naming the assistant; the upstream stops it, and may take its calls back.
      if (takenBack) events.onToolCallsCancelled!(["c1"]);
      events.onResponseDone({ cancelled: true });
      events.onSpeechStarted();
      events.onRiderTranscript("Max 关闭手电筒", true);
      events.onSpeechEnded!();
      const before = client.audio.length;
      events.onResponseStarted();
      events.onAgentAudio(Buffer.alloc(960, 1));
      events.onResponseDone({ cancelled: false });
      // Taken back, the calls make nothing of their refusal: the reply answers the named turn. Not taken
      // back, it could be what the model makes of the refusal.
      expect(client.audio.length - before, `taken back: ${takenBack}`).toBe(takenBack ? 1 : 0);
      await provider.close();
    }
  });

  it("decides a turn on its words when its reply ended, empty, before any of them came", async () => {
    const { client, provider, engine } = await open("auto");
    const events = engine().events;
    events.onSpeechStarted();
    events.onSpeechEnded!();
    events.onResponseStarted();
    await vi.advanceTimersByTimeAsync(200);
    events.onResponseDone({ cancelled: false });
    events.onRiderTranscript("Max 打开手电筒", true);
    expect(client.of("device.command").map((command) => command.action)).toEqual(["torch.set"]);
    // And a follow-up without the name, inside the window it opened, is meant for the assistant.
    events.onSpeechStarted();
    events.onRiderTranscript("音量调大", true);
    events.onSpeechEnded!();
    expect(client.of("device.command").map((command) => command.action)).toEqual(["torch.set", "volume.set"]);
    await provider.close();
  });

  it("keeps silent a reply after a turn not meant for it that came while a tool's answer was due", async () => {
    const tooled = Object.assign(new FakeEngine("auto"), { answersToolsInNewReply: true });
    const { client, provider, engine } = await open("auto", { engine: tooled });
    const events = engine().events;
    await provider.textInput!("查一下");
    events.onResponseStarted();
    events.onToolCall!({ callId: "c1", name: "no_such_tool", arguments: "{}" });
    await vi.advanceTimersByTimeAsync(0);
    // Past the window the message opened, someone else is spoken to over the reply, which the upstream stops.
    await vi.advanceTimersByTimeAsync(12_500);
    events.onSpeechStarted();
    events.onResponseDone({ cancelled: true });
    events.onRiderTranscript("打开手电筒", true);
    events.onSpeechEnded!();
    const before = client.audio.length;
    // The reply that comes now may answer the tool's result, or what was said to someone else.
    events.onResponseStarted();
    events.onAgentAudio(Buffer.alloc(960, 1));
    events.onResponseDone({ cancelled: false });
    expect(client.audio.length - before).toBe(0);
    expect(client.of("device.command")).toEqual([]);
    await provider.close();
  });
});

/** Gemini Live's socket, scripted. Also stands in for an OpenAI-dialect one. */
class GeminiSocket {
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  private handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
  on(event: string, handler: (...args: unknown[]) => void) {
    (this.handlers[event] ??= []).push(handler);
    return this;
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close() {
    this.readyState = 3;
  }
  emit(event: string, ...args: unknown[]) {
    for (const handler of this.handlers[event] ?? []) handler(...args);
  }
  receive(payload: unknown) {
    this.emit("message", Buffer.from(JSON.stringify(payload)), false);
  }
}

describe("Gemini Live with a wake word, which answers before it has written down what it answers", () => {
  const savedKey = process.env.GEMINI_API_KEY;
  afterEach(() => {
    if (savedKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedKey;
  });

  const AUDIO = Buffer.alloc(960, 3).toString("base64");

  async function gemini(wakeWord = true) {
    process.env.GEMINI_API_KEY = "gem-test";
    const socket = new GeminiSocket();
    const client = new FakeClient();
    const provider = createLiveProvider(
      client as never,
      {
        id: "gemini",
        label: "Gemini",
        capabilities: LIVE_CAPABILITIES,
        createEngine: (engineLog) => createGeminiLiveEngine(engineLog, () => socket as never)
      },
      createLogger("test"),
      { serverEvent: vi.fn(), serverAudio: vi.fn(), ttsFallback: vi.fn() },
      {
        wakeWord,
        wakeDecisionMs: 500,
        fetchWeather: async () => Promise.reject(new Error("offline"))
      }
    );
    const started = provider.start(START);
    await vi.advanceTimersByTimeAsync(0);
    socket.emit("open");
    socket.receive({ setupComplete: {} });
    await started;
    await provider.startAudio();
    const say = () => socket.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: AUDIO } }] } } });
    const heard = (text: string) => socket.receive({ serverContent: { inputTranscription: { text } } });
    const done = () => socket.receive({ serverContent: { turnComplete: true } });
    const call = (id: string, name: string) =>
      socket.receive({ toolCall: { functionCalls: [{ id, name, args: {} }] } });
    const heardBytes = () => client.audio.reduce((sum, chunk) => sum + chunk.length, 0);
    return { client, provider, socket, say, heard, done, call, heardBytes };
  }

  it("holds an early reply to a turn not meant for it after a turn whose reply used a tool", async () => {
    const { provider, say, heard, done, call, heardBytes } = await gemini();
    heard("Max，现在几点");
    call("c1", "lookup");
    await vi.advanceTimersByTimeAsync(0);
    say();
    done();
    const before = heardBytes();
    expect(before).toBe(960);
    // Past the follow-up window: the next turn needs the name.
    await vi.advanceTimersByTimeAsync(13_000);
    say();
    await vi.advanceTimersByTimeAsync(600);
    heard("我们走吧");
    done();
    expect(heardBytes() - before).toBe(0);
    await provider.close();
  });

  it("answers and acts on a turn spoken after a typed one, before Gemini answered the typed one", async () => {
    const { client, provider, say, heard, done, call, heardBytes } = await gemini();
    await provider.textInput!("你好");
    // Nothing was being spoken when the message was typed: these words are a turn of their own.
    heard("Max 打开手电筒");
    // Gemini answers the typed turn, then the spoken one, audio first.
    say();
    done();
    await vi.advanceTimersByTimeAsync(0);
    const before = heardBytes();
    say();
    say();
    call("c1", "set_torch");
    done();
    await vi.advanceTimersByTimeAsync(1_000);
    const riders = client.of("transcript").filter((event) => event.speaker === "rider" && event.final);
    expect(riders.map((event) => event.text)).toEqual(["你好", "Max 打开手电筒"]);
    expect(heardBytes() - before).toBe(1920);
    expect(client.of("device.command").map((command) => command.action)).toEqual(["torch.set"]);
    await provider.close();
  });

  it("hears words that talk over the reply to a typed turn when nothing was being spoken as it was typed", async () => {
    const { client, provider, socket, say, heard } = await gemini();
    await provider.textInput!("讲个笑话");
    say();
    heard("Max 停");
    socket.receive({ serverContent: { interrupted: true } });
    heard("一下");
    await vi.advanceTimersByTimeAsync(1_000);
    const riders = client.of("transcript").filter((event) => event.speaker === "rider");
    expect(riders.some((event) => String(event.text).startsWith("Max 停"))).toBe(true);
    await provider.close();
  });

  it("does not act on words of a spoken turn that Gemini transcribes after a typed turn replaced it", async () => {
    const { client, provider, say, heard, done } = await gemini();
    heard("关");
    await provider.textInput!("Max 你好");
    say();
    // The replaced turn's words, inside the follow-up window the typing opened.
    heard("关闭手电筒");
    done();
    expect(client.of("device.command")).toEqual([]);
    await provider.close();
  });

  it("answers an addressed turn after a held tool call of an unaddressed one was refused", async () => {
    const { provider, say, heard, done, call, heardBytes } = await gemini();
    say();
    call("c1", "lookup");
    heard("我们走吧");
    await vi.advanceTimersByTimeAsync(600);
    say();
    done();
    await vi.advanceTimersByTimeAsync(13_000);
    say();
    heard("Max，现在几点");
    say();
    done();
    expect(heardBytes()).toBeGreaterThan(0);
    await provider.close();
  });

  it("lets the reply through, all of it, once the late words name the assistant, and acts on them once", async () => {
    const { client, provider, say, heard, done, heardBytes } = await gemini();
    say();
    expect(heardBytes()).toBe(0);
    heard("Max，打开手电筒");
    say();
    done();
    expect(heardBytes()).toBe(1920);
    expect(client.of("device.command").map((command) => command.action)).toEqual(["torch.set"]);
    await provider.close();
  });

  it("says nothing and does nothing when the late words are not for it", async () => {
    const { client, provider, say, heard, done, heardBytes } = await gemini();
    say();
    heard("打开手电筒");
    say();
    done();
    expect(heardBytes()).toBe(0);
    expect(client.of("device.command")).toEqual([]);
    expect(client.statuses().at(-1)).toBe("listening");
    await provider.close();
  });

  it("decides on the words heard when the wait runs out, and acts on the whole turn once its words are in", async () => {
    const { client, provider, say, heard, done, heardBytes } = await gemini();
    say();
    heard("Max，打开");
    await vi.advanceTimersByTimeAsync(500);
    expect(heardBytes()).toBe(960);
    say();
    heard("手电筒");
    done();
    expect(heardBytes()).toBe(1920);
    expect(client.of("device.command").map((command) => command.action)).toEqual(["torch.set"]);
    expect(client.of("transcript").filter((event) => event.speaker === "rider" && event.final)).toEqual([
      expect.objectContaining({ text: "Max，打开手电筒" })
    ]);
    await provider.close();
  });

  it("stays silent when no words have come by the time the wait runs out, and keeps to that", async () => {
    const { client, provider, say, heard, done, heardBytes } = await gemini();
    say();
    await vi.advanceTimersByTimeAsync(500);
    expect(heardBytes()).toBe(0);
    expect(client.statuses().at(-1)).toBe("listening");
    // Words that come after the decision do not reverse it, nor act on a turn that was not answered.
    heard("Max，打开手电筒");
    say();
    done();
    expect(heardBytes()).toBe(0);
    expect(client.of("device.command")).toEqual([]);
    expect(client.statuses().at(-1)).toBe("listening");
    await provider.close();
  });

  // Sequences the interleaving generator (support/typed-spoken-interleavings.ts) found, minimised.

  it("takes words that come while it answers a typed message, typed over a reply of no words, for a turn", async () => {
    const { client, provider, say, heard, done } = await gemini();
    // A reply to nothing anyone said: the turn it opens, quietly, is not one being spoken.
    say();
    await provider.textInput!("今天天气怎么样");
    done();
    say();
    heard("Max 导航去外滩");
    done();
    await vi.advanceTimersByTimeAsync(1_000);
    const riders = client.of("transcript").filter((event) => event.speaker === "rider" && event.final);
    expect(riders.map((event) => event.text)).toEqual(["今天天气怎么样", "Max 导航去外滩"]);
    expect(client.of("device.command").map((command) => command.action)).toEqual(["navigation.start"]);
    await provider.close();
  });

  it("shows the words of a turn it was answering once when a message is typed over the reply", async () => {
    const { client, provider, say, heard, done } = await gemini();
    say();
    heard("音量调大");
    await provider.textInput!("你是谁");
    done();
    await vi.advanceTimersByTimeAsync(1_000);
    const riders = client.of("transcript").filter((event) => event.speaker === "rider" && event.final);
    expect(riders.map((event) => event.text)).toEqual(["音量调大", "你是谁"]);
    await provider.close();
  });

  it("hears the next turn once the reply to the message that replaced a spoken turn is over, whatever was typed during it", async () => {
    const { client, provider, socket, say, heard, done } = await gemini(false);
    say();
    // The user speaks over the reply, and types before any of the words come.
    socket.receive({ serverContent: { interrupted: true } });
    await provider.textInput!("讲个笑话");
    say();
    await provider.textInput!("你是谁");
    done();
    heard("关闭手电筒");
    say();
    done();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(client.of("device.command").map((command) => command.action)).toEqual(["torch.set"]);
    await provider.close();
  });
});

describe("an OpenAI-dialect upstream with a wake word", () => {
  it.each([false, true])(
    "keeps a spoken request whose speech had stopped when a message was typed (wake word %s)",
    async (wakeWord) => {
      const socket = new GeminiSocket();
      const client = new FakeClient();
      const provider = createLiveProvider(
        client as never,
        {
          id: "openai",
          label: "OpenAI",
          capabilities: LIVE_CAPABILITIES,
          createEngine: (engineLog) => createRealtimeEngine(openAiDialect("sk-test"), engineLog, () => socket as never)
        },
        createLogger("test"),
        { serverEvent: vi.fn(), serverAudio: vi.fn(), ttsFallback: vi.fn() },
        { wakeWord, wakeDecisionMs: 500, fetchWeather: async () => Promise.reject(new Error("offline")) }
      );
      const started = provider.start(START);
      await vi.advanceTimersByTimeAsync(0);
      socket.emit("open");
      socket.receive({ type: "session.updated" });
      await started;
      await provider.startAudio();
      socket.receive({ type: "input_audio_buffer.speech_started", item_id: "A" });
      socket.receive({ type: "input_audio_buffer.speech_stopped", item_id: "A" });
      socket.receive({ type: "input_audio_buffer.committed", item_id: "A" });
      // Done speaking; the transcript has not come yet. Then a message is typed.
      await provider.textInput!("顺便问一下天气");
      socket.receive({ type: "response.created" });
      socket.receive({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "A",
        transcript: "Max 打开手电筒"
      });
      await vi.advanceTimersByTimeAsync(1_000);
      const riders = client.of("transcript").filter((event) => event.speaker === "rider" && event.final);
      expect(riders.map((event) => event.text)).toContain("Max 打开手电筒");
      expect(client.of("device.command").map((command) => command.action)).toEqual(["torch.set"]);
      await provider.close();
    }
  );

  it("cancels a held reply before refusing its tool calls, so the refusals ask for no new reply", async () => {
    const socket = new GeminiSocket();
    const client = new FakeClient();
    const provider = createLiveProvider(
      client as never,
      {
        id: "grok",
        label: "Grok",
        capabilities: LIVE_CAPABILITIES,
        createEngine: (engineLog) => createRealtimeEngine(grokDialect("xai-test"), engineLog, () => socket as never)
      },
      createLogger("test"),
      { serverEvent: vi.fn(), serverAudio: vi.fn(), ttsFallback: vi.fn() },
      { wakeWord: true, wakeDecisionMs: 500, fetchWeather: async () => Promise.reject(new Error("offline")) }
    );
    const started = provider.start(START);
    await vi.advanceTimersByTimeAsync(0);
    socket.emit("open");
    socket.receive({ type: "session.updated" });
    await started;
    await provider.startAudio();
    socket.sent.length = 0;
    socket.receive({ type: "input_audio_buffer.speech_started" });
    socket.receive({ type: "response.created" });
    // A call of a reply nobody has yet said was meant for the assistant: held, then refused at its end.
    const call = { type: "function_call", call_id: "c1", name: "end_session", arguments: "{}" };
    socket.receive({ type: "response.output_item.done", item: call });
    socket.receive({ type: "response.done", response: { status: "completed", output: [call] } });
    await vi.advanceTimersByTimeAsync(0);

    const sent = socket.sent.map((event) => event.type);
    expect(sent).not.toContain("response.create");
    expect(sent.indexOf("response.cancel")).toBeLessThan(sent.indexOf("conversation.item.create"));
    await provider.close();
  });
});

describe("a dropped upstream connection", () => {
  it("does not let a tool's answer that went with it pass the next connection's reply to someone else", async () => {
    const { client, provider, engine } = await open("auto");
    let events = engine().events;
    events.onSpeechStarted();
    events.onRiderTranscript("Max 查一下", true);
    events.onResponseStarted();
    events.onToolCall!({ callId: "c1", name: "no_such_tool", arguments: "{}" });
    events.onResponseDone({ cancelled: false });
    await vi.advanceTimersByTimeAsync(0);
    // The answer to the tool's result was still to come when the connection went.
    events.onClosed("closed (1006)");
    // Reconnected, past the wake word's follow-up window.
    await vi.advanceTimersByTimeAsync(12_500);
    events = engine().events;
    const before = client.audio.length;
    events.onSpeechStarted();
    events.onRiderTranscript("我们走吧", true);
    events.onResponseStarted();
    events.onAgentAudio(Buffer.alloc(960, 1));
    expect(client.audio.length - before).toBe(0);
    await provider.close();
  });
});

describe("navigation to a saved place", () => {
  const places: Record<string, string> = {
    home: "浦东新区世纪大道100号",
    work: "静安区南京西路1号",
    妈妈家: "徐汇区漕溪路8号"
  };
  const lookup = (label: string) => places[label];

  async function ask(words: string, options: { savedPlace?: typeof lookup; language?: string } = {}) {
    const { client, provider, engine } = await open("manual-capable", {
      start: options.language ? { language: options.language } : {},
      context: options.savedPlace ? { savedPlace: options.savedPlace } : {}
    });
    engine().events.onSpeechStarted();
    engine().events.onRiderTranscript(words, true);
    return { client, provider, engine };
  }

  it("sends the saved address for home, and speaks the place, not the address", async () => {
    const { client, provider } = await ask("Max，带我回家", { savedPlace: lookup });
    const [command] = client.of("device.command");
    expect(command).toMatchObject({ action: "navigation.start", args: { query: "浦东新区世纪大道100号" } });
    expect(command!.args).not.toHaveProperty("place");
    // The route summary that follows names the address; the place's own line stands.
    provider.attachNavOkSpeech?.("已找到世纪大道100号，全程12公里，预计30分钟。仅供参考，请注意实际路况。");
    await provider.deviceResult?.({ type: "device.result", commandId: command!.commandId as string, status: "ok" });
    const spoken = client.of("transcript").at(-1)!;
    expect(spoken).toMatchObject({ speaker: "agent", text: "好的，导航回家。" });
    expect(String(spoken.text)).not.toContain("浦东");
    await provider.close();
  });

  it("says it in English for an English session", async () => {
    const { client, provider } = await ask("Max, take me to work", { savedPlace: lookup, language: "en" });
    const [command] = client.of("device.command");
    expect(command).toMatchObject({ args: { query: "静安区南京西路1号" } });
    await provider.deviceResult?.({ type: "device.result", commandId: command!.commandId as string, status: "ok" });
    expect(client.of("transcript").at(-1)).toMatchObject({ text: "Navigating to work." });
    await provider.close();
  });

  it("sends nothing and asks for the address when home is not known", async () => {
    const { client, provider, engine } = await ask("Max，导航回家", { savedPlace: () => undefined });
    expect(client.of("device.command")).toEqual([]);
    expect(client.of("transcript").at(-1)).toMatchObject({
      speaker: "agent",
      text: "我还不知道你家在哪里。告诉我，比如“我家在某某路”，我就记住。",
      final: true
    });
    expect(engine().cancelled).toBe(0);
    await provider.close();
  });

  it("asks in English, and for work", async () => {
    const { client, provider } = await ask("Max, navigate to work", { savedPlace: () => undefined, language: "en" });
    expect(client.of("device.command")).toEqual([]);
    expect(client.of("transcript").at(-1)).toMatchObject({
      text: "I don't know where your work is yet. Tell me, for example “my work is on Main Street”, and I'll remember it."
    });
    await provider.close();
  });

  it("does not promise to remember when nobody is remembered", async () => {
    const { client, provider } = await ask("Max，带我回家");
    expect(client.of("device.command")).toEqual([]);
    const line = String(client.of("transcript").at(-1)!.text);
    expect(line).toBe("我不知道你家在哪里。请直接说地址，比如“导航到某某路”。");
    expect(line).not.toContain("记住");
    await provider.close();
  });

  it("uses a place said earlier in the same conversation", async () => {
    const saved = new Map<string, string>();
    const { client, provider, engine } = await open("manual-capable", {
      context: { savedPlace: (label) => saved.get(label) }
    });
    engine().events.onSpeechStarted();
    engine().events.onRiderTranscript("Max，导航回家", true);
    expect(client.of("device.command")).toEqual([]);
    saved.set("home", "杨浦区国定路1号");
    engine().events.onSpeechStarted();
    engine().events.onRiderTranscript("Max，导航回家", true);
    expect(client.of("device.command")[0]).toMatchObject({ args: { query: "杨浦区国定路1号" } });
    await provider.close();
  });

  it("uses the address of a named place when there is one, and the words otherwise", async () => {
    const known = await ask("Max，导航到妈妈家", { savedPlace: lookup });
    expect(known.client.of("device.command")[0]).toMatchObject({ args: { query: "徐汇区漕溪路8号" } });
    await known.provider.close();
    const unknown = await ask("Max，导航到外滩", { savedPlace: lookup });
    expect(unknown.client.of("device.command")[0]).toMatchObject({ args: { query: "外滩" } });
    await unknown.provider.close();
  });

  it("does nothing about talk of home or work", async () => {
    for (const words of ["Max，我想回家了", "Max，公司今天很忙", "Max, I want to go home"]) {
      const { client, provider } = await ask(words, { savedPlace: lookup });
      expect(client.of("device.command")).toEqual([]);
      await provider.close();
    }
  });
});
