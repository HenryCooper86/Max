/**
 * Generators for the Studio's "Where it runs" tab: the files and steps for putting a Max Cloud project on a phone
 * app, a Linux board, a microcontroller, a phone line or the person's own server. Pure, so they can be tested
 * without a browser.
 *
 * Nothing secret is ever written: keys and tokens are placeholders such as <OPENAI_API_KEY>. The draft's model key
 * and the project key are never read here.
 */
import { CLOUD_VOICES, studioToolParameters } from "../../../shared/cloud-studio";
import { frameworkSnippets } from "./install-snippets";
import type { StudioDraft } from "./types";

export type Scenario = "website" | "app" | "board" | "mcu" | "phone" | "server";
export type Host = "cloud" | "self";
export type Engine = "openai" | "gemini" | "grok" | "doubao" | "pipeline" | "offline";
export type Speaker = "sealed" | "open" | "bone" | "loudspeaker";
export type Hardware = {
  echoCancellation: boolean;
  noiseSuppression: boolean;
  microphones: number;
  speaker: Speaker;
};
export type Telephony = "twilio" | "telnyx";
export type Bilingual = { zh: string; en: string };
export type RunChoice = {
  scenario: Scenario;
  host: Host;
  engine: Engine;
  hardware: Hardware;
  telephony: Telephony;
};
type FileLanguage = "json" | "dotenv" | "bash" | "cpp" | "swift" | "kotlin" | "html" | "text";
export type GeneratedFile = { name: string; language: FileLanguage; content: string; note?: Bilingual };
export type RunPlan = { files: GeneratedFile[]; steps: Bilingual[]; warnings: Bilingual[] };
export type RunInput = { draft: StudioDraft; origin: string; publicId: string };

const b = (zh: string, en: string): Bilingual => ({ zh, en });

export const SCENARIOS: readonly { id: Scenario; title: Bilingual; blurb: Bilingual; hosts: readonly Host[] }[] = [
  {
    id: "website",
    title: b("网站", "Website"),
    blurb: b(
      "在你的网页上放一个语音按钮，访客点一下就能和它说话。",
      "Put a talk button on your web page. Visitors click it and speak."
    ),
    hosts: ["cloud"]
  },
  {
    id: "app",
    title: b("手机应用", "Phone app"),
    blurb: b("把它放进你的 iPhone 或安卓应用里。", "Put it inside your iPhone or Android app."),
    hosts: ["cloud", "self"]
  },
  {
    id: "board",
    title: b("Linux 开发板", "Linux board"),
    blurb: b(
      "在树莓派这类带麦克风和喇叭的小电脑上运行。",
      "Run it on a small computer with a microphone and speaker, like a Raspberry Pi."
    ),
    hosts: ["cloud", "self"]
  },
  {
    id: "mcu",
    title: b("单片机", "Microcontroller"),
    blurb: b(
      "在 ESP32-S3 这类很小的芯片上运行，适合做玩具和小设备。",
      "Run it on a tiny chip like the ESP32-S3, for toys and small gadgets."
    ),
    hosts: ["cloud", "self"]
  },
  {
    id: "phone",
    title: b("电话", "Phone calls"),
    blurb: b("让人打一个电话号码，直接和它通话。", "Let people call a phone number and talk to it."),
    hosts: ["self"]
  },
  {
    id: "server",
    title: b("我自己的服务器", "My own server"),
    blurb: b(
      "在你自己的机器上运行整套服务，可以联网，也可以完全离线。",
      "Run the whole thing on your own machine, online or fully offline."
    ),
    hosts: ["self"]
  }
];

export const ENGINES: readonly {
  id: Engine;
  kind: "live" | "pipeline" | "offline";
  title: Bilingual;
  blurb: Bilingual;
}[] = [
  {
    id: "openai",
    kind: "live",
    title: b("OpenAI 实时语音", "OpenAI Realtime"),
    blurb: b("一个模型直接听和说，回答最快。", "One model listens and speaks directly, so replies come fastest.")
  },
  {
    id: "gemini",
    kind: "live",
    title: b("Gemini 实时语音", "Gemini Live"),
    blurb: b(
      "Google 的实时语音，同样一个模型直接听和说。",
      "Google's live voice, also one model that listens and speaks."
    )
  },
  {
    id: "grok",
    kind: "live",
    title: b("Grok 语音", "Grok Voice"),
    blurb: b("xAI 的实时语音，一个模型直接听和说。", "xAI's live voice, one model that listens and speaks.")
  },
  {
    id: "doubao",
    kind: "live",
    title: b("豆包实时对话", "Doubao Realtime"),
    blurb: b(
      "字节跳动的实时语音，中文最强，但不能调用工具。",
      "ByteDance's live voice. Best at Chinese, but it cannot use tools."
    )
  },
  {
    id: "pipeline",
    kind: "pipeline",
    title: b("分步语音", "Step by step"),
    blurb: b(
      "先转成文字，再让聊天模型回答，最后念出来。可以自由搭配，通常更省钱。",
      "Turns speech into text, lets a chat model answer, then reads it out. Mix and match; usually cheaper."
    )
  },
  {
    id: "offline",
    kind: "offline",
    title: b("完全离线", "Fully offline"),
    blurb: b(
      "所有模型都在你自己的机器上运行，声音不会离开你的网络。",
      "Every model runs on your own machine, and no audio leaves your network."
    )
  }
];

export const DEFAULT_HARDWARE: Record<"board" | "mcu", Hardware> = {
  board: { echoCancellation: false, noiseSuppression: false, microphones: 1, speaker: "loudspeaker" },
  mcu: { echoCancellation: false, noiseSuppression: false, microphones: 1, speaker: "loudspeaker" }
};

export const GLOSSARY: readonly { id: string; term: Bilingual; plain: Bilingual }[] = [
  {
    id: "live",
    term: b("实时语音", "Live voice"),
    plain: b(
      "一个模型同时负责听和说，不用中间转成文字，所以回答很快。",
      "One model does the listening and the speaking, with no text step in between, so it answers fast."
    )
  },
  {
    id: "pipeline",
    term: b("分步语音", "Step by step (pipeline)"),
    plain: b(
      "先把声音转成文字，再让聊天模型想，最后把回答念出来。每一步都可以换成不同的服务。",
      "First the sound becomes text, then a chat model thinks, then the answer is read out. You can swap each step."
    )
  },
  {
    id: "stt",
    term: b("听写 (STT/ASR)", "Speech to text (STT/ASR)"),
    plain: b("把你说的话变成文字。", "Turns what you say into written words.")
  },
  {
    id: "tts",
    term: b("朗读 (TTS)", "Text to speech (TTS)"),
    plain: b("把文字变成说出来的声音。", "Turns written words into a spoken voice.")
  },
  {
    id: "llm",
    term: b("聊天模型 (LLM)", "Chat model (LLM)"),
    plain: b("负责理解问题并想出回答的那个 AI。", "The AI that understands the question and works out the answer.")
  },
  {
    id: "vad",
    term: b("判断说完了 (VAD)", "Turn detection (VAD)"),
    plain: b(
      "判断你是不是已经说完，好让它开口回答。",
      "Works out when you have finished talking, so it knows when to answer."
    )
  },
  {
    id: "barge-in",
    term: b("打断", "Barge-in"),
    plain: b("它正在说话时你插嘴，它会马上停下来听你说。", "When you talk over it, it stops and listens to you.")
  },
  {
    id: "aec",
    term: b("回声消除 (AEC)", "Echo cancellation (AEC)"),
    plain: b(
      "去掉喇叭传进麦克风的声音，这样它不会把自己的声音当成你在说话。",
      "Removes the speaker's sound from the microphone, so it does not mistake its own voice for you."
    )
  },
  {
    id: "ns",
    term: b("降噪 (ANC/NS)", "Noise suppression (ANC/NS)"),
    plain: b(
      "压低风扇、马路这类背景噪音，让人声更清楚。",
      "Turns down background noise like fans and traffic, so your voice is clearer."
    )
  },
  {
    id: "wake-word",
    term: b("唤醒词", "Wake word"),
    plain: b("先喊它的名字，它才会回答。", "It only answers after you say its name.")
  },
  {
    id: "offline",
    term: b("本地 / 离线", "Local / offline"),
    plain: b(
      "模型运行在你自己的机器上，不需要联网，声音也不会发给别人。",
      "The models run on your own machine. No internet is needed and no audio is sent to anyone."
    )
  },
  {
    id: "token",
    term: b("会话令牌", "Session token"),
    plain: b(
      "一张很快过期的临时通行证。设备拿它来通话，真正的密钥就不用放在设备上。",
      "A short-lived pass. Devices use it to talk, so your real secret never has to sit on the device."
    )
  }
];

/** Browsers drop or replace a leading dot in a download's name, so ".env" is saved as "env.txt" and renamed by hand. */
export function downloadName(name: string): string {
  return name.startsWith(".") ? `${name.replace(/^\.+/, "") || "file"}.txt` : name;
}

export function hostFor(scenario: Scenario, wanted: Host): Host {
  if (scenario === "website") return "cloud";
  if (scenario === "phone" || scenario === "server") return "self";
  return wanted;
}

export function recommendEngine(answers: { offline: boolean; chinese: boolean; priority: "speed" | "cost" }): {
  engine: Engine;
  reason: Bilingual;
} {
  if (answers.offline) {
    return {
      engine: "offline",
      reason: b(
        "你想完全离线，所以所有模型都放在你自己的机器上运行。",
        "You want it fully offline, so every model runs on your own machine."
      )
    };
  }
  if (answers.chinese) {
    return {
      engine: "doubao",
      reason: b(
        "豆包的中文最好；它不能调用工具，需要工具时请改用分步语音。",
        "Doubao is the strongest at Chinese. It cannot use tools, so pick step by step if you need them."
      )
    };
  }
  if (answers.priority === "speed") {
    return {
      engine: "openai",
      reason: b(
        "OpenAI 实时语音一个模型直接听和说，回答最快。",
        "OpenAI Realtime listens and speaks in one model, so it answers fastest."
      )
    };
  }
  return {
    engine: "pipeline",
    reason: b(
      "分步语音可以自由搭配每一步，通常最省钱。",
      "Step by step lets you choose each step, and is usually the cheapest."
    )
  };
}

function trimOrigin(origin: string): string {
  return origin.replace(/\/+$/, "");
}

function originParts(origin: string): { host: string; port: number; tls: boolean } {
  try {
    const url = new URL(trimOrigin(origin));
    const tls = url.protocol === "https:";
    return { host: url.hostname, port: url.port ? Number(url.port) : tls ? 443 : 80, tls };
  } catch {
    return { host: "<YOUR_RELAY_HOST>", port: 443, tls: true };
  }
}

/** The relay's /agent address for a Max Cloud origin: https becomes wss. */
function cloudRelayUrl(origin: string): string {
  const { host, port, tls } = originParts(origin);
  const defaultPort = tls ? 443 : 80;
  return `${tls ? "wss" : "ws"}://${host}${port === defaultPort ? "" : `:${port}`}/agent`;
}

const LOCAL_MODEL = "qwen3:8b";
const WEARABLE = new Set<Scenario>(["board", "mcu"]);

/**
 * The self-hosted relay replaces `${NAME}` in a tool's URL with its own environment variable (server/tools/webhook.ts),
 * and that has no escape syntax. A URL from the Studio is the author's text, not a template, so a `${` in it is
 * written as `%24{` and stays literal: it can never read the relay's secrets.
 */
function literalUrl(url: string): string {
  return url.replace(/\$\{/g, "%24{");
}

/** True when a tool's URL had a `${` that had to be escaped. */
function toolUrlsEscaped(draft: StudioDraft): boolean {
  return draft.studio.tools.some((tool) => tool.url !== literalUrl(tool.url));
}

export function selfHostedConfig(draft: StudioDraft, scenario: Scenario): Record<string, unknown> {
  const name = draft.assistantName.trim().slice(0, 24).trim() || "Assistant";
  const language = draft.studio.language.trim().toLowerCase();
  const config: Record<string, unknown> = {
    name,
    device: WEARABLE.has(scenario) ? "wearable" : "app",
    // A Max Cloud project has no wake word: it answers whoever talks to it.
    wakeWord: false,
    languages: [language || "en"]
  };
  if (language) config.strictLanguages = false;
  const instructions = draft.instructions.trim();
  if (instructions) config.instructions = instructions;
  const greeting = draft.greeting.trim();
  if (greeting) config.greeting = greeting;
  const knowledge = draft.studio.knowledge.trim();
  if (knowledge) config.knowledge = { text: knowledge };
  if (draft.studio.tools.length > 0) {
    config.tools = draft.studio.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: studioToolParameters(tool),
      webhook: { url: literalUrl(tool.url), secret: "${WEBHOOK_SECRET}" }
    }));
  }
  // A project's flow is stored as the relay's own `agents` (server/cloud/flow.ts), so it goes in as it is.
  if (draft.studio.flow.length > 0) config.agents = draft.studio.flow;
  return config;
}

function commentLines(text: string): string {
  return text
    .split("\n")
    .map((line) => `# ${line}`)
    .join("\n");
}

function engineBlock(engine: Engine): string {
  switch (engine) {
    case "openai":
      return [
        commentLines("Your OpenAI API key: platform.openai.com/api-keys"),
        "VOICE_PROVIDER=openai",
        "OPENAI_API_KEY=<OPENAI_API_KEY>"
      ].join("\n");
    case "gemini":
      return [
        commentLines("Your Gemini API key, from Google AI Studio: aistudio.google.com/apikey"),
        "VOICE_PROVIDER=gemini",
        "GEMINI_API_KEY=<GEMINI_API_KEY>"
      ].join("\n");
    case "grok":
      return [commentLines("Your xAI API key: console.x.ai"), "VOICE_PROVIDER=grok", "XAI_API_KEY=<XAI_API_KEY>"].join(
        "\n"
      );
    case "doubao":
      return [
        commentLines("Your Doubao speech API key, from the Volcano Engine speech console."),
        "VOICE_PROVIDER=doubao",
        "DOUBAO_API_KEY=<DOUBAO_API_KEY>",
        "DOUBAO_RESOURCE_ID=volc.speech.dialog",
        "DOUBAO_AGENT_WS_URL=wss://openspeech.bytedance.com/api/v3/realtime/dialogue"
      ].join("\n");
    case "pipeline":
      return [
        commentLines(
          "Step by step: listening, thinking and speaking are three OpenAI-compatible services.\nThis one key is used for all three. Get it at platform.openai.com/api-keys, or point each step\nat another vendor with PIPELINE_STT_BASE_URL, PIPELINE_LLM_BASE_URL and PIPELINE_TTS_BASE_URL."
        ),
        "VOICE_PROVIDER=pipeline",
        "OPENAI_API_KEY=<OPENAI_API_KEY>",
        "PIPELINE_STT_MODEL=whisper-1",
        "PIPELINE_LLM_MODEL=gpt-4o-mini",
        "PIPELINE_TTS_MODEL=gpt-4o-mini-tts"
      ].join("\n");
    case "offline":
      return [
        commentLines(
          "Fully offline: Max Speech listens and speaks, Ollama thinks. Both run in the compose network\n(docker-compose.local-voice.yml), so the relay reaches them by service name."
        ),
        "VOICE_PROVIDER=max-speech",
        commentLines("Make a key for the speech server: openssl rand -hex 24 (use the same value on both lines)."),
        "SPEECH_API_KEY=<SPEECH_API_KEY>",
        "MAX_SPEECH_API_KEY=<SPEECH_API_KEY>",
        "MAX_SPEECH_URL=ws://max-speech:8790/v1/speech/session",
        commentLines("The chat model: the one you pull into Ollama."),
        "LOCAL_LLM_BASE_URL=http://ollama:11434/v1",
        `LOCAL_LLM_MODEL=${LOCAL_MODEL}`
      ].join("\n");
  }
}

function telephonyBlock(telephony: Telephony): string {
  if (telephony === "telnyx") {
    return [
      commentLines("Phone calls through Telnyx."),
      commentLines("A secret you make up, at least 16 letters and digits: openssl rand -hex 24"),
      "TELNYX_WEBHOOK_SECRET=<TELNYX_WEBHOOK_SECRET>",
      commentLines("Your account's public key, from the Telnyx portal."),
      "TELNYX_PUBLIC_KEY=<TELNYX_PUBLIC_KEY>",
      commentLines("The address people reach your relay at, over HTTPS."),
      "TELEPHONY_PUBLIC_URL=https://<YOUR_PUBLIC_RELAY>",
      commentLines("Behind a reverse proxy the relay must trust it."),
      "RELAY_TRUST_PROXY=on"
    ].join("\n");
  }
  return [
    commentLines("Phone calls through Twilio."),
    commentLines("Your Twilio auth token, from the Twilio console."),
    "TWILIO_AUTH_TOKEN=<TWILIO_AUTH_TOKEN>",
    commentLines("The address Twilio reaches your relay at, over HTTPS."),
    "TELEPHONY_PUBLIC_URL=https://<YOUR_PUBLIC_RELAY>",
    commentLines("Behind a reverse proxy the relay must trust it."),
    "RELAY_TRUST_PROXY=on",
    commentLines("Only to transfer calls or call people: your Twilio account SID and the number calls come from."),
    "# TWILIO_ACCOUNT_SID=<TWILIO_ACCOUNT_SID>",
    "# TWILIO_PHONE_NUMBER=<TWILIO_PHONE_NUMBER>"
  ].join("\n");
}

export function envFile(choice: RunChoice): string {
  const parts: string[] = [
    engineBlock(choice.engine),
    [
      commentLines("The assistant file next to this one, as the relay's container sees it."),
      "ASSISTANT_CONFIG=/app/assistant.config.json"
    ].join("\n"),
    [
      commentLines(
        "The relay's secret. Make one: openssl rand -hex 32\nDevices and your own server send it. Never put it in a web page."
      ),
      "RELAY_AUTH_TOKEN=<RELAY_AUTH_TOKEN>"
    ].join("\n")
  ];
  // Not in front of a Whisper-type recogniser, which makes more mistakes on what is left of the voice than in the noise.
  const transcribes = choice.engine === "pipeline" || choice.engine === "offline";
  if (WEARABLE.has(choice.scenario) && !choice.hardware.noiseSuppression && !transcribes) {
    parts.push(
      [
        commentLines("Your device does not clean up its microphone, so the relay does it (RNNoise)."),
        "NOISE_SUPPRESSION=on"
      ].join("\n")
    );
  } else if (choice.scenario === "phone") {
    parts.push([commentLines("Clean up the audio of phone calls."), "NOISE_SUPPRESSION=phone"].join("\n"));
  }
  if (choice.scenario === "phone") parts.push(telephonyBlock(choice.telephony));
  return `${parts.join("\n\n")}\n`;
}

/** The voice the person picked in the Studio, as the relay's variable for that engine. */
function voiceLine(engine: Engine, voice: string): string {
  const id = voice.trim();
  if (!id || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return "";
  // The voice belongs to the engine it was picked for: a Gemini voice must not become OPENAI_VOICE.
  if (engine !== "openai" && engine !== "gemini" && engine !== "grok") return "";
  if (!CLOUD_VOICES[engine].some((option) => option.id === id)) return "";
  const name = engine === "openai" ? "OPENAI_VOICE" : engine === "grok" ? "XAI_VOICE" : "GEMINI_VOICE";
  return name ? `\n# The voice you chose in the Studio.\n${name}=${id}\n` : "";
}

/** The secret the relay signs tool requests with. The config file only names it, so it stays in .env. */
function webhookSecretLine(draft: StudioDraft): string {
  if (draft.studio.tools.length === 0) return "";
  return `\n${commentLines(
    "Tool requests are signed with this secret. Make one (openssl rand -hex 32) and give your tool server the same value."
  )}\nWEBHOOK_SECRET=<WEBHOOK_SECRET>\n`;
}

/** Warnings about the files a self-hosted relay reads, shared by every plan that writes them. */
function selfHostWarnings(input: RunInput): Bilingual[] {
  return toolUrlsEscaped(input.draft)
    ? [
        b(
          "工具网址里有 ${，已改写成 %24{：自托管中继会把 ${名称} 替换成它的环境变量，这样可以避免泄露中继的密钥。网址里需要用到的值请直接写出来。",
          "A tool URL contained ${, now written as %24{: a self-hosted relay replaces ${NAME} with its own environment variables, and this keeps the relay's secrets out of your URLs. Write any value the URL needs out in full."
        )
      ]
    : [];
}

function composeFlags(engine: Engine): string {
  return engine === "offline"
    ? "-f docker-compose.yml -f docker-compose.local-voice.yml -f docker-compose.override.yml"
    : "";
}

function serverRunScript(choice: RunChoice): string {
  const flags = composeFlags(choice.engine);
  const compose = flags ? `docker compose ${flags}` : "docker compose";
  const lines = [
    "#!/usr/bin/env bash",
    "# Run this in the folder that holds the Max relay's docker-compose.yml, with the three files next to it.",
    "set -euo pipefail",
    "",
    "# Make the relay's secret, then paste it into .env as RELAY_AUTH_TOKEN:",
    "#   openssl rand -hex 32",
    ""
  ];
  if (choice.engine === "offline") {
    lines.push(
      "# The speech server needs its key too (SPEECH_API_KEY in .env):",
      "#   openssl rand -hex 24",
      "",
      `${compose} up -d --build`,
      "",
      '# The first start downloads about 1.5 GB of speech models, so the speech server shows "starting" for a while.',
      "# Then give Ollama its chat model:",
      `${compose} exec ollama ollama pull ${LOCAL_MODEL}`
    );
  } else {
    lines.push(`${compose} up -d --build`);
  }
  lines.push("", "# Check that it is up:", "curl http://localhost:8787/health", "");
  return lines.join("\n");
}

const OVERRIDE_FILE = `# Puts assistant.config.json inside the relay's container.
# Docker Compose reads this file by itself, next to docker-compose.yml.
# It is mounted read-write on purpose: Admin > Assistant settings saves into this file.
services:
  relay:
    volumes:
      - ./assistant.config.json:/app/assistant.config.json
`;

function jsonText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function serverFiles(choice: RunChoice, input: RunInput): GeneratedFile[] {
  const env = envFile(choice) + voiceLine(choice.engine, input.draft.studio.voice) + webhookSecretLine(input.draft);
  const files: GeneratedFile[] = [
    {
      name: "assistant.config.json",
      language: "json",
      content: jsonText(selfHostedConfig(input.draft, choice.scenario)),
      note: b(
        "你在 Studio 里写的内容。工具请求用 .env 里的 WEBHOOK_SECRET 签名，把同一个值交给你的工具服务器。在“管理 > 助手设置”里保存会写回这个文件。",
        "What you wrote in the Studio. Tool requests are signed with WEBHOOK_SECRET from .env: give your tool server the same value. Saving in Admin > Assistant settings writes back into this file."
      )
    },
    {
      name: ".env",
      language: "dotenv",
      content: env,
      note: b(
        "把尖括号里的内容换成你自己的密钥。不要把这个文件提交到 git。",
        "Replace everything in angle brackets with your own keys. Do not commit this file to git."
      )
    },
    {
      name: "docker-compose.override.yml",
      language: "text",
      content: OVERRIDE_FILE,
      note: b("让中继读到上面的配置文件。", "Lets the relay read the config file above.")
    },
    { name: "run.sh", language: "bash", content: serverRunScript(choice) }
  ];
  return files;
}

function serverSteps(choice: RunChoice): Bilingual[] {
  const steps: Bilingual[] = [
    b(
      "把上面的文件放在 Max 中继的文件夹里，也就是有 docker-compose.yml 的那个。",
      "Put the files above in your Max relay folder, the one with docker-compose.yml."
    ),
    b(
      "打开 .env，把尖括号里的占位符换成你自己的密钥。RELAY_AUTH_TOKEN 可以用 openssl rand -hex 32 生成。",
      "Open .env and replace each placeholder in angle brackets with your own key. Make RELAY_AUTH_TOKEN with openssl rand -hex 32."
    )
  ];
  if (choice.engine === "offline") {
    steps.push(
      b(
        "运行 run.sh。第一次会下载约 1.5 GB 的语音模型，再用 ollama pull 拉取聊天模型。",
        "Run run.sh. The first start downloads about 1.5 GB of speech models, then it pulls the chat model with ollama pull."
      )
    );
  } else {
    steps.push(
      b("运行 run.sh，它会用 docker compose 启动中继。", "Run run.sh. It starts the relay with docker compose.")
    );
  }
  steps.push(
    b(
      "检查它是否在运行：curl http://localhost:8787/health。",
      "Check that it is running: curl http://localhost:8787/health."
    ),
    b(
      "要让别人从互联网使用，请在前面放一个带 TLS 的反向代理（见 docs/deployment.md 的 Reverse proxy with TLS），并在 .env 里设置 RELAY_TRUST_PROXY=on。",
      "To let people reach it from the internet, put a reverse proxy with TLS in front (docs/deployment.md, Reverse proxy with TLS) and set RELAY_TRUST_PROXY=on in .env."
    )
  );
  return steps;
}

/** The token endpoint for a self-hosted relay: the same Express file, minting with the relay's own secret. */
function selfTokenServer(): GeneratedFile {
  const snippet = frameworkSnippets("express", "https://<YOUR_PUBLIC_RELAY>");
  return {
    name: "server.mjs",
    language: "text",
    content: `${SIGN_IN_COMMENT}${snippet.server.replace(/MAX_PROJECT_KEY/g, "RELAY_AUTH_TOKEN")}\n`,
    note: b(
      "你自己的服务器：用中继的密钥换一张短期令牌给设备或应用。密钥只放在这台服务器的环境变量 RELAY_AUTH_TOKEN 里。",
      "Your own server: trades the relay's secret for a short-lived token for the device or app. The secret lives only in this server's RELAY_AUTH_TOKEN variable."
    )
  };
}

const SIGN_IN_COMMENT =
  "// Put this route behind your app's own sign-in, and use the signed-in user's id as userId. Never leave it open.\n";

function cloudTokenServer(origin: string): GeneratedFile {
  const snippet = frameworkSnippets("express", origin);
  return {
    name: "server.mjs",
    language: "text",
    content: `${SIGN_IN_COMMENT}${snippet.server}\n`,
    note: b(
      "你自己的服务器：用项目密钥换一张短期令牌。项目密钥只放在环境变量 MAX_PROJECT_KEY 里。",
      "Your own server: trades your project key for a short-lived token. The key lives only in the MAX_PROJECT_KEY variable."
    )
  };
}

/**
 * The token endpoint for boards and microcontrollers: the same Express file, but it refuses anyone without the device
 * key, so finding the URL is not enough to start sessions on your account.
 */
function deviceTokenServer(origin: string, secretVariable: "MAX_PROJECT_KEY" | "RELAY_AUTH_TOKEN"): GeneratedFile {
  const self = secretVariable === "RELAY_AUTH_TOKEN";
  const base = self ? "https://<YOUR_PUBLIC_RELAY>" : trimOrigin(origin);
  const content = `import crypto from "node:crypto";
import express from "express";

const app = express();

// The device key: make one with \`openssl rand -hex 32\`, set it as DEVICE_KEY here and give the same value to the device.
function hasDeviceKey(header) {
  const wanted = process.env.DEVICE_KEY;
  if (!wanted || typeof header !== "string") return false; // no DEVICE_KEY set: refuse everyone
  const given = Buffer.from(header);
  const expected = Buffer.from(\`Bearer \${wanted}\`);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

app.post("/api/voice-token", async (req, res) => {
  if (!hasDeviceKey(req.get("authorization"))) return res.status(401).json({ error: "Unauthorized" });
  const sent = req.get("x-device-id") ?? "";
  const userId = /^[A-Za-z0-9_.-]{1,64}$/.test(sent) ? sent : "device"; // usage is counted per device
  const reply = await fetch("${base}/v1/session-tokens", {
    method: "POST",
    headers: {
      Authorization: \`Bearer \${process.env.${secretVariable}}\`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ userId })
  });
  res.status(reply.ok ? 200 : 502).json(reply.ok ? await reply.json() : { error: "Could not start" });
});

app.listen(3000);
`;
  return {
    name: "server.mjs",
    language: "text",
    content,
    note: b(
      `你自己的服务器：只有带设备密钥（DEVICE_KEY）的设备才能换到短期令牌。${self ? "中继密钥" : "项目密钥"}只放在环境变量 ${secretVariable} 里。`,
      `Your own server: only a device that sends the device key (DEVICE_KEY) gets a short-lived token. The ${self ? "relay's secret" : "project key"} lives only in the ${secretVariable} variable.`
    )
  };
}

const DEVICE_KEY_STEP = b(
  "在终端运行 openssl rand -hex 32 生成设备密钥。在服务器上把它设为环境变量 DEVICE_KEY，并把同一个值交给设备（见下面的命令或 config.h）。",
  "Make the device key by running openssl rand -hex 32. Set it as the DEVICE_KEY variable on the server and give the same value to the device (the command or config.h below)."
);

const DEVICE_KEY_WARNING = b(
  "拿到设备的人都能读出设备上的密钥。正式使用时请给每台设备单独一个密钥；设备丢失就换掉密钥。",
  "Anyone holding the device can read the key on it. In production give each device its own key, and rotate it if a device is lost."
);

const SIGN_IN_WARNING = b(
  "把这个令牌接口放在你自己应用的登录之后，并用已登录用户的编号作为 userId。绝不要让它对外敞开：任何人找到这个地址，就能在你的账户上开通话。",
  "Put this endpoint behind your app's own sign-in and use the signed-in user's id as userId. Never leave it open: anyone who finds the URL can start sessions on your account."
);

const TOKEN_WARNING = b(
  "令牌接口会替你的账户开通话，请先确认请求的人是谁（登录、设备编号）再发令牌。示例里的 userId 只是占位。",
  "The token endpoint starts calls on your account, so check who is asking (a login, a device id) before it hands out a token. The userId in the example is only a placeholder."
);

const BENCH_TOKEN_WARNING = b(
  "config.h 里的 MAX_RELAY_TOKEN 是中继的总密钥，拿到固件的人都能读出来，只能用在你自己的工作台上。要交给别人的设备，请改用令牌接口和会话令牌（见 docs/security.md）。",
  "MAX_RELAY_TOKEN in config.h is the relay's master secret, and anyone who reads the firmware can read it. Use it on your own bench only. For a device that goes to anyone else, use a token endpoint and session tokens instead (docs/security.md)."
);

function engineWarnings(choice: RunChoice, input: RunInput, host: Host): Bilingual[] {
  const warnings: Bilingual[] = [];
  if (host === "cloud" && choice.engine !== "openai" && choice.engine !== "gemini" && choice.engine !== "grok") {
    warnings.push(
      b(
        "Max Cloud 只运行 OpenAI、Gemini 和 Grok。这个引擎需要你自己的服务器。",
        "Max Cloud runs OpenAI, Gemini and Grok only. This engine needs your own server."
      )
    );
  }
  if (choice.engine === "doubao" && (input.draft.studio.tools.length > 0 || choice.scenario === "phone")) {
    warnings.push(
      b(
        "豆包不能调用工具，所以你的工具不会生效，电话里它也无法挂断或转接。",
        "Doubao cannot use tools, so your tools will not run, and on a phone call it cannot hang up or transfer."
      )
    );
  }
  return warnings;
}

const PROXY_PORT_STEP = b(
  'RELAY_TRUST_PROXY=on 只能用在反向代理后面：请用防火墙封住 8787 端口，或在 docker-compose 里只把它发布到 127.0.0.1（"127.0.0.1:8787:8787"），让所有请求都经过代理。',
  'RELAY_TRUST_PROXY=on is only for use behind a reverse proxy: firewall port 8787, or publish it only on 127.0.0.1 in docker-compose ("127.0.0.1:8787:8787") so every request goes through the proxy.'
);

const PROXY_PORT_WARNING = b(
  "docker compose 默认把 8787 发布到所有网卡。如果它能被直接访问，任何人都可以伪造 X-Forwarded-For，冒充别的来源地址。",
  "Docker compose publishes 8787 on every interface by default. If it can be reached directly, anyone can spoof X-Forwarded-For and pose as another address."
);

function phoneSteps(choice: RunChoice): Bilingual[] {
  if (choice.telephony === "telnyx") {
    return [
      b(
        "在 Telnyx 后台创建一个 TeXML 应用，把它的 voice URL 设为 https://<YOUR_PUBLIC_RELAY>/telephony/telnyx/voice?key=<TELNYX_WEBHOOK_SECRET>，再把你的号码分配给它。",
        "In the Telnyx portal, create a TeXML application, set its voice URL to https://<YOUR_PUBLIC_RELAY>/telephony/telnyx/voice?key=<TELNYX_WEBHOOK_SECRET>, and assign your number to it."
      ),
      b("重启中继，然后给号码打电话。", "Restart the relay, then call the number.")
    ];
  }
  return [
    b(
      "在 Twilio 控制台打开你的号码，在 “A call comes in” 里选 Webhook、HTTP POST，填入 https://<YOUR_PUBLIC_RELAY>/telephony/twilio/voice。",
      'In the Twilio console, open your number. Under "A call comes in" choose Webhook, HTTP POST, and enter https://<YOUR_PUBLIC_RELAY>/telephony/twilio/voice.'
    ),
    b("给号码打电话试试。", "Call the number.")
  ];
}

function deviceRunScript(choice: RunChoice, input: RunInput, host: Host): GeneratedFile {
  const { hardware } = choice;
  const microphones = Math.min(16, Math.max(1, Math.round(hardware.microphones) || 1));
  // Either way the board asks a token server for a short-lived token. The relay's own secret stays on the server.
  const access = [
    `--relay ${host === "cloud" ? cloudRelayUrl(input.origin) : "ws://<YOUR_RELAY_HOST>:8787/agent"}`,
    "--token-url https://<YOUR_SERVER>/api/voice-token",
    "--token-url-key <DEVICE_KEY>"
  ];
  const flags = [
    ...access,
    `--aec ${hardware.echoCancellation ? "yes" : "no"}`,
    `--ns ${hardware.noiseSuppression ? "yes" : "no"}`,
    `--microphones ${microphones}`,
    `--speaker ${hardware.speaker}`
  ];
  const lines = [
    "#!/usr/bin/env bash",
    "# Run this on the board, from the Max repository's examples/device-client folder.",
    "set -euo pipefail",
    "",
    "# Raspberry Pi OS Bookworm refuses pip outside a virtual environment, so the client gets its own.",
    "sudo apt-get update && sudo apt-get install -y libportaudio2 python3-venv",
    "python3 -m venv .venv",
    ". .venv/bin/activate",
    "pip install -r requirements.txt",
    "",
    "# The --aec, --ns, --microphones and --speaker flags tell the relay what your hardware already does.",
    "# Say only what is true.",
    `python3 max_device.py \\\n  ${flags.join(" \\\n  ")}`,
    ""
  ];
  return {
    name: "run-device.sh",
    language: "bash",
    content: lines.join("\n"),
    note: b("在开发板上运行。", "Run this on the board.")
  };
}

function boardPlan(choice: RunChoice, input: RunInput, host: Host): RunPlan {
  const files: GeneratedFile[] = [];
  const steps: Bilingual[] = [];
  const warnings: Bilingual[] = engineWarnings(choice, input, host);
  if (host === "cloud") {
    files.push(deviceTokenServer(input.origin, "MAX_PROJECT_KEY"));
    steps.push(
      b(
        "把令牌接口部署到你自己的服务器上（用 npm install express，再运行 node server.mjs），并设置环境变量 MAX_PROJECT_KEY。",
        "Deploy the token endpoint on your own server (npm install express, then node server.mjs) and set the MAX_PROJECT_KEY variable."
      ),
      DEVICE_KEY_STEP
    );
    warnings.push(TOKEN_WARNING, DEVICE_KEY_WARNING);
  } else {
    files.push(...serverFiles(choice, input), deviceTokenServer(input.origin, "RELAY_AUTH_TOKEN"));
    steps.push(
      ...serverSteps(choice),
      b(
        "把令牌接口部署到你的服务器上（用 npm install express，再运行 node server.mjs），并设置环境变量 RELAY_AUTH_TOKEN。开发板只拿短期令牌，不会拿到 RELAY_AUTH_TOKEN。",
        "Deploy the token endpoint on your server (npm install express, then node server.mjs) and set the RELAY_AUTH_TOKEN variable. The board only ever gets short-lived tokens, never RELAY_AUTH_TOKEN."
      ),
      DEVICE_KEY_STEP
    );
    warnings.push(TOKEN_WARNING, DEVICE_KEY_WARNING, ...selfHostWarnings(input));
  }
  files.push(deviceRunScript(choice, input, host));
  steps.push(
    b(
      "在开发板上取得 Max 仓库的 examples/device-client 文件夹，运行 run-device.sh：它会建一个虚拟环境，装好依赖并启动客户端。",
      "On the board, get the Max repository's examples/device-client folder and run run-device.sh. It makes a virtual environment, installs what the client needs and starts it."
    ),
    b(
      "对着麦克风说话。客户端会打印中继的回应，确认会话已经开始。",
      "Speak into the microphone. The client prints the relay's answer when the session starts."
    )
  );
  if (!choice.hardware.echoCancellation) {
    warnings.push(
      b(
        "这个参考客户端自己不做回声消除或降噪，只是告诉中继你的硬件做了什么。没有回声消除时，请用耳机或把喇叭和麦克风隔开。",
        "The reference client does no echo cancellation or noise suppression itself. It only tells the relay what your hardware does. Without echo cancellation, use a headset or keep the speaker away from the microphone."
      )
    );
  }
  return { files, steps, warnings };
}

function configHeader(choice: RunChoice, input: RunInput, host: Host): string {
  const cloud = host === "cloud";
  const relay = cloud ? originParts(input.origin) : { host: "<YOUR_RELAY_HOST>", port: 8787, tls: false };
  return [
    "#pragma once",
    "// examples/esp32-client/config.h",
    "",
    '#define WIFI_SSID "<WIFI_NAME>"',
    '#define WIFI_PASSWORD "<WIFI_PASSWORD>"',
    "",
    `#define MAX_RELAY_HOST "${relay.host}"`,
    `#define MAX_RELAY_PORT ${relay.port}`,
    `#define MAX_RELAY_TLS ${relay.tls ? 1 : 0}`,
    '#define MAX_RELAY_PATH "/agent"',
    "",
    cloud
      ? "// Your own server's token endpoint: the device asks it for a fresh token each time it connects."
      : "// Self-hosted, bench only: the device sends the relay's secret itself. Anyone who reads the firmware can read it.",
    `#define MAX_TOKEN_URL "${cloud ? "https://<YOUR_SERVER>/api/voice-token" : ""}"`,
    `#define MAX_RELAY_TOKEN "${cloud ? "" : "<RELAY_AUTH_TOKEN>"}"`,
    "// The device key your token endpoint checks (the DEVICE_KEY on your server), and an id for per-device usage.",
    `#define MAX_TOKEN_URL_KEY "${cloud ? "<DEVICE_KEY>" : ""}"`,
    '#define MAX_DEVICE_ID ""   // "" uses the chip\'s MAC address',
    "",
    "// What your hardware already does. Say only what is true.",
    `#define DEVICE_AEC ${choice.hardware.echoCancellation ? 1 : 0}`,
    `#define DEVICE_NS ${choice.hardware.noiseSuppression ? 1 : 0}`,
    `#define DEVICE_MICROPHONES ${Math.min(16, Math.max(1, Math.round(choice.hardware.microphones) || 1))}`,
    `#define DEVICE_SPEAKER "${choice.hardware.speaker}"`,
    "",
    "// ESP32-S3 pins: INMP441 microphone and MAX98357A amplifier.",
    "#define I2S_MIC_SCK 4",
    "#define I2S_MIC_WS 5",
    "#define I2S_MIC_SD 6",
    "#define I2S_AMP_BCLK 15",
    "#define I2S_AMP_LRC 16",
    "#define I2S_AMP_DIN 7",
    ""
  ].join("\n");
}

function mcuPlan(choice: RunChoice, input: RunInput, host: Host): RunPlan {
  const files: GeneratedFile[] = [];
  const steps: Bilingual[] = [];
  const warnings: Bilingual[] = engineWarnings(choice, input, host);
  if (host === "cloud") {
    files.push(deviceTokenServer(input.origin, "MAX_PROJECT_KEY"));
    steps.push(
      b(
        "把令牌接口部署到你自己的服务器上，并设置环境变量 MAX_PROJECT_KEY。",
        "Deploy the token endpoint on your own server and set the MAX_PROJECT_KEY variable."
      ),
      DEVICE_KEY_STEP
    );
    warnings.push(TOKEN_WARNING, DEVICE_KEY_WARNING);
  } else {
    files.push(...serverFiles(choice, input));
    steps.push(...serverSteps(choice));
    warnings.push(BENCH_TOKEN_WARNING, ...selfHostWarnings(input));
  }
  files.push({
    name: "config.h",
    language: "cpp",
    content: configHeader(choice, input, host),
    note: b(
      "放进 examples/esp32-client 文件夹，并填好 Wi-Fi 名称和密码。",
      "Put it in the examples/esp32-client folder and fill in your Wi-Fi name and password."
    )
  });
  steps.push(
    b(
      "接线（ESP32-S3）：INMP441 麦克风 SCK 接 GPIO 4、WS 接 GPIO 5、SD 接 GPIO 6；MAX98357A 功放 BCLK 接 GPIO 15、LRC 接 GPIO 16、DIN 接 GPIO 7。两者都接 3.3V 和地。",
      "Wire it (ESP32-S3): INMP441 microphone SCK to GPIO 4, WS to GPIO 5, SD to GPIO 6. MAX98357A amplifier BCLK to GPIO 15, LRC to GPIO 16, DIN to GPIO 7. Power both from 3.3V and ground."
    ),
    b(
      "在 Arduino IDE 里安装 ESP32 开发板支持，选择你的 ESP32-S3 板子，再在库管理器里安装 “WebSockets”（作者 Markus Sattler）和 “ArduinoJson”。",
      'In the Arduino IDE, install ESP32 board support and pick your ESP32-S3 board. In the Library Manager install "WebSockets" (by Markus Sattler) and "ArduinoJson".'
    ),
    b(
      "打开 examples/esp32-client，放入上面的 config.h，然后点击上传（Upload）烧录。",
      "Open examples/esp32-client, put the config.h above beside it, and click Upload to flash the board."
    ),
    b("打开串口监视器查看连接情况，然后对着它说话。", "Open the Serial Monitor to watch it connect, then speak to it.")
  );
  warnings.push(
    b(
      "ESP32 示例只是参考，还没有在真实硬件上跑过。",
      "The ESP32 example is a reference and has not been run on real hardware yet."
    )
  );
  if (!choice.hardware.echoCancellation) {
    warnings.push(
      b(
        "没有回声消除时，它说话的时候会把麦克风静音，所以暂时不能打断它。",
        "Without echo cancellation it mutes the microphone while it speaks, so you cannot interrupt it."
      )
    );
  }
  if (host === "self") {
    warnings.push(
      b(
        "这里用的是不加密的 ws:// 连接，只适合在家里的局域网。要上互联网请加 TLS，并把 MAX_RELAY_TLS 改成 1、端口改成 443。",
        "This uses a plain ws:// connection, fine only on your home network. For the internet add TLS, then set MAX_RELAY_TLS to 1 and the port to 443."
      )
    );
  }
  return { files, steps, warnings };
}

function sessionStartJson(): string {
  return '{"type":"session.start","sampleRate":16000,"channels":1,"audio":{"echoCancellation":true,"noiseSuppression":true}}';
}

function swiftClient(relayUrl: string): string {
  return String.raw`import Foundation

/// Opens a Max voice session. Protocol: docs/protocol.md.
/// - Send microphone audio with sendMicrophone(_:): 16 kHz, 16-bit, mono, 20 ms (640 byte) frames.
/// - Play what onAudio gives you, in order: 24 kHz, 16-bit, mono.
/// Capture with the voice-processing audio unit (kAudioUnitSubType_VoiceProcessingIO), which does the echo
/// cancellation and noise suppression that session.start declares below.
final class VoiceClient {
    private let tokenURL = URL(string: "https://<YOUR_SERVER>/api/voice-token")!
    private let relayURL = URL(string: "${relayUrl}")!
    private var socket: URLSessionWebSocketTask?
    private var listening = false

    var onAudio: (Data) -> Void = { _ in }
    var onEvent: ([String: Any]) -> Void = { _ in }

    func start() async throws {
        // 1. Ask your own server for a short-lived token.
        var tokenRequest = URLRequest(url: tokenURL)
        tokenRequest.httpMethod = "POST"
        // Your app's own sign-in credential goes here, so your server knows who is asking:
        // tokenRequest.setValue("Bearer \(<YOUR_APP_SESSION_TOKEN>)", forHTTPHeaderField: "Authorization")
        let (data, _) = try await URLSession.shared.data(for: tokenRequest)
        guard let reply = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let token = reply["token"] as? String else { throw URLError(.userAuthenticationRequired) }

        // 2. Open the socket. Native clients send the token in a header, which keeps it out of URLs.
        var request = URLRequest(url: relayURL)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let task = URLSession.shared.webSocketTask(with: request)
        socket = task
        task.resume()

        // 3. The first message must be session.start.
        try await task.send(.string(#"${sessionStartJson()}"#))
        receive()
    }

    /// Call with each 640 byte microphone frame, once listening is true.
    func sendMicrophone(_ frame: Data) {
        guard listening else { return }
        socket?.send(.data(frame)) { _ in }
    }

    func stop() {
        socket?.send(.string(#"{"type":"audio.stop"}"#)) { _ in }
        socket?.cancel(with: .normalClosure, reason: nil)
        listening = false
    }

    private func receive() {
        socket?.receive { [weak self] result in
            guard let self, case .success(let message) = result else { return }
            switch message {
            case .data(let audio):
                self.onAudio(audio)   // play this 24 kHz PCM16 audio
            case .string(let text):
                if let event = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] {
                    if event["type"] as? String == "session.started" {
                        // The relay is ready: start the microphone.
                        self.socket?.send(.string(#"{"type":"audio.start"}"#)) { _ in }
                        self.listening = true
                    }
                    self.onEvent(event)
                }
            @unknown default:
                break
            }
            self.receive()
        }
    }
}
`;
}

function kotlinClient(relayUrl: string): string {
  return String.raw`import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject

/**
 * Opens a Max voice session. Protocol: docs/protocol.md.
 * - Send microphone audio with sendMicrophone(): 16 kHz, 16-bit, mono, 20 ms (640 byte) frames.
 * - Play what onAudio gives you, in order: 24 kHz, 16-bit, mono.
 * Record with MediaRecorder.AudioSource.VOICE_COMMUNICATION and attach AcousticEchoCanceler and NoiseSuppressor
 * where the phone has them: that is what session.start declares below.
 */
class VoiceClient(
    private val tokenUrl: String = "https://<YOUR_SERVER>/api/voice-token",
    private val relayUrl: String = "${relayUrl}",
    private val http: OkHttpClient = OkHttpClient()
) {
    private var socket: WebSocket? = null
    @Volatile private var listening = false

    var onAudio: (ByteArray) -> Unit = {}
    var onEvent: (JSONObject) -> Unit = {}

    /** Call off the main thread. */
    fun start() {
        // 1. Ask your own server for a short-lived token.
        // Your app's own sign-in credential goes in the Authorization header, so your server knows who is asking.
        val tokenRequest = Request.Builder().url(tokenUrl).post("".toRequestBody())
            // .header("Authorization", "Bearer <YOUR_APP_SESSION_TOKEN>")
            .build()
        val tokenReply = http.newCall(tokenRequest).execute()
        val token = JSONObject(tokenReply.body!!.string()).getString("token")

        // 2. Open the socket. Native clients send the token in a header, which keeps it out of URLs.
        val request = Request.Builder().url(relayUrl).header("Authorization", "Bearer $token").build()
        socket = http.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                // 3. The first message must be session.start.
                webSocket.send("""${sessionStartJson()}""")
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                val event = JSONObject(text)
                if (event.optString("type") == "session.started") {
                    // The relay is ready: start the microphone.
                    webSocket.send("""{"type":"audio.start"}""")
                    listening = true
                }
                onEvent(event)
            }

            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                onAudio(bytes.toByteArray())   // play this 24 kHz PCM16 audio
            }
        })
    }

    /** Call with each 640 byte microphone frame, once the session has started. */
    fun sendMicrophone(frame: ByteArray) {
        if (listening) socket?.send(frame.toByteString())
    }

    fun stop() {
        listening = false
        socket?.send("""{"type":"audio.stop"}""")
        socket?.close(1000, null)
    }
}
`;
}

function voiceHtml(relay: string): string {
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Talk</title>
  </head>
  <body>
    <script src="${relay}/sdk/voice-agent.iife.js"></script>
    <voice-agent relay="${relay}" token-url="https://<YOUR_SERVER>/api/voice-token"></voice-agent>
  </body>
</html>
`;
}

function appPlan(choice: RunChoice, input: RunInput, host: Host): RunPlan {
  const files: GeneratedFile[] = [];
  const steps: Bilingual[] = [];
  const warnings: Bilingual[] = engineWarnings(choice, input, host);
  const cloud = host === "cloud";
  const relayBase = cloud ? trimOrigin(input.origin) : "https://<YOUR_PUBLIC_RELAY>";
  const relaySocket = cloud ? cloudRelayUrl(input.origin) : "wss://<YOUR_PUBLIC_RELAY>/agent";
  if (cloud) {
    files.push(cloudTokenServer(input.origin));
    steps.push(
      b(
        "把令牌接口部署到你自己的服务器上，并设置环境变量 MAX_PROJECT_KEY。应用不会拿到你的密钥，只拿到短期令牌。",
        "Deploy the token endpoint on your own server and set the MAX_PROJECT_KEY variable. The app never holds your key, only a short-lived token."
      )
    );
  } else {
    files.push(...serverFiles(choice, input), selfTokenServer());
    steps.push(...serverSteps(choice));
    warnings.push(...selfHostWarnings(input));
  }
  files.push(
    {
      name: "voice.html",
      language: "html",
      content: voiceHtml(relayBase),
      note: b(
        "最简单的做法：在应用里用 WebView 打开这个页面，按钮和声音都由它处理。",
        "The easiest way: open this page in a WebView inside your app. It handles the button and the sound."
      )
    },
    {
      name: "VoiceClient.swift",
      language: "swift",
      content: swiftClient(relaySocket),
      note: b("iOS：自己处理声音时使用。", "iOS: for when you handle the sound yourself.")
    },
    {
      name: "VoiceClient.kt",
      language: "kotlin",
      content: kotlinClient(relaySocket),
      note: b(
        "安卓：自己处理声音时使用。需要 OkHttp。",
        "Android: for when you handle the sound yourself. Needs OkHttp."
      )
    }
  );
  steps.push(
    b(
      "最简单：把 voice.html 放到你的服务器上，在应用的 WebView 里打开它，并允许麦克风权限。",
      "Easiest: host voice.html on your server, open it in a WebView in your app, and allow the microphone permission."
    ),
    b(
      "想要原生体验：把 VoiceClient.swift 或 VoiceClient.kt 加进应用，用手机自带的回声消除录音，把 16 kHz 的声音帧交给 sendMicrophone，并播放收到的 24 kHz 声音。",
      "For a native feel: add VoiceClient.swift or VoiceClient.kt to your app, record with the phone's own echo cancellation, hand 16 kHz frames to sendMicrophone, and play the 24 kHz audio you get back."
    )
  );
  warnings.push(
    TOKEN_WARNING,
    SIGN_IN_WARNING,
    b(
      "手机自带回声消除，所以示例里已声明 echoCancellation 和 noiseSuppression。只有你真的启用了它们才保留这两项。",
      "Phones do echo cancellation themselves, so the examples declare echoCancellation and noiseSuppression. Keep them only if you really turn those on."
    )
  );
  return { files, steps, warnings };
}

function serverPlan(choice: RunChoice, input: RunInput): RunPlan {
  const files = serverFiles(choice, input);
  const steps = serverSteps(choice);
  const warnings = [...engineWarnings(choice, input, "self"), ...selfHostWarnings(input)];
  if (choice.scenario === "phone") {
    steps.push(...phoneSteps(choice), PROXY_PORT_STEP);
    warnings.push(
      PROXY_PORT_WARNING,
      b(
        "中继必须能从互联网通过 HTTPS 和 WSS 访问，并带有运营商接受的证书。",
        "The relay must be reachable from the internet over HTTPS and WSS, with a certificate your carrier accepts."
      )
    );
    if (choice.telephony === "telnyx") {
      warnings.push(
        b(
          "Telnyx 支持是按文档写的，还没有在真实通话里跑过。请先用测试号码试一试。",
          "Telnyx support was written to its documentation and has not been run on a real call yet. Try it on a test number first."
        )
      );
    }
  } else {
    files.push(selfTokenServer());
    steps.push(
      b(
        "你的网站或应用通过 server.mjs 里的接口取令牌（需要环境变量 RELAY_AUTH_TOKEN），不要把 RELAY_AUTH_TOKEN 放进网页。",
        "Your site or app gets tokens from the endpoint in server.mjs (it needs the RELAY_AUTH_TOKEN variable). Never put RELAY_AUTH_TOKEN in a web page."
      )
    );
    warnings.push(SIGN_IN_WARNING);
  }
  if (choice.engine === "offline") {
    warnings.push(
      b(
        "离线模型比云端模型小，选工具和填参数时更容易出错。",
        "Offline models are smaller than hosted ones and are less reliable at choosing tools and filling in their arguments."
      )
    );
  }
  return { files, steps, warnings };
}

export function runPlan(choice: RunChoice, input: RunInput): RunPlan {
  if (choice.scenario === "website") return { files: [], steps: [], warnings: [] };
  const host = hostFor(choice.scenario, choice.host);
  switch (choice.scenario) {
    case "board":
      return boardPlan(choice, input, host);
    case "mcu":
      return mcuPlan(choice, input, host);
    case "app":
      return appPlan(choice, input, host);
    case "phone":
    case "server":
      return serverPlan(choice, input);
  }
}
