/**
 * Phone calls over SIP: the relay answers a trunk's or PBX's INVITE, places
 * calls through the trunk, carries the audio over RTP, and runs each call
 * through the same call core as Twilio and Telnyx calls (`connectCall`).
 *
 * REFER transfers come later; until then a SIP call has no `transfer_call` tool.
 */

import dns from "node:dns/promises";
import net from "node:net";
import os from "node:os";
import type { Logger } from "../../logger";
import type { OpusFactory } from "../../webrtc/opus";
import { connectCall, type CallInfo, type CallLeg, type ConnectedCall, type OpenSession } from "../call-core";
import { E164, readCallRequest, type CallProgress, type PlacesCalls } from "../twilio-calls";
import { createCodec, type MediaCodec } from "./codecs";
import {
  acceptRemoteSeq,
  dialogAsCallee,
  dialogAsCaller,
  dialogKey,
  dialogRequest,
  refreshTarget,
  tagOf,
  type Dialog
} from "./dialog";
import { authorize, createVerifier, parseCredentials, strongestChallenge } from "./digest";
import { createEndpoint, type Endpoint, type Incoming } from "./endpoint";
import {
  header,
  headerValues,
  newCallId,
  newTag,
  parseCSeq,
  parseNameAddr,
  parseUri,
  type SipHeaders,
  type SipRequest,
  type SipResponse
} from "./message";
import { startRegistration, type Registration } from "./register";
import { createRtpPortPool, RtpSession } from "./rtp";
import { answerOffer, createOffer, parseSdp, readAnswer, type AudioPlan, type Codec } from "./sdp";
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
/** How long a placed call rings before the relay gives up on it, as Twilio's default does. */
const RING_TIMEOUT_MS = 60_000;
/** How often the trunk's host name is looked up again, for the addresses that may send requests. */
const TRUNK_LOOKUP_MS = 10 * 60_000;
/** Challenges answered in a row before the trunk counts as refusing the credentials. */
const MAX_CHALLENGES = 2;
/** How long shutdown waits for the far ends to confirm the calls it hung up. */
const BYE_WAIT_MS = 2_000;

export type SipCalls = PlacesCalls & {
  /** What the relay listens on, with the ports the system chose for port 0. */
  bound(): ListenOn[];
  /** Where registration with the trunk stands; absent when SIP_REGISTER is off. */
  registration(): Registration | undefined;
  close(): Promise<void>;
};

type RtpPort = { socket: import("node:dgram").Socket; port: number; release(): void };

/** What becomes of a placed call that was not answered, by the trunk's final response (design: "How a call flows"). */
function unansweredStatus(status: number): "busy" | "no-answer" | "canceled" | "failed" {
  if (status === 486 || status === 600 || status === 603) return "busy";
  if (status === 408 || status === 480) return "no-answer";
  if (status === 487) return "canceled";
  return "failed";
}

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
  /** The host of the far end's Contact, which may send in-dialog requests from its own address. */
  remoteHost: string | undefined;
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
  /** How long a placed call rings before the relay cancels it. Tests shorten it. */
  ringTimeoutMs?: number;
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

  const trunk = settings.trunk;
  /** The user part of the relay's Contact: the registered user name when registering, so the registrar's calls reach it. */
  const contactUser = trunk?.register && trunk.username ? trunk.username : "max";
  const trunkDomain = trunk ? `${hostPart(trunk.host)}${trunk.port ? `:${trunk.port}` : ""}` : "";
  const trunkUriParams = trunk?.transport === "tcp" ? ";transport=tcp" : "";
  /** The trunk's addresses, as last looked up: they may send requests as if listed in SIP_ALLOWED_SOURCES. */
  let trunkAddresses = new Set<string>();
  const resolveTrunk = async (): Promise<Peer | undefined> => {
    if (!trunk) return undefined;
    const addresses = net.isIP(trunk.host)
      ? [trunk.host]
      : (await dns.lookup(trunk.host, { all: true })).map((found) => found.address);
    if (addresses.length > 0) trunkAddresses = new Set(addresses.slice(0, 32));
    const family = localAddress.includes(":") ? 6 : 4;
    const address = addresses.find((candidate) => net.isIP(candidate) === family) ?? addresses[0];
    return address ? { transport: trunk.transport, address, port: trunk.port ?? 5060 } : undefined;
  };
  const plainAddress = (address: string): string =>
    address.startsWith("::ffff:") && address.includes(".") ? address.slice(7) : address;

  const calls = new Map<string, SipCall>();
  const byCallId = new Map<string, SipCall>();
  /** Lines taken, counted from the INVITE's arrival (or a placed call's) so two at once cannot both take the last one. */
  let lines = 0;
  /** Set by close(): no new calls are placed. */
  let closing = false;

  /** A token bucket per source address. */
  const buckets = new Map<string, { tokens: number; at: number }>();
  const allowed = (peer: Peer): boolean => {
    const address = plainAddress(peer.address);
    // The far end of a call the relay placed may answer from another address than the trunk's: its BYE must arrive.
    const inCall = (): boolean =>
      [...calls.values()].some((call) => call.peer.address === peer.address || call.remoteHost === address);
    if (!sourceAllowed(settings, peer.address) && !trunkAddresses.has(address) && !inCall()) return false;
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
    `<sip:${contactUser}@${hostPart(localAddress)}:${portOf(transport) ?? 5060};transport=${transport}>`;
  const viaFor = (peer: Peer) => ({
    transport: peer.transport.toUpperCase(),
    sentBy: `${hostPart(localAddress)}:${portOf(peer.transport) ?? 5060}`
  });

  /** The trunk's credentials answering a 401 or 407, as the header that carries them. */
  const answerChallenge = (
    response: SipResponse,
    method: string,
    uri: string,
    counts: Map<string, number>
  ): [string, string] | undefined => {
    if (!trunk?.username || !trunk.password) return undefined;
    const proxy = response.status === 407;
    const challenge = strongestChallenge(headerValues(response, proxy ? "proxy-authenticate" : "www-authenticate"));
    if (!challenge) return undefined;
    const nc = (counts.get(challenge.nonce) ?? 0) + 1;
    counts.set(challenge.nonce, nc);
    return [
      proxy ? "proxy-authorization" : "authorization",
      authorize({ challenge, method, uri, username: trunk.username, password: trunk.password, nc })
    ];
  };

  /** BYEs not answered yet: shutdown waits for them, so the transport is not closed under them. */
  const byes = new Set<Promise<void>>();
  const sendBye = (call: SipCall): void => {
    if (!endpoint) return;
    const send = async (challenges: number, authorization?: [string, string]): Promise<void> => {
      const bye = dialogRequest(call.dialog, "BYE", {
        via: viaFor(call.peer),
        contact: contactFor(call.peer.transport),
        ...(authorization ? { headers: [authorization] } : {})
      });
      const response = await endpoint?.request(bye, call.peer);
      // A trunk may challenge a BYE as it does an INVITE.
      if (!response || (response.status !== 401 && response.status !== 407) || challenges >= MAX_CHALLENGES) return;
      const answer = answerChallenge(response, "BYE", bye.uri, new Map());
      if (answer) await send(challenges + 1, answer);
    };
    const sent = send(0).catch(() => {});
    byes.add(sent);
    void sent.finally(() => byes.delete(sent));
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

  /**
   * Starts a call that has its dialog and audio plan: its RTP, its place in
   * the calls, and the assistant's session. `answered`: the relay has already
   * agreed to the call, so ending it takes a BYE.
   */
  const begin = (parts: {
    callId: string;
    key: string;
    dialog: Dialog;
    peer: Peer;
    plan: AudioPlan;
    port: RtpPort;
    codec: MediaCodec;
    sdp: SipCall["sdp"];
    info: CallInfo;
    answered: boolean;
    ended(why: string): void;
  }): SipCall => {
    const { info, plan } = parts;
    let call: SipCall | undefined = undefined;
    const rtp = new RtpSession({
      socket: parts.port.socket,
      remote: plan.remote,
      signallingAddress: parts.peer.address,
      payloadType: plan.payloadType,
      ...(plan.dtmfPayloadType !== undefined ? { dtmfPayloadType: plan.dtmfPayloadType } : {}),
      codec: parts.codec,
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
    const remoteHost = parseUri(parts.dialog.remoteTarget)?.host.replace(/^\[|\]$/g, "");
    call = {
      callId: parts.callId,
      key: parts.key,
      dialog: parts.dialog,
      peer: parts.peer,
      plan,
      rtp,
      releasePort: () => parts.port.release(),
      connected: undefined,
      sdp: parts.sdp,
      remoteEnded: false,
      answered: parts.answered,
      released: false,
      carry: Buffer.alloc(0),
      digits: 0,
      remoteHost: remoteHost && net.isIP(remoteHost) ? remoteHost : undefined
    };
    const live = call;
    calls.set(live.key, live);
    byCallId.set(live.callId, live);

    const leg: CallLeg = {
      play: (pcm24k) => live.rtp.play(pcm24k),
      clear: () => live.rtp.clear(),
      drain: (name) => live.rtp.mark(name),
      // REFER transfers come in a later version; no transfer tool is offered until then.
      transfer: () => Promise.resolve({ ok: false, status: 501 })
    };
    live.connected = connectCall({
      call: info,
      leg,
      log,
      openSession: options.openSession,
      ...(options.language ? { language: options.language } : {}),
      hooks: {
        release: () => release(live),
        ended: (why) => parts.ended(why),
        outcome: () => {}
      }
    });
    return live;
  };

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
        // A registrar's INVITE is addressed to the relay's own Contact: the number dialled is in To.
        const own = parseUri(request.uri)?.user === contactUser;
        const to = (own ? undefined : numberOf(request.uri)) ?? numberOf(header(request, "to"));
        return to ? { to } : {};
      })()
    };

    let refusal: string | undefined;
    const live = begin({
      callId,
      key: dialogKey(callId, toTag, dialog.remoteTag),
      dialog,
      peer,
      plan,
      port,
      codec,
      sdp: { ...sdpSession, answer: answered.answer },
      info,
      answered: false,
      ended: (why) => {
        refusal = why;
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
      // Outside a dialog only SIP_ALLOWED_SOURCES and the trunk are heard: the far end of a call may send its BYE from
      // the address in its Contact, and that lets it end its own call, not start another.
      const address = plainAddress(incoming.peer.address);
      if (!sourceAllowed(settings, incoming.peer.address) && !trunkAddresses.has(address)) {
        incoming.respond(403, { toTag: newTag() });
        return;
      }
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

  /** A placed call that has not been answered yet, by Call-ID. */
  type Ringing = {
    /** The INVITE as last sent: a CANCEL copies its Via, Request-URI, From, To and CSeq number. */
    invite: SipRequest;
    peer: Peer;
    /** A provisional response came: the INVITE can be cancelled now (RFC 3261 section 9.1). */
    provisional: boolean;
    /** Why the relay gave up on it; a CANCEL goes once the INVITE can take one. */
    giveUp?: "no-answer" | "shutdown";
    cancelSent: boolean;
  };
  const ringing = new Map<string, Ringing>();
  /** The ACK for each answered call the relay placed, for a 2xx the far end sends again. */
  const acks = new Map<string, { ack: SipRequest; peer: Peer }>();

  const cancel = (entry: Ringing): void => {
    if (entry.cancelSent || !entry.provisional || !endpoint) return;
    entry.cancelSent = true;
    const { invite } = entry;
    const cseq = parseCSeq(header(invite, "cseq") ?? "");
    void endpoint.request(
      {
        type: "request",
        method: "CANCEL",
        uri: invite.uri,
        headers: [
          ["via", headerValues(invite, "via")[0] ?? ""],
          ["max-forwards", "70"],
          ["from", header(invite, "from") ?? ""],
          ["to", header(invite, "to") ?? ""],
          ["call-id", header(invite, "call-id") ?? ""],
          ["cseq", `${cseq?.seq ?? 1} CANCEL`]
        ],
        body: Buffer.alloc(0)
      },
      entry.peer
    );
  };

  const voicemailProblem = (): string =>
    "voicemailMessage needs answering-machine detection, which the relay does not do on SIP.";
  const placeProblem = (): string | undefined =>
    trunk ? undefined : "Set SIP_TRUNK to place calls over SIP (and SIP_USERNAME and SIP_PASSWORD if it asks).";

  /**
   * Places a call through the trunk. Settles once the trunk has said anything
   * about it: ringing or answered is a call, and what becomes of it goes to
   * `watch`; a refusal before that is an error, as a carrier's HTTP error is.
   */
  const placeCall: PlacesCalls["placeCall"] = async (input, _origin, watch) => {
    const notReady = placeProblem();
    if (notReady || !trunk || !endpoint) return { ok: false, status: 503, error: notReady ?? "SIP is not running." };
    const read = readCallRequest(input, voicemailProblem);
    if (!read.ok) return read;
    const request = read.request;
    if (closing) return { ok: false, status: 503, error: "The relay is shutting down." };
    if (lines >= settings.maxCalls) return { ok: false, status: 429, error: "Every line is busy." };
    // Taken now, before anything is awaited: a call placed at the same moment sees this one.
    lines += 1;
    let peer: Peer | undefined;
    try {
      peer = await resolveTrunk();
    } catch {
      peer = undefined;
    }
    if (!peer) {
      lines -= 1;
      log.warn("SIP: the trunk's address could not be found", { host: trunk.host });
      return { ok: false, status: 502, carrierStatus: 0, error: "The SIP trunk could not be reached." };
    }
    let port: RtpPort;
    try {
      port = await pool.allocate();
    } catch {
      lines -= 1;
      log.warn("SIP: no RTP port is free; widen SIP_RTP_PORTS");
      return { ok: false, status: 503, error: "No audio port is free for the call." };
    }
    let holdsLine = true;
    const giveBack = (): void => {
      if (!holdsLine) return;
      holdsLine = false;
      port.release();
      lines -= 1;
    };

    const callId = newCallId();
    const callSid = callId.slice(0, MAX_ID_CHARS);
    const fromTag = newTag();
    const fromUser = settings.callerId ?? trunk.username ?? contactUser;
    const target = `sip:${request.to}@${trunkDomain}${trunkUriParams}`;
    const sdpSession = { id: String(Math.floor(Math.random() * 1e12)), version: 1 };
    const offer = createOffer({ codecs, local: { address: localAddress, port: port.port }, session: sdpSession });
    let seq = 0;
    const buildInvite = (authorization?: [string, string]): SipRequest => {
      seq += 1;
      return {
        type: "request",
        method: "INVITE",
        uri: target,
        headers: [
          ["via", endpoint!.via(peer)],
          ["max-forwards", "70"],
          ["from", `<sip:${fromUser}@${trunkDomain}>;tag=${fromTag}`],
          ["to", `<sip:${request.to}@${trunkDomain}>`],
          ["call-id", callId],
          ["cseq", `${seq} INVITE`],
          ["contact", contactFor(peer.transport)],
          ["allow", ALLOW],
          ["supported", "replaces, timer"],
          ["content-type", "application/sdp"],
          ...(authorization ? [authorization] : [])
        ],
        body: Buffer.from(offer)
      };
    };

    /** Tells the watcher; its errors stay out of the call. */
    const notify = (progress: CallProgress): void => {
      try {
        watch?.(progress);
      } catch (error) {
        log.warn("a call watcher failed", { message: error instanceof Error ? error.message : String(error) });
      }
    };
    let concluded = false;
    /** The last word on the call: said once. */
    const conclude = (progress: CallProgress): void => {
      if (concluded) return;
      concluded = true;
      notify(progress);
    };
    const entry: Ringing = { invite: buildInvite(), peer, provisional: false, cancelSent: false };
    ringing.set(callId, entry);
    const ringTimer = setTimeout(() => {
      entry.giveUp ??= "no-answer";
      cancel(entry);
    }, options.ringTimeoutMs ?? RING_TIMEOUT_MS);
    ringTimer.unref();
    let answeredTag: string | undefined;
    let answeredAt = 0;
    /** Settles the API call: the trunk has said something about the call. */
    let heard!: (word: "call" | SipResponse | undefined) => void;
    const firstWord = new Promise<"call" | SipResponse | undefined>((resolve) => {
      heard = resolve;
    });

    /** A 2xx: ACK it, and start the call, or hang up one that is not wanted any more. */
    const success = (response: SipResponse): void => {
      const remoteTag = tagOf(header(response, "to"));
      if (answeredTag !== undefined && remoteTag === answeredTag) {
        // The 2xx again: the ACK was lost.
        const sent = acks.get(callId);
        if (sent) endpoint?.sendStateless(sent.ack, sent.peer);
        return;
      }
      const dialog = dialogAsCaller(entry.invite, response);
      if (!dialog) {
        // Without a Contact or To tag there is no dialog to acknowledge or end: the far end gives up on its own.
        log.warn("SIP: the answer to a placed call could not be read", { callSid });
        if (answeredTag === undefined) {
          answeredTag = "";
          clearTimeout(ringTimer);
          ringing.delete(callId);
          giveBack();
          heard("call");
          conclude({ type: "unanswered", callSid, status: "failed" });
        }
        return;
      }
      const inviteSeq = parseCSeq(header(entry.invite, "cseq") ?? "")?.seq ?? seq;
      const ack = dialogRequest(dialog, "ACK", {
        via: viaFor(peer),
        contact: contactFor(peer.transport),
        seq: inviteSeq
      });
      endpoint?.sendStateless(ack, peer);
      const hangUp = (): void => {
        const bye = dialogRequest(dialog, "BYE", { via: viaFor(peer), contact: contactFor(peer.transport) });
        void endpoint?.request(bye, peer);
      };
      // A second answer from a forked INVITE, or an answer after the relay gave up: it is acknowledged, then ended.
      if (answeredTag !== undefined || entry.giveUp || closing) {
        hangUp();
        if (answeredTag === undefined) {
          answeredTag = remoteTag ?? "";
          clearTimeout(ringTimer);
          ringing.delete(callId);
          giveBack();
          heard("call");
          conclude({ type: "unanswered", callSid, status: entry.giveUp === "no-answer" ? "no-answer" : "canceled" });
        }
        return;
      }
      answeredTag = remoteTag ?? "";
      answeredAt = Date.now();
      clearTimeout(ringTimer);
      ringing.delete(callId);
      heard("call");
      acks.set(callId, { ack, peer });
      const fail = (why: string): void => {
        hangUp();
        acks.delete(callId);
        giveBack();
        log.warn("SIP: a placed call was answered with audio the relay cannot use", { callSid, why });
        conclude({ type: "unanswered", callSid, status: "failed" });
      };
      const answer = parseSdp(response.body.toString("utf8"));
      if (!answer) return fail("no SDP answer");
      const read = readAnswer({ answer, codecs });
      if ("refused" in read) return fail(read.refused);
      const { plan } = read;
      let codec: MediaCodec;
      try {
        codec = createCodec(plan.codec, Math.min(60, Math.max(10, Math.round(plan.ptime / 10) * 10)), opus);
      } catch (error) {
        return fail(error instanceof Error ? error.message : "codec");
      }
      // From here the call's own release gives back the line and the port.
      holdsLine = false;
      const info: CallInfo = {
        callSid,
        direction: "outbound",
        to: request.to,
        ...(settings.callerId && E164.test(settings.callerId) ? { from: settings.callerId } : {}),
        ...(request.context ? { context: request.context } : {}),
        ...(request.userId ? { userId: request.userId } : {})
      };
      notify({ type: "answered", callSid });
      log.info("SIP call answered", { callSid, codec: plan.codec, ptime: plan.ptime });
      begin({
        callId,
        key: dialogKey(callId, fromTag, dialog.remoteTag),
        dialog,
        peer,
        plan,
        port,
        codec,
        sdp: { ...sdpSession, answer: offer },
        info,
        answered: true,
        ended: (why) => {
          acks.delete(callId);
          conclude({ type: "ended", callSid, reason: why, durationMs: Math.max(0, Date.now() - answeredAt) });
        }
      });
    };

    void (async () => {
      const counts = new Map<string, number>();
      let response: SipResponse | undefined;
      for (let challenges = 0; ; challenges += 1) {
        response = await endpoint.request(entry.invite, peer, {
          onProvisional: (provisional) => {
            if (provisional.status === 100) return;
            entry.provisional = true;
            heard("call");
            // The relay gave up before it could cancel: it can now.
            if (entry.giveUp) cancel(entry);
          },
          onSuccess: success
        });
        if (
          !response ||
          (response.status !== 401 && response.status !== 407) ||
          challenges >= MAX_CHALLENGES ||
          entry.provisional ||
          entry.giveUp
        )
          break;
        const authorization = answerChallenge(response, "INVITE", target, counts);
        if (!authorization) break;
        entry.invite = buildInvite(authorization);
      }
      if (response && response.status >= 200 && response.status < 300) return;
      clearTimeout(ringTimer);
      ringing.delete(callId);
      giveBack();
      if (!response) {
        heard(undefined);
        if (entry.provisional) {
          conclude({ type: "unanswered", callSid, status: entry.giveUp === "shutdown" ? "canceled" : "failed" });
        }
        return;
      }
      const status = unansweredStatus(response.status);
      // The trunk said no to the number, not to the relay: that is what became of a call, as a carrier's callback says.
      const aboutTheNumber = status !== "failed" || entry.provisional;
      heard(aboutTheNumber ? "call" : response);
      if (aboutTheNumber) {
        conclude({
          type: "unanswered",
          callSid,
          status: status === "canceled" && entry.giveUp === "no-answer" ? "no-answer" : status
        });
      }
    })().catch((error: unknown) => {
      log.error("SIP: placing a call failed", { message: error instanceof Error ? error.message : String(error) });
      clearTimeout(ringTimer);
      ringing.delete(callId);
      giveBack();
      heard(undefined);
    });

    const word = await firstWord;
    if (word === "call") {
      log.info("SIP call placed", { callSid });
      return { ok: true, callSid };
    }
    if (!word) {
      log.warn("SIP: the trunk did not answer a call's INVITE", { host: trunk.host });
      return { ok: false, status: 502, carrierStatus: 0, error: "The SIP trunk could not be reached." };
    }
    log.warn("SIP: the trunk refused a call", { status: word.status });
    return {
      ok: false,
      status: 502,
      carrierStatus: word.status,
      error:
        word.status === 401 || word.status === 407
          ? "The SIP trunk refused SIP_USERNAME and SIP_PASSWORD."
          : `The SIP trunk refused the call (SIP ${word.status} ${quotable(word.reason).slice(0, 60)}).`
    };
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
      lateSuccess: (response) => {
        const sent = acks.get(header(response, "call-id") ?? "");
        if (sent) endpoint?.sendStateless(sent.ack, sent.peer);
      },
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
  let registration: Registration | undefined;
  let lookupTimer: NodeJS.Timeout | undefined;
  if (trunk) {
    // The trunk's addresses may send requests from the start, and stay current when its DNS changes.
    const lookUp = (): void => {
      resolveTrunk().catch((error: unknown) => {
        log.warn("SIP: the trunk's address could not be found", {
          host: trunk.host,
          message: error instanceof Error ? error.message : String(error)
        });
      });
    };
    lookUp();
    lookupTimer = setInterval(lookUp, TRUNK_LOOKUP_MS);
    lookupTimer.unref();
    if (trunk.register && trunk.username && trunk.password) {
      registration = startRegistration({
        endpoint,
        domain: trunkDomain,
        uriParams: trunkUriParams,
        username: trunk.username,
        password: trunk.password,
        resolve: resolveTrunk,
        contactUri: (peer) => contactFor(peer.transport).slice(1, -1),
        log,
        ...(options.timers ? { timers: options.timers } : {})
      });
    }
  }

  return {
    activeCalls: () => calls.size,
    // Calls that are ringing hold a line too: they will need it when they are answered.
    hasFreeLine: () => lines < settings.maxCalls,
    placeProblem,
    voicemailProblem,
    placeCall,
    bound: () => [...transportBound],
    registration: () => registration,
    async close() {
      closing = true;
      clearInterval(lookupTimer);
      for (const entry of ringing.values()) {
        entry.giveUp ??= "shutdown";
        cancel(entry);
      }
      for (const call of [...calls.values()]) call.connected?.end("shutdown");
      // The far ends hear the relay hang up before its socket closes, and are not waited on for long.
      if (byes.size > 0) {
        await Promise.race([
          Promise.all([...byes]),
          new Promise((resolve) => setTimeout(resolve, BYE_WAIT_MS).unref())
        ]);
      }
      await registration?.stop();
      await endpoint?.close();
    }
  };
}
