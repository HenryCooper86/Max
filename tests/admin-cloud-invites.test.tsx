// @vitest-environment happy-dom
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CloudInvites } from "../src/components/admin/CloudInvites";
import { LanguageProvider } from "../src/components/LanguageToggle";
import type { ApiResult } from "../src/lib/api-client";
import { cloudInviteApi, type CloudInvite } from "../src/lib/auth";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const invite: CloudInvite = {
  code: "cloud_invite_123456",
  note: "For Sam",
  createdAt: Date.now() - 60_000,
  expiresAt: Date.now() + 86_400_000,
  createdBy: "admin"
};

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
  vi.spyOn(cloudInviteApi, "list").mockResolvedValue({ ok: true, data: { enabled: true, invites: [invite] } });
});

afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

async function mount(onAuthenticationExpired = vi.fn()) {
  await act(async () => {
    renderer = create(
      <LanguageProvider>
        <CloudInvites onAuthenticationExpired={onAuthenticationExpired} />
      </LanguageProvider>
    );
  });
  const press = (label: string) =>
    act(async () => {
      renderer!.root.find((node) => node.type === "button" && text(node) === label).props.onClick();
    });
  return { onAuthenticationExpired, press, page: () => text(renderer!.root) };
}

it("says so when the clipboard write fails instead of claiming the link was copied", async () => {
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) } });
  const { press, page } = await mount();
  await press("复制链接");
  expect(page()).not.toContain("已复制");
  expect(page()).toContain("无法写入剪贴板");
  expect(page()).toContain(`/console?invite=${invite.code}`);
});

it("confirms a copy that worked", async () => {
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
  const { press, page } = await mount();
  await press("复制链接");
  expect(page()).toContain("已复制。");
});

it("reports an expired session when revoking is unauthorized", async () => {
  const failure: ApiResult<{ removed: boolean }> = { ok: false, error: { kind: "unauthorized", message: "no" } };
  vi.spyOn(cloudInviteApi, "revoke").mockResolvedValue(failure);
  const { press, onAuthenticationExpired } = await mount();
  await press("撤销");
  await press("确认撤销");
  expect(onAuthenticationExpired).toHaveBeenCalledOnce();
});

it("shows a failed revoke and keeps the invite listed", async () => {
  const failure: ApiResult<{ removed: boolean }> = { ok: false, error: { kind: "server", message: "Disk full" } };
  vi.spyOn(cloudInviteApi, "revoke").mockResolvedValue(failure);
  const { press, page, onAuthenticationExpired } = await mount();
  await press("撤销");
  await press("确认撤销");
  expect(page()).toContain("Disk full");
  expect(page()).toContain("For Sam");
  expect(onAuthenticationExpired).not.toHaveBeenCalled();
});

it("reports an expired session when loading fails with the unauthorized kind", async () => {
  const failure: ApiResult<{ enabled: boolean; invites: CloudInvite[] }> = {
    ok: false,
    error: { kind: "unauthorized", message: "no" }
  };
  vi.spyOn(cloudInviteApi, "list").mockResolvedValue(failure);
  const { onAuthenticationExpired } = await mount();
  expect(onAuthenticationExpired).toHaveBeenCalledOnce();
});

it("reports an expired session when creating fails with the unauthorized kind", async () => {
  const failure: ApiResult<CloudInvite> = { ok: false, error: { kind: "unauthorized", message: "no" } };
  vi.spyOn(cloudInviteApi, "create").mockResolvedValue(failure);
  const { press, onAuthenticationExpired } = await mount();
  await press("生成 Cloud 邀请链接");
  expect(onAuthenticationExpired).toHaveBeenCalledOnce();
});

it("shows a forbidden answer instead of signing the admin out", async () => {
  const failure: ApiResult<CloudInvite> = {
    ok: false,
    error: { kind: "forbidden", status: 403, message: "Not allowed" }
  };
  vi.spyOn(cloudInviteApi, "create").mockResolvedValue(failure);
  const { press, page, onAuthenticationExpired } = await mount();
  await press("生成 Cloud 邀请链接");
  expect(page()).toContain("Not allowed");
  expect(onAuthenticationExpired).not.toHaveBeenCalled();
});
