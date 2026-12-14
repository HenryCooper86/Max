import type { VoiceGender } from "../../../shared/agent";
import type { Logger } from "../../logger";
import {
  DEFAULT_STREAM_DEADLINES,
  UpstreamDeadlines,
  authHeaders,
  createChatLoop,
  failure,
  type ChatStage,
  type StreamDeadlines
} from "./chat-loop";
import {
  CLIENT_INPUT_RATE,
  CLIENT_OUTPUT_RATE,
  env,
  resamplePcm16,
  wavFromPcm16,
  type EngineConfig,
  type EngineEvents,
  type EngineImage,
  type VoiceEngine
} from "./engine";
import { createVad, type VadOptions } from "./vad";

/**
 * The cascaded "Whisper pipeline": speech-to-text → chat model → text-to-speech,
 * each an OpenAI-compatible HTTP endpoint that can point at a different vendor
 * (OpenAI, Groq, xAI, a local whisper.cpp / Ollama / Kokoro server, …).
 *
 * Slower than a live speech-to-speech socket — the wearer's whole sentence is
 * transcribed before the model starts — but it runs with nearly any model,
 * including fully offline ones. Turn-taking is done here (vad.ts), since no
 * upstream is listening to the stream.
 */

type PipelineStage = ChatStage;

export type PipelineSettings = {
  stt: PipelineStage;
  llm: PipelineStage;
  tts: PipelineStage & {
    voice(gender: VoiceGender): string;
    /** Rate of raw PCM responses. A WAV response states its own. */
    sampleRate: number;
    /** `response_format` asked of the speech server: "pcm" or "wav". */
    format?: string;
  };
};

const OPENAI_BASE = "https://api.openai.com/v1";

type StageDefaults = { baseUrl: string; model: string };

function stage(prefix: string, name: string, defaults: StageDefaults, keys: string[]): PipelineStage {
  return {
    baseUrl: (env(`${prefix}_${name}_BASE_URL`, `${prefix}_BASE_URL`) ?? defaults.baseUrl).replace(/\/+$/, ""),
    apiKey: env(`${prefix}_${name}_API_KEY`, `${prefix}_API_KEY`, ...keys) ?? "",
    model: env(`${prefix}_${name}_MODEL`) ?? defaults.model
  };
}

/** A local model may first have to be loaded into memory, so it gets twice as long to start answering. */
const LOCAL_FIRST_BYTE_MS = 2 * DEFAULT_STREAM_DEADLINES.firstChunkMs;

/** What a stage may take to answer, from `PREFIX_<STAGE>_FIRST_BYTE_MS` and `PREFIX_<STAGE>_STALL_MS`, or
 *  the same without the stage for the chat model and the speech server both. */
function streamDeadlines(prefix: string, name: string): StreamDeadlines {
  const firstByte = milliseconds(env(`${prefix}_${name}_FIRST_BYTE_MS`, `${prefix}_FIRST_BYTE_MS`));
  const stall = milliseconds(env(`${prefix}_${name}_STALL_MS`, `${prefix}_STALL_MS`));
  return {
    firstChunkMs: firstByte ?? (prefix === "LOCAL" ? LOCAL_FIRST_BYTE_MS : DEFAULT_STREAM_DEADLINES.firstChunkMs),
    stallMs: stall ?? DEFAULT_STREAM_DEADLINES.stallMs
  };
}

/** A duration from the environment: `0` turns the deadline off, anything else is kept to between a second
 *  and ten minutes, and what is not a number counts as not set. */
function milliseconds(raw: string | undefined): number | undefined {
  const value = Number(raw);
  if (raw === undefined || !Number.isFinite(value) || value < 0) return undefined;
  return value === 0 ? 0 : Math.min(600_000, Math.max(1000, Math.round(value)));
}

function settingsFrom(
  prefix: string,
  defaults: {
    stt: StageDefaults;
    llm: StageDefaults;
    tts: StageDefaults;
    voice: [female: string, male: string];
    format: string;
  },
  keys: string[]
): PipelineSettings {
  const rate = Number(env(`${prefix}_TTS_SAMPLE_RATE`));
  return {
    stt: stage(prefix, "STT", defaults.stt, keys),
    // The relay cannot tell whether a chat model sees pictures, so the owner says so.
    llm: {
      ...stage(prefix, "LLM", defaults.llm, keys),
      images: env(`${prefix}_LLM_IMAGES`)?.toLowerCase() === "on",
      deadlines: streamDeadlines(prefix, "LLM")
    },
    tts: {
      ...stage(prefix, "TTS", defaults.tts, keys),
      deadlines: streamDeadlines(prefix, "TTS"),
      voice: (gender) =>
        gender === "male"
          ? (env(`${prefix}_TTS_VOICE_MALE`) ?? defaults.voice[1])
          : (env(`${prefix}_TTS_VOICE`, `${prefix}_TTS_VOICE_FEMALE`) ?? defaults.voice[0]),
      sampleRate: Number.isFinite(rate) && rate >= 8000 ? rate : CLIENT_OUTPUT_RATE,
      format: env(`${prefix}_TTS_FORMAT`) ?? defaults.format
    }
  };
}

/** The hosted pipeline: OpenAI's endpoints unless a stage is pointed elsewhere. */
export function pipelineSettings(): PipelineSettings {
  return settingsFrom(
    "PIPELINE",
    {
      stt: { baseUrl: OPENAI_BASE, model: "whisper-1" },
      llm: { baseUrl: OPENAI_BASE, model: "gpt-4o-mini" },
      tts: { baseUrl: OPENAI_BASE, model: "gpt-4o-mini-tts" },
      voice: ["nova", "onyx"],
      format: "pcm"
    },
    ["OPENAI_API_KEY"]
  );
}

/**
 * The local pipeline: open-weight models on the owner's own hardware. The
 * defaults are the usual ports of three widely used OpenAI-compatible servers —
 * Speaches (faster-whisper) for speech-to-text, Ollama for the chat model and
 * Kokoro-FastAPI for text-to-speech — and every one can be re-pointed at any
 * other compatible server (whisper.cpp, llama.cpp, vLLM, LM Studio,
 * openedai-speech, …). See docs/local-models.md.
 */
export function localPipelineSettings(): PipelineSettings {
  const settings = settingsFrom(
    "LOCAL",
    {
      stt: { baseUrl: "http://localhost:8000/v1", model: "Systran/faster-whisper-small" },
      llm: { baseUrl: "http://localhost:11434/v1", model: "qwen3:8b" },
      tts: { baseUrl: "http://localhost:8880/v1", model: "kokoro" },
      voice: ["af_heart", "am_michael"],
      // WAV carries its own sample rate, so it works with servers that do not
      // produce 24 kHz or do not offer raw PCM at all.
      format: "wav"
    },
    []
  );
  // Thinking models spend a second or more on hidden reasoning before each spoken reply.
  // LOCAL_LLM_REASONING_EFFORT=default leaves the model's own behavior alone.
  const reasoningEffort = env("LOCAL_LLM_REASONING_EFFORT")?.toLowerCase() ?? "none";
  return reasoningEffort === "default" ? settings : { ...settings, llm: { ...settings.llm, reasoningEffort } };
}

// Speaker labels and timestamps that diarizing speech servers (MOSS-Transcribe-Diarize:
// "[0.52][S01]Hello there[1.87]") wrap around the words: [1.87], [00:01.87], [S01].
const TRANSCRIPT_MARKUP = /\[(?:\d{1,2}:)?\d{1,2}(?::\d{2})?(?:[.,]\d+)?s?\]|\[\d+(?:\.\d+)?s?\]|\[S\d{1,3}\]/g;

/** Just the words of a transcript, without diarization markup. */
export function spokenText(transcript: string): string {
  return transcript.replace(TRANSCRIPT_MARKUP, " ").replace(/\s+/g, " ").trim();
}

/** A local endpoint needs no key; a hosted one does. */
export function pipelineConfigured(settings: PipelineSettings = pipelineSettings()): boolean {
  return [settings.stt, settings.llm, settings.tts].every(
    (item) => Boolean(item.apiKey) || /\/\/(localhost|127\.0\.0\.1|\[::1\]|[^/]*\.local)([:/]|$)/i.test(item.baseUrl)
  );
}

/** The local pipeline is offered once the owner says it is there: LOCAL_VOICE=on,
 *  or any LOCAL_* endpoint or model set. Its defaults alone are not a claim
 *  that three servers are running on this machine. */
export function localPipelineEnabled(): boolean {
  if (env("LOCAL_VOICE")?.toLowerCase() === "on") return true;
  return (
    Boolean(env("LOCAL_BASE_URL")) ||
    ["STT", "LLM", "TTS"].some((name) => env(`LOCAL_${name}_BASE_URL`, `LOCAL_${name}_MODEL`))
  );
}

/**
 * Turns a text-to-speech response into 24 kHz mono PCM16. A RIFF/WAVE body is
 * recognised whatever format was asked for, and brings its own sample rate and
 * channel count; anything else is taken as raw PCM16 mono at `fallbackRate`.
 */
export function speechToPcm(body: Buffer, fallbackRate: number): Buffer {
  if (body.length < 12 || body.toString("ascii", 0, 4) !== "RIFF" || body.toString("ascii", 8, 12) !== "WAVE") {
    return resamplePcm16(body, fallbackRate, CLIENT_OUTPUT_RATE);
  }
  let rate = fallbackRate;
  let channels = 1;
  let bits = 16;
  let format = 1;
  let offset = 12;
  while (offset + 8 <= body.length) {
    const id = body.toString("ascii", offset, offset + 4);
    // Streaming servers write 0xFFFFFFFF (or 0) for sizes they do not know yet.
    const declared = body.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (id === "fmt " && start + 16 <= body.length) {
      format = body.readUInt16LE(start);
      channels = Math.max(1, body.readUInt16LE(start + 2));
      rate = body.readUInt32LE(start + 4) || fallbackRate;
      bits = body.readUInt16LE(start + 14);
    }
    if (id === "data") {
      const end = declared === 0 || declared > body.length - start ? body.length : start + declared;
      return resamplePcm16(monoPcm16(body.subarray(start, end), channels, bits, format), rate, CLIENT_OUTPUT_RATE);
    }
    offset = start + declared + (declared % 2);
  }
  return Buffer.alloc(0);
}

/** Down-mixes and converts WAV sample data to mono PCM16. */
function monoPcm16(data: Buffer, channels: number, bits: number, format: number): Buffer {
  if (channels === 1 && bits === 16 && format === 1) return data;
  // 16-bit integer, or 32-bit float (format 3) — what speech servers emit.
  if (!(bits === 16 && format === 1) && !(bits === 32 && format === 3)) return Buffer.alloc(0);
  const bytes = bits / 8;
  const frames = Math.floor(data.length / (bytes * channels));
  const output = Buffer.allocUnsafe(frames * 2);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel += 1) {
      const at = (frame * channels + channel) * bytes;
      sum += bits === 16 ? data.readInt16LE(at) / 32768 : data.readFloatLE(at);
    }
    const sample = Math.max(-1, Math.min(1, sum / channels));
    output.writeInt16LE(Math.round(sample * 32767), frame * 2);
  }
  return output;
}

// ---- Engine -----------------------------------------------------------------

export function createPipelineEngine(
  log: Logger,
  settings: PipelineSettings = pipelineSettings(),
  request: typeof fetch = fetch,
  vadOptions: VadOptions = {}
): VoiceEngine {
  let events: EngineEvents | undefined;
  let config: EngineConfig | undefined;
  let instructions = "";
  let closed = false;
  let pendingUser: string | undefined;
  // Counts the turns the wearer has begun. What a turn's words turn out to be is only of use
  // until the next one begins. Not the chat loop's generation: that also moves when the relay
  // has a line said or a reply is cancelled, and the words being written down then are still wanted.
  // A typed turn counts: words that are written down only after it are older than it.
  let spokenTurn = 0;
  /** The relay's own line while it is being said. */
  let saying: Promise<void> | undefined;
  /** Moves when an answer that waits for that line is no longer wanted. */
  let waiting = 0;

  async function transcribe(audio: Buffer, mine: number): Promise<void> {
    const form = new FormData();
    form.append(
      "file",
      new Blob([new Uint8Array(wavFromPcm16(audio, CLIENT_INPUT_RATE))], { type: "audio/wav" }),
      "speech.wav"
    );
    form.append("model", settings.stt.model);
    form.append("response_format", "json");
    const language = config?.languages.length === 1 ? config.languages[0] : undefined;
    if (language) form.append("language", language);
    if (config?.keyterms.length) form.append("prompt", config.keyterms.join(", "));
    const response = await request(`${settings.stt.baseUrl}/audio/transcriptions`, {
      method: "POST",
      headers: authHeaders(settings.stt),
      body: form,
      signal: AbortSignal.timeout(20_000)
    });
    if (!response.ok) throw await failure("Speech-to-text", response);
    const text = spokenText(((await response.json()) as { text?: string }).text ?? "");
    if (closed || mine !== spokenTurn) return;
    pendingUser = text || undefined;
    // An empty transcript still closes the turn the VAD opened: a turn of no words.
    events?.onRiderTranscript(text, true, !text);
  }

  async function synthesize(text: string, signal: AbortSignal): Promise<Buffer> {
    const deadlines = new UpstreamDeadlines(settings.tts.deadlines ?? DEFAULT_STREAM_DEADLINES, "Text-to-speech");
    const response = await deadlines.head(
      request(`${settings.tts.baseUrl}/audio/speech`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders(settings.tts) },
        body: JSON.stringify({
          model: settings.tts.model,
          voice: settings.tts.voice(config?.voiceGender ?? "female"),
          input: text,
          response_format: settings.tts.format ?? "pcm"
        }),
        signal: AbortSignal.any([signal, deadlines.signal])
      })
    );
    if (!response.ok || !response.body) throw await failure("Text-to-speech", response);
    const pieces: Uint8Array[] = [];
    for await (const piece of deadlines.pieces(response.body)) pieces.push(piece);
    return speechToPcm(Buffer.concat(pieces), settings.tts.sampleRate);
  }

  const chat = createChatLoop({
    log,
    request,
    label: "pipeline",
    stage: () => settings.llm,
    events: () => events,
    tools: () => config?.tools ?? [],
    instructions: () => instructions,
    closed: () => closed,
    newSpeaker({ signal, current }) {
      // Sentences are synthesized as they complete but played strictly in order.
      let speechTail: Promise<void> = Promise.resolve();
      const speak = (sentence: string) => {
        const audio = synthesize(sentence, signal);
        audio.catch(() => undefined);
        speechTail = speechTail.then(async () => {
          const pcm = await audio;
          if (current()) events?.onAgentAudio(pcm);
        });
        // `finish` reports a failure, but runs later or not at all after a barge-in. Until then
        // an unobserved rejection here would take the whole relay down.
        speechTail.catch(() => undefined);
      };
      return { sentence: speak, finish: () => speechTail };
    }
  });

  /** A picture waits for the next user turn; with words it is that turn. */
  function sendImage(image: EngineImage, text?: string): void {
    if (closed) return;
    chat.addImage(image);
    if (!text) return;
    spokenTurn += 1;
    pendingUser = undefined;
    void chat.reply(text);
  }

  const vad = createVad(
    {
      onStart() {
        if (closed) return;
        spokenTurn += 1;
        // Barge-in: whatever is being generated or queued stops now.
        const wasReplying = chat.replying;
        chat.stop();
        events?.onSpeechStarted();
        if (wasReplying) chat.endReply(true);
      },
      onBlip() {
        // The turn that was opened has to end, or the session waits for its words for good.
        if (!closed) events?.onRiderTranscript("", true, true);
      },
      onEnd(audio) {
        if (closed) return;
        events?.onSpeechEnded?.();
        const mine = spokenTurn;
        transcribe(audio, mine).catch((error: unknown) => {
          if (closed || mine !== spokenTurn) return;
          const message = error instanceof Error ? error.message : String(error);
          log.warn("pipeline transcription failed", { message });
          events?.onError(message);
          // A failed transcription is not a turn of no words: its words are unknown.
          events?.onRiderTranscript("", true);
        });
      }
    },
    vadOptions
  );

  return {
    responseMode: "manual-only",
    async connect(engineConfig, engineEvents) {
      events = engineEvents;
      config = engineConfig;
      instructions = engineConfig.instructions;
      if (!pipelineConfigured(settings)) {
        throw new Error(
          "Voice pipeline: set PIPELINE_API_KEY (or OPENAI_API_KEY), or point the stages at local servers"
        );
      }
    },
    sendAudio(pcm) {
      if (!closed) vad.push(pcm);
    },
    endInput() {
      if (!closed) vad.end();
    },
    respond() {
      if (closed) return;
      const userText = pendingUser;
      pendingUser = undefined;
      if (!userText) return;
      if (!saying) {
        void chat.reply(userText);
        return;
      }
      // These words were written down while the relay's own line was being said. The line is
      // not the answer to cut short: it is heard out, and they are answered after it unless the
      // wearer has begun something newer by then.
      const mine = spokenTurn;
      const ticket = ++waiting;
      void saying.then(() => {
        if (!closed && mine === spokenTurn && ticket === waiting) void chat.reply(userText);
      });
    },
    cancel() {
      waiting += 1;
      const wasReplying = chat.replying;
      chat.stop();
      if (wasReplying) chat.endReply(true);
    },
    say(text) {
      if (closed) return;
      const line = chat.reply(undefined, text).catch(() => undefined);
      saying = line;
      void line.then(() => {
        if (saying === line) saying = undefined;
      });
    },
    updateInstructions(next) {
      instructions = next;
    },
    updateTools(tools) {
      // Read per chat request, so the next reply already sees the new set.
      if (config) config = { ...config, tools };
    },
    addContext(text) {
      chat.addContext(text);
    },
    sendToolResult(callId, output) {
      chat.sendToolResult(callId, output);
    },
    sayDuringTool(callId, line) {
      chat.sayDuringTool(callId, line);
    },
    // Only when the owner said the chat model sees pictures (PIPELINE_LLM_IMAGES / LOCAL_LLM_IMAGES).
    ...(settings.llm.images
      ? { sendImage, sendVideoFrame: (image: EngineImage | undefined) => chat.setFrame(image) }
      : {}),
    sendText(text) {
      if (closed) return;
      spokenTurn += 1;
      pendingUser = undefined;
      void chat.reply(text);
    },
    close() {
      closed = true;
      chat.stop();
      vad.reset();
    }
  };
}
