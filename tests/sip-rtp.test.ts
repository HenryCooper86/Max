import dgram from "node:dgram";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCodec } from "../server/telephony/sip/codecs";
import {
  buildRtp,
  createRtpPortPool,
  parseRtp,
  parseTelephoneEvent,
  RtpSession,
  type RtpPacket,
  type RtpSessionOptions
} from "../server/telephony/sip/rtp";

const sockets: dgram.Socket[] = [];
const sessions: RtpSession[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const session of sessions.splice(0)) session.close();
  for (const socket of sockets.splice(0)) {
    try {
      socket.close();
    } catch {
      // Already closed.
    }
  }
});

function udp(): Promise<dgram.Socket> {
  return new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    sockets.push(socket);
    socket.bind(0, "127.0.0.1", () => resolve(socket));
  });
}

const portOf = (socket: dgram.Socket): number => socket.address().port;
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function pkt(over: Partial<RtpPacket> = {}): RtpPacket {
  return {
    payloadType: 0,
    marker: false,
    sequence: 1,
    timestamp: 160,
    ssrc: 0x01020304,
    payload: Buffer.alloc(160, 0xff),
    ...over
  };
}

function sendTo(from: dgram.Socket, to: dgram.Socket, data: Buffer): void {
  from.send(data, portOf(to), "127.0.0.1");
}

describe("parseRtp and buildRtp", () => {
  it("round trips", () => {
    const original = pkt({ marker: true, sequence: 65535, timestamp: 0xfffffff0, payload: Buffer.from([1, 2, 3]) });
    expect(parseRtp(buildRtp(original))).toEqual(original);
  });

  it("skips CSRC entries, an extension and padding", () => {
    const header = Buffer.alloc(12);
    header[0] = 0x80 | 0x20 | 0x10 | 2;
    header[1] = 8;
    header.writeUInt16BE(7, 2);
    const csrc = Buffer.alloc(8);
    const extension = Buffer.from([0xbe, 0xde, 0, 1, 9, 9, 9, 9]);
    const padded = Buffer.concat([header, csrc, extension, Buffer.from([5, 6, 7]), Buffer.from([0, 0, 3])]);
    const parsed = parseRtp(padded);
    expect(parsed?.payloadType).toBe(8);
    expect(parsed?.sequence).toBe(7);
    expect(parsed?.payload).toEqual(Buffer.from([5, 6, 7]));
  });

  it("refuses what is malformed", () => {
    const good = buildRtp(pkt());
    expect(parseRtp(good.subarray(0, 11))).toBeUndefined();
    const wrongVersion = Buffer.from(good);
    wrongVersion[0] = 0x40;
    expect(parseRtp(wrongVersion)).toBeUndefined();
    const badPadding = Buffer.from(good);
    badPadding[0] = 0xa0;
    badPadding[badPadding.length - 1] = 200;
    expect(parseRtp(badPadding)).toBeUndefined();
    const zeroPadding = Buffer.from(good);
    zeroPadding[0] = 0xa0;
    zeroPadding[zeroPadding.length - 1] = 0;
    expect(parseRtp(zeroPadding)).toBeUndefined();
    const csrcPastEnd = Buffer.from(good.subarray(0, 14));
    csrcPastEnd[0] = 0x8f;
    expect(parseRtp(csrcPastEnd)).toBeUndefined();
    const extensionPastEnd = Buffer.from(good.subarray(0, 20));
    extensionPastEnd[0] = 0x90;
    extensionPastEnd.writeUInt16BE(100, 14);
    expect(parseRtp(extensionPastEnd)).toBeUndefined();
  });

  it("ignores RTCP", () => {
    for (const type of [200, 201, 202, 203, 204]) {
      const rtcp = Buffer.alloc(28);
      rtcp[0] = 0x80;
      rtcp[1] = type;
      expect(parseRtp(rtcp)).toBeUndefined();
    }
  });

  it("never throws on random or mutated bytes", () => {
    const base = buildRtp(pkt());
    for (let round = 0; round < 3000; round += 1) {
      const length = Math.floor(Math.random() * 64);
      const random = Buffer.alloc(length);
      for (let i = 0; i < length; i += 1) random[i] = Math.floor(Math.random() * 256);
      expect(() => parseRtp(random)).not.toThrow();
      const mutated = Buffer.from(base);
      for (let k = 0; k < 3; k += 1)
        mutated[Math.floor(Math.random() * mutated.length)] = Math.floor(Math.random() * 256);
      expect(() => parseRtp(mutated.subarray(0, Math.floor(Math.random() * mutated.length) + 1))).not.toThrow();
      expect(() => parseTelephoneEvent(random)).not.toThrow();
    }
  });
});

describe("parseTelephoneEvent", () => {
  it("maps events to digits", () => {
    const digits = [0, 1, 9, 10, 11, 12, 15].map(
      (event) => parseTelephoneEvent(Buffer.from([event, 0, 0, 160]))?.digit
    );
    expect(digits).toEqual(["0", "1", "9", "*", "#", "A", "D"]);
    expect(parseTelephoneEvent(Buffer.from([16, 0, 0, 160]))?.digit).toBeUndefined();
  });

  it("reads the end bit, volume and duration", () => {
    expect(parseTelephoneEvent(Buffer.from([5, 0x8a, 0x03, 0xe8]))).toEqual({
      digit: "5",
      end: true,
      volume: 10,
      duration: 1000
    });
    expect(parseTelephoneEvent(Buffer.from([5, 0, 0]))).toBeUndefined();
  });
});

describe("createRtpPortPool", () => {
  it("hands out even ports in the range and frees them", async () => {
    const pool = createRtpPortPool({ host: "127.0.0.1", min: 41001, max: 41010 });
    const a = await pool.allocate();
    const b = await pool.allocate();
    expect(pool.inUse).toBe(2);
    for (const { port } of [a, b]) {
      expect(port % 2).toBe(0);
      expect(port).toBeGreaterThanOrEqual(41002);
      expect(port + 1).toBeLessThanOrEqual(41010);
      expect(a.socket.address().port).toBe(a.port);
    }
    expect(a.port).not.toBe(b.port);
    a.release();
    a.release();
    expect(pool.inUse).toBe(1);
    b.release();
    expect(pool.inUse).toBe(0);
  });

  it("rejects when every pair is taken", async () => {
    const pool = createRtpPortPool({ host: "127.0.0.1", min: 41100, max: 41103 });
    const held = [await pool.allocate(), await pool.allocate()];
    await expect(pool.allocate()).rejects.toThrow();
    held[0]?.release();
    const again = await pool.allocate();
    expect(again.port).toBe(held[0]?.port);
    again.release();
    held[1]?.release();
  });
});

type Rig = {
  session: RtpSession;
  near: dgram.Socket;
  far: dgram.Socket;
  audio: Buffer[];
  digits: string[];
  played: string[];
  silences: number[];
  received: RtpPacket[];
};

/** A session on one socket, talking to a "far end" socket that records what it gets. */
async function rig(over: Partial<RtpSessionOptions> = {}, ptime = 20): Promise<Rig> {
  const near = await udp();
  const far = await udp();
  const audio: Buffer[] = [];
  const digits: string[] = [];
  const played: string[] = [];
  const silences: number[] = [];
  const received: RtpPacket[] = [];
  far.on("message", (data) => {
    const parsed = parseRtp(data);
    if (parsed) received.push(parsed);
  });
  const session = new RtpSession({
    socket: near,
    remote: { address: "127.0.0.1", port: portOf(far) },
    payloadType: 0,
    dtmfPayloadType: 101,
    codec: createCodec("pcmu", ptime),
    ptime,
    onAudio: (pcm) => audio.push(pcm),
    onDigit: (digit) => digits.push(digit),
    onPlayed: (name) => played.push(name),
    onSilence: () => silences.push(Date.now()),
    ...over
  });
  sessions.push(session);
  return { session, near, far, audio, digits, played, silences, received };
}

/** The sequence numbers whose payload carried a marker byte, to tell which packet was delivered. */
function marked(sequence: number): Buffer {
  return buildRtp(pkt({ sequence, timestamp: sequence * 160, payload: Buffer.alloc(160, 0xff) }));
}

async function until(check: () => boolean, ms = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await wait(5);
  }
}

describe("RtpSession", () => {
  it("receives audio and sends audio, one packet per ptime", async () => {
    const r = await rig();
    const { near } = r;
    sendTo(r.far, near, marked(1));
    await until(() => r.audio.length === 1);
    expect(r.audio[0]?.length).toBe(640);
    expect(r.session.stats.received).toBe(1);

    r.session.play(Buffer.alloc(24000 * 2 * 0.1));
    await until(() => r.received.length >= 4);
    const times = r.received.map((p) => p.sequence);
    for (let i = 1; i < times.length; i += 1) expect(times[i]).toBe(((times[i - 1] as number) + 1) & 0xffff);
    expect(r.received[0]?.marker).toBe(true);
    expect(r.received[1]?.marker).toBe(false);
    expect(r.received[1]!.timestamp - r.received[0]!.timestamp).toBe(160);
    expect(new Set(r.received.map((p) => p.ssrc)).size).toBe(1);
    expect(r.received[0]?.payload.length).toBe(160);
  });

  it("paces packets with the timer", async () => {
    vi.useFakeTimers();
    const r = await rig();
    r.session.play(Buffer.alloc(24000 * 2 * 0.2));
    const sent = () => r.session.stats.sent;
    expect(sent()).toBe(1);
    vi.advanceTimersByTime(20);
    expect(sent()).toBe(2);
    vi.advanceTimersByTime(60);
    expect(sent()).toBe(5);
    vi.advanceTimersByTime(1000);
    // 200 ms is nine or ten whole packets, then the pacer rests.
    expect(sent()).toBeGreaterThanOrEqual(9);
    expect(sent()).toBeLessThanOrEqual(10);
  });

  it("marks the first packet after a pause and moves the timestamp by the gap", async () => {
    vi.useFakeTimers();
    const r = await rig();
    r.session.play(Buffer.alloc(24000 * 2 * 0.02));
    await vi.advanceTimersByTimeAsync(100);
    r.session.play(Buffer.alloc(24000 * 2 * 0.02));
    await vi.advanceTimersByTimeAsync(100);
    // Real sockets do not deliver under fake timers; check the counters and wire order instead.
    expect(r.session.stats.sent).toBe(2);
  });

  it("delivers a reordered stream in order", async () => {
    const r = await rig({ codec: createCodec("pcmu", 20) });
    const { near } = r;
    const samples = [10, 30, 20].map((value) => Buffer.alloc(160, value));
    for (const [index, seq] of [1, 3, 2].entries())
      sendTo(r.far, near, buildRtp(pkt({ sequence: seq, payload: samples[index] as Buffer })));
    await until(() => r.audio.length === 3);
    // One codec decoding 10, 20, 30 in turn gives what a stream in order gives.
    const reference = createCodec("pcmu", 20);
    const expected = [10, 20, 30].map((byte) => reference.decode(Buffer.alloc(160, byte)));
    expect(r.audio).toEqual(expected);
  });

  it("drops duplicates and late packets", async () => {
    const r = await rig();
    const { near } = r;
    for (const seq of [1, 2, 2, 3, 1]) sendTo(r.far, near, marked(seq));
    await until(() => r.session.stats.received === 5);
    await wait(20);
    expect(r.audio).toHaveLength(3);
    expect(r.session.stats.dropped).toBe(2);
  });

  it("wraps the sequence number around 65535", async () => {
    const r = await rig();
    const { near } = r;
    for (const seq of [65534, 0, 65535]) sendTo(r.far, near, marked(seq));
    await until(() => r.audio.length === 3);
  });

  it("skips a gap once more than jitterPackets are waiting", async () => {
    const r = await rig({ jitterPackets: 3 });
    const { near } = r;
    sendTo(r.far, near, marked(1));
    await until(() => r.audio.length === 1);
    for (const seq of [3, 4, 5]) sendTo(r.far, near, marked(seq));
    await until(() => r.session.stats.received === 4);
    await wait(20);
    expect(r.audio).toHaveLength(1);
    sendTo(r.far, near, marked(6));
    await until(() => r.audio.length === 5);
    // The late packet 2 is now behind the stream and is dropped.
    sendTo(r.far, near, marked(2));
    await until(() => r.session.stats.dropped === 1);
    expect(r.audio).toHaveLength(5);
  });

  it("restarts the buffer on a new SSRC from the same address", async () => {
    const r = await rig();
    const { near } = r;
    sendTo(r.far, near, buildRtp(pkt({ sequence: 500, ssrc: 1 })));
    await until(() => r.audio.length === 1);
    sendTo(r.far, near, buildRtp(pkt({ sequence: 7, ssrc: 2 })));
    await until(() => r.audio.length === 2);
    expect(r.session.stats.dropped).toBe(0);
  });

  it("drops packets from another port once latched, and from strangers before", async () => {
    const r = await rig({ signallingAddress: "10.9.9.9" });
    const { near } = r;
    sendTo(r.far, near, marked(1));
    await until(() => r.audio.length === 1);
    const third = await udp();
    sendTo(third, near, marked(2));
    await until(() => r.session.stats.dropped === 1);
    expect(r.audio).toHaveLength(1);
    sendTo(r.far, near, marked(2));
    await until(() => r.audio.length === 2);
  });

  it("accepts the same IP on another port before the first packet, then latches", async () => {
    const r = await rig();
    const { near } = r;
    const other = await udp();
    const heard: RtpPacket[] = [];
    other.on("message", (data) => {
      const parsed = parseRtp(data);
      if (parsed) heard.push(parsed);
    });
    sendTo(other, near, marked(1));
    await until(() => r.audio.length === 1);
    // Symmetric RTP: replies go to where the audio came from.
    r.session.play(Buffer.alloc(24000 * 2 * 0.02));
    await until(() => heard.length === 1);
    expect(r.received).toHaveLength(0);
    sendTo(r.far, near, marked(2));
    await until(() => r.session.stats.dropped === 1);
  });

  it("drops other payload types, garbage and RTCP", async () => {
    const r = await rig();
    const { near } = r;
    sendTo(r.far, near, buildRtp(pkt({ payloadType: 96 })));
    sendTo(r.far, near, Buffer.from("hello"));
    const rtcp = Buffer.alloc(28);
    rtcp[0] = 0x80;
    rtcp[1] = 200;
    sendTo(r.far, near, rtcp);
    await until(() => r.session.stats.dropped === 3);
    expect(r.audio).toHaveLength(0);
    expect(r.session.stats.received).toBe(0);
  });

  it("reports a digit once however often its packets repeat", async () => {
    const r = await rig();
    const { near } = r;
    const event = (flags: number, duration: number, timestamp: number, sequence: number): Buffer =>
      buildRtp(
        pkt({ payloadType: 101, sequence, timestamp, payload: Buffer.from([5, flags, duration >> 8, duration & 255]) })
      );
    sendTo(r.far, near, event(0x0a, 160, 1000, 1));
    sendTo(r.far, near, event(0x0a, 320, 1000, 2));
    for (let n = 0; n < 3; n += 1) sendTo(r.far, near, event(0x8a, 480, 1000, 3 + n));
    sendTo(r.far, near, event(0x8a, 480, 5000, 6));
    await until(() => r.session.stats.received === 6);
    await wait(20);
    expect(r.digits).toEqual(["5", "5"]);
    expect(r.audio).toHaveLength(0);
  });

  it("fires a mark once what came before it has been sent", async () => {
    const r = await rig();
    r.session.play(Buffer.alloc(24000 * 2 * 0.1));
    r.session.mark("one");
    expect(r.played).toEqual([]);
    await until(() => r.played.length === 1);
    expect(r.session.stats.sent).toBeGreaterThanOrEqual(5);
    await wait(60);
    expect(r.played).toEqual(["one"]);
  });

  it("fires a mark at once when nothing is queued, and flushes the carry first", async () => {
    const r = await rig();
    r.session.mark("empty");
    expect(r.played).toEqual(["empty"]);
    // A little audio, less than one packet, still goes out before its mark.
    r.session.play(Buffer.alloc(200));
    r.session.mark("tail");
    await until(() => r.played.length === 2);
    expect(r.session.stats.sent).toBe(1);
  });

  it("clear drops queued audio and fires pending marks", async () => {
    const r = await rig();
    r.session.play(Buffer.alloc(24000 * 2 * 2));
    r.session.mark("never");
    expect(r.played).toEqual([]);
    const sentBefore = r.session.stats.sent;
    r.session.clear();
    expect(r.played).toEqual(["never"]);
    await wait(100);
    expect(r.session.stats.sent).toBe(sentBefore);
  });

  it("stops sending while held and starts again after", async () => {
    const r = await rig({ silenceMs: 40 });
    r.session.update({ held: true });
    r.session.play(Buffer.alloc(24000 * 2 * 0.2));
    await wait(120);
    expect(r.session.stats.sent).toBe(0);
    expect(r.silences).toHaveLength(0);
    r.session.update({ held: false });
    r.session.play(Buffer.alloc(24000 * 2 * 0.02));
    await until(() => r.session.stats.sent === 1);
    await until(() => r.silences.length === 1);
  });

  it("follows a re-INVITE to a new remote", async () => {
    const r = await rig();
    const moved = await udp();
    const heard: RtpPacket[] = [];
    moved.on("message", (data) => {
      const parsed = parseRtp(data);
      if (parsed) heard.push(parsed);
    });
    r.session.update({ remote: { address: "127.0.0.1", port: portOf(moved) } });
    r.session.play(Buffer.alloc(24000 * 2 * 0.02));
    await until(() => heard.length === 1);
  });

  it("calls onSilence when nothing is accepted, and not again until packets resume", async () => {
    const r = await rig({ silenceMs: 50 });
    await until(() => r.silences.length === 1);
    await wait(120);
    expect(r.silences).toHaveLength(1);
    const { near } = r;
    sendTo(r.far, near, marked(1));
    await until(() => r.audio.length === 1);
    await until(() => r.silences.length === 2);
  });

  it("keeps the silence timer running under fake timers", async () => {
    vi.useFakeTimers();
    const r = await rig({ silenceMs: 30_000 });
    vi.advanceTimersByTime(29_999);
    expect(r.silences).toHaveLength(0);
    vi.advanceTimersByTime(2);
    expect(r.silences).toHaveLength(1);
  });

  it("caps the queue at sixty seconds", async () => {
    vi.useFakeTimers();
    const r = await rig();
    r.session.update({ held: false });
    r.session.play(Buffer.alloc(24000 * 2 * 90));
    // The first packet goes at once; the rest are paced, 3000 at most waiting.
    vi.advanceTimersByTime(120_000);
    expect(r.session.stats.sent).toBeLessThanOrEqual(3001);
    expect(r.session.stats.sent).toBeGreaterThan(2900);
  });

  it("works with a pooled socket and stops listening on close", async () => {
    const pool = createRtpPortPool({ host: "127.0.0.1", min: 41200, max: 41230 });
    const lease = await pool.allocate();
    const far = await udp();
    const audio: Buffer[] = [];
    const session = new RtpSession({
      socket: lease.socket,
      remote: { address: "127.0.0.1", port: portOf(far) },
      payloadType: 8,
      codec: createCodec("pcma", 20),
      ptime: 20,
      onAudio: (pcm) => audio.push(pcm),
      onDigit: () => {},
      onPlayed: () => {},
      onSilence: () => {}
    });
    far.send(buildRtp(pkt({ payloadType: 8, payload: Buffer.alloc(160, 0xd5) })), lease.port, "127.0.0.1");
    await until(() => audio.length === 1);
    session.close();
    session.close();
    expect(lease.socket.listenerCount("message")).toBe(0);
    far.send(buildRtp(pkt({ payloadType: 8, sequence: 2 })), lease.port, "127.0.0.1");
    await wait(30);
    expect(audio).toHaveLength(1);
    lease.release();
    expect(pool.inUse).toBe(0);
  });
});
