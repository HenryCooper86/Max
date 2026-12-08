import { describe, expect, it, vi } from "vitest";
import { createSpeaker, createSynthesizer, TTS_ENDPOINT, TTS_RATE } from "../server/speech";

function okResponse(pcm: string) {
  return {
    ok: true,
    json: async () => ({ data: Buffer.from(pcm, "utf8").toString("base64") })
  } as unknown as Response;
}

function synth(overrides: Partial<Parameters<typeof createSynthesizer>[0]> = {}) {
  const fetchImpl = vi.fn(async () => okResponse("audio-bytes"));
  const synthesize = createSynthesizer({
    appid: "app",
    token: "tok",
    fetchImpl: fetchImpl as unknown as typeof fetch,
    ...overrides
  });
  return { synthesize, fetchImpl };
}

describe("createSynthesizer", () => {
  it("returns the decoded pcm", async () => {
    const { synthesize } = synth();
    expect((await synthesize("拍好了。"))?.toString("utf8")).toBe("audio-bytes");
  });

  it("posts the text and the proven request shape", async () => {
    const { synthesize, fetchImpl } = synth();
    await synthesize("拍好了。");
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(TTS_ENDPOINT);
    const body = JSON.parse(String(init.body));
    expect(body.request.text).toBe("拍好了。");
    expect(body.audio).toMatchObject({ encoding: "pcm", rate: TTS_RATE });
    expect(body.app).toMatchObject({ appid: "app", token: "tok", cluster: "volcano_tts" });
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer;tok");
  });

  it("synthesises a repeated phrase only once", async () => {
    // The confirmation vocabulary is tiny and fixed, so after first use this
    // takes the network off the common path entirely.
    const { synthesize, fetchImpl } = synth();
    await synthesize("拍好了。");
    await synthesize("拍好了。");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("treats different text as a different entry", async () => {
    const { synthesize, fetchImpl } = synth();
    await synthesize("拍好了。");
    await synthesize("开始录像。");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("evicts the oldest entry past its bound", async () => {
    const { synthesize, fetchImpl } = synth({ maxEntries: 2 });
    await synthesize("one");
    await synthesize("two");
    await synthesize("three");
    await synthesize("one");
    // "one" was evicted, so it costs a second call — the cache cannot grow
    // without limit if a future caller passes dynamic text.
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it("returns null without credentials and never calls out", async () => {
    const fetchImpl = vi.fn();
    const synthesize = createSynthesizer({ fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await synthesize("拍好了。")).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns null when the service rejects", async () => {
    const { synthesize } = synth({
      fetchImpl: (async () => ({ ok: false, json: async () => ({}) })) as unknown as typeof fetch
    });
    expect(await synthesize("拍好了。")).toBeNull();
  });

  it("returns null when the payload has no data field", async () => {
    const { synthesize } = synth({
      fetchImpl: (async () => ({ ok: true, json: async () => ({ code: 3000 }) })) as unknown as typeof fetch
    });
    expect(await synthesize("拍好了。")).toBeNull();
  });

  it("returns null when fetch throws", async () => {
    const { synthesize } = synth({
      fetchImpl: (async () => {
        throw new Error("network down");
      }) as unknown as typeof fetch
    });
    expect(await synthesize("拍好了。")).toBeNull();
  });

  it("does not cache a failure", async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error("transient");
      return okResponse("audio-bytes");
    });
    const synthesize = createSynthesizer({
      appid: "app",
      token: "tok",
      fetchImpl: fetchImpl as unknown as typeof fetch
    });
    expect(await synthesize("拍好了。")).toBeNull();
    expect((await synthesize("拍好了。"))?.toString("utf8")).toBe("audio-bytes");
  });

  it("calls onFailure when the service rejects the request", async () => {
    // A wrong appid/token must be distinguishable in the logs from the
    // missing-credentials (configured-off) state — both return null to the
    // caller identically, so onFailure is the only signal.
    const onFailure = vi.fn();
    const { synthesize } = synth({
      fetchImpl: (async () => ({ ok: false, status: 401, json: async () => ({}) })) as unknown as typeof fetch,
      onFailure
    });
    expect(await synthesize("拍好了。")).toBeNull();
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure.mock.calls[0]![0]).toEqual(expect.any(String));
  });

  it("calls onFailure when fetch throws", async () => {
    const onFailure = vi.fn();
    const { synthesize } = synth({
      fetchImpl: (async () => {
        throw new Error("network down");
      }) as unknown as typeof fetch,
      onFailure
    });
    expect(await synthesize("拍好了。")).toBeNull();
    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it("does not call onFailure repeatedly when credentials are absent", async () => {
    // Missing credentials is the documented configured-off state, not a
    // failure. Every call would otherwise hit this branch, and logging it on
    // every confirmation would drown out a real failure.
    const onFailure = vi.fn();
    const fetchImpl = vi.fn();
    const synthesize = createSynthesizer({ fetchImpl: fetchImpl as unknown as typeof fetch, onFailure });
    await synthesize("拍好了。");
    await synthesize("拍好了。");
    await synthesize("开始录像。");
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

function speaker(overrides: Partial<Parameters<typeof createSpeaker>[0]> = {}) {
  const sent: Buffer[] = [];
  const made = createSpeaker({
    synthesize: async () => Buffer.from("pcm"),
    sendAudio: (pcm) => sent.push(pcm),
    platform: () => "embedded",
    ...overrides
  });
  return { speak: made.speak, stop: made.stop, sent };
}

describe("createSpeaker", () => {
  it("sends audio to an embedded client", async () => {
    const { speak, sent } = speaker();
    await speak("拍好了。");
    expect(sent.map((b) => b.toString("utf8"))).toEqual(["pcm"]);
  });

  it("sends nothing to a web client", async () => {
    // Web and mobile speak the transcript themselves via useBrowserSpeech.
    // Sending audio too would say every confirmation twice.
    const { speak, sent } = speaker({ platform: () => "web" });
    await speak("拍好了。");
    expect(sent).toEqual([]);
  });

  it("sends nothing when the platform is not yet known", async () => {
    const { speak, sent } = speaker({ platform: () => undefined });
    await speak("拍好了。");
    expect(sent).toEqual([]);
  });

  it("does not synthesise at all for a web client", async () => {
    // No point paying for audio nobody will play.
    const synthesize = vi.fn(async () => Buffer.from("pcm"));
    const { speak } = speaker({ platform: () => "web", synthesize });
    await speak("拍好了。");
    expect(synthesize).not.toHaveBeenCalled();
  });

  it("stays silent when synthesis fails", async () => {
    const { speak, sent } = speaker({ synthesize: async () => null });
    await speak("拍好了。");
    expect(sent).toEqual([]);
  });

  it("never throws when synthesis rejects", async () => {
    // This sits on the device-confirmation path. An exception here would take
    // out the reconciliation that tells the rider the truth.
    const errors: unknown[] = [];
    const { speak, sent } = speaker({
      synthesize: async () => {
        throw new Error("boom");
      },
      onError: (error) => errors.push(error)
    });
    await expect(speak("拍好了。")).resolves.toBeUndefined();
    expect(sent).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  it("never throws when the send fails", async () => {
    const { speak } = speaker({
      sendAudio: () => {
        throw new Error("socket closed");
      }
    });
    await expect(speak("拍好了。")).resolves.toBeUndefined();
  });

  it("ignores empty text", async () => {
    const synthesize = vi.fn(async () => Buffer.from("pcm"));
    const { speak, sent } = speaker({ synthesize });
    await speak("   ");
    expect(synthesize).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it("chunks audio larger than one chunk into 960-byte sendAudio calls", async () => {
    // The board's pump() (rdk/agent/src/audio/playback.ts) tests MAX_QUEUE_MS
    // before shifting a chunk off its queue, so it cannot subdivide a chunk —
    // one client.send must already be at most 20 ms (960 bytes at 24 kHz
    // mono PCM16), or the board's pacing cap cannot meter it.
    const CHUNK_BYTES = 960;
    const remainder = 400;
    const bigPcm = Buffer.alloc(CHUNK_BYTES * 2 + remainder);
    for (let i = 0; i < bigPcm.length; i += 1) bigPcm[i] = i % 256;
    const { speak, sent } = speaker({ synthesize: async () => bigPcm });

    await speak("拍好了。");

    expect(sent).toHaveLength(3);
    expect(sent[0]).toHaveLength(CHUNK_BYTES);
    expect(sent[1]).toHaveLength(CHUNK_BYTES);
    // The final partial chunk is still sent, not dropped.
    expect(sent[2]).toHaveLength(remainder);
    // Concatenating every sent chunk reproduces the original buffer exactly.
    expect(Buffer.concat(sent)).toEqual(bigPcm);
  });

  it("sends one chunk, not many, when audio already fits in one", async () => {
    const { speak, sent } = speaker();
    await speak("拍好了。");
    expect(sent).toHaveLength(1);
  });

  it("serializes generated utterances so their PCM cannot interleave", async () => {
    let releaseFirst!: (pcm: Buffer) => void;
    const first = new Promise<Buffer>((resolve) => (releaseFirst = resolve));
    const started: string[] = [];
    const { speak, sent } = speaker({
      synthesize: async (text) => {
        started.push(text);
        return text === "第一句。" ? first : Buffer.from(text);
      }
    });

    const speakingFirst = speak("第一句。");
    const speakingSecond = speak("第二句。");
    await Promise.resolve();
    expect(started).toEqual(["第一句。"]);

    releaseFirst(Buffer.from("first-pcm"));
    await Promise.all([speakingFirst, speakingSecond]);
    expect(started).toEqual(["第一句。", "第二句。"]);
    expect(Buffer.concat(sent).toString()).toBe("first-pcm第二句。");
  });

  it("checks expiry immediately before synthesis begins", async () => {
    let now = 1_000;
    let releaseFirst!: (pcm: Buffer) => void;
    const first = new Promise<Buffer>((resolve) => (releaseFirst = resolve));
    const synthesized: string[] = [];
    const { speak, sent } = speaker({
      synthesize: async (text) => {
        synthesized.push(text);
        return text === "占用语音。" ? first : Buffer.from("late-pcm");
      }
    });

    const occupying = speak("占用语音。");
    const expiring = speak("过期提示。", { expiresAt: 1_500, now: () => now });
    await Promise.resolve();
    now = 1_501;
    releaseFirst(Buffer.from("first-pcm"));
    await Promise.all([occupying, expiring]);

    expect(synthesized).toEqual(["占用语音。"]);
    expect(Buffer.concat(sent).toString()).toBe("first-pcm");
  });

  it("lets a synthesized line wait before any of it is sent, and drops it if it expired meanwhile", async () => {
    let now = 1_000;
    let channelFree!: () => void;
    const waited = new Promise<void>((resolve) => (channelFree = resolve));
    const order: string[] = [];
    const { speak, sent } = speaker({ synthesize: async (text) => (order.push(`made ${text}`), Buffer.from(text)) });

    const waiting = speak("提示", {
      beforeSend: async () => {
        order.push("waiting");
        await waited;
        return true;
      }
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(["made 提示", "waiting"]);
    expect(sent).toEqual([]);
    channelFree();
    await waiting;
    expect(Buffer.concat(sent).toString()).toBe("提示");

    await speak("过期", { expiresAt: 1_500, now: () => now, beforeSend: () => ((now = 1_501), true) });
    await speak("不说", { beforeSend: () => false });
    expect(Buffer.concat(sent).toString()).toBe("提示");
  });

  it("says a line has started only when its sound goes out next, or when it cannot be made", async () => {
    let now = 1_000;
    const order: string[] = [];
    const { speak } = speaker({
      synthesize: async (text) => (order.push(`made ${text}`), text === "无声" ? null : Buffer.from(text)),
      sendAudio: (pcm) => order.push(`sent ${pcm.toString()}`)
    });
    await speak("提示", { onStart: () => order.push("start 提示") });
    await speak("过期", {
      expiresAt: 1_500,
      now: () => now,
      beforeSend: () => ((now = 1_501), true),
      onStart: () => order.push("start 过期")
    });
    await speak("无声", { onStart: () => order.push("start 无声") });
    expect(order).toEqual(["made 提示", "start 提示", "sent 提示", "made 过期", "made 无声", "start 无声"]);
  });

  it("does not hold the lines behind one that expires while it is being made", async () => {
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      const { speak } = speaker({
        synthesize: (text) =>
          new Promise((resolve) => setTimeout(() => resolve(Buffer.from(text)), text === "慢" ? 3_000 : 0)),
        sendAudio: (pcm) => order.push(pcm.toString())
      });
      const slow = speak("慢", { interrupts: true, expiresAt: Date.now() + 1_000 });
      const next = speak("右转", { interrupts: true });
      await vi.advanceTimersByTimeAsync(1_100);
      expect(order).toEqual(["右转"]);
      await vi.advanceTimersByTimeAsync(3_000);
      await Promise.all([slow, next]);
      expect(order).toEqual(["右转"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts a line that goes out of date while it is being made as expired, and stops its request", async () => {
    vi.useFakeTimers();
    try {
      let aborted = 0;
      const fetchImpl = vi.fn(
        (_url: string, init: { signal: AbortSignal }) =>
          new Promise<Response>((_resolve, reject) =>
            init.signal.addEventListener("abort", () => {
              aborted += 1;
              reject(new Error("aborted"));
            })
          )
      );
      const onFailure = vi.fn();
      const synthesize = createSynthesizer({
        appid: "app",
        token: "tok",
        timeoutMs: 60_000,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        onFailure
      });
      const outcomes: string[] = [];
      const onRequested = vi.fn();
      const { speak, sent } = speaker({
        synthesize,
        onRequested,
        onOutcome: (outcome) => outcomes.push(outcome)
      });
      const line = speak("第1个路口右转。", { expiresAt: Date.now() + 1_000 });
      await vi.advanceTimersByTimeAsync(1_100);
      await line;
      expect(onRequested).toHaveBeenCalledTimes(1);
      expect(outcomes).toEqual(["Expired"]);
      expect(aborted).toBe(1);
      // Given up, not failed.
      expect(onFailure).not.toHaveBeenCalled();
      expect(sent).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts what came of each line on the board", async () => {
    vi.useFakeTimers();
    try {
      const outcomes: string[] = [];
      const { speak } = speaker({
        synthesize: async (text) => (text === "坏" ? null : Buffer.from(text)),
        onOutcome: (outcome) => outcomes.push(outcome)
      });
      await speak("好");
      await speak("坏");
      await speak("拒", { beforeSend: () => false });
      await speak("迟", { expiresAt: Date.now() - 1 });
      const late = speak("等", {
        expiresAt: Date.now() + 1_000,
        beforeSend: () => new Promise((resolve) => setTimeout(() => resolve(true), 2_000))
      });
      await vi.advanceTimersByTimeAsync(2_100);
      await late;
      expect(outcomes).toEqual(["Delivered", "Failed", "Cancelled", "Expired", "Expired"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves no line waiting on its synthesis once it is stopped", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const made = speaker({
        synthesize: (_text, given) => {
          signal = given;
          return new Promise(() => undefined);
        }
      });
      const line = made.speak("慢", { expiresAt: Date.now() + 60_000 });
      await vi.advanceTimersByTimeAsync(0);
      made.stop();
      await line;
      expect(made.sent).toEqual([]);
      expect(signal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not hold a line that interrupts behind one that waits for the channel, and keeps each kind in order", async () => {
    const order: string[] = [];
    const { speak } = speaker({
      synthesize: async (text) => Buffer.from(text),
      sendAudio: (pcm) => order.push(pcm.toString())
    });
    let channelFree!: () => void;
    const free = new Promise<boolean>((resolve) => (channelFree = () => resolve(true)));
    const waiting = speak("到了", { beforeSend: () => free });
    const after = speak("然后", {});
    await speak("看到一辆车", { interrupts: true });
    await speak("右转", { interrupts: true });
    expect(order).toEqual(["看到一辆车", "右转"]);
    channelFree();
    await Promise.all([waiting, after]);
    expect(order).toEqual(["看到一辆车", "右转", "到了", "然后"]);
  });
});
