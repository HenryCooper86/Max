// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { playRemoteVoice } from "../src/lib/remote-voice";

// The assistant's voice on a WebRTC session: cut at once, and held down under a safety warning.

let loudness = 0;
const gains: [number, number][] = [];
const node = (extra: object = {}) => ({ connect: vi.fn(), disconnect: vi.fn(), ...extra });
const context = {
  currentTime: 0,
  createMediaStreamSource: () => node(),
  createGain: () =>
    node({
      gain: { cancelScheduledValues() {}, setValueAtTime: (value: number, at: number) => gains.push([value, at]) }
    }),
  createAnalyser: () =>
    node({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => void samples.fill(loudness) })
} as unknown as AudioContext;
const clock = context as unknown as { currentTime: number };

beforeEach(() => {
  vi.useFakeTimers();
  loudness = 0;
  gains.length = 0;
  vi.stubGlobal(
    "Audio",
    class {
      muted = false;
      srcObject: unknown = null;
      play = async () => undefined;
      pause() {}
    }
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("knows when the voice is heard, silences it when cut, and keeps it under a warning", () => {
  let warning = false;
  const voice = playRemoteVoice(context, node() as unknown as AudioNode, {} as MediaStream, () => warning);
  vi.advanceTimersByTime(100);
  expect(voice.isSpeaking()).toBe(false);
  loudness = 0.1;
  vi.advanceTimersByTime(50);
  expect(voice.isSpeaking()).toBe(true);

  // Cut: not speaking from now on, and silent until what was on its way has been quiet for a moment.
  voice.cut();
  expect(voice.isSpeaking()).toBe(false);
  vi.advanceTimersByTime(250);
  expect(voice.isSpeaking()).toBe(false);
  expect(gains).toEqual([[0, 0]]);
  loudness = 0;
  vi.advanceTimersByTime(150);
  expect(gains).toEqual([
    [0, 0],
    [1, 0]
  ]);
  expect(voice.isSpeaking()).toBe(false);

  gains.length = 0;
  warning = true;
  vi.advanceTimersByTime(50);
  expect(gains).toEqual([[0.1, 0]]);
  // Cut while the warning is said: it does not come back louder than that. The next reply is heard after half a
  // second even if it follows without a gap.
  loudness = 0.1;
  voice.cut();
  vi.advanceTimersByTime(50);
  expect(gains.at(-1)).toEqual([0, 0]);
  clock.currentTime = 0.6;
  vi.advanceTimersByTime(50);
  expect(gains.at(-1)).toEqual([0.1, 0.6]);
  expect(voice.isSpeaking()).toBe(true);
  warning = false;
  vi.advanceTimersByTime(50);
  expect(gains.at(-1)).toEqual([1, 0.6]);

  voice.stop();
  gains.length = 0;
  warning = true;
  vi.advanceTimersByTime(500);
  expect(gains).toEqual([]);
});
