/**
 * The relay as a SIP endpoint: messages in from the transport, matched to
 * transactions, and handed to the call layer as requests to answer or
 * responses to requests it sent (RFC 3261 sections 8, 17 and 18).
 *
 * The call layer sees each request once. Retransmissions, CANCEL, the ACK of
 * a refusal and the resending of a 2xx until its ACK all happen here.
 */

import type { Logger } from "../../logger";
import {
  formatVia,
  header,
  headerValues,
  newBranch,
  parseCSeq,
  parseVia,
  responseTo,
  type SipHeaders,
  type SipMessage,
  type SipRequest,
  type SipResponse
} from "./message";
import {
  clientKey,
  ClientTransaction,
  realTimers,
  serverKey,
  ServerTransaction,
  T1,
  T2,
  type Channel,
  type Timers
} from "./transactions";
import type { Peer, Transport, TransportName } from "./transport";

/** The most requests the relay works on at once; past it, new ones get 503 so a flood cannot grow the tables. */
const MAX_SERVER_TRANSACTIONS = 4096;
const MAX_CLIENT_TRANSACTIONS = 4096;

/** A request the call layer must answer: `respond` sends through its transaction. */
export type Incoming = {
  request: SipRequest;
  peer: Peer;
  respond(status: number, options?: { reason?: string; toTag?: string; headers?: SipHeaders; body?: Buffer }): void;
  /** True once a final response has gone. */
  readonly answered: boolean;
};

export type EndpointHandlers = {
  /** A new request, other than ACK and CANCEL. It must be answered with a final response. */
  request(incoming: Incoming): void;
  /** The ACK for a 2xx the relay sent to an INVITE. */
  ack?(request: SipRequest, peer: Peer): void;
  /** CANCEL of an INVITE not yet answered. The endpoint has answered the CANCEL; the INVITE gets 487 after this. */
  cancelled?(invite: SipRequest): void;
  /** A 2xx to the relay's INVITE that came after its transaction ended: its ACK was lost, so the dialog sends it again. */
  lateSuccess?(response: SipResponse, peer: Peer): void;
  /** A 2xx the relay sent to an INVITE was never acknowledged: the call must end (RFC 3261 section 13.3.1.4). */
  unacknowledged?(invite: SipRequest): void;
};

export type Endpoint = {
  /**
   * Sends a request in a new client transaction. `onProvisional` hears 1xx;
   * the promise settles with the final response, or `undefined` on a timeout
   * or a transport failure. For an INVITE, every 2xx (retransmissions too)
   * also goes to `onSuccess`, since the caller must ACK each.
   */
  request(
    request: SipRequest,
    peer: Peer,
    callbacks?: { onProvisional?(response: SipResponse): void; onSuccess?(response: SipResponse): void }
  ): Promise<SipResponse | undefined>;
  /** Sends a message outside any transaction: the ACK for a 2xx. */
  sendStateless(message: SipMessage, peer: Peer): void;
  /** A Via for a new request to `peer`, with a fresh branch. */
  via(peer: Peer): string;
  close(): Promise<void>;
};

const TRANSPORT_WORD: Record<TransportName, string> = { udp: "UDP", tcp: "TCP" };

export function createEndpoint(options: {
  /** Creates the transport, given what to call with each message. Tests pass a fake. */
  transport(onMessage: (message: SipMessage, peer: Peer) => void): Promise<Transport>;
  /** The address and port this endpoint puts in its Via headers, per transport (its sent-by). */
  sentBy: Partial<Record<TransportName, string>>;
  handlers: EndpointHandlers;
  /**
   * Whether to take a request from `peer` at all. One refused gets no answer, not even 100 Trying, so a scanner
   * cannot tell a SIP endpoint is there. Responses are matched to the relay's own requests and not checked here.
   */
  allowed?(peer: Peer): boolean;
  log: Logger;
  timers?: Timers;
}): Promise<Endpoint> {
  const timers = options.timers ?? realTimers;
  const { handlers, log } = options;
  const servers = new Map<string, ServerTransaction>();
  const clients = new Map<string, ClientTransaction>();
  /** 2xx responses to INVITEs that are resent until their ACK comes, by Call-ID and CSeq number. */
  const unacked = new Map<string, { stop(): void }>();
  let transport: Transport | undefined;

  const sentByOf = (name: TransportName): string | undefined => options.sentBy[name];

  const channelTo = (peer: Peer, onFailure?: () => void): Channel => ({
    reliable: peer.transport !== "udp",
    send(message) {
      transport?.send(message, peer).catch((error: unknown) => {
        log.debug("SIP send failed", {
          address: peer.address,
          message: error instanceof Error ? error.message : String(error)
        });
        onFailure?.();
      });
    }
  });

  /**
   * RFC 3261 section 18.2.1 and RFC 3581: note on the top Via where the
   * request really came from, so the response goes back there through a NAT.
   */
  const stampVia = (request: SipRequest, peer: Peer): void => {
    const index = request.headers.findIndex(([name]) => name === "via");
    if (index < 0) return;
    const [top, ...rest] = headerValues({ headers: [request.headers[index]!] }, "via");
    const via = parseVia(top ?? "");
    if (!via) return;
    if (via.host.replace(/^\[|\]$/g, "") !== peer.address) via.params.set("received", peer.address);
    if (via.params.has("rport")) {
      via.params.set("rport", String(peer.port));
      via.params.set("received", peer.address);
    }
    request.headers[index] = ["via", [formatVia(via), ...rest].join(", ")];
  };

  /** Where responses to a request go: its connection over TCP, the address it came from over UDP. */
  const replyPeer = (request: SipRequest, peer: Peer): Peer => {
    if (peer.transport !== "udp") return peer;
    const via = parseVia(headerValues(request, "via")[0] ?? "");
    const rport = Number(via?.params.get("rport"));
    // With rport the source port; without it, the port the sender said it listens on (RFC 3261 section 18.2.2).
    const port = Number.isInteger(rport) && rport > 0 ? rport : (via?.port ?? 5060);
    return { transport: "udp", address: peer.address, port };
  };

  const respondStateless = (request: SipRequest, peer: Peer, status: number, extra: SipHeaders = []): void => {
    transport?.send(responseTo(request, status, { headers: extra }), replyPeer(request, peer)).catch(() => {});
  };

  /** Resends a 2xx to an INVITE until the ACK comes (section 13.3.1.4), over UDP; over TCP it only waits. */
  const awaitAck = (invite: SipRequest, response: SipResponse, channel: Channel): void => {
    const key = `${header(invite, "call-id")}|${parseCSeq(header(invite, "cseq") ?? "")?.seq}`;
    unacked.get(key)?.stop();
    let interval = T1;
    let resend: unknown;
    const giveUp = timers.set(() => {
      stop();
      handlers.unacknowledged?.(invite);
    }, 64 * T1);
    const again = (): void => {
      channel.send(response);
      interval = Math.min(interval * 2, T2);
      resend = timers.set(again, interval);
    };
    if (!channel.reliable) resend = timers.set(again, interval);
    const stop = (): void => {
      timers.clear(giveUp);
      if (resend !== undefined) timers.clear(resend);
      unacked.delete(key);
    };
    unacked.set(key, { stop });
  };

  const onRequest = (request: SipRequest, peer: Peer): void => {
    stampVia(request, peer);
    const key = serverKey(request);
    if (!key) return;

    if (request.method === "ACK") {
      const transaction = servers.get(key);
      if (transaction) {
        transaction.receive(request);
        return;
      }
      // The ACK for a 2xx has a branch of its own: it belongs to the dialog.
      const seq = parseCSeq(header(request, "cseq") ?? "")?.seq;
      const waiting = unacked.get(`${header(request, "call-id")}|${seq}`);
      waiting?.stop();
      handlers.ack?.(request, peer);
      return;
    }

    const existing = servers.get(key);
    if (existing) {
      existing.receive(request);
      return;
    }

    const maxForwards = header(request, "max-forwards");
    if (maxForwards !== undefined && Number(maxForwards) <= 0 && request.method !== "OPTIONS") {
      respondStateless(request, peer, 483);
      return;
    }

    if (request.method === "CANCEL") {
      // A CANCEL names its INVITE by the same branch (section 9.2).
      const invite = servers.get(key.replace(/\|CANCEL$/, "|INVITE"));
      if (!invite) {
        respondStateless(request, peer, 481);
        return;
      }
      respondStateless(request, peer, 200);
      if (!invite.answered) {
        handlers.cancelled?.(invite.request);
        if (!invite.answered) invite.respond(responseTo(invite.request, 487));
      }
      return;
    }

    if (servers.size >= MAX_SERVER_TRANSACTIONS) {
      respondStateless(request, peer, 503, [["retry-after", "5"]]);
      return;
    }

    const channel = channelTo(replyPeer(request, peer));
    const transaction = new ServerTransaction(
      request,
      channel,
      {
        terminated: () => {
          if (servers.get(key) === transaction) servers.delete(key);
        }
      },
      timers
    );
    servers.set(key, transaction);
    // Say at once that the INVITE arrived, so the other end stops resending it (section 17.2.1).
    if (request.method === "INVITE") transaction.respond(responseTo(request, 100));

    const incoming: Incoming = {
      request,
      peer,
      get answered() {
        return transaction.answered;
      },
      respond(status, extra = {}) {
        if (transaction.answered) return;
        const response = responseTo(request, status, extra);
        transaction.respond(response);
        if (request.method === "INVITE" && status >= 200 && status < 300) awaitAck(request, response, channel);
      }
    };
    try {
      handlers.request(incoming);
    } catch (error) {
      log.error("SIP request handler failed", {
        method: request.method,
        message: error instanceof Error ? error.message : String(error)
      });
      if (!transaction.answered) incoming.respond(500);
    }
  };

  const onResponse = (response: SipResponse, peer: Peer): void => {
    const key = clientKey(response);
    const transaction = key === undefined ? undefined : clients.get(key);
    if (transaction) {
      transaction.receive(response);
      return;
    }
    // A late 2xx is passed on only when its top Via is the relay's own (section 18.1.2): others were not meant for it.
    const via = parseVia(headerValues(response, "via")[0] ?? "");
    const sentBy = sentByOf(peer.transport);
    const viaSentBy = via ? `${via.host}${via.port !== undefined ? `:${via.port}` : ""}` : undefined;
    if (!sentBy || viaSentBy !== sentBy.toLowerCase()) return;
    const cseq = parseCSeq(header(response, "cseq") ?? "");
    if (cseq?.method === "INVITE" && response.status >= 200 && response.status < 300)
      handlers.lateSuccess?.(response, peer);
  };

  const onMessage = (message: SipMessage, peer: Peer): void => {
    try {
      if (message.type === "request") {
        if (options.allowed && !options.allowed(peer)) return;
        onRequest(message, peer);
      } else onResponse(message, peer);
    } catch (error) {
      log.warn("SIP message dropped", { message: error instanceof Error ? error.message : String(error) });
    }
  };

  return options.transport(onMessage).then((created) => {
    transport = created;
    return {
      request(request, peer, callbacks = {}) {
        return new Promise<SipResponse | undefined>((resolve) => {
          const key = clientKey(request);
          if (!key || clients.size >= MAX_CLIENT_TRANSACTIONS) {
            resolve(undefined);
            return;
          }
          let settled = false;
          const settle = (response: SipResponse | undefined): void => {
            if (settled) return;
            settled = true;
            resolve(response);
          };
          // A transport failure ends the transaction at once (section 17.1.4), so `transaction` is read lazily.
          let transaction: ClientTransaction | undefined = undefined;
          const channel = channelTo(peer, () => transaction?.transportFailed());
          transaction = new ClientTransaction(
            request,
            channel,
            {
              response: (response) => {
                if (response.status < 200) callbacks.onProvisional?.(response);
                else {
                  if (request.method === "INVITE" && response.status < 300) callbacks.onSuccess?.(response);
                  settle(response);
                }
              },
              timeout: () => settle(undefined),
              terminated: () => {
                if (clients.get(key) === transaction) clients.delete(key);
                settle(undefined);
              }
            },
            timers
          );
          clients.set(key, transaction);
          transaction.start();
        });
      },
      sendStateless(message, peer) {
        transport?.send(message, peer).catch(() => {});
      },
      via(peer) {
        const name = peer.transport === "udp" ? "udp" : "tcp";
        const sentBy = sentByOf(name) ?? "invalid";
        return `SIP/2.0/${TRANSPORT_WORD[name]} ${sentBy};branch=${newBranch()};rport`;
      },
      async close() {
        for (const transaction of [...servers.values()]) transaction.terminate();
        for (const transaction of [...clients.values()]) transaction.terminate();
        for (const waiting of [...unacked.values()]) waiting.stop();
        await transport?.close();
      }
    };
  });
}
