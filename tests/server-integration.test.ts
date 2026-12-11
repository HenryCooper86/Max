import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { connect, createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { type RawData } from "ws";
import { twilioSignature } from "../server/telephony/twilio-stream";

const require = createRequire(import.meta.url);
// Load tsx in-process via --import rather than the tsx CLI: the CLI wraps the
// server in a relay process that SIGKILLs it (and exits 143) whenever the
// child's IPC signal acknowledgment misses a 30 ms window, so on slower
// machines a graceful SIGTERM shutdown still fails the exit-code assertions.
const tsxImport = pathToFileURL(require.resolve("tsx")).href;

let relay: ChildProcess | null = null;
let tempDir: string | null = null;

afterEach(async () => {
  if (relay && relay.exitCode === null && relay.signalCode === null) {
    relay.kill("SIGKILL");
    await new Promise<void>((resolve) => relay?.once("exit", () => resolve()));
  }
  relay = null;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  tempDir = null;
});

async function reservePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not reserve a test port");
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return address.port;
}

async function waitForServer(baseUrl: string): Promise<void> {
  // A relay starts in well under a second on a quiet machine; a busy CI runner can take several.
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/health`, { headers: { Connection: "close" } });
      if (response.ok) return;
    } catch {
      // The child is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Relay did not become healthy");
}

function waitForSocketOpen(socket: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
}

function waitForSocketClose(socket: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Timed out waiting for WebSocket close")), 1_500);
    socket.once("close", (code, reason) => {
      clearTimeout(timeout);
      resolve({ code, reason: reason.toString() });
    });
  });
}

function waitForEvent(
  socket: WebSocket,
  predicate: (event: Record<string, unknown>) => boolean
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Timed out waiting for WebSocket event")), 1_500);
    const onMessage = (data: RawData, isBinary: boolean) => {
      if (isBinary) return;
      const event = JSON.parse(data.toString()) as Record<string, unknown>;
      if (!predicate(event)) return;
      clearTimeout(timeout);
      socket.off("message", onMessage);
      resolve(event);
    };
    socket.on("message", onMessage);
  });
}

function closeSocket(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    socket.once("close", () => resolve());
    socket.close();
  });
}

/** Starts the relay with `env`, and says how its run ends and what it logged. */
async function startRelay(
  baseUrl: string,
  env: NodeJS.ProcessEnv
): Promise<{
  child: ChildProcess;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  logs: () => string;
}> {
  const child = spawn(process.execPath, ["--import", tsxImport, "server/index.ts"], {
    cwd: process.cwd(),
    env,
    stdio: ["ignore", "pipe", "pipe"]
  });
  relay = child;
  let output = "";
  child.stdout?.on("data", (chunk) => (output += String(chunk)));
  child.stderr?.on("data", (chunk) => (output += String(chunk)));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  await waitForServer(baseUrl);
  return { child, exited, logs: () => output };
}

/** The HTTP status a `/agent` upgrade with the relay token gets, or "open" when the relay takes it. */
function upgradeStatus(port: number): Promise<number | "open"> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/agent?token=integration-operator-token`);
    socket.once("open", () => {
      socket.close();
      resolve("open");
    });
    socket.once("unexpected-response", (_request, response) => resolve(response.statusCode ?? 0));
    socket.once("error", reject);
  });
}

/** Sends only a request's head, and returns the status the relay answers with before any body arrives. */
function statusWithoutBody(baseUrl: string, method: string, target: string, headers: Record<string, string>) {
  const { hostname, port } = new URL(baseUrl);
  return new Promise<number>((resolve, reject) => {
    const socket = connect(Number(port), hostname);
    let received = "";
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no answer to ${method} ${target}`));
    }, 5000);
    socket.once("error", reject);
    socket.on("data", (chunk) => {
      received += String(chunk);
      const status = /^HTTP\/1\.1 (\d{3}) /.exec(received);
      if (!status) return;
      clearTimeout(timeout);
      socket.destroy();
      resolve(Number(status[1]));
    });
    const head = Object.entries({ Host: `${hostname}:${port}`, Connection: "close", ...headers })
      .map(([name, value]) => `${name}: ${value}`)
      .join("\r\n");
    socket.write(`${method} ${target} HTTP/1.1\r\n${head}\r\n\r\n`);
  });
}

describe("relay process integration", () => {
  it("serves hardened HTTP responses and closes a logged-out socket", async () => {
    const port = await reservePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-relay-integration-"));
    let logs = "";
    relay = spawn(process.execPath, ["--import", tsxImport, "server/index.ts"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        // Usage counts, Studio settings and backend keys go under STUDIO_DIR; keep them out of the real home.
        STUDIO_DIR: tempDir,
        PORT: String(port),
        NODE_ENV: "production",
        VOICE_PROVIDER: "mock",
        RELAY_AUTH_TOKEN: "integration-operator-token",
        AUTH_REGISTRATION: "on",
        ACCOUNTS_FILE: path.join(tempDir, "accounts.json"),
        USER_MEMORY_FILE: "off",
        TESTING_DATABASE: "off",
        TESTING_HISTORY_DIR: "off"
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    relay.stdout?.on("data", (chunk) => (logs += String(chunk)));
    relay.stderr?.on("data", (chunk) => (logs += String(chunk)));
    const relayExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      relay?.once("exit", (code, signal) => resolve({ code, signal }));
    });

    await waitForServer(baseUrl).catch((error) => {
      throw new Error(`${String(error)}\n${logs}`);
    });

    const health = await fetch(`${baseUrl}/health`, { headers: { Connection: "close" } });
    expect(health.headers.get("x-powered-by")).toBeNull();
    expect(health.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(health.headers.get("strict-transport-security")).toContain("max-age=");

    const malformed = await fetch(`${baseUrl}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Connection: "close" },
      body: "{"
    });
    expect(malformed.status).toBe(400);
    await expect(malformed.json()).resolves.toMatchObject({ ok: false });

    const oversized = await fetch(`${baseUrl}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Connection: "close" },
      body: JSON.stringify({ value: "x".repeat(40_000) })
    });
    expect(oversized.status).toBe(413);
    await expect(oversized.json()).resolves.toMatchObject({ ok: false });

    const missingApi = await fetch(`${baseUrl}/auth/not-a-route`, { headers: { Connection: "close" } });
    expect(missingApi.status).toBe(404);
    await expect(missingApi.json()).resolves.toMatchObject({ ok: false });

    // Nobody but an admin can make the relay read a picture: an oversized one from a stranger
    // is refused for who sent it, before a byte of it is read. Only the request's head is sent:
    // the relay answers and closes without reading the rest, and a client still writing it would
    // get EPIPE instead of the answer.
    expect(
      await statusWithoutBody(baseUrl, "PUT", "/auth/admin/studio/logo", {
        "Content-Type": "image/png",
        "Content-Length": String(700 * 1024)
      })
    ).toBe(401);

    // A crash alert gets through with no voice session, from the credential the voice line takes.
    const crashPost = (kind: "alert" | "cancel", event: unknown, token?: string) =>
      fetch(`${baseUrl}/crash/${kind}`, {
        method: "POST",
        headers: {
          // As the Android app sends it.
          "Content-Type": "application/json; charset=utf-8",
          Connection: "close",
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        },
        body: JSON.stringify(event)
      });
    const crashAlert = { type: "crash.alert", incidentId: "integration-incident", contactOptIn: false };
    expect((await crashPost("alert", crashAlert)).status).toBe(401);
    expect((await crashPost("alert", crashAlert, "wrong-token")).status).toBe(401);
    const taken = await crashPost("alert", crashAlert, "integration-operator-token");
    expect(taken.status).toBe(200);
    await expect(taken.json()).resolves.toMatchObject({
      type: "crash.ack",
      incidentId: "integration-incident",
      status: "unconfigured"
    });
    expect((await crashPost("alert", { type: "crash.alert" }, "integration-operator-token")).status).toBe(400);
    const cancelled = await crashPost(
      "cancel",
      { type: "crash.cancel", incidentId: "integration-incident" },
      "integration-operator-token"
    );
    expect(cancelled.status).toBe(204);

    const registration = await fetch(`${baseUrl}/auth/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer integration-operator-token",
        Connection: "close"
      },
      body: JSON.stringify({ username: "integration-admin", password: "password123" })
    });
    expect(registration.status).toBe(200);
    const registered = (await registration.json()) as { ok: boolean; token: string };
    expect(registered.ok).toBe(true);

    const backupRegistration = await fetch(`${baseUrl}/auth/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer integration-operator-token",
        Connection: "close"
      },
      body: JSON.stringify({ username: "backup-admin", password: "password123" })
    });
    expect(backupRegistration.status).toBe(200);

    const promoteBackup = await fetch(`${baseUrl}/auth/admin/users/role`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${registered.token}`,
        Connection: "close"
      },
      body: JSON.stringify({ username: "backup-admin", role: "admin" })
    });
    expect(promoteBackup.status).toBe(200);

    const selfRoleChange = await fetch(`${baseUrl}/auth/admin/users/role`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${registered.token}`,
        Connection: "close"
      },
      body: JSON.stringify({ username: "INTEGRATION-ADMIN", role: "reviewer" })
    });
    expect(selfRoleChange.status).toBe(400);
    await expect(selfRoleChange.json()).resolves.toEqual({
      ok: false,
      error: "不能修改当前登录账号的角色。"
    });

    const selfDelete = await fetch(`${baseUrl}/auth/admin/users/delete`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${registered.token}`,
        Connection: "close"
      },
      body: JSON.stringify({ username: "integration-admin" })
    });
    expect(selfDelete.status).toBe(400);
    await expect(selfDelete.json()).resolves.toEqual({
      ok: false,
      error: "不能删除管理员账号。"
    });

    const missingInviteCode = await fetch(`${baseUrl}/auth/admin/invites/revoke`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${registered.token}`,
        Connection: "close"
      },
      body: JSON.stringify({})
    });
    expect(missingInviteCode.status).toBe(400);
    await expect(missingInviteCode.json()).resolves.toMatchObject({ ok: false });

    const createdInvite = await fetch(`${baseUrl}/auth/admin/invites`, {
      method: "POST",
      headers: { Authorization: `Bearer ${registered.token}`, Connection: "close" }
    });
    const invitePayload = (await createdInvite.json()) as { invite: { code: string } };
    const revokeInvite = await fetch(`${baseUrl}/auth/admin/invites/revoke`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${registered.token}`,
        Connection: "close"
      },
      body: JSON.stringify({ code: invitePayload.invite.code })
    });
    expect(revokeInvite.status).toBe(200);
    await expect(revokeInvite.json()).resolves.toEqual({ ok: true, removed: true });

    const revokeInviteAgain = await fetch(`${baseUrl}/auth/admin/invites/revoke`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${registered.token}`,
        Connection: "close"
      },
      body: JSON.stringify({ code: invitePayload.invite.code })
    });
    expect(revokeInviteAgain.status).toBe(200);
    await expect(revokeInviteAgain.json()).resolves.toEqual({ ok: true, removed: false });
    // Without Max Cloud configured, the Studio's invitation routes say so rather than answering that
    // an invitation was already gone.
    for (const route of ["cloud-invites", "cloud-invites/revoke"]) {
      const refused = await fetch(`${baseUrl}/auth/admin/${route}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${registered.token}`,
          Connection: "close"
        },
        body: JSON.stringify({ code: "any-code", note: "" })
      });
      expect(refused.status, route).toBe(503);
      await expect(refused.json()).resolves.toEqual({ ok: false, error: "Max Cloud is not configured" });
    }
    // A Studio change whose config file cannot be written is a 500 that says so, not a complaint about
    // the config. A directory where the relay writes its temporary file makes the write fail.
    const unwritable = path.join(tempDir, `assistant.config.json.${relay?.pid}.tmp`);
    fs.mkdirSync(unwritable);
    const unwritten = await fetch(`${baseUrl}/auth/admin/studio`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${registered.token}`,
        Connection: "close"
      },
      body: JSON.stringify({ config: { name: "Nova" } })
    });
    fs.rmdirSync(unwritable);
    expect(unwritten.status).toBe(500);
    const unwrittenBody = (await unwritten.json()) as { ok: boolean; error: string };
    expect(unwrittenBody.ok).toBe(false);
    expect(unwrittenBody.error).toContain("could not be written");

    const invalidClearScope = await fetch(`${baseUrl}/testing/clear`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${registered.token}`,
        Connection: "close"
      },
      body: JSON.stringify({ scope: "unknown" })
    });
    expect(invalidClearScope.status).toBe(400);
    await expect(invalidClearScope.json()).resolves.toEqual({
      ok: false,
      error: "scope 必须为 all、tester（testerKey）或 session（sessionId）。"
    });

    const ready = await fetch(`${baseUrl}/ready`, { headers: { Connection: "close" } });
    expect(ready.status).toBe(200);

    const oversizedSocket = new WebSocket(`ws://127.0.0.1:${port}/agent?token=${encodeURIComponent(registered.token)}`);
    await new Promise<void>((resolve, reject) => {
      oversizedSocket.once("open", resolve);
      oversizedSocket.once("error", reject);
    });
    const oversizedSocketClosed = new Promise<number>((resolve) => {
      oversizedSocket.once("close", (code) => resolve(code));
    });
    // One byte over config.ts's maxPayloadBytes default (384 KiB) — must stay
    // in sync with that default so ws actually terminates this send.
    oversizedSocket.send(Buffer.alloc(384 * 1024 + 1));
    await expect(oversizedSocketClosed).resolves.toBe(1009);

    const socket = new WebSocket(`ws://127.0.0.1:${port}/agent?token=${encodeURIComponent(registered.token)}`);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    const socketClosed = new Promise<{ code: number; reason: string }>((resolve) => {
      socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
    });

    const companion = new WebSocket(`ws://127.0.0.1:${port}/companion?token=${encodeURIComponent(registered.token)}`);
    const companionStatus = new Promise<Record<string, unknown>>((resolve, reject) => {
      companion.once("message", (data, isBinary) => {
        if (isBinary) reject(new Error("Expected companion JSON"));
        else resolve(JSON.parse(data.toString()) as Record<string, unknown>);
      });
    });
    await new Promise<void>((resolve, reject) => {
      companion.once("open", resolve);
      companion.once("error", reject);
    });
    await expect(companionStatus).resolves.toMatchObject({ type: "companion.status", state: "unpaired" });
    const companionClosed = new Promise<{ code: number; reason: string }>((resolve) => {
      companion.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
    });

    const logout = await fetch(`${baseUrl}/auth/logout`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${registered.token}`, Connection: "close" },
      body: JSON.stringify({ token: registered.token })
    });
    expect(logout.status).toBe(200);
    await expect(socketClosed).resolves.toEqual({ code: 1008, reason: "signed out" });
    await expect(companionClosed).resolves.toEqual({ code: 1008, reason: "signed out" });

    relay.kill("SIGTERM");
    await expect(relayExit).resolves.toEqual({ code: 0, signal: null });
    relay = null;
  }, 15_000);

  it("does not let an authenticated account claim an RDK identity", async () => {
    const port = await reservePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-rdk-account-auth-"));
    relay = spawn(process.execPath, ["--import", tsxImport, "server/index.ts"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        // Usage counts, Studio settings and backend keys go under STUDIO_DIR; keep them out of the real home.
        STUDIO_DIR: tempDir,
        PORT: String(port),
        NODE_ENV: "production",
        VOICE_PROVIDER: "mock",
        RELAY_AUTH_TOKEN: "rdk-operator-token",
        AUTH_REGISTRATION: "on",
        ACCOUNTS_FILE: path.join(tempDir, "accounts.json"),
        COMPANION_BINDINGS_FILE: path.join(tempDir, "companion-bindings.json"),
        USER_MEMORY_FILE: path.join(tempDir, "user-memory.json"),
        TESTING_DATABASE: "off",
        TESTING_HISTORY_DIR: "off"
      },
      stdio: ["ignore", "ignore", "ignore"]
    });
    await waitForServer(baseUrl);

    const registration = await fetch(`${baseUrl}/auth/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer rdk-operator-token",
        Connection: "close"
      },
      body: JSON.stringify({ username: "rdk-account", password: "password123" })
    });
    const account = (await registration.json()) as { token: string };
    const socket = new WebSocket(`ws://127.0.0.1:${port}/agent?token=${encodeURIComponent(account.token)}`);
    await waitForSocketOpen(socket);
    const closed = waitForSocketClose(socket);
    socket.send(
      JSON.stringify({
        type: "session.start",
        sampleRate: 16_000,
        channels: 1,
        deviceId: "rdk-66666666-6666-4666-8666-666666666666",
        platform: "embedded"
      })
    );

    await expect(closed).resolves.toMatchObject({ code: 1008 });
  });

  it("lets the operator RDK receive pairing and phone location without adding QA or user-memory evidence", async () => {
    const port = await reservePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-rdk-companion-privacy-"));
    relay = spawn(process.execPath, ["--import", tsxImport, "server/index.ts"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        // Usage counts, Studio settings and backend keys go under STUDIO_DIR; keep them out of the real home.
        STUDIO_DIR: tempDir,
        PORT: String(port),
        NODE_ENV: "production",
        VOICE_PROVIDER: "mock",
        RELAY_AUTH_TOKEN: "rdk-operator-token",
        AUTH_REGISTRATION: "on",
        ACCOUNTS_FILE: path.join(tempDir, "accounts.json"),
        COMPANION_BINDINGS_FILE: path.join(tempDir, "companion-bindings.json"),
        USER_MEMORY_FILE: path.join(tempDir, "user-memory.json"),
        TESTING_DATABASE: "off",
        TESTING_HISTORY_DIR: "off"
      },
      stdio: ["ignore", "ignore", "ignore"]
    });
    await waitForServer(baseUrl);

    const registration = await fetch(`${baseUrl}/auth/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer rdk-operator-token",
        Connection: "close"
      },
      body: JSON.stringify({ username: "phone-rider", password: "password123" })
    });
    const account = (await registration.json()) as { token: string };
    const agentEvents: Array<Record<string, unknown>> = [];
    const agent = new WebSocket(`ws://127.0.0.1:${port}/agent?token=rdk-operator-token`);
    agent.on("message", (data, isBinary) => {
      if (!isBinary) agentEvents.push(JSON.parse(data.toString()) as Record<string, unknown>);
    });
    await waitForSocketOpen(agent);
    const pairing = waitForEvent(agent, (event) => event.type === "companion.pairing");
    agent.send(
      JSON.stringify({
        type: "session.start",
        sampleRate: 16_000,
        channels: 1,
        deviceId: "rdk-77777777-7777-4777-8777-777777777777",
        deviceLabel: "  Privacy helmet  ",
        testerId: "rdk-privacy-evidence",
        platform: "embedded"
      })
    );
    const pairingEvent = await pairing;
    expect(pairingEvent).toMatchObject({ type: "companion.pairing", paired: false });
    expect(pairingEvent.code).toMatch(/^\d{6}$/);

    const companion = new WebSocket(`ws://127.0.0.1:${port}/companion?token=${encodeURIComponent(account.token)}`);
    const initialCompanionStatus = waitForEvent(companion, (event) => event.type === "companion.status");
    await waitForSocketOpen(companion);
    await expect(initialCompanionStatus).resolves.toMatchObject({ state: "unpaired" });
    const ready = waitForEvent(companion, (event) => event.type === "companion.status" && event.state === "ready");
    companion.send(JSON.stringify({ type: "companion.pair", code: pairingEvent.code }));
    await ready;
    const sharing = waitForEvent(companion, (event) => event.type === "companion.status" && event.state === "sharing");
    companion.send(JSON.stringify({ type: "companion.start" }));
    await sharing;

    const location = waitForEvent(agent, (event) => event.type === "phone.location");
    companion.send(
      JSON.stringify({
        type: "companion.location",
        sequence: 1,
        lat: 31.2304,
        lon: 121.4737,
        horizontalAccuracyMeters: 5,
        timestamp: Date.now()
      })
    );
    await expect(location).resolves.toMatchObject({
      type: "phone.location",
      sequence: 1,
      lat: 31.2304,
      lon: 121.4737
    });

    await closeSocket(agent);
    const sessionsResponse = await fetch(`${baseUrl}/testing/sessions?testerId=rdk-privacy-evidence`, {
      headers: { Authorization: "Bearer rdk-operator-token", Connection: "close" }
    });
    const sessions = (await sessionsResponse.json()) as {
      items: Array<{ serverEvents: number; controlDownBytes: number }>;
    };
    expect(sessions.items).toHaveLength(1);
    const recordedTypes = new Set([
      "companion.pairing",
      "companion.discovery",
      "phone.location",
      "phone.location.status"
    ]);
    const ordinaryEvents = agentEvents.filter(
      (event) => event.type !== "connection" && !recordedTypes.has(String(event.type))
    );
    expect(sessions.items[0]?.serverEvents).toBe(ordinaryEvents.length);
    expect(JSON.stringify(sessions.items[0])).not.toContain(String(pairingEvent.code));
    expect(JSON.stringify(sessions.items[0])).not.toContain("31.2304");

    const memoryResponse = await fetch(`${baseUrl}/auth/memory`, {
      headers: { Authorization: `Bearer ${account.token}`, Connection: "close" }
    });
    await expect(memoryResponse.json()).resolves.toMatchObject({ memory: { turnCount: 0, factCount: 0 } });
    await closeSocket(companion);
  }, 15_000);

  it("allows device registration only while development mode has no token and no accounts", async () => {
    const port = await reservePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-rdk-open-development-"));
    relay = spawn(process.execPath, ["--import", tsxImport, "server/index.ts"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        // Usage counts, Studio settings and backend keys go under STUDIO_DIR; keep them out of the real home.
        STUDIO_DIR: tempDir,
        PORT: String(port),
        NODE_ENV: "development",
        VOICE_PROVIDER: "mock",
        RELAY_AUTH_TOKEN: "",
        AUTH_REGISTRATION: "on",
        ACCOUNTS_FILE: path.join(tempDir, "accounts.json"),
        COMPANION_BINDINGS_FILE: path.join(tempDir, "companion-bindings.json"),
        USER_MEMORY_FILE: "off",
        TESTING_DATABASE: "off",
        TESTING_HISTORY_DIR: "off"
      },
      stdio: ["ignore", "ignore", "ignore"]
    });
    await waitForServer(baseUrl);

    const openDevice = new WebSocket(`ws://127.0.0.1:${port}/agent`);
    await waitForSocketOpen(openDevice);
    const pairing = waitForEvent(openDevice, (event) => event.type === "companion.pairing");
    openDevice.send(
      JSON.stringify({
        type: "session.start",
        sampleRate: 16_000,
        channels: 1,
        deviceId: "rdk-88888888-8888-4888-8888-888888888888",
        platform: "embedded"
      })
    );
    await expect(pairing).resolves.toMatchObject({ type: "companion.pairing" });
    await closeSocket(openDevice);

    const registration = await fetch(`${baseUrl}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Connection: "close" },
      body: JSON.stringify({ username: "development-account", password: "password123" })
    });
    const account = (await registration.json()) as { token: string };
    const claimedDevice = new WebSocket(`ws://127.0.0.1:${port}/agent?token=${encodeURIComponent(account.token)}`);
    await waitForSocketOpen(claimedDevice);
    const closed = waitForSocketClose(claimedDevice);
    claimedDevice.send(
      JSON.stringify({
        type: "session.start",
        sampleRate: 16_000,
        channels: 1,
        deviceId: "rdk-99999999-9999-4999-8999-999999999999",
        platform: "embedded"
      })
    );
    await expect(closed).resolves.toMatchObject({ code: 1008 });
  }, 15_000);

  it("keeps production readiness closed until access control and registration are hardened", async () => {
    const port = await reservePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-relay-readiness-"));
    const unreadableCompanionPath = path.join(tempDir, "companion-bindings.json");
    fs.mkdirSync(unreadableCompanionPath);
    relay = spawn(process.execPath, ["--import", tsxImport, "server/index.ts"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        // Usage counts, Studio settings and backend keys go under STUDIO_DIR; keep them out of the real home.
        STUDIO_DIR: tempDir,
        PORT: String(port),
        NODE_ENV: "production",
        VOICE_PROVIDER: "mock",
        RELAY_AUTH_TOKEN: "",
        AUTH_REGISTRATION: "on",
        ACCOUNTS_FILE: path.join(tempDir, "accounts.json"),
        COMPANION_BINDINGS_FILE: unreadableCompanionPath,
        USER_MEMORY_FILE: "off",
        TESTING_DATABASE: "off",
        TESTING_HISTORY_DIR: "off"
      },
      stdio: ["ignore", "ignore", "ignore"]
    });
    const relayExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      relay?.once("exit", (code, signal) => resolve({ code, signal }));
    });
    await waitForServer(baseUrl);

    const unprotected = await fetch(`${baseUrl}/ready`, { headers: { Connection: "close" } });
    expect(unprotected.status).toBe(503);
    expect((await unprotected.json()) as { issues: string[] }).toMatchObject({
      issues: expect.arrayContaining([
        "access-control-not-configured",
        expect.stringMatching(/^companion-storage-unavailable: the binding store is unreadable/)
      ])
    });

    // Nobody can claim the first account without a relay token here.
    const registration = await fetch(`${baseUrl}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Connection: "close" },
      body: JSON.stringify({ username: "bootstrap-admin", password: "password123" })
    });
    expect(registration.status).toBe(403);

    relay.kill("SIGTERM");
    await expect(relayExit).resolves.toEqual({ code: 0, signal: null });
    relay = null;

    // Accounts made earlier (with a token since removed), and registration still open: still not ready.
    fs.writeFileSync(
      path.join(tempDir, "accounts.json"),
      JSON.stringify({
        users: [
          {
            id: "5b0c7f1e-2a3d-4c5e-8f90-123456789abc",
            username: "bootstrap-admin",
            displayName: "Admin",
            role: "admin",
            createdAt: 1,
            lastLoginAt: 1,
            salt: "0123456789abcdef0123456789abcdef",
            passwordHash: "ab".repeat(64)
          }
        ],
        sessions: [],
        invites: []
      })
    );
    const restarted = await startRelay(baseUrl, {
      ...process.env,
      STUDIO_DIR: tempDir,
      PORT: String(port),
      NODE_ENV: "production",
      VOICE_PROVIDER: "mock",
      RELAY_AUTH_TOKEN: "",
      AUTH_REGISTRATION: "on",
      ACCOUNTS_FILE: path.join(tempDir, "accounts.json"),
      USER_MEMORY_FILE: "off",
      TESTING_DATABASE: "off",
      TESTING_HISTORY_DIR: "off"
    });
    const openRegistration = await fetch(`${baseUrl}/ready`, { headers: { Connection: "close" } });
    expect(openRegistration.status).toBe(503);
    expect((await openRegistration.json()) as { issues: string[] }).toMatchObject({
      issues: expect.arrayContaining(["open-registration-enabled"])
    });
    restarted.child.kill("SIGTERM");
    await restarted.exited;
  }, 30_000);

  it("reports a usage file and a campaigns file it cannot read on /ready, keeps both, and stays unready after a restart", async () => {
    const port = await reservePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-relay-unreadable-stores-"));
    // What a disk that filled up in the middle of a write can leave behind.
    fs.writeFileSync(path.join(tempDir, "usage.json"), "{ nope");
    fs.writeFileSync(path.join(tempDir, "campaigns.json"), "{ nope");
    const env = {
      ...process.env,
      // Usage counts, Studio settings and backend keys go under STUDIO_DIR; keep them out of the real home.
      STUDIO_DIR: tempDir,
      PORT: String(port),
      NODE_ENV: "production",
      VOICE_PROVIDER: "mock",
      RELAY_AUTH_TOKEN: "integration-operator-token",
      AUTH_REGISTRATION: "on",
      ACCOUNTS_FILE: path.join(tempDir, "accounts.json"),
      CAMPAIGNS_FILE: path.join(tempDir, "campaigns.json"),
      USER_MEMORY_FILE: "off",
      TESTING_DATABASE: "off",
      TESTING_HISTORY_DIR: "off"
    };
    /** Starts the relay on this data directory, and says how its run ends. */
    const start = async () => {
      const child = spawn(process.execPath, ["--import", tsxImport, "server/index.ts"], {
        cwd: process.cwd(),
        env,
        stdio: ["ignore", "ignore", "ignore"]
      });
      relay = child;
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      await waitForServer(baseUrl);
      return { child, exited };
    };
    const ready = async () => {
      const response = await fetch(`${baseUrl}/ready`, { headers: { Connection: "close" } });
      // The relay's own answer; what follows checks its shape.
      const body = (await response.json()) as { issues: string[] };
      return { status: response.status, issues: body.issues };
    };

    const first = await start();
    expect(await ready()).toMatchObject({
      status: 503,
      issues: [
        expect.stringContaining("usage-storage-unavailable: usage.json is not JSON"),
        expect.stringContaining("campaigns-storage-unavailable: CAMPAIGNS_FILE is not a campaigns file")
      ]
    });

    // The usage file is kept under the name it was moved to. The campaigns
    // file is left where it is, until a campaign is created.
    const kept = fs
      .readdirSync(tempDir)
      .filter((name) => /^usage\.json\.corrupt-\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(name));
    expect(kept).toHaveLength(1);
    expect(fs.readFileSync(path.join(tempDir, kept[0]!), "utf8")).toBe("{ nope");
    expect(fs.readFileSync(path.join(tempDir, "campaigns.json"), "utf8")).toBe("{ nope");

    // An orchestrator restarts the relay. The campaigns file was replaced by a
    // good one; the kept usage copy was not dealt with, so the relay is still
    // not ready, and nothing has been written in place of the usage file.
    const good = path.join(tempDir, "campaigns.json");
    fs.writeFileSync(good, JSON.stringify({ version: 1, journalSeq: 0, campaigns: [] }));
    first.child.kill("SIGTERM");
    await expect(first.exited).resolves.toEqual({ code: 0, signal: null });
    expect(fs.existsSync(path.join(tempDir, "usage.json"))).toBe(false);

    await start();
    expect(await ready()).toEqual({
      status: 503,
      issues: [expect.stringContaining(`usage-storage-unavailable: ${kept[0]}: kept beside usage.json`)]
    });
    expect(fs.existsSync(path.join(tempDir, "usage.json"))).toBe(false);
    expect(fs.readFileSync(path.join(tempDir, kept[0]!), "utf8")).toBe("{ nope");
  }, 30_000);

  it("refuses /agent upgrades while per-user limits have no ledger to be enforced from, until the kept copy is gone", async () => {
    const port = await reservePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-relay-usage-quarantine-"));
    // What a disk that filled up in the middle of a write can leave behind.
    const ledger = path.join(tempDir, "usage.json");
    fs.writeFileSync(ledger, "{ nope");
    const env = {
      ...process.env,
      // Usage counts, Studio settings and backend keys go under STUDIO_DIR; keep them out of the real home.
      STUDIO_DIR: tempDir,
      PORT: String(port),
      NODE_ENV: "production",
      VOICE_PROVIDER: "mock",
      RELAY_AUTH_TOKEN: "integration-operator-token",
      AUTH_REGISTRATION: "on",
      ACCOUNTS_FILE: path.join(tempDir, "accounts.json"),
      USER_MEMORY_FILE: "off",
      TESTING_DATABASE: "off",
      TESTING_HISTORY_DIR: "off",
      USAGE_MONTHLY_MINUTES: "500"
    };

    // The allowance would start again from zero, so nobody is let in, and a stop writes nothing.
    const first = await startRelay(baseUrl, env);
    expect(await upgradeStatus(port)).toBe(503);
    first.child.kill("SIGTERM");
    await first.exited;
    expect(fs.existsSync(ledger)).toBe(false);

    // A restart finds the path free but the kept copy beside it: still refused, and still nothing written.
    const kept = fs.readdirSync(tempDir).filter((name) => name.startsWith("usage.json.corrupt-"));
    expect(kept).toHaveLength(1);
    const second = await startRelay(baseUrl, env);
    expect(await upgradeStatus(port)).toBe(503);
    second.child.kill("SIGTERM");
    await second.exited;
    expect(fs.existsSync(ledger)).toBe(false);

    // Once the kept copy is gone, sessions are taken and the ledger is kept again.
    fs.rmSync(path.join(tempDir, kept[0]!));
    const third = await startRelay(baseUrl, env);
    expect(await upgradeStatus(port)).toBe("open");
    third.child.kill("SIGTERM");
    await third.exited;
    expect(fs.existsSync(ledger)).toBe(true);
  }, 30_000);

  it("signs up through invitations on a token-protected relay with registration closed, as production runs", async () => {
    const port = await reservePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-relay-invites-"));
    const run = await startRelay(baseUrl, {
      ...process.env,
      STUDIO_DIR: tempDir,
      PORT: String(port),
      NODE_ENV: "production",
      VOICE_PROVIDER: "mock",
      RELAY_AUTH_TOKEN: "integration-operator-token",
      AUTH_REGISTRATION: "off",
      ACCOUNTS_FILE: path.join(tempDir, "accounts.json"),
      USER_MEMORY_FILE: "off",
      TESTING_DATABASE: "off",
      TESTING_HISTORY_DIR: "off"
    });
    const post = (route: string, body: unknown, token?: string) =>
      fetch(`${baseUrl}${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      });

    // The sign-in page is told registration takes an invitation.
    const health = (await (await fetch(`${baseUrl}/health`)).json()) as { auth: unknown };
    expect(health.auth).toEqual({ enabled: false, registrationOpen: false, inviteRequired: true });

    // No accounts yet: only the operator, with the relay token, can make the first (the admin).
    expect((await post("/auth/register", { username: "stranger", password: "password123" })).status).toBe(403);
    const boot = await post(
      "/auth/register",
      { username: "owner", password: "owner-password" },
      "integration-operator-token"
    );
    expect(boot.status).toBe(200);
    const owner = (await boot.json()) as { token: string; user: { role: string } };
    expect(owner.user.role).toBe("admin");
    // And only the first.
    expect(
      (await post("/auth/register", { username: "again", password: "password123" }, "integration-operator-token"))
        .status
    ).toBe(400);

    // An invitation, made by the admin, whose link lost nothing but gained a full stop in a chat app.
    const created = (await (await post("/auth/admin/invites", {}, owner.token)).json()) as { invite: { code: string } };
    const invited = await post("/auth/register", {
      username: "rider",
      password: "password123",
      inviteCode: `${created.invite.code}.`
    });
    expect(invited.status).toBe(200);
    const rider = (await invited.json()) as { token: string; user: { role: string } };
    expect(rider.user.role).toBe("tester");
    // Saved before it was answered: the file already has the account.
    const saved = JSON.parse(fs.readFileSync(path.join(tempDir, "accounts.json"), "utf8")) as {
      users: { username: string }[];
    };
    expect(saved.users.map((user) => user.username).sort()).toEqual(["owner", "rider"]);
    // Single use.
    expect(
      (await post("/auth/register", { username: "rider2", password: "password123", inviteCode: created.invite.code }))
        .status
    ).toBe(400);
    expect((await post("/auth/login", { username: "rider", password: "password123" })).status).toBe(200);

    // Guessing at the current password with the session token is held back, as logins are.
    const guesses: number[] = [];
    for (let attempt = 0; attempt < 7; attempt += 1) {
      const answer = await post(
        "/auth/password",
        { currentPassword: `guess-${attempt}-xx`, newPassword: "taken-over-1" },
        rider.token
      );
      guesses.push(answer.status);
    }
    expect(guesses.slice(0, 5)).toEqual([400, 400, 400, 400, 400]);
    expect(guesses.at(-1)).toBe(429);
    run.child.kill("SIGTERM");
    await run.exited;
  }, 30_000);

  it("resets a forgotten password through a link an admin or the operator makes", async () => {
    const port = await reservePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-relay-resets-"));
    const env = {
      ...process.env,
      STUDIO_DIR: tempDir,
      PORT: String(port),
      NODE_ENV: "production",
      VOICE_PROVIDER: "mock",
      RELAY_AUTH_TOKEN: "integration-operator-token",
      AUTH_REGISTRATION: "off",
      ACCOUNTS_FILE: path.join(tempDir, "accounts.json"),
      USER_MEMORY_FILE: "off",
      TESTING_DATABASE: "off",
      TESTING_HISTORY_DIR: "off",
      CLOUD_PUBLIC_URL: "https://max.example"
    };
    const run = await startRelay(baseUrl, env);
    const post = (route: string, body: unknown, token?: string) =>
      fetch(`${baseUrl}${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body)
      });
    const me = (token: string) => fetch(`${baseUrl}/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
    const owner = (await (
      await post("/auth/register", { username: "owner", password: "owner-password" }, "integration-operator-token")
    ).json()) as { token: string };
    const invite = (await (await post("/auth/admin/invites", {}, owner.token)).json()) as { invite: { code: string } };
    const rider = (await (
      await post("/auth/register", { username: "rider", password: "password123", inviteCode: invite.invite.code })
    ).json()) as { token: string };

    // Only an admin, or the operator with the relay token, makes reset links.
    expect((await post("/auth/admin/users/reset-link", { username: "owner" })).status).toBe(401);
    expect((await post("/auth/admin/users/reset-link", { username: "owner" }, rider.token)).status).toBe(403);
    expect((await post("/auth/admin/users/reset-link", { username: "nobody" }, owner.token)).status).toBe(400);

    // The admin makes one for the rider, who sets a new password with it and is signed in.
    const made = (await (await post("/auth/admin/users/reset-link", { username: "rider" }, owner.token)).json()) as {
      reset: { code: string; user: { username: string } };
    };
    expect(made.reset.user.username).toBe("rider");
    const reset = await post("/auth/reset", { code: made.reset.code, password: "new-rider-pass" });
    expect(reset.status).toBe(200);
    const signedIn = (await reset.json()) as { token: string };
    expect((await me(signedIn.token)).status).toBe(200);
    // The old session is over, the old password too, and the link is used up.
    expect((await me(rider.token)).status).toBe(401);
    expect((await post("/auth/login", { username: "rider", password: "password123" })).status).toBe(401);
    expect((await post("/auth/login", { username: "rider", password: "new-rider-pass" })).status).toBe(200);
    expect((await post("/auth/reset", { code: made.reset.code, password: "again-rider-pass" })).status).toBe(400);

    // The only admin forgot theirs: the operator's script asks the relay, with the relay token, for a link.
    const script = spawn(process.execPath, ["--import", tsxImport, "scripts/accounts-reset-link.ts", "owner"], {
      cwd: process.cwd(),
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let printed = "";
    script.stdout?.on("data", (chunk) => (printed += String(chunk)));
    script.stderr?.on("data", (chunk) => (printed += String(chunk)));
    const code = await new Promise<number | null>((resolve) => script.once("exit", resolve));
    expect(code, printed).toBe(0);
    const link = /https:\/\/max\.example\/app\?reset=(rst_[0-9a-f]{32})/.exec(printed);
    expect(link, printed).not.toBeNull();
    expect((await post("/auth/reset", { code: link![1], password: "new-owner-pass" })).status).toBe(200);
    expect((await me(owner.token)).status).toBe(401);
    expect((await post("/auth/login", { username: "owner", password: "new-owner-pass" })).status).toBe(200);
    run.child.kill("SIGTERM");
    await run.exited;
  }, 45_000);

  it("in production without a relay token, lets nobody claim the first (admin) account", async () => {
    const port = await reservePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-relay-first-account-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      STUDIO_DIR: tempDir,
      PORT: String(port),
      NODE_ENV: "production",
      VOICE_PROVIDER: "mock",
      AUTH_REGISTRATION: "on",
      ACCOUNTS_FILE: path.join(tempDir, "accounts.json"),
      USER_MEMORY_FILE: "off",
      TESTING_DATABASE: "off",
      TESTING_HISTORY_DIR: "off"
    };
    delete env.RELAY_AUTH_TOKEN;
    const signUp = (token?: string) =>
      fetch(`${baseUrl}/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ username: "first", password: "password123" })
      });
    const open = await startRelay(baseUrl, env);
    const refused = await signUp();
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toContain("RELAY_AUTH_TOKEN");
    expect(fs.existsSync(path.join(tempDir, "accounts.json"))).toBe(false);
    open.child.kill("SIGTERM");
    await open.exited;

    // The operator sets a token, restarts, and makes the account with it.
    const guarded = await startRelay(baseUrl, { ...env, RELAY_AUTH_TOKEN: "integration-operator-token" });
    expect((await signUp()).status).toBe(403);
    const made = await signUp("integration-operator-token");
    expect(made.status).toBe(200);
    expect(((await made.json()) as { user: { role: string } }).user.role).toBe("admin");
    guarded.child.kill("SIGTERM");
    await guarded.exited;
  }, 30_000);

  it("keeps taking /agent upgrades while the usage ledger is quarantined when no per-user limit is set", async () => {
    const port = await reservePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-relay-usage-quarantine-"));
    const ledger = path.join(tempDir, "usage.json");
    fs.writeFileSync(ledger, "{ nope");
    const run = await startRelay(baseUrl, {
      ...process.env,
      STUDIO_DIR: tempDir,
      PORT: String(port),
      NODE_ENV: "production",
      VOICE_PROVIDER: "mock",
      RELAY_AUTH_TOKEN: "integration-operator-token",
      AUTH_REGISTRATION: "on",
      ACCOUNTS_FILE: path.join(tempDir, "accounts.json"),
      USER_MEMORY_FILE: "off",
      TESTING_DATABASE: "off",
      TESTING_HISTORY_DIR: "off",
      USAGE_MONTHLY_MINUTES: ""
    });
    // The meter only reports here, so sessions go on. The relay still says that it is not ready, and still writes nothing.
    expect(await upgradeStatus(port)).toBe("open");
    const ready = await fetch(`${baseUrl}/ready`, { headers: { Connection: "close" } });
    expect(ready.status).toBe(503);
    run.child.kill("SIGTERM");
    await run.exited;
    expect(fs.existsSync(ledger)).toBe(false);
  }, 30_000);

  it("refuses phone calls too while per-user limits have no ledger to be enforced from", async () => {
    const port = await reservePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-relay-usage-quarantine-calls-"));
    fs.writeFileSync(path.join(tempDir, "usage.json"), "{ nope");
    const twilioToken = "integration-twilio-token";
    const run = await startRelay(baseUrl, {
      ...process.env,
      STUDIO_DIR: tempDir,
      PORT: String(port),
      NODE_ENV: "production",
      VOICE_PROVIDER: "mock",
      RELAY_AUTH_TOKEN: "integration-operator-token",
      AUTH_REGISTRATION: "on",
      ACCOUNTS_FILE: path.join(tempDir, "accounts.json"),
      USER_MEMORY_FILE: "off",
      TESTING_DATABASE: "off",
      TESTING_HISTORY_DIR: "off",
      USAGE_MONTHLY_MINUTES: "500",
      TWILIO_AUTH_TOKEN: twilioToken,
      LOG_FORMAT: "json"
    });

    // Twilio asks what to do with a call, signed as Twilio signs, and is told where to stream its audio.
    const callSid = `CA7${"0".repeat(30)}1`;
    const params = { CallSid: callSid, From: "+14155550111", To: "+14155550100", Direction: "inbound" };
    const voice = await fetch(`${baseUrl}/telephony/twilio/voice`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Twilio-Signature": twilioSignature(twilioToken, `${baseUrl}/telephony/twilio/voice`, params)
      },
      body: new URLSearchParams(params).toString()
    });
    expect(voice.status).toBe(200);
    const answer = await voice.text();
    const streamUrl = /<Stream url="([^"]+)"/.exec(answer)?.[1];
    const ticket = /<Parameter name="ticket" value="([^"]+)"\/>/.exec(answer)?.[1];
    expect(streamUrl).toBeTruthy();
    expect(ticket).toBeTruthy();

    // The audio arrives, and with it the request for a conversation. That is where the call is refused.
    const stream = new WebSocket(streamUrl!);
    const closed = new Promise<number>((resolve) => stream.once("close", (code) => resolve(code)));
    await new Promise<void>((resolve, reject) => {
      stream.once("open", resolve);
      stream.once("error", reject);
    });
    stream.send(
      JSON.stringify({
        event: "start",
        streamSid: "MZ1",
        start: { streamSid: "MZ1", callSid, accountSid: "AC1", customParameters: { ticket } }
      })
    );
    expect(await closed).toBe(1000);
    run.child.kill("SIGTERM");
    await run.exited;
    const refusals = run
      .logs()
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as { message?: string; reason?: string })
      .filter((entry) => entry.message === "call refused")
      .map((entry) => entry.reason);
    expect(refusals).toEqual(["usage storage unavailable"]);
  }, 30_000);

  it("keeps a buried review attributed to its original session and run on POST update", async () => {
    const port = await reservePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-relay-review-attribution-"));
    relay = spawn(process.execPath, ["--import", tsxImport, "server/index.ts"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        // Usage counts, Studio settings and backend keys go under STUDIO_DIR; keep them out of the real home.
        STUDIO_DIR: tempDir,
        PORT: String(port),
        NODE_ENV: "production",
        VOICE_PROVIDER: "mock",
        RELAY_AUTH_TOKEN: "integration-operator-token",
        AUTH_REGISTRATION: "on",
        ACCOUNTS_FILE: path.join(tempDir, "accounts.json"),
        USER_MEMORY_FILE: "off",
        TESTING_DATABASE: "off",
        TESTING_HISTORY_DIR: "off"
      },
      stdio: ["ignore", "ignore", "ignore"]
    });
    await waitForServer(baseUrl);

    const registration = await fetch(`${baseUrl}/auth/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer integration-operator-token",
        Connection: "close"
      },
      body: JSON.stringify({ username: "review-admin", password: "password123" })
    });
    expect(registration.status).toBe(200);
    const { token } = (await registration.json()) as { token: string };
    const authenticatedJson = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      Connection: "close"
    };

    async function createRun(build: string): Promise<{ id: string }> {
      const response = await fetch(`${baseUrl}/testing/runs`, {
        method: "POST",
        headers: authenticatedJson,
        body: JSON.stringify({ build })
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { run: { id: string } }).run;
    }

    async function createCompletedSession(runId: string): Promise<string> {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/agent?token=${encodeURIComponent(token)}`);
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      const started = new Promise<void>((resolve, reject) => {
        socket.on("message", (data) => {
          const event = JSON.parse(String(data)) as { type?: string };
          if (event.type === "session.started") resolve();
        });
        socket.once("error", reject);
      });
      socket.send(
        JSON.stringify({
          type: "session.start",
          sampleRate: 16_000,
          channels: 1,
          testingRunId: runId,
          testingTestCaseId: "baseline-live-session",
          deviceLabel: "integration browser",
          platform: "web"
        })
      );
      await started;
      const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      socket.close();
      await closed;

      const sessions = await fetch(`${baseUrl}/testing/sessions?runId=${encodeURIComponent(runId)}`, {
        headers: { Authorization: `Bearer ${token}`, Connection: "close" }
      });
      expect(sessions.status).toBe(200);
      const page = (await sessions.json()) as { items: Array<{ sessionId: string }> };
      expect(page.items).toHaveLength(1);
      return page.items[0]!.sessionId;
    }

    const originalRun = await createRun("review-original-build");
    const unrelatedRun = await createRun("review-unrelated-build");
    const originalSessionId = await createCompletedSession(originalRun.id);
    const unrelatedSessionId = await createCompletedSession(unrelatedRun.id);
    const created = await fetch(`${baseUrl}/testing/reviews`, {
      method: "POST",
      headers: authenticatedJson,
      body: JSON.stringify({ sessionId: originalSessionId, title: "Original critical review", severity: "critical" })
    });
    expect(created.status).toBe(200);
    const originalReview = (await created.json()) as { review: { id: string } };

    for (let index = 0; index < 601; index += 1) {
      const filler = await fetch(`${baseUrl}/testing/reviews`, {
        method: "POST",
        headers: authenticatedJson,
        body: JSON.stringify({
          id: `newer-unrelated-review-${index}`,
          sessionId: unrelatedSessionId,
          runId: unrelatedRun.id,
          title: "Unrelated review"
        })
      });
      expect(filler.status).toBe(200);
    }

    const updated = await fetch(`${baseUrl}/testing/reviews`, {
      method: "POST",
      headers: authenticatedJson,
      body: JSON.stringify({
        id: originalReview.review.id,
        sessionId: unrelatedSessionId,
        runId: unrelatedRun.id,
        title: "Updated critical review",
        status: "triaged"
      })
    });
    expect(updated.status).toBe(200);
    await expect(updated.json()).resolves.toMatchObject({
      review: {
        id: originalReview.review.id,
        sessionId: originalSessionId,
        runId: originalRun.id,
        status: "triaged"
      }
    });

    const approval = await fetch(`${baseUrl}/testing/runs/${encodeURIComponent(originalRun.id)}`, {
      method: "PATCH",
      headers: authenticatedJson,
      body: JSON.stringify({ status: "approved" })
    });
    expect(approval.status).toBe(409);
    await expect(approval.json()).resolves.toMatchObject({ blockers: { unresolvedReviews: 1 } });
  }, 30_000);

  it("limits how many HTTP requests one address may make a minute", async () => {
    const port = await reservePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-relay-rate-limit-"));
    await startRelay(baseUrl, {
      ...process.env,
      STUDIO_DIR: tempDir,
      PORT: String(port),
      VOICE_PROVIDER: "mock",
      USER_MEMORY_FILE: "off",
      TESTING_DATABASE: "off",
      TESTING_HISTORY_DIR: "off",
      RELAY_RATE_LIMIT_PER_MINUTE: "20"
    });
    // Waiting for the relay to start has used some of the minute already.
    const statuses: number[] = [];
    let refused: Response | undefined;
    for (let i = 0; i < 25; i += 1) {
      const response = await fetch(`${baseUrl}/health`, { headers: { Connection: "close" } });
      statuses.push(response.status);
      if (response.status === 429) refused ??= response;
      else await response.arrayBuffer();
    }
    expect(statuses.filter((status) => status === 200).length).toBeLessThanOrEqual(20);
    expect(refused).toBeDefined();
    expect(await refused!.json()).toEqual({ ok: false, error: "Too many requests. Try again in a minute." });
    expect(refused!.headers.get("ratelimit-policy")).toContain("20");
  }, 30_000);
});
