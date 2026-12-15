import { act } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountSessionControls } from "../src/components/AccountBar";
import { LanguageProvider } from "../src/components/LanguageToggle";
import * as auth from "../src/lib/auth";
import type { AuthUser } from "../src/lib/auth";
import type { ProfileItem } from "../shared/profile";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const account: AuthUser = { id: "u1", username: "u1", displayName: "U", role: "tester", createdAt: 1, lastLoginAt: 1 };

function item(over: Partial<ProfileItem> & Pick<ProfileItem, "id" | "kind" | "value">): ProfileItem {
  return { said: "", at: 1, source: "said", ...over };
}

const items: ProfileItem[] = [
  item({ id: "n", kind: "name", value: "Sam", said: "my name is Sam" }),
  item({ id: "p1", kind: "place", label: "mom's house", value: "9 Elm St", said: "mom lives at 9 Elm St" }),
  item({ id: "p2", kind: "place", label: "work", value: "5 Oak Ave", said: "I work at 5 Oak Ave" }),
  item({ id: "p3", kind: "place", label: "home", value: "1 Main St", said: "I live at 1 Main St" }),
  item({ id: "w", kind: "person", label: "wife", value: "Alex", source: "learned" }),
  item({ id: "m", kind: "preference", label: "music", value: "jazz" }),
  item({ id: "f", kind: "fact", value: "has a cat" })
];

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

let renderer: ReactTestRenderer | null = null;

beforeEach(() => {
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => (key === "max.ui.language.v1" ? "en-US" : key === "max.authToken" ? "sess_x" : null),
    setItem: vi.fn(),
    removeItem: vi.fn()
  });
  vi.stubGlobal("document", { hidden: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const originalConsoleError = console.error;
  vi.spyOn(console, "error").mockImplementation((message: unknown, ...rest: unknown[]) => {
    if (message === "react-test-renderer is deprecated. See https://react.dev/warnings/react-test-renderer") return;
    originalConsoleError(message, ...rest);
  });
  vi.spyOn(auth, "forgetProfileItem").mockResolvedValue(true);
  vi.spyOn(auth, "forgetUserMemory").mockResolvedValue(true);
  vi.spyOn(auth, "logoutAccount").mockResolvedValue();
});

afterEach(async () => {
  if (renderer) await act(async () => renderer?.unmount());
  renderer = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mount(memory: Partial<auth.UserMemorySummary> | null) {
  vi.spyOn(auth, "fetchUserMemorySummary").mockResolvedValue(
    memory ? { enabled: true, turnCount: 2, factCount: 1, ...memory } : null
  );
  await act(async () => {
    renderer = create(
      <LanguageProvider>
        <AccountSessionControls user={account} onSignedOut={vi.fn()} />
      </LanguageProvider>
    );
  });
  await flush();
}

const forgetButtons = () =>
  renderer!.root.findAll(
    (node) => node.type === "button" && String(node.props["aria-label"] ?? "").includes("orget: ")
  );
const forgetFor = (value: string) =>
  renderer!.root.find((n) => n.type === "button" && n.props["aria-label"]?.endsWith(`: ${value}`));

describe("profile list in the account controls", () => {
  it("groups items, puts home and work first, and shows words and the learned badge", async () => {
    await mount({ items });
    const all = text(renderer!.root);
    const headings = renderer!.root.findAllByType("h4").map(text);
    expect(headings).toEqual(["Name", "Places", "People", "Preferences", "Other things you told Max"]);
    expect(renderer!.root.findByType("h3").children.join("")).toContain("What");
    const values = renderer!.root
      .findAllByType("strong")
      .map(text)
      .filter((v) => v !== "U");
    expect(values).toEqual(["Sam", "1 Main St", "5 Oak Ave", "9 Elm St", "Alex", "jazz", "has a cat"]);
    expect(all).toContain("Home");
    expect(all).toContain("mom's house");
    expect(all).toContain("You said: my name is Sam");
    const badges = renderer!.root.findAll((n) => n.props.className === "accountProfileBadge");
    expect(badges).toHaveLength(1);
    expect(badges[0]?.props.title).toBe("Picked up from a conversation");
  });

  it("tells how to teach Max when there is nothing yet, and shows nothing for an old server", async () => {
    await mount({ items: [] });
    expect(text(renderer!.root)).toContain("Say 'My name is…' or 'My home is at…'");
    await act(async () => renderer?.unmount());
    renderer = null;
    await mount({});
    expect(renderer!.root.findAllByType("h3")).toHaveLength(0);
    await act(async () => renderer?.unmount());
    renderer = null;
    await mount(null);
    expect(renderer!.root.findAllByType("h3")).toHaveLength(0);
  });

  it("arms, then confirms, then removes one item and says so", async () => {
    await mount({ items });
    await act(async () => forgetFor("jazz").props.onClick());
    expect(auth.forgetProfileItem).not.toHaveBeenCalled();
    expect(text(forgetFor("jazz"))).toBe("Confirm forget?");
    await act(async () => forgetFor("jazz").props.onClick());
    await flush();
    expect(auth.forgetProfileItem).toHaveBeenCalledWith("m");
    expect(text(renderer!.root)).not.toContain("jazz");
    expect(forgetButtons()).toHaveLength(items.length - 1);
    const notice = renderer!.root.find((n) => n.type === "p" && text(n) === "Forgotten ✓");
    expect(notice.props.role).toBe("status");
  });

  it("keeps the item and raises an alert when forgetting fails", async () => {
    vi.mocked(auth.forgetProfileItem).mockResolvedValueOnce(false);
    await mount({ items });
    await act(async () => forgetFor("Sam").props.onClick());
    await act(async () => forgetFor("Sam").props.onClick());
    await flush();
    expect(text(renderer!.root)).toContain("Sam");
    const notice = renderer!.root.find((n) => n.type === "p" && text(n) === "Could not forget that");
    expect(notice.props.role).toBe("alert");
  });

  it("disarms after four seconds without deleting", async () => {
    vi.useFakeTimers();
    try {
      await mount({ items });
      await act(async () => forgetFor("jazz").props.onClick());
      act(() => {
        vi.advanceTimersByTime(4000);
      });
      expect(text(forgetFor("jazz"))).toBe("Forget");
      expect(auth.forgetProfileItem).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("empties the list when everything is cleared", async () => {
    await mount({ items });
    const clear = () =>
      renderer!.root.find(
        (n) => n.type === "button" && String(n.props.className).includes("danger") && !n.props["aria-label"]
      );
    await act(async () => clear().props.onClick());
    await act(async () => clear().props.onClick());
    await flush();
    expect(forgetButtons()).toHaveLength(0);
    expect(text(renderer!.root)).toContain("Say 'My name is…'");
  });
});
