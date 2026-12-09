/**
 * Phone calls over SIP: the relay answers a trunk's or PBX's INVITE, carries
 * the audio over RTP, and runs the call through the same call core as Twilio
 * and Telnyx calls (`connectCall`).
 *
 * This is the inbound half. Placing calls, REFER transfers and registration
 * come later; until then a SIP call has no `transfer_call` tool.
 */

import os from "node:os";
import type { Logger } from "../../logger";
import type { OpusFactory } from "../../webrtc/opus";
import { connectCall, type CallInfo, type CallLeg, type ConnectedCall, type OpenSession } from "../call-core";
import { createCodec } from "./codecs";
import { acceptRemoteSeq, dialogAsCallee, dialogKey, dialogRequest, refreshTarget, tagOf, type Dialog } from "./dialog";
import { createVerifier, parseCredentials } from "./digest";
import { createEndpoint, type Endpoint, type Incoming } from "./endpoint";
import { header, headerValues, newTag, parseNameAddr, parseUri, type SipHeaders } from "./message";
import { createRtpPortPool, RtpSession } from "./rtp";
import { answerOffer, parseSdp, type AudioPlan, type Codec } from "./sdp";
import { isPublicAddress, sourceAllowed, type SipSettings } from "./settings";
import type { Timers } from "./transactions";
import { createTransport, type ListenOn, type Peer, type TransportName } from "./transport";

const ALLOW = "INVITE, ACK, CANCEL, BYE, OPTIONS, INFO, UPDATE";
/** The caller's audio, re-framed for the call core: 20 ms of PCM16 at 16 kHz. */
const FRAME_BYTES = 640;
/** Requests one address may send a second, and in a burst, before the rest are ignored. */
const REQUESTS_PER_SECOND = 20;
const REQUEST_BURST = 60;
/** How long a call's RTP port stays open after the call ends. */
const PORT_LINGER_MS = 500;
/** Characters a number or Call-ID keeps when it goes into a call's record. */
const MAX_ID_CHARS = 128;

export type SipCalls = {
  activeCalls(): number;
  hasFreeLine(): boolean;
  /** What the relay listens on, with the ports the system chose for port 0. */
  bound(): ListenOn[];
  close(): Promise<void>;
};

type SipCall = {
  callId: string;
  key: string;
  dialog: Dialog;
  /** Where in-dialog requests go: back to where the INVITE came from. */
  peer: Peer;
  plan: AudioPlan;
  rtp: RtpSession;
  releasePort(): void;
  connected: ConnectedCall | undefined;
  /** The SDP the relay last sent, and its o= version. */
  sdp: { id: string; version: number; answer: string };
  /** The far end hung up: no BYE goes back. */
  remoteEnded: boolean;
  /** The 200 has gone: ending the call now needs a BYE. */
  answered: boolean;
  released: boolean;
  carry: Buffer;
  /** Keypad presses heard, counted for the log: the digits themselves may be an account number. */
  digits: number;
};

/** The first address of this machine that is not loopback, for SDP when SIP_PUBLIC_ADDRESS is unset. */
function interfaceAddress(): string {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) return entry.address;
    }
  }
  return "127.0.0.1";
}

/** A host as it goes into a URI or Via: IPv6 in brackets. */
function hostPart(address: string): string {
  return address.includes(":") ? `[${address}]` : address;
}

/** The user part of a name-addr's URI, or a tel: URI's number, if it looks like a phone number or a name. */
function numberOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const uri = parseUri(parseNameAddr(value)?.uri ?? value);
  if (!uri) return undefined;
  const raw = uri.scheme === "tel" ? uri.host : uri.user;
  if (!raw) return undefined;
  const user = decodeURIComponent(raw.replace(/%(?![0-9a-f]{2})/gi, "%25")).replace(/[\s().-]/g, "");
  return /^\+?[0-9A-Za-z*#_]{1,64}$/.test(user) ? user : undefined;
}

/** A short line for a Reason or Warning header: printable, no quotes. */
function quotable(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, " ")
    .replace(/["\\]/g, "'")
    .slice(0, 120);
}

export async function startSipCalls(options: {
  settings: SipSettings;
  log: Logger;
  openSession: OpenSession;
  language?: string;
  /** Loads libopus; Opus is left out of the codecs when it cannot be. */
  loadOpus?: () => Promise<OpusFactory>;
  timers?: Timers;
}): Promise<SipCalls> {
  const { settings, log } = options;
  let opus: OpusFactory | undefined;
  let codecs: Codec[] = settings.codecs;
  if (codecs.includes("opus")) {
    try {
      if (!options.loadOpus) throw new Error("no Opus loader");
      opus = await options.loadOpus();
    } catch (error) {
      codecs = codecs.filter((codec) => codec !== "opus");
      log.warn("SIP: Opus is not available, so calls use G.711", {
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }
  if (codecs.length === 0) codecs = ["pcmu", "pcma"];

  const specific = settings.listen.find((where) => where.host !== "0.0.0.0" && where.host !== "::")?.host;
  const localAddress = settings.publicAddress ?? specific ?? interfaceAddress();
  if (isPublicAddress(localAddress)) {
    log.warn(
      "SIP listens on a public address without TLS: call audio and signalling cross the internet unencrypted. Restrict SIP_ALLOWED_SOURCES to your trunk."
    );
  }
  const pool = createRtpPortPool({
    host: localAddress.includes(":") ? "::" : "0.0.0.0",
    min: settings.rtpPorts.min,
    max: settings.rtpPorts.max
  });
  const verifier = settings.inboundSecret
    ? createVerifier({ realm: "max", secret: Buffer.from(settings.inboundSecret) })
    : undefined;

  const calls = new Map<string, SipCall>();
  const byCallId = new Map<string, SipCall>();
  /** Lines taken, counted from the INVITE's arrival so two at once cannot both take the last one. */
  let lines = 0;

  /** A token bucket per source address. */
  const buckets = new Map<string, { tokens: number; at: number }>();
  const allowed = (peer: Peer): boolean => {
    if (!sourceAllowed(settings, peer.address)) return false;
    const now = Date.now();
    const bucket = buckets.get(peer.address) ?? { tokens: REQUEST_BURST, at: now };
    bucket.tokens = Math.min(REQUEST_BURST, bucket.tokens + ((now - bucket.at) / 1000) * REQUESTS_PER_SECOND);
    bucket.at = now;
    if (buckets.size > 10_000) buckets.clear();
    buckets.set(peer.address, bucket);
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  };

  // Set once the endpoint is listening; calls end through it.
  let endpoint: Endpoint | undefined = undefined;
  let transportBound: ListenOn[] = [];
  const portOf = (transport: TransportName): number | undefined =>
    transportBound.find((where) => where.transport === transport)?.port;
  const contactFor = (transport: TransportName): string =>
    `<sip:max@${hostPart(localAddress)}:${portOf(transport) ?? 5060};transport=${transport}>`;
  const viaFor = (peer: Peer) => ({
    transport: peer.transport.toUpperCase(),
    sentBy: `${hostPart(localAddress)}:${portOf(peer.transport) ?? 5060}`
  });

  const sendBye = (call: SipCall): void => {
    if (!endpoint) return;
    const bye = dialogRequest(call.dialog, "BYE", { via: viaFor(call.peer), contact: contactFor(call.peer.transport) });
    void endpoint.request(bye, call.peer);
  };

  /** Frees what the call holds. Sends BYE when the relay ends a call that was answered. */
  const release = (call: SipCall): void => {
    if (call.released) return;
    call.released = true;
    if (call.answered) {
      log.info("SIP call ended", {
        callSid: call.callId.slice(0, MAX_ID_CHARS),
        packetsIn: call.rtp.stats.received,
        packetsOut: call.rtp.stats.sent,
        packetsDropped: call.rtp.stats.dropped,
        digits: call.digits
      });
    }
    call.rtp.close();
    // The last packet may still be queued in the socket, and the far end may still be sending: closing the port at
    // once would drop the end of what the assistant said.
    setTimeout(() => call.releasePort(), PORT_LINGER_MS).unref();
    calls.delete(call.key);
    if (byCallId.get(call.callId) === call) byCallId.delete(call.callId);
    lines -= 1;
    if (call.answered && !call.remoteEnded) sendBye(call);
  };

  const sdpHeaders = (transport: TransportName): SipHeaders => [
    ["contact", contactFor(transport)],
    ["allow", ALLOW],
    ["supported", "replaces, timer"],
    ["content-type", "application/sdp"]
  ];

  /** The INVITE that starts a call. */
  const answerInvite = async (incoming: Incoming): Promise<void> => {
    const { request, peer } = incoming;
    if (verifier) {
      const authorization = header(request, "authorization");
      const credentials = authorization ? parseCredentials(authorization) : undefined;
      const result = credentials
        ? verifier.verify(credentials, "INVITE", credentials.username, settings.inboundSecret!)
        : "bad";
      if (result !== "ok") {
        incoming.respond(401, {
          toTag: newTag(),
          headers: verifier.challenge(result === "stale").map((value): [string, string] => ["www-authenticate", value])
        });
        return;
      }
    }
    const required = headerValues(request, "require").map((option) => option.trim().toLowerCase());
    if (required.length > 0) {
      incoming.respond(420, { toTag: newTag(), headers: [["unsupported", required.join(", ")]] });
      return;
    }
    const contentType = (header(request, "content-type") ?? "").toLowerCase();
    if (request.body.length === 0) {
      incoming.respond(488, { toTag: newTag(), headers: [["warning", '399 max "An SDP offer is needed"']] });
      return;
    }
    if (!contentType.startsWith("application/sdp")) {
      incoming.respond(415, { toTag: newTag(), headers: [["accept", "application/sdp"]] });
      return;
    }
    if (lines >= settings.maxCalls) {
      incoming.respond(486, { toTag: newTag() });
      return;
    }
    const offer = parseSdp(request.body.toString("utf8"));
    if (!offer) {
      incoming.respond(488, { toTag: newTag(), headers: [["warning", '399 max "The SDP could not be read"']] });
      return;
    }
    lines += 1;
    let port: Awaited<ReturnType<typeof pool.allocate>>;
    try {
      port = await pool.allocate();
    } catch {
      lines -= 1;
      log.warn("SIP: no RTP port is free; widen SIP_RTP_PORTS");
      incoming.respond(503, { toTag: newTag(), headers: [["retry-after", "30"]] });
      return;
    }
    const giveBack = (): void => {
      port.release();
      lines -= 1;
    };
    // A CANCEL may have come while the port was found.
    if (incoming.answered) return giveBack();

    const sdpSession = { id: String(Math.floor(Math.random() * 1e12)), version: 1 };
    const answered = answerOffer({
      offer,
      codecs,
      local: { address: localAddress, port: port.port },
      session: sdpSession
    });
    if ("refused" in answered) {
      giveBack();
      incoming.respond(488, { toTag: newTag(), headers: [["warning", `399 max "${quotable(answered.refused)}"`]] });
      return;
    }
    const { plan } = answered;
    let codec;
    try {
      codec = createCodec(plan.codec, Math.min(60, Math.max(10, Math.round(plan.ptime / 10) * 10)), opus);
    } catch (error) {
      giveBack();
      incoming.respond(488, {
        toTag: newTag(),
        headers: [["warning", `399 max "${quotable(error instanceof Error ? error.message : "codec")}"`]]
      });
      return;
    }
    const toTag = newTag();
    const dialog = dialogAsCallee(request, toTag);
    if (!dialog) {
      codec.close();
      giveBack();
      incoming.respond(400, { toTag, reason: "Missing Contact or From tag" });
      return;
    }

    const callId = dialog.callId;
    const info: CallInfo = {
      callSid: callId.slice(0, MAX_ID_CHARS),
      direction: "inbound",
      ...((): { from?: string } => {
        // P-Asserted-Identity is the trunk's word on who is calling; it is only read from an allowed source.
        const from = numberOf(headerValues(request, "p-asserted-identity")[0]) ?? numberOf(header(request, "from"));
        return from ? { from } : {};
      })(),
      ...((): { to?: string } => {
        const to = numberOf(request.uri) ?? numberOf(header(request, "to"));
        return to ? { to } : {};
      })()
    };

    let call: SipCall | undefined = undefined;
    const rtp = new RtpSession({
      socket: port.socket,
      remote: plan.remote,
      signallingAddress: peer.address,
      payloadType: plan.payloadType,
      ...(plan.dtmfPayloadType !== undefined ? { dtmfPayloadType: plan.dtmfPayloadType } : {}),
      codec,
      ptime: plan.ptime,
      onAudio: (pcm) => {
        if (!call?.connected) return;
        let pending = call.carry.length > 0 ? Buffer.concat([call.carry, pcm]) : pcm;
        while (pending.length >= FRAME_BYTES) {
          call.connected.audio(Buffer.from(pending.subarray(0, FRAME_BYTES)));
          pending = pending.subarray(FRAME_BYTES);
        }
        call.carry = Buffer.from(pending);
      },
      onDigit: (digit) => {
        if (!call) return;
        call.digits += 1;
        call.connected?.digit(digit);
      },
      onPlayed: (name) => call?.connected?.played(name),
      onSilence: () => {
        log.info("SIP call silent; hanging up", { callSid: info.callSid });
        call?.connected?.end("silence");
      }
    });
    if (plan.direction === "recvonly" || plan.direction === "inactive") rtp.update({ held: true });
    call = {
      callId,
      key: dialogKey(callId, toTag, dialog.remoteTag),
      dialog,
      peer,
      plan,
      rtp,
      releasePort: () => port.release(),
      connected: undefined,
      sdp: { ...sdpSession, answer: answered.answer },
      remoteEnded: false,
      answered: false,
      released: false,
      carry: Buffer.alloc(0),
      digits: 0
    };
    const live = call;
    calls.set(live.key, live);
    byCallId.set(callId, live);

    const leg: CallLeg = {
      play: (pcm24k) => live.rtp.play(pcm24k),
      clear: () => live.rtp.clear(),
      drain: (name) => live.rtp.mark(name),
      // REFER transfers come in a later version; no transfer tool is offered until then.
      transfer: () => Promise.resolve({ ok: false, status: 501 })
    };
    let refusal: string | undefined;
    live.connected = connectCall({
      call: info,
      leg,
      log,
      openSession: options.openSession,
      ...(options.language ? { language: options.language } : {}),
      hooks: {
        release: () => release(live),
        ended: (why) => {
          if (!live.answered) refusal = why;
        },
        outcome: () => {}
      }
    });
    if (live.released) {
      // The session was refused: the call never starts.
      incoming.respond(503, {
        toTag,
        headers: [["reason", `SIP;cause=503;text="${quotable(refusal ?? "unavailable")}"`]]
      });
      return;
    }
    live.answered = true;
    incoming.respond(200, {
      toTag,
      headers: sdpHeaders(peer.transport),
      body: Buffer.from(answered.answer)
    });
    log.info("SIP call answered", { callSid: info.callSid, codec: plan.codec, ptime: plan.ptime });
  };

  /** A re-INVITE or UPDATE: the other end moved, put the call on hold, or refreshed the session. */
  const renegotiate = (incoming: Incoming, call: SipCall): void => {
    const { request } = incoming;
    refreshTarget(call.dialog, request);
    const respondWithSdp = (): void => {
      call.sdp.version += 1;
      const answer = call.sdp.answer.replace(/^(o=\S+ \S+ )\d+/m, `$1${call.sdp.version}`);
      call.sdp.answer = answer;
      incoming.respond(200, { headers: sdpHeaders(call.peer.transport), body: Buffer.from(answer) });
    };
    if (request.body.length === 0) {
      // No offer: a refresh. A re-INVITE without one asks for the relay's offer, which is what it last sent.
      if (request.method === "INVITE") respondWithSdp();
      else incoming.respond(200, { headers: [["contact", contactFor(call.peer.transport)]] });
      return;
    }
    const offer = parseSdp(request.body.toString("utf8"));
    const port = Number(/^m=audio (\d+)/m.exec(call.sdp.answer)?.[1]);
    const answered = offer
      ? answerOffer({
          offer,
          codecs: [call.plan.codec],
          local: { address: localAddress, port },
          session: { id: call.sdp.id, version: call.sdp.version + 1 }
        })
      : { refused: "The SDP could not be read" };
    // Changing codec mid-call is not supported yet: keep the call as it is and refuse the change.
    if ("refused" in answered || answered.plan.payloadType !== call.plan.payloadType) {
      incoming.respond(488, {
        headers: [["warning", `399 max "${quotable("refused" in answered ? answered.refused : "codec change")}"`]]
      });
      return;
    }
    call.sdp.version += 1;
    call.sdp.answer = answered.answer;
    call.plan = answered.plan;
    call.rtp.update({
      remote: answered.plan.remote,
      held: answered.plan.direction === "recvonly" || answered.plan.direction === "inactive"
    });
    incoming.respond(200, { headers: sdpHeaders(call.peer.transport), body: Buffer.from(answered.answer) });
  };

  /** INFO carrying a keypad digit (application/dtmf-relay or application/dtmf). */
  const info = (incoming: Incoming, call: SipCall): void => {
    const { request } = incoming;
    const type = (header(request, "content-type") ?? "").toLowerCase();
    const body = request.body.toString("utf8");
    let digit: string | undefined;
    if (type.startsWith("application/dtmf-relay")) digit = /^\s*signal\s*=\s*([0-9*#A-D])\s*$/im.exec(body)?.[1];
    else if (type.startsWith("application/dtmf")) digit = /^\s*([0-9*#A-D])\s*$/i.exec(body)?.[1];
    else if (request.body.length > 0) {
      incoming.respond(415, { headers: [["accept", "application/dtmf-relay, application/dtmf"]] });
      return;
    }
    if (digit) {
      call.digits += 1;
      call.connected?.digit(digit.toUpperCase());
    }
    incoming.respond(200);
  };

  const onRequest = (incoming: Incoming): void => {
    const { request } = incoming;
    if (request.method === "OPTIONS") {
      incoming.respond(200, {
        toTag: tagOf(header(request, "to")) ? undefined : newTag(),
        headers: [
          ["allow", ALLOW],
          ["accept", "application/sdp"],
          ["supported", "replaces, timer"]
        ]
      });
      return;
    }
    const toTag = tagOf(header(request, "to"));
    if (!toTag) {
      if (request.method === "INVITE") {
        void answerInvite(incoming).catch((error: unknown) => {
          log.error("SIP INVITE failed", { message: error instanceof Error ? error.message : String(error) });
          if (!incoming.answered) incoming.respond(500);
        });
        return;
      }
      incoming.respond(405, { toTag: newTag(), headers: [["allow", ALLOW]] });
      return;
    }
    // Within a dialog: find the call by Call-ID and both tags.
    const callId = header(request, "call-id") ?? "";
    const call = calls.get(dialogKey(callId, toTag, tagOf(header(request, "from")) ?? ""));
    if (!call) {
      incoming.respond(481);
      return;
    }
    if (!acceptRemoteSeq(call.dialog, request)) {
      incoming.respond(500, { reason: "Out of order", headers: [["retry-after", "1"]] });
      return;
    }
    switch (request.method) {
      case "BYE":
        call.remoteEnded = true;
        incoming.respond(200);
        call.connected?.end("caller");
        return;
      case "INVITE":
      case "UPDATE":
        renegotiate(incoming, call);
        return;
      case "INFO":
        info(incoming, call);
        return;
      default:
        incoming.respond(405, { headers: [["allow", ALLOW]] });
    }
  };

  // Filled in once the transport is bound, so Via names the port actually listened on (port 0 lets the system choose).
  const sentBy: Partial<Record<TransportName, string>> = {};
  endpoint = await createEndpoint({
    transport: async (onMessage) => {
      const transport = await createTransport({ listen: settings.listen, onMessage, log });
      transportBound = transport.bound();
      for (const where of transportBound) sentBy[where.transport] ??= `${hostPart(localAddress)}:${where.port}`;
      return transport;
    },
    sentBy,
    allowed,
    handlers: {
      request: onRequest,
      ack: () => {},
      unacknowledged: (invite) => {
        const call = byCallId.get(header(invite, "call-id") ?? "");
        if (!call) return;
        log.warn("SIP call never acknowledged; hanging up", { callSid: call.callId.slice(0, MAX_ID_CHARS) });
        call.connected?.end("network");
      }
    },
    log,
    ...(options.timers ? { timers: options.timers } : {})
  });
  return {
    activeCalls: () => calls.size,
    hasFreeLine: () => lines < settings.maxCalls,
    bound: () => [...transportBound],
    async close() {
      for (const call of [...calls.values()]) call.connected?.end("shutdown");
      await endpoint?.close();
    }
  };
}
