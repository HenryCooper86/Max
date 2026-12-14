import { expect, test, type Page } from "@playwright/test";
import { WEBRTC_RELAY as RELAY } from "../playwright.config";

/**
 * Voice over WebRTC in real browsers, spoken turns included: the web app with the connection chosen in its
 * settings, and the SDK. The microphone is a tone the test turns on and off, so the test decides when the user
 * speaks; it goes through the browser's own Opus encoder and UDP to the relay. The relay's voice backend is a
 * stand-in that answers each spoken turn with five seconds of a tone (scripts/webrtc-test/fake-realtime-server.mjs).
 */

declare global {
  interface Window {
    micSpeaks(on: boolean): void;
    /** Seconds of sound the microphone has made. */
    micTime(): number;
  }
}

/**
 * Replaces the microphone with a tone, next to silent until `micSpeaks(true)`. Not quite silent: Firefox gives a page
 * no samples at all for exact silence, which no real microphone delivers.
 */
async function useToneMicrophone(page: Page): Promise<void> {
  await page.addInitScript(() => {
    let gain: GainNode | undefined;
    window.micSpeaks = (on) => {
      if (gain) gain.gain.value = on ? 0.4 : 0.0005;
    };
    window.micTime = () => gain?.context.currentTime ?? 0;
    const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      // A page may start sound without a click while it is recording, so the browser's fake microphone stays open.
      await open(constraints);
      const context = new AudioContext();
      await context.resume();
      const tone = context.createOscillator();
      tone.frequency.value = 330;
      gain = context.createGain();
      gain.gain.value = 0.0005;
      const output = context.createMediaStreamDestination();
      tone.connect(gain).connect(output);
      tone.start();
      return output.stream;
    };
  });
}

/** The web app needs an account, and a relay with accounts takes a session only from one (global-setup.ts). */
async function signIn(page: Page): Promise<string> {
  const token = process.env.MAX_BROWSER_TEST_TOKEN!;
  await page.addInitScript((value) => {
    localStorage.setItem("max.authToken", value);
    localStorage.setItem("max.ui.language.v1", "en-US");
  }, token);
  return token;
}

/**
 * Says one turn: 0.7 s of sound, then quiet. By the microphone's own clock, which on Linux starts up to two seconds
 * after the page has opened it and falls behind on a busy machine.
 */
async function speak(page: Page): Promise<void> {
  const from = await (await page.waitForFunction(() => window.micTime() > 0.1 && window.micTime())).jsonValue();
  await page.evaluate(() => window.micSpeaks(true));
  await page.waitForFunction((time) => window.micTime() > time + 0.7, from || 0);
  await page.evaluate(() => window.micSpeaks(false));
}

/**
 * WebKit's Linux build often sends 10 ms of noise over and over along with a sound the page makes itself, so that no
 * turn ever ends. With a Mac's WebKit these tests pass.
 */
const noSpeech = (browser: string) => browser === "webkit" && process.platform === "linux";
const NO_SPEECH = "WebKit on Linux adds a constant noise to sound made by the page";

type SdkAgent = {
  start(): Promise<void>;
  stop(): void;
  interrupt(): void;
  transport: string | undefined;
  status: string;
  on(event: "message", listener: (line: { role: string; text: string }) => void): void;
  on(event: "level", listener: (level: { output: number }) => void): void;
};
type SdkWindow = Window & {
  VoiceAgentKit?: { VoiceAgent: new (options: object) => SdkAgent };
  agent?: SdkAgent;
  heard?: string[];
  loudest?: number;
};

test("the SDK holds a spoken conversation over WebRTC, and interrupt() silences the agent", async ({
  page,
  browserName
}) => {
  test.skip(noSpeech(browserName), NO_SPEECH);
  const sent = countAgentAudio(page);
  await useToneMicrophone(page);
  const token = await signIn(page);
  await page.goto(`${RELAY}/pricing`);
  await page.addScriptTag({ url: `${RELAY}/sdk/voice-agent.iife.js` });
  // start() from a click, as a page must for the sound to be allowed.
  await page.evaluate(
    ([url, token]) => {
      const here = window as unknown as SdkWindow;
      const button = document.createElement("button");
      button.id = "talk";
      button.textContent = "Talk";
      button.style.cssText = "position:fixed;inset:0 auto auto 0;z-index:99999";
      button.onclick = () => {
        const agent = new here.VoiceAgentKit!.VoiceAgent({ url, token, transport: "webrtc" });
        here.heard = [];
        agent.on("message", (line) => {
          if (line.role === "user") here.heard!.push(line.text ?? "");
        });
        here.loudest = 0;
        agent.on("level", ({ output }) => (here.loudest = Math.max(here.loudest!, output)));
        here.agent = agent;
        void agent.start();
      };
      document.body.append(button);
    },
    [RELAY, token]
  );
  await page.locator("#talk").click();
  const read = <T>(pick: string) => page.evaluate((field) => (0, eval)(field) as T, pick);
  await expect.poll(() => read<string>("window.agent?.transport"), { timeout: 15_000 }).toBe("webrtc");
  await expect.poll(() => read<string>("window.agent.status"), { timeout: 15_000 }).toBe("listening");

  await speak(page);
  await expect.poll(() => read<string[]>("window.heard"), { timeout: 10_000 }).toContain("spoken turn 1");
  await expect.poll(() => read<string>("window.agent.status"), { timeout: 10_000 }).toBe("speaking");
  await expect.poll(() => read<number>("window.loudest")).toBeGreaterThan(0);

  // Five seconds of answer are under way: interrupt() ends it well before that.
  const before = Date.now();
  await read("window.agent.interrupt()");
  await expect.poll(() => read<string>("window.agent.status"), { timeout: 2_500 }).toBe("listening");
  expect(Date.now() - before).toBeLessThan(2_500);

  await speak(page);
  await expect.poll(() => read<string[]>("window.heard"), { timeout: 10_000 }).toContain("spoken turn 2");
  await expect.poll(() => read<string>("window.agent.status"), { timeout: 10_000 }).toBe("speaking");
  // Speaking over the agent cuts it too.
  await speak(page);
  await expect.poll(() => read<string[]>("window.heard"), { timeout: 10_000 }).toContain("spoken turn 3");
  // Read at the end: while it connects the SDK already says "webrtc", and a fallback would go unseen.
  expect(await read<string>("window.agent.transport")).toBe("webrtc");
  expect(sent).toEqual({ bytes: 0, sockets: 0 });
  await read("window.agent.stop()");
});

/** Counts what the web app sends over WebSockets, to tell which connection carries the voice. */
function countAgentAudio(page: Page): { bytes: number; sockets: number } {
  const seen = { bytes: 0, sockets: 0 };
  page.on("websocket", (socket) => {
    if (!new URL(socket.url()).pathname.startsWith("/agent")) return;
    seen.sockets += 1;
    socket.on("framesent", ({ payload }) => {
      if (typeof payload !== "string") seen.bytes += payload.length;
    });
  });
  return seen;
}

async function chooseConnection(page: Page, name: "WebSocket" | "WebRTC"): Promise<void> {
  await page.getByRole("button", { name: "Settings" }).click();
  const choice = page.getByRole("group", { name: "Voice connection" }).getByRole("button", { name });
  await choice.click();
  await expect(choice).toHaveAttribute("aria-pressed", "true");
}

test("the web app talks over the connection chosen in its settings", async ({ page, browserName }) => {
  test.skip(noSpeech(browserName), NO_SPEECH);
  await useToneMicrophone(page);
  await signIn(page);
  const sent = countAgentAudio(page);
  await page.goto(`${RELAY}/app`);
  await chooseConnection(page, "WebRTC");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Captions" }).click();

  await page.locator(".voiceMicButton").click();
  await expect(page.locator(".voiceMicState")).toHaveText("Microphone on", { timeout: 15_000 });
  await speak(page);
  await expect(page.getByText("spoken turn 1")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText("A tone.").first()).toBeVisible();
  expect(sent).toEqual({ bytes: 0, sockets: 0 });

  // Moved to the WebSocket while the session runs: it goes on there, and the choice is kept.
  await chooseConnection(page, "WebSocket");
  await expect.poll(() => sent.bytes, { timeout: 15_000 }).toBeGreaterThan(32_000);
  await page.reload();
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByRole("button", { name: "WebSocket" })).toHaveAttribute("aria-pressed", "true");
});

test("the web app goes on over the WebSocket where WebRTC cannot connect", async ({ page }) => {
  await useToneMicrophone(page);
  await signIn(page);
  const sent = countAgentAudio(page);
  // What the relay answers when it has no room.
  await page.route("**/agent/webrtc", (route) => route.fulfill({ status: 503, json: { ok: false } }));
  await page.goto(`${RELAY}/app`);
  await chooseConnection(page, "WebRTC");
  await page.keyboard.press("Escape");
  await page.locator(".voiceMicButton").click();
  await expect.poll(() => sent.bytes, { timeout: 15_000 }).toBeGreaterThan(32_000);
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByText("WebRTC could not be used here")).toBeVisible();
});
