import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockProvider } from "../server/providers/mock";
import type { DemoScenario } from "../shared/ride";

// The scripted demo speaks the language of the wearer's app: the homepage shows it in both.

const SCENARIOS: DemoScenario[] = ["commute", "wind", "fuel", "group", "emergency", "adas", "crash"];
type Message = Record<string, unknown>;
const HAN = /\p{Script=Han}/u;

function demo() {
  const messages: Message[] = [];
  const client = { OPEN: 1, readyState: 1, send: (raw: string) => messages.push(JSON.parse(raw) as Message) };
  return { messages, provider: createMockProvider(client as unknown as Parameters<typeof createMockProvider>[0]) };
}
const start = { type: "session.start", sampleRate: 16000, channels: 1, platform: "ios" } as const;
const transcripts = (messages: Message[], speaker: string) =>
  messages.filter((message) => message.type === "transcript" && message.speaker === speaker).map(({ text }) => text);
/** What the apps show of the demo's own words. */
const shown = (messages: Message[]) =>
  messages.flatMap((message) =>
    message.type === "ride.context"
      ? [message.routePhase]
      : message.type === "weather"
        ? [message.description, message.riderAdvice]
        : message.type === "status"
          ? [message.detail]
          : message.type === "transcript"
            ? [message.text]
            : message.type === "hazard.alert"
              ? [message.label, message.message, message.advice]
              : []
  );

describe("the scripted demo's language", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it.each(SCENARIOS)("says every line of the %s scenario in English to an English app", async (scenario) => {
    const { messages, provider } = demo();
    await provider.start({ ...start, scenario, language: "en-US" });
    await provider.startAudio();
    vi.advanceTimersByTime(6000 * 12);
    await provider.stopAudio();
    await provider.close();
    expect(transcripts(messages, "rider").length).toBeGreaterThan(10);
    expect(shown(messages).filter((text) => HAN.test(String(text)))).toEqual([]);
  });

  it("runs the guided ride in English, and the English request for the route reaches the phone", async () => {
    const { messages, provider } = demo();
    await provider.start({ ...start, language: "en-US" });
    await provider.setGuidedDemo!(true);
    await provider.startAudio();
    vi.advanceTimersByTime(14_000 * 7);
    await provider.setGuidedDemo!(false);
    await provider.close();
    expect(shown(messages).filter((text) => HAN.test(String(text)))).toEqual([]);
    expect(messages.find((message) => message.type === "device.command")).toMatchObject({
      action: "navigation.start",
      args: { query: "Science Park" }
    });
  });

  it("stays in Chinese for a Chinese app, and for one that names no language", async () => {
    for (const language of ["zh-CN", undefined]) {
      const { messages, provider } = demo();
      await provider.start({ ...start, ...(language ? { language } : {}) });
      await provider.startAudio();
      await provider.close();
      expect(transcripts(messages, "rider")).toEqual(["Max，导航去科技园"]);
    }
  });
});
