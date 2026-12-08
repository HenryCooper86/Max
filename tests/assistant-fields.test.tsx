import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IdentityFields, LookFields, type LogoControls } from "../src/components/studio/AssistantFields";
import { emptyDraft, type AssistantDraft } from "../src/lib/assistant-config";
import { STUDIO_LOGO_MAX_BYTES } from "../src/lib/studio-api";
import { BuildPage } from "../src/landing/BuildPage";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let renderer: ReactTestRenderer | null = null;
afterEach(() => {
  renderer?.unmount();
  renderer = null;
  vi.unstubAllGlobals();
});

const noop = () => undefined;
const logo = (overrides: Partial<LogoControls> = {}): LogoControls => ({
  onPick: noop,
  onRemove: noop,
  ...overrides
});

function lookMarkup(draft: AssistantDraft, controls: LogoControls) {
  return renderToStaticMarkup(<LookFields draft={draft} onChange={noop} errors={{}} logo={controls} />);
}

describe("logo field", () => {
  it("names a stored logo path and offers to remove it when there is no preview", () => {
    const html = lookMarkup(emptyDraft("zh-CN"), logo({ path: "./brand.svg" }));
    expect(html).toContain("./brand.svg");
    expect(html).not.toContain("设备标志</span>");
    expect(html).toContain("改回设备标志");
  });

  it("offers no remove button for the device's own mark", () => {
    const html = lookMarkup(emptyDraft("zh-CN"), logo());
    expect(html).toContain("设备标志</span>");
    expect(html).not.toContain("改回设备标志");
  });

  it("derives the size hint from the upload limit", () => {
    expect(lookMarkup(emptyDraft("zh-CN"), logo())).toContain(`最大 ${STUDIO_LOGO_MAX_BYTES / 1024} KB`);
  });
});

describe("configurator logo after a refresh", () => {
  it("still shows the stored logo path with a way to remove it", () => {
    const values = new Map<string, string>();
    values.set(
      "max.build.draft.v1",
      JSON.stringify({
        config: { name: "Max", device: "motorcycle-helmet", languages: ["en"], logo: "./brand.svg" },
        step: 2
      })
    );
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => void values.set(key, value),
        removeItem: (key: string) => void values.delete(key)
      }
    });
    const html = renderToStaticMarkup(<BuildPage />);
    expect(html).toContain("./brand.svg");
    expect(html).toContain("改回设备标志");
  });
});

describe("language chips", () => {
  it("shows a chip for a code outside the built-in list and lets it be turned off", () => {
    const draft = { ...emptyDraft("zh-CN"), languages: ["en", "nl", "sv"] };
    const onChange = vi.fn();
    act(() => {
      renderer = create(<IdentityFields draft={draft} onChange={onChange} errors={{}} />);
    });
    const chips = renderer!.root.findAll((node) => node.type === "button" && node.props["aria-pressed"] !== undefined);
    const nl = chips.find((node) => node.children.includes("nl"));
    expect(nl).toBeDefined();
    expect(chips.some((node) => node.children.includes("sv"))).toBe(true);
    act(() => nl!.props.onClick());
    expect(onChange).toHaveBeenCalledWith({ languages: ["en", "sv"] });
  });
});
