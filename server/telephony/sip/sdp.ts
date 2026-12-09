/**
 * SDP offer and answer (RFC 3264) for a phone call with one audio stream.
 * Pure functions: text in, text or a plan out, nothing thrown on bad input,
 * because the text comes straight off the network. Only plain RTP/AVP is
 * handled; secure media is refused until SRTP exists.
 */

export type Codec = "opus" | "pcmu" | "pcma";
type Direction = "sendrecv" | "sendonly" | "recvonly" | "inactive";

/** What a call's audio was agreed as. */
export type AudioPlan = {
  codec: Codec;
  /** The payload type both sides use for the codec (the offerer's number). */
  payloadType: number;
  /** RFC 4733 digits: their payload type, when both sides have them. */
  dtmfPayloadType?: number;
  /** Where to send RTP: the remote address and port. */
  remote: { address: string; port: number };
  /** As the relay sees it: "sendrecv", or "sendonly"/"recvonly"/"inactive" when held. */
  direction: Direction;
  /** Packet time in ms (20 unless the remote asked otherwise via a=ptime; clamped to 10..60). */
  ptime: number;
};

type Attribute = { name: string; value?: string };

type MediaSection = {
  type: string;
  port: number;
  protocol: string;
  formats: string[];
  /** The media-level c= address, which beats the session-level one. */
  connection?: string;
  attributes: Attribute[];
};

export type SessionDescription = {
  origin: { id: string; version: string; address: string };
  /** The session-level c= address. */
  connection?: string;
  attributes: Attribute[];
  media: MediaSection[];
};

const MAX_BYTES = 16 * 1024;
const MAX_MEDIA = 64;
const MAX_ATTRIBUTES = 200;
const DIRECTIONS: readonly string[] = ["sendrecv", "sendonly", "recvonly", "inactive"];
const DEFAULT_PTIME = 20;

const OPUS_PAYLOAD_TYPE = 111;
const DTMF_PAYLOAD_TYPE = 101;
const STATIC_PAYLOAD_TYPES: Record<Exclude<Codec, "opus">, number> = { pcmu: 0, pcma: 8 };

/** The address on a c= line: "IN IP4 1.2.3.4" or "IN IP6 ::1/…". */
function parseConnection(value: string): string | undefined {
  const parts = value.trim().split(/\s+/);
  if (parts.length !== 3 || parts[0] !== "IN" || (parts[1] !== "IP4" && parts[1] !== "IP6")) return undefined;
  const address = parts[2]?.split("/")[0];
  return address ? address : undefined;
}

/** Parses SDP text (CRLF or LF line endings). Undefined when it is not usable SDP. */
export function parseSdp(text: string): SessionDescription | undefined {
  if (typeof text !== "string" || text.length === 0 || Buffer.byteLength(text, "utf8") > MAX_BYTES) return undefined;
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 0 || lines[0] !== "v=0") return undefined;

  let origin: SessionDescription["origin"] | undefined;
  let connection: string | undefined;
  const attributes: Attribute[] = [];
  const media: MediaSection[] = [];
  let current: MediaSection | undefined;
  let attributeCount = 0;

  for (const line of lines.slice(1)) {
    if (!/^[a-z]=/.test(line)) return undefined;
    const kind = line[0];
    const value = line.slice(2);
    if (kind === "o") {
      const parts = value.trim().split(/\s+/);
      if (origin || parts.length !== 6) return undefined;
      origin = { id: parts[1] ?? "", version: parts[2] ?? "", address: parts[5] ?? "" };
    } else if (kind === "c") {
      const address = parseConnection(value);
      if (!address) return undefined;
      if (current) current.connection = address;
      else connection = address;
    } else if (kind === "m") {
      if (media.length >= MAX_MEDIA) return undefined;
      const parts = value.trim().split(/\s+/);
      if (parts.length < 4) return undefined;
      const portText = parts[1]?.split("/")[0] ?? "";
      const port = /^\d{1,5}$/.test(portText) ? Number(portText) : -1;
      if (port < 0 || port > 65535) return undefined;
      current = { type: parts[0] ?? "", port, protocol: parts[2] ?? "", formats: parts.slice(3), attributes: [] };
      media.push(current);
    } else if (kind === "a") {
      attributeCount += 1;
      if (attributeCount > MAX_ATTRIBUTES) return undefined;
      const colon = value.indexOf(":");
      const attribute: Attribute =
        colon < 0 ? { name: value } : { name: value.slice(0, colon), value: value.slice(colon + 1) };
      (current ? current.attributes : attributes).push(attribute);
    }
  }
  if (!origin || media.length === 0) return undefined;
  return { origin, connection, attributes, media };
}

function attributeValue(attributes: Attribute[], name: string): string | undefined {
  return attributes.find((a) => a.name === name && a.value !== undefined)?.value;
}

/** Which codec a payload type is in this m-line, if it is one the relay knows. */
function codecOf(section: MediaSection, payloadType: number): Codec | undefined {
  const rtpmap = section.attributes
    .filter((a) => a.name === "rtpmap" && a.value !== undefined)
    .map((a) => /^(\d+)\s+([^/\s]+)\/(\d+)(?:\/(\d+))?\s*$/.exec(a.value ?? ""))
    .find((m) => m !== null && Number(m[1]) === payloadType);
  if (!rtpmap) {
    // Static types need no rtpmap line.
    if (payloadType === STATIC_PAYLOAD_TYPES.pcmu) return "pcmu";
    if (payloadType === STATIC_PAYLOAD_TYPES.pcma) return "pcma";
    return undefined;
  }
  const name = (rtpmap[2] ?? "").toLowerCase();
  const rate = Number(rtpmap[3]);
  const channels = rtpmap[4] === undefined ? 1 : Number(rtpmap[4]);
  if (name === "pcmu" && rate === 8000 && channels === 1) return "pcmu";
  if (name === "pcma" && rate === 8000 && channels === 1) return "pcma";
  // RFC 7587: opus is always 48000/2 in SDP, whatever the actual channel count.
  if (name === "opus" && rate === 48000 && channels === 2 && payloadType >= 96 && payloadType <= 127) return "opus";
  return undefined;
}

/** The telephone-event payload type (8 kHz) and its fmtp, when the m-line has one. */
function dtmfOf(section: MediaSection): { payloadType: number; fmtp: string } | undefined {
  for (const a of section.attributes) {
    const m = a.name === "rtpmap" ? /^(\d+)\s+telephone-event\/8000\s*$/i.exec(a.value ?? "") : null;
    if (!m) continue;
    const payloadType = Number(m[1]);
    if (!section.formats.includes(String(payloadType))) continue;
    const fmtp = /^\d+\s+([0-9,-]+)$/.exec(
      section.attributes.find((f) => f.name === "fmtp" && (f.value ?? "").startsWith(`${payloadType} `))?.value ?? ""
    );
    return { payloadType, fmtp: fmtp?.[1] ?? "0-16" };
  }
  return undefined;
}

/** The first of `wanted` (in its order) that the m-line carries, with the line's payload type for it. */
function pickCodec(section: MediaSection, wanted: Codec[]): { codec: Codec; payloadType: number } | undefined {
  const offered: { codec: Codec; payloadType: number }[] = [];
  for (const format of section.formats) {
    if (!/^\d{1,3}$/.test(format)) continue;
    const payloadType = Number(format);
    const codec = payloadType <= 127 ? codecOf(section, payloadType) : undefined;
    if (codec) offered.push({ codec, payloadType });
  }
  for (const codec of wanted) {
    const found = offered.find((o) => o.codec === codec);
    if (found) return found;
  }
  return undefined;
}

function isHoldAddress(address: string): boolean {
  return address === "0.0.0.0" || /^[0:]+$/.test(address);
}

/** The direction the remote declared for the stream; media-level beats session-level. */
function declaredDirection(description: SessionDescription, section: MediaSection): Direction {
  const find = (attributes: Attribute[]) =>
    attributes.find((a) => DIRECTIONS.includes(a.name))?.name as Direction | undefined;
  return find(section.attributes) ?? find(description.attributes) ?? "sendrecv";
}

function packetTime(section: MediaSection): number {
  const value = Number(attributeValue(section.attributes, "ptime"));
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_PTIME;
  return Math.min(60, Math.max(10, Math.round(value)));
}

function flip(direction: Direction): Direction {
  if (direction === "sendonly") return "recvonly";
  if (direction === "recvonly") return "sendonly";
  return direction;
}

/** Checks the audio m-line can carry RTP to us, and says where. */
function remoteOf(description: SessionDescription, section: MediaSection): { address: string; port: number } | string {
  if (section.protocol !== "RTP/AVP") return `unsupported media protocol ${section.protocol.slice(0, 32)}`;
  if (section.port === 0) return "audio stream rejected (port 0)";
  const address = section.connection ?? description.connection;
  if (!address) return "no connection address";
  return { address, port: section.port };
}

function ipVersion(address: string): string {
  return address.includes(":") ? "IP6" : "IP4";
}

function rtpmapLine(codec: Codec, payloadType: number): string {
  return codec === "opus"
    ? `a=rtpmap:${payloadType} opus/48000/2`
    : `a=rtpmap:${payloadType} ${codec.toUpperCase()}/8000`;
}

function header(address: string, session: { id: string; version: number }): string[] {
  const family = ipVersion(address);
  return [
    "v=0",
    `o=max ${session.id} ${session.version} IN ${family} ${address}`,
    "s=Max",
    `c=IN ${family} ${address}`,
    "t=0 0"
  ];
}

/**
 * Answers an offer. The relay's own preference order picks the codec, so a
 * remote that lists G.711 first still gets Opus when the relay prefers it.
 */
export function answerOffer(input: {
  offer: SessionDescription;
  codecs: Codec[];
  /** The relay's address in the answer (c= and o=), and its RTP port. */
  local: { address: string; port: number };
  /** o= session id and version, so a re-INVITE answer can bump the version. */
  session: { id: string; version: number };
}): { answer: string; plan: AudioPlan } | { refused: string } {
  const { offer, codecs, local, session } = input;
  let chosen: { section: MediaSection; codec: Codec; payloadType: number } | undefined;
  for (const section of offer.media) {
    if (section.type !== "audio") continue;
    const pick = pickCodec(section, codecs);
    if (pick) {
      chosen = { section, ...pick };
      break;
    }
  }
  if (!chosen)
    return { refused: offer.media.some((m) => m.type === "audio") ? "no usable audio codec" : "no audio stream" };
  const { section, codec, payloadType } = chosen;
  const remote = remoteOf(offer, section);
  if (typeof remote === "string") return { refused: remote };

  const held = isHoldAddress(remote.address);
  const direction = held ? "inactive" : flip(declaredDirection(offer, section));
  const ptime = packetTime(section);
  const dtmf = dtmfOf(section);

  const lines = header(local.address, session);
  for (const other of offer.media) {
    if (other !== section) {
      // RFC 3264 section 6: every offered stream gets an answer line; port 0 declines it.
      lines.push(`m=${other.type} 0 ${other.protocol} ${other.formats[0]}`);
      continue;
    }
    const formats = dtmf ? [payloadType, dtmf.payloadType] : [payloadType];
    lines.push(`m=audio ${local.port} RTP/AVP ${formats.join(" ")}`, rtpmapLine(codec, payloadType));
    if (codec === "opus") lines.push(`a=fmtp:${payloadType} useinbandfec=1`);
    if (dtmf)
      lines.push(`a=rtpmap:${dtmf.payloadType} telephone-event/8000`, `a=fmtp:${dtmf.payloadType} ${dtmf.fmtp}`);
    lines.push(`a=ptime:${ptime}`, `a=${direction}`);
  }
  return {
    answer: `${lines.join("\r\n")}\r\n`,
    plan: { codec, payloadType, dtmfPayloadType: dtmf?.payloadType, remote, direction, ptime }
  };
}

/** An offer for a call the relay places: every codec in order, digits, 20 ms, sendrecv. */
export function createOffer(input: {
  codecs: Codec[];
  local: { address: string; port: number };
  session: { id: string; version: number };
}): string {
  const codecs = [...new Set(input.codecs)];
  const payloadTypeOf = (codec: Codec) => (codec === "opus" ? OPUS_PAYLOAD_TYPE : STATIC_PAYLOAD_TYPES[codec]);
  const formats = [...codecs.map(payloadTypeOf), DTMF_PAYLOAD_TYPE];
  const lines = header(input.local.address, input.session);
  lines.push(`m=audio ${input.local.port} RTP/AVP ${formats.join(" ")}`);
  for (const codec of codecs) {
    lines.push(rtpmapLine(codec, payloadTypeOf(codec)));
    if (codec === "opus") lines.push(`a=fmtp:${OPUS_PAYLOAD_TYPE} useinbandfec=1`);
  }
  lines.push(
    `a=rtpmap:${DTMF_PAYLOAD_TYPE} telephone-event/8000`,
    `a=fmtp:${DTMF_PAYLOAD_TYPE} 0-16`,
    "a=ptime:20",
    "a=sendrecv"
  );
  return `${lines.join("\r\n")}\r\n`;
}

/** Reads the answer to the relay's own offer: the first codec in its audio line that the relay offered. */
export function readAnswer(input: {
  answer: SessionDescription;
  codecs: Codec[];
}): { plan: AudioPlan } | { refused: string } {
  const { answer, codecs } = input;
  const section = answer.media.find((m) => m.type === "audio");
  if (!section) return { refused: "no audio stream in the answer" };
  const remote = remoteOf(answer, section);
  if (typeof remote === "string") return { refused: remote };
  // The answer's own order decides here, since it is the remote's choice among what we offered.
  for (const format of section.formats) {
    if (!/^\d{1,3}$/.test(format) || Number(format) > 127) continue;
    const payloadType = Number(format);
    const codec = codecOf(section, payloadType);
    if (!codec || !codecs.includes(codec)) continue;
    const direction = isHoldAddress(remote.address) ? "inactive" : flip(declaredDirection(answer, section));
    return {
      plan: {
        codec,
        payloadType,
        dtmfPayloadType: dtmfOf(section)?.payloadType,
        remote,
        direction,
        ptime: packetTime(section)
      }
    };
  }
  return { refused: "no usable audio codec in the answer" };
}
