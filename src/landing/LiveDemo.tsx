import { useEffect, useRef, useState } from "react";
import type { VoiceVisualizer } from "../../shared/agent";
import { VoiceAgent, VoiceAgentError } from "../../sdk/src/index";
import type { TranscriptItem, VoiceAgentStatus } from "../../sdk/src/index";
import { useLanguage } from "../components/LanguageToggle";
import { SiteMark } from "../components/SiteMark";
import { scopedTokens } from "../components/studio/AssistantPreview";
import { VisorVisual } from "../components/VisorVisual";
import { localized } from "../lib/i18n";
import { APP_PATH, REPOSITORY_URL } from "../lib/routes";
import { resolveAppearance } from "../lib/templates";

/** Why a conversation ended, or did not start. */
type Outcome =
  | "over"
  | "time-up"
  | "quiet"
  | "mic-refused"
  | "mic-missing"
  | "mic-failed"
  | "unsupported"
  | "visitor-used"
  | "day-used"
  | "busy"
  | "too-many"
  | "unavailable"
  | "lost";

/** The relay's own reasons (server/public-demo.ts), from its answer or from the close of a connection. */
const REFUSALS: ReadonlySet<string> = new Set<Outcome>(["visitor-used", "day-used", "busy", "too-many", "unavailable"]);

/** Outcomes a second try can change. The others need another day, another browser or an account. */
const WORTH_ANOTHER_TRY: ReadonlySet<Outcome> = new Set<Outcome>([
  "over",
  "quiet",
  "mic-refused",
  "mic-missing",
  "mic-failed",
  "busy",
  "too-many",
  "lost"
]);

/** Captions on screen: the last few lines, as in the scripted preview. */
const CAPTIONS = 4;
/** The relay ends the conversation. If the word does not arrive, the page does, this long after. */
const OVERTIME_MS = 4000;

type Say = (zh: string, en: string) => string;

function outcomeText(say: Say, outcome: Outcome): { title: string; detail: string } {
  switch (outcome) {
    case "over":
      return {
        title: say("对话结束了", "The conversation is over"),
        detail: say(
          "麦克风已关闭。登录后可以一直聊，也可以自己部署一个。",
          "The microphone is off. Sign in to keep talking, or host your own."
        )
      };
    case "time-up":
      return {
        title: say("时间到了", "Time is up"),
        detail: say(
          "麦克风已关闭。登录后可以接着聊，也可以自己部署一个。",
          "The microphone is off. Sign in to keep talking, or host your own."
        )
      };
    case "quiet":
      return {
        title: say("对话已断开", "The conversation was closed"),
        detail: say("服务器有一会儿没有收到声音。", "The server had heard nothing for a while.")
      };
    case "mic-refused":
      return {
        title: say("麦克风没有获得许可", "The microphone was not allowed"),
        detail: say(
          "请在地址栏旁的网站设置里允许使用麦克风，然后再试一次。",
          "Allow the microphone in the site settings next to the address bar, then try again."
        )
      };
    case "mic-missing":
      return {
        title: say("没有找到麦克风", "No microphone was found"),
        detail: say("请接上麦克风，然后再试一次。", "Connect one, then try again.")
      };
    case "mic-failed":
      return {
        title: say("麦克风打不开", "The microphone could not be opened"),
        detail: say(
          "可能有别的应用正在使用它。关掉那个应用，然后再试一次。",
          "Another app may be using it. Close that app, then try again."
        )
      };
    case "unsupported":
      return {
        title: say("这个浏览器不能进行语音对话", "This browser cannot hold a voice conversation"),
        detail: say(
          "请用新版 Chrome、Edge、Safari 或 Firefox，并通过 https 打开本页。",
          "Use a recent Chrome, Edge, Safari or Firefox, and open this page over https."
        )
      };
    case "visitor-used":
      return {
        title: say("你今天的试用时间用完了", "You have used today's demo time"),
        detail: say(
          "明天可以再来。登录后可以接着聊，也可以自己部署一个。",
          "Come back tomorrow, sign in to keep talking, or host your own."
        )
      };
    case "day-used":
      return {
        title: say("今天的试用名额用完了", "Today's demo time is used up"),
        detail: say(
          "所有访客共用的时间已经用完，明天会恢复。",
          "The time all visitors share is gone for today. It comes back tomorrow."
        )
      };
    case "busy":
      return {
        title: say("线路正忙", "All lines are busy"),
        detail: say("请过一分钟再试。", "Try again in a minute.")
      };
    case "too-many":
      return {
        title: say("试得太频繁了", "Too many tries"),
        detail: say("请等一分钟再试。", "Wait a minute, then try again.")
      };
    case "unavailable":
      return {
        title: say("现在不能试用", "The demo is not available right now"),
        detail: say("请稍后再来。脚本演示仍然可以看。", "Please come back later. The scripted demo still works.")
      };
    case "lost":
      return {
        title: say("连接断开了", "The connection was lost"),
        detail: say("请检查网络，然后再试一次。", "Check your network, then try again.")
      };
  }
}

/** A conversation that could not start, with what to tell the visitor. */
class Refused extends Error {
  constructor(readonly outcome: Outcome) {
    super(outcome);
  }
}

function microphoneOutcome(error: unknown): Outcome {
  const name = error && typeof error === "object" && "name" in error ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "mic-refused";
  if (name === "NotSupportedError" || name === "TypeError") return "unsupported";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "mic-missing";
  return "mic-failed";
}

async function demoToken(signal: AbortSignal): Promise<{ token: string; seconds: number }> {
  const response = await fetch("/v1/demo-session", { method: "POST", signal });
  const body = (await response.json().catch(() => null)) as {
    token?: string;
    seconds?: number;
    reason?: string;
  } | null;
  if (response.ok && body?.token && body.seconds) return { token: body.token, seconds: body.seconds };
  throw new Refused(body?.reason && REFUSALS.has(body.reason) ? (body.reason as Outcome) : "unavailable");
}

type Snapshot = {
  status: VoiceAgentStatus;
  captions: readonly TranscriptItem[];
  level: number;
  /** Once it is connected: how long it may last, and when the relay ends it. */
  limit?: { seconds: number; endsAt: number };
  outcome?: Outcome;
};

/** One conversation, from opening the microphone to closing it. */
class Conversation {
  private readonly abort = new AbortController();
  private readonly probe: MediaStreamTrack[] = [];
  private agent?: VoiceAgent;
  private overtime?: number;
  private seconds = 0;
  private over = false;

  constructor(
    private readonly language: string,
    private readonly audioContext: AudioContext | undefined,
    private readonly update: (change: Partial<Snapshot>) => void,
    private readonly onOver: () => void
  ) {}

  async run(): Promise<void> {
    try {
      if (!this.audioContext || !window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        throw new Refused("unsupported");
      }
      // The microphone first: while the browser asks for it, nobody's minute runs. It stays open until the SDK has
      // its own, so that the browser does not ask twice.
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true }).catch((error: unknown) => {
        throw new Refused(microphoneOutcome(error));
      });
      this.probe.push(...stream.getTracks());
      if (this.over) return this.releaseProbe();
      const { token, seconds } = await demoToken(this.abort.signal);
      if (this.over) return;
      this.seconds = seconds;
      await this.connect(token, this.audioContext);
      this.releaseProbe();
    } catch (error) {
      if (error instanceof Refused) this.end(error.outcome);
      else if (error instanceof VoiceAgentError && error.code === "microphone")
        this.end(microphoneOutcome(error.cause));
      else this.end("lost");
    }
  }

  private connect(token: string, audioContext: AudioContext): Promise<void> {
    const agent = new VoiceAgent({
      url: window.location.origin,
      token,
      language: this.language,
      audioContext,
      // The page's Content-Security-Policy refuses the SDK's blob: copy.
      workletUrl: "/pcm-worklet.js",
      // The token is spent: a dropped line takes a new one, and what is left of the minute.
      autoReconnect: false
    });
    this.agent = agent;
    agent.on("status", (status) => this.update({ status }));
    agent.on("transcript", ({ transcript }) => this.update({ captions: transcript.slice(-CAPTIONS) }));
    agent.on("level", ({ mic, output }) => {
      // In steps, so that the page is drawn again only when there is something to see.
      this.update({ level: Math.round(Math.max(mic, output) * 25) / 25 });
    });
    agent.on("open", () => {
      this.update({ limit: { seconds: this.seconds, endsAt: Date.now() + this.seconds * 1000 } });
      this.overtime = window.setTimeout(() => this.end("time-up"), this.seconds * 1000 + OVERTIME_MS);
    });
    agent.on("ended", ({ reason }) =>
      this.end(reason === "max_duration" ? "time-up" : reason === "idle" ? "quiet" : "over")
    );
    agent.on("close", ({ reason }) => this.end(REFUSALS.has(reason) ? (reason as Outcome) : "lost"));
    return agent.start();
  }

  private releaseProbe(): void {
    for (const track of this.probe.splice(0)) track.stop();
  }

  end(outcome: Outcome): void {
    if (this.over) return;
    this.over = true;
    this.abort.abort();
    window.clearTimeout(this.overtime);
    this.releaseProbe();
    this.agent?.destroy();
    this.update({ outcome, level: 0 });
    this.onOver();
  }
}

/** The status as the Visor draws it. */
function visorState(status: VoiceAgentStatus, over: boolean) {
  if (over) {
    return { connected: false, listening: false, turnState: "idle" as const, sessionState: "inactive" as const };
  }
  if (status === "idle" || status === "connecting" || status === "closed" || status === "error") {
    return { connected: false, listening: false, turnState: "idle" as const, sessionState: "starting" as const };
  }
  return { connected: true, listening: true, turnState: status === "ready" ? ("listening" as const) : status };
}

/** Whole seconds left of the conversation, undefined before it is connected. */
function useSecondsLeft(limit: Snapshot["limit"], over: boolean): number | undefined {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!limit || over) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [limit, over]);
  if (!limit) return undefined;
  // Not more than there is: until the first tick, `now` is from before the connection.
  return Math.min(limit.seconds, Math.max(0, Math.ceil((limit.endsAt - now) / 1000)));
}

/**
 * A real conversation with the relay's assistant, in the place of the
 * scripted preview and in the same look. It starts when it is mounted, and
 * ends with the button, when the relay says so, or when the page is left.
 */
export function LiveDemo({
  template,
  visualizer,
  audioContext,
  onOver,
  onAgain,
  onClose
}: {
  template: string;
  visualizer: VoiceVisualizer;
  audioContext?: AudioContext;
  onOver: () => void;
  onAgain: () => void;
  onClose: () => void;
}) {
  const { language } = useLanguage();
  const say: Say = (zh, en) => localized(language, zh, en);
  const [state, setState] = useState<Snapshot>({ status: "idle", captions: [], level: 0 });
  const conversation = useRef<Conversation | undefined>(undefined);
  const endButton = useRef<HTMLButtonElement>(null);
  const message = useRef<HTMLDivElement>(null);
  // The conversation keeps the language it started in, also when the page is switched over.
  const [spoken] = useState(language === "en-US" ? "en" : "zh");
  const over = state.outcome !== undefined;
  const left = useSecondsLeft(state.limit, over);

  useEffect(() => {
    const current = new Conversation(
      spoken,
      audioContext,
      (change) => setState((before) => ({ ...before, ...change })),
      onOver
    );
    conversation.current = current;
    // After the effects of this commit: React's development build mounts everything twice, and the first of the
    // two must not ask for a token.
    let started = false;
    const timer = window.setTimeout(() => {
      started = true;
      void current.run();
    });
    const leave = () => {
      if (started) current.end("over");
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") leave();
    };
    window.addEventListener("pagehide", leave);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pagehide", leave);
      document.removeEventListener("visibilitychange", onVisibility);
      leave();
    };
    // One conversation for each mount: a new one is a new key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    (over ? message : endButton).current?.focus();
  }, [over]);

  const appearance = resolveAppearance({ relayTemplate: template });
  const visor = visorState(state.status, over);
  const end = state.outcome ? outcomeText(say, state.outcome) : null;
  // Read aloud once each; the countdown and the captions are not.
  const announcement = over
    ? ""
    : left === undefined
      ? say("正在连接…", "Connecting…")
      : left <= 10
        ? say("还剩 10 秒", "10 seconds left")
        : say("已接通，请说话", "Connected. Go ahead and talk.");

  return (
    <div
      className="assistantPreview liveDemo"
      style={scopedTokens(appearance)}
      data-template={appearance.template.id}
      role="group"
      aria-label={say("和 Max 的对话", "Conversation with Max")}
    >
      <div className="previewTopbar">
        <span className="previewBrand">
          <SiteMark />
          <strong>Max</strong>
        </span>
        {over ? null : (
          <span
            className="liveDemoTime"
            role="timer"
            aria-live="off"
            aria-label={left === undefined ? undefined : say(`还剩 ${left} 秒`, `${left} seconds left`)}
            data-low={left !== undefined && left <= 10 ? "" : undefined}
          >
            {left === undefined
              ? say("正在连接…", "Connecting…")
              : `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`}
          </span>
        )}
      </div>
      <div className="previewLens">
        <VisorVisual {...visor} voiceLevel={state.level} visualizer={visualizer} />
      </div>
      <p className="visuallyHidden" aria-live="polite">
        {announcement}
      </p>
      {state.captions.length || !over ? (
        <ol className="previewCaptions" aria-label={say("字幕", "Captions")}>
          {state.captions.map((line) => (
            <li key={line.id} className={line.role === "user" ? "wearer" : undefined}>
              <span>{line.role === "user" ? say("你", "You") : "Max"}</span>
              {line.text}
            </li>
          ))}
        </ol>
      ) : null}
      {end ? (
        <div className="liveDemoEnd">
          <div ref={message} tabIndex={-1}>
            <strong>{end.title}</strong>
            <p>{end.detail}</p>
          </div>
          <div className="liveDemoActions">
            {WORTH_ANOTHER_TRY.has(state.outcome!) ? (
              <button type="button" className="siteButton" onClick={onAgain}>
                {state.outcome === "over" ? say("再聊一次", "Talk again") : say("再试一次", "Try again")}
              </button>
            ) : null}
            <a className="siteButton secondary" href={APP_PATH}>
              {say("登录", "Sign in")}
            </a>
            <a className="siteButton secondary" href={REPOSITORY_URL} rel="noreferrer noopener">
              {say("自己部署", "Host your own")}
            </a>
            <button type="button" className="siteButton quiet" onClick={onClose}>
              {say("回到脚本演示", "Back to the scripted demo")}
            </button>
          </div>
        </div>
      ) : (
        <div className="liveDemoActions">
          <button
            ref={endButton}
            type="button"
            className="siteButton secondary"
            onClick={() => conversation.current?.end("over")}
          >
            {say("结束对话", "End the conversation")}
          </button>
        </div>
      )}
    </div>
  );
}
