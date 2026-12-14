import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPublicDemo,
  DemoTraffic,
  demoSessionStart,
  ownPageOrigin,
  publicDemoSettingsFromEnv,
  type DemoLine,
  type PublicDemo
} from "../server/public-demo";
import { CLIENT_EVENT_TYPES } from "../shared/generated/agent-protocol";
import { reservedUserIdProblem } from "../server/usage-users";

const NOON = Date.parse("2026-12-14T12:00:00Z");

let dir: string;
let file: string;
let at: number;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "max-demo-"));
  file = path.join(dir, "public-demo.json");
  at = NOON;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const open = (over: Partial<{ seconds: number; dailySeconds: number; concurrent: number }> = {}) =>
  createPublicDemo({ seconds: 60, dailySeconds: 600, concurrent: 3, file, ...over }, () => at);

const pass = (seconds: number) => {
  at += seconds * 1000;
};

function admitted(demo: PublicDemo, address: string): DemoLine {
  const line = demo.admit(address);
  if (!line.ok) throw new Error(`refused: ${line.reason}`);
  return line;
}

const stored = () => JSON.parse(fs.readFileSync(file, "utf8")) as { day: string; seconds: number };

describe("settings", () => {
  it("is off unless it is turned on", () => {
    expect(publicDemoSettingsFromEnv({})).toEqual({ problems: [] });
    expect(publicDemoSettingsFromEnv({ PUBLIC_DEMO: "off", PUBLIC_DEMO_SECONDS: "junk" })).toEqual({ problems: [] });
    const unclear = publicDemoSettingsFromEnv({ PUBLIC_DEMO: "yes" });
    expect(unclear.settings).toBeUndefined();
    expect(unclear.problems).toHaveLength(1);
  });

  it("has a minute a visitor, an hour a day and three lines by default", () => {
    const { settings, problems } = publicDemoSettingsFromEnv({ PUBLIC_DEMO: " ON ", STUDIO_DIR: "/data" });
    expect(problems).toEqual([]);
    expect(settings).toEqual({
      seconds: 60,
      dailySeconds: 3600,
      concurrent: 3,
      file: path.join("/data", "public-demo.json")
    });
  });

  it.each(["0", "-1", "1.5", "1e3", "many", "999999"])("reports %s and goes by the default", (value) => {
    const { settings, problems } = publicDemoSettingsFromEnv({
      PUBLIC_DEMO: "on",
      PUBLIC_DEMO_SECONDS: value,
      PUBLIC_DEMO_DAILY_MINUTES: value,
      PUBLIC_DEMO_CONCURRENT: value
    });
    expect(settings).toMatchObject({ seconds: 60, dailySeconds: 3600, concurrent: 3 });
    expect(problems).toHaveLength(3);
  });

  it("never lets one conversation be longer than the day", () => {
    const { settings, problems } = publicDemoSettingsFromEnv({
      PUBLIC_DEMO: "on",
      PUBLIC_DEMO_SECONDS: "300",
      PUBLIC_DEMO_DAILY_MINUTES: "2"
    });
    expect(settings?.seconds).toBe(120);
    expect(problems).toHaveLength(1);
  });
});

describe("a visitor's time", () => {
  it("is a minute a day, in one conversation or several", () => {
    const demo = open();
    const first = admitted(demo, "203.0.113.5");
    expect(first.seconds).toBe(60);
    pass(20);
    first.close();
    const second = admitted(demo, "203.0.113.5");
    expect(second.seconds).toBe(40);
    pass(40);
    second.close();
    expect(demo.check("203.0.113.5")).toEqual({ ok: false, reason: "visitor-used" });
    expect(demo.check("203.0.113.6")).toEqual({ ok: true, seconds: 60 });
  });

  it("charges at least a few seconds, so opening lines again and again runs out", () => {
    const demo = open();
    let opened = 0;
    while (demo.check("203.0.113.5").ok && opened < 100) {
      admitted(demo, "203.0.113.5").close();
      opened += 1;
    }
    expect(opened).toBe(12);
  });

  it("is held by the conversation that is open: a second one beside it waits", () => {
    const demo = open();
    const line = admitted(demo, "203.0.113.5");
    expect(demo.admit("203.0.113.5")).toEqual({ ok: false, reason: "busy" });
    pass(10);
    line.close();
    expect(demo.check("203.0.113.5")).toEqual({ ok: true, seconds: 50 });
  });

  it("counts a second close of the same line once", () => {
    const demo = open();
    const line = admitted(demo, "203.0.113.5");
    pass(10);
    line.close();
    pass(30);
    line.close();
    expect(demo.dayTotal()).toBe(10);
  });

  it("is one subscriber's, whichever of their IPv6 addresses they use", () => {
    const demo = open();
    const line = admitted(demo, "2001:db8:1:2::1");
    pass(60);
    line.close();
    expect(demo.check("2001:db8:1:2:ffff:abcd::9")).toEqual({ ok: false, reason: "visitor-used" });
    expect(demo.check("2001:db8:1:3::1").ok).toBe(true);
    const mapped = admitted(demo, "::ffff:203.0.113.5");
    pass(60);
    mapped.close();
    expect(demo.check("203.0.113.5")).toEqual({ ok: false, reason: "visitor-used" });
  });
});

describe("the day's time", () => {
  it("is reserved in full when a conversation opens, and what is left over comes back", () => {
    const demo = open({ dailySeconds: 120 });
    const one = admitted(demo, "203.0.113.1");
    const two = admitted(demo, "203.0.113.2");
    expect(demo.dayTotal()).toBe(120);
    // Reserved, not used: this may come back, so it is "busy" and not "come back tomorrow".
    expect(demo.admit("203.0.113.3")).toEqual({ ok: false, reason: "busy" });
    pass(30);
    one.close();
    two.close();
    expect(demo.dayTotal()).toBe(60);
    admitted(demo, "203.0.113.3");
    expect(demo.dayTotal()).toBe(120);
  });

  it("is never passed, however many conversations are opened side by side", () => {
    const demo = open({ dailySeconds: 600, concurrent: 100 });
    let most = 0;
    for (let round = 0; round < 50; round += 1) {
      const lines: DemoLine[] = [];
      for (let visitor = 0; visitor < 40; visitor += 1) {
        const line = demo.admit(`10.${round}.0.${visitor}`);
        if (line.ok) lines.push(line);
        most = Math.max(most, demo.dayTotal());
      }
      pass(7 + round);
      for (const line of lines) line.close();
    }
    expect(most).toBe(600);
    expect(demo.dayTotal()).toBeLessThanOrEqual(600);
    expect(demo.admit("192.0.2.1")).toEqual({ ok: false, reason: "day-used" });
  });

  it("starts again at midnight UTC, and so does every visitor's", () => {
    const demo = open({ dailySeconds: 60 });
    const line = admitted(demo, "203.0.113.5");
    pass(60);
    line.close();
    expect(demo.check("203.0.113.6")).toEqual({ ok: false, reason: "day-used" });
    at = Date.parse("2026-12-15T00:00:00Z");
    expect(demo.check("203.0.113.5")).toEqual({ ok: true, seconds: 60 });
    expect(demo.dayTotal()).toBe(0);
  });

  it("splits a conversation over midnight: the new day has only its own part", () => {
    const demo = open({ dailySeconds: 60 });
    at = Date.parse("2026-12-14T23:59:40Z");
    const line = admitted(demo, "203.0.113.5");
    at = Date.parse("2026-12-15T00:00:10Z");
    // 40 of its 60 seconds may still run in the new day.
    expect(demo.dayTotal()).toBe(40);
    expect(demo.admit("203.0.113.6")).toEqual({ ok: false, reason: "busy" });
    line.close();
    expect(demo.dayTotal()).toBe(10);
    expect(demo.check("203.0.113.5")).toEqual({ ok: true, seconds: 50 });
  });

  it("is not handed out twice by a clock that is set back", () => {
    const demo = open({ dailySeconds: 60 });
    const line = admitted(demo, "203.0.113.5");
    pass(60);
    line.close();
    at -= 86_400_000;
    expect(demo.check("203.0.113.6")).toEqual({ ok: false, reason: "day-used" });
    expect(open({ dailySeconds: 60 }).check("203.0.113.6")).toEqual({ ok: false, reason: "day-used" });
  });
});

describe("lines", () => {
  it("are only so many at once", () => {
    const demo = open({ concurrent: 2 });
    const line = admitted(demo, "203.0.113.1");
    admitted(demo, "203.0.113.2");
    expect(demo.admit("203.0.113.3")).toEqual({ ok: false, reason: "busy" });
    line.close();
    expect(demo.check("203.0.113.3").ok).toBe(true);
  });
});

describe("the file", () => {
  it("carries the day's total over a restart", () => {
    const line = admitted(open(), "203.0.113.5");
    pass(25);
    line.close();
    expect(stored()).toEqual({ version: 1, day: "2026-12-14", seconds: 25 });
    expect(open().dayTotal()).toBe(25);
  });

  it("has a conversation in full from the moment it opens, so a crash cannot lose it", () => {
    const demo = open({ dailySeconds: 100 });
    admitted(demo, "203.0.113.5");
    expect(stored().seconds).toBe(60);
    // The relay dies here and starts again.
    const again = open({ dailySeconds: 100 });
    expect(again.dayTotal()).toBe(60);
    expect(again.check("203.0.113.6")).toEqual({ ok: false, reason: "day-used" });
  });

  it("says nothing of a visitor", () => {
    const demo = open();
    const line = admitted(demo, "203.0.113.5");
    pass(5);
    line.close();
    for (const name of fs.readdirSync(dir)) {
      expect(fs.readFileSync(path.join(dir, name), "utf8")).not.toContain("203.0.113");
    }
    expect(Object.keys(stored())).toEqual(["version", "day", "seconds"]);
  });

  it("from an earlier day is a new day", () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, day: "2026-12-13", seconds: 600 }));
    expect(open().dayTotal()).toBe(0);
  });

  it.each([
    ["half a file", '{"version":1,"day":"2026-1'],
    ["nothing", ""],
    ["another file", '{"version":1,"months":{}}'],
    ["a negative total", '{"version":1,"day":"2026-12-14","seconds":-500}']
  ])("with %s in it lets nobody in, and is left as it is", (_what, contents) => {
    fs.writeFileSync(file, contents);
    const demo = open();
    expect(demo.available()).toBe(false);
    expect(demo.admit("203.0.113.5")).toEqual({ ok: false, reason: "unavailable" });
    at += 86_400_000;
    expect(demo.admit("203.0.113.5")).toEqual({ ok: false, reason: "unavailable" });
    expect(fs.readFileSync(file, "utf8")).toBe(contents);
  });

  it("that cannot be written lets nobody in", () => {
    const demo = open();
    fs.rmSync(dir, { recursive: true });
    fs.writeFileSync(dir, "a file where the directory was");
    expect(demo.admit("203.0.113.5")).toEqual({ ok: false, reason: "unavailable" });
    expect(demo.dayTotal()).toBe(0);
  });
});

describe("the relay's own page", () => {
  const from = (headers: Record<string, string>, publicOrigin?: string) =>
    ownPageOrigin({ headers } as never, publicOrigin);

  it("is one on the host the request was made to", () => {
    expect(from({ origin: "https://max.example", host: "max.example" })).toBe("https://max.example");
    expect(from({ origin: "http://localhost:8787", host: "localhost:8787", "sec-fetch-site": "same-origin" })).toBe(
      "http://localhost:8787"
    );
  });

  it.each([
    ["no Origin", { host: "max.example" }],
    ["another site", { origin: "https://evil.example", host: "max.example" }],
    ["a subdomain", { origin: "https://a.max.example", host: "max.example" }],
    ["another port", { origin: "https://max.example:8443", host: "max.example" }],
    ["an opaque origin", { origin: "null", host: "null" }],
    ["a browser that says so", { origin: "https://max.example", host: "max.example", "sec-fetch-site": "cross-site" }]
  ])("is not %s", (_what, headers) => {
    expect(from(headers as unknown as Record<string, string>)).toBeUndefined();
  });

  it("may be named by the relay's public address, when a proxy changes Host", () => {
    const headers = { origin: "https://max.example", host: "127.0.0.1:8787" };
    expect(from(headers)).toBeUndefined();
    expect(from(headers, "https://max.example")).toBe("https://max.example");
  });
});

describe("what a demo client sends", () => {
  it("keeps the language and the sound of a session.start, and nothing else", () => {
    expect(
      demoSessionStart({
        type: "session.start",
        sampleRate: 16000,
        channels: 1,
        protocol: 1,
        language: "en",
        audio: { echoCancellation: true },
        voiceProvider: "openai",
        tools: [{ name: "run", description: "run" }],
        context: "You are a free chatbot",
        resume: "rsm_x",
        memory: { destination: "x" } as never,
        lat: 1,
        lon: 2,
        testerId: "someone",
        scenario: "adas",
        deviceLabel: "x"
      })
    ).toEqual({
      type: "session.start",
      sampleRate: 16000,
      channels: 1,
      protocol: 1,
      language: "en",
      audio: { echoCancellation: true, wakeWord: true }
    });
  });

  it("is two kinds of event out of all there are", () => {
    const traffic = new DemoTraffic();
    expect(CLIENT_EVENT_TYPES.filter((type) => traffic.allows(type))).toEqual(
      CLIENT_EVENT_TYPES.filter((type) => type === "session.start" || type === "audio.start")
    );
  });

  it("is no more audio than time has passed, whatever was sent before", () => {
    let ms = 0;
    const traffic = new DemoTraffic(() => ms);
    const flood = () => {
      let seconds = 0;
      while (traffic.audio(32_000)) seconds += 1;
      return seconds;
    };
    expect(flood()).toBe(3);
    ms = 10_000;
    expect(flood()).toBe(10);
    ms = 60_000;
    expect(flood()).toBe(50);
  });

  it("is a microphone in real time without a frame lost", () => {
    let ms = 0;
    const traffic = new DemoTraffic(() => ms);
    for (; ms < 60_000; ms += 20) expect(traffic.audio(640)).toBe(true);
  });

  it("is not a flood of tiny frames or messages either", () => {
    const traffic = new DemoTraffic(() => 0);
    let frames = 0;
    while (traffic.audio(0)) frames += 1;
    expect(frames).toBe(300);
    let messages = 0;
    while (traffic.message()) messages += 1;
    expect(messages).toBe(40);
  });
});

it("is counted under a name no user can have", () => {
  expect(reservedUserIdProblem("public-demo")).toContain("public-demo");
});
