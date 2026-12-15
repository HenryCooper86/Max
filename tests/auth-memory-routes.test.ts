import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// What a user can see of what Max knows about them, and forget, over HTTP: the
// signed-in routes /auth/memory, and the owner's routes /v1/users/:userId/memory.

const require = createRequire(import.meta.url);
const tsxImport = pathToFileURL(require.resolve("tsx")).href;
const OWNER = "profile-routes-owner-token";

let relay: ChildProcess | null = null;
let tempDir = "";

afterEach(async () => {
  await stopRelay();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  tempDir = "";
});

async function stopRelay(): Promise<void> {
  if (relay && relay.exitCode === null && relay.signalCode === null) {
    const exited = new Promise<void>((resolve) => relay?.once("exit", () => resolve()));
    relay.kill("SIGKILL");
    await exited;
  }
  relay = null;
}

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

async function startRelay(extra: Record<string, string> = {}): Promise<string> {
  const port = await reservePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  relay = spawn(process.execPath, ["--import", tsxImport, "server/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      STUDIO_DIR: tempDir,
      PORT: String(port),
      NODE_ENV: "production",
      VOICE_PROVIDER: "mock",
      RELAY_AUTH_TOKEN: OWNER,
      AUTH_REGISTRATION: "on",
      ACCOUNTS_FILE: path.join(tempDir, "accounts.json"),
      COMPANION_BINDINGS_FILE: path.join(tempDir, "companion-bindings.json"),
      USER_MEMORY_FILE: path.join(tempDir, "user-memory.json"),
      TESTING_DATABASE: "off",
      TESTING_HISTORY_DIR: "off",
      ...extra
    },
    stdio: ["ignore", "ignore", "ignore"]
  });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/health`, { headers: { Connection: "close" } });
      if (response.ok) return baseUrl;
    } catch {
      // Still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Relay did not become healthy");
}

type Item = { id: string; kind: string; label?: string; value: string; said: string; at: number; source: string };

type Body = {
  ok: boolean;
  token: string;
  user: { id: string };
  removed: boolean;
  memory: Record<string, unknown> & { items: Item[] };
};

const json = async (response: Response) => (await response.json()) as Body;

async function signIn(baseUrl: string, username: string): Promise<{ token: string; id: string }> {
  const response = await fetch(`${baseUrl}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Connection: "close" },
    body: JSON.stringify({ username, password: "password123" })
  });
  const body = await json(response);
  return { token: body.token, id: body.user.id };
}

/**
 * Two accounts and a memory file with a profile for each, as a relay that has
 * been talking to them would have written it. The relay is started twice: once
 * to make the accounts, whose ids the file needs, and again to read it.
 */
async function relayWithProfiles() {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-profile-routes-"));
  const first = await startRelay();
  for (const username of ["profile-alice", "profile-bob"]) {
    const registration = await fetch(`${first}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${OWNER}`, Connection: "close" },
      body: JSON.stringify({ username, password: "password123" })
    });
    expect(registration.status).toBe(200);
  }
  const alice = await signIn(first, "profile-alice");
  const bob = await signIn(first, "profile-bob");
  await stopRelay();

  const item = (id: string, kind: string, value: string, said: string, at: number, label?: string): Item => ({
    id,
    kind,
    ...(label ? { label } : {}),
    value,
    said,
    at,
    source: "said"
  });
  fs.writeFileSync(
    path.join(tempDir, "user-memory.json"),
    JSON.stringify({
      version: 1,
      users: [
        {
          version: 1,
          userId: alice.id,
          updatedAt: 30,
          turns: [{ at: 30, speaker: "rider", text: "我叫小明" }],
          profile: [
            item("alice-name", "name", "小明", "我叫小明", 10),
            item("alice-home", "place", "浦东", "我家在浦东", 30, "home"),
            item("alice-fact", "fact", "my bike is Nova", "my bike is Nova", 20)
          ]
        },
        {
          version: 1,
          userId: bob.id,
          updatedAt: 5,
          turns: [],
          profile: [item("bob-name", "name", "Bob", "my name is Bob", 5)]
        }
      ]
    })
  );
  const baseUrl = await startRelay();
  const sessions = { alice: await signIn(baseUrl, "profile-alice"), bob: await signIn(baseUrl, "profile-bob") };
  const as = (who: "alice" | "bob") => ({ Authorization: `Bearer ${sessions[who].token}`, Connection: "close" });
  return { baseUrl, as, alice, bob };
}

describe("what Max knows about a signed-in user", () => {
  it("lists the items, newest first, with the user's own words, in the memory summary", async () => {
    const { baseUrl, as } = await relayWithProfiles();
    const response = await fetch(`${baseUrl}/auth/memory`, { headers: as("alice") });
    expect(response.status).toBe(200);
    const body = await json(response);
    expect(body.ok).toBe(true);
    expect(body.memory).toMatchObject({ enabled: true, turnCount: 1, factCount: 1, summarized: false });
    expect(body.memory.items).toEqual([
      { id: "alice-home", kind: "place", label: "home", value: "浦东", said: "我家在浦东", at: 30, source: "said" },
      { id: "alice-fact", kind: "fact", value: "my bike is Nova", said: "my bike is Nova", at: 20, source: "said" },
      { id: "alice-name", kind: "name", value: "小明", said: "我叫小明", at: 10, source: "said" }
    ]);
    const other = await json(await fetch(`${baseUrl}/auth/memory`, { headers: as("bob") }));
    expect(other.memory.items.map((entry) => entry.id)).toEqual(["bob-name"]);
  }, 60_000);

  it("is for signed-in users only", async () => {
    const { baseUrl } = await relayWithProfiles();
    for (const [method, url] of [
      ["GET", "/auth/memory"],
      ["DELETE", "/auth/memory"],
      ["DELETE", "/auth/memory/items/alice-name"]
    ] as const) {
      const none = await fetch(`${baseUrl}${url}`, { method, headers: { Connection: "close" } });
      expect(none.status, `${method} ${url}`).toBe(401);
      const wrong = await fetch(`${baseUrl}${url}`, {
        method,
        headers: { Authorization: "Bearer not-a-session", Connection: "close" }
      });
      expect(wrong.status, `${method} ${url}`).toBe(401);
    }
  }, 60_000);

  it("forgets one item and keeps the others", async () => {
    const { baseUrl, as } = await relayWithProfiles();
    const removed = await fetch(`${baseUrl}/auth/memory/items/alice-home`, { method: "DELETE", headers: as("alice") });
    expect(removed.status).toBe(200);
    expect(await json(removed)).toEqual({ ok: true, removed: true });
    const after = await json(await fetch(`${baseUrl}/auth/memory`, { headers: as("alice") }));
    expect(after.memory.items.map((entry) => entry.id)).toEqual(["alice-fact", "alice-name"]);
    expect(after.memory.turnCount).toBe(1);
    // Again: there is nothing to remove, and nothing is broken by asking.
    const again = await fetch(`${baseUrl}/auth/memory/items/alice-home`, { method: "DELETE", headers: as("alice") });
    expect(again.status).toBe(200);
    expect(await json(again)).toEqual({ ok: true, removed: false });
  }, 60_000);

  it("does not let one user forget another's item", async () => {
    const { baseUrl, as } = await relayWithProfiles();
    const attempt = await fetch(`${baseUrl}/auth/memory/items/bob-name`, { method: "DELETE", headers: as("alice") });
    expect(await json(attempt)).toEqual({ ok: true, removed: false });
    const bob = await json(await fetch(`${baseUrl}/auth/memory`, { headers: as("bob") }));
    expect((bob.memory.items as Item[]).map((entry) => entry.id)).toEqual(["bob-name"]);
  }, 60_000);

  it("forgets everything, items included, with the existing route", async () => {
    const { baseUrl, as } = await relayWithProfiles();
    const cleared = await fetch(`${baseUrl}/auth/memory`, { method: "DELETE", headers: as("alice") });
    expect(await json(cleared)).toEqual({ ok: true, removed: true });
    const after = await json(await fetch(`${baseUrl}/auth/memory`, { headers: as("alice") }));
    expect(after.memory).toMatchObject({ turnCount: 0, factCount: 0, items: [] });
    const bob = await json(await fetch(`${baseUrl}/auth/memory`, { headers: as("bob") }));
    expect(bob.memory.items).toHaveLength(1);
  }, 60_000);

  it("writes a removal to the file", async () => {
    const { baseUrl, as, alice } = await relayWithProfiles();
    await fetch(`${baseUrl}/auth/memory/items/alice-name`, { method: "DELETE", headers: as("alice") });
    const file = path.join(tempDir, "user-memory.json");
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 5_000;
      const check = () => {
        const stored = JSON.parse(fs.readFileSync(file, "utf8")) as {
          users: Array<{ userId: string; profile?: Array<{ id: string }> }>;
        };
        const mine = stored.users.find((user) => user.userId === alice.id);
        if (mine?.profile?.every((entry) => entry.id !== "alice-name")) resolve();
        else if (Date.now() > deadline) reject(new Error("the removal was not written"));
        else setTimeout(check, 50);
      };
      check();
    });
  }, 60_000);
});

describe("what Max knows about a user your backend names", () => {
  it("is for the owner's token only", async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-profile-routes-owner-"));
    const baseUrl = await startRelay();
    for (const [method, url] of [
      ["GET", "/v1/users/user-42/memory"],
      ["DELETE", "/v1/users/user-42/memory/items/anything"]
    ] as const) {
      const none = await fetch(`${baseUrl}${url}`, { method, headers: { Connection: "close" } });
      expect(none.status, `${method} ${url}`).toBe(401);
      const wrong = await fetch(`${baseUrl}${url}`, {
        method,
        headers: { Authorization: "Bearer wrong", Connection: "close" }
      });
      expect(wrong.status, `${method} ${url}`).toBe(401);
    }
  }, 60_000);

  it("lists a user's items and forgets one, with the owner's token", async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-profile-routes-owner-"));
    // The key a user your backend names is stored under: see externalUserMemoryKey.
    const { externalUserMemoryKey } = await import("../server/user-memory");
    const key = externalUserMemoryKey("user-42");
    fs.writeFileSync(
      path.join(tempDir, "user-memory.json"),
      JSON.stringify({
        version: 1,
        users: [
          {
            version: 1,
            userId: key,
            updatedAt: 9,
            turns: [],
            profile: [
              { id: "u-name", kind: "name", value: "Dana", said: "call me Dana", at: 4, source: "said" },
              { id: "u-work", kind: "place", label: "work", value: "5 Oak Ave", said: "x", at: 9, source: "learned" }
            ]
          }
        ]
      })
    );
    const baseUrl = await startRelay();
    const owner = { Authorization: `Bearer ${OWNER}`, Connection: "close" };

    const listed = await json(await fetch(`${baseUrl}/v1/users/user-42/memory`, { headers: owner }));
    expect(listed.memory).toMatchObject({ enabled: true, turnCount: 0, factCount: 0 });
    expect(listed.memory.items.map((entry) => [entry.id, entry.source])).toEqual([
      ["u-work", "learned"],
      ["u-name", "said"]
    ]);

    const removed = await fetch(`${baseUrl}/v1/users/user-42/memory/items/u-work`, {
      method: "DELETE",
      headers: owner
    });
    expect(await json(removed)).toEqual({ ok: true, removed: true });
    const after = await json(await fetch(`${baseUrl}/v1/users/user-42/memory`, { headers: owner }));
    expect(after.memory.items.map((entry) => entry.id)).toEqual(["u-name"]);

    // Another of your users has nothing, and nothing of theirs can be reached by an id.
    const stranger = await json(await fetch(`${baseUrl}/v1/users/user-43/memory`, { headers: owner }));
    expect(stranger.memory.items).toEqual([]);
    const miss = await fetch(`${baseUrl}/v1/users/user-43/memory/items/u-name`, { method: "DELETE", headers: owner });
    expect(await json(miss)).toEqual({ ok: true, removed: false });
    const still = await json(await fetch(`${baseUrl}/v1/users/user-42/memory`, { headers: owner }));
    expect(still.memory.items).toHaveLength(1);
  }, 60_000);
});
