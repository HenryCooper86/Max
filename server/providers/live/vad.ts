import { SPEECH_FRAME_SAMPLES, SpeechProbability } from "../../silero-vad";
import { CLIENT_INPUT_RATE } from "./engine";

/**
 * Finds the wearer's turns in the microphone audio, for the backends that have no upstream listening to it
 * (the speech-to-text pipelines).
 *
 * Two questions are asked of every 32 ms:
 *
 * - Is it speech? Silero VAD answers (server/silero-vad.ts). It tells a voice from an engine, traffic or wind
 *   at the same loudness, which a loudness detector cannot.
 * - Is it near? A turn opens only for a voice above `minLevel`. The network also hears a voice far too faint to
 *   be the wearer's: a television next door, or what an echo canceller left of the assistant itself, which would
 *   make the assistant stop for its own words. Low rumble is filtered out of the level first, so wind does not
 *   lend a faint voice the loudness it lacks.
 *
 * Once a turn is open only the first question counts, so the soft end of a sentence is not cut off.
 */

const FRAME_BYTES = SPEECH_FRAME_SAMPLES * 2;
const FRAME_MS = (SPEECH_FRAME_SAMPLES * 1000) / CLIENT_INPUT_RATE;

/** At or above this a frame is speech; below `QUIET` it is not. In between it neither holds a turn open nor ends it. */
const SPEECH = 0.5;
const QUIET = 0.35;

/** Wind and engine rumble carry most of their energy below this, and speech very little that a listener needs.
 *  Filtered twice over, so 60 Hz is cut by about 20 dB while 300 Hz loses about 3. */
const RUMBLE_CUTOFF_HZ = 200;

/** Audio kept from before a turn opens: the first sound of a word is often too soft to be noticed. */
const PRE_ROLL_FRAMES = Math.ceil(300 / FRAME_MS);

export type VadOptions = {
  /** Frames of speech in a row that open a turn. */
  startFrames?: number;
  /** Trailing quiet that closes a turn. */
  endSilenceMs?: number;
  /** A turn with less speech than this is a blip: a cough, a click. */
  minSpeechMs?: number;
  maxSpeechMs?: number;
  /** How loud a voice must be to open a turn, PCM16 RMS (measured after the rumble filter). */
  minLevel?: number;
  /** The chance that 512 samples of PCM16 hold speech. Silero VAD unless a test brings its own. */
  speech?: { next(pcm: Buffer): number };
};

export type VadHandlers = {
  onStart(): void;
  onEnd(audio: Buffer): void;
  /** The turn that had opened was too short to be speech. Nothing in it is worth transcribing. */
  onBlip?(): void;
};

export type Vad = {
  push(pcm: Buffer): void;
  /** No more audio is coming for now (the microphone was muted): the turn in hand, if any, ends here. */
  end(): void;
  /** Forgets everything, the turn in hand included. */
  reset(): void;
};

export function createVad(handlers: VadHandlers, options: VadOptions = {}): Vad {
  const startFrames = options.startFrames ?? 3;
  const endFrames = Math.ceil((options.endSilenceMs ?? 700) / FRAME_MS);
  const minFrames = Math.floor((options.minSpeechMs ?? 200) / FRAME_MS);
  const maxFrames = Math.floor((options.maxSpeechMs ?? 30_000) / FRAME_MS);
  const minLevel = options.minLevel ?? 450;
  const speech = options.speech ?? new SpeechProbability();
  // One-pole high-pass, y[n] = k · (y[n-1] + x[n] - x[n-1]), applied twice.
  const highPass = 1 / (1 + (2 * Math.PI * RUMBLE_CUTOFF_HZ) / CLIENT_INPUT_RATE);

  let pending: Buffer = Buffer.alloc(0);
  let speaking = false;
  let speechRun = 0;
  let quietRun = 0;
  let spoken = 0;
  let preRoll: Buffer[] = [];
  let captured: Buffer[] = [];
  let firstIn = 0;
  let firstOut = 0;
  let secondOut = 0;

  /** Loudness of a frame with the rumble taken out. */
  function levelOf(data: Buffer): number {
    let sum = 0;
    for (let index = 0; index < SPEECH_FRAME_SAMPLES; index += 1) {
      const sample = data.readInt16LE(index * 2);
      const first = highPass * (firstOut + sample - firstIn);
      secondOut = highPass * (secondOut + first - firstOut);
      firstIn = sample;
      firstOut = first;
      sum += secondOut * secondOut;
    }
    return Math.sqrt(sum / SPEECH_FRAME_SAMPLES);
  }

  /** Forgets the turn in hand, if there is one. */
  function clear(): void {
    speaking = false;
    captured = [];
    speechRun = 0;
    quietRun = 0;
    spoken = 0;
  }

  function frame(data: Buffer): void {
    const level = levelOf(data);
    const chance = speech.next(data);
    if (!speaking) {
      preRoll.push(data);
      if (preRoll.length > PRE_ROLL_FRAMES + startFrames) preRoll.shift();
      speechRun = chance >= SPEECH && level >= minLevel ? speechRun + 1 : 0;
      if (speechRun < startFrames) return;
      speaking = true;
      captured = preRoll;
      preRoll = [];
      spoken = speechRun;
      quietRun = 0;
      handlers.onStart();
      return;
    }
    captured.push(data);
    if (chance >= SPEECH) {
      spoken += 1;
      quietRun = 0;
    } else if (chance < QUIET) {
      quietRun += 1;
    }
    if (quietRun >= endFrames || captured.length >= maxFrames) close();
  }

  /** Ends the turn in hand, and hands it over if it was speech. */
  function close(): void {
    const audio = captured;
    const enough = spoken >= minFrames;
    clear();
    if (enough) handlers.onEnd(Buffer.concat(audio));
    else handlers.onBlip?.();
  }

  return {
    push(pcm) {
      pending = pending.length ? Buffer.concat([pending, pcm]) : pcm;
      let offset = 0;
      while (pending.length - offset >= FRAME_BYTES) {
        frame(pending.subarray(offset, offset + FRAME_BYTES));
        offset += FRAME_BYTES;
      }
      // A copy: the caller may reuse its buffer before the rest is processed.
      pending = Buffer.from(pending.subarray(offset));
    },
    end() {
      pending = Buffer.alloc(0);
      preRoll = [];
      if (speaking) close();
      else clear();
    },
    reset() {
      pending = Buffer.alloc(0);
      preRoll = [];
      clear();
    }
  };
}
