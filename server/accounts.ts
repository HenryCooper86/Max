// User accounts and login sessions for the testing framework. Deliberately
// dependency-free like the rest of the relay: scrypt password hashing from
// node:crypto, opaque random session tokens, and one JSON file for durability
// (atomic write-then-rename on a serialized queue). The FIRST registered user
// becomes the admin; everyone after that is a tester. With zero users the
// framework behaves exactly like before (open internal mode) — registering is
// what switches authentication on.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "./runtime-config";
import { createLogger } from "./logger";
import { ensureTestingStorageDirectory } from "./testing-storage";
import {
  hashPassword,
  newPasswordSalt,
  passwordHashesMatch as hashesMatch,
  passwordNeedsRehash
} from "./password-hash";

type AccountRole = "admin" | "reviewer" | "tester";

export type PublicUser = {
  id: string;
  username: string;
  displayName: string;
  role: AccountRole;
  createdAt: number;
  lastLoginAt: number;
};

type StoredUser = PublicUser & {
  passwordHash: string;
  salt: string;
};

// Only the SHA-256 of a session token is kept, in memory and on disk: the
// token unlocks /agent, /testing and the admin API, so anyone able to read the
// accounts file or one of its backups could otherwise take over live logins.
// The raw token exists only in the login/registration response.
type StoredSession = {
  tokenHash: string;
  userId: string;
  createdAt: number;
  expiresAt: number;
};

/** Single-use registration invite, so admins can onboard testers while
 *  AUTH_REGISTRATION=off keeps strangers out. */
export type InviteInfo = {
  code: string;
  createdAt: number;
  expiresAt: number;
  createdBy: string;
};

/**
 * A single-use link that sets a new password for an account whose password is forgotten. Only a hash of its code is
 * kept: the code itself is shown once, to whoever made the link.
 */
type StoredReset = {
  codeHash: string;
  userId: string;
  createdAt: number;
  expiresAt: number;
  createdBy: string;
};

export type PasswordResetLink = { code: string; expiresAt: number; user: PublicUser };

export type AuthResult = { ok: true; token: string; user: PublicUser } | { ok: false; error: string };

type RegistrationOptions = {
  /** Require a valid single-use invite even when AUTH_REGISTRATION is open.
   *  Token-protected HTTP registration uses this when the request did not
   *  present the operator relay token. */
  requireInvite?: boolean;
  /** The request presented the operator relay token. The operator may make the first account (the admin) even
   *  with registration closed: otherwise a relay set up with AUTH_REGISTRATION=off could never get one. */
  operator?: boolean;
};

const USERNAME_PATTERN = /^[a-z0-9][a-z0-9_-]{2,31}$/;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;
const MAX_DISPLAY_NAME_LENGTH = 60;
const ACCOUNT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TOKEN_HASH_PATTERN = /^[0-9a-f]{64}$/;

const ACCOUNTS_PATH = resolveAccountsPath();
const log = createLogger("accounts");

const INVITE_LIFETIME_MS = 7 * 86_400_000;
/** What an unknown name's login is checked against, so it takes as long as a known one's. */
const DECOY_SALT = newPasswordSalt();
/** Long enough to reach someone who is not at their desk; it works once, and a newer link replaces it. */
const RESET_LIFETIME_MS = 86_400_000;

const users = new Map<string, StoredUser>(); // keyed by normalized username
const sessions = new Map<string, StoredSession>(); // keyed by tokenHash
const invites = new Map<string, InviteInfo>(); // keyed by code
const resets = new Map<string, StoredReset>(); // keyed by codeHash
let accountsLoaded = ACCOUNTS_PATH === null;
let accountsLoadFailed = false;
let accountsPersistFailed = false;
let persistQueue: Promise<void> = Promise.resolve();

function resolveAccountsPath(): string | null {
  const configured = process.env.ACCOUNTS_FILE?.trim();
  if (configured?.toLowerCase() === "off") return null;
  if (configured) return configured;
  if (process.env.NODE_ENV === "test") return null;
  return path.join(os.homedir(), ".max-relay", "accounts.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeUsername(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.normalize("NFKC").trim().toLowerCase();
}

function normalizeDisplayName(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const cleaned = value
    .normalize("NFKC")
    .split("")
    .filter((char) => {
      const code = char.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_DISPLAY_NAME_LENGTH);
  return cleaned || fallback;
}

function publicUser(user: StoredUser): PublicUser {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt
  };
}

function loadStoredUser(value: unknown): StoredUser | null {
  if (!isRecord(value)) return null;
  const username = normalizeUsername(value.username);
  if (!USERNAME_PATTERN.test(username)) return null;
  if (typeof value.passwordHash !== "string" || typeof value.salt !== "string") return null;
  if (!value.passwordHash || !value.salt) return null;
  return {
    id: typeof value.id === "string" && ACCOUNT_ID_PATTERN.test(value.id) ? value.id.toLowerCase() : randomUUID(),
    username,
    displayName: normalizeDisplayName(value.displayName, username),
    role: value.role === "admin" || value.role === "reviewer" ? value.role : "tester",
    createdAt: typeof value.createdAt === "number" && Number.isFinite(value.createdAt) ? value.createdAt : 0,
    lastLoginAt: typeof value.lastLoginAt === "number" && Number.isFinite(value.lastLoginAt) ? value.lastLoginAt : 0,
    passwordHash: value.passwordHash,
    salt: value.salt
  };
}

function loadStoredInvite(value: unknown): InviteInfo | null {
  if (!isRecord(value)) return null;
  if (typeof value.code !== "string" || !value.code.startsWith("inv_")) return null;
  const createdAt = typeof value.createdAt === "number" && Number.isFinite(value.createdAt) ? value.createdAt : 0;
  const expiresAt = typeof value.expiresAt === "number" && Number.isFinite(value.expiresAt) ? value.expiresAt : 0;
  if (!createdAt || !expiresAt) return null;
  return {
    code: value.code,
    createdAt,
    expiresAt,
    createdBy: typeof value.createdBy === "string" ? value.createdBy : "unknown"
  };
}

function loadStoredReset(value: unknown): StoredReset | null {
  if (!isRecord(value)) return null;
  if (typeof value.codeHash !== "string" || !TOKEN_HASH_PATTERN.test(value.codeHash)) return null;
  if (typeof value.userId !== "string" || !value.userId) return null;
  const createdAt = typeof value.createdAt === "number" && Number.isFinite(value.createdAt) ? value.createdAt : 0;
  const expiresAt = typeof value.expiresAt === "number" && Number.isFinite(value.expiresAt) ? value.expiresAt : 0;
  if (!createdAt || !expiresAt) return null;
  return {
    codeHash: value.codeHash,
    userId: value.userId,
    createdAt,
    expiresAt,
    createdBy: typeof value.createdBy === "string" ? value.createdBy : "unknown"
  };
}

function hashSessionToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Reads one stored session. Stores written before tokens were hashed carry
 * the raw `token`; it is hashed here so those logins survive the upgrade, and
 * `legacy` tells the loader to rewrite the file without it. */
function loadStoredSession(value: unknown): { session: StoredSession; legacy: boolean } | null {
  if (!isRecord(value)) return null;
  let tokenHash: string;
  let legacy = false;
  if (typeof value.tokenHash === "string" && TOKEN_HASH_PATTERN.test(value.tokenHash)) {
    tokenHash = value.tokenHash;
  } else if (typeof value.token === "string" && value.token) {
    tokenHash = hashSessionToken(value.token);
    legacy = true;
  } else {
    return null;
  }
  if (typeof value.userId !== "string" || !value.userId) return null;
  const createdAt = typeof value.createdAt === "number" && Number.isFinite(value.createdAt) ? value.createdAt : 0;
  const expiresAt = typeof value.expiresAt === "number" && Number.isFinite(value.expiresAt) ? value.expiresAt : 0;
  if (!createdAt || !expiresAt) return null;
  return { session: { tokenHash, userId: value.userId, createdAt, expiresAt }, legacy };
}

function ensureAccountsLoaded() {
  if (accountsLoaded) return;
  accountsLoaded = true;
  if (!ACCOUNTS_PATH) return;
  try {
    const raw = JSON.parse(fs.readFileSync(ACCOUNTS_PATH, "utf8")) as unknown;
    // Syntactically valid JSON is not automatically a valid account store.
    // Treat a missing/malformed users array as corruption; otherwise `{}` or
    // `[]` would be mistaken for a fresh relay and reopen every auth gate.
    if (!isRecord(raw) || !Array.isArray(raw.users)) throw new Error("accounts store is missing its users array");
    let needsIdMigration = false;
    for (const entry of raw.users) {
      const user = loadStoredUser(entry);
      if (!user) throw new Error("accounts store contains an invalid user record");
      if (users.has(user.username)) throw new Error("accounts store contains duplicate usernames");
      if (!isRecord(entry) || typeof entry.id !== "string" || !ACCOUNT_ID_PATTERN.test(entry.id)) {
        needsIdMigration = true;
      }
      users.set(user.username, user);
    }
    let needsSessionMigration = false;
    if (Array.isArray(raw.sessions)) {
      const userIds = new Set([...users.values()].map((user) => user.id));
      for (const entry of raw.sessions) {
        const loaded = loadStoredSession(entry);
        if (loaded?.legacy) needsSessionMigration = true;
        if (loaded && userIds.has(loaded.session.userId)) sessions.set(loaded.session.tokenHash, loaded.session);
      }
    }
    if (Array.isArray(raw.invites)) {
      for (const entry of raw.invites) {
        const invite = loadStoredInvite(entry);
        if (invite) invites.set(invite.code, invite);
      }
    }
    if (Array.isArray(raw.resets)) {
      const userIds = new Set([...users.values()].map((user) => user.id));
      for (const entry of raw.resets) {
        const reset = loadStoredReset(entry);
        if (reset && userIds.has(reset.userId)) resets.set(reset.codeHash, reset);
      }
    }
    // Older account stores may not carry UUID ids. Generate them once and
    // persist immediately so per-user memory and device caches keep a stable
    // identity across subsequent restarts. Legacy sessions are intentionally
    // dropped because they reference the replaced id and cannot be trusted.
    // Raw tokens from an older store are rewritten as hashes straight away
    // rather than at the next login, so they do not linger on disk.
    if (needsIdMigration || needsSessionMigration) persistAccounts();
  } catch (error) {
    // Never retain a partially parsed store. One malformed record after valid
    // entries must not leave an incomplete account/session view in memory.
    users.clear();
    sessions.clear();
    invites.clear();
    resets.clear();
    // A MISSING file is the normal first run: auth starts from an empty
    // (open) state. Anything else (corrupt JSON, permissions) must not fail
    // open — that would silently expose transcripts and the voice line — so
    // the gates lock (authActive() reports true) until an operator fixes it.
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      accountsLoadFailed = true;
      log.error("accounts file unreadable — auth gates locked until fixed", {
        path: ACCOUNTS_PATH,
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }
}

function persistAccounts() {
  const filePath = ACCOUNTS_PATH;
  if (!filePath) return;
  const snapshot = JSON.stringify(
    {
      users: [...users.values()],
      sessions: [...sessions.values()],
      invites: [...invites.values()],
      resets: [...resets.values()]
    },
    null,
    2
  );
  persistQueue = persistQueue
    .then(async () => {
      // The accounts file holds password and session-token hashes; create its
      // directory 0o700 (private) via the shared helper instead of a bare mkdir,
      // which inherits a possibly world-listable umask (0o755) on multi-user hosts.
      await ensureTestingStorageDirectory(filePath);
      const tempPath = `${filePath}.write`;
      await fs.promises.writeFile(tempPath, `${snapshot}\n`, { mode: 0o600 });
      await fs.promises.rename(tempPath, filePath);
      accountsPersistFailed = false;
    })
    .catch((error) => {
      // The in-memory state remains authoritative for this process, but a
      // silent write failure would make successful account/admin actions
      // disappear at the next restart. Surface it prominently for operators.
      accountsPersistFailed = true;
      log.error("failed to persist accounts", {
        path: filePath,
        message: error instanceof Error ? error.message : String(error)
      });
    });
}

function pruneExpiredSessions(now: number) {
  let removed = false;
  for (const [tokenHash, session] of sessions) {
    if (session.expiresAt <= now) {
      sessions.delete(tokenHash);
      removed = true;
    }
  }
  if (removed) persistAccounts();
}

const MAX_SESSIONS_PER_USER = 20;

/** Stores a new session and returns the only copy of its raw token. */
function createSession(user: StoredUser, now: number): string {
  const token = `sess_${randomBytes(32).toString("hex")}`;
  const session: StoredSession = {
    tokenHash: hashSessionToken(token),
    userId: user.id,
    createdAt: now,
    expiresAt: now + config.authSessionDays * 86_400_000
  };
  sessions.set(session.tokenHash, session);
  // Cap live sessions per user (oldest first) so a login loop can't grow the
  // accounts file with a month-long tail of tokens.
  const mine = [...sessions.values()]
    .filter((candidate) => candidate.userId === user.id)
    .sort((a, b) => a.createdAt - b.createdAt);
  while (mine.length > MAX_SESSIONS_PER_USER) {
    sessions.delete(mine.shift()!.tokenHash);
  }
  return token;
}

/** True once at least one user is registered — this is what turns auth on.
 *  Also true when the accounts file exists but could not be read: corruption
 *  fails CLOSED (gates locked) rather than silently reopening everything. */
export function authActive(): boolean {
  ensureAccountsLoaded();
  return users.size > 0 || accountsLoadFailed;
}

/** Readiness signal for the authorization store. A corrupt load already locks
 * all gates; a failed write means successful mutations could vanish on restart. */
export function accountsStorageHealthy(): boolean {
  ensureAccountsLoaded();
  return !accountsLoadFailed && !accountsPersistFailed;
}

export function registrationOpen(): boolean {
  return config.authRegistration;
}

export function userCount(): number {
  ensureAccountsLoaded();
  return users.size;
}

/** Resolves a session token to its (non-expired) user, or null. */
export function sessionUser(token: unknown, now = Date.now()): PublicUser | null {
  if (typeof token !== "string" || !token.startsWith("sess_")) return null;
  ensureAccountsLoaded();
  const session = sessions.get(hashSessionToken(token));
  if (!session) return null;
  if (session.expiresAt <= now) {
    pruneExpiredSessions(now);
    return null;
  }
  const user = [...users.values()].find((candidate) => candidate.id === session.userId);
  return user ? publicUser(user) : null;
}

/**
 * The invite code in what was given: links pasted through chat apps can come with a stray character on either side
 * (a full stop, a bracket, a space), and the code itself is never anything but `inv_` and 32 hex digits.
 */
export function inviteCodeIn(input: string): string {
  return /(?<![a-z0-9_])inv_[0-9a-f]{32}(?![0-9a-f])/.exec(input)?.[0] ?? input.trim();
}

function validInvite(codeInput: unknown, now: number): InviteInfo | null {
  if (typeof codeInput !== "string") return null;
  const invite = invites.get(inviteCodeIn(codeInput));
  if (!invite) return null;
  if (invite.expiresAt <= now) {
    invites.delete(invite.code);
    persistAccounts();
    return null;
  }
  return invite;
}

export async function registerUser(
  usernameInput: unknown,
  passwordInput: unknown,
  displayNameInput?: unknown,
  now = Date.now(),
  inviteCodeInput?: unknown,
  options: RegistrationOptions = {}
): Promise<AuthResult> {
  ensureAccountsLoaded();
  // With the stored accounts unreadable, a registration would make a stranger
  // the "first" (admin) user over data that actually exists. Refuse.
  if (accountsLoadFailed) {
    return { ok: false, error: "账号数据无法读取，请管理员检查服务器上的 accounts.json。" };
  }
  const inviteCode = typeof inviteCodeInput === "string" ? inviteCodeInput.trim() : "";
  const invite = inviteCode ? validInvite(inviteCode, now) : null;
  const bootstrap = options.operator === true && users.size === 0;
  if ((options.requireInvite || !registrationOpen()) && !invite && !bootstrap) {
    return {
      ok: false,
      error: inviteCode ? "邀请链接无效或已过期，请向管理员索取新邀请。" : "注册已关闭，请联系管理员。"
    };
  }
  const username = normalizeUsername(usernameInput);
  if (!USERNAME_PATTERN.test(username)) {
    return { ok: false, error: "用户名需为 3–32 位小写字母、数字、_ 或 -。" };
  }
  if (typeof passwordInput !== "string" || passwordInput.length < MIN_PASSWORD_LENGTH) {
    return { ok: false, error: `密码至少 ${MIN_PASSWORD_LENGTH} 位。` };
  }
  if (passwordInput.length > MAX_PASSWORD_LENGTH) {
    return { ok: false, error: "密码过长。" };
  }
  if (users.has(username)) return { ok: false, error: "用户名已被使用。" };

  const salt = newPasswordSalt();
  const user: StoredUser = {
    id: randomUUID(),
    username,
    displayName: normalizeDisplayName(displayNameInput, username),
    // Bootstrap: the first account administers the framework (clears, etc.).
    role: users.size === 0 ? "admin" : "tester",
    createdAt: now,
    lastLoginAt: now,
    passwordHash: await hashPassword(passwordInput, salt),
    salt
  };
  // Re-check EVERYTHING that was validated before the await: a concurrent
  // registration may have taken the username, spent the single-use invite, or
  // an admin may have revoked it while scrypt ran.
  if (users.has(username)) return { ok: false, error: "用户名已被使用。" };
  const inviteAfterHash = inviteCode ? validInvite(inviteCode, now) : null;
  const bootstrapAfterHash = options.operator === true && users.size === 0;
  if ((options.requireInvite || !registrationOpen()) && !inviteAfterHash && !bootstrapAfterHash) {
    return { ok: false, error: "邀请链接无效或已过期，请向管理员索取新邀请。" };
  }
  if (user.role === "admin" && users.size > 0) user.role = "tester";
  users.set(username, user);
  // Invites are single-use: consumed by the registration they admitted.
  if (inviteAfterHash) invites.delete(inviteAfterHash.code);
  const token = createSession(user, now);
  pruneExpiredSessions(now);
  persistAccounts();
  return { ok: true, token, user: publicUser(user) };
}

// --- admin: user + invite management ------------------------------------------

/** Creates a single-use, 7-day registration invite. Admin action. */
export function createInvite(createdBy: string, now = Date.now()): InviteInfo {
  ensureAccountsLoaded();
  const invite: InviteInfo = {
    code: `inv_${randomBytes(16).toString("hex")}`,
    createdAt: now,
    expiresAt: now + INVITE_LIFETIME_MS,
    createdBy
  };
  invites.set(invite.code, invite);
  persistAccounts();
  return invite;
}

/** Withdraws an outstanding invite. Idempotent. */
export function revokeInvite(codeInput: unknown): boolean {
  ensureAccountsLoaded();
  if (typeof codeInput !== "string") return false;
  const removed = invites.delete(codeInput.trim());
  if (removed) persistAccounts();
  return removed;
}

/** Outstanding (non-expired) invites, newest first. */
export function listInvites(now = Date.now()): InviteInfo[] {
  ensureAccountsLoaded();
  let pruned = false;
  for (const [code, invite] of invites) {
    if (invite.expiresAt <= now) {
      invites.delete(code);
      pruned = true;
    }
  }
  if (pruned) persistAccounts();
  return [...invites.values()].sort((a, b) => b.createdAt - a.createdAt);
}

/** Every registered account (public fields only), oldest first. */
export function listUsers(): PublicUser[] {
  ensureAccountsLoaded();
  return [...users.values()].map(publicUser).sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Removes a tester account and all of their sessions. Admin accounts cannot
 * be deleted — that both protects the bootstrap admin and guarantees the
 * relay can never end up auth-enabled with nobody able to administer it.
 */
export function deleteUser(usernameInput: unknown): { ok: true; user: PublicUser } | { ok: false; error: string } {
  ensureAccountsLoaded();
  const username = normalizeUsername(usernameInput);
  const user = users.get(username);
  if (!user) return { ok: false, error: "用户不存在。" };
  if (user.role === "admin") return { ok: false, error: "不能删除管理员账号。" };
  const deletedUser = publicUser(user);
  users.delete(username);
  for (const [tokenHash, session] of sessions) {
    if (session.userId === user.id) sessions.delete(tokenHash);
  }
  dropResets(user.id);
  persistAccounts();
  return { ok: true, user: deletedUser };
}

/** Changes QA access without ever leaving the service with zero admins. */
export function setUserRole(
  usernameInput: unknown,
  roleInput: unknown
): { ok: true; user: PublicUser } | { ok: false; error: string } {
  ensureAccountsLoaded();
  const username = normalizeUsername(usernameInput);
  const user = users.get(username);
  if (!user) return { ok: false, error: "用户不存在。" };
  if (roleInput !== "admin" && roleInput !== "reviewer" && roleInput !== "tester") {
    return { ok: false, error: "无效的账号角色。" };
  }
  if (user.role === "admin" && roleInput !== "admin") {
    const adminCount = [...users.values()].filter((candidate) => candidate.role === "admin").length;
    if (adminCount <= 1) return { ok: false, error: "必须至少保留一个管理员账号。" };
  }
  user.role = roleInput;
  persistAccounts();
  return { ok: true, user: publicUser(user) };
}

export async function loginUser(usernameInput: unknown, passwordInput: unknown, now = Date.now()): Promise<AuthResult> {
  ensureAccountsLoaded();
  const username = normalizeUsername(usernameInput);
  const user = users.get(username);
  // Verify against a dummy hash when the user is unknown so the response time
  // doesn't reveal which usernames exist.
  const salt = user?.salt ?? DECOY_SALT;
  const expected = user?.passwordHash ?? "";
  const provided = typeof passwordInput === "string" ? passwordInput : "";
  const hash = await hashPassword(provided.slice(0, MAX_PASSWORD_LENGTH), salt);
  if (!user || !provided || !hashesMatch(hash, expected)) {
    return { ok: false, error: "用户名或密码不正确。" };
  }
  // Hashing yields to password changes and account deletion. A verification
  // against retired credentials must never create a new session after the
  // password-change path has already revoked the old sessions.
  if (users.get(username) !== user || user.salt !== salt || user.passwordHash !== expected) {
    return { ok: false, error: "用户名或密码不正确。" };
  }
  // A hash made with older settings is made again now the password is known. Nothing is lost if the password
  // changed meanwhile: the new hash is kept only over the one just verified.
  if (passwordNeedsRehash(salt)) {
    const upgradedSalt = newPasswordSalt();
    const upgradedHash = await hashPassword(provided.slice(0, MAX_PASSWORD_LENGTH), upgradedSalt);
    if (users.get(username) !== user || user.salt !== salt || user.passwordHash !== expected) {
      return { ok: false, error: "用户名或密码不正确。" };
    }
    user.salt = upgradedSalt;
    user.passwordHash = upgradedHash;
  }
  user.lastLoginAt = now;
  const token = createSession(user, now);
  pruneExpiredSessions(now);
  persistAccounts();
  return { ok: true, token, user: publicUser(user) };
}

/**
 * Self-service password change for the session's own user. Verifies the
 * current password, then revokes every OTHER session — a stolen token dies
 * with the password — while keeping the one that made the change.
 */
export async function changePassword(
  token: unknown,
  currentPassword: unknown,
  newPassword: unknown,
  now = Date.now()
): Promise<{ ok: true } | { ok: false; error: string }> {
  ensureAccountsLoaded();
  if (typeof token !== "string" || !token.startsWith("sess_")) return { ok: false, error: "未登录或会话已过期。" };
  const tokenHash = hashSessionToken(token);
  const session = sessions.get(tokenHash);
  if (!session || session.expiresAt <= now) return { ok: false, error: "未登录或会话已过期。" };
  const user = [...users.values()].find((candidate) => candidate.id === session.userId);
  if (!user) return { ok: false, error: "未登录或会话已过期。" };

  if (typeof newPassword !== "string" || newPassword.length < MIN_PASSWORD_LENGTH) {
    return { ok: false, error: `新密码至少 ${MIN_PASSWORD_LENGTH} 位。` };
  }
  if (newPassword.length > MAX_PASSWORD_LENGTH) return { ok: false, error: "新密码过长。" };

  const provided = typeof currentPassword === "string" ? currentPassword : "";
  const previousSalt = user.salt;
  const previousHash = user.passwordHash;
  const currentHash = await hashPassword(provided.slice(0, MAX_PASSWORD_LENGTH), previousSalt);
  if (!provided || !hashesMatch(currentHash, previousHash)) {
    return { ok: false, error: "当前密码不正确。" };
  }

  const salt = newPasswordSalt();
  const passwordHash = await hashPassword(newPassword, salt);
  // Both awaits can overlap logout, another password change, or deletion.
  // Commit only while the same session and verified credentials still exist.
  if (users.get(user.username) !== user || sessions.get(tokenHash) !== session) {
    return { ok: false, error: "未登录或会话已过期。" };
  }
  if (user.salt !== previousSalt || user.passwordHash !== previousHash) {
    return { ok: false, error: "密码已修改，请使用当前密码重试。" };
  }
  user.salt = salt;
  user.passwordHash = passwordHash;
  for (const [candidateHash, candidate] of sessions) {
    if (candidate.userId === user.id && candidateHash !== tokenHash) sessions.delete(candidateHash);
  }
  persistAccounts();
  return { ok: true };
}

function dropResets(userId: string) {
  for (const [codeHash, reset] of resets) {
    if (reset.userId === userId) resets.delete(codeHash);
  }
}

/**
 * The reset code in what was given: like invitation links, one pasted through a chat app can come with a stray
 * character on either side. The code is `rst_` and 32 hex digits.
 */
export function resetCodeIn(input: string): string {
  return /(?<![a-z0-9_])rst_[0-9a-f]{32}(?![0-9a-f])/.exec(input)?.[0] ?? input.trim();
}

/**
 * Makes the single-use link that sets a new password for `usernameInput`, for an administrator (or the operator,
 * holding the relay token) to hand to its owner. It replaces any earlier link for the same account.
 */
export function createPasswordReset(
  usernameInput: unknown,
  createdBy: string,
  now = Date.now()
): { ok: true; reset: PasswordResetLink } | { ok: false; error: string } {
  ensureAccountsLoaded();
  if (accountsLoadFailed) {
    return { ok: false, error: "账号数据无法读取，请管理员检查服务器上的 accounts.json。" };
  }
  const user = users.get(normalizeUsername(usernameInput));
  if (!user) return { ok: false, error: "用户不存在。" };
  dropResets(user.id);
  for (const [codeHash, reset] of resets) {
    if (reset.expiresAt <= now) resets.delete(codeHash);
  }
  const code = `rst_${randomBytes(16).toString("hex")}`;
  const expiresAt = now + RESET_LIFETIME_MS;
  resets.set(hashSessionToken(code), {
    codeHash: hashSessionToken(code),
    userId: user.id,
    createdAt: now,
    expiresAt,
    createdBy
  });
  persistAccounts();
  return { ok: true, reset: { code, expiresAt, user: publicUser(user) } };
}

const RESET_INVALID = "重置链接无效或已过期，请向管理员索取新链接。";

/**
 * Sets a new password through a reset link, signs the account out everywhere, and signs this browser in. The link
 * works once.
 */
export async function resetPassword(codeInput: unknown, newPassword: unknown, now = Date.now()): Promise<AuthResult> {
  ensureAccountsLoaded();
  if (typeof codeInput !== "string" || !codeInput.trim()) return { ok: false, error: RESET_INVALID };
  const codeHash = hashSessionToken(resetCodeIn(codeInput));
  const reset = resets.get(codeHash);
  if (!reset) return { ok: false, error: RESET_INVALID };
  if (reset.expiresAt <= now) {
    resets.delete(codeHash);
    persistAccounts();
    return { ok: false, error: RESET_INVALID };
  }
  const user = [...users.values()].find((candidate) => candidate.id === reset.userId);
  if (!user) return { ok: false, error: RESET_INVALID };
  if (typeof newPassword !== "string" || newPassword.length < MIN_PASSWORD_LENGTH) {
    return { ok: false, error: `新密码至少 ${MIN_PASSWORD_LENGTH} 位。` };
  }
  if (newPassword.length > MAX_PASSWORD_LENGTH) return { ok: false, error: "新密码过长。" };

  const salt = newPasswordSalt();
  const passwordHash = await hashPassword(newPassword, salt);
  // While scrypt ran, the link may have been used, replaced, or the account deleted.
  if (resets.get(codeHash) !== reset || users.get(user.username) !== user) return { ok: false, error: RESET_INVALID };
  user.salt = salt;
  user.passwordHash = passwordHash;
  user.lastLoginAt = now;
  resets.delete(codeHash);
  // Whoever knew the old password is signed out with it.
  for (const [tokenHash, session] of sessions) {
    if (session.userId === user.id) sessions.delete(tokenHash);
  }
  const token = createSession(user, now);
  persistAccounts();
  return { ok: true, token, user: publicUser(user) };
}

/** Invalidates one session token. Idempotent. */
export function logoutSession(token: unknown): boolean {
  ensureAccountsLoaded();
  if (typeof token !== "string" || !token) return false;
  const removed = sessions.delete(hashSessionToken(token));
  if (removed) persistAccounts();
  return removed;
}

/** Test hook: resolves when every queued accounts write has hit disk. */
export function flushAccounts(): Promise<void> {
  return persistQueue;
}

/** Waits for the accounts file to be written: false when the write failed, so the change would not survive a restart. */
export async function accountsSaved(): Promise<boolean> {
  await persistQueue;
  return !accountsPersistFailed;
}

/** Test hook: clears users, sessions, and invites. */
export function resetAccounts() {
  users.clear();
  sessions.clear();
  invites.clear();
  resets.clear();
  accountsLoaded = ACCOUNTS_PATH === null;
  accountsLoadFailed = false;
  accountsPersistFailed = false;
  persistQueue = Promise.resolve();
}
