import { scryptSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hashPassword, newPasswordSalt, passwordHashesMatch, passwordNeedsRehash } from "../server/password-hash";

describe("password hashing", () => {
  it("hashes new passwords with the stronger settings, marked on the salt", async () => {
    const salt = newPasswordSalt();
    expect(salt).toMatch(/^v2:[0-9a-f]{32}$/);
    expect(passwordNeedsRehash(salt)).toBe(false);
    const hash = await hashPassword("correct horse", salt);
    expect(hash).toMatch(/^[0-9a-f]{128}$/);
    // Not Node's default settings, which older hashes used.
    expect(hash).not.toBe(scryptSync("correct horse", salt, 64).toString("hex"));
    expect(hash).toBe(
      scryptSync("correct horse", salt, 64, { N: 32_768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }).toString("hex")
    );
    expect(passwordHashesMatch(hash, await hashPassword("correct horse", salt))).toBe(true);
    expect(passwordHashesMatch(hash, await hashPassword("correct horsf", salt))).toBe(false);
  });

  it("still checks a hash made before, with Node's defaults, and says to make it again", async () => {
    const salt = "0123456789abcdef0123456789abcdef";
    expect(passwordNeedsRehash(salt)).toBe(true);
    expect(await hashPassword("correct horse", salt)).toBe(scryptSync("correct horse", salt, 64).toString("hex"));
  });

  it("compares nothing with something as different", () => {
    expect(passwordHashesMatch("", "")).toBe(false);
    expect(passwordHashesMatch("ab", "abcd")).toBe(false);
  });
});
