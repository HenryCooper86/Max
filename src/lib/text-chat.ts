// Rules of the text chat on the voice page: when the composer may be used, and the limits it keeps.
// The session itself (socket, resume, flush) is in useHelmetAgent.

import type { TranslationKey } from "./i18n";

/** The relay takes 1..2000 characters a turn. */
export const CHAT_MAX_CHARS = 2000;
/** How long a text chat stays connected after Chat is closed or the page leaves the front. */
export const CHAT_IDLE_GRACE_MS = 30_000;
/** On a phone, typing is locked at or above this speed. */
export const CHAT_MOVING_KMH = 5;

/** The one turn waiting for its answer. `echoed`: the relay has shown it back, so it must never be sent again. */
export type ChatTurn = {
  key: number;
  text: string;
  phase: "connecting" | "sent" | "echoed" | "failed";
  /** Why a failed turn failed: it never went out, or its answer was cut off. */
  failure?: "notSent" | "interrupted";
  /** The one reconnect a dropped connection gets has been used. */
  retried?: boolean;
};

export type ComposerState =
  { kind: "ready" } | { kind: "disabled"; reason: "handsFree" | "noRelaySupport" | "moving"; hint: TranslationKey };

export type ComposerInput = {
  /** Hands-free is running or starting. */
  voiceRunning: boolean;
  /** The running voice session takes typed turns. */
  voiceTextInput: boolean;
  /** `/health` says the relay takes text chats. */
  relayTextChat: boolean;
  /** A phone moving at walking speed or faster. */
  moving: boolean;
};

/** Whether, and why not, the composer can send. It is always shown. */
export function composerState({ voiceRunning, voiceTextInput, relayTextChat, moving }: ComposerInput): ComposerState {
  if (voiceRunning) {
    if (!voiceTextInput) return { kind: "disabled", reason: "handsFree", hint: "chat.disabled.handsFree" };
  } else if (!relayTextChat) {
    return { kind: "disabled", reason: "noRelaySupport", hint: "chat.disabled.noRelay" };
  }
  if (moving) return { kind: "disabled", reason: "moving", hint: "chat.disabled.moving" };
  return { kind: "ready" };
}

/** Whether a chat turn is still waiting for the assistant. */
export function turnWaiting(turn: ChatTurn | null): boolean {
  return turn !== null && turn.phase !== "failed";
}

/** A phone: where typing while riding is locked. */
export function isPhoneLike(): boolean {
  try {
    return /iPhone|Android.+Mobile|Mobile/i.test(navigator.userAgent);
  } catch {
    return false;
  }
}

const BARE_LINK = /(https?:\/\/[^\s<>"'，。）)]+[^\s<>"'，。）).,;:!?])/g;

export type TextPart = { text: string; href?: string };

/** Splits a plain-text reply so bare http(s) links can be tapped; everything else stays text. */
export function linkParts(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(BARE_LINK)) {
    const start = match.index ?? 0;
    if (start > last) parts.push({ text: text.slice(last, start) });
    parts.push({ text: match[0], href: match[0] });
    last = start + match[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}
