import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createCodec, type MediaCodec } from "../server/telephony/sip/codecs";
import { loadOpus, type OpusFactory } from "../server/webrtc/opus";

let opus: OpusFactory;
beforeAll(async () => {
  opus = await loadOpus();
});

const open: MediaCodec[] = [];
afterEach(() => {
  for (const codec of open.splice(0)) codec.close();
});

function make(...args: Parameters<typeof createCodec>): MediaCodec {
  const codec = createCodec(...args);
  open.push(codec);
  return codec;
}

function tone(rate: number, hz: number, samples: number, phase = 0): Buffer {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1)
    pcm.writeInt16LE(Math.round(9000 * Math.sin(((i + phase) * 2 * Math.PI * hz) / rate)), i * 2);
  return pcm;
}

function level(pcm: Buffer): number {
  let sum = 0;
  for (let i = 0; i < pcm.length; i += 2) sum += pcm.readInt16LE(i) ** 2;
  return Math.sqrt(sum / Math.max(1, pcm.length / 2));
}

describe("createCodec", () => {
  it("rejects bad packet times", () => {
    for (const ptime of [0, 5, 15, 70, 20.5, Number.NaN]) expect(() => createCodec("pcmu", ptime)).toThrow();
    for (const ptime of [10, 20, 30, 40, 50, 60]) expect(() => createCodec("pcma", ptime)).not.toThrow();
  });

  it("needs a factory for Opus", () => {
    expect(() => createCodec("opus", 20)).toThrow(/Opus/);
  });

  it("reports clock rate and timestamp step", () => {
    expect(make("pcmu", 20).clockRate).toBe(8000);
    expect(make("pcmu", 20).timestampStep).toBe(160);
    expect(make("pcma", 30).timestampStep).toBe(240);
    expect(make("opus", 20, opus).clockRate).toBe(48000);
    expect(make("opus", 20, opus).timestampStep).toBe(960);
  });
});

describe.each(["pcmu", "pcma"] as const)("%s", (kind) => {
  it("round trips a tone in whole 160-byte payloads", () => {
    const codec = make(kind, 20);
    // 200 ms at 24 kHz is ten packets of 20 ms.
    const payloads = codec.encode(tone(24000, 1000, 4800));
    expect(payloads.length).toBeGreaterThanOrEqual(9);
    for (const payload of payloads) expect(payload.length).toBe(160);
    const heard = Buffer.concat(payloads.map((payload) => codec.decode(payload)));
    expect(heard.length).toBe(payloads.length * 640);
    expect(level(heard.subarray(1000))).toBeGreaterThan(4000);
  });

  it("scales payloads with the packet time", () => {
    const payloads = make(kind, 40).encode(tone(24000, 1000, 9600));
    expect(payloads.length).toBeGreaterThan(0);
    for (const payload of payloads) expect(payload.length).toBe(320);
  });

  it("keeps a carry between calls and flushes it padded with silence", () => {
    const codec = make(kind, 20);
    const silence = kind === "pcmu" ? 0xff : 0xd5;
    expect(codec.encode(tone(24000, 1000, 100))).toEqual([]);
    const [last] = codec.flush();
    expect(last?.length).toBe(160);
    expect(last?.[159]).toBe(silence);
    expect(codec.flush()).toEqual([]);
  });

  it("gives the same payloads however the input is chunked", () => {
    const whole = make(kind, 20).encode(tone(24000, 700, 4800));
    const chunked = make(kind, 20);
    const pcm = tone(24000, 700, 4800);
    const parts: Buffer[] = [];
    for (let at = 0; at < pcm.length; at += 333) parts.push(...chunked.encode(pcm.subarray(at, at + 333)));
    expect(parts).toEqual(whole);
  });

  it("reset drops the carry", () => {
    const codec = make(kind, 20);
    codec.encode(tone(24000, 1000, 100));
    codec.reset();
    expect(codec.flush()).toEqual([]);
  });

  it("decodes an empty payload to nothing", () => {
    expect(make(kind, 20).decode(Buffer.alloc(0)).length).toBe(0);
  });
});

describe("opus", () => {
  it("round trips a tone with 20 ms frames", () => {
    const codec = make("opus", 20, opus);
    const payloads = codec.encode(tone(24000, 1000, 24000));
    expect(payloads.length).toBe(50);
    const heard = Buffer.concat(payloads.map((payload) => codec.decode(payload)));
    // Sixteen kHz in 20 ms steps: 320 samples, 640 bytes each.
    expect(heard.length).toBe(50 * 640);
    expect(level(heard.subarray(heard.length / 2))).toBeGreaterThan(3000);
  });

  it("carries a partial frame and flushes it as one packet", () => {
    const codec = make("opus", 20, opus);
    expect(codec.encode(tone(24000, 1000, 200))).toEqual([]);
    expect(codec.flush()).toHaveLength(1);
    expect(codec.flush()).toEqual([]);
    codec.encode(tone(24000, 1000, 200));
    codec.reset();
    expect(codec.flush()).toEqual([]);
  });

  it("gives an empty buffer for payloads it cannot decode", () => {
    const codec = make("opus", 20, opus);
    expect(codec.decode(Buffer.alloc(0)).length).toBe(0);
    expect(codec.decode(Buffer.alloc(5000, 0xff)).length).toBe(0);
  });

  it("does nothing after close", () => {
    const codec = createCodec("opus", 20, opus);
    codec.close();
    codec.close();
    expect(codec.encode(tone(24000, 1000, 960))).toEqual([]);
    expect(codec.decode(Buffer.from([1, 2, 3])).length).toBe(0);
  });
});
