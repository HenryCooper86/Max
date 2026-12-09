import { execFileSync } from "node:child_process";
import dgram from "node:dgram";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { expect } from "vitest";
import type { CallClient, CallInfo } from "../../server/telephony/call-core";
import {
  header,
  newBranch,
  parseMessage,
  responseTo,
  serialize,
  StreamFramer,
  type SipHeaders,
  type SipMessage,
  type SipRequest,
  type SipResponse
} from "../../server/telephony/sip/message";
import { buildRtp, parseRtp, type RtpPacket } from "../../server/telephony/sip/rtp";
import { parseSdp } from "../../server/telephony/sip/sdp";
import { sipSettingsFromEnv } from "../../server/telephony/sip/settings";
import { startSipCalls, type SipCalls } from "../../server/telephony/sip/sip-calls";
import { newKeyMaterial, SrtpReceiver, SrtpSender, type SrtpSuite } from "../../server/telephony/sip/srtp";
import type { ToolDefinition } from "../../server/tools";

// A SIP phone on loopback, and a relay with a fake assistant session behind it, for SIP call tests.

/** What a test closes when it is done, newest first. */
const opened: { close(): unknown }[] = [];

export async function closeOpened(): Promise<void> {
  for (const item of opened.splice(0).reverse()) await item.close();
}

export const until = async (check: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

export type Session = {
  call: CallInfo;
  client: CallClient;
  tools: ToolDefinition[];
  /** JSON events the relay sent the session. */
  events: Record<string, unknown>[];
  /** Audio frames the relay sent the session. */
  audioFrames: number;
  /** Of those, the frames that are not silence. */
  loudFrames: number;
  closed: (string | undefined)[];
};

/** The assistant's speaking state, as a real session reports it. */
export const status = (session: Session, state: string) =>
  session.client.send(JSON.stringify({ type: "status", state }));

export type TestCertificate = { cert: Buffer; key: Buffer; certPath: string; keyPath: string };

/**
 * Self-signed certificates made for the test run with openssl, so no private key lives in the repository:
 * `loopback` names 127.0.0.1 and localhost, `other` names only other.example.
 */
export function testCertificates(): { loopback: TestCertificate; other: TestCertificate; dispose(): void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sip-tls-"));
  const make = (name: string, subjectAltName: string): TestCertificate => {
    const certPath = path.join(dir, `${name}.pem`);
    const keyPath = path.join(dir, `${name}.key`);
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-days",
        "2",
        "-subj",
        `/CN=${name}`,
        "-addext",
        `subjectAltName=${subjectAltName}`,
        "-keyout",
        keyPath,
        "-out",
        certPath
      ],
      { stdio: "ignore" }
    );
    return { cert: readFileSync(certPath), key: readFileSync(keyPath), certPath, keyPath };
  };
  return {
    loopback: make("loopback", "IP:127.0.0.1,DNS:localhost"),
    other: make("other", "DNS:other.example"),
    dispose: () => rmSync(dir, { recursive: true, force: true })
  };
}

/** Log lines, for tests that read what the relay logged. */
export type Logged = { level: string; message: string; fields?: Record<string, unknown> }[];

export async function startRelay(
  env: Record<string, string> = {},
  options: { minSessionExpires?: number; ringTimeoutMs?: number; confirmTimeoutMs?: number } = {},
  /** The settings problems the test means to cause. */
  expected: { problems?: string[] } = {}
) {
  const logged: Logged = [];
  const keep =
    (level: string) =>
    (message: string, fields?: Record<string, unknown>): void => {
      logged.push({ level, message, ...(fields ? { fields } : {}) });
    };
  const { settings, problems } = sipSettingsFromEnv({
    SIP_LISTEN: "udp:127.0.0.1:0",
    SIP_ALLOWED_SOURCES: "127.0.0.1",
    SIP_RTP_PORTS: "44000-44999",
    SIP_CODECS: "pcmu,pcma",
    ...env
  });
  expect(problems).toEqual(expected.problems ?? []);
  const sessions: Session[] = [];
  const sip: SipCalls = await startSipCalls({
    settings: settings!,
    log: { debug: keep("debug"), info: keep("info"), warn: keep("warn"), error: keep("error") },
    ...options,
    openSession(client, call, extras) {
      const session: Session = {
        call,
        client,
        tools: extras.sessionTools,
        events: [],
        audioFrames: 0,
        loudFrames: 0,
        closed: []
      };
      sessions.push(session);
      return {
        handleMessage: async (data, isBinary) => {
          if (isBinary) {
            session.audioFrames += 1;
            if (data.some((byte) => byte !== 0)) session.loudFrames += 1;
          } else session.events.push(JSON.parse(data.toString()) as Record<string, unknown>);
        },
        close: (reason) => session.closed.push(reason)
      };
    }
  });
  opened.push(sip);
  const portOf = (transport: string) => sip.bound().find((where) => where.transport === transport)?.port ?? 0;
  return { sip, sessions, port: portOf("udp"), tlsPort: portOf("tls"), logged };
}

/** Something a test opened that must be closed after it. */
export function closeLater(item: { close(): unknown }): void {
  opened.push(item);
}

/** The a=crypto line of an SDP body: its tag, suite and key material. */
export function cryptoOf(sdp: string): { tag: number; suite: SrtpSuite; material: Buffer } | undefined {
  const match = /^a=crypto:(\d+) (\S+) inline:(\S+)$/m.exec(sdp);
  return match
    ? { tag: Number(match[1]), suite: match[2] as SrtpSuite, material: Buffer.from(match[3]!, "base64") }
    : undefined;
}

/**
 * A phone that calls the relay, and answers what the relay sends it as `answer` says (200 by default). Over UDP, or
 * over TLS trusting `tls.ca`; with `srtp` it offers encrypted audio, and encrypts what it sends.
 */
export async function phone(
  relayPort: number,
  options: { tls?: { ca: Buffer }; srtp?: SrtpSuite; protocol?: "RTP/AVP" | "RTP/SAVP" } = {}
) {
  const rtpSocket = dgram.createSocket("udp4");
  opened.push({ close: () => new Promise<void>((resolve) => rtpSocket.close(() => resolve())) });
  await new Promise<void>((resolve) => rtpSocket.bind(0, "127.0.0.1", resolve));
  const received: SipMessage[] = [];
  const rtp: Buffer[] = [];
  const rtpPort = rtpSocket.address().port;
  /** How the phone answers a request from the relay; undefined sends nothing. ACK is never answered. */
  let answer: (request: SipRequest) => SipResponse | undefined = (request) => responseTo(request, 200);
  const take = (message: SipMessage | undefined): void => {
    if (!message) return;
    received.push(message);
    if (message.type === "request" && message.method !== "ACK") {
      const response = answer(message);
      if (response) send(response);
    }
  };

  let send: (message: SipMessage) => void;
  let sipPort: number;
  const transportWord = options.tls ? "TLS" : "UDP";
  const uriParams = options.tls ? ";transport=tls" : "";
  if (options.tls) {
    const socket = tls.connect({ host: "127.0.0.1", port: relayPort, ca: options.tls.ca });
    opened.push({ close: () => socket.destroy() });
    await new Promise<void>((resolve, reject) => {
      socket.once("secureConnect", resolve);
      socket.once("error", reject);
    });
    const framer = new StreamFramer();
    socket.on("data", (chunk: Buffer) => {
      for (const message of framer.push(chunk).messages) take(message);
    });
    socket.on("error", () => {});
    send = (message) => void socket.write(serialize(message));
    sipPort = socket.localPort!;
  } else {
    const sipSocket = dgram.createSocket("udp4");
    opened.push({ close: () => new Promise<void>((resolve) => sipSocket.close(() => resolve())) });
    await new Promise<void>((resolve) => sipSocket.bind(0, "127.0.0.1", resolve));
    sipSocket.on("message", (data) => take(parseMessage(data)));
    send = (message) => sipSocket.send(serialize(message), relayPort, "127.0.0.1");
    sipPort = sipSocket.address().port;
  }
  rtpSocket.on("message", (data) => rtp.push(data));

  /** The phone's own SRTP key, offered in every INVITE. */
  const material = newKeyMaterial();
  const sender = options.srtp ? new SrtpSender(options.srtp, material) : undefined;
  const responses = (method: string) =>
    received.filter(
      (message): message is SipResponse =>
        message.type === "response" && header(message, "cseq")?.endsWith(` ${method}`) === true
    );
  const requests = (method: string) =>
    received.filter((message): message is SipRequest => message.type === "request" && message.method === method);

  const offer = (formats = "0 8 101") =>
    [
      "v=0",
      "o=phone 1 1 IN IP4 127.0.0.1",
      "s=-",
      "c=IN IP4 127.0.0.1",
      "t=0 0",
      `m=audio ${rtpPort} ${options.protocol ?? (options.srtp ? "RTP/SAVP" : "RTP/AVP")} ${formats}`,
      "a=rtpmap:0 PCMU/8000",
      "a=rtpmap:8 PCMA/8000",
      "a=rtpmap:101 telephone-event/8000",
      "a=fmtp:101 0-16",
      "a=ptime:20",
      "a=sendrecv",
      ...(options.srtp ? [`a=crypto:1 ${options.srtp} inline:${material.toString("base64")}`] : []),
      ""
    ].join("\r\n");

  let seq = 1;
  const callId = `call-${Math.random().toString(36).slice(2)}@127.0.0.1`;
  const invite = (headers: SipHeaders = []): SipRequest => ({
    type: "request",
    method: "INVITE",
    uri: "sip:+14155550100@127.0.0.1",
    headers: [
      ["via", `SIP/2.0/${transportWord} 127.0.0.1:${sipPort};branch=${newBranch()};rport`],
      ["max-forwards", "70"],
      ["from", '"Alice" <sip:+14155550142@127.0.0.1>;tag=phone'],
      ["to", "<sip:+14155550100@127.0.0.1>"],
      ["call-id", callId],
      ["cseq", `${seq++} INVITE`],
      ["contact", `<sip:alice@127.0.0.1:${sipPort}${uriParams}>`],
      ["content-type", "application/sdp"],
      ...headers
    ],
    body: Buffer.from(offer())
  });
  /** A request in the dialog the 200 made. */
  const inDialog = (method: string, ok: SipResponse, extra: { headers?: SipHeaders; body?: string } = {}) =>
    ({
      type: "request",
      method,
      uri: "sip:max@127.0.0.1",
      headers: [
        ["via", `SIP/2.0/${transportWord} 127.0.0.1:${sipPort};branch=${newBranch()};rport`],
        ["max-forwards", "70"],
        ["from", '"Alice" <sip:+14155550142@127.0.0.1>;tag=phone'],
        ["to", header(ok, "to")!],
        ["call-id", callId],
        ["cseq", `${method === "ACK" ? 1 : seq++} ${method}`],
        ["contact", `<sip:alice@127.0.0.1:${sipPort}${uriParams}>`],
        ...(extra.headers ?? [])
      ],
      body: Buffer.from(extra.body ?? "")
    }) as SipRequest;

  /** Calls the relay, waits for its final answer and, when it is a 200, acknowledges it. */
  const call = async (request = invite()) => {
    const finals = () => responses("INVITE").filter((response) => response.status >= 200);
    const before = finals().length;
    send(request);
    await until(() => finals().length > before);
    const final = finals().at(-1)!;
    if (final.status === 200) send(inDialog("ACK", final));
    return final;
  };

  let rtpSeq = 100;
  return {
    send,
    received,
    responses,
    requests,
    invite,
    inDialog,
    call,
    offer,
    rtp,
    sipPort,
    set answer(handler: (request: SipRequest) => SipResponse | undefined) {
      answer = handler;
    },
    material,
    sendRtp(payloadType: number, payload: Buffer, relayRtpPort: number, timestamp = rtpSeq * 160) {
      const packet = buildRtp({ payloadType, marker: false, sequence: rtpSeq, timestamp, ssrc: 0x1234, payload });
      rtpSocket.send(sender ? sender.protect(packet) : packet, relayRtpPort, "127.0.0.1");
      rtpSeq += 1;
    },
    /** A packet as is, from the phone's RTP port. */
    sendRaw(packet: Buffer, relayRtpPort: number) {
      rtpSocket.send(packet, relayRtpPort, "127.0.0.1");
    },
    /** The relay's packets, decrypted with the key in its answer `ok` when the call is encrypted. */
    heard(ok: SipResponse): (RtpPacket | undefined)[] {
      const key = cryptoOf(ok.body.toString());
      const receiver = key ? new SrtpReceiver(key.suite, key.material) : undefined;
      return rtp.map((raw) => {
        const plain = receiver ? receiver.unprotect(raw) : raw;
        return plain ? parseRtp(plain) : undefined;
      });
    }
  };
}

export const relayRtpPort = (ok: SipResponse) => parseSdp(ok.body.toString())!.media[0]!.port;
