import { Microphone } from "@phosphor-icons/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { AgentHealth, VoiceVisualizer } from "../../shared/agent";
import { useLanguage } from "../components/LanguageToggle";
import { localized } from "../lib/i18n";
import type { LiveDemo } from "./LiveDemo";

/** A conversation without an account that this relay offers on its homepage (PUBLIC_DEMO=on). */
export type DemoOffer = {
  /** The longest it can be. */
  seconds: number;
  /** Where the server sends the visitor's voice: to a speech service (by name), to the several a pipeline is made
   *  of, to models on the owner's own hardware, or, with the scripted backend, nowhere. */
  hears?: { service: string } | "services" | "own-models";
};

export function demoOffer(health: AgentHealth | null): DemoOffer | undefined {
  if (!health?.demo) return undefined;
  const backend = health.voice?.providers.find((provider) => provider.id === health.voice?.active);
  const seconds = health.demo.seconds;
  if (!backend || backend.kind === "demo") return { seconds };
  if (backend.local) return { seconds, hears: "own-models" };
  return { seconds, hears: backend.kind === "pipeline" ? "services" : { service: backend.label } };
}

/** Said beside the button, before the microphone is asked for. */
function whereVoiceGoes(say: (zh: string, en: string) => string, { hears }: DemoOffer): string {
  if (hears === "own-models") {
    return say(
      "你的声音会发到本站服务器，由站长自己运行的模型回答。",
      "Your voice goes to this site's server and is answered by models its operator runs."
    );
  }
  if (hears === "services") {
    return say(
      "你的声音会发到本站服务器，再由它发给所用的语音和对话服务来回答。",
      "Your voice goes to this site's server, which uses outside speech and chat services to answer."
    );
  }
  if (hears) {
    return say(
      `你的声音会发到本站服务器，再由它发给 ${hears.service} 来回答。`,
      `Your voice goes to this site's server, which sends it to ${hears.service} for the answer.`
    );
  }
  return say("你的声音会发到本站服务器。", "Your voice goes to this site's server.");
}

type Live = { key: number; Panel: typeof LiveDemo; audioContext?: AudioContext };

/** Made inside the click: a browser lets a page play sound only from there. Undefined where there is none. */
function openAudio(): AudioContext | undefined {
  try {
    return new AudioContext();
  } catch {
    return undefined;
  }
}

/**
 * The demo's screen: the scripted preview (`children`) with a button that
 * starts a real conversation in its place. The conversation, and the SDK that
 * runs it, are a chunk of their own that only the button loads.
 */
export function DemoStage({
  offer,
  template,
  visualizer,
  onLive,
  children
}: {
  offer: DemoOffer;
  template: string;
  visualizer: VoiceVisualizer;
  /** A conversation has taken the preview's place, or given it back. */
  onLive: (live: boolean) => void;
  children: ReactNode;
}) {
  const { language } = useLanguage();
  const say = (zh: string, en: string) => localized(language, zh, en);
  const [live, setLive] = useState<Live | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const audio = useRef<AudioContext | undefined>(undefined);
  const button = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);
  const returning = useRef(false);

  const closeAudio = () => {
    void audio.current?.close().catch(() => undefined);
    audio.current = undefined;
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      closeAudio();
    };
  }, []);

  // Back from a conversation, the keyboard is where it started.
  useEffect(() => {
    if (live || !returning.current) return;
    returning.current = false;
    button.current?.focus();
  }, [live]);

  const isLive = live !== null;
  useEffect(() => {
    onLive(isLive);
    return () => onLive(false);
  }, [isLive, onLive]);

  const start = async () => {
    if (loading) return;
    closeAudio();
    audio.current = openAudio();
    setFailed(false);
    setLoading(true);
    try {
      const { LiveDemo: Panel } = await import("./LiveDemo");
      if (!mounted.current) return;
      setLive((previous) => ({ key: (previous?.key ?? 0) + 1, Panel, audioContext: audio.current }));
    } catch {
      closeAudio();
      if (mounted.current) setFailed(true);
    } finally {
      if (mounted.current) setLoading(false);
    }
  };

  if (live) {
    return (
      <live.Panel
        key={live.key}
        template={template}
        visualizer={visualizer}
        audioContext={live.audioContext}
        onOver={closeAudio}
        onAgain={() => void start()}
        onClose={() => {
          returning.current = true;
          setLive(null);
        }}
      />
    );
  }
  return (
    <div className="demoStage">
      <div className="demoTalk">
        <button ref={button} type="button" className="siteButton" aria-busy={loading} onClick={() => void start()}>
          <Microphone size={20} weight="fill" aria-hidden="true" />
          {loading ? say("正在打开…", "Opening…") : say("和 Max 说话", "Talk to Max")}
        </button>
        <p>
          {whereVoiceGoes(say, offer)}
          {say("本站不录音，也不保存对话文字。", " This site makes no recording and keeps no transcript.")}
        </p>
        {failed ? (
          <p className="demoTalkError" role="alert">
            {say("没能打开，请检查网络后再试一次。", "It could not be opened. Check your connection, then try again.")}
          </p>
        ) : null}
      </div>
      {children}
    </div>
  );
}
