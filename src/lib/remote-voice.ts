// The assistant's voice as a WebRTC stream, played through the same gain and
// limiter as the PCM a WebSocket brings (src/hooks/useAudioPlayback.ts).

/** Quieter than this is taken as silence between words or replies. */
const SPEECH_LEVEL = 0.004;
/** Speech counts as over after this much silence. */
const QUIET_MS = 350;
const POLL_MS = 50;
/** A reply that was cut is still on its way for a moment. It stays muted until it has been quiet this long... */
const CUT_QUIET_MS = 100;
/** ...or for this long: by then it is the next reply. */
const CUT_SECONDS = 0.5;
/** How loud the voice stays under a safety warning. */
const UNDER_WARNING = 0.1;

export type RemoteVoice = {
  stream: MediaStream;
  /** Whether the voice is heard now, or was a moment ago. */
  isSpeaking(): boolean;
  /** Silences what is left of a reply. */
  cut(): void;
  stop(): void;
};

/** `warningActive`: a safety warning is being said, and the voice gives way to it. */
export function playRemoteVoice(
  context: AudioContext,
  output: AudioNode,
  stream: MediaStream,
  warningActive: () => boolean
): RemoteVoice {
  const source = context.createMediaStreamSource(stream);
  const level = context.createGain();
  const meter = context.createAnalyser();
  meter.fftSize = 512;
  source.connect(meter);
  source.connect(level);
  level.connect(output);

  // Chrome gives a remote stream to Web Audio only while a media element plays it too. The element is muted:
  // what is heard comes from the graph.
  const element = new Audio();
  element.muted = true;
  element.srcObject = stream;
  void element.play().catch(() => undefined);

  const samples = new Float32Array(meter.fftSize);
  let lastLoudAt = -Infinity;
  let under = false;
  // When a cut that still holds was made: in the context's time, which stands still if its sound does.
  let cutAt: number | undefined;
  const poll = () => {
    meter.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const sample of samples) sum += sample * sample;
    if (Math.sqrt(sum / samples.length) >= SPEECH_LEVEL) lastLoudAt = performance.now();
    const warned = warningActive();
    let changed = warned !== under;
    under = warned;
    if (cutAt !== undefined) {
      const drained = performance.now() - lastLoudAt >= CUT_QUIET_MS;
      if (!drained && context.currentTime - cutAt < CUT_SECONDS) return;
      cutAt = undefined;
      changed = true;
      if (drained) lastLoudAt = -Infinity;
    }
    if (!changed) return;
    level.gain.setValueAtTime(under ? UNDER_WARNING : 1, context.currentTime);
  };
  const timer = globalThis.setInterval(poll, POLL_MS);

  return {
    stream,
    isSpeaking: () => cutAt === undefined && performance.now() - lastLoudAt < QUIET_MS,
    cut() {
      lastLoudAt = performance.now();
      cutAt = context.currentTime;
      level.gain.setValueAtTime(0, cutAt);
    },
    stop() {
      globalThis.clearInterval(timer);
      for (const node of [source, level, meter]) node.disconnect();
      element.pause();
      element.srcObject = null;
    }
  };
}
