import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAsScript } from "../scripts/run-as-script";

// Every command-line script asks this before it runs its main. A wrong "no" is silent:
// the process ends with code 0 having done nothing, which for a test gate reads as a pass.

let directory: string;

beforeEach(() => {
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "run as script ")));
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("runAsScript", () => {
  it("knows its own file in a directory whose name has a space or a character a URL escapes", () => {
    for (const name of ["plain.ts", "with space.ts", "百分之%41.ts", "hash#1.ts"]) {
      const file = path.join(directory, name);
      expect(runAsScript(pathToFileURL(file).href, file), name).toBe(true);
    }
  });

  it("takes a path given relative to the working directory", () => {
    const file = path.join(directory, "cli.ts");
    expect(runAsScript(pathToFileURL(file).href, path.relative(process.cwd(), file))).toBe(true);
  });

  it("follows a link in the path the script was started with", () => {
    const file = path.join(directory, "cli.ts");
    fs.writeFileSync(file, "");
    const link = path.join(directory, "link.ts");
    fs.symlinkSync(file, link);
    expect(runAsScript(pathToFileURL(file).href, link)).toBe(true);
  });

  it("says no for another file, and when Node was started without one", () => {
    const file = path.join(directory, "cli.ts");
    expect(runAsScript(pathToFileURL(file).href, path.join(directory, "other.ts"))).toBe(false);
    expect(runAsScript(pathToFileURL(file).href, undefined)).toBe(false);
    expect(runAsScript(pathToFileURL(file).href, "")).toBe(false);
  });

  it("runs a script's main when the checkout is in a directory with a space", () => {
    // The repository itself, reached through a link whose path has a space in it.
    const checkout = path.join(directory, "check out");
    fs.symlinkSync(path.resolve("."), checkout);
    const tsx = path.resolve("node_modules/.bin/tsx");
    const run = spawnSync(tsx, [path.join(checkout, "scripts/agent-test/cli.ts"), "--help"], { encoding: "utf8" });
    expect(run.stdout + run.stderr).toMatch(/usage/i);
  });
});
