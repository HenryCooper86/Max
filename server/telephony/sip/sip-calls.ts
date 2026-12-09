/**
 * Phone calls over SIP: the relay answers a trunk's or PBX's INVITE, places
 * calls through the trunk, carries the audio over RTP, and runs each call
 * through the same call core as Twilio and Telnyx calls (`connectCall`).
 *
 * Transfers go by REFER, and session timers (RFC 4028) keep a call whose
 * other end vanished from holding a line.
 */

import dns from "node:dns/promises";
import net from "node:net";
import os from "node:os";
import type { Logger } from "../../logger";
import type { OpusFactory } from "../../webrtc/opus";
import {
  connectCall,
  type Briefing,
  type CallInfo,
  type CallLeg,
  type ConnectedCall,
  type OpenSession,
  type TransferOutcome,
  type TransferTarget
} from "../call-core";
import {
  DEFAULT_TRANSFER_PROMPT,
  E164,
  readCallRequest,
  TRANSFER_FAILURES,
  type CallProgress,
  type PlacesCalls
} from "../twilio-calls";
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
import { createRtpPortPool, RtpSession, type RtpCrypto } from "./rtp";
import {
  answerOffer,
  createOffer,
  offerKeys,
  parseSdp,
  readAnswer,
  type AudioPlan,
  type Codec,
  type OfferedKey,
  type SrtpKeys,
  type SrtpPolicy
} from "./sdp";
import {
  allows,
  DEFAULT_SESSION_EXPIRES,
  expireAfterMs,
  MIN_SESSION_EXPIRES,
  readMinSe,
  readSessionExpires,
  refreshAfterMs,
  supports
} from "./session-timer";
import { isPublicAddress, sourceAllowed, type SipSettings } from "./settings";
import type { Timers } from "./transactions";
import { SrtpReceiver, SrtpSender } from "./srtp";
import { createTransport, type ListenOn, type Peer, type TransportName } from "./transport";

const ALLOW = "INVITE, ACK, CANCEL, BYE, OPTIONS, INFO, UPDATE, NOTIFY";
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
/**
 * How long, after the far end accepted a REFER, the relay waits for the NOTIFY that says how the transfer went. A
 * blind transfer goes on without the relay either way, so silence counts as done.
 */
const TRANSFER_NOTIFY_WAIT_MS = 30_000;
/** The longest session interval the relay goes along with when the far end asks for more (two hours). */
const MAX_SESSION_EXPIRES = 7_200;
/** How long a warm transfer rings before the caller goes back to the assistant, as on Twilio. */
const WARM_RING_MS = 25_000;
/** With TELEPHONY_WARM_TRANSFER=confirm: how long the person who picked up has to press a key, once briefed. */
const CONFIRM_MS = 8_000;
/** The ringing a caller hears while a warm transfer rings: one cadence, two seconds on and four off. */
const RINGBACK_MS = 6_000;

export type SipCalls = PlacesCalls & {
  /** What the relay listens on, with the ports the system chose for port 0. */
  bound(): ListenOn[];
  /** Where registration with the trunk stands; absent when SIP_REGISTER is off. */
  registration(): Registration | undefined;
  close(): Promise<void>;
};

type RtpPort = { socket: import("node:dgram").Socket; port: number; release(): void };

/** Where a call's audio, keys and end go: the assistant's session, or a transfer that has the call for now. */
type CallControl = Pick<ConnectedCall, "audio" | "digit" | "played" | "end">;

/** One ringback cadence at 24 kHz: 440 and 480 Hz together for two seconds, then four of silence (North America). */
function ringbackTone(): Buffer {
  const rate = 24_000;
  const tone = Buffer.alloc((RINGBACK_MS / 1000) * rate * 2);
  for (let index = 0; index < 2 * rate; index += 1) {
    const t = index / rate;
    const sample = 3_000 * (Math.sin(2 * Math.PI * 440 * t) + Math.sin(2 * Math.PI * 480 * t));
    tone.writeInt16LE(Math.round(sample), index * 2);
  }
  return tone;
}

/** Caller audio as the other leg of a joined call plays it: PCM16 from 16 kHz to 24 kHz, by linear interpolation. */
class Upsampler16to24 {
  private previous = 0;

  process(pcm16k: Buffer): Buffer {
    const samples = Math.floor(pcm16k.length / 2);
    // Each two samples in give three out: at 0, 2/3 and 4/3 of the way from the sample before.
    const out = Buffer.alloc(Math.floor(samples / 2) * 6);
    let previous = this.previous;
    let at = 0;
    for (let index = 0; index + 1 < samples; index += 2) {
      const first = pcm16k.readInt16LE(index * 2);
      const second = pcm16k.readInt16LE(index * 2 + 2);
      out.writeInt16LE(Math.round(previous + ((first - previous) * 2) / 3), at);
      out.writeInt16LE(Math.round(first + (second - first) / 3), at + 2);
      out.writeInt16LE(second, at + 4);
      at += 6;
      previous = second;
    }
    this.previous = previous;
    return out;
  }
}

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
  /** The SRTP contexts in use, when the audio is encrypted. */
  crypto: RtpCrypto | undefined;
  releasePort(): void;
  connected: ConnectedCall | undefined;
  /** A warm transfer has the call's audio, keys and end for now, in place of `connected`. */
  route: CallControl | undefined;
  /** Where the assistant's voice goes in place of this call's own audio: the person a warm transfer reached, or nowhere. */
  voice: RtpSession | null | undefined;
  /** A warm transfer of this call is under way: it stops when the call does. */
  warm: { abort(): void } | undefined;
  /** Joined to another call by a warm transfer: the join, not the assistant, ends it. */
  bridged: boolean;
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
  /** The far end's Allow lists UPDATE, so a refresh need not be a re-INVITE. */
  remoteAllowsUpdate: boolean;
  /** RFC 4028: the session's interval, and whether the relay is the one that refreshes it. */
  sessionTimer: { seconds: number; local: boolean; handle?: NodeJS.Timeout } | undefined;
  /** A re-INVITE the relay sent is under way: one from the far end meanwhile gets 491. */
  reinviting: boolean;
  /** A REFER was sent: NOTIFYs about it are taken. */
  referred: boolean;
  /** A transfer asked with REFER, until the far end says how it went. */
  transfer: { accepted: boolean; settle(outcome: TransferOutcome): void } | undefined;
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
  /** The shortest session interval accepted, in seconds; RFC 4028 says 90. Tests shorten it. */
  minSessionExpires?: number;
  /** How long a warm transfer waits for the key press that takes the call. Tests shorten it. */
  confirmTimeoutMs?: number;
}): Promise<SipCalls> {
  const { settings, log } = options;
  const minSe = options.minSessionExpires ?? MIN_SESSION_EXPIRES;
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
  const plainTransports = [
    ...new Set(settings.listen.filter((where) => where.transport !== "tls").map((where) => where.transport))
  ];
  if (isPublicAddress(localAddress) && plainTransports.length > 0) {
    log.warn(
      `SIP listens on a public address over ${plainTransports.join(" and ")}: calls that use it cross the internet unencrypted. Use a tls: address with SIP_SRTP, or restrict SIP_ALLOWED_SOURCES to your trunk.`
    );
  }
  if (settings.srtp === "off" && settings.listen.some((where) => where.transport === "tls")) {
    log.warn("SIP_SRTP=off: calls over TLS have their signalling encrypted, but not their audio.");
  }
  /** What a call whose signalling came over `transport` may do about encryption: SDES keys go only over TLS. */
  const srtpPolicy = (transport: TransportName): SrtpPolicy => ({
    allowed: settings.srtp !== "off" && transport === "tls",
    required: settings.srtp === "required"
  });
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
  const trunkUriParams = trunk && trunk.transport !== "udp" ? `;transport=${trunk.transport}` : "";
  const trunkPort = trunk ? (trunk.port ?? (trunk.transport === "tls" ? 5061 : 5060)) : 5060;
  /** The trunk's addresses, as last looked up: they may send requests as if listed in SIP_ALLOWED_SOURCES. */
  let trunkAddresses = new Set<string>();
  const resolveTrunk = async (): Promise<Peer | undefined> => {
    if (!trunk) return undefined;
    const addresses = net.isIP(trunk.host)
      ? [trunk.host]
      : (await dns.lookup(trunk.host, { all: true })).map((found) => found.address);
    const kept = addresses.slice(0, 32);
    if (kept.length > 0) trunkAddresses = new Set(kept);
    const family = localAddress.includes(":") ? 6 : 4;
    const address = kept.find((candidate) => net.isIP(candidate) === family) ?? kept[0];
    return address ? { transport: trunk.transport, address, port: trunkPort } : undefined;
  };
  const cryptoFor = (keys: SrtpKeys): RtpCrypto => ({
    sender: new SrtpSender(keys.suite, keys.local),
    receiver: new SrtpReceiver(keys.suite, keys.remote)
  });
  const plainAddress = (address: string): string =>
    address.startsWith("::ffff:") && address.includes(".") ? address.slice(7) : address;

  const calls = new Map<string, SipCall>();
  const byCallId = new Map<string, SipCall>();
  /** Lines taken, counted from the INVITE's arrival (or a placed call's) so two at once cannot both take the last one. */
  let lines = 0;
  /** Set by close(): no new calls are placed. */
  let closing = false;

  /** Whether `address` may send requests at all: an allowed source, the trunk, or the far end of a call. */
  const mayConnect = (raw: string): boolean => {
    const address = plainAddress(raw);
    if (sourceAllowed(settings, address) || trunkAddresses.has(address)) return true;
    // The far end of a call the relay placed may answer from another address than the trunk's: its BYE must arrive.
    return [...calls.values()].some(
      (call) => plainAddress(call.peer.address) === address || call.remoteHost === address
    );
  };
  /** A token bucket per source address. */
  const buckets = new Map<string, { tokens: number; at: number }>();
  const allowed = (peer: Peer): boolean => {
    if (!mayConnect(peer.address)) return false;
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

  const control = (call: SipCall): CallControl | undefined => call.route ?? call.connected;

  /** Frees what the call holds. Sends BYE when the relay ends a call that was answered. */
  const release = (call: SipCall): void => {
    if (call.released) return;
    call.released = true;
    call.warm?.abort();
    if (call.sessionTimer?.handle) clearTimeout(call.sessionTimer.handle);
    acks.delete(call.callId);
    // The far end hung up after it took the REFER: it has the call now, which is what a transfer is.
    if (call.transfer?.accepted) call.transfer.settle({ ok: true, status: 202 });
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
    remoteAllowsUpdate: boolean;
    sessionTimer: { seconds: number; local: boolean } | undefined;
    ended(why: string, transferPending: boolean): void;
    outcome?(reason: string): void;
    /** False for the call a warm transfer places: it has no session of its own. */
    session?: false;
  }): SipCall => {
    const { info, plan } = parts;
    let call: SipCall | undefined = undefined;
    const crypto = plan.srtp ? cryptoFor(plan.srtp) : undefined;
    const rtp = new RtpSession({
      ...(crypto ? { crypto } : {}),
      socket: parts.port.socket,
      remote: plan.remote,
      signallingAddress: parts.peer.address,
      payloadType: plan.payloadType,
      ...(plan.dtmfPayloadType !== undefined ? { dtmfPayloadType: plan.dtmfPayloadType } : {}),
      codec: parts.codec,
      ptime: plan.ptime,
      onAudio: (pcm) => {
        const to = call && control(call);
        if (!call || !to) return;
        let pending = call.carry.length > 0 ? Buffer.concat([call.carry, pcm]) : pcm;
        while (pending.length >= FRAME_BYTES) {
          to.audio(Buffer.from(pending.subarray(0, FRAME_BYTES)));
          pending = pending.subarray(FRAME_BYTES);
        }
        call.carry = Buffer.from(pending);
      },
      onDigit: (digit) => {
        if (!call) return;
        call.digits += 1;
        control(call)?.digit(digit);
      },
      onPlayed: (name) => {
        if (call) control(call)?.played(name);
      },
      onSilence: () => {
        log.info("SIP call silent; hanging up", { callSid: info.callSid });
        if (call) control(call)?.end("silence");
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
      crypto,
      releasePort: () => parts.port.release(),
      connected: undefined,
      route: undefined,
      voice: undefined,
      warm: undefined,
      bridged: false,
      sdp: parts.sdp,
      remoteEnded: false,
      answered: parts.answered,
      released: false,
      carry: Buffer.alloc(0),
      digits: 0,
      remoteHost: remoteHost && net.isIP(remoteHost) ? remoteHost : undefined,
      remoteAllowsUpdate: parts.remoteAllowsUpdate,
      sessionTimer: parts.sessionTimer ? { ...parts.sessionTimer } : undefined,
      reinviting: false,
      referred: false,
      transfer: undefined
    };
    const live = call;
    calls.set(live.key, live);
    byCallId.set(live.callId, live);
    if (parts.session === false) {
      armSessionTimer(live);
      return live;
    }

    /** Where the assistant is heard: the caller, or during a warm transfer the person it reached, or nobody. */
    const voice = (): RtpSession | null => (live.voice === undefined ? live.rtp : live.voice);
    const leg: CallLeg = {
      play: (pcm24k) => voice()?.play(pcm24k),
      clear: () => voice()?.clear(),
      drain: (name) => {
        const to = voice();
        if (to) to.mark(name);
        else queueMicrotask(() => live.connected?.played(name));
      },
      transfer: (target, _resume, briefing) =>
        briefing ? warmTransfer(live, target, briefing) : transferCall(live, target.destination)
    };
    live.connected = connectCall({
      call: info,
      leg,
      log,
      openSession: options.openSession,
      ...(options.language ? { language: options.language } : {}),
      // Warm transfers are joined by the relay; others are REFERs the trunk or PBX carries out.
      ...(settings.transferTargets.size > 0
        ? { transfers: { targets: settings.transferTargets, warm: Boolean(settings.warmTransfer && trunk) } }
        : {}),
      hooks: {
        // A call joined to another by a warm transfer outlives its session: the join ends it.
        release: () => {
          if (live.bridged) live.connected = undefined;
          else release(live);
        },
        ended: (why, transferPending) => parts.ended(why, transferPending),
        outcome: (reason) => parts.outcome?.(reason)
      }
    });
    armSessionTimer(live);
    return live;
  };

  /** Hands the call to `destination` with REFER (RFC 3515), and hears how it went from the NOTIFYs that follow. */
  const transferCall = (call: SipCall, destination: string): Promise<TransferOutcome> => {
    if (!endpoint || call.released || call.transfer) return Promise.resolve({ ok: false, status: 0 });
    // A number goes where the call's own requests go: the trunk, or the PBX the call came from.
    const referTo = E164.test(destination)
      ? trunk
        ? `sip:${destination}@${trunkDomain}${trunkUriParams}`
        : `sip:${destination}@${hostPart(call.peer.address)}:${call.peer.port}${call.peer.transport === "udp" ? "" : `;transport=${call.peer.transport}`}`
      : destination;
    call.referred = true;
    return new Promise<TransferOutcome>((resolve) => {
      let wait: NodeJS.Timeout | undefined;
      const pending: NonNullable<SipCall["transfer"]> = {
        accepted: false,
        settle(outcome) {
          if (call.transfer !== pending) return;
          call.transfer = undefined;
          clearTimeout(wait);
          resolve(outcome);
        }
      };
      call.transfer = pending;
      const send = async (challenges: number, authorization?: [string, string]): Promise<void> => {
        const refer = dialogRequest(call.dialog, "REFER", {
          via: viaFor(call.peer),
          contact: contactFor(call.peer.transport),
          headers: [
            ["refer-to", `<${referTo}>`],
            ["referred-by", `<${call.dialog.localUri}>`],
            ...(authorization ? [authorization] : [])
          ]
        });
        const response = await endpoint!.request(refer, call.peer);
        if (response && (response.status === 401 || response.status === 407) && challenges < MAX_CHALLENGES) {
          const answer = answerChallenge(response, "REFER", refer.uri, new Map());
          if (answer) return send(challenges + 1, answer);
        }
        if (!response || response.status >= 300) {
          pending.settle({ ok: false, status: response?.status ?? 0 });
          return;
        }
        pending.accepted = true;
        // The far end ended the call while it was asked: it has taken the call away, which is the transfer.
        if (call.released) {
          pending.settle({ ok: true, status: response.status });
          return;
        }
        wait = setTimeout(() => pending.settle({ ok: true, status: response.status }), TRANSFER_NOTIFY_WAIT_MS);
        wait.unref();
      };
      send(0).catch(() => pending.settle({ ok: false, status: 0 }));
    });
  };

  /**
   * Joins two calls: what each side says is played to the other. The
   * relay stays on the audio path until either hangs up, then ends the other.
   */
  const join = (caller: SipCall, taker: SipCall): void => {
    let over = false;
    const finish = (reason?: string): void => {
      if (over) return;
      over = true;
      caller.route = undefined;
      taker.route = undefined;
      log.info("SIP transferred call ended", {
        callSid: caller.callId.slice(0, MAX_ID_CHARS),
        reason: reason ?? "caller"
      });
      release(caller);
      release(taker);
    };
    const side = (to: SipCall): CallControl => {
      const upsampler = new Upsampler16to24();
      return {
        audio: (frame) => to.rtp.play(upsampler.process(frame)),
        digit: () => undefined,
        played: () => undefined,
        end: finish
      };
    };
    caller.bridged = true;
    taker.bridged = true;
    caller.voice = null;
    caller.rtp.clear();
    taker.rtp.clear();
    caller.route = side(taker);
    taker.route = side(caller);
  };

  /**
   * A warm transfer: the relay calls the destination through the trunk while
   * the caller hears ringing, the assistant briefs whoever picks up, and the
   * two calls are joined. When nobody takes it, the caller is still with the
   * assistant, which is told why.
   */
  const warmTransfer = (call: SipCall, target: TransferTarget, briefing: Briefing): Promise<TransferOutcome> => {
    if (!endpoint || call.released || call.transfer || call.warm) return Promise.resolve({ ok: false, status: 0 });
    const callSid = call.callId.slice(0, MAX_ID_CHARS);
    const confirm = settings.warmTransfer === "confirm";
    const session = call.connected;
    const stop = new AbortController();
    let taker: SipCall | undefined;
    let state: "ringing" | "briefing" | "waiting" | "done" = "ringing";
    let confirmTimer: NodeJS.Timeout | undefined;
    const tone = ringbackTone();
    const ring = (): void => call.rtp.play(tone);
    ring();
    const ringback = setInterval(ring, RINGBACK_MS);
    ringback.unref();
    // The caller waits: the assistant hears silence from them meanwhile, and their keys are not its business.
    const silence = Buffer.alloc(FRAME_BYTES);
    /** Why the caller's side ended, when it did during the transfer. */
    let endedFor: string | undefined;
    call.route = {
      audio: () => session?.audio(silence),
      digit: () => undefined,
      played: (name) => session?.played(name),
      end: (reason) => {
        endedFor = reason;
        if (session) session.end(reason);
        else release(call);
      }
    };
    // Nobody hears the assistant until someone picks up.
    call.voice = null;

    return new Promise<TransferOutcome>((resolve) => {
      const settle = (outcome: TransferOutcome): void => {
        state = "done";
        clearTimeout(confirmTimer);
        clearInterval(ringback);
        call.warm = undefined;
        resolve(outcome);
      };
      const fail = (why: string, status = 0): void => {
        if (state === "done") return;
        stop.abort();
        if (taker && !taker.released) {
          // What the assistant was still saying to them is dropped, and the briefing hears that it is over.
          taker.rtp.clear();
          release(taker);
        }
        if (!call.released) {
          call.route = undefined;
          call.voice = undefined;
          call.rtp.clear();
        }
        log.info("SIP warm transfer not taken", { callSid, why });
        settle({ ok: false, status, why });
      };
      const accept = (): void => {
        if (state === "done" || !taker || taker.released || call.released) return;
        log.info("SIP transfer answered", { callSid, status: 200, warm: true });
        settle({ ok: true, status: 200 });
        join(call, taker);
      };
      call.warm = {
        abort: () => fail(!endedFor || endedFor === "caller" ? "the caller hung up" : `the call ended (${endedFor})`)
      };

      const answered = (placed: SipCall): void => {
        if (state !== "ringing") {
          release(placed);
          return;
        }
        taker = placed;
        state = "briefing";
        placed.route = {
          // What they say before they take the call is not for the assistant: an answering machine would talk to it.
          audio: () => undefined,
          digit: () => {
            if (confirm) accept();
          },
          played: (name) => session?.played(name),
          end: () => fail("the person who answered hung up before taking the call")
        };
        call.voice = placed.rtp;
        void briefing
          .brief(confirm ? { askForKey: settings.transferPrompt ?? DEFAULT_TRANSFER_PROMPT } : {})
          .then((spoke) => {
            if (state !== "briefing") return;
            if (!confirm) return accept();
            // Nobody asked them for the key press, so none is waited for.
            if (!spoke) return fail("the person who answered could not be asked to take the call");
            state = "waiting";
            confirmTimer = setTimeout(
              () => fail("nobody pressed a key to take the call"),
              options.confirmTimeoutMs ?? CONFIRM_MS
            );
            confirmTimer.unref();
          });
      };

      dial(
        { to: target.destination },
        (progress) => {
          if (progress.type === "unanswered") fail(TRANSFER_FAILURES[progress.status] ?? "nobody took the call");
        },
        { signal: stop.signal, answered }
      )
        .then((placed) => {
          if (placed.ok) return;
          fail(
            placed.status === 429 ? "every line of the relay is busy" : (TRANSFER_FAILURES.failed ?? "the call failed"),
            "carrierStatus" in placed ? (placed.carrierStatus ?? 0) : 0
          );
        })
        .catch(() => fail(TRANSFER_FAILURES.failed ?? "the call failed"));
    });
  };

  /** A NOTIFY about the relay's REFER: its body is the status line of the transfer's call (message/sipfrag). */
  const referNotify = (incoming: Incoming, call: SipCall): void => {
    const { request } = incoming;
    const event = (header(request, "event") ?? "").split(";")[0]!.trim().toLowerCase();
    if (event !== "refer") {
      incoming.respond(489, { headers: [["allow-events", "refer"]] });
      return;
    }
    if (!call.referred) {
      incoming.respond(481);
      return;
    }
    incoming.respond(200);
    const status = Number(/^\s*SIP\/2\.0\s+(\d{3})\b/.exec(request.body.toString("utf8"))?.[1]);
    if (!call.transfer || !Number.isInteger(status) || status < 200) return;
    log.info("SIP transfer answered", { callSid: call.callId.slice(0, MAX_ID_CHARS), status });
    call.transfer.settle({ ok: status < 300, status });
  };

  /** Sets the call's session timer going again: a refresh is due, or the session runs out. */
  const armSessionTimer = (call: SipCall): void => {
    const timer = call.sessionTimer;
    if (!timer || call.released) return;
    if (timer.handle) clearTimeout(timer.handle);
    timer.handle = setTimeout(
      () => {
        if (timer.local) void refreshSession(call);
        else {
          log.warn("SIP session expired without a refresh; hanging up", {
            callSid: call.callId.slice(0, MAX_ID_CHARS)
          });
          control(call)?.end("network");
        }
      },
      timer.local ? refreshAfterMs(timer.seconds) : expireAfterMs(timer.seconds)
    );
    timer.handle.unref();
  };

  /** The relay refreshes the session: an UPDATE when the far end takes one, else a re-INVITE with the same SDP. */
  /**
   * The far end's answer to a re-INVITE of the relay's: an encrypted call takes the key it names (RFC 4568 lets either
   * side change its key), so its audio keeps opening.
   */
  const followAnswer = (call: SipCall, body: Buffer): void => {
    const keys = call.plan.srtp;
    if (!keys || !call.crypto || body.length === 0) return;
    const answer = parseSdp(body.toString("utf8"));
    const tag = Number(/^a=crypto:(\d+) /m.exec(call.sdp.answer)?.[1]);
    const read = answer
      ? readAnswer({ answer, codecs, srtp: [{ tag, suite: keys.suite, material: keys.local }] })
      : { refused: "The SDP could not be read" };
    if ("refused" in read || !read.plan.srtp) {
      log.warn("SIP: a re-INVITE's answer did not keep the call's keys", {
        callSid: call.callId.slice(0, MAX_ID_CHARS),
        why: "refused" in read ? read.refused : "no keys"
      });
      return;
    }
    const remote = read.plan.srtp.remote;
    if (remote.equals(keys.remote)) return;
    call.crypto = { sender: call.crypto.sender, receiver: new SrtpReceiver(keys.suite, remote) };
    call.plan = { ...call.plan, srtp: { ...keys, remote } };
    call.rtp.update({ crypto: call.crypto });
  };

  const refreshSession = async (call: SipCall): Promise<void> => {
    const timer = call.sessionTimer;
    if (!timer || call.released || !endpoint) return;
    const retry = (ms: number): void => {
      if (timer.handle) clearTimeout(timer.handle);
      timer.handle = setTimeout(() => void refreshSession(call), ms);
      timer.handle.unref();
    };
    // A re-INVITE of the far end's is under way, or one of ours: try again shortly.
    if (call.reinviting) return retry(2_000);
    const method = call.remoteAllowsUpdate ? "UPDATE" : "INVITE";
    const request = dialogRequest(call.dialog, method, {
      via: viaFor(call.peer),
      contact: contactFor(call.peer.transport),
      headers: [
        ["session-expires", `${timer.seconds};refresher=uac`],
        ["min-se", String(minSe)],
        ["supported", "timer"],
        ...(method === "INVITE"
          ? ([
              ["allow", ALLOW],
              ["content-type", "application/sdp"]
            ] as SipHeaders)
          : [])
      ],
      ...(method === "INVITE" ? { body: Buffer.from(call.sdp.answer) } : {})
    });
    const seq = parseCSeq(header(request, "cseq") ?? "")?.seq ?? 0;
    call.reinviting = method === "INVITE";
    const response = await endpoint.request(
      request,
      call.peer,
      method === "INVITE"
        ? {
            onSuccess: (ok) => {
              const ack = dialogRequest(call.dialog, "ACK", {
                via: viaFor(call.peer),
                contact: contactFor(call.peer.transport),
                seq
              });
              endpoint?.sendStateless(ack, call.peer);
              acks.set(call.callId, { ack, peer: call.peer });
              refreshTarget(call.dialog, ok);
              followAnswer(call, ok.body);
            }
          }
        : {}
    );
    call.reinviting = false;
    if (call.released || call.sessionTimer !== timer) return;
    if (!response || response.status === 481 || response.status === 408) {
      log.warn("SIP session refresh failed; hanging up", {
        callSid: call.callId.slice(0, MAX_ID_CHARS),
        status: response?.status ?? 0
      });
      control(call)?.end("network");
      return;
    }
    if (response.status === 422) {
      // Session Interval Too Small: ask again with what the far end wants, within reason.
      const least = readMinSe(response);
      if (least && least > timer.seconds && least <= MAX_SESSION_EXPIRES) timer.seconds = least;
      return retry(1_000);
    }
    if (response.status === 491) return retry(2_000 + Math.floor(Math.random() * 2_000));
    if (response.status >= 200 && response.status < 300) {
      const granted = readSessionExpires(response);
      if (!granted) {
        // The far end dropped the timer: nothing to refresh, and nothing to expire.
        call.sessionTimer = undefined;
        return;
      }
      timer.seconds = granted.seconds;
      // The relay sent this request, so it is the UAC here.
      timer.local = (granted.refresher ?? "uac") === "uac";
    }
    // Any other refusal leaves the session as it was: the next try comes at the next half interval.
    armSessionTimer(call);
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
    const unsupported = required.filter((option) => option !== "timer");
    if (unsupported.length > 0) {
      incoming.respond(420, { toTag: newTag(), headers: [["unsupported", unsupported.join(", ")]] });
      return;
    }
    const askedTimer = readSessionExpires(request);
    if (askedTimer && askedTimer.seconds < minSe) {
      incoming.respond(422, { toTag: newTag(), headers: [["min-se", String(minSe)]] });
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
      session: sdpSession,
      srtp: srtpPolicy(peer.transport)
    });
    if ("refused" in answered) {
      log.info("SIP: refused a call's audio", {
        why: answered.refused,
        transport: peer.transport,
        srtp: settings.srtp,
        ...(peer.transport !== "tls" && /SAVP/.test(answered.refused) && settings.srtp !== "off"
          ? { hint: "encrypted audio needs SIP over TLS (a tls: address in SIP_LISTEN)" }
          : {})
      });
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

    // A caller that supports timers refreshes when it asks to, or by default; one that does not cannot, so the relay does.
    const callerTimers = supports(request, "timer");
    const refresher = callerTimers ? (askedTimer?.refresher ?? "uac") : "uas";
    const timerHeaders: SipHeaders = askedTimer
      ? [
          ["session-expires", `${askedTimer.seconds};refresher=${refresher}`],
          ...(callerTimers ? ([["require", "timer"]] as SipHeaders) : [])
        ]
      : [];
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
      remoteAllowsUpdate: allows(request, "UPDATE"),
      sessionTimer: askedTimer ? { seconds: askedTimer.seconds, local: refresher === "uas" } : undefined,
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
      headers: [...sdpHeaders(peer.transport), ...timerHeaders],
      body: Buffer.from(answered.answer)
    });
    log.info("SIP call answered", {
      callSid: info.callSid,
      codec: plan.codec,
      ptime: plan.ptime,
      transport: peer.transport,
      encrypted: plan.srtp !== undefined
    });
  };

  /**
   * A re-INVITE or UPDATE: the other end moved, put the call on hold, changed codec, or refreshed the session. Any of
   * them refreshes the session timer.
   */
  const renegotiate = (incoming: Incoming, call: SipCall): void => {
    const { request } = incoming;
    // An encrypted call's SDP carries its keys: it is exchanged over TLS only, whatever transport the far end tries.
    if (
      call.plan.srtp &&
      incoming.peer.transport !== "tls" &&
      (request.method === "INVITE" || request.body.length > 0)
    ) {
      incoming.respond(488, { headers: [["warning", '399 max "an encrypted call\'s SDP goes over TLS only"']] });
      return;
    }
    // Both sides sent a re-INVITE at once: the relay's goes on, and the far end tries again (RFC 3261 section 14.2).
    if (request.method === "INVITE" && call.reinviting) {
      incoming.respond(491);
      return;
    }
    const asked = readSessionExpires(request);
    if (asked && asked.seconds < minSe) {
      incoming.respond(422, { headers: [["min-se", String(minSe)]] });
      return;
    }
    refreshTarget(call.dialog, request);
    if (headerValues(request, "allow").length > 0) call.remoteAllowsUpdate = allows(request, "UPDATE");
    if (asked) {
      // The far end sent this request, so it is the UAC: it refreshes unless it hands that to the relay.
      const refresher = supports(request, "timer") ? (asked.refresher ?? "uac") : "uas";
      call.sessionTimer = { seconds: asked.seconds, local: refresher === "uas", handle: call.sessionTimer?.handle };
    }
    armSessionTimer(call);
    const timerHeaders = (): SipHeaders =>
      call.sessionTimer
        ? [
            ["session-expires", `${call.sessionTimer.seconds};refresher=${call.sessionTimer.local ? "uas" : "uac"}`],
            ...(supports(request, "timer") ? ([["require", "timer"]] as SipHeaders) : [])
          ]
        : [];
    const respondWithSdp = (): void => {
      call.sdp.version += 1;
      const answer = call.sdp.answer.replace(/^(o=\S+ \S+ )\d+/m, `$1${call.sdp.version}`);
      call.sdp.answer = answer;
      incoming.respond(200, {
        headers: [...sdpHeaders(call.peer.transport), ...timerHeaders()],
        body: Buffer.from(answer)
      });
    };
    if (request.body.length === 0) {
      // No offer: a refresh. A re-INVITE without one asks for the relay's offer, which is what it last sent.
      if (request.method === "INVITE") respondWithSdp();
      else incoming.respond(200, { headers: [["contact", contactFor(call.peer.transport)], ...timerHeaders()] });
      return;
    }
    const offer = parseSdp(request.body.toString("utf8"));
    const port = Number(/^m=audio (\d+)/m.exec(call.sdp.answer)?.[1]);
    // The codec in use is kept when it is still offered; another one the relay takes is switched to.
    const answered = offer
      ? answerOffer({
          offer,
          codecs: [call.plan.codec, ...codecs.filter((codec) => codec !== call.plan.codec)],
          local: { address: localAddress, port },
          session: { id: call.sdp.id, version: call.sdp.version + 1 },
          // The call stays as it started: encrypted audio is not dropped, and plain audio is not changed mid-call.
          srtp: {
            allowed: call.plan.srtp !== undefined,
            required: call.plan.srtp !== undefined,
            ...(call.plan.srtp ? { current: call.plan.srtp } : {})
          }
        })
      : { refused: "The SDP could not be read" };
    if ("refused" in answered) {
      incoming.respond(488, { headers: [["warning", `399 max "${quotable(answered.refused)}"`]] });
      return;
    }
    const { plan } = answered;
    const changed =
      plan.codec !== call.plan.codec ||
      plan.payloadType !== call.plan.payloadType ||
      plan.dtmfPayloadType !== call.plan.dtmfPayloadType ||
      plan.ptime !== call.plan.ptime;
    let media: Parameters<RtpSession["update"]>[0]["media"];
    if (changed) {
      try {
        media = {
          payloadType: plan.payloadType,
          ...(plan.dtmfPayloadType !== undefined ? { dtmfPayloadType: plan.dtmfPayloadType } : {}),
          codec: createCodec(plan.codec, Math.min(60, Math.max(10, Math.round(plan.ptime / 10) * 10)), opus),
          ptime: plan.ptime
        };
      } catch (error) {
        incoming.respond(488, {
          headers: [["warning", `399 max "${quotable(error instanceof Error ? error.message : "codec")}"`]]
        });
        return;
      }
      log.info("SIP call changed codec", {
        callSid: call.callId.slice(0, MAX_ID_CHARS),
        codec: plan.codec,
        ptime: plan.ptime
      });
    }
    // New keys from either side take over from the next packet; a side whose key stayed keeps its counters.
    let crypto: RtpCrypto | undefined;
    const before = call.plan.srtp;
    if (before && plan.srtp && call.crypto) {
      const sameSuite = before.suite === plan.srtp.suite;
      const sender =
        sameSuite && before.local.equals(plan.srtp.local)
          ? call.crypto.sender
          : new SrtpSender(plan.srtp.suite, plan.srtp.local);
      const receiver =
        sameSuite && before.remote.equals(plan.srtp.remote)
          ? call.crypto.receiver
          : new SrtpReceiver(plan.srtp.suite, plan.srtp.remote);
      if (sender !== call.crypto.sender || receiver !== call.crypto.receiver) crypto = { sender, receiver };
    }
    call.sdp.version += 1;
    call.sdp.answer = answered.answer;
    call.plan = plan;
    if (crypto) call.crypto = crypto;
    call.rtp.update({
      remote: plan.remote,
      held: plan.direction === "recvonly" || plan.direction === "inactive",
      ...(media ? { media } : {}),
      ...(crypto ? { crypto } : {})
    });
    incoming.respond(200, {
      headers: [...sdpHeaders(call.peer.transport), ...timerHeaders()],
      body: Buffer.from(answered.answer)
    });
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
      control(call)?.digit(digit.toUpperCase());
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
        control(call)?.end("caller");
        return;
      case "INVITE":
      case "UPDATE":
        renegotiate(incoming, call);
        return;
      case "INFO":
        info(incoming, call);
        return;
      case "NOTIFY":
        referNotify(incoming, call);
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
  const placeProblem = (): string | undefined => {
    if (!trunk) return "Set SIP_TRUNK to place calls over SIP (and SIP_USERNAME and SIP_PASSWORD if it asks).";
    // Encrypted audio needs TLS to carry its keys: with a plain trunk every call would go out unencrypted.
    if (settings.srtp === "required" && trunk.transport !== "tls")
      return "SIP_SRTP=required needs a TLS trunk (sips: or ;transport=tls), so no call is placed.";
    return undefined;
  };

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
    return dial(read.request, watch);
  };

  /** The call a warm transfer places: it rings for less, has no session, and is handed over once answered. */
  type TransferLeg = {
    /** The transfer is off: a call still ringing is cancelled, one that answers is hung up. */
    signal: AbortSignal;
    answered(call: SipCall): void;
  };

  /** Places a call through the trunk to `request.to`: a number, or a `sip:` address the trunk routes. */
  const dial = async (
    request: { to: string; context?: string; userId?: string },
    watch: Parameters<PlacesCalls["placeCall"]>[2],
    transferLeg?: TransferLeg
  ): ReturnType<PlacesCalls["placeCall"]> => {
    const notReady = placeProblem();
    if (notReady || !trunk || !endpoint) return { ok: false, status: 503, error: notReady ?? "SIP is not running." };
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
    if (!peer || transferLeg?.signal.aborted) {
      lines -= 1;
      if (peer) return { ok: false, status: 503, error: "The transfer was given up." };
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
    if (transferLeg?.signal.aborted) {
      giveBack();
      return { ok: false, status: 503, error: "The transfer was given up." };
    }

    const callId = newCallId();
    const callSid = callId.slice(0, MAX_ID_CHARS);
    const fromTag = newTag();
    const fromUser = settings.callerId ?? trunk.username ?? contactUser;
    const named = request.to.startsWith("sip:");
    const target = named ? request.to : `sip:${request.to}@${trunkDomain}${trunkUriParams}`;
    const sdpSession = { id: String(Math.floor(Math.random() * 1e12)), version: 1 };
    const policy = srtpPolicy(peer.transport);
    /** The keys the INVITE offers; dropped when the trunk refuses encrypted audio and it is optional. */
    let offered: OfferedKey[] | undefined = policy.allowed ? offerKeys() : undefined;
    const offerFor = (keys: OfferedKey[] | undefined): string =>
      createOffer({
        codecs,
        local: { address: localAddress, port: port.port },
        session: sdpSession,
        ...(keys ? { srtp: keys } : {})
      });
    let offer = offerFor(offered);
    let seq = 0;
    let sessionSeconds = DEFAULT_SESSION_EXPIRES;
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
          ["to", named ? `<${request.to}>` : `<sip:${request.to}@${trunkDomain}>`],
          ["call-id", callId],
          ["cseq", `${seq} INVITE`],
          ["contact", contactFor(peer.transport)],
          ["allow", ALLOW],
          ["supported", "replaces, timer"],
          ["session-expires", String(sessionSeconds)],
          ["min-se", String(minSe)],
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
    const ringFor = options.ringTimeoutMs ?? RING_TIMEOUT_MS;
    const ringTimer = setTimeout(
      () => {
        entry.giveUp ??= "no-answer";
        cancel(entry);
      },
      transferLeg ? Math.min(ringFor, WARM_RING_MS) : ringFor
    );
    ringTimer.unref();
    transferLeg?.signal.addEventListener("abort", () => {
      if (!ringing.has(callId)) return;
      entry.giveUp ??= "no-answer";
      cancel(entry);
    });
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
      const read = readAnswer({ answer, codecs, ...(offered ? { srtp: offered } : {}) });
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
      const finished = (why: string): void =>
        conclude({ type: "ended", callSid, reason: why, durationMs: Math.max(0, Date.now() - answeredAt) });
      log.info("SIP call answered", {
        callSid,
        codec: plan.codec,
        ptime: plan.ptime,
        transport: peer.transport,
        encrypted: plan.srtp !== undefined
      });
      const placed = begin({
        ...(transferLeg ? { session: false as const } : {}),
        callId,
        key: dialogKey(callId, fromTag, dialog.remoteTag),
        dialog,
        peer,
        plan,
        port,
        codec,
        // A later re-offer names only the key the trunk took, so it cannot pick the other one.
        sdp: ((): SipCall["sdp"] => {
          const taken = plan.srtp ? offered?.filter((key) => key.material === plan.srtp!.local) : undefined;
          if (!taken?.length) return { ...sdpSession, answer: offer };
          const session = { id: sdpSession.id, version: sdpSession.version + 1 };
          const answer = createOffer({
            codecs,
            local: { address: localAddress, port: port.port },
            session,
            srtp: taken
          });
          return { ...session, answer };
        })(),
        info,
        answered: true,
        remoteAllowsUpdate: allows(response, "UPDATE"),
        sessionTimer: ((): { seconds: number; local: boolean } | undefined => {
          const granted = readSessionExpires(response);
          // The relay sent the INVITE, so it is the UAC: it refreshes unless the trunk took that on.
          return granted ? { seconds: granted.seconds, local: (granted.refresher ?? "uac") === "uac" } : undefined;
        })(),
        ended: (why, transferPending) => {
          // During a transfer, how the call really ended comes through outcome.
          if (!transferPending) finished(why);
        },
        outcome: (reason) => finished(reason)
      });
      transferLeg?.answered(placed);
    };

    void (async () => {
      const counts = new Map<string, number>();
      let response: SipResponse | undefined;
      let lastAuthorization: [string, string] | undefined;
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
        if (!response || challenges >= MAX_CHALLENGES || entry.provisional || entry.giveUp) break;
        if (response.status === 488 && offered && !policy.required) {
          // Not Acceptable Here: the trunk takes plain audio only. The signalling stays encrypted.
          log.info("SIP: the trunk refused encrypted audio; calling with plain audio", { callSid });
          offered = undefined;
          offer = offerFor(undefined);
          entry.invite = buildInvite(lastAuthorization);
          continue;
        }
        if (response.status === 422) {
          // Session Interval Too Small: ask again for what the trunk wants, within reason.
          const least = readMinSe(response);
          if (!least || least <= sessionSeconds || least > MAX_SESSION_EXPIRES) break;
          sessionSeconds = least;
          entry.invite = buildInvite(lastAuthorization);
          continue;
        }
        if (response.status !== 401 && response.status !== 407) break;
        const authorization = answerChallenge(response, "INVITE", target, counts);
        if (!authorization) break;
        lastAuthorization = authorization;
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
      const transport = await createTransport({
        listen: settings.listen,
        onMessage,
        log,
        tls: {
          ...settings.tls,
          // The relay opens TLS connections to the trunk only, and checks its certificate against SIP_TRUNK's host.
          serverName: (peer) => (trunk && trunkAddresses.has(plainAddress(peer.address)) ? trunk.host : undefined)
        },
        // Connections come only from where requests may: a stranger's is closed at once, as its UDP is ignored.
        acceptFrom: (address) => mayConnect(address)
      });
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
        control(call)?.end("network");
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
      for (const call of [...calls.values()]) control(call)?.end("shutdown");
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
