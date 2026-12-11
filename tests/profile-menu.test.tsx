import { act } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../src/components/LanguageToggle";
import { ProfileMenu } from "../src/components/ProfileMenu";
import * as auth from "../src/lib/auth";
import type { AuthUser } from "../src/lib/auth";

// The signed-in person's profile sits in the voice screen's top-right corner. Administration has no button of its
// own on that screen: an administrator opens it from the profile menu, and nobody else sees it.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function user(role: AuthUser["role"]): AuthUser {
  return { id: role, username: role, displayName: `Rider ${role}`, role, createdAt: 1, lastLoginAt: 1 };
}

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

const buttons = (renderer: ReactTestRenderer) =>
  renderer.root.findAll((node) => node.type === "button").map((node) => text(node));

let renderer: ReactTestRenderer | null = null;

beforeEach(() => {
  vi.stubGlobal("window", Object.assign(globalThis, { addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  vi.stubGlobal("document", { hidden: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const originalConsoleError = console.error;
  vi.spyOn(console, "error").mockImplementation((message: unknown, ...rest: unknown[]) => {
    if (message === "react-test-renderer is deprecated. See https://react.dev/warnings/react-test-renderer") return;
    originalConsoleError(message, ...rest);
  });
  vi.spyOn(auth, "fetchUserMemorySummary").mockResolvedValue({ enabled: true, turnCount: 0, factCount: 0 });
});

afterEach(async () => {
  if (renderer) await act(async () => renderer?.unmount());
  renderer = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mount(role: AuthUser["role"], onOpenAdmin = vi.fn()) {
  await act(async () => {
    renderer = create(
      <LanguageProvider>
        <ProfileMenu user={user(role)} onSignedOut={vi.fn()} onOpenAdmin={onOpenAdmin} />
      </LanguageProvider>
    );
  });
  return { renderer: renderer!, onOpenAdmin };
}

describe("ProfileMenu", () => {
  it("shows who is signed in", async () => {
    const { renderer } = await mount("tester");
    const summary = renderer.root.findByType("summary");
    expect(text(summary)).toContain("Rider tester");
  });

  it("lets an administrator open Administration from the profile", async () => {
    const { renderer, onOpenAdmin } = await mount("admin");
    const admin = renderer.root.findByProps({ className: "profileMenuAdmin" });
    await act(async () => admin.props.onClick());
    expect(onOpenAdmin).toHaveBeenCalledTimes(1);
  });

  it("offers Administration to nobody else", async () => {
    for (const role of ["reviewer", "tester"] as const) {
      const { renderer } = await mount(role);
      expect(renderer.root.findAllByProps({ className: "profileMenuAdmin" })).toHaveLength(0);
      await act(async () => renderer.unmount());
    }
  });

  it("has the account controls: token copy for administrators and reviewers, sign-out for everyone", async () => {
    for (const [role, copies] of [
      ["admin", true],
      ["reviewer", true],
      ["tester", false]
    ] as const) {
      const { renderer } = await mount(role);
      const labels = buttons(renderer);
      expect(labels.some((label) => label.startsWith("复制令牌") || label.startsWith("Copy"))).toBe(copies);
      expect(labels.some((label) => label === "退出登录" || label === "Sign out" || label === "Log out")).toBe(true);
      await act(async () => renderer.unmount());
    }
  });
});
