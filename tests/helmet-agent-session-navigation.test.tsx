import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useHelmetAgent, type HelmetAgent } from "../src/hooks/useHelmetAgent";
import { MOCK_ROUTE } from "../shared/nav-fixtures";

// Only audio I/O is replaced: the agent hook, navigation controller, relay
// event validation, reconnect handlers, and navigation timers are real.
const audio = vi.hoisted(() => ({
  playPcm16: vi.fn(),
  stopAgentSpeech: vi.fn(),
  dropReplyAudio: vi.fn(),
  speak: vi.fn(),
  speakWarning: vi.fn(),
  ensurePlaybackContext: vi.fn(async () => true),
  closePlayback: vi.fn()
}));
/** What the open microphone track reports; a test sets it before the microphone starts. */
const micState = vi.hoisted(() => ({ settings: {} as Record<string, unknown> }));
const capture = vi.hoisted(() => ({
  voiceLevel: 0,
  packetStats: {},
  audioProcessing: {},
  readAudioProcessing: (): Record<string, unknown> => micState.settings,
  setPacketStats: vi.fn(),
  ensureMic: vi.fn(async () => {}),
  releaseMic: vi.fn(),
  setTrackEnabled: vi.fn(),
  resetFrameWindow: vi.fn()
}));
vi.mock("../src/hooks/useAudioPlayback", () => ({ useAudioPlayback: () => audio }));
vi.mock("../src/hooks/useMicCapture", () => ({ useMicCapture: () => capture }));
const languageState = vi.hoisted(() => ({ language: "zh-CN" as string }));
vi.mock("../src/components/LanguageToggle", () => ({
  useLanguage: () => ({ language: languageState.language, setLanguage: () => undefined, t: () => "" })
}));

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
type JsonEvent = Record<string, unknown>;
class Socket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: Socket[] = [];
  /** When false the relay never answers session.start, so a session stays "starting". */
  static answerStart = true;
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
    if (event.type === "session.start" && Socket.answerStart)
      queueMicrotask(() =>
        this.receive({
          type: "session.started",
          provider: "mock",
          mode: "mock",
          capabilities: {}
        })
      );
  }
  receive(event: JsonEvent) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
  }
  /** The relay (or the network) ends the connection with this close code. */
  drop(code: number) {
    this.readyState = Socket.CLOSED;
    this.dispatchEvent(Object.assign(new Event("close"), { code }));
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
function Harness() {
  agent = useHelmetAgent();
  return <output>{agent.navState.phase}</output>;
}
const command = (id: string): JsonEvent => ({
  type: "device.command",
  tier: "low",
  commandId: id,
  action: "navigation.start",
  args: { query: "外滩" }
});
const route = (id: string): JsonEvent => ({
  type: "nav.route",
  commandId: id,
  destinationName: "外滩",
  destination: MOCK_ROUTE.polyline.at(-1),
  distanceMeters: MOCK_ROUTE.distanceMeters,
  etaSeconds: MOCK_ROUTE.etaSeconds,
  polyline: MOCK_ROUTE.polyline,
  steps: MOCK_ROUTE.steps
});
async function advance(milliseconds: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
  });
}
async function fix() {
  act(() => agent.startNavDemo(false));
  await advance(1_000);
  act(() => agent.stopNavDemo());
}
async function replaceSession() {
  await act(async () => agent.setVoiceGender(agent.voiceGender === "female" ? "male" : "female"));
  expect(Socket.instances).toHaveLength(2);
  expect(agent.connectionState).toBe("ready");
  expect(renderer!.root.findByType("output").children).toEqual(["idle"]);
  return Socket.instances[1]!;
}
beforeEach(async () => {
  vi.useFakeTimers();
  Socket.instances = [];
  Socket.answerStart = true;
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
  languageState.language = "zh-CN";
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ provider: "mock", capabilities: {} })));
  await act(async () => {
    renderer = create(<Harness />);
  });
  await act(async () => {
    await agent.startMic();
  });
  expect(agent.listening).toBe(true);
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("navigation ownership across settings-driven relay replacement", () => {
  it("cancels a held first-fix timeout rather than reporting its old command to the new session", async () => {
    const oldSocket = Socket.instances[0]!;
    act(() => oldSocket.receive(command("old-fix")));
    await advance(1_500);
    expect(agent.navState.phase).toBe("locating");
    const replacement = await replaceSession();
    await advance(10_000);
    expect(agent.navState.phase).toBe("idle");
    expect(replacement.sent.filter((event) => event.type === "device.result")).toEqual([]);
    expect(oldSocket.sent.filter((event) => event.type === "device.result")).toEqual([]);
  });

  it.each(["requesting", "guiding"] as const)("drops %s session ids and accepts a fresh navigation", async (phase) => {
    const oldSocket = Socket.instances[0]!;
    await fix();
    act(() => oldSocket.receive(command("old-route")));
    expect(agent.navState.phase).toBe("requesting");
    if (phase === "guiding") act(() => oldSocket.receive(route("old-route")));
    expect(agent.navState.phase).toBe(phase);
    const replacement = await replaceSession();
    act(() => {
      oldSocket.receive(route("old-route"));
      replacement.receive(route("old-route"));
    });
    await advance(10_000);
    expect(agent.navState.phase).toBe("idle");
    expect(replacement.sent.filter((event) => ["nav.prompt", "device.result"].includes(String(event.type)))).toEqual(
      []
    );

    await fix();
    act(() => replacement.receive(command("fresh-route")));
    expect(replacement.sent.at(-1)).toMatchObject({ type: "nav.request", commandId: "fresh-route" });
    act(() => replacement.receive(route("fresh-route")));
    expect(agent.navState.phase).toBe("guiding");
    expect(replacement.sent.at(-1)).toEqual({ type: "device.result", commandId: "fresh-route", status: "ok" });
  });
});

describe("closes that end the session for good", () => {
  it.each([4003, 1008])("does not reconnect after close code %i, and lets the microphone go", async (code) => {
    capture.releaseMic.mockClear();
    act(() => Socket.instances[0]!.drop(code));
    await advance(120_000);

    expect(Socket.instances).toHaveLength(1);
    expect(capture.releaseMic).toHaveBeenCalled();
    expect(agent.listening).toBe(false);
    expect(agent.notice).toEqual({
      kind: "error",
      key: code === 4003 ? "voice.notice.usageLimit" : "voice.notice.sessionExpired"
    });
    expect(agent.authRejections).toBe(code === 1008 ? 1 : 0);
  });

  it("still reconnects after an ordinary drop", async () => {
    act(() => Socket.instances[0]!.drop(1006));
    await advance(1_500);

    expect(Socket.instances).toHaveLength(2);
    expect(agent.notice).toBeNull();
  });

  it("says why the relay ended the conversation, from its session.ended", async () => {
    const socket = Socket.instances[0]!;
    act(() => socket.receive({ type: "session.ended", reason: "max_duration" }));
    expect(agent.notice).toBeNull();
    act(() => socket.drop(4001));
    await advance(60_000);

    expect(Socket.instances).toHaveLength(1);
    expect(agent.notice).toEqual({ kind: "info", key: "voice.notice.endedLimit" });
  });

  it("falls back to the idle notice when a 4001 close comes without session.ended", () => {
    act(() => Socket.instances[0]!.drop(4001));
    expect(agent.notice).toEqual({ kind: "info", key: "voice.notice.idle" });
  });

  it("shows the relay's own words for an error event, until a new session starts", async () => {
    const socket = Socket.instances[0]!;
    act(() => socket.receive({ type: "error", message: "Pictures are limited to one per second." }));
    expect(agent.notice).toMatchObject({ kind: "error", text: "Pictures are limited to one per second." });

    await act(async () => agent.setVoiceGender(agent.voiceGender === "female" ? "male" : "female"));
    expect(agent.notice).toBeNull();
  });

  it("takes an error the conversation carried on after down again after a while", async () => {
    const socket = Socket.instances[0]!;
    act(() => socket.receive({ type: "error", message: "Pictures are limited to one per second." }));
    await advance(7_000);
    expect(agent.notice).not.toBeNull();
    await advance(2_000);
    expect(agent.notice).toBeNull();
  });

  it("keeps what the relay said when it then refuses the session for good", async () => {
    const socket = Socket.instances[0]!;
    act(() => socket.receive({ type: "error", message: "Studio test token expired or invalid." }));
    act(() => socket.drop(1008));
    // Its words are the reason, and they stay: nothing follows them.
    await advance(60_000);
    expect(agent.notice).toEqual({ kind: "error", text: "Studio test token expired or invalid." });
    expect(Socket.instances).toHaveLength(1);
  });

  it("does not call a conversation ended for a reason it does not know an idle one", async () => {
    const socket = Socket.instances[0]!;
    act(() => socket.receive({ type: "session.ended", reason: "guardrail" }));
    act(() => socket.drop(4001));
    expect(agent.notice).toEqual({ kind: "info", key: "voice.notice.endedAgent" });
  });
});

describe("session memory belongs to one account", () => {
  const memory = {
    type: "session.memory",
    language: "zh",
    destination: "外滩",
    lastIntent: "navigate",
    responseMode: "normal"
  };
  const lastStart = () => Socket.instances.at(-1)!.sent.find((event) => event.type === "session.start");

  it("is not sent in the next account's first session", async () => {
    act(() => agent.selectTranscriptOwner("user-a"));
    act(() => Socket.instances[0]!.receive(memory));
    expect(agent.sessionMemory.destination).toBe("外滩");

    act(() => agent.selectTranscriptOwner("user-b"));
    expect(agent.sessionMemory).toEqual({ language: "zh", responseMode: "concise" });
    await act(async () => agent.setVoiceGender(agent.voiceGender === "female" ? "male" : "female"));

    expect(lastStart()).toMatchObject({ memory: { language: "zh", responseMode: "concise" } });
    expect(lastStart()!.memory).not.toHaveProperty("destination");
  });

  it("still carries across a settings restart for the same account", async () => {
    act(() => agent.selectTranscriptOwner("user-a"));
    act(() => Socket.instances[0]!.receive(memory));
    await act(async () => agent.setVoiceGender(agent.voiceGender === "female" ? "male" : "female"));

    expect(lastStart()).toMatchObject({ memory: { destination: "外滩", lastIntent: "navigate" } });
  });
});

describe("the rider's location follows every fix", () => {
  async function listenWithPositionWatch() {
    let onFix: PositionCallback | undefined;
    act(() => agent.stopMic());
    vi.stubGlobal("navigator", {
      language: "en-US",
      geolocation: {
        getCurrentPosition: (_found: PositionCallback, failed?: PositionErrorCallback | null) =>
          failed?.({} as GeolocationPositionError),
        watchPosition: (callback: PositionCallback) => {
          onFix = callback;
          return 1;
        },
        clearWatch: () => {}
      }
    });
    await act(async () => {
      await agent.startMic();
    });
    expect(agent.listening).toBe(true);
    const socket = Socket.instances.at(-1)!;
    const fixAt = (accuracy: number, lat: number, lon: number, timestamp = Date.now()) =>
      act(() =>
        onFix?.({
          coords: { latitude: lat, longitude: lon, accuracy },
          timestamp
        } as GeolocationPosition)
      );
    return { socket, fixAt };
  }

  it("sends a location that was found after the session started, though the app knows it by then", async () => {
    let found: PositionCallback | undefined;
    let onFix: PositionCallback | undefined;
    act(() => agent.stopMic());
    vi.stubGlobal("navigator", {
      language: "en-US",
      geolocation: {
        getCurrentPosition: (callback: PositionCallback) => {
          found = callback;
        },
        watchPosition: (callback: PositionCallback) => {
          onFix = callback;
          return 1;
        },
        clearWatch: () => {}
      }
    });
    const fix = () =>
      ({
        coords: { latitude: 31.2304, longitude: 121.4737, accuracy: 10 },
        timestamp: Date.now()
      }) as GeolocationPosition;
    // The relay session has started; the user still has the browser's microphone question open.
    capture.ensureMic.mockImplementationOnce(async () => {
      found?.(fix());
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    let starting: Promise<void> | undefined;
    act(() => {
      starting = agent.startMic();
    });
    await advance(2_000);
    await act(async () => starting);
    expect(agent.listening).toBe(true);
    const socket = Socket.instances.at(-1)!;
    expect(socket.sent.filter((event) => event.type === "session.start").at(-1)).not.toHaveProperty("lat");
    act(() => onFix?.(fix()));
    expect(socket.sent.filter((event) => event.type === "location.update")).toEqual([
      { type: "location.update", lat: 31.2304, lon: 121.4737 }
    ]);
  });

  it("sends a coarse fix as a location update but does not use it to guide", async () => {
    const { socket, fixAt } = await listenWithPositionWatch();
    // Navigation is waiting for a first fix.
    act(() => socket.receive(command("find-bund")));
    await advance(1_500);
    expect(agent.navState.phase).toBe("locating");

    fixAt(500, 31.2304, 121.4737);
    expect(socket.sent.filter((event) => event.type === "location.update")).toEqual([
      { type: "location.update", lat: 31.2304, lon: 121.4737 }
    ]);
    expect(socket.sent.filter((event) => event.type === "nav.request")).toEqual([]);
    expect(agent.navState.phase).toBe("locating");

    // A precise fix then does start guidance.
    fixAt(10, 31.2304, 121.4737);
    expect(socket.sent.filter((event) => event.type === "nav.request")).toHaveLength(1);
  });

  it("does not roll the location back to an older coarse fix, even after a restart", async () => {
    const { fixAt } = await listenWithPositionWatch();
    const now = Date.now();
    const updates = () => Socket.instances.flatMap((s) => s.sent.filter((event) => event.type === "location.update"));
    fixAt(10, 31.2304, 121.4737, now);
    expect(updates()).toEqual([{ type: "location.update", lat: 31.2304, lon: 121.4737 }]);
    // A cached, coarse fix older than the accepted one must not replace it.
    fixAt(500, 30.0, 120.0, now - 5_000);
    expect(updates()).toHaveLength(1);
    // A fresh coarse fix still updates weather and the next session.start.
    await advance(61_000);
    fixAt(500, 31.0, 121.0, now + 61_000);
    expect(updates()).toHaveLength(2);
    // After a hands-free restart the high-water timestamp must survive: an
    // older cached fix on the new watch must still not roll the location back.
    act(() => agent.stopMic());
    await act(async () => {
      await agent.startMic();
    });
    fixAt(500, 30.0, 120.0, now + 59_000);
    expect(updates()).toHaveLength(2);
  });
});

describe("music messages follow the interface language", () => {
  it("words the music controller's messages in English when the page is English", async () => {
    languageState.language = "en-US";
    await act(async () => {
      renderer!.update(<Harness />);
    });
    await act(async () => {
      await agent.musicController.perform("previous");
    });
    expect(agent.musicState.message).toContain("Play and skip in QQ Music");
    expect(agent.musicState.message).not.toMatch(/[\u4e00-\u9fff]/);
  });
});

describe("what the browser does to the microphone", () => {
  const audioStarts = (index: number) => Socket.instances[index]!.sent.filter((event) => event.type === "audio.start");
  afterEach(() => {
    micState.settings = {};
  });

  it("says nothing of it while the track reports nothing", () => {
    // The page's first session.start goes out before the microphone is open.
    expect(Socket.instances[0]!.sent.find((event) => event.type === "session.start")).not.toHaveProperty("audio");
    expect(audioStarts(0)).toEqual([{ type: "audio.start" }]);
  });

  it("is declared when audio starts, from what the open track reports", async () => {
    act(() => agent.stopMic());
    micState.settings = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: "unknown",
      sampleRate: 48000
    };
    await act(async () => {
      await agent.startMic();
    });
    expect(audioStarts(0).at(-1)).toEqual({
      type: "audio.start",
      audio: { echoCancellation: true, noiseSuppression: true }
    });
  });

  it("is declared again to the session a reconnect opens", async () => {
    micState.settings = { noiseSuppression: false };
    act(() => Socket.instances[0]!.drop(1006));
    await advance(1_500);
    expect(Socket.instances).toHaveLength(2);
    expect(audioStarts(1)).toEqual([{ type: "audio.start", audio: { noiseSuppression: false } }]);
  });
});

describe("resuming the conversation after a drop", () => {
  const startOf = (index: number) => Socket.instances[index]!.sent.find((event) => event.type === "session.start");
  const startedWith = (socket: Socket, resume: string | undefined) =>
    socket.receive({ type: "session.started", provider: "mock", mode: "mock", capabilities: {}, resume });

  it("sends nothing on the first start", () => {
    expect(startOf(0)).not.toHaveProperty("resume");
  });

  it("sends the relay's handle on an automatic reconnect", async () => {
    act(() => startedWith(Socket.instances[0]!, "rsm_first"));
    act(() => Socket.instances[0]!.drop(1006));
    await advance(1_500);

    expect(Socket.instances).toHaveLength(2);
    expect(startOf(1)).toMatchObject({ resume: "rsm_first" });
  });

  it("uses the newest handle, and sends none when the relay gave none", async () => {
    act(() => startedWith(Socket.instances[0]!, "rsm_first"));
    act(() => startedWith(Socket.instances[0]!, "rsm_second"));
    act(() => Socket.instances[0]!.drop(1006));
    await advance(1_500);
    expect(startOf(1)).toMatchObject({ resume: "rsm_second" });

    act(() => startedWith(Socket.instances[1]!, undefined));
    act(() => Socket.instances[1]!.drop(1006));
    await advance(1_500);
    expect(startOf(2)).not.toHaveProperty("resume");
  });

  it("does not send it when the socket drops after the rider stopped hands-free", async () => {
    // stopMic leaves the socket open, so a later drop still schedules a reconnect.
    act(() => startedWith(Socket.instances[0]!, "rsm_first"));
    act(() => agent.stopMic());
    act(() => Socket.instances[0]!.drop(1006));
    await advance(1_500);

    expect(Socket.instances).toHaveLength(2);
    expect(startOf(1)).not.toHaveProperty("resume");
  });

  it("does not send it on a start the rider asks for after stopping", async () => {
    act(() => startedWith(Socket.instances[0]!, "rsm_first"));
    act(() => agent.stopMic());
    await act(async () => {
      await agent.startMic();
    });

    const last = Socket.instances.at(-1)!;
    expect(last.sent.find((event) => event.type === "session.start")).not.toHaveProperty("resume");
  });

  it("does not send the old handle when a drop comes before the restarted session is answered", async () => {
    act(() => startedWith(Socket.instances[0]!, "rsm_first"));
    Socket.answerStart = false;
    await act(async () => agent.setVoiceGender(agent.voiceGender === "female" ? "male" : "female"));
    expect(startOf(1)).not.toHaveProperty("resume");
    act(() => Socket.instances[1]!.drop(1006));
    await advance(1_500);

    expect(Socket.instances).toHaveLength(3);
    expect(startOf(2)).not.toHaveProperty("resume");
  });

  it("does not send it to the next account after the transcript owner changes", async () => {
    act(() => startedWith(Socket.instances[0]!, "rsm_first"));
    act(() => Socket.instances[0]!.drop(1006));
    act(() => agent.selectTranscriptOwner("someone-else"));
    await advance(1_500);

    expect(Socket.instances).toHaveLength(2);
    expect(startOf(1)).not.toHaveProperty("resume");
  });

  const settingChanges: Array<[string, () => void]> = [
    ["voice", () => agent.setVoiceGender(agent.voiceGender === "female" ? "male" : "female")],
    ["personality", () => agent.setVoicePersonality(agent.voicePersonality === "concise" ? "friendly" : "concise")],
    ["ride mode", () => agent.setRideMode(agent.rideContext.mode === "emergency" ? "ride" : "emergency")],
    ["scenario", () => agent.setScenario("wind")]
  ];
  it.each(settingChanges)(
    "starts a new conversation when the %s changes while a reconnect is waiting",
    async (_name, change) => {
      act(() => startedWith(Socket.instances[0]!, "rsm_first"));
      act(() => Socket.instances[0]!.drop(1006));
      act(change);
      await advance(1_500);

      expect(Socket.instances).toHaveLength(2);
      expect(startOf(1)).not.toHaveProperty("resume");
    }
  );

  it("still resumes after a drop when nothing about the session changed", async () => {
    act(() => startedWith(Socket.instances[0]!, "rsm_first"));
    act(() => Socket.instances[0]!.drop(1006));
    act(() => agent.setTesterId("tester-1"));
    await advance(1_500);

    expect(startOf(1)).toMatchObject({ resume: "rsm_first" });
  });

  it("does not send it after the relay ended the conversation", async () => {
    act(() => startedWith(Socket.instances[0]!, "rsm_first"));
    act(() => Socket.instances[0]!.receive({ type: "session.ended", reason: "max_duration" }));
    act(() => Socket.instances[0]!.drop(1006));
    await advance(1_500);

    expect(startOf(1)).not.toHaveProperty("resume");
  });

  it.each([4001, 4003, 1008])("does not reconnect, so nothing is resumed, after the final close %i", async (code) => {
    act(() => startedWith(Socket.instances[0]!, "rsm_first"));
    act(() => Socket.instances[0]!.drop(code));
    await advance(10_000);
    expect(Socket.instances).toHaveLength(1);

    await act(async () => {
      await agent.startMic();
    });
    expect(Socket.instances).toHaveLength(2);
    expect(startOf(1)).not.toHaveProperty("resume");
  });
});
