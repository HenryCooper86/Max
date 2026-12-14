import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

/**
 * Browser tests of the web SDK as a page embeds it: the README's quick start
 * (the relay on the keyless demo backend, the example shop serving the widget
 * from the relay with one script tag) in Chromium, Firefox and WebKit.
 * Also the web app and the SDK over WebRTC, spoken turns included.
 * Needs `npm run build` first: the relay serves dist/ and dist/sdk.
 */
const RELAY_PORT = 8799;
// The example's webhook tool points at port 3000 (examples/web-embed/assistant.config.json).
const SHOP_PORT = 3000;
// webrtc.spec.ts: a relay with WebRTC on, whose voice backend is a stand-in that takes spoken turns.
const WEBRTC_RELAY_PORT = 8798;
export const WEBRTC_RELAY = `http://localhost:${WEBRTC_RELAY_PORT}`;
const FAKE_BACKEND_PORT = 8797;
const secrets = { RELAY_AUTH_TOKEN: "browser-test-relay-secret", TOOL_WEBHOOK_SECRET: "browser-test-webhook-secret" };
// Made once per run: the workers that load this file again inherit it through the environment.
process.env.MAX_BROWSER_TEST_HOME ??= fs.mkdtempSync(path.join(os.tmpdir(), "max-browser-tests-"));
const relayHome = process.env.MAX_BROWSER_TEST_HOME;

export default defineConfig({
  testDir: "browser-tests",
  globalSetup: "./browser-tests/global-setup.ts",
  timeout: 30_000,
  forbidOnly: Boolean(process.env.CI),
  // Spoken turns run in real time, sound and all: on a busy machine a browser misses some of one.
  workers: process.env.CI ? 1 : 3,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL: `http://localhost:${SHOP_PORT}`, trace: "retain-on-failure" },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: { args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] }
      }
    },
    {
      name: "firefox",
      use: {
        ...devices["Desktop Firefox"],
        launchOptions: {
          firefoxUserPrefs: {
            "media.navigator.streams.fake": true,
            "media.navigator.permission.disabled": true,
            // Its fake microphone does not count as one, and a page without a microphone may only use the default
            // route, which on a machine with a VPN does not lead to a relay on the same machine.
            "media.peerconnection.ice.obfuscate_host_addresses": false
          }
        }
      }
    },
    // Playwright's WebKit builds capture from a mock device once the permission is granted.
    { name: "webkit", use: { ...devices["Desktop Safari"], permissions: ["microphone"] } }
  ],
  webServer: [
    {
      command: "npx tsx server/index.ts",
      url: `http://localhost:${RELAY_PORT}/health`,
      reuseExistingServer: false,
      env: {
        ...secrets,
        PORT: String(RELAY_PORT),
        VOICE_PROVIDER: "mock",
        ASSISTANT_CONFIG: "examples/web-embed/assistant.config.json",
        // Keep everything the relay writes (Studio, accounts, QA sessions and release-gate history, usage) out
        // of the developer's home: these mock sessions must not count in real testing metrics.
        HOME: relayHome,
        STUDIO_DIR: relayHome,
        TESTING_DATABASE: "off",
        TESTING_HISTORY_DIR: "off"
      }
    },
    {
      command: "node examples/web-embed/server.mjs",
      url: `http://localhost:${SHOP_PORT}/`,
      reuseExistingServer: false,
      env: { ...secrets, PORT: String(SHOP_PORT), RELAY_URL: `http://localhost:${RELAY_PORT}` }
    },
    {
      command: `node scripts/webrtc-test/fake-realtime-server.mjs ${FAKE_BACKEND_PORT} turns`,
      port: FAKE_BACKEND_PORT,
      reuseExistingServer: false
    },
    {
      command: "npx tsx server/index.ts",
      url: `http://localhost:${WEBRTC_RELAY_PORT}/health`,
      reuseExistingServer: false,
      env: {
        PORT: String(WEBRTC_RELAY_PORT),
        RELAY_AUTH_TOKEN: "",
        VOICE_PROVIDER: "local-realtime",
        LOCAL_REALTIME_URL: `ws://127.0.0.1:${FAKE_BACKEND_PORT}/v1/realtime`,
        WEBRTC: "on",
        WEBRTC_PUBLIC_IP: "127.0.0.1",
        HOME: relayHome,
        STUDIO_DIR: path.join(relayHome, "webrtc"),
        USER_MEMORY_FILE: "off",
        TESTING_DATABASE: "off",
        TESTING_HISTORY_DIR: "off"
      }
    }
  ]
});
