import { afterEach, describe, expect, it, vi } from "vitest";

// Final-review fix-wave regression (nav-fast-follow Task 1): server/providers/doubao.ts's
// speakNavLine must allocate a FRESH TranscriptDelivery per call rather than
// reusing the session's mutable `agentDelivery` binding.
//
// All three clients dedupe agent browser-speech BY DELIVERYID (web
// useHelmetAgent.ts, iOS AgentSession.swift, Android AgentSession.kt). The
// canonical flow already consumes agentDelivery's deliveryId speaking the
// device-result reconciliation (applyDeviceReconciliation) before any
// reroute can happen, and agentDelivery only rotates on a new rider turn
// (AsrBegin) — an off-route rider hasn't spoken, so it never rotates before
// the reroute line is due. Reusing agentDelivery therefore sends the reroute
// line under an already-spoken deliveryId, which every client silently
// drops (and web additionally merges by turnId, so the line overwrites the
// earlier one in the ride log instead of just vanishing).
//
// Drives the real createDoubaoProvider through a real AgentSessionController
// (mocked upstream `ws` socket) — same harness idiom as
// doubao-camera-frame.test.ts / doubao-watch.test.ts — with the created
// provider instance captured via the providerFactory closure so the test can
// call speakNavLine directly: it has no client-event counterpart of its own
// (server/routing.ts's onRerouteAnnounced calls it straight from the relay's
// own nav-request handling, never from a message the rider's device sends).
const { MockWebSocket, upstreamInstances } = vi.hoisted(() => {
  const upstreamInstances: MockWebSocket[] = [];
  class MockWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    readyState = 1;
    handlers: Record<string, (...args: unknown[]) => unknown> = {};
    sent: unknown[] = [];
    constructor(
      public url: string,
      public opts: unknown
    ) {
      upstreamInstances.push(this);
    }
    on(event: string, cb: (...args: unknown[]) => unknown) {
      this.handlers[event] = cb;
      return this;
    }
    send(data: unknown) {
      this.sent.push(data);
    }
    close() {
      this.readyState = MockWebSocket.CLOSED;
      this.handlers.close?.();
    }
    emit(event: string, ...args: unknown[]) {
      return this.handlers[event]?.(...args);
    }
  }
  return { MockWebSocket, upstreamInstances };
});

vi.mock("ws", () => ({ WebSocket: MockWebSocket }));

const { mockDescribeFrame, synthesizedText, synthesisGates, routeProviderOverride } = vi.hoisted(() => ({
  mockDescribeFrame: vi.fn(),
  synthesizedText: [] as string[],
  synthesisGates: new Map<string, Promise<Buffer>>(),
  routeProviderOverride: { current: undefined as unknown }
}));
vi.mock("../server/vision", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../server/vision")>();
  return { ...actual, selectVisionProvider: () => ({ mode: "mock" as const, describe: mockDescribeFrame }) };
});
vi.mock("../server/speech", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../server/speech")>();
  return {
    ...actual,
    createSynthesizer: () => async (text: string) => {
      synthesizedText.push(text);
      const gate = synthesisGates.get(text);
      if (gate) return gate;
      return Buffer.from(`pcm:${text}`);
    }
  };
});
vi.mock("../server/routing", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../server/routing")>();
  return {
    ...actual,
    selectRouteProvider: (...args: Parameters<typeof actual.selectRouteProvider>) =>
      routeProviderOverride.current ?? actual.selectRouteProvider(...args)
  };
});

import { createDoubaoProvider } from "../server/providers/doubao";
import { createMockProvider } from "../server/providers/mock";
import type { AgentProvider } from "../server/providers/types";
import { createMockRouteProvider, type NavPromptSpeech } from "../server/routing";
import { AgentSessionController, type AgentSessionHooks, type ProviderFactory } from "../server/session-controller";
import { assistantProfileFrom, setAssistantProfileForTests } from "../server/assistant";
import { resetUserMemoryForTests } from "../server/user-memory";
import { metrics } from "../server/metrics";

// Doubao server-response event codes (EventReceive is a non-exported const enum).
const CONNECTION_STARTED = 50;
const SESSION_STARTED = 150;
const ASR_INFO = 450;
const ASR_RESPONSE = 451;
const ASR_ENDED = 459;
const TTS_SENTENCE_START = 350;
const TTS_RESPONSE = 352;
const TTS_ENDED = 359;
const FULL_SERVER_RESPONSE = 0b1001;

function uint32(value: number) {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value);
  return buffer;
}

function jsonFrame(event: number, payload: Record<string, unknown>, sessionId = "s") {
  const header = Buffer.from([0x11, (FULL_SERVER_RESPONSE << 4) | 0b0100, 0b0001 << 4, 0x00]);
  const session = Buffer.from(sessionId);
  const body = Buffer.from(JSON.stringify(payload));
  return Buffer.concat([header, uint32(event), uint32(session.length), session, uint32(body.length), body]);
}

async function riderTurn(upstream: InstanceType<typeof MockWebSocket>, text: string) {
  await upstream.emit("message", jsonFrame(ASR_INFO, {}));
  await upstream.emit("message", jsonFrame(ASR_RESPONSE, { results: [{ text }] }));
  await upstream.emit("message", jsonFrame(ASR_ENDED, {}));
}

const silentLog = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;

function clientEvents(send: ReturnType<typeof vi.fn>): Array<Record<string, unknown>> {
  return send.mock.calls
    .filter(([data]: unknown[]) => typeof data === "string")
    .map(([data]: unknown[]) => JSON.parse(data as string) as Record<string, unknown>);
}

function clientFrameEvent(frame: unknown): number | undefined {
  return Buffer.isBuffer(frame) && frame.length >= 8 ? frame.readUInt32BE(4) : undefined;
}

function stubWeatherFetch() {
  const fetchMock = vi.fn(async () => ({
    ok: true,
    json: async () => ({ current: { temperature_2m: 21, weather_code: 0, wind_speed_10m: 5, is_day: 1 } })
  }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function captureDeviceCommandId(send: ReturnType<typeof vi.fn>, action: string): string {
  const command = clientEvents(send).find((event) => event.type === "device.command" && event.action === action);
  expect(command).toBeDefined();
  return command!.commandId as string;
}

/** Same shape as doubao-camera-frame.test.ts's startEmbeddedSession(), except
 *  the provider instance createDoubaoProvider returns is captured via the
 *  providerFactory closure — AgentSessionController keeps its own provider
 *  reference private, and speakNavLine has no client-event path of its own
 *  for a test to drive it through. */
async function startSession(
  platform: string,
  voiceGender: "male" | "female" = "female",
  language?: string,
  hooks?: AgentSessionHooks
) {
  const send = vi.fn();
  const client = { readyState: 1, OPEN: 1, bufferedAmount: 0, send, close: vi.fn() };
  let capturedProvider!: AgentProvider;
  const providerFactory: ProviderFactory = (c, telemetry) => {
    capturedProvider = createDoubaoProvider(c, silentLog, telemetry);
    return capturedProvider;
  };
  const controller = new AgentSessionController(
    client as never,
    providerFactory,
    silentLog,
    "127.0.0.1",
    undefined,
    undefined,
    hooks
  );

  await controller.handleMessage(
    Buffer.from(
      JSON.stringify({
        type: "session.start",
        sampleRate: 16000,
        channels: 1,
        platform,
        voiceGender,
        ...(language ? { language } : {})
      })
    ),
    false
  );
  const upstream = upstreamInstances[upstreamInstances.length - 1]!;
  upstream.emit("open");
  await upstream.emit("message", jsonFrame(CONNECTION_STARTED, {}));
  upstream.emit("message", jsonFrame(SESSION_STARTED, { dialog_id: "dialog-live" }));
  await controller.handleMessage(Buffer.from(JSON.stringify({ type: "audio.start" })), false);

  return { controller, send, upstream, provider: capturedProvider, client };
}

afterEach(() => {
  setAssistantProfileForTests();
  resetUserMemoryForTests();
  upstreamInstances.length = 0;
  mockDescribeFrame.mockReset();
  synthesizedText.length = 0;
  synthesisGates.clear();
  routeProviderOverride.current = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  metrics.reset();
});

describe("doubao provider speakNavLine — reroute-line delivery identity", () => {
  it("speaks on a FRESH deliveryId, distinct from a delivery a device-result reconciliation already consumed", async () => {
    stubWeatherFetch();
    // platform "ios": torch.set is unrestricted, and this is one of the three
    // real clients the final-review verdict named as silently dropping the
    // reused-delivery reroute line.
    const { controller, send, upstream, provider } = await startSession("ios");

    // Drive an ordinary device-action turn through to its reconciliation —
    // applyDeviceReconciliation speaks "手电筒开了。" on the session's mutable
    // agentDelivery binding, exactly like navigation.start's own confirmation
    // does via attachNavOkSpeech in the real reroute-preceding flow.
    await riderTurn(upstream, "Max 打开手电筒");
    const commandId = captureDeviceCommandId(send, "torch.set");
    await controller.handleMessage(
      Buffer.from(JSON.stringify({ type: "device.result", commandId, status: "ok" })),
      false
    );

    const consumed = clientEvents(send)
      .filter((event) => event.type === "transcript")
      .at(-1);
    expect(consumed).toMatchObject({ speaker: "agent", text: "手电筒开了。" });
    const consumedDeliveryId = consumed!.deliveryId as string;

    // An off-route rider has not spoken since — agentDelivery has not
    // rotated. speakNavLine has no client-event path of its own (unlike
    // navigation.start's confirmation, a reroute has no device.command to
    // reconcile — see server/routing.ts's onRerouteAnnounced doc comment),
    // so it is invoked directly, exactly as session-controller.ts's
    // onRerouteAnnounced wiring invokes it.
    expect(provider.speakNavLine).toBeDefined();
    provider.speakNavLine!("已重新规划路线。");

    const rerouteLine = clientEvents(send)
      .filter((event) => event.type === "transcript")
      .at(-1);
    expect(rerouteLine).toMatchObject({
      speaker: "agent",
      text: "已重新规划路线。",
      final: true,
      useBrowserSpeech: false
    });
    // The regression this pins: reusing agentDelivery would make this equal
    // the already-consumed deliveryId, and every client (web/iOS/Android)
    // dedupes agent browser-speech by deliveryId — the line would be
    // silently dropped in production.
    expect(rerouteLine!.deliveryId).not.toBe(consumedDeliveryId);
  });

  it("also sends reroute success through embedded PCM", async () => {
    stubWeatherFetch();
    const { controller, send, provider } = await startSession("embedded");
    provider.speakNavLine!("已重新规划路线。");
    await vi.waitFor(() => expect(synthesizedText).toContain("已重新规划路线。"));

    expect(
      clientEvents(send).filter((event) => event.type === "transcript" && event.text === "已重新规划路线。")
    ).toHaveLength(1);
    expect(
      send.mock.calls.some(([data, options]) => Buffer.isBuffer(data) && (options as { binary?: boolean })?.binary)
    ).toBe(true);
    await controller.close();
  });
});

describe("doubao provider speakNavPrompt", () => {
  it("uses a fresh transcript delivery and embedded PCM for each prompt", async () => {
    stubWeatherFetch();
    const { controller, send, provider } = await startSession("embedded");
    const speech: NavPromptSpeech = { text: "已到达目的地。", interrupt: false };
    provider.speakNavPrompt!(speech);
    provider.speakNavPrompt!({ text: "手机定位已断开，导航已暂停。", interrupt: false });
    await vi.waitFor(() => expect(synthesizedText).toHaveLength(2));

    const lines = clientEvents(send).filter(
      (event) =>
        event.type === "transcript" &&
        (event.text === "已到达目的地。" || event.text === "手机定位已断开，导航已暂停。")
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ speaker: "agent", final: true, useBrowserSpeech: true });
    expect(lines[1]!.deliveryId).not.toBe(lines[0]!.deliveryId);
    await controller.close();
  });

  it("interrupting prompts truncate the current ordinary reply before speaking", async () => {
    stubWeatherFetch();
    const { controller, upstream, provider } = await startSession("embedded");
    await riderTurn(upstream, "Max 继续导航");
    await upstream.emit(
      "message",
      jsonFrame(TTS_SENTENCE_START, { reply_id: "reply-live", text: "这是一段正在播放的普通回复。" })
    );
    await upstream.emit("message", jsonFrame(TTS_RESPONSE, { audio: "bytes" }));

    provider.speakNavPrompt!({ text: "右转进入南京东路", interrupt: true });
    await vi.waitFor(() => expect(synthesizedText).toContain("右转进入南京东路"));

    expect(upstream.sent.some((frame) => clientFrameEvent(frame) === 513)).toBe(true);
    await controller.close();
  });

  it("holds non-interrupting prompts behind the ordinary reply", async () => {
    stubWeatherFetch();
    const { controller, send, upstream, provider } = await startSession("embedded");
    await riderTurn(upstream, "Max 现在几点");
    provider.speakNavPrompt!({ text: "已偏离路线，正在重新规划。", interrupt: false });
    await Promise.resolve();
    expect(synthesizedText).not.toContain("已偏离路线，正在重新规划。");
    expect(clientEvents(send).some((event) => event.text === "已偏离路线，正在重新规划。")).toBe(false);

    await upstream.emit("message", jsonFrame(TTS_ENDED, {}));
    await vi.waitFor(() => expect(synthesizedText).toContain("已偏离路线，正在重新规划。"));
    expect(clientEvents(send).filter((event) => event.text === "已偏离路线，正在重新规划。")).toHaveLength(1);
    await controller.close();
  });

  it("drops a queued maneuver prompt when it expires before synthesis begins", async () => {
    stubWeatherFetch();
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const { controller, send, upstream, provider } = await startSession("embedded");
    await riderTurn(upstream, "Max 现在几点");
    provider.speakNavPrompt!({ text: "前方150米，右转进入南京东路", interrupt: false, expiresAt: 4_000 });

    now.mockReturnValue(4_001);
    await upstream.emit("message", jsonFrame(TTS_ENDED, {}));
    await Promise.resolve();
    await Promise.resolve();

    expect(synthesizedText).not.toContain("前方150米，右转进入南京东路");
    expect(clientEvents(send).some((event) => event.text === "前方150米，右转进入南京东路")).toBe(false);
    await controller.close();
  });

  it("neither says nor shows a board prompt that expires while it is being made", async () => {
    stubWeatherFetch();
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    let made: (pcm: Buffer) => void = () => undefined;
    synthesisGates.set("前方150米，右转进入南京东路", new Promise<Buffer>((resolve) => (made = resolve)));
    const { controller, send, provider } = await startSession("embedded");
    const before = metrics.snapshot();
    provider.speakNavPrompt!({ text: "前方150米，右转进入南京东路", interrupt: true, expiresAt: 4_000 });
    await vi.waitFor(() => expect(synthesizedText).toContain("前方150米，右转进入南京东路"));
    now.mockReturnValue(4_001);
    made(Buffer.alloc(960, 9));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(send.mock.calls.filter(([data]) => Buffer.isBuffer(data))).toHaveLength(0);
    expect(clientEvents(send).some((event) => event.text === "前方150米，右转进入南京东路")).toBe(false);
    expect(metrics.snapshot().maxSpeechRequested).toBe(before.maxSpeechRequested + 1);
    expect(metrics.snapshot().maxSpeechExpired).toBe(before.maxSpeechExpired + 1);
    await controller.close();
  });

  it("neither shows a phone a prompt that has already expired nor cuts a reply short for it", async () => {
    stubWeatherFetch();
    const now = vi.spyOn(Date, "now").mockReturnValue(5_000);
    const { controller, send, provider } = await startSession("web");
    provider.speakNavPrompt!({ text: "右转进入南京东路", interrupt: true, expiresAt: 4_000 });
    expect(clientEvents(send).some((event) => event.text === "右转进入南京东路")).toBe(false);
    expect(clientEvents(send).some((event) => event.type === "status" && event.cause === "relay")).toBe(false);
    // One that is still ahead is shown, as it is said.
    provider.speakNavPrompt!({ text: "前方150米右转", interrupt: false, expiresAt: 9_000 });
    const socket = await openMaxSpeech();
    socket.emit("message", speechFrame(352, Buffer.alloc(960, 9)));
    socket.emit("message", jsonFrame(TTS_ENDED, {}));
    await vi.waitFor(() => expect(clientEvents(send).some((event) => event.text === "前方150米右转")).toBe(true));
    now.mockRestore();
    await controller.close();
  });

  it("does not hold a phone's prompts behind one that expires while Max Speech is making it", async () => {
    stubWeatherFetch();
    const { controller, send, provider } = await startSession("web");
    // A timer may fire just before the clock reads the time it was set for: here the clock never gets there.
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    provider.speakNavPrompt!({ text: "前方150米右转", interrupt: false, expiresAt: start + 50 });
    await openMaxSpeech();
    // Max Speech says nothing of the first; the second is made once the first has expired.
    provider.speakNavPrompt!({ text: "右转进入南京东路", interrupt: false });
    await vi.waitFor(() => expect(upstreamInstances).toHaveLength(3), { timeout: 1_000 });
    now.mockRestore();
    const socket = upstreamInstances[2]!;
    socket.emit("open");
    await socket.emit("message", jsonFrame(CONNECTION_STARTED, {}));
    await socket.emit("message", jsonFrame(SESSION_STARTED, {}));
    socket.emit("message", speechFrame(352, Buffer.alloc(960, 9)));
    socket.emit("message", jsonFrame(TTS_ENDED, {}));
    await vi.waitFor(() => expect(clientEvents(send).some((event) => event.text === "右转进入南京东路")).toBe(true));
    expect(clientEvents(send).some((event) => event.text === "前方150米右转")).toBe(false);
    expect(clientEvents(send).some((event) => event.state === "degraded")).toBe(false);
    await controller.close();
  });

  it("rechecks a newer ordinary reply when a prompt reaches the generated-speech queue head", async () => {
    stubWeatherFetch();
    const occupied = Promise.withResolvers<Buffer>();
    synthesisGates.set("占用生成语音。", occupied.promise);
    const { controller, send, upstream, provider } = await startSession("embedded");

    provider.speakNavLine!("占用生成语音。");
    await vi.waitFor(() => expect(synthesizedText).toContain("占用生成语音。"));
    provider.speakNavPrompt!({ text: "已到达目的地。", interrupt: false });
    await riderTurn(upstream, "Max 这是更新的普通回复");

    occupied.resolve(Buffer.from("occupied-pcm"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(synthesizedText).not.toContain("已到达目的地。");
    expect(clientEvents(send).some((event) => event.text === "已到达目的地。")).toBe(false);

    await upstream.emit("message", jsonFrame(TTS_ENDED, {}));
    await vi.waitFor(() => expect(synthesizedText).toContain("已到达目的地。"));
    expect(clientEvents(send).filter((event) => event.text === "已到达目的地。")).toHaveLength(1);
    await controller.close();
  });

  it("serializes multiple re-waiting prompts and drops one that expires at the start boundary", async () => {
    stubWeatherFetch();
    const occupied = Promise.withResolvers<Buffer>();
    synthesisGates.set("占用生成语音。", occupied.promise);
    const { controller, send, upstream, provider } = await startSession("embedded");
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);

    provider.speakNavLine!("占用生成语音。");
    await vi.waitFor(() => expect(synthesizedText).toContain("占用生成语音。"));
    provider.speakNavPrompt!({ text: "已偏离路线，正在重新规划。", interrupt: false });
    provider.speakNavPrompt!({
      text: "前方150米，右转进入南京东路",
      interrupt: false,
      expiresAt: 1_500
    });
    await riderTurn(upstream, "Max 这是更新的普通回复");

    now.mockReturnValue(1_500);
    occupied.resolve(Buffer.from("occupied-pcm"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(synthesizedText).not.toContain("已偏离路线，正在重新规划。");
    expect(synthesizedText).not.toContain("前方150米，右转进入南京东路");

    await upstream.emit("message", jsonFrame(TTS_ENDED, {}));
    await vi.waitFor(() => expect(synthesizedText).toContain("已偏离路线，正在重新规划。"));
    expect(synthesizedText).not.toContain("前方150米，右转进入南京东路");
    expect(clientEvents(send).some((event) => event.text === "前方150米，右转进入南京东路")).toBe(false);
    await controller.close();
  });

  it("drops a prompt released from an ordinary-speech wait after provider close", async () => {
    stubWeatherFetch();
    const { controller, send, upstream, provider } = await startSession("embedded");
    await riderTurn(upstream, "Max 这是关闭前的普通回复");
    provider.speakNavPrompt!({ text: "已到达目的地。", interrupt: false });

    await controller.close();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(synthesizedText).not.toContain("已到达目的地。");
    expect(clientEvents(send).some((event) => event.text === "已到达目的地。")).toBe(false);
    expect(
      send.mock.calls.some(
        ([data, options]) =>
          Buffer.isBuffer(data) &&
          data.includes(Buffer.from("已到达目的地。")) &&
          (options as { binary?: boolean })?.binary
      )
    ).toBe(false);
  });
});

describe("doubao navigation command deadline", () => {
  it("reschedules after an ordinary timeout and keeps navigation.start pending through GPS acquisition and destination confirmation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    stubWeatherFetch();
    const { controller, send, upstream } = await startSession("ios");

    await riderTurn(upstream, "Max 打开手电筒");
    captureDeviceCommandId(send, "torch.set");
    await riderTurn(upstream, "Max 导航去外滩");
    captureDeviceCommandId(send, "navigation.start");

    await vi.advanceTimersByTimeAsync(8_000);
    expect(clientEvents(send).filter((event) => event.text === "手电筒操作没成功。")).toHaveLength(1);
    expect(clientEvents(send).some((event) => event.text === "导航操作没成功。")).toBe(false);

    await vi.advanceTimersByTimeAsync(96_999);
    expect(clientEvents(send).some((event) => event.text === "导航操作没成功。")).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(clientEvents(send).filter((event) => event.text === "导航操作没成功。")).toHaveLength(1);
    await controller.close();
  });

  it("turns an exactly-at-deadline device result into the timeout outcome", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    stubWeatherFetch();
    const { controller, send, upstream } = await startSession("ios");
    await riderTurn(upstream, "Max 拍照");
    const commandId = captureDeviceCommandId(send, "camera.photo");

    vi.setSystemTime(18_000);
    await controller.handleMessage(
      Buffer.from(JSON.stringify({ type: "device.result", commandId, status: "ok" })),
      false
    );

    expect(clientEvents(send).filter((event) => event.text === "拍照操作没成功。")).toHaveLength(1);
    expect(clientEvents(send).some((event) => event.text === "拍好了。")).toBe(false);
    await controller.close();
  });
});

describe("doubao contextual cancellation", () => {
  it("turns the observed generic cancel follow-up into a real stop command and speaks only its result", async () => {
    stubWeatherFetch();
    const { controller, send, upstream } = await startSession("embedded");

    await riderTurn(upstream, "Max 帮我录视频");
    const startId = captureDeviceCommandId(send, "camera.record");
    await controller.handleMessage(
      Buffer.from(JSON.stringify({ type: "device.result", commandId: startId, status: "ok" })),
      false
    );

    await riderTurn(upstream, "那好的，帮我取消。");
    const recordingCommands = clientEvents(send).filter(
      (event) => event.type === "device.command" && event.action === "camera.record"
    );
    expect(recordingCommands).toHaveLength(2);
    expect(recordingCommands[1]).toMatchObject({ args: { start: false } });

    await controller.handleMessage(
      Buffer.from(JSON.stringify({ type: "device.result", commandId: recordingCommands[1]!.commandId, status: "ok" })),
      false
    );
    expect(clientEvents(send).filter((event) => event.text === "已停止录像。")).toHaveLength(1);
    await controller.close();
  });

  it("turns the same generic cancel into navigation.stop when a route is the active operation", async () => {
    stubWeatherFetch();
    const { controller, send, upstream } = await startSession("embedded");

    await riderTurn(upstream, "Max 导航去外滩");
    const startId = captureDeviceCommandId(send, "navigation.start");
    await controller.handleMessage(
      Buffer.from(JSON.stringify({ type: "device.result", commandId: startId, status: "ok" })),
      false
    );

    await riderTurn(upstream, "Max cancel it");
    expect(
      clientEvents(send).filter((event) => event.type === "device.command" && event.action === "navigation.stop")
    ).toHaveLength(1);
    await controller.close();
  });
});

describe("session navigation prompt wiring", () => {
  it("routes one prompt through the session-owned route and mock provider as one transcript line", async () => {
    // This is a relay-wiring test, not an Amap integration test. Keep its route
    // dependency in memory even when the developer's .env has AMAP_API_KEY —
    // otherwise the detached nav request crosses the network and races the
    // test's observable-event wait.
    routeProviderOverride.current = createMockRouteProvider();
    const send = vi.fn();
    const client = { readyState: 1, OPEN: 1, send, close: vi.fn() } as never;
    const controller = new AgentSessionController(client, createMockProvider, silentLog);
    await controller.handleMessage(
      Buffer.from(JSON.stringify({ type: "session.start", sampleRate: 16000, channels: 1, platform: "web" })),
      false
    );
    await controller.handleMessage(
      Buffer.from(
        JSON.stringify({
          type: "nav.request",
          commandId: "nav-session",
          reason: "start",
          origin: { lat: 31.2304, lon: 121.4737 },
          query: "外滩"
        })
      ),
      false
    );
    await vi.waitFor(() =>
      expect(clientEvents(send).some((event) => event.type === "nav.route" && event.commandId === "nav-session")).toBe(
        true
      )
    );
    await controller.handleMessage(
      Buffer.from(
        JSON.stringify({
          type: "nav.prompt",
          promptId: "prompt-session",
          routeCommandId: "nav-session",
          kind: "arrived"
        })
      ),
      false
    );

    expect(
      clientEvents(send).filter((event) => event.type === "transcript" && event.text === "已到达目的地。")
    ).toHaveLength(1);
    await controller.close();
  });

  it("drops a fresh reroute completion released after the controller closes", async () => {
    stubWeatherFetch();
    const planned = {
      distanceMeters: 1_000,
      etaSeconds: 300,
      polyline: [
        { lat: 31.23, lon: 121.47 },
        { lat: 31.24, lon: 121.49 }
      ],
      steps: [{ instruction: "右转", lat: 31.24, lon: 121.49, alongRouteMeters: 1_000 }]
    };
    const reroutePlan = Promise.withResolvers<typeof planned | null>();
    let planCalls = 0;
    routeProviderOverride.current = {
      mode: "amap" as const,
      resolveDestination: async () => ({ name: "外滩", location: { lat: 31.24, lon: 121.49 } }),
      planRoute: async () => {
        planCalls += 1;
        return planCalls === 1 ? planned : reroutePlan.promise;
      }
    };
    const { controller, send } = await startSession("embedded");
    await controller.handleMessage(
      Buffer.from(
        JSON.stringify({
          type: "nav.request",
          commandId: "nav-start",
          reason: "start",
          origin: { lat: 31.23, lon: 121.47 },
          query: "外滩"
        })
      ),
      false
    );
    await vi.waitFor(() =>
      expect(clientEvents(send).some((event) => event.type === "nav.route" && event.commandId === "nav-start")).toBe(
        true
      )
    );
    await controller.handleMessage(
      Buffer.from(
        JSON.stringify({
          type: "nav.request",
          commandId: "reroute-after-close",
          reason: "reroute",
          origin: { lat: 31.23, lon: 121.47 },
          destination: { lat: 31.25, lon: 121.5 },
          destinationName: "新目的地"
        })
      ),
      false
    );
    await vi.waitFor(() => expect(planCalls).toBe(2));

    await controller.close();
    const eventsBeforeRelease = clientEvents(send).length;
    const binaryBeforeRelease = send.mock.calls.filter(([data]) => Buffer.isBuffer(data)).length;
    reroutePlan.resolve(planned);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(clientEvents(send)).toHaveLength(eventsBeforeRelease);
    expect(send.mock.calls.filter(([data]) => Buffer.isBuffer(data))).toHaveLength(binaryBeforeRelease);
    expect(synthesizedText).not.toContain("已重新规划路线。");
  });
});

function speechFrame(event: number, payload: Buffer) {
  return Buffer.concat([
    Buffer.from([0x11, 0xb4, 0, 0]),
    uint32(event),
    uint32(1),
    Buffer.from("s"),
    uint32(payload.length),
    payload
  ]);
}

function requestPayload(frame: unknown) {
  const data = frame as Buffer;
  const sessionLength = data.readUInt32BE(8);
  return JSON.parse(data.subarray(16 + sessionLength).toString());
}

async function openMaxSpeech() {
  await vi.waitFor(() => expect(upstreamInstances).toHaveLength(2));
  const socket = upstreamInstances[1]!;
  socket.emit("open");
  await socket.emit("message", jsonFrame(CONNECTION_STARTED, {}));
  await socket.emit("message", jsonFrame(SESSION_STARTED, {}));
  return socket;
}

describe.each(["web", "ios", "android"])("%s MAX voice", (platform) => {
  it.each(["male", "female"] as const)("uses MAX’s %s voice for route text without browser speech", async (gender) => {
    stubWeatherFetch();
    const { controller, send, upstream, provider } = await startSession(platform, gender);
    provider.speakNavLine!("已重新规划路线。");
    const socket = await openMaxSpeech();
    const liveConfig = requestPayload(upstream.sent.find((f) => clientFrameEvent(f) === 100));
    const speechConfig = requestPayload(socket.sent.find((f) => clientFrameEvent(f) === 100));
    expect(speechConfig.tts).toEqual(liveConfig.tts);
    expect(socket.sent.filter((f) => clientFrameEvent(f) === 300).map(requestPayload)).toEqual([
      { content: "已重新规划路线。" }
    ]);
    expect(clientEvents(send).find((e) => e.text === "已重新规划路线。")).toMatchObject({ useBrowserSpeech: false });
    const before = metrics.snapshot();
    const pcm = Buffer.alloc(1920, 1);
    socket.emit("message", speechFrame(352, pcm));
    socket.emit("message", jsonFrame(TTS_ENDED, {}));
    await vi.waitFor(() => expect(send.mock.calls.filter(([d]) => Buffer.isBuffer(d))).toHaveLength(2));
    expect(Buffer.concat(send.mock.calls.filter(([d]) => Buffer.isBuffer(d)).map(([d]) => d))).toEqual(pcm);
    await vi.waitFor(() => expect(metrics.snapshot().maxSpeechDelivered).toBe(before.maxSpeechDelivered + 1));
    expect(metrics.snapshot().audioDownBytes).toBe(before.audioDownBytes + pcm.length);
    await controller.close();
  });

  it("drops synthesized speech after rider interruption", async () => {
    stubWeatherFetch();
    const { controller, send, upstream, provider } = await startSession(platform);
    provider.speakNavLine!("已重新规划路线。");
    const socket = await openMaxSpeech();
    await upstream.emit("message", jsonFrame(ASR_INFO, {}));
    socket.emit("message", speechFrame(352, Buffer.alloc(960)));
    socket.emit("message", jsonFrame(TTS_ENDED, {}));
    await Promise.resolve();
    expect(send.mock.calls.filter(([d]) => Buffer.isBuffer(d))).toHaveLength(0);
    expect(socket.readyState).toBe(MockWebSocket.CLOSED);
    await controller.close();
  });

  it("reports synthesis failure without switching to another voice", async () => {
    stubWeatherFetch();
    const { controller, send, provider } = await startSession(platform);
    const before = metrics.snapshot();
    provider.speakNavLine!("已重新规划路线。");
    const socket = await openMaxSpeech();
    socket.emit("error", new Error("unavailable"));
    await vi.waitFor(() => expect(clientEvents(send).some((e) => e.state === "degraded")).toBe(true));
    await vi.waitFor(() => expect(metrics.snapshot().maxSpeechFailed).toBe(before.maxSpeechFailed + 1));
    expect(clientEvents(send).some((e) => e.useBrowserSpeech === true)).toBe(false);
    expect(send.mock.calls.filter(([d]) => Buffer.isBuffer(d))).toHaveLength(0);
    await controller.close();
  });
});

describe("web MAX prompt lifecycle", () => {
  it("discards a maneuver that expires while speech is synthesizing", async () => {
    stubWeatherFetch();
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    const { controller, send, provider } = await startSession("web");
    provider.speakNavPrompt!({ text: "前方150米，右转", interrupt: false, expiresAt: 4000 });
    const socket = await openMaxSpeech();
    now.mockReturnValue(4001);
    socket.emit("message", speechFrame(352, Buffer.alloc(960)));
    socket.emit("message", jsonFrame(TTS_ENDED, {}));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(send.mock.calls.filter(([d]) => Buffer.isBuffer(d))).toHaveLength(0);
    // Nor is it shown: it was never said.
    expect(clientEvents(send).some((event) => event.text === "前方150米，右转")).toBe(false);
    await controller.close();
  });

  it("closing the provider aborts synthesis and prevents late audio", async () => {
    stubWeatherFetch();
    const { controller, send, provider } = await startSession("web");
    provider.speakNavLine!("已重新规划路线。");
    const socket = await openMaxSpeech();
    await controller.close();
    socket.emit("message", speechFrame(352, Buffer.alloc(960)));
    socket.emit("message", jsonFrame(TTS_ENDED, {}));
    await Promise.resolve();
    expect(socket.readyState).toBe(MockWebSocket.CLOSED);
    expect(send.mock.calls.filter(([d]) => Buffer.isBuffer(d))).toHaveLength(0);
  });
});

it("web speech times out without leaving an open synthesis connection", async () => {
  vi.useFakeTimers();
  stubWeatherFetch();
  const { controller, send, provider } = await startSession("web");
  provider.speakNavLine!("已重新规划路线。");
  await vi.advanceTimersByTimeAsync(1);
  const socket = upstreamInstances[1]!;
  expect(socket).toBeDefined();
  await vi.advanceTimersByTimeAsync(8_000);
  expect(socket.readyState).toBe(MockWebSocket.CLOSED);
  expect(clientEvents(send).some((e) => e.state === "degraded")).toBe(true);
  expect(clientEvents(send).some((e) => e.useBrowserSpeech === true)).toBe(false);
  await controller.close();
});

describe.each(["ios", "android"])("%s live rider location", (platform) => {
  it("answers a late GPS fix without navigation, using MAX voice and suppressing conflicting model speech", async () => {
    stubWeatherFetch();
    const { controller, send, upstream } = await startSession(platform);
    const initial = requestPayload(upstream.sent.find((f) => clientFrameEvent(f) === 100));
    expect(initial.dialog.location).toBeUndefined();
    await controller.handleMessage(
      Buffer.from(JSON.stringify({ type: "location.update", lat: 31.23, lon: 121.47 })),
      false
    );
    await riderTurn(upstream, "Max where am I?");
    const answer = clientEvents(send).find((e) => e.speaker === "agent" && String(e.text).includes("31.23000"));
    expect(answer).toMatchObject({ final: true, useBrowserSpeech: false });
    const socket = await openMaxSpeech();
    expect(socket.sent.filter((f) => clientFrameEvent(f) === 300).map(requestPayload)).toEqual([
      { content: answer!.text }
    ]);
    const before = clientEvents(send).length;
    await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { text: "你现在位于人民路，前方两百米左转。" }));
    expect(clientEvents(send)).toHaveLength(before);
    socket.emit("message", speechFrame(352, Buffer.alloc(1920, 1)));
    socket.emit("message", jsonFrame(TTS_ENDED, {}));
    await vi.waitFor(() => expect(metrics.snapshot().maxSpeechDelivered).toBe(1));
    await controller.close();
  });
});

describe("a reply the relay cuts short", () => {
  const MODEL_AUDIO = Buffer.alloc(960, 7);
  const PROMPT_AUDIO = Buffer.alloc(960, 9);

  /** The turn prompt's speech is made and sent: by Max Speech on a phone, by the relay's synthesizer on the board. */
  async function promptSaid(platform: string) {
    if (platform === "embedded") return;
    const socket = await openMaxSpeech();
    socket.emit("message", speechFrame(352, PROMPT_AUDIO));
    socket.emit("message", jsonFrame(TTS_ENDED, {}));
  }

  function modelAudioSent(send: ReturnType<typeof vi.fn>) {
    return send.mock.calls.filter(([data]) => Buffer.isBuffer(data) && (data as Buffer).equals(MODEL_AUDIO)).length;
  }

  function agentFinals(send: ReturnType<typeof vi.fn>) {
    return clientEvents(send).filter(
      (event) => event.type === "transcript" && event.speaker === "agent" && event.final
    );
  }

  it.each(["web", "ios", "android"])(
    "on %s, an interrupting turn prompt keeps the rest of the reply from being shown or spoken",
    async (platform) => {
      stubWeatherFetch();
      const { controller, send, upstream, provider } = await startSession(platform);
      await riderTurn(upstream, "Max 讲个故事");
      await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "story", text: "从前有座山。" }));
      await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      expect(modelAudioSent(send)).toBe(1);

      provider.speakNavPrompt!({ text: "前方右转", interrupt: true });
      // Doubao goes on streaming the reply it was giving.
      await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "story", text: "山里有座庙。" }));
      await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      await upstream.emit("message", jsonFrame(559, { reply_id: "story" }));
      await upstream.emit("message", jsonFrame(TTS_ENDED, { reply_id: "story" }));

      // What the rider heard is kept; the cut tail never appears.
      expect(agentFinals(send).map((event) => event.text)).toEqual(["从前有座山。"]);
      expect(clientEvents(send).some((event) => String(event.text ?? "").includes("山里有座庙"))).toBe(false);
      expect(modelAudioSent(send)).toBe(1);
      // Only the prompt goes to Max Speech, and nothing reports Doubao's audio as missing.
      const socket = await openMaxSpeech();
      // The prompt is shown as it is said.
      socket.emit("message", speechFrame(352, PROMPT_AUDIO));
      socket.emit("message", jsonFrame(TTS_ENDED, {}));
      await vi.waitFor(() =>
        expect(agentFinals(send).map((event) => event.text)).toEqual(["从前有座山。", "前方右转"])
      );
      expect(socket.sent.filter((f) => clientFrameEvent(f) === 300).map(requestPayload)).toEqual([
        { content: "前方右转" }
      ]);
      const statuses = clientEvents(send).filter((event) => event.type === "status");
      expect(statuses.some((event) => String(event.detail).includes("暂不可用"))).toBe(false);
      expect(statuses.at(-1)).toMatchObject({ state: "ready" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(upstreamInstances).toHaveLength(2);

      // The next turn's reply is heard as usual.
      await riderTurn(upstream, "Max 继续");
      await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "next", text: "好的。" }));
      await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      await upstream.emit("message", jsonFrame(TTS_ENDED, { reply_id: "next" }));
      expect(modelAudioSent(send)).toBe(2);
      expect(agentFinals(send).at(-1)).toMatchObject({ text: "好的。" });
      await controller.close();
    }
  );

  it("on the board, the model's audio stops at an interrupting turn prompt", async () => {
    stubWeatherFetch();
    const { controller, send, upstream, provider } = await startSession("embedded");
    await riderTurn(upstream, "Max 讲个故事");
    await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "story", text: "从前有座山。" }));
    await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));

    provider.speakNavPrompt!({ text: "右转进入南京东路", interrupt: true });
    await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "story", text: "山里有座庙。" }));
    await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
    await upstream.emit("message", jsonFrame(TTS_ENDED, { reply_id: "story" }));
    await vi.waitFor(() => expect(synthesizedText).toContain("右转进入南京东路"));

    expect(upstream.sent.some((frame) => clientFrameEvent(frame) === 513)).toBe(true);
    expect(modelAudioSent(send)).toBe(1);
    expect(clientEvents(send).some((event) => String(event.text ?? "").includes("山里有座庙"))).toBe(false);
    await controller.close();
  });

  it("a turn prompt while the rider is still speaking does not cut the reply that follows", async () => {
    stubWeatherFetch();
    const { controller, send, upstream, provider } = await startSession("embedded");
    await upstream.emit("message", jsonFrame(ASR_INFO, {}));
    await upstream.emit("message", jsonFrame(ASR_RESPONSE, { results: [{ text: "Max 现在几点" }] }));
    provider.speakNavPrompt!({ text: "右转进入南京东路", interrupt: true });
    await upstream.emit("message", jsonFrame(ASR_ENDED, {}));
    await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "time", text: "现在三点。" }));
    await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
    await upstream.emit("message", jsonFrame(TTS_ENDED, { reply_id: "time" }));

    // The prompt goes first; the reply follows it.
    await vi.waitFor(() => expect(modelAudioSent(send)).toBe(1));
    expect(agentFinals(send).some((event) => event.text === "现在三点。")).toBe(true);
    await controller.close();
  });

  it.each(["embedded", "ios", "android", "web"])(
    "on %s, the old reply's audio that arrives after a barge-in neither plays nor lets a prompt cut the reply being asked for",
    async (platform) => {
      stubWeatherFetch();
      const { controller, send, upstream, provider } = await startSession(platform);
      await riderTurn(upstream, "Max 讲个故事");
      await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "story", text: "从前有座山。" }));
      await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      // The rider talks over it; a frame of the old reply was still on its way.
      await upstream.emit("message", jsonFrame(ASR_INFO, {}));
      await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      expect(modelAudioSent(send)).toBe(1);
      provider.speakNavPrompt!({ text: "右转进入南京东路", interrupt: true });
      await upstream.emit("message", jsonFrame(ASR_RESPONSE, { results: [{ text: "Max 现在几点" }] }));
      await upstream.emit("message", jsonFrame(ASR_ENDED, {}));
      await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "time", text: "现在三点。" }));
      await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      await upstream.emit("message", jsonFrame(TTS_ENDED, { reply_id: "time" }));

      // The prompt goes first; the reply follows it.
      await promptSaid(platform);
      await vi.waitFor(() => expect(modelAudioSent(send)).toBe(2));
      expect(agentFinals(send).some((event) => event.text === "现在三点。")).toBe(true);
      await controller.close();
    }
  );

  describe("a turn prompt that comes while the rider is still speaking", () => {
    /** The rider asks; the prompt comes before they finish; the answer arrives while the prompt is still being made. */
    async function promptDuringQuestion(platform: string) {
      let openGate: (pcm: Buffer) => void = () => undefined;
      if (platform === "embedded") {
        synthesisGates.set("右转进入南京东路", new Promise<Buffer>((resolve) => (openGate = resolve)));
      }
      const session = await startSession(platform);
      const { upstream, provider } = session;
      await upstream.emit("message", jsonFrame(ASR_INFO, {}));
      await upstream.emit("message", jsonFrame(ASR_RESPONSE, { results: [{ text: "Max 现在几点" }] }));
      provider.speakNavPrompt!({ text: "右转进入南京东路", interrupt: true });
      await upstream.emit("message", jsonFrame(ASR_ENDED, {}));
      await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "time", text: "现在三点。" }));
      await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      const sayPrompt = async () => {
        if (platform === "embedded") {
          openGate(PROMPT_AUDIO);
          return;
        }
        const socket = await openMaxSpeech();
        socket.emit("message", speechFrame(352, PROMPT_AUDIO));
        socket.emit("message", jsonFrame(TTS_ENDED, {}));
      };
      return { ...session, sayPrompt };
    }

    const sentAudio = (send: ReturnType<typeof vi.fn>) =>
      send.mock.calls
        .filter(([data]) => Buffer.isBuffer(data))
        .map(([data]) =>
          (data as Buffer).equals(PROMPT_AUDIO) ? "prompt" : (data as Buffer).equals(MODEL_AUDIO) ? "reply" : "other"
        );

    it.each(["ios", "embedded"])("on %s, is said first, and the answer follows it, all of it", async (platform) => {
      stubWeatherFetch();
      const { controller, send, upstream, sayPrompt } = await promptDuringQuestion(platform);
      await upstream.emit("message", jsonFrame(TTS_ENDED, { reply_id: "time" }));
      // Nothing of the answer yet: not its sound, nor its words.
      expect(sentAudio(send)).toEqual([]);
      expect(clientEvents(send).some((event) => event.text === "现在三点。")).toBe(false);
      await sayPrompt();
      await vi.waitFor(() => expect(sentAudio(send)).toEqual(["prompt", "reply", "reply"]));
      expect(agentFinals(send).some((event) => event.text === "现在三点。")).toBe(true);
      await controller.close();
    });

    it.each(["ios", "embedded"])("on %s, drops the held answer when the rider talks over it", async (platform) => {
      stubWeatherFetch();
      const { controller, send, upstream, sayPrompt } = await promptDuringQuestion(platform);
      await upstream.emit("message", jsonFrame(ASR_INFO, {}));
      if (platform === "embedded") await sayPrompt();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sentAudio(send).filter((kind) => kind === "reply")).toEqual([]);
      // The next answer is heard as usual.
      await upstream.emit("message", jsonFrame(ASR_RESPONSE, { results: [{ text: "Max 算了" }] }));
      await upstream.emit("message", jsonFrame(ASR_ENDED, {}));
      await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "ok", text: "好的。" }));
      await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      await vi.waitFor(() => expect(sentAudio(send).filter((kind) => kind === "reply")).toEqual(["reply"]));
      await controller.close();
    });

    it("goes the same way for a device line: the honest outcome first, then the answer", async () => {
      stubWeatherFetch();
      const { controller, send, upstream } = await startSession("ios");
      await riderTurn(upstream, "Max 打开手电筒");
      const commandId = captureDeviceCommandId(send, "torch.set");
      await upstream.emit("message", jsonFrame(TTS_ENDED, {}));
      // The rider is already asking something else when the result comes.
      await upstream.emit("message", jsonFrame(ASR_INFO, {}));
      await controller.handleMessage(
        Buffer.from(JSON.stringify({ type: "device.result", commandId, status: "failed", reason: "unsupported" })),
        false
      );
      await upstream.emit("message", jsonFrame(ASR_RESPONSE, { results: [{ text: "Max 现在几点" }] }));
      await upstream.emit("message", jsonFrame(ASR_ENDED, {}));
      await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "time", text: "现在三点。" }));
      await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      expect(sentAudio(send)).toEqual([]);
      const socket = await openMaxSpeech();
      socket.emit("message", speechFrame(352, PROMPT_AUDIO));
      socket.emit("message", jsonFrame(TTS_ENDED, {}));
      await vi.waitFor(() => expect(sentAudio(send)).toEqual(["prompt", "reply"]));
      await controller.close();
    });

    it("on the board, plays none of the held answer when a second prompt cuts it", async () => {
      stubWeatherFetch();
      const { controller, send, upstream, provider, sayPrompt } = await promptDuringQuestion("embedded");
      provider.speakNavPrompt!({ text: "前方掉头", interrupt: true });
      await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      await upstream.emit("message", jsonFrame(TTS_ENDED, { reply_id: "time" }));
      await sayPrompt();
      await vi.waitFor(() => expect(synthesizedText).toContain("前方掉头"));
      await vi.waitFor(() => expect(sentAudio(send)).toEqual(["prompt", "other"]));
      // Never heard, so neither shown nor kept as said.
      expect(clientEvents(send).some((event) => event.text === "现在三点。")).toBe(false);
      await controller.close();
    });

    it("on a phone, neither plays nor shows a held answer that a failed device result cut", async () => {
      stubWeatherFetch();
      const { controller, send, upstream, provider } = await startSession("ios");
      await upstream.emit("message", jsonFrame(ASR_INFO, {}));
      await upstream.emit("message", jsonFrame(ASR_RESPONSE, { results: [{ text: "Max 打开手电筒" }] }));
      provider.speakNavPrompt!({ text: "右转进入南京东路", interrupt: true });
      await upstream.emit("message", jsonFrame(ASR_ENDED, {}));
      const commandId = captureDeviceCommandId(send, "torch.set");
      await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "torch", text: "手电筒已经打开了。" }));
      await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      await controller.handleMessage(
        Buffer.from(JSON.stringify({ type: "device.result", commandId, status: "failed", reason: "unsupported" })),
        false
      );
      await upstream.emit("message", jsonFrame(TTS_ENDED, { reply_id: "torch" }));
      const socket = await openMaxSpeech();
      socket.emit("message", speechFrame(352, PROMPT_AUDIO));
      socket.emit("message", jsonFrame(TTS_ENDED, {}));
      await vi.waitFor(() => expect(sentAudio(send)).toContain("prompt"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(sentAudio(send)).not.toContain("reply");
      expect(clientEvents(send).some((event) => String(event.text ?? "").includes("已经打开"))).toBe(false);
      await controller.close();
    });

    it("on the board, cuts the answer that went on without the prompt, and says the prompt when it is ready", async () => {
      stubWeatherFetch();
      const { controller, send, upstream, sayPrompt } = await promptDuringQuestion("embedded");
      // Past the 10 s the answer waits: it goes on, while the prompt is still being made.
      for (let frame = 0; frame < 499; frame += 1) {
        await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      }
      expect(sentAudio(send)).toHaveLength(501);
      await sayPrompt();
      await vi.waitFor(() => expect(sentAudio(send)).toContain("prompt"));
      expect(upstream.sent.some((frame) => clientFrameEvent(frame) === 513)).toBe(true);
      for (let frame = 0; frame < 5; frame += 1) {
        await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      }
      await upstream.emit("message", jsonFrame(TTS_ENDED, { reply_id: "time" }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      // Nothing of the answer after the prompt: it was cut where the prompt began.
      expect(sentAudio(send)).toEqual([...Array<string>(501).fill("reply"), "prompt"]);
      await controller.close();
    });

    it("on a phone, cuts the answer that went on without the prompt, and says the prompt when it is ready", async () => {
      stubWeatherFetch();
      const { controller, send, upstream } = await promptDuringQuestion("ios");
      for (let frame = 0; frame < 499; frame += 1) {
        await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      }
      expect(sentAudio(send)).toHaveLength(501);
      const socket = await openMaxSpeech();
      socket.emit("message", speechFrame(352, PROMPT_AUDIO));
      socket.emit("message", jsonFrame(TTS_ENDED, {}));
      await vi.waitFor(() => expect(sentAudio(send)).toContain("prompt"));
      for (let frame = 0; frame < 5; frame += 1) {
        await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      }
      await upstream.emit("message", jsonFrame(TTS_ENDED, { reply_id: "time" }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(sentAudio(send)).toEqual([...Array<string>(501).fill("reply"), "prompt"]);
      await controller.close();
    });

    it("on the board, lets a slow client take a released answer at its own pace without calling it congested", async () => {
      stubWeatherFetch();
      const session = await promptDuringQuestion("embedded");
      const { controller, send, upstream, client, sayPrompt } = session;
      // A client that has not yet taken 100 kB of what it was sent, nor anything sent from here on.
      let drained = false;
      const sentBytes = () =>
        send.mock.calls.reduce((sum, [data]) => sum + (Buffer.isBuffer(data) ? (data as Buffer).length : 0), 0);
      Object.defineProperty(client, "bufferedAmount", { get: () => (drained ? 0 : 100_000 + sentBytes()) });
      for (let frame = 0; frame < 448; frame += 1) {
        await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      }
      await sayPrompt();
      await vi.waitFor(() => expect(sentAudio(send)).toContain("reply"));
      await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      await upstream.emit("message", jsonFrame(TTS_ENDED, { reply_id: "time" }));
      const congested = () =>
        clientEvents(send).some((event) => event.type === "status" && String(event.detail).includes("网络拥塞"));
      expect(congested()).toBe(false);
      // The client catches up, and the rest goes out, in order.
      drained = true;
      await vi.waitFor(() => expect(sentAudio(send)).toEqual(["prompt", ...Array<string>(451).fill("reply")]));
      expect(congested()).toBe(false);
      await controller.close();
    });

    it("drops the held answer when the session ends", async () => {
      stubWeatherFetch();
      const { controller, send, sayPrompt } = await promptDuringQuestion("embedded");
      await controller.close();
      await sayPrompt();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sentAudio(send).filter((kind) => kind === "reply")).toEqual([]);
    });

    describe("while the released answer is still going out", () => {
      const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

      /** The client takes `room` frames of the answer, then falls behind until it is drained. */
      function backUp(session: Awaited<ReturnType<typeof promptDuringQuestion>>, room: number) {
        let drained = false;
        Object.defineProperty(session.client, "bufferedAmount", {
          get: () => (drained || sentAudio(session.send).filter((kind) => kind === "reply").length < room ? 0 : 200_000)
        });
        return () => {
          drained = true;
        };
      }

      async function releasedStory(platform: string, room: number) {
        const session = await promptDuringQuestion(platform);
        const drain = backUp(session, room);
        await session.upstream.emit(
          "message",
          jsonFrame(TTS_SENTENCE_START, { reply_id: "time", text: "山里有座庙。" })
        );
        for (let frame = 0; frame < 8; frame += 1) {
          await session.upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
        }
        await session.sayPrompt();
        await vi.waitFor(() => expect(sentAudio(session.send)).toContain("prompt"));
        await sleep(5);
        expect(sentAudio(session.send)).toEqual(["prompt", ...Array<string>(room).fill("reply")]);
        return { ...session, drain };
      }

      it.each(["embedded", "ios"])(
        "on %s, a line that does not interrupt waits for the rest of it",
        async (platform) => {
          stubWeatherFetch();
          const { controller, send, upstream, provider, drain } = await releasedStory(platform, 2);
          await upstream.emit("message", jsonFrame(TTS_ENDED, { reply_id: "time" }));
          provider.speakNavPrompt!({ text: "前方200米，左转", interrupt: false });
          if (platform === "ios") {
            await vi.waitFor(() => expect(upstreamInstances).toHaveLength(3));
            const socket = upstreamInstances[2]!;
            socket.emit("open");
            await socket.emit("message", jsonFrame(CONNECTION_STARTED, {}));
            await socket.emit("message", jsonFrame(SESSION_STARTED, {}));
            socket.emit("message", speechFrame(352, Buffer.alloc(960, 5)));
            socket.emit("message", jsonFrame(TTS_ENDED, {}));
          }
          await sleep(50);
          expect(sentAudio(send)).toEqual(["prompt", "reply", "reply"]);
          drain();
          await vi.waitFor(() => expect(sentAudio(send)).toHaveLength(12));
          expect(sentAudio(send)).toEqual(["prompt", ...Array<string>(10).fill("reply"), "other"]);
          await controller.close();
        }
      );

      it.each([
        [
          "the rider talks over it",
          async (upstream: InstanceType<typeof MockWebSocket>) => {
            await upstream.emit("message", jsonFrame(ASR_INFO, {}));
          }
        ],
        [
          "a prompt cuts it after Doubao has finished sending it",
          async (upstream: InstanceType<typeof MockWebSocket>, provider: AgentProvider) => {
            await upstream.emit("message", jsonFrame(TTS_ENDED, { reply_id: "time" }));
            provider.speakNavPrompt!({ text: "前方掉头", interrupt: true });
          }
        ],
        [
          "the upstream reconnects",
          async (upstream: InstanceType<typeof MockWebSocket>) => {
            const before = upstreamInstances.length;
            upstream.close();
            await vi.waitFor(() => expect(upstreamInstances).toHaveLength(before + 1), { timeout: 3_000 });
            const next = upstreamInstances.at(-1)!;
            next.emit("open");
            await next.emit("message", jsonFrame(CONNECTION_STARTED, {}));
            await next.emit("message", jsonFrame(SESSION_STARTED, {}));
          }
        ]
      ])(
        "shows what of it was heard when %s, and sends no more of it",
        async (_, drop) => {
          stubWeatherFetch();
          const { controller, send, upstream, provider, drain } = await releasedStory("ios", 2);
          await drop(upstream, provider);
          drain();
          await sleep(40);
          const finals = clientEvents(send).filter(
            (event) =>
              event.type === "transcript" && event.speaker === "agent" && event.final && event.text !== "前方掉头"
          );
          expect(finals.filter((event) => String(event.text).includes("现在三点"))).toHaveLength(1);
          // Of the answer, only the first sentence had begun: the second is neither shown nor kept.
          expect(finals.some((event) => String(event.text).includes("山里有座庙"))).toBe(false);
          expect(sentAudio(send).filter((kind) => kind === "reply")).toHaveLength(2);
          await controller.close();
        },
        10_000
      );

      it("tells Doubao only what was sent was heard, not what is still waiting to go out", async () => {
        stubWeatherFetch();
        vi.stubEnv("DOUBAO_PLAYBACK_SAFETY_MS", "0");
        const { controller, upstream } = await releasedStory("ios", 2);
        await sleep(150);
        await upstream.emit("message", jsonFrame(ASR_INFO, {}));
        const truncates = upstream.sent.filter((frame) => clientFrameEvent(frame) === 513).map(requestPayload);
        expect(truncates).toHaveLength(1);
        expect(truncates[0].audio_end_ms).toBeLessThanOrEqual(40);
        await controller.close();
      });
    });

    describe("sequences the interleaving generator found", () => {
      it("on a phone, a prompt whose synthesis fails only after it has expired is not shown", async () => {
        vi.useFakeTimers();
        stubWeatherFetch();
        const { controller, send, provider } = await startSession("ios");
        provider.speakNavPrompt!({ text: "前方右转", interrupt: false, expiresAt: Date.now() + 500 });
        // Max Speech opens and never answers: it gives up after 8 s.
        await vi.advanceTimersByTimeAsync(0);
        const socket = upstreamInstances[1]!;
        socket.emit("open");
        await vi.advanceTimersByTimeAsync(9_000);
        expect(clientEvents(send).some((event) => event.text === "前方右转")).toBe(false);
        await controller.close();
      });

      it("on the board, a prompt whose synthesis fails only after it has expired is not shown", async () => {
        vi.useFakeTimers();
        stubWeatherFetch();
        let fail: (pcm: Buffer | null) => void = () => undefined;
        synthesisGates.set("前方右转", new Promise<Buffer>((resolve) => (fail = resolve as never)));
        const { controller, send, provider } = await startSession("embedded");
        provider.speakNavPrompt!({ text: "前方右转", interrupt: false, expiresAt: Date.now() + 500 });
        await vi.advanceTimersByTimeAsync(2_000);
        fail(null);
        await vi.advanceTimersByTimeAsync(0);
        expect(clientEvents(send).some((event) => event.text === "前方右转")).toBe(false);
        await controller.close();
      });

      it("when the session closes, an answer none of whose audio was sent is not shown as said", async () => {
        stubWeatherFetch();
        const { controller, send } = await promptDuringQuestion("ios");
        await controller.close();
        expect(agentFinals(send).some((event) => String(event.text).includes("现在三点"))).toBe(false);
      });

      it("on the board, a prompt that cuts a held answer leaves the status that answer's end would have sent", async () => {
        stubWeatherFetch();
        const { controller, send, upstream, provider } = await promptDuringQuestion("embedded");
        await upstream.emit("message", jsonFrame(TTS_ENDED, { reply_id: "time" }));
        // A second prompt cuts the answer, still held behind the first.
        provider.speakNavPrompt!({ text: "前方掉头", interrupt: true });
        const statuses = clientEvents(send).filter((event) => event.type === "status");
        expect(statuses.at(-1)?.state).not.toBe("thinking");
        expect(statuses.at(-1)?.state).not.toBe("speaking");
        await controller.close();
      });

      it("on the board, a reroute line waits for the answer under way instead of landing in it", async () => {
        stubWeatherFetch();
        const { controller, send, upstream, provider } = await startSession("embedded");
        await riderTurn(upstream, "Max 讲个故事");
        await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "story", text: "从前有座山。" }));
        await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
        provider.speakNavLine!("已偏离路线，正在重新规划。");
        await vi.waitFor(() => expect(synthesizedText).toContain("已偏离路线，正在重新规划。"));
        await new Promise((resolve) => setTimeout(resolve, 20));
        await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
        expect(sentAudio(send)).toEqual(["reply", "reply"]);
        await upstream.emit("message", jsonFrame(TTS_ENDED, { reply_id: "story" }));
        await vi.waitFor(() => expect(sentAudio(send)).toEqual(["reply", "reply", "other"]));
        await controller.close();
      });
    });

    it("on the board, a line after a prompt whose hold the answer outgrew is said without waiting for the answer's end", async () => {
      stubWeatherFetch();
      const { controller, send, upstream, provider, sayPrompt } = await promptDuringQuestion("embedded");
      for (let frame = 0; frame < 520; frame += 1) {
        await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      }
      await sayPrompt();
      provider.speakNavLine!("已偏离路线，正在重新规划。");
      // No TtsEnded comes.
      await vi.waitFor(() => expect(sentAudio(send).slice(-2)).toEqual(["prompt", "other"]));
      await controller.close();
    });

    it("on the board, a line that does not interrupt waits at most 20 s for an answer that does not end, then cuts it", async () => {
      vi.useFakeTimers();
      stubWeatherFetch();
      const { controller, send, upstream, provider } = await startSession("embedded");
      await riderTurn(upstream, "Max 讲个长故事");
      await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "story", text: "从前有座山。" }));
      await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      provider.speakNavPrompt!({ text: "已偏离路线，正在重新规划。", interrupt: false });
      await vi.advanceTimersByTimeAsync(19_999);
      expect(synthesizedText).not.toContain("已偏离路线，正在重新规划。");
      await vi.advanceTimersByTimeAsync(1);
      expect(synthesizedText).toContain("已偏离路线，正在重新规划。");
      expect(upstream.sent.some((frame) => clientFrameEvent(frame) === 513)).toBe(true);
      expect(clientEvents(send).some((event) => event.text === "已偏离路线，正在重新规划。")).toBe(true);
      await controller.close();
    });

    it("on the board, a turn prompt waits no longer than it is worth saying, and the line behind it waits only its own wait", async () => {
      vi.useFakeTimers();
      stubWeatherFetch();
      const { controller, send, upstream, provider } = await startSession("embedded");
      await riderTurn(upstream, "Max 讲个长故事");
      await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "story", text: "从前有座山。" }));
      await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      provider.speakNavPrompt!({
        text: "前方400米，右转",
        interrupt: false,
        expiresAt: Date.now() + 3_000,
        waitMs: 3_000
      });
      provider.speakNavLine!("已重新规划路线。", { waitMs: 3_000 });
      // The turn prompt is out of date before the answer ends: dropped then, never said or shown.
      await vi.advanceTimersByTimeAsync(3_000);
      expect(synthesizedText).not.toContain("前方400米，右转");
      // The line behind it waits its own 3 s from there, and then cuts what is left of the answer.
      await vi.advanceTimersByTimeAsync(2_900);
      expect(sentAudio(send)).toEqual(["reply"]);
      await vi.advanceTimersByTimeAsync(200);
      expect(sentAudio(send)).toEqual(["reply", "other"]);
      expect(upstream.sent.some((frame) => clientFrameEvent(frame) === 513)).toBe(true);
      expect(clientEvents(send).some((event) => event.text === "前方400米，右转")).toBe(false);
      await controller.close();
    });

    it("on a phone, a line waits only its own wait for an answer that does not end", async () => {
      vi.useFakeTimers();
      stubWeatherFetch();
      const { controller, upstream, provider } = await startSession("ios");
      await riderTurn(upstream, "Max 讲个长故事");
      await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "story", text: "从前有座山。" }));
      await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      provider.speakNavPrompt!({ text: "无法重新规划路线，已停止导航。", interrupt: false, waitMs: 3_000 });
      await vi.advanceTimersByTimeAsync(10);
      const socket = await openMaxSpeech();
      socket.emit("message", speechFrame(352, PROMPT_AUDIO));
      socket.emit("message", jsonFrame(TTS_ENDED, {}));
      await vi.advanceTimersByTimeAsync(2_900);
      expect(upstream.sent.some((frame) => clientFrameEvent(frame) === 513)).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      // The answer is cut for it: the line goes.
      expect(upstream.sent.some((frame) => clientFrameEvent(frame) === 513)).toBe(true);
      await controller.close();
    });

    it("on the board, a camera answer is not held behind a line that waits for the answer under way", async () => {
      stubWeatherFetch();
      mockDescribeFrame.mockResolvedValue("前面有一辆白色的车。");
      const { controller, send, upstream, provider } = await startSession("embedded");
      await riderTurn(upstream, "Max 你能看到什么");
      const commandId = captureDeviceCommandId(send, "camera.look");
      await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "look", text: "我看看。" }));
      await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      provider.speakNavLine!("已到达目的地。", { waitMs: 8_000 });
      await vi.waitFor(() => expect(synthesizedText).toContain("已到达目的地。"));
      await controller.handleMessage(
        Buffer.from(JSON.stringify({ type: "camera.frame", commandId, image: "AAAA" })),
        false
      );
      // The answer to what the rider asked cuts Doubao's and is said; the arrival, its wait over, after it.
      await vi.waitFor(() => expect(synthesizedText).toContain("前面有一辆白色的车。"));
      await vi.waitFor(() => expect(sentAudio(send)).toEqual(["reply", "other", "other"]));
      expect(synthesizedText.indexOf("前面有一辆白色的车。")).toBeGreaterThan(
        synthesizedText.indexOf("已到达目的地。")
      );
      await controller.close();
    });
  });

  it("keeps as heard only the sentences whose audio had begun to play, also when the reply waited for the wake decision", async () => {
    stubWeatherFetch();
    let clock = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const { controller, send, upstream, provider } = await startSession("ios");
    await upstream.emit("message", jsonFrame(ASR_INFO, {}));
    await upstream.emit("message", jsonFrame(ASR_RESPONSE, { results: [{ text: "讲个故事" }] }));
    // Doubao answers before the name is heard: its audio waits for the decision.
    await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "story", text: "从前有座山。" }));
    for (let frame = 0; frame < 25; frame += 1) await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
    await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "story", text: "山里有座庙。" }));
    for (let frame = 0; frame < 25; frame += 1) await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
    expect(modelAudioSent(send)).toBe(0);
    await upstream.emit("message", jsonFrame(ASR_RESPONSE, { results: [{ text: "Max 讲个故事" }] }));
    await upstream.emit("message", jsonFrame(ASR_ENDED, {}));
    expect(modelAudioSent(send)).toBe(50);
    // 200 ms of it played (past the playback margin): the second sentence starts 500 ms in.
    clock += 550;
    provider.speakNavPrompt!({ text: "前方右转", interrupt: true });
    // The prompt itself is shown once it is said.
    expect(agentFinals(send).map((event) => event.text)).toEqual(["从前有座山。"]);
    await controller.close();
  });

  it("after a reconnect, an interrupting prompt has no reply of the old session to cut", async () => {
    stubWeatherFetch();
    const { controller, upstream, provider } = await startSession("ios");
    await riderTurn(upstream, "Max 讲个故事");
    await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "story", text: "从前有座山。" }));
    await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
    upstream.emit("close");
    await vi.waitFor(() => expect(upstreamInstances).toHaveLength(2), { timeout: 3_000 });
    const next = upstreamInstances[1]!;
    next.emit("open");
    await next.emit("message", jsonFrame(CONNECTION_STARTED, {}));
    await next.emit("message", jsonFrame(SESSION_STARTED, {}));

    provider.speakNavPrompt!({ text: "前方右转", interrupt: true });
    // Nothing of the old session's reply is the new session's to truncate.
    expect(next.sent.some((frame) => clientFrameEvent(frame) === 513)).toBe(false);
    await controller.close();
  });

  it("takes audio for the old reply's only while it comes in one burst after the barge-in", async () => {
    stubWeatherFetch();
    let clock = 10_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const { controller, send, upstream } = await startSession("embedded");
    await riderTurn(upstream, "Max 讲个故事");
    await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "story", text: "从前有座山。" }));
    await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
    await upstream.emit("message", jsonFrame(ASR_INFO, {}));
    clock += 100;
    await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
    clock += 300;
    await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
    expect(modelAudioSent(send)).toBe(1);
    // After a pause, audio with no text in front of it and before the turn has ended is not the old reply's.
    clock += 600;
    await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
    await upstream.emit("message", jsonFrame(ASR_RESPONSE, { results: [{ text: "Max 现在几点" }] }));
    await upstream.emit("message", jsonFrame(ASR_ENDED, {}));
    await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "time", text: "现在三点。" }));
    await upstream.emit("message", jsonFrame(TTS_ENDED, { reply_id: "time" }));
    expect(modelAudioSent(send)).toBe(2);
    await controller.close();
  });

  it("on a phone, the rider's next turn neither deletes the reply the relay cut nor truncates it again", async () => {
    stubWeatherFetch();
    const { controller, upstream, provider } = await startSession("ios");
    await riderTurn(upstream, "Max 讲个故事");
    await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "story", text: "从前有座山。" }));
    await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
    provider.speakNavPrompt!({ text: "前方右转", interrupt: true });
    await upstream.emit("message", jsonFrame(ASR_INFO, {}));

    expect(upstream.sent.filter((frame) => clientFrameEvent(frame) === 514)).toHaveLength(0);
    expect(upstream.sent.filter((frame) => clientFrameEvent(frame) === 513)).toHaveLength(1);
    await controller.close();
  });

  it.each(["embedded", "ios"])(
    "on %s, a cut reply's caption is finished at what had begun to be heard",
    async (platform) => {
      stubWeatherFetch();
      const { controller, send, upstream, provider } = await startSession(platform);
      await riderTurn(upstream, "Max 讲个故事");
      await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "story", text: "从前有座山。" }));
      await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
      // The next sentence is on its way, and none of it has been heard yet.
      await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "story", text: "山里有座庙。" }));
      provider.speakNavPrompt!({ text: "前方右转", interrupt: true });

      expect(agentFinals(send)[0]).toMatchObject({ text: "从前有座山。" });
      await controller.close();
    }
  );

  it.each(["embedded", "ios"])(
    "on %s, a cut reply none of whose audio was sent keeps the caption it was shown, finished and not spoken",
    async (platform) => {
      stubWeatherFetch();
      const { controller, send, upstream, provider } = await startSession(platform);
      await riderTurn(upstream, "Max 讲个故事");
      await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "story", text: "从前有座山。" }));
      provider.speakNavPrompt!({ text: "前方右转", interrupt: true });

      // None of it was heard: nothing more of it is shown, and the client does not say it. The caption
      // already on screen is not left unfinished.
      const story = agentFinals(send).filter((event) => String(event.text).includes("从前有座山"));
      expect(story).toEqual([expect.objectContaining({ text: "从前有座山。", useBrowserSpeech: false })]);
      await controller.close();
    }
  );

  it.each(["embedded", "ios"])(
    "on %s, an answer talked over before any of its audio went out keeps the caption it was shown, finished and not spoken",
    async (platform) => {
      stubWeatherFetch();
      const { controller, send, upstream } = await startSession(platform);
      await riderTurn(upstream, "Max 讲个故事");
      await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "story", text: "从前有座山。" }));
      await upstream.emit("message", jsonFrame(ASR_INFO, {}));

      const story = agentFinals(send).filter((event) => String(event.text).includes("从前有座山"));
      expect(story).toEqual([expect.objectContaining({ text: "从前有座山。", useBrowserSpeech: false })]);
      await controller.close();
    }
  );

  it("a failed device result keeps its honest line: the model's own claim never replaces it", async () => {
    stubWeatherFetch();
    const { controller, send, upstream } = await startSession("ios");
    await riderTurn(upstream, "Max 打开手电筒");
    const commandId = captureDeviceCommandId(send, "torch.set");
    await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "torch", text: "好的，" }));
    await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
    await controller.handleMessage(
      Buffer.from(JSON.stringify({ type: "device.result", commandId, status: "failed", reason: "unsupported" })),
      false
    );
    await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { reply_id: "torch", text: "手电筒已经打开了。" }));
    await upstream.emit("message", speechFrame(TTS_RESPONSE, MODEL_AUDIO));
    await upstream.emit("message", jsonFrame(TTS_ENDED, { reply_id: "torch" }));

    const finals = agentFinals(send);
    const honest = finals.find((event) => event.text === "手电筒操作没成功。");
    expect(honest).toBeDefined();
    expect(finals.map((event) => event.text)).toEqual(["好的，", "手电筒操作没成功。"]);
    // Nothing else lands on the honest line's turn afterwards.
    const onHonestTurn = clientEvents(send).filter((event) => event.turnId === honest!.turnId);
    expect(onHonestTurn).toHaveLength(1);
    expect(clientEvents(send).some((event) => String(event.text ?? "").includes("已经打开"))).toBe(false);
    expect(modelAudioSent(send)).toBe(1);
    await controller.close();
  });
});

describe("the board in English", () => {
  it("says the relay's route lines in English, as it shows them", async () => {
    stubWeatherFetch();
    const { controller, send, provider } = await startSession("embedded", "female", "en");
    provider.speakNavPrompt!({ text: "已到达目的地。", interrupt: false });
    provider.speakNavLine!("已到达目的地。");
    await vi.waitFor(() => expect(synthesizedText).toEqual(["You have arrived.", "You have arrived."]));
    const agent = clientEvents(send).filter((event) => event.type === "transcript" && event.speaker === "agent");
    expect(agent.map((event) => event.text)).toEqual(["You have arrived.", "You have arrived."]);
    await controller.close();
  });
});

describe.each(["ios", "android", "web"])("%s in English", (platform) => {
  it("speaks turn prompts in the session's language, as it does the relay's other route lines", async () => {
    stubWeatherFetch();
    const { controller, send, provider } = await startSession(platform, "female", "en");
    provider.speakNavPrompt!({ text: "前方150米，右转进入南京东路", interrupt: false });
    provider.speakNavPrompt!({ text: "已到达目的地。", interrupt: false });
    const agent = () =>
      clientEvents(send)
        .filter((event) => event.type === "transcript" && event.speaker === "agent")
        .map((event) => event.text);
    const socket = await openMaxSpeech();
    expect(socket.sent.filter((f) => clientFrameEvent(f) === 300).map(requestPayload)).toEqual([
      { content: "In 150 metres, turn right onto 南京东路" }
    ]);
    // Each is shown as it is said.
    socket.emit("message", speechFrame(352, Buffer.alloc(960, 9)));
    socket.emit("message", jsonFrame(TTS_ENDED, {}));
    await vi.waitFor(() => expect(agent()).toEqual(["In 150 metres, turn right onto 南京东路"]));
    await vi.waitFor(() => expect(upstreamInstances).toHaveLength(3));
    const second = upstreamInstances[2]!;
    second.emit("open");
    await second.emit("message", jsonFrame(CONNECTION_STARTED, {}));
    await second.emit("message", jsonFrame(SESSION_STARTED, {}));
    second.emit("message", speechFrame(352, Buffer.alloc(960, 9)));
    second.emit("message", jsonFrame(TTS_ENDED, {}));
    await vi.waitFor(() => expect(agent()).toEqual(["In 150 metres, turn right onto 南京东路", "You have arrived."]));
    await controller.close();
  });
});

describe("what the wearer asks of the device, as they say it (the torch that would not go off)", () => {
  const commands = (send: ReturnType<typeof vi.fn>) =>
    clientEvents(send).filter((event) => event.type === "device.command");
  const agentLines = (send: ReturnType<typeof vi.fn>) =>
    clientEvents(send)
      .filter((event) => event.type === "transcript" && event.speaker === "agent" && event.final)
      .map((event) => event.text);
  async function torchOn(
    controller: AgentSessionController,
    upstream: InstanceType<typeof MockWebSocket>,
    send: ReturnType<typeof vi.fn>
  ) {
    await riderTurn(upstream, "Max 能帮我打开灯吗?");
    const commandId = captureDeviceCommandId(send, "torch.set");
    await controller.handleMessage(
      Buffer.from(JSON.stringify({ type: "device.result", commandId, status: "ok" })),
      false
    );
  }

  it.each(["Max 能帮我把手电筒关吗?", "Max turn it off.", "Max 好嘞,那你现在帮我把它关。"])(
    "turns the torch off for %s",
    async (words) => {
      stubWeatherFetch();
      const { controller, send, upstream } = await startSession("android");
      await torchOn(controller, upstream, send);
      await riderTurn(upstream, words);
      expect(commands(send).map((event) => event.args)).toEqual([{ on: true }, { on: false }]);
      await controller.close();
    }
  );

  it("never carries out what only the reply said, and says it was not done", async () => {
    stubWeatherFetch();
    const { controller, send, upstream } = await startSession("android");
    await riderTurn(upstream, "Max 别关手电筒");
    await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { text: "好的,正在关闭手电筒,马上就好。" }));
    expect(commands(send)).toEqual([]);
    expect(agentLines(send)).toContain("我刚才没有真的执行这个操作，请再说一遍。");
    await controller.close();
  });

  it("says a claimed action was not done when nobody asked for one", async () => {
    stubWeatherFetch();
    const { controller, send, upstream } = await startSession("android");
    await riderTurn(upstream, "Max 今天风好大");
    await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { text: "好的,正在帮你拨打电话给妈妈。" }));
    expect(commands(send)).toEqual([]);
    expect(agentLines(send)).toContain("我刚才没有真的执行这个操作，请再说一遍。");
    expect(agentLines(send)).not.toContain("好的,正在帮你拨打电话给妈妈。");
    await controller.close();
  });

  it("leaves the reply alone when the words sent the command", async () => {
    stubWeatherFetch();
    const { controller, send, upstream } = await startSession("android");
    await riderTurn(upstream, "Max 关闭手电筒");
    await upstream.emit("message", jsonFrame(TTS_SENTENCE_START, { text: "好的,正在关闭手电筒。" }));
    expect(commands(send)).toHaveLength(1);
    expect(agentLines(send)).not.toContain("我刚才没有真的执行这个操作，请再说一遍。");
    await controller.close();
  });
});

describe("doubao navigation to a saved place", () => {
  // A user the relay remembers: the id their own product put in the session token.
  const remembered = (): AgentSessionHooks => ({ deviceRegistrationAuthorized: false, tokenGrant: { userId: "u-1" } });
  const remember = () =>
    setAssistantProfileForTests(
      assistantProfileFrom({ device: "motorcycle-helmet", conversation: { rememberUsers: true } })
    );
  const navigationCommands = (send: ReturnType<typeof vi.fn>) =>
    clientEvents(send).filter((event) => event.type === "device.command" && event.action === "navigation.start");
  const agentLines = (send: ReturnType<typeof vi.fn>) =>
    clientEvents(send)
      .filter((event) => event.type === "transcript" && event.speaker === "agent")
      .map((event) => event.text);

  it("asks for the address and sends nothing while home is unknown, then navigates to what was said", async () => {
    stubWeatherFetch();
    remember();
    const { controller, send, upstream } = await startSession("ios", "female", undefined, remembered());

    await riderTurn(upstream, "Max 带我回家");
    expect(navigationCommands(send)).toEqual([]);
    expect(agentLines(send)).toContain("我还不知道你家在哪里。告诉我，比如“我家在某某路”，我就记住。");

    // Said later in the same conversation, so it counts.
    await riderTurn(upstream, "我家在浦东世纪大道100号");
    await riderTurn(upstream, "Max 带我回家");
    const [command] = navigationCommands(send);
    expect(command).toMatchObject({ args: { query: "浦东世纪大道100号" } });
    expect(command!.args).not.toHaveProperty("place");

    await controller.handleMessage(
      Buffer.from(JSON.stringify({ type: "device.result", commandId: command!.commandId, status: "ok" })),
      false
    );
    expect(agentLines(send)).toContain("好的，导航回家。");
    expect(agentLines(send).some((line) => String(line).includes("世纪大道"))).toBe(false);
    await controller.close();
  });

  it("asks in English, and never promises to remember for an anonymous session", async () => {
    stubWeatherFetch();
    remember();
    const remembering = await startSession("ios", "female", "en", remembered());
    await riderTurn(remembering.upstream, "Max, take me home");
    expect(navigationCommands(remembering.send)).toEqual([]);
    expect(agentLines(remembering.send)).toContain(
      "I don't know where your home is yet. Tell me, for example “my home is on Main Street”, and I'll remember it."
    );
    await remembering.controller.close();

    const anonymous = await startSession("ios");
    await riderTurn(anonymous.upstream, "Max 导航去公司");
    expect(navigationCommands(anonymous.send)).toEqual([]);
    expect(agentLines(anonymous.send)).toContain("我不知道你公司在哪里。请直接说地址，比如“导航到某某路”。");
    await anonymous.controller.close();
  });

  it("still sends a named destination as spoken, and ignores talk of home", async () => {
    stubWeatherFetch();
    const { controller, send, upstream } = await startSession("ios");
    await riderTurn(upstream, "Max 我想回家了");
    expect(navigationCommands(send)).toEqual([]);
    await riderTurn(upstream, "Max 导航到外滩");
    expect(navigationCommands(send)[0]).toMatchObject({ args: { query: "外滩" } });
    await controller.close();
  });
});
