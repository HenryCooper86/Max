import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { assistantProfileFrom, setAssistantProfileForTests } from "../server/assistant";
import { createLogger } from "../server/logger";
import type { ChatStage } from "../server/providers/live/chat-loop";
import { createLiveProvider } from "../server/providers/live/session";
import {
  createTextChatEngine,
  createTypedTurnLimiter,
  textChatCapabilities,
  textChatStage
} from "../server/providers/live/text-chat";
import type { ProviderSessionContext, SessionStartEvent } from "../server/providers/types";
import { parseClientEvent } from "../server/session-controller";
import { createUsageMeter } from "../server/usage";

type Sent = Record<string, unknown>;
type ChatRequest = {
  model: string;
  thinking?: unknown;
  messages: Array<{ role: string; content: unknown }>;
  tools?: Array<{ function: { name: string } }>;
};

class FakeClient {
  OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  json: Sent[] = [];
  binary = 0;
  send(data: string | Buffer) {
    if (typeof data === "string") this.json.push(JSON.parse(data) as Sent);
    else this.binary += 1;
  }
  close() {
    this.readyState = 3;
  }
  of(type: string) {
    return this.json.filter((event) => event.type === type);
  }
  said(speaker: string) {
    return this.of("transcript").filter((event) => event.speaker === speaker);
  }
}

const STAGE: ChatStage = {
  baseUrl: "http://chat.test/v1",
  apiKey: "k",
  model: "writer",
  body: { thinking: { type: "disabled" } }
};
const START: SessionStartEvent = {
  type: "session.start",
  sampleRate: 16000,
  channels: 1,
  platform: "ios",
  modality: "text"
};

function stream(...deltas: string[]): Response {
  const lines = deltas.map((content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
  return new Response([...lines, "data: [DONE]\n\n"].join(""), { status: 200 });
}

/** The model asking for the weather. */
function weatherCall(args: object): Response {
  const call = { index: 0, id: "c1", function: { name: "get_weather", arguments: JSON.stringify(args) } };
  return new Response(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [call] } }] })}\n\ndata: [DONE]\n\n`, {
    status: 200
  });
}

const weatherAt = vi.fn(async (lat: number) => ({
  description: "晴",
  temperatureC: Math.round(lat),
  windSpeedKmh: 5,
  isDay: true,
  riskLevel: "normal" as const,
  riderAdvice: "",
  summary: ""
}));

function chat(options: { replies?: () => Response; now?: () => number } = {}) {
  const requests: ChatRequest[] = [];
  const request = vi.fn(async (_url: unknown, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)) as ChatRequest);
    return (options.replies ?? (() => stream("Hello", " there.")))();
  }) as unknown as typeof fetch;
  const client = new FakeClient();
  const provider = createLiveProvider(
    client as unknown as WebSocket,
    {
      id: "text",
      label: "Text chat",
      capabilities: textChatCapabilities(STAGE),
      createEngine: (log) => createTextChatEngine(log, STAGE, request)
    },
    createLogger("test"),
    undefined,
    // The relay's wake word is on: typing is addressing the assistant all the same.
    {
      textChat: true,
      wakeWord: true,
      fetchWeather: weatherAt,
      findPlace: async (place) => (place === "Beijing" ? { name: "Beijing, China", lat: 40, lon: 116 } : undefined),
      locationWaitMs: 300,
      serverTools: () => [],
      now: options.now
    }
  );
  return { client, provider, requests };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

afterEach(() => {
  vi.unstubAllEnvs();
  setAssistantProfileForTests(undefined);
});

describe("a text chat", () => {
  it("answers a typed turn in writing, streamed, with nothing to play or speak", async () => {
    const { client, provider, requests } = chat();
    await provider.start(START);
    expect(client.of("session.started")[0]).toMatchObject({
      modality: "text",
      capabilities: { textInput: true, synthesizedAudio: false }
    });
    await provider.textInput?.("hi");
    await settle();
    expect(client.said("rider")).toMatchObject([{ text: "hi", final: true }]);
    const replies = client.said("agent");
    expect(replies.some((event) => !event.final)).toBe(true);
    expect(replies.at(-1)).toMatchObject({ text: "Hello there.", final: true });
    expect(new Set(replies.map((event) => event.deliveryId)).size).toBe(1);
    expect(client.of("transcript").some((event) => event.useBrowserSpeech)).toBe(false);
    expect(client.binary).toBe(0);
    expect(client.of("status").at(-1)?.state).toBe("ready");
    expect(requests[0]).toMatchObject({ model: "writer", thinking: { type: "disabled" } });
    await provider.close();
  });

  describe("asked about the weather", () => {
    /** Asks, and returns what the model was told by the tool. */
    async function ask(args: object, meanwhile?: (provider: ReturnType<typeof chat>["provider"]) => unknown) {
      let calls = 0;
      const { client, provider, requests } = chat({
        replies: () => (++calls === 1 ? weatherCall(args) : stream("Done."))
      });
      await provider.start(START);
      await provider.textInput?.("weather?");
      await meanwhile?.(provider);
      await vi.waitFor(() => expect(client.said("agent").at(-1)).toMatchObject({ text: "Done.", final: true }));
      await provider.close();
      expect(requests[0]!.tools?.map((tool) => tool.function.name)).toContain("get_weather");
      return String(requests[1]!.messages.find((message) => message.role === "tool")?.content);
    }

    it("uses the position for the weather only: it may be too rough to say where the user is", async () => {
      const { client, provider, requests } = chat();
      await provider.start({ ...START, lat: 31.5, lon: 121.5 });
      await provider.updateLocation?.(31.5, 121.5);
      await provider.textInput?.("where am I?");
      await vi.waitFor(() => expect(client.said("agent").at(-1)).toMatchObject({ final: true }));
      await provider.close();
      expect(JSON.stringify(requests)).not.toContain("31.5");
    });

    it("looks up the place the user named", async () => {
      expect(await ask({ place: "Beijing" })).toMatch(/Beijing, China.*"temperatureC":40/);
      expect(await ask({ place: "Nowhere" })).toContain("which city");
    });

    it("waits a moment for the phone's position, and asks for a city without one", async () => {
      const there = await ask({}, async (provider) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        await provider.updateLocation?.(31, 121);
      });
      expect(there).toMatch(/where the user is.*"temperatureC":31/);
      expect(await ask({})).toContain("which city");
    });
  });

  it("says so when the model answers with nothing, and takes the next message", async () => {
    let calls = 0;
    const { client, provider } = chat({ replies: () => (++calls === 1 ? stream() : stream("Back.")) });
    await provider.start(START);
    await provider.textInput?.("hi");
    await settle();
    expect(client.said("agent")).toEqual([]);
    expect(client.of("error")).toHaveLength(1);
    expect(client.of("status").at(-1)?.state).toBe("ready");
    await provider.textInput?.("again");
    await settle();
    expect(client.said("agent").at(-1)).toMatchObject({ text: "Back.", final: true });
    expect(client.of("error")).toHaveLength(1);
    await provider.close();
  });

  it("reports a reply that failed once", async () => {
    const { client, provider } = chat({ replies: () => new Response("no", { status: 500 }) });
    await provider.start(START);
    await provider.textInput?.("hi");
    await settle();
    expect(client.of("error")).toHaveLength(1);
    await provider.close();
  });

  it("tells the model it is writing, and has the conversation so far", async () => {
    const { provider, requests } = chat();
    await provider.start(START);
    await provider.textInput?.("my bike is blue");
    await settle();
    await provider.textInput?.("what colour is it?");
    await settle();
    expect(String(requests[0]?.messages[0]?.content)).toMatch(/文字聊天|Text chat/);
    expect(requests[1]?.messages.map((message) => message.content)).toEqual(
      expect.arrayContaining(["my bike is blue", "Hello there.", "what colour is it?"])
    );
    await provider.close();
  });

  it("takes no audio", async () => {
    const { client, provider } = chat();
    await provider.start(START);
    await expect(provider.startAudio()).rejects.toThrow(/text chat/i);
    expect(client.of("status").some((event) => event.state === "listening")).toBe(false);
    await provider.close();
  });

  it.each(["motorcycle-helmet", "app"])("carries on after a reconnect (%s)", async (preset) => {
    setAssistantProfileForTests(assistantProfileFrom({ device: preset }));
    let saved: Parameters<NonNullable<ProviderSessionContext["saveResume"]>>[0] | undefined;
    const first = chat();
    await first.provider.start(START, { sessionId: "a", saveResume: (state) => (saved = state) });
    await first.provider.textInput?.("my bike is blue");
    await settle();
    await first.provider.close();
    expect(saved?.history.map((turn) => turn.text)).toEqual(["my bike is blue", "Hello there."]);

    const second = chat();
    await second.provider.start(START, { sessionId: "b", resume: saved });
    await second.provider.textInput?.("what colour is it?");
    await settle();
    expect(String(second.requests[0]?.messages[0]?.content)).toContain("my bike is blue");
    await second.provider.close();
  });

  it("reports a chat model that fails, and goes on", async () => {
    let fail = true;
    const { client, provider } = chat({
      replies: () => (fail ? new Response("busy", { status: 503 }) : stream("Back."))
    });
    await provider.start(START);
    await provider.textInput?.("hi");
    await settle();
    expect(client.of("error")).toHaveLength(1);
    expect(client.of("status").at(-1)?.state).toBe("ready");
    fail = false;
    await provider.textInput?.("again");
    await settle();
    expect(client.said("agent").at(-1)).toMatchObject({ text: "Back.", final: true });
    await provider.close();
  });

  it("refuses a flood of messages, and takes them again a minute later", async () => {
    let at = 1_000_000;
    const { client, provider, requests } = chat({ now: () => at });
    await provider.start(START);
    for (let turn = 0; turn < 21; turn += 1) {
      await provider.textInput?.(`turn ${turn}`);
      await settle();
    }
    expect(requests).toHaveLength(20);
    expect(client.of("error")).toHaveLength(1);
    at += 60_001;
    await provider.textInput?.("later");
    await settle();
    expect(requests).toHaveLength(21);
    await provider.close();
  });
});

describe("the chat model of a text chat", () => {
  const clear = () => {
    for (const name of Object.keys(process.env)) {
      if (/^(TEXT_|ARK_|PIPELINE_|OPENAI_|LOCAL_|MAX_SPEECH)/.test(name)) vi.stubEnv(name, "");
    }
  };

  it("is there only when a model is", () => {
    clear();
    expect(textChatStage("doubao")).toBeUndefined();
    expect(textChatStage("mock")).toBeUndefined();
    vi.stubEnv("ARK_API_KEY", "ark");
    expect(textChatStage("doubao")).toBeUndefined();
    vi.stubEnv("ARK_MODEL", "seed");
    expect(textChatStage("doubao")).toMatchObject({ apiKey: "ark", model: "seed", images: true });
    vi.stubEnv("TEXT_CHAT", "off");
    expect(textChatStage("doubao")).toBeUndefined();
  });

  it("stays on the owner's hardware when the voice does, whatever keys are set", () => {
    clear();
    vi.stubEnv("OPENAI_API_KEY", "sk");
    vi.stubEnv("ARK_API_KEY", "ark");
    vi.stubEnv("ARK_MODEL", "seed");
    for (const id of ["local", "max-speech"]) expect(textChatStage(id)?.baseUrl).toContain("localhost");
    // A Realtime server of one's own says nothing about a chat model: there is one when the owner names it.
    expect(textChatStage("local-realtime")).toBeUndefined();
    vi.stubEnv("LOCAL_LLM_MODEL", "qwen");
    expect(textChatStage("local-realtime")).toMatchObject({ model: "qwen" });
    expect(textChatStage("openai")).toMatchObject({ apiKey: "sk" });
  });

  it("can be named by itself, and never gets another vendor's key", () => {
    clear();
    vi.stubEnv("OPENAI_API_KEY", "sk");
    vi.stubEnv("TEXT_LLM_BASE_URL", "https://llm.example/v1/");
    vi.stubEnv("TEXT_LLM_MODEL", "mine");
    expect(textChatStage("doubao")).toMatchObject({ baseUrl: "https://llm.example/v1", model: "mine", apiKey: "" });
  });
});

describe("around a text chat", () => {
  it("counts a user's turns over all their connections", () => {
    const turns = createTypedTurnLimiter();
    for (let turn = 0; turn < 20; turn += 1) expect(turns.allow("ana", turn)).toBe(true);
    expect(turns.allow("ana", 30)).toBe(false);
    expect(turns.allow("ben", 30)).toBe(true);
    expect(turns.allow("ana", 60_000)).toBe(true);
    expect(turns.allow("ana", 60_000)).toBe(false);
  });

  const start = (extra: object) =>
    parseClientEvent(Buffer.from(JSON.stringify({ type: "session.start", sampleRate: 16000, channels: 1, ...extra })));

  it("reads the modality of session.start", () => {
    expect(start({ modality: "text" })).toMatchObject({ modality: "text" });
    expect(() => start({ modality: "smell" })).toThrow("Invalid modality");
  });

  it("uses no voice minutes", () => {
    let at = Date.parse("2026-12-17T00:00:00Z");
    const usage = createUsageMeter({ file: "unused.json", monthlyMinutes: 1 }, { now: () => at, persist: false });
    const session = usage.open("s", "u");
    session.withoutVoice();
    at += 600_000;
    expect(usage.overLimit("u")).toBe(false);
    expect(session.close()).toMatchObject({ seconds: 0 });
    expect(usage.overLimit("u")).toBe(false);
  });
});
