import dgram from "node:dgram";
import { afterEach, describe, expect, it } from "vitest";
import type { CallClient, CallInfo } from "../server/telephony/call-core";
import { authorize, strongestChallenge } from "../server/telephony/sip/digest";
import { mulawEncode } from "../server/telephony/g711";
import {
  header,
  headerValues,
  newBranch,
  parseMessage,
  responseTo,
  serialize,
  type SipMessage,
  type SipRequest,
  type SipResponse
} from "../server/telephony/sip/message";
import { buildRtp, parseRtp } from "../server/telephony/sip/rtp";
import { parseSdp } from "../server/telephony/sip/sdp";
import { sipSettingsFromEnv } from "../server/telephony/sip/settings";
import { startSipCalls, type SipCalls } from "../server/telephony/sip/sip-calls";

// A small SIP phone calls the relay over loopback, with a fake assistant session behind it.

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const open: { close(): unknown }[] = [];

afterEach(async () => {
  for (const item of open.splice(0).reverse()) await item.close();
});

const until = async (check: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

type Session = {
  call: CallInfo;
  client: CallClient;
  trustedContext: string;
  messages: { data: Buffer; isBinary: boolean }[];
  closed: (string | undefined)[];
};

async function start(env: Record<string, string> = {}, options: { refuse?: string } = {}) {
  const { settings, problems } = sipSettingsFromEnv({
    SIP_LISTEN: "udp:127.0.0.1:0",
    SIP_ALLOWED_SOURCES: "127.0.0.1",
    SIP_RTP_PORTS: "41000-41999",
    SIP_CODECS: "pcmu,pcma",
    ...env
  });
  expect(problems).toEqual([]);
  const sessions: Session[] = [];
  const sip: SipCalls = await startSipCalls({
    settings: settings!,
    log: quiet,
    openSession(client, call, extras) {
      if (options.refuse) return { refused: options.refuse };
      const session: Session = { call, client, trustedContext: extras.trustedContext, messages: [], closed: [] };
      sessions.push(session);
      return {
        handleMessage: async (data, isBinary) => {
          session.messages.push({ data, isBinary });
        },
        close: (reason) => session.closed.push(reason)
      };
    }
  });
  open.push(sip);
  const port = sip.bound().find((where) => where.transport === "udp")!.port;
  return { sip, sessions, port };
}

/** A phone: a SIP socket and an RTP socket on loopback. */
async function phone(relayPort: number) {
  const sipSocket = dgram.createSocket("udp4");
  const rtpSocket = dgram.createSocket("udp4");
  open.push(
    { close: () => new Promise<void>((resolve) => sipSocket.close(() => resolve())) },
    { close: () => new Promise<void>((resolve) => rtpSocket.close(() => resolve())) }
  );
  await new Promise<void>((resolve) => sipSocket.bind(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => rtpSocket.bind(0, "127.0.0.1", resolve));
  const received: SipMessage[] = [];
  const rtp: Buffer[] = [];
  sipSocket.on("message", (data) => {
    const message = parseMessage(data);
    if (message) received.push(message);
  });
  rtpSocket.on("message", (data) => rtp.push(data));
  const sipPort = sipSocket.address().port;
  const rtpPort = rtpSocket.address().port;
  const send = (message: SipMessage) => sipSocket.send(serialize(message), relayPort, "127.0.0.1");
  const responses = (method: string) =>
    received.filter(
      (message): message is SipResponse =>
        message.type === "response" && header(message, "cseq")?.endsWith(` ${method}`) === true
    );
  const requests = (method: string) =>
    received.filter((message): message is SipRequest => message.type === "request" && message.method === method);

  const offer = (formats = "0 8 101", extra: string[] = []) =>
    [
      "v=0",
      `o=phone 1 1 IN IP4 127.0.0.1`,
      "s=-",
      "c=IN IP4 127.0.0.1",
      "t=0 0",
      `m=audio ${rtpPort} RTP/AVP ${formats}`,
      "a=rtpmap:0 PCMU/8000",
      "a=rtpmap:8 PCMA/8000",
      "a=rtpmap:101 telephone-event/8000",
      "a=fmtp:101 0-16",
      "a=ptime:20",
      "a=sendrecv",
      ...extra,
      ""
    ].join("\r\n");

  let seq = 1;
  const callId = `call-${Math.random().toString(36).slice(2)}@127.0.0.1`;
  const invite = (options: { body?: string; headers?: [string, string][] } = {}): SipRequest => ({
    type: "request",
    method: "INVITE",
    uri: "sip:+14155550100@127.0.0.1",
    headers: [
      ["via", `SIP/2.0/UDP 127.0.0.1:${sipPort};branch=${newBranch()};rport`],
      ["max-forwards", "70"],
      ["from", '"Alice" <sip:+14155550142@127.0.0.1>;tag=phone'],
      ["to", "<sip:+14155550100@127.0.0.1>"],
      ["call-id", callId],
      ["cseq", `${seq++} INVITE`],
      ["contact", `<sip:alice@127.0.0.1:${sipPort}>`],
      ...(options.body === "" ? [] : ([["content-type", "application/sdp"]] as [string, string][])),
      ...(options.headers ?? [])
    ],
    body: Buffer.from(options.body ?? offer())
  });
  /** A request in the dialog the 200 made. */
  const inDialog = (method: string, ok: SipResponse, extra: { headers?: [string, string][]; body?: string } = {}) =>
    ({
      type: "request",
      method,
      uri: "sip:max@127.0.0.1",
      headers: [
        ["via", `SIP/2.0/UDP 127.0.0.1:${sipPort};branch=${newBranch()};rport`],
        ["max-forwards", "70"],
        ["from", '"Alice" <sip:+14155550142@127.0.0.1>;tag=phone'],
        ["to", header(ok, "to")!],
        ["call-id", callId],
        ["cseq", `${method === "ACK" ? 1 : seq++} ${method}`],
        ...(extra.headers ?? [])
      ],
      body: Buffer.from(extra.body ?? "")
    }) as SipRequest;

  /** Calls the relay and waits for its final answer. */
  const call = async (request = invite()) => {
    const before = responses("INVITE").filter((response) => response.status >= 200).length;
    send(request);
    await until(() => responses("INVITE").filter((response) => response.status >= 200).length > before);
    return responses("INVITE")
      .filter((response) => response.status >= 200)
      .at(-1)!;
  };

  let rtpSeq = 100;
  const sendRtp = (payloadType: number, payload: Buffer, relayRtpPort: number, timestamp = rtpSeq * 160) =>
    rtpSocket.send(
      buildRtp({ payloadType, marker: false, sequence: rtpSeq++, timestamp, ssrc: 0x1234, payload }),
      relayRtpPort,
      "127.0.0.1"
    );

  return { send, received, responses, requests, invite, inDialog, call, offer, rtp, sendRtp, sipPort };
}

const relayRtpPort = (ok: SipResponse) => parseSdp(ok.body.toString())!.media[0]!.port;
const events = (session: Session) =>
  session.messages.filter((message) => !message.isBinary).map((message) => JSON.parse(message.data.toString()));

describe("calls into the relay over SIP", () => {
  it("answers an INVITE, carries audio both ways, and ends when the caller hangs up", async () => {
    const { sip, sessions, port } = await start();
    const alice = await phone(port);
    const ok = await alice.call();
    expect(alice.responses("INVITE").map((response) => response.status)).toEqual([100, 200]);
    expect(header(ok, "content-type")).toBe("application/sdp");
    expect(header(ok, "to")).toMatch(/;tag=/);
    const answer = parseSdp(ok.body.toString())!;
    expect(answer.media[0]!.formats).toEqual(["0", "101"]);
    alice.send(alice.inDialog("ACK", ok));
    expect(sip.activeCalls()).toBe(1);

    const [session] = sessions as [Session];
    expect(session.call).toMatchObject({ direction: "inbound", from: "+14155550142", to: "+14155550100" });
    expect(session.trustedContext).toContain("+14155550142");
    expect(events(session).map((event) => event.type)).toEqual(["session.start", "audio.start"]);

    // The caller speaks: 20 ms μ-law packets become 640-byte PCM16 frames at 16 kHz.
    const tone = Buffer.alloc(320);
    for (let i = 0; i < 160; i += 1)
      tone.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 8000)), i * 2);
    for (let i = 0; i < 5; i += 1) alice.sendRtp(0, mulawEncode(tone), relayRtpPort(ok));
    await until(() => session.messages.filter((message) => message.isBinary).length >= 5);
    expect(session.messages.filter((message) => message.isBinary).every((message) => message.data.length === 640)).toBe(
      true
    );

    // The assistant speaks: 100 ms at 24 kHz becomes five 160-byte μ-law packets.
    session.client.send(Buffer.alloc(4800));
    await until(() => alice.rtp.length >= 5);
    const packet = parseRtp(alice.rtp[0]!)!;
    expect(packet.payloadType).toBe(0);
    expect(packet.payload.length).toBe(160);

    alice.send(alice.inDialog("BYE", ok));
    await until(() => alice.responses("BYE").length === 1);
    expect(alice.responses("BYE")[0]!.status).toBe(200);
    await until(() => session.closed.length === 1);
    expect(session.closed).toEqual(["caller"]);
    expect(sip.activeCalls()).toBe(0);
    expect(alice.requests("BYE")).toHaveLength(0);
  });

  it("hears keypad digits as RFC 4733 events and as INFO", async () => {
    const { sessions, port } = await start();
    const alice = await phone(port);
    const ok = await alice.call();
    alice.send(alice.inDialog("ACK", ok));
    const session = sessions[0]!;
    // "1" then "#": each event's packets share a timestamp, and the end packet is sent three times.
    const event = (digit: number, end: boolean) => Buffer.from([digit, end ? 0x8a : 0x0a, 0x03, 0x20]);
    for (const [digit, timestamp] of [
      [1, 1000],
      [11, 2000]
    ] as const) {
      alice.sendRtp(101, event(digit, false), relayRtpPort(ok), timestamp);
      for (let i = 0; i < 3; i += 1) alice.sendRtp(101, event(digit, true), relayRtpPort(ok), timestamp);
    }
    await until(() => events(session).some((item) => item.type === "text.input"));
    expect(events(session).filter((item) => item.type === "text.input")).toEqual([
      { type: "text.input", text: "(keypad) 1" }
    ]);

    for (const signal of ["7", "#"]) {
      alice.send(
        alice.inDialog("INFO", ok, {
          headers: [["content-type", "application/dtmf-relay"]],
          body: `Signal=${signal}\r\nDuration=160\r\n`
        })
      );
    }
    await until(() => events(session).filter((item) => item.type === "text.input").length === 2);
    expect(events(session).at(-1)).toEqual({ type: "text.input", text: "(keypad) 7" });
    expect(alice.responses("INFO").map((response) => response.status)).toEqual([200, 200]);
  });

  it("sends BYE when the assistant hangs up, after what it said has played", async () => {
    const { sip, sessions, port } = await start();
    const alice = await phone(port);
    const ok = await alice.call();
    alice.send(alice.inDialog("ACK", ok));
    const session = sessions[0]!;
    session.client.send(Buffer.alloc(4800));
    session.client.close(1000, "agent");
    await until(() => alice.requests("BYE").length === 1);
    // Everything said was sent before the BYE; the last packet and the BYE travel on different sockets.
    await until(() => alice.rtp.length >= 5);
    const bye = alice.requests("BYE")[0]!;
    expect(bye.uri).toBe(`sip:alice@127.0.0.1:${alice.sipPort}`);
    expect(header(bye, "from")).toBe(header(ok, "to"));
    alice.send(responseTo(bye, 200));
    expect(sip.activeCalls()).toBe(0);
    expect(session.closed).toEqual(["agent"]);
  });

  it("puts a call on hold and back with a re-INVITE, and answers OPTIONS", async () => {
    const { sessions, port } = await start();
    const alice = await phone(port);
    const ok = await alice.call();
    alice.send(alice.inDialog("ACK", ok));
    const hold = alice.invite({ body: alice.offer("0 101", ["a=sendonly"]).replace("a=sendrecv\r\n", "") });
    hold.headers[3] = ["to", header(ok, "to")!];
    const held = await alice.call(hold);
    expect(held.status).toBe(200);
    expect(held.body.toString()).toContain("a=recvonly");
    expect(held.body.toString()).toMatch(/^o=max \S+ 2 /m);
    alice.send(alice.inDialog("ACK", held));
    // On hold the assistant's audio is not sent.
    const before = alice.rtp.length;
    sessions[0]!.client.send(Buffer.alloc(4800));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(alice.rtp.length).toBe(before);

    alice.send(alice.inDialog("OPTIONS", ok));
    await until(() => alice.responses("OPTIONS").length === 1);
    expect(header(alice.responses("OPTIONS")[0]!, "allow")).toContain("INVITE");
  });

  it("ignores every request from a source that is not allowed", async () => {
    const { sessions, port } = await start({ SIP_ALLOWED_SOURCES: "10.0.0.0/8" });
    const alice = await phone(port);
    alice.send(alice.invite());
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(alice.received).toEqual([]);
    expect(sessions).toEqual([]);
  });

  it("challenges for SIP_INBOUND_SECRET and answers once it is given", async () => {
    const secret = "correct-horse-battery-staple";
    const { sessions, port } = await start({ SIP_INBOUND_SECRET: secret });
    const alice = await phone(port);
    const challenged = await alice.call();
    expect(challenged.status).toBe(401);
    const challenge = strongestChallenge(headerValues(challenged, "www-authenticate"))!;
    expect(challenge.algorithm).toBe("SHA-256");
    alice.send(alice.inDialog("ACK", challenged));
    const retry = alice.invite({
      headers: [
        [
          "authorization",
          authorize({
            challenge,
            method: "INVITE",
            uri: "sip:+14155550100@127.0.0.1",
            username: "pbx",
            password: secret,
            nc: 1
          })
        ]
      ]
    });
    expect((await alice.call(retry)).status).toBe(200);
    expect(sessions).toHaveLength(1);

    const bob = await phone(port);
    const wrong = bob.invite({
      headers: [
        [
          "authorization",
          authorize({
            challenge,
            method: "INVITE",
            uri: "sip:+14155550100@127.0.0.1",
            username: "pbx",
            password: "guess",
            nc: 1
          })
        ]
      ]
    });
    expect((await bob.call(wrong)).status).toBe(401);
  });

  it("refuses what it cannot take: no codec in common, no offer, a required extension, a refused session, no line", async () => {
    const { port } = await start({ TELEPHONY_MAX_CALLS: "1" });
    const alice = await phone(port);
    const g729 = alice.offer("18").replace(/a=rtpmap:[08] .*\r\n/g, "");
    const codec = await alice.call(alice.invite({ body: g729 }));
    expect(codec.status).toBe(488);
    expect(await alice.call(alice.invite({ body: "" }))).toMatchObject({ status: 488 });
    expect(await alice.call(alice.invite({ headers: [["require", "100rel"]] }))).toMatchObject({ status: 420 });
    expect((await alice.call()).status).toBe(200);
    const bob = await phone(port);
    expect((await bob.call()).status).toBe(486);

    const refused = await start({}, { refuse: "usage limit reached" });
    const carol = await phone(refused.port);
    const answer = await carol.call();
    expect(answer.status).toBe(503);
    expect(header(answer, "reason")).toContain("usage limit reached");
    expect(refused.sip.activeCalls()).toBe(0);
  });

  it("answers 481 to a request for a call it does not know", async () => {
    const { port } = await start();
    const alice = await phone(port);
    const fake = responseTo(alice.invite(), 200, { toTag: "nobody" });
    alice.send(alice.inDialog("BYE", fake));
    await until(() => alice.responses("BYE").length === 1);
    expect(alice.responses("BYE")[0]!.status).toBe(481);
  });
});
