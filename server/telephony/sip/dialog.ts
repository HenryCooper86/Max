/**
 * SIP dialogs (RFC 3261 section 12): what two ends remember about a call
 * between them, so the requests within it (ACK, BYE, re-INVITE, REFER) reach
 * the right place and are numbered in order.
 */

import {
  formatNameAddr,
  header,
  headerValues,
  newBranch,
  parseCSeq,
  parseNameAddr,
  parseUri,
  type SipHeaders,
  type SipRequest,
  type SipResponse
} from "./message";

export type Dialog = {
  callId: string;
  localTag: string;
  remoteTag: string;
  /** The From and To URIs of the dialog, from this end's side. */
  localUri: string;
  remoteUri: string;
  /** Where requests in the dialog go: the other end's Contact. */
  remoteTarget: string;
  /** Record-Route entries, in the order requests use them. */
  routeSet: string[];
  /** The last CSeq number this end sent, and the last one it accepted from the other end. */
  localSeq: number;
  remoteSeq: number | undefined;
};

/** The key a dialog is found by. Call-ID and both tags; From and To swap with direction, so the key uses local and remote. */
export function dialogKey(callId: string, localTag: string, remoteTag: string): string {
  return `${callId}|${localTag}|${remoteTag}`;
}

/** The tag parameter of a From or To value. */
export function tagOf(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return parseNameAddr(value)?.params.get("tag") || undefined;
}

function uriOf(value: string | undefined): string | undefined {
  return value === undefined ? undefined : parseNameAddr(value)?.uri;
}

/** The URI of a Contact header, when it is a single usable sip: or sips: URI. */
function contactUri(message: { headers: SipHeaders }): string | undefined {
  const contacts = headerValues(message, "contact");
  if (contacts.length !== 1) return undefined;
  const uri = parseNameAddr(contacts[0]!)?.uri;
  const parsed = uri === undefined ? undefined : parseUri(uri);
  return parsed && parsed.scheme !== "tel" ? uri : undefined;
}

/**
 * The dialog an incoming INVITE makes when the relay answers it (section
 * 12.1.1). `localTag` is the To tag the relay put on its response.
 * Undefined when the INVITE lacks what a dialog needs.
 */
export function dialogAsCallee(invite: SipRequest, localTag: string): Dialog | undefined {
  const callId = header(invite, "call-id");
  const from = header(invite, "from");
  const remoteTag = tagOf(from);
  const remoteUri = uriOf(from);
  const localUri = uriOf(header(invite, "to"));
  const remoteTarget = contactUri(invite);
  const cseq = parseCSeq(header(invite, "cseq") ?? "");
  if (!callId || !remoteTag || !remoteUri || !localUri || !remoteTarget || !cseq) return undefined;
  return {
    callId,
    localTag,
    remoteTag,
    localUri,
    remoteUri,
    remoteTarget,
    routeSet: headerValues(invite, "record-route"),
    localSeq: 0,
    remoteSeq: cseq.seq
  };
}

/**
 * The dialog a 2xx (or a provisional with a To tag) to the relay's own
 * INVITE makes (section 12.1.2). The route set is the response's
 * Record-Route reversed.
 */
export function dialogAsCaller(invite: SipRequest, response: SipResponse): Dialog | undefined {
  const callId = header(invite, "call-id");
  const from = header(invite, "from");
  const localTag = tagOf(from);
  const localUri = uriOf(from);
  const to = header(response, "to");
  const remoteTag = tagOf(to);
  const remoteUri = uriOf(to);
  const remoteTarget = contactUri(response);
  const cseq = parseCSeq(header(invite, "cseq") ?? "");
  if (!callId || !localTag || !localUri || !remoteTag || !remoteUri || !remoteTarget || !cseq) return undefined;
  return {
    callId,
    localTag,
    remoteTag,
    localUri,
    remoteUri,
    remoteTarget,
    routeSet: headerValues(response, "record-route").reverse(),
    localSeq: cseq.seq,
    remoteSeq: undefined
  };
}

/**
 * Checks a request within the dialog is in order (section 12.2.2): a CSeq
 * lower than the last one accepted is out of order, and gets a 500. ACK and
 * CANCEL reuse their INVITE's number and are not checked.
 */
export function acceptRemoteSeq(dialog: Dialog, request: SipRequest): boolean {
  if (request.method === "ACK" || request.method === "CANCEL") return true;
  const cseq = parseCSeq(header(request, "cseq") ?? "");
  if (!cseq) return false;
  if (dialog.remoteSeq !== undefined && cseq.seq <= dialog.remoteSeq) return false;
  dialog.remoteSeq = cseq.seq;
  return true;
}

/** A target refresh (a re-INVITE or UPDATE) may move the other end: take its new Contact (section 12.2.2). */
export function refreshTarget(dialog: Dialog, message: SipRequest | SipResponse): void {
  const target = contactUri(message);
  if (target) dialog.remoteTarget = target;
}

/**
 * A request within the dialog (section 12.2.1.1). `via` is the relay's own
 * sent-by and transport; the branch is new. With a loose-routing route set
 * the request goes to the target URI through the routes; with a strict
 * router first (no `;lr`), the old RFC 2543 form puts the router in the
 * Request-URI and the target last in the routes.
 */
export function dialogRequest(
  dialog: Dialog,
  method: string,
  options: {
    via: { transport: string; sentBy: string };
    contact: string;
    headers?: SipHeaders;
    body?: Buffer;
    /** ACK for a 2xx reuses its INVITE's number; everything else takes the next one. */
    seq?: number;
  }
): SipRequest {
  const seq = options.seq ?? (dialog.localSeq += 1);
  let uri = dialog.remoteTarget;
  let routes = [...dialog.routeSet];
  const first = routes[0] === undefined ? undefined : parseNameAddr(routes[0]);
  if (first && !first.params.has("lr") && !parseUri(first.uri)?.params.has("lr")) {
    uri = first.uri;
    routes = [...routes.slice(1), `<${dialog.remoteTarget}>`];
  }
  const headers: SipHeaders = [
    ["via", `SIP/2.0/${options.via.transport} ${options.via.sentBy};branch=${newBranch()};rport`],
    ["max-forwards", "70"],
    ...routes.map((route): [string, string] => ["route", route]),
    ["from", formatNameAddr({ uri: dialog.localUri, params: new Map([["tag", dialog.localTag]]) })],
    ["to", formatNameAddr({ uri: dialog.remoteUri, params: new Map([["tag", dialog.remoteTag]]) })],
    ["call-id", dialog.callId],
    ["cseq", `${seq} ${method}`],
    ["contact", options.contact],
    ...(options.headers ?? [])
  ];
  if (method === "ACK")
    headers.splice(
      headers.findIndex(([name]) => name === "contact"),
      1
    );
  return { type: "request", method, uri, headers, body: options.body ?? Buffer.alloc(0) };
}
