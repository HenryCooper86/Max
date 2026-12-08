// @vitest-environment happy-dom
import { createElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_STUDIO, type StudioTool } from "../shared/cloud-studio";
import { LanguageProvider } from "../src/components/LanguageToggle";
import type { Project } from "../src/console/api";
import { ToolsTab } from "../src/console/studio/ToolsTab";
import {
  coerceSampleArgs,
  exampleRequest,
  parseOptions,
  sanitizeToolName,
  savedUnchanged,
  toolFromSuggestion,
  truncateJson
} from "../src/console/studio/tools-helpers";
import { draftFromProject } from "../src/console/studio/types";
import { AGENT_TEMPLATES } from "../src/lib/agent-templates";

const tool: StudioTool = {
  name: "check_order",
  description: "Look up an order.",
  url: "https://example.com/order",
  parameters: [
    { name: "orderId", type: "string", description: "", required: true, options: [] },
    { name: "count", type: "number", description: "", required: false, options: [] },
    { name: "rush", type: "boolean", description: "", required: false, options: [] }
  ]
};

describe("tool helpers", () => {
  it("sanitizes names", () => {
    expect(sanitizeToolName("Check Order-Status!")).toBe("check_order_status");
    expect(sanitizeToolName("9lives")).toBe("lives");
    expect(sanitizeToolName("x".repeat(80))).toHaveLength(48);
  });

  it("coerces sample values", () => {
    expect(coerceSampleArgs(tool.parameters, { orderId: "A1", count: "3", rush: "yes" }).args).toEqual({
      orderId: "A1",
      count: 3,
      rush: true
    });
    const bad = coerceSampleArgs(tool.parameters, { count: "abc" });
    expect(bad.missing).toEqual(["orderId"]);
    expect(bad.invalid).toEqual(["count"]);
  });

  it("converts a suggestion in the chosen language", () => {
    const suggestion = AGENT_TEMPLATES.flatMap((template) => template.tools)[0];
    if (!suggestion) return;
    const zh = toolFromSuggestion(suggestion, "zh");
    expect(zh.url).toBe("");
    expect(zh.description).toBe(suggestion.description.zh);
    expect(zh.parameters).toHaveLength(suggestion.parameters.length);
  });

  it("builds an example request", () => {
    const body = JSON.parse(exampleRequest(tool));
    expect(body.tool).toBe("check_order");
    expect(body.arguments).toEqual({ orderId: "example", count: 1, rush: true });
    expect(JSON.parse(exampleRequest()).tool).toBe("check_order");
  });

  it("parses options, truncates and compares", () => {
    expect(parseOptions("a, b,, c")).toEqual(["a", "b", "c"]);
    expect(truncateJson("x".repeat(5000)).length).toBeLessThan(2100);
    expect(savedUnchanged(tool, [structuredClone(tool)])).toBe(true);
    expect(savedUnchanged({ ...tool, url: "https://x.dev" }, [tool])).toBe(false);
  });
});

describe("ToolsTab", () => {
  it("renders", () => {
    const project = {
      id: "p1",
      name: "Demo",
      backend: "openai",
      hasWebhookSecret: true,
      studio: { ...structuredClone(DEFAULT_STUDIO), tools: [tool] }
    } as unknown as Project;
    const html = renderToStaticMarkup(
      createElement(
        LanguageProvider,
        null,
        createElement(ToolsTab, {
          session: { api: {}, token: "t", fail: () => "x" } as never,
          project,
          savedProject: project,
          release: null,
          releaseBusy: false,
          prepareTest: async () => null,
          refreshRelease: async () => undefined,
          draft: draftFromProject(project),
          update: () => {},
          updateStudio: () => {},
          dirty: false,
          save: async () => true,
          origin: "https://max.example",
          goTo: () => {},
          onProjectChanged: () => {}
        })
      )
    );
    expect(html).toContain("check_order");
    expect(html).toMatch(/Signing secret|签名密钥/);
    expect(html).toMatch(/What your server receives|你的服务器会收到什么/);
  });

  it("shows the signing secret of a project that has no tools and sends its conversations", () => {
    const render = (hasWebhookSecret: boolean) => {
      const project = {
        id: "p1",
        name: "Demo",
        backend: "openai",
        hasWebhookSecret,
        studio: {
          ...structuredClone(DEFAULT_STUDIO),
          conversationWebhook: hasWebhookSecret ? "https://a.example.com/h" : ""
        }
      } as unknown as Project;
      return renderToStaticMarkup(
        createElement(
          LanguageProvider,
          null,
          createElement(ToolsTab, {
            session: { api: {}, token: "t", fail: () => "x" } as never,
            project,
            savedProject: project,
            release: null,
            releaseBusy: false,
            prepareTest: async () => null,
            refreshRelease: async () => undefined,
            draft: draftFromProject(project),
            update: () => {},
            updateStudio: () => {},
            dirty: false,
            save: async () => true,
            origin: "https://max.example",
            goTo: () => {},
            onProjectChanged: () => {}
          })
        )
      );
    };
    expect(render(true)).toMatch(/Signing secret|签名密钥/);
    // A project with neither has no secret, and is not shown an empty box for one.
    expect(render(false)).not.toMatch(/Signing secret|签名密钥/);
  });
});

describe("ToolsTab removal", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let renderer: ReactTestRenderer | undefined;
  afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
  });

  function parameter(name: string, options: string[]) {
    return { name, type: "string" as const, description: "", required: false, options };
  }

  async function mount(tools: StudioTool[]) {
    const project = {
      id: "p1",
      name: "Demo",
      backend: "openai",
      hasWebhookSecret: false,
      studio: { ...structuredClone(DEFAULT_STUDIO), tools }
    } as unknown as Project;
    let replaceTools: (next: StudioTool[]) => void = () => {};
    function Harness() {
      const [draft, setDraft] = useState(draftFromProject(project));
      replaceTools = (next) => setDraft((current) => ({ ...current, studio: { ...current.studio, tools: next } }));
      return createElement(ToolsTab, {
        session: { api: {}, token: "t", fail: () => "x" } as never,
        project,
        savedProject: project,
        release: null,
        releaseBusy: false,
        prepareTest: async () => null,
        refreshRelease: async () => undefined,
        draft,
        update: () => {},
        updateStudio: (patch) => setDraft((current) => ({ ...current, studio: { ...current.studio, ...patch } })),
        dirty: false,
        save: async () => true,
        origin: "https://max.example",
        goTo: () => {},
        onProjectChanged: () => {}
      });
    }
    await act(async () => {
      renderer = create(createElement(LanguageProvider, null, createElement(Harness)));
    });
    const root = renderer!.root;
    return {
      replace: (next: StudioTool[]) => act(async () => replaceTools(next)),
      text: () => JSON.stringify(renderer!.toJSON()),
      click: (label: string, at = 0) =>
        act(async () => {
          const buttons = root.findAllByType("button").filter((node) => node.props.children === label);
          buttons[at]!.props.onClick();
        }),
      optionValues: () =>
        root
          .findAllByType("input")
          .filter((node) => String(node.props.id ?? "").endsWith("-options"))
          .map((node) => node.props.value)
    };
  }

  it("does not carry a removal confirmation over to the tool that moves up", async () => {
    const page = await mount([
      { ...tool, name: "first_tool", parameters: [] },
      { ...tool, name: "second_tool", parameters: [] }
    ]);
    await page.click("删除工具", 0);
    await page.click("确认删除");
    expect(page.text()).toContain("second_tool");
    expect(page.text()).not.toContain("first_tool");
    expect(page.text()).not.toContain("删除这个工具？");
  });

  it("shows the options of the parameter that moves up after a removal", async () => {
    const page = await mount([{ ...tool, parameters: [parameter("size", ["s", "m"]), parameter("color", ["red"])] }]);
    expect(page.optionValues()).toEqual(["s, m", "red"]);
    await page.click("删除参数", 0);
    expect(page.optionValues()).toEqual(["red"]);
  });

  it("does not carry a removal confirmation over to a different draft of the same length", async () => {
    const page = await mount([
      { ...tool, name: "first_tool", parameters: [] },
      { ...tool, name: "second_tool", parameters: [] }
    ]);
    await page.click("删除工具", 0);
    expect(page.text()).toContain("删除这个工具？");
    await page.replace([
      { ...tool, name: "other_one", parameters: [] },
      { ...tool, name: "other_two", parameters: [] }
    ]);
    expect(page.text()).toContain("other_one");
    expect(page.text()).not.toContain("删除这个工具？");
  });

  it("keeps a removal confirmation while the tool is edited", async () => {
    const page = await mount([{ ...tool, name: "first_tool", parameters: [parameter("size", ["s"])] }]);
    await page.click("删除工具", 0);
    await page.click("添加参数");
    expect(page.text()).toContain("删除这个工具？");
  });
});
