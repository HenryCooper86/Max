import { act, useState, type ReactElement } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TesterSessionSummary, TesterStats, TestingStats } from "../shared/agent";
import {
  TESTING_CAMPAIGNS,
  TESTING_TEST_CASES,
  type TestingOperationsSnapshot,
  type TestingPolicy,
  type TestingReview,
  type TestingRun
} from "../shared/testing";
import { QualityOverview } from "../src/components/admin/QualityOverview";
import { OperationsWorkspace } from "../src/components/admin/OperationsWorkspace";
import { LanguageProvider } from "../src/components/LanguageToggle";
import { EvidenceWorkspace } from "../src/components/admin/EvidenceWorkspace";
import type { HelmetAgent } from "../src/hooks/useHelmetAgent";
import type { AuthUser } from "../src/lib/auth";
import { useAdminTestingData, type AdminTestingData } from "../src/components/admin/useAdminTestingData";
import { testingApi } from "../src/lib/testing-api";
import { getTestingReview, resetTestingStore, upsertTestingReview } from "../server/testing-store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal("window", globalThis);

const SEARCH_PLACEHOLDER = "转写、用例、设备或备注…";
const NOTES_PLACEHOLDER = "复现上下文、设备条件和调查记录…";

const campaign = TESTING_CAMPAIGNS[0];
const testCase = TESTING_TEST_CASES.find((item) => item.campaignId === campaign.id) ?? TESTING_TEST_CASES[0];

function user(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: "admin",
    username: "admin",
    displayName: "管理员",
    role: "admin",
    createdAt: 1,
    lastLoginAt: 1,
    ...overrides
  };
}

function tester(testerKey: string, testerId: string, qualityCounts: TesterStats["qualityCounts"]): TesterStats {
  return {
    testerKey,
    testerId,
    ipAddress: "127.0.0.1",
    region: "华东",
    activeSessions: 0,
    totalSessions: qualityCounts.pass + qualityCounts.watch + qualityCounts.fail,
    totalSessionMs: 1_000,
    audioUpBytes: 100,
    audioDownBytes: 200,
    controlDownBytes: 10,
    micFrames: 1,
    serverEvents: 1,
    latencySamples: 1,
    avgLatencyMs: 120,
    p95LatencyMs: 180,
    errorEvents: 0,
    ttsFallbacks: 0,
    qualityCounts,
    lastSeenAt: 100,
    recentTurns: []
  };
}

function session(
  sessionId: string,
  testerKey: string,
  testerId: string,
  quality: "pass" | "watch" | "fail",
  notes: string
): TesterSessionSummary {
  return {
    sessionId,
    testerKey,
    testerId,
    ipAddress: "127.0.0.1",
    region: "华东",
    campaignId: campaign.id,
    campaignName: campaign.name,
    testCaseId: testCase.id,
    testCaseName: `${testerId}目标用例`,
    appVersion: "0.1.0",
    gitCommit: "abcdef123456",
    deviceLabel: "浏览器",
    browserLanguage: "zh-CN",
    networkType: "wifi",
    platform: "web",
    startedAt: 100,
    endedAt: quality === "fail" ? 300 : 200,
    durationMs: 1_000,
    audioUpBytes: 100,
    audioDownBytes: 200,
    controlDownBytes: 10,
    micFrames: 1,
    serverEvents: 1,
    latencySamples: 1,
    avgLatencyMs: 120,
    p95LatencyMs: 180,
    errorEvents: 0,
    ttsFallbacks: 0,
    quality,
    validity: { status: "valid", reasons: [], detail: "有效证据" },
    flags: quality === "pass" ? [] : ["需要复核"],
    notes,
    policyVersion: "policy-v1",
    evidenceHash: "abcdef1234567890",
    evidenceIntegrity: "verified",
    capturedEvaluation: {
      testCaseId: testCase.id,
      testCaseName: testCase.name,
      score: quality === "pass" ? 100 : 20,
      quality,
      checks: []
    },
    capturedValidity: { status: "valid", reasons: [], detail: "有效证据" },
    audioQuality: { droppedFrames: 0, outgoingFps: 50, jitterMs: 0, clippingPct: 0, silencePct: 0 },
    evaluation: {
      testCaseId: testCase.id,
      testCaseName: testCase.name,
      score: quality === "pass" ? 100 : 20,
      quality,
      checks: []
    },
    turns: []
  };
}

function testing(users: TesterStats[], sessions: TesterSessionSummary[]): TestingStats {
  return {
    windowMinutes: 30,
    catalog: { campaigns: TESTING_CAMPAIGNS, testCases: TESTING_TEST_CASES, goldenReplays: [] },
    history: {
      persistent: true,
      maxSessions: 1_000,
      maxTranscriptTurnsPerTester: 100,
      maxTranscriptTurnsPerSession: 100
    },
    totals: {
      activeTestSessions: 0,
      totalTestSessions: sessions.length,
      audioUpBytes: 100,
      audioDownBytes: 200,
      controlDownBytes: 10,
      avgLatencyMs: 120,
      p95LatencyMs: 180,
      errorEvents: 0,
      ttsFallbacks: 0,
      validTestSessions: sessions.length,
      invalidTestSessions: 0
    },
    releaseGate: {
      status: "pass",
      build: "abcdef123456",
      generatedAt: 1,
      criteria: {
        minValidSessionsPerRequiredCase: 1,
        maxFailSessions: 0,
        maxWatchSessions: 0,
        maxInvalidSessions: 0,
        maxP95LatencyMs: 500,
        minStandardSessions: 1,
        minSafetyCriticalSessions: 1,
        requiredPlatforms: ["web"]
      },
      requiredTestCaseIds: [testCase.id],
      validSessions: sessions.length,
      invalidSessions: 0,
      failSessions: users.reduce((sum, item) => sum + item.qualityCounts.fail, 0),
      watchSessions: users.reduce((sum, item) => sum + item.qualityCounts.watch, 0),
      p95LatencyMs: 180,
      cases: [],
      blockers: [],
      warnings: []
    },
    regression: {
      status: "insufficient",
      current: {
        build: "abcdef123456",
        sessions: sessions.length,
        validSessions: sessions.length,
        invalidSessions: 0,
        failSessions: 0,
        watchSessions: 0,
        p95LatencyMs: 180,
        avgScore: 100,
        ttsFallbackRatePct: 0,
        failRatePct: 0,
        latestAt: 1,
        cohorts: 1
      },
      findings: [],
      cohorts: [],
      baselineSource: "none"
    },
    users,
    sessions,
    timeline: []
  };
}

function agent(): HelmetAgent {
  return {
    testerId: "current",
    testerRegion: "华东",
    testingCampaignId: campaign.id,
    testingTestCaseId: testCase.id,
    health: {
      build: { gitCommit: "abcdef123456" },
      metrics: { activeSessions: 0 }
    },
    refreshHealth: vi.fn().mockResolvedValue(undefined),
    setTesterId: vi.fn(),
    setTestingCampaignId: vi.fn(),
    setTestingTestCaseId: vi.fn()
  } as unknown as HelmetAgent;
}

function data(sessions: TesterSessionSummary[], users: TesterStats[]): AdminTestingData {
  const byId = Object.fromEntries(sessions.map((item) => [item.sessionId, item]));
  return {
    testing: testing(users, sessions),
    sessions,
    sessionDetails: byId,
    operations: null,
    policies: [],
    runs: [],
    nextCursor: undefined,
    sessionTotal: sessions.length,
    status: "ready",
    error: null,
    lastSyncedAt: 1,
    // The fixture models an already-loaded page: when a server filter
    // (tester/quality/build/platform/review) activates the server-owned list,
    // propagate the loaded sessions as the server's match so selections stay
    // visible. Tests that need a different server reply override this field.
    searchResults: [...sessions],
    searchTotal: 0,
    searchCursor: undefined,
    searchStatus: "idle",
    searchError: null,
    searchSessions: vi.fn().mockResolvedValue(undefined),
    clearSearch: vi.fn(),
    refresh: vi.fn().mockResolvedValue(undefined),
    loadMore: vi.fn().mockResolvedValue(undefined),
    loadSession: vi.fn(async (sessionId: string) => byId[sessionId] ?? null),
    saveNotes: vi.fn().mockResolvedValue(true),
    clearEvidence: vi.fn().mockResolvedValue(true),
    createRun: vi.fn(),
    updateRun: vi.fn(),
    createAssignment: vi.fn(),
    saveReview: vi.fn(),
    createPolicy: vi.fn()
  };
}

function policy(): TestingPolicy {
  return {
    version: "policy-v1",
    createdAt: 1,
    createdBy: "admin",
    description: "当前策略",
    active: true,
    release: {
      maxFailSessions: 0,
      maxWatchSessions: 1,
      maxInvalidSessions: 0,
      maxP95LatencyMs: 800,
      minStandardSessions: 1,
      minSafetyCriticalSessions: 1,
      requiredPlatforms: ["web"]
    },
    regression: {
      minimumMatchedCohortSessions: 1,
      latencyWatchDeltaMs: 50,
      latencyFailDeltaMs: 100,
      scoreWatchDelta: -5,
      scoreFailDelta: -10
    }
  };
}

function review(sessionId: string, overrides: Partial<TestingReview> = {}): TestingReview {
  return {
    id: `review-${sessionId}`,
    sessionId,
    status: "open",
    severity: "high",
    owner: "reviewer",
    title: `${sessionId} 需要复核`,
    comment: "复核内容",
    createdAt: 1,
    updatedAt: 1,
    createdBy: "reviewer",
    ...overrides
  };
}

function operations(reviews: TestingReview[]): TestingOperationsSnapshot {
  return { activePolicy: policy(), runs: [], reviews, audit: [] };
}

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

function input(renderer: ReactTestRenderer, placeholder: string) {
  return renderer.root.find((node) => node.type === "input" && node.props.placeholder === placeholder);
}

function searchInput(renderer: ReactTestRenderer) {
  return input(renderer, SEARCH_PLACEHOLDER);
}

function tabButton(renderer: ReactTestRenderer, label: string) {
  return renderer.root.find((node) => node.type === "button" && node.props.role === "tab" && text(node) === label);
}

function openReviewTab(renderer: ReactTestRenderer) {
  act(() => tabButton(renderer, "复核").props.onClick());
}

function notesTextarea(renderer: ReactTestRenderer) {
  return renderer.root.find((node) => node.type === "textarea" && node.props.placeholder === NOTES_PLACEHOLDER);
}

function testerSelect(renderer: ReactTestRenderer) {
  return renderer.root.find((node) => node.type === "select" && text(node).includes("全部测试员"));
}

function textarea(renderer: ReactTestRenderer, placeholder: string) {
  return renderer.root.find((node) => node.type === "textarea" && node.props.placeholder === placeholder);
}

function reviewTitleInput(renderer: ReactTestRenderer) {
  return renderer.root
    .find((node) => node.type === "div" && node.props.className === "reviewComposer")
    .findAllByType("input")[1]!;
}

function reviewSubmitButton(renderer: ReactTestRenderer) {
  return renderer.root.find(
    (node) => node.type === "button" && ["新建复核", "更新复核", "正在保存…"].includes(text(node))
  );
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** Minimal browser location/history for URL-state tests. */
function stubLocation(initialHash: string) {
  const locationLike = { hash: initialHash };
  const apply = (_state: unknown, _unused: string, url: string) => {
    locationLike.hash = url;
  };
  vi.stubGlobal("location", locationLike);
  vi.stubGlobal("history", {
    replaceState: vi.fn(apply),
    pushState: vi.fn(apply)
  });
  return {
    setHash(hash: string) {
      locationLike.hash = hash;
      act(() => {
        window.dispatchEvent(new Event("hashchange"));
      });
    }
  };
}

/**
 * `window` is stubbed to `globalThis`, which in Node lacks the browser
 * EventTarget surface. The admin components dispatch/observe `hashchange`,
 * `popstate`, `beforeunload`, and the `admin:beforeleave`/`admin:didleave`
 * guard handshake, so `window` needs a real (fresh per test) EventTarget.
 */
function installWindowEventTarget() {
  const target = new EventTarget();
  Object.assign(globalThis, {
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target)
  });
}

/** Minimal in-memory sessionStorage for draft-store persistence tests. */
function stubSessionStorage() {
  const entries = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => {
      entries.set(key, value);
    },
    removeItem: (key: string) => {
      entries.delete(key);
    }
  });
  return entries;
}

let renderer: ReactTestRenderer | null = null;

/** The renderer mounted by the current test; throws when a test reads it before mounting. */
function mounted(): ReactTestRenderer {
  if (!renderer) {
    throw new Error("No renderer is mounted in this test.");
  }
  return renderer;
}

beforeEach(() => {
  installWindowEventTarget();
  const originalConsoleError = console.error;
  vi.spyOn(console, "error").mockImplementation((message: unknown, ...optionalParams: unknown[]) => {
    if (message === "react-test-renderer is deprecated. See https://react.dev/warnings/react-test-renderer") {
      return;
    }
    originalConsoleError(message, ...optionalParams);
  });
});

afterEach(async () => {
  if (renderer) {
    await act(async () => renderer?.unmount());
    renderer = null;
  }
  vi.stubGlobal("location", undefined);
  vi.stubGlobal("history", undefined);
  vi.unstubAllGlobals();
  vi.stubGlobal("window", globalThis);
  vi.restoreAllMocks();
});

describe("EvidenceWorkspace navigation state", () => {
  it("moves between the session detail tabs with the arrow keys and Home/End, selecting each tab it lands on", async () => {
    const selected = session("keys-session", "keys-key", "keys", "pass", "");
    const focus = vi.fn();
    const getElementById = vi.fn(() => ({ focus }));
    vi.stubGlobal("document", { getElementById });
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={agent()}
          user={user({ role: "reviewer" })}
          data={data([selected], [tester("keys-key", "keys", { pass: 1, watch: 0, fail: 0 })])}
        />
      );
    });
    const selectedTabs = () =>
      mounted()
        .root.findAll(
          (node) => node.type === "button" && node.props.role === "tab" && node.props["aria-selected"] === true
        )
        .map(text);
    const press = (label: string, key: string) => {
      const preventDefault = vi.fn();
      act(() => tabButton(mounted(), label).props.onKeyDown({ key, preventDefault }));
      return preventDefault;
    };

    expect(selectedTabs()).toEqual(["对话"]);
    getElementById.mockClear();
    expect(press("对话", "ArrowRight").mock.calls).toHaveLength(1);
    expect(selectedTabs()).toEqual(["复核"]);
    expect(getElementById).toHaveBeenLastCalledWith("evidence-tab-review");
    expect(focus).toHaveBeenCalledOnce();
    // The ends wrap round.
    press("复核", "ArrowRight");
    expect(selectedTabs()).toEqual(["对话"]);
    press("对话", "ArrowLeft");
    expect(selectedTabs()).toEqual(["复核"]);
    press("复核", "Home");
    expect(selectedTabs()).toEqual(["对话"]);
    press("对话", "End");
    expect(selectedTabs()).toEqual(["复核"]);
    // Any other key is left to the button.
    expect(press("复核", "Enter")).not.toHaveBeenCalled();
    expect(selectedTabs()).toEqual(["复核"]);
  });

  it("clears scoped evidence drafts and auto-selects allowed evidence after a reviewer becomes a tester", async () => {
    const reviewerSession = session("reviewer-session", "reviewer-key", "reviewer", "fail", "审核员备注");
    const testerSession = session("tester-session", "tester-key", "tester", "pass", "测试员备注");
    const reviewerData = data([reviewerSession], [tester("reviewer-key", "reviewer", { pass: 0, watch: 0, fail: 1 })]);
    reviewerData.operations = operations([review(reviewerSession.sessionId, { title: "审核员复核" })]);
    const testerData = data([testerSession], [tester("tester-key", "tester", { pass: 1, watch: 0, fail: 0 })]);
    const sharedAgent = agent();

    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={sharedAgent}
          user={user({ id: "reviewer-user", username: "reviewer", role: "reviewer" })}
          data={reviewerData}
        />
      );
    });
    await flush();
    openReviewTab(mounted());

    await act(async () => {
      notesTextarea(mounted()).props.onChange({ target: { value: "审核员未保存备注" } });
      reviewTitleInput(mounted()).props.onChange({ target: { value: "审核员未保存复核" } });
    });

    await act(async () => {
      mounted().update(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={sharedAgent}
          user={user({ id: "tester-user", username: "tester", role: "tester" })}
          data={testerData}
        />
      );
    });
    await flush();

    expect(
      text(mounted().root.find((node) => node.type === "button" && node.props.className === "sessionButton active"))
    ).toContain("tester目标用例");
    expect(text(mounted().root)).not.toContain("审核员未保存备注");
    expect(text(mounted().root)).not.toContain("审核员未保存复核");
    expect(text(mounted().root)).not.toContain("reviewer目标用例");
  });

  it("invalidates a prior review save when the reviewer identity changes", async () => {
    const selected = session("shared-session", "shared-key", "shared", "fail", "旧作用域备注");
    const oldReview = review(selected.sessionId, { title: "旧作用域复核", updatedAt: 1 });
    const newScopeReview = review(selected.sessionId, { title: "新作用域复核", updatedAt: 2 });
    const oldScopeData = data([selected], [tester("shared-key", "shared", { pass: 0, watch: 0, fail: 1 })]);
    oldScopeData.operations = operations([oldReview]);
    const newScopeData = data([selected], [tester("shared-key", "shared", { pass: 0, watch: 0, fail: 1 })]);
    newScopeData.operations = operations([newScopeReview]);
    const pending = Promise.withResolvers<Awaited<ReturnType<AdminTestingData["saveReview"]>>>();
    oldScopeData.saveReview = vi.fn(() => pending.promise);
    newScopeData.saveReview = oldScopeData.saveReview;
    const sharedAgent = agent();

    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={sharedAgent}
          user={user({ id: "reviewer-one", username: "reviewer-one", role: "reviewer" })}
          data={oldScopeData}
        />
      );
    });
    openReviewTab(mounted());
    act(() => reviewTitleInput(mounted()).props.onChange({ target: { value: "旧作用域未保存复核" } }));
    act(() => reviewSubmitButton(mounted()).props.onClick());
    expect(reviewSubmitButton(mounted()).props.disabled).toBe(true);

    await act(async () => {
      mounted().update(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={sharedAgent}
          user={user({ id: "reviewer-two", username: "reviewer-two", role: "reviewer" })}
          data={newScopeData}
        />
      );
    });
    await flush();
    openReviewTab(mounted());

    expect(reviewTitleInput(mounted()).props.value).toBe("新作用域复核");
    expect(reviewSubmitButton(mounted()).props.disabled).toBe(false);

    await act(async () => {
      pending.resolve({ ok: true, data: { ...oldReview, title: "旧作用域已保存", updatedAt: 3 } });
      await pending.promise;
    });
    await flush();

    expect(reviewTitleInput(mounted()).props.value).toBe("新作用域复核");
    expect(reviewSubmitButton(mounted()).props.disabled).toBe(false);
    expect(text(mounted().root)).not.toContain("复核记录已保存并写入审计日志。");
    expect(newScopeData.refresh).not.toHaveBeenCalled();
  });

  it("opens a requested evidence session by resetting obstructing filters and selecting its tester", async () => {
    const current = session("current-session", "current-key", "current", "pass", "当前备注");
    const target = session("target-session", "target-key", "target", "fail", "目标备注");
    const sharedData = data(
      [current, target],
      [
        tester("current-key", "current", { pass: 1, watch: 0, fail: 0 }),
        tester("target-key", "target", { pass: 0, watch: 0, fail: 1 })
      ]
    );
    const onRequestedSessionHandled = vi.fn();
    const focusEvidence = vi.fn();
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          focusRequestKey={0}
          requestedSessionId={null}
          onRequestedSessionHandled={onRequestedSessionHandled}
          agent={agent()}
          user={user()}
          data={sharedData}
        />,
        {
          createNodeMock: (element: ReactElement<{ className?: string }>) =>
            element.type === "section" && element.props.className === "adminSectionCard testingPanel"
              ? { focus: focusEvidence }
              : null
        }
      );
    });
    await flush();

    await act(async () => {
      searchInput(mounted()).props.onChange({ target: { value: "不存在" } });
      mounted()
        .root.find((node) => node.type === "button" && text(node) === "通过")
        .props.onClick();
    });
    expect(focusEvidence).not.toHaveBeenCalled();

    await act(async () => {
      mounted().update(
        <EvidenceWorkspace
          active
          focusRequestKey={1}
          requestedSessionId="target-session"
          onRequestedSessionHandled={onRequestedSessionHandled}
          agent={agent()}
          user={user()}
          data={sharedData}
        />
      );
    });
    await flush();

    expect(sharedData.loadSession).toHaveBeenCalledWith("target-session");
    expect(onRequestedSessionHandled).toHaveBeenCalledWith("target-session");
    expect(focusEvidence).toHaveBeenCalledTimes(1);
    expect(
      mounted().root.find((node) => node.type === "section" && node.props.className === "adminSectionCard testingPanel")
        .props.tabIndex
    ).toBe(-1);
    expect(searchInput(mounted()).props.value).toBe("");
    expect(mounted().root.find((node) => node.type === "button" && text(node) === "未通过").props["aria-pressed"]).toBe(
      true
    );
    expect(mounted().root.find((node) => node.type === "button" && text(node) === "通过").props["aria-pressed"]).toBe(
      false
    );
    const activeSession = mounted().root.find(
      (node) => node.type === "button" && node.props.className === "sessionButton active"
    );
    expect(text(activeSession)).toContain("target目标用例");
    expect(testerSelect(mounted()).props.value).toBe("target");
  });

  it("acknowledges a pending requested session when ordinary navigation supersedes it", async () => {
    // Both sessions belong to the same tester so the requested session's
    // tester filter keeps the ordinary session selectable (server-side
    // filtering is keyed on testerId, not testerKey). testCaseName is pinned
    // so the two rows stay distinguishable in the list.
    const requestedA = {
      ...session("session-a", "shared-key", "shared-tester", "fail", "A 备注"),
      testCaseName: "tester-a目标用例"
    };
    const selectedB = {
      ...session("session-b", "shared-key", "shared-tester", "fail", "B 备注"),
      testCaseName: "tester-b目标用例"
    };
    const sharedData = data(
      [requestedA, selectedB],
      [tester("shared-key", "shared-tester", { pass: 0, watch: 0, fail: 2 })]
    );
    const loadA = Promise.withResolvers<TesterSessionSummary | null>();
    vi.mocked(sharedData.loadSession).mockImplementation((sessionId: string) =>
      sessionId === requestedA.sessionId ? loadA.promise : Promise.resolve(selectedB)
    );
    const onRequestedSessionHandled = vi.fn();
    const sharedAgent = agent();
    const sharedUser = user();

    function RequestedEvidenceParent({ snapshot }: { snapshot: AdminTestingData }) {
      const [requestedSessionId, setRequestedSessionId] = useState<string | null>(requestedA.sessionId);
      return (
        <EvidenceWorkspace
          active
          focusRequestKey={1}
          requestedSessionId={requestedSessionId}
          onRequestedSessionHandled={(sessionId) => {
            onRequestedSessionHandled(sessionId);
            setRequestedSessionId((current) => (current === sessionId ? null : current));
          }}
          agent={sharedAgent}
          user={sharedUser}
          data={snapshot}
        />
      );
    }

    await act(async () => {
      renderer = create(<RequestedEvidenceParent snapshot={sharedData} />);
    });
    expect(sharedData.loadSession).toHaveBeenCalledTimes(1);
    expect(sharedData.loadSession).toHaveBeenCalledWith(requestedA.sessionId);

    const sessionBButton = mounted().root.find(
      (node) =>
        node.type === "button" &&
        String(node.props.className).startsWith("sessionButton") &&
        text(node).includes("tester-b目标用例")
    );
    await act(async () => sessionBButton.props.onClick());
    await flush();

    expect(onRequestedSessionHandled).toHaveBeenCalledTimes(1);
    expect(onRequestedSessionHandled).toHaveBeenCalledWith(requestedA.sessionId);
    expect(sharedData.loadSession).toHaveBeenCalledWith(selectedB.sessionId);
    expect(
      text(mounted().root.find((node) => node.type === "button" && node.props.className === "sessionButton active"))
    ).toContain("tester-b目标用例");

    await act(async () => {
      loadA.resolve(requestedA);
      await loadA.promise;
    });
    expect(
      text(mounted().root.find((node) => node.type === "button" && node.props.className === "sessionButton active"))
    ).toContain("tester-b目标用例");

    await act(async () => {
      mounted().update(<RequestedEvidenceParent snapshot={{ ...sharedData, operations: operations([]) }} />);
    });
    await flush();
    expect(sharedData.loadSession).toHaveBeenCalledTimes(2);
    expect(
      text(mounted().root.find((node) => node.type === "button" && node.props.className === "sessionButton active"))
    ).toContain("tester-b目标用例");
  });

  it("pins selection and a dirty note draft across hidden polling/detail updates", async () => {
    const selected = session("selected-session", "current-key", "current", "pass", "服务端备注");
    const sharedData = data([selected], [tester("current-key", "current", { pass: 1, watch: 0, fail: 0 })]);
    const sharedAgent = agent();
    const sharedUser = user();
    const onRequestedSessionHandled = vi.fn();
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={onRequestedSessionHandled}
          agent={sharedAgent}
          user={sharedUser}
          data={sharedData}
        />
      );
    });
    await flush();
    openReviewTab(mounted());

    await act(async () => {
      mounted()
        .root.find((node) => node.type === "button" && text(node) === "全部")
        .props.onClick();
      searchInput(mounted()).props.onChange({ target: { value: "目标用例" } });
    });
    await flush();
    await act(async () => {
      notesTextarea(mounted()).props.onChange({ target: { value: "未保存草稿" } });
    });

    const background = session("background-session", "current-key", "current", "fail", "后台新会话");
    const selectedFromPoll = { ...selected, notes: "服务端刷新备注" };
    const changedData = data(
      [background, selectedFromPoll],
      [tester("current-key", "current", { pass: 1, watch: 0, fail: 1 })]
    );
    await act(async () => {
      mounted().update(
        <EvidenceWorkspace
          active={false}
          requestedSessionId={null}
          onRequestedSessionHandled={onRequestedSessionHandled}
          agent={sharedAgent}
          user={sharedUser}
          data={changedData}
        />
      );
    });
    const hiddenWorkspace = mounted().root.find(
      (node) => node.type === "section" && node.props.className === "adminSectionCard testingPanel"
    );
    expect(hiddenWorkspace.props.hidden).toBe(true);
    expect(hiddenWorkspace.props.inert).toBe(true);

    await act(async () => {
      mounted().update(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={onRequestedSessionHandled}
          agent={sharedAgent}
          user={sharedUser}
          data={changedData}
        />
      );
    });
    openReviewTab(mounted());

    expect(mounted().root.find((node) => node.type === "button" && text(node) === "全部").props["aria-pressed"]).toBe(
      true
    );
    expect(searchInput(mounted()).props.value).toBe("目标用例");
    expect(notesTextarea(mounted()).props.value).toBe("未保存草稿");
    expect(hiddenWorkspace.props.hidden).toBe(false);
    expect(hiddenWorkspace.props.inert).toBeUndefined();

    await act(async () => {
      mounted()
        .root.find((node) => node.type === "button" && text(node) === "保存备注")
        .props.onClick();
      await Promise.resolve();
    });
    expect(changedData.saveNotes).toHaveBeenCalledWith("selected-session", "未保存草稿");

    const cleanRefresh = data(
      [background, { ...selected, notes: "服务端确认备注" }],
      [tester("current-key", "current", { pass: 1, watch: 0, fail: 1 })]
    );
    await act(async () => {
      mounted().update(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={onRequestedSessionHandled}
          agent={sharedAgent}
          user={sharedUser}
          data={cleanRefresh}
        />
      );
    });
    expect(notesTextarea(mounted()).props.value).toBe("服务端确认备注");
  });

  it("keeps the pinned pass draft while clearing the fail session and searching", async () => {
    const pass = {
      ...session("pass-session", "current-key", "current", "pass", "PASS 备注"),
      testCaseName: "草稿记录"
    };
    const fail = {
      ...session("fail-session", "current-key", "current", "fail", "FAIL 备注"),
      testCaseName: "待删除记录"
    };
    const sharedData = data([pass, fail], [tester("current-key", "current", { pass: 1, watch: 0, fail: 1 })]);
    const sharedAgent = agent();
    const sharedUser = user();
    // Deletion is an authorized technical action: exercise it in admin mode.
    const renderWith = async (nextData: AdminTestingData) => {
      await act(async () => {
        mounted().update(
          <EvidenceWorkspace
            active
            technical
            requestedSessionId={null}
            onRequestedSessionHandled={vi.fn()}
            agent={sharedAgent}
            user={sharedUser}
            data={nextData}
          />
        );
      });
    };
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          technical
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={sharedAgent}
          user={sharedUser}
          data={sharedData}
        />
      );
    });
    await flush();
    openReviewTab(mounted());

    // Select the PASS session explicitly and confirm its notes load.
    await act(async () =>
      mounted()
        .root.find(
          (node) =>
            node.type === "button" &&
            String(node.props.className).startsWith("sessionButton") &&
            text(node).includes(pass.testCaseName)
        )
        .props.onClick()
    );
    expect(notesTextarea(mounted()).props.value).toBe("PASS 备注");
    act(() => notesTextarea(mounted()).props.onChange({ target: { value: "PASS 未保存草稿" } }));

    // Select the FAIL session and confirm its notes before deleting it.
    await act(async () =>
      mounted()
        .root.find(
          (node) =>
            node.type === "button" &&
            String(node.props.className).startsWith("sessionButton") &&
            text(node).includes(fail.testCaseName)
        )
        .props.onClick()
    );
    expect(notesTextarea(mounted()).props.value).toBe("FAIL 备注");

    await act(async () => {
      mounted()
        .root.find((node) => node.type === "button" && text(node) === "删除会话")
        .props.onClick();
    });
    await act(async () => {
      mounted()
        .root.find((node) => node.type === "button" && String(node.props.className).includes("armed"))
        .props.onClick();
      await Promise.resolve();
    });
    expect(sharedData.clearEvidence).toHaveBeenCalledWith({ scope: "session", sessionId: "fail-session" });

    const afterDelete = data([pass], [tester("current-key", "current", { pass: 1, watch: 0, fail: 0 })]);
    await renderWith(afterDelete);
    await act(async () =>
      mounted()
        .root.find(
          (node) =>
            node.type === "button" &&
            String(node.props.className).startsWith("sessionButton") &&
            text(node).includes(pass.testCaseName)
        )
        .props.onClick()
    );
    await act(async () => {
      searchInput(mounted()).props.onChange({ target: { value: "不存在" } });
    });
    // The server returns no matches, without removing the selected draft.
    await renderWith({ ...afterDelete, searchResults: [], searchTotal: 0 });
    await flush();
    // Free-text search never silently drops a selection: the server owns the
    // match, and the pinned session keeps its draft safety.
    const queriedList = mounted().root.find((node) => node.type === "div" && node.props.className === "sessionList");
    expect(text(queriedList)).not.toContain(pass.testCaseName);
    expect(notesTextarea(mounted()).props.value).toBe("PASS 未保存草稿");

    await act(async () => {
      mounted()
        .root.find((node) => node.type === "button" && text(node) === "重置筛选")
        .props.onClick();
    });
    await flush();
    const restoredList = mounted().root.find((node) => node.type === "div" && node.props.className === "sessionList");
    expect(text(restoredList)).toContain(pass.testCaseName);
    expect(notesTextarea(mounted()).props.value).toBe("PASS 未保存草稿");
  });

  it("keeps edits made during a deferred note save dirty and save-enabled", async () => {
    const selected = session("selected-session", "current-key", "current", "pass", "A");
    const sharedData = data([selected], [tester("current-key", "current", { pass: 1, watch: 0, fail: 0 })]);
    const save = Promise.withResolvers<boolean>();
    sharedData.saveNotes = vi.fn(() => save.promise);
    const sharedAgent = agent();
    const sharedUser = user();
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={sharedAgent}
          user={sharedUser}
          data={sharedData}
        />
      );
    });
    await flush();
    openReviewTab(mounted());

    await act(async () => {
      notesTextarea(mounted()).props.onChange({ target: { value: "B" } });
    });
    await act(async () => {
      mounted()
        .root.find((node) => node.type === "button" && text(node) === "保存备注")
        .props.onClick();
      await Promise.resolve();
    });
    await act(async () => {
      notesTextarea(mounted()).props.onChange({ target: { value: "C" } });
    });

    const saveEditedDraft = mounted().root.find((node) => node.type === "button" && text(node) === "保存备注");
    expect(notesTextarea(mounted()).props.value).toBe("C");
    expect(saveEditedDraft.props.disabled).toBe(false);

    await act(async () => {
      save.resolve(true);
      await save.promise;
    });
    expect(notesTextarea(mounted()).props.value).toBe("C");
    expect(mounted().root.find((node) => node.type === "button" && text(node) === "保存备注").props.disabled).toBe(
      false
    );

    const savedEcho = data(
      [{ ...selected, notes: "B" }],
      [tester("current-key", "current", { pass: 1, watch: 0, fail: 0 })]
    );
    await act(async () => {
      mounted().update(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={sharedAgent}
          user={sharedUser}
          data={savedEcho}
        />
      );
    });
    expect(notesTextarea(mounted()).props.value).toBe("C");
  });

  it("focuses an untargeted overview handoff once without focusing ordinary navigation", async () => {
    const selected = session("selected-session", "current-key", "current", "pass", "服务端备注");
    const sharedData = data([selected], [tester("current-key", "current", { pass: 1, watch: 0, fail: 0 })]);
    const focusEvidence = vi.fn();
    const sharedAgent = agent();
    const sharedUser = user();
    const onRequestedSessionHandled = vi.fn();
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active={false}
          focusRequestKey={0}
          requestedSessionId={null}
          onRequestedSessionHandled={onRequestedSessionHandled}
          agent={sharedAgent}
          user={sharedUser}
          data={sharedData}
        />,
        {
          createNodeMock: (element: ReactElement<{ className?: string }>) =>
            element.type === "section" && element.props.className === "adminSectionCard testingPanel"
              ? { focus: focusEvidence }
              : null
        }
      );
    });

    await act(async () => {
      mounted().update(
        <EvidenceWorkspace
          active
          focusRequestKey={1}
          requestedSessionId={null}
          onRequestedSessionHandled={onRequestedSessionHandled}
          agent={sharedAgent}
          user={sharedUser}
          data={sharedData}
        />
      );
    });
    expect(focusEvidence).toHaveBeenCalledTimes(1);
    expect(onRequestedSessionHandled).not.toHaveBeenCalled();

    await act(async () => {
      mounted().update(
        <EvidenceWorkspace
          active={false}
          focusRequestKey={1}
          requestedSessionId={null}
          onRequestedSessionHandled={onRequestedSessionHandled}
          agent={sharedAgent}
          user={sharedUser}
          data={sharedData}
        />
      );
      mounted().update(
        <EvidenceWorkspace
          active
          focusRequestKey={1}
          requestedSessionId={null}
          onRequestedSessionHandled={onRequestedSessionHandled}
          agent={sharedAgent}
          user={sharedUser}
          data={sharedData}
        />
      );
    });
    expect(focusEvidence).toHaveBeenCalledTimes(1);
  });

  it("preserves evidence filters after a confirmed all-evidence clear", async () => {
    const selected = session("selected-session", "current-key", "current", "pass", "服务端备注");
    const sharedData = data([selected], [tester("current-key", "current", { pass: 1, watch: 0, fail: 0 })]);
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          technical
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={agent()}
          user={user()}
          data={sharedData}
        />
      );
    });
    await flush();

    await act(async () => {
      input(mounted(), "ID、IP 或区域").props.onChange({ target: { value: "华东" } });
      searchInput(mounted()).props.onChange({ target: { value: "目标用例" } });
      mounted()
        .root.find((node) => node.type === "button" && text(node) === "通过")
        .props.onClick();
    });
    await act(async () => {
      mounted()
        .root.find((node) => node.type === "button" && text(node) === "清除全部证据")
        .props.onClick();
    });
    await act(async () => {
      mounted()
        .root.find((node) => node.type === "button" && text(node).includes("全部测试证据"))
        .props.onClick();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sharedData.clearEvidence).toHaveBeenCalledWith({ scope: "all" });
    expect(input(mounted(), "ID、IP 或区域").props.value).toBe("华东");
    expect(searchInput(mounted()).props.value).toBe("目标用例");
    expect(mounted().root.find((node) => node.type === "button" && text(node) === "通过").props["aria-pressed"]).toBe(
      true
    );
  });

  it("keeps an incoming URL session instead of auto-selecting the first visible session", async () => {
    stubLocation("#/testing/evidence?session=session-b");
    const first = session("session-a", "a-key", "tester-a", "fail", "A 备注");
    const second = session("session-b", "b-key", "tester-b", "pass", "B 备注");
    const sharedData = data(
      [first, second],
      [
        tester("a-key", "tester-a", { pass: 0, watch: 0, fail: 1 }),
        tester("b-key", "tester-b", { pass: 1, watch: 0, fail: 0 })
      ]
    );
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={agent()}
          user={user()}
          data={sharedData}
        />
      );
    });
    await flush();

    const active = mounted().root.find(
      (node) => node.type === "button" && node.props.className === "sessionButton active"
    );
    expect(text(active)).toContain("tester-b目标用例");
    expect(text(active)).not.toContain("tester-a");
    expect(sharedData.loadSession).toHaveBeenCalledWith("session-b");
  });

  it("does not resurrect a deselected stale search result while a filter is active", async () => {
    const pass = session("pass-session", "pass-key", "tester-pass", "pass", "PASS 备注");
    const fail = session("fail-session", "fail-key", "tester-fail", "fail", "FAIL 备注");
    const sharedData = data(
      [pass, fail],
      [
        tester("pass-key", "tester-pass", { pass: 1, watch: 0, fail: 0 }),
        tester("fail-key", "tester-fail", { pass: 0, watch: 0, fail: 1 })
      ]
    );
    // A stale search page still holds the FAIL session when the operator flips
    // to PASS; the debounce window must not auto-select it back into a
    // select/deselect loop.
    sharedData.searchResults = [fail];
    sharedData.searchStatus = "ready";
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={agent()}
          user={user()}
          data={sharedData}
        />
      );
    });
    await flush();

    await act(async () => {
      mounted()
        .root.find((node) => node.type === "button" && text(node) === "通过")
        .props.onClick();
    });
    await flush();

    expect(
      mounted().root.findAll((node) => node.type === "button" && node.props.className === "sessionButton active")
    ).toHaveLength(0);
    expect(mounted().root.find((node) => node.type === "button" && text(node) === "通过").props["aria-pressed"]).toBe(
      true
    );
  });
});

describe("EvidenceWorkspace draft protection", () => {
  it("keeps unsaved notes and review drafts per session across switches and URL back/forward", async () => {
    const url = stubLocation("#/testing/evidence");
    const first = session("session-first", "first-key", "first", "fail", "A 服务端备注");
    const second = session("session-second", "second-key", "second", "pass", "B 服务端备注");
    const sharedData = data(
      [first, second],
      [
        tester("first-key", "first", { pass: 0, watch: 0, fail: 1 }),
        tester("second-key", "second", { pass: 1, watch: 0, fail: 0 })
      ]
    );
    const sharedAgent = agent();
    const sharedUser = user();
    const renderWith = async () => {
      await act(async () => {
        mounted().update(
          <EvidenceWorkspace
            active
            requestedSessionId={null}
            onRequestedSessionHandled={vi.fn()}
            agent={sharedAgent}
            user={sharedUser}
            data={sharedData}
          />
        );
      });
    };
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={sharedAgent}
          user={sharedUser}
          data={sharedData}
        />
      );
    });
    await flush();

    const sessionButtons = () =>
      mounted().root.findAll(
        (node) => node.type === "button" && String(node.props.className).startsWith("sessionButton")
      );
    const buttonFor = (sessionId: string) =>
      sessionButtons().find((node) =>
        text(node).includes(`${sessionId === first.sessionId ? "first" : "second"}目标用例`)
      )!;

    await act(async () => buttonFor(first.sessionId).props.onClick());
    openReviewTab(mounted());
    await act(async () => {
      notesTextarea(mounted()).props.onChange({ target: { value: "A 未保存备注" } });
      reviewTitleInput(mounted()).props.onChange({ target: { value: "A 未保存复核" } });
    });

    await act(async () => buttonFor(second.sessionId).props.onClick());
    expect(notesTextarea(mounted()).props.value).toBe("B 服务端备注");
    expect(reviewTitleInput(mounted()).props.value).toBe("会话需要复核");

    url.setHash("#/testing/evidence?session=session-first&tab=review");
    await flush();
    await renderWith();
    expect(notesTextarea(mounted()).props.value).toBe("A 未保存备注");
    expect(reviewTitleInput(mounted()).props.value).toBe("A 未保存复核");

    url.setHash("#/testing/evidence?session=session-second&tab=review");
    await flush();
    await renderWith();
    expect(notesTextarea(mounted()).props.value).toBe("B 服务端备注");

    url.setHash("#/testing/evidence?session=session-first&tab=review");
    await flush();
    await renderWith();
    expect(notesTextarea(mounted()).props.value).toBe("A 未保存备注");
    expect(reviewTitleInput(mounted()).props.value).toBe("A 未保存复核");
  });

  it("deselects a session filtered out of view but restores its stashed draft", async () => {
    const pass = session("pass-session", "current-key", "current", "pass", "PASS 备注");
    const sharedData = data([pass], [tester("current-key", "current", { pass: 1, watch: 0, fail: 0 })]);
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={agent()}
          user={user()}
          data={sharedData}
        />
      );
    });
    await flush();
    openReviewTab(mounted());
    await act(async () => {
      notesTextarea(mounted()).props.onChange({ target: { value: "筛选期间的草稿" } });
    });

    await act(async () => {
      mounted()
        .root.find((node) => node.type === "button" && text(node) === "未通过")
        .props.onClick();
    });
    await flush();
    expect(
      mounted().root.findAll((node) => node.type === "button" && node.props.className === "sessionButton active")
    ).toHaveLength(0);
    expect(
      mounted().root.findAll((node) => node.type === "textarea" && node.props.placeholder === NOTES_PLACEHOLDER)
    ).toHaveLength(0);

    await act(async () => {
      mounted()
        .root.find((node) => node.type === "button" && text(node) === "全部")
        .props.onClick();
    });
    await flush();
    openReviewTab(mounted());
    expect(notesTextarea(mounted()).props.value).toBe("筛选期间的草稿");
  });

  it("confirms admin:beforeleave only while drafts are dirty and blocks reload", async () => {
    const confirmSpy = vi.fn().mockReturnValue(true);
    vi.stubGlobal("confirm", confirmSpy);
    const selected = session("selected-session", "current-key", "current", "pass", "服务端备注");
    const sharedData = data([selected], [tester("current-key", "current", { pass: 1, watch: 0, fail: 0 })]);
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={agent()}
          user={user()}
          data={sharedData}
        />
      );
    });
    await flush();

    const dispatchLeave = () => {
      const event = new Event("admin:beforeleave", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const dispatchUnload = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };

    expect(dispatchLeave()).toBe(false);
    expect(confirmSpy).not.toHaveBeenCalled();

    openReviewTab(mounted());
    await act(async () => {
      notesTextarea(mounted()).props.onChange({ target: { value: "离开前的草稿" } });
    });

    expect(dispatchUnload()).toBe(true);
    confirmSpy.mockReturnValueOnce(false);
    expect(dispatchLeave()).toBe(true);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    confirmSpy.mockReturnValueOnce(true);
    expect(dispatchLeave()).toBe(false);
    expect(confirmSpy).toHaveBeenCalledTimes(2);
  });

  it("purges the previous account-role draft store key after a live role change", async () => {
    const entries = stubSessionStorage();
    const selected = session("selected-session", "current-key", "current", "fail", "服务端备注");
    const sharedData = data([selected], [tester("current-key", "current", { pass: 0, watch: 0, fail: 1 })]);
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={agent()}
          user={user({ id: "admin", username: "admin", role: "admin" })}
          data={sharedData}
        />
      );
    });
    await flush();
    openReviewTab(mounted());
    await act(async () => {
      notesTextarea(mounted()).props.onChange({ target: { value: "管理员的未保存草稿" } });
    });

    const adminKey = "max-admin-evidence-drafts:admin:admin";
    expect(entries.get(adminKey)).toBeDefined();

    await act(async () => {
      mounted().update(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={agent()}
          user={user({ id: "admin", username: "admin", role: "reviewer" })}
          data={sharedData}
        />
      );
    });
    await flush();

    expect(entries.get(adminKey)).toBeUndefined();
  });

  it("discards persisted drafts only after every guard accepts admin:didleave", async () => {
    const entries = stubSessionStorage();
    vi.stubGlobal("confirm", vi.fn().mockReturnValue(true));
    const selected = session("selected-session", "current-key", "current", "pass", "服务端备注");
    const sharedData = data([selected], [tester("current-key", "current", { pass: 1, watch: 0, fail: 0 })]);
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={agent()}
          user={user()}
          data={sharedData}
        />
      );
    });
    await flush();
    openReviewTab(mounted());
    await act(async () => {
      notesTextarea(mounted()).props.onChange({ target: { value: "未保存草稿" } });
    });

    const draftKey = "max-admin-evidence-drafts:admin:admin";
    expect(entries.get(draftKey)).toBeDefined();

    // A second admin guard cancels the leave; the persisted draft must survive.
    const cancelLeave = (event: Event) => event.preventDefault();
    window.addEventListener("admin:beforeleave", cancelLeave);
    const dispatchBeforeLeave = () => {
      const event = new Event("admin:beforeleave", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };

    expect(dispatchBeforeLeave()).toBe(true);
    expect(entries.get(draftKey)).toBeDefined();
    expect(notesTextarea(mounted()).props.value).toBe("未保存草稿");

    // Every guard accepts: the shell dispatches admin:didleave, which discards.
    window.removeEventListener("admin:beforeleave", cancelLeave);
    expect(dispatchBeforeLeave()).toBe(false);
    act(() => {
      window.dispatchEvent(new Event("admin:didleave"));
    });
    expect(entries.get(draftKey)).toBeUndefined();
  });
});

describe("EvidenceWorkspace truthfulness and search", () => {
  it("shows a no-data tone and latency dashes instead of zero-success values", async () => {
    const empty = testing([], []);
    empty.totals.avgLatencyMs = 0;
    empty.totals.p95LatencyMs = 0;
    const noLatency = {
      ...session("no-latency", "current-key", "current", "pass", ""),
      latencySamples: 0,
      avgLatencyMs: 0,
      p95LatencyMs: 0
    };
    const sharedData = data([], []);
    sharedData.testing = empty;
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          technical
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={agent()}
          user={user()}
          data={sharedData}
        />
      );
    });
    await flush();

    const qualityChip = mounted().root.find(
      (node) => node.type === "div" && String(node.props.className).startsWith("testQuality")
    );
    expect(text(qualityChip.findByType("strong"))).toBe("无数据");
    const statGrid = mounted().root.find((node) => node.type === "div" && node.props.className === "statGrid");
    const statText = text(statGrid);
    expect(statText).toContain("—");
    expect(statText).not.toContain("0ms");
    expect(text(mounted().root)).toContain("暂无测试证据");

    const withSession = data([noLatency], [tester("current-key", "current", { pass: 1, watch: 0, fail: 0 })]);
    await act(async () => {
      mounted().update(
        <EvidenceWorkspace
          active
          technical
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={agent()}
          user={user()}
          data={withSession}
        />
      );
    });
    await flush();
    act(() => tabButton(mounted(), "诊断").props.onClick());
    const detailText = text(
      mounted().root.find((node) => node.type === "div" && node.props.className === "sessionDetail")
    );
    expect(detailText).toContain("— / —");
    expect(detailText).not.toContain("0ms");
  });

  it("runs a cross-tester server search, reports the honest count, and loads an unloaded hit", async () => {
    vi.useFakeTimers();
    try {
      const loaded = session("loaded-session", "current-key", "current", "pass", "已加载备注");
      const distantHit = session("distant-session", "distant-key", "distant", "fail", "跨页命中备注");
      const sharedData = data([loaded], [tester("current-key", "current", { pass: 1, watch: 0, fail: 0 })]);
      sharedData.searchSessions = vi.fn().mockResolvedValue(undefined);
      await act(async () => {
        renderer = create(
          <EvidenceWorkspace
            active
            requestedSessionId={null}
            onRequestedSessionHandled={vi.fn()}
            agent={agent()}
            user={user()}
            data={sharedData}
          />
        );
      });
      await flush();
      const initialClears = vi.mocked(sharedData.clearSearch).mock.calls.length;

      await act(async () => {
        searchInput(mounted()).props.onChange({ target: { value: "跨页关键词" } });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(350);
      });
      expect(sharedData.searchSessions).toHaveBeenCalledWith({ search: "跨页关键词" });
      expect(vi.mocked(sharedData.clearSearch).mock.calls.length).toBe(initialClears);

      const searched = {
        ...sharedData,
        sessions: [loaded, distantHit],
        sessionDetails: { ...sharedData.sessionDetails },
        searchResults: [distantHit],
        searchTotal: 7,
        searchCursor: "next-page",
        searchStatus: "ready" as const
      };
      await act(async () => {
        mounted().update(
          <EvidenceWorkspace
            active
            requestedSessionId={null}
            onRequestedSessionHandled={vi.fn()}
            agent={agent()}
            user={user()}
            data={searched}
          />
        );
      });
      const listText = text(
        mounted().root.find((node) => node.type === "div" && node.props.className === "sessionList")
      );
      expect(listText).toContain("distant目标用例");
      expect(listText).toContain("7");
      expect(listText).not.toContain("loaded目标用例");

      await act(async () => {
        mounted()
          .root.find((node) => node.type === "button" && String(node.props.className).startsWith("sessionButton"))
          .props.onClick();
      });
      expect(sharedData.loadSession).toHaveBeenCalledWith("distant-session");

      await act(async () => {
        searchInput(mounted()).props.onChange({ target: { value: "" } });
        await vi.advanceTimersByTimeAsync(350);
      });
      expect(vi.mocked(sharedData.clearSearch).mock.calls.length).toBeGreaterThan(initialClears);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hydrates session, filters, tab, and focused review from a shared URL", async () => {
    stubLocation(
      "#/testing/evidence?session=deep-session&quality=fail&tab=review&reviewId=review-deep&q=%E8%BF%9C%E7%A8%8B"
    );
    const deep = session("deep-session", "deep-key", "deep", "fail", "深链备注");
    const other = session("other-session", "other-key", "other", "pass", "其他备注");
    const sharedData = data(
      [deep, other],
      [
        tester("deep-key", "deep", { pass: 0, watch: 0, fail: 1 }),
        tester("other-key", "other", { pass: 1, watch: 0, fail: 0 })
      ]
    );
    const deepReview = review(deep.sessionId, { id: "review-deep", title: "深链复核" });
    sharedData.operations = operations([deepReview]);
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={agent()}
          user={user()}
          data={sharedData}
        />
      );
    });
    await flush();

    expect(sharedData.loadSession).toHaveBeenCalledWith("deep-session");
    expect(searchInput(mounted()).props.value).toBe("远程");
    expect(mounted().root.find((node) => node.type === "button" && text(node) === "未通过").props["aria-pressed"]).toBe(
      true
    );
    expect(tabButton(mounted(), "复核").props["aria-selected"]).toBe(true);
    expect(reviewTitleInput(mounted()).props.value).toBe("深链复核");
    expect(notesTextarea(mounted()).props.value).toBe("深链备注");
  });

  it("fetches a deep-linked session that is absent from the initial page load", async () => {
    stubLocation("#/testing/evidence?session=old-session");
    const recent = session("recent-session", "recent-key", "recent", "pass", "recent notes");
    const historical = session("old-session", "old-key", "old", "fail", "old historical notes");
    const users = [
      tester("recent-key", "recent", { pass: 1, watch: 0, fail: 0 }),
      tester("old-key", "old", { pass: 0, watch: 0, fail: 1 })
    ];
    vi.spyOn(testingApi, "fetchSummary").mockResolvedValue({ ok: true, data: testing(users, [recent]) });
    vi.spyOn(testingApi, "fetchSessions").mockResolvedValue({ ok: true, data: { items: [recent], total: 2 } });
    vi.spyOn(testingApi, "fetchOperations").mockResolvedValue({
      ok: true,
      data: { operations: operations([]), policies: [policy()] }
    });
    vi.spyOn(testingApi, "fetchSession").mockResolvedValue({ ok: true, data: historical });
    const sharedAgent = agent();
    const sharedUser = user();
    function DeepLinkEvidence() {
      const actualData = useAdminTestingData({ user: sharedUser, onAuthenticationExpired: () => undefined });
      return actualData.testing ? (
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={sharedAgent}
          user={sharedUser}
          data={actualData}
        />
      ) : null;
    }
    await act(async () => {
      renderer = create(<DeepLinkEvidence />);
    });
    await flush();

    expect(testingApi.fetchSession).toHaveBeenCalledWith("old-session");
    openReviewTab(mounted());
    expect(notesTextarea(mounted()).props.value).toBe("old historical notes");
    const listText = text(mounted().root.find((node) => node.type === "div" && node.props.className === "sessionList"));
    expect(listText).toContain("old目标用例");
  });
});

describe("EvidenceWorkspace review workflow", () => {
  it("refreshes only visible selected historical evidence outside the first page", async () => {
    vi.useFakeTimers();
    try {
      const historical = session("historical", "old-key", "old", "pass", "old historical notes");
      const recent = session("recent", "current-key", "current", "pass", "recent notes");
      const users = [
        tester("old-key", "old", { pass: 1, watch: 0, fail: 0 }),
        tester("current-key", "current", { pass: 1, watch: 0, fail: 0 })
      ];
      vi.spyOn(testingApi, "fetchSummary").mockResolvedValue({ ok: true, data: testing(users, [recent]) });
      vi.spyOn(testingApi, "fetchSessions").mockResolvedValue({ ok: true, data: { items: [recent], total: 2 } });
      vi.spyOn(testingApi, "fetchOperations").mockResolvedValue({
        ok: true,
        data: { operations: operations([]), policies: [policy()] }
      });
      vi.spyOn(testingApi, "fetchSession").mockResolvedValue({ ok: true, data: historical });
      const sharedAgent = agent();
      const sharedUser = user();
      function HistoricalEvidence({ active }: { active: boolean }) {
        const actualData = useAdminTestingData({ user: sharedUser, onAuthenticationExpired: () => undefined });
        const [requested, setRequested] = useState<string | null>(historical.sessionId);
        return actualData.testing ? (
          <EvidenceWorkspace
            active={active}
            requestedSessionId={requested}
            onRequestedSessionHandled={() => setRequested(null)}
            agent={sharedAgent}
            user={sharedUser}
            data={actualData}
          />
        ) : null;
      }
      await act(async () => {
        renderer = create(<HistoricalEvidence active />);
      });
      openReviewTab(mounted());
      const notes = textarea(mounted(), NOTES_PLACEHOLDER);
      expect(notes.props.value).toBe("old historical notes");
      vi.mocked(testingApi.fetchSession).mockResolvedValue({
        ok: true,
        data: { ...historical, notes: "updated historical notes" }
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(notes.props.value).toBe("updated historical notes");
      expect(testingApi.fetchSession).toHaveBeenLastCalledWith(historical.sessionId);
      await act(async () => {
        mounted().update(<HistoricalEvidence active={false} />);
      });
      const visibleReads = vi.mocked(testingApi.fetchSession).mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(testingApi.fetchSession).toHaveBeenCalledTimes(visibleReads);
    } finally {
      await act(async () => renderer?.unmount());
      renderer = null;
      vi.useRealTimers();
    }
  });

  it("changes only review status while preserving another reviewer's newer metadata", async () => {
    resetTestingStore();
    try {
      const selected = session("selected-session", "current-key", "current", "pass", "");
      const original = upsertTestingReview(
        { sessionId: selected.sessionId, title: "Old title", comment: "Old comment", severity: "high", owner: "first" },
        "first",
        1
      )!;
      const sharedData = data([selected], [tester("current-key", "current", { pass: 1, watch: 0, fail: 0 })]);
      sharedData.operations = operations([original]);
      vi.mocked(sharedData.saveReview).mockImplementation(async (input) => ({
        ok: true,
        data: upsertTestingReview(input, "first", 3)!
      }));
      await act(async () => {
        renderer = create(
          <EvidenceWorkspace
            active
            requestedSessionId={null}
            onRequestedSessionHandled={vi.fn()}
            agent={agent()}
            user={user()}
            data={sharedData}
          />
        );
      });
      openReviewTab(mounted());
      const newest = upsertTestingReview(
        { id: original.id, title: "New title", comment: "New comment", severity: "critical", owner: "second" },
        "second",
        2
      )!;
      const statusSelect = mounted().root.find(
        (node) => node.type === "select" && node.props["aria-label"] === "复核状态 Old title"
      );
      await act(async () => statusSelect.props.onChange({ target: { value: "triaged" } }));

      expect(sharedData.saveReview).toHaveBeenCalledWith({
        id: original.id,
        sessionId: selected.sessionId,
        status: "triaged"
      });
      expect(getTestingReview(original.id)).toMatchObject({
        title: newest.title,
        comment: newest.comment,
        severity: newest.severity,
        owner: newest.owner,
        status: "triaged"
      });
    } finally {
      resetTestingStore();
    }
  });

  it("binds the composer and queue navigation to selected evidence and refreshes after saving", async () => {
    const first = session("session-first", "first-key", "first", "fail", "");
    const second = session("session-second", "second-key", "second", "pass", "");
    const sharedData = data(
      [first, second],
      [
        tester("first-key", "first", { pass: 0, watch: 0, fail: 1 }),
        tester("second-key", "second", { pass: 1, watch: 0, fail: 0 })
      ]
    );
    sharedData.operations = operations([review(second.sessionId)]);
    vi.mocked(sharedData.saveReview).mockResolvedValue({ ok: true, data: review(first.sessionId) });
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={agent()}
          user={user()}
          data={sharedData}
        />
      );
    });
    openReviewTab(mounted());

    expect(text(mounted().root)).toContain("first目标用例 · first");
    const queueLink = mounted().root.find(
      (node) => node.type === "button" && node.props.className === "reviewEvidenceLink"
    );
    act(() => queueLink.props.onClick());
    expect(text(mounted().root)).toContain("second目标用例 · second");

    const openReview = mounted().root.find(
      (node) => node.type === "button" && (text(node) === "新建复核" || text(node) === "更新复核")
    );
    await act(async () => openReview.props.onClick());
    expect(sharedData.saveReview).toHaveBeenCalledWith(expect.objectContaining({ sessionId: second.sessionId }));
    expect(sharedData.refresh).toHaveBeenCalled();
    expect(text(mounted().root)).toContain("复核记录已保存并写入审计日志。");
  });

  it("shows typed review failures and uses target-specific queue busy state", async () => {
    const first = session("session-first", "first-key", "first", "fail", "");
    const sharedData = data([first], [tester("first-key", "first", { pass: 0, watch: 0, fail: 1 })]);
    const firstReview = review(first.sessionId);
    const secondReview = { ...review("session-other"), id: "review-other", title: "其他复核" };
    sharedData.operations = operations([firstReview, secondReview]);
    const pending = Promise.withResolvers<Awaited<ReturnType<AdminTestingData["saveReview"]>>>();
    vi.mocked(sharedData.saveReview)
      .mockResolvedValueOnce({ ok: false, error: { kind: "conflict", message: "复核状态已被其他审核员更新。" } })
      .mockReturnValueOnce(pending.promise);
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={agent()}
          user={user()}
          data={sharedData}
        />
      );
    });
    openReviewTab(mounted());

    const composerButton = mounted().root.find(
      (node) => node.type === "button" && (text(node) === "新建复核" || text(node) === "更新复核")
    );
    await act(async () => composerButton.props.onClick());
    expect(text(mounted().root)).toContain("复核状态已被其他审核员更新。");

    const queueSelects = mounted().root.findAll(
      (node) => node.type === "select" && node.props["aria-label"]?.startsWith("复核状态")
    );
    act(() => queueSelects[0]!.props.onChange({ target: { value: "triaged" } }));
    expect(queueSelects[0]!.props.disabled).toBe(true);
    expect(queueSelects[1]!.props.disabled).toBe(false);
    await act(async () => {
      pending.resolve({ ok: true, data: { ...firstReview, status: "triaged" } });
      await pending.promise;
    });
    expect(text(mounted().root)).not.toContain("复核状态已被其他审核员更新。");
    expect(text(mounted().root)).toContain("复核记录已保存并写入审计日志。");
  });

  it("keeps concurrent queue status targets busy and gives the newest request notice ownership", async () => {
    const first = session("session-first", "first-key", "first", "fail", "");
    const sharedData = data([first], [tester("first-key", "first", { pass: 0, watch: 0, fail: 1 })]);
    const reviewA = review("session-a", { title: "队列 A" });
    const reviewB = review("session-b", { title: "队列 B" });
    sharedData.operations = operations([reviewA, reviewB]);
    const pendingA = Promise.withResolvers<Awaited<ReturnType<AdminTestingData["saveReview"]>>>();
    const pendingB = Promise.withResolvers<Awaited<ReturnType<AdminTestingData["saveReview"]>>>();
    vi.mocked(sharedData.saveReview).mockReturnValueOnce(pendingA.promise).mockReturnValueOnce(pendingB.promise);
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={agent()}
          user={user()}
          data={sharedData}
        />
      );
    });
    openReviewTab(mounted());

    const queueSelects = mounted().root.findAll(
      (node) => node.type === "select" && node.props["aria-label"]?.startsWith("复核状态")
    );
    act(() => queueSelects[0]!.props.onChange({ target: { value: "triaged" } }));
    act(() => queueSelects[1]!.props.onChange({ target: { value: "resolved" } }));
    expect(queueSelects[0]!.props.disabled).toBe(true);
    expect(queueSelects[1]!.props.disabled).toBe(true);

    await act(async () => {
      pendingB.resolve({ ok: true, data: { ...reviewB, status: "resolved" } });
      await pendingB.promise;
    });
    expect(queueSelects[0]!.props.disabled).toBe(true);
    expect(queueSelects[1]!.props.disabled).toBe(false);
    expect(text(mounted().root)).toContain("复核记录已保存并写入审计日志。");

    await act(async () => {
      pendingA.resolve({ ok: false, error: { kind: "conflict", message: "队列 A 的旧失败。" } });
      await pendingA.promise;
    });
    expect(queueSelects[0]!.props.disabled).toBe(false);
    expect(text(mounted().root)).toContain("复核记录已保存并写入审计日志。");
    expect(text(mounted().root)).not.toContain("队列 A 的旧失败。");
  });

  it("keys concurrent composer saves by session and keeps the newer session busy", async () => {
    const first = session("session-first", "first-key", "first", "fail", "");
    const second = session("session-second", "second-key", "second", "pass", "");
    const firstReview = review(first.sessionId, { title: "复核 A" });
    const secondReview = review(second.sessionId, { title: "复核 B" });
    const sharedData = data(
      [first, second],
      [
        tester("first-key", "first", { pass: 0, watch: 0, fail: 1 }),
        tester("second-key", "second", { pass: 1, watch: 0, fail: 0 })
      ]
    );
    sharedData.operations = operations([firstReview, secondReview]);
    const pendingA = Promise.withResolvers<Awaited<ReturnType<AdminTestingData["saveReview"]>>>();
    const pendingB = Promise.withResolvers<Awaited<ReturnType<AdminTestingData["saveReview"]>>>();
    vi.mocked(sharedData.saveReview).mockReturnValueOnce(pendingA.promise).mockReturnValueOnce(pendingB.promise);
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={agent()}
          user={user()}
          data={sharedData}
        />
      );
    });
    openReviewTab(mounted());

    act(() => reviewSubmitButton(mounted()).props.onClick());
    expect(reviewSubmitButton(mounted()).props.disabled).toBe(true);
    const queueB = mounted()
      .root.findAll((node) => node.type === "button" && node.props.className === "reviewEvidenceLink")
      .find((node) => text(node).includes("复核 B"));
    expect(queueB).toBeDefined();
    act(() => queueB?.props.onClick());
    expect(reviewSubmitButton(mounted()).props.disabled).toBe(false);
    act(() => reviewSubmitButton(mounted()).props.onClick());
    expect(reviewSubmitButton(mounted()).props.disabled).toBe(true);

    await act(async () => {
      pendingA.resolve({ ok: true, data: firstReview });
      await pendingA.promise;
    });
    expect(reviewSubmitButton(mounted()).props.disabled).toBe(true);
    await act(async () => {
      pendingB.resolve({ ok: true, data: secondReview });
      await pendingB.promise;
    });
    expect(reviewSubmitButton(mounted()).props.disabled).toBe(false);
    expect(text(mounted().root)).toContain("复核记录已保存并写入审计日志。");
  });

  it("lets the latest unloaded queue handoff own evidence, notes, filters, and review draft", async () => {
    const current = session("session-current", "current-key", "current", "watch", "当前备注");
    const unloadedA = session("session-a", "a-key", "tester-a", "fail", "A 备注");
    const unloadedB = session("session-b", "b-key", "tester-b", "pass", "B 备注");
    const sharedData = data(
      [current],
      [
        tester("current-key", "current", { pass: 0, watch: 1, fail: 0 }),
        tester("a-key", "tester-a", { pass: 0, watch: 0, fail: 1 }),
        tester("b-key", "tester-b", { pass: 1, watch: 0, fail: 0 })
      ]
    );
    const reviewA = review(unloadedA.sessionId, { title: "未加载复核 A" });
    const reviewB = review(unloadedB.sessionId, { title: "未加载复核 B" });
    sharedData.operations = operations([reviewA, reviewB]);
    const loadA = Promise.withResolvers<TesterSessionSummary | null>();
    const loadB = Promise.withResolvers<TesterSessionSummary | null>();
    vi.mocked(sharedData.loadSession).mockImplementation((sessionId: string) =>
      sessionId === unloadedA.sessionId ? loadA.promise : loadB.promise
    );
    const sharedAgent = agent();
    const sharedUser = user();
    const renderWith = async (nextData: AdminTestingData) => {
      await act(async () => {
        mounted().update(
          <EvidenceWorkspace
            active
            requestedSessionId={null}
            onRequestedSessionHandled={vi.fn()}
            agent={sharedAgent}
            user={sharedUser}
            data={nextData}
          />
        );
      });
    };
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={sharedAgent}
          user={sharedUser}
          data={sharedData}
        />
      );
    });
    openReviewTab(mounted());

    const queueLinks = mounted().root.findAll(
      (node) => node.type === "button" && node.props.className === "reviewEvidenceLink"
    );
    act(() => queueLinks[0]!.props.onClick());
    act(() => queueLinks[1]!.props.onClick());
    await act(async () => {
      loadB.resolve(unloadedB);
      await loadB.promise;
    });
    const dataWithB = {
      ...sharedData,
      sessions: [current, unloadedB],
      sessionDetails: { ...sharedData.sessionDetails, [unloadedB.sessionId]: unloadedB },
      searchResults: [current, unloadedB],
      sessionTotal: 2
    };
    await renderWith(dataWithB);
    expect(reviewTitleInput(mounted()).props.value).toBe("未加载复核 B");
    expect(textarea(mounted(), NOTES_PLACEHOLDER).props.value).toBe("B 备注");
    expect(mounted().root.find((node) => node.type === "button" && text(node) === "通过").props["aria-pressed"]).toBe(
      true
    );

    await act(async () => {
      loadA.resolve(unloadedA);
      await loadA.promise;
    });
    expect(testerSelect(mounted()).props.value).toBe("tester-b");
    const selectedSessionButton = mounted().root.find(
      (node) => node.type === "button" && node.props.className === "sessionButton active"
    );
    expect(text(selectedSessionButton)).toContain("tester-b目标用例");
    expect(mounted().root.find((node) => node.type === "button" && text(node) === "通过").props["aria-pressed"]).toBe(
      true
    );
    expect(textarea(mounted(), NOTES_PLACEHOLDER).props.value).toBe("B 备注");
    expect(reviewTitleInput(mounted()).props.value).toBe("未加载复核 B");
  });

  it.each(["ordinary session row", "overview requested session"] as const)(
    "invalidates a pending queue handoff after a newer %s intent",
    async (navigationKind) => {
      const unloadedA = session("session-a", "a-key", "tester-a", "fail", "A 备注");
      const selectedB = session("session-b", "b-key", "tester-b", "pass", "B 备注");
      const sharedData = data(
        [selectedB],
        [
          tester("b-key", "tester-b", { pass: 1, watch: 0, fail: 0 }),
          tester("a-key", "tester-a", { pass: 0, watch: 0, fail: 1 })
        ]
      );
      const reviewA = review(unloadedA.sessionId, { title: "未加载复核 A" });
      const reviewB = review(selectedB.sessionId, { title: "已选择复核 B" });
      sharedData.operations = operations([reviewA, reviewB]);
      const loadA = Promise.withResolvers<TesterSessionSummary | null>();
      vi.mocked(sharedData.loadSession).mockImplementation((sessionId: string) =>
        sessionId === unloadedA.sessionId ? loadA.promise : Promise.resolve(selectedB)
      );
      const sharedAgent = agent();
      const sharedUser = user();
      const onRequestedSessionHandled = vi.fn();
      const renderEvidence = async (requestedSessionId: string | null, focusRequestKey: number) => {
        await act(async () => {
          mounted().update(
            <EvidenceWorkspace
              active
              focusRequestKey={focusRequestKey}
              requestedSessionId={requestedSessionId}
              onRequestedSessionHandled={onRequestedSessionHandled}
              agent={sharedAgent}
              user={sharedUser}
              data={sharedData}
            />
          );
        });
      };
      await act(async () => {
        renderer = create(
          <EvidenceWorkspace
            active
            focusRequestKey={0}
            requestedSessionId={null}
            onRequestedSessionHandled={onRequestedSessionHandled}
            agent={sharedAgent}
            user={sharedUser}
            data={sharedData}
          />
        );
      });
      openReviewTab(mounted());
      await flush();

      const queueA = mounted().root.find(
        (node) => node.type === "button" && node.props.className === "reviewEvidenceLink" && text(node).includes("A")
      );
      act(() => queueA.props.onClick());
      if (navigationKind === "ordinary session row") {
        const sessionBButton = mounted().root.find(
          (node) => node.type === "button" && String(node.props.className).startsWith("sessionButton")
        );
        expect(text(sessionBButton)).toContain("tester-b");
        act(() => sessionBButton.props.onClick());
      } else {
        await renderEvidence(selectedB.sessionId, 1);
        await flush();
        // A requested session resets the detail tab to "conversation"; the
        // handoff keeps the review composer on the review tab.
        openReviewTab(mounted());
      }
      expect(reviewTitleInput(mounted()).props.value).toBe("已选择复核 B");

      await act(async () => {
        loadA.resolve(unloadedA);
        await loadA.promise;
      });
      // The chosen session is asserted via its list button, notes, and review
      // draft; tester-row selection follows the explicit tester filter, which
      // "ordinary session row" navigation legitimately leaves on "All testers".
      const selectedSessionButton = mounted().root.find(
        (node) => node.type === "button" && node.props.className === "sessionButton active"
      );
      expect(text(selectedSessionButton)).toContain("tester-b目标用例");
      const expectedQuality = navigationKind === "ordinary session row" ? "全部" : "通过";
      expect(
        mounted().root.find((node) => node.type === "button" && text(node) === expectedQuality).props["aria-pressed"]
      ).toBe(true);
      expect(textarea(mounted(), NOTES_PLACEHOLDER).props.value).toBe("B 备注");
      expect(reviewTitleInput(mounted()).props.value).toBe("已选择复核 B");
    }
  );

  it("reconciles a clean review draft when the same review revision changes", async () => {
    const selected = session("selected-session", "selected-key", "selected", "fail", "");
    const firstReview = review(selected.sessionId, { title: "服务端版本 1", updatedAt: 1 });
    const sharedData = data([selected], [tester("selected-key", "selected", { pass: 0, watch: 0, fail: 1 })]);
    sharedData.operations = operations([firstReview]);
    const sharedAgent = agent();
    const sharedUser = user();
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={sharedAgent}
          user={sharedUser}
          data={sharedData}
        />
      );
    });
    openReviewTab(mounted());
    expect(reviewTitleInput(mounted()).props.value).toBe("服务端版本 1");

    const updatedReview = { ...firstReview, title: "服务端版本 2", updatedAt: 2 };
    await act(async () => {
      mounted().update(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={sharedAgent}
          user={sharedUser}
          data={{ ...sharedData, operations: operations([updatedReview]) }}
        />
      );
    });
    expect(reviewTitleInput(mounted()).props.value).toBe("服务端版本 2");
  });

  it("preserves a dirty review draft through hidden polling, resolution, and replacement", async () => {
    const selected = session("selected-session", "selected-key", "selected", "fail", "");
    const firstReview = review(selected.sessionId, { title: "初始服务端标题", updatedAt: 1 });
    const sharedData = data([selected], [tester("selected-key", "selected", { pass: 0, watch: 0, fail: 1 })]);
    sharedData.operations = operations([firstReview]);
    const sharedAgent = agent();
    const sharedUser = user();
    const renderReviews = async (reviews: TestingReview[], active: boolean) => {
      await act(async () => {
        mounted().update(
          <EvidenceWorkspace
            active={active}
            requestedSessionId={null}
            onRequestedSessionHandled={vi.fn()}
            agent={sharedAgent}
            user={sharedUser}
            data={{ ...sharedData, operations: operations(reviews) }}
          />
        );
      });
    };
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={sharedAgent}
          user={sharedUser}
          data={sharedData}
        />
      );
    });
    openReviewTab(mounted());
    act(() => reviewTitleInput(mounted()).props.onChange({ target: { value: "未保存复核草稿" } }));

    await renderReviews([{ ...firstReview, title: "轮询版本", updatedAt: 2 }], false);
    expect(reviewTitleInput(mounted()).props.value).toBe("未保存复核草稿");
    await renderReviews([{ ...firstReview, status: "resolved", title: "已解决版本", updatedAt: 3 }], false);
    expect(reviewTitleInput(mounted()).props.value).toBe("未保存复核草稿");
    await renderReviews(
      [review(selected.sessionId, { id: "replacement-review", title: "替换复核", updatedAt: 4 })],
      false
    );
    expect(reviewTitleInput(mounted()).props.value).toBe("未保存复核草稿");
    await renderReviews(
      [review(selected.sessionId, { id: "replacement-review", title: "替换复核", updatedAt: 4 })],
      true
    );
    expect(reviewTitleInput(mounted()).props.value).toBe("未保存复核草稿");
  });

  it("cleans only the submitted current review draft after a successful save", async () => {
    const selected = session("selected-session", "selected-key", "selected", "fail", "");
    const firstReview = review(selected.sessionId, { title: "初始标题", updatedAt: 1 });
    const sharedData = data([selected], [tester("selected-key", "selected", { pass: 0, watch: 0, fail: 1 })]);
    sharedData.operations = operations([firstReview]);
    const pending = Promise.withResolvers<Awaited<ReturnType<AdminTestingData["saveReview"]>>>();
    vi.mocked(sharedData.saveReview).mockReturnValue(pending.promise);
    const sharedAgent = agent();
    const sharedUser = user();
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={sharedAgent}
          user={sharedUser}
          data={sharedData}
        />
      );
    });
    openReviewTab(mounted());
    act(() => reviewTitleInput(mounted()).props.onChange({ target: { value: "提交版本" } }));
    act(() => reviewSubmitButton(mounted()).props.onClick());
    act(() => reviewTitleInput(mounted()).props.onChange({ target: { value: "保存期间的新编辑" } }));
    await act(async () => {
      pending.resolve({ ok: true, data: { ...firstReview, title: "提交版本", updatedAt: 2 } });
      await pending.promise;
    });
    await act(async () => {
      mounted().update(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={sharedAgent}
          user={sharedUser}
          data={{
            ...sharedData,
            operations: operations([{ ...firstReview, title: "服务器后续版本", updatedAt: 3 }])
          }}
        />
      );
    });
    expect(reviewTitleInput(mounted()).props.value).toBe("保存期间的新编辑");
  });

  it("clears a submitted review stash after switching sessions before the save resolves", async () => {
    const first = session("session-a", "a-key", "tester-a", "fail", "");
    const second = session("session-b", "b-key", "tester-b", "pass", "");
    const reviewA = review(first.sessionId, { title: "A 初始标题", updatedAt: 1 });
    const sharedData = data(
      [first, second],
      [
        tester("a-key", "tester-a", { pass: 0, watch: 0, fail: 1 }),
        tester("b-key", "tester-b", { pass: 1, watch: 0, fail: 0 })
      ]
    );
    sharedData.operations = operations([reviewA]);
    const pending = Promise.withResolvers<Awaited<ReturnType<AdminTestingData["saveReview"]>>>();
    vi.mocked(sharedData.saveReview).mockReturnValue(pending.promise);
    const sharedAgent = agent();
    const sharedUser = user();
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={sharedAgent}
          user={sharedUser}
          data={sharedData}
        />
      );
    });
    openReviewTab(mounted());

    act(() => reviewTitleInput(mounted()).props.onChange({ target: { value: "A 提交版本" } }));
    act(() => reviewSubmitButton(mounted()).props.onClick());
    expect(sharedData.saveReview).toHaveBeenCalledWith(expect.objectContaining({ sessionId: first.sessionId }));

    const sessionBButton = mounted().root.find(
      (node) =>
        node.type === "button" &&
        String(node.props.className).startsWith("sessionButton") &&
        text(node).includes("tester-b目标用例")
    );
    act(() => sessionBButton.props.onClick());

    await act(async () => {
      pending.resolve({ ok: true, data: { ...reviewA, title: "A 提交版本", updatedAt: 2 } });
      await pending.promise;
    });

    // A poll advances A's review further; returning to A must reconcile to the
    // server, proving the stale submitted stash was cleared while B was visible.
    await act(async () => {
      mounted().update(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={sharedAgent}
          user={sharedUser}
          data={{ ...sharedData, operations: operations([{ ...reviewA, title: "服务器后续版本", updatedAt: 3 }]) }}
        />
      );
    });

    const sessionAButton = mounted().root.find(
      (node) =>
        node.type === "button" &&
        String(node.props.className).startsWith("sessionButton") &&
        text(node).includes("tester-a目标用例")
    );
    act(() => sessionAButton.props.onClick());
    expect(reviewTitleInput(mounted()).props.value).toBe("服务器后续版本");
  });

  it("marks an unchanged submitted review draft clean so later polling can reconcile", async () => {
    const selected = session("selected-session", "selected-key", "selected", "fail", "");
    const firstReview = review(selected.sessionId, { title: "初始标题", updatedAt: 1 });
    const savedReview = { ...firstReview, title: "提交版本", updatedAt: 2 };
    const sharedData = data([selected], [tester("selected-key", "selected", { pass: 0, watch: 0, fail: 1 })]);
    sharedData.operations = operations([firstReview]);
    vi.mocked(sharedData.saveReview).mockResolvedValue({ ok: true, data: savedReview });
    const sharedAgent = agent();
    const sharedUser = user();
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={sharedAgent}
          user={sharedUser}
          data={sharedData}
        />
      );
    });
    openReviewTab(mounted());
    act(() => reviewTitleInput(mounted()).props.onChange({ target: { value: "提交版本" } }));
    await act(async () => reviewSubmitButton(mounted()).props.onClick());
    expect(reviewTitleInput(mounted()).props.value).toBe("提交版本");

    await act(async () => {
      mounted().update(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={sharedAgent}
          user={sharedUser}
          data={{
            ...sharedData,
            operations: operations([{ ...savedReview, title: "服务器后续版本", updatedAt: 3 }])
          }}
        />
      );
    });
    expect(reviewTitleInput(mounted()).props.value).toBe("服务器后续版本");
  });

  it("blocks a dirty replaced review from mutating the replacement until the operator adopts it", async () => {
    const selected = session("selected-session", "selected-key", "selected", "fail", "");
    const reviewA = review(selected.sessionId, { id: "review-a", title: "复核 A", updatedAt: 1 });
    const reviewB = review(selected.sessionId, { id: "review-b", title: "复核 B", updatedAt: 2 });
    const sharedData = data([selected], [tester("selected-key", "selected", { pass: 0, watch: 0, fail: 1 })]);
    sharedData.operations = operations([reviewA]);
    vi.mocked(sharedData.saveReview).mockResolvedValue({ ok: true, data: reviewB });
    const sharedAgent = agent();
    const sharedUser = user();
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={sharedAgent}
          user={sharedUser}
          data={sharedData}
        />
      );
    });
    openReviewTab(mounted());
    act(() => reviewTitleInput(mounted()).props.onChange({ target: { value: "A 的未保存草稿" } }));
    await act(async () => {
      mounted().update(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={sharedAgent}
          user={sharedUser}
          data={{ ...sharedData, operations: operations([reviewB]) }}
        />
      );
    });
    expect(reviewTitleInput(mounted()).props.value).toBe("A 的未保存草稿");

    await act(async () => reviewSubmitButton(mounted()).props.onClick());
    expect(sharedData.saveReview).not.toHaveBeenCalled();
    expect(text(mounted().root)).toContain("复核记录已变化");
    const adoptLatest = mounted().root.find((node) => node.type === "button" && text(node) === "采用最新复核");
    act(() => adoptLatest.props.onClick());
    expect(reviewTitleInput(mounted()).props.value).toBe("复核 B");

    act(() => reviewTitleInput(mounted()).props.onChange({ target: { value: "基于 B 的新草稿" } }));
    await act(async () => reviewSubmitButton(mounted()).props.onClick());
    expect(sharedData.saveReview).toHaveBeenCalledTimes(1);
    expect(sharedData.saveReview).toHaveBeenCalledWith(
      expect.objectContaining({ id: "review-b", status: "open", title: "基于 B 的新草稿" })
    );
  });

  it("selects a later active review when an earlier same-session review is resolved", async () => {
    const selected = session("selected-session", "selected-key", "selected", "fail", "");
    const resolved = review(selected.sessionId, {
      id: "review-resolved",
      status: "resolved",
      title: "已解决复核",
      updatedAt: 1
    });
    const activeReview = review(selected.sessionId, {
      id: "review-active",
      status: "triaged",
      title: "仍在处理的复核",
      updatedAt: 2
    });
    const sharedData = data([selected], [tester("selected-key", "selected", { pass: 0, watch: 0, fail: 1 })]);
    sharedData.operations = operations([resolved, activeReview]);
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={agent()}
          user={user()}
          data={sharedData}
        />
      );
    });
    openReviewTab(mounted());

    expect(reviewTitleInput(mounted()).props.value).toBe("仍在处理的复核");
    expect(text(reviewSubmitButton(mounted()))).toBe("更新复核");
    const resolvedQueueLink = mounted().root.find(
      (node) =>
        node.type === "button" && node.props.className === "reviewEvidenceLink" && text(node).includes("已解决复核")
    );
    act(() => resolvedQueueLink.props.onClick());
    expect(reviewTitleInput(mounted()).props.value).toBe("仍在处理的复核");
  });
});

describe("EvidenceWorkspace testing panel presentation", () => {
  it("renders a human-only testing view and normalizes a forged diagnostics deep link", async () => {
    stubLocation("#/testing/evidence?session=plain-session&tab=diagnostics");
    const base = session("plain-session", "plain-key", "plain-tester", "fail", "普通备注");
    const plain: TesterSessionSummary = {
      ...base,
      latencySamples: 1,
      avgLatencyMs: 950,
      p95LatencyMs: 950,
      turns: [
        {
          sessionId: "plain-session",
          at: 150,
          speaker: "rider",
          text: "Max，前面路况怎么样？",
          final: true,
          feedback: "回答不对"
        }
      ],
      evaluation: {
        ...base.evaluation,
        checks: [
          { id: "safety", label: "Unsafe advice", status: "fail", detail: "UNSAFE_CODE_42 in reply text." },
          { id: "latency", label: "P95 latency", status: "fail", detail: "P95 950ms exceeded 800ms budget." }
        ]
      }
    };
    const sharedData = data([plain], [tester("plain-key", "plain-tester", { pass: 0, watch: 0, fail: 1 })]);
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={agent()}
          user={user()}
          data={sharedData}
        />
      );
    });
    await flush();

    // Conversation plus the reviewer/admin review tab — no raw diagnostics.
    const tabLabels = mounted()
      .root.findAll((node) => node.type === "button" && node.props.role === "tab")
      .map((node) => text(node));
    expect(tabLabels).toEqual(["对话", "复核"]);

    const rootText = text(mounted().root);
    // No system identifiers, telemetry, hashes, versions, or addresses.
    expect(rootText).not.toContain("plain-session");
    expect(rootText).not.toContain("plain-key");
    expect(rootText).not.toContain("abcdef123456");
    expect(rootText).not.toContain("policy-v1");
    expect(rootText).not.toContain("127.0.0.1");
    expect(rootText).not.toContain("0.1.0");
    expect(rootText).not.toContain("P95");
    expect(rootText).not.toContain("950ms");
    expect(rootText).not.toContain("评分");
    expect(rootText).not.toContain("UNSAFE_CODE_42");
    expect(rootText).not.toContain("exceeded 800ms budget");
    expect(rootText).not.toContain("有效证据");

    // Readable row and readable expanded result, including actionable reasons
    // derived from check ids/status — never the raw check detail.
    const row = mounted().root.find(
      (node) => node.type === "button" && node.props.className === "sessionButton active"
    );
    expect(text(row)).toContain("plain-tester目标用例");
    expect(text(row)).toContain("plain-tester");
    expect(rootText).toContain("回答不对");

    // The forged technical deep link is normalized out of the URL.
    expect(window.location.hash).toBe("#/testing/evidence?session=plain-session");
  });

  it("reads the technical details in the interface's language", async () => {
    stubLocation("#/testing/evidence?session=tech-session&tab=diagnostics");
    vi.stubGlobal("localStorage", {
      getItem: () => "en-US",
      setItem: () => undefined,
      removeItem: () => undefined
    });
    const base = session("tech-session", "tech-key", "tech-tester", "watch", "备注");
    const tech: TesterSessionSummary = {
      ...base,
      platform: "ios",
      capturedEvaluation: { ...base.capturedEvaluation, quality: "pass", score: 100 },
      evaluation: {
        ...base.evaluation,
        quality: "watch",
        score: 70,
        checks: [{ id: "latency", label: "P95 latency", status: "warn", detail: "Slow." }]
      }
    };
    const sharedData = data([tech], [tester("tech-key", "tech-tester", { pass: 0, watch: 1, fail: 0 })]);
    await act(async () => {
      renderer = create(
        <LanguageProvider>
          <EvidenceWorkspace
            active
            technical
            requestedSessionId={null}
            onRequestedSessionHandled={vi.fn()}
            agent={agent()}
            user={user()}
            data={sharedData}
          />
        </LanguageProvider>
      );
    });
    await flush();

    const panel = text(mounted().root.findByProps({ className: "adminCollapsible evidenceTechnical" }));
    expect(panel).toContain("iPhone");
    expect(panel).not.toMatch(/\bios\b/);
    expect(panel).toContain("Captured Passed / 100");
    expect(panel).toContain("current policy replay Needs attention / 70");
    expect(panel).toContain("Needs attention");
    expect(panel).not.toMatch(/PASS|WATCH|FAIL|WARN/);
  });

  describe.each([
    {
      language: "zh-CN",
      breakdown: "3 未通过 · 2 需关注 · 1 通过",
      failed: "未通过",
      passed: "通过",
      invalid: "无效证据"
    },
    {
      language: "en-US",
      breakdown: "3 Failed · 2 Needs attention · 1 Passed",
      failed: "Failed",
      passed: "Passed",
      invalid: "INVALID EVIDENCE"
    }
  ])("quality labels in $language", ({ language, breakdown, failed, passed, invalid }) => {
    async function renderTesterView(counts: TesterStats["qualityCounts"], mutate?: (stats: TestingStats) => void) {
      stubLocation("#/testing/evidence?tester=count-tester");
      vi.stubGlobal("localStorage", {
        getItem: () => language,
        setItem: () => undefined,
        removeItem: () => undefined
      });
      const rows = [tester("count-key", "count-tester", counts)];
      const sharedData = data([session("count-session", "count-key", "count-tester", "fail", "备注")], rows);
      mutate?.(sharedData.testing!);
      await act(async () => {
        renderer = create(
          <LanguageProvider>
            <EvidenceWorkspace
              active
              technical
              requestedSessionId={null}
              onRequestedSessionHandled={vi.fn()}
              agent={agent()}
              user={user()}
              data={sharedData}
            />
          </LanguageProvider>
        );
      });
      await flush();
      return mounted().root;
    }

    it("shows the per-quality counts in the tester table and its detail line", async () => {
      const root = await renderTesterView({ pass: 1, watch: 2, fail: 3 });
      const cell = root.findByProps({ className: "qualityBreakdown" });
      expect(text(cell)).toBe(breakdown);
      expect(text(root)).toContain(`${breakdown} ·`);
      expect(text(root)).not.toMatch(/\b(FAIL|WATCH|PASS)\b/);
    });

    it("names a failing overall quality in the testing header", async () => {
      const root = await renderTesterView({ pass: 1, watch: 2, fail: 3 });
      expect(text(root.findByProps({ className: "testQuality alert" }).findByType("strong"))).toBe(failed);
    });

    it("names a passing overall quality in the testing header", async () => {
      const root = await renderTesterView({ pass: 2, watch: 0, fail: 0 });
      expect(text(root.findByProps({ className: "testQuality good" }).findByType("strong"))).toBe(passed);
    });

    it("names evidence that is all invalid", async () => {
      const root = await renderTesterView({ pass: 0, watch: 0, fail: 1 }, (stats) => {
        stats.totals.validTestSessions = 0;
        stats.totals.invalidTestSessions = 1;
      });
      expect(text(root.findByProps({ className: "testQuality invalid" }).findByType("strong"))).toBe(invalid);
    });
  });

  it("never grants a tester technical mode, even when the technical prop is forged", async () => {
    stubLocation("#/testing/evidence?session=plain-session&tab=diagnostics");
    const plain = session("plain-session", "plain-key", "plain-tester", "fail", "普通备注");
    const sharedData = data([plain], [tester("plain-key", "plain-tester", { pass: 0, watch: 0, fail: 1 })]);
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          technical
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={agent()}
          user={user({ id: "tester-user", username: "plain-tester", role: "tester" })}
          data={sharedData}
        />
      );
    });
    await flush();

    const tabLabels = mounted()
      .root.findAll((node) => node.type === "button" && node.props.role === "tab")
      .map((node) => text(node));
    expect(tabLabels).toEqual(["对话"]);
    const rootText = text(mounted().root);
    expect(rootText).not.toContain("诊断");
    expect(rootText).not.toContain("导出统计");
    expect(rootText).not.toContain("清除全部证据");
    expect(rootText).not.toContain("删除会话");
    expect(rootText).not.toContain("127.0.0.1");
    expect(rootText).not.toContain("abcdef123456");
    // The forged technical tab is normalized even for a tester.
    expect(window.location.hash).toBe("#/testing/evidence?session=plain-session");
  });

  it("keeps notes and review drafts while switching between sessions and diagnostics sections", async () => {
    const url = stubLocation("#/testing/evidence");
    const first = session("session-first", "first-key", "first", "fail", "A 服务端备注");
    const sharedData = data([first], [tester("first-key", "first", { pass: 0, watch: 0, fail: 1 })]);
    const sharedAgent = agent();
    const sharedUser = user();
    // The shell keeps one instance mounted and only flips the technical prop
    // when the operator moves between the Sessions and Diagnostics sections.
    const renderWith = async (technical: boolean) => {
      await act(async () => {
        mounted().update(
          <EvidenceWorkspace
            active
            technical={technical}
            requestedSessionId={null}
            onRequestedSessionHandled={vi.fn()}
            agent={sharedAgent}
            user={sharedUser}
            data={sharedData}
          />
        );
      });
    };
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={sharedAgent}
          user={sharedUser}
          data={sharedData}
        />
      );
    });
    await flush();
    openReviewTab(mounted());
    await act(async () => {
      notesTextarea(mounted()).props.onChange({ target: { value: "跨区块备注草稿" } });
      reviewTitleInput(mounted()).props.onChange({ target: { value: "跨区块复核草稿" } });
    });

    // Switching to the advanced diagnostics section keeps this instance
    // mounted: the drafts and the selection survive, and the authored URL
    // stays on the diagnostics section instead of collapsing into evidence.
    url.setHash("#/testing/diagnostics");
    await renderWith(true);
    await flush();
    openReviewTab(mounted());
    expect(notesTextarea(mounted()).props.value).toBe("跨区块备注草稿");
    expect(reviewTitleInput(mounted()).props.value).toBe("跨区块复核草稿");
    expect(
      text(mounted().root.find((node) => node.type === "button" && node.props.className === "sessionButton active"))
    ).toContain("first目标用例");
    expect(window.location.hash).toContain("#/testing/diagnostics?session=session-first");
    expect(
      mounted()
        .root.findAll((node) => node.type === "button" && node.props.role === "tab")
        .map((node) => text(node))
    ).toEqual(["对话", "诊断", "复核"]);

    // Switching back to the plain Sessions section keeps the same drafts and
    // re-authors the URL under the evidence section.
    url.setHash("#/testing/evidence");
    await renderWith(false);
    await flush();
    openReviewTab(mounted());
    expect(notesTextarea(mounted()).props.value).toBe("跨区块备注草稿");
    expect(reviewTitleInput(mounted()).props.value).toBe("跨区块复核草稿");
    expect(window.location.hash).toContain("#/testing/evidence?session=session-first");
    expect(
      mounted()
        .root.findAll((node) => node.type === "button" && node.props.role === "tab")
        .map((node) => text(node))
    ).toEqual(["对话", "复核"]);
  });

  it("renders a human-only view for a tester forging the diagnostics section URL", async () => {
    stubLocation("#/testing/diagnostics?session=plain-session&build=abcdef123456&tab=diagnostics");
    const plain = session("plain-session", "plain-key", "plain-tester", "fail", "普通备注");
    const sharedData = data([plain], [tester("plain-key", "plain-tester", { pass: 0, watch: 0, fail: 1 })]);
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          technical
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={agent()}
          user={user({ id: "tester-user", username: "plain-tester", role: "tester" })}
          data={sharedData}
        />
      );
    });
    await flush();

    // The role gate ignores the forged technical prop and the forged section:
    // no diagnostics tab, no build filter, no raw identifiers or telemetry.
    const tabLabels = mounted()
      .root.findAll((node) => node.type === "button" && node.props.role === "tab")
      .map((node) => text(node));
    expect(tabLabels).toEqual(["对话"]);
    const rootText = text(mounted().root);
    expect(rootText).not.toContain("构建");
    expect(rootText).not.toContain("abcdef123456");
    expect(rootText).not.toContain("评分");
    expect(rootText).toContain("plain-tester目标用例");

    // The forged build filter and diagnostics tab are normalized out of the URL.
    expect(window.location.hash).toBe("#/testing/diagnostics?session=plain-session");
  });

  it("normalizes a diagnostics tab arriving via Back/Forward outside technical mode", async () => {
    const url = stubLocation("#/testing/evidence?session=plain-session");
    const plain = session("plain-session", "plain-key", "plain-tester", "pass", "普通备注");
    const sharedData = data([plain], [tester("plain-key", "plain-tester", { pass: 1, watch: 0, fail: 0 })]);
    await act(async () => {
      renderer = create(
        <EvidenceWorkspace
          active
          requestedSessionId={null}
          onRequestedSessionHandled={vi.fn()}
          agent={agent()}
          user={user()}
          data={sharedData}
        />
      );
    });
    await flush();
    expect(window.location.hash).toBe("#/testing/evidence?session=plain-session");

    // Browser Back lands on a stale technical deep link.
    url.setHash("#/testing/evidence?session=plain-session&tab=diagnostics");
    await flush();

    expect(window.location.hash).toBe("#/testing/evidence?session=plain-session");
    const tabLabels = mounted()
      .root.findAll((node) => node.type === "button" && node.props.role === "tab")
      .map((node) => text(node));
    expect(tabLabels).toEqual(["对话", "复核"]);
    expect(text(mounted().root)).not.toContain("评分");
  });
});

describe("Quality overview release-gate guards", () => {
  function currentRun(overrides: Partial<TestingRun> = {}): TestingRun {
    return {
      id: "current-run",
      name: "Current release",
      build: "abcdef123456",
      status: "ready",
      owner: "admin",
      createdAt: 1,
      updatedAt: 2,
      policyVersion: "policy-v1",
      requirements: [],
      assignments: [],
      notes: "",
      ...overrides
    };
  }

  it.each(["open", "triaged"] as const)("blocks the overview for a current run's %s safety review", async (status) => {
    const snapshot = testing([], []);
    const current = operations([review("adas-failure", { runId: "current-run", status, severity: "critical" })]);
    current.runs = [currentRun()];
    await act(async () => {
      renderer = create(
        <QualityOverview
          agent={agent()}
          testing={snapshot}
          sessions={[]}
          operations={current}
          onOpenEvidence={vi.fn()}
          onOpenReleases={vi.fn()}
        />
      );
    });
    const card = mounted().root.find((node) => node.type === "button" && text(node).includes("发布门禁"));
    expect(text(card.findByType("strong"))).toBe("受阻");
    expect(text(mounted().root)).toContain("本运行未完成的证据复核");
  });

  it("keeps a manually blocked current run blocked even when numeric checks pass", async () => {
    const current = operations([]);
    current.runs = [currentRun({ status: "blocked" })];
    await act(async () => {
      renderer = create(
        <QualityOverview
          agent={agent()}
          testing={testing([], [])}
          sessions={[]}
          operations={current}
          onOpenEvidence={vi.fn()}
          onOpenReleases={vi.fn()}
        />
      );
    });
    const card = mounted().root.find((node) => node.type === "button" && text(node).includes("发布门禁"));
    expect(text(card.findByType("strong"))).toBe("受阻");
  });

  it("shows the same blocked run to testers whose role-scoped runs have no operations metadata", async () => {
    await act(async () => {
      renderer = create(
        <QualityOverview
          agent={agent()}
          testing={testing([], [])}
          sessions={[]}
          operations={null}
          runs={[currentRun({ status: "blocked" })]}
          onOpenEvidence={vi.fn()}
          onOpenReleases={vi.fn()}
        />
      );
    });
    const card = mounted().root.find((node) => node.type === "button" && text(node).includes("发布门禁"));
    expect(text(card.findByType("strong"))).toBe("受阻");
  });

  it("waits for authoritative release review when only a tester's partial assignments are available", async () => {
    await act(async () => {
      renderer = create(
        <QualityOverview
          agent={agent()}
          testing={testing([], [])}
          sessions={[]}
          operations={null}
          runs={[currentRun()]}
          onOpenEvidence={vi.fn()}
          onOpenReleases={vi.fn()}
        />
      );
    });
    const card = mounted().root.find((node) => node.type === "button" && text(node).includes("发布门禁"));
    expect(text(card.findByType("strong"))).toBe("等待");
    expect(text(mounted().root)).toContain("等待发布复核信息");
  });

  it("requires current-run coverage before showing awaiting approval", async () => {
    const current = operations([]);
    current.runs = [
      currentRun({
        requirements: [
          {
            id: "required-adas",
            testCaseId: "adas-alert-interrupt",
            platform: "android",
            networkType: "any",
            language: "any",
            requiredValidSessions: 2
          }
        ]
      })
    ];
    await act(async () => {
      renderer = create(
        <QualityOverview
          agent={agent()}
          testing={testing([], [])}
          sessions={[]}
          operations={current}
          onOpenEvidence={vi.fn()}
          onOpenReleases={vi.fn()}
        />
      );
    });
    const card = mounted().root.find((node) => node.type === "button" && text(node).includes("发布门禁"));
    expect(text(card.findByType("strong"))).toBe("受阻");
    expect(text(mounted().root)).toContain("完成全部覆盖要求");
  });

  it("scopes overview blockers to the latest matching run and ignores resolved reviews", async () => {
    const current = operations([
      review("old-adas", { runId: "old-run", status: "open" }),
      review("fixed-adas", { runId: "current-run", status: "resolved" })
    ]);
    current.runs = [currentRun({ id: "old-run", updatedAt: 1, status: "blocked" }), currentRun()];
    await act(async () => {
      renderer = create(
        <QualityOverview
          agent={agent()}
          testing={testing([], [])}
          sessions={[]}
          operations={current}
          onOpenEvidence={vi.fn()}
          onOpenReleases={vi.fn()}
        />
      );
    });
    const card = mounted().root.find((node) => node.type === "button" && text(node).includes("发布门禁"));
    expect(text(card.findByType("strong"))).toBe("待批准");
  });

  it.each(["stale", "loading", "error"] as const)(
    "does not certify an approved snapshot when Admin data is %s",
    async (dataStatus) => {
      const current = operations([]);
      current.approvedBaselineBuild = "abcdef123456";
      await act(async () => {
        renderer = create(
          <QualityOverview
            agent={agent()}
            testing={testing([], [])}
            sessions={[]}
            operations={current}
            dataStatus={dataStatus}
            onOpenEvidence={vi.fn()}
            onOpenReleases={vi.fn()}
          />
        );
      });
      const card = mounted().root.find((node) => node.type === "button" && text(node).includes("发布门禁"));
      expect(text(card.findByType("strong"))).toBe("等待");
      expect(text(mounted().root)).toContain("发布数据尚未同步");
    }
  );

  it("waits for matching evidence when health advances beyond an approved testing snapshot", async () => {
    const snapshot = testing([], []);
    snapshot.releaseGate.status = "pass";
    snapshot.regression.baselineSource = "none";
    const approved = operations([]);
    approved.approvedBaselineBuild = snapshot.releaseGate.build;
    const nextAgent = {
      ...agent(),
      health: { ...agent().health!, build: { ...agent().health!.build!, gitCommit: "fedcba654321" } }
    };
    await act(async () => {
      renderer = create(
        <QualityOverview
          agent={nextAgent}
          testing={snapshot}
          sessions={[]}
          operations={approved}
          onOpenEvidence={vi.fn()}
          onOpenReleases={vi.fn()}
        />
      );
    });
    const card = mounted().root.find((node) => node.type === "button" && text(node).includes("发布门禁"));
    expect(text(card.findByType("strong"))).toBe("等待");
    expect(text(mounted().root)).not.toContain("已批准");
    expect(text(mounted().root)).toContain("证据构建与当前构建不一致");
  });

  it("does not present a passed quality gate as release PASS when regression fails", async () => {
    const snapshot = testing([], []);
    snapshot.releaseGate.status = "pass";
    snapshot.regression.baselineSource = "latest-valid";
    snapshot.regression.status = "fail";
    snapshot.regression.findings = [
      { id: "wake-latency", status: "fail", label: "iOS wake", detail: "Latency increased by 259ms." }
    ];
    await act(async () => {
      renderer = create(
        <QualityOverview
          agent={agent()}
          testing={snapshot}
          sessions={[]}
          operations={operations([])}
          onOpenEvidence={vi.fn()}
          onOpenReleases={vi.fn()}
        />
      );
    });
    const card = mounted().root.find((node) => node.type === "button" && text(node).includes("发布门禁"));
    expect(text(card.findByType("strong"))).toBe("受阻");
    expect(text(mounted().root)).toContain("Latency increased by 259ms.");
  });

  it("distinguishes awaiting approval from an approved passing release", async () => {
    const snapshot = testing([], []);
    snapshot.releaseGate.status = "pass";
    snapshot.regression.baselineSource = "none";
    await act(async () => {
      renderer = create(
        <QualityOverview
          agent={agent()}
          testing={snapshot}
          sessions={[]}
          operations={operations([])}
          onOpenEvidence={vi.fn()}
          onOpenReleases={vi.fn()}
        />
      );
    });
    const card = () => mounted().root.find((node) => node.type === "button" && text(node).includes("发布门禁"));
    expect(text(card().findByType("strong"))).toBe("待批准");
    const approved = operations([]);
    approved.approvedBaselineBuild = snapshot.releaseGate.build;
    await act(async () =>
      mounted().update(
        <QualityOverview
          agent={agent()}
          testing={snapshot}
          sessions={[]}
          operations={approved}
          onOpenEvidence={vi.fn()}
          onOpenReleases={vi.fn()}
        />
      )
    );
    expect(text(card().findByType("strong"))).toBe("已批准");
  });

  it("shows a healthy inactive voice session and localizes testing header and waiting KPI", async () => {
    const previousWindow = window;
    const previousDocument = globalThis.document;
    const previousHTMLElement = globalThis.HTMLElement;
    vi.stubGlobal("window", {
      location: { hash: "#/testing/quality" },
      setInterval,
      clearInterval,
      setTimeout,
      clearTimeout,
      addEventListener: () => undefined,
      removeEventListener: () => undefined
    });
    vi.stubGlobal("document", {
      activeElement: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined
    });
    vi.stubGlobal("HTMLElement", class {});
    const waiting = testing([], []);
    waiting.releaseGate.status = "waiting";
    vi.spyOn(testingApi, "fetchSummary").mockResolvedValue({ ok: true, data: waiting });
    vi.spyOn(testingApi, "fetchSessions").mockResolvedValue({ ok: true, data: { items: [], total: 0 } });
    vi.spyOn(testingApi, "fetchOperations").mockResolvedValue({
      ok: true,
      data: { operations: operations([]), policies: [policy()] }
    });
    const idleAgent = {
      ...agent(),
      connected: false,
      listening: false,
      starting: false,
      connectionState: "offline" as const
    };
    const renderWorkspace = (nextAgent: HelmetAgent) => (
      <LanguageProvider>
        <OperationsWorkspace agent={nextAgent} user={user()} onAuthenticationExpired={vi.fn()} onClose={vi.fn()} />
      </LanguageProvider>
    );
    try {
      await act(async () => {
        renderer = create(renderWorkspace(idleAgent));
      });
      act(() =>
        mounted()
          .root.find((node) => node.type === "button" && node.children.includes("EN"))
          .props.onClick()
      );
      const header = mounted().root.findByProps({ className: "adminWorkspaceContext" });
      expect(text(header)).toContain("Voice session inactive");
      expect(text(header)).not.toContain("Relay offline");
      const gate = mounted().root.find((node) => node.type === "button" && text(node).includes("Release gate"));
      expect(text(gate.findByType("strong"))).toBe("Waiting");

      await act(async () => {
        mounted().update(renderWorkspace({ ...idleAgent, connectionState: "connecting", starting: true }));
      });
      expect(text(header)).toContain("Voice · Connecting");
      await act(async () => {
        mounted().update(renderWorkspace({ ...idleAgent, connected: true, connectionState: "degraded" }));
      });
      expect(text(header)).toContain("Voice · Degraded");
      await act(async () => {
        mounted().update(renderWorkspace({ ...idleAgent, health: null }));
      });
      await act(async () => {
        mounted().update(renderWorkspace({ ...idleAgent, listening: true }));
      });
      expect(text(header)).toContain("Voice · Offline");
      act(() =>
        mounted()
          .root.find((node) => node.type === "button" && node.children.includes("中文"))
          .props.onClick()
      );
      await act(async () => {
        mounted().update(renderWorkspace(idleAgent));
      });
      expect(text(header)).toContain("语音会话未开启");
      expect(text(gate.findByType("strong"))).toBe("等待");
    } finally {
      await act(async () => renderer?.unmount());
      renderer = null;
      vi.stubGlobal("window", previousWindow);
      vi.stubGlobal("document", previousDocument);
      vi.stubGlobal("HTMLElement", previousHTMLElement);
    }
  });
});
