import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider, useLanguage } from "../src/components/LanguageToggle";
import { VoiceNotice } from "../src/components/VoiceNotice";
import { VoiceStateReadout } from "../src/components/VisorVisual";
import { useHelmetAgent, type HelmetAgent } from "../src/hooks/useHelmetAgent";
import type { Language } from "../src/lib/i18n";

// Only audio I/O is replaced; the session hook, its socket handling and the notice line are real.
const audio = vi.hoisted(() => ({
  playPcm16: vi.fn(),
  stopAgentSpeech: vi.fn(),
  dropReplyAudio: vi.fn(),
  speak: vi.fn(),
  speakWarning: vi.fn(),
  ensurePlaybackContext: vi.fn(async () => true),
  closePlayback: vi.fn()
}));
const capture = vi.hoisted(() => ({
  voiceLevel: 0,
  packetStats: {},
  audioProcessing: {},
  readAudioProcessing: () => ({}),
  setPacketStats: vi.fn(),
  ensureMic: vi.fn(async () => {}),
  releaseMic: vi.fn(),
  setTrackEnabled: vi.fn(),
  resetFrameWindow: vi.fn()
}));
vi.mock("../src/hooks/useAudioPlayback", () => ({ useAudioPlayback: () => audio }));
vi.mock("../src/hooks/useMicCapture", () => ({ useMicCapture: () => capture }));

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
type JsonEvent = Record<string, unknown>;
class Socket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: Socket[] = [];
  readyState = Socket.CONNECTING;
  sent: JsonEvent[] = [];
  constructor() {
    super();
    Socket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = Socket.OPEN;
      this.dispatchEvent(new Event("open"));
    });
  }
  send(data: string) {
    const event = JSON.parse(data) as JsonEvent;
    this.sent.push(event);
    if (event.type === "session.start")
      queueMicrotask(() =>
        this.dispatchEvent(
          new MessageEvent("message", {
            data: JSON.stringify({ type: "session.started", provider: "mock", mode: "mock", capabilities: {} })
          })
        )
      );
  }
  receive(event: JsonEvent) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
  }
  close() {
    this.readyState = Socket.CLOSING;
    queueMicrotask(() => {
      this.readyState = Socket.CLOSED;
      this.dispatchEvent(new Event("close"));
    });
  }
}

let renderer: ReactTestRenderer | undefined;
let agent: HelmetAgent;
let setLanguage: (language: Language) => void;
function Harness() {
  agent = useHelmetAgent();
  setLanguage = useLanguage().setLanguage;
  return (
    <VoiceStateReadout
      connected={false}
      turnState="idle"
      sessionState="inactive"
      notice={<VoiceNotice notice={agent.notice} />}
    />
  );
}
const alerts = () =>
  renderer!.root
    .findAll((node) => typeof node.type === "string" && node.props.role === "alert")
    .map((node) => node.children.join(""));

beforeEach(() => {
  vi.useFakeTimers();
  Socket.instances = [];
  vi.stubGlobal("window", {
    location: { protocol: "http:", host: "localhost", search: "" },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  });
  vi.stubGlobal("document", { hidden: false, addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal("navigator", { language: "en-US" });
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ provider: "mock", capabilities: {} })));
  capture.ensureMic.mockReset();
  capture.ensureMic.mockResolvedValue(undefined);
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function render() {
  await act(async () => {
    renderer = create(
      <LanguageProvider>
        <Harness />
      </LanguageProvider>
    );
  });
}

describe("the voice screen says why a session failed", () => {
  it("shows an error the relay sends, in the relay's words", async () => {
    await render();
    expect(alerts()).toEqual([]);
    await act(async () => {
      await agent.startMic();
    });
    act(() => Socket.instances[0]!.receive({ type: "error", message: "Voice minutes used up for this month." }));

    expect(alerts()).toEqual(["Voice minutes used up for this month."]);
  });

  it.each([
    ["zh-CN", "无法使用麦克风。请在浏览器中允许麦克风权限，并检查设备后重试。"],
    ["en-US", "Microphone unavailable. Allow microphone access in your browser, check your device, then try again."]
  ] as const)("shows a denied microphone in %s", async (language, text) => {
    await render();
    await act(async () => setLanguage(language));
    capture.ensureMic.mockRejectedValueOnce(new DOMException("Permission denied", "NotAllowedError"));
    await act(async () => {
      await agent.startMic();
    });

    expect(agent.listening).toBe(false);
    expect(alerts()).toEqual([text]);
  });

  it("clears the notice when a new session starts", async () => {
    await render();
    capture.ensureMic.mockRejectedValueOnce(new DOMException("Permission denied", "NotAllowedError"));
    await act(async () => {
      await agent.startMic();
    });
    expect(alerts()).toHaveLength(1);

    await act(async () => {
      await agent.startMic();
    });
    expect(agent.listening).toBe(true);
    expect(alerts()).toEqual([]);
  });

  it("shows the usage limit close in English", async () => {
    await render();
    await act(async () => setLanguage("en-US"));
    await act(async () => {
      await agent.startMic();
    });
    act(() => {
      const socket = Socket.instances[0]!;
      socket.readyState = Socket.CLOSED;
      socket.dispatchEvent(Object.assign(new Event("close"), { code: 4003 }));
    });

    expect(alerts()).toEqual(["Your voice minutes are used up, so hands-free cannot start for now."]);
  });
});
