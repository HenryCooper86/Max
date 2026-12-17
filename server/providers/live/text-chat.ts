import { LIVE_CAPABILITIES, type ProviderCapabilities } from "../../../shared/agent";
import type { Logger } from "../../logger";
import { createChatLoop, type ChatStage } from "./chat-loop";
import { env, type EngineConfig, type EngineEvents, type VoiceEngine } from "./engine";
import { localPipelineEnabled, localPipelineSettings, pipelineSettings } from "./pipeline";

/**
 * The engine of a text chat: the chat-model half of the pipeline without its
 * ears and its voice. Typed turns go in, written replies come out, and no voice
 * backend is opened. The session around it (session.ts) is the one the live
 * voice backends use, so tools, memory, guardrails and device actions are the same.
 */

const ARK_BASE = "https://ark.cn-beijing.volces.com/api/v3";

const trimmedUrl = (url: string) => url.replace(/\/+$/, "");
const switchedOff = (value: string | undefined) => ["off", "0", "false", "no"].includes(value?.toLowerCase() ?? "");

/** A chat model of Volcano Ark's, which the Doubao backend already uses for what its camera sees. */
function arkStage(): ChatStage | undefined {
  const apiKey = env("ARK_API_KEY");
  const model = env("ARK_MODEL");
  if (!apiKey || !model) return undefined;
  return {
    baseUrl: trimmedUrl(env("ARK_BASE_URL") ?? ARK_BASE),
    apiKey,
    model,
    images: true,
    // Its models reason for many seconds before they answer unless told not to (see server/vision.ts).
    body: { thinking: { type: "disabled" } }
  };
}

/** The chat model on the owner's machine, once they say there is one: its defaults alone are not that. */
function localStage(): ChatStage | undefined {
  return localPipelineEnabled() ? localPipelineSettings().llm : undefined;
}

function pipelineStage(): ChatStage | undefined {
  const { llm } = pipelineSettings();
  return llm.apiKey || env("PIPELINE_LLM_BASE_URL", "PIPELINE_BASE_URL") ? llm : undefined;
}

/**
 * The chat model that answers text chats; undefined when there is none.
 * `TEXT_LLM_*` names one. Without it, the one that belongs to `voiceProvider`,
 * the voice backend this user would talk to, is used: someone who keeps speech on
 * the owner's hardware does not have what they type sent to a hosted model
 * because a key for one happens to be set.
 */
export function textChatStage(voiceProvider: string): ChatStage | undefined {
  if (switchedOff(env("TEXT_CHAT"))) return undefined;
  const model = env("TEXT_LLM_MODEL");
  const baseUrl = env("TEXT_LLM_BASE_URL");
  if (model && baseUrl) {
    const reasoningEffort = env("TEXT_LLM_REASONING_EFFORT");
    return {
      baseUrl: trimmedUrl(baseUrl),
      // A custom endpoint only ever gets its own key.
      apiKey: env("TEXT_LLM_API_KEY") ?? "",
      model,
      images: env("TEXT_LLM_IMAGES")?.toLowerCase() === "on",
      ...(reasoningEffort ? { reasoningEffort } : {})
    };
  }
  switch (voiceProvider) {
    case "local":
    case "max-speech":
      // The model those backends answer with, whether it is set or left at its defaults.
      return localPipelineSettings().llm;
    case "local-realtime":
      // That server brings its own model, which only speaks.
      return localStage();
    case "doubao":
      return arkStage() ?? pipelineStage();
    default:
      return pipelineStage() ?? arkStage() ?? localStage();
  }
}

/** Typed turns one user may send in a minute: more than anyone types, and a bound on what a script can spend. */
const MAX_TURNS_PER_MINUTE = 20;
const MINUTE_MS = 60_000;

/**
 * Counts typed turns by user, over all their connections: a limit kept by the
 * session alone would start again with every reconnect.
 */
export function createTypedTurnLimiter(): { allow(user: string, at: number): boolean } {
  const turns = new Map<string, number[]>();
  return {
    allow(user, at) {
      const recent = (turns.get(user) ?? []).filter((time) => at - time < MINUTE_MS);
      const allowed = recent.length < MAX_TURNS_PER_MINUTE;
      if (allowed) recent.push(at);
      turns.set(user, recent);
      if (turns.size > 500) {
        for (const [other, times] of turns) if (at - (times.at(-1) ?? 0) >= MINUTE_MS) turns.delete(other);
      }
      return allowed;
    }
  };
}

export function textChatCapabilities(stage: ChatStage): ProviderCapabilities {
  return {
    ...LIVE_CAPABILITIES,
    serverVad: false,
    synthesizedAudio: false,
    bargeIn: false,
    voiceSelection: false,
    imageInput: Boolean(stage.images)
  };
}

export function createTextChatEngine(log: Logger, stage: ChatStage, request: typeof fetch = fetch): VoiceEngine {
  let events: EngineEvents | undefined;
  let config: EngineConfig | undefined;
  let instructions = "";
  let closed = false;

  const chat = createChatLoop({
    log,
    request,
    label: "text chat",
    stage: () => stage,
    events: () => events,
    tools: () => config?.tools ?? [],
    instructions: () => instructions,
    closed: () => closed,
    // Nothing is spoken: the words reach the client as the transcript.
    newSpeaker: () => ({ finish: async () => undefined })
  });

  return {
    responseMode: "manual-only",
    async connect(engineConfig, engineEvents) {
      config = engineConfig;
      events = engineEvents;
      instructions = engineConfig.instructions;
    },
    sendAudio() {},
    respond() {},
    cancel() {
      const wasReplying = chat.replying;
      chat.stop();
      if (wasReplying) chat.endReply(true);
    },
    updateInstructions(next) {
      instructions = next;
    },
    updateTools(tools) {
      if (config) config = { ...config, tools };
    },
    addContext: (text) => chat.addContext(text),
    sendToolResult: (callId, output) => chat.sendToolResult(callId, output),
    sayDuringTool: (callId, line) => chat.sayDuringTool(callId, line),
    ...(stage.images
      ? {
          sendImage(image, text) {
            if (closed) return;
            chat.addImage(image);
            if (text) void chat.reply(text);
          }
        }
      : {}),
    sendText(text) {
      if (!closed) void chat.reply(text);
    },
    close() {
      closed = true;
      chat.stop();
    }
  };
}
