// Agent speech output: schedules relayed Doubao PCM through a shared
// gain → limiter chain, provides the browser-TTS fallback, and implements
// barge-in (cutting agent audio the moment the rider talks).

import { useCallback, useRef, useState, type MutableRefObject } from "react";
import { detectLanguage } from "../../shared/language";
import { isHeldBack } from "../lib/audio-context";
import { PLAYBACK_GAIN, PLAYBACK_SAMPLE_RATE } from "../lib/constants";
import { playRemoteVoice, type RemoteVoice } from "../lib/remote-voice";
import { selectVoice, VOICE_LOCALE } from "../lib/speech";
import { createVoiceAnalyser } from "../lib/visualizer";
import { createWarningAudioPlayer, getWarningClip } from "../lib/warning-audio";
import type { VoiceGender } from "../types";

type Params = {
  voiceGenderRef: MutableRefObject<VoiceGender>;
  transmittingRef: MutableRefObject<boolean>;
  /** Called when barge-in cuts agent speech while the rider is transmitting. */
  onInterrupted: () => void;
};

export function useAudioPlayback({ voiceGenderRef, transmittingRef, onInterrupted }: Params) {
  const playbackContextRef = useRef<AudioContext | null>(null);
  const playbackCursorRef = useRef(0);
  const playbackSourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const playbackGainRef = useRef<GainNode | null>(null);
  // Read-only tap after the limiter for the voice display (what is heard).
  const playbackAnalyserRef = useRef<AnalyserNode | null>(null);
  const deferredSpeechRef = useRef<string | null>(null);
  const warningGenerationRef = useRef(0);
  // True while a safety warning is being spoken by browser TTS (English
  // sessions); ordinary replies wait for it, exactly as they wait for a clip.
  const spokenWarningRef = useRef(false);
  // The assistant's voice on a WebRTC session, where it is a stream and not PCM.
  const remoteVoiceRef = useRef<RemoteVoice | null>(null);
  const [warningPlayer] = useState(() =>
    createWarningAudioPlayer({
      onEnded: () => {
        const pending = deferredSpeechRef.current;
        deferredSpeechRef.current = null;
        if (pending) speakNow(pending);
      }
    })
  );

  // Barge-in: silence whatever the agent is currently saying so the rider can
  // interrupt. Covers both browser TTS and queued Doubao voice audio.
  // `reportInterrupted` is false for a cut the relay has already moved on
  // from, where "已打断 Max，继续听你说" would contradict the newer turn state.
  const stopAgentSpeech = useCallback(
    (reportInterrupted = true) => {
      // Only report a barge-in when the agent was audibly saying something —
      // this runs on every rider ASR partial, and claiming "已打断 Max" while
      // Max was silent fought the server's hearing/asr turn states.
      const wasSpeaking =
        warningPlayer.isActive() ||
        spokenWarningRef.current ||
        playbackSourcesRef.current.length > 0 ||
        Boolean(remoteVoiceRef.current?.isSpeaking()) ||
        ("speechSynthesis" in window && window.speechSynthesis.speaking);
      deferredSpeechRef.current = null;
      warningGenerationRef.current += 1;
      spokenWarningRef.current = false;
      warningPlayer.stop();
      if ("speechSynthesis" in window) window.speechSynthesis.cancel();
      for (const source of playbackSourcesRef.current) {
        try {
          source.onended = null;
          source.stop();
        } catch {
          /* source already finished */
        }
      }
      playbackSourcesRef.current = [];
      remoteVoiceRef.current?.cut();
      if (playbackContextRef.current) {
        playbackCursorRef.current = playbackContextRef.current.currentTime;
      }
      if (reportInterrupted && wasSpeaking && transmittingRef.current) onInterrupted();
    },
    [onInterrupted, transmittingRef, warningPlayer]
  );

  /** Drops the reply audio not played yet, and nothing else: a safety warning being said is heard out. */
  const dropReplyAudio = useCallback(() => {
    for (const source of playbackSourcesRef.current) {
      try {
        source.onended = null;
        source.stop();
      } catch {
        /* source already finished */
      }
    }
    playbackSourcesRef.current = [];
    remoteVoiceRef.current?.cut();
    // A warning is scheduled from the same cursor, which then still marks its end.
    if (playbackContextRef.current && !warningPlayer.isActive()) {
      playbackCursorRef.current = playbackContextRef.current.currentTime;
    }
  }, [warningPlayer]);

  // Browser-TTS fallback, used when Doubao returns reply text but no audio.
  const speakNow = useCallback(
    (text: string, onEnd?: () => void) => {
      if (!("speechSynthesis" in window) || !text.trim()) {
        onEnd?.();
        return;
      }
      window.speechSynthesis.cancel();
      // Speak each reply in its own language; forcing a Chinese voice makes
      // English replies fall silent.
      const language = detectLanguage(text);
      const gender = voiceGenderRef.current;
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = VOICE_LOCALE[language];

      const { voice, matched } = selectVoice(language, gender);
      if (voice) utterance.voice = voice;

      // Most systems ship a single (female) voice per language. When no real
      // gendered voice is found, shift pitch so the toggle is still audible.
      if (gender === "male") {
        utterance.pitch = matched ? 0.9 : 0.6;
        utterance.rate = 0.98;
      } else {
        utterance.pitch = matched ? 1.06 : 1.16;
        utterance.rate = 1.04;
      }
      if (onEnd) {
        utterance.onend = onEnd;
        utterance.onerror = onEnd;
      }
      window.speechSynthesis.speak(utterance);
    },
    [voiceGenderRef]
  );

  /** Reads one message aloud when the rider taps its speaker button; `onEnd` runs when it ends or is cut. */
  const readAloud = useCallback((text: string, onEnd: () => void) => speakNow(text, onEnd), [speakNow]);

  const speak = useCallback(
    (text: string) => {
      if (warningPlayer.isActive() || spokenWarningRef.current) {
        // Ordinary replies already replace older replies; retain the latest one
        // without letting browser TTS talk over the safety announcement.
        deferredSpeechRef.current = text;
        return;
      }
      speakNow(text);
    },
    [speakNow, warningPlayer]
  );

  const playbackOutput = useCallback((audioContext: AudioContext): GainNode => {
    let gain = playbackGainRef.current;
    if (!gain || gain.context !== audioContext) {
      gain = audioContext.createGain();
      gain.gain.value = PLAYBACK_GAIN;
      const limiter = audioContext.createDynamicsCompressor();
      limiter.threshold.value = -3;
      limiter.knee.value = 0;
      limiter.ratio.value = 20;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.05;
      gain.connect(limiter);
      limiter.connect(audioContext.destination);
      playbackGainRef.current = gain;
      playbackAnalyserRef.current = createVoiceAnalyser(audioContext, limiter);
    }
    return gain;
  }, []);

  /** A safety warning in English, spoken by the browser with an en-US voice.
   *  It replaces whatever browser speech was playing and holds later replies
   *  back until it ends — the same priority the recorded Chinese clip gets. */
  const speakWarningAloud = useCallback(
    (text: string, owner: number) => {
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = VOICE_LOCALE.en;
      const { voice } = selectVoice("en", voiceGenderRef.current);
      if (voice) utterance.voice = voice;
      utterance.rate = 1.04;
      const finish = () => {
        if (owner !== warningGenerationRef.current) return;
        spokenWarningRef.current = false;
        const pending = deferredSpeechRef.current;
        deferredSpeechRef.current = null;
        if (pending) speakNow(pending);
      };
      utterance.onend = finish;
      utterance.onerror = finish;
      spokenWarningRef.current = true;
      window.speechSynthesis.speak(utterance);
    },
    [speakNow, voiceGenderRef]
  );

  const speakWarning = useCallback(
    (text: string, options: { language?: "zh" | "en" } = {}) => {
      const owner = ++warningGenerationRef.current;
      // English session: speak the relay's English wording instead of the
      // recorded Chinese clip. Chinese, or no speech synthesis: the clip.
      if (options.language === "en" && detectLanguage(text) === "en" && "speechSynthesis" in window) {
        warningPlayer.stop();
        speakWarningAloud(text, owner);
        return Promise.resolve("spoken" as const);
      }
      if (!getWarningClip(text, voiceGenderRef.current)) {
        speak(text);
        return Promise.resolve("unknown" as const);
      }
      const context = playbackContextRef.current;
      if (!context || context.state === "closed") {
        speak(text);
        return Promise.resolve("unavailable" as const);
      }
      return warningPlayer
        .play(
          context,
          text,
          voiceGenderRef.current,
          playbackOutput(context),
          (startAt, duration) => {
            playbackCursorRef.current = startAt + duration;
          },
          playbackCursorRef.current
        )
        .then((result) => {
          if (owner !== warningGenerationRef.current) return "cancelled" as const;
          if (result === "unavailable") speak(text);
          return result;
        });
    },
    [playbackOutput, speak, speakWarningAloud, voiceGenderRef, warningPlayer]
  );

  const playPcm16 = useCallback(
    (audioData: ArrayBuffer) => {
      // Reject empty/odd frames BEFORE lazily creating a context — a stray frame
      // after closePlayback must not resurrect an AudioContext outside a gesture.
      if (!audioData.byteLength || audioData.byteLength % 2 !== 0) return;
      const pcm = new Int16Array(audioData);

      const audioContext = playbackContextRef.current ?? new AudioContext({ sampleRate: PLAYBACK_SAMPLE_RATE });
      playbackContextRef.current = audioContext;

      // Lazily build a shared gain → limiter → destination chain so every agent
      // buffer is boosted by PLAYBACK_GAIN while the limiter tames the loud peaks.
      const gain = playbackOutput(audioContext);

      const buffer = audioContext.createBuffer(1, pcm.length, PLAYBACK_SAMPLE_RATE);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < pcm.length; i += 1) {
        channel[i] = Math.max(-1, Math.min(1, (pcm[i] ?? 0) / 0x8000));
      }

      const source = audioContext.createBufferSource();
      source.buffer = buffer;
      source.connect(gain);
      if (isHeldBack(audioContext)) void audioContext.resume().catch(() => undefined);

      source.onended = () => {
        playbackSourcesRef.current = playbackSourcesRef.current.filter((item) => item !== source);
      };
      playbackSourcesRef.current.push(source);

      const startAt = Math.max(audioContext.currentTime, playbackCursorRef.current);
      source.start(startAt);
      playbackCursorRef.current = startAt + buffer.duration;
    },
    [playbackOutput]
  );

  const stopStream = useCallback((stream: MediaStream) => {
    if (remoteVoiceRef.current?.stream !== stream) return;
    remoteVoiceRef.current.stop();
    remoteVoiceRef.current = null;
  }, []);

  /** Plays the assistant's voice from a WebRTC stream until `stopStream`, in place of any stream before it. */
  const playStream = useCallback(
    (stream: MediaStream) => {
      remoteVoiceRef.current?.stop();
      remoteVoiceRef.current = null;
      const audioContext = playbackContextRef.current ?? new AudioContext({ sampleRate: PLAYBACK_SAMPLE_RATE });
      playbackContextRef.current = audioContext;
      if (isHeldBack(audioContext)) void audioContext.resume().catch(() => undefined);
      remoteVoiceRef.current = playRemoteVoice(
        audioContext,
        playbackOutput(audioContext),
        stream,
        () => warningPlayer.isActive() || spokenWarningRef.current
      );
    },
    [playbackOutput, warningPlayer]
  );

  // Create/resume the playback context inside a user gesture so the first agent
  // reply is audible under browser autoplay policy (Safari is strict about
  // contexts first touched on a later network event).
  const ensurePlaybackContext = useCallback(async () => {
    const playback = playbackContextRef.current ?? new AudioContext({ sampleRate: PLAYBACK_SAMPLE_RATE });
    playbackContextRef.current = playback;
    if (isHeldBack(playback)) await playback.resume();
    // Decode the finite safety vocabulary before the relay/mic can deliver a
    // hazard, rather than paying network/decoder latency inside its TTC window.
    return warningPlayer.preload(playback);
  }, [warningPlayer]);

  const closePlayback = useCallback(() => {
    deferredSpeechRef.current = null;
    warningGenerationRef.current += 1;
    warningPlayer.close();
    remoteVoiceRef.current?.stop();
    remoteVoiceRef.current = null;
    if (playbackContextRef.current) {
      void playbackContextRef.current.close();
      playbackContextRef.current = null;
    }
    playbackGainRef.current = null;
    playbackAnalyserRef.current = null;
    playbackCursorRef.current = 0;
    // Drop references to sources whose context is now closed; leaving them would
    // make the next stopAgentSpeech report speech and call .stop() on dead nodes.
    playbackSourcesRef.current = [];
  }, [warningPlayer]);

  const getPlaybackAnalyser = useCallback(() => playbackAnalyserRef.current, []);

  return {
    playPcm16,
    playStream,
    stopStream,
    stopAgentSpeech,
    dropReplyAudio,
    speak,
    readAloud,
    speakWarning,
    ensurePlaybackContext,
    closePlayback,
    getPlaybackAnalyser
  };
}
