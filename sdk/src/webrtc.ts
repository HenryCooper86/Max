/**
 * WebRTC transport for the voice agent. Internal; the public surface is the
 * `transport` option of {@link VoiceAgent}.
 *
 * A peer connection carries what the WebSocket carries: the JSON events on a
 * data channel named "events", and audio as Opus on one track each way. To the
 * client it is a socket, so sessions, reconnects, tools and tokens work
 * unchanged. Binary frames are not sent here: the microphone travels on the
 * track, and the agent's voice arrives as a stream the browser plays itself.
 */

import type { SocketEventMap, WebSocketLike } from "./client.js";
import { UNAUTHORIZED_CLOSE_CODE } from "./protocol.js";

/**
 * Close code for "WebRTC could not be used here": the relay does not offer it,
 * the browser lacks it, or the network let no audio through. The client falls
 * back to the WebSocket. Never sent by a relay.
 */
export const WEBRTC_UNAVAILABLE_CODE = 4990;

/** The close reason when the relay answered that it has WebRTC off: that does not change while a session runs. */
export const WEBRTC_OFF_REASON = "webrtc refused (404)";

/**
 * After WebRTC could not be used, how long the client keeps to the WebSocket before a reconnect tries WebRTC again.
 * Long enough that a network which blocks UDP costs a reconnect the connect timeout at most once a minute.
 */
export const WEBRTC_RETRY_AFTER_MS = 60_000;

/** @internal Where the client remembers, across page loads, a relay that does not offer WebRTC: `localStorage` in a browser. */
export type WebRtcMemory = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const NOT_OFFERED_KEY = "max-voice-agent:webrtc-not-offered:";

/** @internal The key a relay's answer is kept under: its WebRTC address, without any query. */
export function webRtcMemoryKey(url: string): string {
  try {
    const parsed = new URL(url);
    return `${NOT_OFFERED_KEY}${parsed.origin}${parsed.pathname}`;
  } catch {
    return `${NOT_OFFERED_KEY}${url.split(/[?#]/)[0] ?? ""}`;
  }
}

/** @internal The page's `localStorage`, where there is one the page may use. */
export function pageStorage(): WebRtcMemory | undefined {
  try {
    // Reading it throws in a sandboxed frame, and where the user blocked site data.
    const storage = (globalThis as { localStorage?: Partial<WebRtcMemory> }).localStorage;
    return typeof storage?.getItem === "function" &&
      typeof storage.setItem === "function" &&
      typeof storage.removeItem === "function"
      ? (storage as WebRtcMemory)
      : undefined;
  } catch {
    return undefined;
  }
}

/** How long the peer connection may take to open before the WebSocket is used instead. */
const CONNECT_TIMEOUT_MS = 8000;
/** Candidates are sent with the offer; gathering is not waited for longer than this. */
const GATHER_TIMEOUT_MS = 1500;
/** A network change shows as "disconnected" and often recovers. After this long it is a lost connection. */
const DISCONNECT_GRACE_MS = 5000;
/** After the relay says goodbye, the browser still holds a moment of speech to play. */
const CLOSE_LINGER_MS = 400;
/** How often the relay is told how the agent's voice reaches this page. */
const QUALITY_INTERVAL_MS = 10_000;

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 3;

/** @internal */
export type WebRtcSocketOptions = {
  /** `https://relay.example.com/agent/webrtc`. */
  url: string;
  token?: string;
  iceServers?: RTCIceServer[];
  /** The agent's voice, once the relay's track arrives. */
  onStream(stream: MediaStream): void;
  /** The stream is over: the connection closed. */
  onStreamEnd(stream: MediaStream): void;
  connectTimeoutMs?: number;
  /** Test seams. */
  PeerConnection?: typeof RTCPeerConnection;
  fetch?: typeof fetch;
};

/** @internal A socket that also takes the microphone as a track. */
export interface WebRtcSocket extends WebSocketLike {
  /** Sends this microphone track, or silence when there is none. */
  setMicrophone(track: MediaStreamTrack | undefined): void;
}

/** @internal The running totals of the agent's voice that a quality report is the difference of. */
export type ReceivedTotals = {
  packetsReceived: number;
  packetsLost: number;
  concealedSamples: number;
  silentConcealedSamples: number;
  totalSamplesReceived: number;
};

/** @internal What one quality report says: every field is left out when there was nothing to measure. */
export type QualityReport = { lossPercent?: number; concealedPercent?: number; jitterMs?: number };

const NO_TOTALS: ReceivedTotals = {
  packetsReceived: 0,
  packetsLost: 0,
  concealedSamples: 0,
  silentConcealedSamples: 0,
  totalSamplesReceived: 0
};

const round = (value: number, places: number) => Math.round(value * 10 ** places) / 10 ** places;
const numberOr = (value: unknown, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

/**
 * @internal What a peer connection's stats say of the agent's voice since `previous`: packets lost, audio
 * concealed that could be heard, and jitter. All three are measured here, from what arrived, and only over
 * a stretch in which the voice arrived: between replies the relay sends nothing, and the silence WebRTC
 * fills that with is not counted. The same measures the iOS and Android apps report.
 */
export function qualityReport(
  stats: { forEach(callback: (value: unknown) => void): void },
  previous: ReceivedTotals = NO_TOTALS
): { totals: ReceivedTotals; report: QualityReport | undefined } {
  let inbound: Record<string, unknown> | undefined;
  stats.forEach((value) => {
    const stat = value as Record<string, unknown>;
    if (stat.type === "inbound-rtp" && stat.kind === "audio") inbound = stat;
  });
  const totals: ReceivedTotals = {
    packetsReceived: numberOr(inbound?.packetsReceived, previous.packetsReceived),
    packetsLost: numberOr(inbound?.packetsLost, previous.packetsLost),
    concealedSamples: numberOr(inbound?.concealedSamples, previous.concealedSamples),
    silentConcealedSamples: numberOr(inbound?.silentConcealedSamples, previous.silentConcealedSamples),
    totalSamplesReceived: numberOr(inbound?.totalSamplesReceived, previous.totalSamplesReceived)
  };
  const received = Math.max(0, totals.packetsReceived - previous.packetsReceived);
  if (received === 0) return { totals, report: undefined };
  // Lost can go down: a packet counted lost may still arrive.
  const lost = Math.max(0, totals.packetsLost - previous.packetsLost);
  const silent = Math.max(0, totals.silentConcealedSamples - previous.silentConcealedSamples);
  const audible = Math.max(0, totals.concealedSamples - previous.concealedSamples - silent);
  const played = Math.max(0, totals.totalSamplesReceived - previous.totalSamplesReceived - silent);
  const report: QualityReport = { lossPercent: round((100 * lost) / (received + lost), 2) };
  if (played > 0) report.concealedPercent = round(Math.min(100, (100 * audible) / played), 2);
  if (typeof inbound?.jitter === "number") report.jitterMs = round(inbound.jitter * 1000, 1);
  return { totals, report };
}

/** Whether this browser can open a peer connection at all. */
export function webRtcSupported(): boolean {
  return typeof RTCPeerConnection === "function" && typeof fetch === "function";
}

type Listeners = { [K in keyof SocketEventMap]: Array<(event: SocketEventMap[K]) => void> };

/** Opens a peer connection to the relay. Like a WebSocket, it connects at once and reports through events. */
export function createWebRtcSocket(options: WebRtcSocketOptions): WebRtcSocket {
  const listeners: Listeners = { open: [], error: [], message: [], close: [] };
  const emit = <K extends keyof SocketEventMap>(type: K, event: SocketEventMap[K]) => {
    for (const listener of [...listeners[type]]) listener(event);
  };
  const Peer = options.PeerConnection ?? globalThis.RTCPeerConnection;
  const request = options.fetch ?? globalThis.fetch;

  let state = CONNECTING;
  let peer: RTCPeerConnection | undefined;
  let channel: RTCDataChannel | undefined;
  let sender: RTCRtpSender | undefined;
  let microphone: MediaStreamTrack | undefined;
  let stream: MediaStream | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let qualityTimer: ReturnType<typeof setInterval> | undefined;
  let received: ReceivedTotals | undefined;
  const abort = typeof AbortController === "function" ? new AbortController() : undefined;

  /**
   * Ends the socket once. `linger` leaves the connection up for a moment:
   * "speech" so the relay's last words play out, "goodbye" only so this side's
   * closing message can leave, with the agent silenced at once.
   */
  const finish = (code: number, reason: string, linger?: "speech" | "goodbye") => {
    if (state === CLOSED) return;
    state = CLOSED;
    clearTimeout(connectTimer);
    clearTimeout(graceTimer);
    clearInterval(qualityTimer);
    abort?.abort();
    const closing = peer;
    const ended = stream;
    const closePeer = () => {
      try {
        closing?.close();
      } catch {
        /* already closed */
      }
    };
    const endStream = () => {
      if (ended) options.onStreamEnd(ended);
    };
    if (linger !== "speech") endStream();
    if (linger) {
      setTimeout(() => {
        closePeer();
        if (linger === "speech") endStream();
      }, CLOSE_LINGER_MS);
    } else closePeer();
    emit("close", { code, reason });
  };

  const connectTimer = setTimeout(
    () => finish(WEBRTC_UNAVAILABLE_CODE, "webrtc connect timeout"),
    options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
  );

  const attachMicrophone = () => {
    if (!sender || state === CLOSED) return;
    void sender.replaceTrack(microphone ?? null).catch(() => undefined);
  };

  /** Tells the relay how the agent's voice reached this page since the last report. */
  const reportQuality = () => {
    const connection = peer;
    if (state !== OPEN || typeof connection?.getStats !== "function") return;
    connection.getStats().then(
      (stats) => {
        if (state !== OPEN || channel?.readyState !== "open") return;
        const { totals, report } = qualityReport(stats, received);
        received = totals;
        if (report) channel.send(JSON.stringify({ type: "transport.quality", platform: "web", ...report }));
      },
      () => undefined
    );
  };

  const gathered = (connection: RTCPeerConnection) =>
    new Promise<void>((resolve) => {
      if (connection.iceGatheringState === "complete") return resolve();
      const timer = setTimeout(resolve, GATHER_TIMEOUT_MS);
      connection.addEventListener("icegatheringstatechange", () => {
        if (connection.iceGatheringState !== "complete") return;
        clearTimeout(timer);
        resolve();
      });
    });

  const open = async () => {
    if (typeof Peer !== "function" || typeof request !== "function") {
      finish(WEBRTC_UNAVAILABLE_CODE, "webrtc not supported");
      return;
    }
    const connection = new Peer(options.iceServers ? { iceServers: options.iceServers } : {});
    peer = connection;
    sender = connection.addTransceiver("audio", { direction: "sendrecv" }).sender;
    attachMicrophone();
    const events = connection.createDataChannel("events");
    channel = events;

    connection.addEventListener("track", (event) => {
      if (state === CLOSED) return;
      stream = event.streams[0] ?? new MediaStream([event.track]);
      options.onStream(stream);
    });
    connection.addEventListener("connectionstatechange", () => {
      clearTimeout(graceTimer);
      const now = connection.connectionState;
      // Before the session opened, a failure means this network will not carry WebRTC.
      if (now === "failed" || now === "closed") finish(state === OPEN ? 1006 : WEBRTC_UNAVAILABLE_CODE, now);
      else if (now === "disconnected") {
        graceTimer = setTimeout(() => finish(1006, "disconnected"), DISCONNECT_GRACE_MS);
      }
    });
    events.addEventListener("open", () => {
      if (state !== CONNECTING) return;
      state = OPEN;
      clearTimeout(connectTimer);
      qualityTimer = setInterval(reportQuality, QUALITY_INTERVAL_MS);
      emit("open", undefined);
    });
    events.addEventListener("message", (event: MessageEvent) => {
      if (state === CLOSED || typeof event.data !== "string") return;
      const data = event.data;
      if (data.length < 256 && data.includes('"transport.close"')) {
        // The relay's close code and reason, which a peer connection cannot carry.
        let code = 1000;
        let reason = "";
        try {
          const parsed = JSON.parse(data) as { code?: unknown; reason?: unknown };
          if (typeof parsed.code === "number") code = parsed.code;
          if (typeof parsed.reason === "string") reason = parsed.reason;
        } catch {
          /* a close without details */
        }
        finish(code, reason, "speech");
        return;
      }
      emit("message", { data });
    });
    events.addEventListener("close", () => finish(state === OPEN ? 1006 : WEBRTC_UNAVAILABLE_CODE, "channel closed"));

    await connection.setLocalDescription(await connection.createOffer());
    await gathered(connection);
    if (state === CLOSED) return;
    let response: Response;
    try {
      response = await request(options.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {})
        },
        body: JSON.stringify({ sdp: connection.localDescription?.sdp ?? "" }),
        ...(abort ? { signal: abort.signal } : {})
      });
    } catch {
      finish(WEBRTC_UNAVAILABLE_CODE, "webrtc signalling failed");
      return;
    }
    if (state === CLOSED) return;
    if (response.status === 401 || response.status === 403) {
      finish(UNAUTHORIZED_CLOSE_CODE, "unauthorized");
      return;
    }
    if (response.status === 429) {
      finish(1013, "too many connection attempts");
      return;
    }
    let answer: { sdp?: unknown } = {};
    try {
      answer = (await response.json()) as { sdp?: unknown };
    } catch {
      /* treated as no answer */
    }
    if (state === CLOSED) return;
    if (!response.ok || typeof answer.sdp !== "string") {
      // 404: the relay has WebRTC off. 503: it has no room. Either way the WebSocket still works.
      finish(WEBRTC_UNAVAILABLE_CODE, `webrtc refused (${response.status})`);
      return;
    }
    await connection.setRemoteDescription({ type: "answer", sdp: answer.sdp });
  };

  // Not before the caller has its listeners on: a failure in the first step
  // closes the socket, and that close must be heard.
  void Promise.resolve()
    .then(open)
    .catch(() => finish(WEBRTC_UNAVAILABLE_CODE, "webrtc setup failed"));

  return {
    get readyState() {
      return state;
    },
    // What waits in the events channel: live video holds its frames back when it grows.
    get bufferedAmount() {
      return channel?.bufferedAmount ?? 0;
    },
    binaryType: "arraybuffer",
    send(data) {
      // Audio does not travel this way: the microphone is a track.
      if (typeof data !== "string" || state !== OPEN || channel?.readyState !== "open") return;
      channel.send(data);
    },
    close(code = 1000, reason = "") {
      if (state === CLOSED) return;
      if (state === OPEN && channel?.readyState === "open") {
        try {
          channel.send(JSON.stringify({ type: "transport.close" }));
        } catch {
          /* the relay notices the connection closing instead */
        }
      }
      finish(code, reason, state === OPEN ? "goodbye" : undefined);
    },
    addEventListener(type, listener) {
      (listeners[type] as Array<typeof listener>).push(listener);
    },
    setMicrophone(track) {
      microphone = track;
      attachMicrophone();
    }
  };
}
