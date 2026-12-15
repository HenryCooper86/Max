// The measuring part of the harness: reads every evals/<family>.jsonl, runs each case through that family's
// scorer, and says which cases pass. A new family is a new file in evals/ plus one entry in SCORERS below.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DeviceActivityContext, type DeviceCommand } from "../server/device-actions";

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

/** One scorer per file name in evals/. */
const SCORERS: Record<string, Scorer> = {
  "device-actions": scoreDeviceAction
};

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
      let raw: { words?: string; note?: string } = {};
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
        failures.push({ ...verdict, family, line, words: String(raw.words ?? text), note: raw.note });
      }
      result.groups.set(verdict.group, group);
    });
  }
  return { families, failures };
}
