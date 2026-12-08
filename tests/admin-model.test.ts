import { afterEach, describe, expect, it, vi } from "vitest";
import type { TesterSessionSummary, TesterStats } from "../shared/agent";
import {
  allowedAdminSections,
  allowedTestingSections,
  adminStatusAfterFailure,
  corpusIssueCount,
  formatAdminRelativeTime,
  formatInviteExpiry,
  INVITE_EXPIRING_SOON_MS,
  mergeAdminSessions,
  normalizeAdminSection,
  surfaceAfterAuthentication
} from "../src/components/admin/admin-model";

function tester(overrides: Partial<TesterStats> = {}): TesterStats {
  return {
    testerKey: "tester-key",
    testerId: "rider",
    ipAddress: "127.0.0.1",
    region: "local",
    activeSessions: 0,
    totalSessions: 0,
    totalSessionMs: 0,
    audioUpBytes: 0,
    audioDownBytes: 0,
    controlDownBytes: 0,
    micFrames: 0,
    serverEvents: 0,
    latencySamples: 0,
    avgLatencyMs: 0,
    p95LatencyMs: 0,
    errorEvents: 0,
    ttsFallbacks: 0,
    qualityCounts: { pass: 0, watch: 0, fail: 0 },
    lastSeenAt: 0,
    recentTurns: [],
    ...overrides
  };
}

function session(sessionId: string, endedAt: number): TesterSessionSummary {
  return {
    sessionId,
    testerKey: "tester-key",
    testerId: "rider",
    ipAddress: "127.0.0.1",
    region: "local",
    campaignId: "campaign",
    campaignName: "Campaign",
    testCaseId: "case",
    testCaseName: "Case",
    appVersion: "0.1.0",
    gitCommit: "local",
    deviceLabel: "browser",
    browserLanguage: "zh-CN",
    networkType: "wifi",
    platform: "web",
    startedAt: endedAt - 1_000,
    endedAt,
    durationMs: 1_000,
    audioUpBytes: 0,
    audioDownBytes: 0,
    controlDownBytes: 0,
    micFrames: 0,
    serverEvents: 0,
    latencySamples: 0,
    avgLatencyMs: 0,
    p95LatencyMs: 0,
    errorEvents: 0,
    ttsFallbacks: 0,
    quality: "pass",
    validity: { status: "valid", detail: "", reasons: [] },
    flags: [],
    notes: "",
    policyVersion: "policy-v1",
    evidenceHash: "digest",
    evidenceIntegrity: "verified",
    capturedEvaluation: { testCaseId: "case", testCaseName: "Case", score: 100, quality: "pass", checks: [] },
    capturedValidity: { status: "valid", detail: "", reasons: [] },
    audioQuality: { droppedFrames: 0, outgoingFps: 0, jitterMs: 0, clippingPct: 0, silencePct: 0 },
    evaluation: { testCaseId: "case", testCaseName: "Case", score: 100, quality: "pass", checks: [] },
    turns: []
  };
}

describe("Admin navigation permissions", () => {
  it("shows only role-authorized workspace sections", () => {
    expect(allowedAdminSections("tester")).toEqual([]);
    expect(allowedAdminSections("reviewer")).toEqual([]);
    expect(allowedAdminSections("admin")).toEqual(["overview", "studio", "flow", "accounts", "audit"]);
    expect(normalizeAdminSection("accounts", "reviewer")).toBe("overview");
    expect(allowedTestingSections("tester")).toEqual(["overview", "plans", "evidence"]);
    expect(allowedTestingSections("reviewer")).toEqual([
      "overview",
      "plans",
      "evidence",
      "quality",
      "releases",
      "diagnostics",
      "policies"
    ]);
    expect(allowedTestingSections("admin")).toEqual(allowedTestingSections("reviewer"));
  });

  it("returns to the login flow when authentication is lost", () => {
    expect(surfaceAfterAuthentication("admin", false)).toBe("voice");
    expect(surfaceAfterAuthentication("admin", true)).toBe("admin");
  });
});

describe("Admin derived data", () => {
  it("distinguishes an empty load failure from stale previously loaded data", () => {
    expect(adminStatusAfterFailure(false)).toBe("error");
    expect(adminStatusAfterFailure(true)).toBe("stale");
  });

  it("counts issues across the full server aggregate instead of the loaded page", () => {
    expect(
      corpusIssueCount([
        tester({ qualityCounts: { pass: 120, watch: 4, fail: 2 } }),
        tester({ testerKey: "second", qualityCounts: { pass: 80, watch: 3, fail: 1 } })
      ])
    ).toBe(10);
  });

  it("keeps an externally selected detail through the next first-page refresh", () => {
    const external = session("external", 30);
    const merged = mergeAdminSessions([external, session("old", 10)], [session("new", 40), session("old", 50)]);

    expect(merged.map((item) => [item.sessionId, item.endedAt])).toEqual([
      ["old", 50],
      ["new", 40],
      ["external", 30]
    ]);
  });
});

describe("formatAdminRelativeTime", () => {
  afterEach(() => vi.useRealTimers());

  it("never shows 60 minutes where an hour is due", () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 6, 1, 12, 0, 0));
    const ago = (ms: number) => Date.now() - ms;
    expect(formatAdminRelativeTime(ago(59.5 * 60_000), "en-US")).toBe("59 min ago");
    expect(formatAdminRelativeTime(ago(60 * 60_000), "en-US")).toBe("1 hr ago");
    expect(formatAdminRelativeTime(ago(23.5 * 3_600_000), "en-US")).toBe("23 hr ago");
    expect(formatAdminRelativeTime(ago(2 * 86_400_000), "zh-CN")).toBe("2 天前");
    expect(formatAdminRelativeTime(ago(5_000), "zh-CN")).toBe("刚刚");
    expect(formatAdminRelativeTime(0)).toBe("—");
  });
});

describe("formatInviteExpiry", () => {
  afterEach(() => vi.useRealTimers());

  it("includes the year and a countdown in both languages", () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 6, 1, 12, 0, 0));
    const in2Days = Date.now() + 2 * 86_400_000;
    expect(formatInviteExpiry(in2Days, "en-US")).toMatch(/2026.*\(in 2 day\)$/);
    expect(formatInviteExpiry(in2Days, "zh-CN")).toMatch(/2026.*（2 天后过期）$/);
    expect(formatInviteExpiry(Date.now() - 1000, "en-US")).toMatch(/^expired .*2026/);
    expect(formatInviteExpiry(0, "en-US")).toBe("—");
    expect(INVITE_EXPIRING_SOON_MS).toBe(2 * 86_400_000);
  });
});
