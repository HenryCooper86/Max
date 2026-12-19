// @vitest-environment node
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../src/components/LanguageToggle";
import { useHelmetAgent, type HelmetAgent } from "../src/hooks/useHelmetAgent";

// The text chat of the web app: one socket and session class, started with modality "text".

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
  ensureMic: vi.fn(async () => undefined),
  releaseMic: vi.fn(),
  setTrackEnabled: vi.fn(),
  resetFrameWindow: vi.fn()
}));
vi.mock("../src/hooks/useAudioPlayback", () => ({ useAudioPlayback: () => audio }));
vi.mock("../src/hooks/useMicCapture", () => ({ useMicCapture: () => mic }));

class Socket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static all: Socket[] = [];
  readyState = Socket.CONNECTING;
  binaryType = "blob";
  sent: Array<Record<string, unknown>> = [];
  constructor() {
    super();
    Socket.all.push(this);
    queueMicrotask(() => {
      if (this.readyState !== Socket.CONNECTING) return;
      this.readyState = Socket.OPEN;
      this.dispatchEvent(new Event("open"));
    });
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = Socket.CLOSED;
    queueMicrotask(() => this.dispatchEvent(Object.assign(new Event("close"), { code: 1000 })));
  }
  receive(event: Record<string, unknown>) {
    this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(event) }));
  }
  /** The relay or the network ends the connection. */
  end(code: number) {
    this.readyState = Socket.CLOSED;
    this.dispatchEvent(Object.assign(new Event("close"), { code }));
  }
  types() {
    return this.sent.map((message) => message.type);
  }
}
vi.mock("../src/lib/agent-socket", async (original) => ({
  ...(await original<typeof import("../src/lib/agent-socket")>()),
  createAgentSocket: () => new Socket()
}));

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let renderer: ReactTestRenderer | undefined;
let agent: HelmetAgent;
let health: Record<string, unknown>;
const documentListeners = new Map<string, Set<() => void>>();
const documentState = { hidden: false };
function Harness() {
  agent = useHelmetAgent();
  return null;
}
async function advance(milliseconds: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
  });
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
const textStarted = { type: "session.started", provider: "mock", mode: "mock", modality: "text", resume: "r-1" };
const textCaps = { serverVad: false, synthesizedAudio: false, transcriptEvents: true, textInput: true };
const started = (extra: Record<string, unknown> = {}) => ({ ...textStarted, capabilities: textCaps, ...extra });
const transcript = (
  speaker: string,
  text: string,
  final: boolean,
  turnId = speaker === "rider" ? "u1" : "a1",
  deliveryId = speaker === "rider" ? "ud1" : "ad1"
) => ({
  type: "transcript",
  speaker,
  text,
  final,
  turnId,
  deliveryId
});
const last = () => Socket.all.at(-1)!;
const send = (text: string) => {
  let taken = false;
  act(() => {
    taken = agent.sendChat(text);
  });
  return taken;
};
const receive = (socket: Socket, event: Record<string, unknown>) => act(() => socket.receive(event));

beforeEach(() => {
  vi.useFakeTimers();
  Socket.all = [];
  documentState.hidden = false;
  documentListeners.clear();
  Object.values(audio).forEach((fn) => "mockClear" in fn && fn.mockClear());
  health = { provider: "mock", capabilities: {}, textChat: true };
  const stored: Record<string, string> = {};
  vi.stubGlobal("window", {
    location: { protocol: "http:", host: "localhost", search: "" },
    localStorage: {
      getItem: (key: string) => stored[key] ?? null,
      setItem: (key: string, value: string) => void (stored[key] = value),
      removeItem: (key: string) => void delete stored[key]
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  });
  vi.stubGlobal("document", {
    get hidden() {
      return documentState.hidden;
    },
    documentElement: {},
    addEventListener: (type: string, listener: () => void) => {
      if (!documentListeners.has(type)) documentListeners.set(type, new Set());
      documentListeners.get(type)!.add(listener);
    },
    removeEventListener: (type: string, listener: () => void) => void documentListeners.get(type)?.delete(listener)
  });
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

describe("a text chat on the web page", () => {
  it("does not connect until something is sent, then connects, starts a text session and flushes once", async () => {
    await mount();
    expect(Socket.all).toHaveLength(0);
    expect(agent.health?.textChat).toBe(true);

    expect(send("  hello  ")).toBe(true);
    await advance(10);
    const socket = last();
    expect(Socket.all).toHaveLength(1);
    const start = socket.sent[0]!;
    expect(start).toMatchObject({
      type: "session.start",
      modality: "text",
      sampleRate: 16000,
      channels: 1,
      platform: "web"
    });
    // Waiting for the relay's session.started: nothing else has gone out.
    expect(socket.types()).toEqual(["session.start"]);
    expect(agent.chatTurn).toMatchObject({ text: "hello", phase: "connecting" });

    receive(socket, started());
    expect(socket.sent.filter((message) => message.type === "text.input")).toEqual([
      { type: "text.input", text: "hello" }
    ]);
    expect(agent.chatTurn?.phase).toBe("sent");
    expect(agent.textConnected).toBe(true);
  });

  it("tells the relay where the user is when location is allowed already, and never asks for it", async () => {
    const getCurrentPosition = vi.fn((found: (position: unknown) => void) =>
      found({ coords: { latitude: 39.9, longitude: 116.4 } })
    );
    const allow = (state: string) =>
      vi.stubGlobal("navigator", {
        language: "en-US",
        geolocation: { getCurrentPosition },
        permissions: { query: async () => ({ state, addEventListener() {}, removeEventListener() {} }) }
      });
    const chat = async () => {
      await mount();
      send("weather?");
      await advance(10);
      receive(last(), started());
      await advance(10);
      return last().sent.filter((message) => message.type === "location.update");
    };
    allow("prompt");
    expect(await chat()).toEqual([]);
    expect(getCurrentPosition).not.toHaveBeenCalled();
    act(() => renderer?.unmount());
    allow("granted");
    expect(await chat()).toEqual([{ type: "location.update", lat: 39.9, lon: 116.4 }]);
  });

  it("looks for the user again with the next message while it does not know where they are", async () => {
    let position: { coords: { latitude: number; longitude: number } } | null = null;
    const getCurrentPosition = vi.fn((found: (value: unknown) => void, failed: () => void) =>
      position ? found(position) : failed()
    );
    vi.stubGlobal("navigator", {
      language: "en-US",
      geolocation: { getCurrentPosition },
      permissions: { query: async () => ({ state: "granted", addEventListener() {}, removeEventListener() {} }) }
    });
    const ask = async (text: string, turn: number) => {
      expect(send(text)).toBe(true);
      await advance(10);
      if (turn === 1) receive(last(), started());
      await advance(10);
      receive(last(), transcript("rider", text, true, `u${turn}`, `ud${turn}`));
      receive(last(), transcript("agent", "OK", true, `a${turn}`, `ad${turn}`));
    };
    const updates = () => last().sent.filter((message) => message.type === "location.update");
    await mount();
    await ask("weather here?", 1);
    expect(getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(updates()).toEqual([]);

    // Location is switched on while the chat stays open.
    position = { coords: { latitude: 39.9, longitude: 116.4 } };
    await ask("and now?", 2);
    expect(updates()).toEqual([{ type: "location.update", lat: 39.9, lon: 116.4 }]);

    await ask("thanks", 3);
    expect(getCurrentPosition).toHaveBeenCalledTimes(2);
    expect(updates()).toHaveLength(1);
    expect(Socket.all).toHaveLength(1);
  });

  it("never starts audio: no mic, no audio.start, no playback context, no auto speech", async () => {
    await mount();
    send("hi");
    await advance(10);
    const socket = last();
    receive(socket, started());
    receive(socket, transcript("rider", "hi", true));
    receive(socket, transcript("agent", "Hello there", false));
    receive(socket, { ...transcript("agent", "Hello there", true), useBrowserSpeech: true });

    expect(socket.types()).not.toContain("audio.start");
    expect(mic.ensureMic).not.toHaveBeenCalled();
    expect(audio.ensurePlaybackContext).not.toHaveBeenCalled();
    expect(audio.speak).not.toHaveBeenCalled();
    expect(agent.listening).toBe(false);
    // Not a voice session: the voice state stays as it was.
    expect(agent.connected).toBe(false);
    expect(agent.connectionState).toBe("offline");
    expect(agent.transcript.map((item) => item.text)).toEqual(["hi", "Hello there"]);
    expect(agent.chatTurn).toBeNull();
  });

  it("shows the relay's echo as the user's line and the turn waits until the answer is final", async () => {
    await mount();
    send("hi");
    await advance(10);
    const socket = last();
    receive(socket, started());
    receive(socket, transcript("rider", "hi", true));
    expect(agent.chatTurn?.phase).toBe("echoed");
    receive(socket, transcript("agent", "Hel", false));
    expect(agent.chatTurn?.phase).toBe("echoed");
    receive(socket, transcript("agent", "Hello", true));
    expect(agent.chatTurn).toBeNull();
    expect(agent.transcript.filter((item) => item.speaker === "rider")).toHaveLength(1);
  });

  it("closes the socket and says so when the relay answers without modality text", async () => {
    await mount();
    send("hi");
    await advance(10);
    const socket = last();
    receive(socket, { type: "session.started", provider: "mock", mode: "mock", capabilities: textCaps });
    expect(socket.readyState).toBe(Socket.CLOSED);
    expect(socket.types()).not.toContain("text.input");
    expect(agent.chatNotice).toEqual({ kind: "error", key: "chat.notice.unavailable" });
    expect(agent.chatTurn).toBeNull();
    expect(agent.takeUnsentDraft()).toBe("hi");
    await advance(10);
    expect(Socket.all).toHaveLength(1);
  });

  it("goes quiet on the idle close (4001) and the next send reconnects with the resume id", async () => {
    await mount();
    send("one");
    await advance(10);
    const first = last();
    receive(first, started());
    receive(first, transcript("rider", "one", true));
    receive(first, transcript("agent", "ok", true));
    act(() => first.end(4001));
    await advance(5000);
    expect(agent.chatNotice).toBeNull();
    expect(agent.notice).toBeNull();
    expect(agent.textConnected).toBe(false);
    expect(Socket.all).toHaveLength(1);

    send("two");
    await advance(10);
    const second = last();
    expect(second).not.toBe(first);
    expect(second.sent[0]).toMatchObject({ type: "session.start", modality: "text", resume: "r-1" });
  });

  it("does not send a turn twice: a drop before the echo reconnects once, a drop after it asks the rider", async () => {
    await mount();
    send("question");
    await advance(10);
    const first = last();
    receive(first, started());
    expect(first.sent.filter((message) => message.type === "text.input")).toHaveLength(1);

    // Dropped before the relay showed it back: one reconnect, resent from there.
    act(() => first.end(1006));
    await advance(10);
    const second = last();
    expect(second).not.toBe(first);
    expect(second.sent[0]).toMatchObject({ modality: "text", resume: "r-1" });
    receive(second, started({ resume: "r-2" }));
    expect(second.sent.filter((message) => message.type === "text.input")).toHaveLength(1);

    // Echoed, then dropped: failed, with a tap to retry; no third socket on its own.
    receive(second, transcript("rider", "question", true));
    act(() => second.end(1006));
    await advance(10_000);
    expect(Socket.all).toHaveLength(2);
    expect(agent.chatTurn).toBeNull();
    expect(agent.chatFailed).toMatchObject([{ phase: "failed", failure: "interrupted" }]);

    // A second drop of the same turn before its echo is not retried again either.
    act(() => void agent.retryChat(agent.chatFailed[0]!.key));
    await advance(10);
    const third = last();
    receive(third, started({ resume: "r-3" }));
    act(() => third.end(1006));
    await advance(10);
    const fourth = last();
    act(() => fourth.end(1006));
    await advance(10_000);
    expect(Socket.all).toHaveLength(4);
    expect(agent.chatTurn).toBeNull();
    expect(agent.chatFailed.at(-1)).toMatchObject({ phase: "failed", failure: "notSent" });
  });

  it("refuses a second message while one waits", async () => {
    await mount();
    expect(send("a")).toBe(true);
    expect(send("b")).toBe(false);
    expect(send("   ")).toBe(false);
    await advance(10);
    expect(Socket.all).toHaveLength(1);
  });

  it("shows relay errors in the chat and goes on", async () => {
    await mount();
    send("hi");
    await advance(10);
    const socket = last();
    receive(socket, started());
    receive(socket, transcript("rider", "hi", true));
    receive(socket, { type: "error", message: "The model is busy" });
    expect(agent.chatNotice).toEqual({ kind: "error", text: "The model is busy" });
    // The message asks the rider to send again, so the turn stays and can be retried.
    expect(agent.chatTurn).toBeNull();
    expect(agent.chatFailed).toMatchObject([{ text: "hi", failure: "interrupted" }]);
    expect(socket.readyState).toBe(Socket.OPEN);
  });

  it("keeps the unsent text when the sign-in is refused (1008)", async () => {
    await mount();
    send("keep me");
    await advance(10);
    const socket = last();
    act(() => socket.end(1008));
    await advance(10);
    expect(agent.authRejections).toBe(1);
    expect(agent.takeUnsentDraft()).toBe("keep me");
    expect(agent.chatTurn).toBeNull();
    expect(Socket.all).toHaveLength(1);
  });

  it("closes after the grace once Chat is closed or the page leaves the front, not before", async () => {
    await mount();
    act(() => agent.setChatOpen(true));
    send("hi");
    await advance(10);
    const socket = last();
    receive(socket, started());
    receive(socket, transcript("rider", "hi", true));
    receive(socket, transcript("agent", "yo", true));

    act(() => agent.setChatOpen(false));
    await advance(29_000);
    expect(socket.readyState).toBe(Socket.OPEN);
    act(() => agent.setChatOpen(true));
    await advance(60_000);
    expect(socket.readyState).toBe(Socket.OPEN);

    documentState.hidden = true;
    act(() => documentListeners.get("visibilitychange")?.forEach((listener) => listener()));
    await advance(31_000);
    expect(socket.readyState).toBe(Socket.CLOSED);
    expect(agent.textConnected).toBe(false);
    expect(agent.chatNotice).toBeNull();
  });

  it("closes the text chat before hands-free opens its voice session", async () => {
    await mount();
    send("hi");
    await advance(10);
    const chat = last();
    receive(chat, started());
    receive(chat, transcript("rider", "hi", true));
    receive(chat, transcript("agent", "yo", true));

    await act(async () => {
      void agent.startMic();
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(chat.readyState).toBe(Socket.CLOSED);
    const voice = last();
    expect(voice).not.toBe(chat);
    expect(voice.sent[0]).not.toHaveProperty("modality");
    // One /agent socket at a time.
    expect(Socket.all.filter((socket) => socket.readyState !== Socket.CLOSED)).toEqual([voice]);
    expect(agent.textConnected).toBe(false);
  });

  it("sends a typed turn inside a running voice session, and does not for one without typed input", async () => {
    await mount();
    await act(async () => {
      void agent.startMic();
      await vi.advanceTimersByTimeAsync(1500);
    });
    const voice = last();
    expect(voice.sent[0]).not.toHaveProperty("modality");
    // Before the voice session has started, nothing can be typed into it.
    expect(send("early")).toBe(false);
    receive(voice, {
      type: "session.started",
      provider: "doubao",
      mode: "live",
      capabilities: { ...textCaps, synthesizedAudio: true, textInput: false }
    });
    expect(send("typed")).toBe(false);
    receive(voice, {
      type: "session.started",
      provider: "mock",
      mode: "mock",
      capabilities: { ...textCaps, synthesizedAudio: true, textInput: true }
    });
    expect(send("typed")).toBe(true);
    expect(voice.sent.at(-1)).toEqual({ type: "text.input", text: "typed" });
    expect(Socket.all).toHaveLength(1);
  });

  it("drops a warm voice socket instead of answering a typed message aloud", async () => {
    await mount();
    await act(async () => {
      void agent.startMic();
      await vi.advanceTimersByTimeAsync(1500);
    });
    const voice = last();
    receive(voice, {
      type: "session.started",
      provider: "mock",
      mode: "mock",
      capabilities: { ...textCaps, synthesizedAudio: true }
    });
    act(() => agent.stopMic());
    send("typed after hands-free");
    await advance(10);
    expect(voice.readyState).toBe(Socket.CLOSED);
    expect(last().sent[0]).toMatchObject({ type: "session.start", modality: "text" });
  });
});

describe("stopping an answer", () => {
  const ready = { type: "status", state: "ready", detail: "" };
  const stops = () => last().sent.filter((message) => message.type === "reply.stop");
  const open = async (capabilities: Record<string, unknown> = { ...textCaps, replyStop: true }) => {
    await mount();
    send("tell me everything");
    await advance(10);
    const socket = last();
    receive(socket, started({ capabilities }));
    return socket;
  };

  it("asks the relay once, frees the composer at once and fails nothing", async () => {
    const socket = await open();
    receive(socket, transcript("rider", "tell me everything", true));
    receive(socket, transcript("agent", "Well,", false));
    expect(agent.chatCanStop).toBe(true);
    act(() => agent.stopChat());
    expect(stops()).toHaveLength(1);
    expect(agent.chatTurn).toBeNull();
    expect(agent.chatCanStop).toBe(false);
    // What was shown is all there is, before the relay says so.
    expect(agent.transcript.at(-1)).toMatchObject({ text: "Well,", final: true });
    // The relay's own end of it: the words shown, and ready with no more answer.
    receive(socket, transcript("agent", "Well,", true));
    receive(socket, ready);
    expect(agent.chatFailed).toEqual([]);
    expect(agent.chatNotice).toBeNull();
    act(() => agent.stopChat());
    expect(stops()).toHaveLength(1);
  });

  it("stops an answer that has shown nothing yet", async () => {
    const socket = await open();
    expect(agent.chatTurn?.phase).toBe("sent");
    expect(agent.chatCanStop).toBe(true);
    act(() => agent.stopChat());
    expect(stops()).toHaveLength(1);
    // Its echo still shows what was asked.
    receive(socket, transcript("rider", "tell me everything", true));
    receive(socket, ready);
    expect(agent.chatTurn).toBeNull();
    expect(agent.chatFailed).toEqual([]);
    expect(agent.transcript.map((item) => item.text)).toEqual(["tell me everything"]);
  });

  it("does not take the end of the stopped answer for the answer to the next message", async () => {
    const socket = await open();
    receive(socket, transcript("rider", "tell me everything", true));
    receive(socket, transcript("agent", "Well,", false));
    act(() => agent.stopChat());
    expect(send("just the short one")).toBe(true);
    receive(socket, transcript("agent", "Well,", true));
    receive(socket, ready);
    expect(agent.chatTurn?.phase).toBe("sent");
    receive(socket, transcript("rider", "just the short one", true, "u2", "ud2"));
    receive(socket, transcript("agent", "Short.", true, "a2", "ad2"));
    expect(agent.chatTurn).toBeNull();
    expect(agent.chatFailed).toEqual([]);
  });

  it("is not offered by a relay that cannot stop one, nor before the turn has gone out", async () => {
    await mount();
    send("hi");
    await advance(10);
    const socket = last();
    // Still connecting: nothing has been sent that could be stopped.
    expect(agent.chatCanStop).toBe(false);
    receive(socket, started());
    receive(socket, transcript("rider", "hi", true));
    expect(agent.chatCanStop).toBe(false);
    act(() => agent.stopChat());
    expect(stops()).toEqual([]);
    expect(agent.chatTurn?.phase).toBe("echoed");
  });
});

describe("a text chat that goes wrong", () => {
  it("leaves no reply marked as still being written when the connection drops in the middle of it", async () => {
    await mount();
    send("hi");
    await advance(10);
    const socket = last();
    receive(socket, started());
    receive(socket, transcript("rider", "hi", true));
    receive(socket, transcript("agent", "Hel", false));
    act(() => socket.end(1006));
    await advance(10);
    expect(agent.chatFailed).toMatchObject([{ text: "hi", failure: "interrupted" }]);
    expect(agent.transcript.at(-1)).toMatchObject({ text: "Hel", final: true });
  });

  const ready = { type: "status", state: "ready", detail: "" };
  const open = async (text = "hi") => {
    await mount();
    send(text);
    await advance(10);
    const socket = last();
    receive(socket, started());
    return socket;
  };

  it("does not leave the composer locked when the relay says ready with no answer", async () => {
    const socket = await open();
    // A ready at session start, or before the echo, is not about this turn.
    receive(socket, ready);
    expect(agent.chatTurn?.phase).toBe("sent");
    receive(socket, transcript("rider", "hi", true));
    receive(socket, { type: "status", state: "thinking", detail: "" });
    expect(agent.chatTurn?.phase).toBe("echoed");
    receive(socket, ready);
    expect(agent.chatTurn).toBeNull();
    expect(agent.chatFailed).toMatchObject([{ text: "hi", failure: "interrupted" }]);
    expect(send("again")).toBe(true);
  });

  it("takes the failure back when the answer comes after ready, and keeps a ready after a streamed answer quiet", async () => {
    const socket = await open();
    receive(socket, transcript("rider", "hi", true));
    receive(socket, ready);
    expect(agent.chatFailed).toHaveLength(1);
    receive(socket, transcript("agent", "Late answer", true));
    expect(agent.chatFailed).toHaveLength(0);

    send("next");
    receive(socket, transcript("rider", "next", true, "u2", "ud2"));
    receive(socket, transcript("agent", "Partial", false, "a2", "ad2"));
    receive(socket, ready);
    expect(agent.chatTurn).toBeNull();
    expect(agent.chatFailed).toHaveLength(0);
  });

  it("keeps a message that failed when another is sent, each with its own retry", async () => {
    const socket = await open("first");
    receive(socket, { type: "error", message: "Invalid" });
    expect(agent.chatFailed).toMatchObject([{ text: "first", failure: "notSent" }]);
    expect(send("second")).toBe(true);
    receive(socket, transcript("rider", "second", true, "u2", "ud2"));
    receive(socket, { type: "error", message: "Busy" });
    expect(agent.chatFailed.map((turn) => [turn.text, turn.failure])).toEqual([
      ["first", "notSent"],
      ["second", "interrupted"]
    ]);
    const firstKey = agent.chatFailed[0]!.key;
    act(() => void agent.retryChat(firstKey));
    expect(socket.sent.filter((message) => message.type === "text.input").at(-1)).toEqual({
      type: "text.input",
      text: "first"
    });
    // The rider has moved on from the answer that was cut off; its words are in the transcript.
    expect(agent.chatFailed).toEqual([]);
  });

  it("hands every unsent text back, in order, for the composer to put in front of its draft", async () => {
    await mount();
    send("one");
    await advance(10);
    act(() => last().end(1008));
    await advance(10);
    send("two");
    await advance(10);
    act(() => last().end(1008));
    await advance(10);
    expect(agent.takeUnsentDraft()).toBe("one\ntwo");
    expect(agent.takeUnsentDraft()).toBe("");
  });

  it("ends the conversation when the chat is cleared", async () => {
    const socket = await open();
    receive(socket, transcript("rider", "hi", true));
    receive(socket, transcript("agent", "yo", true));
    send("lost");
    receive(socket, { type: "error", message: "Busy" });
    expect(agent.chatFailed).toHaveLength(1);
    act(() => agent.clearChat());
    expect(socket.readyState).toBe(Socket.CLOSED);
    expect(agent.transcript).toEqual([]);
    expect(agent.chatTurn).toBeNull();
    expect(agent.chatFailed).toEqual([]);
    expect(agent.chatNotice).toBeNull();
    expect(agent.textConnected).toBe(false);
    send("fresh");
    await advance(10);
    expect(last().sent[0]).toMatchObject({ modality: "text" });
    expect(last().sent[0]).not.toHaveProperty("resume");
  });

  it("answers navigation and destination commands at once as unsupported, and leaves the route alone", async () => {
    const socket = await open();
    for (const action of ["navigation.start", "navigation.reroute", "destination.show"]) {
      receive(socket, { type: "device.command", commandId: `c-${action}`, action, args: {}, tier: "low" });
    }
    const results = socket.sent.filter((message) => message.type === "device.result");
    expect(results).toEqual(
      ["navigation.start", "navigation.reroute", "destination.show"].map((action) => ({
        type: "device.result",
        commandId: `c-${action}`,
        status: "unsupported",
        reason: "text.chat"
      }))
    );
    expect(agent.navState.phase).toBe("idle");
  });

  describe("reading a reply aloud in Max's voice", () => {
    type Player = {
      src: string;
      play: ReturnType<typeof vi.fn>;
      pause: ReturnType<typeof vi.fn>;
      onended: (() => void) | null;
    };
    let players: Player[];
    let speech: Array<{ body: unknown; signal: AbortSignal | undefined }>;
    let answer: () => Response | Promise<Response>;
    beforeEach(() => {
      players = [];
      speech = [];
      answer = () => new Response(new Blob(["RIFF"], { type: "audio/wav" }));
      vi.stubGlobal(
        "Audio",
        class {
          play = vi.fn(async () => undefined);
          pause = vi.fn();
          onended: (() => void) | null = null;
          onerror: (() => void) | null = null;
          constructor(public src: string) {
            players.push(this as unknown as Player);
          }
        }
      );
      vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:voice", revokeObjectURL: vi.fn() }));
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        if (url !== "/auth/speech") return new Response(JSON.stringify(health));
        speech.push({ body: JSON.parse(String(init?.body)), signal: init?.signal ?? undefined });
        return answer();
      });
    });

    it("fetches the reply in Max's voice and plays it, never the browser's voice", async () => {
      await mount();
      await act(async () => agent.toggleReadAloud(7, " Hello "));
      await act(async () => undefined);
      expect(speech.map(({ body }) => body)).toEqual([{ text: "Hello", voiceGender: "female" }]);
      expect(players).toHaveLength(1);
      expect(players[0]!.play).toHaveBeenCalled();
      expect(agent.speakingId).toBe(7);
      expect(agent.speechLoadingId).toBeNull();
      expect(audio.speak).not.toHaveBeenCalled();
      act(() => players[0]!.onended?.());
      expect(agent.speakingId).toBeNull();
    });

    it("stops on a second tap, and plays a reply again without fetching it again", async () => {
      await mount();
      await act(async () => agent.toggleReadAloud(7, "Hello"));
      await act(async () => undefined);
      act(() => agent.toggleReadAloud(7, "Hello"));
      expect(players[0]!.pause).toHaveBeenCalled();
      expect(agent.speakingId).toBeNull();
      await act(async () => agent.toggleReadAloud(7, "Hello"));
      await act(async () => undefined);
      expect(speech).toHaveLength(1);
      expect(players).toHaveLength(2);
    });

    it("shows it is fetching, and a tap meanwhile stops the request", async () => {
      let release!: (response: Response) => void;
      answer = () => new Promise((resolve) => (release = resolve));
      await mount();
      await act(async () => agent.toggleReadAloud(7, "Hello"));
      expect(agent.speechLoadingId).toBe(7);
      act(() => agent.toggleReadAloud(7, "Hello"));
      expect(speech[0]!.signal?.aborted).toBe(true);
      expect(agent.speechLoadingId).toBeNull();
      await act(async () => release(new Response(new Blob(["RIFF"]))));
      expect(players).toHaveLength(0);
    });

    it("says so when Max's voice cannot be had", async () => {
      answer = () => new Response(JSON.stringify({ ok: false }), { status: 503 });
      await mount();
      await act(async () => agent.toggleReadAloud(7, "Hello"));
      await act(async () => undefined);
      expect(agent.chatNotice).toEqual({ kind: "error", key: "chat.voice.unavailable" });
      expect(agent.speakingId).toBeNull();
      answer = () => new Response("", { status: 502 });
      await act(async () => agent.toggleReadAloud(8, "Other"));
      await act(async () => undefined);
      expect(agent.chatNotice).toEqual({ kind: "error", key: "chat.voice.failed" });
      expect(players).toHaveLength(0);
    });

    it("stops when Chat closes and when hands-free starts", async () => {
      await mount();
      await act(async () => agent.toggleReadAloud(7, "Hello"));
      await act(async () => undefined);
      act(() => agent.setChatOpen(false));
      expect(players[0]!.pause).toHaveBeenCalled();
      expect(agent.speakingId).toBeNull();

      await act(async () => agent.toggleReadAloud(8, "Again"));
      await act(async () => undefined);
      await act(async () => {
        void agent.startMic();
        await vi.advanceTimersByTimeAsync(1500);
      });
      expect(players[1]!.pause).toHaveBeenCalled();
      expect(agent.speakingId).toBeNull();
    });
  });

  it("follows the running voice session's capabilities, not the /health of the default backend", async () => {
    health = { provider: "mock", capabilities: { textInput: false }, textChat: true };
    await mount();
    await act(async () => {
      void agent.startMic();
      await vi.advanceTimersByTimeAsync(1500);
    });
    const voice = last();
    receive(voice, {
      type: "session.started",
      provider: "mock",
      mode: "mock",
      capabilities: { ...textCaps, synthesizedAudio: true, textInput: true }
    });
    expect(agent.sessionCapabilities?.textInput).toBe(true);
    // A /health poll of a backend that takes no typed input must not take it away.
    await advance(12_000);
    expect(agent.sessionCapabilities?.textInput).toBe(true);
    expect(send("typed")).toBe(true);
    expect(voice.sent.at(-1)).toEqual({ type: "text.input", text: "typed" });
    act(() => agent.stopMic());
    act(() => voice.end(1006));
    expect(agent.sessionCapabilities).toBeNull();
  });

  it("starts a new text chat for the next message after a changed backend or account", async () => {
    const socket = await open();
    receive(socket, transcript("rider", "hi", true));
    receive(socket, transcript("agent", "yo", true));
    act(() => socket.end(4001));
    await advance(10);
    act(() => agent.setVoiceProvider("other"));
    send("after backend change");
    await advance(10);
    expect(last().sent[0]).not.toHaveProperty("resume");
    receive(last(), started({ resume: "r-9" }));

    // Account A: a failed turn and unsent text never reach account B (A, signed out, then B).
    act(() => agent.selectTranscriptOwner("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"));
    expect(last().readyState).toBe(Socket.CLOSED);
    send("a1");
    await advance(10);
    receive(last(), started({ resume: "r-a" }));
    receive(last(), { type: "error", message: "Busy" });
    act(() => last().end(1008));
    expect(agent.chatFailed).toHaveLength(1);
    act(() => agent.selectTranscriptOwner(null));
    act(() => agent.selectTranscriptOwner("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"));
    expect(agent.chatFailed).toEqual([]);
    expect(agent.takeUnsentDraft()).toBe("");
    expect(agent.chatNotice).toBeNull();
    send("b1");
    await advance(10);
    expect(last().sent[0]).not.toHaveProperty("resume");
  });
});
