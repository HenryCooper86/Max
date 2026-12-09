import { createCipheriv } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildRtp, parseRtp } from "../server/telephony/sip/rtp";
import { newKeyMaterial, sessionKeys, SrtpReceiver, SrtpSender } from "../server/telephony/sip/srtp";

const hex = (text: string) => Buffer.from(text.replace(/\s/g, ""), "hex");

const packet = (sequence: number, payload = Buffer.alloc(160, sequence & 0xff), ssrc = 0xcafe) =>
  buildRtp({ payloadType: 0, marker: false, sequence, timestamp: sequence * 160, ssrc, payload });

describe("SRTP", () => {
  it("derives the session keys of RFC 3711 appendix B.3", () => {
    const keys = sessionKeys(
      Buffer.concat([hex("E1F97A0D3E018BE0D64FA32C06DE4139"), hex("0EC675AD498AFEEBB6960B3AABE6")])
    );
    expect(keys.cipherKey).toEqual(hex("C61E7A93744F39EE10734AFE3FF7A087"));
    expect(keys.salt).toEqual(hex("30CBBC08863D8C85D49DB34A9AE1"));
    expect(keys.authKey).toEqual(hex("CEBE321F6FF7716B6FD4AB49AF256A156D38BAA4"));
  });

  it("uses the AES-CM keystream of RFC 3711 appendix B.2", () => {
    // The counter mode SRTP builds on: Node's aes-128-ctr with the IV the RFC gives.
    const keystream = createCipheriv(
      "aes-128-ctr",
      hex("2B7E151628AED2A6ABF7158809CF4F3C"),
      hex("F0F1F2F3F4F5F6F7F8F9FAFBFCFD0000")
    ).update(Buffer.alloc(48));
    expect(keystream).toEqual(
      hex("E03EAD0935C95E80E166B16DD92B4EB4 D23513162B02D0F72A43A2FE4A5F97AB 41E95B3BB0A2E8DD477901E4FCA894C0")
    );
  });

  it.each([
    ["AES_CM_128_HMAC_SHA1_80", 10],
    ["AES_CM_128_HMAC_SHA1_32", 4]
  ] as const)("protects and opens packets with %s, across a sequence wrap", (suite, tagBytes) => {
    const material = newKeyMaterial();
    const sender = new SrtpSender(suite, material);
    const receiver = new SrtpReceiver(suite, material);
    for (let i = 0; i < 200; i += 1) {
      const plain = packet((65_500 + i) & 0xffff);
      const secret = sender.protect(plain);
      expect(secret.length).toBe(plain.length + tagBytes);
      // The header stays readable; the payload does not.
      expect(secret.subarray(0, 12)).toEqual(plain.subarray(0, 12));
      expect(secret.subarray(12, plain.length)).not.toEqual(plain.subarray(12));
      expect(receiver.unprotect(secret)).toEqual(plain);
    }
  });

  it("refuses replays, tampering, another key and packets too far behind", () => {
    const material = newKeyMaterial();
    const sender = new SrtpSender("AES_CM_128_HMAC_SHA1_80", material);
    const receiver = new SrtpReceiver("AES_CM_128_HMAC_SHA1_80", material);
    const sent = Array.from({ length: 100 }, (_, i) => sender.protect(packet(1000 + i)));

    expect(receiver.unprotect(sent[0]!)).toBeDefined();
    expect(receiver.unprotect(sent[0]!)).toBeUndefined();

    const tampered = Buffer.from(sent[1]!);
    tampered[20] = (tampered[20] as number) ^ 1;
    expect(receiver.unprotect(tampered)).toBeUndefined();
    // A tampered packet does not use up its number: the real one still opens.
    expect(receiver.unprotect(sent[1]!)).toBeDefined();

    const stranger = new SrtpSender("AES_CM_128_HMAC_SHA1_80", newKeyMaterial());
    expect(receiver.unprotect(stranger.protect(packet(1002)))).toBeUndefined();
    expect(receiver.unprotect(packet(1002))).toBeUndefined();
    expect(receiver.unprotect(Buffer.alloc(8))).toBeUndefined();

    // Out of order within the window is fine; more than 64 behind the newest is not.
    expect(receiver.unprotect(sent[90]!)).toBeDefined();
    expect(receiver.unprotect(sent[40]!)).toBeDefined();
    expect(receiver.unprotect(sent[20]!)).toBeUndefined();
    expect(parseRtp(receiver.unprotect(sent[91]!)!)!.sequence).toBe(1091);
  });

  it("keeps each stream (SSRC) apart", () => {
    const material = newKeyMaterial();
    const receiver = new SrtpReceiver("AES_CM_128_HMAC_SHA1_32", material);
    const first = new SrtpSender("AES_CM_128_HMAC_SHA1_32", material);
    const second = new SrtpSender("AES_CM_128_HMAC_SHA1_32", material);
    expect(receiver.unprotect(first.protect(packet(500, undefined, 1)))).toBeDefined();
    // The same number on another stream is not a replay.
    expect(receiver.unprotect(second.protect(packet(500, undefined, 2)))).toBeDefined();
  });

  it("remembers a replaced stream, so its old packets are not taken again", () => {
    const material = newKeyMaterial();
    const receiver = new SrtpReceiver("AES_CM_128_HMAC_SHA1_80", material);
    const sender = new SrtpSender("AES_CM_128_HMAC_SHA1_80", material);
    const first = [10, 11, 12].map((sequence) => sender.protect(packet(sequence, undefined, 1)));
    for (const sent of first) expect(receiver.unprotect(sent)).toBeDefined();
    // Four more streams push the first one out.
    for (const ssrc of [2, 3, 4, 5]) {
      expect(
        receiver.unprotect(new SrtpSender("AES_CM_128_HMAC_SHA1_80", material).protect(packet(1, undefined, ssrc)))
      ).toBeDefined();
    }
    expect(receiver.unprotect(first[0]!)).toBeUndefined();
    expect(receiver.unprotect(first[2]!)).toBeUndefined();
    // The stream going on from where it was is still heard.
    expect(receiver.unprotect(sender.protect(packet(13, undefined, 1)))).toBeDefined();
  });
});
