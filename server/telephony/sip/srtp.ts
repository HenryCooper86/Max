/**
 * SRTP (RFC 3711) for the audio of a call whose keys were agreed in SDP
 * (SDES, RFC 4568): AES-128 in counter mode with an HMAC-SHA1 tag of 80 or 32
 * bits, the two suites every SIP phone and PBX has.
 *
 * A packet in is authenticated before anything else looks at it, so audio from
 * someone without the key is dropped before it can latch the stream or move
 * the replay window. RTCP is not used by the relay, so SRTCP is not either.
 */

import { createCipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export type SrtpSuite = "AES_CM_128_HMAC_SHA1_80" | "AES_CM_128_HMAC_SHA1_32";

export const SRTP_SUITES: readonly SrtpSuite[] = ["AES_CM_128_HMAC_SHA1_80", "AES_CM_128_HMAC_SHA1_32"];

const MASTER_KEY_BYTES = 16;
const MASTER_SALT_BYTES = 14;
/** The master key and salt, as `inline:` carries them. */
export const KEY_MATERIAL_BYTES = MASTER_KEY_BYTES + MASTER_SALT_BYTES;
const AUTH_KEY_BYTES = 20;
const HEADER_BYTES = 12;
const REPLAY_WINDOW = 64n;
/** Streams (SSRCs) a receiver keeps state for; a new one beyond this replaces the oldest. */
const MAX_STREAMS = 4;
/** Streams replaced, remembered by where they had got to, so their old packets cannot be played again. */
const MAX_RETIRED = 256;

const tagBytes = (suite: SrtpSuite): number => (suite === "AES_CM_128_HMAC_SHA1_80" ? 10 : 4);

/** Fresh key material: 16 bytes of master key, then 14 of master salt. */
export function newKeyMaterial(): Buffer {
  return randomBytes(KEY_MATERIAL_BYTES);
}

/** The AES-CM key derivation of RFC 3711 section 4.3.3, with a key derivation rate of 0. */
function derive(masterKey: Buffer, masterSalt: Buffer, label: number, length: number): Buffer {
  // x = (label || r) XOR master salt, with r = 0, label at byte 7 of the 14-byte salt; IV = x * 2^16.
  const iv = Buffer.alloc(16);
  masterSalt.copy(iv, 0);
  iv[7] = (iv[7] as number) ^ label;
  const cipher = createCipheriv("aes-128-ctr", masterKey, iv);
  return cipher.update(Buffer.alloc(length));
}

export type SessionKeys = { cipherKey: Buffer; salt: Buffer; authKey: Buffer };

/** The RTP session keys (labels 0, 1 and 2) for one direction's key material. */
export function sessionKeys(material: Buffer): SessionKeys {
  const masterKey = material.subarray(0, MASTER_KEY_BYTES);
  const masterSalt = material.subarray(MASTER_KEY_BYTES, KEY_MATERIAL_BYTES);
  return {
    cipherKey: derive(masterKey, masterSalt, 0, 16),
    authKey: derive(masterKey, masterSalt, 1, AUTH_KEY_BYTES),
    salt: derive(masterKey, masterSalt, 2, MASTER_SALT_BYTES)
  };
}

/** Where the payload starts: after the CSRCs and any header extension. Undefined when the header does not fit. */
function payloadOffset(packet: Buffer, end: number): number | undefined {
  if (end < HEADER_BYTES) return undefined;
  const first = packet[0] as number;
  if (first >> 6 !== 2) return undefined;
  let offset = HEADER_BYTES + 4 * (first & 0x0f);
  if (first & 0x10) {
    if (offset + 4 > end) return undefined;
    offset += 4 + 4 * packet.readUInt16BE(offset + 2);
  }
  return offset <= end ? offset : undefined;
}

/** The AES-CM IV for a packet: (salt * 2^16) XOR (SSRC * 2^64) XOR (index * 2^16). */
function packetIv(salt: Buffer, ssrc: number, index: bigint): Buffer {
  const iv = Buffer.alloc(16);
  salt.copy(iv, 0);
  const mix = Buffer.alloc(16);
  mix.writeUInt32BE(ssrc >>> 0, 4);
  mix.writeUInt32BE(Number((index >> 16n) & 0xffffffffn), 8);
  mix.writeUInt16BE(Number(index & 0xffffn), 12);
  for (let i = 0; i < 16; i += 1) iv[i] = (iv[i] as number) ^ (mix[i] as number);
  return iv;
}

function crypt(keys: SessionKeys, ssrc: number, index: bigint, data: Buffer): Buffer {
  return createCipheriv("aes-128-ctr", keys.cipherKey, packetIv(keys.salt, ssrc, index)).update(data);
}

function tag(keys: SessionKeys, suite: SrtpSuite, authenticated: Buffer, roc: number): Buffer {
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(roc >>> 0, 0);
  return createHmac("sha1", keys.authKey).update(authenticated).update(counter).digest().subarray(0, tagBytes(suite));
}

/** Encrypts the relay's own packets: one stream (one SSRC), so one rollover counter. */
export class SrtpSender {
  private readonly keys: SessionKeys;
  private roc = 0;
  private lastSequence: number | undefined;

  constructor(
    private readonly suite: SrtpSuite,
    material: Buffer
  ) {
    this.keys = sessionKeys(material);
  }

  /** An RTP packet in, the SRTP packet out. */
  protect(packet: Buffer): Buffer {
    const offset = payloadOffset(packet, packet.length);
    if (offset === undefined) throw new Error("not an RTP packet");
    const sequence = packet.readUInt16BE(2);
    // The sequence wrapped: the rollover counter counts it (section 3.3.1).
    if (this.lastSequence !== undefined && sequence < this.lastSequence && this.lastSequence - sequence > 0x8000) {
      this.roc = (this.roc + 1) >>> 0;
    }
    this.lastSequence = sequence;
    const index = (BigInt(this.roc) << 16n) | BigInt(sequence);
    const out = Buffer.alloc(packet.length + tagBytes(this.suite));
    packet.copy(out, 0, 0, offset);
    crypt(this.keys, packet.readUInt32BE(8), index, packet.subarray(offset)).copy(out, offset);
    tag(this.keys, this.suite, out.subarray(0, packet.length), this.roc).copy(out, packet.length);
    return out;
  }
}

type Stream = { roc: number; highest: number; highestIndex: bigint; window: bigint };

/** Checks and decrypts the other side's packets: a rollover counter and a replay window per SSRC. */
export class SrtpReceiver {
  private readonly keys: SessionKeys;
  private readonly streams = new Map<number, Stream>();
  private readonly retired = new Map<number, bigint>();

  constructor(
    private readonly suite: SrtpSuite,
    material: Buffer
  ) {
    this.keys = sessionKeys(material);
  }

  /** The RTP packet, or undefined when it fails authentication, is a replay, or is not SRTP at all. */
  unprotect(packet: Buffer): Buffer | undefined {
    const tagLength = tagBytes(this.suite);
    const end = packet.length - tagLength;
    const offset = payloadOffset(packet, end);
    if (offset === undefined) return undefined;
    const ssrc = packet.readUInt32BE(8);
    const sequence = packet.readUInt16BE(2);
    const stream = this.streams.get(ssrc);

    // The rollover counter the sender most likely used (RFC 3711 appendix A).
    let roc = stream?.roc ?? 0;
    if (stream) {
      if (stream.highest < 0x8000) {
        if (sequence - stream.highest > 0x8000) roc = (stream.roc - 1) >>> 0;
      } else if (stream.highest - 0x8000 > sequence) roc = (stream.roc + 1) >>> 0;
    }
    const index = (BigInt(roc) << 16n) | BigInt(sequence);
    if (stream) {
      const behind = stream.highestIndex - index;
      if (behind >= REPLAY_WINDOW) return undefined;
      if (behind >= 0n && (stream.window >> behind) & 1n) return undefined;
    } else {
      const floor = this.retired.get(ssrc);
      if (floor !== undefined && index <= floor) return undefined;
    }

    const expected = tag(this.keys, this.suite, packet.subarray(0, end), roc);
    const received = packet.subarray(end);
    if (!timingSafeEqual(expected, received)) return undefined;

    if (!stream) {
      if (this.streams.size >= MAX_STREAMS) {
        const [oldest, old] = this.streams.entries().next().value as [number, Stream];
        this.streams.delete(oldest);
        this.retired.delete(oldest);
        this.retired.set(oldest, old.highestIndex);
        if (this.retired.size > MAX_RETIRED) this.retired.delete(this.retired.keys().next().value as number);
      }
      this.retired.delete(ssrc);
      this.streams.set(ssrc, { roc, highest: sequence, highestIndex: index, window: 1n });
    } else if (index > stream.highestIndex) {
      const ahead = index - stream.highestIndex;
      stream.window = ahead >= REPLAY_WINDOW ? 1n : ((stream.window << ahead) | 1n) & ((1n << REPLAY_WINDOW) - 1n);
      stream.highestIndex = index;
      stream.highest = sequence;
      stream.roc = roc;
    } else {
      stream.window |= 1n << (stream.highestIndex - index);
    }

    const out = Buffer.alloc(end);
    packet.copy(out, 0, 0, offset);
    crypt(this.keys, ssrc, index, packet.subarray(offset, end)).copy(out, offset);
    return out;
  }
}
