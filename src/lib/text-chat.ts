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

// A bare link ends at white space, at a quote or an angle bracket, and at Chinese text or full-width
// punctuation: Chinese is written without a space after a link ("见 https://x.example/a，然后…").
const BARE_LINK = /https?:\/\/[^\s<>"\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+/gi;
/** Punctuation that ends a sentence rather than a link ("see https://x.example/a."). */
const LINK_TRAILING = ".,;:!?'”’)]}";
const OPENERS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

const count = (text: string, char: string) => text.split(char).length - 1;

/** The link without the punctuation after it. A closing bracket stays when the link opened one ("…/wiki/A_(b)"). */
function trimLink(link: string): string {
  let end = link.length;
  while (end > 0 && LINK_TRAILING.includes(link[end - 1]!)) {
    const closer = link[end - 1]!;
    const opener = OPENERS[closer];
    const before = link.slice(0, end - 1);
    if (opener && count(before, opener) > count(before, closer)) break;
    end -= 1;
  }
  return link.slice(0, end);
}

export type TextPart = { text: string; href?: string };

/** Splits a plain-text reply so bare http(s) links can be tapped; everything else stays text. */
export function linkParts(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(BARE_LINK)) {
    const start = match.index ?? 0;
    const link = trimLink(match[0]);
    // "https://" alone is not a link.
    if (!link.slice(link.indexOf("://") + 3)) continue;
    if (start > last) parts.push({ text: text.slice(last, start) });
    parts.push({ text: link, href: link });
    last = start + link.length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}

/** The line above the first message of a day: which day it is, or null when the message needs none. */
export type DayBreak = "today" | "yesterday" | "sameYear" | "otherYear" | null;

const dayStart = (at: number) => {
  const day = new Date(at);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
};

/**
 * The chat is kept across days, and a message shows only its clock time: a line names the day where it changes.
 * The first message has one unless it is from today, so a chat begun today has none.
 * @param previousAt when the message before it was sent; null for the first one shown.
 */
export function dayBreak(at: number, previousAt: number | null, now: number): DayBreak {
  const day = dayStart(at);
  const today = dayStart(now);
  if (previousAt === null ? day === today : dayStart(previousAt) === day) return null;
  if (day === today) return "today";
  // A calendar day back, whatever its length: the day the clocks change is not 24 hours long.
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  if (day === yesterday.getTime()) return "yesterday";
  return new Date(at).getFullYear() === new Date(now).getFullYear() ? "sameYear" : "otherYear";
}

/** Questions offered in an empty chat, one tap each. The ride ones are for the helmet, which answers them. */
export function chatSuggestions(device: string): TranslationKey[] {
  return device === "helmet"
    ? ["chat.suggest.abilities", "chat.suggest.weather", "chat.suggest.rideTips"]
    : ["chat.suggest.abilities", "chat.suggest.about"];
}
