// The browser's own voice, for previews in the configurator: hear a greeting
// in a speaking style before any voice backend is set up. It is only a hint of
// the pace and tone; the real assistant speaks with the backend's voice.

import { voiceStyle, type VoiceStyleId } from "../../shared/voice-styles";

const SPEECH_LANGUAGES: Record<string, string> = {
  zh: "zh-CN",
  en: "en-US",
  ja: "ja-JP",
  ko: "ko-KR",
  es: "es-ES",
  fr: "fr-FR",
  de: "de-DE",
  pt: "pt-BR",
  it: "it-IT",
  ru: "ru-RU",
  ar: "ar-SA",
  hi: "hi-IN",
  tr: "tr-TR",
  tg: "tg-TJ"
};

export function speechSupported(): boolean {
  return typeof window !== "undefined" && "speechSynthesis" in window && "SpeechSynthesisUtterance" in window;
}

/** A BCP-47 tag for an assistant language code such as "zh" or "pt-br". */
function speechLanguage(code: string): string {
  const base = code.toLowerCase().split("-")[0] ?? "en";
  return code.includes("-") ? code : (SPEECH_LANGUAGES[base] ?? code);
}

/** The language a line is written in, when it is plainly Chinese; else the assistant's first language. */
function languageOf(text: string, fallback: string): string {
  return /[一-鿿]/.test(text) ? "zh-CN" : speechLanguage(fallback);
}

/** Speaks `text` in the style's pace and pitch, cutting off anything still speaking. */
export function previewSpeech(
  text: string,
  options: { language: string; style: VoiceStyleId; onEnd?: () => void }
): boolean {
  if (!speechSupported() || !text.trim()) return false;
  const synth = window.speechSynthesis;
  synth.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  const { preview } = voiceStyle(options.style);
  utterance.lang = languageOf(text, options.language);
  utterance.rate = preview.rate;
  utterance.pitch = preview.pitch;
  if (options.onEnd) {
    utterance.onend = options.onEnd;
    utterance.onerror = options.onEnd;
  }
  synth.speak(utterance);
  return true;
}

export function stopPreviewSpeech(): void {
  if (speechSupported()) window.speechSynthesis.cancel();
}
