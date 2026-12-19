import type { ChatTurn } from "../lib/text-chat";
import type { TranscriptItem } from "../types";

/** One question and its written answer in the homepage's Chat preview. */
export type ChatDemoExchange = { ask: string; answer: string };

/** What the Chat card shows at one moment of the scripted conversation. */
export type ChatDemoFrame = {
  transcript: TranscriptItem[];
  /** The words in the composer, as they are typed. */
  draft: string;
  /** The message on its way, or waiting for its answer. */
  turn: ChatTurn | null;
  /** An answer is awaited or being written: the send button is the stop button. */
  canStop: boolean;
};

/** How long each step of an exchange takes, in milliseconds. */
const TYPE_MS_PER_CHAR = 42;
const BEFORE_SEND_MS = 420;
const SENDING_MS = 520;
const THINKING_MS = 1000;
const WRITE_MS_PER_CHAR = { en: 16, zh: 48 } as const;
const AFTER_ANSWER_MS = 2400;
/** The finished conversation stays this long before it starts again. */
const AT_END_MS = 3600;

type Language = "zh" | "en";

function steps(exchange: ChatDemoExchange, language: Language) {
  const typed = exchange.ask.length * TYPE_MS_PER_CHAR;
  const sent = typed + BEFORE_SEND_MS;
  const echoed = sent + SENDING_MS;
  const writing = echoed + THINKING_MS;
  const written = writing + exchange.answer.length * WRITE_MS_PER_CHAR[language];
  return { typed, sent, echoed, writing, written, end: written + AFTER_ANSWER_MS };
}

/** How long the whole scripted conversation runs before it starts again. */
export function chatDemoLength(script: ChatDemoExchange[], language: Language): number {
  return script.reduce((total, exchange) => total + steps(exchange, language).end, 0) + AT_END_MS;
}

/**
 * The Chat card `elapsed` milliseconds into the scripted conversation: each question is typed and sent, waited on,
 * then answered a few characters at a time, as a real reply arrives. `startedAt` is the time the messages carry.
 */
export function chatDemoFrame(
  script: ChatDemoExchange[],
  language: Language,
  elapsed: number,
  startedAt: number
): ChatDemoFrame {
  const transcript: TranscriptItem[] = [];
  const said = (speaker: "rider" | "agent", text: string, final = true) =>
    transcript.push({ id: transcript.length + 1, at: startedAt, speaker, text, final, language });
  let from = 0;
  for (const [index, exchange] of script.entries()) {
    const step = steps(exchange, language);
    const at = elapsed - from;
    const turn = (phase: ChatTurn["phase"]): ChatTurn => ({ key: index + 1, text: exchange.ask, phase });
    if (at < step.sent) {
      const typed = Math.min(exchange.ask.length, Math.floor(at / TYPE_MS_PER_CHAR));
      return { transcript, draft: exchange.ask.slice(0, typed), turn: null, canStop: false };
    }
    if (at < step.echoed) return { transcript, draft: "", turn: turn("sent"), canStop: false };
    said("rider", exchange.ask);
    if (at < step.writing) return { transcript, draft: "", turn: turn("echoed"), canStop: true };
    if (at < step.written) {
      const written = Math.max(1, Math.floor((at - step.writing) / WRITE_MS_PER_CHAR[language]));
      said("agent", exchange.answer.slice(0, written), false);
      return { transcript, draft: "", turn: turn("echoed"), canStop: true };
    }
    said("agent", exchange.answer);
    from += step.end;
  }
  return { transcript, draft: "", turn: null, canStop: false };
}
