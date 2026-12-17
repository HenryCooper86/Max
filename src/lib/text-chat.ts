// Rules of the text chat on the voice page: when the composer may be used, and the limits it keeps.
// The session itself (socket, resume, flush) is in useHelmetAgent.

import type { TranslationKey } from "./i18n";

/** The relay takes 1..2000 characters a turn. */
export const CHAT_MAX_CHARS = 2000;
/** How long a text chat stays connected after Chat is closed or the page leaves the front. */
export const CHAT_IDLE_GRACE_MS = 30_000;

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
  { kind: "ready" } | { kind: "disabled"; reason: "handsFree" | "noRelaySupport"; hint: TranslationKey };

export type ComposerInput = {
  /** Hands-free is running or starting. */
  voiceRunning: boolean;
  /** `/health` says the relay takes text chats. */
  relayTextChat: boolean;
};

/** Whether, and why not, the composer can send. It is always shown. */
// As in the phone apps, typing and talking never run at once: while hands-free runs, the chat waits for it to end.
export function composerState({ voiceRunning, relayTextChat }: ComposerInput): ComposerState {
  if (voiceRunning) return { kind: "disabled", reason: "handsFree", hint: "chat.disabled.handsFree" };
  if (!relayTextChat) return { kind: "disabled", reason: "noRelaySupport", hint: "chat.disabled.noRelay" };
  return { kind: "ready" };
}

/** Whether a chat turn is still waiting for the assistant. */
export function turnWaiting(turn: ChatTurn | null): boolean {
  return turn !== null && turn.phase !== "failed";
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
