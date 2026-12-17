import { CircleNotch, Flag, SpeakerHigh, SpeakerSlash, Trash } from "@phosphor-icons/react";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { HelmetAgent } from "../hooks/useHelmetAgent";
import { deviceCopyKey } from "../lib/i18n";
import { CHAT_MAX_CHARS, linkParts, turnWaiting, type ChatTurn, type ComposerState } from "../lib/text-chat";
import { formatClockTime } from "../lib/utils";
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

/** How many lines of the conversation the card lists. */
const VISIBLE_ITEMS = 60;
/** Closer than this to the bottom counts as "following the newest message". */
const FOLLOW_SLACK_PX = 48;
const COMPOSER_MAX_LINES = 5;

/** What the chat needs beyond the transcript. Without it the card is the read-only caption log. */
export type ChatProps = {
  composer: ComposerState;
  draft: string;
  onDraftChange: (draft: string) => void;
  /** Sends the draft; true when it was taken (and the draft can go). */
  onSend: () => boolean;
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
      <div className="chatComposerRow">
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
        <button type="submit" className="chatSend" disabled={!canSend} aria-label={t("chat.send")}>
          <BrandMark className="chatSendLogo" />
        </button>
      </div>
      {chat.composer.kind === "disabled" ? (
        <p className="chatComposerHint" id="chatComposerHint">
          {t(chat.composer.hint)}
        </p>
      ) : chat.draft.length > CHAT_MAX_CHARS * 0.9 ? (
        <p className="chatComposerHint">{t("chat.count", { count: chat.draft.length, max: CHAT_MAX_CHARS })}</p>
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
  const { t } = useLanguage();
  const assistant = useAssistant();
  const [flagTargetId, setFlagTargetId] = useState<number | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  // Whether the list follows the newest message: it stops when the rider scrolls up.
  const followRef = useRef(true);
  const lastTopRef = useRef(0);
  const visibleItems = agent.transcript.slice(-(chat ? VISIBLE_ITEMS : 8));
  const last = visibleItems.at(-1);
  const turn = chat?.turn ?? null;
  const failed = chat?.failed ?? [];
  const turnKey = `${turn ? `${turn.key}:${turn.phase}` : ""}|${failed.map((item) => item.key).join(",")}`;
  const streaming = Boolean(last && last.speaker === "agent" && !last.final);
  const thinking = Boolean(chat && turn && turnWaiting(turn) && !streaming);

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

  const flagReasonLabel = (value: string) => {
    const known = TURN_FLAG_REASONS.find((reason) => reason.value === value);
    return known ? t(known.label) : value;
  };

  const flagTurn = (item: TranscriptItem, reason: string) => {
    if (agent.sendTurnFeedback(item, reason)) setFlagTargetId(null);
  };

  return (
    <section className="voiceTranscript" aria-label={t("transcript.aria")}>
      <div className="voiceTranscriptHead">
        <strong>{t("transcript.title")}</strong>
        <small>
          {visibleItems.length ? t("transcript.items", { count: visibleItems.length }) : t("transcript.waiting")}
        </small>
        {chat && agent.transcript.length > 0 ? (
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
      <div
        className="voiceTranscriptList"
        ref={listRef}
        aria-live="polite"
        aria-busy={streaming || undefined}
        onScroll={(event) => {
          const list = event.currentTarget;
          // Only a scroll upwards is the rider leaving: on its own way down the list is not at the bottom either.
          if (list.scrollHeight - list.scrollTop - list.clientHeight < FOLLOW_SLACK_PX) followRef.current = true;
          else if (list.scrollTop < lastTopRef.current) followRef.current = false;
          lastTopRef.current = list.scrollTop;
        }}
      >
        {visibleItems.length || turn || failed.length ? (
          <>
            {visibleItems.map((item) => (
              <article className={`voiceMessage ${item.speaker}`} key={item.id}>
                <div>
                  <strong>{item.speaker === "rider" ? t("transcript.you") : assistant.name}</strong>
                  <time dateTime={new Date(item.at).toISOString()}>{formatClockTime(item.at)}</time>
                  {!item.final ? <small>{t("transcript.live")}</small> : null}
                  {chat?.canSpeak && item.speaker === "agent" && item.final ? (
                    <button
                      type="button"
                      className="chatSpeakButton"
                      aria-pressed={chat.speakingId === item.id}
                      aria-busy={chat.speechLoadingId === item.id}
                      aria-label={
                        chat.speechLoadingId === item.id
                          ? t("chat.voice.loading")
                          : chat.speakingId === item.id
                            ? t("chat.stopSpeaking")
                            : t("chat.speak")
                      }
                      onClick={() => chat.onSpeak(item.id, item.text)}
                    >
                      {chat.speechLoadingId === item.id ? (
                        <CircleNotch size={14} className="chatSpeakLoading" aria-hidden="true" />
                      ) : chat.speakingId === item.id ? (
                        <SpeakerSlash size={14} aria-hidden="true" />
                      ) : (
                        <SpeakerHigh size={14} aria-hidden="true" />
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
                      <Flag size={14} aria-hidden="true" />
                    </button>
                  ) : null}
                </div>
                <MessageText text={item.text} />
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
            ))}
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
                  <div>
                    <strong>{t("transcript.you")}</strong>
                  </div>
                  <MessageText text={item.text} />
                  <button type="button" className="chatRetry" onClick={() => chat?.onRetry(item.key)}>
                    {t("chat.failed.notSent")}
                  </button>
                </article>
              )
            )}
            {turn && (turn.phase === "connecting" || turn.phase === "sent") ? (
              <article className="voiceMessage rider pending">
                <div>
                  <strong>{t("transcript.you")}</strong>
                </div>
                <MessageText text={turn.text} />
                <span className="chatSending">{t("chat.sending")}</span>
              </article>
            ) : null}
            {thinking ? (
              <article className="voiceMessage agent thinking" role="status">
                <div>
                  <strong>{assistant.name}</strong>
                </div>
                <span className="chatDots" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
                <span className="visuallyHidden">{t("chat.thinking", { name: assistant.name })}</span>
              </article>
            ) : null}
          </>
        ) : (
          <div className="voiceTranscriptEmpty">
            <strong>{t("transcript.greeting")}</strong>
            <p>{t(deviceCopyKey("transcript.help", assistant.device))}</p>
            {chat ? <p>{t("chat.hint")}</p> : null}
          </div>
        )}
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
