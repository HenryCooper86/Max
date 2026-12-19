import {
  ArrowDown,
  Check,
  CircleNotch,
  Copy,
  Flag,
  SpeakerHigh,
  SpeakerSlash,
  Stop,
  Trash
} from "@phosphor-icons/react";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { HelmetAgent } from "../hooks/useHelmetAgent";
import { deviceCopyKey, type Language, type TranslationKey } from "../lib/i18n";
import {
  CHAT_MAX_CHARS,
  chatSuggestions,
  dayBreak,
  linkParts,
  turnWaiting,
  type ChatTurn,
  type ComposerState,
  type DayBreak
} from "../lib/text-chat";
import type { TranscriptItem } from "../types";
import { useAssistant } from "./AssistantContext";
import { useLanguage } from "./LanguageToggle";
import { BrandMark } from "./VisorVisual";
import type { VoiceNotice } from "../hooks/useHelmetAgent";

// The relay stores the reason as sent, and its reports group turns by it, so
// the values stay the same whatever language the buttons are shown in.
const TURN_FLAG_REASONS = [
  { value: "听错了", label: "transcript.flag.misheard" },
  { value: "回答不对", label: "transcript.flag.wrong" },
  { value: "太慢", label: "transcript.flag.slow" },
  { value: "不安全", label: "transcript.flag.unsafe" }
] as const;

/** How many messages the chat lists at first, and how many more each "Show earlier messages" adds. */
const PAGE_ITEMS = 60;
/** Closer than this to the bottom counts as "following the newest message". */
const FOLLOW_SLACK_PX = 48;
const COMPOSER_MAX_LINES = 5;
/** How long the copy button says the message was copied. */
const COPIED_MS = 1600;

/** What the chat needs beyond the transcript. Without it the card is the read-only caption log. */
export type ChatProps = {
  composer: ComposerState;
  draft: string;
  onDraftChange: (draft: string) => void;
  /** Sends the draft; true when it was taken (and the draft can go). */
  onSend: () => boolean;
  /** Sends one of the questions an empty chat offers, leaving the draft alone. */
  onSuggest?: (text: string) => void;
  /** The answer being waited for or written can be stopped: the send button becomes the stop button. */
  canStop?: boolean;
  onStop?: () => void;
  /** The turn waiting for its answer. */
  turn: ChatTurn | null;
  /** Turns that failed, each with its own retry. */
  failed: ChatTurn[];
  notice: VoiceNotice | null;
  onRetry: (key: number) => void;
  /** Reading a message aloud is offered (not during hands-free). */
  canSpeak: boolean;
  speakingId: number | null;
  /** The message whose voice is still being fetched. */
  speechLoadingId: number | null;
  onSpeak: (id: number, text: string) => void;
  onClear: () => void;
};

const clock = (at: number) =>
  new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hour12: false }).format(at);

/** The words of a day line: "Today", "Yesterday", or the date, with its year when that is not this one. */
function dayLabel(kind: Exclude<DayBreak, null>, at: number, language: Language, t: (key: TranslationKey) => string) {
  if (kind === "today") return t("chat.day.today");
  if (kind === "yesterday") return t("chat.day.yesterday");
  return new Intl.DateTimeFormat(language, {
    month: "short",
    day: "numeric",
    ...(kind === "otherYear" ? { year: "numeric" } : {})
  }).format(at);
}

function MessageText({ text }: { text: string }) {
  return (
    <p>
      {linkParts(text).map((part, index) =>
        part.href ? (
          <a key={index} href={part.href} target="_blank" rel="noopener noreferrer">
            {part.text}
          </a>
        ) : (
          part.text
        )
      )}
    </p>
  );
}

function ChatComposer({ chat }: { chat: ChatProps }) {
  const { t } = useLanguage();
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const disabled = chat.composer.kind === "disabled";
  const waiting = turnWaiting(chat.turn);
  const canSend = !disabled && !waiting && chat.draft.trim().length > 0;

  // Grows with the text up to about five lines, then scrolls.
  useLayoutEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    area.style.height = "auto";
    const style = window.getComputedStyle(area);
    const line = Number.parseFloat(style.lineHeight) || 22;
    const padding = Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom) || 0;
    area.style.height = `${Math.min(area.scrollHeight, line * COMPOSER_MAX_LINES + padding)}px`;
  }, [chat.draft]);

  const submit = () => {
    if (!canSend) return;
    if (chat.onSend()) areaRef.current?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey) return;
    // A Chinese (or any IME) composition uses Enter to pick a candidate; it must not send.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    submit();
  };

  return (
    <form
      className="chatComposer"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {/* One field: the words and, in its corner, the hummingbird that sends them. */}
      <div className={`chatComposerRow${disabled ? " disabled" : ""}`}>
        <textarea
          ref={areaRef}
          className="chatComposerInput"
          rows={1}
          maxLength={CHAT_MAX_CHARS}
          value={chat.draft}
          disabled={disabled}
          enterKeyHint="send"
          aria-label={t("chat.composer")}
          aria-describedby={disabled ? "chatComposerHint" : undefined}
          placeholder={t("chat.placeholder")}
          onChange={(event) => chat.onDraftChange(event.target.value)}
          onKeyDown={onKeyDown}
          onFocus={() => window.setTimeout(() => areaRef.current?.scrollIntoView?.({ block: "nearest" }), 250)}
        />
        {chat.canStop && chat.onStop ? (
          // In the send button's place: while Max answers there is nothing to send, and one thing to ask of it.
          <button type="button" className="chatSend chatStop" onClick={chat.onStop} aria-label={t("chat.stop")}>
            <Stop size={16} weight="fill" aria-hidden="true" />
          </button>
        ) : (
          <button type="submit" className="chatSend" disabled={!canSend} aria-label={t("chat.send")}>
            <BrandMark className="chatSendLogo" />
          </button>
        )}
      </div>
      {chat.composer.kind === "disabled" ? (
        <p className="chatComposerHint" id="chatComposerHint">
          {t(chat.composer.hint)}
        </p>
      ) : chat.draft.length > CHAT_MAX_CHARS * 0.9 ? (
        <p className="chatComposerHint count">{t("chat.count", { count: chat.draft.length, max: CHAT_MAX_CHARS })}</p>
      ) : null}
    </form>
  );
}

export function VoiceTranscript({
  agent,
  chat
}: {
  agent: Pick<HelmetAgent, "transcript" | "canFlagTurn" | "sendTurnFeedback">;
  chat?: ChatProps;
}) {
  const { t, language } = useLanguage();
  const assistant = useAssistant();
  const [flagTargetId, setFlagTargetId] = useState<number | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [copiedId, setCopiedId] = useState<number | null>(null);
  /** How many of the kept messages are listed; "Show earlier messages" raises it. */
  const [shown, setShown] = useState(PAGE_ITEMS);
  // Whether the list follows the newest message: it stops when the rider scrolls up. The ref is what the
  // scrolling reads; the state shows the way back down.
  const [following, setFollowing] = useState(true);
  const listRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const lastTopRef = useRef(0);
  /** How far from its end the list was when earlier messages were asked for, to stay on the same message. */
  const keepFromEndRef = useRef<number | null>(null);
  const total = agent.transcript.length;
  const visibleItems = agent.transcript.slice(-(chat ? shown : 8));
  const earlier = chat ? total - visibleItems.length : 0;
  const last = visibleItems.at(-1);
  const turn = chat?.turn ?? null;
  const failed = chat?.failed ?? [];
  const turnKey = `${turn ? `${turn.key}:${turn.phase}` : ""}|${failed.map((item) => item.key).join(",")}`;
  const streaming = Boolean(last && last.speaker === "agent" && !last.final);
  const thinking = Boolean(chat && turn && turnWaiting(turn) && !streaming);
  const empty = !visibleItems.length && !turn && !failed.length;
  const canSuggest = Boolean(chat?.onSuggest && chat.composer.kind === "ready" && !turnWaiting(turn));
  const now = Date.now();

  const follow = (on: boolean) => {
    followRef.current = on;
    setFollowing(on);
  };

  useEffect(() => {
    const list = listRef.current;
    if (!list || !followRef.current) return;
    list.scrollTo?.({ top: list.scrollHeight, behavior: "smooth" });
  }, [visibleItems.length, last?.text, turnKey, thinking]);

  // The composer growing, or the keyboard opening, makes the list shorter: its newest message stays in sight.
  useEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (followRef.current) list.scrollTo?.({ top: list.scrollHeight });
    });
    observer.observe(list);
    return () => observer.disconnect();
  }, []);

  // Earlier messages go in above: the one being read stays where it is.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || keepFromEndRef.current === null) return;
    list.scrollTop = list.scrollHeight - keepFromEndRef.current;
    keepFromEndRef.current = null;
  }, [shown]);

  // A cleared chat starts again from its first page.
  useEffect(() => {
    if (total === 0) setShown(PAGE_ITEMS);
  }, [total]);

  useEffect(() => {
    if (copiedId === null) return;
    const timer = window.setTimeout(() => setCopiedId(null), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copiedId]);

  const flagReasonLabel = (value: string) => {
    const known = TURN_FLAG_REASONS.find((reason) => reason.value === value);
    return known ? t(known.label) : value;
  };

  const flagTurn = (item: TranscriptItem, reason: string) => {
    if (agent.sendTurnFeedback(item, reason)) setFlagTargetId(null);
  };

  const copy = (item: TranscriptItem) => {
    void navigator.clipboard?.writeText(item.text).then(
      () => setCopiedId(item.id),
      () => undefined
    );
  };

  const showEarlier = () => {
    const list = listRef.current;
    if (list) keepFromEndRef.current = list.scrollHeight - list.scrollTop;
    follow(false);
    setShown((count) => count + PAGE_ITEMS);
  };

  const jumpToLatest = () => {
    const list = listRef.current;
    follow(true);
    list?.scrollTo?.({ top: list.scrollHeight, behavior: "smooth" });
  };

  return (
    <section className={`voiceTranscript${chat ? " chat" : ""}`} aria-label={t("transcript.aria")}>
      <div className="voiceTranscriptHead">
        <strong>{t("transcript.title")}</strong>
        {chat && total > 0 ? (
          <button
            type="button"
            className="chatClearButton"
            aria-expanded={confirmClear}
            onClick={() => setConfirmClear((open) => !open)}
          >
            <Trash size={14} aria-hidden="true" />
            {t("chat.clear")}
          </button>
        ) : null}
      </div>
      {chat && confirmClear ? (
        <div className="chatClearConfirm" role="group" aria-label={t("chat.clear")}>
          <span>{t("chat.clear.confirm")}</span>
          <button
            type="button"
            className="danger"
            onClick={() => {
              chat.onClear();
              setConfirmClear(false);
            }}
          >
            {t("chat.clear.yes")}
          </button>
          <button type="button" onClick={() => setConfirmClear(false)}>
            {t("chat.clear.no")}
          </button>
        </div>
      ) : null}
      <div className="chatListFrame">
        <div
          className="voiceTranscriptList"
          ref={listRef}
          role="log"
          aria-live="polite"
          aria-busy={streaming || undefined}
          onScroll={(event) => {
            const list = event.currentTarget;
            // Only a scroll upwards is the rider leaving: on its own way down the list is not at the bottom either.
            const atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < FOLLOW_SLACK_PX;
            if (atEnd) {
              if (!followRef.current) follow(true);
            } else if (list.scrollTop < lastTopRef.current && followRef.current) follow(false);
            lastTopRef.current = list.scrollTop;
          }}
        >
          {empty ? (
            <div className="voiceTranscriptEmpty">
              <strong>{t("transcript.greeting")}</strong>
              {/* The readout over the card already says what hands-free is for: the chat says how to begin. */}
              <p>{chat ? t("chat.hint") : t(deviceCopyKey("transcript.help", assistant.device))}</p>
              {chat && canSuggest ? (
                <div className="chatSuggestions" role="group" aria-label={t("chat.suggest.label")}>
                  {chatSuggestions(assistant.device).map((key) => (
                    <button type="button" key={key} onClick={() => chat.onSuggest?.(t(key))}>
                      {t(key)}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : (
            <>
              {earlier > 0 ? (
                <button type="button" className="chatEarlier" onClick={showEarlier}>
                  {t("chat.earlier")}
                </button>
              ) : null}
              {visibleItems.map((item, index) => {
                const day = chat ? dayBreak(item.at, index > 0 ? visibleItems[index - 1]!.at : null, now) : null;
                const speaking = chat?.speakingId === item.id;
                const loading = chat?.speechLoadingId === item.id;
                return (
                  <div className="chatEntry" key={item.id}>
                    {day ? (
                      <div className="chatDay" role="separator">
                        {dayLabel(day, item.at, language, t)}
                      </div>
                    ) : null}
                    <article className={`voiceMessage ${item.speaker}`}>
                      <MessageText text={item.text} />
                      <div className="chatMeta">
                        <strong>{item.speaker === "rider" ? t("transcript.you") : assistant.name}</strong>
                        <time dateTime={new Date(item.at).toISOString()}>{clock(item.at)}</time>
                        {!item.final ? (
                          <small>
                            <span aria-hidden="true">…</span>
                            <span className="visuallyHidden">{t("transcript.live")}</span>
                          </small>
                        ) : null}
                        {chat?.canSpeak && item.speaker === "agent" && item.final ? (
                          <button
                            type="button"
                            className="chatSpeakButton"
                            aria-pressed={speaking}
                            aria-busy={loading}
                            aria-label={
                              loading ? t("chat.voice.loading") : speaking ? t("chat.stopSpeaking") : t("chat.speak")
                            }
                            onClick={() => chat.onSpeak(item.id, item.text)}
                          >
                            {loading ? (
                              <CircleNotch size={15} className="chatSpeakLoading" aria-hidden="true" />
                            ) : speaking ? (
                              <SpeakerSlash size={15} aria-hidden="true" />
                            ) : (
                              <SpeakerHigh size={15} aria-hidden="true" />
                            )}
                          </button>
                        ) : null}
                        {chat && item.speaker === "agent" && item.final ? (
                          <button
                            type="button"
                            className="chatCopyButton"
                            aria-label={copiedId === item.id ? t("chat.copied") : t("chat.copy")}
                            onClick={() => copy(item)}
                          >
                            {copiedId === item.id ? (
                              <Check size={15} aria-hidden="true" />
                            ) : (
                              <Copy size={15} aria-hidden="true" />
                            )}
                          </button>
                        ) : null}
                        {agent.canFlagTurn(item) ? (
                          <button
                            type="button"
                            className="voiceFlagButton"
                            aria-expanded={flagTargetId === item.id}
                            aria-label={t("transcript.flag")}
                            onClick={() => setFlagTargetId((id) => (id === item.id ? null : item.id))}
                          >
                            <Flag size={15} aria-hidden="true" />
                          </button>
                        ) : null}
                      </div>
                      {item.feedback ? (
                        <span className="voiceFeedback">
                          {t("transcript.flagged", { reason: flagReasonLabel(item.feedback) })}
                        </span>
                      ) : null}
                      {flagTargetId === item.id && agent.canFlagTurn(item) ? (
                        <div className="voiceFlagReasons" role="group" aria-label={t("transcript.feedbackReasons")}>
                          {TURN_FLAG_REASONS.map((reason) => (
                            <button type="button" key={reason.value} onClick={() => flagTurn(item, reason.value)}>
                              {t(reason.label)}
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </article>
                  </div>
                );
              })}
              {failed.map((item) =>
                item.failure === "interrupted" ? (
                  <button
                    type="button"
                    className="chatRetry interrupted"
                    key={item.key}
                    onClick={() => chat?.onRetry(item.key)}
                  >
                    {t("chat.failed.interrupted")}
                  </button>
                ) : (
                  <article className="voiceMessage rider pending failed" key={item.key}>
                    <MessageText text={item.text} />
                    <button type="button" className="chatRetry" onClick={() => chat?.onRetry(item.key)}>
                      {t("chat.failed.notSent")}
                    </button>
                  </article>
                )
              )}
              {turn && (turn.phase === "connecting" || turn.phase === "sent") ? (
                <article className="voiceMessage rider pending">
                  <MessageText text={turn.text} />
                  <span className="chatSending">{t("chat.sending")}</span>
                </article>
              ) : null}
              {thinking ? (
                <article className="voiceMessage agent thinking" role="status">
                  <span className="chatDots" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                  <span className="visuallyHidden">{t("chat.thinking", { name: assistant.name })}</span>
                </article>
              ) : null}
            </>
          )}
        </div>
        {chat && !following ? (
          <button type="button" className="chatJump" aria-label={t("chat.jumpToLatest")} onClick={jumpToLatest}>
            <ArrowDown size={16} weight="bold" aria-hidden="true" />
          </button>
        ) : null}
      </div>
      {chat?.notice ? (
        <p className="chatNotice" role="alert">
          {"key" in chat.notice ? t(chat.notice.key) : chat.notice.text}
        </p>
      ) : null}
      {chat ? <ChatComposer chat={chat} /> : null}
    </section>
  );
}
