import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IncomingMessage } from "node:http";
import { loginAddressGroup } from "./auth";
import { createLogger } from "./logger";
import type { ClientEvent, SessionStartEvent } from "./providers/types";

/**
 * The public demo: a visitor of the relay's homepage talks to the assistant
 * without an account (PUBLIC_DEMO=on). Strangers spend the owner's money
 * through it, so every limit is the relay's and none is the page's:
 *
 * - a visitor has PUBLIC_DEMO_SECONDS of conversation a day (UTC), in one
 *   conversation or several. A visitor is a client address, and for IPv6 its
 *   /64 network: one subscriber picks addresses freely within that;
 * - everybody together has PUBLIC_DEMO_DAILY_MINUTES a day. A conversation
 *   reserves all the time it may take when it opens and gives back what it
 *   did not use, so conversations side by side cannot pass the limit;
 * - PUBLIC_DEMO_CONCURRENT conversations run at once.
 *
 * The day's total is kept in `public-demo.json` in the relay's data
 * directory, written before a conversation is let in: a relay that dies in
 * the middle of one has counted it in full. Visitors' addresses are kept in
 * memory only and forgotten at midnight, so a restart gives visitors their
 * minute back, but never the day's total.
 *
 * What one conversation may do is in {@link demoSessionStart} and
 * {@link DemoTraffic}; who opens it, in public-demo-session.ts.
 */

const log = createLogger("demo");
const DAY_MS = 86_400_000;

/**
 * The least a conversation costs, and the least that is offered. Opening one
 * already costs the owner (the voice model is connected and may greet), so a
 * script that opens and closes lines gets a dozen a day and not thousands.
 */
const DEMO_MIN_SECONDS = 5;

export type PublicDemoSettings = {
  /** What one visitor has a day, which is also the longest conversation. */
  seconds: number;
  /** What all visitors together have a day. */
  dailySeconds: number;
  concurrent: number;
  /** Where the day's total is kept. */
  file: string;
};

/** Reads the PUBLIC_DEMO* variables. No settings unless `PUBLIC_DEMO=on`. */
export function publicDemoSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): {
  settings?: PublicDemoSettings;
  problems: string[];
} {
  const problems: string[] = [];
  const mode = env.PUBLIC_DEMO?.trim().toLowerCase() || "off";
  if (mode !== "on" && mode !== "off") problems.push(`PUBLIC_DEMO=${mode} is not on or off: the public demo is off`);
  if (mode !== "on") return { problems };
  const whole = (name: string, fallback: number, min: number, max: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (/^\d+$/.test(raw) && value >= min && value <= max) return value;
    problems.push(`${name}=${raw} is not a whole number from ${min} to ${max}: ${fallback} is used`);
    return fallback;
  };
  let seconds = whole("PUBLIC_DEMO_SECONDS", 60, DEMO_MIN_SECONDS, 600);
  const dailySeconds = whole("PUBLIC_DEMO_DAILY_MINUTES", 60, 1, 1440) * 60;
  if (seconds > dailySeconds) {
    problems.push(`PUBLIC_DEMO_SECONDS is longer than the whole day's time: ${dailySeconds} is used`);
    seconds = dailySeconds;
  }
  const concurrent = whole("PUBLIC_DEMO_CONCURRENT", 3, 1, 100);
  const dataDir = env.STUDIO_DIR?.trim() || path.join(os.homedir(), ".max-relay");
  return { settings: { seconds, dailySeconds, concurrent, file: path.join(dataDir, "public-demo.json") }, problems };
}

/**
 * Why a demo conversation is not to be had: this visitor used their time, the
 * day's time is used up, every line is taken (try again soon), or the day's
 * total cannot be kept.
 */
type DemoRefusal = "visitor-used" | "day-used" | "busy" | "unavailable";

type DemoAdmission = { ok: true; seconds: number } | { ok: false; reason: DemoRefusal };

/** A conversation that was let in. */
export type DemoLine = {
  ok: true;
  /** How long it may last. */
  seconds: number;
  /** It is over: gives back what it did not use. Safe to call twice. */
  close(): void;
};

export type PublicDemo = {
  readonly settings: PublicDemoSettings;
  /** Whether `address` would be let in now. Takes nothing. */
  check(address: string): DemoAdmission;
  /** Lets a conversation from `address` in and reserves its time. */
  admit(address: string): DemoLine | { ok: false; reason: DemoRefusal };
  /** False when the day's total cannot be read: nobody is let in. */
  available(): boolean;
  /** Seconds used or reserved today. */
  dayTotal(): number;
};

type Ledger = { version: 1; day: string; seconds: number };

const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);

function isLedger(value: unknown): value is Ledger {
  const ledger = value as Partial<Ledger> | null;
  return (
    typeof ledger === "object" &&
    ledger !== null &&
    ledger.version === 1 &&
    typeof ledger.day === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(ledger.day) &&
    typeof ledger.seconds === "number" &&
    Number.isFinite(ledger.seconds) &&
    ledger.seconds >= 0
  );
}

export function createPublicDemo(settings: PublicDemoSettings, now: () => number = Date.now): PublicDemo {
  /** The day being counted, and what its finished conversations used. */
  let day = dayOf(now());
  let used = 0;
  let broken = false;
  const visitors = new Map<string, number>();
  const live = new Set<{ visitor: string; startedAt: number; reserved: number }>();

  try {
    const stored: unknown = JSON.parse(fs.readFileSync(settings.file, "utf8"));
    if (!isLedger(stored)) throw new Error("it is not a public demo file");
    if (stored.day >= day) ({ day, seconds: used } = stored);
  } catch (error) {
    // No file is the first run. A file that cannot be read may have held a day that is used up.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      broken = true;
      log.error(
        "the public demo's total for today could not be read: nobody is let in. Repair or delete the file, then start the relay again",
        { file: settings.file, message: error instanceof Error ? error.message : String(error) }
      );
    }
  }

  function roll(): void {
    const today = dayOf(now());
    // Only forwards: a clock set back must not hand the day out twice.
    if (today <= day) return;
    day = today;
    used = 0;
    visitors.clear();
  }

  /** What of `seconds`, running from `startedAt`, falls in the current day. */
  function today(startedAt: number, seconds: number): number {
    const midnight = Math.floor(now() / DAY_MS) * DAY_MS;
    return Math.max(0, seconds - Math.ceil(Math.max(0, midnight - startedAt) / 1000));
  }

  /** What the open conversations hold of the current day, of one visitor's or of all. */
  function reserved(visitor?: string): number {
    let seconds = 0;
    for (const line of live) {
      if (visitor === undefined || line.visitor === visitor) seconds += today(line.startedAt, line.reserved);
    }
    return seconds;
  }

  /** Writes the total with every reservation in it, so that a crash leaves them counted. */
  function save(): boolean {
    const ledger: Ledger = { version: 1, day, seconds: used + reserved() };
    try {
      fs.mkdirSync(path.dirname(settings.file), { recursive: true });
      const temporary = `${settings.file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(ledger), { mode: 0o600 });
      fs.renameSync(temporary, settings.file);
      return true;
    } catch (error) {
      log.error("the public demo's total for today could not be saved", {
        message: error instanceof Error ? error.message : String(error)
      });
      return false;
    }
  }

  function check(address: string): DemoAdmission {
    if (broken) return { ok: false, reason: "unavailable" };
    roll();
    const visitor = loginAddressGroup(address);
    const left = settings.seconds - (visitors.get(visitor) ?? 0);
    if (left < DEMO_MIN_SECONDS) return { ok: false, reason: "visitor-used" };
    if (used + left > settings.dailySeconds) return { ok: false, reason: "day-used" };
    // From here on time may come back when a conversation ends: this visitor's own, or somebody else's.
    if (
      live.size >= settings.concurrent ||
      [...live].some((line) => line.visitor === visitor) ||
      used + reserved() + left > settings.dailySeconds
    ) {
      return { ok: false, reason: "busy" };
    }
    return { ok: true, seconds: left };
  }

  return {
    settings,
    check,
    available: () => !broken,
    dayTotal() {
      roll();
      return used + reserved();
    },
    admit(address) {
      const admission = check(address);
      if (!admission.ok) return admission;
      const line = { visitor: loginAddressGroup(address), startedAt: now(), reserved: admission.seconds };
      live.add(line);
      if (!save()) {
        live.delete(line);
        return { ok: false, reason: "unavailable" };
      }
      return {
        ok: true,
        seconds: line.reserved,
        close() {
          if (!live.delete(line)) return;
          roll();
          const elapsed = Math.ceil((now() - line.startedAt) / 1000);
          const spent = today(line.startedAt, Math.min(line.reserved, Math.max(DEMO_MIN_SECONDS, elapsed)));
          used += spent;
          visitors.set(line.visitor, (visitors.get(line.visitor) ?? 0) + spent);
          save();
        }
      };
    }
  };
}

/**
 * The origin of the relay's own page a request came from, or undefined.
 *
 * A browser sends Origin with every POST and every WebSocket, and a page
 * cannot change it: what it names must be the host the request was made to.
 * The scheme is not compared, because behind a proxy the relay does not know
 * the one the visitor used. `Sec-Fetch-Site`, where a browser sends it, has
 * to agree. A script can send any header it likes; this keeps other websites
 * from using the demo through their visitors, and the limits hold the rest.
 *
 * `publicOrigin` is the relay's address as its operator set it, for a proxy
 * that does not pass the Host header on.
 */
export function ownPageOrigin(request: Pick<IncomingMessage, "headers">, publicOrigin?: string): string | undefined {
  const { origin, host, "sec-fetch-site": site } = request.headers;
  if (!origin || (site !== undefined && site !== "same-origin")) return undefined;
  try {
    const { host: from, protocol } = new URL(origin);
    if (protocol !== "https:" && protocol !== "http:") return undefined;
    const own = from === host?.toLowerCase() || (publicOrigin !== undefined && from === new URL(publicOrigin).host);
    return own ? origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a demo session keeps of its session.start: how the client sounds and
 * the language of its page. Everything else a client may say there is dropped:
 * a voice backend, tools, context for the prompt, a place, a conversation to
 * resume, memory, a device and who is testing.
 */
export function demoSessionStart(event: SessionStartEvent): SessionStartEvent {
  return {
    type: "session.start",
    sampleRate: event.sampleRate,
    channels: event.channels,
    ...(event.protocol === undefined ? {} : { protocol: event.protocol }),
    ...(event.language === undefined ? {} : { language: event.language }),
    // The visitor pressed a button to talk: they need not say the assistant's name before every sentence.
    audio: { ...event.audio, wakeWord: true }
  };
}

/** The client events a demo session acts on. Anything else is read and dropped. */
const DEMO_CLIENT_EVENTS: ReadonlySet<ClientEvent["type"]> = new Set(["session.start", "audio.start"]);
/** 16 kHz mono PCM16. */
const AUDIO_BYTES_PER_SECOND = 32_000;
/** Audio a client may be ahead of the clock by: what a slow network held back and then delivers at once. */
const AUDIO_LEAD_SECONDS = 3;
/** A smaller frame counts as this much, so that their number is bounded too. Clients send 640 bytes. */
const MIN_FRAME_BYTES = 320;
/** A page sends three or four JSON messages in a conversation. */
const MAX_MESSAGES = 40;

/**
 * Holds what a demo client sends to what a microphone would. The time limit
 * alone does not bound the bill: a script could send an hour of audio in a
 * minute, and the voice model charges by what it hears.
 */
export class DemoTraffic {
  private readonly openedAt: number;
  private bytes = 0;
  private messages = 0;

  /** `now` is monotonic: the wall clock can be set forwards. */
  constructor(private readonly now: () => number = () => performance.now()) {
    this.openedAt = now();
  }

  /** Whether this frame is taken. Audio that runs ahead of the clock is dropped. */
  audio(bytes: number): boolean {
    const size = Math.max(MIN_FRAME_BYTES, bytes);
    const allowed = ((this.now() - this.openedAt) / 1000 + AUDIO_LEAD_SECONDS) * AUDIO_BYTES_PER_SECOND;
    if (this.bytes + size > allowed) return false;
    this.bytes += size;
    return true;
  }

  /** Counts a JSON message, or a frame that could not be used. False when there were too many: end the session. */
  message(): boolean {
    this.messages += 1;
    return this.messages <= MAX_MESSAGES;
  }

  allows(type: ClientEvent["type"]): boolean {
    return DEMO_CLIENT_EVENTS.has(type);
  }
}
