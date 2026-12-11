import { PaperPlaneRight, SpeakerHigh, SpeakerSlash } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import type { AssistantDraft } from "../../lib/assistant-config";
import { localized } from "../../lib/i18n";
import { previewSpeech, speechSupported, stopPreviewSpeech } from "../../lib/preview-speech";
import type { Starter, StarterSample } from "../../lib/starters";
import { DEFAULT_VOICE_STYLE, voiceStyle } from "../../../shared/voice-styles";
import { useLanguage } from "../LanguageToggle";

type Turn = { speaker: "user" | "assistant"; text: string; note?: boolean };

/** Character pairs, so the match works for Chinese as well as for words. */
function pairs(text: string): Set<string> {
  const clean = text.toLowerCase().replace(/[\s\p{P}]+/gu, "");
  const out = new Set<string>();
  for (let index = 0; index < clean.length - 1; index += 1) out.add(clean.slice(index, index + 2));
  return out;
}

/** The sample whose question is closest to what was typed, if any is close enough. */
export function closestSample(text: string, samples: readonly { question: string }[]): number {
  const typed = pairs(text);
  if (!typed.size) return -1;
  let best = -1;
  let bestScore = 0;
  samples.forEach((sample, index) => {
    const known = pairs(sample.question);
    let shared = 0;
    for (const pair of typed) if (known.has(pair)) shared += 1;
    const score = shared / Math.max(1, Math.min(typed.size, known.size));
    if (score > bestScore) {
      bestScore = score;
      best = index;
    }
  });
  return bestScore >= 0.5 ? best : -1;
}

/**
 * Try the assistant before downloading it: its greeting, a few example
 * questions with the starter's example answers, spoken in its speaking style
 * by the browser's own voice. No model runs here, and it says so.
 */
export function TryItPanel({ draft, starter }: { draft: AssistantDraft; starter?: Starter }) {
  const { language } = useLanguage();
  const en = language === "en-US";
  const say = (zh: string, en: string) => localized(language, zh, en);
  const name = draft.name.trim() || "Max";
  const style = draft.voiceStyle ?? DEFAULT_VOICE_STYLE;
  const speechCode = draft.languages[0] ?? (en ? "en" : "zh");
  const canSpeak = speechSupported();
  const [voiceOn, setVoiceOn] = useState(canSpeak);
  const [typed, setTyped] = useState("");
  const greeting = draft.greeting.trim() || say(`你好，我是 ${name}。`, `Hi, I'm ${name}.`);
  const samples = (starter?.samples ?? []).map((sample: StarterSample) => ({
    question: en ? sample.question.en : sample.question.zh,
    answer: en ? sample.answer.en : sample.answer.zh
  }));
  if (!samples.length) {
    samples.push({
      question: say("你能做什么？", "What can you do?"),
      answer: draft.tagline.trim()
        ? say(`我是 ${name}，${draft.tagline.trim()}。`, `I'm ${name}: ${draft.tagline.trim()}.`)
        : say(`我是 ${name}，按你写的说明来帮忙。`, `I'm ${name}. I help the way your instructions say.`)
    });
  }
  const [turns, setTurns] = useState<Turn[]>([{ speaker: "assistant", text: greeting }]);
  const log = useRef<HTMLOListElement>(null);

  // A new greeting or style starts the conversation over.
  useEffect(() => {
    setTurns([{ speaker: "assistant", text: greeting }]);
  }, [greeting, style]);
  useEffect(() => () => stopPreviewSpeech(), []);
  useEffect(() => {
    log.current?.lastElementChild?.scrollIntoView({ block: "nearest" });
  }, [turns]);

  const speak = (text: string) => {
    if (voiceOn) previewSpeech(text, { language: speechCode, style });
  };
  const ask = (question: string) => {
    const text = question.trim();
    if (!text) return;
    const match = closestSample(text, samples);
    const reply: Turn =
      match >= 0
        ? { speaker: "assistant", text: samples[match]!.answer }
        : {
            speaker: "assistant",
            note: true,
            text: say(
              "这个预览只会示例里的回答。接上语音后端后，它会按你写的说明回答任何问题。",
              "This preview only knows the example answers. Once it runs with a voice backend, it answers anything using your instructions."
            )
          };
    setTurns((current) => [...current, { speaker: "user", text }, reply]);
    if (!reply.note) speak(reply.text);
    setTyped("");
  };

  const styleLabel = en ? voiceStyle(style).label.en : voiceStyle(style).label.zh;
  return (
    <section className="tryIt" aria-labelledby="try-it-title">
      <div className="tryItHead">
        <h3 id="try-it-title">{say(`和 ${name} 试着聊聊`, `Try talking to ${name}`)}</h3>
        {canSpeak ? (
          <button
            type="button"
            className="studioButton quiet"
            aria-pressed={voiceOn}
            onClick={() => {
              if (voiceOn) stopPreviewSpeech();
              setVoiceOn(!voiceOn);
            }}
          >
            {voiceOn ? <SpeakerHigh size={16} aria-hidden="true" /> : <SpeakerSlash size={16} aria-hidden="true" />}
            {voiceOn ? say("声音开", "Sound on") : say("声音关", "Sound off")}
          </button>
        ) : null}
      </div>
      <p className="tryItNote">
        {say(
          `用浏览器自带的声音、按“${styleLabel}”风格朗读。真正的助手会用你选的语音后端，声音更自然。`,
          `Read aloud by your browser's own voice in the “${styleLabel}” style. The real assistant speaks with the voice backend you chose, and sounds more natural.`
        )}
      </p>
      <ol className="tryItLog" ref={log} aria-live="polite">
        {turns.map((turn, index) => (
          <li key={index} className={`tryItTurn ${turn.speaker}${turn.note ? " note" : ""}`}>
            <span className="tryItSpeaker">{turn.speaker === "user" ? say("你", "You") : name}</span>
            {turn.text}
          </li>
        ))}
      </ol>
      <div className="tryItSamples" role="group" aria-label={say("试着问", "Try asking")}>
        {turns.length === 1 && voiceOn ? (
          <button type="button" className="languageChip" onClick={() => speak(greeting)}>
            <SpeakerHigh size={14} aria-hidden="true" />
            {say("听开场白", "Hear the greeting")}
          </button>
        ) : null}
        {samples.map((sample) => (
          <button key={sample.question} type="button" className="languageChip" onClick={() => ask(sample.question)}>
            {sample.question}
          </button>
        ))}
      </div>
      <form
        className="tryItAsk"
        onSubmit={(event) => {
          event.preventDefault();
          ask(typed);
        }}
      >
        <input
          className="studioInput"
          value={typed}
          maxLength={200}
          placeholder={say("或者自己输入一个问题", "Or type a question of your own")}
          aria-label={say("你的问题", "Your question")}
          onChange={(event) => setTyped(event.currentTarget.value)}
        />
        <button type="submit" className="studioButton" disabled={!typed.trim()}>
          <PaperPlaneRight size={16} aria-hidden="true" />
          {say("问", "Ask")}
        </button>
      </form>
    </section>
  );
}
