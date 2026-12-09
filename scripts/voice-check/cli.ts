import fs from "node:fs";
import { parseArgs as parseNodeArgs } from "node:util";
import { runAsScript } from "../run-as-script";
import { decodeAudio, evaluate, runVoiceCheck, type VoiceCheckResult } from "./voice-check";

/**
 * `voice:check`: speaks a recorded question to a running relay and checks that
 * it heard the question, answered, and answered out loud. A smoke test for a
 * live voice backend, run nightly against each one (.github/workflows/live-backends.yml).
 *
 *   tsx scripts/voice-check/cli.ts --relay ws://localhost:8787 \
 *     --audio public/audio/stage/talk-en-1.mp3 --expect fuel
 */

const USAGE = `Usage: npm run voice:check -- --relay URL --audio FILE [options]

  --relay URL          The relay, without /agent. Default $RELAY_URL.
  --token T            A relay token or session token. Default $RELAY_AUTH_TOKEN.
  --audio FILE         The question to speak: any file FFmpeg reads.
  --expect WORD        A word the transcript of the question must contain. Repeat for
                       alternatives: any one of them is enough.
  --language TAG       Sent as session.start.language, such as en or zh-CN.
  --min-audio-s N      The least answer audio, in seconds, that counts as spoken. Default 0.3.
  --max-first-audio-ms N
                       Fails when the first sound of the answer comes later than this.
  --timeout-ms N       Gives up when no answer is complete this long after the question. Default 45000.
  --label TEXT         A name for this run in the report and the summary. Default the backend's.
  --report FILE        Writes the result as JSON.
  --summary FILE       Appends a Markdown table row, for $GITHUB_STEP_SUMMARY.
  --verbose            Prints the relay's events.`;

type Parsed = {
  relay: string;
  token?: string;
  audio: string;
  expect: string[];
  language?: string;
  minAudioSeconds?: number;
  maxFirstAudioMs?: number;
  timeoutMs?: number;
  label?: string;
  report?: string;
  summary?: string;
  verbose: boolean;
};

function positive(name: string, value: string | undefined): number | undefined | { error: string } {
  if (value === undefined) return undefined;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : { error: `${name} needs a positive number, not "${value}"` };
}

export function parseArgs(
  argv: string[],
  env: Record<string, string | undefined>
): { options: Parsed } | { help: true } | { error: string } {
  let values;
  try {
    ({ values } = parseNodeArgs({
      args: argv,
      options: {
        relay: { type: "string" },
        token: { type: "string" },
        audio: { type: "string" },
        expect: { type: "string", multiple: true },
        language: { type: "string" },
        "min-audio-s": { type: "string" },
        "max-first-audio-ms": { type: "string" },
        "timeout-ms": { type: "string" },
        label: { type: "string" },
        report: { type: "string" },
        summary: { type: "string" },
        verbose: { type: "boolean" },
        help: { type: "boolean", short: "h" }
      }
    }));
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  if (values.help) return { help: true };
  const relay = values.relay ?? env.RELAY_URL;
  if (!relay) return { error: "--relay is required (or set RELAY_URL)" };
  if (!/^(wss?|https?):\/\//.test(relay))
    return { error: `--relay must start with ws://, wss://, http:// or https://` };
  if (!values.audio) return { error: "--audio is required" };
  const numbers = {
    minAudioSeconds: positive("--min-audio-s", values["min-audio-s"]),
    maxFirstAudioMs: positive("--max-first-audio-ms", values["max-first-audio-ms"]),
    timeoutMs: positive("--timeout-ms", values["timeout-ms"])
  };
  for (const value of Object.values(numbers)) if (typeof value === "object") return value;
  const token = values.token ?? env.RELAY_AUTH_TOKEN;
  const options: Parsed = { relay, audio: values.audio, expect: values.expect ?? [], verbose: values.verbose ?? false };
  if (token) options.token = token;
  if (values.language) options.language = values.language;
  if (values.label) options.label = values.label;
  if (values.report) options.report = values.report;
  if (values.summary) options.summary = values.summary;
  for (const [key, value] of Object.entries(numbers))
    if (typeof value === "number") Object.assign(options, { [key]: value });
  return { options };
}

const ms = (value: number | undefined) => (value === undefined ? "–" : `${value} ms`);

/** One Markdown table row for a run. */
export function summaryRow(label: string, result: VoiceCheckResult, problems: string[]): string {
  const cell = (text: string) => text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim() || "–";
  return `| ${cell(label)} | ${problems.length ? "❌" : "✅"} | ${cell(result.heard)} | ${cell(result.replied).slice(0, 120)} | ${result.audioSeconds.toFixed(1)} s | ${ms(result.firstAudioMs)} | ${ms(result.relayLatencyMs)} | ${cell(problems.join("; "))} |`;
}

const SUMMARY_HEADER =
  "| Backend | Result | Heard | Answered | Answer audio | First sound after question | Relay latency | Problems |\n| --- | --- | --- | --- | --- | --- | --- | --- |";

/** Appends a row to a Markdown summary, with the table's header the first time, however many runs share the file. */
export function appendSummary(file: string, row: string): void {
  const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const header = existing.includes(SUMMARY_HEADER)
    ? ""
    : `${existing && !existing.endsWith("\n") ? "\n" : ""}${existing ? "\n" : ""}${SUMMARY_HEADER}\n`;
  fs.appendFileSync(file, `${header}${row}\n`);
}

export async function main(argv: string[], env: Record<string, string | undefined>): Promise<number> {
  const parsed = parseArgs(argv, env);
  if ("error" in parsed) {
    console.error(`${parsed.error}\n\n${USAGE}`);
    return 2;
  }
  if ("help" in parsed) {
    console.log(USAGE);
    return 0;
  }
  const { options } = parsed;
  // The token is never printed. A very short one (a local test value) would mangle every word it is part of.
  const secret = options.token && options.token.length >= 8 ? options.token : undefined;
  const scrub = (text: string) => (secret ? text.split(secret).join("***") : text);

  let speech: Buffer;
  try {
    speech = await decodeAudio(options.audio);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const result = await runVoiceCheck({
    relayUrl: options.relay,
    speech,
    ...(options.token ? { token: options.token } : {}),
    ...(options.language ? { language: options.language } : {}),
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.verbose ? { log: (line: string) => console.log(scrub(`  · ${line}`)) } : {})
  });
  const problems = evaluate(result, {
    heard: options.expect,
    ...(options.minAudioSeconds !== undefined ? { minAudioSeconds: options.minAudioSeconds } : {}),
    ...(options.maxFirstAudioMs !== undefined ? { maxFirstAudioMs: options.maxFirstAudioMs } : {})
  }).map(scrub);
  const label = options.label ?? (result.provider || "relay");

  console.log(`${problems.length ? "✗" : "✓"} ${label}`);
  console.log(`  heard:    ${scrub(result.heard) || "(nothing)"}`);
  console.log(`  answered: ${scrub(result.replied) || "(nothing)"}`);
  console.log(
    `  audio:    ${result.audioSeconds.toFixed(2)} s, first sound ${ms(result.firstAudioMs)} after the question`
  );
  if (result.relayLatencyMs !== undefined) console.log(`  relay latency: ${result.relayLatencyMs} ms`);
  for (const problem of problems) console.log(`  - ${problem}`);

  if (options.report) {
    fs.writeFileSync(
      options.report,
      scrub(JSON.stringify({ label, passed: problems.length === 0, problems, ...result }, null, 2)) + "\n"
    );
  }
  if (options.summary) appendSummary(options.summary, scrub(summaryRow(label, result, problems)));
  return problems.length ? 1 : 0;
}

if (runAsScript(import.meta.url)) {
  main(process.argv.slice(2), process.env).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(2);
    }
  );
}
