import { describe, expect, it } from "vitest";
import { chatDemoFrame, chatDemoLength, type ChatDemoExchange } from "../src/landing/chat-demo";

const script: ChatDemoExchange[] = [
  { ask: "What should I check?", answer: "Tyres, chain, brakes." },
  { ask: "Shorter.", answer: "Tyres." }
];
const at = (elapsed: number) => chatDemoFrame(script, "en", elapsed, 1000);
/** The first moment at which `test` holds, looking every 20 ms. */
const firstTime = (test: (frame: ReturnType<typeof at>) => boolean) => {
  for (let elapsed = 0; elapsed <= chatDemoLength(script, "en"); elapsed += 20) if (test(at(elapsed))) return elapsed;
  throw new Error("never");
};

describe("the homepage's scripted chat", () => {
  it("types the question into the composer before anything is said", () => {
    expect(at(0)).toEqual({ transcript: [], draft: "", turn: null, canStop: false });
    const typing = at(42 * 5);
    expect(typing.draft).toBe("What ");
    expect(typing.transcript).toEqual([]);
    expect(at(42 * script[0]!.ask.length).draft).toBe(script[0]!.ask);
  });

  it("sends it, waits, and writes the answer a little at a time, with the stop button for as long as it does", () => {
    const sending = at(firstTime((frame) => frame.turn?.phase === "sent"));
    expect(sending).toMatchObject({ draft: "", transcript: [], canStop: false });
    expect(sending.turn?.text).toBe(script[0]!.ask);

    const waiting = at(firstTime((frame) => frame.turn?.phase === "echoed"));
    expect(waiting.canStop).toBe(true);
    expect(waiting.transcript).toMatchObject([{ speaker: "rider", text: script[0]!.ask, final: true }]);

    const writing = at(firstTime((frame) => frame.transcript.length === 2) + 60);
    expect(writing.canStop).toBe(true);
    const partial = writing.transcript[1]!;
    expect(partial.final).toBe(false);
    expect(partial.text.length).toBeGreaterThan(0);
    expect(script[0]!.answer.startsWith(partial.text)).toBe(true);

    const written = at(firstTime((frame) => frame.transcript[1]?.final === true));
    expect(written).toMatchObject({ canStop: false, turn: null, draft: "" });
    expect(written.transcript[1]).toMatchObject({ speaker: "agent", text: script[0]!.answer, final: true });
  });

  it("goes on to the next question, and ends with the whole conversation", () => {
    const second = at(firstTime((frame) => frame.transcript.length === 2 && frame.draft.length > 0));
    expect(script[1]!.ask.startsWith(second.draft)).toBe(true);

    const end = at(chatDemoLength(script, "en"));
    expect(end.transcript.map((item) => [item.speaker, item.text, item.final])).toEqual([
      ["rider", script[0]!.ask, true],
      ["agent", script[0]!.answer, true],
      ["rider", script[1]!.ask, true],
      ["agent", script[1]!.answer, true]
    ]);
    expect(end.transcript.map((item) => item.id)).toEqual([1, 2, 3, 4]);
    expect(end).toMatchObject({ draft: "", turn: null, canStop: false });
  });

  it("writes Chinese more slowly, a character being a word", () => {
    const zh: ChatDemoExchange[] = [{ ask: "你好", answer: "你好，我是 Max。" }];
    expect(chatDemoLength(zh, "zh")).toBeGreaterThan(chatDemoLength(zh, "en"));
  });
});
