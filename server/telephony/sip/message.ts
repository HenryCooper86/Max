/**
 * SIP messages (RFC 3261 section 7): reading them off the network and writing
 * them back.
 *
 * Anything that reaches port 5060 is untrusted, and most of it is scanners.
 * So the reader is strict about shape and size, and never throws: a message
 * it cannot read is `undefined`, and the endpoint drops it.
 */

import { randomBytes } from "node:crypto";

/** The largest message taken in one datagram, and the most a stream may hold for one message. */
export const MAX_DATAGRAM_BYTES = 16 * 1024;
const MAX_STREAM_MESSAGE_BYTES = 64 * 1024;
const MAX_HEADERS = 100;
const MAX_HEADER_LINE = 8 * 1024;

/** Header fields by lower-case full name, in the order they came. */
export type SipHeaders = [name: string, value: string][];

export type SipRequest = { type: "request"; method: string; uri: string; headers: SipHeaders; body: Buffer };
export type SipResponse = { type: "response"; status: number; reason: string; headers: SipHeaders; body: Buffer };
export type SipMessage = SipRequest | SipResponse;

/** RFC 3261 section 7.3.3 and its extensions: the one-letter forms of header names. */
const COMPACT: Record<string, string> = {
  i: "call-id",
  m: "contact",
  e: "content-encoding",
  l: "content-length",
  c: "content-type",
  f: "from",
  s: "subject",
  k: "supported",
  t: "to",
  v: "via",
  o: "event",
  r: "refer-to",
  b: "referred-by",
  u: "allow-events",
  x: "session-expires"
};

/** How header names are written out: the usual capitalisation, which some equipment still expects. */
const WRITTEN: Record<string, string> = {
  "call-id": "Call-ID",
  cseq: "CSeq",
  "www-authenticate": "WWW-Authenticate",
  rack: "RAck",
  rseq: "RSeq",
  "p-asserted-identity": "P-Asserted-Identity"
};

/** Headers whose comma-separated values are separate entries (RFC 3261 section 7.3.1). */
const LISTS = new Set(["via", "route", "record-route", "contact", "allow", "supported", "require", "unsupported"]);

const TOKEN = /^[A-Za-z0-9.!%*_+`'~-]+$/;
/** Methods are case-sensitive tokens (RFC 3261 section 25.1); INVITE and invite are different methods. */
const METHOD = /^[A-Za-z0-9.!%*_+`'~-]{1,64}$/;
const REQUIRED = ["via", "from", "to", "call-id", "cseq"];

/** A header name as the relay keeps it: the full name, in lower case. */
function canonicalName(name: string): string {
  const lower = name.toLowerCase();
  return COMPACT[lower] ?? lower;
}

function writtenName(name: string): string {
  return (
    WRITTEN[name] ?? name.replace(/(^|-)([a-z])/g, (_, dash: string, letter: string) => dash + letter.toUpperCase())
  );
}

/** The header block and the body, split at the first empty line. */
function splitHead(data: Buffer): { head: string; body: Buffer } | undefined {
  let end = data.indexOf("\r\n\r\n");
  let gap = 4;
  if (end < 0) {
    end = data.indexOf("\n\n");
    gap = 2;
  }
  if (end < 0) return undefined;
  return { head: data.subarray(0, end).toString("utf8"), body: data.subarray(end + gap) };
}

/** Reads a start line and header lines. Undefined when they are not a SIP message's. */
function parseHead(head: string): Omit<SipRequest, "body"> | Omit<SipResponse, "body"> | undefined {
  const lines = head.split(/\r?\n/);
  const start = lines.shift() ?? "";
  // Unfold continuation lines (a line starting with a space or tab belongs to the one before).
  const fields: string[] = [];
  for (const line of lines) {
    if (line.length > MAX_HEADER_LINE) return undefined;
    if (/^[ \t]/.test(line)) {
      if (fields.length === 0) return undefined;
      fields[fields.length - 1] += ` ${line.trim()}`;
    } else if (line.length > 0) {
      fields.push(line);
    }
  }
  if (fields.length > MAX_HEADERS) return undefined;
  const headers: SipHeaders = [];
  for (const field of fields) {
    const colon = field.indexOf(":");
    if (colon <= 0) return undefined;
    const name = field.slice(0, colon).trim();
    if (!TOKEN.test(name)) return undefined;
    headers.push([canonicalName(name), field.slice(colon + 1).trim()]);
  }
  const response = /^SIP\/2\.0 ([1-6]\d\d) ?(.*)$/i.exec(start);
  if (response) return { type: "response", status: Number(response[1]), reason: response[2] ?? "", headers };
  const request = /^(\S+) (\S+) SIP\/2\.0$/i.exec(start);
  if (!request || !METHOD.test(request[1]!)) return undefined;
  return { type: "request", method: request[1]!, uri: request[2]!, headers };
}

/** Whether the headers every message must have are there and readable. */
function wellFormed(message: SipMessage): boolean {
  for (const name of REQUIRED) if (header(message, name) === undefined) return false;
  const cseq = parseCSeq(header(message, "cseq")!);
  if (!cseq) return false;
  // A request's CSeq names its own method (RFC 3261 section 8.1.1.5).
  if (message.type === "request" && cseq.method !== message.method) return false;
  return parseVia(headerValues(message, "via")[0] ?? "") !== undefined;
}

/** The Content-Length a message declares: a number, absent, or unreadable. */
function declaredLength(headers: SipHeaders): number | undefined | null {
  const value = headers.find(([name]) => name === "content-length")?.[1];
  if (value === undefined) return undefined;
  return /^\d{1,7}$/.test(value) ? Number(value) : null;
}

/** Reads one message from a datagram. Undefined when it is not a well-formed SIP message. */
export function parseMessage(data: Buffer, maxBytes = MAX_DATAGRAM_BYTES): SipMessage | undefined {
  if (data.length === 0 || data.length > maxBytes) return undefined;
  const split = splitHead(data);
  if (!split) return undefined;
  const head = parseHead(split.head);
  if (!head) return undefined;
  const length = declaredLength(head.headers);
  if (length === null) return undefined;
  // A datagram without Content-Length has the rest of the datagram as its body; one that declares more than it
  // carries was cut short on the way (RFC 3261 section 18.3).
  if (length !== undefined && length > split.body.length) return undefined;
  const body = Buffer.from(length === undefined ? split.body : split.body.subarray(0, length));
  const message = { ...head, body } as SipMessage;
  return wellFormed(message) ? message : undefined;
}

/**
 * Cuts a TCP or TLS byte stream into messages (RFC 3261 section 18.3: on a
 * stream every message carries Content-Length). Empty lines between messages
 * are keep-alives (RFC 5626 section 4.4.1): a double one is a ping, which
 * `pong` answers with a single empty line.
 */
export class StreamFramer {
  private buffer: Buffer = Buffer.alloc(0);

  constructor(private readonly maxBytes = MAX_STREAM_MESSAGE_BYTES) {}

  /** Takes more bytes. Returns whole messages, whether a ping came, and `broken` when the stream cannot go on. */
  push(chunk: Buffer): { messages: SipMessage[]; ping: boolean; broken: boolean } {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const messages: SipMessage[] = [];
    let ping = false;
    for (;;) {
      let skipped = 0;
      while (this.buffer[skipped] === 0x0d || this.buffer[skipped] === 0x0a) skipped += 1;
      if (skipped > 0) {
        if (this.buffer.subarray(0, skipped).includes("\r\n\r\n")) ping = true;
        this.buffer = this.buffer.subarray(skipped);
      }
      if (this.buffer.length === 0) break;
      const end = this.buffer.indexOf("\r\n\r\n");
      if (end < 0) {
        if (this.buffer.length > this.maxBytes) return { messages, ping, broken: true };
        break;
      }
      const head = parseHead(this.buffer.subarray(0, end).toString("utf8"));
      const length = head ? declaredLength(head.headers) : null;
      if (!head || length === null) return { messages, ping, broken: true };
      const total = end + 4 + (length ?? 0);
      if (total > this.maxBytes) return { messages, ping, broken: true };
      if (this.buffer.length < total) break;
      const message = { ...head, body: Buffer.from(this.buffer.subarray(end + 4, total)) } as SipMessage;
      this.buffer = this.buffer.subarray(total);
      // A message that is framed right but malformed inside is dropped; the stream goes on.
      if (wellFormed(message)) messages.push(message);
    }
    return { messages, ping, broken: false };
  }
}

/** The answer to a keep-alive ping on a stream. */
export const PONG = Buffer.from("\r\n");

/** Writes a message out, with its Content-Length set from its body. */
export function serialize(message: SipMessage): Buffer {
  const start =
    message.type === "request"
      ? `${message.method} ${message.uri} SIP/2.0`
      : `SIP/2.0 ${message.status} ${message.reason}`;
  const lines = [start];
  for (const [name, value] of message.headers) {
    if (name === "content-length") continue;
    lines.push(`${writtenName(name)}: ${value}`);
  }
  lines.push(`Content-Length: ${message.body.length}`, "", "");
  return Buffer.concat([Buffer.from(lines.join("\r\n"), "utf8"), message.body]);
}

/** The first value of a header, or undefined. For list headers, the first entry. */
export function header(message: { headers: SipHeaders }, name: string): string | undefined {
  const wanted = canonicalName(name);
  const found = message.headers.find(([field]) => field === wanted)?.[1];
  if (found === undefined || !LISTS.has(wanted)) return found;
  return splitList(found)[0];
}

/** Every value of a header, with comma-separated lists split into their entries. */
export function headerValues(message: { headers: SipHeaders }, name: string): string[] {
  const wanted = canonicalName(name);
  const values = message.headers.filter(([field]) => field === wanted).map(([, value]) => value);
  return LISTS.has(wanted) ? values.flatMap(splitList) : values;
}

/** Splits at commas that are not inside quotes or angle brackets. */
function splitList(value: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  let angled = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (quoted && ch === "\\") {
      current += ch + (value[i + 1] ?? "");
      i += 1;
      continue;
    }
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === "<") angled = true;
    else if (!quoted && ch === ">") angled = false;
    if (ch === "," && !quoted && !angled) {
      if (current.trim()) parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/** Parameters after `;` in a header or URI: lower-case names, `""` for a name with no value. */
function parseParams(text: string): Map<string, string> {
  const params = new Map<string, string>();
  for (const part of text.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const equals = trimmed.indexOf("=");
    const name = (equals < 0 ? trimmed : trimmed.slice(0, equals)).trim().toLowerCase();
    let value = equals < 0 ? "" : trimmed.slice(equals + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
    if (name && !params.has(name)) params.set(name, value);
  }
  return params;
}

function formatParams(params: Map<string, string>): string {
  return [...params].map(([name, value]) => (value === "" ? `;${name}` : `;${name}=${value}`)).join("");
}

export type SipUri = {
  scheme: "sip" | "sips" | "tel";
  user?: string;
  host: string;
  port?: number;
  params: Map<string, string>;
};

/** Reads a sip:, sips: or tel: URI. Undefined for anything else. */
export function parseUri(text: string): SipUri | undefined {
  const match = /^(sips?|tel):(?:([^@;?]+)@)?([^;?]*)((?:;[^?]*)?)(?:\?.*)?$/i.exec(text.trim());
  if (!match) return undefined;
  const scheme = match[1]!.toLowerCase() as SipUri["scheme"];
  if (scheme === "tel") {
    if (match[2] !== undefined || !match[3]) return undefined;
    return { scheme, host: match[3], params: parseParams(match[4] ?? "") };
  }
  const hostPort = match[3] ?? "";
  const bracketed = /^\[([0-9a-f:.]+)\](?::(\d{1,5}))?$/i.exec(hostPort);
  const plain = /^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(hostPort);
  const parts = bracketed ?? plain;
  if (!parts) return undefined;
  const port = parts[2] === undefined ? undefined : Number(parts[2]);
  if (port !== undefined && (port < 1 || port > 65535)) return undefined;
  const user = match[2] === undefined ? undefined : match[2].replace(/:.*$/, "");
  return {
    scheme,
    ...(user !== undefined ? { user } : {}),
    host: bracketed ? `[${parts[1]}]` : parts[1]!.toLowerCase(),
    ...(port !== undefined ? { port } : {}),
    params: parseParams(match[4] ?? "")
  };
}

export function formatUri(uri: SipUri): string {
  if (uri.scheme === "tel") return `tel:${uri.host}${formatParams(uri.params)}`;
  return `${uri.scheme}:${uri.user !== undefined ? `${uri.user}@` : ""}${uri.host}${
    uri.port !== undefined ? `:${uri.port}` : ""
  }${formatParams(uri.params)}`;
}

/** A From, To, Contact, Route or Refer-To value: an optional display name, the URI, and header parameters. */
export type NameAddr = { display?: string; uri: string; params: Map<string, string> };

export function parseNameAddr(value: string): NameAddr | undefined {
  const text = value.trim();
  const angled = /^(?:"((?:[^"\\]|\\.)*)"|([^<"]*?))\s*<([^>]+)>(.*)$/.exec(text);
  if (angled) {
    const display = (angled[1] ?? angled[2] ?? "").trim();
    return {
      ...(display ? { display: angled[1] !== undefined ? display.replace(/\\(.)/g, "$1") : display } : {}),
      uri: angled[3]!.trim(),
      params: parseParams(angled[4] ?? "")
    };
  }
  // The bare form: everything after the first ";" belongs to the header, not the URI (RFC 3261 section 20.10).
  if (/[<>"\s,]/.test((text.split(";")[0] ?? "").trim())) return undefined;
  const semicolon = text.indexOf(";");
  const uri = (semicolon < 0 ? text : text.slice(0, semicolon)).trim();
  if (!uri) return undefined;
  return { uri, params: parseParams(semicolon < 0 ? "" : text.slice(semicolon)) };
}

export function formatNameAddr(nameAddr: NameAddr): string {
  const display = nameAddr.display ? `"${nameAddr.display.replace(/["\\]/g, "\\$&")}" ` : "";
  return `${display}<${nameAddr.uri}>${formatParams(nameAddr.params)}`;
}

export type Via = {
  transport: string;
  host: string;
  port?: number;
  params: Map<string, string>;
};

/** Reads one Via entry: `SIP/2.0/UDP host:port;branch=...`. */
export function parseVia(value: string): Via | undefined {
  const match =
    /^SIP\s*\/\s*2\.0\s*\/\s*([A-Za-z]+)\s+(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(?:\s*:\s*(\d{1,5}))?\s*(.*)$/.exec(
      value.trim()
    );
  if (!match) return undefined;
  const port = match[3] === undefined ? undefined : Number(match[3]);
  if (port !== undefined && (port < 1 || port > 65535)) return undefined;
  return {
    transport: match[1]!.toUpperCase(),
    host: match[2]!.toLowerCase(),
    ...(port !== undefined ? { port } : {}),
    params: parseParams(match[4] ?? "")
  };
}

export function formatVia(via: Via): string {
  return `SIP/2.0/${via.transport} ${via.host}${via.port !== undefined ? `:${via.port}` : ""}${formatParams(via.params)}`;
}

/** Reads `CSeq: 4711 INVITE`. */
export function parseCSeq(value: string): { seq: number; method: string } | undefined {
  const match = /^(\d{1,10})\s+([A-Za-z0-9.!%*_+`'~-]{1,64})$/.exec(value.trim());
  if (!match) return undefined;
  const seq = Number(match[1]);
  return seq < 2 ** 31 ? { seq, method: match[2]! } : undefined;
}

/** A branch id for a new transaction, with RFC 3261's magic cookie. */
export function newBranch(): string {
  return `z9hG4bK${randomBytes(12).toString("hex")}`;
}

/** A From or To tag. */
export function newTag(): string {
  return randomBytes(8).toString("hex");
}

export function newCallId(): string {
  return randomBytes(16).toString("hex");
}

/** The reason phrases the relay sends. */
const REASONS: Record<number, string> = {
  100: "Trying",
  180: "Ringing",
  183: "Session Progress",
  200: "OK",
  202: "Accepted",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  407: "Proxy Authentication Required",
  408: "Request Timeout",
  415: "Unsupported Media Type",
  420: "Bad Extension",
  480: "Temporarily Unavailable",
  481: "Call/Transaction Does Not Exist",
  486: "Busy Here",
  487: "Request Terminated",
  488: "Not Acceptable Here",
  491: "Request Pending",
  500: "Server Internal Error",
  501: "Not Implemented",
  503: "Service Unavailable",
  603: "Decline"
};

/**
 * A response to `request` (RFC 3261 section 8.2.6.2): its Via entries, From,
 * Call-ID and CSeq, and its To with `toTag` added when the To has no tag yet.
 */
export function responseTo(
  request: SipRequest,
  status: number,
  options: { reason?: string; toTag?: string; headers?: SipHeaders; body?: Buffer } = {}
): SipResponse {
  const copied = request.headers.filter(
    ([name]) => name === "via" || name === "from" || name === "call-id" || name === "cseq"
  );
  let to = header(request, "to") ?? "";
  if (options.toTag && status > 100) {
    const parsed = parseNameAddr(to);
    if (parsed && !parsed.params.has("tag")) {
      parsed.params.set("tag", options.toTag);
      to = formatNameAddr(parsed);
    }
  }
  const headers: SipHeaders = [];
  for (const entry of copied) {
    headers.push(entry);
    if (entry[0] === "from") headers.push(["to", to]);
  }
  return {
    type: "response",
    status,
    reason: options.reason ?? REASONS[status] ?? "Unknown",
    headers: [...headers, ...(options.headers ?? [])],
    body: options.body ?? Buffer.alloc(0)
  };
}
