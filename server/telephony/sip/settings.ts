/**
 * The SIP_* settings. SIP is off until SIP_LISTEN is set. A setting that is
 * wrong is reported and left off, as for the other carriers, so a typo never
 * opens more than was meant.
 */

import net from "node:net";
import type { Codec } from "./sdp";
import type { ListenOn } from "./transport";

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
};

const CODECS: readonly Codec[] = ["opus", "pcmu", "pcma"];
const DEFAULT_RTP_PORTS = { min: 10_000, max: 10_199 };
const MIN_SECRET_CHARS = 16;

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

  const sources = parseSources(env.SIP_ALLOWED_SOURCES ?? "");
  problems.push(...sources.problems);
  if (sources.count === 0) {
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
      maxCalls: Number.isInteger(maxCalls) && maxCalls > 0 ? Math.min(maxCalls, 1_000) : 20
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
