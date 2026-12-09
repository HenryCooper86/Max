import { describe, expect, it } from "vitest";
import {
  answerOffer,
  createOffer,
  offerKeys,
  parseSdp,
  readAnswer,
  type Codec,
  type SessionDescription,
  type SrtpPolicy
} from "../server/telephony/sip/sdp";

const local = { address: "203.0.113.9", port: 40000 };
const session = { id: "1234", version: 1 };
const all: Codec[] = ["opus", "pcmu", "pcma"];

const crlf = (lines: string[]) => `${lines.join("\r\n")}\r\n`;

const asterisk = crlf([
  "v=0",
  "o=root 1234 1234 IN IP4 198.51.100.7",
  "s=Asterisk",
  "c=IN IP4 198.51.100.7",
  "t=0 0",
  "m=audio 14562 RTP/AVP 0 8 9 101",
  "a=rtpmap:0 PCMU/8000",
  "a=rtpmap:8 PCMA/8000",
  "a=rtpmap:9 G722/8000",
  "a=rtpmap:101 telephone-event/8000",
  "a=fmtp:101 0-16",
  "a=ptime:20",
  "a=sendrecv"
]);

const freeswitch = crlf([
  "v=0",
  "o=FreeSWITCH 1700000000 1700000001 IN IP4 192.0.2.10",
  "s=FreeSWITCH",
  "c=IN IP4 192.0.2.10",
  "t=0 0",
  "m=audio 20000 RTP/AVP 109 0 8 101",
  "a=rtpmap:109 opus/48000/2",
  "a=fmtp:109 useinbandfec=1;stereo=0",
  "a=rtpmap:0 PCMU/8000",
  "a=rtpmap:8 PCMA/8000",
  "a=rtpmap:101 telephone-event/8000",
  "a=fmtp:101 0-15",
  "a=ptime:20"
]);

const twilio = crlf([
  "v=0",
  "o=- 5555 5555 IN IP4 54.172.60.1",
  "s=Twilio",
  "c=IN IP4 54.172.60.1",
  "t=0 0",
  "m=audio 12000 RTP/AVP 0 101",
  "a=rtpmap:0 PCMU/8000",
  "a=rtpmap:101 telephone-event/8000",
  "a=fmtp:101 0-16",
  "a=sendrecv"
]);

function parse(text: string): SessionDescription {
  const parsed = parseSdp(text);
  if (!parsed) throw new Error("expected SDP to parse");
  return parsed;
}

function answer(text: string, codecs: Codec[] = all) {
  return answerOffer({ offer: parse(text), codecs, local, session });
}

function plan(text: string, codecs: Codec[] = all) {
  const result = answer(text, codecs);
  if ("refused" in result) throw new Error(`refused: ${result.refused}`);
  return result;
}

describe("parseSdp", () => {
  it("parses an Asterisk offer", () => {
    const sdp = parse(asterisk);
    expect(sdp.connection).toBe("198.51.100.7");
    expect(sdp.media).toHaveLength(1);
    expect(sdp.media[0]?.port).toBe(14562);
    expect(sdp.media[0]?.formats).toEqual(["0", "8", "9", "101"]);
  });

  it("accepts LF-only line endings and no trailing newline", () => {
    const lf = asterisk.replace(/\r\n/g, "\n").trimEnd();
    expect(parse(lf).media[0]?.port).toBe(14562);
    expect("answer" in answer(lf)).toBe(true);
  });

  it.each([
    ["empty", ""],
    ["not SDP", "hello world"],
    ["no version", "o=- 1 1 IN IP4 1.2.3.4\r\nm=audio 1 RTP/AVP 0\r\n"],
    ["wrong version", "v=1\r\no=- 1 1 IN IP4 1.2.3.4\r\nm=audio 1 RTP/AVP 0\r\n"],
    ["no origin", "v=0\r\nm=audio 1 RTP/AVP 0\r\n"],
    ["no media", "v=0\r\no=- 1 1 IN IP4 1.2.3.4\r\ns=-\r\n"],
    ["bad line", "v=0\r\no=- 1 1 IN IP4 1.2.3.4\r\nnonsense\r\nm=audio 1 RTP/AVP 0\r\n"],
    ["bad port", "v=0\r\no=- 1 1 IN IP4 1.2.3.4\r\nm=audio 99999 RTP/AVP 0\r\n"],
    ["bad connection", "v=0\r\no=- 1 1 IN IP4 1.2.3.4\r\nc=garbage\r\nm=audio 1 RTP/AVP 0\r\n"],
    ["media without formats", "v=0\r\no=- 1 1 IN IP4 1.2.3.4\r\nm=audio 1 RTP/AVP\r\n"]
  ])("rejects %s", (_name, text) => {
    expect(parseSdp(text)).toBeUndefined();
  });

  it("enforces the size limits", () => {
    expect(parseSdp(`${asterisk}${"a=x:y\r\n".repeat(3000)}`)).toBeUndefined();
    const head = "v=0\r\no=- 1 1 IN IP4 1.2.3.4\r\nc=IN IP4 1.2.3.4\r\n";
    const sections = (n: number) => Array.from({ length: n }, () => "m=video 0 RTP/AVP 96\r\n").join("");
    expect(parseSdp(head + sections(64))).toBeDefined();
    expect(parseSdp(head + sections(65))).toBeUndefined();
    const attributes = (n: number) => Array.from({ length: n }, (_, i) => `a=x${i}:1\r\n`).join("");
    expect(parseSdp(`${head}m=audio 1 RTP/AVP 0\r\n${attributes(200)}`)).toBeDefined();
    expect(parseSdp(`${head}m=audio 1 RTP/AVP 0\r\n${attributes(201)}`)).toBeUndefined();
  });
});

describe("answerOffer", () => {
  it("answers an Asterisk offer with PCMU and keypad digits", () => {
    const { answer: text, plan: p } = plan(asterisk, ["pcmu", "pcma"]);
    expect(p).toEqual({
      codec: "pcmu",
      payloadType: 0,
      dtmfPayloadType: 101,
      remote: { address: "198.51.100.7", port: 14562 },
      direction: "sendrecv",
      ptime: 20
    });
    expect(text).toBe(
      crlf([
        "v=0",
        "o=max 1234 1 IN IP4 203.0.113.9",
        "s=Max",
        "c=IN IP4 203.0.113.9",
        "t=0 0",
        "m=audio 40000 RTP/AVP 0 101",
        "a=rtpmap:0 PCMU/8000",
        "a=rtpmap:101 telephone-event/8000",
        "a=fmtp:101 0-16",
        "a=ptime:20",
        "a=sendrecv"
      ])
    );
  });

  it("uses the offerer's Opus payload type and answers with it", () => {
    const { answer: text, plan: p } = plan(freeswitch);
    expect(p.codec).toBe("opus");
    expect(p.payloadType).toBe(109);
    expect(p.dtmfPayloadType).toBe(101);
    expect(text).toContain("m=audio 40000 RTP/AVP 109 101\r\n");
    expect(text).toContain("a=rtpmap:109 opus/48000/2\r\n");
    expect(text).toContain("a=fmtp:109 useinbandfec=1\r\n");
    expect(text).toContain("a=fmtp:101 0-15\r\n");
    expect(text).not.toContain("PCMU");
  });

  it("lets the relay's preference win over the offer's order", () => {
    expect(plan(asterisk, ["pcma", "pcmu"]).plan.codec).toBe("pcma");
    expect(plan(asterisk, ["pcmu", "pcma"]).plan.codec).toBe("pcmu");
    expect(plan(freeswitch, ["pcmu", "opus"]).plan.codec).toBe("pcmu");
  });

  it("answers a Twilio-style trunk offer", () => {
    const { plan: p } = plan(twilio);
    expect(p.codec).toBe("pcmu");
    expect(p.dtmfPayloadType).toBe(101);
    expect(p.remote).toEqual({ address: "54.172.60.1", port: 12000 });
  });

  it("omits keypad digits when the offer has none", () => {
    const offer = crlf([
      "v=0",
      "o=- 1 1 IN IP4 1.2.3.4",
      "s=-",
      "c=IN IP4 1.2.3.4",
      "t=0 0",
      "m=audio 4000 RTP/AVP 0 8"
    ]);
    const { answer: text, plan: p } = plan(offer);
    expect(p.dtmfPayloadType).toBeUndefined();
    expect(text).toContain("m=audio 40000 RTP/AVP 0\r\n");
    expect(text).not.toContain("telephone-event");
  });

  it("matches codec names case-insensitively and accepts static types without rtpmap", () => {
    const offer = crlf([
      "v=0",
      "o=- 1 1 IN IP4 1.2.3.4",
      "s=-",
      "c=IN IP4 1.2.3.4",
      "t=0 0",
      "m=audio 4000 RTP/AVP 96 97",
      "a=rtpmap:96 Opus/48000/2",
      "a=rtpmap:97 pcma/8000"
    ]);
    expect(plan(offer).plan.codec).toBe("opus");
    expect(plan(offer, ["pcma"]).plan.payloadType).toBe(97);
    expect(plan(asterisk.replace(/a=rtpmap:[08] .*\r\n/g, ""), ["pcma"]).plan.payloadType).toBe(8);
  });

  it("ignores Opus that is not opus/48000/2 or sits on a static payload type", () => {
    const mono = asterisk
      .replace("m=audio 14562 RTP/AVP 0", "m=audio 14562 RTP/AVP 96 0")
      .replace("a=ptime:20", "a=rtpmap:96 opus/48000\r\na=ptime:20");
    expect(plan(mono).plan.codec).toBe("pcmu");
    const lowRate = asterisk
      .replace("RTP/AVP 0", "RTP/AVP 96 0")
      .replace("a=ptime:20", "a=rtpmap:96 opus/16000/2\r\na=ptime:20");
    expect(plan(lowRate).plan.codec).toBe("pcmu");
    const staticOpus = crlf([
      "v=0",
      "o=- 1 1 IN IP4 1.2.3.4",
      "s=-",
      "c=IN IP4 1.2.3.4",
      "t=0 0",
      "m=audio 4000 RTP/AVP 20",
      "a=rtpmap:20 opus/48000/2"
    ]);
    expect(answer(staticOpus)).toEqual({ refused: "no usable audio codec" });
  });

  it("answers video with port 0 and its first format, keeping the offer's order", () => {
    const offer = crlf([
      "v=0",
      "o=- 1 1 IN IP4 192.0.2.1",
      "s=-",
      "c=IN IP4 192.0.2.1",
      "t=0 0",
      "m=video 5002 RTP/AVP 96 97",
      "a=rtpmap:96 H264/90000",
      "a=rtpmap:97 VP8/90000",
      "m=audio 5000 RTP/AVP 0",
      "m=audio 5004 RTP/AVP 8"
    ]);
    const { answer: text, plan: p } = plan(offer);
    const mLines = text.split("\r\n").filter((l) => l.startsWith("m="));
    expect(mLines).toEqual(["m=video 0 RTP/AVP 96", "m=audio 40000 RTP/AVP 0", "m=audio 0 RTP/AVP 8"]);
    expect(p.remote.port).toBe(5000);
  });

  it("refuses secure media, unusable codecs, no audio, no address and port 0", () => {
    expect(answer(asterisk.replace("RTP/AVP", "RTP/SAVP"))).toEqual({
      refused: "encrypted audio (RTP/SAVP) is not allowed on this call"
    });
    expect(answer(asterisk.replace("RTP/AVP", "UDP/TLS/RTP/SAVPF"))).toHaveProperty("refused");
    const g729 = crlf([
      "v=0",
      "o=- 1 1 IN IP4 1.2.3.4",
      "s=-",
      "c=IN IP4 1.2.3.4",
      "t=0 0",
      "m=audio 4000 RTP/AVP 18",
      "a=rtpmap:18 G729/8000"
    ]);
    expect(answer(g729)).toEqual({ refused: "no usable audio codec" });
    const videoOnly = crlf([
      "v=0",
      "o=- 1 1 IN IP4 1.2.3.4",
      "s=-",
      "c=IN IP4 1.2.3.4",
      "t=0 0",
      "m=video 4000 RTP/AVP 96"
    ]);
    expect(answer(videoOnly)).toEqual({ refused: "no audio stream" });
    expect(answer(asterisk.replace("c=IN IP4 198.51.100.7\r\n", ""))).toEqual({ refused: "no connection address" });
    expect(answer(asterisk.replace("m=audio 14562", "m=audio 0"))).toHaveProperty("refused");
  });

  it("treats c=0.0.0.0 as a hold", () => {
    const { plan: p, answer: text } = plan(asterisk.replace("c=IN IP4 198.51.100.7", "c=IN IP4 0.0.0.0"));
    expect(p.direction).toBe("inactive");
    expect(text).toContain("a=inactive\r\n");
  });

  it.each([
    ["sendonly", "recvonly"],
    ["recvonly", "sendonly"],
    ["inactive", "inactive"],
    ["sendrecv", "sendrecv"]
  ])("answers %s with %s", (offered, answered) => {
    const { plan: p, answer: text } = plan(asterisk.replace("a=sendrecv", `a=${offered}`));
    expect(p.direction).toBe(answered);
    expect(text).toContain(`a=${answered}\r\n`);
  });

  it("reads a session-level direction and lets the media level override it", () => {
    const sessionLevel = asterisk.replace("t=0 0", "t=0 0\r\na=sendonly").replace("a=sendrecv\r\n", "");
    expect(plan(sessionLevel).plan.direction).toBe("recvonly");
    const overridden = asterisk.replace("t=0 0", "t=0 0\r\na=sendonly");
    expect(plan(overridden).plan.direction).toBe("sendrecv");
  });

  it("uses the media-level c= over the session-level one", () => {
    const offer = asterisk.replace("a=sendrecv", "c=IN IP4 198.51.100.99\r\na=sendrecv");
    expect(plan(offer).plan.remote.address).toBe("198.51.100.99");
  });

  it("uses the media-level c= when there is no session-level one", () => {
    const offer = asterisk
      .replace("c=IN IP4 198.51.100.7\r\n", "")
      .replace("a=sendrecv", "c=IN IP4 198.51.100.5\r\na=sendrecv");
    expect(plan(offer).plan.remote.address).toBe("198.51.100.5");
  });

  it("carries a=ptime and clamps it to 10..60", () => {
    expect(plan(asterisk.replace("a=ptime:20", "a=ptime:30")).plan.ptime).toBe(30);
    expect(plan(asterisk.replace("a=ptime:20", "a=ptime:5")).plan.ptime).toBe(10);
    expect(plan(asterisk.replace("a=ptime:20", "a=ptime:120")).plan.ptime).toBe(60);
    expect(plan(asterisk.replace("a=ptime:20", "a=ptime:abc")).plan.ptime).toBe(20);
    expect(plan(asterisk.replace("a=ptime:20\r\n", "")).plan.ptime).toBe(20);
    expect(plan(asterisk.replace("a=ptime:20", "a=ptime:40")).answer).toContain("a=ptime:40\r\n");
  });

  it("uses IP6 for IPv6 addresses and bumps the version", () => {
    const result = answerOffer({
      offer: parse(asterisk),
      codecs: all,
      local: { address: "2001:db8::1", port: 4000 },
      session: { id: "9", version: 3 }
    });
    if ("refused" in result) throw new Error(result.refused);
    expect(result.answer).toContain("o=max 9 3 IN IP6 2001:db8::1\r\n");
    expect(result.answer).toContain("c=IN IP6 2001:db8::1\r\n");
  });
});

describe("createOffer", () => {
  const offerText = createOffer({ codecs: all, local, session });

  it("writes the documented offer", () => {
    expect(offerText).toBe(
      crlf([
        "v=0",
        "o=max 1234 1 IN IP4 203.0.113.9",
        "s=Max",
        "c=IN IP4 203.0.113.9",
        "t=0 0",
        "m=audio 40000 RTP/AVP 111 0 8 101",
        "a=rtpmap:111 opus/48000/2",
        "a=fmtp:111 useinbandfec=1",
        "a=rtpmap:0 PCMU/8000",
        "a=rtpmap:8 PCMA/8000",
        "a=rtpmap:101 telephone-event/8000",
        "a=fmtp:101 0-16",
        "a=ptime:20",
        "a=sendrecv"
      ])
    );
    expect(offerText).not.toContain("rtcp-mux");
  });

  it("round-trips through parseSdp and answerOffer", () => {
    const parsed = parse(offerText);
    expect(parsed.media[0]?.formats).toEqual(["111", "0", "8", "101"]);
    const { plan: p } = plan(offerText, ["pcma", "opus"]);
    expect(p).toMatchObject({
      codec: "pcma",
      payloadType: 8,
      dtmfPayloadType: 101,
      remote: { address: "203.0.113.9", port: 40000 }
    });
  });

  it("offers only the codecs asked for, once each", () => {
    const text = createOffer({ codecs: ["pcmu", "pcmu"], local, session });
    expect(text).toContain("m=audio 40000 RTP/AVP 0 101\r\n");
    expect(text).not.toContain("opus");
  });
});

describe("readAnswer", () => {
  it("reads the codec the remote chose", () => {
    const result = readAnswer({ answer: parse(twilio), codecs: all });
    expect(result).toEqual({
      plan: {
        codec: "pcmu",
        payloadType: 0,
        dtmfPayloadType: 101,
        remote: { address: "54.172.60.1", port: 12000 },
        direction: "sendrecv",
        ptime: 20
      }
    });
  });

  it("takes the first codec in the answer that the relay offered", () => {
    expect(readAnswer({ answer: parse(asterisk), codecs: ["pcma"] })).toMatchObject({
      plan: { codec: "pcma", payloadType: 8 }
    });
    expect(readAnswer({ answer: parse(freeswitch), codecs: all })).toMatchObject({
      plan: { codec: "opus", payloadType: 109 }
    });
  });

  it("flips the remote's direction to the relay's view", () => {
    const held = twilio.replace("a=sendrecv", "a=sendonly");
    expect(readAnswer({ answer: parse(held), codecs: all })).toMatchObject({ plan: { direction: "recvonly" } });
  });

  it("refuses a rejected stream, a codec we did not offer and other protocols", () => {
    expect(readAnswer({ answer: parse(twilio.replace("m=audio 12000", "m=audio 0")), codecs: all })).toHaveProperty(
      "refused"
    );
    expect(readAnswer({ answer: parse(twilio), codecs: ["opus"] })).toHaveProperty("refused");
    expect(readAnswer({ answer: parse(twilio.replace("RTP/AVP", "RTP/SAVP")), codecs: all })).toHaveProperty("refused");
    const noAudio = crlf(["v=0", "o=- 1 1 IN IP4 1.2.3.4", "s=-", "c=IN IP4 1.2.3.4", "t=0 0", "m=video 0 RTP/AVP 96"]);
    expect(readAnswer({ answer: parse(noAudio), codecs: all })).toHaveProperty("refused");
  });

  it("reads the answer to the relay's own offer", () => {
    const remoteAnswer = crlf([
      "v=0",
      "o=- 7 7 IN IP4 198.51.100.20",
      "s=-",
      "c=IN IP4 198.51.100.20",
      "t=0 0",
      "m=audio 30000 RTP/AVP 8 101",
      "a=rtpmap:8 PCMA/8000",
      "a=rtpmap:101 telephone-event/8000",
      "a=ptime:30"
    ]);
    expect(readAnswer({ answer: parse(remoteAnswer), codecs: all })).toMatchObject({
      plan: {
        codec: "pcma",
        payloadType: 8,
        dtmfPayloadType: 101,
        ptime: 30,
        remote: { address: "198.51.100.20", port: 30000 }
      }
    });
  });
});

describe("hostile input", () => {
  /** A small deterministic generator so a failure can be reproduced. */
  function rng(seed: number): () => number {
    let state = seed;
    return () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 2 ** 32;
    };
  }

  function mutate(text: string, random: () => number): string {
    const pick = (n: number) => Math.floor(random() * n);
    const junk = ["\0", "\r", "\n", " ", "=", ":", "/", "9".repeat(30), "-1", "m=", "a=", "c=IN IP4 ", "é", "\ud800"];
    let out = text;
    for (let i = 0, n = 1 + pick(6); i < n; i += 1) {
      const at = pick(out.length + 1);
      switch (pick(5)) {
        case 0:
          out = out.slice(0, at);
          break;
        case 1:
          out = out.slice(0, at) + out.slice(at + pick(40));
          break;
        case 2:
          out = out.slice(0, at) + junk[pick(junk.length)] + out.slice(at);
          break;
        case 3: {
          const lines = out.split("\r\n");
          const a = pick(lines.length);
          const b = pick(lines.length);
          [lines[a], lines[b]] = [lines[b] ?? "", lines[a] ?? ""];
          out = lines.join("\r\n");
          break;
        }
        default:
          out = out.slice(0, at) + out.slice(Math.max(0, at - pick(60)), at) + out.slice(at);
      }
    }
    return out;
  }

  it("never throws on mutated, truncated or random text", () => {
    const random = rng(42);
    const seeds = [asterisk, freeswitch, twilio, createOffer({ codecs: all, local, session })];
    for (let i = 0; i < 3000; i += 1) {
      const text = mutate(seeds[i % seeds.length] ?? "", random);
      const parsed = parseSdp(text);
      if (!parsed) continue;
      const result = answerOffer({ offer: parsed, codecs: all, local, session });
      expect("answer" in result || "refused" in result).toBe(true);
      expect(readAnswer({ answer: parsed, codecs: all })).toBeDefined();
    }
    for (let i = 0; i < 500; i += 1) {
      const noise = Array.from({ length: 1 + Math.floor(random() * 200) }, () =>
        String.fromCharCode(Math.floor(random() * 256))
      ).join("");
      expect(() => parseSdp(noise)).not.toThrow();
    }
    for (let cut = 0; cut <= asterisk.length; cut += 1) expect(() => parseSdp(asterisk.slice(0, cut))).not.toThrow();
  });

  it("does not choke on non-string input", () => {
    expect(parseSdp(undefined as unknown as string)).toBeUndefined();
    expect(parseSdp(null as unknown as string)).toBeUndefined();
  });
});

describe("encrypted audio (SDES)", () => {
  const key = Buffer.alloc(30, 7);
  const inline = key.toString("base64");
  const secure = (cryptoLines: string[], protocol = "RTP/SAVP") =>
    parseSdp(
      asterisk
        .replace("RTP/AVP", protocol)
        .replace("a=sendrecv\r\n", `a=sendrecv\r\n${cryptoLines.length > 0 ? crlf(cryptoLines) : ""}`)
    )!;
  const allowed: SrtpPolicy = { allowed: true, required: false };
  const answer = (offer: SessionDescription, srtp = allowed) =>
    answerOffer({ offer, codecs: ["pcmu"], local, session, srtp });

  it("answers RTP/SAVP with the offer's first usable suite, its tag, and a key of the relay's own", () => {
    const result = answer(
      secure([
        `a=crypto:1 AES_CM_256_HMAC_SHA1_80 inline:${Buffer.alloc(46).toString("base64")}`,
        `a=crypto:2 AES_CM_128_HMAC_SHA1_80 inline:${inline}|1:4`,
        `a=crypto:3 AES_CM_128_HMAC_SHA1_80 inline:${inline} UNENCRYPTED_SRTP`,
        `a=crypto:4 AES_CM_128_HMAC_SHA1_32 inline:${inline}|2^31`,
        `a=crypto:5 AES_CM_128_HMAC_SHA1_80 inline:${inline}`
      ])
    );
    if ("refused" in result) throw new Error(result.refused);
    expect(result.answer).toContain("m=audio 40000 RTP/SAVP 0 101");
    const line = /^a=crypto:(\d+) (\S+) inline:(\S+)$/m.exec(result.answer)!;
    expect(line.slice(1, 3)).toEqual(["4", "AES_CM_128_HMAC_SHA1_32"]);
    const mine = Buffer.from(line[3]!, "base64");
    expect(mine).toHaveLength(30);
    expect(mine.equals(key)).toBe(false);
    expect(result.plan.srtp).toEqual({ suite: "AES_CM_128_HMAC_SHA1_32", local: mine, remote: key });
  });

  it("keeps the relay's key in a re-INVITE answer while the suite stays", () => {
    const offer = secure([`a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${inline}`]);
    const current = { suite: "AES_CM_128_HMAC_SHA1_80" as const, local: Buffer.alloc(30, 9) };
    const kept = answer(offer, { ...allowed, current });
    expect("plan" in kept && kept.plan.srtp?.local).toEqual(current.local);
    const changed = answer(offer, { ...allowed, current: { ...current, suite: "AES_CM_128_HMAC_SHA1_32" } });
    expect("plan" in changed && changed.plan.srtp?.local.equals(current.local)).toBe(false);
  });

  it("refuses what the call does not allow, and offers with no usable key", () => {
    const offer = secure([`a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${inline}`]);
    expect(answer(offer, { allowed: false, required: false })).toEqual({
      refused: "encrypted audio (RTP/SAVP) is not allowed on this call"
    });
    expect(answer(parseSdp(asterisk)!, { allowed: true, required: true })).toEqual({
      refused: "plain audio (RTP/AVP) is not allowed on this call"
    });
    expect(
      answer(secure([`a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${Buffer.alloc(16).toString("base64")}`]))
    ).toEqual({ refused: "no usable a=crypto line" });
    expect(answer(secure([]))).toEqual({ refused: "no usable a=crypto line" });
    // Plain audio with no policy at all is what calls had before SRTP.
    expect(answerOffer({ offer: parseSdp(asterisk)!, codecs: ["pcmu"], local, session })).toHaveProperty("plan");
  });

  it("offers a key per suite and reads which one the answer took", () => {
    const keys = offerKeys();
    expect(keys.map((k) => [k.tag, k.suite])).toEqual([
      [1, "AES_CM_128_HMAC_SHA1_80"],
      [2, "AES_CM_128_HMAC_SHA1_32"]
    ]);
    const offer = createOffer({ codecs: ["pcmu"], local, session, srtp: keys });
    expect(offer).toContain("m=audio 40000 RTP/SAVP 0 101");
    expect(offer).toContain(`a=crypto:2 AES_CM_128_HMAC_SHA1_32 inline:${keys[1]!.material.toString("base64")}`);

    // The far end answers it as the relay would.
    const answered = answerOffer({ offer: parseSdp(offer)!, codecs: ["pcmu"], local, session, srtp: allowed });
    if ("refused" in answered) throw new Error(answered.refused);
    const read = readAnswer({ answer: parseSdp(answered.answer)!, codecs: ["pcmu"], srtp: keys });
    expect("plan" in read && read.plan.srtp).toEqual({
      suite: "AES_CM_128_HMAC_SHA1_80",
      local: keys[0]!.material,
      remote: answered.plan.srtp!.local
    });
  });

  it("refuses an answer that drops encryption, adds it, or names a key it was not offered", () => {
    const keys = offerKeys();
    expect(readAnswer({ answer: parseSdp(asterisk)!, codecs: ["pcmu"], srtp: keys })).toEqual({
      refused: "the answer to an encrypted offer is not encrypted"
    });
    expect(
      readAnswer({
        answer: secure([`a=crypto:7 AES_CM_128_HMAC_SHA1_80 inline:${inline}`]),
        codecs: ["pcmu"],
        srtp: keys
      })
    ).toEqual({ refused: "no a=crypto line in the answer matches the offer" });
    expect(
      readAnswer({
        answer: secure([`a=crypto:1 AES_CM_128_HMAC_SHA1_32 inline:${inline}`]),
        codecs: ["pcmu"],
        srtp: keys
      })
    ).toEqual({ refused: "no a=crypto line in the answer matches the offer" });
    const reflected = keys[0]!.material.toString("base64");
    expect(
      readAnswer({
        answer: secure([`a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${reflected}`]),
        codecs: ["pcmu"],
        srtp: keys
      })
    ).toEqual({ refused: "the answer reuses the relay's key" });
    expect(
      readAnswer({ answer: secure([`a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${inline}`]), codecs: ["pcmu"] })
    ).toEqual({ refused: "the answer to a plain offer is encrypted" });
  });
});
