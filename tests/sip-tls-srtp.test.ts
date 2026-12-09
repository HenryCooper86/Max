import dgram from "node:dgram";
import net from "node:net";
import tls from "node:tls";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  header,
  responseTo,
  serialize,
  StreamFramer,
  type SipMessage,
  type SipRequest
} from "../server/telephony/sip/message";
import { buildRtp, parseRtp } from "../server/telephony/sip/rtp";
import { newKeyMaterial, SrtpReceiver, SrtpSender } from "../server/telephony/sip/srtp";
import { createTransport } from "../server/telephony/sip/transport";
import {
  closeLater,
  closeOpened,
  cryptoOf,
  phone,
  relayRtpPort,
  startRelay,
  testCertificates,
  until,
  type Logged
} from "./support/sip-phone";

// Calls over TLS with encrypted audio (SDES keys, RFC 4568, and SRTP), against a phone and a trunk on loopback.

let certificates: ReturnType<typeof testCertificates>;
beforeAll(() => {
  certificates = testCertificates();
});
afterAll(() => certificates.dispose());
afterEach(closeOpened);

const SUITE = "AES_CM_128_HMAC_SHA1_80";

const tlsEnv = (extra: Record<string, string> = {}) => ({
  SIP_LISTEN: "udp:127.0.0.1:0,tls:127.0.0.1:0",
  SIP_TLS_CERT: certificates.loopback.certPath,
  SIP_TLS_KEY: certificates.loopback.keyPath,
  ...extra
});

const fieldsOf = (logged: Logged, message: string) => logged.find((line) => line.message === message)?.fields;

/** A keypad event packet's payload (RFC 4733). */
const event = (digit: number, end: boolean) => Buffer.from([digit, end ? 0x8a : 0x0a, 0x03, 0x20]);

describe("SIP over TLS with encrypted audio", () => {
  it("closes a stranger's connection before the handshake, so it never sees the certificate", async () => {
    const { tlsPort } = await startRelay(tlsEnv({ SIP_ALLOWED_SOURCES: "203.0.113.7" }));
    const socket = tls.connect({ host: "127.0.0.1", port: tlsPort, ca: certificates.loopback.cert });
    closeLater({ close: () => socket.destroy() });
    const outcome = await new Promise<string>((resolve) => {
      socket.once("secureConnect", () => resolve("handshake"));
      socket.once("error", () => resolve("refused"));
      socket.once("close", () => resolve("refused"));
    });
    expect(outcome).toBe("refused");
    expect(socket.getPeerCertificate()).toBeFalsy();
  });

  it("answers a call over TLS with SRTP: audio and digits both ways, and nothing from without the key", async () => {
    const { sessions, tlsPort, logged } = await startRelay(tlsEnv());
    const alice = await phone(tlsPort, { tls: { ca: certificates.loopback.cert }, srtp: SUITE });
    const ok = await alice.call();
    expect(ok.status).toBe(200);
    expect(header(ok, "contact")).toContain(";transport=tls>");
    const answer = ok.body.toString();
    expect(answer).toMatch(/^m=audio \d+ RTP\/SAVP 0 101$/m);
    const relayKey = cryptoOf(answer)!;
    expect(relayKey).toMatchObject({ tag: 1, suite: SUITE });
    expect(relayKey.material.equals(alice.material)).toBe(false);
    expect(fieldsOf(logged, "SIP call answered")).toMatchObject({ transport: "tls", encrypted: true });
    const session = sessions[0]!;

    // A plain packet from the phone's own port: not authenticated, so it is dropped and latches nothing.
    alice.sendRaw(
      buildRtp({ payloadType: 0, marker: false, sequence: 1, timestamp: 0, ssrc: 9, payload: Buffer.alloc(160) }),
      relayRtpPort(ok)
    );
    for (let i = 0; i < 5; i += 1) alice.sendRtp(0, Buffer.alloc(160, 0xff), relayRtpPort(ok));
    await until(() => session.audioFrames >= 5);

    alice.sendRtp(101, event(1, false), relayRtpPort(ok), 5000);
    alice.sendRtp(101, event(1, true), relayRtpPort(ok), 5000);
    await until(() => session.events.some((item) => item.type === "text.input"));
    expect(session.events.find((item) => item.type === "text.input")).toEqual({
      type: "text.input",
      text: "(keypad) 1"
    });

    // The assistant speaks: the phone opens every packet with the relay's key.
    session.client.send(Buffer.alloc(4800));
    await until(() => alice.rtp.length >= 5);
    expect(alice.rtp[0]!.length).toBe(12 + 160 + 10);
    const heard = alice.heard(ok);
    expect(heard.every((packet) => packet?.payloadType === 0 && packet.payload.length === 160)).toBe(true);
    // Without the key the payload is not the μ-law silence that was sent.
    expect(parseRtp(alice.rtp[0]!)!.payload.subarray(0, 160).equals(heard[0]!.payload)).toBe(false);

    alice.send(alice.inDialog("BYE", ok));
    await until(() => session.closed.length === 1);
    expect(fieldsOf(logged, "SIP call ended")).toMatchObject({ packetsDropped: 1, digits: 1 });
  });

  it("keeps a call encrypted through re-INVITEs, and takes the phone's new key", async () => {
    const { sessions, tlsPort, logged } = await startRelay(tlsEnv());
    const alice = await phone(tlsPort, { tls: { ca: certificates.loopback.cert }, srtp: SUITE });
    const ok = await alice.call();
    const session = sessions[0]!;
    const reinvite = async (body: string) => {
      const request = alice.invite();
      const sent: SipRequest = {
        ...request,
        headers: request.headers.map(([name, value]) => (name === "to" ? [name, header(ok, "to")!] : [name, value])),
        body: Buffer.from(body)
      };
      return alice.call(sent);
    };

    // Plain audio is refused mid-call.
    const plain = await reinvite(
      alice
        .offer()
        .replace("RTP/SAVP", "RTP/AVP")
        .replace(/^a=crypto.*\r\n/m, "")
    );
    expect(plain.status).toBe(488);

    // The same offer again: the relay keeps its key.
    const same = await reinvite(alice.offer());
    expect(same.status).toBe(200);
    expect(cryptoOf(same.body.toString())!.material).toEqual(cryptoOf(ok.body.toString())!.material);

    // A new key from the phone: packets under it are heard, and under the old one not.
    const fresh = newKeyMaterial();
    const renewed = await reinvite(alice.offer().replace(alice.material.toString("base64"), fresh.toString("base64")));
    expect(renewed.status).toBe(200);
    const sender = new SrtpSender(SUITE, fresh);
    const before = session.audioFrames;
    for (let i = 0; i < 3; i += 1) alice.sendRtp(0, Buffer.alloc(160, 0xff), relayRtpPort(ok));
    for (let i = 0; i < 3; i += 1) {
      const packet = buildRtp({
        payloadType: 0,
        marker: false,
        sequence: 2000 + i,
        timestamp: 2000 * 160 + i * 160,
        ssrc: 0x1234,
        payload: Buffer.alloc(160, 0xff)
      });
      alice.sendRaw(sender.protect(packet), relayRtpPort(ok));
    }
    await until(() => session.audioFrames >= before + 3);
    alice.send(alice.inDialog("BYE", ok));
    await until(() => session.closed.length === 1);
    // The three packets under the old key failed authentication.
    expect(fieldsOf(logged, "SIP call ended")).toMatchObject({ packetsIn: 3, packetsDropped: 3 });
  });

  it("refuses a re-INVITE that would carry an encrypted call's keys over UDP", async () => {
    const { tlsPort, port } = await startRelay(tlsEnv());
    const alice = await phone(tlsPort, { tls: { ca: certificates.loopback.cert }, srtp: SUITE });
    const ok = await alice.call();
    // The same dialog, sent from a UDP socket: the answer would hold the relay's key in the clear.
    const overUdp = await phone(port);
    overUdp.send(alice.inDialog("INVITE", ok, { headers: [["content-type", "application/sdp"]], body: alice.offer() }));
    await until(() => overUdp.responses("INVITE").some((response) => response.status >= 200));
    const refused = overUdp.responses("INVITE").find((response) => response.status >= 200)!;
    expect(refused.status).toBe(488);
    expect(refused.body.toString()).not.toContain("a=crypto");
    // Without an offer too, since the answer to that is the relay's SDP.
    overUdp.send(alice.inDialog("INVITE", ok));
    await until(() => overUdp.responses("INVITE").filter((response) => response.status >= 200).length === 2);
    expect(overUdp.responses("INVITE").at(-1)!.status).toBe(488);
  });

  it("follows the phone's new key in its answer to the relay's refresh", async () => {
    const { sessions, tlsPort, logged } = await startRelay(tlsEnv(), { minSessionExpires: 1 });
    const alice = await phone(tlsPort, { tls: { ca: certificates.loopback.cert }, srtp: SUITE });
    const fresh = newKeyMaterial();
    alice.answer = (request) =>
      responseTo(request, 200, {
        toTag: "unused",
        headers: [["content-type", "application/sdp"]],
        body: Buffer.from(alice.offer("0 101").replace(alice.material.toString("base64"), fresh.toString("base64")))
      });
    // No Supported: timer, so the relay refreshes, with a re-INVITE since the phone does not list UPDATE.
    const ok = await alice.call(alice.invite([["session-expires", "2"]]));
    await until(() => alice.requests("INVITE").length === 1, 3000);
    const reinvite = alice.requests("INVITE")[0]!;
    // The relay's re-offer keeps its own key.
    expect(cryptoOf(reinvite.body.toString())!.material).toEqual(cryptoOf(ok.body.toString())!.material);
    await until(() => alice.requests("ACK").length === 1);

    const session = sessions[0]!;
    for (let i = 0; i < 2; i += 1) alice.sendRtp(0, Buffer.alloc(160, 0xff), relayRtpPort(ok));
    const sender = new SrtpSender(SUITE, fresh);
    for (let i = 0; i < 3; i += 1) {
      const packet = buildRtp({
        payloadType: 0,
        marker: false,
        sequence: 3000 + i,
        timestamp: i * 160,
        ssrc: 0x1234,
        payload: Buffer.alloc(160, 0xff)
      });
      alice.sendRaw(sender.protect(packet), relayRtpPort(ok));
    }
    await until(() => session.audioFrames >= 3);
    alice.send(alice.inDialog("BYE", ok));
    await until(() => session.closed.length === 1);
    expect(fieldsOf(logged, "SIP call ended")).toMatchObject({ packetsIn: 3, packetsDropped: 2 });
  });

  it("refuses encrypted audio over UDP, plain audio when SRTP is required, and encrypted audio when it is off", async () => {
    const relay = await startRelay(tlsEnv());
    const overUdp = await phone(relay.port, { srtp: SUITE });
    const refused = await overUdp.call();
    expect(refused.status).toBe(488);
    expect(header(refused, "warning")).toContain("not allowed on this call");
    expect(fieldsOf(relay.logged, "SIP: refused a call's audio")).toMatchObject({
      transport: "udp",
      hint: "encrypted audio needs SIP over TLS (a tls: address in SIP_LISTEN)"
    });
    // Plain audio over TLS is fine while SRTP is optional.
    const plain = await phone(relay.tlsPort, { tls: { ca: certificates.loopback.cert } });
    expect((await plain.call()).status).toBe(200);

    const strict = await startRelay(tlsEnv({ SIP_SRTP: "required" }));
    const plainCaller = await phone(strict.tlsPort, { tls: { ca: certificates.loopback.cert } });
    expect((await plainCaller.call()).status).toBe(488);

    const off = await startRelay(tlsEnv({ SIP_SRTP: "off" }));
    const secureCaller = await phone(off.tlsPort, { tls: { ca: certificates.loopback.cert }, srtp: SUITE });
    expect((await secureCaller.call()).status).toBe(488);
  });
});

/** A trunk on TLS with the given certificate: it answers the relay's requests as a test tells it to. */
async function tlsTrunk(certificate = certificates.loopback) {
  const received: SipMessage[] = [];
  let connection: tls.TLSSocket | undefined;
  let onRequest: (request: SipRequest) => void = () => {};
  const server = tls.createServer({ cert: certificate.cert, key: certificate.key }, (socket) => {
    connection = socket;
    const framer = new StreamFramer();
    socket.on("data", (chunk: Buffer) => {
      for (const message of framer.push(chunk).messages) {
        received.push(message);
        if (message.type === "request") {
          if (message.method === "BYE") send(responseTo(message, 200));
          else onRequest(message);
        }
      }
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const rtpSocket = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => rtpSocket.bind(0, "127.0.0.1", resolve));
  const rtp: Buffer[] = [];
  rtpSocket.on("message", (data) => rtp.push(data));
  closeLater({
    close: () =>
      new Promise<void>((resolve) => {
        connection?.destroy();
        rtpSocket.close();
        server.close(() => resolve());
      })
  });
  const send = (message: SipMessage) => connection?.write(serialize(message));
  const port = (server.address() as { port: number }).port;
  const answerSdp = (protocol: string, crypto?: string) =>
    [
      "v=0",
      "o=trunk 1 1 IN IP4 127.0.0.1",
      "s=-",
      "c=IN IP4 127.0.0.1",
      "t=0 0",
      `m=audio ${rtpSocket.address().port} ${protocol} 0 101`,
      "a=rtpmap:0 PCMU/8000",
      "a=rtpmap:101 telephone-event/8000",
      "a=sendrecv",
      ...(crypto ? [crypto] : []),
      ""
    ].join("\r\n");
  const ok = (request: SipRequest, body: string) =>
    send(
      responseTo(request, 200, {
        toTag: "far",
        headers: [
          ["contact", `<sip:far@127.0.0.1:${port};transport=tls>`],
          ["content-type", "application/sdp"]
        ],
        body: Buffer.from(body)
      })
    );
  return {
    port,
    rtp,
    received,
    send,
    ok,
    answerSdp,
    invites: () =>
      received.filter((message): message is SipRequest => message.type === "request" && message.method === "INVITE"),
    set onRequest(handler: (request: SipRequest) => void) {
      onRequest = handler;
    }
  };
}

const trunkEnv = (port: number, extra: Record<string, string> = {}) =>
  tlsEnv({ SIP_TRUNK: `sip:127.0.0.1:${port};transport=tls`, SIP_TLS_CA: certificates.loopback.certPath, ...extra });

describe("placing calls through a TLS trunk", () => {
  it("checks the trunk's certificate, offers encrypted audio, and encrypts what it sends", async () => {
    const trunk = await tlsTrunk();
    const trunkKey = newKeyMaterial();
    trunk.onRequest = (request) => {
      if (request.method === "INVITE")
        trunk.ok(request, trunk.answerSdp("RTP/SAVP", `a=crypto:1 ${SUITE} inline:${trunkKey.toString("base64")}`));
    };
    const { sip, sessions, logged } = await startRelay(trunkEnv(trunk.port));
    expect(await sip.placeCall({ to: "+14155550100" }, "")).toMatchObject({ ok: true });
    await until(() => sessions.length === 1);

    const invite = trunk.invites()[0]!;
    expect(invite.uri).toBe(`sip:+14155550100@127.0.0.1:${trunk.port};transport=tls`);
    expect(header(invite, "via")).toMatch(/^SIP\/2\.0\/TLS /);
    const offer = invite.body.toString();
    expect(offer).toMatch(/^m=audio \d+ RTP\/SAVP /m);
    expect(offer.match(/^a=crypto:/gm)).toHaveLength(2);
    expect(fieldsOf(logged, "SIP call answered")).toMatchObject({ transport: "tls", encrypted: true });

    // The relay speaks with the key it offered under tag 1, which the trunk took.
    sessions[0]!.client.send(Buffer.alloc(4800));
    await until(() => trunk.rtp.length >= 5);
    const receiver = new SrtpReceiver(SUITE, cryptoOf(offer)!.material);
    expect(trunk.rtp.every((packet) => receiver.unprotect(packet)?.length === 12 + 160)).toBe(true);
  });

  it("calls again with plain audio when the trunk refuses encryption, unless SRTP is required", async () => {
    const trunk = await tlsTrunk();
    trunk.onRequest = (request) => {
      if (request.method !== "INVITE") return;
      if (request.body.toString().includes("RTP/SAVP")) trunk.send(responseTo(request, 488, { toTag: "no" }));
      else trunk.ok(request, trunk.answerSdp("RTP/AVP"));
    };
    const { sip, sessions, logged } = await startRelay(trunkEnv(trunk.port));
    expect(await sip.placeCall({ to: "+14155550100" }, "")).toMatchObject({ ok: true });
    await until(() => sessions.length === 1);
    expect(trunk.invites().map((invite) => /RTP\/S?AVP/.exec(invite.body.toString())![0])).toEqual([
      "RTP/SAVP",
      "RTP/AVP"
    ]);
    expect(fieldsOf(logged, "SIP call answered")).toMatchObject({ encrypted: false });

    const strictTrunk = await tlsTrunk();
    strictTrunk.onRequest = (request) => {
      if (request.method === "INVITE") strictTrunk.send(responseTo(request, 488, { toTag: "no" }));
    };
    const strict = await startRelay(trunkEnv(strictTrunk.port, { SIP_SRTP: "required" }));
    expect(await strict.sip.placeCall({ to: "+14155550100" }, "")).toMatchObject({
      ok: false,
      status: 502,
      carrierStatus: 488
    });
    expect(strictTrunk.invites()).toHaveLength(1);
  });

  it("places no call through a plain trunk when SRTP is required", async () => {
    const { sip } = await startRelay(
      tlsEnv({ SIP_TRUNK: "sip:127.0.0.1:5999", SIP_SRTP: "required" }),
      {},
      {
        problems: [
          "SIP_SRTP=required needs a TLS trunk (sips: or ;transport=tls): calls are not placed until it has one"
        ]
      }
    );
    expect(sip.placeProblem()).toBe(
      "SIP_SRTP=required needs a TLS trunk (sips: or ;transport=tls), so no call is placed."
    );
    expect(await sip.placeCall({ to: "+14155550100" }, "")).toMatchObject({ ok: false });
  });

  it("does not call a trunk whose certificate is for another name or not trusted", async () => {
    // Both certificates are trusted: only the name turns the impostor away.
    const impostor = await tlsTrunk(certificates.other);
    const bothTrusted = `${certificates.loopback.cert.toString()}${certificates.other.cert.toString()}`;
    const wrongName = await startRelay(trunkEnv(impostor.port, { SIP_TLS_CA: bothTrusted }));
    expect(await wrongName.sip.placeCall({ to: "+14155550100" }, "")).toMatchObject({
      ok: false,
      status: 502,
      error: "The SIP trunk could not be reached."
    });
    expect(impostor.invites()).toHaveLength(0);

    const trunk = await tlsTrunk();
    const untrusted = await startRelay(trunkEnv(trunk.port, { SIP_TLS_CA: "" }));
    expect(await untrusted.sip.placeCall({ to: "+14155550100" }, "")).toMatchObject({ ok: false, status: 502 });
    expect(trunk.invites()).toHaveLength(0);
  });
});

describe("the TLS listener", () => {
  it("counts connections still in their handshake against the per-address limit", async () => {
    const transport = await createTransport({
      listen: [{ transport: "tls", host: "127.0.0.1", port: 0 }],
      onMessage: () => {},
      log: { debug() {}, info() {}, warn() {}, error() {} },
      limits: { maxConnectionsPerAddress: 2 },
      tls: { cert: certificates.loopback.cert, key: certificates.loopback.key, serverName: () => undefined }
    });
    closeLater(transport);
    const port = transport.bound()[0]!.port;
    // Two connections that never start their handshake hold both places.
    const idle = await Promise.all(
      [0, 1].map(
        () =>
          new Promise<net.Socket>((resolve) => {
            const socket = net.connect(port, "127.0.0.1", () => resolve(socket));
          })
      )
    );
    for (const socket of idle) closeLater({ close: () => socket.destroy() });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const third = tls.connect({ host: "127.0.0.1", port, ca: certificates.loopback.cert });
    closeLater({ close: () => third.destroy() });
    const outcome = await new Promise<string>((resolve) => {
      third.once("secureConnect", () => resolve("handshake"));
      third.once("error", () => resolve("refused"));
      third.once("close", () => resolve("refused"));
    });
    expect(outcome).toBe("refused");
  });
});
