// AudioWorklet processor for helmet mic capture. Runs on the audio thread,
// so it does not glitch when the main thread (React/WebSocket) is busy.
//
// It downsamples mono mic audio to 16 kHz, emits 20 ms (320-sample) PCM16
// frames over the message port, and reports a smoothed RMS level for the
// HUD visualizer. `sampleRate` is a global provided by AudioWorkletGlobalScope.

const TARGET_RATE = 16000;
const FRAME_SAMPLES = 320; // 20 ms at 16 kHz
const LEVEL_REPORT_EVERY = 16; // ~43 ms between visualizer updates

// The low-pass: its half width in output samples, its cutoff as a share of
// the output rate (7.2 kHz), and how finely a place between two samples is told apart.
const HALF_WIDTH = 8;
const CUTOFF = 0.45;
const PHASES = 64;

// Brings the microphone down to 16 kHz behind a low-pass. Without one, what lies
// above 8 kHz (hiss, wind, the edge of an "s") folds back onto the speech.
// Streaming: the kernel is laid over the last samples at the exact place each
// output falls, so 44.1 kHz comes out as clean as 48 kHz.
class Downsampler {
  constructor(ratio) {
    this.ratio = ratio;
    this.until = ratio;
    this.half = Math.ceil(HALF_WIDTH * ratio);
    this.taps = 2 * this.half + 1;
    // Written twice, so that the last samples always lie in one piece.
    this.history = new Float32Array(2 * this.taps);
    this.at = 0;
    this.started = false;
    this.kernels = [];
    for (let phase = 0; phase <= PHASES; phase += 1) this.kernels.push(this.design(phase / PHASES));
  }

  design(late) {
    const kernel = new Float64Array(this.taps);
    const cutoff = CUTOFF / this.ratio;
    let sum = 0;
    for (let i = 0; i < this.taps; i += 1) {
      const x = this.taps - 1 - i - late - this.half;
      if (Math.abs(x) > this.half) continue;
      const sinc = Math.abs(x) < 1e-9 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
      kernel[i] = sinc * (0.54 + 0.46 * Math.cos((Math.PI * x) / this.half));
      sum += kernel[i];
    }
    for (let i = 0; i < this.taps; i += 1) kernel[i] /= sum;
    return kernel;
  }

  // Takes one sample; returns the next one at 16 kHz when it is due.
  push(sample) {
    if (!this.started) {
      this.started = true;
      this.history.fill(sample);
    }
    this.history[this.at] = sample;
    this.history[this.at + this.taps] = sample;
    this.at = (this.at + 1) % this.taps;
    this.until -= 1;
    if (this.until > 1e-9) return undefined;
    const kernel = this.kernels[Math.round(Math.max(0, -this.until) * PHASES)];
    this.until += this.ratio;
    let out = 0;
    for (let i = 0; i < this.taps; i += 1) out += kernel[i] * this.history[this.at + i];
    return out;
  }
}

class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / TARGET_RATE;
    // A headset's microphone can run below 16 kHz: there is nothing to fold then,
    // and each sample is held for as long as it lasts.
    this.downsampler = this.ratio > 1 ? new Downsampler(this.ratio) : null;
    this.held = 0;
    this.frame = new Int16Array(FRAME_SAMPLES);
    this.frameFill = 0;
    this.level = 0;
    this.levelCounter = 0;
    this.qualityBlocks = 0;
    this.clippedBlocks = 0;
    this.silentBlocks = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel || channel.length === 0) return true;

    // Smoothed RMS level for the visor visualizer.
    let sumSquares = 0;
    let clipped = false;
    for (let i = 0; i < channel.length; i += 1) {
      sumSquares += channel[i] * channel[i];
      if (Math.abs(channel[i]) >= 0.98) clipped = true;
    }
    const rms = Math.sqrt(sumSquares / channel.length);
    this.qualityBlocks += 1;
    if (rms < 0.005) this.silentBlocks += 1;
    if (clipped) this.clippedBlocks += 1;
    this.level = this.level * 0.68 + Math.min(1, rms * 8) * 0.32;
    this.levelCounter += 1;
    if (this.levelCounter >= LEVEL_REPORT_EVERY) {
      this.levelCounter = 0;
      this.port.postMessage({
        type: "level",
        value: this.level,
        clippingPct: Math.round((this.clippedBlocks / Math.max(1, this.qualityBlocks)) * 1000) / 10,
        silencePct: Math.round((this.silentBlocks / Math.max(1, this.qualityBlocks)) * 1000) / 10
      });
      this.qualityBlocks = 0;
      this.clippedBlocks = 0;
      this.silentBlocks = 0;
    }

    for (let index = 0; index < channel.length; index += 1) {
      if (this.downsampler) {
        const sample = this.downsampler.push(channel[index]);
        if (sample !== undefined) this.emit(sample);
        continue;
      }
      this.held += 1;
      while (this.held >= this.ratio - 1e-9) {
        this.held -= this.ratio;
        this.emit(channel[index]);
      }
    }

    return true;
  }

  emit(value) {
    const sample = Math.max(-1, Math.min(1, value));
    this.frame[this.frameFill] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
    this.frameFill += 1;
    if (this.frameFill === FRAME_SAMPLES) {
      const out = this.frame;
      this.port.postMessage({ type: "frame", pcm: out.buffer }, [out.buffer]);
      this.frame = new Int16Array(FRAME_SAMPLES);
      this.frameFill = 0;
    }
  }
}

registerProcessor("pcm-capture", PcmCaptureProcessor);
