// @vitest-environment happy-dom
// The public site's header: the menu that takes the nav's place where it does
// not fit, a link such as /#studio that scrolls once the page's chunk has
// arrived, and the not-found page.
import { readFileSync } from "node:fs";
import path from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PublicSite } from "../src/landing/PublicSite";
import { LANGUAGE_STORAGE_KEY } from "../src/lib/i18n";

/** Holds the pricing page's chunk back until a test lets it arrive. */
const chunk = vi.hoisted(() => Promise.withResolvers<void>());
vi.mock("../src/landing/PricingPage", async (original) => {
  await chunk.promise;
  return original();
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root | undefined;

beforeEach(() => {
  localStorage.clear();
  window.location.hash = "";
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({}))
  );
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host.remove();
  vi.unstubAllGlobals();
});

const render = (node: React.ReactNode) =>
  act(async () => {
    root!.render(node);
  });
/** Lets the page's lazily loaded chunk arrive. */
const settle = async (until: () => boolean) => {
  for (let attempt = 0; attempt < 100 && !until(); attempt += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
};
const menuButton = () => host.querySelector<HTMLButtonElement>(".siteMenuButton")!;
const nav = () => host.querySelector<HTMLElement>(".siteNav")!;
const press = (key: string) =>
  act(async () => {
    document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });

describe("the header menu", () => {
  it("is a disclosure button for the nav, named in both languages, at least 44px", async () => {
    await render(<PublicSite view="notFound" />);
    expect(menuButton().getAttribute("aria-label")).toBe("菜单");
    expect(menuButton().getAttribute("aria-expanded")).toBe("false");
    expect(menuButton().getAttribute("aria-controls")).toBe(nav().id);
    expect(nav().id).not.toBe("");
    expect(nav().hasAttribute("data-open")).toBe(false);

    await act(async () =>
      host.querySelector<HTMLButtonElement>(".languageToggle button[aria-pressed='false']")!.click()
    );
    expect(menuButton().getAttribute("aria-label")).toBe("Menu");

    // The size is the stylesheet's; happy-dom has no layout to measure.
    const css = readFileSync(path.join(__dirname, "..", "src", "styles.css"), "utf8");
    expect(css).toMatch(/\.siteMenuButton \{[^}]*width: 44px;[^}]*height: 44px;/);
  });

  it("opens and closes with the button", async () => {
    await render(<PublicSite view="notFound" />);
    await act(async () => menuButton().click());
    expect(menuButton().getAttribute("aria-expanded")).toBe("true");
    expect(nav().hasAttribute("data-open")).toBe(true);
    await act(async () => menuButton().click());
    expect(menuButton().getAttribute("aria-expanded")).toBe("false");
  });

  it("closes on Escape and gives the focus back to the button", async () => {
    await render(<PublicSite view="notFound" />);
    await act(async () => menuButton().click());
    nav().querySelector<HTMLAnchorElement>("a")!.focus();
    await press("Escape");
    expect(menuButton().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(menuButton());
  });

  it("closes when a link in it is chosen", async () => {
    await render(<PublicSite view="notFound" />);
    await act(async () => menuButton().click());
    const link = nav().querySelector<HTMLAnchorElement>("a")!;
    link.addEventListener("click", (event) => event.preventDefault());
    await act(async () => link.click());
    expect(menuButton().getAttribute("aria-expanded")).toBe("false");
  });

  it("closes on a press outside the header, not on one inside it", async () => {
    await render(<PublicSite view="notFound" />);
    await act(async () => menuButton().click());
    await act(async () => {
      nav().dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(menuButton().getAttribute("aria-expanded")).toBe("true");
    await act(async () => {
      host.querySelector("main")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(menuButton().getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps the language toggle and the sign-in link outside the menu", async () => {
    await render(<PublicSite view="notFound" />);
    expect(nav().querySelector(".languageToggle, .siteButton")).toBeNull();
    expect(host.querySelector(".siteHeaderActions .languageToggle")).not.toBeNull();
    expect(host.querySelector(".siteHeaderActions a.siteButton")).not.toBeNull();
  });
});

describe("a link to a section", () => {
  it("scrolls when the page's chunk has arrived, not before, below the sticky header", async () => {
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    window.location.hash = "#main";
    await render(<PublicSite view="pricing" />);
    // The fallback is up and the page is not: nothing to scroll to yet.
    expect(host.querySelector(".sitePageFallback")).not.toBeNull();
    expect(scrollTo).not.toHaveBeenCalled();
    chunk.resolve();
    await settle(() => host.querySelector(".sitePageFallback") === null);
    expect(host.querySelector(".pricingPage")).not.toBeNull();
    expect(scrollTo).toHaveBeenCalled();
    expect(scrollTo.mock.calls[0]![0]).toMatchObject({ behavior: "auto" });
  });

  it("shows the page for a link whose section is not valid", async () => {
    window.location.hash = "#%";
    chunk.resolve();
    await render(<PublicSite view="pricing" />);
    await settle(() => host.querySelector(".pricingPage") !== null);
    expect(host.querySelector(".pricingPage")).not.toBeNull();
  });

  it("does nothing without a hash", async () => {
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    chunk.resolve();
    await render(<PublicSite view="pricing" />);
    await settle(() => host.querySelector(".sitePageFallback") === null);
    expect(scrollTo).not.toHaveBeenCalled();
  });
});

describe("the not-found page", () => {
  it("says so and links home, in both languages", async () => {
    await render(<PublicSite view="notFound" />);
    expect(host.querySelector("h1")!.textContent).toBe("找不到这个页面");
    expect(host.querySelector(".notFoundPage a")!.getAttribute("href")).toBe("/");
    expect(host.querySelector(".notFoundPage a")!.textContent).toBe("回到首页");
    expect(document.title).toBe("找不到页面 · Max");

    localStorage.setItem(LANGUAGE_STORAGE_KEY, "en-US");
    await act(async () => root?.unmount());
    root = createRoot(host);
    await render(<PublicSite view="notFound" />);
    expect(host.querySelector("h1")!.textContent).toBe("Page not found");
    expect(host.querySelector(".notFoundPage a")!.textContent).toBe("Back to the home page");
    expect(document.title).toBe("Page not found · Max");
  });
});
