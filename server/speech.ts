/**
 * Turning generated text into audio the helmet can play.
 *
 * The relay produces deterministic confirmations ("拍好了。") and sends them as
 * transcript events marked `useBrowserSpeech`. Web and mobile speak those
 * themselves; the board has no transcript case and drops them, so the one
 * client with no screen never hears the line whose whole purpose is that the
 * rider hears the truth rather than the model's chatter.
 *
 * The request shape is copied from rdk/vision/tools/render_alerts.py, which is
 * proven against the real service. 24 kHz mono PCM16 is not a preference: it is
 * what the board's downlink plays.
 */

export const TTS_ENDPOINT = "https://openspeech.bytedance.com/api/v1/tts";
export const TTS_RATE = 24_000;

const DEFAULT_VOICE = "zh_female_qingxin";
const DEFAULT_TIMEOUT_MS = 2_000;
/** The confirmation vocabulary is a handful of phrases; this is headroom, and a
 *  bound so a future caller passing dynamic text cannot grow the map forever. */
const DEFAULT_MAX_ENTRIES = 64;

export type SynthesizerOptions = {
  appid?: string;
  token?: string;
  voice?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxEntries?: number;
  /**
   * Called with a short reason string on each distinct synthesis failure
   * (rejected response, no audio data, timeout, thrown fetch) — never with the
   * token or the request body. The missing-credentials path is NOT a failure
   * (it is the documented configured-off state) and fires this at most once,
   * so a relay with no `DOUBAO_TTS_*` set doesn't log on every confirmation,
   * while a wrong appid/token — which fails on every call — stays visible.
   */
  onFailure?: (reason: string) => void;
};

/**
 * Text to raw PCM16 at TTS_RATE, or null.
 *
 * Null rather than throwing, always: this sits on the device-confirmation path,
 * and a confirmation that fails to synthesise must degrade to the silence we
 * have today, never to an exception in the reconciliation. `onFailure` is the
 * only way a caller can tell "not configured" apart from "rejected" — both
 * return null identically here.
 *
 * `signal`: the caller no longer wants the line (it went out of date): the
 * request is stopped, and null returned. That is not a failure.
 */
export function createSynthesizer(
  options: SynthesizerOptions
): (text: string, signal?: AbortSignal) => Promise<Buffer | null> {
  const {
    appid,
    token,
    voice = DEFAULT_VOICE,
    fetchImpl = fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxEntries = DEFAULT_MAX_ENTRIES,
    onFailure
  } = options;

  const cache = new Map<string, Buffer>();
  // The configured-off state, not a failure — see onFailure's doc comment.
  // Every call hits this branch when credentials are absent, so it must log
  // at most once rather than once per confirmation.
  let loggedMissingCredentials = false;

  return async function synthesize(text: string, signal?: AbortSignal): Promise<Buffer | null> {
    if (!appid || !token) {
      if (!loggedMissingCredentials) {
        loggedMissingCredentials = true;
        onFailure?.("not configured — DOUBAO_TTS_APPID/DOUBAO_TTS_TOKEN not set");
      }
      return null;
    }

    const hit = cache.get(text);
    if (hit) return hit;

    const payload = {
      app: { appid, token, cluster: "volcano_tts" },
      user: { uid: "max-relay" },
      audio: { voice_type: voice, encoding: "pcm", rate: TTS_RATE },
      request: { reqid: text.slice(0, 16) || "speech", text, operation: "query" }
    };

    if (signal?.aborted) return null;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    const stop = () => abort.abort();
    signal?.addEventListener("abort", stop, { once: true });
    try {
      const response = await fetchImpl(TTS_ENDPOINT, {
        method: "POST",
        headers: { Authorization: `Bearer;${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: abort.signal
      });
      if (!response.ok) {
        onFailure?.(`rejected — http ${response.status}`);
        return null;
      }
      const body = (await response.json()) as { data?: string };
      if (!body.data) {
        onFailure?.("response had no audio data");
        return null;
      }

      const pcm = Buffer.from(body.data, "base64");
      // Only successes are cached. A transient failure must not poison the
      // phrase for the life of the process.
      if (cache.size >= maxEntries) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(text, pcm);
      return pcm;
    } catch (error) {
      // Stopped by the caller: nothing went wrong.
      if (signal?.aborted) return null;
      onFailure?.(
        abort.signal.aborted ? "timed out" : `request threw — ${error instanceof Error ? error.message : String(error)}`
      );
      return null;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    }
  };
}

/** What came of a line the speaker was asked to say on the board (the relay's metrics count it, as they do
 *  the phones' lines). */
type LineOutcome = "Delivered" | "Failed" | "Cancelled" | "Expired";

export type SpeakerOptions = {
  /** `signal` aborts when the line is given up while it is being made: the request is stopped. */
  synthesize: (text: string, signal?: AbortSignal) => Promise<Buffer | null>;
  sendAudio: (pcm: Buffer) => void;
  /** The session's client platform. See server/hazard-injector.ts for the same gate. */
  platform: () => string | undefined;
  onError?: (error: unknown) => void;
  /** A line is to be said on the board (it is counted once it reaches its turn there). */
  onRequested?: () => void;
  /** What came of it: its audio sent, not made, dropped (by beforeStart, beforeSend, the platform going
   *  or the speaker stopping), or out of date before it could be said. `latencyMs`: from its request. */
  onOutcome?: (outcome: LineOutcome, latencyMs: number) => void;
};

export type SpeakOptions = {
  expiresAt?: number;
  now?: () => number;
  beforeStart?: () => boolean | Promise<boolean>;
  /** Called when the line is about to be heard: its audio is made and nothing has dropped it, and it
   *  is sent next. Also when it cannot be made, unless it has expired by then: its words are then all
   *  there is of it. Never for a line that is dropped (expired, or refused by beforeStart or
   *  beforeSend). */
  onStart?: () => void;
  /** Runs once the line is synthesized, before any of its audio is sent: it may wait for the channel
   *  to be free. `false` drops the line. The line's expiry is checked again after it. */
  beforeSend?: () => boolean | Promise<boolean>;
  /** The line cuts what is under way rather than wait for it to end: it does not wait behind lines
   *  that are waiting either. Lines that interrupt are said in the order they were asked for, and so
   *  are lines that do not. */
  interrupts?: boolean;
};

/**
 * 20 ms of 24 kHz mono PCM16: 480 samples * 2 bytes/sample = 960 bytes.
 *
 * This is not a tuning knob, it is a correctness requirement. The board's
 * `pump()` (rdk/agent/src/audio/playback.ts) tests its `MAX_QUEUE_MS` cap
 * BEFORE shifting a chunk off its queue — so the cap bounds when a pump cycle
 * *starts* consuming, never how much of one already-dequeued chunk it may
 * hand to aplay. It cannot subdivide a chunk. One `client.send` here is one
 * WebSocket message, is one `onVoice`, is one `playback.write` call
 * (rdk/agent/src/relay.ts) — one chunk, whatever size it is. Handing over a
 * whole utterance in a single send therefore produces one chunk far larger
 * than MAX_QUEUE_MS can meter (measured: 192,000 bytes / 2000 ms in one write,
 * versus 7,680 bytes / 80 ms per 20 ms chunk), which both misaligns the AEC
 * far-end reference against the mic and, if a barge-in `flush()` lands while
 * that giant chunk is still draining to the DAC, discards audio whose earlier
 * portion the speaker already played — the reference is told to forget sound
 * that is still physically echoing. Chunking at the relay is what makes the
 * board's pacing guarantee hold for this producer, exactly as it already does
 * for Doubao's own voice.
 */
const SPEAKER_CHUNK_BYTES = 960;

/** Splits `pcm` into SPEAKER_CHUNK_BYTES pieces. The final piece may be
 *  smaller than a full chunk, and is still returned — never dropped. */
function chunkPcm(pcm: Buffer): Buffer[] {
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < pcm.length; offset += SPEAKER_CHUNK_BYTES) {
    chunks.push(pcm.subarray(offset, Math.min(offset + SPEAKER_CHUNK_BYTES, pcm.length)));
  }
  return chunks;
}

/**
 * Speaks generated text on clients that cannot speak it themselves.
 *
 * Only "embedded": web and mobile already say `useBrowserSpeech` transcripts
 * with their own TTS, so audio as well would double every confirmation.
 *
 * Sent in SPEAKER_CHUNK_BYTES (20 ms) pieces, one `sendAudio` call per chunk —
 * see that constant's comment for why an unchunked send breaks the board's
 * playback pacing instead of merely being unpaced.
 */
export function createSpeaker(options: SpeakerOptions): {
  speak(text: string, options?: SpeakOptions): Promise<void>;
  /** The session is over: a line still being made is not waited for. */
  stop(): void;
} {
  const { synthesize, sendAudio, platform, onError, onRequested, onOutcome } = options;
  // A line's audio goes out in one go once it may: two lines' chunks never interleave, whichever
  // queue each was in.
  let tail = Promise.resolve();
  let interruptingTail = Promise.resolve();
  /** Gives up the lines being made that are waited for only until they expire. */
  const givingUp = new Set<() => void>();

  /** A line's audio, or "expired" if the line expires before it is made, "stopped" if the speaker stops
   *  first: its making is stopped then, and the lines queued behind it do not wait for audio that could
   *  no longer be said. */
  function madeInTime(
    text: string,
    expiresAt: number | undefined,
    now: () => number
  ): Promise<Buffer | null | "expired" | "stopped"> {
    if (expiresAt === undefined) return synthesize(text);
    const making = new AbortController();
    const made = synthesize(text, making.signal);
    // Left to finish on its own, its failure is nobody's.
    made.catch(() => undefined);
    let settle: (why?: "expired" | "stopped") => void = () => {};
    const given = new Promise<"expired" | "stopped">((resolve) => {
      const timer = setTimeout(() => settle("expired"), Math.max(0, expiresAt - now()));
      const stopped = () => settle("stopped");
      settle = (why) => {
        clearTimeout(timer);
        givingUp.delete(stopped);
        if (!why) return;
        // Given up while it is being made: its request is stopped.
        making.abort();
        resolve(why);
      };
      givingUp.add(stopped);
    });
    return Promise.race([made, given]).finally(() => settle());
  }

  return {
    stop() {
      for (const giveUp of [...givingUp]) giveUp();
    },
    speak(text: string, speakOptions: SpeakOptions = {}): Promise<void> {
      const queue = speakOptions.interrupts ? interruptingTail : tail;
      const requestedAt = Date.now();
      const run = queue.then(async () => {
        if (!text.trim()) return;
        if (platform() !== "embedded") return;
        onRequested?.();
        const currentTime = speakOptions.now ?? Date.now;
        const outOfDate = () => speakOptions.expiresAt !== undefined && currentTime() >= speakOptions.expiresAt;
        const end = (outcome: LineOutcome) => onOutcome?.(outcome, Date.now() - requestedAt);
        // Dropped on the way: out of date by then, or let go by the caller (or the platform).
        const dropped = () => end(outOfDate() ? "Expired" : "Cancelled");
        if (speakOptions.beforeStart && !(await speakOptions.beforeStart())) return dropped();
        if (platform() !== "embedded") return dropped();
        if (outOfDate()) return end("Expired");

        let started = false;
        const start = () => {
          if (started) return;
          started = true;
          // A line that cannot be heard and is out of date by now is not shown either.
          if (outOfDate()) return;
          speakOptions.onStart?.();
        };
        try {
          const pcm = await madeInTime(text, speakOptions.expiresAt, currentTime);
          if (pcm === "expired") return end("Expired");
          if (pcm === "stopped") return end("Cancelled");
          if (!pcm) {
            start();
            return end(outOfDate() ? "Expired" : "Failed");
          }
          if (speakOptions.beforeSend && !(await speakOptions.beforeSend())) return dropped();
          if (platform() !== "embedded") return dropped();
          if (outOfDate()) return end("Expired");
          start();
          for (const chunk of chunkPcm(pcm)) sendAudio(chunk);
          end("Delivered");
        } catch (error) {
          // Silence is the documented degradation. Throwing here would take out
          // the reconciliation that tells the rider the truth.
          onError?.(error);
          start();
          end("Failed");
        }
      });
      if (speakOptions.interrupts) interruptingTail = run.catch(() => undefined);
      else tail = run.catch(() => undefined);
      return run;
    }
  };
}
