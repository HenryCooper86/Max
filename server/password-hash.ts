// Password hashing for both account systems: the relay's web app (server/accounts.ts) and Max Cloud
// (server/cloud/customers.ts).
//
// scrypt with N=2^15, r=8, p=3 (32 MiB, one of OWASP's recommended settings): several times the work of Node's
// default (N=2^14, r=8, p=1), with modest memory, so a small server can hash a few passwords at once. A hash made
// with these settings has a salt beginning `v2:`, so no stored format changes: a salt without it is an older hash,
// made with Node's defaults, which still verifies, and is made again with these settings at its owner's next login.

import { randomBytes, scrypt as scryptCallback, timingSafeEqual, type ScryptOptions } from "node:crypto";

const KEY_LENGTH = 64;
const CURRENT_PREFIX = "v2:";
const CURRENT: ScryptOptions = { N: 32_768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };

function scrypt(password: string, salt: string, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scryptCallback(password, salt, KEY_LENGTH, options, (error, key) => (error ? reject(error) : resolve(key)))
  );
}

/** A salt for a new password hash, with today's settings. */
export function newPasswordSalt(): string {
  return `${CURRENT_PREFIX}${randomBytes(16).toString("hex")}`;
}

/** The password's hash with `salt`, in hex, made with the settings the salt was made for. */
export async function hashPassword(password: string, salt: string): Promise<string> {
  return (await scrypt(password, salt, salt.startsWith(CURRENT_PREFIX) ? CURRENT : {})).toString("hex");
}

/** True for a hash made with older settings: make it again, with a new salt, once the password is known. */
export function passwordNeedsRehash(salt: string): boolean {
  return !salt.startsWith(CURRENT_PREFIX);
}

/** Constant-time comparison of two hex password hashes. */
export function passwordHashesMatch(a: string, b: string): boolean {
  const bufferA = Buffer.from(a, "hex");
  const bufferB = Buffer.from(b, "hex");
  if (bufferA.length !== bufferB.length || bufferA.length === 0) return false;
  return timingSafeEqual(bufferA, bufferB);
}
