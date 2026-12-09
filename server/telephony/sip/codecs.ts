/**
 * The audio codecs of a phone call, behind one small interface: caller audio
 * comes in as RTP payloads and leaves as PCM16 at 16 kHz, assistant audio goes
 * the other way from PCM16 at 24 kHz into payloads of exactly one packet time.
 * G.711 reuses the resamplers of the Twilio bridge; Opus asks libopus for the
 * rates the relay already speaks, so no resampling is needed at all.
 */

import { alawDecode, alawEncode, Downsampler24to8, mulawDecode, mulawEncode, Upsampler8to16 } from "../g711";
import type { OpusFactory } from "../../webrtc/opus";
import type { Codec } from "./sdp";

export type MediaCodec = {
  /** The RTP clock rate: 8000 for G.711, 48000 for Opus (RFC 7587). */
  readonly clockRate: number;
  /** RTP timestamp increase per packet: clockRate * ptime / 1000. */
  readonly timestampStep: number;
  /** Caller audio: one RTP payload in, PCM16 mono at 16 kHz out (any length; the caller re-frames). Never throws: a payload it cannot decode gives an empty buffer. */
  decode(payload: Buffer): Buffer;
  /** Assistant audio: PCM16 mono at 24 kHz of any length in, whole payloads of exactly one ptime each out. Keeps a carry between calls. */
  encode(pcm24k: Buffer): Buffer[];
  /** Pads what is left in the carry to one whole payload of silence-padded audio, so the last syllable is not lost. Empty when nothing is left. */
  flush(): Buffer[];
  /** Barge-in: forgets the carry and the resampler state. */
  reset(): void;
  /** Frees the Opus state, if any. */
  close(): void;
};

const MULAW_SILENCE = 0xff;
const ALAW_SILENCE = 0xd5;
/** OPUS_SET_INBAND_FEC: lets the far end rebuild a lost packet from the next one. */
const OPUS_SET_INBAND_FEC = 4012;

/** Cuts whole payloads of `size` bytes off the front of a carry. */
function takeFrames(carry: Buffer, size: number): { frames: Buffer[]; rest: Buffer } {
  const frames: Buffer[] = [];
  let offset = 0;
  while (carry.length - offset >= size) {
    frames.push(Buffer.from(carry.subarray(offset, offset + size)));
    offset += size;
  }
  return { frames, rest: Buffer.from(carry.subarray(offset)) };
}

function createG711(kind: "pcmu" | "pcma", ptime: number): MediaCodec {
  const decodeG711 = kind === "pcmu" ? mulawDecode : alawDecode;
  const encodeG711 = kind === "pcmu" ? mulawEncode : alawEncode;
  const silence = kind === "pcmu" ? MULAW_SILENCE : ALAW_SILENCE;
  const payloadBytes = 8 * ptime;
  const upsampler = new Upsampler8to16();
  const downsampler = new Downsampler24to8();
  let carry: Buffer = Buffer.alloc(0);

  return {
    clockRate: 8000,
    timestampStep: 8 * ptime,
    decode: (payload) => upsampler.process(decodeG711(payload)),
    encode(pcm24k) {
      carry = Buffer.concat([carry, encodeG711(downsampler.process(pcm24k))]);
      const { frames, rest } = takeFrames(carry, payloadBytes);
      carry = rest;
      return frames;
    },
    flush() {
      if (carry.length === 0) return [];
      const last = Buffer.alloc(payloadBytes, silence);
      carry.copy(last);
      carry = Buffer.alloc(0);
      return [last];
    },
    reset() {
      carry = Buffer.alloc(0);
      upsampler.reset();
      downsampler.reset();
    },
    close() {}
  };
}

function createOpus(ptime: number, opus: OpusFactory): MediaCodec {
  const decoder = opus(16000);
  const encoder = opus(24000);
  try {
    encoder.encoderCTL(OPUS_SET_INBAND_FEC, 1);
  } catch {
    // Error correction is a nicety: the call works without it.
  }
  const frameSamples = (24000 * ptime) / 1000;
  const frameBytes = frameSamples * 2;
  let carry: Buffer = Buffer.alloc(0);
  let closed = false;

  const encodeFrames = (frames: Buffer[]): Buffer[] => {
    const out: Buffer[] = [];
    for (const frame of frames) {
      try {
        out.push(encoder.encode(frame, frameSamples));
      } catch {
        // A frame that cannot be encoded is a gap of one packet time, not a dead call.
      }
    }
    return out;
  };

  return {
    clockRate: 48000,
    timestampStep: 48 * ptime,
    decode(payload) {
      if (closed) return Buffer.alloc(0);
      try {
        return decoder.decode(payload);
      } catch {
        return Buffer.alloc(0);
      }
    },
    encode(pcm24k) {
      if (closed) return [];
      const whole = pcm24k.length - (pcm24k.length % 2);
      carry = Buffer.concat([carry, pcm24k.subarray(0, whole)]);
      const { frames, rest } = takeFrames(carry, frameBytes);
      carry = rest;
      return encodeFrames(frames);
    },
    flush() {
      if (closed || carry.length === 0) return [];
      const last = Buffer.alloc(frameBytes);
      carry.copy(last);
      carry = Buffer.alloc(0);
      return encodeFrames([last]);
    },
    reset() {
      carry = Buffer.alloc(0);
    },
    close() {
      if (closed) return;
      closed = true;
      carry = Buffer.alloc(0);
      decoder.delete();
      encoder.delete();
    }
  };
}

/** The codec of a call. `ptime` is the packet time in ms: 10 to 60 in steps of 10. */
export function createCodec(codec: Codec, ptime: number, opus?: OpusFactory): MediaCodec {
  if (!Number.isInteger(ptime) || ptime < 10 || ptime > 60 || ptime % 10 !== 0)
    throw new Error(`unsupported packet time: ${ptime}`);
  if (codec === "opus") {
    if (!opus) throw new Error("Opus is not available: libopus did not load");
    return createOpus(ptime, opus);
  }
  return createG711(codec, ptime);
}
