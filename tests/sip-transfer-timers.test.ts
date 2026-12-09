import { afterEach, describe, expect, it } from "vitest";
import { header, responseTo, type SipRequest } from "../server/telephony/sip/message";
import { parseRtp } from "../server/telephony/sip/rtp";
import { parseSdp } from "../server/telephony/sip/sdp";
import { expireAfterMs, readMinSe, readSessionExpires, refreshAfterMs } from "../server/telephony/sip/session-timer";
import { closeOpened, phone, relayRtpPort, startRelay, status, until, type Session } from "./support/sip-phone";

afterEach(closeOpened);

const TRANSFERS = { TELEPHONY_TRANSFER_NUMBERS: "desk=+14155550123,sales=sip:sales@pbx.example.com" };

/** Has the assistant use transfer_call, announce it, and stop speaking, as a real session does. */
async function transfer(session: Session, destination: string) {
  const tool = session.tools.find((candidate) => candidate.name === "transfer_call");
  expect(tool).toBeDefined();
  await tool!.handler({ destination }, {} as never);
  status(session, "speaking");
  status(session, "listening");
}

const apologised = (session: Session) =>
  session.events.some(
    (event) => event.type === "text.input" && String(event.text).includes("The transfer did not go through")
  );

describe("transfers over SIP", () => {
  it("sends REFER, takes the NOTIFYs, and hangs up once the transfer has worked", async () => {
    const { sip, sessions, port } = await startRelay(TRANSFERS);
    const alice = await phone(port);
    let refer: SipRequest | undefined;
    const ok = await alice.call();
    alice.answer = (request) => {
      if (request.method !== "REFER") return responseTo(request, 200);
      refer = request;
      setTimeout(() => {
        for (const [frag, state] of [
          ["SIP/2.0 100 Trying", "active;expires=60"],
          ["SIP/2.0 200 OK", "terminated;reason=noresource"]
        ] as const) {
          alice.send(
            alice.inDialog("NOTIFY", ok, {
              headers: [
                ["event", "refer"],
                ["subscription-state", state],
                ["content-type", "message/sipfrag;version=2.0"]
              ],
              body: `${frag}\r\n`
            })
          );
        }
      }, 10);
      return responseTo(request, 202);
    };
    const session = sessions[0]!;
    await transfer(session, "desk");
    await until(() => refer !== undefined);
    expect(refer!.uri).toBe(`sip:alice@127.0.0.1:${alice.sipPort}`);
    // No trunk: the number goes to where the call came from.
    expect(header(refer!, "refer-to")).toBe(`<sip:+14155550123@127.0.0.1:${alice.sipPort}>`);
    expect(header(refer!, "referred-by")).toBe("<sip:+14155550100@127.0.0.1>");
    await until(() => alice.responses("NOTIFY").length === 2);
    expect(alice.responses("NOTIFY").map((response) => response.status)).toEqual([200, 200]);
    // The relay hangs up a few seconds later, once the far end has had time to do it itself.
    await until(() => alice.requests("BYE").length === 1, 5000);
    await until(() => session.closed.length === 1);
    expect(session.closed).toEqual(["transfer"]);
    expect(sip.activeCalls()).toBe(0);
  });

  it("brings the assistant back when the NOTIFY says the transfer failed", async () => {
    const { sip, sessions, port } = await startRelay(TRANSFERS);
    const alice = await phone(port);
    const ok = await alice.call();
    alice.answer = (request) => {
      if (request.method !== "REFER") return responseTo(request, 200);
      setTimeout(() => {
        alice.send(
          alice.inDialog("NOTIFY", ok, {
            headers: [
              ["event", "refer"],
              ["subscription-state", "terminated"],
              ["content-type", "message/sipfrag"]
            ],
            body: "SIP/2.0 486 Busy Here\r\n"
          })
        );
      }, 10);
      return responseTo(request, 202);
    };
    const session = sessions[0]!;
    await transfer(session, "desk");
    await until(() => apologised(session));
    expect(alice.requests("BYE")).toHaveLength(0);
    expect(sip.activeCalls()).toBe(1);
  });

  it("brings the assistant back when the far end refuses the REFER, and sends a sip: destination as it is", async () => {
    const { sessions, port } = await startRelay(TRANSFERS);
    const alice = await phone(port);
    await alice.call();
    alice.answer = (request) => responseTo(request, request.method === "REFER" ? 603 : 200);
    const session = sessions[0]!;
    await transfer(session, "sales");
    await until(() => apologised(session));
    expect(header(alice.requests("REFER")[0]!, "refer-to")).toBe("<sip:sales@pbx.example.com>");
  });

  it("counts a BYE after the REFER was accepted as the transfer", async () => {
    const { sessions, port } = await startRelay(TRANSFERS);
    const alice = await phone(port);
    const ok = await alice.call();
    alice.answer = (request) => {
      if (request.method !== "REFER") return responseTo(request, 200);
      setTimeout(() => alice.send(alice.inDialog("BYE", ok)), 10);
      return responseTo(request, 202);
    };
    const session = sessions[0]!;
    await transfer(session, "desk");
    await until(() => session.closed.length === 1);
    expect(session.closed).toEqual(["transfer"]);
    expect(alice.requests("BYE")).toHaveLength(0);
  });

  it("offers no transfer tool without TELEPHONY_TRANSFER_NUMBERS, and refuses NOTIFYs it did not ask for", async () => {
    const { sessions, port } = await startRelay();
    const alice = await phone(port);
    const ok = await alice.call();
    expect(sessions[0]!.tools).toEqual([]);
    alice.send(alice.inDialog("NOTIFY", ok, { headers: [["event", "refer"]], body: "SIP/2.0 200 OK\r\n" }));
    alice.send(alice.inDialog("NOTIFY", ok, { headers: [["event", "presence"]] }));
    await until(() => alice.responses("NOTIFY").length === 2);
    expect(alice.responses("NOTIFY").map((response) => response.status)).toEqual([481, 489]);
  });
});

describe("session timers", () => {
  it("reads Session-Expires and Min-SE, and times refreshes and expiry as RFC 4028 says", () => {
    const request = (headers: [string, string][]): SipRequest => ({
      type: "request",
      method: "INVITE",
      uri: "sip:x@y",
      headers,
      body: Buffer.alloc(0)
    });
    expect(readSessionExpires(request([["session-expires", "1800;refresher=UAS"]]))).toEqual({
      seconds: 1800,
      refresher: "uas"
    });
    expect(readSessionExpires(request([["session-expires", " 90 "]]))).toEqual({ seconds: 90 });
    expect(readSessionExpires(request([["session-expires", "soon"]]))).toBeUndefined();
    expect(readSessionExpires(request([]))).toBeUndefined();
    expect(readMinSe(request([["min-se", "120;x=y"]]))).toBe(120);
    expect(refreshAfterMs(1800)).toBe(900_000);
    expect(expireAfterMs(1800)).toBe(1_768_000);
    expect(expireAfterMs(90)).toBe(60_000);
  });

  it("refreshes with UPDATE when the caller hands it the refreshing", async () => {
    const { port } = await startRelay({}, { minSessionExpires: 1 });
    const alice = await phone(port);
    alice.answer = (request) =>
      responseTo(request, 200, { headers: [["session-expires", `${header(request, "session-expires")}`]] });
    const ok = await alice.call(
      alice.invite([
        ["session-expires", "2;refresher=uas"],
        ["supported", "timer"],
        ["allow", "INVITE, ACK, BYE, UPDATE"]
      ])
    );
    expect(header(ok, "session-expires")).toBe("2;refresher=uas");
    expect(header(ok, "require")).toBe("timer");
    await until(() => alice.requests("UPDATE").length === 2, 4000);
    const update = alice.requests("UPDATE")[0]!;
    expect(header(update, "session-expires")).toBe("2;refresher=uac");
    expect(update.body.length).toBe(0);
    expect(alice.requests("BYE")).toHaveLength(0);
  });

  it("refreshes with a re-INVITE, and acknowledges it, when the caller does not take UPDATE", async () => {
    const { port } = await startRelay({}, { minSessionExpires: 1 });
    const alice = await phone(port);
    alice.answer = (request) =>
      responseTo(request, 200, {
        toTag: "unused",
        headers: [
          ["content-type", "application/sdp"],
          ["contact", `<sip:alice@127.0.0.1:${alice.sipPort}>`]
        ],
        body: Buffer.from(alice.offer("0 101"))
      });
    // No Supported: timer, so the caller cannot refresh and the relay does.
    const ok = await alice.call(alice.invite([["session-expires", "2"]]));
    expect(header(ok, "session-expires")).toBe("2;refresher=uas");
    expect(header(ok, "require")).toBeUndefined();
    await until(() => alice.requests("INVITE").length === 1, 3000);
    const reinvite = alice.requests("INVITE")[0]!;
    expect(header(reinvite, "content-type")).toBe("application/sdp");
    expect(parseSdp(reinvite.body.toString())!.media[0]!.port).toBe(relayRtpPort(ok));
    await until(() => alice.requests("ACK").length === 1);
    expect(header(alice.requests("ACK")[0]!, "cseq")).toBe(`${header(reinvite, "cseq")!.split(" ")[0]} ACK`);
  });

  it("hangs up a call whose caller stops refreshing, and keeps one it refreshes", async () => {
    const { sessions, port } = await startRelay({}, { minSessionExpires: 1 });
    const alice = await phone(port);
    const ok = await alice.call(
      alice.invite([
        ["session-expires", "3;refresher=uac"],
        ["supported", "timer"]
      ])
    );
    expect(header(ok, "session-expires")).toBe("3;refresher=uac");
    // A refresh after one second moves the expiry: three seconds less one from then.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    alice.send(
      alice.inDialog("UPDATE", ok, {
        headers: [
          ["session-expires", "3;refresher=uac"],
          ["supported", "timer"]
        ]
      })
    );
    await until(() => alice.responses("UPDATE").length === 1);
    expect(alice.responses("UPDATE")[0]!.status).toBe(200);
    expect(header(alice.responses("UPDATE")[0]!, "session-expires")).toBe("3;refresher=uac");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(alice.requests("BYE")).toHaveLength(0);
    // Then nothing more: the session runs out two seconds after the refresh.
    await until(() => alice.requests("BYE").length === 1, 3000);
    await until(() => sessions[0]!.closed.length === 1);
    expect(sessions[0]!.closed).toEqual(["network"]);
  });

  it("refuses an interval below its minimum with 422, and takes Require: timer", async () => {
    const { port } = await startRelay({}, { minSessionExpires: 5 });
    const alice = await phone(port);
    const refused = await alice.call(alice.invite([["session-expires", "2"]]));
    expect(refused.status).toBe(422);
    expect(header(refused, "min-se")).toBe("5");
    const ok = await alice.call(
      alice.invite([
        ["session-expires", "5"],
        ["supported", "timer"],
        ["require", "timer"]
      ])
    );
    expect(ok.status).toBe(200);
    expect(header(ok, "session-expires")).toBe("5;refresher=uac");
  });

  it("runs no timer when the caller asks for none", async () => {
    const { port } = await startRelay({}, { minSessionExpires: 1 });
    const alice = await phone(port);
    const ok = await alice.call();
    expect(header(ok, "session-expires")).toBeUndefined();
  });
});

describe("changing codec mid-call", () => {
  it("switches to another codec the relay takes when a re-INVITE offers only that", async () => {
    const { sessions, port } = await startRelay();
    const alice = await phone(port);
    const ok = await alice.call();
    expect(parseSdp(ok.body.toString())!.media[0]!.formats).toEqual(["0", "101"]);
    const reinvite = alice.inDialog("INVITE", ok, {
      headers: [["content-type", "application/sdp"]],
      body: alice.offer("8 101").replace("o=phone 1 1", "o=phone 1 2")
    });
    alice.send(reinvite);
    await until(() => alice.responses("INVITE").filter((response) => response.status === 200).length === 2);
    const answer = alice.responses("INVITE").at(-1)!;
    alice.send(alice.inDialog("ACK", answer));
    expect(parseSdp(answer.body.toString())!.media[0]!.formats).toEqual(["8", "101"]);
    const before = alice.rtp.length;
    sessions[0]!.client.send(Buffer.alloc(4800));
    await until(() => alice.rtp.length >= before + 5);
    expect(parseRtp(alice.rtp.at(-1)!)!.payloadType).toBe(8);
  });
});
