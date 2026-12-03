import type { ProviderCapabilities, VoiceProviderKind, VoiceProviderSummary } from "../../shared/agent";
import { DOUBAO_CAPABILITIES, LIVE_CAPABILITIES, MOCK_CAPABILITIES } from "../../shared/agent";
import { env } from "./live/engine";
import { geminiConfigured } from "./live/gemini-live";
import { maxSpeechEnabled } from "./live/max-speech";
import { localRealtimeEnabled, openAiImageInputEnabled } from "./live/openai-realtime";
import { localPipelineEnabled, localPipelineSettings, pipelineConfigured, pipelineSettings } from "./live/pipeline";

/**
 * Every voice backend the relay knows, with what it needs to run.
 *
 * Deliberately free of provider implementations: configuration, health and the
 * setup wizard read this without loading a single upstream client. The
 * factories live in server/index.ts.
 */
export type VoiceProviderId =
  "mock" | "doubao" | "openai" | "grok" | "gemini" | "pipeline" | "local" | "local-realtime" | "max-speech";

export type VoiceProviderEntry = {
  id: VoiceProviderId;
  label: string;
  kind: VoiceProviderKind;
  /** One line for the settings screens, in English and in Chinese; a client shows the one its interface uses. */
  description: string;
  descriptionZh: string;
  capabilities: ProviderCapabilities;
  /** Whether pictures reach a model that can see them with the current
   *  settings. Absent: never. Read through `voiceCapabilities`. */
  imageInput?: () => boolean;
  /** True when the relay has what this backend needs. */
  configured(): boolean;
  /** What to set when it is not. */
  requires: string;
  /** Runs on the owner's own hardware with open-weight models. */
  local?: boolean;
};

function doubaoConfigured(): boolean {
  return Boolean(env("DOUBAO_API_KEY") || (env("DOUBAO_APP_ID") && env("DOUBAO_APP_KEY") && env("DOUBAO_ACCESS_KEY")));
}

export const VOICE_PROVIDERS: readonly VoiceProviderEntry[] = [
  {
    id: "mock",
    label: "Demo",
    kind: "demo",
    description: "Scripted conversation, no account or key needed.",
    descriptionZh: "脚本对话，不需要账号或密钥。",
    capabilities: MOCK_CAPABILITIES,
    configured: () => true,
    requires: ""
  },
  {
    id: "doubao",
    label: "Doubao Realtime",
    kind: "live",
    description: "ByteDance Doubao live voice. Strongest in Chinese.",
    descriptionZh: "字节跳动豆包实时语音，中文最强。",
    capabilities: DOUBAO_CAPABILITIES,
    configured: doubaoConfigured,
    requires: "DOUBAO_API_KEY"
  },
  {
    id: "openai",
    label: "OpenAI Realtime",
    kind: "live",
    description: "ChatGPT-style live speech-to-speech.",
    descriptionZh: "ChatGPT 式的实时语音到语音。",
    capabilities: LIVE_CAPABILITIES,
    imageInput: openAiImageInputEnabled,
    configured: () => Boolean(env("OPENAI_API_KEY")),
    requires: "OPENAI_API_KEY"
  },
  {
    id: "grok",
    label: "Grok Voice",
    kind: "live",
    description: "xAI Grok live voice.",
    descriptionZh: "xAI Grok 实时语音。",
    capabilities: LIVE_CAPABILITIES,
    configured: () => Boolean(env("XAI_API_KEY", "GROK_API_KEY")),
    requires: "XAI_API_KEY"
  },
  {
    id: "gemini",
    label: "Gemini Live",
    kind: "live",
    description: "Google Gemini live voice.",
    descriptionZh: "Google Gemini 实时语音。",
    capabilities: LIVE_CAPABILITIES,
    imageInput: () => true,
    configured: geminiConfigured,
    requires: "GEMINI_API_KEY"
  },
  {
    id: "pipeline",
    label: "Whisper pipeline",
    kind: "pipeline",
    description: "Whisper speech-to-text, any chat model, any text-to-speech. Works with local models.",
    descriptionZh: "Whisper 语音转文字，任意对话模型，任意文字转语音。也可使用本地模型。",
    capabilities: LIVE_CAPABILITIES,
    imageInput: () => pipelineSettings().llm.images === true,
    configured: () => pipelineConfigured(),
    requires: "PIPELINE_API_KEY or OPENAI_API_KEY (none for local endpoints)"
  },
  {
    id: "local",
    label: "Local models",
    kind: "pipeline",
    description: "Open-weight models on your own hardware: Whisper, an Ollama chat model, Kokoro speech.",
    descriptionZh: "开放权重模型运行在你自己的硬件上：Whisper 语音识别、Ollama 对话模型、Kokoro 语音合成。",
    capabilities: LIVE_CAPABILITIES,
    imageInput: () => localPipelineSettings().llm.images === true,
    configured: localPipelineEnabled,
    requires: "LOCAL_VOICE=on (see docs/local-models.md)",
    local: true
  },
  {
    id: "local-realtime",
    label: "Local realtime",
    kind: "live",
    description: "A self-hosted server that speaks the OpenAI Realtime protocol.",
    descriptionZh: "自托管、兼容 OpenAI Realtime 协议的服务。",
    capabilities: LIVE_CAPABILITIES,
    configured: localRealtimeEnabled,
    requires: "LOCAL_REALTIME_URL",
    local: true
  },
  {
    id: "max-speech",
    label: "Max Speech (local)",
    kind: "pipeline",
    description:
      "Max's own speech server: voice detection, turn-taking, transcription and speech, with an Ollama chat model.",
    descriptionZh: "Max 自带的语音服务：语音检测、轮次判断、语音识别与合成，对话使用 Ollama 模型。",
    capabilities: LIVE_CAPABILITIES,
    // Its chat model is the local pipeline's.
    imageInput: () => localPipelineSettings().llm.images === true,
    configured: maxSpeechEnabled,
    requires: "MAX_SPEECH_URL or MAX_SPEECH=on (see docs/local-models.md)",
    local: true
  }
];

const ALIASES: Record<string, VoiceProviderId> = {
  demo: "mock",
  xai: "grok",
  "grok-voice": "grok",
  "openai-realtime": "openai",
  chatgpt: "openai",
  "gemini-live": "gemini",
  google: "gemini",
  whisper: "pipeline",
  cascade: "pipeline",
  offline: "local",
  ollama: "local",
  "local-pipeline": "local",
  "open-weight": "local"
};

/** Resolves an id or a friendly alias; undefined when it names nothing. */
export function resolveVoiceProviderId(value: string | undefined): VoiceProviderId | undefined {
  const key = value?.trim().toLowerCase();
  if (!key) return undefined;
  const id = ALIASES[key] ?? key;
  return VOICE_PROVIDERS.some((entry) => entry.id === id) ? (id as VoiceProviderId) : undefined;
}

export function voiceProvider(id: VoiceProviderId): VoiceProviderEntry {
  const entry = VOICE_PROVIDERS.find((candidate) => candidate.id === id);
  if (!entry) throw new Error(`Unknown voice provider ${id}`);
  return entry;
}

/** What a session on this backend reports: the static set, with `imageInput`
 *  true only where pictures will actually work under the current settings.
 *  Live video is frames of the same kind, so it works wherever pictures do. */
export function voiceCapabilities(id: VoiceProviderId): ProviderCapabilities {
  const entry = voiceProvider(id);
  const pictures = entry.imageInput?.() === true;
  return { ...entry.capabilities, imageInput: pictures, videoInput: pictures };
}

export function voiceProviderSummaries(): VoiceProviderSummary[] {
  return VOICE_PROVIDERS.map((entry) => ({
    id: entry.id,
    label: entry.label,
    kind: entry.kind,
    configured: entry.configured(),
    description: entry.description,
    descriptionZh: entry.descriptionZh,
    ...(entry.local ? { local: true } : {})
  }));
}
