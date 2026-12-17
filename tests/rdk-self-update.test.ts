import { spawn, execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repositoryRoot = resolve(import.meta.dirname, "..");
const script = join(repositoryRoot, "rdk/remote/self-update.sh");
const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);

type Published = { manifest: Buffer; signature: string; archive: Buffer };

let sandbox: string;
let server: Server | undefined;
let publicPem: string;
let privateKey: KeyObject;
let requests: string[];

function publish(options: {
  sha?: string;
  sequence?: number;
  key?: KeyObject;
  tamper?: boolean;
  manifestPatch?: Record<string, unknown>;
  buildScript?: string;
}): Published {
  const sha = options.sha ?? SHA;
  const archiveDir = join(sandbox, "archive-src");
  rmSync(archiveDir, { recursive: true, force: true });
  mkdirSync(join(archiveDir, "rdk"), { recursive: true });
  writeFileSync(join(archiveDir, "rdk", "marker.txt"), `release ${sha}\n`);
  // The new release's own build.sh and activate.sh are the ones that run.
  mkdirSync(join(archiveDir, "rdk", "remote"), { recursive: true });
  writeFileSync(
    join(archiveDir, "rdk", "remote", "build.sh"),
    options.buildScript ??
      `test -f "$1/rdk/marker.txt" || exit 9; echo "build $*" >> "${sandbox}/calls"; echo "$2" > "$1/.rdk-release-sha"; [ -z "$RDK_TEST_TOUCH" ] || touch "$RDK_TEST_TOUCH"\n`
  );
  writeFileSync(
    join(archiveDir, "rdk", "remote", "activate.sh"),
    `echo "activate $*" >> "${sandbox}/calls"; test -f "$1/.rdk-release-sequence" || exit 9; rc=\${RDK_TEST_ACTIVATE_RC:-0}; if [ -z "$RDK_TEST_NO_STATUS" ]; then [ "$rc" = 1 ] && echo "rolled-back $5" > "${sandbox}/opt/max.activate-$5.status"; [ "$rc" = 2 ] && echo "rollback-failed $5" > "${sandbox}/opt/max.activate-$5.status"; fi; exit $rc\n`
  );
  const archivePath = join(sandbox, "release.tar.gz");
  execFileSync("tar", ["-czf", archivePath, "-C", archiveDir, "."]);
  let archive = readFileSync(archivePath);
  const manifest = Buffer.from(
    JSON.stringify({
      schema: 1,
      platform: "rdk",
      sha,
      sequence: options.sequence ?? 2000,
      file: `max-rdk-${sha}.tar.gz`,
      sha256: createHash("sha256").update(archive).digest("hex"),
      size: archive.length,
      publishedAt: "2026-12-17T00:00:00Z",
      ...options.manifestPatch
    })
  );
  const signature = sign(null, manifest, options.key ?? privateKey).toString("base64") + "\n";
  if (options.tamper)
    archive = Buffer.concat([archive.subarray(0, archive.length - 1), Buffer.from([archive.at(-1)! ^ 1])]);
  return { manifest, signature, archive };
}

async function serve(published: Published): Promise<string> {
  server = createServer((request, response) => {
    requests.push(request.url ?? "");
    const routes: Record<string, Buffer | string> = {
      "/updates/rdk/manifest.json": published.manifest,
      "/updates/rdk/manifest.json.sig": published.signature,
      [`/updates/rdk/max-rdk-${SHA}.tar.gz`]: published.archive,
      [`/updates/rdk/max-rdk-${OTHER_SHA}.tar.gz`]: published.archive
    };
    const body = routes[request.url ?? ""];
    if (body === undefined) {
      response.writeHead(404).end("{}");
      return;
    }
    response.writeHead(200).end(body);
  });
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

function board(extraEnv = "") {
  const root = join(sandbox, "opt", "max");
  const etc = join(sandbox, "etc");
  const state = join(sandbox, "var", "lib", "max");
  mkdirSync(join(root, "rdk", "remote"), { recursive: true });
  mkdirSync(join(etc, "max"), { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(join(root, ".rdk-release-sha"), "c".repeat(40) + "\n");
  writeFileSync(join(root, ".rdk-release-sequence"), "1500\n");
  writeFileSync(join(sandbox, "pub.pem"), publicPem);
  const stub = (name: string, body: string) => {
    writeFileSync(join(root, "rdk", "remote", name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(root, "rdk", "remote", name), 0o755);
  };
  stub("stage.sh", `mkdir -p "$1"; echo "stage $*" >> "${sandbox}/calls"`);
  writeFileSync(join(etc, "max", "agent.env"), `MAX_RELAY_TOKEN=super-secret-token\n${extraEnv}`);
  return { root, etc, state };
}

async function run(env: Record<string, string> = {}): Promise<{ code: number; out: string }> {
  return await new Promise((done) => {
    const child = spawn("bash", [script], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: sandbox,
        TMPDIR: sandbox,
        RDK_REMOTE_ROOT: join(sandbox, "opt", "max"),
        RDK_REMOTE_ETC: join(sandbox, "etc"),
        RDK_STATE_DIR: join(sandbox, "var", "lib", "max"),
        RDK_UPDATE_PUBKEY: join(sandbox, "pub.pem"),
        RDK_UPDATE_POLL_S: "1",
        RDK_ACTIVATE_DIRECT: "1",
        ...env
      }
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    child.on("close", (code) => done({ code: code ?? -1, out }));
  });
}

const calls = () => (existsSync(join(sandbox, "calls")) ? readFileSync(join(sandbox, "calls"), "utf8") : "");

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "max-self-update-"));
  requests = [];
  const pair = generateKeyPairSync("ed25519");
  privateKey = pair.privateKey;
  publicPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
});

afterEach(async () => {
  if (server) await new Promise((done) => server!.close(done));
  server = undefined;
  rmSync(sandbox, { recursive: true, force: true });
});

function currentBootId(): string {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8");
  } catch {
    return "";
  }
}

describe("rdk self-update.sh", () => {
  it("builds and activates a newer signed release when Max is idle", async () => {
    const url = await serve(publish({}));
    const { root, state } = board(`MAX_UPDATES_URL=${url}\n`);
    const { code, out } = await run();
    expect(out).not.toContain("super-secret-token");
    expect(code, out).toBe(0);
    const log = calls();
    expect(log).toContain(`stage ${root}.stage-${SHA} ${SHA}`);
    expect(log).toContain(`build ${root}.stage-${SHA} ${SHA}`);
    const activate = log.split("\n").find((line) => line.startsWith("activate "))!;
    const args = activate.split(" ");
    expect(args[1]).toBe(`${root}.stage-${SHA}`);
    expect(args[2]).toMatch(new RegExp(`^${root}\\.previous-${SHA}-\\d{14}$`));
    expect(args[3]).toMatch(new RegExp(`^${root}\\.failed-${SHA}-\\d{14}$`));
    expect(args.slice(4)).toEqual(["/var/lib/max/device-id", SHA, "0", "45"]);
    expect(readFileSync(join(`${root}.stage-${SHA}`, ".rdk-release-sequence"), "utf8")).toBe("2000\n");
    expect(existsSync(join(state, "update-failed"))).toBe(false);
  });

  it("derives the update URL from the relay URL and passes the hardening flag", async () => {
    const url = await serve(publish({}));
    const port = new URL(url).port;
    const { etc } = board(`MAX_RELAY_URL=ws://127.0.0.1:${port}/agent?token=abc\n`);
    mkdirSync(join(etc, "systemd", "system", "max-agent.service.d"), { recursive: true });
    writeFileSync(join(etc, "systemd", "system", "max-agent.service.d", "hardening.conf"), "[Service]\n");
    const { code, out } = await run();
    expect(code, out).toBe(0);
    expect(requests[0]).toBe("/updates/rdk/manifest.json");
    expect(calls()).toMatch(/activate .* \/var\/lib\/max\/device-id a{40} 1 45/);
    expect(out).not.toContain("abc");
  });

  it("refuses a manifest signed by another key", async () => {
    const stranger = generateKeyPairSync("ed25519").privateKey;
    const url = await serve(publish({ key: stranger }));
    board(`MAX_UPDATES_URL=${url}\n`);
    const { code, out } = await run();
    expect(code).toBe(1);
    expect(out).toContain("signature does not match");
    expect(requests).not.toContain(`/updates/rdk/max-rdk-${SHA}.tar.gz`);
    expect(calls()).toBe("");
  });

  it("refuses a validly signed manifest with a wrong file name or schema", async () => {
    for (const manifestPatch of [{ file: "max-rdk-evil.tar.gz" }, { schema: 2 }, { platform: "android" }]) {
      const url = await serve(publish({ manifestPatch }));
      board(`MAX_UPDATES_URL=${url}\n`);
      const { code } = await run();
      expect(code).toBe(1);
      expect(calls()).toBe("");
      await new Promise((done) => server!.close(done));
      server = undefined;
    }
  });

  it("refuses an archive that does not match the signed hash", async () => {
    const url = await serve(publish({ tamper: true }));
    board(`MAX_UPDATES_URL=${url}\n`);
    const { code, out } = await run();
    expect(code).toBe(1);
    expect(out).toContain("does not match the manifest's sha256");
    expect(calls()).toBe("");
  });

  it("skips a release that is not newer than the active one", async () => {
    for (const sequence of [1500, 1499]) {
      const url = await serve(publish({ sequence }));
      board(`MAX_UPDATES_URL=${url}\n`);
      const { code, out } = await run();
      expect(code, out).toBe(0);
      expect(out).toContain("not newer");
      expect(requests).not.toContain(`/updates/rdk/max-rdk-${SHA}.tar.gz`);
      expect(calls()).toBe("");
      await new Promise((done) => server!.close(done));
      server = undefined;
    }
  });

  it("skips the active release and a release that failed before", async () => {
    const url = await serve(publish({}));
    const { root, state } = board(`MAX_UPDATES_URL=${url}\n`);
    writeFileSync(join(state, "update-failed"), `${OTHER_SHA}\n${SHA}\n`);
    let result = await run();
    expect(result.code).toBe(0);
    expect(result.out).toContain("failed to activate here before");
    writeFileSync(join(state, "update-failed"), "");
    writeFileSync(join(root, ".rdk-release-sha"), `${SHA}\n`);
    result = await run();
    expect(result.out).toContain("already on");
    expect(calls()).toBe("");
  });

  it("records a release whose activation failed and does not retry it", async () => {
    const url = await serve(publish({}));
    const { state } = board(`MAX_UPDATES_URL=${url}\n`);
    let result = await run({ RDK_TEST_ACTIVATE_RC: "1" });
    expect(result.code).toBe(1);
    expect(readFileSync(join(state, "update-failed"), "utf8")).toBe(`${SHA}\n`);
    result = await run();
    expect(result.code).toBe(0);
    expect(calls().match(/^activate /gm)).toHaveLength(1);

    writeFileSync(join(state, "update-failed"), "");
    result = await run({ RDK_TEST_ACTIVATE_RC: "2" });
    expect(result.code).toBe(2);
    expect(result.out).toContain("HUMAN IS NEEDED");
    expect(readFileSync(join(state, "update-failed"), "utf8")).toBe(`${SHA}\n`);
  });

  it("does not record a release as failed when exit 1 did not come from activate.sh", async () => {
    const url = await serve(publish({}));
    const { state } = board(`MAX_UPDATES_URL=${url}\n`);
    for (const rc of ["1", "2"]) {
      const { code, out } = await run({ RDK_TEST_ACTIVATE_RC: rc, RDK_TEST_NO_STATUS: "1" });
      expect(code).toBe(1);
      expect(out).not.toContain("HUMAN IS NEEDED");
      expect(existsSync(join(state, "update-failed"))).toBe(false);
    }
    // The third such run uses the strike path.
    await run({ RDK_TEST_ACTIVATE_RC: "1", RDK_TEST_NO_STATUS: "1" });
    expect(readFileSync(join(state, "update-failed"), "utf8")).toBe(`${SHA}\n`);
  });

  it("treats activate exit 3 (relay unreachable) as success", async () => {
    const url = await serve(publish({}));
    const { state } = board(`MAX_UPDATES_URL=${url}\n`);
    const { code } = await run({ RDK_TEST_ACTIVATE_RC: "3" });
    expect(code).toBe(0);
    expect(existsSync(join(state, "update-failed"))).toBe(false);
  });

  const makeOld = (file: string) =>
    execFileSync("touch", [
      "-t",
      new Date(Date.now() - 3_600_000).toISOString().replace(/[-:T]/g, "").slice(0, 12),
      file
    ]);

  it("does not download or build while Max is in use, then updates once it is quiet", async () => {
    const url = await serve(publish({}));
    const { state } = board(`MAX_UPDATES_URL=${url}\n`);
    writeFileSync(join(state, "activity"), "");
    const busy = await run();
    expect(busy.code, busy.out).toBe(0);
    expect(busy.out).toContain("not downloading or building");
    expect(calls()).toBe("");
    expect(requests).not.toContain(`/updates/rdk/max-rdk-${SHA}.tar.gz`);

    makeOld(join(state, "activity"));
    const idle = await run();
    expect(idle.code, idle.out).toBe(0);
    expect(calls().match(/^activate /gm)).toHaveLength(1);
  });

  it("waits when Max becomes busy during the build, gives up, and reuses the build later", async () => {
    const url = await serve(publish({}));
    const { state } = board(`MAX_UPDATES_URL=${url}\nMAX_UPDATE_IDLE_WAIT_S=2\n`);
    const busy = await run({ RDK_TEST_TOUCH: join(state, "activity") });
    expect(busy.code, busy.out).toBe(0);
    expect(busy.out).toContain("stayed in use");
    expect(calls()).not.toContain("activate ");
    expect(calls()).toContain("build ");

    makeOld(join(state, "activity"));
    const idle = await run();
    expect(idle.code, idle.out).toBe(0);
    expect(idle.out).toContain("reusing the release built earlier");
    expect(calls().match(/^build /gm)).toHaveLength(1);
    expect(calls().match(/^activate /gm)).toHaveLength(1);
  }, 20_000);

  it("treats a fresh motion marker like a fresh activity marker", async () => {
    const url = await serve(publish({}));
    const { state } = board(`MAX_UPDATES_URL=${url}\nMAX_UPDATE_IDLE_WAIT_S=2\n`);
    writeFileSync(join(state, "motion"), "");
    const moving = await run();
    expect(moving.out).toContain("not downloading or building");
    expect(calls()).toBe("");
    // Motion starts only during the build: activation still waits.
    makeOld(join(state, "motion"));
    const during = await run({ RDK_TEST_TOUCH: join(state, "motion") });
    expect(during.out).toContain("stayed in use");
    expect(calls()).not.toContain("activate ");
    makeOld(join(state, "motion"));
    const stopped = await run();
    expect(stopped.code, stopped.out).toBe(0);
    expect(calls().match(/^activate /gm)).toHaveLength(1);
  }, 20_000);

  it("reads MAX_MOTION_FILE from agent.env, but only under /var/lib/max", async () => {
    const url = await serve(publish({}));
    const { state } = board("");
    const inside = join(state, "custom-motion");
    const outside = join(sandbox, "outside-motion");
    const writeEnv = (path: string) =>
      writeFileSync(
        join(sandbox, "etc", "max", "agent.env"),
        `MAX_UPDATES_URL=${url}\nexport MAX_MOTION_FILE=${path}\n`
      );
    writeEnv(inside);
    writeFileSync(inside, "");
    expect((await run()).out).toContain("not downloading or building");

    rmSync(inside);
    writeEnv(outside);
    writeFileSync(outside, ""); // fresh, but ignored: the agent could never have written it
    const ignored = await run();
    expect(ignored.code, ignored.out).toBe(0);
    expect(calls().match(/^activate /gm)).toHaveLength(1);
  });

  it("stops retrying a release whose build fails three times in a row", async () => {
    const url = await serve(publish({ buildScript: "exit 1\n" }));
    const { state } = board(`MAX_UPDATES_URL=${url}\n`);
    for (const attempt of [1, 2, 3]) {
      const { code } = await run();
      expect(code).toBe(1);
      expect(existsSync(join(state, "update-failed"))).toBe(attempt === 3);
    }
    expect(readFileSync(join(state, "update-failed"), "utf8")).toBe(`${SHA}\n`);
    const fourth = await run();
    expect(fourth.code).toBe(0);
    expect(fourth.out).toContain("failed to activate here before");
  });

  it("counts activate refusals (exit 64) toward the same three strikes", async () => {
    const url = await serve(publish({}));
    const { state } = board(`MAX_UPDATES_URL=${url}\n`);
    for (const attempt of [1, 2, 3]) {
      const { code } = await run({ RDK_TEST_ACTIVATE_RC: "64" });
      expect(code).toBe(1);
      expect(existsSync(join(state, "update-failed"))).toBe(attempt === 3);
    }
    expect((await run()).out).toContain("failed to activate here before");
  });

  it("removes stale stages but only canonical ones, never a symlink", async () => {
    const url = await serve(publish({}));
    const { root } = board(`MAX_UPDATES_URL=${url}\n`);
    const stale = `${root}.stage-${OTHER_SHA}`;
    const odd = `${root}.stage-not-a-sha`;
    const linked = `${root}.stage-${"d".repeat(40)}`;
    const elsewhere = join(sandbox, "elsewhere");
    mkdirSync(join(stale, "node_modules"), { recursive: true });
    mkdirSync(odd);
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, linked);
    const { code, out } = await run();
    expect(code, out).toBe(0);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(odd)).toBe(true);
    expect(existsSync(elsewhere)).toBe(true);
    expect(lstatSync(linked).isSymbolicLink()).toBe(true);
  });

  it("refuses a download larger than the signed size", async () => {
    const url = await serve(publish({ manifestPatch: { size: 10 } }));
    board(`MAX_UPDATES_URL=${url}\n`);
    const { code, out } = await run();
    expect(code).toBe(1);
    expect(out).toMatch(/larger than|could not download/);
    expect(calls()).toBe("");
  });

  it("refuses to download when there is not enough free disk space", async () => {
    const url = await serve(publish({}));
    board(`MAX_UPDATES_URL=${url}\n`);
    const { code, out } = await run({ RDK_UPDATE_MIN_FREE_KB: "999999999999" });
    expect(code).toBe(1);
    expect(out).toContain("not enough free disk space");
    expect(requests).not.toContain(`/updates/rdk/max-rdk-${SHA}.tar.gz`);
  });

  it("never starts an activation too close to the unit's time limit", async () => {
    const url = await serve(publish({}));
    board(`MAX_UPDATES_URL=${url}\n`);
    const { code, out } = await run({ RDK_UPDATE_UNIT_LIMIT_S: "1000" });
    expect(code, out).toBe(0);
    expect(out).toContain("too close to this run's time limit");
    expect(calls()).not.toContain("activate ");
  });

  it.each([
    "MAX_AUTO_UPDATE=0 ",
    "MAX_AUTO_UPDATE=0 # off",
    "MAX_AUTO_UPDATE=0\t#off",
    '  MAX_AUTO_UPDATE="0" # off'.trimStart(),
    "MAX_AUTO_UPDATE=' off '"
  ])("also honours %j", async (setting) => {
    const url = await serve(publish({}));
    board(`MAX_UPDATES_URL=${url}\n${setting}\n`);
    const { out } = await run();
    expect(out).toContain("switched off");
  });

  it.each(["MAX_AUTO_UPDATE=0", "export MAX_AUTO_UPDATE=Off", "MAX_AUTO_UPDATE=FALSE", "MAX_AUTO_UPDATE=no"])(
    "does nothing when %s",
    async (setting) => {
      const url = await serve(publish({}));
      board(`MAX_UPDATES_URL=${url}\n${setting}\n`);
      const { code, out } = await run();
      expect(code).toBe(0);
      expect(out).toContain("switched off");
      expect(requests).toEqual([]);
    }
  );

  it("does nothing while an activation is running, and when the relay is down", async () => {
    const url = await serve(publish({}));
    const { root } = board(`MAX_UPDATES_URL=${url}\n`);
    mkdirSync(`${root}.activate.lock`);
    writeFileSync(join(`${root}.activate.lock`, "pid"), `${process.pid}\n`);
    // The lock is live only for this boot: the real boot id on Linux, none on macOS (as self-update.sh reads it).
    writeFileSync(join(`${root}.activate.lock`, "boot"), currentBootId());
    let result = await run();
    expect(result.out).toContain("an activation is running");
    expect(requests).toEqual([]);

    rmSync(`${root}.activate.lock`, { recursive: true });
    await new Promise((done) => server!.close(done));
    server = undefined;
    result = await run();
    expect(result.code).toBe(0);
    expect(calls()).toBe("");
  });

  it("takes its public key from the active release, not from agent.env", async () => {
    const url = await serve(publish({}));
    board(`MAX_UPDATES_URL=${url}\nRDK_UPDATE_PUBKEY=${join(sandbox, "pub.pem")}\n`);
    const withoutOverride = await run({ RDK_UPDATE_PUBKEY: join(sandbox, "missing.pem") });
    expect(withoutOverride.out).toContain("has no update key");
    expect(calls()).toBe("");
  });

  it("is not wired to any test seam by the unit", () => {
    const unit = readFileSync(join(repositoryRoot, "rdk/systemd/max-update.service"), "utf8");
    expect(unit).not.toMatch(/RDK_|Environment/);
    expect(unit).toContain("Type=oneshot");
    expect(unit).toContain("OOMScoreAdjust=1000");
    expect(unit).toMatch(/^MemoryHigh=/m);
    expect(unit).not.toContain("MemoryMax");
    expect(unit).toContain("/opt/max/rdk/remote/self-update.sh");
    const timer = readFileSync(join(repositoryRoot, "rdk/systemd/max-update.timer"), "utf8");
    expect(timer).toContain("OnBootSec=15min");
    expect(timer).toContain("OnUnitActiveSec=6h");
    expect(timer).toContain("RandomizedDelaySec=30min");
  });
});
