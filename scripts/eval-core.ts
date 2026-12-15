// The measuring part of the harness: reads every evals/<family>.jsonl, runs each case through that family's
// scorer, and says which cases pass. A new family is a new file in evals/ plus one entry in SCORERS below.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DeviceActivityContext, planNavigation, type DeviceCommand } from "../server/device-actions";
import {
  buildPreviousConversationPrompt,
  recordUserMemoryEvent,
  resetUserMemoryForTests,
  savedPlace,
  userConversationMemory,
  userProfile
} from "../server/user-memory";

const EVALS_DIR = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "evals");

type EvalVerdict = {
  /** Which part of the family the case belongs to, for the accuracy table ("torch", "music", "none"...). */
  group: string;
  pass: boolean;
  /** What the code gave, in words a reader can compare with the expected one. */
  expected: string;
  got: string;
};

/** Turns one parsed line of a file into a verdict. Throws on a malformed case, which is a failure of the file. */
export type Scorer = (raw: unknown) => EvalVerdict;

type EvalFailure = EvalVerdict & { family: string; line: number; words: string; note?: string };

type FamilyResult = { family: string; total: number; passed: number; groups: Map<string, [number, number]> };

export type EvalReport = { families: FamilyResult[]; failures: EvalFailure[] };

type DeviceState = Partial<Record<"torch" | "recording" | "navigation" | "music", boolean>>;

type DeviceCase = {
  words: string;
  /** What was already going on, oldest first: an object, or a list of objects when the order matters. */
  before?: DeviceState | DeviceState[];
  /** The command, or null when the words must not do anything. Only the fields given are compared. */
  expect: { action: string; args?: Record<string, unknown> } | null;
  note?: string;
};

/** The command that puts `target` in the state given, which is how prior state is built: the way the relay would. */
function commandForState(target: keyof DeviceState, on: boolean): DeviceCommand {
  if (target === "torch") return { action: "torch.set", args: { on } };
  if (target === "recording") return { action: "camera.record", args: { start: on } };
  if (target === "navigation")
    return on ? { action: "navigation.start", args: { query: "外滩" } } : { action: "navigation.stop", args: {} };
  return { action: "music.control", args: { control: on ? "play" : "pause" } };
}

/** Whether every field of `want` is in `got`, deeply: extra fields in `got` are not a difference. */
function contains(got: unknown, want: unknown): boolean {
  if (want === null || typeof want !== "object") return Object.is(got, want);
  if (got === null || typeof got !== "object") return false;
  return Object.entries(want).every(([key, value]) => contains((got as Record<string, unknown>)[key], value));
}

function describeCommand(command: unknown): string {
  return command ? JSON.stringify(command) : "nothing";
}

const scoreDeviceAction: Scorer = (raw) => {
  const item = raw as DeviceCase;
  const context = new DeviceActivityContext();
  const steps = item.before === undefined ? [] : Array.isArray(item.before) ? item.before : [item.before];
  for (const step of steps) {
    for (const [target, on] of Object.entries(step) as Array<[keyof DeviceState, boolean]>) {
      context.reconcile(context.track(commandForState(target, on)), { status: "ok" });
    }
  }
  const got = context.commandFor(item.words, "ios");
  const pass = item.expect === null ? got === null : got !== null && contains(got, item.expect);
  return {
    group: item.expect ? item.expect.action.split(".")[0]! : "none",
    pass,
    expected: describeCommand(item.expect),
    got: describeCommand(got)
  };
};

type MemoryCase = {
  /** One conversation, in order: a string is something the user said, `{agent}` is Max's reply. */
  turns: Array<string | { agent: string }>;
  /** Asked once the conversation is over, as a request to go somewhere. */
  then?: string;
  expect: {
    /** Everything Max knows about the user afterwards, in any order. Only the fields given are compared. */
    profile: Array<{ kind: string; label?: string; value?: string }>;
    /** Words found nowhere afterwards: not in what is known, not in the stored turns, not in the next prompt. */
    gone?: string[];
    /** Turns still stored afterwards: forgetting one thing does not take the rest of the conversation. */
    kept?: string[];
    /** Where `then` leads: an address, "ask" for one, or null when it is no request to go anywhere. */
    navigate?: { to: string } | "ask" | null;
  };
  note?: string;
};

const MEMORY_USER = "e0a1b2c3-0000-4000-8000-000000000001";
/** What a map would search for as a place when the user meant their own home or work. */
const LITERAL_PLACE = /^(?:我?家|公司|单位|home|work|my home|my work|office)$/i;

function describeProfile(items: ReadonlyArray<{ kind: string; label?: string; value?: string }>): string {
  if (items.length === 0) return "nothing known";
  return items
    .map(
      (item) => `${item.kind}${item.label ? `/${item.label}` : ""}${item.value === undefined ? "" : `=${item.value}`}`
    )
    .join(", ");
}

/** Runs the conversation through the memory store as the relay records it, in memory only, then reads it back. */
function withScratchMemory<T>(run: () => T): T {
  const saved = { file: process.env.USER_MEMORY_FILE, env: process.env.NODE_ENV };
  // No file: the store keeps everything in memory, and a configured file is never touched.
  delete process.env.USER_MEMORY_FILE;
  process.env.NODE_ENV = "test";
  resetUserMemoryForTests();
  try {
    return run();
  } finally {
    resetUserMemoryForTests();
    if (saved.file === undefined) delete process.env.USER_MEMORY_FILE;
    else process.env.USER_MEMORY_FILE = saved.file;
    if (saved.env === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = saved.env;
  }
}

function memoryGroup(item: MemoryCase): string {
  if (item.expect.navigate !== undefined) return "navigate";
  if (item.expect.gone?.length) return "forget";
  const first = item.expect.profile[0];
  if (!first) return "nothing";
  if (first.kind === "place") return first.label === "home" || first.label === "work" ? first.label : "place";
  return first.kind;
}

const scoreUserMemory: Scorer = (raw) => {
  const item = raw as MemoryCase;
  if (!Array.isArray(item.turns) || !item.expect || !Array.isArray(item.expect.profile)) {
    throw new Error("a memory case needs turns and expect.profile");
  }
  if (item.expect.navigate !== undefined && item.then === undefined) {
    throw new Error("expect.navigate needs then: the words asking to go somewhere");
  }
  return withScratchMemory(() => {
    item.turns.forEach((turn, index) => {
      const agent = typeof turn === "object";
      recordUserMemoryEvent(
        MEMORY_USER,
        { type: "transcript", speaker: agent ? "agent" : "rider", text: agent ? turn.agent : turn, final: true },
        1_000 + index
      );
    });
    const profile = userProfile(MEMORY_USER);
    const memory = userConversationMemory(MEMORY_USER);
    const problems: string[] = [];

    const unmatched = [...profile];
    for (const want of item.expect.profile) {
      const at = unmatched.findIndex((have) => contains(have, want));
      if (at === -1) problems.push(`missing ${describeProfile([want])}`);
      else unmatched.splice(at, 1);
    }
    if (unmatched.length > 0) problems.push(`also knows ${describeProfile(unmatched)}`);

    const turns = memory?.turns ?? [];
    const everything =
      JSON.stringify(memory ?? {}) + buildPreviousConversationPrompt(turns, profile, memory?.summary?.text ?? "");
    for (const word of item.expect.gone ?? []) {
      if (everything.includes(word)) problems.push(`still has ${JSON.stringify(word)}`);
    }
    for (const text of item.expect.kept ?? []) {
      if (!turns.some((turn) => turn.text === text)) problems.push(`lost the turn ${JSON.stringify(text)}`);
    }

    let wentTo: string | undefined;
    if (item.then !== undefined) {
      const command = new DeviceActivityContext().commandFor(item.then, "ios");
      const plan = command ? planNavigation(command, (label) => savedPlace(MEMORY_USER, label)) : undefined;
      const query =
        plan?.kind === "send" && plan.command.action === "navigation.start" ? plan.command.args.query : undefined;
      wentTo = !plan ? "nothing" : plan.kind === "ask" ? "ask" : query !== undefined ? `to ${query}` : "nothing";
      const want = item.expect.navigate;
      const wanted = want === undefined || want === null ? "nothing" : want === "ask" ? "ask" : `to ${want.to}`;
      if (wentTo !== wanted) problems.push(`then went ${wentTo}`);
      // Never a search for the word itself, whatever the case expected.
      if (query !== undefined && LITERAL_PLACE.test(query.trim()))
        problems.push(`searched for ${JSON.stringify(query)}`);
    }

    const navigateWanted =
      item.expect.navigate === undefined
        ? ""
        : `; then ${item.expect.navigate === null ? "nothing" : item.expect.navigate === "ask" ? "ask" : `to ${item.expect.navigate.to}`}`;
    return {
      group: memoryGroup(item),
      pass: problems.length === 0,
      expected: describeProfile(item.expect.profile) + navigateWanted,
      got: problems.length === 0 ? describeProfile(profile) : problems.join("; ")
    };
  });
};

/** One scorer per file name in evals/. */
const SCORERS: Record<string, Scorer> = {
  "device-actions": scoreDeviceAction,
  "user-memory": scoreUserMemory
};

/** What a failing case said, to print: its words, or a conversation's turns and what was asked after. */
function wordsOf(raw: { words?: string; turns?: unknown; then?: string }): string | undefined {
  if (typeof raw.words === "string") return raw.words;
  if (!Array.isArray(raw.turns)) return undefined;
  const said = raw.turns.map((turn) =>
    typeof turn === "object" && turn !== null ? `Max: ${String((turn as { agent?: unknown }).agent)}` : String(turn)
  );
  return [...said, ...(raw.then === undefined ? [] : [`then: ${raw.then}`])].join(" / ");
}

export function runEvals(dir: string = EVALS_DIR, scorers: Record<string, Scorer> = SCORERS): EvalReport {
  const families: FamilyResult[] = [];
  const failures: EvalFailure[] = [];
  for (const file of readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .sort()) {
    const family = file.replace(/\.jsonl$/, "");
    const scorer = scorers[family];
    const result: FamilyResult = { family, total: 0, passed: 0, groups: new Map() };
    families.push(result);
    const lines = readFileSync(path.join(dir, file), "utf8").split("\n");
    lines.forEach((text, index) => {
      if (!text.trim()) return;
      const line = index + 1;
      let raw: { words?: string; turns?: unknown; then?: string; note?: string } = {};
      let verdict: EvalVerdict;
      try {
        raw = JSON.parse(text) as typeof raw;
        if (!scorer) throw new Error(`no scorer for evals/${file}: add one to SCORERS in scripts/eval-core.ts`);
        verdict = scorer(raw);
      } catch (error) {
        verdict = { group: "malformed", pass: false, expected: "a valid case", got: (error as Error).message };
      }
      result.total += 1;
      const group = result.groups.get(verdict.group) ?? [0, 0];
      group[1] += 1;
      if (verdict.pass) {
        result.passed += 1;
        group[0] += 1;
      } else {
        failures.push({ ...verdict, family, line, words: wordsOf(raw) ?? text, note: raw.note });
      }
      result.groups.set(verdict.group, group);
    });
  }
  return { families, failures };
}
