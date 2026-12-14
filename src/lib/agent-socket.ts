// The connection of a voice session: the relay's WebSocket, or WebRTC when the
// viewer chose it (docs/webrtc.md). Both are used as one kind of socket, so the
// session hook does not care which it has.

import { WEBRTC_UNAVAILABLE_CODE, createWebRtcSocket, webRtcSupported, type WebRtcSocket } from "../../sdk/src/webrtc";
import { credentialToken } from "./utils";

export type VoiceTransport = "websocket" | "webrtc";

/** The part of a `WebSocket` a session uses. */
export type AgentSocket = Pick<
  WebSocket,
  | "readyState"
  | "bufferedAmount"
  | "binaryType"
  | "send"
  | "close"
  | "addEventListener"
  | "removeEventListener"
  | "dispatchEvent"
>;

/** How long WebRTC may take to connect before the session goes on over the WebSocket. */
export const WEBRTC_CONNECT_MS = 5000;

type RtcFirstOptions = {
  openWebRtc: () => WebRtcSocket;
  openWebSocket: () => WebSocket;
  /** WebRTC could not be used, and the WebSocket is being opened instead. */
  onUnavailable: () => void;
};

/**
 * Connects over WebRTC and, where that cannot be used, over the WebSocket. The change happens before `open`,
 * when no session has started, so whoever holds this sees one socket that took a little longer to open.
 */
export class RtcFirstSocket extends EventTarget {
  transport: VoiceTransport = "webrtc";
  private inner: WebRtcSocket | WebSocket;
  private state: WebSocket["readyState"] = WebSocket.CONNECTING;
  private microphone: MediaStreamTrack | undefined;

  constructor(private readonly options: RtcFirstOptions) {
    super();
    const rtc = options.openWebRtc();
    this.inner = rtc;
    rtc.addEventListener("open", () => this.opened());
    rtc.addEventListener("message", (event) => this.received(event.data));
    rtc.addEventListener("close", ({ code, reason }) => {
      if (code === WEBRTC_UNAVAILABLE_CODE && this.state === WebSocket.CONNECTING) this.useWebSocket();
      else this.closed(code, reason);
    });
  }

  get readyState(): WebSocket["readyState"] {
    return this.state;
  }

  get bufferedAmount(): number {
    return this.inner.bufferedAmount ?? 0;
  }

  get binaryType(): BinaryType {
    return "arraybuffer";
  }

  set binaryType(_value: BinaryType) {
    // Both connections deliver audio as ArrayBuffers.
  }

  /** Over WebRTC the microphone is a track, so captured frames passed here go nowhere. */
  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    (this.inner as WebSocket).send(data as string);
  }

  close(code?: number, reason?: string): void {
    if (this.state === WebSocket.CLOSING || this.state === WebSocket.CLOSED) return;
    this.state = WebSocket.CLOSING;
    this.inner.close(code, reason);
  }

  /** The microphone to send. Kept across the change to a WebSocket, which has no use for it. */
  setMicrophone(track: MediaStreamTrack | undefined): void {
    if (track === this.microphone) return;
    this.microphone = track;
    if ("setMicrophone" in this.inner) this.inner.setMicrophone(track);
  }

  /** Drops the speech the relay still holds: over WebRTC it waits there and not in the page. */
  clearSpeech(): void {
    if (this.transport === "webrtc" && this.state === WebSocket.OPEN) {
      this.send(JSON.stringify({ type: "transport.clear" }));
    }
  }

  private useWebSocket(): void {
    this.options.onUnavailable();
    this.transport = "websocket";
    const socket = this.options.openWebSocket();
    socket.binaryType = "arraybuffer";
    this.inner = socket;
    socket.addEventListener("open", () => this.opened());
    socket.addEventListener("message", (event) => this.received(event.data));
    socket.addEventListener("error", () => this.dispatchEvent(new Event("error")));
    socket.addEventListener("close", (event) => this.closed(event.code, event.reason));
  }

  private opened(): void {
    if (this.state !== WebSocket.CONNECTING) return;
    this.state = WebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  private received(data: unknown): void {
    if (this.state === WebSocket.OPEN) this.dispatchEvent(new MessageEvent("message", { data }));
  }

  private closed(code: number, reason: string): void {
    this.state = WebSocket.CLOSED;
    // Never inside close(): a WebSocket reports its close later, and whoever closes one to open the next
    // relies on that.
    queueMicrotask(() => this.dispatchEvent(new CloseEvent("close", { code, reason })));
  }
}

function openWebSocket(): WebSocket {
  const protocol = window.location.protocol === "https:" ? "wss" : "ws";
  const token = credentialToken();
  const query = token ? `?token=${encodeURIComponent(token)}` : "";
  return new WebSocket(`${protocol}://${window.location.host}/agent${query}`);
}

/** Opens the connection of a session; with `webRtc`, over WebRTC where this browser has it. */
export function createAgentSocket(webRtc?: {
  onStream: (stream: MediaStream) => void;
  onStreamEnd: (stream: MediaStream) => void;
  onUnavailable: () => void;
}): AgentSocket {
  if (!webRtc || !webRtcSupported()) return openWebSocket();
  const token = credentialToken();
  return new RtcFirstSocket({
    openWebSocket,
    openWebRtc: () =>
      createWebRtcSocket({
        url: `${window.location.origin}/agent/webrtc`,
        ...(token ? { token } : {}),
        connectTimeoutMs: WEBRTC_CONNECT_MS,
        onStream: webRtc.onStream,
        onStreamEnd: webRtc.onStreamEnd
      }),
    onUnavailable: webRtc.onUnavailable
  });
}

/** Which connection a session is on. */
export function socketTransport(socket: AgentSocket): VoiceTransport {
  return socket instanceof RtcFirstSocket ? socket.transport : "websocket";
}
