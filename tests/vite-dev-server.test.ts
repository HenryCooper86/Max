// @vitest-environment node
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createRelay } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * `npm run dev` serves the web app from Vite's dev server, which proxies the relay's routes. Releases 0.2.0 and
 * 0.2.1 shipped with the landing page, the helmet HUD or the console crashing on load: a proxy key reached wider
 * than the relay's own route and swallowed a module Vite had to serve itself, so the browser got the relay's
 * index.html where it expected JavaScript. This starts the dev server on the repository's vite.config.ts with the
 * relay replaced by a stub, then asks for the requests that were swallowed.
 */
const STUB_LOGO = '<svg xmlns="http://www.w3.org/2000/svg" id="stub-logo"/>';
const STUB_SDK = "/* stub: the built SDK */";
const relay = createRelay((request, response) => {
  // Like the real relay: its own routes answer, anything else falls back to index.html.
  if (request.url?.startsWith("/brand/logo")) {
    response.writeHead(200, { "content-type": "image/svg+xml" }).end(STUB_LOGO);
  } else if (request.url?.startsWith("/sdk/")) {
    response.writeHead(200, { "content-type": "text/javascript" }).end(STUB_SDK);
  } else {
    response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Max relay</title>");
  }
});

let vite: ViteDevServer | undefined;
let origin = "";
let cacheDir = "";

beforeAll(async () => {
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  const target = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
  cacheDir = mkdtempSync(path.join(os.tmpdir(), "max-vite-dev-server-"));
  vite = await createServer({
    root,
    configFile: path.join(root, "vite.config.ts"),
    logLevel: "silent",
    // A cache of its own: a test run must not re-optimize the dependencies of a dev server that is open.
    cacheDir,
    // None of the files under test imports a package, and a cold optimizer is what makes a dev server's first
    // requests fail with 504.
    optimizeDeps: { noDiscovery: true, include: [] },
    server: {
      host: "127.0.0.1",
      port: 0,
      // Only the targets change. The keys and the /sdk bypass come from the config file, as in npm run dev.
      proxy: { "/brand/logo": { target }, "/sdk": { target } },
      watch: { ignored: ["**/*"] }
    }
  });
  await vite.listen();
  const address = vite.httpServer?.address();
  if (!address || typeof address === "string") throw new Error("Vite's dev server did not bind a port");
  origin = `http://127.0.0.1:${address.port}`;
}, 30_000);

afterAll(async () => {
  await vite?.close();
  relay.closeAllConnections();
  relay.close();
  await once(relay, "close");
  rmSync(cacheDir, { recursive: true, force: true });
});

interface Reply {
  status: number;
  type: string;
  body: string;
}

async function get(pathname: string): Promise<Reply> {
  const response = await fetch(origin + pathname);
  return { status: response.status, type: response.headers.get("content-type") ?? "", body: await response.text() };
}

it("serves the brand files the sources import as modules, not through the proxy", async () => {
  const module = await get("/brand/hummingbird.svg?import&url");
  expect(module.status).toBe(200);
  expect(module.type).toMatch(/javascript/);
  expect(module.body).toMatch(/^export default "/);

  const asset = await get("/brand/hummingbird.svg");
  expect(asset.status).toBe(200);
  expect(asset.type).toMatch(/image\/svg/);
  expect(asset.body).toContain("<svg");
});

it("serves the SDK's sources and proxies the built SDK", async () => {
  const source = await get("/sdk/src/index.ts");
  expect(source.status).toBe(200);
  expect(source.type).toMatch(/javascript/);
  expect(source.body).toMatch(/export \{ VoiceAgent\b/);

  const built = await get("/sdk/voice-agent.iife.js");
  expect([built.status, built.body]).toEqual([200, STUB_SDK]);
});

it("proxies the logo route", async () => {
  const logo = await get("/brand/logo?v=1");
  expect([logo.status, logo.type, logo.body]).toEqual([200, "image/svg+xml", STUB_LOGO]);
});
