import { describe, expect, it } from "vitest";
import { chatSuggestions, composerState, dayBreak, linkParts, turnWaiting } from "../src/lib/text-chat";

const base = { voiceRunning: false, relayTextChat: true };

describe("composer state", () => {
  it("is enabled with no voice session when the relay takes text chats", () => {
    expect(composerState(base)).toEqual({ kind: "ready" });
  });

  it("waits while hands-free runs, as in the phone apps, whatever the session could take", () => {
    for (const relayTextChat of [true, false]) {
      expect(composerState({ voiceRunning: true, relayTextChat })).toEqual({
        kind: "disabled",
        reason: "handsFree",
        hint: "chat.disabled.handsFree"
      });
    }
  });

  it("is disabled when the relay has no text chat and no voice session runs", () => {
    expect(composerState({ ...base, relayTextChat: false })).toMatchObject({
      kind: "disabled",
      reason: "noRelaySupport",
      hint: "chat.disabled.noRelay"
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

describe("links in a reply", () => {
  const links = (text: string) =>
    linkParts(text)
      .filter((part) => part.href)
      .map((part) => part.href);

  it("leaves the sentence's punctuation out of the link", () => {
    expect(links("see https://example.com/a, ok")).toEqual(["https://example.com/a"]);
    expect(links("http://a.example and https://b.example/x?y=1.")).toEqual([
      "http://a.example",
      "https://b.example/x?y=1"
    ]);
  });

  it("keeps a bracket the link opened, and drops one the sentence opened", () => {
    expect(links("(https://en.wikipedia.org/wiki/A_(b))")).toEqual(["https://en.wikipedia.org/wiki/A_(b)"]);
    expect(links("More at https://example.com/list_(2026). Bye")).toEqual(["https://example.com/list_(2026)"]);
  });

  it("ends a link where Chinese text goes on without a space", () => {
    expect(links("见 https://example.com/a，然后继续。")).toEqual(["https://example.com/a"]);
    expect(links("打开https://example.com/b看看")).toEqual(["https://example.com/b"]);
  });

  it("takes nothing else for a link, and keeps every character of the text", () => {
    expect(links("no links, just www.example.com and https://")).toEqual([]);
    const text = "a https://x.example/1) b <b>c</b> https://";
    expect(
      linkParts(text)
        .map((part) => part.text)
        .join("")
    ).toBe(text);
  });
});

describe("the day lines of the chat", () => {
  const at = (iso: string) => new Date(iso).getTime();
  const now = at("2026-12-19T15:00:00");

  it("has none in a chat that began today", () => {
    expect(dayBreak(at("2026-12-19T09:00:00"), null, now)).toBeNull();
    expect(dayBreak(at("2026-12-19T09:05:00"), at("2026-12-19T09:00:00"), now)).toBeNull();
  });

  it("names the day of the first message when it is not today", () => {
    expect(dayBreak(at("2026-12-18T23:59:00"), null, now)).toBe("yesterday");
    expect(dayBreak(at("2026-12-01T10:00:00"), null, now)).toBe("sameYear");
    expect(dayBreak(at("2025-12-19T10:00:00"), null, now)).toBe("otherYear");
  });

  it("marks where the day changes, midnight included", () => {
    expect(dayBreak(at("2026-12-19T00:00:00"), at("2026-12-18T23:59:59"), now)).toBe("today");
    expect(dayBreak(at("2026-12-18T08:00:00"), at("2026-12-17T08:00:00"), now)).toBe("yesterday");
    expect(dayBreak(at("2026-12-18T08:00:00"), at("2026-12-18T07:00:00"), now)).toBeNull();
  });
});

describe("the questions an empty chat offers", () => {
  it("offers the ride ones to a helmet only", () => {
    expect(chatSuggestions("helmet")).toContain("chat.suggest.weather");
    expect(chatSuggestions("glasses")).toEqual(["chat.suggest.abilities", "chat.suggest.about"]);
  });
});
