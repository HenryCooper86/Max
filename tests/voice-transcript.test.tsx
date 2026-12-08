import { act } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LanguageProvider } from "../src/components/LanguageToggle";
import { VoiceTranscript } from "../src/components/VoiceTranscript";
import type { TranscriptItem } from "../src/types";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const turn: TranscriptItem = {
  id: 1,
  turnId: "turn-1",
  deliveryId: "delivery-1",
  at: 1_700_000_000_000,
  speaker: "agent",
  text: "Turn left in 200 metres.",
  final: true,
  language: "en"
};
const hasChinese = (value: string) => /[一-鿿]/.test(value);
const text = (node: ReactTestInstance): string =>
  node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
  vi.stubGlobal("window", {
    localStorage: { getItem: (key: string) => (key === "max.ui.language.v1" ? "en-US" : null), setItem: () => {} },
    setTimeout,
    clearTimeout
  });
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

function render(item: TranscriptItem, sendTurnFeedback = vi.fn(() => true)) {
  act(() => {
    renderer = create(
      <LanguageProvider>
        <VoiceTranscript agent={{ transcript: [item], canFlagTurn: () => !item.feedback, sendTurnFeedback }} />
      </LanguageProvider>
    );
  });
  return sendTurnFeedback;
}

it("labels the flag buttons in English and still sends the stored reason", () => {
  const sendTurnFeedback = render(turn);
  act(() => renderer!.root.findByProps({ className: "voiceFlagButton" }).props.onClick());
  const reasons = renderer!.root.findByProps({ className: "voiceFlagReasons" }).findAllByType("button");

  expect(reasons.map(text)).toEqual(["Misheard", "Wrong answer", "Too slow", "Unsafe"]);
  act(() => reasons[1]!.props.onClick());
  expect(sendTurnFeedback).toHaveBeenCalledWith(turn, "回答不对");
});

it("shows a flagged turn in English without Chinese", () => {
  render({ ...turn, feedback: "太慢" });

  expect(text(renderer!.root.findByProps({ className: "voiceFeedback" }))).toBe("Flagged · Too slow");
  expect(hasChinese(text(renderer!.root))).toBe(false);
});
