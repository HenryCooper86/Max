// A chat reply read aloud in Max's own voice, made by the relay (`POST /auth/speech`), never the browser's voice.
import type { VoiceGender } from "../../shared/agent";
import { authToken } from "./auth";

export type MaxVoiceResult =
  { ok: true; audio: Blob } | { ok: false; reason: "unavailable" | "failed" | "busy" | "signedOut" | "stopped" };

/** The reply's text as a WAV in Max's voice, or why not. */
export async function fetchMaxVoice(
  text: string,
  voiceGender: VoiceGender,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<MaxVoiceResult> {
  const token = authToken();
  try {
    const response = await fetchImpl("/auth/speech", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ text, voiceGender }),
      signal
    });
    if (response.ok) return { ok: true, audio: await response.blob() };
    if (response.status === 401) return { ok: false, reason: "signedOut" };
    if (response.status === 429) return { ok: false, reason: "busy" };
    if (response.status === 503) return { ok: false, reason: "unavailable" };
    return { ok: false, reason: "failed" };
  } catch {
    return { ok: false, reason: signal.aborted ? "stopped" : "failed" };
  }
}
