import { describe, expect, it } from "vitest";
import { header, responseTo, type SipRequest, type SipResponse } from "../server/telephony/sip/message";
import {
  ackFor,
  clientKey,
  ClientTransaction,
  serverKey,
  ServerTransaction
} from "../server/telephony/sip/transactions";
import { FakeTimers } from "./support/sip-fake-timers";

function request(method: string, branch = "z9hG4bKtest1"): SipRequest {
  return {
    type: "request",
    method,
    uri: "sip:bob@example.com",
    headers: [
      ["via", `SIP/2.0/UDP relay.example.com:5060;branch=${branch}`],
      ["max-forwards", "70"],
      ["from", "<sip:max@relay.example.com>;tag=ours"],
      ["to", "<sip:bob@example.com>"],
      ["call-id", "tx@relay.example.com"],
      ["cseq", `5 ${method}`]
    ],
    body: Buffer.alloc(0)
  };
}

function setup(method: string, reliable = false) {
  const timers = new FakeTimers();
  const sent: (SipRequest | SipResponse)[] = [];
  const heard: number[] = [];
  const events = { timeouts: 0, terminated: 0 };
  const channel = { reliable, send: (message: SipRequest | SipResponse) => sent.push(message) };
  const transaction = new ClientTransaction(
    request(method),
    channel,
    {
      response: (response) => heard.push(response.status),
      timeout: () => (events.timeouts += 1),
      terminated: () => (events.terminated += 1)
    },
    timers
  );
  transaction.start();
  return { timers, sent, heard, events, transaction };
}

const reply = (to: SipRequest, status: number) => responseTo(to, status, { toTag: "theirs" });
const sentAt = (timers: FakeTimers, sent: unknown[], until: number) => {
  const times: number[] = [];
  let seen = sent.length;
  while (timers.now < until) {
    timers.advance(100);
    if (sent.length > seen) {
      times.push(timers.now);
      seen = sent.length;
    }
  }
  return times;
};

describe("a request the relay sends", () => {
  it("resends a non-INVITE over UDP at doubling intervals capped at T2, then gives up at 64*T1", () => {
    const { timers, sent, events } = setup("OPTIONS");
    expect(sent).toHaveLength(1);
    const times = sentAt(timers, sent, 32_000);
    expect(times.slice(0, 6)).toEqual([500, 1500, 3500, 7500, 11500, 15500]);
    expect(events).toEqual({ timeouts: 1, terminated: 1 });
    expect(timers.count).toBe(0);
  });

  it("resends an INVITE at doubling intervals until anything is heard", () => {
    const { timers, sent, transaction, heard } = setup("INVITE");
    expect(sentAt(timers, sent, 4_000)).toEqual([500, 1500, 3500]);
    transaction.receive(reply(transaction.request, 180));
    expect(heard).toEqual([180]);
    const before = sent.length;
    timers.advance(20_000);
    expect(sent).toHaveLength(before);
    expect(transaction.state).toBe("proceeding");
  });

  it("sends nothing again over TCP, but still times out", () => {
    const { timers, sent, events } = setup("OPTIONS", true);
    timers.advance(31_999);
    expect(sent).toHaveLength(1);
    expect(events.timeouts).toBe(0);
    timers.advance(1);
    expect(events).toEqual({ timeouts: 1, terminated: 1 });
  });

  it("ACKs a refusal of its INVITE on the same branch with the response's To tag, once per retransmission", () => {
    const { timers, sent, heard, transaction, events } = setup("INVITE");
    const busy = reply(transaction.request, 486);
    transaction.receive(busy);
    expect(heard).toEqual([486]);
    const ack = sent.at(-1) as SipRequest;
    expect(ack.method).toBe("ACK");
    expect(header(ack, "via")).toBe(header(transaction.request, "via"));
    expect(header(ack, "to")).toContain("tag=theirs");
    expect(header(ack, "cseq")).toBe("5 ACK");
    expect(clientKey(ack)).toBe(clientKey(transaction.request));
    transaction.receive(busy);
    expect(sent.filter((message) => message.type === "request" && message.method === "ACK")).toHaveLength(2);
    expect(heard).toEqual([486]);
    // Timer D: 32 s over UDP, then the transaction is gone.
    timers.advance(31_999);
    expect(events.terminated).toBe(0);
    timers.advance(1);
    expect(events.terminated).toBe(1);
  });

  it("passes every 2xx to its INVITE up for the dialog to ACK, and ends after 64*T1 (RFC 6026)", () => {
    const { timers, sent, heard, transaction, events } = setup("INVITE");
    const ok = reply(transaction.request, 200);
    transaction.receive(ok);
    transaction.receive(ok);
    expect(heard).toEqual([200, 200]);
    // The transaction does not ACK a 2xx: the dialog does.
    expect(sent.filter((message) => message.type === "request" && message.method === "ACK")).toHaveLength(0);
    timers.advance(32_000);
    expect(events).toEqual({ timeouts: 0, terminated: 1 });
  });

  it("hears a non-INVITE's final response once, keeps retransmitting at T2 after a provisional, then lingers T4", () => {
    const { timers, sent, heard, transaction, events } = setup("BYE");
    timers.advance(600);
    transaction.receive(reply(transaction.request, 100));
    const before = sent.length;
    timers.advance(1000);
    expect(sent.length).toBe(before + 1);
    timers.advance(4000);
    expect(sent.length).toBe(before + 2);
    const ok = reply(transaction.request, 200);
    transaction.receive(ok);
    transaction.receive(ok);
    expect(heard).toEqual([100, 200]);
    timers.advance(5000);
    expect(events.terminated).toBe(1);
  });

  it("fails at once when the transport cannot send", () => {
    const { transaction, events, timers } = setup("OPTIONS");
    transaction.transportFailed();
    expect(events).toEqual({ timeouts: 1, terminated: 1 });
    expect(timers.count).toBe(0);
  });
});

function serverSetup(method: string, reliable = false) {
  const timers = new FakeTimers();
  const sent: SipResponse[] = [];
  const events = { acknowledged: 0, timeouts: 0, terminated: 0 };
  const incoming = request(method, "z9hG4bKtheirs");
  const transaction = new ServerTransaction(
    incoming,
    { reliable, send: (message) => sent.push(message as SipResponse) },
    {
      acknowledged: () => (events.acknowledged += 1),
      timeout: () => (events.timeouts += 1),
      terminated: () => (events.terminated += 1)
    },
    timers
  );
  return { timers, sent, events, transaction, incoming };
}

describe("a request the relay receives", () => {
  it("answers a retransmitted INVITE with the last response sent", () => {
    const { sent, transaction, incoming } = serverSetup("INVITE");
    transaction.respond(responseTo(incoming, 100));
    transaction.respond(responseTo(incoming, 180, { toTag: "t" }));
    transaction.receive(incoming);
    expect(sent.map((response) => response.status)).toEqual([100, 180, 180]);
  });

  it("resends a refusal until its ACK, then absorbs ACKs for T4", () => {
    const { timers, sent, events, transaction, incoming } = serverSetup("INVITE");
    transaction.respond(responseTo(incoming, 486, { toTag: "t" }));
    expect(sentAt(timers, sent, 4_000)).toEqual([500, 1500, 3500]);
    const ack: SipRequest = { ...request("ACK", "z9hG4bKtheirs") };
    expect(serverKey(ack)).toBe(serverKey(incoming));
    transaction.receive(ack);
    expect(events.acknowledged).toBe(1);
    const before = sent.length;
    timers.advance(4_000);
    expect(sent.length).toBe(before);
    timers.advance(1_000);
    expect(events.terminated).toBe(1);
  });

  it("gives up on a refusal never acknowledged, after 64*T1", () => {
    const { timers, events, transaction, incoming } = serverSetup("INVITE");
    transaction.respond(responseTo(incoming, 603, { toTag: "t" }));
    timers.advance(32_000);
    expect(events).toEqual({ acknowledged: 0, timeouts: 1, terminated: 1 });
  });

  it("leaves a 2xx's resending to the dialog, and absorbs INVITE retransmissions for 64*T1", () => {
    const { timers, sent, events, transaction, incoming } = serverSetup("INVITE");
    transaction.respond(responseTo(incoming, 200, { toTag: "t" }));
    expect(transaction.answered).toBe(true);
    timers.advance(10_000);
    expect(sent).toHaveLength(1);
    // A later response is not sent: the transaction has its final answer.
    transaction.respond(responseTo(incoming, 500));
    expect(sent).toHaveLength(1);
    timers.advance(22_000);
    expect(events.terminated).toBe(1);
  });

  it("answers a retransmitted non-INVITE request with its final response, and ends at once over TCP", () => {
    const udp = serverSetup("OPTIONS");
    udp.transaction.respond(responseTo(udp.incoming, 200, { toTag: "t" }));
    udp.transaction.receive(udp.incoming);
    expect(udp.sent.map((response) => response.status)).toEqual([200, 200]);
    udp.timers.advance(32_000);
    expect(udp.events.terminated).toBe(1);

    const tcp = serverSetup("OPTIONS", true);
    tcp.transaction.respond(responseTo(tcp.incoming, 200, { toTag: "t" }));
    expect(tcp.events.terminated).toBe(1);
  });

  it("builds the ACK for a refusal with the INVITE's routes and the response's To", () => {
    const invite = request("INVITE");
    invite.headers.splice(2, 0, ["route", "<sip:proxy.example.com;lr>"]);
    const ack = ackFor(invite, responseTo(invite, 404, { toTag: "nf" }));
    expect(ack.uri).toBe(invite.uri);
    expect(ack.headers.map(([name]) => name)).toEqual([
      "via",
      "route",
      "max-forwards",
      "from",
      "to",
      "call-id",
      "cseq"
    ]);
    expect(header(ack, "to")).toBe("<sip:bob@example.com>;tag=nf");
  });
});
