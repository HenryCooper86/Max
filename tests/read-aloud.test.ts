import express from "express";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { VoiceGender } from "../shared/agent";
import { createReadAloud, READ_ALOUD_MAX_CHARS, splitForSpeech, wavFromPcm } from "../server/read-aloud";

type Call = { text: string; voiceGender: VoiceGender; signal: AbortSignal };
const servers: Array<{ close: () => void }> = [];
afterEach(() => servers.splice(0).forEach((server) => server.close()));

async function relay(
  options: {
    available?: boolean;
    perMinute?: number;
    synthesize?: (call: Call) => Promise<Buffer | null>;
  } = {}
) {
  const calls: Call[] = [];
  const app = express();
  app.use(express.json());
  app.post(
    "/auth/speech",
    createReadAloud({
      available: () => options.available ?? true,
      perMinute: options.perMinute ?? 20,
      user: (req) => (req.headers.authorization === "Bearer good" ? { id: "rider" } : null),
      synthesize: (text, voiceGender, signal) => {
        const call = { text, voiceGender, signal };
        calls.push(call);
        return options.synthesize
          ? options.synthesize(call)
          : Promise.resolve(Buffer.from(text.slice(0, 2).padEnd(4, "x")));
      }
    })
  );
  const server = app.listen(0);
  servers.push(server);
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/auth/speech`;
  const ask = (body: unknown, token = "good", signal?: AbortSignal) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {})
    });
  return { ask, calls };
}

describe("reading a chat reply aloud in Max's voice", () => {
  it("returns the reply as a 24 kHz mono WAV, in the voice asked for", async () => {
    const { ask, calls } = await relay();
    const response = await ask({ text: "  It's clear here.  ", voiceGender: "male" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("audio/wav");
    const wav = Buffer.from(await response.arrayBuffer());
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.readUInt32LE(24)).toBe(24_000);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.subarray(44).toString()).toBe("Itxx");
    expect(calls.map(({ text, voiceGender }) => [text, voiceGender])).toEqual([["It's clear here.", "male"]]);
  });

  it("uses the female voice unless male is asked for", async () => {
    const { ask, calls } = await relay();
    await ask({ text: "你好", voiceGender: "robot" });
    expect(calls[0]?.voiceGender).toBe("female");
  });

  it("is only for signed-in users, and only for a reply's worth of text", async () => {
    const { ask, calls } = await relay();
    expect((await ask({ text: "hi" }, "bad")).status).toBe(401);
    expect((await ask({ text: "   " })).status).toBe(400);
    expect((await ask({ text: 42 })).status).toBe(400);
    expect((await ask({ text: "a".repeat(READ_ALOUD_MAX_CHARS + 1) })).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("says so when the relay has no Max voice, and never uses another", async () => {
    const { ask, calls } = await relay({ available: false });
    const response = await ask({ text: "hi" });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
  });

  it("fails the whole reply when a piece cannot be made", async () => {
    const { ask, calls } = await relay({
      synthesize: async ({ text }) => (text.includes("Broken") ? null : Buffer.from("aa"))
    });
    expect((await ask({ text: "Fine. Also fine." })).status).toBe(200);
    expect((await ask({ text: `${"Fine sentence here. ".repeat(12)}Broken.` })).status).toBe(502);
    expect(calls.length).toBe(3);
  });

  it("makes a long reply's pieces a few at a time, and puts them back in order", async () => {
    let running = 0;
    let most = 0;
    const { ask, calls } = await relay({
      synthesize: async ({ text }) => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, text.startsWith("One") ? 30 : 5));
        running -= 1;
        return Buffer.from(text.slice(0, 2));
      }
    });
    const reply = ["One", "Two", "Three", "Four", "Five"].map((word) => `${word} ${"x".repeat(170)}.`).join(" ");
    const response = await ask({ text: reply });
    expect(response.status).toBe(200);
    expect(
      Buffer.from(await response.arrayBuffer())
        .subarray(44)
        .toString()
    ).toBe("OnTwThFoFi");
    expect(calls).toHaveLength(5);
    expect(most).toBe(3);
  });

  it("plays a reply again from the cache, without asking the speech service", async () => {
    const { ask, calls } = await relay({ perMinute: 1 });
    expect((await ask({ text: "Again" })).status).toBe(200);
    expect((await ask({ text: "Again" })).status).toBe(200);
    expect(calls).toHaveLength(1);
    // A new reply over the limit is turned away.
    expect((await ask({ text: "Other" })).status).toBe(429);
  });

  it("stops the speech service when the app stops waiting", async () => {
    let started!: () => void;
    const begun = new Promise<void>((resolve) => (started = resolve));
    const { ask, calls } = await relay({
      synthesize: ({ signal }) =>
        new Promise((resolve) => {
          started();
          signal.addEventListener("abort", () => resolve(null));
        })
    });
    const leave = new AbortController();
    const pending = ask({ text: "Long reply" }, "good", leave.signal).catch(() => "left");
    await begun;
    leave.abort();
    expect(await pending).toBe("left");
    await expect.poll(() => calls[0]?.signal.aborted).toBe(true);
  });
});

describe("splitting a reply for the speech service", () => {
  it("keeps short replies whole and splits long ones where sentences end", () => {
    expect(splitForSpeech("It's clear here. Dress warmly.")).toEqual(["It's clear here. Dress warmly."]);
    expect(splitForSpeech("The nearest is 2.1 km ahead. Keep right.", 30)).toEqual([
      "The nearest is 2.1 km ahead.",
      "Keep right."
    ]);
    const pieces = splitForSpeech("前方路口右转。".repeat(40), 60);
    expect(pieces.every((piece) => piece.length <= 60 && piece.endsWith("。"))).toBe(true);
    expect(pieces.join("")).toBe("前方路口右转。".repeat(40));
  });

  it("cuts a sentence too long by itself at a comma or space", () => {
    const sentence = `${"word ".repeat(60)}end.`;
    const pieces = splitForSpeech(sentence, 50);
    expect(pieces.every((piece) => piece.length <= 50)).toBe(true);
    expect(pieces.join(" ").replace(/\s+/g, " ")).toBe(sentence.trim());
  });

  it("wraps PCM in a WAV header the apps can play", () => {
    const wav = wavFromPcm(Buffer.alloc(8));
    expect(wav.length).toBe(52);
    expect(wav.readUInt32LE(40)).toBe(8);
    expect(wav.readUInt32LE(28)).toBe(48_000);
  });
});
