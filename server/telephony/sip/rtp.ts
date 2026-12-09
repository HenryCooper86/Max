/**
 * RTP (RFC 3550) for one phone call: packet parsing and building, the digits
 * of RFC 4733, a pool of UDP port pairs, and a session that moves audio
 * between the socket and a codec.
 *
 * Everything that arrives is from the network and may come from anyone who can
 * guess the port, so a packet is accepted only from the address the call set
 * up (see `RtpSession`), and parsing never throws.
 */

import { randomBytes, randomInt } from "node:crypto";
import dgram from "node:dgram";
import net from "node:net";
import type { MediaCodec } from "./codecs";
import type { SrtpReceiver, SrtpSender } from "./srtp";

/** Encrypted audio: the relay's packets are protected with `sender`, and the other side's checked with `receiver`. */
export type RtpCrypto = { sender: SrtpSender; receiver: SrtpReceiver };

export type RtpPacket = {
  payloadType: number;
  marker: boolean;
  sequence: number;
  timestamp: number;
  ssrc: number;
  payload: Buffer;
};

const HEADER_BYTES = 12;

/**
 * RFC 3550 header parse: version 2, CSRC list, header extension and padding
 * handled. Undefined for anything malformed. RTCP that lands on the port
 * (second byte 200 to 204) is undefined too.
 */
export function parseRtp(data: Buffer): RtpPacket | undefined {
  if (data.length < HEADER_BYTES) return undefined;
  const first = data[0] as number;
  const second = data[1] as number;
  if (first >> 6 !== 2) return undefined;
  if (second >= 200 && second <= 204) return undefined;
  let offset = HEADER_BYTES + 4 * (first & 0x0f);
  if (first & 0x10) {
    if (offset + 4 > data.length) return undefined;
    offset += 4 + 4 * data.readUInt16BE(offset + 2);
  }
  let end = data.length;
  if (first & 0x20) {
    const padding = data[data.length - 1] as number;
    if (padding === 0) return undefined;
    end -= padding;
  }
  if (offset > end) return undefined;
  return {
    payloadType: second & 0x7f,
    marker: (second & 0x80) !== 0,
    sequence: data.readUInt16BE(2),
    timestamp: data.readUInt32BE(4),
    ssrc: data.readUInt32BE(8),
    payload: data.subarray(offset, end)
  };
}

/** A packet with no CSRC, no extension and no padding. */
export function buildRtp(packet: RtpPacket): Buffer {
  const out = Buffer.allocUnsafe(HEADER_BYTES + packet.payload.length);
  out[0] = 0x80;
  out[1] = (packet.marker ? 0x80 : 0) | (packet.payloadType & 0x7f);
  out.writeUInt16BE(packet.sequence & 0xffff, 2);
  out.writeUInt32BE(packet.timestamp >>> 0, 4);
  out.writeUInt32BE(packet.ssrc >>> 0, 8);
  packet.payload.copy(out, HEADER_BYTES);
  return out;
}

const DIGITS = "0123456789*#ABCD";

/** RFC 4733 telephone-event payload: events 0-9, 10 is "*", 11 is "#", 12-15 are "A"-"D". */
export function parseTelephoneEvent(
  payload: Buffer
): { digit: string | undefined; end: boolean; volume: number; duration: number } | undefined {
  if (payload.length < 4) return undefined;
  const event = payload[0] as number;
  const flags = payload[1] as number;
  return {
    digit: event < DIGITS.length ? DIGITS[event] : undefined,
    end: (flags & 0x80) !== 0,
    volume: flags & 0x3f,
    duration: payload.readUInt16BE(2)
  };
}

export type RtpAddress = { address: string; port: number };

const noop = (): void => {};

function bindSocket(host: string, port: number): Promise<dgram.Socket> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket(net.isIPv6(host) ? "udp6" : "udp4");
    const failed = (error: Error): void => {
      socket.close();
      reject(error);
    };
    socket.once("error", failed);
    socket.bind(port, host, () => {
      socket.removeListener("error", failed);
      // An error after binding must not crash the process.
      socket.on("error", noop);
      resolve(socket);
    });
  });
}

/** UDP ports for audio: a free even port for RTP and the next one for RTCP, which is bound and ignored so nobody else takes it. */
export function createRtpPortPool(options: { host: string; min: number; max: number }): {
  /** Rejects when every pair in the range is taken or fails to bind. */
  allocate(): Promise<{ socket: dgram.Socket; port: number; release(): void }>;
  /** Pairs in use. */
  readonly inUse: number;
} {
  const first = options.min + (options.min % 2);
  const candidates: number[] = [];
  for (let port = first; port + 1 <= options.max && port + 1 <= 65535; port += 2) candidates.push(port);
  let inUse = 0;

  return {
    get inUse() {
      return inUse;
    },
    async allocate() {
      // Each candidate is tried at most once, in random order.
      const remaining = candidates.slice();
      while (remaining.length > 0) {
        const pick = randomInt(remaining.length);
        const port = remaining[pick] as number;
        remaining[pick] = remaining[remaining.length - 1] as number;
        remaining.pop();
        let rtp: dgram.Socket | undefined;
        let rtcp: dgram.Socket | undefined;
        try {
          rtp = await bindSocket(options.host, port);
          rtcp = await bindSocket(options.host, port + 1);
        } catch {
          rtp?.close();
          continue;
        }
        const control = rtcp;
        inUse += 1;
        let released = false;
        return {
          socket: rtp,
          port,
          release() {
            if (released) return;
            released = true;
            inUse -= 1;
            rtp.close();
            control.close();
          }
        };
      }
      throw new Error("no free RTP port in the range");
    }
  };
}

export type RtpSessionOptions = {
  /** Already bound, from the pool. */
  socket: dgram.Socket;
  /** From the other side's SDP. */
  remote: RtpAddress;
  /** Where the SIP signalling came from: before the first packet, audio is also accepted from this IP (NAT), and the session then latches. */
  signallingAddress?: string;
  payloadType: number;
  dtmfPayloadType?: number;
  codec: MediaCodec;
  ptime: number;
  /** Caller audio, decoded, in sequence order: PCM16 16 kHz. */
  onAudio(pcm16k: Buffer): void;
  onDigit(digit: string): void;
  /** Everything queued before `mark(name)` has been sent. */
  onPlayed(name: string): void;
  /** No packet accepted for `silenceMs` (default 30_000) while not on hold. */
  onSilence(): void;
  silenceMs?: number;
  /** Packets the jitter buffer holds while waiting for a missing one (default 3). */
  jitterPackets?: number;
  /** SRTP: absent for plain RTP. */
  crypto?: RtpCrypto;
};

const DEFAULT_SILENCE_MS = 30_000;
const DEFAULT_JITTER_PACKETS = 3;
/** The most assistant audio kept waiting to be sent. */
const MAX_QUEUE_MS = 60_000;

type Queued = { payload: Buffer } | { mark: string };

export class RtpSession {
  readonly stats = { received: 0, sent: 0, dropped: 0 };

  private readonly options: RtpSessionOptions;
  private readonly jitterPackets: number;
  private readonly silenceMs: number;
  private maxQueued: number;
  private remote: RtpAddress;
  private held = false;
  private closed = false;

  /** The source of the first accepted packet; from then on the only one accepted. */
  private latched: (RtpAddress & { ssrc: number }) | undefined;
  /** The next sequence number to deliver, and packets that arrived ahead of it. */
  private expected: number | undefined;
  private pending = new Map<number, Buffer>();
  private lastDigitTimestamp: number | undefined;
  private silenceTimer: NodeJS.Timeout | undefined;

  private queue: Queued[] = [];
  private queuedPayloads = 0;
  private pacer: NodeJS.Timeout | undefined;
  private sequence = randomInt(0x10000);
  private timestamp = randomBytes(4).readUInt32BE(0);
  private readonly ssrc = randomBytes(4).readUInt32BE(0);
  private lastSentAt: number | undefined;
  private needMarker = true;

  constructor(options: RtpSessionOptions) {
    this.options = options;
    this.remote = options.remote;
    this.jitterPackets = options.jitterPackets ?? DEFAULT_JITTER_PACKETS;
    this.silenceMs = options.silenceMs ?? DEFAULT_SILENCE_MS;
    this.maxQueued = Math.floor(MAX_QUEUE_MS / options.ptime);
    options.socket.on("message", this.onMessage);
    options.socket.on("error", noop);
    this.armSilence();
  }

  /** Assistant audio, PCM16 24 kHz, any length: encoded and queued; sent one packet per ptime. */
  play(pcm24k: Buffer): void {
    if (this.closed || this.held) return;
    this.enqueue(this.options.codec.encode(pcm24k));
  }

  /** Barge-in: drops what is queued and the codec's carry. Pending marks fire at once, since the audio before them will never play. */
  clear(): void {
    this.options.codec.reset();
    const queue = this.queue;
    this.queue = [];
    this.queuedPayloads = 0;
    this.stopPacer();
    this.needMarker = true;
    if (this.closed) return;
    for (const item of queue) if ("mark" in item) this.fire(item.mark);
  }

  /** Calls onPlayed(name) once everything queued so far has been sent. At once if nothing is queued. */
  mark(name: string): void {
    if (this.closed) return;
    this.enqueue(this.options.codec.flush());
    if (this.queue.length === 0) {
      this.fire(name);
      return;
    }
    this.queue.push({ mark: name });
  }

  /** A re-INVITE moved the other side, changed hold, or changed the codec. */
  update(change: {
    remote?: RtpAddress;
    held?: boolean;
    /** A new codec: what is queued in the old one is dropped, and the old codec is closed. */
    media?: { payloadType: number; dtmfPayloadType?: number; codec: MediaCodec; ptime: number };
    /** New SRTP keys (either side's): from the next packet on. */
    crypto?: RtpCrypto;
  }): void {
    if (this.closed) return;
    const { remote, media } = change;
    if (change.crypto) this.options.crypto = change.crypto;
    if (media) {
      const old = this.options.codec;
      this.clear();
      this.options.codec = media.codec;
      this.options.payloadType = media.payloadType;
      this.options.dtmfPayloadType = media.dtmfPayloadType;
      this.options.ptime = media.ptime;
      this.maxQueued = Math.floor(MAX_QUEUE_MS / media.ptime);
      if (old !== media.codec) old.close();
      // Packets in flight in the old format are not waited for.
      this.resetIncoming();
    }
    if (remote && (remote.address !== this.remote.address || remote.port !== this.remote.port)) {
      this.remote = remote;
      // The new source must be accepted afresh, as at the start of the call.
      this.latched = undefined;
      this.resetIncoming();
    }
    if (change.held !== undefined && change.held !== this.held) {
      this.held = change.held;
      if (this.held) {
        this.clear();
        this.disarmSilence();
      } else {
        this.armSilence();
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopPacer();
    this.disarmSilence();
    this.queue = [];
    this.queuedPayloads = 0;
    this.pending.clear();
    this.options.socket.removeListener("message", this.onMessage);
  }

  private fire(name: string): void {
    try {
      this.options.onPlayed(name);
    } catch {
      // A failing listener must not stop the pacer or the socket.
    }
  }

  private enqueue(payloads: Buffer[]): void {
    for (const payload of payloads) {
      this.queue.push({ payload });
      this.queuedPayloads += 1;
    }
    // Beyond a minute of audio the oldest goes, so a stuck far end cannot grow the queue without bound.
    while (this.queuedPayloads > this.maxQueued) {
      const index = this.queue.findIndex((item) => "payload" in item);
      this.queue.splice(index, 1);
      this.queuedPayloads -= 1;
    }
    if (this.queuedPayloads > 0) this.startPacer();
  }

  private startPacer(): void {
    if (this.pacer || this.closed) return;
    this.pacer = setInterval(() => this.tick(), this.options.ptime);
    this.pacer.unref();
    // A packet after a pause goes out now; right behind another it waits its turn.
    if (this.lastSentAt === undefined || Date.now() - this.lastSentAt >= this.options.ptime) this.tick();
  }

  private stopPacer(): void {
    if (this.pacer) clearInterval(this.pacer);
    this.pacer = undefined;
  }

  private fireMarksAtHead(): void {
    while (this.queue.length > 0 && "mark" in (this.queue[0] as Queued)) {
      const item = this.queue.shift() as { mark: string };
      this.fire(item.mark);
    }
  }

  private tick(): void {
    if (this.closed) return;
    this.fireMarksAtHead();
    const head = this.queue.shift();
    if (head && "payload" in head) {
      this.queuedPayloads -= 1;
      this.send(head.payload);
      this.fireMarksAtHead();
    }
    if (this.queue.length === 0) {
      this.stopPacer();
      this.needMarker = true;
    }
  }

  private send(payload: Buffer): void {
    const { codec, ptime } = this.options;
    const now = Date.now();
    if (this.lastSentAt !== undefined) {
      const gap = now - this.lastSentAt;
      // After a pause the far end must see the real elapsed time to play out right.
      this.timestamp =
        gap > ptime * 1.5
          ? (this.timestamp + Math.round((gap * codec.clockRate) / 1000)) >>> 0
          : (this.timestamp + codec.timestampStep) >>> 0;
      this.sequence = (this.sequence + 1) & 0xffff;
    }
    this.lastSentAt = now;
    const packet = buildRtp({
      payloadType: this.options.payloadType,
      marker: this.needMarker,
      sequence: this.sequence,
      timestamp: this.timestamp,
      ssrc: this.ssrc,
      payload
    });
    this.needMarker = false;
    const to = this.latched ?? this.remote;
    try {
      const crypto = this.options.crypto;
      this.options.socket.send(crypto ? crypto.sender.protect(packet) : packet, to.port, to.address, noop);
      this.stats.sent += 1;
    } catch {
      // The socket was closed under us: the call is ending.
    }
  }

  private armSilence(): void {
    this.disarmSilence();
    if (this.closed || this.held) return;
    this.silenceTimer = setTimeout(() => {
      this.silenceTimer = undefined;
      try {
        this.options.onSilence();
      } catch {
        // See fire().
      }
    }, this.silenceMs);
    this.silenceTimer.unref();
  }

  private disarmSilence(): void {
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    this.silenceTimer = undefined;
  }

  private resetIncoming(): void {
    this.expected = undefined;
    this.pending.clear();
    this.lastDigitTimestamp = undefined;
  }

  private readonly onMessage = (received: Buffer, from: dgram.RemoteInfo): void => {
    if (this.closed) return;
    // With SRTP nothing is read before the packet is authenticated, so a stranger cannot latch the stream.
    const crypto = this.options.crypto;
    const second = received[1] ?? 0;
    const data = crypto && !(second >= 200 && second <= 204) ? crypto.receiver.unprotect(received) : received;
    if (!data) {
      this.stats.dropped += 1;
      return;
    }
    const packet = parseRtp(data);
    const { payloadType, dtmfPayloadType } = this.options;
    if (!packet || (packet.payloadType !== payloadType && packet.payloadType !== dtmfPayloadType)) {
      this.stats.dropped += 1;
      return;
    }
    if (this.latched) {
      if (from.address !== this.latched.address || from.port !== this.latched.port) {
        this.stats.dropped += 1;
        return;
      }
    } else {
      const exact = from.address === this.remote.address && from.port === this.remote.port;
      const sameHost = from.address === this.remote.address || from.address === this.options.signallingAddress;
      if (!exact && !sameHost) {
        this.stats.dropped += 1;
        return;
      }
      this.latched = { address: from.address, port: from.port, ssrc: packet.ssrc };
    }
    if (this.latched.ssrc !== packet.ssrc) {
      // The far end restarted its stream: its numbering starts over.
      this.latched.ssrc = packet.ssrc;
      this.resetIncoming();
    }
    this.stats.received += 1;
    if (!this.held) this.armSilence();

    if (packet.payloadType === dtmfPayloadType) this.onTelephoneEvent(packet);
    else this.onAudioPacket(packet);
  };

  private onTelephoneEvent(packet: RtpPacket): void {
    // One event is many packets with one timestamp; only the first counts.
    if (packet.timestamp === this.lastDigitTimestamp) return;
    const event = parseTelephoneEvent(packet.payload);
    if (!event) {
      this.stats.dropped += 1;
      return;
    }
    this.lastDigitTimestamp = packet.timestamp;
    if (event.digit === undefined) return;
    try {
      this.options.onDigit(event.digit);
    } catch {
      // See fire().
    }
  }

  private onAudioPacket(packet: RtpPacket): void {
    const { sequence, payload } = packet;
    if (this.expected === undefined) {
      this.deliver(payload);
      this.expected = (sequence + 1) & 0xffff;
      return;
    }
    const ahead = (sequence - this.expected) & 0xffff;
    if (ahead >= 0x8000 || this.pending.has(sequence)) {
      // Late (already delivered or skipped) or a duplicate.
      this.stats.dropped += 1;
      return;
    }
    if (ahead > 0) {
      this.pending.set(sequence, payload);
      if (this.pending.size <= this.jitterPackets) return;
      // The missing packet is not coming: jump to the earliest one held.
      let nearest = sequence;
      for (const held of this.pending.keys())
        if (((held - this.expected) & 0xffff) < ((nearest - this.expected) & 0xffff)) nearest = held;
      this.expected = nearest;
    } else {
      this.pending.set(sequence, payload);
    }
    this.drain();
  }

  private drain(): void {
    while (this.expected !== undefined) {
      const payload = this.pending.get(this.expected);
      if (!payload) return;
      this.pending.delete(this.expected);
      this.expected = (this.expected + 1) & 0xffff;
      this.deliver(payload);
    }
  }

  private deliver(payload: Buffer): void {
    const pcm = this.options.codec.decode(payload);
    if (pcm.length === 0) return;
    try {
      this.options.onAudio(pcm);
    } catch {
      // See fire().
    }
  }
}
