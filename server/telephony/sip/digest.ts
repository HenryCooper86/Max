/**
 * SIP digest authentication (RFC 3261 §22, RFC 2617, RFC 7616, RFC 8760), with
 * qop "auth" only. The relay answers a trunk's challenge with `authorize`, and
 * challenges a PBX with `createVerifier` when it has been set to. Header text
 * comes off the network, so the parsers never throw: they return undefined.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

type DigestAlgorithm = "MD5" | "MD5-sess" | "SHA-256" | "SHA-256-sess";

/** A challenge from a WWW-Authenticate or Proxy-Authenticate header. */
export type DigestChallenge = {
  realm: string;
  nonce: string;
  opaque?: string;
  /** Absent in the header means MD5. */
  algorithm: DigestAlgorithm;
  /** The qop options offered; empty when the header has no qop (RFC 2069 style). */
  qop: string[];
  stale: boolean;
};

export type DigestCredentials = {
  username: string;
  realm: string;
  nonce: string;
  uri: string;
  response: string;
  algorithm: DigestAlgorithm;
  qop?: string;
  nc?: string;
  cnonce?: string;
  opaque?: string;
};

/** No real header is near this; a cap keeps a hostile peer from making us scan megabytes. */
const MAX_HEADER = 4096;

const ALGORITHMS: Record<string, DigestAlgorithm> = {
  md5: "MD5",
  "md5-sess": "MD5-sess",
  "sha-256": "SHA-256",
  "sha-256-sess": "SHA-256-sess"
};

/** Higher is stronger. MD5 only wins when nothing better is offered. */
const STRENGTH: Record<DigestAlgorithm, number> = {
  MD5: 1,
  "MD5-sess": 2,
  "SHA-256": 3,
  "SHA-256-sess": 4
};

const TOKEN_CHAR = /[A-Za-z0-9!#$%&'*+.^_`|~-]/;

/**
 * Splits `name=value, name="quoted, value"` into a map with lower-case names.
 * Undefined when the text is not shaped like that. A repeated name keeps its
 * first value, so a trailing duplicate cannot override what was parsed first.
 */
function parseParams(text: string): Map<string, string> | undefined {
  const params = new Map<string, string>();
  let i = 0;
  const n = text.length;
  const skipSpace = (): void => {
    while (i < n && (text[i] === " " || text[i] === "\t")) i += 1;
  };
  for (;;) {
    while (i < n && (text[i] === " " || text[i] === "\t" || text[i] === ",")) i += 1;
    if (i >= n) return params;
    const nameStart = i;
    while (i < n && TOKEN_CHAR.test(text[i]!)) i += 1;
    if (i === nameStart) return undefined;
    const name = text.slice(nameStart, i).toLowerCase();
    skipSpace();
    if (text[i] !== "=") return undefined;
    i += 1;
    skipSpace();
    let value = "";
    if (text[i] === '"') {
      i += 1;
      let closed = false;
      while (i < n) {
        const ch = text[i]!;
        if (ch === "\\" && i + 1 < n) {
          value += text[i + 1];
          i += 2;
        } else if (ch === '"') {
          closed = true;
          i += 1;
          break;
        } else {
          value += ch;
          i += 1;
        }
      }
      if (!closed) return undefined;
      skipSpace();
      if (i < n && text[i] !== ",") return undefined;
    } else {
      const start = i;
      while (i < n && text[i] !== ",") i += 1;
      value = text.slice(start, i).trim();
    }
    if (!params.has(name)) params.set(name, value);
  }
}

/** Strips the "Digest" scheme word and parses what follows. */
function parseDigestHeader(value: string): Map<string, string> | undefined {
  if (typeof value !== "string" || value.length > MAX_HEADER) return undefined;
  const match = /^\s*digest(?:\s+|$)/i.exec(value);
  if (!match) return undefined;
  return parseParams(value.slice(match[0].length));
}

function parseAlgorithm(raw: string | undefined): DigestAlgorithm | undefined {
  if (raw === undefined) return "MD5";
  return ALGORITHMS[raw.toLowerCase()];
}

/** Parses one challenge header value ("Digest realm=..., nonce=..."). */
export function parseChallenge(value: string): DigestChallenge | undefined {
  const params = parseDigestHeader(value);
  if (!params) return undefined;
  const realm = params.get("realm");
  const nonce = params.get("nonce");
  if (realm === undefined || !nonce) return undefined;
  const algorithm = parseAlgorithm(params.get("algorithm"));
  if (!algorithm) return undefined;
  const qop = (params.get("qop") ?? "")
    .split(",")
    .map((option) => option.trim().toLowerCase())
    .filter((option) => option.length > 0);
  const challenge: DigestChallenge = {
    realm,
    nonce,
    algorithm,
    qop,
    stale: params.get("stale")?.toLowerCase() === "true"
  };
  const opaque = params.get("opaque");
  if (opaque !== undefined) challenge.opaque = opaque;
  return challenge;
}

/**
 * Picks the challenge to answer: the strongest algorithm we support, so MD5 is
 * used only when no SHA-256 challenge came with it. A challenge whose qop list
 * lacks "auth" (auth-int only) is skipped: we cannot hash the body for it.
 */
export function strongestChallenge(values: string[]): DigestChallenge | undefined {
  let best: DigestChallenge | undefined;
  for (const value of values) {
    const challenge = parseChallenge(value);
    if (!challenge) continue;
    if (challenge.qop.length > 0 && !challenge.qop.includes("auth")) continue;
    if (!best || STRENGTH[challenge.algorithm] > STRENGTH[best.algorithm]) best = challenge;
  }
  return best;
}

function hash(algorithm: DigestAlgorithm, text: string): string {
  return createHash(algorithm.startsWith("SHA-256") ? "sha256" : "md5")
    .update(text, "utf8")
    .digest("hex");
}

function formatNc(nc: number): string {
  return Math.max(0, Math.trunc(nc)).toString(16).padStart(8, "0").slice(-8);
}

/** The RFC 7616 response value. `qop` undefined means the RFC 2069 form. */
function computeResponse(input: {
  algorithm: DigestAlgorithm;
  username: string;
  realm: string;
  password: string;
  nonce: string;
  method: string;
  uri: string;
  qop?: string;
  nc?: string;
  cnonce?: string;
}): string {
  const { algorithm } = input;
  let ha1 = hash(algorithm, `${input.username}:${input.realm}:${input.password}`);
  if (algorithm.endsWith("-sess")) ha1 = hash(algorithm, `${ha1}:${input.nonce}:${input.cnonce ?? ""}`);
  const ha2 = hash(algorithm, `${input.method}:${input.uri}`);
  if (input.qop) {
    return hash(algorithm, `${ha1}:${input.nonce}:${input.nc ?? ""}:${input.cnonce ?? ""}:${input.qop}:${ha2}`);
  }
  return hash(algorithm, `${ha1}:${input.nonce}:${ha2}`);
}

function quote(value: string): string {
  return `"${value.replace(/[\\"]/g, "\\$&")}"`;
}

/**
 * The value of an Authorization / Proxy-Authorization header answering
 * `challenge`. We use qop=auth when it is offered and none otherwise; if only
 * auth-int is offered we also answer without qop (the server will refuse it,
 * which is the honest outcome), though `strongestChallenge` never picks one.
 */
export function authorize(input: {
  challenge: DigestChallenge;
  method: string;
  uri: string;
  username: string;
  password: string;
  /** Nonce count for this nonce, starting at 1. */
  nc: number;
  /** Client nonce; random when omitted. Tests pass it. */
  cnonce?: string;
}): string {
  const { challenge } = input;
  const useQop = challenge.qop.includes("auth");
  const sess = challenge.algorithm.endsWith("-sess");
  const cnonce = useQop || sess ? (input.cnonce ?? randomBytes(16).toString("hex")) : undefined;
  const nc = useQop ? formatNc(input.nc) : undefined;
  const response = computeResponse({
    algorithm: challenge.algorithm,
    username: input.username,
    realm: challenge.realm,
    password: input.password,
    nonce: challenge.nonce,
    method: input.method,
    uri: input.uri,
    qop: useQop ? "auth" : undefined,
    nc,
    cnonce
  });
  const parts = [
    `username=${quote(input.username)}`,
    `realm=${quote(challenge.realm)}`,
    `nonce=${quote(challenge.nonce)}`,
    `uri=${quote(input.uri)}`,
    `response=${quote(response)}`,
    `algorithm=${challenge.algorithm}`
  ];
  if (cnonce !== undefined) parts.push(`cnonce=${quote(cnonce)}`);
  if (useQop) parts.push("qop=auth", `nc=${nc}`);
  if (challenge.opaque !== undefined) parts.push(`opaque=${quote(challenge.opaque)}`);
  return `Digest ${parts.join(", ")}`;
}

/** The parsed parameters of an Authorization header, or undefined when it is not usable Digest. */
export function parseCredentials(value: string): DigestCredentials | undefined {
  const params = parseDigestHeader(value);
  if (!params) return undefined;
  const username = params.get("username");
  const realm = params.get("realm");
  const nonce = params.get("nonce");
  const uri = params.get("uri");
  const response = params.get("response");
  if (username === undefined || realm === undefined || !nonce || uri === undefined || !response) return undefined;
  const algorithm = parseAlgorithm(params.get("algorithm"));
  if (!algorithm) return undefined;
  const credentials: DigestCredentials = { username, realm, nonce, uri, response, algorithm };
  const qop = params.get("qop");
  const nc = params.get("nc");
  const cnonce = params.get("cnonce");
  const opaque = params.get("opaque");
  if (qop !== undefined) credentials.qop = qop.toLowerCase();
  if (nc !== undefined) credentials.nc = nc;
  if (cnonce !== undefined) credentials.cnonce = cnonce;
  if (opaque !== undefined) credentials.opaque = opaque;
  return credentials;
}

const NONCE_BYTES = 8 + 16;

function equalSecrets(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Issues and checks the relay's own challenges. Nonces are stateless (a
 * timestamp plus an HMAC of it), so nothing is stored and nothing can leak by
 * filling a table; they simply expire. The cost is that a nonce count is not
 * tracked, so a response can be replayed within the ttl.
 */
export function createVerifier(options: { realm: string; secret: Buffer; ttlMs?: number; now?: () => number }): {
  /** Both WWW-Authenticate values: SHA-256 first, then MD5 for PBXs that only do MD5. */
  challenge(stale?: boolean): string[];
  verify(credentials: DigestCredentials, method: string, username: string, password: string): "ok" | "stale" | "bad";
} {
  const { realm, secret } = options;
  const ttlMs = options.ttlMs ?? 5 * 60_000;
  const now = options.now ?? Date.now;

  const tag = (timestamp: Buffer): Buffer => createHmac("sha256", secret).update(timestamp).digest().subarray(0, 16);

  const issueNonce = (): string => {
    const timestamp = Buffer.alloc(8);
    timestamp.writeBigUInt64BE(BigInt(Math.max(0, Math.trunc(now()))));
    return Buffer.concat([timestamp, tag(timestamp)]).toString("base64url");
  };

  /** The age of a nonce we issued, or undefined when it is not ours. */
  const nonceAge = (nonce: string): number | undefined => {
    if (nonce.length > 64) return undefined;
    const raw = Buffer.from(nonce, "base64url");
    if (raw.length !== NONCE_BYTES || raw.toString("base64url") !== nonce) return undefined;
    const timestamp = raw.subarray(0, 8);
    if (!timingSafeEqual(raw.subarray(8), tag(timestamp))) return undefined;
    return now() - Number(timestamp.readBigUInt64BE());
  };

  return {
    challenge(stale = false): string[] {
      const nonce = issueNonce();
      const suffix = stale ? ", stale=true" : "";
      return (["SHA-256", "MD5"] as const).map(
        (algorithm) =>
          `Digest realm=${quote(realm)}, nonce=${quote(nonce)}, algorithm=${algorithm}, qop="auth"${suffix}`
      );
    },

    verify(credentials, method, username, password): "ok" | "stale" | "bad" {
      if (credentials.realm !== realm || credentials.username !== username) return "bad";
      // We always offer qop=auth, so an answer without it is not one of ours; nor is an algorithm we did not offer.
      if (credentials.qop !== "auth" || !credentials.nc || !credentials.cnonce) return "bad";
      if (credentials.algorithm !== "SHA-256" && credentials.algorithm !== "MD5") return "bad";
      const age = nonceAge(credentials.nonce);
      if (age === undefined || age < 0) return "bad";
      const expected = computeResponse({
        algorithm: credentials.algorithm,
        username,
        realm,
        password,
        nonce: credentials.nonce,
        method,
        uri: credentials.uri,
        qop: "auth",
        nc: credentials.nc,
        cnonce: credentials.cnonce
      });
      if (!equalSecrets(expected, credentials.response.toLowerCase())) return "bad";
      return age > ttlMs ? "stale" : "ok";
    }
  };
}
