import { act } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../src/components/LanguageToggle";
import { InvitationWhileSignedIn, readInviteCode } from "../src/components/LoginGate";
import type { AuthUser } from "../src/lib/auth";
import { LANGUAGE_STORAGE_KEY as LANGUAGE } from "../src/lib/i18n";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

const admin: AuthUser = {
  id: "u1",
  username: "henry",
  displayName: "Henry",
  role: "admin",
  createdAt: 0,
  lastLoginAt: 0
};

function storage(values: Record<string, string>) {
  return {
    getItem: (key: string) => values[key] ?? null,
    setItem: (key: string, value: string) => void (values[key] = value),
    removeItem: (key: string) => void delete values[key]
  };
}

describe("an invitation opened while already signed in", () => {
  let renderer: ReactTestRenderer | undefined;

  afterEach(() => {
    renderer?.unmount();
    renderer = undefined;
    vi.unstubAllGlobals();
  });

  function show(onSignedOut = vi.fn(), onContinue = vi.fn()) {
    act(() => {
      renderer = create(
        <LanguageProvider>
          <InvitationWhileSignedIn user={admin} onSignedOut={onSignedOut} onContinue={onContinue} />
        </LanguageProvider>
      );
    });
    return renderer!.root;
  }

  it("says who is signed in and that the invitation needs signing out first", () => {
    vi.stubGlobal("window", { location: { search: "" }, localStorage: storage({ [LANGUAGE]: "en-US" }) });
    const page = show();
    expect(text(page)).toContain("signed in as Henry");
    expect(text(page)).toContain("sign out first");
  });

  it("signs out on the server and then hands over to the sign-up form", async () => {
    const values: Record<string, string> = { [LANGUAGE]: "en-US", "max.authToken": "tok" };
    vi.stubGlobal("window", { location: { search: "", origin: "https://max.example" }, localStorage: storage(values) });
    const fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const onSignedOut = vi.fn();
    const page = show(onSignedOut);
    await act(async () => {
      page.findByType("form").props.onSubmit({ preventDefault() {} });
    });
    expect(onSignedOut).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/auth/logout"), expect.anything());
    expect(values["max.authToken"]).toBeUndefined();
  });

  it("can be set aside to go on as the signed-in account", () => {
    vi.stubGlobal("window", { location: { search: "" }, localStorage: storage({}) });
    const onContinue = vi.fn();
    const page = show(vi.fn(), onContinue);
    const keep = page.find((node) => node.type === "button" && node.props.className === "accountSwitch");
    act(() => keep.props.onClick());
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it("reads the code from the address", () => {
    vi.stubGlobal("window", { location: { search: "?invite=%20inv_abc%20" } });
    expect(readInviteCode()).toBe("inv_abc");
    vi.stubGlobal("window", { location: { search: "" } });
    expect(readInviteCode()).toBe("");
  });
});
