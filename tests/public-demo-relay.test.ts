import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";

// A real relay process with PUBLIC_DEMO=on, and the scripts that would like more of it than it gives.

const require = createRequire(import.meta.url);
// tsx is loaded in-process: see tests/server-integration.test.ts for why.
const tsxImport = pathToFileURL(require.resolve("tsx")).href;
const USAGE_TOKEN = "public-demo-usage-token-for-tests";

let relay: ChildProcess | null = null;
let tempDir = "";
let logs = "";
const sockets: WebSocket[] = [];

async function stopRelay(): Promise<void> {
  if (relay && relay.exitCode === null && relay.signalCode === null) {
    const exited = new Promise<void>((resolve) => relay?.once("exit", () => resolve()));
    relay.kill("SIGKILL");
    await exited;
  }
  relay = null;
}

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  await stopRelay();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  tempDir = "";
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${logs}`);
    await sleep(20);
  }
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
  tempDir ||= fs.mkdtempSync(path.join(os.tmpdir(), "max-relay-demo-"));
  logs = "";
  relay = spawn(process.execPath, ["--import", tsxImport, "server/index.ts"], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? "",
      HOME: tempDir,
      DOTENV_CONFIG_PATH: path.join(tempDir, "no.env"),
      STUDIO_DIR: tempDir,
      PORT: String(port),
      VOICE_PROVIDER: "mock",
      ACCOUNTS_FILE: path.join(tempDir, "accounts.json"),
      USER_MEMORY_FILE: "off",
      TESTING_DATABASE: "off",
      TESTING_HISTORY_DIR: "off",
      USAGE_ADMIN_TOKEN: USAGE_TOKEN,
      // Every visitor here has an address of their own, as behind a proxy.
      RELAY_TRUST_PROXY: "on",
      ...extra
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  relay.stdout?.on("data", (chunk) => (logs += String(chunk)));
  relay.stderr?.on("data", (chunk) => (logs += String(chunk)));
  for (let attempt = 0; attempt < 400; attempt += 1) {
    try {
      if ((await fetch(`${baseUrl}/health`, { headers: { Connection: "close" } })).ok) return baseUrl;
    } catch {
      // The child is still starting.
    }
    await sleep(25);
  }
  throw new Error(`Relay did not become healthy\n${logs}`);
}

type Minted = { token?: string; reason?: string; seconds?: number };

async function mint(baseUrl: string, address: string, headers: Record<string, string> = {}) {
  const response = await fetch(`${baseUrl}/v1/demo-session`, {
    method: "POST",
    headers: { Origin: baseUrl, "X-Forwarded-For": address, Connection: "close", ...headers }
  });
  return { status: response.status, headers: response.headers, body: (await response.json()) as Minted };
}

type Line = {
  socket: WebSocket;
  events: Record<string, unknown>[];
  send(event: unknown): void;
  /** Set when the connection is over: an HTTP status that refused it, or the close. */
  over?: { status?: number; code?: number; reason?: string };
};

async function connect(baseUrl: string, token: string, address: string, origin = baseUrl): Promise<Line> {
  const socket = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/agent?token=${token}`, {
    headers: { Origin: origin, "X-Forwarded-For": address }
  });
  sockets.push(socket);
  const line: Line = { socket, events: [], send: (event) => socket.send(JSON.stringify(event)) };
  socket.on("message", (data, isBinary) => {
    if (!isBinary) line.events.push(JSON.parse(String(data)) as Record<string, unknown>);
  });
  socket.on("close", (code, reason) => (line.over ??= { code, reason: String(reason) }));
  socket.on("error", () => undefined);
  await new Promise<void>((resolve) => {
    socket.once("open", () => resolve());
    socket.once("unexpected-response", (_request, response) => {
      line.over = { status: response.statusCode };
      socket.terminate();
      resolve();
    });
  });
  return line;
}

const START = { type: "session.start", sampleRate: 16000, channels: 1 };

async function talk(baseUrl: string, address: string): Promise<Line> {
  const { status, body } = await mint(baseUrl, address);
  expect(status).toBe(201);
  const line = await connect(baseUrl, body.token!, address);
  line.send(START);
  await until(() => Boolean(line.over) || line.events.some((event) => event.type === "session.started"), "a session");
  return line;
}

const health = async (baseUrl: string) =>
  (await (await fetch(`${baseUrl}/health`, { headers: { Connection: "close" } })).json()) as Record<string, unknown>;

describe("the public demo on a running relay", () => {
  it("is not there unless it is turned on", async () => {
    const baseUrl = await startRelay();
    expect(await mint(baseUrl, "203.0.113.1")).toMatchObject({ status: 404, body: { reason: "off" } });
    expect(await health(baseUrl)).not.toHaveProperty("demo");
    // A made-up demo token does not pass for "no token" on a relay that asks for none.
    expect((await connect(baseUrl, "vst_demo_made-up", "203.0.113.1")).over).toEqual({ status: 401 });
  }, 40_000);

  it("is not offered while the voice backend lacks its credentials", async () => {
    const baseUrl = await startRelay({ PUBLIC_DEMO: "on", VOICE_PROVIDER: "openai" });
    expect(await health(baseUrl)).toMatchObject({ credentials: "missing" });
    expect(await health(baseUrl)).not.toHaveProperty("demo");
  }, 40_000);

  it("gives the relay's own page one conversation for each token, over the WebSocket", async () => {
    const baseUrl = await startRelay({ PUBLIC_DEMO: "on", WEBRTC: "on", CONVERSATION_RECORDING: "on" });
    expect((await health(baseUrl)).demo).toEqual({ seconds: 60 });

    for (const headers of [{ Origin: "https://evil.example" }, { "Sec-Fetch-Site": "cross-site" }] as Record<
      string,
      string
    >[]) {
      expect(await mint(baseUrl, "203.0.113.1", headers)).toMatchObject({ status: 403, body: { reason: "origin" } });
    }
    const minted = await mint(baseUrl, "203.0.113.1");
    expect(minted.status).toBe(201);
    expect(minted.headers.get("access-control-allow-origin")).toBeNull();
    expect(minted.body).toMatchObject({ token: expect.stringMatching(/^vst_demo_/), seconds: 60 });
    const token = minted.body.token!;

    // From another page it opens nothing, and it reports no crash from anywhere.
    expect((await connect(baseUrl, token, "203.0.113.1", "https://evil.example")).over).toEqual({ status: 403 });
    for (const route of ["crash/alert", "crash/cancel"]) {
      const crash = await fetch(`${baseUrl}/${route}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Origin: baseUrl,
          "Content-Type": "application/json",
          "X-Forwarded-For": "203.0.113.1"
        },
        body: JSON.stringify({ incidentId: "demo-crash-1", contactOptIn: true, contactNumber: "123" })
      });
      expect(crash.status).toBe(403);
    }

    const line = await connect(baseUrl, token, "203.0.113.1");
    line.send({ ...START, voiceProvider: "openai", resume: `rsm_${"A".repeat(32)}` });
    await until(() => line.events.some((event) => event.type === "session.started"), "session.started");
    const started = line.events.find((event) => event.type === "session.started")!;
    expect(started.provider).toBe("mock");
    expect(started).not.toHaveProperty("resume");

    const offer = async (bearer: string, sdp: string) =>
      fetch(`${baseUrl}/agent/webrtc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bearer}`,
          Origin: baseUrl,
          "X-Forwarded-For": "203.0.113.2",
          Connection: "close"
        },
        body: JSON.stringify({ sdp })
      });
    expect((await connect(baseUrl, token, "203.0.113.1")).over).toEqual({ status: 401 });
    // Not over WebRTC, and the token is still good for the WebSocket.
    const second = (await mint(baseUrl, "203.0.113.2")).body.token!;
    expect((await offer(second, "v=0")).status).toBe(403);
    const other = await connect(baseUrl, second, "203.0.113.2");
    other.send(START);
    await until(() => other.events.some((event) => event.type === "session.started"), "the second conversation");
    expect(logs.match(/demo conversation opened/g)).toHaveLength(2);

    // Nothing here named a visitor or kept what was said, in the log or in the relay's files, though this relay
    // records every other conversation.
    line.send({ type: "audio.start" });
    const said = () => line.events.filter((event) => event.type === "transcript").map((event) => String(event.text));
    await until(() => said().length > 1, "something said");
    line.socket.close();
    other.socket.close();
    await until(() => logs.match(/demo conversation closed/g)?.length === 2, "both ends");
    const kept = (text: string) => ["203.0.113.", ...said()].filter((secret) => text.includes(secret));
    expect(kept(logs)).toEqual([]);
    for (const name of fs.readdirSync(tempDir, { recursive: true }) as string[]) {
      const file = path.join(tempDir, name);
      if (fs.statSync(file).isFile()) expect(kept(fs.readFileSync(file, "utf8")), name).toEqual([]);
      expect(name).not.toContain("recording");
    }
  }, 60_000);

  it("ends a conversation after its time, and counts it under one name for the owner", async () => {
    const baseUrl = await startRelay({ PUBLIC_DEMO: "on", PUBLIC_DEMO_SECONDS: "5" });
    const line = await talk(baseUrl, "203.0.113.1");
    const from = Date.now();
    // A client that keeps talking, and asks for what a demo does not do.
    const talking = setInterval(() => line.socket.send(Buffer.alloc(640)), 100);
    line.send({ type: "audio.start" });
    line.send({ type: "text.input", text: "write me an essay" });
    await until(() => Boolean(line.over), "the end");
    clearInterval(talking);
    expect(Date.now() - from).toBeGreaterThan(4000);
    expect(Date.now() - from).toBeLessThan(8000);
    expect(line.events.at(-1)).toEqual({ type: "session.ended", reason: "max_duration" });
    expect(line.over).toEqual({ code: 1000, reason: "demo-over" });
    expect(await mint(baseUrl, "203.0.113.1")).toMatchObject({ status: 403, body: { reason: "visitor-used" } });

    const report = await fetch(`${baseUrl}/v1/usage`, {
      headers: { Authorization: `Bearer ${USAGE_TOKEN}`, Connection: "close" }
    });
    expect(((await report.json()) as { users: unknown[] }).users).toEqual([
      expect.objectContaining({ userId: "public-demo", sessions: 1 })
    ]);
  }, 40_000);

  it("holds its limits against a script with many addresses, also over a restart", async () => {
    const settings = {
      PUBLIC_DEMO: "on",
      PUBLIC_DEMO_SECONDS: "20",
      PUBLIC_DEMO_DAILY_MINUTES: "1",
      PUBLIC_DEMO_CONCURRENT: "2"
    };
    const baseUrl = await startRelay(settings);
    // One address: ten tries a minute, however fast they come.
    const tries = await Promise.all(Array.from({ length: 60 }, () => mint(baseUrl, "203.0.113.200")));
    expect(tries.filter(({ status }) => status === 201)).toHaveLength(10);
    expect(tries.filter(({ body }) => body.reason === "too-many")).toHaveLength(50);
    // One subscriber with a /64 full of addresses is one address.
    const sixes = await Promise.all(
      Array.from({ length: 60 }, (_, index) => mint(baseUrl, `2001:db8:1:2::${(index + 1).toString(16)}`))
    );
    expect(sixes.filter(({ status }) => status === 201)).toHaveLength(10);

    // Forty visitors with a token each, made while every line was free, all connecting at once.
    const tokens = await Promise.all(
      Array.from({ length: 40 }, async (_, index) => ({
        address: `198.51.100.${index}`,
        token: (await mint(baseUrl, `198.51.100.${index}`)).body.token!
      }))
    );
    const lines = await Promise.all(tokens.map(({ token, address }) => connect(baseUrl, token, address)));
    await until(() => lines.filter((line) => line.over).length >= 38, "the refusals");
    const open = lines.filter((line) => !line.over);
    expect(open).toHaveLength(2);
    for (const line of lines.filter((one) => one.over)) expect(line.over).toEqual({ code: 1008, reason: "busy" });
    expect(await mint(baseUrl, "192.0.2.1")).toMatchObject({ status: 429, body: { reason: "busy" } });

    // The relay dies with both lines open: 40 of the day's 60 seconds are gone, and the next start knows.
    await stopRelay();
    const again = await startRelay(settings);
    expect(JSON.parse(fs.readFileSync(path.join(tempDir, "public-demo.json"), "utf8"))).toMatchObject({ seconds: 40 });
    await talk(again, "192.0.2.1");
    expect(await mint(again, "192.0.2.2")).toMatchObject({ status: 429, body: { reason: "busy" } });
    await stopRelay();
    const third = await startRelay(settings);
    expect(await mint(third, "192.0.2.3")).toMatchObject({ status: 403, body: { reason: "day-used" } });

    // A total that cannot be read is not zero.
    await stopRelay();
    fs.writeFileSync(path.join(tempDir, "public-demo.json"), "{");
    const broken = await startRelay(settings);
    expect(await health(broken)).not.toHaveProperty("demo");
    expect(await mint(broken, "192.0.2.4")).toMatchObject({ status: 503, body: { reason: "unavailable" } });
  }, 90_000);

  it("says at startup what it reads, and that a proxy would make every visitor one", async () => {
    await startRelay({ PUBLIC_DEMO: "on", PUBLIC_DEMO_SECONDS: "a minute", RELAY_TRUST_PROXY: "off" });
    expect(logs).toContain("PUBLIC_DEMO_SECONDS=a minute is not a whole number");
    expect(logs).toContain("public demo on");
    expect(logs).toContain("set RELAY_TRUST_PROXY=on");
  }, 40_000);
});
