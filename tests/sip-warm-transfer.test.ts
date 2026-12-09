import dgram from "node:dgram";
import { afterEach, describe, expect, it } from "vitest";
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
import {
  closeLater,
  closeOpened,
  phone,
  relayRtpPort,
  startRelay,
  status,
  until,
  type Session
} from "./support/sip-phone";

afterEach(closeOpened);

const SILENT = new Set([0xff, 0x7f]);
/** μ-law audio that is not silence. */
const LOUD = Buffer.alloc(160, 0x10);

/**
 * The trunk a warm transfer goes through, and the person at the other end:
 * it rings, answers, refuses or stays silent as a test says, and can press a
 * key, talk and hang up.
 */
async function desk() {
  const socket = dgram.createSocket("udp4");
  const rtpSocket = dgram.createSocket("udp4");
  closeLater({ close: () => new Promise<void>((resolve) => socket.close(() => resolve())) });
  closeLater({ close: () => new Promise<void>((resolve) => rtpSocket.close(() => resolve())) });
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => rtpSocket.bind(0, "127.0.0.1", resolve));
  const received: SipMessage[] = [];
  const rtp: Buffer[] = [];
  let relayPort = 0;
  let invite: SipRequest | undefined;
  let ok: SipResponse | undefined;
  let seq = 1;
  let rtpSeq = 1;
  /** How the INVITE is answered: rung and then answered by a test, or a final status at once. */
  let mode: "ring" | number = "ring";
  const send = (message: SipMessage) => socket.send(serialize(message), relayPort, "127.0.0.1");
  socket.on("message", (data, from) => {
    const message = parseMessage(data);
    if (!message) return;
    relayPort = from.port;
    received.push(message);
    if (message.type !== "request") return;
    if (message.method === "INVITE") {
      invite = message;
      if (mode === "ring") send(responseTo(message, 180, { toTag: "desk" }));
      else send(responseTo(message, mode, { toTag: "desk" }));
    } else if (message.method === "CANCEL") {
      send(responseTo(message, 200));
      if (invite) send(responseTo(invite, 487, { toTag: "desk" }));
    } else if (message.method !== "ACK") {
      send(responseTo(message, 200));
    }
  });
  rtpSocket.on("message", (data) => rtp.push(data));
  const requests = (method: string) =>
    received.filter((message): message is SipRequest => message.type === "request" && message.method === method);
  /** A request in the call the relay placed, from the desk's side. */
  const inDialog = (method: string, extra: { headers?: [string, string][]; body?: string } = {}): SipRequest => ({
    type: "request",
    method,
    uri: /<([^>]+)>/.exec(header(invite!, "contact")!)![1]!,
    headers: [
      ["via", `SIP/2.0/UDP 127.0.0.1:${socket.address().port};branch=${newBranch()};rport`],
      ["max-forwards", "70"],
      ["from", header(ok!, "to")!],
      ["to", header(invite!, "from")!],
      ["call-id", header(invite!, "call-id")!],
      ["cseq", `${seq++} ${method}`],
      ...(extra.headers ?? [])
    ],
    body: Buffer.from(extra.body ?? "")
  });
  const relayAudioPort = () => parseSdp(invite!.body.toString())!.media[0]!.port;
  return {
    port: socket.address().port,
    received,
    rtp,
    requests,
    get invite() {
      return invite;
    },
    set mode(value: "ring" | number) {
      mode = value;
    },
    /** Picks up the call that is ringing. */
    answer() {
      ok = responseTo(invite!, 200, {
        toTag: "desk",
        headers: [
          ["contact", `<sip:desk@127.0.0.1:${socket.address().port}>`],
          ["content-type", "application/sdp"]
        ],
        body: Buffer.from(
          [
            "v=0",
            "o=desk 1 1 IN IP4 127.0.0.1",
            "s=-",
            "c=IN IP4 127.0.0.1",
            "t=0 0",
            `m=audio ${rtpSocket.address().port} RTP/AVP 0 101`,
            "a=rtpmap:0 PCMU/8000",
            "a=rtpmap:101 telephone-event/8000",
            "a=ptime:20",
            "a=sendrecv",
            ""
          ].join("\r\n")
        )
      });
      send(ok);
    },
    press(digit: string) {
      send(inDialog("INFO", { headers: [["content-type", "application/dtmf-relay"]], body: `Signal=${digit}\r\n` }));
    },
    hangUp() {
      send(inDialog("BYE"));
    },
    talk(packets = 5) {
      for (let index = 0; index < packets; index += 1) {
        rtpSocket.send(
          buildRtp({
            payloadType: 0,
            marker: false,
            sequence: rtpSeq,
            timestamp: rtpSeq * 160,
            ssrc: 0x77,
            payload: LOUD
          }),
          relayAudioPort(),
          "127.0.0.1"
        );
        rtpSeq += 1;
      }
    },
    /** Packets that carry sound, not silence. */
    sounds() {
      return rtp.map(parseRtp).filter((packet) => packet && [...packet.payload].some((byte) => !SILENT.has(byte)))
        .length;
    }
  };
}

type Desk = Awaited<ReturnType<typeof desk>>;

async function warmRelay(trunk: Desk, warm: "on" | "confirm", options: { ringTimeoutMs?: number } = {}) {
  return startRelay(
    {
      TELEPHONY_TRANSFER_NUMBERS: "desk=+14155550123",
      TELEPHONY_WARM_TRANSFER: warm,
      SIP_TRUNK: `sip:127.0.0.1:${trunk.port}`
    },
    { confirmTimeoutMs: 300, ...options }
  );
}

/** Has the assistant transfer the call with a summary, announce it, and stop speaking. */
async function transfer(session: Session) {
  const tool = session.tools.find((candidate) => candidate.name === "transfer_call")!;
  expect((tool.parameters as { required: string[] }).required).toEqual(["destination", "summary"]);
  await tool.handler({ destination: "desk", summary: "Alice wants to move her booking to Friday." }, {} as never);
  status(session, "speaking");
  status(session, "listening");
}

const told = (session: Session, text: string) =>
  session.events.some((event) => event.type === "text.input" && String(event.text).includes(text));

/** The assistant briefs whoever picked up: it speaks for a moment, then stops. */
function brief(session: Session) {
  session.client.send(Buffer.alloc(4_800));
  status(session, "speaking");
  status(session, "listening");
}

/** Packets the caller heard that carry sound. */
const loudFor = (caller: Awaited<ReturnType<typeof phone>>, ok: SipResponse) =>
  caller.heard(ok).filter((packet) => packet && [...packet.payload].some((byte) => !SILENT.has(byte))).length;

describe("warm transfers over SIP", () => {
  it("rings the destination through the trunk, has the assistant brief whoever answers, then joins the calls", async () => {
    const trunk = await desk();
    const { sip, sessions, port, logged } = await warmRelay(trunk, "on");
    const alice = await phone(port);
    const ok = await alice.call();
    const session = sessions[0]!;
    await transfer(session);

    await until(() => trunk.invite !== undefined);
    expect(trunk.invite!.uri).toBe(`sip:+14155550123@127.0.0.1:${trunk.port}`);
    // No REFER: the relay places the call itself.
    expect(alice.requests("REFER")).toHaveLength(0);
    // The caller hears ringing while the destination rings, and the assistant does not hear them.
    await until(() => loudFor(alice, ok) > 5);
    const loud = session.loudFrames;
    const frames = session.audioFrames;
    for (let round = 0; round < 5; round += 1) alice.sendRtp(0, LOUD, relayRtpPort(ok));
    await until(() => session.audioFrames > frames);
    expect(session.loudFrames).toBe(loud);

    trunk.answer();
    await until(() => told(session, "has picked up"));
    expect(sip.activeCalls()).toBe(2);
    expect(told(session, "Alice wants to move her booking to Friday.")).toBe(true);
    expect(told(session, "Then say exactly")).toBe(false);
    // The assistant's voice goes to the person who picked up, not to the caller.
    const heardBefore = alice.rtp.length;
    brief(session);
    await until(() => trunk.rtp.length >= 5);

    // Joined: each hears the other.
    await until(() => logged.some((entry) => entry.message === "SIP transfer answered"));
    await until(() => session.closed.length === 1, 5_000);
    expect(session.closed).toEqual(["transfer"]);
    const deskHeard = trunk.sounds();
    for (let round = 0; round < 3; round += 1) alice.sendRtp(0, LOUD, relayRtpPort(ok));
    await until(() => trunk.sounds() > deskHeard);
    const aliceHeard = loudFor(alice, ok);
    trunk.talk();
    await until(() => loudFor(alice, ok) > aliceHeard);
    expect(alice.rtp.length).toBeGreaterThan(heardBefore);

    // Either hanging up ends both.
    trunk.hangUp();
    await until(() => alice.requests("BYE").length === 1);
    expect(sip.activeCalls()).toBe(0);
  });

  it("with confirm, joins the calls only when the person who picked up presses a key", async () => {
    const trunk = await desk();
    const { sessions, port } = await warmRelay(trunk, "confirm");
    const alice = await phone(port);
    const ok = await alice.call();
    const session = sessions[0]!;
    await transfer(session);
    await until(() => trunk.invite !== undefined);
    trunk.answer();
    await until(() => told(session, 'Then say exactly: "Press any key to take the call."'));
    brief(session);
    trunk.press("5");
    await until(() => session.closed.length === 1, 5_000);
    expect(session.closed).toEqual(["transfer"]);
    const deskHeard = trunk.sounds();
    for (let round = 0; round < 3; round += 1) alice.sendRtp(0, LOUD, relayRtpPort(ok));
    await until(() => trunk.sounds() > deskHeard);
  });

  it("with confirm, hangs up on whoever presses nothing, and the caller is back with the assistant", async () => {
    const trunk = await desk();
    const { sip, sessions, port } = await warmRelay(trunk, "confirm");
    const alice = await phone(port);
    const ok = await alice.call();
    const session = sessions[0]!;
    await transfer(session);
    await until(() => trunk.invite !== undefined);
    trunk.answer();
    await until(() => told(session, "has picked up"));
    brief(session);
    await until(() => trunk.requests("BYE").length === 1);
    await until(() => told(session, "did not go through: nobody pressed a key to take the call"));
    expect(session.closed).toEqual([]);
    expect(alice.requests("BYE")).toHaveLength(0);
    expect(sip.activeCalls()).toBe(1);
    // The caller's audio reaches the assistant again.
    const frames = session.audioFrames;
    for (let round = 0; round < 5; round += 1) alice.sendRtp(0, LOUD, relayRtpPort(ok));
    await until(() => session.audioFrames > frames);
  });

  it("tells the assistant the line was busy, and stops the ringing", async () => {
    const trunk = await desk();
    trunk.mode = 486;
    const { sip, sessions, port } = await warmRelay(trunk, "on");
    const alice = await phone(port);
    const ok = await alice.call();
    const session = sessions[0]!;
    await transfer(session);
    await until(() => told(session, "did not go through: the line was busy"));
    expect(told(session, "take a message")).toBe(true);
    expect(sip.activeCalls()).toBe(1);
    // Within one packet time the ringing stops.
    await new Promise((resolve) => setTimeout(resolve, 60));
    const heard = alice.rtp.length;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(alice.rtp.length).toBe(heard);
    expect(loudFor(alice, ok)).toBeGreaterThan(0);
  });

  it("cancels a destination that does not answer in time", async () => {
    const trunk = await desk();
    const { sip, sessions, port } = await warmRelay(trunk, "on", { ringTimeoutMs: 300 });
    const alice = await phone(port);
    await alice.call();
    const session = sessions[0]!;
    await transfer(session);
    await until(() => trunk.requests("CANCEL").length === 1);
    await until(() => told(session, "did not go through: nobody answered"));
    expect(sip.activeCalls()).toBe(1);
  });

  it("cancels the ringing destination when the caller hangs up", async () => {
    const trunk = await desk();
    const { sip, sessions, port } = await warmRelay(trunk, "on");
    const alice = await phone(port);
    const ok = await alice.call();
    const session = sessions[0]!;
    await transfer(session);
    await until(() => trunk.invite !== undefined);
    await until(() => trunk.received.some((message) => message.type === "request" && message.method === "INVITE"));
    alice.send(alice.inDialog("BYE", ok));
    await until(() => trunk.requests("CANCEL").length === 1);
    await until(() => sip.activeCalls() === 0);
    await until(() => session.closed.length === 1, 15_000);
  });

  it("drops the rest of a briefing when the person hangs up during it, and the caller hears the apology", async () => {
    const trunk = await desk();
    const { sip, sessions, port } = await warmRelay(trunk, "on");
    const alice = await phone(port);
    const ok = await alice.call();
    const session = sessions[0]!;
    await transfer(session);
    await until(() => trunk.invite !== undefined);
    trunk.answer();
    await until(() => told(session, "has picked up"));
    status(session, "speaking");
    session.client.send(Buffer.alloc(4_800, 0x40));
    trunk.hangUp();
    await until(() => told(session, "did not go through: the person who answered hung up before taking the call"));
    expect(sip.activeCalls()).toBe(1);
    // The rest of what it was telling them is not for the caller.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const before = loudFor(alice, ok);
    session.client.send(Buffer.alloc(4_800, 0x40));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(loudFor(alice, ok)).toBe(before);
    // Once it has stopped, what it says next is the apology, and the caller hears it.
    status(session, "listening");
    status(session, "speaking");
    session.client.send(Buffer.alloc(4_800, 0x40));
    await until(() => loudFor(alice, ok) > before);
  });

  it("with confirm, does not wait for a key press nobody was asked for", async () => {
    const trunk = await desk();
    const { sip, sessions, port, logged } = await warmRelay(trunk, "confirm");
    const alice = await phone(port);
    await alice.call();
    const session = sessions[0]!;
    await transfer(session);
    await until(() => trunk.invite !== undefined);
    // The session ends while the destination rings, so nobody can brief them.
    session.client.close(1000, "agent");
    trunk.answer();
    await until(() => trunk.requests("BYE").length === 1);
    // Nobody is left to tell the caller: the relay hangs up on them too.
    await until(() => alice.requests("BYE").length === 1, 8_000);
    await until(() => sip.activeCalls() === 0);
    expect(logged.find((entry) => entry.message === "SIP warm transfer not taken")?.fields?.why).toBe(
      "the person who answered could not be asked to take the call"
    );
  });

  it("hangs up the destination when the caller hangs up during the briefing", async () => {
    const trunk = await desk();
    const { sip, sessions, port } = await warmRelay(trunk, "confirm");
    const alice = await phone(port);
    const ok = await alice.call();
    const session = sessions[0]!;
    await transfer(session);
    await until(() => trunk.invite !== undefined);
    trunk.answer();
    await until(() => told(session, "has picked up"));
    alice.send(alice.inDialog("BYE", ok));
    await until(() => trunk.requests("BYE").length === 1);
    await until(() => sip.activeCalls() === 0);
  });
});

describe("warm transfer settings on SIP", () => {
  const base = {
    SIP_LISTEN: "udp:127.0.0.1:5060",
    SIP_ALLOWED_SOURCES: "127.0.0.1",
    TELEPHONY_TRANSFER_NUMBERS: "desk=+14155550123"
  };

  it("takes on and confirm with a trunk, and the prompt with confirm", () => {
    const { settings, problems } = sipSettingsFromEnv({
      ...base,
      SIP_TRUNK: "sip:trunk.example.com",
      TELEPHONY_WARM_TRANSFER: "confirm",
      TELEPHONY_TRANSFER_PROMPT: "Press 1 for a caller."
    });
    expect(problems).toEqual([]);
    expect(settings?.warmTransfer).toBe("confirm");
    expect(settings?.transferPrompt).toBe("Press 1 for a caller.");
  });

  it("says that warm transfers need a trunk, and transfers with REFER until it has one", () => {
    const { settings, problems, warnings } = sipSettingsFromEnv({ ...base, TELEPHONY_WARM_TRANSFER: "on" });
    expect(problems).toEqual([]);
    expect(settings?.warmTransfer).toBeUndefined();
    expect(warnings).toContain(
      "TELEPHONY_WARM_TRANSFER needs SIP_TRUNK on direct SIP: the relay calls the destination through it. Until then SIP calls are transferred without it."
    );
  });

  it("leaves warm transfers off when SIP_SRTP=required and the trunk is not TLS", () => {
    const { settings, warnings } = sipSettingsFromEnv({
      ...base,
      SIP_LISTEN: "udp:127.0.0.1:5060,tls:127.0.0.1:5061",
      SIP_SRTP: "required",
      SIP_TRUNK: "sip:trunk.example.com",
      TELEPHONY_WARM_TRANSFER: "on"
    });
    expect(settings?.warmTransfer).toBeUndefined();
    expect(warnings).toContain(
      "TELEPHONY_WARM_TRANSFER needs a TLS trunk with SIP_SRTP=required: the relay places no calls through a plain one. Until then SIP calls are transferred without it."
    );
  });

  it("refuses a value it does not know", () => {
    const { problems } = sipSettingsFromEnv({
      ...base,
      SIP_TRUNK: "sip:trunk.example.com",
      TELEPHONY_WARM_TRANSFER: "yes"
    });
    expect(problems).toContain("TELEPHONY_WARM_TRANSFER must be on, confirm or off");
  });
});
