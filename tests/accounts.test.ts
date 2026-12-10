import { scryptSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  authActive,
  changePassword,
  createInvite,
  createPasswordReset,
  deleteUser,
  inviteCodeIn,
  listInvites,
  listUsers,
  loginUser,
  logoutSession,
  registerUser,
  resetAccounts,
  resetPassword,
  revokeInvite,
  sessionUser,
  setUserRole,
  userCount
} from "../server/accounts";
import { config } from "../server/config";

const DAY_MS = 86_400_000;

const originalRegistration = config.authRegistration;

afterEach(() => {
  resetAccounts();
  config.authRegistration = originalRegistration;
});

describe("user accounts", () => {
  it("registers the first user as admin and later users as testers", async () => {
    expect(authActive()).toBe(false);

    const first = await registerUser("Boss", "hunter2-hunter2", " QA Lead ", 1_000);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.user).toMatchObject({ username: "boss", displayName: "QA Lead", role: "admin" });
    expect(first.token.startsWith("sess_")).toBe(true);

    const second = await registerUser("rider-one", "password123", undefined, 2_000);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.user).toMatchObject({ username: "rider-one", displayName: "rider-one", role: "tester" });

    expect(authActive()).toBe(true);
    expect(userCount()).toBe(2);
  });

  it("rejects invalid usernames, short passwords, and duplicates", async () => {
    expect((await registerUser("ab", "password123")).ok).toBe(false); // too short
    expect((await registerUser("bad name!", "password123")).ok).toBe(false); // invalid chars
    expect((await registerUser("rider", "short")).ok).toBe(false); // weak password

    expect((await registerUser("rider", "password123")).ok).toBe(true);
    const duplicate = await registerUser("RIDER", "password456"); // case-folded duplicate
    expect(duplicate).toMatchObject({ ok: false, error: expect.stringContaining("已被使用") });
  });

  it("does not treat an arbitrary invite string as authorization on a protected registration route", async () => {
    // The HTTP route sets requireInvite when RELAY_AUTH_TOKEN is configured
    // but the request did not present it. Previously, merely making
    // inviteCode a string (including "fake") passed the route guard and open
    // registration admitted the account anyway.
    config.authRegistration = true;
    const forged = await registerUser("intruder", "password123", undefined, 1_000, "fake", {
      requireInvite: true
    });
    expect(forged).toMatchObject({ ok: false, error: expect.stringContaining("邀请") });
    expect(userCount()).toBe(0);

    const bootstrap = await registerUser("boss", "hunter2-hunter2", undefined, 2_000);
    expect(bootstrap.ok).toBe(true);
    const invite = createInvite("boss", 2_500);
    const invited = await registerUser("rider", "password123", undefined, 3_000, invite.code, {
      requireInvite: true
    });
    expect(invited.ok).toBe(true);
  });

  it("logs in with the right password and rejects the wrong one uniformly", async () => {
    await registerUser("rider", "password123");

    const good = await loginUser("Rider", "password123", 5_000);
    expect(good.ok).toBe(true);

    const badPassword = await loginUser("rider", "wrong-password");
    const badUser = await loginUser("nobody", "password123");
    expect(badPassword.ok).toBe(false);
    expect(badUser.ok).toBe(false);
    if (badPassword.ok || badUser.ok) return;
    // Same message for both, so responses don't reveal which usernames exist.
    expect(badPassword.error).toBe(badUser.error);
  });

  it("resolves, expires, and revokes session tokens", async () => {
    const registered = await registerUser("rider", "password123", undefined, 1_000);
    expect(registered.ok).toBe(true);
    if (!registered.ok) return;

    expect(sessionUser(registered.token, 2_000)?.username).toBe("rider");
    expect(sessionUser("sess_forged", 2_000)).toBeNull();
    expect(sessionUser(registered.token, 1_000 + config.authSessionDays * DAY_MS + 1)).toBeNull();

    const login = await loginUser("rider", "password123", 3_000);
    expect(login.ok).toBe(true);
    if (!login.ok) return;
    expect(logoutSession(login.token)).toBe(true);
    expect(sessionUser(login.token, 4_000)).toBeNull();
    expect(logoutSession(login.token)).toBe(false); // idempotent
  });
});

describe("invites and admin user management", () => {
  it("supports reviewer roles while protecting the last administrator", async () => {
    await registerUser("boss", "hunter2-hunter2", undefined, 1_000);
    await registerUser("reviewer", "password123", undefined, 2_000);
    expect(setUserRole("reviewer", "reviewer")).toMatchObject({ ok: true, user: { role: "reviewer" } });
    expect(setUserRole("boss", "tester")).toMatchObject({ ok: false, error: expect.stringContaining("管理员") });

    await registerUser("backup-admin", "password123", undefined, 3_000);
    expect(setUserRole("backup-admin", "admin").ok).toBe(true);
    expect(setUserRole("boss", "reviewer")).toMatchObject({ ok: true, user: { role: "reviewer" } });
  });

  it("admits a registration through a single-use invite while registration is closed", async () => {
    await registerUser("boss", "hunter2-hunter2", undefined, 1_000);
    config.authRegistration = false;

    // Closed: plain registration refused.
    expect((await registerUser("rider", "password123", undefined, 2_000)).ok).toBe(false);

    const invite = createInvite("boss", 2_000);
    expect(listInvites(2_500).map((item) => item.code)).toEqual([invite.code]);

    const invited = await registerUser("rider", "password123", undefined, 3_000, invite.code);
    expect(invited.ok).toBe(true);
    if (!invited.ok) return;
    expect(invited.user.role).toBe("tester");

    // Single-use: the same code no longer works, and the list is empty.
    expect(listInvites(3_500)).toEqual([]);
    const reused = await registerUser("rider-two", "password123", undefined, 4_000, invite.code);
    expect(reused).toMatchObject({ ok: false, error: expect.stringContaining("邀请") });
  });

  it("finds the code in an invite link damaged on the way, and nothing else", async () => {
    await registerUser("boss", "hunter2-hunter2", undefined, 1_000);
    config.authRegistration = false;
    // A chat app's autolink took the full stop after the link, or the code came with brackets round it.
    const first = createInvite("boss", 2_000);
    expect(inviteCodeIn(`${first.code}.`)).toBe(first.code);
    expect(inviteCodeIn(`(${first.code})`)).toBe(first.code);
    expect((await registerUser("dotted", "password123", undefined, 3_000, ` ${first.code}.`)).ok).toBe(true);
    // A code with a digit more, or one that is part of a longer word, is not that code.
    const second = createInvite("boss", 2_000);
    expect((await registerUser("longer", "password123", undefined, 3_000, `${second.code}0`)).ok).toBe(false);
    expect((await registerUser("prefixed", "password123", undefined, 3_000, `x${second.code}`)).ok).toBe(false);
    expect((await registerUser("cloud", "password123", undefined, 3_000, `c${second.code}`)).ok).toBe(false);
    expect(listInvites(3_000).map((item) => item.code)).toEqual([second.code]);
  });

  it("lets the operator, holding the relay token, make the first account while registration is closed", async () => {
    config.authRegistration = false;
    // Nobody else can: with registration closed and no accounts, there is no admin to make an invite.
    expect((await registerUser("stranger", "password123", undefined, 1_000)).ok).toBe(false);
    const first = await registerUser("boss", "hunter2-hunter2", undefined, 1_000, undefined, { operator: true });
    expect(first).toMatchObject({ ok: true, user: { role: "admin" } });
    // Only the first: after that the token is no invitation.
    expect((await registerUser("second", "password123", undefined, 2_000, undefined, { operator: true })).ok).toBe(
      false
    );
    expect(userCount()).toBe(1);
  });

  it("sets a new password through a single-use reset link, signing the account out everywhere", async () => {
    await registerUser("boss", "hunter2-hunter2", undefined, 1_000);
    const rider = await registerUser("rider", "password123", undefined, 1_000);
    if (!rider.ok) throw new Error("no rider");
    const elsewhere = await loginUser("rider", "password123", 1_500);
    if (!elsewhere.ok) throw new Error("no login");

    const made = createPasswordReset("Rider", "boss", 2_000);
    if (!made.ok) throw new Error(made.error);
    expect(made.reset.code).toMatch(/^rst_[0-9a-f]{32}$/);
    expect(made.reset.user.username).toBe("rider");
    expect(made.reset.expiresAt).toBe(2_000 + DAY_MS);

    // Too short: refused, and the link still works.
    expect(await resetPassword(made.reset.code, "short", 3_000)).toMatchObject({ ok: false });
    // A full stop picked up in a chat app does not matter.
    const reset = await resetPassword(`${made.reset.code}.`, "brand-new-pass", 3_000);
    expect(reset).toMatchObject({ ok: true, user: { username: "rider", role: "tester" } });
    if (!reset.ok) return;
    // Signed in with the new session; every earlier one is gone, and so is the old password.
    expect(sessionUser(reset.token, 3_500)?.username).toBe("rider");
    expect(sessionUser(rider.token, 3_500)).toBeNull();
    expect(sessionUser(elsewhere.token, 3_500)).toBeNull();
    expect((await loginUser("rider", "password123", 4_000)).ok).toBe(false);
    expect((await loginUser("rider", "brand-new-pass", 4_000)).ok).toBe(true);
    // Once only.
    expect(await resetPassword(made.reset.code, "another-pass-1", 5_000)).toMatchObject({
      ok: false,
      error: expect.stringContaining("重置链接")
    });
  });

  it("lets a newer reset link replace an older one, and expires them after a day", async () => {
    await registerUser("boss", "hunter2-hunter2", undefined, 1_000);
    await registerUser("rider", "password123", undefined, 1_000);
    const older = createPasswordReset("rider", "boss", 2_000);
    const newer = createPasswordReset("rider", "boss", 2_500);
    if (!older.ok || !newer.ok) throw new Error("no link");
    expect((await resetPassword(older.reset.code, "brand-new-pass", 3_000)).ok).toBe(false);
    expect((await resetPassword(newer.reset.code, "brand-new-pass", 2_500 + DAY_MS)).ok).toBe(false);
    // No such account, or a made-up code.
    expect(createPasswordReset("nobody", "boss", 3_000)).toMatchObject({ ok: false });
    expect((await resetPassword(`rst_${"0".repeat(32)}`, "brand-new-pass", 3_000)).ok).toBe(false);
    expect((await resetPassword(undefined, "brand-new-pass", 3_000)).ok).toBe(false);
  });

  it("drops a deleted account's reset link", async () => {
    await registerUser("boss", "hunter2-hunter2", undefined, 1_000);
    await registerUser("rider", "password123", undefined, 1_000);
    const made = createPasswordReset("rider", "boss", 2_000);
    if (!made.ok) throw new Error("no link");
    expect(deleteUser("rider").ok).toBe(true);
    // Someone registers the same name again: the old link is not theirs.
    await registerUser("rider", "password123", undefined, 2_500);
    expect((await resetPassword(made.reset.code, "brand-new-pass", 3_000)).ok).toBe(false);
  });

  it("expires and revokes invites", async () => {
    await registerUser("boss", "hunter2-hunter2", undefined, 1_000);
    config.authRegistration = false;

    const expiring = createInvite("boss", 1_000);
    const eightDaysLater = 1_000 + 8 * DAY_MS;
    expect((await registerUser("late", "password123", undefined, eightDaysLater, expiring.code)).ok).toBe(false);
    expect(listInvites(eightDaysLater)).toEqual([]);

    const revoked = createInvite("boss", 2_000);
    expect(revokeInvite(revoked.code)).toBe(true);
    expect((await registerUser("nope", "password123", undefined, 3_000, revoked.code)).ok).toBe(false);
  });

  it("deletes testers (with their sessions) but never admins", async () => {
    await registerUser("boss", "hunter2-hunter2", undefined, 1_000);
    const tester = await registerUser("rider", "password123", undefined, 2_000);
    expect(tester.ok).toBe(true);
    if (!tester.ok) return;

    expect(deleteUser("boss")).toMatchObject({ ok: false, error: expect.stringContaining("管理员") });
    expect(deleteUser("ghost").ok).toBe(false);

    expect(deleteUser("rider")).toMatchObject({ ok: true, user: { username: "rider", role: "tester" } });
    expect(listUsers().map((user) => user.username)).toEqual(["boss"]);
    // The deleted tester's session died with the account.
    expect(sessionUser(tester.token, 3_000)).toBeNull();
  });
});

describe("hardening regressions", () => {
  it("a single-use invite admits exactly ONE of two concurrent registrations", async () => {
    await registerUser("boss", "hunter2-hunter2", undefined, 1_000);
    config.authRegistration = false;
    const invite = createInvite("boss", 1_500);

    // Both requests validate the invite before the scrypt await — only one
    // may survive the post-hash re-check.
    const [first, second] = await Promise.all([
      registerUser("rider-one", "password123", undefined, 2_000, invite.code),
      registerUser("rider-two", "password123", undefined, 2_001, invite.code)
    ]);
    expect([first.ok, second.ok].filter(Boolean)).toHaveLength(1);
    expect(userCount()).toBe(2); // boss + exactly one invitee
  });

  it("a revoked invite cannot admit a registration already past validation", async () => {
    await registerUser("boss", "hunter2-hunter2", undefined, 1_000);
    config.authRegistration = false;
    const invite = createInvite("boss", 1_500);

    const [attempt] = await Promise.all([
      registerUser("rider", "password123", undefined, 2_000, invite.code),
      Promise.resolve(revokeInvite(invite.code)) // races the scrypt hash
    ]);
    expect(attempt.ok).toBe(false);
  });

  it("login racing an admin deletion fails instead of minting a dead token", async () => {
    await registerUser("boss", "hunter2-hunter2", undefined, 1_000);
    await registerUser("rider", "password123", undefined, 2_000);

    const loginPromise = loginUser("rider", "password123", 3_000);
    expect(deleteUser("rider").ok).toBe(true); // lands mid-hash
    const result = await loginPromise;
    expect(result.ok).toBe(false);
  });

  it("caps live sessions per user at 20, dropping the oldest", async () => {
    const registered = await registerUser("rider", "password123", undefined, 1_000);
    expect(registered.ok).toBe(true);
    if (!registered.ok) return;

    let latest = "";
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const login = await loginUser("rider", "password123", 2_000 + attempt);
      expect(login.ok).toBe(true);
      if (login.ok) latest = login.token;
    }
    // Newest still valid; the registration session (oldest) was evicted.
    expect(sessionUser(latest, 3_000)?.username).toBe("rider");
    expect(sessionUser(registered.token, 3_000)).toBeNull();
  });

  it("changes the password, revoking every other session but keeping the caller's", async () => {
    const registered = await registerUser("rider", "password123", undefined, 1_000);
    expect(registered.ok).toBe(true);
    if (!registered.ok) return;
    const other = await loginUser("rider", "password123", 2_000);
    expect(other.ok).toBe(true);
    if (!other.ok) return;

    expect((await changePassword(registered.token, "wrong-password", "new-password-1", 2_500)).ok).toBe(false);
    expect((await changePassword(registered.token, "password123", "short", 2_600)).ok).toBe(false);
    expect((await changePassword(registered.token, "password123", "new-password-1", 2_700)).ok).toBe(true);

    // Caller's session survives; the other one died with the old password.
    expect(sessionUser(registered.token, 3_000)?.username).toBe("rider");
    expect(sessionUser(other.token, 3_000)).toBeNull();
    expect((await loginUser("rider", "password123", 4_000)).ok).toBe(false);
    expect((await loginUser("rider", "new-password-1", 5_000)).ok).toBe(true);
  });
});

describe("accounts persistence", () => {
  let tempDir: string | null = null;

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("fails CLOSED when the accounts file exists but is corrupt", async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-accounts-"));
    const file = path.join(tempDir, "accounts.json");
    fs.writeFileSync(file, "{ this is not json");
    vi.stubEnv("ACCOUNTS_FILE", file);

    vi.resetModules();
    const accounts = await import("../server/accounts");
    // Gates lock (corruption must not silently reopen transcripts/voice)…
    expect(accounts.authActive()).toBe(true);
    expect(accounts.accountsStorageHealthy()).toBe(false);
    // …and a stranger can't become the "first" admin over the broken state.
    const attempt = await accounts.registerUser("intruder", "password123");
    expect(attempt.ok).toBe(false);
    const { readinessIssues } = await import("../server/config");
    expect(readinessIssues()).toContain("accounts-storage-unavailable");
  });

  it("fails closed for structurally invalid JSON instead of treating it as an empty account store", async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-accounts-structure-"));
    const file = path.join(tempDir, "accounts.json");
    fs.writeFileSync(file, "{}");
    vi.stubEnv("ACCOUNTS_FILE", file);

    vi.resetModules();
    const accounts = await import("../server/accounts");
    expect(accounts.authActive()).toBe(true);
    expect(accounts.accountsStorageHealthy()).toBe(false);
  });

  it("does not retain users parsed before a malformed account record", async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-accounts-partial-"));
    const file = path.join(tempDir, "accounts.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        users: [
          {
            id: "11111111-1111-4111-8111-111111111111",
            username: "valid-user",
            displayName: "Valid User",
            role: "tester",
            createdAt: 1,
            lastLoginAt: 1,
            passwordHash: "00",
            salt: "00"
          },
          { username: "broken" }
        ]
      })
    );
    vi.stubEnv("ACCOUNTS_FILE", file);

    vi.resetModules();
    const accounts = await import("../server/accounts");
    expect(accounts.accountsStorageHealthy()).toBe(false);
    expect(accounts.listUsers()).toEqual([]);
  });

  it("migrates a legacy missing account id once so the generated UUID remains stable", async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-accounts-id-"));
    const file = path.join(tempDir, "accounts.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        users: [
          {
            username: "boss",
            displayName: "Boss",
            role: "admin",
            createdAt: 1,
            lastLoginAt: 1,
            passwordHash: "00",
            salt: "00"
          }
        ],
        sessions: [],
        invites: []
      })
    );
    vi.stubEnv("ACCOUNTS_FILE", file);

    vi.resetModules();
    const first = await import("../server/accounts");
    const firstId = first.listUsers()[0]?.id;
    await first.flushAccounts();
    vi.resetModules();
    const second = await import("../server/accounts");

    expect(firstId).toMatch(/^[0-9a-f-]{36}$/);
    expect(second.listUsers()[0]?.id).toBe(firstId);
  });

  it("persists users and sessions across a relay restart", async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-accounts-"));
    const file = path.join(tempDir, "accounts.json");
    vi.stubEnv("ACCOUNTS_FILE", file);

    vi.resetModules();
    const first = await import("../server/accounts");
    const registered = await first.registerUser("boss", "hunter2-hunter2", "QA Lead", 1_000);
    expect(registered.ok).toBe(true);
    if (!registered.ok) return;
    expect(await first.accountsSaved()).toBe(true);

    // "Restart": a fresh module instance loading the same file.
    vi.resetModules();
    const second = await import("../server/accounts");
    expect(second.authActive()).toBe(true);
    expect(second.sessionUser(registered.token, 2_000)?.username).toBe("boss");
    const login = await second.loginUser("boss", "hunter2-hunter2", 3_000);
    expect(login.ok).toBe(true);
  });

  it("makes a password hash from older settings again at its owner's next login", async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-accounts-"));
    const file = path.join(tempDir, "accounts.json");
    // An account saved before the stronger settings: Node's default scrypt, a plain hex salt.
    const salt = "0123456789abcdef0123456789abcdef";
    const legacy = {
      id: "5b0c7f1e-2a3d-4c5e-8f90-123456789abc",
      username: "boss",
      displayName: "Boss",
      role: "admin",
      createdAt: 1,
      lastLoginAt: 1,
      salt,
      passwordHash: scryptSync("hunter2-hunter2", salt, 64).toString("hex")
    };
    fs.writeFileSync(file, JSON.stringify({ users: [legacy], sessions: [], invites: [] }));
    vi.stubEnv("ACCOUNTS_FILE", file);
    vi.resetModules();
    const accounts = await import("../server/accounts");

    // A wrong password changes nothing.
    expect((await accounts.loginUser("boss", "wrong-password", 2_000)).ok).toBe(false);
    await accounts.flushAccounts();
    expect(JSON.parse(fs.readFileSync(file, "utf8")).users[0].salt).toBe(salt);

    expect((await accounts.loginUser("boss", "hunter2-hunter2", 3_000)).ok).toBe(true);
    expect(await accounts.accountsSaved()).toBe(true);
    const upgraded = JSON.parse(fs.readFileSync(file, "utf8")).users[0];
    expect(upgraded.salt).toMatch(/^v2:/);
    expect(upgraded.passwordHash).not.toBe(legacy.passwordHash);
    // The same password still works, after a restart too.
    vi.resetModules();
    const restarted = await import("../server/accounts");
    expect((await restarted.loginUser("boss", "hunter2-hunter2", 4_000)).ok).toBe(true);
  });

  it("keeps a reset link across a restart, storing only a hash of its code", async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-accounts-"));
    const file = path.join(tempDir, "accounts.json");
    vi.stubEnv("ACCOUNTS_FILE", file);
    vi.resetModules();
    const first = await import("../server/accounts");
    await first.registerUser("boss", "hunter2-hunter2", undefined, 1_000);
    const made = first.createPasswordReset("boss", "operator", 2_000);
    if (!made.ok) throw new Error("no link");
    expect(await first.accountsSaved()).toBe(true);
    expect(fs.readFileSync(file, "utf8")).not.toContain(made.reset.code.slice(4));

    vi.resetModules();
    const second = await import("../server/accounts");
    expect((await second.resetPassword(made.reset.code, "brand-new-pass", 3_000)).ok).toBe(true);
  });

  it("says when the accounts file could not be written", async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-accounts-"));
    // A folder where the file is written first: the write fails.
    fs.mkdirSync(path.join(tempDir, "accounts.json.write"));
    vi.stubEnv("ACCOUNTS_FILE", path.join(tempDir, "accounts.json"));
    vi.resetModules();
    const accounts = await import("../server/accounts");
    expect((await accounts.registerUser("boss", "hunter2-hunter2", undefined, 1_000)).ok).toBe(true);
    expect(await accounts.accountsSaved()).toBe(false);
  });
});
