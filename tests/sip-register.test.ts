import dgram from "node:dgram";
import { afterEach, describe, expect, it } from "vitest";
import type { CallInfo } from "../server/telephony/call-core";
import { createVerifier, parseCredentials } from "../server/telephony/sip/digest";
import type { Endpoint } from "../server/telephony/sip/endpoint";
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
import { grantedSeconds, refreshAfterSeconds, startRegistration } from "../server/telephony/sip/register";
import { sipSettingsFromEnv } from "../server/telephony/sip/settings";
import { startSipCalls, type SipCalls } from "../server/telephony/sip/sip-calls";
import type { Timers } from "../server/telephony/sip/transactions";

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

const ok = (contact: string, params: string): SipResponse => ({
  type: "response",
  status: 200,
  reason: "OK",
  headers: [["contact", `<${contact}>${params}`]],
  body: Buffer.alloc(0)
});

describe("how long a registration lasts", () => {
  it("refreshes a minute early, or halfway through a short grant", () => {
    expect(refreshAfterSeconds(600)).toBe(540);
    expect(refreshAfterSeconds(120)).toBe(60);
    expect(refreshAfterSeconds(60)).toBe(30);
    expect(refreshAfterSeconds(4)).toBe(5);
  });

  it("reads the time granted to the relay's own Contact, then Expires, then what was asked", () => {
    const contact = "sip:relay@192.0.2.1:5060;transport=udp";
    expect(grantedSeconds(ok(contact, ";expires=300"), contact, 600)).toBe(300);
    // Several bindings in one header, the relay's not first, and its parameters in another order and case.
    const many: SipResponse = {
      ...ok("sip:other@192.0.2.9", ";expires=10"),
      headers: [["contact", `<sip:other@192.0.2.9>;expires=10, <SIP:relay@192.0.2.1:5060;Transport=UDP>;expires=90`]]
    };
    expect(grantedSeconds(many, contact, 600)).toBe(90);
    const header: SipResponse = { ...ok("sip:other@192.0.2.9", ""), headers: [["expires", "180"]] };
    expect(grantedSeconds(header, contact, 600)).toBe(180);
    expect(grantedSeconds({ ...header, headers: [] }, contact, 600)).toBe(600);
  });
});

/** An endpoint that answers each REGISTER as `answer` says, and a clock a test moves by hand. */
function fakes(answer: (request: SipRequest) => SipResponse | undefined) {
  const sent: SipRequest[] = [];
  const endpoint: Endpoint = {
    request: async (request) => {
      sent.push(request);
      return answer(request);
    },
    sendStateless() {},
    via: () => `SIP/2.0/UDP 192.0.2.1:5060;branch=${newBranch()};rport`,
    close: async () => {}
  };
  const scheduled: { callback: () => void; ms: number; cleared: boolean }[] = [];
  const timers: Timers = {
    set(callback, ms) {
      const entry = { callback, ms, cleared: false };
      scheduled.push(entry);
      return entry;
    },
    clear(handle) {
      if (handle) (handle as { cleared: boolean }).cleared = true;
    }
  };
  const next = () => scheduled.filter((entry) => !entry.cleared).at(-1)!;
  return { endpoint, sent, timers, scheduled, next };
}

const registration = (f: ReturnType<typeof fakes>, log = quiet) =>
  startRegistration({
    endpoint: f.endpoint,
    domain: "pbx.example.com",
    uriParams: "",
    username: "relay",
    password: "secret",
    resolve: async () => ({ transport: "udp", address: "192.0.2.7", port: 5060 }),
    contactUri: () => "sip:relay@192.0.2.1:5060;transport=udp",
    log,
    timers: f.timers
  });

describe("registering with a trunk or PBX", () => {
  it("registers again before the grant runs out, in the same Call-ID with the next CSeq", async () => {
    const f = fakes(() => ok("sip:relay@192.0.2.1:5060;transport=udp", ";expires=300"));
    const reg = registration(f);
    await until(() => reg.state() === "registered");
    expect(f.sent).toHaveLength(1);
    const [first] = f.sent as [SipRequest];
    expect(first.uri).toBe("sip:pbx.example.com");
    expect(header(first, "to")).toBe("<sip:relay@pbx.example.com>");
    expect(header(first, "from")).toMatch(/^<sip:relay@pbx\.example\.com>;tag=/);
    expect(header(first, "contact")).toBe("<sip:relay@192.0.2.1:5060;transport=udp>");
    expect(header(first, "expires")).toBe("600");
    expect(header(first, "cseq")).toBe("1 REGISTER");
    expect(f.next().ms).toBe(240_000);

    f.next().callback();
    await until(() => f.sent.length === 2);
    expect(header(f.sent[1]!, "call-id")).toBe(header(first, "call-id"));
    expect(header(f.sent[1]!, "from")).toBe(header(first, "from"));
    expect(header(f.sent[1]!, "cseq")).toBe("2 REGISTER");
  });

  it("tries again later after a failure, waiting longer each time, and says so once", async () => {
    let fail = true;
    const f = fakes(() =>
      fail
        ? { type: "response", status: 503, reason: "Service Unavailable", headers: [], body: Buffer.alloc(0) }
        : ok("sip:relay@192.0.2.1:5060;transport=udp", ";expires=600")
    );
    const warnings: unknown[] = [];
    const infos: unknown[] = [];
    const reg = registration(f, {
      ...quiet,
      warn: (...args: unknown[]) => warnings.push(args),
      info: (...args: unknown[]) => infos.push(args)
    });
    await until(() => reg.state() === "failed");
    expect(f.next().ms).toBe(30_000);
    f.next().callback();
    await until(() => f.sent.length === 2);
    await until(() => f.next().ms === 60_000);
    expect(warnings).toHaveLength(1);
    fail = false;
    f.next().callback();
    await until(() => reg.state() === "registered");
    expect(infos).toEqual([["SIP registered", { expires: 600 }]]);
    expect(f.next().ms).toBe(540_000);
  });

  it("stops refreshing, and unregisters, when stopped", async () => {
    const f = fakes((request) =>
      ok("sip:relay@192.0.2.1:5060;transport=udp", `;expires=${header(request, "expires")}`)
    );
    const reg = registration(f);
    await until(() => reg.state() === "registered");
    await reg.stop();
    expect(reg.state()).toBe("stopped");
    expect(header(f.sent.at(-1)!, "expires")).toBe("0");
    expect(f.scheduled.every((entry) => entry.cleared)).toBe(true);
  });
});

/** A registrar on loopback that challenges, and can call the relay at the Contact it registered. */
async function registrar(options: { minExpires?: number; password?: string } = {}) {
  const socket = dgram.createSocket("udp4");
  open.push({ close: () => new Promise<void>((resolve) => socket.close(() => resolve())) });
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
  const verifier = createVerifier({ realm: "pbx", secret: Buffer.from("registrar-secret") });
  const received: SipMessage[] = [];
  let relayPort = 0;
  socket.on("message", (data, from) => {
    const message = parseMessage(data);
    if (!message) return;
    received.push(message);
    relayPort = from.port;
    if (message.type !== "request" || message.method !== "REGISTER") return;
    const send = (response: SipResponse) => socket.send(serialize(response), from.port, "127.0.0.1");
    const credentials = parseCredentials(header(message, "authorization") ?? "");
    if (
      !credentials ||
      verifier.verify(credentials, "REGISTER", "relay-user", options.password ?? "relay-password") !== "ok"
    ) {
      send(
        responseTo(message, 401, {
          toTag: "r",
          headers: verifier.challenge().map((value): [string, string] => ["www-authenticate", value])
        })
      );
      return;
    }
    const expires = Number(header(message, "expires"));
    if (options.minExpires && expires > 0 && expires < options.minExpires) {
      send(responseTo(message, 423, { toTag: "r", headers: [["min-expires", String(options.minExpires)]] }));
      return;
    }
    send(
      responseTo(message, 200, {
        toTag: "r",
        headers: [["contact", `${header(message, "contact")};expires=${expires}`]]
      })
    );
  });
  const registers = () =>
    received.filter((message): message is SipRequest => message.type === "request" && message.method === "REGISTER");
  return { socket, port: socket.address().port, registers, received, relayPort: () => relayPort };
}

async function startRegistering(port: number, env: Record<string, string> = {}) {
  const { settings, problems } = sipSettingsFromEnv({
    SIP_LISTEN: "udp:127.0.0.1:0",
    SIP_RTP_PORTS: "43000-43999",
    SIP_CODECS: "pcmu",
    SIP_TRUNK: `sip:127.0.0.1:${port}`,
    SIP_USERNAME: "relay-user",
    SIP_PASSWORD: "relay-password",
    SIP_REGISTER: "on",
    ...env
  });
  expect(problems).toEqual([]);
  const calls: CallInfo[] = [];
  const sip: SipCalls = await startSipCalls({
    settings: settings!,
    log: quiet,
    openSession(_client, call) {
      calls.push(call);
      return { handleMessage: async () => {}, close() {} };
    }
  });
  open.push(sip);
  return { sip, calls };
}

describe("registration over loopback", () => {
  it("answers the registrar's challenge, and unregisters on shutdown", async () => {
    const pbx = await registrar();
    const { sip } = await startRegistering(pbx.port);
    await until(() => sip.registration()?.state() === "registered");
    const [challenged, answered] = pbx.registers() as [SipRequest, SipRequest];
    expect(header(challenged, "authorization")).toBeUndefined();
    expect(header(answered, "authorization")).toMatch(/^Digest username="relay-user", realm="pbx"/);
    expect(header(answered, "contact")).toMatch(/^<sip:relay-user@127\.0\.0\.1:\d+;transport=udp>$/);

    await sip.close();
    expect(sip.registration()?.state()).toBe("stopped");
    const last = pbx.registers().at(-1)!;
    expect(header(last, "expires")).toBe("0");
    expect(header(last, "authorization")).toMatch(/^Digest /);
  });

  it("asks again for the registrar's minimum after 423 Interval Too Brief", async () => {
    const pbx = await registrar({ minExpires: 1200 });
    const { sip } = await startRegistering(pbx.port);
    await until(() => sip.registration()?.state() === "registered");
    expect(pbx.registers().map((request) => header(request, "expires"))).toEqual(["600", "600", "1200", "1200"]);
  });

  it("fails, and keeps trying, when the registrar refuses the password", async () => {
    const pbx = await registrar({ password: "another" });
    const { sip } = await startRegistering(pbx.port);
    await until(() => sip.registration()?.state() === "failed");
    // The first REGISTER and two answers to challenges.
    expect(pbx.registers()).toHaveLength(3);
  });

  it("takes a call the registrar sends to the registered Contact, with the number dialled from To", async () => {
    const pbx = await registrar();
    const { sip, calls } = await startRegistering(pbx.port);
    await until(() => sip.registration()?.state() === "registered");
    const contact = /<([^>]+)>/.exec(header(pbx.registers().at(-1)!, "contact")!)![1]!;
    const sdp = [
      "v=0",
      "o=pbx 1 1 IN IP4 127.0.0.1",
      "s=-",
      "c=IN IP4 127.0.0.1",
      "t=0 0",
      "m=audio 40000 RTP/AVP 0",
      "a=rtpmap:0 PCMU/8000",
      ""
    ].join("\r\n");
    const invite: SipRequest = {
      type: "request",
      method: "INVITE",
      uri: contact,
      headers: [
        ["via", `SIP/2.0/UDP 127.0.0.1:${pbx.port};branch=${newBranch()};rport`],
        ["max-forwards", "70"],
        ["from", "<sip:+14155550142@127.0.0.1>;tag=pbx"],
        ["to", "<sip:+14155550100@127.0.0.1>"],
        ["call-id", "from-the-pbx"],
        ["cseq", "1 INVITE"],
        ["contact", `<sip:pbx@127.0.0.1:${pbx.port}>`],
        ["content-type", "application/sdp"]
      ],
      body: Buffer.from(sdp)
    };
    // SIP_ALLOWED_SOURCES is unset: the call is taken because it comes from the trunk's address.
    pbx.socket.send(serialize(invite), pbx.relayPort(), "127.0.0.1");
    await until(() => calls.length === 1);
    expect(calls[0]).toMatchObject({ direction: "inbound", from: "+14155550142", to: "+14155550100" });
  });
});
