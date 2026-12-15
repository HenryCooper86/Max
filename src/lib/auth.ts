// Client side of user accounts: session-token storage plus thin wrappers for
// the relay's /auth endpoints. The session token rides the same channels as
// the relay token (Bearer header for HTTP, ?token= for the WebSocket), so a
// logged-in tester needs no shared operator secret.

export type AuthUser = {
  id: string;
  username: string;
  displayName: string;
  role: "admin" | "reviewer" | "tester";
  createdAt: number;
  lastLoginAt: number;
};

export type AuthResponse = { ok: true; token: string; user: AuthUser } | { ok: false; error: string };

export type CurrentUserResult =
  { status: "authenticated"; user: AuthUser } | { status: "unauthenticated" } | { status: "unavailable" };

export type UserMemorySummary = {
  enabled: boolean;
  updatedAt?: number;
  turnCount: number;
  factCount: number;
  /** What the user said about themselves, newest first. Absent from a relay older than the profile. */
  items?: ProfileItem[];
  session?: {
    language?: "zh" | "en";
    destination?: string;
    lastIntent?: string;
    responseMode?: "concise" | "normal" | "emergency";
  };
};

import type { StudioActivation } from "../../shared/cloud-studio";
import type { ProfileItem } from "../../shared/profile";
import { relayAuthToken } from "./persistence";
import { requestJson, type ApiResult } from "./api-client";
import { readStoredLanguage } from "./i18n";
import { APP_PATH } from "./routes";

const AUTH_TOKEN_KEY = "max.authToken";
let fallbackAuthToken: string | null = null;

function isAuthUser(value: unknown): value is AuthUser {
  if (!value || typeof value !== "object") return false;
  const user = value as Partial<AuthUser>;
  return (
    typeof user.id === "string" &&
    user.id.length > 0 &&
    typeof user.username === "string" &&
    user.username.length > 0 &&
    typeof user.displayName === "string" &&
    (user.role === "admin" || user.role === "reviewer" || user.role === "tester") &&
    typeof user.createdAt === "number" &&
    Number.isFinite(user.createdAt) &&
    typeof user.lastLoginAt === "number" &&
    Number.isFinite(user.lastLoginAt)
  );
}

export function authToken(): string {
  if (fallbackAuthToken !== null) return fallbackAuthToken;
  try {
    return window.localStorage.getItem(AUTH_TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

function storeAuthToken(token: string) {
  try {
    if (token) window.localStorage.setItem(AUTH_TOKEN_KEY, token);
    else window.localStorage.removeItem(AUTH_TOKEN_KEY);
    fallbackAuthToken = null;
  } catch {
    // A failed write must also override an older persisted credential.
    fallbackAuthToken = token;
  }
}

/** A message this client writes itself, in the app's language. */
function localMessage(chinese: string, english: string): string {
  return readStoredLanguage() === "en-US" ? english : chinese;
}

async function postAuth(path: string, body: Record<string, unknown>): Promise<AuthResponse> {
  try {
    // A stored operator relay token rides along: token-protected relays
    // require it (or an invite) for self-registration.
    const relayToken = relayAuthToken();
    const response = await requestJson<AuthResponse>(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(relayToken ? { Authorization: `Bearer ${relayToken}` } : {})
      },
      body: JSON.stringify(body)
    });
    if (!response.ok) return { ok: false, error: response.error.message };
    const payload = response.data;
    if (payload.ok && (typeof payload.token !== "string" || !payload.token.trim() || !isAuthUser(payload.user))) {
      return {
        ok: false,
        error: localMessage(
          "服务器返回了无效的登录数据，请稍后重试。",
          "The server returned invalid sign-in data. Please try again later."
        )
      };
    }
    if (payload.ok) storeAuthToken(payload.token);
    return payload;
  } catch {
    return {
      ok: false,
      error: localMessage("无法连接服务器，请稍后再试。", "Could not reach the server. Please try again later.")
    };
  }
}

export function registerAccount(
  username: string,
  password: string,
  displayName?: string,
  inviteCode?: string
): Promise<AuthResponse> {
  return postAuth("/auth/register", { username, password, displayName, inviteCode });
}

/** Sets a new password through a reset link, and signs in. */
export function resetAccountPassword(code: string, password: string): Promise<AuthResponse> {
  return postAuth("/auth/reset", { code, password });
}

export function loginAccount(username: string, password: string): Promise<AuthResponse> {
  return postAuth("/auth/login", { username, password });
}

export async function logoutAccount(): Promise<void> {
  const token = authToken();
  storeAuthToken("");
  if (!token) return;
  try {
    await requestJson("/auth/logout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ token })
    });
  } catch {
    /* the local token is already dropped; server session expires on its own */
  }
}

/** Self-service password change; the relay revokes the user's OTHER sessions. */
export async function changePasswordAccount(
  currentPassword: string,
  newPassword: string
): Promise<{ ok: boolean; error?: string }> {
  const token = authToken();
  if (!token) {
    return {
      ok: false,
      error: localMessage("未登录或会话已过期。", "You are not signed in, or your session has expired.")
    };
  }
  try {
    const response = await requestJson<{ ok: boolean; error?: string }>("/auth/password", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ currentPassword, newPassword })
    });
    return response.ok ? response.data : { ok: false, error: response.error.message };
  } catch {
    return {
      ok: false,
      error: localMessage("无法连接服务器，请稍后再试。", "Could not reach the server. Please try again later.")
    };
  }
}

export type InviteInfo = { code: string; createdAt: number; expiresAt: number; createdBy: string };
export type AdminOverview = { users: AuthUser[]; invites: InviteInfo[]; studioActivation?: StudioActivation | null };

function adminHeaders(): Record<string, string> {
  const token = authToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export type AdminAccountApi = {
  fetchOverview: () => Promise<ApiResult<AdminOverview>>;
  createInvite: () => Promise<ApiResult<InviteInfo>>;
  revokeInvite: (code: string) => Promise<ApiResult<{ removed: boolean }>>;
  deleteUser: (username: string) => Promise<ApiResult<AuthUser>>;
  updateRole: (username: string, role: AuthUser["role"]) => Promise<ApiResult<AuthUser>>;
  createResetLink: (username: string) => Promise<ApiResult<{ code: string; expiresAt: number }>>;
};

async function fetchOverview(): Promise<ApiResult<AdminOverview>> {
  const result = await requestJson<{ ok: true } & AdminOverview>("/auth/admin/overview", { headers: adminHeaders() });
  return result.ok
    ? {
        ok: true,
        data: { users: result.data.users, invites: result.data.invites, studioActivation: result.data.studioActivation }
      }
    : result;
}

async function createInvite(): Promise<ApiResult<InviteInfo>> {
  const result = await requestJson<{ ok: true; invite: InviteInfo }>("/auth/admin/invites", {
    method: "POST",
    headers: adminHeaders()
  });
  return result.ok ? { ok: true, data: result.data.invite } : result;
}

async function revokeInvite(code: string): Promise<ApiResult<{ removed: boolean }>> {
  const result = await requestJson<{ ok: true; removed: boolean }>("/auth/admin/invites/revoke", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...adminHeaders() },
    body: JSON.stringify({ code })
  });
  return result.ok ? { ok: true, data: { removed: result.data.removed } } : result;
}

async function deleteUser(username: string): Promise<ApiResult<AuthUser>> {
  const result = await requestJson<{ ok: true; user: AuthUser }>("/auth/admin/users/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...adminHeaders() },
    body: JSON.stringify({ username })
  });
  return result.ok ? { ok: true, data: result.data.user } : result;
}

async function createResetLink(username: string): Promise<ApiResult<{ code: string; expiresAt: number }>> {
  const result = await requestJson<{ ok: true; reset: { code: string; expiresAt: number } }>(
    "/auth/admin/users/reset-link",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", ...adminHeaders() },
      body: JSON.stringify({ username })
    }
  );
  return result.ok
    ? { ok: true, data: { code: result.data.reset.code, expiresAt: result.data.reset.expiresAt } }
    : result;
}

async function updateRole(username: string, role: AuthUser["role"]): Promise<ApiResult<AuthUser>> {
  const result = await requestJson<{ ok: true; user: AuthUser }>("/auth/admin/users/role", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...adminHeaders() },
    body: JSON.stringify({ username, role })
  });
  return result.ok ? { ok: true, data: result.data.user } : result;
}

export const adminAccountApi: AdminAccountApi = {
  fetchOverview,
  createInvite,
  revokeInvite,
  deleteUser,
  updateRole,
  createResetLink
};

/** A Max Cloud invitation (separate from the testing platform's). */
export type CloudInvite = { code: string; note: string; createdBy: string; createdAt: number; expiresAt: number };

/** Max Cloud invitations, managed by staff admins. */
export const cloudInviteApi = {
  async list(): Promise<ApiResult<{ enabled: boolean; invites: CloudInvite[] }>> {
    const result = await requestJson<{ ok: true; enabled: boolean; invites: CloudInvite[] }>(
      "/auth/admin/cloud-invites",
      { headers: adminHeaders() }
    );
    return result.ok ? { ok: true, data: { enabled: result.data.enabled, invites: result.data.invites } } : result;
  },
  async create(note: string): Promise<ApiResult<CloudInvite>> {
    const result = await requestJson<{ ok: true; invite: CloudInvite }>("/auth/admin/cloud-invites", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...adminHeaders() },
      body: JSON.stringify({ note })
    });
    return result.ok ? { ok: true, data: result.data.invite } : result;
  },
  async revoke(code: string): Promise<ApiResult<{ removed: boolean }>> {
    const result = await requestJson<{ ok: true; removed: boolean }>("/auth/admin/cloud-invites/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...adminHeaders() },
      body: JSON.stringify({ code })
    });
    return result.ok ? { ok: true, data: { removed: result.data.removed } } : result;
  }
};

/** The link a developer opens to sign up for Max Cloud with an invitation. */
export function cloudInviteUrl(code: string): string {
  return `${window.location.origin}/console?invite=${encodeURIComponent(code)}`;
}

/**
 * Whether the sign-in page offers registration without an invite. A relay with a relay token takes it (or an invite)
 * from whoever registers, even while registration is open; the operator, holding it, may also make the first
 * account while registration is closed. Unknown (the relay not heard from yet): offered, as before.
 */
export function gateOffersRegistration(
  auth: { enabled: boolean; registrationOpen: boolean; inviteRequired?: boolean } | undefined,
  operatorToken: boolean
): boolean {
  if (!auth) return true;
  if (auth.registrationOpen) return !auth.inviteRequired || operatorToken;
  return !auth.enabled && operatorToken;
}

/** The full invite URL a new tester opens to register: the app's sign-in page, which reads the code. */
export function inviteUrl(code: string): string {
  return `${window.location.origin}${APP_PATH}?invite=${encodeURIComponent(code)}`;
}

/** The link that sets a new password for an account: the app's sign-in page, which reads the code. */
export function resetUrl(code: string): string {
  return `${window.location.origin}${APP_PATH}?reset=${encodeURIComponent(code)}`;
}

/**
 * Revalidates the stored login without confusing a temporary network/server
 * failure with an expired session. Only an explicit 401 clears the token;
 * callers can keep an already-unlocked HUD intact while the relay recovers.
 */
export async function fetchCurrentUser(): Promise<CurrentUserResult> {
  const token = authToken();
  if (!token) return { status: "unauthenticated" };
  try {
    const response = await requestJson<{ ok: boolean; user?: AuthUser }>("/auth/me", {
      headers: { Authorization: `Bearer ${token}` }
    });
    // A poll started before logout/account switching cannot own the new login.
    if (authToken() !== token) return { status: "unavailable" };
    if (!response.ok) {
      if (response.error.kind === "unauthorized") {
        storeAuthToken("");
        return { status: "unauthenticated" };
      }
      return { status: "unavailable" };
    }
    const payload = response.data;
    return payload.ok && isAuthUser(payload.user)
      ? { status: "authenticated", user: payload.user }
      : { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}

/** Returns metadata only; raw remembered transcripts never leave the relay. */
export async function fetchUserMemorySummary(): Promise<UserMemorySummary | null> {
  const token = authToken();
  if (!token) return null;
  try {
    const response = await requestJson<{ ok?: boolean; memory?: UserMemorySummary }>("/auth/memory", {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!response.ok) return null;
    const payload = response.data;
    return payload.ok && payload.memory ? payload.memory : null;
  } catch {
    return null;
  }
}

/** Forgets one thing Max knows about the user. False when the relay refuses or cannot be reached. */
export async function forgetProfileItem(id: string): Promise<boolean> {
  const token = authToken();
  if (!token) return false;
  try {
    const response = await requestJson<{ ok?: boolean }>(`/auth/memory/items/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!response.ok) return false;
    return response.data.ok === true;
  } catch {
    return false;
  }
}

export async function forgetUserMemory(): Promise<boolean> {
  const token = authToken();
  if (!token) return false;
  try {
    const response = await requestJson<{ ok?: boolean }>("/auth/memory", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!response.ok) return false;
    const payload = response.data;
    return payload.ok === true;
  } catch {
    return false;
  }
}
