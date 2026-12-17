/**
 * Chat replies read aloud in Max's own voice. The apps used the phone's speech engine, which sounds nothing like
 * Max and on some phones says nothing at all. `POST /auth/speech` turns the text of a reply into a WAV the app plays.
 *
 * It is for signed-in users only and kept small: a reply's length at most, a few requests a minute for each user,
 * and replays of the same text come from a cache instead of the speech service.
 */
import type { Request, Response } from "express";
import type { VoiceGender } from "../shared/agent";

const READ_ALOUD_RATE = 24_000;
/** Longer than any chat reply the relay sends. */
export const READ_ALOUD_MAX_CHARS = 1_500;
/** Text said in one go: the speech service makes at most 30 seconds at a time. */
const PIECE_CHARS = 180;
const CACHE_ENTRIES = 48;
const PARALLEL_PIECES = 3;

export type ReadAloudOptions = {
  /** Whether Max's voice can be made on this relay. */
  available: () => boolean;
  /** One piece of text in Max's voice: 24 kHz mono PCM16, or null. */
  synthesize: (text: string, voiceGender: VoiceGender, signal: AbortSignal) => Promise<Buffer | null>;
  /** The signed-in user of a request, or null. */
  user: (req: Request) => { id: string } | null;
  /** Requests a user may make in a minute. */
  perMinute?: number;
  now?: () => number;
};

/** Splits a reply where a sentence ends, into pieces short enough to be said in one go. */
export function splitForSpeech(text: string, max = PIECE_CHARS): string[] {
  // A full stop ends a sentence only before a space or the end, so "2.1 km" stays whole.
  const sentences = text.split(/(?<=[。！？!?；;\n])|(?<=\.)(?=\s|$)/).filter(Boolean);
  const pieces: string[] = [];
  let current = "";
  const flush = () => {
    if (current.trim()) pieces.push(current.trim());
    current = "";
  };
  for (const sentence of sentences) {
    if ((current + sentence).length > max) flush();
    if (sentence.length <= max) {
      current += sentence;
      continue;
    }
    // A sentence too long by itself is cut after a comma or a space, or else where it has to be.
    let rest = sentence;
    while (rest.length > max) {
      const window = rest.slice(0, max);
      const cut = Math.max(
        window.lastIndexOf("，"),
        window.lastIndexOf(","),
        window.lastIndexOf("、"),
        window.lastIndexOf(" ")
      );
      const at = cut > max / 3 ? cut + 1 : max;
      pieces.push(rest.slice(0, at).trim());
      rest = rest.slice(at);
    }
    current = rest;
  }
  flush();
  return pieces.filter(Boolean);
}

/** A WAV file around 24 kHz mono PCM16, which every app can play as it is. */
export function wavFromPcm(pcm: Buffer, rate = READ_ALOUD_RATE): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export function createReadAloud(options: ReadAloudOptions): (req: Request, res: Response) => Promise<void> {
  const perMinute = options.perMinute ?? 20;
  const now = options.now ?? Date.now;
  const cache = new Map<string, Buffer>();
  const recent = new Map<string, number[]>();

  const allowed = (user: string): boolean => {
    const since = now() - 60_000;
    const times = (recent.get(user) ?? []).filter((at) => at > since);
    if (times.length >= perMinute) {
      recent.set(user, times);
      return false;
    }
    times.push(now());
    recent.set(user, times);
    if (recent.size > 10_000) for (const [key, list] of recent) if (!list.some((at) => at > since)) recent.delete(key);
    return true;
  };

  return async (req, res) => {
    const user = options.user(req);
    if (!user) {
      res.status(401).json({ ok: false, error: "Not signed in, or the session has expired." });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text || text.length > READ_ALOUD_MAX_CHARS) {
      res.status(400).json({ ok: false, error: `The text must be 1 to ${READ_ALOUD_MAX_CHARS} characters.` });
      return;
    }
    const voiceGender: VoiceGender = body.voiceGender === "male" ? "male" : "female";
    if (!options.available()) {
      res.status(503).json({ ok: false, error: "Max's voice is not available on this relay." });
      return;
    }
    const key = `${voiceGender}\n${text}`;
    const cached = cache.get(key);
    if (cached) {
      cache.delete(key);
      cache.set(key, cached);
      send(res, cached);
      return;
    }
    if (!allowed(user.id)) {
      res.status(429).json({ ok: false, error: "Too many replies read aloud. Try again in a minute." });
      return;
    }
    // The app stopped waiting (another message, or the user tapped stop): the speech service is stopped too, as it
    // is when one piece fails and the reply cannot be whole.
    const stop = new AbortController();
    let left = false;
    res.on("close", () => {
      if (res.writableFinished) return;
      left = true;
      stop.abort();
    });
    const pieces = splitForSpeech(text);
    const audio: Array<Buffer | null> = pieces.map(() => null);
    let next = 0;
    // A few pieces at a time, so a long reply is ready about as soon as a short one.
    const work = async () => {
      while (!stop.signal.aborted && next < pieces.length) {
        const index = next++;
        const pcm = await options.synthesize(pieces[index]!, voiceGender, stop.signal).catch(() => null);
        if (!pcm) stop.abort();
        audio[index] = pcm;
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL_PIECES, pieces.length) }, work));
    if (left) return;
    if (audio.some((pcm) => !pcm)) {
      res.status(502).json({ ok: false, error: "Max's voice could not be made just now." });
      return;
    }
    const wav = wavFromPcm(Buffer.concat(audio as Buffer[]));
    cache.set(key, wav);
    while (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
    send(res, wav);
  };
}

function send(res: Response, wav: Buffer): void {
  res.setHeader("Cache-Control", "private, no-store");
  res.type("audio/wav").send(wav);
}
