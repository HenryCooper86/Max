// The work of create-max-agent, without the prompts: fetch the kit, apply a template, write .env, install.
// No dependencies, so `npm create max-agent` starts at once.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
/* global AbortSignal */

export const TEMPLATES = ["receptionist", "store-support", "smart-home"];

/** The voice backends offered at creation; any other can be set in .env later (docs/backends.md). */
export const BACKENDS = {
  demo: {
    provider: "mock",
    key: undefined,
    label: "Demo: no key, nothing leaves your machine (no speech recognition)"
  },
  openai: { provider: "openai", key: "OPENAI_API_KEY", label: "OpenAI Realtime" },
  gemini: { provider: "gemini", key: "GEMINI_API_KEY", label: "Google Gemini Live" },
  grok: { provider: "grok", key: "XAI_API_KEY", label: "xAI Grok Voice" }
};

const DEFAULT_REPO = "HenryCooper86/Max";

/** Replaces or appends `KEY=value` lines, keeping every other line. */
function mergeEnv(existing, updates) {
  const pending = new Map(Object.entries(updates));
  const lines = existing.split("\n").map((line) => {
    const match = /^\s*([A-Z0-9_]+)\s*=/.exec(line);
    if (!match || !pending.has(match[1])) return line;
    const value = pending.get(match[1]);
    pending.delete(match[1]);
    return `${match[1]}=${value}`;
  });
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  for (const [key, value] of pending) lines.push(`${key}=${value}`);
  return `${lines.join("\n")}\n`;
}

/** A value safe on one .env line: no line breaks, which would let it set other variables. */
function envValue(value) {
  if (/[\r\n]/.test(value)) throw new Error("A key cannot contain a line break.");
  return value.trim();
}

/** Checks a directory name for a new project: it must not exist, or be empty. Returns a problem or undefined. */
export function targetProblem(dir) {
  if (!fs.existsSync(dir)) return undefined;
  if (!fs.statSync(dir).isDirectory()) return `${dir} exists and is not a folder.`;
  if (fs.readdirSync(dir).length) return `${dir} is not empty. Choose a new folder name.`;
  return undefined;
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: options.quiet ? ["ignore", "ignore", "pipe"] : "inherit",
      cwd: options.cwd,
      shell: process.platform === "win32" && command === "npm"
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) =>
      reject(error.code === "ENOENT" ? new Error(`${command} is needed and was not found.`) : error)
    );
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`${command} ${args.join(" ")} failed (exit ${code}). ${stderr.trim()}`))
    );
  });
}

const SKIP = new Set(["node_modules", ".git", "dist", ".env"]);

function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) copyTree(source, target);
    else if (entry.isFile()) fs.copyFileSync(source, target);
  }
}

/**
 * Puts the kit into `dir`: from `source` (a checkout folder or a .tar.gz) when given, else from GitHub at `ref`.
 */
export async function fetchKit(dir, { source, ref = "main", repo = DEFAULT_REPO, log = () => {} } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  if (source && fs.statSync(source).isDirectory()) {
    log(`Copying the kit from ${source}`);
    copyTree(source, dir);
    return;
  }
  let archive = source;
  let temporary;
  if (!archive) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[\w./-]+$/.test(ref)) throw new Error("Bad --repo or --ref.");
    const url = `https://codeload.github.com/${repo}/tar.gz/${ref}`;
    log(`Downloading the kit (${repo}@${ref})`);
    const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`Downloading ${url} failed: HTTP ${response.status}.`);
    temporary = fs.mkdtempSync(path.join(os.tmpdir(), "create-max-agent-"));
    archive = path.join(temporary, "kit.tar.gz");
    fs.writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
  }
  try {
    await run("tar", ["-xzf", archive, "--strip-components=1", "-C", dir], { quiet: true });
  } finally {
    if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
  }
  if (!fs.existsSync(path.join(dir, "server")) || !fs.existsSync(path.join(dir, "templates")))
    throw new Error("The download does not look like the Max kit (no server/ or templates/ folder).");
}

/**
 * Makes the kit in `dir` the given template's agent: its assistant.config.json, agent-tools.ts and agent-tests at the
 * root, and the backend in .env with fresh secrets. An existing .env keeps the lines this does not set.
 * `ownProject`: the folder is the user's new project, so its assistant.config.json is tracked by git.
 * `force`: replace an assistant.config.json or agent-tools.ts already there.
 */
export function applyTemplate(dir, { template, backend = "demo", key, ownProject = false, force = false }) {
  if (!TEMPLATES.includes(template))
    throw new Error(`Unknown template "${template}". Choose one of: ${TEMPLATES.join(", ")}.`);
  const choice = BACKENDS[backend];
  if (!choice) throw new Error(`Unknown backend "${backend}". Choose one of: ${Object.keys(BACKENDS).join(", ")}.`);
  const from = path.join(dir, "templates", template);
  if (!fs.existsSync(from)) throw new Error(`This copy of the kit has no templates/${template} folder.`);

  const replaced = ["assistant.config.json", "agent-tools.ts"].filter((name) => fs.existsSync(path.join(dir, name)));
  if (replaced.length && !force)
    throw new Error(
      `${replaced.join(" and ")} already exist${replaced.length === 1 ? "s" : ""} here. Add --force to replace them.`
    );

  const written = [];
  const write = (name, content, mode) => {
    fs.writeFileSync(path.join(dir, name), content, mode ? { mode } : undefined);
    written.push(name);
  };
  write("assistant.config.json", fs.readFileSync(path.join(from, "assistant.config.json"), "utf8"));
  // In templates/<id>/ the tools import the relay's helpers from two folders up; at the root, from beside them.
  write(
    "agent-tools.ts",
    fs
      .readFileSync(path.join(from, "agent-tools.ts"), "utf8")
      .replace('from "../../server/tools/index"', 'from "./server/tools/index"')
  );
  fs.mkdirSync(path.join(dir, "agent-tests"), { recursive: true });
  for (const file of fs.readdirSync(path.join(from, "agent-tests"))) {
    if (!file.endsWith(".json")) continue;
    fs.copyFileSync(path.join(from, "agent-tests", file), path.join(dir, "agent-tests", file));
    written.push(`agent-tests/${file}`);
  }

  const envPath = path.join(dir, ".env");
  const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
  const has = (name) => new RegExp(`^\\s*${name}\\s*=\\s*\\S`, "m").test(existing);
  const updates = { MAX_TEMPLATE: template, VOICE_PROVIDER: choice.provider };
  if (choice.key && key) updates[choice.key] = envValue(key);
  // Secrets the relay and the page share. Kept when .env already has them, so running this again breaks nothing.
  if (!has("RELAY_AUTH_TOKEN")) updates.RELAY_AUTH_TOKEN = randomBytes(24).toString("hex");
  if (!has("TOOL_WEBHOOK_SECRET")) updates.TOOL_WEBHOOK_SECRET = randomBytes(24).toString("hex");
  const header = existing ? "" : "# Made by create-max-agent. Every setting: .env.example and docs/configuration.md.\n";
  write(".env", header + mergeEnv(existing, updates), 0o600);
  fs.chmodSync(envPath, 0o600);

  if (ownProject) {
    // The kit's .gitignore ignores a root assistant.config.json (a deployment's own); in a project it is the agent.
    const gitignore = path.join(dir, ".gitignore");
    const text = fs.existsSync(gitignore) ? fs.readFileSync(gitignore, "utf8") : "";
    if (!text.includes("!/assistant.config.json"))
      fs.writeFileSync(gitignore, `${text.replace(/\n*$/, "\n")}\n# This project's agent.\n!/assistant.config.json\n`);
  }
  return { written, missingKey: Boolean(choice.key && !key && !has(choice.key)), keyName: choice.key };
}

/** Installs the dependencies and builds the browser SDK the page loads. */
export async function install(dir) {
  await run("npm", ["ci", "--no-audit", "--no-fund"], { cwd: dir });
  await run("npm", ["run", "build:sdk"], { cwd: dir, quiet: true });
}

export function startTry(dir) {
  return run("npm", ["run", "try"], { cwd: dir });
}
