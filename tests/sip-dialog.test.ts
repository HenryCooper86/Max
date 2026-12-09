import { describe, expect, it } from "vitest";
import {
  acceptRemoteSeq,
  dialogAsCallee,
  dialogAsCaller,
  dialogKey,
  dialogRequest,
  refreshTarget,
  tagOf
} from "../server/telephony/sip/dialog";
import { header, headerValues, parseVia, responseTo, type SipRequest } from "../server/telephony/sip/message";

const invite = (): SipRequest => ({
  type: "request",
  method: "INVITE",
  uri: "sip:max@relay.example.com",
  headers: [
    ["via", "SIP/2.0/UDP pbx.example.com;branch=z9hG4bKinv"],
    ["record-route", "<sip:edge.example.com;lr>, <sip:core.example.com;lr>"],
    ["from", '"Alice" <sip:alice@example.com>;tag=caller'],
    ["to", "<sip:max@relay.example.com>"],
    ["call-id", "dialog@example.com"],
    ["cseq", "10 INVITE"],
    ["contact", "<sip:alice@192.0.2.4:5070>"]
  ],
  body: Buffer.alloc(0)
});

const via = { transport: "UDP", sentBy: "relay.example.com:5060" };
const contact = "<sip:max@203.0.113.5:5060>";

describe("a dialog the relay answers", () => {
  it("remembers the caller's tag, Contact, routes and CSeq", () => {
    const dialog = dialogAsCallee(invite(), "relaytag")!;
    expect(dialog).toMatchObject({
      callId: "dialog@example.com",
      localTag: "relaytag",
      remoteTag: "caller",
      localUri: "sip:max@relay.example.com",
      remoteUri: "sip:alice@example.com",
      remoteTarget: "sip:alice@192.0.2.4:5070",
      routeSet: ["<sip:edge.example.com;lr>", "<sip:core.example.com;lr>"],
      remoteSeq: 10
    });
    expect(dialogKey(dialog.callId, dialog.localTag, dialog.remoteTag)).toBe("dialog@example.com|relaytag|caller");
  });

  it("needs a From tag and exactly one sip Contact", () => {
    const untagged = invite();
    untagged.headers[2] = ["from", "<sip:alice@example.com>"];
    expect(dialogAsCallee(untagged, "t")).toBeUndefined();
    const telContact = invite();
    telContact.headers[6] = ["contact", "<tel:+15551234567>"];
    expect(dialogAsCallee(telContact, "t")).toBeUndefined();
    const twoContacts = invite();
    twoContacts.headers[6] = ["contact", "<sip:a@b>, <sip:c@d>"];
    expect(dialogAsCallee(twoContacts, "t")).toBeUndefined();
  });

  it("sends its BYE to the caller's Contact through the routes, with the next CSeq and both tags", () => {
    const dialog = dialogAsCallee(invite(), "relaytag")!;
    const bye = dialogRequest(dialog, "BYE", { via, contact });
    expect(bye.uri).toBe("sip:alice@192.0.2.4:5070");
    expect(headerValues(bye, "route")).toEqual(["<sip:edge.example.com;lr>", "<sip:core.example.com;lr>"]);
    expect(header(bye, "from")).toBe("<sip:max@relay.example.com>;tag=relaytag");
    expect(header(bye, "to")).toBe("<sip:alice@example.com>;tag=caller");
    expect(header(bye, "cseq")).toBe("1 BYE");
    expect(parseVia(header(bye, "via")!)?.params.get("branch")).toMatch(/^z9hG4bK/);
    expect(header(dialogRequest(dialog, "INFO", { via, contact }), "cseq")).toBe("2 INFO");
  });

  it("refuses a request out of order, but not the ACK or CANCEL that reuse the INVITE's number", () => {
    const dialog = dialogAsCallee(invite(), "relaytag")!;
    const inDialog = (method: string, seq: number): SipRequest => ({
      ...invite(),
      method,
      headers: invite().headers.map(([name, value]) => [name, name === "cseq" ? `${seq} ${method}` : value])
    });
    expect(acceptRemoteSeq(dialog, inDialog("ACK", 10))).toBe(true);
    expect(acceptRemoteSeq(dialog, inDialog("BYE", 10))).toBe(false);
    expect(acceptRemoteSeq(dialog, inDialog("INVITE", 11))).toBe(true);
    expect(acceptRemoteSeq(dialog, inDialog("BYE", 11))).toBe(false);
    expect(acceptRemoteSeq(dialog, inDialog("BYE", 20))).toBe(true);
  });

  it("follows the other end to a new Contact on a re-INVITE", () => {
    const dialog = dialogAsCallee(invite(), "relaytag")!;
    const moved = invite();
    moved.headers[6] = ["contact", "<sip:alice@198.51.100.7>"];
    refreshTarget(dialog, moved);
    expect(dialog.remoteTarget).toBe("sip:alice@198.51.100.7");
  });
});

describe("a dialog the relay calls", () => {
  const ours = (): SipRequest => ({
    type: "request",
    method: "INVITE",
    uri: "sip:+15551234567@trunk.example.com",
    headers: [
      ["via", "SIP/2.0/UDP relay.example.com:5060;branch=z9hG4bKout"],
      ["from", "<sip:max@relay.example.com>;tag=mine"],
      ["to", "<sip:+15551234567@trunk.example.com>"],
      ["call-id", "out@relay.example.com"],
      ["cseq", "1 INVITE"],
      ["contact", contact]
    ],
    body: Buffer.alloc(0)
  });

  it("takes the route set from the 2xx in reverse, and the callee's tag and Contact", () => {
    const ok = responseTo(ours(), 200, {
      toTag: "callee",
      headers: [
        ["record-route", "<sip:core.example.com;lr>, <sip:edge.example.com;lr>"],
        ["contact", "<sip:gw@192.0.2.50>"]
      ]
    });
    const dialog = dialogAsCaller(ours(), ok)!;
    expect(dialog).toMatchObject({
      localTag: "mine",
      remoteTag: "callee",
      remoteTarget: "sip:gw@192.0.2.50",
      routeSet: ["<sip:edge.example.com;lr>", "<sip:core.example.com;lr>"],
      localSeq: 1
    });
    const ack = dialogRequest(dialog, "ACK", { via, contact, seq: 1 });
    expect(header(ack, "cseq")).toBe("1 ACK");
    expect(header(ack, "contact")).toBeUndefined();
    expect(header(dialogRequest(dialog, "BYE", { via, contact }), "cseq")).toBe("2 BYE");
  });

  it("needs a To tag on the response", () => {
    const ok = responseTo(ours(), 200, { headers: [["contact", "<sip:gw@192.0.2.50>"]] });
    expect(tagOf(header(ok, "to"))).toBeUndefined();
    expect(dialogAsCaller(ours(), ok)).toBeUndefined();
  });

  it("uses the old strict routing when the first route lacks ;lr", () => {
    const ok = responseTo(ours(), 200, {
      toTag: "callee",
      headers: [
        ["record-route", "<sip:strict.example.com>"],
        ["contact", "<sip:gw@192.0.2.50>"]
      ]
    });
    const bye = dialogRequest(dialogAsCaller(ours(), ok)!, "BYE", { via, contact });
    expect(bye.uri).toBe("sip:strict.example.com");
    expect(headerValues(bye, "route")).toEqual(["<sip:gw@192.0.2.50>"]);
  });
});
