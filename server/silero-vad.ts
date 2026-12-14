import fs from "node:fs";

/**
 * Silero VAD v6.2 (MIT, by the Silero Team): how likely is it that somebody is speaking?
 *
 * A small neural network trained on speech in real noise. The relay runs it itself, in plain TypeScript, so
 * there is no native library or download to set up. `models/silero-vad-v6.2-16k.f32` holds the weights of the
 * published ONNX model's 16 kHz half, unchanged (models/README.md says how the file was made), and the tests
 * hold the numbers that come out to those of the original run through ONNX Runtime.
 *
 * The network, for each 32 ms of audio with the 4 ms before it: a short-time Fourier transform, four small
 * convolutions, and an LSTM that remembers the stream so far.
 */

export const SPEECH_FRAME_SAMPLES = 512;
const CONTEXT = 64;
const PADDED = CONTEXT + SPEECH_FRAME_SAMPLES + CONTEXT;
const WINDOW = 256;
const HOP = 128;
const BINS = WINDOW / 2 + 1;
const STEPS = (PADDED - WINDOW) / HOP + 1;
const HIDDEN = 128;

type Convolution = { weights: Float32Array; bias: Float32Array; inputs: number; outputs: number; stride: number };

type Model = {
  /** Windowed cosines and sines, one row of `WINDOW` for each frequency. */
  cosines: Float32Array;
  sines: Float32Array;
  encoder: Convolution[];
  inputWeights: Float32Array;
  hiddenWeights: Float32Array;
  gateBias: Float32Array;
  outputWeights: Float32Array;
  outputBias: number;
};

/** The four convolutions: channels in, channels out, stride. Each looks at three steps. */
const ENCODER = [
  [BINS, 128, 1],
  [128, 64, 2],
  [64, 64, 2],
  [64, HIDDEN, 1]
] as const;
const KERNEL = 3;

let loaded: Model | undefined;

/** Reads the weights once; every stream shares them. */
function model(): Model {
  if (loaded) return loaded;
  const file = fs.readFileSync(new URL("./models/silero-vad-v6.2-16k.f32", import.meta.url));
  let offset = 0;
  const take = (count: number): Float32Array => {
    const values = new Float32Array(count);
    for (let index = 0; index < count; index += 1) values[index] = file.readFloatLE((offset + index) * 4);
    offset += count;
    return values;
  };
  const encoder = ENCODER.map(([inputs, outputs, stride]) => ({
    weights: take(outputs * inputs * KERNEL),
    bias: take(outputs),
    inputs,
    outputs,
    stride
  }));
  const inputWeights = take(4 * HIDDEN * HIDDEN);
  const hiddenWeights = take(4 * HIDDEN * HIDDEN);
  const gateBias = take(4 * HIDDEN);
  const recurrentBias = take(4 * HIDDEN);
  // The published model keeps two biases for each gate. Only their sum is ever used.
  for (let index = 0; index < gateBias.length; index += 1) gateBias[index]! += recurrentBias[index]!;
  const outputWeights = take(HIDDEN);
  const outputBias = take(1)[0]!;
  if (offset * 4 !== file.length) throw new Error("The speech detector's weights file is not the one expected");

  const cosines = new Float32Array(BINS * WINDOW);
  const sines = new Float32Array(BINS * WINDOW);
  for (let bin = 0; bin < BINS; bin += 1) {
    for (let index = 0; index < WINDOW; index += 1) {
      const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / WINDOW);
      const angle = (2 * Math.PI * ((bin * index) % WINDOW)) / WINDOW;
      cosines[bin * WINDOW + index] = Math.cos(angle) * hann;
      sines[bin * WINDOW + index] = Math.sin(angle) * hann;
    }
  }
  loaded = { cosines, sines, encoder, inputWeights, hiddenWeights, gateBias, outputWeights, outputBias };
  return loaded;
}

/** One convolution and its ReLU. `input` holds `steps` values for each channel, one channel after another. */
function convolve(input: Float32Array, steps: number, layer: Convolution): Float32Array {
  const { weights, bias, inputs, outputs, stride } = layer;
  const outSteps = Math.floor((steps - 1) / stride) + 1;
  const output = new Float32Array(outputs * outSteps);
  for (let out = 0; out < outputs; out += 1) {
    for (let step = 0; step < outSteps; step += 1) {
      const centre = step * stride;
      let sum = bias[out]!;
      let weight = out * inputs * KERNEL;
      for (let channel = 0, row = centre; channel < inputs; channel += 1, row += steps, weight += KERNEL) {
        sum += weights[weight + 1]! * input[row]!;
        // Beyond either end there is silence.
        if (centre > 0) sum += weights[weight]! * input[row - 1]!;
        if (centre + 1 < steps) sum += weights[weight + 2]! * input[row + 1]!;
      }
      output[out * outSteps + step] = sum > 0 ? sum : 0;
    }
  }
  return output;
}

const sigmoid = (value: number) => 1 / (1 + Math.exp(-value));

/** Listens to one stream. It remembers what came before, so keep one for each session. */
export class SpeechProbability {
  private readonly model = model();
  private readonly audio = new Float32Array(PADDED);
  private readonly spectrum = new Float32Array(BINS * STEPS);
  private readonly gates = new Float32Array(4 * HIDDEN);
  private readonly hidden = new Float32Array(HIDDEN);
  private readonly cell = new Float32Array(HIDDEN);

  /** The chance, 0 to 1, that the next 512 samples (32 ms of 16 kHz PCM16) hold speech. */
  next(pcm: Buffer): number {
    const { audio, model } = this;
    // The end of the last frame leads into this one; the end of this one is mirrored past its edge.
    audio.copyWithin(0, SPEECH_FRAME_SAMPLES, SPEECH_FRAME_SAMPLES + CONTEXT);
    for (let index = 0; index < SPEECH_FRAME_SAMPLES; index += 1) {
      audio[CONTEXT + index] = pcm.readInt16LE(index * 2) / 32_768;
    }
    const last = CONTEXT + SPEECH_FRAME_SAMPLES - 1;
    for (let index = 1; index <= CONTEXT; index += 1) audio[last + index] = audio[last - index]!;

    this.transform();
    let features: Float32Array = this.spectrum;
    let steps = STEPS;
    for (const layer of model.encoder) {
      features = convolve(features, steps, layer);
      steps = features.length / layer.outputs;
    }
    this.remember(features);

    let sum = model.outputBias;
    for (let index = 0; index < HIDDEN; index += 1) {
      const value = this.hidden[index]!;
      if (value > 0) sum += value * model.outputWeights[index]!;
    }
    return sigmoid(sum);
  }

  /** Fills `spectrum` with the strength of each frequency at each step. */
  private transform(): void {
    const { audio, spectrum } = this;
    const { cosines, sines } = this.model;
    for (let bin = 0; bin < BINS; bin += 1) {
      const row = bin * WINDOW;
      for (let step = 0; step < STEPS; step += 1) {
        const start = step * HOP;
        let real = 0;
        let imaginary = 0;
        for (let index = 0; index < WINDOW; index += 1) {
          const sample = audio[start + index]!;
          real += sample * cosines[row + index]!;
          imaginary += sample * sines[row + index]!;
        }
        spectrum[bin * STEPS + step] = Math.sqrt(real * real + imaginary * imaginary);
      }
    }
  }

  /** One step of the LSTM. Its gates are laid out input, forget, candidate, output. */
  private remember(features: Float32Array): void {
    const { gates, hidden, cell } = this;
    const { inputWeights, hiddenWeights, gateBias } = this.model;
    for (let gate = 0; gate < gates.length; gate += 1) {
      const row = gate * HIDDEN;
      let sum = gateBias[gate]!;
      for (let index = 0; index < HIDDEN; index += 1) {
        sum += inputWeights[row + index]! * features[index]! + hiddenWeights[row + index]! * hidden[index]!;
      }
      gates[gate] = sum;
    }
    for (let index = 0; index < HIDDEN; index += 1) {
      cell[index] =
        sigmoid(gates[HIDDEN + index]!) * cell[index]! + sigmoid(gates[index]!) * Math.tanh(gates[2 * HIDDEN + index]!);
      hidden[index] = sigmoid(gates[3 * HIDDEN + index]!) * Math.tanh(cell[index]!);
    }
  }
}
