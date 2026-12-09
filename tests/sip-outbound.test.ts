import dgram from "node:dgram";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { CallClient, CallInfo } from "../server/telephony/call-core";
import { createVerifier, parseCredentials } from "../server/telephony/sip/digest";
import {
  header,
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
import type { CallProgress } from "../server/telephony/twilio-calls";
import type { ToolDefinition } from "../server/tools";

// The relay places calls through a small fake trunk on loopback, with a fake assistant session behind it.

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
  tools: ToolDefinition[];
  closed: (string | undefined)[];
};

/** A trunk: a SIP socket that answers the relay as a test tells it to, and an RTP socket. */
async function fakeTrunk() {
  const socket = dgram.createSocket("udp4");
  const rtpSocket = dgram.createSocket("udp4");
  open.push(
    { close: () => new Promise<void>((resolve) => socket.close(() => resolve())) },
    { close: () => new Promise<void>((resolve) => rtpSocket.close(() => resolve())) }
  );
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => rtpSocket.bind(0, "127.0.0.1", resolve));
  const received: SipMessage[] = [];
  const rtp: Buffer[] = [];
  let relayPort = 0;
  let onRequest: (request: SipRequest) => void = () => {};
  socket.on("message", (data, from) => {
    const message = parseMessage(data);
    if (!message) return;
    relayPort = from.port;
    received.push(message);
    if (message.type === "request") onRequest(message);
  });
  rtpSocket.on("message", (data) => rtp.push(data));
  const send = (message: SipMessage) => socket.send(serialize(message), relayPort, "127.0.0.1");
  const requests = (method: string) =>
    received.filter((message): message is SipRequest => message.type === "request" && message.method === method);
  const answerSdp = () =>
    [
      "v=0",
      "o=trunk 1 1 IN IP4 127.0.0.1",
      "s=-",
      "c=IN IP4 127.0.0.1",
      "t=0 0",
      `m=audio ${rtpSocket.address().port} RTP/AVP 0 101`,
      "a=rtpmap:0 PCMU/8000",
      "a=rtpmap:101 telephone-event/8000",
      "a=ptime:20",
      "a=sendrecv",
      ""
    ].join("\r\n");
  /** A request from the far end of an answered call: BYE, INFO. */
  const inDialog = (method: string, invite: SipRequest, ok: SipResponse, seq: number): SipRequest => ({
    type: "request",
    method,
    uri: /<([^>]+)>/.exec(header(invite, "contact")!)![1]!,
    headers: [
      ["via", `SIP/2.0/UDP 127.0.0.1:${socket.address().port};branch=${newBranch()};rport`],
      ["max-forwards", "70"],
      ["from", header(ok, "to")!],
      ["to", header(invite, "from")!],
      ["call-id", header(invite, "call-id")!],
      ["cseq", `${seq} ${method}`]
    ],
    body: Buffer.alloc(0)
  });
  return {
    port: socket.address().port,
    rtpPort: rtpSocket.address().port,
    received,
    rtp,
    requests,
    send,
    answerSdp,
    inDialog,
    set onRequest(handler: (request: SipRequest) => void) {
      onRequest = handler;
    },
    sendRtp(payload: Buffer, port: number, sequence: number) {
      rtpSocket.send(
        buildRtp({ payloadType: 0, marker: false, sequence, timestamp: sequence * 160, ssrc: 0x99, payload }),
        port,
        "127.0.0.1"
      );
    }
  };
}

async function start(env: Record<string, string>, options: { ringTimeoutMs?: number } = {}) {
  const { settings, problems } = sipSettingsFromEnv({
    SIP_LISTEN: "udp:127.0.0.1:0",
    SIP_ALLOWED_SOURCES: "10.9.9.9",
    SIP_RTP_PORTS: "42000-42999",
    SIP_CODECS: "pcmu,pcma",
    ...env
  });
  expect(problems).toEqual([]);
  const sessions: Session[] = [];
  const sip: SipCalls = await startSipCalls({
    settings: settings!,
    log: quiet,
    ...(options.ringTimeoutMs ? { ringTimeoutMs: options.ringTimeoutMs } : {}),
    openSession(client, call, extras) {
      const session: Session = {
        call,
        client,
        trustedContext: extras.trustedContext,
        tools: extras.sessionTools,
        closed: []
      };
      sessions.push(session);
      return { handleMessage: async () => {}, close: (reason) => session.closed.push(reason) };
    }
  });
  open.push(sip);
  return { sip, sessions };
}

describe("placing calls through a SIP trunk", () => {
  it("answers the trunk's challenge, starts the call when it is answered, and ends when the far end hangs up", async () => {
    const trunk = await fakeTrunk();
    const verifier = createVerifier({ realm: "trunk", secret: Buffer.from("trunk-secret") });
    trunk.onRequest = (request) => {
      if (request.method !== "INVITE") {
        if (request.method !== "ACK") trunk.send(responseTo(request, 200));
        return;
      }
      const credentials = parseCredentials(header(request, "proxy-authorization") ?? "");
      if (!credentials || verifier.verify(credentials, "INVITE", "relay-user", "relay-password") !== "ok") {
        trunk.send(
          responseTo(request, 407, {
            toTag: "t1",
            headers: verifier.challenge().map((value): [string, string] => ["proxy-authenticate", value])
          })
        );
        return;
      }
      trunk.send(responseTo(request, 100));
      trunk.send(responseTo(request, 180, { toTag: "far" }));
      setTimeout(() => {
        trunk.send(
          responseTo(request, 200, {
            toTag: "far",
            headers: [
              ["contact", `<sip:far@127.0.0.1:${trunk.port}>`],
              ["content-type", "application/sdp"]
            ],
            body: Buffer.from(trunk.answerSdp())
          })
        );
      }, 20);
    };
    const { sip, sessions } = await start({
      SIP_TRUNK: `sip:127.0.0.1:${trunk.port}`,
      SIP_USERNAME: "relay-user",
      SIP_PASSWORD: "relay-password",
      SIP_CALLER_ID: "+14155550199"
    });
    const progress: CallProgress[] = [];
    const placed = await sip.placeCall(
      { to: "+14155550100", context: "Ask about the delivery.", userId: "customer-7" },
      "",
      (item) => progress.push(item)
    );
    expect(placed).toMatchObject({ ok: true });
    const callSid = (placed as { callSid: string }).callSid;

    const invites = trunk.requests("INVITE");
    expect(invites).toHaveLength(2);
    expect(invites[0]!.uri).toBe(`sip:+14155550100@127.0.0.1:${trunk.port}`);
    expect(header(invites[0]!, "from")).toMatch(/^<sip:\+14155550199@127\.0\.0\.1:\d+>;tag=/);
    expect(header(invites[0]!, "call-id")).toBe(callSid);
    expect(header(invites[1]!, "call-id")).toBe(callSid);
    expect(header(invites[1]!, "cseq")).toBe("2 INVITE");
    const offer = parseSdp(invites[1]!.body.toString())!;
    expect(offer.media[0]!.formats).toEqual(["0", "8", "101"]);

    await until(() => sessions.length === 1);
    expect(progress).toEqual([{ type: "answered", callSid }]);
    // The 407 and the 200 are each acknowledged.
    await until(() => trunk.requests("ACK").length === 2);
    expect(trunk.requests("ACK")[1]!.uri).toBe(`sip:far@127.0.0.1:${trunk.port}`);
    const [session] = sessions as [Session];
    expect(session.call).toMatchObject({
      callSid,
      direction: "outbound",
      to: "+14155550100",
      from: "+14155550199",
      context: "Ask about the delivery.",
      userId: "customer-7"
    });
    expect(session.trustedContext).toContain("You placed this phone call to +14155550100");
    expect(sip.activeCalls()).toBe(1);

    // Audio both ways: the assistant's reaches the trunk, and the far end's is taken from where the answer said.
    session.client.send(Buffer.alloc(4800));
    await until(() => trunk.rtp.length >= 5);
    expect(parseRtp(trunk.rtp[0]!)!.payloadType).toBe(0);
    const relayRtp = offer.media[0]!.port;
    for (let i = 0; i < 3; i += 1) trunk.sendRtp(Buffer.alloc(160, 0xff), relayRtp, 10 + i);

    // The far end hangs up, in the dialog its 200 made.
    trunk.send(trunk.inDialog("BYE", invites[1]!, responseTo(invites[1]!, 200, { toTag: "far" }), 1));
    await until(() => session.closed.length === 1);
    expect(session.closed).toEqual(["caller"]);
    await until(() => progress.length === 2);
    expect(progress[1]).toMatchObject({ type: "ended", callSid, reason: "caller" });
    expect(sip.activeCalls()).toBe(0);
    expect(sip.hasFreeLine()).toBe(true);
  });

  it("reports busy when the far end is busy, and gives the line back", async () => {
    const trunk = await fakeTrunk();
    trunk.onRequest = (request) => {
      if (request.method === "INVITE") {
        trunk.send(responseTo(request, 100));
        trunk.send(responseTo(request, 486, { toTag: "busy" }));
      }
    };
    const { sip } = await start({ SIP_TRUNK: `sip:127.0.0.1:${trunk.port}`, TELEPHONY_MAX_CALLS: "1" });
    const progress: CallProgress[] = [];
    const placed = await sip.placeCall({ to: "+14155550100" }, "", (item) => progress.push(item));
    expect(placed).toMatchObject({ ok: true });
    await until(() => progress.length === 1);
    expect(progress).toEqual([
      { type: "unanswered", callSid: (placed as { callSid: string }).callSid, status: "busy" }
    ]);
    await until(() => trunk.requests("ACK").length === 1);
    expect(sip.hasFreeLine()).toBe(true);
  });

  it("returns an error when the trunk refuses the call outright, and tells no watcher", async () => {
    const trunk = await fakeTrunk();
    trunk.onRequest = (request) => {
      if (request.method === "INVITE") trunk.send(responseTo(request, 403, { toTag: "no" }));
    };
    const { sip } = await start({ SIP_TRUNK: `sip:127.0.0.1:${trunk.port}` });
    const progress: CallProgress[] = [];
    const placed = await sip.placeCall({ to: "+14155550100" }, "", (item) => progress.push(item));
    expect(placed).toEqual({
      ok: false,
      status: 502,
      carrierStatus: 403,
      error: "The SIP trunk refused the call (SIP 403 Forbidden)."
    });
    expect(progress).toEqual([]);
    expect(sip.hasFreeLine()).toBe(true);
  });

  it("says the credentials were refused when the trunk keeps challenging", async () => {
    const trunk = await fakeTrunk();
    const verifier = createVerifier({ realm: "trunk", secret: Buffer.from("trunk-secret") });
    trunk.onRequest = (request) => {
      if (request.method !== "INVITE") return;
      trunk.send(
        responseTo(request, 401, {
          toTag: "t",
          headers: verifier.challenge().map((value): [string, string] => ["www-authenticate", value])
        })
      );
    };
    const { sip } = await start({
      SIP_TRUNK: `sip:127.0.0.1:${trunk.port}`,
      SIP_USERNAME: "relay-user",
      SIP_PASSWORD: "wrong"
    });
    const placed = await sip.placeCall({ to: "+14155550100" }, "");
    expect(placed).toMatchObject({
      ok: false,
      status: 502,
      carrierStatus: 401,
      error: "The SIP trunk refused SIP_USERNAME and SIP_PASSWORD."
    });
    // The first INVITE and two answers to challenges: then the relay stops.
    expect(trunk.requests("INVITE")).toHaveLength(3);
    expect(header(trunk.requests("INVITE")[1]!, "authorization")).toMatch(/^Digest username="relay-user"/);
  });

  it("cancels a call nobody answers, and reports no answer", async () => {
    const trunk = await fakeTrunk();
    let invite: SipRequest | undefined;
    trunk.onRequest = (request) => {
      if (request.method === "INVITE") {
        invite = request;
        trunk.send(responseTo(request, 180, { toTag: "ring" }));
      } else if (request.method === "CANCEL") {
        trunk.send(responseTo(request, 200));
        trunk.send(responseTo(invite!, 487, { toTag: "ring" }));
      }
    };
    const { sip } = await start({ SIP_TRUNK: `sip:127.0.0.1:${trunk.port}` }, { ringTimeoutMs: 150 });
    const progress: CallProgress[] = [];
    const placed = await sip.placeCall({ to: "+14155550100" }, "", (item) => progress.push(item));
    expect(placed).toMatchObject({ ok: true });
    await until(() => progress.length === 1);
    expect(progress[0]).toMatchObject({ type: "unanswered", status: "no-answer" });
    const cancel = trunk.requests("CANCEL")[0]!;
    // A CANCEL matches its INVITE: the same Via branch, Request-URI and CSeq number.
    expect(header(cancel, "via")).toBe(header(invite!, "via"));
    expect(cancel.uri).toBe(invite!.uri);
    expect(header(cancel, "cseq")).toBe("1 CANCEL");
    await until(() => trunk.requests("ACK").length === 1);
    expect(sip.hasFreeLine()).toBe(true);
  });

  it("hangs up an answered call with BYE when the relay shuts down", async () => {
    const trunk = await fakeTrunk();
    trunk.onRequest = (request) => {
      if (request.method === "INVITE") {
        trunk.send(
          responseTo(request, 200, {
            toTag: "far",
            headers: [
              ["contact", `<sip:far@127.0.0.1:${trunk.port}>`],
              ["content-type", "application/sdp"]
            ],
            body: Buffer.from(trunk.answerSdp())
          })
        );
      } else if (request.method === "BYE") trunk.send(responseTo(request, 200));
    };
    const { sip, sessions } = await start({ SIP_TRUNK: `sip:127.0.0.1:${trunk.port}` });
    const progress: CallProgress[] = [];
    expect(await sip.placeCall({ to: "+14155550100" }, "", (item) => progress.push(item))).toMatchObject({ ok: true });
    await until(() => sessions.length === 1);
    void sip.close();
    await until(() => trunk.requests("BYE").length === 1);
    expect(trunk.requests("BYE")[0]!.uri).toBe(`sip:far@127.0.0.1:${trunk.port}`);
    await until(() => progress.length === 2);
    expect(progress[1]).toMatchObject({ type: "ended", reason: "shutdown" });
  });

  it("hangs up an answer whose audio it cannot use, and reports the call failed", async () => {
    const trunk = await fakeTrunk();
    trunk.onRequest = (request) => {
      if (request.method === "INVITE") {
        trunk.send(
          responseTo(request, 200, {
            toTag: "far",
            headers: [
              ["contact", `<sip:far@127.0.0.1:${trunk.port}>`],
              ["content-type", "application/sdp"]
            ],
            body: Buffer.from(trunk.answerSdp().replace("RTP/AVP 0 101", "RTP/AVP 9 101").replace("0 PCMU", "9 G722"))
          })
        );
      } else if (request.method === "BYE") trunk.send(responseTo(request, 200));
    };
    const { sip, sessions } = await start({ SIP_TRUNK: `sip:127.0.0.1:${trunk.port}` });
    const progress: CallProgress[] = [];
    expect(await sip.placeCall({ to: "+14155550100" }, "", (item) => progress.push(item))).toMatchObject({ ok: true });
    await until(() => trunk.requests("BYE").length === 1);
    expect(trunk.requests("ACK")).toHaveLength(1);
    expect(progress).toEqual([expect.objectContaining({ type: "unanswered", status: "failed" })]);
    expect(sessions).toHaveLength(0);
    expect(sip.hasFreeLine()).toBe(true);
  });

  it("returns 502 when the trunk cannot be reached", async () => {
    // A TCP port nobody listens on: the connection is refused at once.
    const closed = net.createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const { sip } = await start({
      SIP_LISTEN: "udp:127.0.0.1:0,tcp:127.0.0.1:0",
      SIP_TRUNK: `sip:127.0.0.1:${port};transport=tcp`
    });
    expect(await sip.placeCall({ to: "+14155550100" }, "")).toEqual({
      ok: false,
      status: 502,
      carrierStatus: 0,
      error: "The SIP trunk could not be reached."
    });
    expect(sip.hasFreeLine()).toBe(true);
  });

  it("checks the request before anything is sent", async () => {
    const trunk = await fakeTrunk();
    const { sip } = await start({ SIP_TRUNK: `sip:127.0.0.1:${trunk.port}`, TELEPHONY_MAX_CALLS: "1" });
    expect(sip.placeProblem()).toBeUndefined();
    expect(await sip.placeCall({ to: "4155550100" }, "")).toMatchObject({ ok: false, status: 400 });
    expect(await sip.placeCall({ to: "+14155550100", voicemailMessage: "Call us back." }, "")).toEqual({
      ok: false,
      status: 400,
      error: "voicemailMessage needs answering-machine detection, which the relay does not do on SIP."
    });
    expect(trunk.requests("INVITE")).toHaveLength(0);

    // One line, taken by a call that is ringing: the next is refused.
    trunk.onRequest = (request) => {
      if (request.method === "INVITE") trunk.send(responseTo(request, 180, { toTag: "ring" }));
    };
    expect(await sip.placeCall({ to: "+14155550100" }, "")).toMatchObject({ ok: true });
    expect(sip.hasFreeLine()).toBe(false);
    expect(await sip.placeCall({ to: "+14155550101" }, "")).toEqual({
      ok: false,
      status: 429,
      error: "Every line is busy."
    });
  });

  it("asks again with the trunk's Min-SE, and refreshes a session the trunk leaves to it", async () => {
    const trunk = await fakeTrunk();
    trunk.onRequest = (request) => {
      if (request.method === "INVITE" && header(request, "session-expires") === "1800") {
        trunk.send(responseTo(request, 422, { toTag: "small", headers: [["min-se", "1900"]] }));
      } else if (request.method === "INVITE") {
        trunk.send(
          responseTo(request, 200, {
            toTag: "far",
            headers: [
              ["contact", `<sip:far@127.0.0.1:${trunk.port}>`],
              ["content-type", "application/sdp"],
              ["allow", "INVITE, ACK, BYE, UPDATE"],
              // A trunk may grant less than asked; the relay, which sent the INVITE, refreshes.
              ["session-expires", "2;refresher=uac"]
            ],
            body: Buffer.from(trunk.answerSdp())
          })
        );
      } else if (request.method !== "ACK") trunk.send(responseTo(request, 200));
    };
    const { sip, sessions } = await start({ SIP_TRUNK: `sip:127.0.0.1:${trunk.port}` });
    expect(await sip.placeCall({ to: "+14155550100" }, "")).toMatchObject({ ok: true });
    await until(() => sessions.length === 1);
    expect(trunk.requests("INVITE").map((invite) => header(invite, "session-expires"))).toEqual(["1800", "1900"]);
    expect(header(trunk.requests("INVITE")[0]!, "min-se")).toBe("90");
    await until(() => trunk.requests("UPDATE").length === 1, 3000);
    expect(header(trunk.requests("UPDATE")[0]!, "session-expires")).toBe("2;refresher=uac");
    expect(trunk.requests("UPDATE")[0]!.uri).toBe(`sip:far@127.0.0.1:${trunk.port}`);
  });

  it("transfers a placed call through the trunk, and its watcher hears it ended with transfer", async () => {
    const trunk = await fakeTrunk();
    let invite: SipRequest | undefined;
    trunk.onRequest = (request) => {
      if (request.method === "INVITE") {
        invite = request;
        trunk.send(
          responseTo(request, 200, {
            toTag: "far",
            headers: [
              ["contact", `<sip:far@127.0.0.1:${trunk.port}>`],
              ["content-type", "application/sdp"]
            ],
            body: Buffer.from(trunk.answerSdp())
          })
        );
      } else if (request.method === "REFER") {
        trunk.send(responseTo(request, 202));
        // The trunk takes the caller away: it hangs up on the relay.
        setTimeout(() => trunk.send(trunk.inDialog("BYE", invite!, responseTo(invite!, 200, { toTag: "far" }), 1)), 10);
      } else if (request.method !== "ACK") trunk.send(responseTo(request, 200));
    };
    const { sip, sessions } = await start({
      SIP_TRUNK: `sip:127.0.0.1:${trunk.port}`,
      TELEPHONY_TRANSFER_NUMBERS: "desk=+14155550123"
    });
    const progress: CallProgress[] = [];
    expect(await sip.placeCall({ to: "+14155550100" }, "", (item) => progress.push(item))).toMatchObject({ ok: true });
    await until(() => sessions.length === 1);
    const session = sessions[0]!;
    await session.tools.find((tool) => tool.name === "transfer_call")!.handler({ destination: "desk" }, {} as never);
    session.client.send(JSON.stringify({ type: "status", state: "speaking" }));
    session.client.send(JSON.stringify({ type: "status", state: "listening" }));
    await until(() => trunk.requests("REFER").length === 1);
    expect(header(trunk.requests("REFER")[0]!, "refer-to")).toBe(`<sip:+14155550123@127.0.0.1:${trunk.port}>`);
    await until(() => progress.length === 2);
    expect(progress[1]).toMatchObject({ type: "ended", reason: "transfer" });
    expect(session.closed).toEqual(["transfer"]);
  });

  it("cannot place calls without a trunk", async () => {
    const { sip } = await start({});
    expect(sip.placeProblem()).toMatch(/^Set SIP_TRUNK/);
    expect(await sip.placeCall({ to: "+14155550100" }, "")).toMatchObject({ ok: false, status: 503 });
  });

  it("takes requests from the trunk's address as if it were an allowed source", async () => {
    const trunk = await fakeTrunk();
    const { sip } = await start({ SIP_TRUNK: `sip:127.0.0.1:${trunk.port}` });
    const relayPort = sip.bound()[0]!.port;
    const options: SipRequest = {
      type: "request",
      method: "OPTIONS",
      uri: `sip:max@127.0.0.1:${relayPort}`,
      headers: [
        ["via", `SIP/2.0/UDP 127.0.0.1:${trunk.port};branch=${newBranch()};rport`],
        ["max-forwards", "70"],
        ["from", "<sip:ping@127.0.0.1>;tag=p"],
        ["to", `<sip:max@127.0.0.1>`],
        ["call-id", "ping-1"],
        ["cseq", "1 OPTIONS"]
      ],
      body: Buffer.alloc(0)
    };
    // The trunk socket sends it, so the relay sees the trunk's address (SIP_ALLOWED_SOURCES names another).
    const socket = dgram.createSocket("udp4");
    open.push({ close: () => new Promise<void>((resolve) => socket.close(() => resolve())) });
    const answers: SipMessage[] = [];
    socket.on("message", (data) => {
      const message = parseMessage(data);
      if (message) answers.push(message);
    });
    await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
    socket.send(serialize(options), relayPort, "127.0.0.1");
    await until(() => answers.length === 1);
    expect(answers[0]).toMatchObject({ type: "response", status: 200 });
  });
});
