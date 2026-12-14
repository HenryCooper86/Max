import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { CAPTURE_WORKLET } from "../sdk/src/audio";
import { PcmFramer } from "../sdk/src/protocol";

type Capture = (samples: Float32Array, rate: number) => Int16Array;

/** Runs a worklet's source as the browser's audio thread would, 128 samples at a time. */
const worklet =
  (source: string): Capture =>
  (samples, rate) => {
    const frames: Int16Array[] = [];
    let Processor: (new () => { process(inputs: Float32Array[][]): boolean }) | undefined;
    vm.runInNewContext(source, {
      AudioWorkletProcessor: class {
        port = {
          postMessage: (message: { type: string; pcm?: ArrayBuffer }) => {
            if (message.type === "frame") frames.push(new Int16Array(message.pcm!));
          }
        };
      },
      Int16Array,
      Float32Array,
      Float64Array,
      Math,
      sampleRate: rate,
      registerProcessor: (_name: string, processor: typeof Processor) => (Processor = processor)
    });
    const processor = new Processor!();
    for (let i = 0; i < samples.length; i += 128) processor.process([[samples.subarray(i, i + 128)]]);
    return join(frames);
  };

function join(frames: Int16Array[]): Int16Array {
  const out = new Int16Array(frames.length * 320);
  frames.forEach((frame, i) => out.set(frame, i * 320));
  return out;
}

const tone = (hz: number, rate: number, seconds = 0.5) =>
  Float32Array.from({ length: rate * seconds }, (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / rate));

/** What came through of a tone, in dB, whatever frequency it came out at. */
function gain(capture: Capture, hz: number, rate: number): number {
  const out = capture(tone(hz, rate), rate).subarray(320);
  const rms = Math.sqrt(out.reduce((sum, sample) => sum + (sample / 32768) ** 2, 0) / out.length);
  return 20 * Math.log10(rms / (0.5 / Math.SQRT2));
}

const captures: Array<[string, Capture]> = [
  ["the site's worklet", worklet(readFileSync(new URL("../public/pcm-worklet.js", import.meta.url), "utf8"))],
  ["the SDK's worklet", worklet(CAPTURE_WORKLET())],
  ["the SDK's main-thread fallback", (samples, rate) => join(new PcmFramer(rate).push(samples))]
];

describe.each(captures)("the microphone at 16 kHz (%s)", (_name, capture) => {
  it.each([44_100, 48_000, 96_000])("keeps speech and lets nothing above 8 kHz fold onto it, from %i Hz", (rate) => {
    for (const hz of [200, 1000, 3000, 5000]) expect(Math.abs(gain(capture, hz, rate))).toBeLessThan(0.5);
    // Averaging alone let 10 kHz through at -6 dB, as a 6 kHz tone.
    for (const hz of [9500, 10_000, 12_000, 15_000]) expect(gain(capture, hz, rate)).toBeLessThan(-38);
  });

  it("gives as much audio as went in, at any rate", () => {
    for (const rate of [8000, 16_000, 24_000, 44_100, 48_000])
      expect(capture(new Float32Array(rate), rate)).toHaveLength(16_000);
  });

  it("is the same audio from every copy of the algorithm", () => {
    const samples = tone(440, 44_100);
    expect(capture(samples, 44_100)).toEqual(captures[0]![1](samples, 44_100));
  });
});
