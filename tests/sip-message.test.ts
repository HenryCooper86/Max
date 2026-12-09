import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  formatNameAddr,
  formatUri,
  formatVia,
  header,
  headerValues,
  MAX_DATAGRAM_BYTES,
  newBranch,
  newCallId,
  newTag,
  parseCSeq,
  parseMessage,
  parseNameAddr,
  parseUri,
  parseVia,
  responseTo,
  serialize,
  StreamFramer,
  type SipRequest
} from "../server/telephony/sip/message";

const crlf = (lines: string[]): Buffer => Buffer.from(lines.join("\r\n"), "utf8");

const INVITE = [
  "INVITE sip:max@relay.example.com SIP/2.0",
  "Via: SIP/2.0/UDP pbx.example.com:5060;branch=z9hG4bK776asdhds",
  "Max-Forwards: 70",
  'To: "Max" <sip:max@relay.example.com>',
  'From: "Alice" <sip:alice@example.com>;tag=1928301774',
  "Call-ID: a84b4c76e66710@pc33.example.com",
  "CSeq: 314159 INVITE",
  "Contact: <sip:alice@192.0.2.4>",
  "Content-Type: application/sdp",
  "Content-Length: 4",
  "",
  "v=0\n"
];

describe("reading a SIP message", () => {
  it("reads a request's start line, headers and body", () => {
    const message = parseMessage(crlf(INVITE)) as SipRequest;
    expect(message.type).toBe("request");
    expect(message.method).toBe("INVITE");
    expect(message.uri).toBe("sip:max@relay.example.com");
    expect(header(message, "Call-ID")).toBe("a84b4c76e66710@pc33.example.com");
    expect(header(message, "cseq")).toBe("314159 INVITE");
    expect(message.body.toString()).toBe("v=0\n");
  });

  it("reads a response, with or without a reason phrase", () => {
    const lines = (start: string) => [
      start,
      "Via: SIP/2.0/UDP relay.example.com;branch=z9hG4bKabc",
      "To: <sip:bob@example.com>;tag=8321234356",
      "From: <sip:max@relay.example.com>;tag=9fxced76sl",
      "Call-ID: 3848276298220188511@relay.example.com",
      "CSeq: 1 OPTIONS",
      "",
      ""
    ];
    const ok = parseMessage(crlf(lines("SIP/2.0 200 OK")));
    expect(ok).toMatchObject({ type: "response", status: 200, reason: "OK" });
    expect(parseMessage(crlf(lines("SIP/2.0 100 ")))).toMatchObject({ status: 100, reason: "" });
    expect(parseMessage(crlf(lines("SIP/2.0 180 Ça sonne")))).toMatchObject({ reason: "Ça sonne" });
    expect(parseMessage(crlf(lines("SIP/2.0 700 Nope")))).toBeUndefined();
  });

  it("knows the compact header names", () => {
    const message = parseMessage(
      crlf([
        "OPTIONS sip:max@relay.example.com SIP/2.0",
        "v: SIP/2.0/TCP pbx.example.com;branch=z9hG4bKcompact",
        "t: <sip:max@relay.example.com>",
        "f: <sip:pbx@example.com>;tag=1",
        "i: compact@example.com",
        "CSeq: 7 OPTIONS",
        "m: <sip:pbx@192.0.2.9>",
        "l: 0",
        "",
        ""
      ])
    )!;
    expect(header(message, "via")).toContain("z9hG4bKcompact");
    expect(header(message, "call-id")).toBe("compact@example.com");
    expect(header(message, "contact")).toBe("<sip:pbx@192.0.2.9>");
  });

  it("unfolds headers continued on the next line, and takes odd spacing (RFC 4475 3.1.1.1)", () => {
    const message = parseMessage(
      crlf([
        "INVITE sip:max@relay.example.com;unknownparam SIP/2.0",
        "TO :",
        " sip:max@relay.example.com ;   tag    = 1918181833n",
        'from   : "J Rosenberg \\\\\\""       <sip:jdrosen@example.com>',
        "  ;",
        "  tag = 98asjd8",
        "MaX-fOrWaRdS: 0068",
        "Call-ID: wsinv.ndaksdj@192.0.2.1",
        "Content-Length   : 0",
        "cseq: 0009",
        "  INVITE",
        "Via  : SIP  /   2.0",
        " /UDP",
        "    192.0.2.2;branch=390skdjuw",
        "",
        ""
      ])
    )!;
    expect(message).toBeDefined();
    expect(parseCSeq(header(message, "cseq")!)).toEqual({ seq: 9, method: "INVITE" });
    expect(parseVia(header(message, "via")!)).toMatchObject({ transport: "UDP", host: "192.0.2.2" });
    expect(parseNameAddr(header(message, "to")!)?.params.get("tag")).toBe("1918181833n");
    const from = parseNameAddr(header(message, "from")!)!;
    expect(from.display).toBe('J Rosenberg \\"');
    expect(from.params.get("tag")).toBe("98asjd8");
  });

  it("keeps a method's case and takes any token as a method (RFC 4475 3.1.1.4)", () => {
    const method = "!interesting-Method0123456789_*+`.%indeed'~";
    const message = parseMessage(
      crlf([
        `${method} sip:1_unusual.URI~(to-be!sure)&isn't+it$/crazy?,/;;*@example.com SIP/2.0`,
        "Via: SIP/2.0/UDP host1.example.com;branch=z9hG4bK-.!%66*_+`'~",
        "To: <sip:max@relay.example.com>",
        "From: <sip:caller@example.com>;tag=1",
        "Call-ID: intmeth.word%ZK-!.*_+'@word`~)(><:\\/\"][?}{",
        `CSeq: 139122385 ${method}`,
        "Max-Forwards: 255",
        "",
        ""
      ])
    ) as SipRequest;
    expect(message?.method).toBe(method);
    const lower = Buffer.from(crlf(INVITE).toString().replace("INVITE sip", "invite sip"));
    // "invite" is a different method from "INVITE", so a CSeq of INVITE does not match it.
    expect(parseMessage(lower)).toBeUndefined();
  });

  it("refuses a message missing what every message has", () => {
    for (const name of ["Via", "To", "From", "Call-ID", "CSeq"]) {
      const lines = INVITE.filter((line) => !line.startsWith(`${name}:`));
      expect(parseMessage(crlf(lines)), name).toBeUndefined();
    }
  });

  it("refuses a CSeq that names another method, or a number too big", () => {
    const swap = (from: string, to: string) => parseMessage(Buffer.from(crlf(INVITE).toString().replace(from, to)));
    expect(swap("CSeq: 314159 INVITE", "CSeq: 314159 BYE")).toBeUndefined();
    expect(swap("CSeq: 314159 INVITE", "CSeq: 36893488147419103232 INVITE")).toBeUndefined();
    expect(swap("CSeq: 314159 INVITE", "CSeq: -1 INVITE")).toBeUndefined();
  });

  it("refuses a datagram whose body is shorter than its Content-Length, and ignores bytes beyond it", () => {
    const swap = (to: string) => parseMessage(Buffer.from(crlf(INVITE).toString().replace("Content-Length: 4", to)));
    expect(swap("Content-Length: 9999")).toBeUndefined();
    expect(swap("Content-Length: -4")).toBeUndefined();
    expect(swap("Content-Length: 99999999999")).toBeUndefined();
    expect(swap("Content-Length: 2")?.body.toString()).toBe("v=");
  });

  it("takes the rest of a datagram as the body when there is no Content-Length", () => {
    const lines = INVITE.filter((line) => !line.startsWith("Content-Length"));
    expect(parseMessage(crlf(lines))?.body.toString()).toBe("v=0\n");
  });

  it("refuses what is not SIP: empty, oversized, HTTP, a header without a colon, too many headers", () => {
    expect(parseMessage(Buffer.alloc(0))).toBeUndefined();
    expect(parseMessage(Buffer.alloc(MAX_DATAGRAM_BYTES + 1, 65))).toBeUndefined();
    expect(parseMessage(Buffer.from("GET / HTTP/1.1\r\nHost: x\r\n\r\n"))).toBeUndefined();
    expect(parseMessage(crlf(["INVITE sip:a@b SIP/2.0", "Via SIP/2.0/UDP x", "", ""]))).toBeUndefined();
    const many = [...INVITE.slice(0, 9), ...Array.from({ length: 120 }, (_, i) => `X-Pad-${i}: ${i}`), "", ""];
    expect(parseMessage(crlf(many))).toBeUndefined();
    expect(parseMessage(crlf([" INVITE sip:a@b SIP/2.0", ...INVITE.slice(1)]))).toBeUndefined();
    expect(parseMessage(crlf(["INVITE sip:a@b SIP/7.0", ...INVITE.slice(1)]))).toBeUndefined();
  });

  it("splits list headers at commas, but not inside quotes or angle brackets", () => {
    const message = parseMessage(
      crlf([
        ...INVITE.slice(0, 2),
        "Via: SIP/2.0/UDP proxy2.example.com;branch=z9hG4bK2, SIP/2.0/UDP proxy3.example.com;branch=z9hG4bK3",
        'Record-Route: <sip:p1.example.com;lr>, "Proxy, Two" <sip:p2.example.com;lr>',
        ...INVITE.slice(2)
      ])
    )!;
    expect(headerValues(message, "via")).toHaveLength(3);
    expect(headerValues(message, "record-route")).toEqual([
      "<sip:p1.example.com;lr>",
      '"Proxy, Two" <sip:p2.example.com;lr>'
    ]);
    // Contact's display name may carry a comma inside quotes.
    expect(headerValues({ headers: [["contact", '"A, B" <sip:a@b>, <sip:c@d>']] }, "contact")).toHaveLength(2);
  });

  it("writes a message that reads back the same, with Content-Length from the body", () => {
    const message = parseMessage(crlf(INVITE))!;
    const written = serialize({ ...message, body: Buffer.from("v=0\r\no=x\r\n") });
    expect(written.toString()).toContain("Content-Length: 10\r\n\r\nv=0");
    expect(written.toString()).toContain("Call-ID: a84b4c76e66710@pc33.example.com");
    expect(written.toString()).toContain("CSeq: 314159 INVITE");
    const again = parseMessage(written)!;
    expect(again.headers.filter(([name]) => name !== "content-length")).toEqual(
      message.headers.filter(([name]) => name !== "content-length")
    );
  });
});

describe("cutting a TCP stream into messages", () => {
  const options = (seq: number) =>
    crlf([
      "OPTIONS sip:max@relay.example.com SIP/2.0",
      `Via: SIP/2.0/TCP pbx.example.com;branch=z9hG4bK${seq}`,
      "To: <sip:max@relay.example.com>",
      "From: <sip:pbx@example.com>;tag=1",
      "Call-ID: stream@example.com",
      `CSeq: ${seq} OPTIONS`,
      "Content-Length: 5",
      "",
      "hello"
    ]);

  it("finds messages split across reads and several in one read", () => {
    const framer = new StreamFramer();
    const both = Buffer.concat([options(1), options(2), options(3)]);
    const seen: number[] = [];
    for (let i = 0; i < both.length; i += 37) {
      const { messages, broken } = framer.push(both.subarray(i, i + 37));
      expect(broken).toBe(false);
      for (const message of messages) seen.push(parseCSeq(header(message, "cseq")!)!.seq);
    }
    expect(seen).toEqual([1, 2, 3]);
  });

  it("answers a double-CRLF ping, and skips single CRLF keep-alives", () => {
    const framer = new StreamFramer();
    expect(framer.push(Buffer.from("\r\n"))).toMatchObject({ messages: [], ping: false });
    expect(framer.push(Buffer.from("\r\n\r\n"))).toMatchObject({ messages: [], ping: true });
    expect(framer.push(options(4)).messages).toHaveLength(1);
  });

  it("gives up on a stream that is not SIP or that never ends a message", () => {
    expect(new StreamFramer().push(Buffer.from("GET / HTTP/1.1\r\nHost: x\r\n\r\n")).broken).toBe(true);
    expect(new StreamFramer(1024).push(Buffer.alloc(2048, 65)).broken).toBe(true);
    const huge = Buffer.from(options(5).toString().replace("Content-Length: 5", "Content-Length: 900000"));
    expect(new StreamFramer().push(huge).broken).toBe(true);
  });

  it("drops a well-framed message that is malformed inside, and carries on", () => {
    const framer = new StreamFramer();
    const bad = Buffer.from(options(6).toString().replace("CSeq: 6 OPTIONS", "CSeq: 6 BYE"));
    const { messages, broken } = framer.push(Buffer.concat([bad, options(7)]));
    expect(broken).toBe(false);
    expect(messages.map((message) => header(message, "cseq"))).toEqual(["7 OPTIONS"]);
  });
});

describe("parts of headers", () => {
  it("reads sip, sips and tel URIs, IPv6 hosts and ports", () => {
    expect(parseUri("sip:+15551234567@trunk.example.com:5080;transport=tcp")).toMatchObject({
      scheme: "sip",
      user: "+15551234567",
      host: "trunk.example.com",
      port: 5080
    });
    expect(parseUri("sip:+15551234567@trunk.example.com;transport=tcp")?.params.get("transport")).toBe("tcp");
    expect(parseUri("sips:[2001:db8::10]:5061")).toMatchObject({ scheme: "sips", host: "[2001:db8::10]", port: 5061 });
    expect(parseUri("tel:+15551234567")).toMatchObject({ scheme: "tel", host: "+15551234567" });
    expect(parseUri("sip:alice:secret@example.com")?.user).toBe("alice");
    for (const bad of ["http://example.com", "sip:", "sip:a@b:0", "sip:a@b:70000", "sip:a@[zz]", "mailto:a@b"]) {
      expect(parseUri(bad), bad).toBeUndefined();
    }
    const uri = parseUri("SIP:Max@Relay.Example.com:5060;lr")!;
    expect(formatUri(uri)).toBe("sip:Max@relay.example.com:5060;lr");
  });

  it("reads name-addr and bare addresses, and writes them back", () => {
    expect(parseNameAddr('"Bob \\"B\\"" <sip:bob@example.com>;tag=x')).toMatchObject({
      display: 'Bob "B"',
      uri: "sip:bob@example.com"
    });
    expect(parseNameAddr("Bob <sip:bob@example.com>")?.display).toBe("Bob");
    // Bare: the ;tag belongs to the header, not the URI.
    const bare = parseNameAddr("sip:bob@example.com;tag=abc")!;
    expect(bare.uri).toBe("sip:bob@example.com");
    expect(bare.params.get("tag")).toBe("abc");
    expect(parseNameAddr("sip:a b@example.com")).toBeUndefined();
    expect(formatNameAddr({ display: 'Say "hi"', uri: "sip:a@b", params: new Map([["tag", "t"]]) })).toBe(
      '"Say \\"hi\\"" <sip:a@b>;tag=t'
    );
  });

  it("reads and writes Via entries", () => {
    const via = parseVia("SIP/2.0/UDP [2001:db8::1]:5060;branch=z9hG4bKx;rport;received=192.0.2.1")!;
    expect(via).toMatchObject({ transport: "UDP", host: "[2001:db8::1]", port: 5060 });
    expect(via.params.get("rport")).toBe("");
    expect(formatVia(via)).toBe("SIP/2.0/UDP [2001:db8::1]:5060;branch=z9hG4bKx;rport;received=192.0.2.1");
    expect(parseVia("SIP/3.0/UDP host")).toBeUndefined();
    expect(parseVia("SIP/2.0/UDP host:99999")).toBeUndefined();
  });

  it("makes tags and Call-IDs that do not repeat", () => {
    const tags = new Set(Array.from({ length: 100 }, () => newTag()));
    expect(tags.size).toBe(100);
    expect([...tags][0]).toMatch(/^[0-9a-f]{16}$/);
    expect(newCallId()).toMatch(/^[0-9a-f]{32}$/);
  });

  it("makes branches with the RFC 3261 magic cookie", () => {
    const branch = newBranch();
    expect(branch).toMatch(/^z9hG4bK[0-9a-f]{24}$/);
    expect(newBranch()).not.toBe(branch);
  });

  it("builds a response with the request's Via, From, Call-ID and CSeq, and tags the To", () => {
    const request = parseMessage(crlf(INVITE)) as SipRequest;
    const response = responseTo(request, 486, { toTag: "relaytag" });
    expect(response).toMatchObject({ status: 486, reason: "Busy Here" });
    expect(header(response, "via")).toBe(header(request, "via"));
    expect(header(response, "to")).toBe('"Max" <sip:max@relay.example.com>;tag=relaytag');
    expect(header(response, "cseq")).toBe("314159 INVITE");
    expect(response.headers.map(([name]) => name)).toEqual(["via", "from", "to", "call-id", "cseq"]);
    // 100 Trying never carries a To tag.
    expect(header(responseTo(request, 100, { toTag: "x" }), "to")).not.toContain("tag=");
  });
});

describe("reading untrusted bytes", () => {
  it("never throws on random bytes or on mutations of a real message", () => {
    const framer = new StreamFramer();
    const base = crlf(INVITE);
    for (let round = 0; round < 3000; round += 1) {
      const random = randomBytes(1 + (round % 400));
      expect(() => parseMessage(random)).not.toThrow();
      const mutated = Buffer.from(base);
      for (let flips = 0; flips < 1 + (round % 8); flips += 1) {
        mutated[Math.floor(Math.random() * mutated.length)] = Math.floor(Math.random() * 256);
      }
      expect(() => parseMessage(mutated)).not.toThrow();
      expect(() => {
        if (framer.push(mutated).broken) framer.push(Buffer.alloc(0));
      }).not.toThrow();
    }
  });
});
