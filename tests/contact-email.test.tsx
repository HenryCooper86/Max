// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../src/components/LanguageToggle";
import { PricingPage } from "../src/landing/PricingPage";
import { resetContactEmail } from "../src/lib/contact";
import { LANGUAGE_STORAGE_KEY } from "../src/lib/i18n";
import { REPOSITORY_URL } from "../src/lib/routes";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("the contact address in the web app", () => {
  let root: Root | undefined;
  let host: HTMLElement | undefined;
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    root = undefined;
    vi.unstubAllGlobals();
    resetContactEmail();
  });

  async function renderPricing(health: Record<string, unknown>) {
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, "en-US");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(health), { headers: { "content-type": "application/json" } }))
    );
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <LanguageProvider>
          <PricingPage />
        </LanguageProvider>
      );
    });
    // Let /health answer and the page take the address.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return host;
  }

  const linkOf = (page: HTMLElement, label: string) =>
    [...page.querySelectorAll("a")].find((anchor) => anchor.textContent === label)?.getAttribute("href");

  it("mails the relay's address from the plans and names it in the answers", async () => {
    const page = await renderPricing({ ok: true, contact: "help@acme.example" });
    expect(linkOf(page, "Request an invite")).toBe("mailto:help@acme.example?subject=Max%20Cloud%20invitation");
    expect(linkOf(page, "Talk to us")).toBe("mailto:help@acme.example?subject=Max%20Enterprise");
    expect(page.textContent).toContain("email help@acme.example for an invite");
  });

  it("shows no address at all when the relay has none", async () => {
    const page = await renderPricing({ ok: true });
    expect(linkOf(page, "Request an invite")).toBe(`${REPOSITORY_URL}/issues`);
    expect(page.textContent).toContain("ask for an invite");
    expect(page.innerHTML).not.toMatch(/mailto:|@[\w-]+\.[a-z]/);
  });
});
