// @vitest-environment node
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../src/components/LanguageToggle";
import { useHelmetAgent, type HelmetAgent } from "../src/hooks/useHelmetAgent";

// When the web app asks for WebRTC: the viewer's choice, what the relay offers, and the minute after a failure.
// The connections themselves are in tests/agent-socket.test.ts and, for real, browser-tests/webrtc.spec.ts.

const order = vi.hoisted(() => [] as string[]);
const audio = vi.hoisted(() => ({
  playPcm16: vi.fn(),
  playStream: vi.fn(),
  stopStream: vi.fn(),
  stopAgentSpeech: vi.fn(),
  dropReplyAudio: vi.fn(),
  speak: vi.fn(),
  speakWarning: vi.fn(),
  ensurePlaybackContext: vi.fn(async () => true),
  closePlayback: vi.fn()
}));
const mic = vi.hoisted(() => ({
  voiceLevel: 0,
  packetStats: {},
  audioProcessing: {},
  readAudioProcessing: () => ({}),
  getMicTrack: () => undefined,
  setPacketStats: vi.fn(),
  ensureMic: vi.fn(async () => void order.push("mic")),
  releaseMic: vi.fn(),
  setTrackEnabled: vi.fn(),
  resetFrameWindow: vi.fn()
}));
vi.mock("../src/hooks/useAudioPlayback", () => ({ useAudioPlayback: () => audio }));
vi.mock("../src/hooks/useMicCapture", () => ({ useMicCapture: () => mic }));

type WebRtc = { onUnavailable: () => void } | undefined;
const asked = vi.hoisted(() => [] as WebRtc[]);
class Socket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static last: Socket;
  /** Connections that are still being made. */
  static stalled = false;
  readyState = Socket.CONNECTING;
  constructor() {
    super();
    Socket.last = this;
    if (Socket.stalled) return;
    queueMicrotask(() => {
      this.readyState = Socket.OPEN;
      this.dispatchEvent(new Event("open"));
    });
  }
  send() {}
  close() {
    this.readyState = Socket.CLOSED;
    queueMicrotask(() => this.dispatchEvent(Object.assign(new Event("close"), { code: 1000 })));
  }
  drop() {
    this.readyState = Socket.CLOSED;
    this.dispatchEvent(Object.assign(new Event("close"), { code: 1006 }));
  }
}
vi.mock("../src/lib/agent-socket", async (original) => ({
  ...(await original<typeof import("../src/lib/agent-socket")>()),
  createAgentSocket: (webRtc: WebRtc) => {
    order.push("socket");
    asked.push(webRtc);
    return new Socket();
  }
}));

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let renderer: ReactTestRenderer | undefined;
let agent: HelmetAgent;
let stored: Record<string, string>;
let health: Record<string, unknown>;
function Harness() {
  agent = useHelmetAgent();
  return null;
}
async function mount() {
  await act(async () => {
    renderer = create(
      <LanguageProvider>
        <Harness />
      </LanguageProvider>
    );
  });
  await advance(10);
}
async function advance(milliseconds: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
  });
}
const start = () => act(async () => agent.startMic());

beforeEach(() => {
  vi.useFakeTimers();
  order.length = 0;
  asked.length = 0;
  Socket.stalled = false;
  mic.releaseMic.mockClear();
  stored = {};
  health = { provider: "mock", capabilities: {}, webrtc: true };
  const localStorage = {
    getItem: (key: string) => stored[key] ?? null,
    setItem: (key: string, value: string) => void (stored[key] = value),
    removeItem: (key: string) => void delete stored[key]
  };
  vi.stubGlobal("window", {
    location: { protocol: "http:", host: "localhost", search: "" },
    localStorage,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  });
  vi.stubGlobal("document", { hidden: false, documentElement: {}, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("navigator", { language: "en-US" });
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(health)));
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the connection chosen in the web app's settings", () => {
  it("is the WebSocket until the viewer chooses WebRTC, which is kept", async () => {
    await mount();
    expect(agent.transport).toBe("websocket");
    await start();
    expect(asked).toEqual([undefined]);
    // A live session moves over at once.
    await act(async () => agent.setTransport("webrtc"));
    expect(asked).toHaveLength(2);
    expect(asked[1]).toBeDefined();
    expect(JSON.parse(stored["max.settings.v1"]!)).toMatchObject({ transport: "webrtc" });

    await act(async () => agent.setTransport("websocket"));
    expect(asked[2]).toBeUndefined();
    expect(JSON.parse(stored["max.settings.v1"]!)).not.toHaveProperty("transport");
  });

  it("opens the microphone before WebRTC connects, and after the WebSocket", async () => {
    await mount();
    await start();
    expect(order).toEqual(["socket", "mic"]);
    act(() => agent.stopMic());
    act(() => agent.disconnect());
    order.length = 0;
    await act(async () => agent.setTransport("webrtc"));
    await start();
    expect(order.slice(0, 2)).toEqual(["mic", "socket"]);
  });

  it("does not ask a relay that has WebRTC off", async () => {
    health.webrtc = false;
    await mount();
    await act(async () => agent.setTransport("webrtc"));
    await start();
    expect(asked).toEqual([undefined]);
  });

  it("starts over the WebSocket when the viewer changes to it while WebRTC is still connecting", async () => {
    await mount();
    await act(async () => agent.setTransport("webrtc"));
    Socket.stalled = true;
    act(() => void agent.startMic());
    await advance(2_500);
    expect(agent.listening).toBe(false);
    Socket.stalled = false;
    await act(async () => agent.setTransport("websocket"));
    await advance(10);
    expect(asked[1]).toBeUndefined();
    expect(agent.listening).toBe(true);
    expect(agent.notice).toBeNull();
  });

  it("lets go of the microphone it opened first when no connection can be made", async () => {
    await mount();
    await act(async () => agent.setTransport("webrtc"));
    Socket.stalled = true;
    act(() => void agent.startMic());
    await advance(20_000);
    expect(agent.listening).toBe(false);
    expect(agent.notice).toMatchObject({ kind: "error" });
    expect(mic.releaseMic).toHaveBeenCalled();
  });

  it("leaves WebRTC alone for a minute after it could not connect, then tries it again", async () => {
    await mount();
    await act(async () => agent.setTransport("webrtc"));
    await start();
    act(() => asked[0]!.onUnavailable());
    act(() => Socket.last.drop());
    await advance(1_500);
    expect(asked).toHaveLength(2);
    expect(asked[1]).toBeUndefined();
    await advance(60_000);
    act(() => Socket.last.drop());
    await advance(1_500);
    expect(asked).toHaveLength(3);
    expect(asked[2]).toBeDefined();
  });
});
