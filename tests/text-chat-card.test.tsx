import { act } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../src/components/LanguageToggle";
import { VoiceTranscript, type ChatProps } from "../src/components/VoiceTranscript";
import type { TranscriptItem } from "../src/types";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const item = (id: number, speaker: "rider" | "agent", text: string, final = true): TranscriptItem => ({
  id,
  turnId: `t${id}`,
  deliveryId: `d${id}`,
  at: 1_700_000_000_000 + id,
  speaker,
  text,
  final,
  language: "en"
});
const text = (node: ReactTestInstance): string =>
  node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");

let renderer: ReactTestRenderer | undefined;
let language = "en-US";
beforeEach(() => {
  language = "en-US";
  vi.stubGlobal("window", {
    localStorage: { getItem: (key: string) => (key === "max.ui.language.v1" ? language : null), setItem: () => {} },
    setTimeout,
    clearTimeout,
    getComputedStyle: () => ({ lineHeight: "22px", paddingTop: "10px", paddingBottom: "10px" })
  });
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

const chatProps = (patch: Partial<ChatProps> = {}): ChatProps => ({
  composer: { kind: "ready" },
  draft: "hello",
  onDraftChange: vi.fn(),
  onSend: vi.fn(() => true),
  turn: null,
  failed: [],
  notice: null,
  onRetry: vi.fn(),
  canSpeak: true,
  speakingId: null,
  speechLoadingId: null,
  onSpeak: vi.fn(),
  onClear: vi.fn(),
  ...patch
});

function render(transcript: TranscriptItem[], chat?: ChatProps) {
  act(() => {
    renderer = create(
      <LanguageProvider>
        <VoiceTranscript
          agent={{ transcript, canFlagTurn: () => false, sendTurnFeedback: () => true }}
          {...(chat ? { chat } : {})}
        />
      </LanguageProvider>
    );
  });
  return renderer!.root;
}
const area = (root: ReactTestInstance) => root.findByProps({ className: "chatComposerInput" });
const sendButton = (root: ReactTestInstance) => root.findByProps({ className: "chatSend" });
const key = (patch: Record<string, unknown>) => {
  const preventDefault = vi.fn();
  return {
    event: {
      key: "Enter",
      shiftKey: false,
      keyCode: 13,
      nativeEvent: { isComposing: false },
      preventDefault,
      ...patch
    },
    preventDefault
  };
};

describe("the chat card", () => {
  it("has no composer without chat props (the read-only caption log)", () => {
    const root = render([item(1, "agent", "Hi")]);
    expect(root.findAllByProps({ className: "chatComposer" })).toHaveLength(0);
  });

  it("enabled: Enter sends, Shift+Enter does not, and Enter during IME composition does not", () => {
    const chat = chatProps();
    const root = render([], chat);
    expect(area(root).props.disabled).toBe(false);
    expect(area(root).props["aria-label"]).toBe("Message");
    expect(area(root).props.maxLength).toBe(2000);

    const shift = key({ shiftKey: true });
    act(() => area(root).props.onKeyDown(shift.event));
    expect(chat.onSend).not.toHaveBeenCalled();
    expect(shift.preventDefault).not.toHaveBeenCalled();

    const composing = key({ nativeEvent: { isComposing: true } });
    act(() => area(root).props.onKeyDown(composing.event));
    const candidate = key({ keyCode: 229 });
    act(() => area(root).props.onKeyDown(candidate.event));
    expect(chat.onSend).not.toHaveBeenCalled();
    expect(composing.preventDefault).not.toHaveBeenCalled();

    const plain = key({});
    act(() => area(root).props.onKeyDown(plain.event));
    expect(plain.preventDefault).toHaveBeenCalled();
    expect(chat.onSend).toHaveBeenCalledTimes(1);
  });

  it("disables send when the draft is empty or a turn is waiting", () => {
    expect(sendButton(render([], chatProps({ draft: "   " }))).props.disabled).toBe(true);
    act(() => renderer?.unmount());
    const waiting = render([], chatProps({ turn: { key: 1, text: "x", phase: "sent" } }));
    expect(sendButton(waiting).props.disabled).toBe(true);
    const chat = chatProps({ turn: { key: 1, text: "x", phase: "sent" } });
    act(() => area(waiting).props.onKeyDown(key({}).event));
    expect(chat.onSend).not.toHaveBeenCalled();
  });

  it("turns the send button into a stop button while an answer can be stopped", () => {
    const onStop = vi.fn();
    const onSend = vi.fn(() => true);
    const waiting = { key: 1, text: "hi", phase: "echoed" as const };
    const root = render([], chatProps({ turn: waiting, canStop: true, onStop, onSend, draft: "next" }));
    expect(root.findAllByProps({ className: "chatSend" })).toHaveLength(0);
    const stop = root.findByProps({ className: "chatSend chatStop" });
    expect(stop.props["aria-label"]).toBe("Stop the answer");
    // It is not the form's button: Enter in the field must not stop the answer, nor send over it.
    expect(stop.props.type).toBe("button");
    const { event } = key({});
    act(() => area(root).props.onKeyDown(event));
    expect(onSend).not.toHaveBeenCalled();
    expect(onStop).not.toHaveBeenCalled();
    act(() => stop.props.onClick());
    expect(onStop).toHaveBeenCalledTimes(1);
    // The next message can be written meanwhile.
    expect(area(root).props.disabled).toBe(false);

    // Where the relay cannot stop one, the send button stays, disabled while the turn waits.
    const plain = render([], chatProps({ turn: waiting }));
    expect(plain.findAllByProps({ className: "chatSend chatStop" })).toHaveLength(0);
    expect(sendButton(plain).props.disabled).toBe(true);
  });

  it("shows a reply being written without the typing dots, and offers to read or copy it only once it is whole", () => {
    const writing = [item(1, "rider", "hi"), { ...item(2, "agent", "Hel"), final: false }];
    const turn = { key: 1, text: "hi", phase: "echoed" as const };
    const root = render(writing, chatProps({ turn }));
    expect(root.findAllByProps({ className: "voiceMessage agent thinking" })).toHaveLength(0);
    expect(root.findAllByProps({ className: "chatSpeakButton" })).toHaveLength(0);
    expect(root.findAllByProps({ className: "chatCopyButton" })).toHaveLength(0);
    const whole = render([writing[0]!, { ...writing[1]!, text: "Hello", final: true }], chatProps());
    expect(whole.findAllByProps({ className: "chatSpeakButton" })).toHaveLength(1);
    expect(whole.findAllByProps({ className: "chatCopyButton" })).toHaveLength(1);
  });

  it("is visible but disabled, with the reason, while hands-free has no typed input", () => {
    const root = render(
      [],
      chatProps({
        composer: { kind: "disabled", reason: "handsFree", hint: "chat.disabled.handsFree" }
      })
    );
    expect(area(root).props.disabled).toBe(true);
    expect(sendButton(root).props.disabled).toBe(true);
    expect(text(root.findByProps({ id: "chatComposerHint" }))).toBe("End hands-free to type");
    expect(area(root).props["aria-describedby"]).toBe("chatComposerHint");
  });

  it("says the relay has no text chat, and in Chinese", () => {
    const disabled: ChatProps["composer"] = {
      kind: "disabled",
      reason: "noRelaySupport",
      hint: "chat.disabled.noRelay"
    };
    expect(text(render([], chatProps({ composer: disabled })).findByProps({ id: "chatComposerHint" }))).toBe(
      "This relay has no text chat"
    );
    act(() => renderer?.unmount());
    language = "zh-CN";
    const zh = render([], chatProps({ composer: disabled }));
    expect(text(zh.findByProps({ id: "chatComposerHint" }))).toBe("此中继不支持文字聊天");
    expect(area(zh).props["aria-label"]).toBe("消息");
  });

  it("shows a typing indicator for screen readers while waiting, and a failed message with a retry", () => {
    const waiting = render([item(1, "rider", "hi")], chatProps({ turn: { key: 1, text: "hi", phase: "echoed" } }));
    const thinking = waiting.findByProps({ className: "voiceMessage agent thinking" });
    expect(text(thinking)).toContain("is thinking");

    act(() => renderer?.unmount());
    const onRetry = vi.fn();
    const failed = render(
      [],
      chatProps({
        onRetry,
        failed: [
          { key: 2, text: "lost words", phase: "failed", failure: "notSent" },
          { key: 3, text: "second", phase: "failed", failure: "notSent" },
          { key: 4, text: "cut", phase: "failed", failure: "interrupted" }
        ]
      })
    );
    expect(failed.findAllByProps({ className: "voiceMessage agent thinking" })).toHaveLength(0);
    const rows = failed.findAllByProps({ className: "voiceMessage rider pending failed" });
    expect(rows.map((row) => text(row.findByType("p")))).toEqual(["lost words", "second"]);
    // Each failed turn has its own retry.
    act(() => rows[1]!.findByProps({ className: "chatRetry" }).props.onClick());
    expect(onRetry).toHaveBeenLastCalledWith(3);
    act(() => failed.findByProps({ className: "chatRetry interrupted" }).props.onClick());
    expect(onRetry).toHaveBeenLastCalledWith(4);
  });

  it("offers a speaker button on assistant messages only, never during hands-free, and toggles one message", () => {
    const onSpeak = vi.fn();
    const transcript = [item(1, "rider", "hi"), item(2, "agent", "Hello"), item(3, "agent", "typing", false)];
    const root = render(transcript, chatProps({ onSpeak }));
    const buttons = root.findAllByProps({ className: "chatSpeakButton" });
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.props["aria-label"]).toBe("Read this message aloud");
    act(() => buttons[0]!.props.onClick());
    expect(onSpeak).toHaveBeenCalledWith(2, "Hello");

    act(() => renderer?.unmount());
    expect(
      render(transcript, chatProps({ canSpeak: false })).findAllByProps({ className: "chatSpeakButton" })
    ).toHaveLength(0);
  });

  it("shows while Max's voice is fetched, then that it can be stopped", () => {
    const transcript = [item(2, "agent", "Hello")];
    const loading = render(transcript, chatProps({ speakingId: 2, speechLoadingId: 2 }));
    const button = loading.findByProps({ className: "chatSpeakButton" });
    expect(button.props["aria-busy"]).toBe(true);
    expect(button.props["aria-label"]).toBe("Getting Max's voice");
    act(() => renderer?.unmount());
    const playing = render(transcript, chatProps({ speakingId: 2 })).findByProps({ className: "chatSpeakButton" });
    expect(playing.props["aria-label"]).toBe("Stop reading aloud");
  });

  it("sends with Max's hummingbird, not a paper plane", () => {
    const root = render([], chatProps());
    const send = sendButton(root);
    expect(send.props["aria-label"]).toBe("Send");
    expect(send.findByType("img").props.className).toContain("chatSendLogo");
  });

  it("makes links tappable in replies, as plain text otherwise", () => {
    const root = render([item(1, "agent", "Open https://example.com/x now <b>no</b>")], chatProps());
    const link = root.findByType("a");
    expect(link.props.href).toBe("https://example.com/x");
    expect(link.props.rel).toBe("noopener noreferrer");
    expect(text(root.findByProps({ className: "voiceMessage agent" }).findByType("p"))).toContain("<b>no</b>");
  });

  it("asks before clearing the history, then clears it", () => {
    const onClear = vi.fn();
    const root = render([item(1, "agent", "Hi")], chatProps({ onClear }));
    act(() => root.findByProps({ className: "chatClearButton" }).props.onClick());
    expect(onClear).not.toHaveBeenCalled();
    expect(text(root.findByProps({ className: "chatClearConfirm" }))).toContain(
      "Delete the chat history stored on this device?"
    );
    act(() => root.findByProps({ className: "danger" }).props.onClick());
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("puts each message in a bubble with who said it and when, without seconds", () => {
    const root = render([item(1, "rider", "hi"), item(2, "agent", "Hello")], chatProps());
    const mine = root.findByProps({ className: "voiceMessage rider" });
    expect(text(mine.findByType("p"))).toBe("hi");
    expect(text(mine.findByProps({ className: "chatMeta" }).findByType("strong"))).toBe("You");
    expect(text(root.findByProps({ className: "voiceMessage agent" }).findByType("time"))).toMatch(/^\d{2}:\d{2}$/);
  });

  it("names the day where it changes, and not at all in a chat from today", () => {
    const day = 86_400_000;
    const now = Date.now();
    const on = (id: number, at: number): TranscriptItem => ({ ...item(id, "agent", `m${id}`), at });
    const days = (root: ReactTestInstance) => root.findAllByProps({ className: "chatDay" }).map(text);
    expect(days(render([on(1, now - 60_000), on(2, now)], chatProps()))).toEqual([]);
    act(() => renderer?.unmount());
    const kept = render([on(1, now - day), on(2, now - day + 1000), on(3, now)], chatProps());
    expect(days(kept)).toEqual(["Yesterday", "Today"]);
    act(() => renderer?.unmount());
    language = "zh-CN";
    expect(days(render([on(1, now - day), on(2, now)], chatProps()))).toEqual(["昨天", "今天"]);
  });

  it("offers questions in an empty chat and sends the one tapped, in the language shown", () => {
    const onSuggest = vi.fn();
    const root = render([], chatProps({ onSuggest }));
    const chips = root.findByProps({ className: "chatSuggestions" }).findAllByType("button");
    expect(chips.map(text)).toEqual([
      "What can you do?",
      "What's the weather like today?",
      "Any tips for today's ride?"
    ]);
    act(() => chips[1]!.props.onClick());
    expect(onSuggest).toHaveBeenCalledWith("What's the weather like today?");
  });

  it("offers no questions when nothing can be sent, or once there is a conversation", () => {
    const onSuggest = vi.fn();
    const none = (transcript: TranscriptItem[], patch: Partial<ChatProps>) => {
      const found = render(transcript, chatProps({ onSuggest, ...patch })).findAllByProps({
        className: "chatSuggestions"
      });
      act(() => renderer?.unmount());
      return found.length === 0;
    };
    expect(none([], { composer: { kind: "disabled", reason: "handsFree", hint: "chat.disabled.handsFree" } })).toBe(
      true
    );
    expect(none([], { turn: { key: 1, text: "x", phase: "connecting" } })).toBe(true);
    expect(none([item(1, "agent", "Hi")], {})).toBe(true);
  });

  it("lists the newest sixty messages and shows earlier ones on request", () => {
    const transcript = Array.from({ length: 150 }, (_, index) => item(index + 1, "agent", `m${index + 1}`));
    const root = render(transcript, chatProps());
    const shown = () => root.findAllByProps({ className: "voiceMessage agent" }).length;
    expect(shown()).toBe(60);
    act(() => root.findByProps({ className: "chatEarlier" }).props.onClick());
    expect(shown()).toBe(120);
    act(() => root.findByProps({ className: "chatEarlier" }).props.onClick());
    expect(shown()).toBe(150);
    expect(root.findAllByProps({ className: "chatEarlier" })).toHaveLength(0);
  });

  it("copies a reply, and says so", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const root = render([item(1, "rider", "hi"), item(2, "agent", "Hello there")], chatProps());
    const buttons = root.findAllByProps({ className: "chatCopyButton" });
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.props["aria-label"]).toBe("Copy this message");
    await act(async () => {
      buttons[0]!.props.onClick();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith("Hello there");
    expect(root.findByProps({ className: "chatCopyButton" }).props["aria-label"]).toBe("Copied");
  });

  it("offers the way back to the newest message once the reader has scrolled up", () => {
    const root = render([item(1, "agent", "Hi")], chatProps());
    const list = root.findByProps({ className: "voiceTranscriptList" });
    const scrolledTo = (scrollTop: number) =>
      act(() => list.props.onScroll({ currentTarget: { scrollHeight: 1000, clientHeight: 300, scrollTop } }));
    expect(root.findAllByProps({ className: "chatJump" })).toHaveLength(0);
    // Down to the end first, then up: only a scroll upwards is the reader leaving.
    scrolledTo(700);
    scrolledTo(400);
    const jump = root.findByProps({ className: "chatJump" });
    expect(jump.props["aria-label"]).toBe("Jump to latest message");
    act(() => jump.props.onClick());
    expect(root.findAllByProps({ className: "chatJump" })).toHaveLength(0);
    scrolledTo(400);
    scrolledTo(690);
    expect(root.findAllByProps({ className: "chatJump" })).toHaveLength(0);
  });

  it("shows relay errors in the chat", () => {
    const root = render([], chatProps({ notice: { kind: "error", text: "The model is busy" } }));
    const notice = root.findByProps({ className: "chatNotice" });
    expect(notice.props.role).toBe("alert");
    expect(text(notice)).toBe("The model is busy");
  });
});
