/**
 * SIP transactions (RFC 3261 section 17, with RFC 6026's fix for INVITE):
 * a request and the responses to it, with the retransmissions UDP needs.
 *
 * Over UDP a message can be lost, so a request is resent until a response
 * comes, and a final response until it is acknowledged. Over TCP the
 * connection does that, and the timers that only absorb retransmissions are
 * zero. Every timer comes from `timers`, so tests run without waiting.
 */

import {
  header,
  headerValues,
  parseCSeq,
  parseVia,
  type SipHeaders,
  type SipRequest,
  type SipResponse
} from "./message";

/** RFC 3261's timer values: the round-trip estimate, the cap on a retransmission interval, and the longest a message lingers in the network. */
export const T1 = 500;
export const T2 = 4_000;
const T4 = 5_000;

export type Timers = {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
};

export const realTimers: Timers = {
  set: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  },
  clear: (handle) => clearTimeout(handle as NodeJS.Timeout)
};

type State = "calling" | "trying" | "proceeding" | "completed" | "confirmed" | "accepted" | "terminated";

/** How a transaction reaches the other side: send a message, and whether the transport is reliable (TCP, TLS). */
export type Channel = {
  send(message: SipRequest | SipResponse): void;
  reliable: boolean;
};

/** One timer per name, so setting one again replaces it. */
class TimerSet {
  private readonly handles = new Map<string, unknown>();
  constructor(private readonly timers: Timers) {}
  set(name: string, ms: number, callback: () => void): void {
    this.clear(name);
    this.handles.set(name, this.timers.set(callback, ms));
  }
  clear(name: string): void {
    const handle = this.handles.get(name);
    if (handle !== undefined) this.timers.clear(handle);
    this.handles.delete(name);
  }
  clearAll(): void {
    for (const name of [...this.handles.keys()]) this.clear(name);
  }
}

/** The key a transaction is matched by: the top Via's branch, and the method (ACK belongs to its INVITE). */
export function clientKey(message: SipRequest | SipResponse): string | undefined {
  const via = parseVia(headerValues(message, "via")[0] ?? "");
  const branch = via?.params.get("branch");
  const cseq = parseCSeq(header(message, "cseq") ?? "");
  if (!branch || !cseq) return undefined;
  return `${branch}|${cseq.method === "ACK" ? "INVITE" : cseq.method}`;
}

/** RFC 3261 section 17.2.3: the branch, the top Via's sent-by, and the method. */
export function serverKey(request: SipRequest): string | undefined {
  const via = parseVia(headerValues(request, "via")[0] ?? "");
  const branch = via?.params.get("branch");
  if (!via || !branch) return undefined;
  const method = request.method === "ACK" ? "INVITE" : request.method;
  return `${branch}|${via.host}:${via.port ?? ""}|${method}`;
}

export type ClientEvents = {
  /** A response for the transaction user: every provisional, and the final one once. */
  response(response: SipResponse): void;
  /** No final response came in time (Timer B or F), or the transport failed. */
  timeout(): void;
  /** The transaction is over and may be forgotten. */
  terminated(): void;
};

/** The ACK a client INVITE transaction sends for a final response other than 2xx (RFC 3261 section 17.1.1.3). */
export function ackFor(invite: SipRequest, response: SipResponse): SipRequest {
  const via = headerValues(invite, "via")[0] ?? "";
  const keep = (name: string) => invite.headers.filter(([field]) => field === name);
  const cseq = parseCSeq(header(invite, "cseq") ?? "");
  const headers: SipHeaders = [
    ["via", via],
    ...keep("route"),
    ...keep("max-forwards"),
    ...keep("from"),
    ["to", header(response, "to") ?? header(invite, "to") ?? ""],
    ...keep("call-id"),
    ["cseq", `${cseq?.seq ?? 1} ACK`]
  ];
  return { type: "request", method: "ACK", uri: invite.uri, headers, body: Buffer.alloc(0) };
}

/** A request the relay sends, and the responses it gets. */
export class ClientTransaction {
  state: State;
  private readonly timers: TimerSet;
  private readonly invite: boolean;
  private interval = T1;

  constructor(
    readonly request: SipRequest,
    private readonly channel: Channel,
    private readonly events: ClientEvents,
    timers: Timers = realTimers
  ) {
    this.timers = new TimerSet(timers);
    this.invite = request.method === "INVITE";
    this.state = this.invite ? "calling" : "trying";
  }

  start(): void {
    this.channel.send(this.request);
    if (!this.channel.reliable) this.timers.set("retransmit", this.interval, () => this.retransmit());
    // Timer B (INVITE) or F: how long to wait for a final response at all.
    this.timers.set("timeout", 64 * T1, () => {
      if (this.state === "calling" || this.state === "trying" || this.state === "proceeding") {
        this.events.timeout();
        this.terminate();
      }
    });
  }

  private retransmit(): void {
    if (this.state !== "calling" && this.state !== "trying" && this.state !== "proceeding") return;
    // An INVITE stops being resent once anything has been heard (section 17.1.1.2).
    if (this.invite && this.state === "proceeding") return;
    this.channel.send(this.request);
    // Timer A doubles without limit; Timer E doubles up to T2, and stays at T2 once a provisional came.
    this.interval = this.invite ? this.interval * 2 : Math.min(this.interval * 2, T2);
    if (!this.invite && this.state === "proceeding") this.interval = T2;
    this.timers.set("retransmit", this.interval, () => this.retransmit());
  }

  receive(response: SipResponse): void {
    if (this.state === "terminated") return;
    const provisional = response.status < 200;
    if (provisional) {
      if (this.state === "calling" || this.state === "trying" || this.state === "proceeding") {
        this.state = "proceeding";
        if (this.invite) this.timers.clear("retransmit");
        this.events.response(response);
      }
      return;
    }
    if (this.invite && response.status < 300) {
      // RFC 6026: the 2xx goes up, and so does every retransmission of it, for 64*T1; the dialog acknowledges each.
      if (this.state !== "accepted") {
        this.state = "accepted";
        this.timers.clear("retransmit");
        this.timers.clear("timeout");
        this.timers.set("accepted", 64 * T1, () => this.terminate());
      }
      this.events.response(response);
      return;
    }
    if (this.state === "completed") {
      // A retransmitted final response: its ACK was lost, so send it again; the user has heard it already.
      if (this.invite) this.channel.send(ackFor(this.request, response));
      return;
    }
    if (this.state === "accepted") return;
    this.state = "completed";
    this.timers.clear("retransmit");
    this.timers.clear("timeout");
    if (this.invite) this.channel.send(ackFor(this.request, response));
    this.events.response(response);
    // Timer D (INVITE) or K: stay to absorb retransmissions, which a reliable transport does not make.
    const linger = this.channel.reliable ? 0 : this.invite ? 32_000 : T4;
    if (linger === 0) this.terminate();
    else this.timers.set("linger", linger, () => this.terminate());
  }

  /** The transport could not send: the request failed (RFC 3261 section 17.1.4). */
  transportFailed(): void {
    if (this.state === "terminated") return;
    if (this.state === "calling" || this.state === "trying" || this.state === "proceeding") this.events.timeout();
    this.terminate();
  }

  terminate(): void {
    if (this.state === "terminated") return;
    this.state = "terminated";
    this.timers.clearAll();
    this.events.terminated();
  }
}

export type ServerEvents = {
  /** The ACK for a final response other than 2xx: the transaction is done with. */
  acknowledged?(): void;
  /** A non-2xx final response to an INVITE was never acknowledged (Timer H). */
  timeout?(): void;
  terminated(): void;
};

/** A request the relay received, and the responses it sends. Retransmissions of the request are answered here. */
export class ServerTransaction {
  state: State;
  private readonly timers: TimerSet;
  private readonly invite: boolean;
  private last: SipResponse | undefined;
  private interval = T1;

  constructor(
    readonly request: SipRequest,
    private readonly channel: Channel,
    private readonly events: ServerEvents,
    timers: Timers = realTimers
  ) {
    this.timers = new TimerSet(timers);
    this.invite = request.method === "INVITE";
    this.state = this.invite ? "proceeding" : "trying";
  }

  /** Whether a final response has been sent. */
  get answered(): boolean {
    return this.last !== undefined && this.last.status >= 200;
  }

  /** Sends a response. A provisional after the final one, or a second final one, is ignored. */
  respond(response: SipResponse): void {
    if (this.state !== "trying" && this.state !== "proceeding") return;
    this.last = response;
    this.channel.send(response);
    if (response.status < 200) {
      this.state = "proceeding";
      return;
    }
    if (this.invite && response.status < 300) {
      // RFC 6026: retransmissions of the INVITE are absorbed for 64*T1; the dialog resends the 2xx until its ACK.
      this.state = "accepted";
      this.timers.set("accepted", 64 * T1, () => this.terminate());
      return;
    }
    this.state = "completed";
    if (this.invite) {
      // Timer G resends the response until the ACK comes; Timer H gives up on it.
      if (!this.channel.reliable) this.timers.set("retransmit", this.interval, () => this.retransmit());
      this.timers.set("timeout", 64 * T1, () => {
        if (this.state === "completed") {
          this.events.timeout?.();
          this.terminate();
        }
      });
    } else {
      // Timer J: absorb retransmitted requests a while.
      if (this.channel.reliable) this.terminate();
      else this.timers.set("linger", 64 * T1, () => this.terminate());
    }
  }

  private retransmit(): void {
    if (this.state !== "completed" || !this.last) return;
    this.channel.send(this.last);
    this.interval = Math.min(this.interval * 2, T2);
    this.timers.set("retransmit", this.interval, () => this.retransmit());
  }

  /** The same request again, or the ACK of a non-2xx final response. */
  receive(request: SipRequest): void {
    if (request.method === "ACK") {
      if (this.invite && this.state === "completed") {
        this.state = "confirmed";
        this.timers.clear("retransmit");
        this.timers.clear("timeout");
        this.events.acknowledged?.();
        // Timer I: absorb further ACKs.
        if (this.channel.reliable) this.terminate();
        else this.timers.set("linger", T4, () => this.terminate());
      }
      return;
    }
    // A retransmission: say again what was said last.
    if (this.last && (this.state === "proceeding" || this.state === "completed")) this.channel.send(this.last);
  }

  terminate(): void {
    if (this.state === "terminated") return;
    this.state = "terminated";
    this.timers.clearAll();
    this.events.terminated();
  }
}
