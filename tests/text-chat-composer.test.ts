import { describe, expect, it } from "vitest";
import { composerState, linkParts, turnWaiting } from "../src/lib/text-chat";

const base = { voiceRunning: false, voiceTextInput: false, relayTextChat: true, moving: false };

describe("composer state", () => {
  it("is enabled with no voice session when the relay takes text chats", () => {
    expect(composerState(base)).toEqual({ kind: "ready" });
  });

  it("is enabled in a voice session that takes typed turns", () => {
    expect(composerState({ ...base, voiceRunning: true, voiceTextInput: true, relayTextChat: false })).toEqual({
      kind: "ready"
    });
  });

  it("is shown but disabled in a voice session that does not take typed turns", () => {
    expect(composerState({ ...base, voiceRunning: true })).toMatchObject({
      kind: "disabled",
      reason: "handsFree",
      hint: "chat.disabled.handsFree"
    });
  });

  it("is disabled when the relay has no text chat and no voice session runs", () => {
    expect(composerState({ ...base, relayTextChat: false })).toMatchObject({
      kind: "disabled",
      reason: "noRelaySupport",
      hint: "chat.disabled.noRelay"
    });
  });

  it("locks typing while a phone is moving, in either kind of session", () => {
    expect(composerState({ ...base, moving: true })).toMatchObject({ kind: "disabled", reason: "moving" });
    expect(composerState({ ...base, voiceRunning: true, voiceTextInput: true, moving: true })).toMatchObject({
      kind: "disabled",
      reason: "moving"
    });
  });
});

describe("chat turns and links", () => {
  it("waits for an answer until the turn has failed", () => {
    expect(turnWaiting(null)).toBe(false);
    expect(turnWaiting({ key: 1, text: "hi", phase: "sent" })).toBe(true);
    expect(turnWaiting({ key: 1, text: "hi", phase: "failed", failure: "notSent" })).toBe(false);
  });

  it("makes bare http(s) links tappable and leaves the rest as text", () => {
    expect(linkParts("See https://example.com/a?b=1, then stop.")).toEqual([
      { text: "See " },
      { text: "https://example.com/a?b=1", href: "https://example.com/a?b=1" },
      { text: ", then stop." }
    ]);
    expect(linkParts("javascript:alert(1) and ftp://x")).toEqual([{ text: "javascript:alert(1) and ftp://x" }]);
  });
});
