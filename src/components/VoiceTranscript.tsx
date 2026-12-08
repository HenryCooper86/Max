import { Flag } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import type { HelmetAgent } from "../hooks/useHelmetAgent";
import { deviceCopyKey } from "../lib/i18n";
import { formatClockTime } from "../lib/utils";
import type { TranscriptItem } from "../types";
import { useAssistant } from "./AssistantContext";
import { useLanguage } from "./LanguageToggle";

// The relay stores the reason as sent, and its reports group turns by it, so
// the values stay the same whatever language the buttons are shown in.
const TURN_FLAG_REASONS = [
  { value: "听错了", label: "transcript.flag.misheard" },
  { value: "回答不对", label: "transcript.flag.wrong" },
  { value: "太慢", label: "transcript.flag.slow" },
  { value: "不安全", label: "transcript.flag.unsafe" }
] as const;

export function VoiceTranscript({
  agent
}: {
  agent: Pick<HelmetAgent, "transcript" | "canFlagTurn" | "sendTurnFeedback">;
}) {
  const { t } = useLanguage();
  const assistant = useAssistant();
  const [flagTargetId, setFlagTargetId] = useState<number | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const visibleItems = agent.transcript.slice(-8);

  useEffect(() => {
    if (visibleItems.length > 0) {
      listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: "smooth" });
    }
  }, [visibleItems.length]);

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
      </div>
      <div className="voiceTranscriptList" ref={listRef} aria-live="polite">
        {visibleItems.length ? (
          visibleItems.map((item) => (
            <article className={`voiceMessage ${item.speaker}`} key={item.id}>
              <div>
                <strong>{item.speaker === "rider" ? t("transcript.you") : assistant.name}</strong>
                <time dateTime={new Date(item.at).toISOString()}>{formatClockTime(item.at)}</time>
                {!item.final ? <small>{t("transcript.live")}</small> : null}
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
              <p>{item.text}</p>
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
          ))
        ) : (
          <div className="voiceTranscriptEmpty">
            <strong>{t("transcript.greeting")}</strong>
            <p>{t(deviceCopyKey("transcript.help", assistant.device))}</p>
          </div>
        )}
      </div>
    </section>
  );
}
