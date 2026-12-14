// @vitest-environment happy-dom
// The homepage's demo section when the relay offers a real conversation: what each ending says, what is released,
// and that nothing changes where it is not offered.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentHealth } from "../shared/agent";
import { LanguageProvider } from "../src/components/LanguageToggle";
import { demoOffer, DemoStage } from "../src/landing/DemoStage";
import { LandingPage } from "../src/landing/LandingPage";
import { LANGUAGE_STORAGE_KEY } from "../src/lib/i18n";

type Listener = (payload: unknown) => void;

/** The SDK's client, driven by the test. */
const sdk = vi.hoisted(() => {
  class FakeError extends Error {
    constructor(
      readonly code: string,
      message: string,
      options?: { cause?: unknown }
    ) {
      super(message, options);
    }
  }
  class FakeAgent {
    static all: FakeAgent[] = [];
    listeners = new Map<string, Set<Listener>>();
    destroyed = false;
    settle = Promise.withResolvers<void>();
    constructor(readonly options: Record<string, unknown>) {
      FakeAgent.all.push(this);
    }
    on(name: string, listener: Listener) {
      const set = this.listeners.get(name) ?? new Set();
      this.listeners.set(name, set.add(listener));
      return () => set.delete(listener);
    }
    emit(name: string, payload?: unknown) {
      for (const listener of this.listeners.get(name) ?? []) listener(payload);
    }
    start() {
      return this.settle.promise;
    }
    destroy() {
      this.destroyed = true;
      this.listeners.clear();
    }
  }
  return { FakeAgent, FakeError };
});
vi.mock("../sdk/src/index", () => ({ VoiceAgent: sdk.FakeAgent, VoiceAgentError: sdk.FakeError }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root | undefined;
let track: { stop: ReturnType<typeof vi.fn> };
let contexts: Array<{ close: ReturnType<typeof vi.fn> }>;
let answer: () => Response;
let microphone: () => Promise<unknown>;

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en-US");
  sdk.FakeAgent.all = [];
  contexts = [];
  track = { stop: vi.fn() };
  microphone = async () => ({ getTracks: () => [track] });
  answer = () => Response.json({ token: "vst_demo_x", seconds: 60 }, { status: 201 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => answer())
  );
  vi.stubGlobal(
    "AudioContext",
    class {
      close = vi.fn(async () => undefined);
      constructor() {
        contexts.push(this);
      }
    }
  );
  vi.stubGlobal("isSecureContext", true);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(() => microphone()) }
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const button = (name: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find((one) => one.textContent?.includes(name));
const settle = (until: () => boolean) =>
  vi.waitFor(async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    if (!until()) throw new Error(`still: ${host.textContent}`);
  });
const agent = () => sdk.FakeAgent.all.at(-1)!;

async function press(name: string) {
  await act(async () => button(name)!.click());
}

const onLive = vi.fn();

async function show() {
  await act(async () =>
    root!.render(
      <LanguageProvider>
        <DemoStage offer={{ seconds: 60 }} template="halo" visualizer="wave" onLive={onLive}>
          <p>scripted</p>
        </DemoStage>
      </LanguageProvider>
    )
  );
  await press("Talk to Max");
}

async function connected() {
  await show();
  await settle(() => sdk.FakeAgent.all.length === 1);
  await act(async () => {
    agent().emit("status", "listening");
    agent().emit("open");
    agent().settle.resolve();
  });
}

const reads = (text: string) => settle(() => Boolean(host.textContent?.includes(text)));
/** Nothing is left running: the microphone, the connection and the sound. */
const released = () => {
  expect(track.stop).toHaveBeenCalled();
  expect(sdk.FakeAgent.all.every((one) => one.destroyed)).toBe(true);
  expect(contexts.every((context) => context.close.mock.calls.length > 0)).toBe(true);
};

describe("the demo section", () => {
  const section = (markup: string) => markup.slice(markup.indexOf('id="demo"'), markup.indexOf('id="apps"'));
  const markup = (demo?: { seconds: number }) =>
    section(
      renderToStaticMarkup(
        <LanguageProvider>
          <LandingPage signedIn={false} health={{ demo } as AgentHealth} />
        </LanguageProvider>
      )
    );

  it("offers a conversation only where the relay does", () => {
    expect(markup()).toContain("No account or microphone needed.");
    expect(markup()).not.toMatch(/Talk to Max|demoStage/);
    const offered = markup({ seconds: 45 });
    expect(offered).toContain("Talk to Max");
    expect(offered).toContain("up to 45 seconds");
    // The scripted preview and its choices are still there.
    expect(offered).toContain("Scripted demo");
    expect(offered).toContain("Design template");
  });

  it("says who hears the visitor, from what the relay reports", () => {
    const health = (id: string, over: Record<string, unknown>, demo: object = { demo: { seconds: 60 } }) =>
      demoOffer({
        voice: { active: id, switching: false, providers: [{ id, label: "A Service", kind: "live", ...over }] },
        ...demo
      } as unknown as AgentHealth);
    expect(demoOffer(null)).toBeUndefined();
    expect(health("x", {}, {})).toBeUndefined();
    expect(health("x", {})).toEqual({ seconds: 60, hears: { service: "A Service" } });
    expect(health("x", { local: true })).toEqual({ seconds: 60, hears: "own-models" });
    expect(health("x", { kind: "pipeline" })).toEqual({ seconds: 60, hears: "services" });
    expect(health("mock", { kind: "demo" })).toEqual({ seconds: 60 });
  });
});

describe("a conversation", () => {
  it("has a countdown, captions and a button that ends it and lets go of everything", async () => {
    await connected();
    expect(agent().options).toMatchObject({
      token: "vst_demo_x",
      language: "en",
      workletUrl: "/pcm-worklet.js",
      autoReconnect: false
    });
    expect(agent().options.transport).toBeUndefined();
    expect(fetch).toHaveBeenCalledWith("/v1/demo-session", expect.objectContaining({ method: "POST" }));
    expect(host.querySelector('[role="timer"]')?.textContent).toMatch(/^(1:00|0:59)$/);
    expect(document.activeElement).toBe(button("End the conversation"));
    await act(async () =>
      agent().emit("transcript", {
        transcript: [
          { id: "1", role: "user", text: "Hello there", final: true, at: 1 },
          { id: "2", role: "agent", text: "Hi, I am Max", final: false, at: 2 }
        ]
      })
    );
    expect(host.querySelector(".previewCaptions")?.textContent).toBe("YouHello thereMaxHi, I am Max");
    // The preview made way for it.
    expect(host.textContent).not.toContain("scripted");

    await press("End the conversation");
    released();
    expect(host.textContent).toContain("The conversation is over");
    expect([...host.querySelectorAll("a")].map((link) => link.textContent)).toEqual(["Sign in", "Host your own"]);
    expect(document.activeElement?.textContent).toContain("The conversation is over");

    await press("Talk again");
    await settle(() => sdk.FakeAgent.all.length === 2);
    expect(contexts).toHaveLength(2);
    await press("End the conversation");
    await press("Back to the scripted demo");
    expect(host.textContent).toContain("scripted");
    expect(document.activeElement).toBe(button("Talk to Max"));
  });

  it.each([
    ["NotAllowedError", "The microphone was not allowed"],
    ["NotFoundError", "No microphone was found"],
    ["NotReadableError", "The microphone could not be opened"],
    ["OverconstrainedError", "No microphone was found"]
  ])("asks for no token when the microphone fails with %s", async (name, text) => {
    microphone = () => Promise.reject(new DOMException("no", name));
    await show();
    await reads(text);
    expect(fetch).not.toHaveBeenCalled();
    expect(button("Try again")).toBeDefined();
    expect(contexts[0]!.close).toHaveBeenCalled();
  });

  it("says so in a browser that cannot", async () => {
    vi.stubGlobal("isSecureContext", false);
    await show();
    await reads("This browser cannot hold a voice conversation");
    expect(button("Try again")).toBeUndefined();
  });

  it.each([
    [403, "visitor-used", "You have used today's demo time", false],
    [403, "day-used", "Today's demo time is used up", false],
    [429, "busy", "All lines are busy", true],
    [429, "too-many", "Too many tries", true],
    [503, "unavailable", "The demo is not available right now", false],
    [403, "origin", "The demo is not available right now", false]
  ])("says why the relay refused: %s %s", async (status, reason, text, again) => {
    answer = () => Response.json({ ok: false, reason }, { status });
    await show();
    await reads(text);
    expect(Boolean(button("Try again"))).toBe(again);
    expect(sdk.FakeAgent.all).toHaveLength(0);
    released();
  });

  it("says why the relay refused the connection, and not only the token", async () => {
    await show();
    await settle(() => sdk.FakeAgent.all.length === 1);
    await act(async () => {
      agent().emit("close", { code: 1008, reason: "busy", willReconnect: false });
      agent().settle.reject(new sdk.FakeError("unauthorized", "refused"));
    });
    await reads("All lines are busy");
    released();
  });

  it.each([
    ["ended", { reason: "max_duration" }, "Time is up"],
    ["ended", { reason: "idle" }, "The conversation was closed"],
    ["close", { code: 1006, reason: "", willReconnect: false }, "The connection was lost"]
  ])("ends when the relay does: %s %o", async (event, payload, text) => {
    await connected();
    await act(async () => agent().emit(event, payload));
    await reads(text);
    released();
  });

  it("is over when the page is left or hidden, and when the section goes away", async () => {
    await connected();
    // The section takes its pause button away meanwhile: there is no scripted preview to pause.
    expect(onLive).toHaveBeenLastCalledWith(true);
    await act(async () => window.dispatchEvent(new Event("pagehide")));
    released();
    await press("Talk again");
    await settle(() => sdk.FakeAgent.all.length === 2);
    await act(async () => root!.unmount());
    root = undefined;
    released();
    expect(onLive).toHaveBeenLastCalledWith(false);
  });

  it("lets go of a microphone that was allowed after the visitor gave up", async () => {
    const asked = Promise.withResolvers<unknown>();
    microphone = () => asked.promise;
    await show();
    await settle(() => vi.mocked(navigator.mediaDevices.getUserMedia).mock.calls.length === 1);
    await press("End the conversation");
    await act(async () => asked.resolve({ getTracks: () => [track] }));
    expect(track.stop).toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});
