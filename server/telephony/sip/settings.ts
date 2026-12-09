/**
 * The SIP_* settings. SIP is off until SIP_LISTEN is set. A setting that is
 * wrong is reported and left off, as for the other carriers, so a typo never
 * opens more than was meant.
 */

import net from "node:net";
import { parseTransferTargets } from "../twilio-calls";
import type { Codec } from "./sdp";
import type { ListenOn, TransportName } from "./transport";

export type SipSettings = {
  listen: ListenOn[];
  /** The address the other side reaches the relay at, for Contact and SDP. Absent: worked out at start. */
  publicAddress?: string;
  rtpPorts: { min: number; max: number };
  /** Who may send requests. Empty: nobody, so every call is refused. */
  allowedSources: net.BlockList;
  allowedSourceCount: number;
  codecs: Codec[];
  /** A password callers must also answer a digest challenge with. */
  inboundSecret?: string;
  maxCalls: number;
  /** Where outbound calls go, and the registrar when registering. Its addresses may also send requests. */
  trunk?: SipTrunk;
  /** The number outbound calls come from. */
  callerId?: string;
  /** TELEPHONY_TRANSFER_NUMBERS: where `transfer_call` may send a call, by name. */
  transferTargets: Map<string, string>;
};

type SipTrunk = {
  /** A host name or an IP address. */
  host: string;
  /** Absent: 5060. */
  port?: number;
  transport: TransportName;
  /** The trunk's digest credentials, for calls it challenges and for registering. */
  username?: string;
  password?: string;
  /** Register with the trunk as `username`, and keep the registration fresh. */
  register: boolean;
};

const CODECS: readonly Codec[] = ["opus", "pcmu", "pcma"];
const DEFAULT_RTP_PORTS = { min: 10_000, max: 10_199 };
const MIN_SECRET_CHARS = 16;

/** A host name as DNS has them: labels of letters, digits and hyphens. */
const HOST_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
/** A caller ID: an E.164 number, or a user name a PBX knows the relay by. */
const CALLER_ID = /^(?:\+[1-9]\d{6,14}|[A-Za-z0-9_.-]{1,64})$/;
/** A digest user name: what goes in a SIP URI's user part without escaping. */
const USER_NAME = /^[A-Za-z0-9_.!~*'()&=+$,;?/-]{1,64}$/;

/** `sip:trunk.example.com`, `sip:203.0.113.7:5080;transport=tcp`. */
function parseTrunk(raw: string, listen: ListenOn[]): Omit<SipTrunk, "username" | "password" | "register"> | string {
  const match = /^sips?:(\[[0-9a-fA-F:.]+\]|[^:;\s[\]]+)(?::(\d{1,5}))?((?:;[a-z]+=[a-z0-9]+)*)$/i.exec(raw);
  if (!match)
    return `SIP_TRUNK: ${JSON.stringify(raw.slice(0, 60))} must look like sip:trunk.example.com;transport=udp`;
  if (raw.toLowerCase().startsWith("sips:")) return "SIP_TRUNK: sips: comes with TLS in a later version";
  const host = match[1]!.replace(/^\[|\]$/g, "");
  if (!net.isIP(host) && !HOST_NAME.test(host)) return `SIP_TRUNK: ${JSON.stringify(host.slice(0, 60))} is not a host`;
  const port = match[2] === undefined ? undefined : Number(match[2]);
  if (port !== undefined && (port < 1 || port > 65_535)) return `SIP_TRUNK: ${port} is not a port`;
  const params = new Map(
    (match[3] ?? "")
      .split(";")
      .filter(Boolean)
      .map((pair) => pair.toLowerCase().split("=") as [string, string])
  );
  const transport = params.get("transport") ?? "udp";
  if (transport !== "udp" && transport !== "tcp") return `SIP_TRUNK: transport=${transport} must be udp or tcp`;
  if (!listen.some((where) => where.transport === transport)) {
    return `SIP_TRUNK: the trunk uses ${transport}, but SIP_LISTEN has no ${transport} address`;
  }
  return { host, ...(port !== undefined ? { port } : {}), transport };
}

/** `udp:0.0.0.0:5060`, `tcp:[::]:5060`. */
function parseListen(entry: string): ListenOn | string {
  const match = /^(udp|tcp|tls):(\[[0-9a-fA-F:.]+\]|[0-9.]+):(\d{1,5})$/i.exec(entry);
  if (!match) return `SIP_LISTEN: ${JSON.stringify(entry.slice(0, 40))} must look like udp:0.0.0.0:5060`;
  const transport = match[1]!.toLowerCase();
  if (transport === "tls") return "SIP_LISTEN: tls comes in a later version; use udp or tcp for now";
  const host = match[2]!.replace(/^\[|\]$/g, "");
  const port = Number(match[3]);
  if (!net.isIP(host)) return `SIP_LISTEN: ${host} is not an IP address`;
  // Port 0 lets the system choose, which tests use.
  if (port > 65_535) return `SIP_LISTEN: ${port} is not a port`;
  return { transport: transport as ListenOn["transport"], host, port };
}

function parseSources(raw: string): { list: net.BlockList; count: number; problems: string[] } {
  const list = new net.BlockList();
  const problems: string[] = [];
  let count = 0;
  for (const entry of raw.split(",")) {
    const item = entry.trim();
    if (!item) continue;
    const [address, prefixText, extra] = item.split("/");
    const family = net.isIP(address ?? "");
    const prefix = prefixText === undefined ? undefined : Number(prefixText);
    const maxPrefix = family === 6 ? 128 : 32;
    if (
      !family ||
      extra !== undefined ||
      (prefix !== undefined && (!/^\d{1,3}$/.test(prefixText!) || prefix > maxPrefix))
    ) {
      problems.push(
        `SIP_ALLOWED_SOURCES: ${JSON.stringify(item.slice(0, 50))} must be an address or a range like 203.0.113.0/24`
      );
      continue;
    }
    const type = family === 6 ? "ipv6" : "ipv4";
    if (prefix === undefined) list.addAddress(address!, type);
    else list.addSubnet(address!, prefix, type);
    count += 1;
  }
  return { list, count, problems };
}

/** Whether `address` may send requests. IPv4-mapped IPv6 addresses are checked as IPv4. */
export function sourceAllowed(settings: Pick<SipSettings, "allowedSources">, address: string): boolean {
  const plain = address.startsWith("::ffff:") && address.includes(".") ? address.slice(7) : address;
  const family = net.isIP(plain);
  if (!family) return false;
  return settings.allowedSources.check(plain, family === 6 ? "ipv6" : "ipv4");
}

/** Reads the SIP_* variables (and TELEPHONY_MAX_CALLS). No settings when SIP_LISTEN is unset. */
export function sipSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): {
  settings?: SipSettings;
  problems: string[];
  warnings: string[];
} {
  const rawListen = env.SIP_LISTEN?.trim();
  if (!rawListen) return { problems: [], warnings: [] };
  const problems: string[] = [];
  const warnings: string[] = [];

  const listen: ListenOn[] = [];
  for (const entry of rawListen.split(",")) {
    const item = entry.trim();
    if (!item) continue;
    const parsed = parseListen(item);
    if (typeof parsed === "string") problems.push(parsed);
    else listen.push(parsed);
  }
  if (listen.length === 0) {
    problems.push("SIP_LISTEN has no address the relay can listen on, so SIP is off");
    return { problems, warnings };
  }

  let publicAddress: string | undefined;
  const rawPublic = env.SIP_PUBLIC_ADDRESS?.trim();
  if (rawPublic) {
    if (net.isIP(rawPublic)) publicAddress = rawPublic;
    else problems.push("SIP_PUBLIC_ADDRESS must be an IP address, like 203.0.113.5");
  }

  let rtpPorts = DEFAULT_RTP_PORTS;
  const rawPorts = env.SIP_RTP_PORTS?.trim();
  if (rawPorts) {
    const match = /^(\d{4,5})-(\d{4,5})$/.exec(rawPorts);
    const min = Number(match?.[1]);
    const max = Number(match?.[2]);
    if (!match || min < 1024 || max > 65_535 || max - min < 1) {
      problems.push("SIP_RTP_PORTS must be a range of at least two ports above 1023, like 10000-10199");
    } else {
      // RTP takes even ports and RTCP the odd one after it (RFC 3550 section 11).
      rtpPorts = { min: min % 2 === 0 ? min : min + 1, max };
    }
  }

  let trunk: SipTrunk | undefined;
  const rawTrunk = env.SIP_TRUNK?.trim();
  const username = env.SIP_USERNAME?.trim() || undefined;
  const password = env.SIP_PASSWORD || undefined;
  const rawRegister = env.SIP_REGISTER?.trim().toLowerCase();
  if (rawTrunk) {
    const parsed = parseTrunk(rawTrunk, listen);
    if (typeof parsed === "string") problems.push(parsed);
    else trunk = { ...parsed, register: false };
  }
  if (username !== undefined && !USER_NAME.test(username)) {
    problems.push("SIP_USERNAME must be at most 64 letters, digits and the characters a SIP user name may hold");
  } else if (trunk && username) {
    trunk.username = username;
    if (password) trunk.password = password;
    else problems.push("SIP_USERNAME is set without SIP_PASSWORD");
  }
  if (password && !username) problems.push("SIP_PASSWORD is set without SIP_USERNAME, so it is not used");
  if (rawRegister && rawRegister !== "on" && rawRegister !== "off") problems.push("SIP_REGISTER must be on or off");
  if (rawRegister === "on") {
    if (!trunk) problems.push("SIP_REGISTER=on needs SIP_TRUNK: the relay registers with the trunk");
    else if (!trunk.username || !trunk.password) {
      problems.push("SIP_REGISTER=on needs SIP_USERNAME and SIP_PASSWORD, so the relay does not register");
    } else trunk.register = true;
  }
  let callerId: string | undefined;
  const rawCallerId = env.SIP_CALLER_ID?.trim();
  if (rawCallerId) {
    if (CALLER_ID.test(rawCallerId)) callerId = rawCallerId;
    else problems.push("SIP_CALLER_ID must be a number in E.164 form, like +14155550100, or a user name");
  }

  const sources = parseSources(env.SIP_ALLOWED_SOURCES ?? "");
  problems.push(...sources.problems);
  if (sources.count === 0 && !trunk) {
    warnings.push(
      "SIP_ALLOWED_SOURCES is not set, so every SIP request is ignored. Set it to your trunk's or PBX's addresses."
    );
  }

  let codecs: Codec[] = [...CODECS];
  const rawCodecs = env.SIP_CODECS?.trim();
  if (rawCodecs) {
    const wanted = rawCodecs
      .split(",")
      .map((codec) => codec.trim().toLowerCase())
      .filter(Boolean);
    const unknown = wanted.filter((codec) => !CODECS.includes(codec as Codec));
    if (unknown.length > 0)
      problems.push(`SIP_CODECS: ${unknown.slice(0, 3).join(", ")} is not one of opus, pcmu, pcma`);
    const known = [...new Set(wanted.filter((codec): codec is Codec => CODECS.includes(codec as Codec)))];
    if (known.length > 0) codecs = known;
  }

  const inboundSecret = env.SIP_INBOUND_SECRET?.trim() || undefined;
  if (inboundSecret && inboundSecret.length < MIN_SECRET_CHARS) {
    warnings.push(`SIP_INBOUND_SECRET is short: use at least ${MIN_SECRET_CHARS} random characters`);
  }

  const transfers = parseTransferTargets(env.TELEPHONY_TRANSFER_NUMBERS);
  problems.push(...transfers.problems);

  const maxCalls = Number(env.TELEPHONY_MAX_CALLS);
  return {
    settings: {
      listen,
      ...(publicAddress ? { publicAddress } : {}),
      rtpPorts,
      allowedSources: sources.list,
      allowedSourceCount: sources.count,
      codecs,
      ...(inboundSecret ? { inboundSecret } : {}),
      maxCalls: Number.isInteger(maxCalls) && maxCalls > 0 ? Math.min(maxCalls, 1_000) : 20,
      ...(trunk ? { trunk } : {}),
      ...(callerId ? { callerId } : {}),
      transferTargets: transfers.targets
    },
    problems,
    warnings
  };
}

/** Whether `address` can be reached from the internet: not loopback, private, link-local or CGNAT. */
export function isPublicAddress(address: string): boolean {
  const privateRanges = new net.BlockList();
  for (const [subnet, prefix] of [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.168.0.0", 16]
  ] as const) {
    privateRanges.addSubnet(subnet, prefix, "ipv4");
  }
  for (const [subnet, prefix] of [
    ["::", 127],
    ["fc00::", 7],
    ["fe80::", 10]
  ] as const) {
    privateRanges.addSubnet(subnet, prefix, "ipv6");
  }
  const family = net.isIP(address);
  if (!family) return false;
  return !privateRanges.check(address, family === 6 ? "ipv6" : "ipv4");
}
