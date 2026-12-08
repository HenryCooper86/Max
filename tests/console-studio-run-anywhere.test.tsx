// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_STUDIO } from "../shared/cloud-studio";
import { LanguageProvider } from "../src/components/LanguageToggle";
import { InstallTab } from "../src/console/studio/InstallTab";
import { SCENARIOS } from "../src/console/studio/run-anywhere";
import type { StudioTabProps } from "../src/console/studio/types";
import { LANGUAGE_STORAGE_KEY } from "../src/lib/i18n";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ORIGIN = "https://max.example.net";
const PUBLIC_ID = "pub_0123456789abcdef01234567";
const SECRET = "sk-secret-123";

let host: HTMLDivElement;
let root: Root | undefined;
const goTo = vi.fn();

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "en-US");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  goTo.mockClear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 404 }))
  );
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function props(): StudioTabProps {
  return {
    project: { id: "p1", publicId: PUBLIC_ID, studio: DEFAULT_STUDIO },
    savedProject: { id: "p1", publicId: PUBLIC_ID, studio: DEFAULT_STUDIO },
    draft: {
      name: "Shop",
      backend: "openai",
      modelKey: SECRET,
      tracesHeaders: "",
      assistantName: "Ava",
      instructions: "Help.",
      greeting: "Hi",
      studio: structuredClone(DEFAULT_STUDIO)
    },
    dirty: false,
    origin: ORIGIN,
    updateStudio: () => undefined,
    goTo
  } as unknown as StudioTabProps;
}

const render = (node: ReactNode) =>
  act(async () => {
    root!.render(<LanguageProvider>{node}</LanguageProvider>);
  });
const click = (element: Element) =>
  act(async () => {
    (element as HTMLElement).click();
  });
const type = (element: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
const blur = (element: HTMLElement) =>
  act(async () => {
    element.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
const radio = (scenario: string) => host.querySelector<HTMLInputElement>(`input[type="radio"][value="${scenario}"]`)!;
const choose = (scenario: string) => click(radio(scenario));
const button = (text: string) =>
  [...host.querySelectorAll("button")].find((entry) => entry.textContent?.includes(text))!;
const text = () => host.textContent ?? "";
const hasHostToggle = () => /Who runs the voice\?/.test(text()) && !!host.querySelector('input[value="cloud"]');

describe("Where it runs", () => {
  it("starts on the website and keeps the embed content", async () => {
    await render(<InstallTab {...props()} />);
    expect(text()).toContain("Where will your agent run?");
    expect(radio("website").checked).toBe(true);
    expect(text()).toContain(`data-project="${PUBLIC_ID}"`);
    expect(text()).toContain("Easiest: paste one line");
  });

  it("shows the right sections for each scenario", async () => {
    await render(<InstallTab {...props()} />);
    for (const scenario of SCENARIOS.map((entry) => entry.id).filter((id) => id !== "website")) {
      await choose(scenario);
      const hosts = SCENARIOS.find((entry) => entry.id === scenario)!.hosts;
      expect(text()).toContain("Your files");
      expect(text()).toContain("Steps");
      expect(text()).toContain("Voice words, in plain language");
      expect(hasHostToggle()).toBe(hosts.length > 1);
      expect(text().includes("Your hardware")).toBe(scenario === "board" || scenario === "mcu");
      expect(text().includes("Phone provider")).toBe(scenario === "phone");
      expect(text()).not.toContain("mpk_");
      expect(text()).not.toContain(SECRET);
    }
    await choose("phone");
    expect(text()).toContain("Phone calls need your own relay today.");
    expect(text()).toContain("Twilio");
    await choose("app");
    expect(text()).toContain("This project uses:");
    expect(text()).not.toContain("Help me choose");
    await click(button("Change it on the Agent tab"));
    expect(goTo).toHaveBeenCalledWith("agent");
    await click(radio("self"));
    expect(text()).toContain("Help me choose");
    expect(text()).toContain("Live voice");
    expect(text()).toContain("On my own hardware");
    await choose("website");
    expect(text()).toContain(`data-project="${PUBLIC_ID}"`);
    expect(text()).not.toContain(SECRET);
  });

  it("remembers the scenario per project", async () => {
    await render(<InstallTab {...props()} />);
    await choose("board");
    await act(async () => root!.unmount());
    root = createRoot(host);
    await render(<InstallTab {...props()} />);
    expect(radio("board").checked).toBe(true);
  });

  it("applies Help me choose", async () => {
    await render(<InstallTab {...props()} />);
    await choose("server");
    const offlineYes = host.querySelector<HTMLInputElement>('input[name$="q-offline"]')!;
    await click(offlineYes);
    await click(button("Use this"));
    expect(radio("offline").checked).toBe(true);
    expect(text()).toContain("fully offline");
  });

  it("changes the board command from the hardware answers", async () => {
    await render(<InstallTab {...props()} />);
    await choose("board");
    expect(text()).toContain("--aec no");
    const yes = host.querySelector<HTMLInputElement>('input[name$="-aec"]')!;
    await click(yes);
    expect(text()).toContain("--aec yes");
    expect(text()).not.toContain(SECRET);
  });

  it("opens the glossary from a What's this link", async () => {
    await render(<InstallTab {...props()} />);
    await choose("board");
    const details = [...host.querySelectorAll("details")].find((entry) =>
      entry.textContent?.includes("Voice words, in plain language")
    )!;
    expect(details.open).toBe(false);
    await click(button("What's this?"));
    expect(details.open).toBe(true);
    expect(details.querySelector("dt")).toBeTruthy();
  });

  it("downloads a file through an object URL, and revokes it after the download started", async () => {
    const create = vi.fn(() => "blob:test");
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    await render(<InstallTab {...props()} />);
    await choose("board");
    const later: { run: () => void; delay: number | undefined }[] = [];
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, delay?: number) => {
      if (delay === 1000) later.push({ run, delay });
      return real(run, delay);
    }) as typeof setTimeout);
    await click(button("Download"));
    expect(create).toHaveBeenCalledTimes(1);
    expect(revoke).not.toHaveBeenCalled();
    expect(later).toHaveLength(1);
    later[0]!.run();
    expect(revoke).toHaveBeenCalledWith("blob:test");
  });

  it("downloads .env as env.txt and says to rename it", async () => {
    const names: string[] = [];
    Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => undefined });
    const click_ = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      names.push(this.download);
    };
    try {
      await render(<InstallTab {...props()} />);
      await choose("board");
      await click(host.querySelector<HTMLInputElement>('input[name$="-host"][value="self"]')!);
      expect(text()).toContain("Rename it to .env");
      const heading = [...host.querySelectorAll("h4")].find((entry) => entry.textContent === ".env")!;
      const download = [...heading.closest(".cxsRunFile")!.querySelectorAll("button")].find((entry) =>
        entry.textContent?.includes("Download")
      )!;
      await click(download);
      expect(names).toContain("env.txt");
    } finally {
      HTMLAnchorElement.prototype.click = click_;
    }
  });

  it("lets you clear the microphones box and type a number", async () => {
    await render(<InstallTab {...props()} />);
    await choose("board");
    const input = host.querySelector<HTMLInputElement>('input[type="number"]')!;
    await type(input, "");
    expect(input.value).toBe("");
    await type(input, "4");
    expect(input.value).toBe("4");
    expect(text()).toContain("--microphones 4");
    await type(input, "40");
    await blur(input);
    expect(input.value).toBe("8");
    expect(text()).toContain("--microphones 8");
  });

  it("starts a self-hosted engine on the project's own backend", async () => {
    const base = props();
    await render(<InstallTab {...base} draft={{ ...base.draft, backend: "gemini" }} />);
    await choose("server");
    expect(host.querySelector<HTMLInputElement>('input[name$="-engine"][value="gemini"]')!.checked).toBe(true);
  });

  it("ties the What's this links to the glossary", async () => {
    await render(<InstallTab {...props()} />);
    await choose("board");
    const link = button("What's this?");
    const details = [...host.querySelectorAll("details")].find((entry) =>
      entry.textContent?.includes("Voice words, in plain language")
    )!;
    expect(link.getAttribute("aria-controls")).toBe(details.id);
    expect(link.getAttribute("aria-expanded")).toBe("false");
    await click(link);
    expect(button("What's this?").getAttribute("aria-expanded")).toBe("true");
  });
});
