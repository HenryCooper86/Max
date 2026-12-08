/* eslint-disable @typescript-eslint/no-explicit-any -- upstream wire payloads are built and read structurally */
import { afterEach, describe, expect, it, vi } from "vitest";
import { LIVE_CAPABILITIES } from "../shared/agent";
import { createLogger } from "../server/logger";
import { createGeminiLiveEngine } from "../server/providers/live/gemini-live";
import { createLiveProvider } from "../server/providers/live/session";
import { createTurnTaking, type TurnWatcher, type TurnWatcherEvents } from "../server/providers/live/turn-watcher";
import type { SessionStartEvent } from "../server/providers/types";

// A typed message and speech that came before it, on Gemini Live with a wake word: the message opens
// the follow-up window only for speech that starts after it (docs/backends.md). With the relay's turn
// detector the relay knows when each turn began; with Gemini's own detection it does not, and takes
// the words that come while the message is being answered for speech from before it.

const START: SessionStartEvent = {
  type: "session.start",
  sampleRate: 16000,
  channels: 1,
  tools: [{ name: "place_call", description: "Call someone", parameters: { type: "object", properties: {} } }]
} as never;

class FakeClient {
  OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  json: Array<Record<string, any>> = [];
  audio: Buffer[] = [];
  send(data: string | Buffer) {
    if (typeof data === "string") this.json.push(JSON.parse(data));
    else this.audio.push(data);
  }
  close() {
    this.readyState = 3;
  }
  of(type: string) {
    return this.json.filter((event) => event.type === type);
  }
}

class Socket {
  readyState = 1;
  sent: any[] = [];
  private handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
  on(event: string, handler: (...args: unknown[]) => void) {
    (this.handlers[event] ??= []).push(handler);
    return this;
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  emit(event: string, ...args: unknown[]) {
    for (const handler of this.handlers[event] ?? []) handler(...args);
  }
  rx(payload: unknown) {
    if (this.readyState === 1) this.emit("message", Buffer.from(JSON.stringify(payload)), false);
  }
}

afterEach(() => {
  vi.useRealTimers();
});

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

async function gemini(detector: "relay" | "own", wakeWord = true, platform?: SessionStartEvent["platform"]) {
  vi.useFakeTimers();
  process.env.GEMINI_API_KEY = "gem-test";
  const sockets: Socket[] = [];
  const client = new FakeClient();
  let watcher: TurnWatcherEvents | undefined;
  const made: TurnWatcher = {
    async connect(_languages, events) {
      watcher = events;
    },
    sendAudio: () => undefined,
    endInput: () => undefined,
    close: () => undefined
  };
  const provider = createLiveProvider(
    client as never,
    {
      id: "gemini",
      label: "Gemini",
      capabilities: LIVE_CAPABILITIES,
      createEngine: (engineLog) =>
        createGeminiLiveEngine(
          engineLog,
          () => {
            const socket = new Socket();
            sockets.push(socket);
            setTimeout(() => {
              socket.emit("open");
              socket.rx({ setupComplete: {} });
            }, 0);
            return socket as never;
          },
          undefined,
          undefined,
          detector === "relay" ? (log, hooks) => createTurnTaking(log, hooks, () => made) : undefined
        )
    },
    createLogger("test"),
    { serverEvent: vi.fn(), serverAudio: vi.fn(), ttsFallback: vi.fn() },
    { wakeWord, wakeDecisionMs: 1_500, fetchWeather: async () => Promise.reject(new Error("offline")) }
  );
  const started = provider.start(platform ? { ...START, platform } : START);
  await tick(10);
  await started;
  await provider.startAudio();
  // Past the window of anything said at the start.
  await tick(70_000);
  const socket = () => sockets.at(-1)!;
  const A = (tag: number) => Buffer.alloc(960, tag).toString("base64");
  const g = {
    say: (tag: number) => socket().rx({ serverContent: { modelTurn: { parts: [{ inlineData: { data: A(tag) } }] } } }),
    heard: (text: string) => socket().rx({ serverContent: { inputTranscription: { text } } }),
    done: () => socket().rx({ serverContent: { turnComplete: true } }),
    interrupted: () => socket().rx({ serverContent: { interrupted: true } }),
    call: (id: string) =>
      socket().rx({ toolCall: { functionCalls: [{ id, name: "place_call", args: { who: "妈妈" } }] } }),
    speechStarts: () => watcher!.onSpeechStarted(),
    speechEnds: () => watcher!.onTurnEnded(true)
  };
  const typedSent = () => socket().sent.filter((message) => message.realtimeInput?.text).length;
  const marks = () =>
    socket()
      .sent.filter((message) => message.realtimeInput && !message.realtimeInput.audio)
      .map((message) => Object.keys(message.realtimeInput)[0]);
  const heard = () => [...new Set(client.audio.map((chunk) => chunk[0]))];
  const commands = () => client.of("device.command").map((event) => `${event.action}:${JSON.stringify(event.args)}`);
  const toolCalls = () => client.of("tool.call").map((event) => event.name);
  /** When the relay sent Gemini the line (or message) with this text, if it has. */
  const sentText = (text: string) => socket().sent.some((message) => JSON.stringify(message).includes(text));
  return { client, provider, g, typedSent, marks, heard, commands, toolCalls, socket, sentText };
}

/** The rider's final captions, in order. */
const riderFinals = (client: FakeClient) =>
  client
    .of("transcript")
    .filter((event) => event.speaker === "rider" && event.final)
    .map((event) => event.text);

describe("Gemini Live with the relay's turn detector and a wake word", () => {
  it.each([
    ["not meant for it", "他说打开手电筒", [], [2]],
    ["meant for it", "Max 打开手电筒", ['torch.set:{"on":true}'], [1, 2]]
  ] as const)(
    "judges the words of a turn over before a message by the window before it, also when they come with its answer (%s)",
    async (_name, words, expectedCommands, expectedHeard) => {
      const { provider, g, typedSent, heard, commands } = await gemini("relay");
      g.speechStarts();
      await tick(1_000);
      g.speechEnds();
      await tick(100);
      await provider.textInput!("今天天气怎么样");
      // Gemini has the turn's end and has not answered it: the message waits for that answer.
      expect(typedSent()).toBe(0);
      g.say(1);
      await tick(100);
      g.heard(words);
      g.done();
      await tick(10);
      expect(typedSent()).toBe(1);
      g.say(2);
      g.done();
      await tick(3_000);
      expect(commands()).toEqual(expectedCommands);
      expect(heard()).toEqual(expectedHeard);
      await provider.close();
    }
  );

  it("sends a message that waited once Gemini has said nothing to the turn before it for a while", async () => {
    const { provider, g, typedSent, heard, commands } = await gemini("relay");
    g.speechStarts();
    await tick(1_000);
    g.speechEnds();
    await provider.textInput!("今天天气怎么样");
    await tick(2_900);
    expect(typedSent()).toBe(0);
    await tick(100);
    expect(typedSent()).toBe(1);
    // The turn's words, late, during the message's answer: still the turn's, from before the message.
    g.say(2);
    g.heard("他说打开手电筒");
    g.done();
    await tick(3_000);
    expect(commands()).toEqual([]);
    expect(heard()).toEqual([2]);
    await provider.close();
  });

  it("ends a spoken activity still open before a message's own, and sends no second end for it", async () => {
    const { provider, g, typedSent, marks, heard, toolCalls } = await gemini("relay");
    g.speechStarts();
    g.heard("给我妈打");
    await tick(200);
    await provider.textInput!("今天天气怎么样");
    expect(marks()).toEqual(["activityStart", "activityEnd"]);
    expect(typedSent()).toBe(0);
    g.speechEnds();
    await tick(10);
    // Gemini answers the speech: not the message, and nothing it asks for runs.
    g.say(1);
    g.call("c1");
    g.say(1);
    g.done();
    await tick(10);
    expect(marks()).toEqual(["activityStart", "activityEnd", "activityStart", "text", "activityEnd"]);
    g.say(2);
    g.done();
    await tick(3_000);
    expect(heard()).toEqual([2]);
    expect(toolCalls()).toEqual([]);
    await provider.close();
  });

  it("lets the message's answer through when Gemini gives none to the speech it ended", async () => {
    const { provider, g, typedSent, heard, toolCalls } = await gemini("relay");
    g.speechStarts();
    g.heard("给我妈打");
    await tick(200);
    await provider.textInput!("今天天气怎么样");
    g.speechEnds();
    await tick(3_000);
    expect(typedSent()).toBe(1);
    g.say(2);
    g.call("c2");
    g.done();
    await tick(3_000);
    expect(heard()).toEqual([2]);
    expect(toolCalls()).toEqual(["place_call"]);
    await provider.close();
  });
});

describe("Gemini Live with its own detection and a wake word", () => {
  it.each([
    ["torch", "打开手电筒", 'torch.set:{"on":true}'],
    ["a call", "帮我报警", 'call.dial:{"number":"110"}']
  ])(
    "does not act on words that come while a message is answered, as speech from before it (%s)",
    async (_name, words, command) => {
      const { provider, g, heard, commands } = await gemini("own");
      await provider.textInput!("今天天气怎么样");
      g.say(1);
      await tick(100);
      g.heard(words);
      g.say(1);
      g.done();
      await tick(3_000);
      expect(commands()).not.toContain(command);
      expect(commands()).toEqual([]);
      expect(heard()).toEqual([1]);
      await provider.close();
    }
  );

  it("does not act on, or let be heard, the answer to speech from before a message that Gemini gives after the message's", async () => {
    const { provider, g, heard, commands } = await gemini("own");
    await provider.textInput!("今天天气怎么样");
    g.say(1);
    g.done();
    await tick(300);
    g.say(2);
    await tick(100);
    g.heard("帮我报警");
    g.say(2);
    g.done();
    await tick(3_000);
    expect(commands()).toEqual([]);
    expect(heard()).toEqual([1]);
    await provider.close();
  });

  it("holds a message typed while the words of a turn not meant for it are in until Gemini has answered that turn", async () => {
    const { provider, g, typedSent, heard, commands, toolCalls } = await gemini("own");
    g.heard("他说给我妈打电话");
    await tick(1_500);
    await provider.textInput!("今天天气怎么样");
    expect(typedSent()).toBe(0);
    // Gemini answers the spoken turn, a call with it (refused), and goes on from the refusal: not
    // heard, not run.
    g.say(2);
    g.call("c1");
    g.say(2);
    g.done();
    await tick(10);
    expect(typedSent()).toBe(1);
    g.say(1);
    g.done();
    await tick(3_000);
    expect(heard()).toEqual([1]);
    expect(toolCalls()).toEqual([]);
    expect(commands()).toEqual([]);
    await provider.close();
  });

  it("keeps a message waiting through what Gemini makes of a refused call to the turn before it", async () => {
    const { provider, g, typedSent, heard, toolCalls } = await gemini("own");
    g.heard("他说给我妈打电话");
    await tick(1_500);
    await provider.textInput!("今天天气怎么样");
    g.say(2);
    g.call("c1");
    g.done();
    await tick(500);
    expect(typedSent()).toBe(0);
    // Gemini goes on from the refusal in a reply of its own: the spoken turn's still.
    g.say(3);
    g.done();
    await tick(10);
    expect(typedSent()).toBe(1);
    g.say(1);
    g.done();
    await tick(3_000);
    expect(heard()).toEqual([1]);
    expect(toolCalls()).toEqual([]);
    await provider.close();
  });

  it("answers a named question owed after a message's answer, holding the answer until Gemini has given all of it", async () => {
    const { provider, g, heard } = await gemini("own");
    await provider.textInput!("讲个长故事");
    await tick(100);
    g.heard("Max 今天限行吗");
    await tick(300);
    for (let second = 0; second < 20; second += 1) {
      g.say(1);
      await tick(1_000);
    }
    g.done();
    await tick(500);
    // The answer owed to the named question: nothing of it is heard until it is all in.
    g.say(2);
    await tick(100);
    expect(heard()).toEqual([1]);
    g.say(2);
    g.done();
    await tick(3_000);
    expect(heard()).toEqual([1, 2]);
    await provider.close();
  });

  it("does not let the answer owed to a named question be heard when someone else was spoken to meanwhile", async () => {
    const { provider, g, heard } = await gemini("own");
    await provider.textInput!("讲个长故事");
    await tick(100);
    g.heard("Max 今天限行吗");
    await tick(300);
    for (let second = 0; second < 20; second += 1) {
      g.say(1);
      await tick(1_000);
    }
    g.done();
    await tick(500);
    g.heard("他说什么呢");
    await tick(500);
    // This may answer the named question, or what was said to someone else: when in doubt, the name is
    // required.
    g.say(2);
    g.done();
    await tick(300);
    g.say(3);
    g.done();
    await tick(3_000);
    expect(heard()).toEqual([1]);
    await provider.close();
  });

  it("holds an answer owed from before a message until it is done, and drops it for words not meant for it that came as it played", async () => {
    const { provider, g, heard, commands, client, socket } = await gemini("own");
    await provider.textInput!("讲个笑话");
    g.say(1);
    await tick(100);
    // Speech from before the message, named, whose words come as its answer plays: an answer is owed.
    g.heard("Max 音量调大");
    g.say(1);
    g.done();
    await tick(500);
    // Gemini begins a reply before any word of speech begun since; those words come as it plays.
    g.say(2);
    g.call("c9");
    await tick(100);
    g.heard("帮我报警");
    g.say(2);
    g.done();
    await tick(3_000);
    expect(heard()).toEqual([1]);
    expect(commands()).not.toContain('call.dial:{"number":"110"}');
    expect(client.of("tool.call")).toEqual([]);
    // Gemini is answered for the call it made, as for any call of a reply not meant for the assistant.
    expect(JSON.stringify(socket().sent.filter((message) => message.toolResponse))).toContain("cancelled");
    await provider.close();
  });

  it("does not take a reply that begins more than 5 s after a message for the message's answer", async () => {
    for (const after of [4_900, 5_100]) {
      const { provider, g, heard } = await gemini("own");
      await provider.textInput!("讲个笑话");
      await tick(after);
      // Later than an answer to the message begins, it may answer speech whose words are still to come.
      g.say(1);
      await tick(100);
      expect(heard(), `${after} ms after`).toEqual(after < 5_000 ? [1] : []);
      await provider.close();
    }
  });

  // Sequences the interleaving generator (support/typed-spoken-interleavings.ts) found, minimised.

  it("judges the words of a turn whose answer was under way when a message was typed by the window before it", async () => {
    const { provider, g, heard, commands } = await gemini("own");
    // Gemini answers speech before any of its words.
    g.say(1);
    await provider.textInput!("讲个笑话");
    g.say(1);
    g.heard("关闭手电筒");
    g.done();
    await tick(10);
    g.say(2);
    g.done();
    await tick(3_000);
    expect(commands()).toEqual([]);
    expect(heard()).toEqual([2]);
    await provider.close();
  });

  it("judges a turn a message was typed over, whose end it does not know, at the message", async () => {
    const { provider, g, commands } = await gemini("own");
    await provider.textInput!("今天天气怎么样");
    g.say(1);
    g.done();
    await tick(8_000);
    // Words of speech after the message, inside the window it opened; the speech may go on.
    g.heard("帮我报警");
    await tick(4_500);
    // Typed past that window, with the turn still open: it may have gone on until now.
    await provider.textInput!("音量调小");
    await tick(3_000);
    expect(commands()).not.toContain('call.dial:{"number":"110"}');
    await provider.close();
  });

  it("does not let what Gemini makes of a tool's result through for the message's when the user spoke over the reply", async () => {
    const { client, provider, g, heard } = await gemini("own");
    await provider.textInput!("讲个笑话");
    g.say(1);
    g.call("c1");
    g.say(1);
    // Past the window the message opened, the user speaks over the reply, to someone else.
    await tick(13_000);
    g.interrupted();
    await tick(10);
    // The call's result goes to Gemini all the same, and a reply begins before the speech's words.
    await provider.toolResult!({ type: "tool.result", callId: client.of("tool.call")[0]!.callId, output: "ok" });
    await tick(10);
    g.say(2);
    await tick(100);
    g.heard("开始录像");
    g.say(2);
    g.done();
    await tick(3_000);
    expect(heard()).toEqual([1]);
    await provider.close();
  });

  it("keeps a message waiting while a call of the reply before it is out, and through what Gemini makes of its result", async () => {
    const { client, provider, g, typedSent } = await gemini("own");
    g.heard("Max 给我妈打电话");
    await tick(500);
    g.say(1);
    g.call("c1");
    await provider.textInput!("你是谁");
    g.done();
    await tick(3_100);
    expect(typedSent()).toBe(0);
    await provider.toolResult!({ type: "tool.result", callId: client.of("tool.call")[0]!.callId, output: "ok" });
    await tick(10);
    expect(typedSent()).toBe(0);
    g.say(2);
    g.done();
    await tick(10);
    expect(typedSent()).toBe(1);
    await provider.close();
  });
});

describe("Gemini Live: lines the relay asks it to say, with a wake word", () => {
  it.each(["relay", "own"] as const)(
    "does not take Gemini's answer to turns not meant for it for a line said meanwhile (%s detection, the board)",
    async (detector) => {
      for (const withLine of [false, true]) {
        const { provider, g, heard, sentText } = await gemini(detector, true, "embedded");
        if (detector === "relay") {
          g.speechStarts();
          g.heard("今天好热啊");
          await tick(300);
          g.speechEnds();
          await tick(500);
          g.speechStarts();
          g.heard("晚上吃什么");
          await tick(300);
          g.speechEnds();
        } else {
          g.heard("今天好热啊");
          g.say(4);
          g.done();
          await tick(500);
          g.heard("晚上吃什么");
          await tick(300);
        }
        await tick(200);
        if (withLine) provider.speakNavLine!("前方路口右转。");
        await tick(300);
        // The line waits behind what Gemini owes from before it.
        expect(sentText("前方路口右转"), `line sent early (line: ${withLine})`).toBe(false);
        // Gemini answers the talk not meant for the assistant.
        g.say(5);
        g.say(5);
        await tick(50);
        g.done();
        await tick(3_000);
        expect(heard(), `line: ${withLine}`).not.toContain(5);
        if (withLine) {
          // Then the line goes, and its reply is the line.
          expect(sentText("前方路口右转")).toBe(true);
          g.say(6);
          g.done();
          // With its own detection, the reply taken for a line's may answer speech whose words are still to
          // come: it is held until it is done, and their time after it.
          await tick(1_600);
          expect(heard()).toContain(6);
        }
        await provider.close();
      }
    }
  );

  it("does not take the answer to speech not meant for it, begun while a line waited, for the line", async () => {
    const { provider, g, heard, sentText } = await gemini("relay", true, "embedded");
    g.speechStarts();
    g.heard("Max 讲个故事");
    await tick(500);
    g.speechEnds();
    await tick(300);
    g.say(1);
    await tick(100);
    provider.speakNavLine!("前方路口右转。");
    // A long answer: past the follow-up window, someone else is spoken to over it. Sent then, the line
    // could be answered in one reply with that speech.
    for (let second = 0; second < 13; second += 1) {
      g.say(1);
      await tick(1_000);
    }
    g.speechStarts();
    expect(sentText("前方路口右转")).toBe(false);
    g.heard("他说打开手电筒");
    await tick(1_000);
    g.speechEnds();
    await tick(300);
    g.say(5);
    g.done();
    await tick(3_500);
    expect(heard()).not.toContain(5);
    // Then the line goes, and its reply is heard.
    expect(sentText("前方路口右转")).toBe(true);
    g.say(6);
    g.done();
    await tick(100);
    expect(heard()).toContain(6);
    await provider.close();
  });

  it("keeps a line behind an answer Gemini still owes when the rider speaks again, and sends it once nothing is owed", async () => {
    const { provider, g, socket } = await gemini("relay", true, "embedded");
    const start = Date.now();
    let sentAt: number | undefined;
    const watch = setInterval(() => {
      if (sentAt === undefined && socket().sent.some((message) => JSON.stringify(message).includes("前方路口右转")))
        sentAt = Date.now() - start;
    }, 100);
    g.speechStarts();
    g.heard("Max 今天天气怎么样");
    await tick(500);
    g.speechEnds();
    await tick(100);
    provider.speakNavLine!("前方路口右转。");
    await tick(1_000);
    g.speechStarts();
    // Sent now, Gemini's answer to the turn before it could be taken for the line's.
    expect(sentAt).toBeUndefined();
    g.heard("Max 还有明天呢");
    await tick(5_000);
    g.speechEnds();
    await tick(800);
    for (let second = 0; second < 6; second += 1) {
      g.say(5);
      await tick(1_000);
    }
    g.done();
    await tick(5_000);
    clearInterval(watch);
    // Once what Gemini owed is answered (or its time to begin is past), within the line's 20 seconds.
    expect(sentAt).toBeGreaterThan(13_000);
    expect(sentAt).toBeLessThan(20_000);
    await provider.close();
  });

  it("does not say a navigation prompt that went out of date while it waited for Gemini", async () => {
    const { provider, g, sentText } = await gemini("relay", true, "embedded");
    g.speechStarts();
    g.heard("Max 今天天气怎么样");
    await tick(500);
    g.speechEnds();
    await tick(100);
    provider.speakNavPrompt!({ text: "前方路口右转。", interrupt: false, expiresAt: Date.now() + 3_000 });
    // The rider speaks again before Gemini has answered, and Gemini answers for six seconds.
    g.speechStarts();
    g.heard("Max 还有明天呢");
    await tick(5_000);
    g.speechEnds();
    await tick(800);
    for (let second = 0; second < 6; second += 1) {
      g.say(5);
      await tick(1_000);
    }
    g.done();
    await tick(5_000);
    expect(sentText("前方路口右转")).toBe(false);
    await provider.close();
  });

  it("gives up a line that could not go to Gemini in 20 seconds", async () => {
    const { provider, g, sentText } = await gemini("relay", true, "embedded");
    g.speechStarts();
    g.heard("Max 讲个故事");
    await tick(500);
    g.speechEnds();
    await tick(100);
    provider.speakNavLine!("已重新规划路线。");
    for (let second = 0; second < 25; second += 1) {
      g.say(5);
      await tick(1_000);
    }
    g.done();
    await tick(5_000);
    expect(sentText("已重新规划路线")).toBe(false);
    await provider.close();
  });

  it.each([true, false])(
    "sends a message typed during an answer once speech with no words stops the answer (wake word %s)",
    async (wakeWord) => {
      const { provider, g, sentText } = await gemini("own", wakeWord);
      g.heard("Max 讲个故事");
      await tick(500);
      g.say(1);
      await tick(200);
      await provider.textInput!("今天天气怎么样");
      // (Without a wake word a message is not held back at all.)
      expect(sentText("今天天气怎么样")).toBe(!wakeWord);
      // Wind: Gemini's own detection stops the answer; no words come of it, and Gemini says nothing.
      g.interrupted();
      await tick(60_000);
      expect(sentText("今天天气怎么样")).toBe(true);
      await provider.close();
    }
  );
});

describe("Gemini Live with its own detection and a wake word: speech the relay cannot place", () => {
  it("does not take a name for the turn whose words come just after the answer to talk that brought none", async () => {
    const { provider, g, heard, commands } = await gemini("own");
    // Gemini answers talk none of whose words have come.
    g.say(1);
    g.done();
    await tick(1_000);
    // Words now may be that talk's, late, run on into the next turn's: the name may be the talk's.
    g.heard("Max 打开手电筒");
    await tick(300);
    g.say(2);
    g.done();
    await tick(3_000);
    expect(heard()).toEqual([]);
    expect(commands()).toEqual([]);
    await provider.close();
  });

  it("does not take Gemini's answer to talk over a reply for a line's when the talk was not meant for it (the board)", async () => {
    const { provider, g, heard, sentText } = await gemini("own", true, "embedded");
    g.say(1);
    g.interrupted();
    await tick(3_100);
    provider.speakNavLine!("前方路口右转。");
    await tick(10);
    expect(sentText("前方路口右转")).toBe(true);
    // Gemini answers the talk; its words, not meant for the assistant, come as it does.
    g.say(2);
    g.heard("今天好热啊");
    g.done();
    await tick(3_000);
    expect(heard()).not.toContain(2);
    await provider.close();
  });

  it("does not take a reply after a tool's result for the call's continuation while talk since is owed an answer", async () => {
    const { client, provider, g, heard } = await gemini("own");
    await provider.textInput!("给我妈打电话");
    g.say(1);
    g.call("c1");
    // Talk not meant for the assistant, while the message's answer plays.
    g.heard("今天好热啊");
    g.done();
    await tick(10);
    await provider.toolResult!({ type: "tool.result", callId: client.of("tool.call")[0]!.callId, output: "ok" });
    await tick(10);
    // What Gemini makes of the result, or its answer to the talk: it cannot be told which.
    g.say(2);
    g.done();
    await tick(3_000);
    expect(heard()).toEqual([1]);
    await provider.close();
  });

  it("does not take words that come while Gemini continues from a tool's result for the rest of the turn that asked", async () => {
    const { client, provider, g, heard, commands } = await gemini("own");
    g.heard("Max 给我妈打电话");
    await tick(300);
    g.say(1);
    g.call("c1");
    g.done();
    await tick(10);
    await provider.toolResult!({ type: "tool.result", callId: client.of("tool.call")[0]!.callId, output: "ok" });
    await tick(10);
    g.say(2);
    // Past the follow-up window the first, named turn opened.
    await tick(9_000);
    // Speech since, not meant for the assistant: Gemini still owes it an answer.
    g.heard("打开手电筒");
    g.done();
    await tick(500);
    g.say(3);
    g.done();
    await tick(3_000);
    expect(heard()).not.toContain(3);
    expect(commands()).toEqual([]);
    await provider.close();
  });

  it("sends a message after the unanswered turn it replaced has had its time", async () => {
    const { provider, g, typedSent } = await gemini("own");
    g.heard("打开手电筒");
    await provider.textInput!("你是谁");
    // Typing replaces and closes the spoken turn. No answer comes, and no open rider remains to end it.
    await tick(8_000);
    expect(typedSent()).toBe(1);
    await provider.close();
  });

  it("keeps a message waiting while the user may still be saying the words Gemini has not answered", async () => {
    const { provider, g, typedSent } = await gemini("own");
    g.heard("我跟你说");
    await tick(100);
    await provider.textInput!("讲个笑话");
    await tick(3_100);
    expect(typedSent()).toBe(0);
    // Unanswered that long, the turn is over.
    await tick(5_000);
    expect(typedSent()).toBe(1);
    await provider.close();
  });

  it("lets a line's reply through once talk over a reply that brought no words is over (the board)", async () => {
    const { provider, g, heard, sentText } = await gemini("own", true, "embedded");
    g.say(1);
    // Wind on the helmet.
    g.interrupted();
    await tick(9_000);
    provider.speakNavLine!("前方路口右转。");
    await tick(10);
    expect(sentText("前方路口右转")).toBe(true);
    g.say(2);
    g.done();
    await tick(2_000);
    expect(heard()).toContain(2);
    await provider.close();
  });
});

describe("Gemini Live with its own detection: continuations, and words it cannot place", () => {
  it.each([
    ["not meant for it", "关闭手电筒", [1], []],
    ["meant for it", "Max 关闭手电筒", [1, 2], ['torch.set:{"on":false}']]
  ] as const)(
    "holds what Gemini makes of a tool's result until it is done, and judges it on the speech it may answer (%s)",
    async (_name, words, expectedHeard, expectedCommands) => {
      const { client, provider, g, heard, commands } = await gemini("own");
      await provider.textInput!("讲个笑话");
      g.say(1);
      g.call("c1");
      g.done();
      // The tool's result comes only 13 s later: the message's answer is long over, and with it the
      // span in which a reply could be taken for speech from before the message.
      await tick(13_000);
      await provider.toolResult!({ type: "tool.result", callId: client.of("tool.call")[0]!.callId, output: "ok" });
      await tick(10);
      // What Gemini makes of the result, or its answer to speech since: it cannot be told which, so the
      // reply is held until it is done and judged on the words that come as it plays.
      g.say(2);
      await tick(100);
      g.heard(words);
      g.say(2);
      g.done();
      await tick(3_000);
      expect(heard()).toEqual(expectedHeard);
      expect(commands()).toEqual(expectedCommands);
      await provider.close();
    }
  );

  it("takes a fresh address while a settled turn's words are still open for a new turn, not more of that turn", async () => {
    const { client, provider, g, heard, commands } = await gemini("own");
    await provider.textInput!("讲个笑话");
    g.say(1);
    g.call("c1");
    g.done();
    await tick(10);
    await provider.toolResult!({ type: "tool.result", callId: client.of("tool.call")[0]!.callId, output: "ok" });
    await tick(10);
    // What Gemini makes of the result, and a named turn's words come as it plays: the turn is settled
    // when the reply ends, its command runs once, and the answer is heard.
    g.say(2);
    await tick(100);
    g.heard("Max 打开手电筒");
    g.done();
    await tick(2_000);
    expect(commands()).toEqual(['torch.set:{"on":true}']);
    expect(heard()).toEqual([1, 2]);
    // Gemini gives no start of speech: without a fresh address opening a turn of its own, these words
    // would run into the settled turn's and dispatch its command a second time.
    g.heard("Max 导航去外滩");
    g.say(3);
    g.done();
    await tick(3_000);
    expect(commands().filter((command) => command.startsWith("torch.set"))).toHaveLength(1);
    expect(commands().filter((command) => command.startsWith("navigation.start"))).toHaveLength(1);
    expect(heard()).toEqual([1, 2, 3]);
    await provider.close();
  });

  it("does not let a reply that may answer new speech through on a typed message's verdict alone", async () => {
    const { client, provider, g, heard, commands } = await gemini("own");
    await provider.textInput!("讲个笑话1");
    g.say(1);
    g.call("c1");
    g.call("c2");
    // A second message waits behind the first one's answer.
    await provider.textInput!("讲个笑话2");
    g.done();
    await tick(10);
    for (const call of client.of("tool.call"))
      await provider.toolResult!({ type: "tool.result", callId: call.callId, output: "ok" });
    await tick(10);
    // What Gemini makes of the first result, and a named turn's words come as it plays.
    g.say(2);
    await tick(100);
    g.heard("Max 音量调大");
    g.done();
    await tick(2_000);
    expect(heard()).toEqual([1, 2]);
    // A message typed now replaces the turn whose words are still open. What Gemini makes of the second
    // result may instead answer speech begun since: words that come as it plays may be that speech's,
    // and are not reported as the replaced turn's. They must not leave the reply unheard-for undecided.
    await provider.textInput!("音量调小");
    g.say(3);
    await tick(100);
    g.heard("开始录像");
    g.done();
    await tick(3_000);
    expect(heard()).not.toContain(3);
    expect(commands()).not.toContainEqual(expect.stringContaining("record"));
    // And an addressed turn after it is still answered.
    g.heard("Max 拍照");
    g.say(4);
    g.done();
    await tick(3_000);
    expect(heard()).toContain(4);
    expect(commands()).toContain("camera.photo:{}");
    await provider.close();
  });

  // A turn whose words came as a held continuation played is answered by it, is over when it ends, and
  // ends the time in which words are taken for speech from before the message.

  it("settles a turn whose words came as a held continuation played when that reply ends: an unnamed follow-up is a turn of its own, and neither command runs twice", async () => {
    const { client, provider, g, heard, commands } = await gemini("own");
    await provider.textInput!("讲个笑话");
    g.say(1);
    g.call("c1");
    g.done();
    await tick(10);
    await provider.toolResult!({ type: "tool.result", callId: client.of("tool.call")[0]!.callId, output: "ok" });
    await tick(10);
    g.say(2);
    await tick(100);
    g.heard("Max 打开手电筒");
    g.done();
    await tick(2_000);
    expect(commands()).toEqual(['torch.set:{"on":true}']);
    expect(heard()).toEqual([1, 2]);
    // The next words, with no name, are another turn's, inside the window the first opened.
    g.heard("关闭手电筒");
    await tick(500);
    g.say(3);
    g.done();
    await tick(3_000);
    expect(commands()).toEqual(['torch.set:{"on":true}', 'torch.set:{"on":false}']);
    expect(heard()).toEqual([1, 2, 3]);
    expect(riderFinals(client)).toEqual(["讲个笑话", "Max 打开手电筒", "关闭手电筒"]);
    await provider.close();
  });

  it("settles a turn whose words came as a held continuation played when that reply ends, with a message waiting behind", async () => {
    const { client, provider, g, heard, commands } = await gemini("own");
    await provider.textInput!("音量调小");
    await provider.textInput!("你是谁2");
    await tick(100);
    g.say(1);
    for (const id of ["c1", "c2", "c3", "c4"]) g.call(id);
    await tick(10);
    for (const call of client.of("tool.call"))
      await provider.toolResult!({ type: "tool.result", callId: call.callId, output: "ok" });
    await tick(2_000);
    g.done();
    await tick(10);
    // What Gemini makes of the results, a call in it, and the words of speech it had before the messages.
    g.say(2);
    await tick(100);
    g.call("c5");
    await tick(100);
    g.heard("Max 打开手电筒");
    await tick(100);
    g.done();
    await tick(3_000);
    for (const call of client.of("tool.call"))
      await provider.toolResult!({ type: "tool.result", callId: call.callId, output: "ok" });
    await tick(100);
    expect(heard()).toEqual([1, 2]);
    expect(commands().filter((command) => command.startsWith("torch.set"))).toEqual(['torch.set:{"on":true}']);
    // The next turn, unnamed, inside the follow-up window the first opened.
    g.heard("关闭手电筒");
    await tick(500);
    g.say(3);
    g.done();
    await tick(3_000);
    expect(commands().filter((command) => command.startsWith("torch.set"))).toEqual([
      'torch.set:{"on":true}',
      'torch.set:{"on":false}'
    ]);
    expect(riderFinals(client)).toEqual(["音量调小", "你是谁2", "Max 打开手电筒", "关闭手电筒"]);
    await provider.close();
  });

  it("holds what Gemini makes of a spoken turn's tool result until it is done, and hears it whole then", async () => {
    const { client, provider, g, heard } = await gemini("own");
    g.heard("Max 给我妈打电话");
    await tick(300);
    g.say(1);
    g.call("c1");
    g.done();
    await tick(10);
    await provider.toolResult!({ type: "tool.result", callId: client.of("tool.call")[0]!.callId, output: "ok" });
    await tick(10);
    // It may answer speech whose words have not come yet: it is judged on every spoken turn once it is over.
    g.say(2);
    await tick(100);
    expect(heard()).toEqual([1]);
    g.done();
    await tick(3_000);
    expect(heard()).toEqual([1, 2]);
    await provider.close();
  });

  it("does not let what Gemini makes of a spoken turn's tool result through for words not meant for the assistant that come as it plays", async () => {
    const { client, provider, g, heard, commands, toolCalls } = await gemini("own");
    g.heard("Max 给我妈打电话");
    await tick(300);
    g.say(1);
    g.call("c1");
    g.done();
    // Past the window the name opened: words with no name in them are not meant for the assistant.
    await tick(13_000);
    await provider.toolResult!({ type: "tool.result", callId: client.of("tool.call")[0]!.callId, output: "ok" });
    await tick(10);
    g.say(2);
    await tick(100);
    g.call("c2");
    await tick(100);
    g.heard("他说打开手电筒");
    await tick(100);
    g.done();
    await tick(3_000);
    expect(heard()).toEqual([1]);
    expect(toolCalls()).toEqual(["place_call"]);
    expect(commands()).toEqual([]);
    await provider.close();
  });

  it.each([
    ["not meant for it", "他说打开手电筒", [1], []],
    ["meant for it", "Max 打开手电筒", [1, 2], ['torch.set:{"on":true}']]
  ] as const)(
    "judges what Gemini makes of a tool's result, begun after the user talked over the reply that asked for it, on that speech's words (%s)",
    async (_name, words, expectedHeard, expectedCommands) => {
      const { client, provider, g, heard, commands } = await gemini("own");
      g.heard("Max 给我妈打电话");
      await tick(300);
      g.say(1);
      g.call("c1");
      // Past the window the name opened, the user talks over the reply.
      await tick(13_000);
      g.interrupted();
      await tick(10);
      await provider.toolResult!({ type: "tool.result", callId: client.of("tool.call")[0]!.callId, output: "ok" });
      await tick(10);
      // The reply the result brings may answer that speech, whose words come as it plays: it is not
      // taken for the reply it continues.
      g.say(2);
      await tick(100);
      g.heard(words);
      await tick(100);
      g.done();
      await tick(3_000);
      expect(heard()).toEqual(expectedHeard);
      expect(commands()).toEqual(expectedCommands);
      await provider.close();
    }
  );

  it.each([
    ["not meant for it", "他说打开手电筒", [1], []],
    ["meant for it", "Max 打开手电筒", [1, 2], ['torch.set:{"on":true}']]
  ] as const)(
    "leaves wordless talk-over to its words beyond the ordinary wake wait while a held continuation plays (%s)",
    async (_name, words, expectedHeard, expectedCommands) => {
      const { client, provider, g, heard, commands } = await gemini("own");
      g.heard("Max 给我妈打电话");
      await tick(300);
      g.say(1);
      g.call("c1");
      await tick(13_000);
      g.interrupted();
      await tick(10);
      await provider.toolResult!({ type: "tool.result", callId: client.of("tool.call")[0]!.callId, output: "ok" });
      await tick(10);
      g.say(2);
      await tick(1_600);
      expect(heard()).toEqual([1]);
      g.heard(words);
      await tick(100);
      g.done();
      await tick(3_000);
      expect(heard()).toEqual(expectedHeard);
      expect(commands()).toEqual(expectedCommands);
      await provider.close();
    }
  );

  it("decides a turn when a held reply that carried sound ends, on the words it had by then; words after it are another turn's", async () => {
    const { client, provider, g, heard, commands } = await gemini("own");
    g.say(1);
    await tick(100);
    g.heard("音量调大");
    await tick(100);
    g.done();
    await tick(100);
    // The rest of the turn's words hold the name, but the reply is over.
    g.heard(" Max");
    await tick(100);
    g.say(2);
    await tick(100);
    g.done();
    await tick(3_000);
    expect(heard()).toEqual([2]);
    expect(commands()).toEqual([]);
    expect(riderFinals(client)).toEqual(["音量调大", "Max"]);
    await provider.close();
  });
});

describe("Gemini Live with its own detection: what is still owed after a reply", () => {
  it("judges speech that opens a turn after talk over a reply by the window now, not the one before the message", async () => {
    const { provider, g, heard, commands } = await gemini("own");
    await provider.textInput!("讲个笑话");
    g.say(1);
    g.done();
    await tick(100);
    // A named turn after the message opens the follow-up window.
    g.heard("Max 今天天气怎么样");
    g.say(2);
    g.done();
    await tick(100);
    // The user talks over the next reply: the message's span is over, so speech from now on is not
    // judged by the window as it stood before the message.
    g.say(3);
    g.interrupted();
    await tick(10);
    g.say(4);
    g.done();
    await tick(100);
    g.heard("打开手电筒");
    g.say(5);
    g.done();
    await tick(3_000);
    expect(commands()).toEqual(['torch.set:{"on":true}']);
    expect(heard()).toContain(5);
    await provider.close();
  });

  it("keeps a message waiting for the spoken answer a reply that may have been either leaves owed", async () => {
    const { client, provider, g, typedSent, heard } = await gemini("own");
    g.heard("Max 给我妈打电话");
    await tick(300);
    g.say(1);
    g.call("c1");
    g.done();
    await tick(10);
    await provider.toolResult!({ type: "tool.result", callId: client.of("tool.call")[0]!.callId, output: "ok" });
    await tick(10);
    // Speech since, whose words are in: what Gemini makes of the result may be its answer instead.
    g.heard("Max 今天好热啊");
    g.say(2);
    g.done();
    await tick(10);
    // Whichever that reply was, the other is still owed: the message waits for it, as for a tool's result.
    await provider.textInput!("你是谁");
    expect(typedSent()).toBe(0);
    g.say(3);
    g.done();
    await tick(6_000);
    expect(typedSent()).toBe(1);
    g.say(4);
    g.done();
    await tick(3_000);
    expect(heard()).toContain(4);
    await provider.close();
  });

  it("takes the answer left owed by an ambiguous reply for the latest spoken turn's, not the one before a message's", async () => {
    const { client, provider, g, heard } = await gemini("own");
    g.heard("Max 给我妈打电话");
    await tick(300);
    g.say(1);
    g.call("c1");
    g.done();
    await tick(10);
    await provider.toolResult!({ type: "tool.result", callId: client.of("tool.call")[0]!.callId, output: "ok" });
    await tick(10);
    // A message: the spoken turn before it was addressed. Then speech not meant for the assistant, and a
    // reply that may be what Gemini makes of the result or that speech's answer.
    await provider.textInput!("讲个笑话");
    g.heard("今天好热啊");
    g.say(2);
    g.done();
    await tick(10);
    // The answer still owed may be the latest turn's, which was not meant for the assistant: not heard.
    g.say(3);
    g.done();
    await tick(3_000);
    expect(heard()).not.toContain(3);
    await provider.close();
  });

  it("sends a waiting message 3 seconds after wordless talk over a reply, not 8", async () => {
    const { provider, g, sentText } = await gemini("own");
    g.heard("Max 讲个故事");
    await tick(500);
    g.say(1);
    await tick(200);
    await provider.textInput!("今天天气怎么样");
    expect(sentText("今天天气怎么样")).toBe(false);
    // Wind on the helmet: no words, and no answer to give the wait a new bound.
    g.interrupted();
    await tick(3_100);
    expect(sentText("今天天气怎么样")).toBe(true);
    await provider.close();
  });
});

describe("Gemini Live engine alone: the typed span, and what a reply answers", () => {
  /** The engine with its own detection, no session: what it labels each reply, and when it says a turn
   *  may be from before the last message. */
  async function alone() {
    vi.useFakeTimers();
    process.env.GEMINI_API_KEY = "gem-test";
    const socket = new Socket();
    const calls: Array<[string, any]> = [];
    const events = new Proxy(
      {},
      {
        get:
          (_target, key) =>
          (...args: any[]) => {
            calls.push([String(key), args[0]]);
          }
      }
    );
    const engine = createGeminiLiveEngine(createLogger("test"), () => {
      setTimeout(() => {
        socket.emit("open");
        socket.rx({ setupComplete: {} });
      }, 0);
      return socket as never;
    });
    const connected = engine.connect(
      {
        instructions: "",
        voiceGender: "female",
        manualResponse: false,
        languages: ["zh-CN"],
        keyterms: [],
        tools: [],
        wakeWord: true
      } as never,
      events as never
    );
    await tick(10);
    await connected;
    const say = () =>
      socket.rx({
        serverContent: { modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(960, 1).toString("base64") } }] } }
      });
    const done = () => socket.rx({ serverContent: { turnComplete: true } });
    const heard = (text: string) => socket.rx({ serverContent: { inputTranscription: { text } } });
    const interrupted = () => socket.rx({ serverContent: { interrupted: true } });
    const call = (id: string) => socket.rx({ toolCall: { functionCalls: [{ id, name: "place_call", args: {} }] } });
    const labels = () => calls.filter(([key]) => key === "onResponseStarted").map(([, info]) => info?.answers);
    const beforeTyped = () => calls.filter(([key]) => key === "onTurnBeforeTyped").length;
    const texts = () => socket.sent.filter((message) => message.realtimeInput?.text).length;
    return { engine, say, done, heard, interrupted, call, labels, beforeTyped, texts, socket };
  }

  it.each([
    [true, 0],
    [false, 1]
  ] as const)(
    "ends the span in which words may be from before a message when the user talks over a reply (interrupted: %s)",
    async (talkedOver, expected) => {
      const { engine, say, done, heard, interrupted, beforeTyped } = await alone();
      await engine.sendText!("讲个笑话");
      say();
      // The message's own answer is playing: what Gemini transcribes may still be of speech before it.
      if (talkedOver) interrupted();
      heard("Max 今天天气怎么样");
      say();
      done();
      // A turn opened by words now: after talk over a reply it is speech since the message; with none,
      // it may still be speech from before it.
      const before = beforeTyped();
      heard("打开手电筒");
      expect(beforeTyped() - before).toBe(expected);
      engine.close();
    }
  );

  it.each([
    ["words that named the assistant", "Max 打开手电筒", 0],
    ["no words", "", 1],
    ["words that named nobody", "他说打开手电筒", 1]
  ] as const)(
    "keeps the span in which words may be from before a message open after a continuation of its tool results, unless its words named the assistant (%s)",
    async (_name, words, expected) => {
      const { engine, say, done, heard, call, beforeTyped } = await alone();
      await engine.sendText!("讲个笑话");
      say();
      call("c1");
      done();
      engine.sendToolResult!("c1", "ok");
      say();
      if (words) heard(words);
      done();
      // A turn opened by words now is speech since the message only if the continuation's words named
      // the assistant.
      const before = beforeTyped();
      heard("关闭手电筒");
      expect(beforeTyped() - before).toBe(expected);
      engine.close();
    }
  );

  it("labels the answer still owed after a reply that may have been either for the latest spoken turn", async () => {
    const { engine, say, done, heard, call, labels } = await alone();
    await engine.sendText!("讲个笑话");
    say();
    call("c1");
    done();
    engine.sendToolResult!("c1", "ok");
    // Speech whose words are in, still owed an answer: the next reply may be what Gemini makes of the
    // result, or that answer.
    heard("今天好热啊");
    say();
    done();
    expect(labels()).toEqual(["typed", undefined]);
    // Whichever it was, the other is still owed: the reply after it answers the latest spoken turn, not
    // the one before the message.
    say();
    expect(labels()).toEqual(["typed", undefined, "earlier"]);
    engine.close();
  });

  it("keeps a message waiting for the answer an ambiguous reply leaves owed", async () => {
    const { engine, say, done, heard, call, texts } = await alone();
    await engine.sendText!("讲个笑话");
    say();
    call("c1");
    done();
    engine.sendToolResult!("c1", "ok");
    heard("今天好热啊");
    say();
    done();
    await engine.sendText!("你是谁");
    expect(texts()).toBe(1);
    say();
    done();
    await tick(6_000);
    expect(texts()).toBe(2);
    engine.close();
  });
});
