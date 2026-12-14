// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WEBRTC_UNAVAILABLE_CODE, type WebRtcSocket } from "../sdk/src/webrtc";
import { RtcFirstSocket, createAgentSocket, socketTransport } from "../src/lib/agent-socket";

// The web app's connection: WebRTC where the viewer chose it, and the WebSocket wherever that cannot be used
// (docs/webrtc.md). To the session hook both are one socket.

class FakeWebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static opened: FakeWebSocket[] = [];
  readyState = 0;
  bufferedAmount = 0;
  binaryType = "blob";
  sent: unknown[] = [];
  closes: unknown[][] = [];
  constructor(readonly url = "") {
    super();
    FakeWebSocket.opened.push(this);
  }
  send(data: unknown) {
    this.sent.push(data);
  }
  close(...args: unknown[]) {
    this.closes.push(args);
  }
}

function fakeRtc() {
  const listeners: Record<string, ((event: unknown) => void)[]> = {};
  const socket = {
    readyState: 0,
    bufferedAmount: 7,
    send: vi.fn(),
    close: vi.fn((code = 1000, reason = "") => fire("close", { code, reason })),
    setMicrophone: vi.fn(),
    addEventListener: (type: string, listener: (event: unknown) => void) => (listeners[type] ??= []).push(listener)
  };
  const fire = (type: string, event?: unknown) => listeners[type]?.forEach((listener) => listener(event));
  return { socket: socket as unknown as WebRtcSocket & typeof socket, fire };
}

function open() {
  const rtc = fakeRtc();
  const onUnavailable = vi.fn();
  const socket = new RtcFirstSocket({
    openWebRtc: () => rtc.socket,
    openWebSocket: () => new FakeWebSocket() as unknown as WebSocket,
    onUnavailable
  });
  const seen: string[] = [];
  socket.addEventListener("open", () => seen.push("open"));
  socket.addEventListener("message", (event) => seen.push(`message ${String((event as MessageEvent).data)}`));
  socket.addEventListener("close", (event) =>
    seen.push(`close ${(event as CloseEvent).code} ${(event as CloseEvent).reason}`)
  );
  return { rtc, socket, seen, onUnavailable };
}

/** Node 22 has none. */
class FakeCloseEvent extends Event {
  readonly code: number;
  readonly reason: string;
  constructor(type: string, init: { code: number; reason: string }) {
    super(type);
    this.code = init.code;
    this.reason = init.reason;
  }
}

beforeEach(() => {
  FakeWebSocket.opened = [];
  vi.stubGlobal("CloseEvent", FakeCloseEvent);
  vi.stubGlobal("WebSocket", FakeWebSocket);
});
afterEach(() => vi.unstubAllGlobals());

describe("RtcFirstSocket", () => {
  it("runs the session over WebRTC", async () => {
    const { rtc, socket, seen, onUnavailable } = open();
    rtc.fire("open");
    rtc.fire("message", { data: "hello" });
    expect(socket.readyState).toBe(WebSocket.OPEN);
    expect(socketTransport(socket)).toBe("webrtc");
    expect(socket.bufferedAmount).toBe(7);
    socket.clearSpeech();
    expect(rtc.socket.send).toHaveBeenCalledWith('{"type":"transport.clear"}');
    rtc.fire("close", { code: 4001, reason: "idle" });
    expect(socket.readyState).toBe(WebSocket.CLOSED);
    await Promise.resolve();
    expect(seen).toEqual(["open", "message hello", "close 4001 idle"]);
    expect(onUnavailable).not.toHaveBeenCalled();
    expect(FakeWebSocket.opened).toHaveLength(0);
  });

  it("goes over to the WebSocket where WebRTC cannot be used, with no close in between", async () => {
    const { rtc, socket, seen, onUnavailable } = open();
    const track = {} as MediaStreamTrack;
    socket.setMicrophone(track);
    expect(rtc.socket.setMicrophone).toHaveBeenCalledWith(track);
    rtc.fire("close", { code: WEBRTC_UNAVAILABLE_CODE, reason: "webrtc connect timeout" });
    await Promise.resolve();
    expect(onUnavailable).toHaveBeenCalledOnce();
    expect(socket.readyState).toBe(WebSocket.CONNECTING);
    const plain = FakeWebSocket.opened[0]!;
    expect(plain.binaryType).toBe("arraybuffer");
    plain.dispatchEvent(new Event("open"));
    plain.dispatchEvent(new MessageEvent("message", { data: "hello" }));
    expect(seen).toEqual(["open", "message hello"]);
    expect(socketTransport(socket)).toBe("websocket");
    // The relay would not know what to make of a message for the other transport.
    socket.clearSpeech();
    expect(plain.sent).toEqual([]);
    const frame = new ArrayBuffer(640);
    socket.send(frame);
    expect(plain.sent).toEqual([frame]);
  });

  it("does not fall back once it is closed, or when the credentials were refused", async () => {
    const closed = open();
    closed.socket.close();
    closed.rtc.fire("close", { code: WEBRTC_UNAVAILABLE_CODE, reason: "late" });
    const refused = open();
    refused.rtc.fire("close", { code: 1008, reason: "unauthorized" });
    await Promise.resolve();
    expect(refused.seen).toEqual(["close 1008 unauthorized"]);
    expect(FakeWebSocket.opened).toHaveLength(0);
  });

  it("reports its close after close() has returned, as a WebSocket does", async () => {
    const { rtc, socket, seen } = open();
    rtc.fire("open");
    socket.close();
    expect(seen).toEqual(["open"]);
    await Promise.resolve();
    expect(seen).toEqual(["open", "close 1000 "]);
  });
});

describe("createAgentSocket", () => {
  const handlers = { onStream: vi.fn(), onStreamEnd: vi.fn(), onUnavailable: vi.fn() };
  beforeEach(() => {
    vi.stubGlobal("window", { location: { protocol: "https:", host: "max.example", origin: "https://max.example" } });
    vi.stubGlobal("localStorage", { getItem: () => null });
  });

  it("opens the WebSocket unless WebRTC was chosen and this browser has it", () => {
    expect(createAgentSocket()).toBe(FakeWebSocket.opened[0]);
    expect(FakeWebSocket.opened[0]!.url).toBe("wss://max.example/agent");
    vi.stubGlobal("RTCPeerConnection", undefined);
    expect(createAgentSocket(handlers)).toBe(FakeWebSocket.opened[1]);
    expect(handlers.onUnavailable).not.toHaveBeenCalled();
  });
});
