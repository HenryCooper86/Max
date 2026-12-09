import dgram from "node:dgram";
import { expect } from "vitest";
import type { CallClient, CallInfo } from "../../server/telephony/call-core";
import {
  header,
  newBranch,
  parseMessage,
  responseTo,
  serialize,
  type SipHeaders,
  type SipMessage,
  type SipRequest,
  type SipResponse
} from "../../server/telephony/sip/message";
import { buildRtp } from "../../server/telephony/sip/rtp";
import { parseSdp } from "../../server/telephony/sip/sdp";
import { sipSettingsFromEnv } from "../../server/telephony/sip/settings";
import { startSipCalls, type SipCalls } from "../../server/telephony/sip/sip-calls";
import type { ToolDefinition } from "../../server/tools";

// A SIP phone on loopback, and a relay with a fake assistant session behind it, for SIP call tests.

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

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
  closed: (string | undefined)[];
};

/** The assistant's speaking state, as a real session reports it. */
export const status = (session: Session, state: string) =>
  session.client.send(JSON.stringify({ type: "status", state }));

export async function startRelay(
  env: Record<string, string> = {},
  options: { minSessionExpires?: number; ringTimeoutMs?: number } = {}
) {
  const { settings, problems } = sipSettingsFromEnv({
    SIP_LISTEN: "udp:127.0.0.1:0",
    SIP_ALLOWED_SOURCES: "127.0.0.1",
    SIP_RTP_PORTS: "44000-44999",
    SIP_CODECS: "pcmu,pcma",
    ...env
  });
  expect(problems).toEqual([]);
  const sessions: Session[] = [];
  const sip: SipCalls = await startSipCalls({
    settings: settings!,
    log: quiet,
    ...options,
    openSession(client, call, extras) {
      const session: Session = { call, client, tools: extras.sessionTools, events: [], closed: [] };
      sessions.push(session);
      return {
        handleMessage: async (data, isBinary) => {
          if (!isBinary) session.events.push(JSON.parse(data.toString()) as Record<string, unknown>);
        },
        close: (reason) => session.closed.push(reason)
      };
    }
  });
  opened.push(sip);
  const port = sip.bound().find((where) => where.transport === "udp")!.port;
  return { sip, sessions, port };
}

/** A phone that calls the relay, and answers what the relay sends it as `answer` says (200 by default). */
export async function phone(relayPort: number) {
  const sipSocket = dgram.createSocket("udp4");
  const rtpSocket = dgram.createSocket("udp4");
  opened.push(
    { close: () => new Promise<void>((resolve) => sipSocket.close(() => resolve())) },
    { close: () => new Promise<void>((resolve) => rtpSocket.close(() => resolve())) }
  );
  await new Promise<void>((resolve) => sipSocket.bind(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => rtpSocket.bind(0, "127.0.0.1", resolve));
  const received: SipMessage[] = [];
  const rtp: Buffer[] = [];
  const sipPort = sipSocket.address().port;
  const rtpPort = rtpSocket.address().port;
  const send = (message: SipMessage) => sipSocket.send(serialize(message), relayPort, "127.0.0.1");
  /** How the phone answers a request from the relay; undefined sends nothing. ACK is never answered. */
  let answer: (request: SipRequest) => SipResponse | undefined = (request) => responseTo(request, 200);
  sipSocket.on("message", (data) => {
    const message = parseMessage(data);
    if (!message) return;
    received.push(message);
    if (message.type === "request" && message.method !== "ACK") {
      const response = answer(message);
      if (response) send(response);
    }
  });
  rtpSocket.on("message", (data) => rtp.push(data));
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
      `m=audio ${rtpPort} RTP/AVP ${formats}`,
      "a=rtpmap:0 PCMU/8000",
      "a=rtpmap:8 PCMA/8000",
      "a=rtpmap:101 telephone-event/8000",
      "a=fmtp:101 0-16",
      "a=ptime:20",
      "a=sendrecv",
      ""
    ].join("\r\n");

  let seq = 1;
  const callId = `call-${Math.random().toString(36).slice(2)}@127.0.0.1`;
  const invite = (headers: SipHeaders = []): SipRequest => ({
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
        ["via", `SIP/2.0/UDP 127.0.0.1:${sipPort};branch=${newBranch()};rport`],
        ["max-forwards", "70"],
        ["from", '"Alice" <sip:+14155550142@127.0.0.1>;tag=phone'],
        ["to", header(ok, "to")!],
        ["call-id", callId],
        ["cseq", `${method === "ACK" ? 1 : seq++} ${method}`],
        ["contact", `<sip:alice@127.0.0.1:${sipPort}>`],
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
    sendRtp(payloadType: number, payload: Buffer, relayRtpPort: number) {
      rtpSocket.send(
        buildRtp({ payloadType, marker: false, sequence: rtpSeq, timestamp: rtpSeq * 160, ssrc: 0x1234, payload }),
        relayRtpPort,
        "127.0.0.1"
      );
      rtpSeq += 1;
    }
  };
}

export const relayRtpPort = (ok: SipResponse) => parseSdp(ok.body.toString())!.media[0]!.port;
