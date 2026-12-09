import { randomBytes } from "node:crypto";
import type { Logger } from "../logger";
import { reservedUserIdProblem } from "../usage-users";
import {
  connectCall,
  E164,
  type CallClient,
  type CallInfo,
  type CallLeg,
  type ConnectedCall,
  type OpenSession
} from "./call-core";
import type { Carrier, CarrierBridge } from "./carrier";
import {
  dialTwiml,
  EMPTY_TWIML,
  hangupTwiml,
  parseTwilioMessage,
  streamTwiml,
  TwilioAudioBridge,
  validTwilioSignature,
  warmDialTwiml,
  whisperTwiml
} from "./twilio-stream";

/**
 * Phone calls. The call logic here is the same for every carrier; what differs
 * between carriers is behind {@link Carrier} (carrier.ts). Twilio is the
 * default one and is defined in this file; Telnyx is in telnyx.ts.
 *
 * A call reaches the assistant exactly as a web session does: the media stream is adapted to the relay's own `/agent`
 * protocol, so every backend, tool and conversation setting works on the phone
 * with nothing phone-specific in between.
 *
 *   caller ── PSTN ── Twilio ──POST /telephony/twilio/voice──▶ relay (TwiML: connect a stream)
 *                        └─────WS  /telephony/twilio/stream──▶ relay (μ-law 8 kHz both ways)
 *
 * Who may open a stream: Twilio's WebSocket carries no credentials, so the
 * voice webhook (whose signature proves it is Twilio, for this account) mints
 * a single-use ticket and passes it as a stream parameter. A socket that does
 * not present a fresh ticket for its own call within a few seconds is closed.
 */

/** What the call logic needs to know, whichever carrier the calls come through. */
export type CallSettings = {
  /** The number outbound calls come from. */
  phoneNumber?: string;
  /** The relay's public origin, as the carrier reaches it. Derived from the request when absent. */
  publicUrl?: string;
  /** Where the assistant may transfer a call: name → E.164 number or sip: URI. */
  transferTargets: Map<string, string>;
  /**
   * Warm transfers: whoever picks up hears what the call is about first, and
   * the caller comes back to the assistant when nobody takes the call. With
   * "confirm" the person must also press a key to take it.
   */
  warmTransfer?: "on" | "confirm";
  /** What the carrier says after the summary when a key must be pressed. */
  transferPrompt?: string;
  maxCalls: number;
};

export type TelephonySettings = CallSettings & {
  authToken: string;
  /** Needed to transfer or place calls (the REST API), not to answer them. */
  accountSid?: string;
};

const SIP_URI = /^sip:[^\s<>]+$/;
const TARGET_NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/;
const SID = /^[A-Za-z0-9]{1,64}$/;
const TICKET_TTL_MS = 60_000;
const OUTBOUND_TTL_MS = 5 * 60_000;
const MAX_TICKETS = 2_000;
// Twilio sends `start` as soon as the socket opens. A socket that takes longer
// is not Twilio, and holds a slot a real call needs.
const START_TIMEOUT_MS = 3_000;
/** How long a call that has connected is remembered, so its webhook cannot be replayed. */
const CALL_MEMORY_MS = 24 * 60 * 60_000;
const MAX_REMEMBERED_CALLS = 20_000;
/** How long a warm transfer rings before the caller goes back to the assistant. */
const TRANSFER_RING_SECONDS = 25;
/** How long a warm transfer is remembered: the ringing, the summary and the key press fit in it many times. */
const TRANSFER_MEMORY_MS = 5 * 60_000;
/**
 * How long after a warm transfer began its call is taken to be with the person
 * it went to, when the carrier has not said otherwise: the ringing, the
 * summary and the key press are over by then.
 */
const TRANSFER_SETTLE_MS = 90_000;
/** How long after the first time the summary is given to a carrier that asks again. */
const WHISPER_REPEAT_MS = 30_000;
export const MAX_TRANSFER_PROMPT_CHARS = 200;
export const DEFAULT_TRANSFER_PROMPT = "Press any key to take the call.";
/** Why a transfer did not go through, as the assistant is told it. */
export const TRANSFER_FAILURES: Record<string, string> = {
  busy: "the line was busy",
  "no-answer": "nobody answered",
  failed: "the call could not be placed",
  canceled: "the call was cancelled"
};
export const MAX_CONTEXT_CHARS = 2_000;
export const MAX_VOICEMAIL_CHARS = 500;
const REST_TIMEOUT_MS = 10_000;
/** How long a watched call may stay unheard of (not placed, not answered) before it is reported as unknown. */
const UNHEARD_MS = 3 * 60_000;
const MAX_WATCHED_CALLS = 2_000;

/**
 * Reads the TELEPHONY_* variables, which every carrier shares, and the
 * carrier's own number. `canTransfer` is whether the carrier's REST
 * credentials are set; `needs` names them for the message when they are not.
 */
export function callSettingsFromEnv(
  env: NodeJS.ProcessEnv,
  carrier: { numberVariable: string; canTransfer: boolean; needs: string; warmTransfers?: boolean; label?: string }
): { settings: CallSettings; problems: string[] } {
  const problems: string[] = [];
  const phoneNumber = env[carrier.numberVariable]?.trim();
  if (phoneNumber && !E164.test(phoneNumber)) {
    problems.push(`${carrier.numberVariable} must be in E.164 form, like +14155550100`);
  }
  let publicUrl: string | undefined;
  const rawPublic = env.TELEPHONY_PUBLIC_URL?.trim();
  if (rawPublic) {
    try {
      const parsed = new URL(rawPublic);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("scheme");
      publicUrl = parsed.origin;
    } catch {
      problems.push("TELEPHONY_PUBLIC_URL must be the relay's public address, like https://voice.example.com");
    }
  }
  const { targets: transferTargets, problems: transferProblems } = parseTransferTargets(env.TELEPHONY_TRANSFER_NUMBERS);
  problems.push(...transferProblems);
  if (transferTargets.size > 0 && !carrier.canTransfer) {
    problems.push(`TELEPHONY_TRANSFER_NUMBERS needs ${carrier.needs}`);
  }
  let warmTransfer: "on" | "confirm" | undefined;
  const warm = env.TELEPHONY_WARM_TRANSFER?.trim().toLowerCase();
  if (warm && warm !== "off") {
    if (warm !== "on" && warm !== "confirm") {
      problems.push("TELEPHONY_WARM_TRANSFER must be on, confirm or off");
    } else if (!carrier.warmTransfers) {
      problems.push(
        `TELEPHONY_WARM_TRANSFER: calls through ${carrier.label ?? "this carrier"} are transferred without it. The relay does warm transfers on Twilio and on direct SIP.`
      );
    } else if (!carrier.canTransfer) {
      problems.push(`TELEPHONY_WARM_TRANSFER needs ${carrier.needs}`);
    } else {
      warmTransfer = warm;
    }
  }
  const transferPrompt = env.TELEPHONY_TRANSFER_PROMPT?.trim().slice(0, MAX_TRANSFER_PROMPT_CHARS);
  const maxCalls = Number(env.TELEPHONY_MAX_CALLS);
  return {
    settings: {
      ...(phoneNumber && E164.test(phoneNumber) ? { phoneNumber } : {}),
      ...(publicUrl ? { publicUrl } : {}),
      transferTargets,
      ...(warmTransfer ? { warmTransfer } : {}),
      ...(warmTransfer && transferPrompt ? { transferPrompt } : {}),
      maxCalls: Number.isInteger(maxCalls) && maxCalls > 0 ? Math.min(maxCalls, 1_000) : 20
    },
    problems
  };
}

/** Reads the TWILIO_* and TELEPHONY_* variables. No settings when Twilio is not set up. */
export function telephonySettingsFromEnv(env: NodeJS.ProcessEnv = process.env): {
  settings?: TelephonySettings;
  problems: string[];
} {
  const authToken = env.TWILIO_AUTH_TOKEN?.trim();
  if (!authToken) return { problems: [] };
  const accountSid = env.TWILIO_ACCOUNT_SID?.trim();
  const sidProblems = accountSid && !SID.test(accountSid) ? ["TWILIO_ACCOUNT_SID is not an account SID"] : [];
  const shared = callSettingsFromEnv(env, {
    numberVariable: "TWILIO_PHONE_NUMBER",
    canTransfer: Boolean(accountSid),
    needs: "TWILIO_ACCOUNT_SID: a transfer goes through Twilio's REST API",
    warmTransfers: true,
    label: "Twilio"
  });
  return {
    settings: { ...shared.settings, authToken, ...(accountSid && SID.test(accountSid) ? { accountSid } : {}) },
    problems: [...sidProblems, ...shared.problems]
  };
}

const BUSY_XML = `<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="busy"/></Response>`;

/** One POST to a carrier's REST API. Errors name a status at most: the body may quote our parameters. */
export async function carrierPost(
  request: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: string
): Promise<{ ok: boolean; status: number; body: unknown }> {
  try {
    const response = await request(url, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(REST_TIMEOUT_MS),
      redirect: "error"
    });
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      parsed = undefined;
    }
    return { ok: response.ok, status: response.status, body: parsed };
  } catch {
    return { ok: false, status: 0, body: undefined };
  }
}

/** Twilio: Media Streams, TwiML, and the 2010-04-01 REST API. */
function twilioCarrier(
  settings: Pick<TelephonySettings, "authToken" | "accountSid">,
  request: typeof fetch = fetch
): Carrier {
  const rest = (path: string, form: Record<string, string>) =>
    carrierPost(
      request,
      `https://api.twilio.com/2010-04-01/Accounts/${settings.accountSid}/${path}`,
      {
        authorization: `Basic ${Buffer.from(`${settings.accountSid}:${settings.authToken}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded"
      },
      new URLSearchParams(form).toString()
    );
  return {
    id: "twilio",
    label: "Twilio",
    validCallId: (id) => SID.test(id),
    authentic: (input) => validTwilioSignature(settings.authToken, input.url, input.params, input.signature),
    voiceUrl: (base, plan) => `${base}/telephony/twilio/voice?plan=${plan}`,
    voiceUrlIsSecret: false,
    statusUrl: (base, plan) => `${base}/telephony/twilio/status?plan=${plan}`,
    answerXml: (streamUrl, ticket) => streamTwiml(streamUrl, { ticket }),
    dialXml: (destination, options) => dialTwiml(destination, options),
    warmTransfer: {
      dialXml: (destination, options) => warmDialTwiml(destination, options),
      whisperXml: (text, language, confirm) => whisperTwiml(text, language, confirm),
      continueXml: () => EMPTY_TWIML
    },
    hangupXml: (say, language) => hangupTwiml(say, language),
    busyXml: () => BUSY_XML,
    parse(raw) {
      const message = parseTwilioMessage(raw);
      if (!message || message.event === "connected") return undefined;
      if (message.event !== "start") return message;
      return {
        event: "start",
        streamId: message.streamSid,
        callId: message.callSid,
        ...(message.customParameters.ticket ? { ticket: message.customParameters.ticket } : {})
      };
    },
    bridge: (streamId): CarrierBridge => new TwilioAudioBridge(streamId),
    detectsMachines: true,
    placeCallHelp: "Set TWILIO_ACCOUNT_SID and TWILIO_PHONE_NUMBER to place calls.",
    ...(settings.accountSid
      ? {
          async updateCall(callId: string, xml: string) {
            const result = await rest(`Calls/${callId}.json`, { Twiml: xml });
            return { ok: result.ok, status: result.status };
          },
          async placeCall(input: { to: string; from: string; url: string; statusUrl?: string }) {
            const result = await rest("Calls.json", {
              To: input.to,
              From: input.from,
              Url: input.url,
              Method: "POST",
              // Tells the voice webhook whether a person or a machine picked up.
              MachineDetection: "Enable",
              // Twilio's default event is the last one: completed, busy, no-answer, failed or canceled.
              ...(input.statusUrl ? { StatusCallback: input.statusUrl, StatusCallbackMethod: "POST" } : {})
            });
            const sid =
              result.body && typeof result.body === "object" ? (result.body as { sid?: unknown }).sid : undefined;
            return typeof sid === "string"
              ? { ok: result.ok, status: result.status, callId: sid }
              : { ok: false, status: result.status };
          }
        }
      : {})
  };
}

export { E164 };
export type { CallClient, CallInfo };

/** The few members of a `ws` socket this module needs, so tests can stand one in. */
export type StreamSocket = {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: "message", listener: (data: unknown, isBinary: boolean) => void): unknown;
  on(event: "close" | "error", listener: () => void): unknown;
};

export type TelephonyDeps = {
  log: Logger;
  /** Starts the assistant's session for a call, or says why it cannot. */
  openSession: OpenSession;
  /** Language for the few lines the carrier itself speaks ("en-US"). */
  language?: string;
  request?: typeof fetch;
  now?: () => number;
};

/** A caller who is back with the assistant after a transfer nobody took. */
type Returned = { name: string; why: string; resume?: string };
type Ticket = {
  call: CallInfo;
  /** The relay's address as the carrier reached it, for the URLs a transfer gives the carrier. */
  origin: string;
  expiresAt: number;
  returned?: Returned;
};
/** A warm transfer that is under way: the carrier asks about it by a token only it was given. */
type Transfer = {
  call: CallInfo;
  origin: string;
  name: string;
  summary: string;
  /** The session's resume id: the conversation goes on from where it was if the caller comes back. */
  resume?: string;
  /** The person who picked up pressed a key. */
  accepted?: boolean;
  /** When the carrier first asked for the summary. */
  whisperedAt?: number;
  /** The ticket the caller came back with, for a carrier that asks twice. */
  ticket?: string;
  expiresAt: number;
};
type OutboundPlan = { context?: string; userId?: string; voicemailMessage?: string; expiresAt: number };

/**
 * What a caller who asked to watch a placed call is told. Exactly one of
 * `ended`, `machine`, `unanswered`, `refused` and `unknown` is the last word on a call.
 */
export type CallProgress =
  /** A person is on the line and the assistant's session is starting. */
  | { type: "answered"; callSid: string }
  /** The conversation happened and is over. */
  | { type: "ended"; callSid: string; reason: string; durationMs: number }
  /** An answering machine or a fax picked up. */
  | { type: "machine"; callSid: string; answeredBy: string; voicemailLeft: boolean }
  /** Nobody picked up, as the carrier's status callback says. */
  | { type: "unanswered"; callSid?: string; status: "busy" | "no-answer" | "failed" | "canceled" }
  /** The person picked up, but every line of the relay was taken by then: the call was hung up. */
  | { type: "refused"; callSid: string }
  /** Nothing was heard about the call in time. */
  | { type: "unknown" };

/**
 * One placed call, from the moment it is placed until its last word. Every
 * placed call has one, whether or not somebody watches it: until it is on a
 * line, it is what holds the line it will need.
 */
type Watched = {
  plan: string;
  /** Nobody's for a call placed without a watcher. */
  watch?: (progress: CallProgress) => void;
  callSid?: string;
  answeredAt?: number;
  /** Its media stream is connected: the call holds one of the relay's lines. */
  onLine?: boolean;
  expiresAt: number;
  timer?: NodeJS.Timeout;
};

/** TELEPHONY_TRANSFER_NUMBERS: `support=+14155550100,sales=sip:sales@example.com`, by name. */
export function parseTransferTargets(raw: string | undefined): { targets: Map<string, string>; problems: string[] } {
  const targets = new Map<string, string>();
  const problems: string[] = [];
  for (const entry of (raw ?? "").split(",")) {
    const item = entry.trim();
    if (!item) continue;
    const at = item.indexOf("=");
    const name = at > 0 ? item.slice(0, at).trim() : "";
    const destination = at > 0 ? item.slice(at + 1).trim() : "";
    if (!TARGET_NAME.test(name) || !(E164.test(destination) || SIP_URI.test(destination))) {
      problems.push(
        `TELEPHONY_TRANSFER_NUMBERS: ${JSON.stringify(item.slice(0, 40))} must look like support=+14155550100 or sales=sip:sales@example.com`
      );
      continue;
    }
    targets.set(name, destination);
  }
  return { targets, problems };
}

export type PlaceCallInput = { to?: unknown; context?: unknown; userId?: unknown; voicemailMessage?: unknown };

/** What `/v1/calls` and campaigns need from whatever places a call: Twilio, Telnyx or a SIP trunk. */
export type PlacesCalls = {
  /** Why calls cannot be placed this way (what to set up), or nothing when they can. */
  placeProblem(): string | undefined;
  /** Why these calls cannot carry a `voicemailMessage`, or nothing when they can. */
  voicemailProblem(): string | undefined;
  /** `watch` hears what becomes of the call, and its errors stay out of the call. */
  placeCall(
    input: PlaceCallInput,
    origin: string,
    watch?: (progress: CallProgress) => void
  ): Promise<
    | { ok: true; callSid: string }
    | {
        ok: false;
        status: number;
        error: string;
        /** With 502: what the carrier answered. 0 when it could not be reached. */
        carrierStatus?: number;
      }
  >;
  /** True when a call placed now would have a line: none is taken or spoken for by a call that is ringing. */
  hasFreeLine(): boolean;
  activeCalls(): number;
};

/** A call request, checked the same way whichever carrier places it. */
export type CallRequest = { to: string; context?: string; userId?: string; voicemailMessage?: string };

/** Reads and checks a call request. `voicemailProblem` says why this carrier cannot leave a voicemail message. */
export function readCallRequest(
  input: PlaceCallInput,
  voicemailProblem: () => string | undefined
): { ok: true; request: CallRequest } | { ok: false; status: 400; error: string } {
  const to = typeof input.to === "string" ? input.to.trim() : "";
  if (!E164.test(to))
    return { ok: false, status: 400, error: "to must be a phone number in E.164 form, like +14155550100." };
  const text = (value: unknown, max: number, name: string): string | undefined | Error => {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string" || value.length > max)
      return new Error(`${name} must be text of at most ${max} characters.`);
    return value.trim() || undefined;
  };
  const context = text(input.context, MAX_CONTEXT_CHARS, "context");
  const userId = text(input.userId, 128, "userId");
  const voicemailMessage = text(input.voicemailMessage, MAX_VOICEMAIL_CHARS, "voicemailMessage");
  for (const value of [context, userId, voicemailMessage]) {
    if (value instanceof Error) return { ok: false, status: 400, error: value.message };
  }
  const reserved = typeof userId === "string" ? reservedUserIdProblem(userId) : undefined;
  if (reserved) return { ok: false, status: 400, error: reserved };
  const noVoicemail = voicemailMessage !== undefined ? voicemailProblem() : undefined;
  if (noVoicemail) return { ok: false, status: 400, error: noVoicemail };
  return {
    ok: true,
    request: {
      to,
      ...(typeof context === "string" ? { context } : {}),
      ...(typeof userId === "string" ? { userId } : {}),
      ...(typeof voicemailMessage === "string" ? { voicemailMessage } : {})
    }
  };
}

export type Telephony = PlacesCalls & {
  /** Answers the carrier's voice webhook with XML. `url` is the full URL the carrier requested. */
  voiceWebhook(input: { url: string; params: Record<string, string>; signature: string | undefined }): {
    status: number;
    body: string;
  };
  /** Takes over a media-stream socket. `onSettled` runs once, when the socket
   *  has presented its ticket or is gone: until then it is anybody's.
   *  `urlTicket` is the ticket from the socket's own URL, on a carrier that
   *  carries it there. */
  handleStream(socket: StreamSocket, onSettled?: () => void, urlTicket?: string): void;
  /** Whether a call is waiting to open its media stream. No ticket, no socket. */
  expectsStream(): boolean;
  /**
   * Takes the carrier's status callback for an outbound call. Authenticated
   * like the voice webhook. A replay or an unknown call is answered 200 and
   * changes nothing.
   */
  statusWebhook(input: { url: string; params: Record<string, string>; signature: string | undefined }): {
    status: number;
  };
  /**
   * Answers what the carrier asks during a warm transfer: `whisper` (what the
   * person who picked up hears), `accept` (they pressed a key) and `result`
   * (the dial is over: hang up, or back to the assistant). Authenticated like
   * the voice webhook.
   */
  transferWebhook(
    kind: string,
    input: { url: string; params: Record<string, string>; signature: string | undefined }
  ): { status: number; body: string };
};

function rawToString(data: unknown): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return "";
}

function phoneOrUndefined(value: string | undefined): string | undefined {
  // Twilio also sends "anonymous", client: identities and SIP addresses here.
  return value && value.length <= 128 ? value : undefined;
}

export function createTelephony(settings: TelephonySettings, deps: TelephonyDeps, carrier?: Carrier): Telephony;
export function createTelephony(settings: CallSettings, deps: TelephonyDeps, carrier: Carrier): Telephony;
export function createTelephony(
  settings: CallSettings | TelephonySettings,
  deps: TelephonyDeps,
  given?: Carrier
): Telephony {
  const now = deps.now ?? Date.now;
  const { log } = deps;
  const carrier = given ?? twilioCarrier(settings as TelephonySettings, deps.request ?? fetch);
  const tickets = new Map<string, Ticket>();
  /** The one ticket a call may hold, by CallSid. */
  const ticketOf = new Map<string, string>();
  /** Calls whose stream has connected, and until when that is remembered. */
  const connected = new Map<string, number>();
  const outbound = new Map<string, OutboundPlan>();
  /** Placed calls by plan id (the plan itself is gone once the voice webhook has used it), and by CallSid once answered. */
  const watched = new Map<string, Watched>();
  const watchedByCall = new Map<string, Watched>();
  /** Warm transfers under way, by the token in the URLs the carrier was given. */
  const transfers = new Map<string, Transfer>();
  /** How to end the stream each call on a line has, by CallSid. */
  const streams = new Map<string, (reason?: string) => void>();
  let active = 0;

  /** The last word on a watched call. Later events for it find nothing. */
  function conclude(entry: Watched, progress: CallProgress): void {
    if (watched.get(entry.plan) !== entry) return;
    watched.delete(entry.plan);
    // A call that is given up on is not answered later with nobody watching it.
    outbound.delete(entry.plan);
    if (entry.callSid && watchedByCall.get(entry.callSid) === entry) watchedByCall.delete(entry.callSid);
    clearTimeout(entry.timer);
    report(entry, progress);
  }

  function report(entry: Watched, progress: CallProgress): void {
    try {
      entry.watch?.(progress);
    } catch (error) {
      log.warn("a call watcher failed", { message: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * Calls that are placed and not yet on a line, watched or not. Each will need
   * a line when it is answered, so they count against the limit when a call is
   * placed. A call leaves this count in the same step as it joins `active`.
   */
  function linesSpokenFor(): number {
    let count = 0;
    for (const entry of watched.values()) if (!entry.onLine) count += 1;
    return count;
  }

  /** If nothing more is heard of the call in time, it is reported as unknown. */
  function startUnheardTimer(entry: Watched, ms = UNHEARD_MS): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => conclude(entry, { type: "unknown" }), ms);
    entry.timer.unref?.();
  }

  function prune(): void {
    const at = now();
    for (const [id, ticket] of tickets) {
      if (ticket.expiresAt > at && tickets.size <= MAX_TICKETS) break;
      tickets.delete(id);
      if (ticketOf.get(ticket.call.callSid) === id) ticketOf.delete(ticket.call.callSid);
    }
    for (const [callSid, until] of connected) {
      if (until > at && connected.size <= MAX_REMEMBERED_CALLS) break;
      connected.delete(callSid);
    }
    for (const [id, plan] of outbound) {
      if (plan.expiresAt > at && outbound.size <= MAX_TICKETS) break;
      outbound.delete(id);
    }
    for (const [token, transfer] of transfers) {
      if (transfer.expiresAt > at && transfers.size <= MAX_TICKETS) break;
      transfers.delete(token);
    }
    // Watchers live for different times, so look at all of them, oldest first.
    for (const entry of [...watched.values()]) {
      if (entry.expiresAt > at && watched.size <= MAX_WATCHED_CALLS) continue;
      conclude(entry, { type: "unknown" });
    }
  }

  function voiceWebhook(input: { url: string; params: Record<string, string>; signature: string | undefined }): {
    status: number;
    body: string;
  } {
    if (!carrier.authentic(input)) return { status: 403, body: carrier.hangupXml() };
    const callSid = input.params.CallSid ?? "";
    if (!carrier.validCallId(callSid)) return { status: 400, body: carrier.hangupXml() };
    prune();
    // A webhook's proof of origin has no timestamp, so a copied request stays
    // valid. A call connects once: its webhook is worth nothing afterwards.
    if (connected.has(callSid)) {
      log.warn("telephony webhook refused: this call has already connected", { callSid });
      return { status: 200, body: carrier.hangupXml() };
    }
    let url: URL;
    try {
      url = new URL(input.url);
    } catch {
      return { status: 400, body: carrier.hangupXml() };
    }
    const planId = url.searchParams.get("plan");
    const plan = planId ? outbound.get(planId) : undefined;
    const watcher = planId ? watched.get(planId) : undefined;
    if (planId) outbound.delete(planId);
    if (planId && !plan) {
      // The carrier asking again for a call it was already told to connect (a retry) gets the
      // ticket the call holds, as an inbound call does below: the plan went with the first answer.
      const earlier = ticketOf.get(callSid);
      const held = earlier ? tickets.get(earlier) : undefined;
      if (earlier && held && held.expiresAt > now() && held.call.direction === "outbound") {
        return { status: 200, body: carrier.answerXml(streamUrlOf(held.origin), earlier) };
      }
      // A plan id that is unknown or expired is not an inbound call in disguise.
      return { status: 200, body: carrier.hangupXml() };
    }
    if (plan && carrier.detectsMachines) {
      const answeredBy = input.params.AnsweredBy ?? "";
      if (answeredBy.startsWith("machine") || answeredBy === "fax") {
        log.info("outbound call reached a machine", { callSid, answeredBy });
        if (watcher) {
          watcher.callSid = callSid;
          conclude(watcher, {
            type: "machine",
            callSid,
            answeredBy,
            voicemailLeft: answeredBy !== "fax" && Boolean(plan.voicemailMessage)
          });
        }
        return {
          status: 200,
          body: carrier.hangupXml(answeredBy === "fax" ? undefined : plan.voicemailMessage, deps.language)
        };
      }
    }
    if (active >= settings.maxCalls) {
      log.warn("call refused: every line is busy", { callSid, active });
      if (watcher && plan) {
        watcher.callSid = callSid;
        conclude(watcher, { type: "refused", callSid });
      }
      return { status: 200, body: carrier.busyXml() };
    }
    const call: CallInfo = plan
      ? {
          callSid,
          direction: "outbound",
          // On an outbound call the person is `To` and our number is `From`.
          ...(phoneOrUndefined(input.params.To) ? { to: phoneOrUndefined(input.params.To) } : {}),
          ...(phoneOrUndefined(input.params.From) ? { from: phoneOrUndefined(input.params.From) } : {}),
          ...(plan.context ? { context: plan.context } : {}),
          ...(plan.userId ? { userId: plan.userId } : {})
        }
      : {
          callSid,
          direction: "inbound",
          ...(phoneOrUndefined(input.params.From) ? { from: phoneOrUndefined(input.params.From) } : {}),
          ...(phoneOrUndefined(input.params.To) ? { to: phoneOrUndefined(input.params.To) } : {})
        };
    // The carrier asking again for the same call (a retry) gets the ticket the call
    // already holds, for what is left of its life. A new one would cancel the
    // first, and a stream that is already on its way with it would be refused.
    const earlier = ticketOf.get(callSid);
    const held = earlier ? tickets.get(earlier) : undefined;
    const ticket = earlier && held && held.expiresAt > now() ? earlier : randomBytes(24).toString("base64url");
    const origin = settings.publicUrl ?? url.origin;
    if (ticket !== earlier) {
      if (earlier) tickets.delete(earlier);
      tickets.set(ticket, { call, origin, expiresAt: now() + TICKET_TTL_MS });
      ticketOf.set(callSid, ticket);
    }
    if (watcher && plan) {
      watcher.callSid = callSid;
      watcher.answeredAt = now();
      watcher.expiresAt = now() + CALL_MEMORY_MS;
      watchedByCall.set(callSid, watcher);
      // The stream should connect within seconds; if it never does, say so.
      startUnheardTimer(watcher);
      report(watcher, { type: "answered", callSid });
    }
    return { status: 200, body: carrier.answerXml(streamUrlOf(origin), ticket) };
  }

  /** The last word on a watched call that was transferred and does not come back. */
  function transferred(callSid: string): void {
    const entry = watchedByCall.get(callSid);
    if (!entry) return;
    conclude(entry, {
      type: "ended",
      callSid,
      reason: "transfer",
      durationMs: Math.max(0, now() - (entry.answeredAt ?? now()))
    });
  }

  const streamUrlOf = (origin: string): string => `${origin.replace(/^http/, "ws")}/telephony/${carrier.id}/stream`;

  function transferWebhook(
    kind: string,
    input: { url: string; params: Record<string, string>; signature: string | undefined }
  ): { status: number; body: string } {
    if (!carrier.authentic(input)) return { status: 403, body: carrier.hangupXml() };
    const warm = carrier.warmTransfer;
    if (!warm) return { status: 404, body: carrier.hangupXml() };
    prune();
    let url: URL;
    try {
      url = new URL(input.url);
    } catch {
      return { status: 400, body: carrier.hangupXml() };
    }
    const token = url.searchParams.get("t") ?? "";
    const transfer = transfers.get(token);
    if (kind === "whisper") {
      // The summary is for whoever picks up, at the moment they do. A transfer the relay no
      // longer knows of, or a request that comes long after the first, gets none.
      let summary: string | undefined;
      if (transfer) {
        transfer.whisperedAt ??= now();
        if (now() - transfer.whisperedAt <= WHISPER_REPEAT_MS) summary = transfer.summary || undefined;
      }
      // The key press is asked for either way: without it an answering machine would take the call.
      const origin = transfer?.origin ?? settings.publicUrl ?? url.origin;
      const confirm =
        settings.warmTransfer === "confirm"
          ? {
              prompt: settings.transferPrompt ?? DEFAULT_TRANSFER_PROMPT,
              actionUrl: `${origin}/telephony/${carrier.id}/transfer/accept?t=${encodeURIComponent(token)}`
            }
          : undefined;
      if (!summary && !confirm) return { status: 200, body: warm.continueXml() };
      return { status: 200, body: warm.whisperXml(summary, deps.language, confirm) };
    }
    if (kind === "accept") {
      // The carrier asks this only when a key was pressed: the two are connected next.
      if (transfer) transfer.accepted = true;
      return { status: 200, body: warm.continueXml() };
    }
    if (kind !== "result") return { status: 404, body: carrier.hangupXml() };
    const callSid = input.params.CallSid ?? "";
    // The dial is over. Without a transfer of this very call to go by, so is the call.
    if (!transfer || transfer.call.callSid !== callSid) return { status: 200, body: carrier.hangupXml() };
    if (transfer.ticket) {
      // The carrier asks again: the same answer for as long as the ticket is still to be used.
      const held = tickets.get(transfer.ticket);
      return held && held.expiresAt > now()
        ? { status: 200, body: carrier.answerXml(streamUrlOf(transfer.origin), transfer.ticket) }
        : { status: 200, body: carrier.hangupXml() };
    }
    // The dial is over, and with it the stream the call had before: its line is free for the call itself.
    streams.get(callSid)?.("transfer");
    const status = input.params.DialCallStatus ?? "";
    const talked = status === "completed" || status === "answered";
    // The carrier says whether the two were connected. If it does not, a call that was answered
    // counts, and with a key to press only one that was accepted.
    const bridged =
      input.params.DialBridged !== undefined
        ? input.params.DialBridged === "true"
        : talked && (settings.warmTransfer !== "confirm" || transfer.accepted === true);
    if (bridged || input.params.CallStatus === "completed") {
      transfers.delete(token);
      log.info("transferred call ended", { callSid, to: transfer.name });
      transferred(callSid);
      return { status: 200, body: carrier.hangupXml() };
    }
    if (active >= settings.maxCalls) {
      transfers.delete(token);
      log.warn("a caller could not come back from a transfer: every line is busy", { callSid, to: transfer.name });
      transferred(callSid);
      return { status: 200, body: carrier.hangupXml() };
    }
    const why = TRANSFER_FAILURES[status] ?? "nobody took the call";
    const ticket = randomBytes(24).toString("base64url");
    const earlier = ticketOf.get(callSid);
    if (earlier) tickets.delete(earlier);
    tickets.set(ticket, {
      call: transfer.call,
      origin: transfer.origin,
      expiresAt: now() + TICKET_TTL_MS,
      returned: { name: transfer.name, why, ...(transfer.resume ? { resume: transfer.resume } : {}) }
    });
    ticketOf.set(callSid, ticket);
    transfer.ticket = ticket;
    log.info("transfer not taken: the caller is back with the assistant", { callSid, to: transfer.name, status });
    return { status: 200, body: carrier.answerXml(streamUrlOf(transfer.origin), ticket) };
  }

  function handleStream(socket: StreamSocket, onSettled?: () => void, urlTicket?: string): void {
    let settled = false;
    const settle = (): void => {
      if (settled) return;
      settled = true;
      onSettled?.();
    };
    /** The call, once the stream has presented a good ticket and the assistant's session is asked for. */
    let live: ConnectedCall | undefined;
    let bridge: CarrierBridge | undefined;
    let call: CallInfo | undefined;
    let closed = false;
    let counted = false;
    /** The warm transfer this stream's call left with. */
    let transferToken: string | undefined;

    const toCarrier = (message: string): void => {
      if (!closed && socket.readyState === 1) socket.send(message);
    };

    /** Gives back the line and closes the socket: the call, or the stream that never became one, is over. */
    const release = (): void => {
      closed = true;
      settle();
      clearTimeout(startTimer);
      if (counted) active -= 1;
      if (call && streams.get(call.callSid) === finish) streams.delete(call.callSid);
      try {
        socket.close(1000);
      } catch {
        /* already gone */
      }
    };

    const finish = (reason?: string): void => {
      if (closed) return;
      if (live) live.end(reason);
      else release();
    };

    /** The last word on a watched call that has ended, as far as this stream can tell. */
    const ended = (why: string, transferPending: boolean): void => {
      if (!call) return;
      const entry = watchedByCall.get(call.callSid);
      const coming = transferToken ? transfers.get(transferToken) : undefined;
      if (entry && ((coming && !coming.ticket) || transferPending)) {
        // A warm transfer is under way and the caller may come back, or the carrier has yet to say
        // whether there is a transfer at all: the last word on the call waits, and not for long.
        const callSid = call.callSid;
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => transferred(callSid), TRANSFER_SETTLE_MS);
        entry.timer.unref?.();
      } else if (entry) {
        conclude(entry, {
          type: "ended",
          callSid: call.callSid,
          reason: why,
          durationMs: Math.max(0, now() - (entry.answeredAt ?? now()))
        });
      }
    };

    /** How a call that ended while the carrier was asked to transfer it really ended. */
    const outcome = (reason: string): void => {
      if (!call) return;
      if (reason === "transfer") {
        transferred(call.callSid);
        return;
      }
      const entry = watchedByCall.get(call.callSid);
      if (entry) {
        conclude(entry, {
          type: "ended",
          callSid: call.callSid,
          reason,
          durationMs: Math.max(0, now() - (entry.answeredAt ?? now()))
        });
      }
    };

    /** The call's audio and call control over this media stream. */
    const legOf = (info: CallInfo, origin: string): CallLeg => ({
      play(pcm24k) {
        if (bridge) for (const message of bridge.outbound(pcm24k)) toCarrier(message);
      },
      clear() {
        if (bridge) toCarrier(bridge.clear());
      },
      drain(name) {
        if (!bridge) return;
        for (const message of bridge.flush()) toCarrier(message);
        toCarrier(bridge.mark(name));
      },
      transfer(target, resume) {
        const dial = settings.phoneNumber ? { callerId: settings.phoneNumber } : {};
        const warm = settings.warmTransfer && origin ? carrier.warmTransfer : undefined;
        let token: string | undefined;
        let xml: string;
        if (warm) {
          token = randomBytes(24).toString("base64url");
          prune();
          transfers.set(token, {
            call: info,
            origin,
            name: target.name,
            summary: target.summary,
            ...(resume ? { resume } : {}),
            expiresAt: now() + TRANSFER_MEMORY_MS
          });
          const base = `${origin}/telephony/${carrier.id}/transfer`;
          xml = warm.dialXml(target.destination, {
            ...dial,
            whisperUrl: `${base}/whisper?t=${token}`,
            actionUrl: `${base}/result?t=${token}`,
            timeoutSeconds: TRANSFER_RING_SECONDS
          });
        } else {
          xml = carrier.dialXml(target.destination, dial);
        }
        const update = carrier.updateCall?.(info.callSid, xml) ?? Promise.resolve({ ok: false, status: 0 });
        return update.then((result) => {
          if (result.ok) {
            transferToken = token;
            return { ok: true, status: result.status, returnable: token !== undefined };
          }
          if (token) transfers.delete(token);
          return { ok: false, status: result.status };
        });
      }
    });

    const startTimer = setTimeout(() => {
      if (!live) {
        log.warn("media stream closed: it never presented a ticket");
        finish("unauthorised");
      }
    }, START_TIMEOUT_MS);
    startTimer.unref?.();

    socket.on("message", (data, isBinary) => {
      if (closed || isBinary) return;
      const message = carrier.parse(rawToString(data));
      if (!message) return;
      if (message.event === "start") {
        if (live) return;
        prune();
        const presented = message.ticket ?? urlTicket ?? "";
        const ticket = tickets.get(presented);
        tickets.delete(presented);
        if (ticket && ticketOf.get(ticket.call.callSid) === presented) ticketOf.delete(ticket.call.callSid);
        // The ticket must be fresh and, where the carrier names the call, for this very call.
        const otherCall = message.callId !== undefined && ticket?.call.callSid !== message.callId;
        if (message.unusable) {
          log.warn("media stream refused", { reason: message.unusable });
          finish("unsupported");
          return;
        }
        if (!ticket || ticket.expiresAt <= now() || otherCall) {
          log.warn("media stream refused: unknown or expired ticket");
          finish("unauthorised");
          return;
        }
        if (active >= settings.maxCalls) {
          // Another call took the last line between the answer and this stream.
          const refused = watchedByCall.get(ticket.call.callSid);
          if (refused) conclude(refused, { type: "refused", callSid: ticket.call.callSid });
          finish("busy");
          return;
        }
        const info = ticket.call;
        call = info;
        streams.set(info.callSid, finish);
        active += 1;
        counted = true;
        connected.set(info.callSid, now() + CALL_MEMORY_MS);
        // The call is connected: its end is reported by finish, not by the timer.
        const watcher = watchedByCall.get(info.callSid);
        if (watcher) {
          clearTimeout(watcher.timer);
          watcher.onLine = true;
        }
        settle();
        bridge = carrier.bridge(message.streamId);
        live = connectCall({
          call: info,
          leg: legOf(info, ticket.origin),
          hooks: { release, ended, outcome },
          log,
          openSession: deps.openSession,
          ...(deps.language ? { language: deps.language } : {}),
          ...(settings.transferTargets.size > 0 && carrier.updateCall
            ? {
                transfers: {
                  targets: settings.transferTargets,
                  warm: Boolean(settings.warmTransfer && carrier.warmTransfer)
                }
              }
            : {}),
          ...(ticket.returned ? { returned: ticket.returned } : {})
        });
        clearTimeout(startTimer);
        return;
      }
      if (message.event === "problem") {
        log.warn("the carrier reported a problem with a media stream", { detail: message.detail });
        return;
      }
      if (!live || !bridge) return;
      if (message.event === "media") {
        for (const frame of bridge.inbound(message.payload, message.track, message.sequence)) live.audio(frame);
      } else if (message.event === "dtmf") {
        live.digit(message.digit);
      } else if (message.event === "mark") {
        live.played(message.name);
      } else if (message.event === "stop") {
        finish("caller");
      }
    });
    socket.on("close", () => finish("caller"));
    socket.on("error", () => finish("caller"));
  }

  /** Why this carrier cannot place calls yet, or nothing when it can. */
  function placeProblem(): string | undefined {
    if (!carrier.placeCall || !settings.phoneNumber) return carrier.placeCallHelp;
    if (carrier.voiceUrlIsSecret && !settings.publicUrl) {
      return `Set TELEPHONY_PUBLIC_URL to place calls through ${carrier.label}.`;
    }
    return undefined;
  }

  /** Why a call through this carrier cannot leave a voicemail message, or nothing when it can. */
  function voicemailProblem(): string | undefined {
    return carrier.detectsMachines
      ? undefined
      : `voicemailMessage needs answering-machine detection, which the relay does not do on ${carrier.label} yet.`;
  }

  async function placeCall(
    input: PlaceCallInput,
    origin: string,
    watch?: (progress: CallProgress) => void
  ): Promise<{ ok: true; callSid: string } | { ok: false; status: number; error: string; carrierStatus?: number }> {
    const notReady = placeProblem();
    if (notReady || !carrier.placeCall || !settings.phoneNumber) {
      return { ok: false, status: 503, error: notReady ?? carrier.placeCallHelp };
    }
    const read = readCallRequest(input, voicemailProblem);
    if (!read.ok) return read;
    const { to, context, userId, voicemailMessage } = read.request;
    prune();
    // Calls that are ringing will each need a line when they are answered.
    if (active + linesSpokenFor() >= settings.maxCalls) {
      return { ok: false, status: 429, error: "Every line is busy." };
    }
    const plan = randomBytes(24).toString("base64url");
    outbound.set(plan, {
      ...(typeof context === "string" ? { context } : {}),
      ...(typeof userId === "string" ? { userId } : {}),
      ...(typeof voicemailMessage === "string" ? { voicemailMessage } : {}),
      expiresAt: now() + OUTBOUND_TTL_MS
    });
    const base = settings.publicUrl ?? origin;
    // Held from now on, before the carrier is asked: a call placed at the same moment sees this one.
    // A call nobody watches holds its line for as long as its plan is kept; a watcher hears sooner
    // that nothing was heard.
    const unheardAfter = watch ? UNHEARD_MS : OUTBOUND_TTL_MS;
    const entry: Watched = { plan, ...(watch ? { watch } : {}), expiresAt: now() + unheardAfter };
    watched.set(plan, entry);
    startUnheardTimer(entry, unheardAfter);
    const result = await carrier.placeCall({
      to,
      from: settings.phoneNumber,
      url: carrier.voiceUrl(base, plan),
      // A call nobody answers gives back its line when the carrier says so.
      statusUrl: carrier.statusUrl(base, plan)
    });
    if (!result.ok) {
      // The carrier's answer was lost, but the call it placed has already been
      // heard of: it is a call, and what becomes of it is reported as for any other.
      if (entry.answeredAt || watched.get(plan) !== entry) {
        log.warn("outbound call placed, though the carrier's answer was lost", { status: result.status });
        return { ok: true, callSid: entry.callSid ?? "" };
      }
      outbound.delete(plan);
      // The caller is told by the error; the watcher hears nothing.
      clearTimeout(entry.timer);
      watched.delete(plan);
      log.warn("outbound call could not be placed", { status: result.status });
      return {
        ok: false,
        status: 502,
        carrierStatus: result.status || 0,
        error: result.status
          ? `${carrier.label} refused the call (HTTP ${result.status}).`
          : `${carrier.label} could not be reached.`
      };
    }
    // Not every carrier names the call when it accepts it.
    const callSid = result.callId ?? "";
    if (!entry.callSid) entry.callSid = callSid || undefined;
    log.info("outbound call placed", { callSid });
    return { ok: true, callSid };
  }

  function statusWebhook(input: { url: string; params: Record<string, string>; signature: string | undefined }): {
    status: number;
  } {
    if (!carrier.authentic(input)) return { status: 403 };
    let planId: string | null;
    try {
      planId = new URL(input.url).searchParams.get("plan");
    } catch {
      return { status: 400 };
    }
    prune();
    const entry = planId ? watched.get(planId) : undefined;
    const outcome = input.params.CallStatus;
    // An answered call ends through its media stream; this callback is the
    // only word there will be on a call that never reached a person.
    if (
      entry &&
      !entry.answeredAt &&
      (outcome === "busy" || outcome === "no-answer" || outcome === "failed" || outcome === "canceled")
    ) {
      const callSid = input.params.CallSid;
      const known = callSid && carrier.validCallId(callSid) ? callSid : entry.callSid;
      conclude(entry, { type: "unanswered", ...(known ? { callSid: known } : {}), status: outcome });
    }
    return { status: 200 };
  }

  const expectsStream = (): boolean => {
    const at = now();
    for (const ticket of tickets.values()) if (ticket.expiresAt > at) return true;
    return false;
  };

  return {
    voiceWebhook,
    statusWebhook,
    transferWebhook,
    handleStream,
    expectsStream,
    placeCall,
    placeProblem,
    voicemailProblem,
    hasFreeLine: () => active + linesSpokenFor() < settings.maxCalls,
    activeCalls: () => active
  };
}
