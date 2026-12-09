import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadScenarios } from "../scripts/agent-test/scenario";
import { assistantProfileFrom } from "../server/assistant";
import { loadToolsModule } from "../server/tools/registry";
import type { ToolContext, ToolDefinition } from "../server/tools/index";
// @ts-expect-error -- plain JavaScript with no type declarations
import { TEMPLATES, applyTemplate, fetchKit, targetProblem } from "../packages/create-max-agent/lib.mjs";
// @ts-expect-error -- plain JavaScript with no type declarations
import { pageModel, renderPage } from "../templates/try-page.mjs";

const root = path.resolve(__dirname, "..");
const ids = TEMPLATES as string[];
const temporary: string[] = [];
afterEach(() => {
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "max-templates-"));
  temporary.push(dir);
  return dir;
};

const context: ToolContext = {
  callId: "c1",
  sessionId: "s1",
  signal: new AbortController().signal,
  log: { info: () => {}, warn: () => {} }
};

async function toolsOf(id: string): Promise<Map<string, ToolDefinition>> {
  const { tools, problems } = await loadToolsModule(path.join(root, "templates", id, "agent-tools.ts"));
  expect(problems).toEqual([]);
  return new Map(tools.map((tool) => [tool.name, tool]));
}

describe("the templates", () => {
  it("are the folders under templates/", () => {
    const folders = fs
      .readdirSync(path.join(root, "templates"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(folders).toEqual([...ids].sort());
  });

  it.each(ids)("%s has a valid assistant, tools and scenarios that name its tools", async (id) => {
    const dir = path.join(root, "templates", id);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "template.json"), "utf8"));
    expect(meta).toMatchObject({ id, title: expect.any(String), description: expect.any(String) });
    expect(meta.try.length).toBeGreaterThan(0);

    const profile = assistantProfileFrom(
      JSON.parse(fs.readFileSync(path.join(dir, "assistant.config.json"), "utf8")),
      dir
    );
    expect(profile.preset.id).toBe("app");
    expect(profile.wakeWord).toBe(false);
    expect(profile.greeting).toBeTruthy();
    expect(profile.tools.modulePath).toBe(path.join(dir, "agent-tools.ts"));

    const tools = await toolsOf(id);
    expect(tools.size).toBe(3);
    const loaded = loadScenarios([path.join(dir, "agent-tests")]);
    expect(loaded.problems).toEqual([]);
    expect(loaded.scenarios.length).toBeGreaterThanOrEqual(3);
    // A demo line is "tool_name {json}": the demo backend runs the tool it names.
    const demo = JSON.parse(fs.readFileSync(path.join(dir, "agent-tests", "demo.json"), "utf8")) as {
      turns: { user: string }[];
    }[];
    for (const turn of demo.flatMap((scenario) => scenario.turns)) {
      const [name, args] = [turn.user.slice(0, turn.user.indexOf(" ")), turn.user.slice(turn.user.indexOf(" ") + 1)];
      expect(tools.has(name), name).toBe(true);
      expect(() => JSON.parse(args)).not.toThrow();
    }
  });
});

describe("the receptionist's tools", () => {
  it("answer from the clinic's facts, offer free times and book one only once", async () => {
    const tools = await toolsOf("receptionist");
    const call = (name: string, args: Record<string, unknown>) => tools.get(name)!.handler(args, context);

    expect(await call("business_info", { topic: "hours" })).toMatchObject({
      answer: expect.stringMatching(/Saturday 9:00/)
    });
    expect(await call("business_info", { topic: "pets" })).toMatchObject({ found: false });

    expect(await call("find_appointment_slots", { service: "a cleaning", day: "next Tuesday" })).toEqual({
      service: "cleaning",
      day: "tuesday",
      minutes: 45,
      freeTimes: ["08:30", "11:30", "14:00"]
    });
    expect(await call("find_appointment_slots", { service: "checkup", day: "Saturday" })).toMatchObject({
      freeTimes: ["09:00", "11:30"]
    });
    expect(await call("find_appointment_slots", { service: "surgery", day: "Monday" })).toHaveProperty("error");
    expect(await call("find_appointment_slots", { service: "checkup", day: "Sunday" })).toHaveProperty("error");

    const booking = { name: "Sam Lee", phone: "555 0142", service: "cleaning", day: "Tuesday", time: "11:30" };
    const first = (await call("book_appointment", booking)) as Record<string, unknown>;
    expect(first).toMatchObject({
      booked: true,
      day: "tuesday",
      time: "11:30",
      code: expect.stringMatching(/^BK-\d+$/)
    });
    expect(await call("book_appointment", booking)).toMatchObject({ error: "That time is not free." });
    expect(await call("find_appointment_slots", { service: "cleaning", day: "Tuesday" })).toMatchObject({
      freeTimes: ["08:30", "14:00"]
    });
    expect(await call("book_appointment", { ...booking, time: "14:00", phone: "12" })).toHaveProperty("error");
    expect(await call("book_appointment", { ...booking, time: "9:00", service: "checkup" })).toMatchObject({
      booked: true,
      time: "09:00"
    });
  });
});

describe("the store's tools", () => {
  it("look up orders and stock, and start a return only for a recently delivered order", async () => {
    const tools = await toolsOf("store-support");
    const call = (name: string, args: Record<string, unknown>) => tools.get(name)!.handler(args, context);

    expect(await call("get_order_status", { orderId: "j 2001" })).toMatchObject({
      orderId: "J-2001",
      status: "shipped"
    });
    expect(await call("get_order_status", { orderId: "J-9999" })).toMatchObject({ found: false });
    expect(await call("check_stock", { product: " Canvas Tote " })).toMatchObject({ priceUsd: 38, inStock: 22 });
    expect(await call("check_stock", { product: "kayak" })).toMatchObject({ found: false });

    const started = (await call("start_return", { orderId: "J-2002", reason: "wrong size" })) as Record<
      string,
      unknown
    >;
    expect(started).toMatchObject({ started: true, returnCode: expect.stringMatching(/^R-\d+$/) });
    // Asking again gives the same return, not a second one.
    expect(await call("start_return", { orderId: "J-2002", reason: "wrong size" })).toMatchObject({
      returnCode: started.returnCode
    });
    expect(await call("start_return", { orderId: "J-2001", reason: "late" })).toMatchObject({ status: "shipped" });
    expect(await call("start_return", { orderId: "J-1990", reason: "changed my mind" })).toMatchObject({
      error: expect.stringMatching(/window/)
    });
    expect(await call("start_return", { orderId: "J-2002", reason: " " })).toHaveProperty("error");
  });
});

describe("the smart home's tools", () => {
  it("switch and dim lights by room, keep the heating in range and report what is on", async () => {
    const tools = await toolsOf("smart-home");
    const call = (name: string, args: Record<string, unknown>) => tools.get(name)!.handler(args, context);

    expect(await call("set_light", { room: "Kitchen", on: true })).toEqual({
      room: "kitchen",
      on: true,
      brightness: 100
    });
    expect(await call("set_light", { room: "the lounge", brightness: 30.4 })).toEqual({
      room: "living room",
      on: true,
      brightness: 30
    });
    expect(await call("set_light", { room: "garage", on: true })).toMatchObject({
      error: expect.stringMatching(/garage/)
    });
    expect(await call("set_heating", { celsius: 21.3 })).toMatchObject({ targetCelsius: 21.5 });
    expect(await call("set_heating", { celsius: 35 })).toHaveProperty("error");

    const status = (await call("home_status", {})) as { lights: { room: string; on: boolean }[] };
    expect(status.lights.filter((light) => light.on).map((light) => light.room)).toEqual(["living room", "kitchen"]);
    expect(await call("home_status", { room: "kitchen" })).toMatchObject({ lights: [{ room: "kitchen", on: true }] });
    expect(await call("home_status", { room: "attic" })).toHaveProperty("error");
  });
});

/** A stand-in for the kit: just what applying a template reads. */
function fakeKit(dir: string): void {
  fs.mkdirSync(path.join(dir, "server"), { recursive: true });
  fs.cpSync(path.join(root, "templates"), path.join(dir, "templates"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".gitignore"), ".env\nassistant.config.json\n");
}

describe("create-max-agent", () => {
  it("puts the template at the root with its tools' import fixed, and writes .env with fresh secrets", () => {
    const dir = tempDir();
    fakeKit(dir);
    const result = applyTemplate(dir, {
      template: "smart-home",
      backend: "openai",
      key: "sk-test-123",
      ownProject: true
    });

    expect(result).toMatchObject({ missingKey: false, keyName: "OPENAI_API_KEY" });
    expect(result.written).toEqual([
      "assistant.config.json",
      "agent-tools.ts",
      "agent-tests/demo.json",
      "agent-tests/live.json",
      ".env"
    ]);
    const tools = fs.readFileSync(path.join(dir, "agent-tools.ts"), "utf8");
    expect(tools).toContain('from "./server/tools/index"');
    expect(tools).not.toContain("../../server");
    expect(fs.readFileSync(path.join(dir, "assistant.config.json"), "utf8")).toContain('"name": "Nova"');

    const env = fs.readFileSync(path.join(dir, ".env"), "utf8");
    expect(env).toMatch(/^MAX_TEMPLATE=smart-home$/m);
    expect(env).toMatch(/^VOICE_PROVIDER=openai$/m);
    expect(env).toMatch(/^OPENAI_API_KEY=sk-test-123$/m);
    expect(env).toMatch(/^RELAY_AUTH_TOKEN=[0-9a-f]{48}$/m);
    expect(env).toMatch(/^TOOL_WEBHOOK_SECRET=[0-9a-f]{48}$/m);
    if (process.platform !== "win32") expect(fs.statSync(path.join(dir, ".env")).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(path.join(dir, ".gitignore"), "utf8")).toMatch(/\n!\/assistant\.config\.json\n$/);
  });

  it("keeps secrets and other lines when run again, and replaces an agent only with force", () => {
    const dir = tempDir();
    fakeKit(dir);
    applyTemplate(dir, { template: "store-support" });
    fs.appendFileSync(path.join(dir, ".env"), "MY_SETTING=1\n");
    const before = fs.readFileSync(path.join(dir, ".env"), "utf8");
    const token = /^RELAY_AUTH_TOKEN=(.*)$/m.exec(before)![1];

    expect(() => applyTemplate(dir, { template: "receptionist" })).toThrow(
      "assistant.config.json and agent-tools.ts already exist here. Add --force to replace them."
    );
    const again = applyTemplate(dir, { template: "receptionist", backend: "gemini", force: true });
    const env = fs.readFileSync(path.join(dir, ".env"), "utf8");
    expect(env).toContain(`RELAY_AUTH_TOKEN=${token}`);
    expect(env).toMatch(/^MY_SETTING=1$/m);
    expect(env).toMatch(/^MAX_TEMPLATE=receptionist$/m);
    expect(env).toMatch(/^VOICE_PROVIDER=gemini$/m);
    expect(again).toMatchObject({ missingKey: true, keyName: "GEMINI_API_KEY" });
    // Not the user's own project (--here): the kit's .gitignore is left alone.
    expect(fs.readFileSync(path.join(dir, ".gitignore"), "utf8")).toBe(".env\nassistant.config.json\n");
  });

  it("refuses an unknown template or backend, and a key that would add .env lines", () => {
    const dir = tempDir();
    fakeKit(dir);
    expect(() => applyTemplate(dir, { template: "pizza" })).toThrow(/Unknown template "pizza"/);
    expect(() => applyTemplate(dir, { template: "smart-home", backend: "skynet" })).toThrow(/Unknown backend/);
    expect(() =>
      applyTemplate(dir, { template: "smart-home", backend: "openai", key: "sk\nVOICE_PROVIDER=x" })
    ).toThrow("A key cannot contain a line break.");
  });

  it("checks the target folder, and unpacks the kit from a .tar.gz", async () => {
    const dir = tempDir();
    expect(targetProblem(path.join(dir, "new"))).toBeUndefined();
    fs.writeFileSync(path.join(dir, "file"), "");
    expect(targetProblem(dir)).toMatch(/is not empty/);
    expect(targetProblem(path.join(dir, "file"))).toMatch(/is not a folder/);

    // A GitHub archive has everything under one top folder, which is stripped.
    const staging = path.join(dir, "staging");
    fakeKit(path.join(staging, "Max-main"));
    const archive = path.join(dir, "kit.tar.gz");
    execFileSync("tar", ["-czf", archive, "-C", staging, "Max-main"]);
    const target = path.join(dir, "project");
    await fetchKit(target, { source: archive });
    expect(fs.existsSync(path.join(target, "templates", "receptionist", "template.json"))).toBe(true);

    const empty = path.join(dir, "empty");
    fs.mkdirSync(path.join(empty, "x"), { recursive: true });
    const notKit = path.join(dir, "not-kit.tar.gz");
    execFileSync("tar", ["-czf", notKit, "-C", empty, "x"]);
    await expect(fetchKit(path.join(dir, "other"), { source: notKit })).rejects.toThrow(
      /does not look like the Max kit/
    );
  });
});

describe("the try page", () => {
  it("shows the template's suggestions and, on the demo backend, the lines that run a tool", async () => {
    const dir = tempDir();
    fakeKit(dir);
    fs.copyFileSync(
      path.join(root, "templates/store-support/assistant.config.json"),
      path.join(dir, "assistant.config.json")
    );
    const model = await pageModel({ root: dir, template: "store-support", demo: true });
    expect(model).toMatchObject({ name: "Ava", title: "Store support" });
    expect(model.say).toContain("Where is my order J-2001?");
    expect(model.typed[0]).toBe('get_order_status {"orderId": "J-2001"}');

    const html = renderPage(model, "http://localhost:8787");
    expect(html).toContain('<script src="http://localhost:8787/sdk/voice-agent.iife.js"></script>');
    expect(html).toContain('label="Talk to Ava"');
    expect(html).toContain("get_order_status {&quot;orderId&quot;: &quot;J-2001&quot;}");
    expect(html).toContain("You are on the demo backend");
    expect(renderPage({ ...model, demo: false }, "http://x")).not.toContain("demo backend");
  });

  it("escapes what it shows and ignores a template name that is not a folder name", async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "assistant.config.json"), JSON.stringify({ name: "<b>Eve</b>" }));
    const model = await pageModel({ root: dir, template: "../../etc", demo: false });
    expect(model).toMatchObject({ name: "<b>Eve</b>", title: "Your voice agent", say: [], typed: [] });
    expect(renderPage(model, "http://x")).toContain("&lt;b&gt;Eve&lt;/b&gt;");
  });
});
