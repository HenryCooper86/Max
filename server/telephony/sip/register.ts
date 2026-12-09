/**
 * Registration with a trunk or PBX (RFC 3261 section 10): the relay tells the
 * registrar where it can be reached as `SIP_USERNAME`, answers its digest
 * challenge, and registers again before the time it was granted runs out.
 * A PBX that has the relay as an extension, and a trunk that registers its
 * customers, then send calls for that user to the relay.
 */

import type { Logger } from "../../logger";
import { authorize, strongestChallenge } from "./digest";
import type { Endpoint } from "./endpoint";
import { header, headerValues, newCallId, newTag, parseNameAddr, type SipRequest, type SipResponse } from "./message";
import { realTimers, type Timers } from "./transactions";
import type { Peer } from "./transport";

/** What the relay asks for. Registrars grant less or more; 10 minutes keeps a NAT binding warm enough. */
const DEFAULT_EXPIRES_S = 600;
/** The most a 423's Min-Expires may push the request to. */
const MAX_EXPIRES_S = 24 * 60 * 60;
/** Waits between failed attempts, growing to the last. */
const RETRY_S = [30, 60, 120, 300];
/** How long shutdown waits for the registrar to confirm the relay is gone. */
const UNREGISTER_WAIT_MS = 2_000;
/** Challenges answered in a row before the credentials count as refused. */
const MAX_CHALLENGES = 2;

type RegistrationState = "registering" | "registered" | "failed" | "stopped";

export type Registration = {
  state(): RegistrationState;
  /** Stops refreshing and, when registered, asks the registrar to forget the relay. */
  stop(): Promise<void>;
};

/** When to register again: a minute before the granted time is up, or halfway for short grants. */
export function refreshAfterSeconds(granted: number): number {
  return Math.max(5, granted >= 120 ? granted - 60 : granted / 2);
}

/** The time a 2xx grants: our Contact's expires parameter, else the Expires header, else what was asked. */
export function grantedSeconds(response: SipResponse, contactUri: string, asked: number): number {
  const ours = canonical(contactUri);
  for (const value of headerValues(response, "contact")) {
    for (const part of splitContacts(value)) {
      const nameAddr = parseNameAddr(part);
      if (!nameAddr || canonical(nameAddr.uri) !== ours) continue;
      const expires = Number(nameAddr.params.get("expires"));
      if (Number.isInteger(expires) && expires >= 0) return expires;
    }
  }
  const expires = Number(header(response, "expires"));
  return Number.isInteger(expires) && expires >= 0 ? expires : asked;
}

/** A URI compared loosely: case and parameter order do not matter for matching our own Contact back. */
function canonical(uri: string): string {
  const [base = "", ...params] = uri.toLowerCase().split(";");
  return [base, ...params.sort()].join(";");
}

/** A Contact header may list several, separated by commas outside angle brackets and quotes. */
function splitContacts(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === '"' && value[index - 1] !== "\\") quoted = !quoted;
    else if (!quoted && char === "<") depth += 1;
    else if (!quoted && char === ">") depth -= 1;
    else if (!quoted && depth === 0 && char === ",") {
      parts.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(value.slice(start).trim());
  return parts.filter(Boolean);
}

export function startRegistration(options: {
  endpoint: Endpoint;
  /** The registrar's domain, as it goes in the Request-URI and the To and From URIs: `host` or `host:port`. */
  domain: string;
  /** `;transport=tcp` and the like, for the Request-URI. Empty for UDP. */
  uriParams: string;
  username: string;
  password: string;
  /** Where to send the REGISTER, looked up again for every attempt. Undefined when the trunk cannot be found. */
  resolve(): Promise<Peer | undefined>;
  /** The relay's Contact URI, without angle brackets. */
  contactUri(peer: Peer): string;
  log: Logger;
  timers?: Timers;
  /** Seconds to ask for. */
  expires?: number;
}): Registration {
  const { endpoint, log, username, password } = options;
  const timers = options.timers ?? realTimers;
  const callId = newCallId();
  const fromTag = newTag();
  const aor = `sip:${username}@${options.domain}`;
  let seq = 0;
  let asked = options.expires ?? DEFAULT_EXPIRES_S;
  let state: RegistrationState = "registering";
  /** Read through a call, so a check after an await sees what changed meanwhile. */
  const stopped = (): boolean => state === "stopped";
  let timer: unknown;
  let failures = 0;
  /** Where the last REGISTER that worked went, and with which Contact: what shutdown takes back. */
  let current: { peer: Peer; contact: string } | undefined;
  /** Nonce counts, per nonce, for answers to challenges. */
  const nonceCounts = new Map<string, number>();

  const build = (peer: Peer, contact: string, expires: number, authorization?: [string, string]): SipRequest => {
    seq += 1;
    return {
      type: "request",
      method: "REGISTER",
      uri: `sip:${options.domain}${options.uriParams}`,
      headers: [
        ["via", endpoint.via(peer)],
        ["max-forwards", "70"],
        ["from", `<${aor}>;tag=${fromTag}`],
        ["to", `<${aor}>`],
        ["call-id", callId],
        ["cseq", `${seq} REGISTER`],
        ["contact", `<${contact}>`],
        ["expires", String(expires)],
        ...(authorization ? [authorization] : [])
      ],
      body: Buffer.alloc(0)
    };
  };

  /** One REGISTER, with the answers to as many challenges as it takes. */
  const send = async (peer: Peer, contact: string, expires: number): Promise<SipResponse | undefined> => {
    let authorization: [string, string] | undefined;
    for (let challenges = 0; ; challenges += 1) {
      const response = await endpoint.request(build(peer, contact, expires, authorization), peer);
      if (!response || (response.status !== 401 && response.status !== 407)) return response;
      if (challenges >= MAX_CHALLENGES) return response;
      const proxy = response.status === 407;
      const challenge = strongestChallenge(headerValues(response, proxy ? "proxy-authenticate" : "www-authenticate"));
      if (!challenge) return response;
      const nc = (nonceCounts.get(challenge.nonce) ?? 0) + 1;
      if (nonceCounts.size > 32) nonceCounts.clear();
      nonceCounts.set(challenge.nonce, nc);
      authorization = [
        proxy ? "proxy-authorization" : "authorization",
        authorize({
          challenge,
          method: "REGISTER",
          uri: `sip:${options.domain}${options.uriParams}`,
          username,
          password,
          nc
        })
      ];
    }
  };

  const schedule = (seconds: number): void => {
    if (stopped()) return;
    timers.clear(timer);
    timer = timers.set(() => void attempt(), seconds * 1000);
  };

  const failed = (detail: Record<string, unknown>): void => {
    if (stopped()) return;
    if (state !== "failed") log.warn("SIP registration failed; trying again", detail);
    state = "failed";
    current = undefined;
    schedule(RETRY_S[Math.min(failures, RETRY_S.length - 1)]!);
    failures += 1;
  };

  const attempt = async (): Promise<void> => {
    if (stopped()) return;
    const peer = await options.resolve().catch(() => undefined);
    if (stopped()) return;
    if (!peer) return failed({ reason: "the trunk's address could not be found" });
    const contact = options.contactUri(peer);
    let response = await send(peer, contact, asked);
    if (stopped()) return;
    if (response?.status === 423) {
      // Interval Too Brief: ask again for at least what the registrar wants.
      const least = Number(header(response, "min-expires"));
      if (Number.isInteger(least) && least > asked && least <= MAX_EXPIRES_S) {
        asked = least;
        response = await send(peer, contact, asked);
        if (stopped()) return;
      }
    }
    if (!response) return failed({ reason: "the registrar did not answer" });
    if (response.status < 200 || response.status >= 300) {
      return failed({
        status: response.status,
        reason:
          response.status === 401 || response.status === 407
            ? "the registrar refused SIP_USERNAME and SIP_PASSWORD"
            : response.reason.slice(0, 80)
      });
    }
    const granted = grantedSeconds(response, contact, asked);
    if (granted === 0) return failed({ reason: "the registrar granted no time" });
    if (state !== "registered") log.info("SIP registered", { expires: granted });
    state = "registered";
    failures = 0;
    current = { peer, contact };
    schedule(refreshAfterSeconds(granted));
  };

  void attempt();

  return {
    state: () => state,
    async stop() {
      if (stopped()) return;
      const was = current;
      state = "stopped";
      timers.clear(timer);
      if (!was) return;
      // Expires: 0 takes the binding away (section 10.2.2). The process is on its way out: do not wait long.
      await Promise.race([
        send(was.peer, was.contact, 0).catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, UNREGISTER_WAIT_MS).unref())
      ]);
    }
  };
}
