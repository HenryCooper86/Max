/**
 * Publishes over-the-air updates to the relay, from the maintainer's Mac.
 *
 *   npm run publish:updates -- [--android] [--rdk] [--ios] [--notes-en "…"] [--notes-zh "…"] [--dry-run]
 *
 * --android  triggers the "Android update" workflow on main (the only place the real release key exists), downloads
 *            its APK, checks the signer and versionCode, and publishes it.
 * --rdk      archives HEAD for the helmet board and signs the manifest with ~/.max-release/rdk-update-ed25519.pem.
 * --ios      announces the TestFlight build of HEAD (needs IOS_TESTFLIGHT_URL); run it after the upload finished.
 * --dry-run  builds and checks everything it can locally, prints what it would do, and uploads nothing.
 *
 * Settings come from deploy.local.env next to deploy-lightsail.command, as for the deploy (LIGHTSAIL_KEY,
 * LIGHTSAIL_HOST, LIGHTSAIL_HEALTH_URL). Their values are never printed. Files go to ~/.max-relay/updates/<platform>/
 * on the server under a temporary name, are renamed into place, and the manifest is renamed last, so a client never
 * sees a manifest that names a missing file. The newest three content files per platform are kept.
 */
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runAsScript } from "./run-as-script";

export const PINNED_SIGNER_SHA256 = "a2ff2f7723d79d54ad7566f65cc6f9026201f49427d42e4f1e8d78d7e6114508";
export const ANDROID_PACKAGE = "io.github.henrycooper86.max";
export const ANDROID_WORKFLOW = "app-update-android.yml";
export const ANDROID_ARTIFACT = "android-update";
export const KEEP_FILES = 3;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export type Platform = "android" | "ios" | "rdk";

export class PublishError extends Error {}

export interface Options {
  platforms: Platform[];
  notesEn?: string;
  notesZh?: string;
  dryRun: boolean;
}

export function parseArgs(argv: string[]): Options {
  const platforms: Platform[] = [];
  const options: Options = { platforms, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--android" || arg === "--rdk" || arg === "--ios") platforms.push(arg.slice(2) as Platform);
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--notes-en" || arg === "--notes-zh") {
      const value = argv[i + 1];
      if (value === undefined) throw new PublishError(`${arg} needs a text.`);
      if (arg === "--notes-en") options.notesEn = value;
      else options.notesZh = value;
      i += 1;
    } else throw new PublishError(`Unknown option ${arg}.`);
  }
  if (platforms.length === 0) throw new PublishError("Choose at least one of --android, --rdk, --ios.");
  return options;
}

/** `KEY=value` lines as the shell would read them for the simple cases deploy.local.env uses. Values stay in memory. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(raw);
    if (!match) continue;
    let value = match[2]!.trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.lastIndexOf(quote) > 0)
      value = value.slice(1, value.lastIndexOf(quote));
    else value = value.replace(/\s+#.*$/, "");
    out[match[1]!] = value;
  }
  return out;
}

// --- signing -----------------------------------------------------------------------------------------------------

/** Base64, one line, of the raw 64-byte Ed25519 signature over exactly these bytes. */
export function signManifest(manifest: Buffer, privateKeyPem: string): string {
  return crypto.sign(null, manifest, crypto.createPrivateKey(privateKeyPem)).toString("base64");
}

export function verifyManifest(manifest: Buffer, signatureBase64: string, publicKeyPem: string): boolean {
  try {
    const signature = Buffer.from(signatureBase64.trim(), "base64");
    return signature.length === 64 && crypto.verify(null, manifest, crypto.createPublicKey(publicKeyPem), signature);
  } catch {
    return false;
  }
}

/** True when the private key's public half is the committed public key. */
export function keysMatch(privateKeyPem: string, publicKeyPem: string): boolean {
  const derived = crypto
    .createPublicKey(crypto.createPrivateKey(privateKeyPem))
    .export({ type: "spki", format: "der" });
  const committed = crypto.createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
  return derived.equals(committed);
}

// --- manifests ---------------------------------------------------------------------------------------------------

export interface Notes {
  en?: string;
  zh?: string;
}

function notesField(notes: Notes): { notes?: Notes } {
  const present: Notes = {};
  if (notes.en) present.en = notes.en;
  if (notes.zh) present.zh = notes.zh;
  return Object.keys(present).length > 0 ? { notes: present } : {};
}

export function utcNow(date = new Date()): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function androidManifest(input: {
  versionName: string;
  versionCode: number;
  commit: string;
  file: string;
  sha256: string;
  size: number;
  signerSha256: string;
  publishedAt: string;
  notes: Notes;
}) {
  return {
    schema: 1,
    platform: "android",
    versionName: input.versionName,
    versionCode: input.versionCode,
    commit: input.commit.slice(0, 12),
    file: input.file,
    sha256: input.sha256,
    size: input.size,
    signerSha256: input.signerSha256,
    publishedAt: input.publishedAt,
    ...notesField(input.notes)
  };
}

export function rdkManifest(input: {
  sha: string;
  sequence: number;
  file: string;
  sha256: string;
  size: number;
  publishedAt: string;
}) {
  return {
    schema: 1,
    platform: "rdk",
    sha: input.sha,
    sequence: input.sequence,
    file: input.file,
    sha256: input.sha256,
    size: input.size,
    publishedAt: input.publishedAt
  };
}

export function iosManifest(input: {
  version: string;
  build: number;
  commit: string;
  url: string;
  publishedAt: string;
  notes: Notes;
}) {
  return {
    schema: 1,
    platform: "ios",
    version: input.version,
    build: input.build,
    commit: input.commit.slice(0, 12),
    url: input.url,
    publishedAt: input.publishedAt,
    ...notesField(input.notes)
  };
}

/** The exact bytes that are uploaded and signed. */
export function manifestBytes(manifest: object): Buffer {
  return Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

export function checkTestFlightUrl(url: string | undefined): string {
  if (!url?.startsWith("https://testflight.apple.com/")) {
    throw new PublishError("IOS_TESTFLIGHT_URL must be set and start with https://testflight.apple.com/.");
  }
  return url;
}

// --- reading what the Android tools print ---------------------------------------------------------------------------

export function parseSignerSha256(apksignerOutput: string): string[] {
  return [...apksignerOutput.matchAll(/certificate SHA-256 digest:\s*([0-9a-fA-F]{64})/g)].map((m) =>
    m[1]!.toLowerCase()
  );
}

/** Throws unless the APK is signed by exactly the pinned key. */
export function checkSigner(apksignerOutput: string, pinned = PINNED_SIGNER_SHA256): string {
  const signers = parseSignerSha256(apksignerOutput);
  if (signers.length === 0 || signers.some((s) => s !== pinned)) {
    throw new PublishError(
      `The APK is not signed by the pinned release key (found ${signers.join(", ") || "no signer"}); expected ${pinned}.`
    );
  }
  return pinned;
}

export function checkBadging(badging: string, expectedCode: number, expectedName?: string): void {
  const line = badging.split(/\r?\n/).find((l) => l.startsWith("package:")) ?? "";
  const field = (key: string) => new RegExp(`${key}='([^']*)'`).exec(line)?.[1];
  if (field("name") !== ANDROID_PACKAGE) {
    throw new PublishError(`The APK's package is ${field("name") ?? "unknown"}, not ${ANDROID_PACKAGE}.`);
  }
  if (field("versionCode") !== String(expectedCode)) {
    throw new PublishError(`The APK's versionCode is ${field("versionCode") ?? "unknown"}, not ${expectedCode}.`);
  }
  if (expectedName !== undefined && field("versionName") !== expectedName) {
    throw new PublishError(`The APK's versionName is ${field("versionName") ?? "unknown"}, not ${expectedName}.`);
  }
}

// --- retention and the remote commands ------------------------------------------------------------------------------

export interface RemoteEntry {
  name: string;
  mtimeMs: number;
}

const isManifestFile = (name: string) => name === "manifest.json" || name === "manifest.json.sig";

/** Content files to delete: everything but the newest `keep`, the manifest files and what was just published. */
export function filesToDelete(entries: RemoteEntry[], keep = KEEP_FILES, protect: string[] = []): string[] {
  const content = entries
    .filter((e) => !isManifestFile(e.name) && !e.name.startsWith(".") && FILE_NAME.test(e.name))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? 1 : -1));
  return content
    .slice(keep)
    .map((e) => e.name)
    .filter((name) => !protect.includes(name));
}

export const REMOTE_UPDATES_DIR = ".max-relay/updates";

/** Content files are served as immutable, so a name that is already published may only be "published" again with the same bytes. */
export function decideUpload(name: string, remoteSha256: string | undefined, localSha256: string): "upload" | "skip" {
  const existing = remoteSha256?.trim().toLowerCase();
  if (!existing) return "upload";
  if (existing === localSha256.toLowerCase()) return "skip";
  throw new PublishError(`${name} is already published with different bytes; publish a new commit.`);
}

export function shaCommand(platform: Platform, name: string): string {
  return `f="$HOME/${REMOTE_UPDATES_DIR}/${platform}/${checkName(name)}"; if [ -f "$f" ]; then sha256sum -- "$f" | cut -d' ' -f1; fi`;
}

export function tempName(name: string): string {
  return `.upload-${name}`;
}

function checkName(name: string): string {
  if (!FILE_NAME.test(name) || name.includes("..")) throw new PublishError(`Unsafe file name: ${name}`);
  return name;
}

/**
 * The one remote command that moves uploaded files into place: content files first, then the signature, then the
 * manifest, each rename atomic. Run it after every file is on the server under its temporary name.
 */
export function renameCommand(platform: Platform, contentFiles: string[], hasSignature: boolean): string {
  const steps = contentFiles.map(checkName).map((name) => `mv -f -- '${tempName(name)}' '${name}'`);
  if (hasSignature) steps.push(`mv -f -- '${tempName("manifest.json.sig")}' 'manifest.json.sig'`);
  steps.push(`mv -f -- '${tempName("manifest.json")}' 'manifest.json'`);
  return `set -e; cd -- "$HOME/${REMOTE_UPDATES_DIR}/${platform}"; ${steps.join("; ")}`;
}

export function prepareCommand(platform: Platform): string {
  return `set -e; mkdir -p -- "$HOME/${REMOTE_UPDATES_DIR}/${platform}"`;
}

export function listCommand(platform: Platform): string {
  return `find "$HOME/${REMOTE_UPDATES_DIR}/${platform}" -maxdepth 1 -type f -printf '%T@ %f\\n'`;
}

export function parseListing(output: string): RemoteEntry[] {
  return output
    .split("\n")
    .map((line) => /^(\d+(?:\.\d+)?) (.+)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ mtimeMs: Number(m[1]) * 1000, name: m[2]! }));
}

export function deleteCommand(platform: Platform, names: string[]): string {
  return `set -e; cd -- "$HOME/${REMOTE_UPDATES_DIR}/${platform}"; rm -f -- ${names.map((n) => `'${checkName(n)}'`).join(" ")}`;
}

/** Order of an upload as (kind, name) pairs, for the dry run and for the tests. */
export function uploadSteps(platform: Platform, contentFiles: string[], hasSignature: boolean): string[] {
  return [
    `prepare ${platform}`,
    ...contentFiles.map((n) => `copy ${tempName(n)}`),
    ...(hasSignature ? [`copy ${tempName("manifest.json.sig")}`] : []),
    `copy ${tempName("manifest.json")}`,
    `rename ${[...contentFiles, ...(hasSignature ? ["manifest.json.sig"] : []), "manifest.json"].join(" ")}`
  ];
}

// --- running things --------------------------------------------------------------------------------------------------

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

interface Secrets {
  values: string[];
}
const secrets: Secrets = { values: [] };

function redact(text: string): string {
  let out = text;
  for (const value of secrets.values) if (value.length > 2) out = out.split(value).join("<hidden>");
  return out;
}

function run(command: string, args: string[], options: { input?: Buffer; cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env ?? process.env,
    input: options.input,
    maxBuffer: 512 * 1024 * 1024
  });
  if (result.error) throw new PublishError(`${command} could not run: ${redact(result.error.message)}`);
  if (result.status !== 0) {
    throw new PublishError(
      `${command} ${redact(args.slice(0, 2).join(" "))} failed (${result.status}): ${redact(result.stderr.toString().trim().slice(-400))}`
    );
  }
  return result.stdout;
}

const git = (...args: string[]) => run("git", args).toString().trim();

function preflight(dryRun: boolean): { sha: string; build: number } {
  const problems: string[] = [];
  if (git("branch", "--show-current") !== "main") problems.push("not on main");
  if (git("status", "--porcelain", "--untracked-files=no")) problems.push("tracked files have uncommitted changes");
  const sha = git("rev-parse", "HEAD");
  try {
    run("git", ["fetch", "--quiet", "origin", "main"]);
    if (git("rev-parse", "origin/main") !== sha) problems.push("HEAD is not origin/main");
  } catch (error) {
    problems.push(`origin could not be fetched (${(error as Error).message})`);
  }
  if (problems.length > 0) {
    const message = `Refusing to publish: ${problems.join("; ")}.`;
    if (!dryRun) throw new PublishError(message);
    console.warn(`(dry run) ${message}`);
  }
  return { sha, build: Number(git("rev-list", "--count", sha)) };
}

interface Settings {
  key: string;
  host: string;
  healthUrl: string;
  testflightUrl?: string;
}

function loadSettings(): Partial<Settings> {
  const file = path.join(REPO_ROOT, "deploy.local.env");
  const fromFile = fs.existsSync(file) ? parseEnvFile(fs.readFileSync(file, "utf8")) : {};
  // As the deploy script: the file wins over what is exported.
  const get = (name: string) => fromFile[name] ?? process.env[name];
  const key = get("LIGHTSAIL_KEY")?.replace(/^~(?=\/)/, os.homedir());
  const host = get("LIGHTSAIL_HOST");
  const healthUrl = get("LIGHTSAIL_HEALTH_URL");
  secrets.values = [key, host, healthUrl, get("LIGHTSAIL_KEY")].filter((v): v is string => Boolean(v));
  return { key, host, healthUrl, testflightUrl: get("IOS_TESTFLIGHT_URL") };
}

function requireServer(settings: Partial<Settings>): Settings {
  const missing = (["key", "host", "healthUrl"] as const).filter((k) => !settings[k]).map((k) => k);
  const names: Record<string, string> = {
    key: "LIGHTSAIL_KEY",
    host: "LIGHTSAIL_HOST",
    healthUrl: "LIGHTSAIL_HEALTH_URL"
  };
  if (missing.length > 0) {
    throw new PublishError(`Missing deploy settings: ${missing.map((k) => names[k]).join(", ")} (deploy.local.env).`);
  }
  if (!fs.existsSync(settings.key!)) throw new PublishError("The SSH key in LIGHTSAIL_KEY was not found.");
  return settings as Settings;
}

const sshOptions = (s: Settings) => ["-i", s.key, "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new"];
const ssh = (s: Settings, remoteCommand: string) => run("ssh", [...sshOptions(s), s.host, remoteCommand]).toString();

function sha256File(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

interface Staged {
  platform: Platform;
  /** Content files (path on this Mac, name on the server). */
  files: { local: string; name: string }[];
  manifest: Buffer;
  signature?: string;
}

function upload(settings: Settings, staged: Staged, workDir: string): void {
  const { platform } = staged;
  ssh(settings, prepareCommand(platform));
  const copy = (local: string, name: string) =>
    run("scp", [
      ...sshOptions(settings),
      "-q",
      local,
      `${settings.host}:${REMOTE_UPDATES_DIR}/${platform}/${tempName(name)}`
    ]);
  const fresh: string[] = [];
  for (const file of staged.files) {
    const remote = ssh(settings, shaCommand(platform, file.name)).trim() || undefined;
    if (decideUpload(file.name, remote, sha256File(file.local)) === "skip") {
      console.log(`   ${file.name} is already on the server with the same bytes; keeping it`);
      continue;
    }
    copy(file.local, file.name);
    fresh.push(file.name);
  }
  if (staged.signature !== undefined) {
    const sigFile = path.join(workDir, `${platform}-manifest.json.sig`);
    fs.writeFileSync(sigFile, `${staged.signature}\n`);
    copy(sigFile, "manifest.json.sig");
  }
  const manifestFile = path.join(workDir, `${platform}-manifest.json`);
  fs.writeFileSync(manifestFile, staged.manifest);
  copy(manifestFile, "manifest.json");
  ssh(
    settings,
    // Only the files copied this time have a temporary name to move; a skipped one is already in place.
    renameCommand(platform, fresh, staged.signature !== undefined)
  );
  const names = staged.files.map((f) => f.name);
  const stale = filesToDelete(parseListing(ssh(settings, listCommand(platform))), KEEP_FILES, names);
  if (stale.length > 0) {
    ssh(settings, deleteCommand(platform, stale));
    console.log(`   removed ${stale.length} older file(s) from ${platform}`);
  }
}

async function checkPublished(settings: Settings, staged: Staged, publicKey?: string): Promise<void> {
  const origin = new URL(settings.healthUrl).origin;
  const fetchBytes = async (name: string) => {
    const response = await fetch(`${origin}/updates/${staged.platform}/${name}`, { cache: "no-store" });
    if (!response.ok) throw new PublishError(`${name} for ${staged.platform} is not served (${response.status}).`);
    return Buffer.from(await response.arrayBuffer());
  };
  const served = await fetchBytes("manifest.json");
  if (!served.equals(staged.manifest))
    throw new PublishError(`The served ${staged.platform} manifest differs from the one published.`);
  if (staged.signature !== undefined && publicKey) {
    const sig = (await fetchBytes("manifest.json.sig")).toString("utf8");
    if (!verifyManifest(served, sig, publicKey))
      throw new PublishError("The served manifest's signature does not verify.");
  }
  console.log(`   verified ${staged.platform}: ${origin}/updates/${staged.platform}/manifest.json matches`);
}

function androidSdkTool(tool: string): string {
  const sdk = process.env.ANDROID_HOME || path.join(os.homedir(), "Library", "Android", "sdk");
  const versions = fs.existsSync(path.join(sdk, "build-tools")) ? fs.readdirSync(path.join(sdk, "build-tools")) : [];
  versions.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  for (const version of versions.reverse()) {
    const candidate = path.join(sdk, "build-tools", version, tool);
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new PublishError(`${tool} was not found in the Android build-tools under ${sdk}.`);
}

function javaEnv(): NodeJS.ProcessEnv {
  if (process.env.JAVA_HOME) return process.env;
  const studio = "/Applications/Android Studio.app/Contents/jbr/Contents/Home";
  return fs.existsSync(studio) ? { ...process.env, JAVA_HOME: studio } : process.env;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function buildAndroid(
  options: Options,
  sha: string,
  build: number,
  versionName: string,
  workDir: string
): Promise<Staged> {
  const dispatchedAt = Date.now() - 30_000;
  console.log(`==> Android: triggering ${ANDROID_WORKFLOW} on main for ${sha.slice(0, 12)}`);
  run("gh", ["workflow", "run", ANDROID_WORKFLOW, "--ref", "main"]);
  let runId: number | undefined;
  for (let attempt = 0; attempt < 24 && runId === undefined; attempt += 1) {
    await sleep(5000);
    const runs = JSON.parse(
      run("gh", [
        "run",
        "list",
        "--workflow",
        ANDROID_WORKFLOW,
        "--branch",
        "main",
        "--event",
        "workflow_dispatch",
        "--limit",
        "10",
        "--json",
        "databaseId,headSha,createdAt"
      ]).toString()
    ) as { databaseId: number; headSha: string; createdAt: string }[];
    runId = runs.find((r) => r.headSha === sha && Date.parse(r.createdAt) >= dispatchedAt)?.databaseId;
  }
  if (runId === undefined) throw new PublishError(`No ${ANDROID_WORKFLOW} run for ${sha} appeared within two minutes.`);
  console.log(`   waiting for run ${runId}`);
  run("gh", ["run", "watch", String(runId), "--exit-status", "--interval", "15"]);
  const downloads = path.join(workDir, "android-download");
  run("gh", ["run", "download", String(runId), "-n", ANDROID_ARTIFACT, "-D", downloads]);
  const name = `max-android-${build}.apk`;
  const apk = path.join(downloads, name);
  if (!fs.existsSync(apk)) throw new PublishError(`The ${ANDROID_ARTIFACT} artifact has no ${name}.`);

  const env = javaEnv();
  const signer = checkSigner(run(androidSdkTool("apksigner"), ["verify", "--print-certs", apk], { env }).toString());
  checkBadging(run(androidSdkTool("aapt2"), ["dump", "badging", apk]).toString(), build, versionName);
  const manifest = androidManifest({
    versionName,
    versionCode: build,
    commit: sha,
    file: name,
    sha256: sha256File(apk),
    size: fs.statSync(apk).size,
    signerSha256: signer,
    publishedAt: utcNow(),
    notes: { en: options.notesEn, zh: options.notesZh }
  });
  return { platform: "android", files: [{ local: apk, name }], manifest: manifestBytes(manifest) };
}

function buildRdk(sha: string, build: number, workDir: string): { staged: Staged; publicKey: string } {
  const publicKey = fs.readFileSync(path.join(REPO_ROOT, "rdk", "update-signing.pub.pem"), "utf8");
  const keyFile = path.join(os.homedir(), ".max-release", "rdk-update-ed25519.pem");
  if (!fs.existsSync(keyFile))
    throw new PublishError("The RDK signing key ~/.max-release/rdk-update-ed25519.pem is missing.");
  const privateKey = fs.readFileSync(keyFile, "utf8");
  if (!keysMatch(privateKey, publicKey)) {
    throw new PublishError("The signing key's public half differs from rdk/update-signing.pub.pem.");
  }
  const name = `max-rdk-${sha}.tar.gz`;
  const archive = path.join(workDir, name);
  fs.writeFileSync(archive, run("git", ["archive", "--format=tar.gz", sha]));
  const manifest = manifestBytes(
    rdkManifest({
      sha,
      sequence: build,
      file: name,
      sha256: sha256File(archive),
      size: fs.statSync(archive).size,
      publishedAt: utcNow()
    })
  );
  const signature = signManifest(manifest, privateKey);
  if (!verifyManifest(manifest, signature, publicKey)) throw new PublishError("The fresh signature does not verify.");
  return { staged: { platform: "rdk", files: [{ local: archive, name }], manifest, signature }, publicKey };
}

export async function main(argv: string[]): Promise<void> {
  const options = parseArgs(argv);
  const { sha, build } = preflight(options.dryRun);
  const versionName = (JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version: string })
    .version;
  const settings = loadSettings();
  const server = options.dryRun ? undefined : requireServer(settings);
  const notes = { en: options.notesEn, zh: options.notesZh };
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "max-updates-"));
  try {
    console.log(
      `Publishing build ${build} (${sha.slice(0, 12)}, version ${versionName})${options.dryRun ? " [dry run]" : ""}`
    );
    for (const platform of options.platforms) {
      let staged: Staged;
      let publicKey: string | undefined;
      if (platform === "android") {
        if (options.dryRun) {
          console.log(
            `==> Android: would run workflow ${ANDROID_WORKFLOW} on main, wait for it, download "${ANDROID_ARTIFACT}",`
          );
          console.log(
            `   check the signer is ${PINNED_SIGNER_SHA256} and versionCode ${build}, then publish max-android-${build}.apk`
          );
          console.log(`   would upload: ${uploadSteps("android", [`max-android-${build}.apk`], false).join(" | ")}`);
          continue;
        }
        staged = await buildAndroid(options, sha, build, versionName, workDir);
      } else if (platform === "rdk") {
        console.log("==> RDK: archiving HEAD and signing the manifest");
        ({ staged, publicKey } = buildRdk(sha, build, workDir));
      } else {
        const url = checkTestFlightUrl(settings.testflightUrl);
        staged = {
          platform: "ios",
          files: [],
          manifest: manifestBytes(
            iosManifest({ version: versionName, build, commit: sha, url, publishedAt: utcNow(), notes })
          )
        };
      }
      console.log(`   manifest:\n${staged.manifest.toString("utf8")}`);
      if (!server) {
        console.log(
          `   would upload: ${uploadSteps(
            platform,
            staged.files.map((f) => f.name),
            staged.signature !== undefined
          ).join(" | ")}`
        );
        continue;
      }
      console.log(`==> Uploading ${platform}`);
      upload(server, staged, workDir);
      await checkPublished(server, staged, publicKey);
    }
    console.log(options.dryRun ? "Dry run finished; nothing was uploaded." : "Done.");
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

if (runAsScript(import.meta.url)) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(
      error instanceof PublishError ? error.message : redact(error instanceof Error ? error.message : String(error))
    );
    process.exit(1);
  });
}
