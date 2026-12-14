/**
 * Browser audio for the voice agent: microphone capture (AudioWorklet with a
 * ScriptProcessor fallback), gapless PCM16 playback, barge-in, and a browser
 * speech fallback. Internal; the public surface is {@link VoiceAgent}.
 */

import { DOWNLINK_SAMPLE_RATE, FRAME_SAMPLES, PcmFramer, meterLevel, pcm16ToFloat32, rms } from "./protocol.js";
import type { VoiceGender } from "./protocol.js";

/**
 * Resumes a suspended context, but never waits for it longer than `ms`.
 * Outside a user gesture, browsers leave `resume()` pending until the next
 * one; blocking on it would hang `start()` forever. The context still
 * resumes on its own once the page is allowed to play sound. A context that
 * is still suspended after the wait is reported through `onBlocked`, so the
 * page can ask the user for a tap instead of staying silent.
 */
async function resumeWithin(context: AudioContext, onBlocked: () => void, ms = 1000): Promise<void> {
  await Promise.race([
    context.resume().catch(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, ms))
  ]);
  if (isHeldBack(context)) onBlocked();
}

/**
 * The browser is not running this context and may be asked to. Besides
 * `suspended`, Safari has `interrupted`, which a phone call or Siri leaves
 * behind and which older type definitions do not list.
 */
function isHeldBack(context: AudioContext): boolean {
  return context.state !== "running" && context.state !== "closed";
}

/** Everything the client needs from audio hardware; fakeable in tests. */
export interface AudioIO {
  /** Creates or resumes contexts. Call synchronously from a user gesture. */
  prepare(): Promise<void>;
  /** Opens the microphone and delivers 20 ms PCM16 frames until {@link releaseMic}. */
  startMic(onFrame: (pcm: ArrayBuffer) => void): Promise<void>;
  /** Enables or disables the mic track without tearing the graph down. */
  setMicEnabled(enabled: boolean): void;
  /** Stops the mic and frees its tracks. */
  releaseMic(): void;
  /** Queues agent voice (PCM16 mono 24 kHz) for gapless playback. */
  playPcm16(data: ArrayBuffer): void;
  /** Speaks text with the browser's speech synthesis. */
  speak(text: string): void;
  /** Drops all queued and in-flight agent audio (barge-in). */
  clearPlayback(): void;
  /** Current meter levels, 0..1. */
  levels(): { mic: number; output: number };
  /** The open microphone's track, for a transport that sends it as media (WebRTC). */
  micTrack?(): MediaStreamTrack | undefined;
  /** Plays the agent's voice from a media stream (WebRTC) until {@link stopStream}. */
  playStream?(stream: MediaStream): void;
  /** Stops playing that stream. A stream that is no longer the current one is ignored. */
  stopStream?(stream: MediaStream): void;
  /** Resumes suspended audio. Call from a user gesture. Resolves to whether audio is running. */
  resume(): Promise<boolean>;
  /** Releases everything. */
  close(): void;
}

/** Options for {@link createBrowserAudio}. */
export type BrowserAudioOptions = {
  audioContext?: AudioContext;
  language?: string;
  voice?: VoiceGender;
  /** Same-origin URL of the capture worklet, for pages whose CSP refuses `blob:` scripts. */
  workletUrl?: string;
  /** Called when agent audio starts or finishes playing. */
  onPlayingChange(playing: boolean): void;
  /** Called when the browser keeps audio suspended (`true`) and when it runs again (`false`). */
  onBlockedChange?(blocked: boolean): void;
  /** The microphone in use went away (unplugged, or its headset disconnected) and another was opened in its
   *  place; with `error`, none could be. */
  onMicReplaced?(error?: unknown): void;
};

/** Exported for the tests, which run it. */
export const CAPTURE_WORKLET = () => WORKLET_SOURCE;

/**
 * AudioWorklet processor source. Downsamples to 16 kHz behind a low-pass
 * (the same algorithm as public/pcm-worklet.js and {@link PcmFramer}), emits 320-sample PCM16 frames, and reports a smoothed RMS level.
 * Inlined and loaded through a Blob URL so the SDK needs no extra file, unless
 * the page names its own copy with `workletUrl`.
 */
const WORKLET_SOURCE = `
const TARGET_RATE = 16000;
const FRAME_SAMPLES = ${FRAME_SAMPLES};
const LEVEL_EVERY = 8;
const HALF_WIDTH = 8;
const CUTOFF = 0.45;
const PHASES = 64;
class Downsampler {
  constructor(ratio) {
    this.ratio = ratio;
    this.until = ratio;
    this.half = Math.ceil(HALF_WIDTH * ratio);
    this.taps = 2 * this.half + 1;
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
    this.downsampler = this.ratio > 1 ? new Downsampler(this.ratio) : null;
    this.held = 0;
    this.frame = new Int16Array(FRAME_SAMPLES);
    this.fill = 0;
    this.level = 0;
    this.counter = 0;
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel || channel.length === 0) return true;
    let squares = 0;
    for (let i = 0; i < channel.length; i += 1) squares += channel[i] * channel[i];
    this.level = this.level * 0.68 + Math.min(1, Math.sqrt(squares / channel.length) * 6) * 0.32;
    this.counter += 1;
    if (this.counter >= LEVEL_EVERY) {
      this.counter = 0;
      this.port.postMessage({ type: "level", value: this.level });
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
    const s = Math.max(-1, Math.min(1, value));
    this.frame[this.fill++] = s < 0 ? s * 0x8000 : s * 0x7fff;
    if (this.fill === FRAME_SAMPLES) {
      const out = this.frame;
      this.port.postMessage({ type: "frame", pcm: out.buffer }, [out.buffer]);
      this.frame = new Int16Array(FRAME_SAMPLES);
      this.fill = 0;
    }
  }
}
registerProcessor("pcm-capture", PcmCaptureProcessor);
`;

const PLAYBACK_GAIN = 2;
/** A stream counts as the agent speaking above this level, and until it has been quiet this long. */
const STREAM_SPEECH_LEVEL = 0.004;
const STREAM_QUIET_MS = 350;
const STREAM_POLL_MS = 50;
/** A reply that was cut is still on its way for a moment. It stays muted until it has been quiet this long... */
const STREAM_CUT_QUIET_MS = 100;
/** ...or for this long: by then it is the next reply. */
const STREAM_CUT_SECONDS = 0.5;
const LOCALES: Record<string, string> = { zh: "zh-CN", en: "en-US" };

type WorkletMessage = { type: "frame"; pcm: ArrayBuffer } | { type: "level"; value: number };

/**
 * Builds the off-thread capture node, or returns undefined when this page
 * cannot run it, so the caller can capture on the main thread instead. A
 * Content-Security-Policy without `blob:` in `script-src` is the usual reason,
 * and it says nothing about the microphone itself.
 */
async function createCaptureWorklet(context: AudioContext, workletUrl?: string): Promise<AudioWorkletNode | undefined> {
  if (!context.audioWorklet || typeof AudioWorkletNode === "undefined") return undefined;
  const canUseBlob = typeof Blob !== "undefined" && typeof URL.createObjectURL === "function";
  if (!workletUrl && !canUseBlob) return undefined;
  const blobUrl = workletUrl ? undefined : URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: "text/javascript" }));
  try {
    await context.audioWorklet.addModule((workletUrl ?? blobUrl)!);
    return new AudioWorkletNode(context, "pcm-capture", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: "explicit"
    });
  } catch {
    return undefined;
  } finally {
    if (blobUrl) URL.revokeObjectURL(blobUrl);
  }
}

/** Creates the real browser implementation of {@link AudioIO}. */
export function createBrowserAudio(options: BrowserAudioOptions): AudioIO {
  let micContext: AudioContext | undefined;
  let ownsMicContext = false;
  let stream: MediaStream | undefined;
  let micNodes: AudioNode[] = [];
  let micLevel = 0;
  let micGeneration = 0;
  let micEnabled = true;
  let micSetup: Promise<void> | undefined;

  let playContext: AudioContext | undefined;
  let ownsPlayContext = false;
  let gain: GainNode | undefined;
  let analyser: AnalyserNode | undefined;
  let analyserBuffer: Float32Array<ArrayBuffer> | undefined;
  let cursor = 0;
  let sources: AudioBufferSourceNode[] = [];
  let speaking = false;
  let playing = false;

  // The agent's voice as a media stream (WebRTC), instead of PCM chunks.
  let remote:
    | {
        stream: MediaStream;
        source: MediaStreamAudioSourceNode;
        mute: GainNode;
        meter: AnalyserNode;
        samples: Float32Array<ArrayBuffer>;
        element: HTMLAudioElement | undefined;
        timer: ReturnType<typeof setInterval>;
        level: number;
        lastLoudAt: number;
        /** When a cut that still holds was made: in the context's time, which stands still if its sound does. */
        cutAt: number | undefined;
      }
    | undefined;
  let streamSpeaking = false;

  const setPlaying = () => {
    const next = sources.length > 0 || speaking || streamSpeaking;
    if (next === playing) return;
    playing = next;
    options.onPlayingChange(next);
  };

  let blocked = false;
  // Set by close(): a late timer or statechange must not report to a client that is gone.
  let closed = false;
  const setBlocked = (next: boolean) => {
    if (closed || next === blocked) return;
    blocked = next;
    options.onBlockedChange?.(next);
  };
  // A context that runs again, for any reason, clears the warning. The
  // listeners are removed on close: a page may hand in a context that outlives
  // this client, and a listener left on it would keep the client in memory.
  const watching = new Map<AudioContext, () => void>();
  const unwatch = (context: AudioContext) => {
    const handler = watching.get(context);
    if (handler) {
      context.removeEventListener?.("statechange", handler);
      watching.delete(context);
    }
  };
  const watch = (context: AudioContext, owned: boolean) => {
    if (closed || !context.addEventListener || watching.has(context)) return;
    const onStateChange = () => {
      if (context.state === "running") setBlocked(false);
      // Stopped by the browser in the middle of a conversation (a phone call, Siri). The page's own
      // context is left as it is: the page may have suspended it.
      else if (owned && stream && isHeldBack(context)) void resumeWithin(context, () => setBlocked(true));
    };
    context.addEventListener("statechange", onStateChange);
    watching.set(context, onStateChange);
  };

  const ensurePlayContext = (): AudioContext => {
    if (playContext && playContext.state !== "closed") return playContext;
    if (options.audioContext) {
      playContext = options.audioContext;
      ownsPlayContext = false;
    } else {
      playContext = new AudioContext({ sampleRate: DOWNLINK_SAMPLE_RATE });
      ownsPlayContext = true;
    }
    const ctx = playContext;
    watch(ctx, ownsPlayContext);
    gain = ctx.createGain();
    gain.gain.value = PLAYBACK_GAIN;
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -3;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.05;
    gain.connect(limiter);
    limiter.connect(ctx.destination);
    analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    analyserBuffer = new Float32Array(analyser.fftSize);
    limiter.connect(analyser);
    cursor = 0;
    return ctx;
  };

  const buildMic = async (onFrame: (pcm: ArrayBuffer) => void): Promise<void> => {
    const generation = micGeneration;
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("This browser cannot access a microphone");
    const media = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: { ideal: 1 } }
    });
    if (generation !== micGeneration) {
      media.getTracks().forEach((track) => track.stop());
      throw new Error("Microphone released while starting");
    }
    let context: AudioContext | undefined;
    let owns = false;
    const nodes: AudioNode[] = [];
    try {
      if (options.audioContext) context = options.audioContext;
      else {
        context = new AudioContext();
        owns = true;
      }
      // The microphone's context can be a different one from playback's, and
      // can be the one the browser keeps suspended.
      watch(context, owns);
      if (isHeldBack(context)) await resumeWithin(context, () => setBlocked(true));
      const source = context.createMediaStreamSource(media);
      nodes.push(source);
      const worklet = await createCaptureWorklet(context, options.workletUrl);
      if (worklet) {
        worklet.port.onmessage = (event: MessageEvent<WorkletMessage>) => {
          if (event.data.type === "frame") onFrame(event.data.pcm);
          else micLevel = event.data.value;
        };
        nodes.push(worklet);
      } else {
        const framer = new PcmFramer(context.sampleRate);
        const node = context.createScriptProcessor(2048, 1, 1);
        node.onaudioprocess = (event) => {
          const block = event.inputBuffer.getChannelData(0);
          micLevel = micLevel * 0.5 + meterLevel(rms(block)) * 0.5;
          for (const frame of framer.push(block)) onFrame(frame.buffer as ArrayBuffer);
        };
        nodes.push(node);
      }
      if (generation !== micGeneration) throw new Error("Microphone released while starting");
      media.getAudioTracks().forEach((track) => (track.enabled = micEnabled));
      // The capture node must reach a destination to be pulled; its output is silent.
      source.connect(nodes[1]!);
      nodes[1]!.connect(context.destination);
      stream = media;
      micContext = context;
      ownsMicContext = owns;
      micNodes = nodes;
      // Fires when the device goes away, not when the track is stopped here.
      media.getAudioTracks()[0]?.addEventListener?.("ended", () => {
        if (stream === media) void replaceMic(onFrame);
      });
    } catch (error) {
      media.getTracks().forEach((track) => track.stop());
      for (const node of nodes) {
        try {
          node.disconnect();
        } catch {
          /* never attached */
        }
      }
      if (owns && context) {
        unwatch(context);
        if (context.state !== "closed") await context.close().catch(() => undefined);
      }
      throw error;
    }
  };

  /** Takes the microphone's graph down. Whether it is muted is kept. */
  const dropMic = () => {
    micGeneration += 1;
    micSetup = undefined;
    for (const node of micNodes) {
      if (typeof AudioWorkletNode !== "undefined" && node instanceof AudioWorkletNode) node.port.onmessage = null;
      if ("onaudioprocess" in node) (node as ScriptProcessorNode).onaudioprocess = null;
      try {
        node.disconnect();
      } catch {
        /* already detached */
      }
    }
    micNodes = [];
    stream?.getTracks().forEach((track) => track.stop());
    stream = undefined;
    if (micContext && ownsMicContext) {
      unwatch(micContext);
      if (micContext.state !== "closed") void micContext.close();
    }
    micContext = undefined;
    micLevel = 0;
  };

  /** Goes on with the microphone the system offers now, in place of one that went away. */
  const replaceMic = async (onFrame: (pcm: ArrayBuffer) => void): Promise<void> => {
    dropMic();
    const generation = micGeneration;
    const setup = buildMic(onFrame);
    micSetup = setup;
    let failure: unknown;
    try {
      await setup;
    } catch (error) {
      failure = error ?? new Error("No microphone");
    }
    // Released, or replaced again, while the new one was opening: nobody is waiting for this one.
    if (generation !== micGeneration || closed) return;
    if (failure !== undefined) micSetup = undefined;
    options.onMicReplaced?.(failure);
  };

  const speak = (text: string) => {
    if (typeof speechSynthesis === "undefined" || !text.trim()) return;
    speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    const lang = options.language ? (LOCALES[options.language] ?? options.language) : undefined;
    if (lang) utterance.lang = lang;
    if (options.voice === "male") utterance.pitch = 0.8;
    const finish = () => {
      speaking = false;
      setPlaying();
    };
    utterance.onend = finish;
    utterance.onerror = finish;
    speaking = true;
    setPlaying();
    speechSynthesis.speak(utterance);
  };

  return {
    async prepare() {
      const ctx = ensurePlayContext();
      if (isHeldBack(ctx)) await resumeWithin(ctx, () => setBlocked(true));
    },
    async resume() {
      const contexts = [playContext, micContext].filter((c): c is AudioContext => c !== undefined);
      await Promise.all(contexts.map((c) => (isHeldBack(c) ? c.resume().catch(() => undefined) : undefined)));
      const running = contexts.every((c) => c.state === "running");
      if (running) setBlocked(false);
      return running;
    },
    startMic(onFrame) {
      if (stream) return Promise.resolve();
      const generation = micGeneration;
      micSetup ??= buildMic(onFrame).catch((error: unknown) => {
        if (generation === micGeneration) micSetup = undefined;
        throw error;
      });
      return micSetup;
    },
    setMicEnabled(enabled) {
      micEnabled = enabled;
      stream?.getAudioTracks().forEach((track) => (track.enabled = enabled));
      if (!enabled) micLevel = 0;
    },
    releaseMic() {
      dropMic();
      micEnabled = true;
    },
    playPcm16(data) {
      if (!data.byteLength || data.byteLength % 2 !== 0) return;
      const samples = pcm16ToFloat32(new Int16Array(data));
      const ctx = ensurePlayContext();
      const buffer = ctx.createBuffer(1, samples.length, DOWNLINK_SAMPLE_RATE);
      buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, 0);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(gain!);
      if (isHeldBack(ctx)) {
        void ctx.resume().catch(() => undefined);
        // Audio queued while suspended is silent; surface it if the page never gets the gesture.
        setTimeout(() => {
          if (isHeldBack(ctx)) setBlocked(true);
        }, 1000);
      }
      source.onended = () => {
        sources = sources.filter((item) => item !== source);
        setPlaying();
      };
      sources.push(source);
      const startAt = Math.max(ctx.currentTime, cursor);
      source.start(startAt);
      cursor = startAt + buffer.duration;
      setPlaying();
    },
    speak,
    micTrack() {
      return stream?.getAudioTracks()[0];
    },
    playStream(next) {
      this.stopStream!(remote?.stream ?? next);
      const ctx = ensurePlayContext();
      const source = ctx.createMediaStreamSource(next);
      const mute = ctx.createGain();
      // Measured before the mute and the limiter: what the relay is sending.
      const meter = ctx.createAnalyser();
      meter.fftSize = 512;
      source.connect(meter);
      source.connect(mute);
      mute.connect(gain!);
      // Chrome delivers a remote stream to Web Audio only while a media
      // element is also playing it. The element stays muted: the sound comes
      // from the graph, with the same gain and limiter as PCM playback.
      let element: HTMLAudioElement | undefined;
      if (typeof Audio === "function") {
        element = new Audio();
        element.muted = true;
        element.srcObject = next;
        void element.play().catch(() => undefined);
      }
      if (isHeldBack(ctx)) {
        void ctx.resume().catch(() => undefined);
        setTimeout(() => {
          if (isHeldBack(ctx)) setBlocked(true);
        }, 1000);
      }
      const samples = new Float32Array(meter.fftSize);
      const timer = setInterval(() => {
        if (!remote || remote.stream !== next) return;
        meter.getFloatTimeDomainData(samples);
        const loudness = rms(samples);
        remote.level = meterLevel(loudness);
        const now = Date.now();
        if (loudness >= STREAM_SPEECH_LEVEL) remote.lastLoudAt = now;
        if (remote.cutAt !== undefined) {
          const drained = now - remote.lastLoudAt >= STREAM_CUT_QUIET_MS;
          if (!drained && ctx.currentTime - remote.cutAt < STREAM_CUT_SECONDS) return;
          remote.cutAt = undefined;
          mute.gain.setValueAtTime(1, ctx.currentTime);
          if (drained) remote.lastLoudAt = 0;
        }
        const active = now - remote.lastLoudAt < STREAM_QUIET_MS;
        if (active !== streamSpeaking) {
          streamSpeaking = active;
          setPlaying();
        }
      }, STREAM_POLL_MS);
      remote = {
        stream: next,
        source,
        mute,
        meter,
        samples,
        element,
        timer,
        level: 0,
        lastLoudAt: 0,
        cutAt: undefined
      };
    },
    stopStream(ended) {
      if (!remote || remote.stream !== ended) return;
      clearInterval(remote.timer);
      for (const node of [remote.source, remote.mute, remote.meter]) {
        try {
          node.disconnect();
        } catch {
          /* already detached */
        }
      }
      if (remote.element) {
        remote.element.pause();
        remote.element.srcObject = null;
      }
      remote = undefined;
      streamSpeaking = false;
      setPlaying();
    },
    clearPlayback() {
      if (typeof speechSynthesis !== "undefined") speechSynthesis.cancel();
      speaking = false;
      if (remote && playContext) {
        // The relay stops sending; this covers what is on its way and what the browser already holds.
        remote.cutAt = playContext.currentTime;
        remote.mute.gain.setValueAtTime(0, remote.cutAt);
        remote.lastLoudAt = Date.now();
        streamSpeaking = false;
      }
      for (const source of sources) {
        try {
          source.onended = null;
          source.stop();
        } catch {
          /* already finished */
        }
      }
      sources = [];
      if (playContext) cursor = playContext.currentTime;
      setPlaying();
    },
    levels() {
      let output = 0;
      if (analyser && analyserBuffer && sources.length > 0) {
        analyser.getFloatTimeDomainData(analyserBuffer);
        output = meterLevel(rms(analyserBuffer));
      } else if (remote && streamSpeaking) output = remote.level;
      return { mic: micLevel, output };
    },
    close() {
      this.releaseMic();
      if (remote) this.stopStream!(remote.stream);
      if (typeof speechSynthesis !== "undefined") speechSynthesis.cancel();
      sources = [];
      speaking = false;
      closed = true;
      for (const context of watching.keys()) unwatch(context);
      if (playContext && ownsPlayContext && playContext.state !== "closed") void playContext.close();
      playContext = undefined;
      gain = undefined;
      analyser = undefined;
      cursor = 0;
      setPlaying();
    }
  };
}
