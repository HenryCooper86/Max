import { useEffect, useMemo, useRef, useState } from "react";
import { scopedTokens } from "../components/studio/AssistantPreview";
import { useLanguage } from "../components/LanguageToggle";
import { VoiceTranscript, type ChatProps } from "../components/VoiceTranscript";
import { localized } from "../lib/i18n";
import { APP_PATH, REPOSITORY_URL } from "../lib/routes";
import { resolveAppearance } from "../lib/templates";
import { chatDemoFrame, chatDemoLength, type ChatDemoExchange } from "./chat-demo";
import { motionAllowed, useOnScreen } from "./motion";

/** The full write-up: what Chat does in each app, and what the relay needs for it. */
const CHAT_DOC_URL = `${REPOSITORY_URL}/blob/main/docs/chat.md`;

const SCRIPT: Record<"zh" | "en", ChatDemoExchange[]> = {
  zh: [
    {
      ask: "长途骑行前该检查什么？",
      answer: "胎压和胎纹、链条松紧和润滑、前后刹车、灯光和转向灯，还有油量。带上水，大约每 90 分钟停下来休息一次。"
    },
    { ask: "说短一点。", answer: "轮胎、链条、刹车、灯光、油量。每 90 分钟休息一次。" }
  ],
  en: [
    {
      ask: "What should I check before a long ride?",
      answer:
        "Tyre pressure and tread, chain tension and lube, both brakes, lights and indicators, and fuel. Pack water, and plan a stop every 90 minutes or so."
    },
    { ask: "Shorter, please.", answer: "Tyres, chain, brakes, lights, fuel. Stop every 90 minutes." }
  ]
};

const TICK_MS = 60;
const nothing = () => undefined;
const NO_FLAGS = { canFlagTurn: () => false, sendTurnFeedback: () => false };

/**
 * The app's own Chat card playing a scripted conversation. It is the real component, so the page shows what the
 * app shows; nothing in it can be used, and nothing is sent. It plays only while on screen, and with reduced
 * motion it shows the finished conversation.
 */
function ChatPreview() {
  const { language } = useLanguage();
  const lang = language === "en-US" ? "en" : "zh";
  const script = SCRIPT[lang];
  const length = chatDemoLength(script, lang);
  const frameRef = useRef<HTMLDivElement>(null);
  const onScreen = useOnScreen(frameRef, "0px", false);
  const [moving] = useState(motionAllowed);
  const [startedAt] = useState(() => Date.now());
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    if (!moving || !onScreen) return;
    const timer = window.setInterval(() => setElapsed((value) => (value + TICK_MS) % length), TICK_MS);
    return () => window.clearInterval(timer);
  }, [moving, onScreen, length]);

  const frame = chatDemoFrame(script, lang, moving ? elapsed : length, startedAt);
  const appearance = useMemo(() => resolveAppearance({}), []);
  const chat: ChatProps = {
    composer: { kind: "ready" },
    draft: frame.draft,
    onDraftChange: nothing,
    onSend: () => false,
    onSuggest: nothing,
    canStop: frame.canStop,
    onStop: nothing,
    turn: frame.turn,
    failed: [],
    notice: null,
    onRetry: nothing,
    canSpeak: true,
    speakingId: null,
    speechLoadingId: null,
    onSpeak: nothing,
    onClear: nothing
  };
  return (
    <div className="chatPreview" ref={frameRef} style={scopedTokens(appearance)} inert aria-hidden="true">
      <VoiceTranscript agent={{ transcript: frame.transcript, ...NO_FLAGS }} chat={chat} />
    </div>
  );
}

/** Chat: typing to the assistant on the web, iPhone and Android, shown with the app's own card. */
export function ChatSection() {
  const { language } = useLanguage();
  const say = (zh: string, en: string) => localized(language, zh, en);
  const points = [
    {
      title: say("网页、iPhone 和 Android 都一样", "The same on the web, iPhone and Android"),
      text: say(
        "你的话在右边，Max 的在左边，每条下面是名字和时间。跨天处有日期，一点就回到最新一条。空白的聊天会给出几个可以直接问的问题。",
        "Your words on the right, Max’s on the left, with the name and the time under each. A line marks each new day, and one tap brings you back to the newest message. An empty chat offers a few questions to begin with."
      )
    },
    {
      title: say("回答可以随时停下", "Stop an answer"),
      text: say(
        "Max 回答时，发送按钮变成停止按钮。已经写出的内容会留下，下一条消息可以马上发出。",
        "While Max is answering, the send button becomes a stop button. What it had written stays, and your next message can go out at once."
      )
    },
    {
      title: say("听一遍，或者复制", "Hear it, or copy it"),
      text: say(
        "每条回复下面有喇叭和复制按钮：喇叭用 Max 对话时的声音把回复读出来，复制按钮把整条回复放进剪贴板。",
        "Under each reply, a speaker reads it aloud in the voice Max talks with, and a copy button puts the whole reply on the clipboard."
      )
    },
    {
      title: say("只用你选的语言回答", "One language: the one you chose"),
      text: say(
        "在设置里选了中文，Max 就只用中文回答；选了英文，就只用英文，不管你用哪种语言打字或说话。没选时跟随浏览器或手机：中文系统用中文，其他用英文。",
        "Choose English in Settings and Max answers only in English; choose Chinese and it answers only in Chinese, whatever language you type or speak. Until you choose, it follows your browser or phone: Chinese for a Chinese system, English for any other."
      )
    },
    {
      title: say("安静，而且不挑语音后端", "Silent, and with any voice backend"),
      text: say(
        "免提关着时打字，不开麦克风，不出声，也不消耗语音分钟数。回答来自聊天模型，所以用哪个语音后端都可以。聊天记录只保存在你的设备上。",
        "With hands-free off, typing opens a text chat: no microphone, no sound, and no voice minutes used. A chat model answers, so it works whatever the voice backend is. The history is kept on your device."
      )
    },
    {
      title: say("网络不好时如实告诉你", "Honest when the network drops"),
      text: say(
        "手机连不上服务器时，聊天会直接说明并自动重试，服务器恢复后自己回来。没发出去的消息会留着，点一下就能重发。",
        "On the phones, when the server can’t be reached Chat says so and keeps trying, and comes back by itself when it answers. A message that didn’t go out stays where it is, with a tap to send it again."
      )
    }
  ];
  return (
    <section className="siteSection" aria-labelledby="chat">
      <header className="sectionHead" data-reveal="">
        <h2 id="chat">{say("聊天：不方便说话时就打字", "Chat: type when you can’t talk")}</h2>
        <p>
          {say(
            "同一个助手，用文字交流。网页版、iPhone 和 Android 应用里的聊天长得一样，用起来也一样。",
            "The same assistant, in writing. Chat looks and works the same in the web app and in the iPhone and Android apps."
          )}
        </p>
      </header>
      <div className="chatShowcase">
        <figure className="chatFigure" data-reveal="">
          <ChatPreview />
          <figcaption>
            {say(
              "应用里的聊天卡片，这里播放的是一段脚本对话，不会发送任何内容。",
              "The app’s own Chat card, playing a scripted conversation. Nothing here is sent."
            )}
          </figcaption>
        </figure>
        <ul className="chatPoints revealStagger" data-reveal="">
          {points.map((point) => (
            <li key={point.title}>
              <h3>{point.title}</h3>
              <p>{point.text}</p>
            </li>
          ))}
        </ul>
      </div>
      <p className="archMore updatesLinks" data-reveal="">
        <a className="siteButton secondary" href={APP_PATH}>
          {say("打开应用试试", "Try it in the app")}
        </a>
        <a className="siteButton quiet" href={CHAT_DOC_URL} rel="noreferrer noopener">
          {say("聊天是怎么工作的", "How Chat works")}
        </a>
      </p>
    </section>
  );
}
