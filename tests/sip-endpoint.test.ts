import { describe, expect, it } from "vitest";
import { createEndpoint, type EndpointHandlers, type Incoming } from "../server/telephony/sip/endpoint";
import {
  header,
  parseVia,
  responseTo,
  type SipMessage,
  type SipRequest,
  type SipResponse
} from "../server/telephony/sip/message";
import type { Peer } from "../server/telephony/sip/transport";
import { FakeTimers } from "./support/sip-fake-timers";

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const pbx: Peer = { transport: "udp", address: "192.0.2.4", port: 40000 };

async function setup(handlers: Partial<EndpointHandlers> = {}) {
  const timers = new FakeTimers();
  const sent: { message: SipMessage; peer: Peer }[] = [];
  let deliver: (message: SipMessage, peer: Peer) => void = () => {};
  const incoming: Incoming[] = [];
  const endpoint = await createEndpoint({
    transport: async (onMessage) => {
      deliver = onMessage;
      return {
        send: async (message, peer) => {
          sent.push({ message, peer });
        },
        bound: () => [],
        close: async () => {}
      };
    },
    sentBy: { udp: "relay.example.com:5060", tcp: "relay.example.com:5060" },
    handlers: { request: (request) => incoming.push(request), ...handlers },
    log: quiet,
    timers
  });
  await Promise.resolve();
  const responses = () =>
    sent.filter((entry): entry is { message: SipResponse; peer: Peer } => entry.message.type === "response");
  return {
    timers,
    sent,
    responses,
    incoming,
    endpoint,
    deliver: (message: SipMessage, peer = pbx) => deliver(message, peer)
  };
}

function invite(method = "INVITE", branch = "z9hG4bKpbx1", via = "SIP/2.0/UDP 10.0.0.4:5060"): SipRequest {
  return {
    type: "request",
    method,
    uri: "sip:max@relay.example.com",
    headers: [
      ["via", `${via};branch=${branch};rport`],
      ["max-forwards", "70"],
      ["from", "<sip:alice@example.com>;tag=caller"],
      ["to", "<sip:max@relay.example.com>"],
      ["call-id", "ep@example.com"],
      ["cseq", `1 ${method}`],
      ["contact", "<sip:alice@10.0.0.4>"]
    ],
    body: Buffer.alloc(0)
  };
}

describe("requests the relay receives", () => {
  it("says 100 Trying to an INVITE at once, and hands it up once however often it is resent", async () => {
    const { deliver, responses, incoming } = await setup();
    deliver(invite());
    deliver(invite());
    expect(incoming).toHaveLength(1);
    expect(responses().map((entry) => entry.message.status)).toEqual([100, 100]);
  });

  it("notes where the request came from on its Via, and replies there (RFC 3581)", async () => {
    const { deliver, responses, incoming } = await setup();
    deliver(invite("OPTIONS"));
    incoming[0]!.respond(200, { toTag: "t" });
    const [answer] = responses();
    const via = parseVia(header(answer!.message, "via")!)!;
    expect(via.params.get("received")).toBe("192.0.2.4");
    expect(via.params.get("rport")).toBe("40000");
    expect(answer!.peer).toEqual(pbx);
  });

  it("replies to the Via's port when the sender did not ask for rport", async () => {
    const { deliver, responses, incoming } = await setup();
    const request = invite("OPTIONS");
    request.headers[0] = ["via", "SIP/2.0/UDP 10.0.0.4:5070;branch=z9hG4bKnorport"];
    deliver(request);
    incoming[0]!.respond(200);
    expect(responses()[0]!.peer).toEqual({ transport: "udp", address: "192.0.2.4", port: 5070 });
  });

  it("resends a 2xx to an INVITE until its ACK, which goes to the dialog", async () => {
    const acks: SipRequest[] = [];
    const { deliver, responses, incoming, timers } = await setup({ ack: (request) => acks.push(request) });
    deliver(invite());
    incoming[0]!.respond(200, { toTag: "relay" });
    timers.advance(1600);
    expect(responses().map((entry) => entry.message.status)).toEqual([100, 200, 200, 200]);
    const ack = invite("ACK", "z9hG4bKack");
    ack.headers[5] = ["cseq", "1 ACK"];
    deliver(ack);
    expect(acks).toHaveLength(1);
    timers.advance(10_000);
    expect(responses()).toHaveLength(4);
  });

  it("tells the call layer when a 2xx is never acknowledged", async () => {
    const lost: SipRequest[] = [];
    const { deliver, incoming, timers } = await setup({ unacknowledged: (request) => lost.push(request) });
    deliver(invite());
    incoming[0]!.respond(200, { toTag: "relay" });
    timers.advance(31_999);
    expect(lost).toHaveLength(0);
    timers.advance(1);
    expect(lost).toHaveLength(1);
  });

  it("answers a CANCEL with 200 and the INVITE with 487, whose ACK goes no further", async () => {
    const cancelled: SipRequest[] = [];
    const acks: SipRequest[] = [];
    const { deliver, responses, incoming, timers } = await setup({
      cancelled: (request) => cancelled.push(request),
      ack: (request) => acks.push(request)
    });
    deliver(invite());
    deliver(invite("CANCEL"));
    expect(cancelled).toHaveLength(1);
    const statuses = responses().map((entry) => `${entry.message.status} ${header(entry.message, "cseq")}`);
    expect(statuses).toEqual(["100 1 INVITE", "200 1 CANCEL", "487 1 INVITE"]);
    expect(incoming[0]!.answered).toBe(true);
    // The ACK for the 487 has the INVITE's branch: its transaction takes it, and the 487 stops being resent.
    const ack = invite("ACK");
    ack.headers[5] = ["cseq", "1 ACK"];
    deliver(ack);
    expect(acks).toHaveLength(0);
    const before = responses().length;
    timers.advance(10_000);
    expect(responses()).toHaveLength(before);
  });

  it("answers 481 to a CANCEL of nothing, and 483 when Max-Forwards ran out", async () => {
    const { deliver, responses, incoming } = await setup();
    deliver(invite("CANCEL", "z9hG4bKnothing"));
    const spent = invite("INFO", "z9hG4bKspent");
    spent.headers[1] = ["max-forwards", "0"];
    deliver(spent);
    expect(responses().map((entry) => entry.message.status)).toEqual([481, 483]);
    expect(incoming).toHaveLength(0);
  });

  it("answers 500 when the handler throws", async () => {
    const { deliver, responses } = await setup({
      request: () => {
        throw new Error("boom");
      }
    });
    deliver(invite("OPTIONS"));
    expect(responses().map((entry) => entry.message.status)).toEqual([500]);
  });
});

describe("requests the relay sends", () => {
  const options = (branch = "z9hG4bKours1"): SipRequest => ({
    type: "request",
    method: "OPTIONS",
    uri: "sip:trunk.example.com",
    headers: [
      ["via", `SIP/2.0/UDP relay.example.com:5060;branch=${branch};rport`],
      ["max-forwards", "70"],
      ["from", "<sip:max@relay.example.com>;tag=mine"],
      ["to", "<sip:trunk.example.com>"],
      ["call-id", "ping@relay.example.com"],
      ["cseq", "1 OPTIONS"]
    ],
    body: Buffer.alloc(0)
  });

  it("settles with the final response and hears provisionals on the way", async () => {
    const { deliver, endpoint } = await setup();
    const provisional: number[] = [];
    const pending = endpoint.request(options(), pbx, {
      onProvisional: (response) => provisional.push(response.status)
    });
    deliver(responseTo(options(), 100));
    deliver(responseTo(options(), 200, { toTag: "t" }));
    expect((await pending)?.status).toBe(200);
    expect(provisional).toEqual([100]);
  });

  it("settles with nothing when no answer comes", async () => {
    const { endpoint, timers, sent } = await setup();
    const pending = endpoint.request(options(), pbx);
    timers.advance(32_000);
    expect(await pending).toBeUndefined();
    expect(sent.length).toBeGreaterThan(5);
  });

  it("drops a response that matches nothing, and passes on a late 2xx to its own INVITE", async () => {
    const late: SipResponse[] = [];
    const { deliver } = await setup({ lateSuccess: (response) => late.push(response) });
    const ours = { ...options("z9hG4bKgone"), method: "INVITE" } as SipRequest;
    ours.headers[5] = ["cseq", "1 INVITE"];
    deliver(responseTo(ours, 200, { toTag: "t" }));
    const theirs = {
      ...ours,
      headers: ours.headers.map(([n, v]): [string, string] => [
        n,
        n === "via" ? "SIP/2.0/UDP elsewhere.example.com;branch=z9hG4bKx" : v
      ])
    };
    deliver(responseTo(theirs, 200, { toTag: "t" }));
    expect(late).toHaveLength(1);
  });

  it("makes a Via with a fresh branch for the transport", async () => {
    const { endpoint } = await setup();
    const via = parseVia(endpoint.via({ transport: "tcp", address: "192.0.2.9", port: 5060 }))!;
    expect(via).toMatchObject({ transport: "TCP", host: "relay.example.com", port: 5060 });
    expect(via.params.get("branch")).toMatch(/^z9hG4bK/);
  });
});
