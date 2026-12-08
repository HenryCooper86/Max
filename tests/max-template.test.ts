import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "..");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Starts the assistant loader as a relay would (not in test mode) and reports the assistant it chose. */
function loadWith(env: Record<string, string>): string {
  const studio = fs.mkdtempSync(path.join(os.tmpdir(), "max-template-"));
  dirs.push(studio);
  if (env.STUDIO_CONFIG) fs.writeFileSync(path.join(studio, "assistant.config.json"), env.STUDIO_CONFIG);
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    NODE_ENV: "production",
    STUDIO_DIR: studio,
    ...env
  };
  delete childEnv.ASSISTANT_CONFIG;
  delete childEnv.STUDIO_CONFIG;
  if (env.ASSISTANT_CONFIG) childEnv.ASSISTANT_CONFIG = env.ASSISTANT_CONFIG;
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "-e",
      'import("./server/assistant.ts").then((m) => console.log(m.assistant().name), (e) => console.log(`ERR ${e.message}`))'
    ],
    { cwd: root, env: childEnv, encoding: "utf8", timeout: 30_000 }
  );
  return result.stdout.trim().split("\n").pop() ?? "";
}

describe("MAX_TEMPLATE", () => {
  it("runs the named template when there is no config of your own", () => {
    expect(loadWith({ MAX_TEMPLATE: "smart-home" })).toBe("Nova");
    expect(loadWith({ MAX_TEMPLATE: " receptionist " })).toBe("Riley");
  });

  it("gives way to a config saved from Assistant settings and to ASSISTANT_CONFIG", () => {
    expect(loadWith({ MAX_TEMPLATE: "smart-home", STUDIO_CONFIG: JSON.stringify({ name: "Saved" }) })).toBe("Saved");
    expect(
      loadWith({ MAX_TEMPLATE: "smart-home", ASSISTANT_CONFIG: "templates/store-support/assistant.config.json" })
    ).toBe("Ava");
  });

  it("refuses a template that does not exist or is not a plain name", () => {
    expect(loadWith({ MAX_TEMPLATE: "pizza" })).toBe(
      'ERR MAX_TEMPLATE is "pizza", but there is no templates/pizza/assistant.config.json'
    );
    expect(loadWith({ MAX_TEMPLATE: "../examples/web-embed" })).toBe(
      `ERR MAX_TEMPLATE is "../examples/web-embed"; it must be a template's folder name, such as store-support`
    );
  });
});
