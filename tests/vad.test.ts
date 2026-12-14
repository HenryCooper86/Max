import path from "node:path";
import { describe, expect, it } from "vitest";
import { mixAtSnr } from "../scripts/audio-bench/mix";
import { synthesizeNoise, type NoiseKind } from "../scripts/audio-bench/noise";
import { readBenchWav, toPcm16 } from "../scripts/audio-bench/wav";
import { createVad, type VadOptions } from "../server/providers/live/vad";
import { SpeechProbability } from "../server/silero-vad";

/** 2.4 seconds of a spoken question, 16 kHz mono. */
const SPEECH = readBenchWav(path.join(import.meta.dirname, "fixtures", "speech-16k.wav"));

/** What the published ONNX model says of SPEECH under ONNX Runtime, frame by frame. */
// prettier-ignore
const REFERENCE = [0.01451, 0.0258, 0.42039, 0.66287, 0.96141, 0.99655, 0.99594, 0.99604, 0.99481, 0.99397, 0.99912, 0.99717, 0.99479, 0.99793, 0.9977, 0.99906, 0.99893, 0.99173, 0.99492, 0.9992, 0.99956, 0.99975, 0.99996, 0.99998, 0.99992, 0.99978, 0.99992, 0.99999, 0.99999, 0.99998, 0.99994, 0.99992, 0.99971, 0.9999, 0.99994, 0.99999, 0.99992, 0.99964, 0.99998, 0.99999, 0.99998, 0.99999, 1.0, 1.0, 0.99999, 0.99992, 0.99998, 0.99982, 0.99904, 0.99712, 0.99236, 0.98366, 0.99965, 0.99997, 0.99999, 0.99999, 0.99998, 1.0, 1.0, 1.0, 0.99999, 0.99984, 0.99961, 0.99998, 0.99999, 0.99999, 0.99999, 0.99997, 0.99979, 0.9997, 0.99915, 0.98361, 0.65572, 0.2715, 0.25951];

const scaled = (samples: Float32Array, gain: number) => samples.map((value) => value * gain);

/** Runs audio through the detector as a device sends it, 20 ms at a time. */
function detect(samples: Float32Array, options?: VadOptions) {
  const heard = { starts: 0, turns: [] as Buffer[], blips: 0 };
  const vad = createVad(
    {
      onStart: () => (heard.starts += 1),
      onEnd: (audio) => heard.turns.push(audio),
      onBlip: () => (heard.blips += 1)
    },
    options
  );
  const pcm = toPcm16(samples);
  for (let offset = 0; offset < pcm.length; offset += 640) vad.push(pcm.subarray(offset, offset + 640));
  return heard;
}

/** A detector told frame by frame what it hears: the turn-taking on its own. */
function scripted(chances: number[], options: VadOptions = {}) {
  const heard: string[] = [];
  let at = 0;
  const vad = createVad(
    {
      onStart: () => heard.push(`start ${at}`),
      onEnd: (audio) => heard.push(`end ${at}, ${audio.length / 1024} frames`),
      onBlip: () => heard.push(`blip ${at}`)
    },
    { minLevel: 0, speech: { next: () => chances[at]! }, ...options }
  );
  for (; at < chances.length; at += 1) vad.push(Buffer.alloc(1024));
  return heard;
}

const frames = (count: number, chance: number) => Array.from({ length: count }, () => chance);

describe("Silero VAD", () => {
  it("gives the numbers of the published model", () => {
    const detector = new SpeechProbability();
    const pcm = toPcm16(SPEECH);
    REFERENCE.forEach((expected, frame) => {
      const chance = detector.next(pcm.subarray(frame * 1024, (frame + 1) * 1024));
      expect(Math.abs(chance - expected), `frame ${frame}`).toBeLessThan(0.0005);
    });
  });

  it("keeps two streams apart", () => {
    const pcm = toPcm16(SPEECH);
    const alone = new SpeechProbability();
    const beside = new SpeechProbability();
    const other = new SpeechProbability();
    for (let frame = 0; frame < 40; frame += 1) {
      const audio = pcm.subarray(frame * 1024, (frame + 1) * 1024);
      other.next(Buffer.alloc(1024, frame));
      expect(beside.next(audio)).toBe(alone.next(audio));
    }
  });
});

describe("finding turns in the microphone audio", () => {
  it("finds a question, with the moment before it and all of its words", () => {
    const heard = detect(mixAtSnr(SPEECH, new Float32Array(0), null).samples);
    expect(heard.starts).toBe(1);
    expect(heard.turns).toHaveLength(1);
    const seconds = heard.turns[0]!.length / 32_000;
    // The 2.4 seconds said, up to 0.3 before them and the 0.7 of quiet that ended the turn.
    expect(seconds).toBeGreaterThan(2.9);
    expect(seconds).toBeLessThan(3.6);
  });

  it.each<[NoiseKind, number]>([
    ["engine", 5],
    ["engine", 0],
    ["street", 5],
    ["street", 0],
    ["wind", 0]
  ])("finds it in %s noise at %i dB, and nothing but it", (kind, snr) => {
    const heard = detect(mixAtSnr(SPEECH, synthesizeNoise(kind, 10), snr).samples);
    expect(heard).toMatchObject({ starts: 1, blips: 0 });
    expect(heard.turns).toHaveLength(1);
  });

  it("does not take an engine, wind or traffic for speech", () => {
    for (const kind of ["engine", "wind", "street"] as const) {
      expect(detect(synthesizeNoise(kind, 60)).starts, kind).toBe(0);
    }
  });

  it("does not open a turn for a voice too faint to be the wearer's", () => {
    // What an echo canceller leaves of the assistant: plainly speech, and not to be answered.
    const faint = scaled(SPEECH, 0.01);
    expect(detect(faint, { minLevel: 0 }).starts).toBe(1);
    expect(detect(faint).starts).toBe(0);
  });

  it("takes audio in pieces of any size, from a buffer the caller uses again", () => {
    const turns: Buffer[] = [];
    const whole: Buffer[] = [];
    const pcm = toPcm16(mixAtSnr(SPEECH, new Float32Array(0), null).samples);
    const ragged = createVad({ onStart: () => undefined, onEnd: (audio) => turns.push(audio) });
    const reused = Buffer.alloc(334);
    for (let offset = 0; offset < pcm.length; offset += 334) {
      const length = pcm.copy(reused, 0, offset, offset + 334);
      ragged.push(reused.subarray(0, length));
    }
    createVad({ onStart: () => undefined, onEnd: (audio) => whole.push(audio) }).push(pcm);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.equals(whole[0]!)).toBe(true);
  });

  it("opens on three frames of speech in a row and closes after 0.7 s without", () => {
    expect(scripted([...frames(20, 0), ...frames(2, 0.9), 0, ...frames(10, 0.9), ...frames(30, 0)])).toEqual([
      "start 25",
      // 10 of speech, the 10 before them (the pre-roll) and 22 of quiet.
      "end 54, 42 frames"
    ]);
  });

  it("neither ends nor prolongs a turn on a frame it is unsure of", () => {
    const unsure = [...frames(10, 0.9), ...frames(10, 0), ...frames(5, 0.4), ...frames(12, 0)];
    expect(scripted(unsure)).toEqual(["start 2", "end 36, 37 frames"]);
  });

  it("says so when the turn it opened was too short to be speech", () => {
    expect(scripted([...frames(4, 0.9), ...frames(30, 0)])).toEqual(["start 2", "blip 25"]);
  });

  it("ends a turn that goes on for half a minute", () => {
    expect(scripted(frames(940, 0.9))[1]).toBe("end 936, 937 frames");
  });

  it("forgets the turn in hand when reset", () => {
    const heard: string[] = [];
    let chance = 0.9;
    const vad = createVad(
      { onStart: () => heard.push("start"), onEnd: () => heard.push("end"), onBlip: () => heard.push("blip") },
      { minLevel: 0, speech: { next: () => chance } }
    );
    vad.push(Buffer.alloc(10 * 1024));
    vad.reset();
    chance = 0;
    vad.push(Buffer.alloc(40 * 1024));
    expect(heard).toEqual(["start"]);
  });

  it("hands over the question in hand when the microphone is muted, and hears the next one as new", () => {
    const heard: string[] = [];
    const vad = createVad(
      { onStart: () => heard.push("start"), onEnd: () => heard.push("end"), onBlip: () => heard.push("blip") },
      { minLevel: 0, speech: { next: () => 0.9 } }
    );
    vad.push(Buffer.alloc(20 * 1024));
    vad.end();
    vad.push(Buffer.alloc(4 * 1024));
    vad.end();
    // Nothing in hand: nothing to end.
    vad.end();
    expect(heard).toEqual(["start", "end", "start", "blip"]);
  });
});
