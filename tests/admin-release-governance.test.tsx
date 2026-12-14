import { act } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TestingStats } from "../shared/agent";
import {
  DEFAULT_TESTING_POLICY,
  DEFAULT_TESTING_POLICY_DESCRIPTION_ZH,
  type TestingAuditEvent,
  type TestingOperationsSnapshot,
  type TestingPolicy,
  type TestingRun,
  type TestingRunRequirement
} from "../shared/testing";
import { GovernanceWorkspace } from "../src/components/admin/GovernanceWorkspace";
import { ReleaseValidation } from "../src/components/admin/ReleaseValidation";
import { LanguageProvider, LanguageToggle } from "../src/components/LanguageToggle";
import type { AdminTestingData } from "../src/components/admin/useAdminTestingData";
import { setWorkspaceLocation } from "../src/components/admin/workspace-location";
import type { HelmetAgent } from "../src/hooks/useHelmetAgent";
import type { ApiResult } from "../src/lib/api-client";
import type { AuthUser } from "../src/lib/auth";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal("window", globalThis);

function authUser(role: AuthUser["role"]): AuthUser {
  return {
    id: role,
    username: role,
    displayName: role,
    role,
    createdAt: 1,
    lastLoginAt: 1
  };
}

function policy(version: string, latency = 800): TestingPolicy {
  return {
    version,
    createdAt: 1,
    createdBy: "admin",
    description: `策略 ${version}`,
    active: true,
    release: {
      maxFailSessions: 0,
      maxWatchSessions: 1,
      maxInvalidSessions: 0,
      maxP95LatencyMs: latency,
      minStandardSessions: 1,
      minSafetyCriticalSessions: 3,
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

function requirement(id: string): TestingRunRequirement {
  return {
    id,
    testCaseId: "standard-navigation",
    platform: "web",
    networkType: "wifi",
    language: "zh",
    requiredValidSessions: 1
  };
}

function run(): TestingRun {
  return {
    id: "run-1",
    name: "候选发布",
    build: "build-1",
    status: "ready",
    owner: "reviewer",
    createdAt: 1,
    updatedAt: 1,
    policyVersion: "v1",
    requirements: [requirement("requirement-1"), requirement("requirement-2")],
    assignments: [],
    notes: ""
  };
}

function operations(activePolicy = policy("v1"), runs = [run()]): TestingOperationsSnapshot {
  return {
    activePolicy,
    runs,
    reviews: [],
    audit: [
      {
        id: "audit-1",
        at: 1,
        actor: "admin",
        action: "policy.publish",
        targetType: "policy",
        targetId: activePolicy.version,
        detail: {}
      }
    ]
  };
}

function adminData(snapshot = operations()): AdminTestingData {
  return {
    testing: null,
    sessions: [],
    sessionDetails: {},
    operations: snapshot,
    policies: [snapshot.activePolicy],
    runs: [],
    nextCursor: undefined,
    sessionTotal: 0,
    status: "ready",
    error: null,
    lastSyncedAt: 1,
    searchResults: [],
    searchTotal: 0,
    searchCursor: undefined,
    searchStatus: "idle",
    searchError: null,
    searchSessions: vi.fn().mockResolvedValue(undefined),
    clearSearch: vi.fn(),
    refresh: vi.fn().mockResolvedValue(undefined),
    loadMore: vi.fn().mockResolvedValue(undefined),
    loadSession: vi.fn().mockResolvedValue(null),
    saveNotes: vi.fn().mockResolvedValue(true),
    clearEvidence: vi.fn().mockResolvedValue(true),
    createRun: vi.fn(),
    updateRun: vi.fn(),
    createAssignment: vi.fn(),
    saveReview: vi.fn(),
    createPolicy: vi.fn()
  };
}

function agent(): HelmetAgent {
  return {
    health: { build: { gitCommit: "build-current" } },
    setTestingAssignmentContext: vi.fn()
  } as unknown as HelmetAgent;
}

function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}

function button(renderer: ReactTestRenderer, label: string) {
  return renderer.root.find((node) => node.type === "button" && text(node) === label);
}

/** Text of the rendered audit event rows only, excluding the filter bar whose
 * dropdown options duplicate the same action labels. */
function auditEventsText(renderer: ReactTestRenderer): string {
  return renderer.root
    .findAllByProps({ className: "auditEvent" })
    .map((node) => text(node))
    .join("\n");
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

let renderer: ReactTestRenderer | null = null;

/** The renderer mounted by the current test. Tests only read it after their
 * `renderer = create(...)`, so a missing renderer is a test bug, not a state. */
function mounted(): ReactTestRenderer {
  if (!renderer) throw new Error("No component is mounted.");
  return renderer;
}

beforeEach(() => {
  const originalConsoleError = console.error;
  vi.spyOn(console, "error").mockImplementation((message: unknown, ...optionalParams: unknown[]) => {
    if (message === "react-test-renderer is deprecated. See https://react.dev/warnings/react-test-renderer") return;
    originalConsoleError(message, ...optionalParams);
  });
});

afterEach(async () => {
  if (renderer) {
    await act(async () => renderer?.unmount());
    renderer = null;
  }
  vi.restoreAllMocks();
});

type AdminLocationStub = { back: () => void; restore: () => void; hash: () => string };

/** react-test-renderer has no DOM history; stand in for location/history/hashchange
 * so URL-driven release selection can be exercised end to end. */
function stubAdminLocation(initialHash = ""): AdminLocationStub {
  const hashListeners = new Set<() => void>();
  const pushedHashes: string[] = [];
  const location = { hash: initialHash };
  const history = {
    pushState: (_state: unknown, _title: string, url: string) => {
      pushedHashes.push(location.hash);
      location.hash = url;
    },
    replaceState: (_state: unknown, _title: string, url: string) => {
      location.hash = url;
    },
    back: () => {
      const previous = pushedHashes.pop();
      if (previous !== undefined) location.hash = previous;
    }
  };
  const scope = globalThis as unknown as Record<string, unknown>;
  const originals = new Map<string, unknown>([
    ["location", scope.location],
    ["history", scope.history],
    ["addEventListener", scope.addEventListener],
    ["removeEventListener", scope.removeEventListener],
    ["dispatchEvent", scope.dispatchEvent]
  ]);
  const fireHashChange = () => {
    for (const listener of [...hashListeners]) listener();
  };
  scope.location = location;
  scope.history = history;
  scope.addEventListener = (type: string, listener: () => void) => {
    if (type === "hashchange") hashListeners.add(listener);
  };
  scope.removeEventListener = (type: string, listener: () => void) => {
    if (type === "hashchange") hashListeners.delete(listener);
  };
  scope.dispatchEvent = (event: Event) => {
    if (event.type === "hashchange") fireHashChange();
    return true;
  };
  return {
    back: () => {
      history.back();
      fireHashChange();
    },
    restore: () => {
      for (const [key, value] of originals) {
        if (value === undefined) delete scope[key];
        else scope[key] = value;
      }
    },
    hash: () => location.hash
  };
}

describe("ReleaseValidation", () => {
  let locationStub: AdminLocationStub | null = null;

  afterEach(async () => {
    // Unmount while the location/history/EventTarget stub is still installed so
    // effect cleanups (window.removeEventListener) can run, then restore globals.
    if (renderer) {
      await act(async () => renderer?.unmount());
      renderer = null;
    }
    locationStub?.restore();
    locationStub = null;
  });

  it("approves only through a dedicated two-step action that re-checks every blocker", async () => {
    const snapshot = adminData();
    const candidate = snapshot.operations!.runs[0]!;
    candidate.assignments = candidate.requirements.map((requirement, index) => ({
      id: `assignment-${index}`,
      runId: candidate.id,
      requirementId: requirement.id,
      testCaseId: requirement.testCaseId,
      assignee: "admin",
      platform: "web",
      networkType: "wifi",
      language: "zh",
      status: "complete",
      createdAt: 1,
      updatedAt: 1,
      completedSessionIds: [`session-${index}`]
    }));
    snapshot.testing = {
      releaseGate: { build: "build-1", status: "pass", blockers: [] },
      regression: { baselineSource: "none", status: "insufficient", findings: [] }
    } as unknown as TestingStats;
    let healthBuild = "build-1";
    const render = () => (
      <ReleaseValidation
        agent={{
          ...agent(),
          health: { ...agent().health!, build: { ...agent().health!.build!, gitCommit: healthBuild } }
        }}
        user={authUser("admin")}
        data={snapshot}
      />
    );
    await act(async () => {
      renderer = create(render());
    });
    const lifecycleSelect = () =>
      mounted().root.find((node) => node.type === "select" && node.props["aria-label"] === "发布运行状态");
    // The generic lifecycle select must never approve.
    expect(
      lifecycleSelect()
        .findAllByType("option")
        .map((option) => option.props.value)
    ).not.toContain("approved");
    await act(async () => lifecycleSelect().props.onChange({ target: { value: "approved" } }));
    expect(snapshot.updateRun).not.toHaveBeenCalled();
    expect(text(mounted().root)).toContain("请使用“批准发布”操作完成批准");

    // Step one: explicit confirmation showing build and readiness.
    await act(async () => button(mounted(), "批准发布…").props.onClick());
    const dialog = mounted().root.findByProps({ role: "dialog" });
    expect(text(dialog)).toContain("build-1");
    expect(text(dialog)).toContain("2/2 · 100%");
    expect(button(mounted(), "确认批准").props.disabled).toBe(false);

    // Step two re-evaluates: stale builds, moved runs, stale data and open reviews all block.
    healthBuild = "build-new";
    await act(async () => mounted().update(render()));
    expect(text(mounted().root)).toContain("证据构建与当前构建不一致");
    expect(button(mounted(), "确认批准").props.disabled).toBe(true);
    healthBuild = "build-1";
    candidate.build = "build-moved";
    await act(async () => mounted().update(render()));
    expect(text(mounted().root)).toContain("构建在确认期间发生了变化");
    expect(button(mounted(), "确认批准").props.disabled).toBe(true);
    candidate.build = "build-1";
    snapshot.status = "stale";
    await act(async () => mounted().update(render()));
    expect(text(mounted().root)).toContain("发布数据尚未同步");
    expect(button(mounted(), "确认批准").props.disabled).toBe(true);
    snapshot.status = "ready";
    snapshot.operations!.reviews = [
      {
        id: "review",
        sessionId: "session-0",
        runId: candidate.id,
        status: "open",
        severity: "high",
        owner: "admin",
        title: "Warning",
        comment: "Missing audible start",
        createdAt: 1,
        updatedAt: 1,
        createdBy: "admin"
      }
    ];
    await act(async () => mounted().update(render()));
    expect(text(mounted().root)).toContain("解决本运行未完成的证据复核");
    expect(button(mounted(), "确认批准").props.disabled).toBe(true);
    snapshot.operations!.reviews[0]!.runId = "another-run";
    await act(async () => mounted().update(render()));
    expect(button(mounted(), "确认批准").props.disabled).toBe(false);

    vi.mocked(snapshot.updateRun).mockResolvedValue({ ok: true, data: { ...candidate, status: "approved" } });
    await act(async () => button(mounted(), "确认批准").props.onClick());
    await flush();
    expect(snapshot.updateRun).toHaveBeenCalledWith(candidate.id, { status: "approved" });
    expect(text(mounted().root)).toContain("已批准");
    expect(mounted().root.findAllByProps({ role: "dialog" })).toHaveLength(0);
  });

  it.each(["fail", "watch", "insufficient"] as const)(
    "blocks the dedicated approval on a %s regression despite quality PASS",
    async (regressionStatus) => {
      const snapshot = adminData();
      snapshot.testing = {
        releaseGate: { build: "build-1", status: "pass" },
        regression: {
          baselineSource: "latest-valid",
          status: regressionStatus,
          findings: [{ id: "latency", status: "fail", label: "iOS wake", detail: "Latency increased by 259ms." }]
        }
      } as unknown as TestingStats;
      await act(async () => {
        renderer = create(<ReleaseValidation agent={agent()} user={authUser("admin")} data={snapshot} />);
      });
      const status = mounted().root.find(
        (node) => node.type === "select" && node.props["aria-label"] === "发布运行状态"
      );
      expect(status.findAllByType("option").map((option) => option.props.value)).not.toContain("approved");
      await act(async () => button(mounted(), "批准发布…").props.onClick());
      const dialog = mounted().root.findByProps({ role: "dialog" });
      expect(text(dialog)).toContain("Latency increased by 259ms.");
      expect(button(mounted(), "确认批准").props.disabled).toBe(true);
    }
  );

  it("uses English for release counts and successful create, status, and assignment actions", async () => {
    const sharedData = adminData();
    vi.mocked(sharedData.createRun).mockResolvedValue({ ok: true, data: run() });
    vi.mocked(sharedData.updateRun).mockResolvedValue({ ok: true, data: { ...run(), status: "blocked" } });
    vi.mocked(sharedData.createAssignment).mockResolvedValue({ ok: true, data: run() });
    await act(async () => {
      renderer = create(
        <LanguageProvider>
          <LanguageToggle />
          <ReleaseValidation agent={agent()} user={authUser("admin")} data={sharedData} />
        </LanguageProvider>
      );
    });
    act(() => button(mounted(), "EN").props.onClick());
    const runList = mounted().root.findByProps({ className: "releaseRunList" });
    expect(text(runList)).toContain("0/2 samples");
    act(() => button(mounted(), "New release run").props.onClick());
    await act(async () => button(mounted(), "Create release run").props.onClick());
    expect(text(mounted().root)).toContain("Release run “候选发布” created with 2 coverage requirements.");
    act(() => button(mounted(), "中文").props.onClick());
    expect(text(mounted().root)).toContain("发布运行“候选发布”已创建，包含 2 项覆盖要求。");
    act(() => button(mounted(), "EN").props.onClick());
    expect(text(mounted().root)).toContain("Release run “候选发布” created with 2 coverage requirements.");
    await act(async () =>
      mounted()
        .root.find((node) => node.type === "select" && node.props["aria-label"] === "Release run status")
        .props.onChange({ target: { value: "blocked" } })
    );
    expect(text(mounted().root)).toContain("Release run status updated to Blocked.");
    await act(async () =>
      mounted()
        .root.findAll((node) => node.type === "button" && text(node) === "Assign task")[0]!
        .props.onClick()
    );
    expect(text(mounted().root)).toContain("Coverage task assigned to admin.");
  });

  it("keeps the create draft collapsed by default, locks it while creating, and restores it after failure", async () => {
    const pending = Promise.withResolvers<ApiResult<TestingRun>>();
    const sharedData = adminData();
    vi.mocked(sharedData.createRun).mockReturnValueOnce(pending.promise);
    await act(async () => {
      renderer = create(<ReleaseValidation agent={agent()} user={authUser("admin")} data={sharedData} />);
    });
    expect(mounted().root.findAllByProps({ className: "runCreateBar" })).toHaveLength(0);
    await act(async () => button(mounted(), "新建发布运行").props.onClick());
    const draft = mounted().root.findByProps({ className: "runCreateBar" });
    act(() => draft.findAllByType("input")[0]!.props.onChange({ target: { value: "Keep this draft" } }));
    await act(async () => {
      void button(mounted(), "创建发布运行").props.onClick();
    });
    expect(draft.findAllByType("input").every((field) => field.props.disabled)).toBe(true);
    expect(button(mounted(), "正在创建…").props.disabled).toBe(true);
    pending.resolve({ ok: false, error: { kind: "unavailable", message: "Try again" } });
    await flush();
    expect(draft.findAllByType("input").every((field) => !field.props.disabled)).toBe(true);
    expect(draft.findAllByType("input")[0]!.props.value).toBe("Keep this draft");
    act(() => button(mounted(), "收起创建表单").props.onClick());
    expect(text(mounted().root.findByProps({ className: "releaseHeadActions" }))).toContain("草稿已保留");
  });

  it("keeps unrelated assignment actions enabled and shows the typed server error", async () => {
    const pending = Promise.withResolvers<ApiResult<TestingRun>>();
    const sharedData = adminData();
    vi.mocked(sharedData.createAssignment).mockReturnValueOnce(pending.promise);
    await act(async () => {
      renderer = create(<ReleaseValidation agent={agent()} user={authUser("reviewer")} data={sharedData} />);
    });

    const assignmentButtons = mounted().root.findAll((node) => node.type === "button" && text(node) === "分配任务");
    act(() => assignmentButtons[0]!.props.onClick());
    expect(assignmentButtons[0]!.props.disabled).toBe(true);
    expect(assignmentButtons[1]!.props.disabled).toBe(false);

    await act(async () => {
      pending.resolve({ ok: false, error: { kind: "conflict", message: "该覆盖任务已被分配。" } });
      await pending.promise;
    });
    expect(text(mounted().root)).toContain("该覆盖任务已被分配。");

    vi.mocked(sharedData.createAssignment).mockResolvedValueOnce({ ok: true, data: run() });
    await act(async () => assignmentButtons[1]!.props.onClick());
    await flush();
    expect(text(mounted().root)).not.toContain("该覆盖任务已被分配。");
    expect(text(mounted().root)).toContain("覆盖任务已分配");
  });

  it("owns concurrent assignment busy state and notices by run plus requirement", async () => {
    const pendingA = Promise.withResolvers<ApiResult<TestingRun>>();
    const pendingB = Promise.withResolvers<ApiResult<TestingRun>>();
    const runA = { ...run(), id: "run-a", name: "发布 A", requirements: [requirement("shared-requirement")] };
    const runB = { ...run(), id: "run-b", name: "发布 B", requirements: [requirement("shared-requirement")] };
    const sharedData = adminData(operations(policy("v1"), [runA]));
    vi.mocked(sharedData.createAssignment).mockReturnValueOnce(pendingA.promise).mockReturnValueOnce(pendingB.promise);
    const renderRun = async (selectedRun: TestingRun) => {
      await act(async () => {
        mounted().update(
          <ReleaseValidation
            agent={agent()}
            user={authUser("reviewer")}
            data={{ ...sharedData, operations: operations(policy("v1"), [selectedRun]) }}
          />
        );
      });
    };

    await act(async () => {
      renderer = create(<ReleaseValidation agent={agent()} user={authUser("reviewer")} data={sharedData} />);
    });
    act(() => button(mounted(), "分配任务").props.onClick());
    expect(button(mounted(), "正在分配…").props.disabled).toBe(true);

    await renderRun(runB);
    expect(button(mounted(), "分配任务").props.disabled).toBe(false);
    act(() => button(mounted(), "分配任务").props.onClick());
    expect(button(mounted(), "正在分配…").props.disabled).toBe(true);

    await renderRun(runA);
    expect(button(mounted(), "正在分配…").props.disabled).toBe(true);
    await act(async () => {
      pendingB.resolve({ ok: true, data: runB });
      await pendingB.promise;
    });
    await renderRun(runB);
    expect(button(mounted(), "分配任务").props.disabled).toBe(false);
    expect(text(mounted().root)).toContain("覆盖任务已分配");

    await renderRun(runA);
    expect(button(mounted(), "正在分配…").props.disabled).toBe(true);
    await act(async () => {
      pendingA.resolve({ ok: false, error: { kind: "conflict", message: "A 的旧失败不应覆盖 B。" } });
      await pendingA.promise;
    });
    expect(button(mounted(), "分配任务").props.disabled).toBe(false);
    expect(text(mounted().root)).toContain("覆盖任务已分配");
    expect(text(mounted().root)).not.toContain("A 的旧失败不应覆盖 B。");
  });

  it("keeps approval admin-only while preserving tester assignment guidance", async () => {
    const reviewerData = adminData();
    await act(async () => {
      renderer = create(<ReleaseValidation agent={agent()} user={authUser("reviewer")} data={reviewerData} />);
    });
    const status = mounted().root.find((node) => node.type === "select" && node.props["aria-label"] === "发布运行状态");
    expect(status.findAllByType("option").map((option) => option.props.value)).not.toContain("approved");
    expect(mounted().root.findAll((node) => node.type === "button" && text(node) === "批准发布…")).toHaveLength(0);

    await act(async () => mounted().unmount());
    const approvedRun = run();
    approvedRun.status = "approved";
    approvedRun.approvedBy = "admin";
    const approvedData = adminData(operations(policy("v1"), [approvedRun]));
    await act(async () => {
      renderer = create(<ReleaseValidation agent={agent()} user={authUser("reviewer")} data={approvedData} />);
    });
    const approvedOption = mounted()
      .root.find((node) => node.type === "select" && node.props["aria-label"] === "发布运行状态")
      .find((node) => node.type === "option" && node.props.value === "approved");
    expect(approvedOption.props.disabled).toBe(true);
    expect(mounted().root.findAll((node) => node.type === "button" && text(node) === "批准发布…")).toHaveLength(0);

    await act(async () => mounted().unmount());
    const nativeRun = run();
    nativeRun.assignments = [
      {
        id: "assignment-native",
        runId: nativeRun.id,
        requirementId: nativeRun.requirements[0]!.id,
        testCaseId: nativeRun.requirements[0]!.testCaseId,
        assignee: "tester",
        platform: "ios",
        networkType: "wifi",
        language: "zh",
        status: "in-progress",
        createdAt: 1,
        updatedAt: 1,
        completedSessionIds: []
      }
    ];
    const testerData = adminData(operations(policy("v1"), []));
    testerData.runs = [nativeRun];
    await act(async () => {
      renderer = create(<ReleaseValidation agent={agent()} user={authUser("tester")} data={testerData} />);
    });
    expect(text(mounted().root)).toContain("请打开 iPhone 客户端采集此任务");
  });

  it("tracks the selected run in the URL across refresh, Back, and section switches", async () => {
    locationStub = stubAdminLocation("#/testing/releases");
    const runB = { ...run(), id: "run-b", name: "发布 B" };
    const sharedData = adminData(operations(policy("v1"), [run(), runB]));
    const render = <ReleaseValidation agent={agent()} user={authUser("reviewer")} data={sharedData} />;
    await act(async () => {
      renderer = create(render);
    });
    const runButton = (name: string) =>
      mounted()
        .root.findByProps({ className: "releaseRunList" })
        .findAllByType("button")
        .find((node) => text(node).includes(name))!;
    act(() => runButton("发布 B").props.onClick());
    expect(locationStub.hash()).toBe("#/testing/releases?run=run-b");
    expect(runButton("发布 B").props.className).toBe("active");

    // A fresh mount reads the URL exactly like a page refresh.
    await act(async () => mounted().unmount());
    await act(async () => {
      renderer = create(render);
    });
    expect(runButton("发布 B").props.className).toBe("active");

    // Browser Back restores the previous selection.
    act(() => locationStub!.back());
    expect(locationStub!.hash()).toBe("#/testing/releases");
    expect(runButton("候选发布").props.className).toBe("active");

    // Section switches never rewrite the URL from the hidden releases panel,
    // and the mounted create draft survives them.
    act(() => button(mounted(), "新建发布运行").props.onClick());
    const draft = mounted().root.findByProps({ className: "runCreateBar" });
    act(() => draft.findAllByType("input")[0]!.props.onChange({ target: { value: "Keep this draft" } }));
    act(() => setWorkspaceLocation("evidence"));
    expect(locationStub!.hash()).toBe("#/testing/evidence");
    expect(draft.findAllByType("input")[0]!.props.value).toBe("Keep this draft");
  });

  it("keeps a missing run's empty state from mutating the default run", async () => {
    locationStub = stubAdminLocation("#/testing/releases?run=gone");
    const snapshot = adminData();
    await act(async () => {
      renderer = create(<ReleaseValidation agent={agent()} user={authUser("admin")} data={snapshot} />);
    });
    expect(text(mounted().root)).toContain("发布运行不可用");
    // A stale URL must never fall back to runs[0] and expose its mutation controls.
    expect(
      mounted().root.findAll((node) => node.type === "select" && node.props["aria-label"] === "发布运行状态")
    ).toHaveLength(0);
    expect(mounted().root.findAll((node) => node.type === "button" && text(node) === "批准发布…")).toHaveLength(0);
    expect(snapshot.updateRun).not.toHaveBeenCalled();

    // Recovery returns to the available-run list without dispatching a mutation.
    await act(async () => button(mounted(), "查看可用运行").props.onClick());
    expect(locationStub.hash()).toBe("#/testing/releases");
    expect(snapshot.updateRun).not.toHaveBeenCalled();
    expect(
      mounted().root.find((node) => node.type === "select" && node.props["aria-label"] === "发布运行状态")
    ).toBeDefined();
  });

  it("restores the remembered run URL when returning to the releases section", async () => {
    locationStub = stubAdminLocation("#/testing/releases");
    const runB = { ...run(), id: "run-b", name: "发布 B" };
    const sharedData = adminData(operations(policy("v1"), [run(), runB]));
    const render = <ReleaseValidation agent={agent()} user={authUser("reviewer")} data={sharedData} />;
    await act(async () => {
      renderer = create(render);
    });
    const runButton = (name: string) =>
      mounted()
        .root.findByProps({ className: "releaseRunList" })
        .findAllByType("button")
        .find((node) => text(node).includes(name))!;
    act(() => runButton("发布 B").props.onClick());
    expect(locationStub.hash()).toBe("#/testing/releases?run=run-b");

    // Leave the section, then return: the hidden panel must re-assert its URL.
    act(() => setWorkspaceLocation("evidence"));
    expect(locationStub!.hash()).toBe("#/testing/evidence");
    act(() => setWorkspaceLocation("releases"));
    await flush();
    expect(locationStub!.hash()).toBe("#/testing/releases?run=run-b");
    expect(runButton("发布 B").props.className).toBe("active");

    // A refresh (fresh mount) keeps B from the restored URL.
    await act(async () => mounted().unmount());
    await act(async () => {
      renderer = create(render);
    });
    expect(runButton("发布 B").props.className).toBe("active");
  });

  it("does not let an in-flight create completion hijack a newer run selection", async () => {
    locationStub = stubAdminLocation("#/testing/releases");
    const runB = { ...run(), id: "run-b", name: "发布 B" };
    const created = { ...run(), id: "run-new", name: "新发布" };
    const pending = Promise.withResolvers<ApiResult<TestingRun>>();
    const sharedData = adminData(operations(policy("v1"), [run(), runB]));
    vi.mocked(sharedData.createRun).mockReturnValueOnce(pending.promise);
    await act(async () => {
      renderer = create(<ReleaseValidation agent={agent()} user={authUser("reviewer")} data={sharedData} />);
    });
    await act(async () => button(mounted(), "新建发布运行").props.onClick());
    const runButton = (name: string) =>
      mounted()
        .root.findByProps({ className: "releaseRunList" })
        .findAllByType("button")
        .find((node) => text(node).includes(name))!;
    await act(async () => {
      void button(mounted(), "创建发布运行").props.onClick();
    });
    act(() => runButton("发布 B").props.onClick());
    expect(locationStub.hash()).toBe("#/testing/releases?run=run-b");

    await act(async () => {
      pending.resolve({ ok: true, data: created });
      await pending.promise;
    });
    await flush();

    expect(locationStub.hash()).toBe("#/testing/releases?run=run-b");
    expect(runButton("发布 B").props.className).toBe("active");
  });

  it("cannot redirect an in-flight create after the section unmounts", async () => {
    locationStub = stubAdminLocation("#/testing/releases");
    const created = { ...run(), id: "run-new", name: "新发布" };
    const pending = Promise.withResolvers<ApiResult<TestingRun>>();
    const sharedData = adminData();
    vi.mocked(sharedData.createRun).mockReturnValueOnce(pending.promise);
    await act(async () => {
      renderer = create(<ReleaseValidation agent={agent()} user={authUser("reviewer")} data={sharedData} />);
    });
    await act(async () => button(mounted(), "新建发布运行").props.onClick());
    await act(async () => {
      void button(mounted(), "创建发布运行").props.onClick();
    });
    await act(async () => mounted().unmount());
    renderer = null;

    await act(async () => {
      pending.resolve({ ok: true, data: created });
      await pending.promise;
    });
    expect(locationStub.hash()).toBe("#/testing/releases");
  });

  it("hands coverage evidence over to the build-scoped advanced diagnostics view", async () => {
    locationStub = stubAdminLocation("#/testing/releases");
    const complete = run();
    complete.assignments = [
      {
        id: "assignment-complete",
        runId: complete.id,
        requirementId: complete.requirements[0]!.id,
        testCaseId: complete.requirements[0]!.testCaseId,
        assignee: "reviewer",
        platform: "web",
        networkType: "wifi",
        language: "zh",
        status: "complete",
        createdAt: 1,
        updatedAt: 1,
        completedSessionIds: ["session-0"]
      }
    ];
    const sharedData = adminData(operations(policy("v1"), [complete]));
    await act(async () => {
      renderer = create(<ReleaseValidation agent={agent()} user={authUser("reviewer")} data={sharedData} />);
    });
    const evidenceButtons = () => mounted().root.findAllByProps({ className: "coverageEvidenceLink" });
    // The complete row reviews evidence; the missing row asks for more.
    expect(evidenceButtons().map((node) => text(node))).toEqual(["查看证据", "补充证据"]);
    act(() => evidenceButtons()[0]!.props.onClick());
    expect(locationStub.hash()).toBe("#/testing/diagnostics?build=build-1&platform=web");
    act(() => setWorkspaceLocation("releases"));
    act(() => evidenceButtons()[1]!.props.onClick());
    expect(locationStub.hash()).toBe("#/testing/diagnostics?build=build-1&platform=web");
  });

  it("sends approval-blocker follow-ups to build-scoped diagnostics", async () => {
    locationStub = stubAdminLocation("#/testing/releases");
    const snapshot = adminData();
    snapshot.operations!.reviews = [
      {
        id: "review-open",
        sessionId: "session-0",
        runId: snapshot.operations!.runs[0]!.id,
        status: "open",
        severity: "high",
        owner: "reviewer",
        title: "Warning",
        comment: "",
        createdAt: 1,
        updatedAt: 1,
        createdBy: "reviewer"
      }
    ];
    await act(async () => {
      renderer = create(<ReleaseValidation agent={agent()} user={authUser("reviewer")} data={snapshot} />);
    });
    const gateActions = () => mounted().root.findByProps({ className: "releaseGateActions" });
    act(() =>
      gateActions()
        .findAllByType("button")
        .find((node) => text(node) === "处理未完成复核（1）")!
        .props.onClick()
    );
    expect(locationStub.hash()).toBe("#/testing/diagnostics?build=build-1&review=open");
    act(() => setWorkspaceLocation("releases"));
    act(() =>
      gateActions()
        .findAllByType("button")
        .find((node) => text(node) === "查看证据")!
        .props.onClick()
    );
    expect(locationStub.hash()).toBe("#/testing/diagnostics?build=build-1");
  });

  it("caps oversampled requirements so over-completing one never implies 100% overall", async () => {
    const snapshot = adminData();
    const candidate = snapshot.operations!.runs[0]!;
    candidate.assignments = [
      {
        id: "assignment-oversampled",
        runId: candidate.id,
        requirementId: "requirement-1",
        testCaseId: candidate.requirements[0]!.testCaseId,
        assignee: "admin",
        platform: "web",
        networkType: "wifi",
        language: "zh",
        status: "complete",
        createdAt: 1,
        updatedAt: 1,
        completedSessionIds: ["s-1", "s-2", "s-3"]
      }
    ];
    await act(async () => {
      renderer = create(<ReleaseValidation agent={agent()} user={authUser("reviewer")} data={snapshot} />);
    });
    const runList = mounted().root.findByProps({ className: "releaseRunList" });
    expect(text(runList)).toContain("1/2");
    expect(text(runList)).not.toContain("3/2");
    const progress = mounted().root.findByProps({ "aria-label": "覆盖进度" });
    expect(text(progress)).toContain("1/2");
    expect(text(progress)).toContain("50%");
    expect(text(progress)).not.toContain("100%");
  });
});

describe("GovernanceWorkspace", () => {
  function auditEvents(activeVersion = "v1"): TestingAuditEvent[] {
    return [
      {
        id: "audit-policy",
        at: Date.now() - 60_000,
        actor: "admin",
        action: "policy.created",
        targetType: "policy",
        targetId: activeVersion,
        detail: { previousVersion: "2026-07-15.1" }
      },
      {
        id: "audit-run",
        at: Date.now() - 120_000,
        actor: "reviewer",
        action: "run.updated",
        targetType: "run",
        targetId: "run-1",
        detail: { status: "ready", owner: "reviewer" }
      },
      {
        id: "audit-session",
        at: Date.now() - 180_000,
        actor: "admin",
        action: "session.notes-updated",
        targetType: "session",
        targetId: "session-1",
        detail: { notesLength: 24 }
      },
      {
        id: "audit-role",
        at: Date.now() - 240_000,
        actor: "admin",
        action: "account.role-changed",
        targetType: "account",
        targetId: "alice",
        detail: { role: "reviewer" }
      }
    ];
  }

  function governanceData(
    snapshot: TestingOperationsSnapshot = { ...operations(), audit: auditEvents() },
    policies: TestingPolicy[] = [snapshot.activePolicy]
  ): AdminTestingData {
    const data = adminData(snapshot);
    data.policies = policies;
    return data;
  }

  /** Every mount states its responsibility explicitly; the parent keeps one
   * persistent instance per view, so the tests mirror that split. */
  const governanceRender = (view: "policy" | "audit", role: AuthUser["role"], data: AdminTestingData) => (
    <GovernanceWorkspace view={view} user={authUser(role)} data={data} />
  );

  const latencyInput = () => mounted().root.findByProps({ "aria-label": "发布 P95 上限（ms）" });
  const governanceFilterField = (label: string) =>
    mounted().root.find((node) => node.props?.className === "governanceFilterField" && text(node).startsWith(label));
  const clearFilterButtons = () =>
    mounted().root.findAll((node) => node.type === "button" && text(node) === "清除筛选");

  let locationStub: AdminLocationStub | null = null;

  afterEach(async () => {
    // Unmount while the location/history/EventTarget stub is still installed so
    // effect cleanups (window.removeEventListener) can run, then restore globals.
    if (renderer) {
      await act(async () => renderer?.unmount());
      renderer = null;
    }
    locationStub?.restore();
    locationStub = null;
  });

  it("shows the built-in policy's description in Chinese, and an owner's own description as written", async () => {
    const builtIn = { ...policy("v1"), description: DEFAULT_TESTING_POLICY.description };
    await act(async () => {
      renderer = create(governanceRender("policy", "admin", governanceData({ ...operations(builtIn), audit: [] })));
    });
    const card = mounted().root.findByProps({ className: "activePolicyCard" });
    expect(text(card)).toContain(DEFAULT_TESTING_POLICY_DESCRIPTION_ZH);
    expect(text(card)).not.toContain("Risk-weighted");

    await act(async () => {
      mounted().update(governanceRender("policy", "admin", governanceData({ ...operations(policy("v1")), audit: [] })));
    });
    expect(text(mounted().root.findByProps({ className: "activePolicyCard" }))).toContain("策略 v1");
  });

  it("keeps an unsaved draft across same-version and new-version polls, blocking publish until refreshed", async () => {
    await act(async () => {
      renderer = create(governanceRender("policy", "admin", governanceData()));
    });
    const latency = latencyInput();
    const rationale = mounted().root.findByType("textarea");
    act(() => {
      latency.props.onChange({ target: { value: "999" } });
      rationale.props.onChange({ target: { value: "准备发布" } });
    });
    expect(latency.props.value).toBe("999");

    // A fresh poll object with the same active version must not clobber the draft.
    await act(async () => {
      mounted().update(governanceRender("policy", "admin", governanceData({ ...operations(), audit: auditEvents() })));
    });
    expect(latency.props.value).toBe("999");
    expect(rationale.props.value).toBe("准备发布");

    // A new active version must also preserve the dirty draft and block publishing
    // until the user explicitly loads the latest policy.
    const v2 = policy("v2", 640);
    await act(async () => {
      mounted().update(
        governanceRender(
          "policy",
          "admin",
          governanceData({ ...operations(v2), audit: auditEvents("v2") }, [v2, policy("v1")])
        )
      );
    });
    expect(latency.props.value).toBe("999");
    expect(rationale.props.value).toBe("准备发布");
    expect(text(mounted().root)).toContain("生效策略已更新，草稿已保留。");
    expect(button(mounted(), "检查并发布").props.disabled).toBe(true);

    // An out-of-range edit on the preserved draft still validates against the field bounds.
    act(() => {
      latency.props.onChange({ target: { value: "49" } });
      rationale.props.onChange({ target: { value: "越界值" } });
    });
    expect(text(mounted().root)).toContain("需在 50–60000 之间");
    expect(button(mounted(), "检查并发布").props.disabled).toBe(true);
  });

  it("adopts a new active version automatically when the fresh draft is untouched", async () => {
    await act(async () => {
      renderer = create(governanceRender("policy", "admin", governanceData()));
    });
    const latency = latencyInput();
    expect(latency.props.value).toBe("800");
    expect(button(mounted(), "检查并发布").props.disabled).toBe(true);

    const v2 = policy("v2", 640);
    await act(async () => {
      mounted().update(
        governanceRender(
          "policy",
          "admin",
          governanceData({ ...operations(v2), audit: auditEvents("v2") }, [v2, policy("v1")])
        )
      );
    });
    expect(latency.props.value).toBe("640");
    expect(text(mounted().root)).not.toContain("载入最新策略");
  });

  it("requires explicit discard before loading the latest policy over a dirty draft", async () => {
    const confirmMock = vi.fn(() => false);
    vi.stubGlobal("confirm", confirmMock);
    try {
      await act(async () => {
        renderer = create(governanceRender("policy", "admin", governanceData()));
      });
      const latency = latencyInput();
      const rationale = mounted().root.findByType("textarea");
      act(() => {
        latency.props.onChange({ target: { value: "999" } });
        rationale.props.onChange({ target: { value: "准备发布" } });
      });

      const v2 = policy("v2", 640);
      await act(async () => {
        mounted().update(
          governanceRender(
            "policy",
            "admin",
            governanceData({ ...operations(v2), audit: auditEvents("v2") }, [v2, policy("v1")])
          )
        );
      });
      expect(latency.props.value).toBe("999");

      // Declining the discard keeps the dirty draft intact.
      act(() => button(mounted(), "载入最新策略").props.onClick());
      expect(latency.props.value).toBe("999");
      expect(rationale.props.value).toBe("准备发布");

      // Confirming the discard loads the latest active policy.
      confirmMock.mockReturnValue(true);
      act(() => button(mounted(), "载入最新策略").props.onClick());
      expect(latency.props.value).toBe("640");
      expect(rationale.props.value).toBe("");
    } finally {
      vi.stubGlobal("confirm", undefined);
    }
  });

  it("keeps a cleared allowed-zero threshold empty and invalid instead of silently zero", async () => {
    await act(async () => {
      renderer = create(governanceRender("policy", "admin", governanceData()));
    });
    const failSessions = mounted().root.findByProps({ "aria-label": "允许失败证据数" });
    expect(failSessions.props.value).toBe("0");
    act(() => failSessions.props.onChange({ target: { value: "" } }));
    expect(failSessions.props.value).toBe("");
    expect(text(mounted().root)).toContain("请输入有效数字");
    expect(button(mounted(), "检查并发布").props.disabled).toBe(true);
  });

  it("limits the change reason to what the relay keeps", async () => {
    await act(async () => {
      renderer = create(governanceRender("policy", "admin", governanceData()));
    });
    expect(mounted().root.findByType("textarea").props.maxLength).toBe(500);
  });

  it("requires an explicit review step with old→new values before publishing", async () => {
    const pending = Promise.withResolvers<ApiResult<TestingPolicy>>();
    const sharedData = governanceData();
    vi.mocked(sharedData.createPolicy).mockReturnValueOnce(pending.promise);
    await act(async () => {
      renderer = create(governanceRender("policy", "admin", sharedData));
    });
    const latency = latencyInput();
    const rationale = mounted().root.findByType("textarea");
    expect(button(mounted(), "检查并发布").props.disabled).toBe(true);
    act(() => {
      latency.props.onChange({ target: { value: "999" } });
      rationale.props.onChange({ target: { value: "Keep this rationale" } });
    });
    expect(button(mounted(), "检查并发布").props.disabled).toBe(false);

    act(() => button(mounted(), "检查并发布").props.onClick());
    const panel = mounted().root.findByProps({ className: "policyReviewPanel" });
    expect(text(panel)).toContain("800");
    expect(text(panel)).toContain("999");
    expect(text(panel)).toContain("Keep this rationale");
    expect(
      mounted()
        .root.findAllByType("input")
        .every((field) => field.props.disabled)
    ).toBe(true);

    await act(async () => {
      void button(mounted(), "确认发布").props.onClick();
    });
    expect(
      mounted()
        .root.findAllByType("input")
        .every((field) => field.props.disabled)
    ).toBe(true);
    expect(sharedData.createPolicy).toHaveBeenCalledWith(
      expect.objectContaining({ release: expect.objectContaining({ maxP95LatencyMs: 999 }) })
    );

    pending.resolve({ ok: false, error: { kind: "unavailable", message: "Try again" } });
    await flush();
    expect(text(mounted().root)).toContain("Try again");
    act(() => button(mounted(), "继续编辑").props.onClick());
    expect(
      mounted()
        .root.findAllByType("input")
        .every((field) => !field.props.disabled)
    ).toBe(true);
    expect(rationale.props.value).toBe("Keep this rationale");
    expect(latency.props.value).toBe("999");
  });

  it("publishes after confirmation, reports the new version, and keeps reviewers read-only", async () => {
    const sharedData = governanceData();
    vi.mocked(sharedData.createPolicy)
      .mockResolvedValueOnce({ ok: false, error: { kind: "forbidden", message: "只有管理员可以发布策略。" } })
      .mockResolvedValueOnce({ ok: true, data: policy("v2") });
    await act(async () => {
      renderer = create(governanceRender("policy", "admin", sharedData));
    });
    const rationale = mounted().root.findByType("textarea");
    act(() => rationale.props.onChange({ target: { value: "更新门槛" } }));
    act(() => button(mounted(), "检查并发布").props.onClick());
    await act(async () => button(mounted(), "确认发布").props.onClick());
    expect(text(mounted().root)).toContain("只有管理员可以发布策略。");
    await act(async () => button(mounted(), "确认发布").props.onClick());
    expect(text(mounted().root)).not.toContain("只有管理员可以发布策略。");
    expect(text(mounted().root)).toContain("策略 v2 已发布");
    expect(mounted().root.findAllByProps({ className: "policyReviewPanel" })).toHaveLength(0);

    await act(async () => mounted().unmount());
    await act(async () => {
      renderer = create(governanceRender("policy", "reviewer", sharedData));
    });
    expect(text(mounted().root)).toContain("审核员拥有只读权限");
    expect(
      mounted()
        .root.findAllByType("input")
        .every((input) => input.props.disabled)
    ).toBe(true);
  });

  it("renders readable audit history, links only loaded records, and keeps raw ids behind a toggle", async () => {
    await act(async () => {
      renderer = create(governanceRender("audit", "admin", governanceData()));
    });
    expect(text(mounted().root)).toContain("更新发布验证");
    expect(text(mounted().root)).toContain("变更账号角色");
    expect(text(mounted().root)).toContain("新角色");
    expect(text(mounted().root)).toContain("审核员");
    expect(text(mounted().root)).toContain("状态");
    expect(text(mounted().root)).toContain("待批准");

    const runLink = mounted().root.findByProps({ href: "#/testing/releases?run=run-1" });
    expect(text(runLink)).toContain("候选发布");
    const policyLink = mounted().root.findByProps({ href: "#/testing/policies?policy=v1" });
    expect(text(policyLink)).toBe("v1");
    // Account targets hand off to the pre-filtered Administration accounts list.
    const accountLink = mounted().root.findByProps({ href: "#/admin/accounts?q=alice" });
    expect(text(accountLink)).toBe("alice");
    // session-1 is not in the loaded evidence, so it must never render as a dead link
    expect(
      mounted()
        .root.findAllByType("a")
        .some((node) => (node.props.href ?? "").includes("#/testing/evidence"))
    ).toBe(false);
    // The unloaded session has no loaded destination, so it renders as plain
    // missing text rather than a dead link.
    expect(mounted().root.findAllByProps({ className: "auditTargetMissing" })).toHaveLength(1);

    const toggles = mounted().root.findAllByProps({ className: "auditRawToggle" });
    act(() => toggles[2]!.props.onClick());
    const raw = mounted().root.findByProps({ className: "auditRaw" });
    expect(text(raw)).toContain('"targetId": "session-1"');
    expect(text(raw)).toContain('"notesLength": 24');
  });

  it("filters the audit trail by search, actor, action, and date with a useful empty state", async () => {
    await act(async () => {
      renderer = create(governanceRender("audit", "admin", governanceData()));
    });
    expect(text(mounted().root)).toContain("显示 4 / 4 条记录");

    act(() =>
      governanceFilterField("操作人")
        .findByType("input")
        .props.onChange({ target: { value: "reviewer" } })
    );
    expect(text(mounted().root)).toContain("显示 1 / 4 条记录");
    expect(auditEventsText(mounted())).toContain("更新发布验证");
    expect(auditEventsText(mounted())).not.toContain("变更账号角色");

    act(() =>
      governanceFilterField("搜索")
        .findByType("input")
        .props.onChange({ target: { value: "候选发布" } })
    );
    expect(text(mounted().root)).toContain("显示 1 / 4 条记录");
    act(() => clearFilterButtons()[0]!.props.onClick());
    expect(text(mounted().root)).toContain("显示 4 / 4 条记录");

    act(() =>
      governanceFilterField("操作类型")
        .findByType("select")
        .props.onChange({ target: { value: "account.role-changed" } })
    );
    expect(text(mounted().root)).toContain("显示 1 / 4 条记录");

    act(() =>
      governanceFilterField("开始日期")
        .findByType("input")
        .props.onChange({ target: { value: "2099-01-01" } })
    );
    expect(text(mounted().root)).toContain("没有匹配筛选条件的审计记录。");
    act(() => clearFilterButtons()[0]!.props.onClick());
    expect(text(mounted().root)).toContain("显示 4 / 4 条记录");
  });

  it("hydrates audit filters from the admin audit URL", async () => {
    vi.stubGlobal("location", { hash: "#/admin/audit?actor=admin" });
    try {
      await act(async () => {
        renderer = create(governanceRender("audit", "admin", governanceData()));
      });
      expect(text(mounted().root)).toContain("显示 3 / 4 条记录");
      expect(governanceFilterField("操作人").findByType("input").props.value).toBe("admin");
      expect(auditEventsText(mounted())).not.toContain("更新发布验证");
    } finally {
      vi.stubGlobal("location", undefined);
    }
  });

  it("compares a selected historical version against the active policy across every threshold", async () => {
    locationStub = stubAdminLocation("#/testing/policies");
    const active = policy("v1", 800);
    const older = policy("v0", 900);
    await act(async () => {
      renderer = create(
        governanceRender(
          "policy",
          "admin",
          governanceData({ ...operations(active), audit: auditEvents() }, [active, older])
        )
      );
    });
    const history = mounted().root.findByProps({ className: "policyHistory" });
    expect(text(history)).toContain("正在查看当前生效版本。");
    act(() => history.findByProps({ "aria-label": "历史版本" }).props.onChange({ target: { value: "v0" } }));
    expect(locationStub.hash()).toBe("#/testing/policies?policy=v0");
    expect(text(history)).toContain("与当前生效版本 v1 对比：");
    expect(text(history)).toContain("必需平台");
    expect(text(history)).toContain("900");
    expect(text(history)).toContain("800");
    const changed = history.findAllByProps({ className: "policyDiffRow changed" });
    expect(text(changed[0]!)).toContain("900");
    expect(text(changed[0]!)).toContain("800");
  });

  it("renders only the policy workbench in the policy view, with no audit surface", async () => {
    locationStub = stubAdminLocation("#/testing/policies");
    await act(async () => {
      renderer = create(governanceRender("policy", "admin", governanceData()));
    });
    expect(mounted().root.findAllByProps({ className: "policyEditor" })).toHaveLength(1);
    expect(mounted().root.findAllByProps({ className: "policyHistory" })).toHaveLength(1);
    expect(mounted().root.findByProps({ "aria-label": "发布策略" })).toBeDefined();
    expect(mounted().root.findAllByProps({ className: "governanceFilterBar" })).toHaveLength(0);
    expect(mounted().root.findAllByProps({ className: "auditEvent" })).toHaveLength(0);
    expect(mounted().root.findAllByType("textarea")).toHaveLength(1);
  });

  it("renders only the audit trail in the audit view and never writes testing routes", async () => {
    locationStub = stubAdminLocation("#/admin/audit");
    await act(async () => {
      renderer = create(governanceRender("audit", "admin", governanceData()));
    });
    expect(mounted().root.findAllByProps({ className: "governanceFilterBar" })).toHaveLength(1);
    expect(mounted().root.findAllByProps({ className: "auditEvent" })).toHaveLength(4);
    expect(mounted().root.findAllByProps({ "aria-label": "审计日志" })).toHaveLength(1);
    // No policy thresholds, editor, history, or publication controls leak in.
    expect(mounted().root.findAllByType("textarea")).toHaveLength(0);
    expect(
      mounted()
        .root.findAllByType("input")
        .some((field) => field.props.type === "number")
    ).toBe(false);
    expect(mounted().root.findAll((node) => node.type === "button" && text(node) === "检查并发布")).toHaveLength(0);
    expect(mounted().root.findAllByProps({ className: "policyEditor" })).toHaveLength(0);
    expect(mounted().root.findAllByProps({ className: "policyHistory" })).toHaveLength(0);
    // Audit interactions only ever own the admin audit route.
    act(() =>
      governanceFilterField("操作人")
        .findByType("input")
        .props.onChange({ target: { value: "reviewer" } })
    );
    expect(locationStub.hash()).toBe("#/admin/audit?actor=reviewer");
    // actor=reviewer leaves only the run.updated event; its technical-detail
    // toggle must still own the admin audit route with the surviving id.
    const toggles = mounted().root.findAllByProps({ className: "auditRawToggle" });
    act(() => toggles[0]!.props.onClick());
    expect(locationStub.hash()).toBe("#/admin/audit?actor=reviewer&audit=audit-run");
  });

  it("fails closed for reviewers in the audit view even if the parent gate is bypassed", async () => {
    await act(async () => {
      renderer = create(governanceRender("audit", "reviewer", governanceData()));
    });
    expect(text(mounted().root)).toContain("系统审计日志仅限管理员查看。");
    expect(mounted().root.findAllByProps({ className: "auditEvent" })).toHaveLength(0);
    expect(mounted().root.findAllByProps({ className: "governanceFilterBar" })).toHaveLength(0);
  });

  it("keeps a policy draft across a hidden Administration audit trip without URL theft", async () => {
    locationStub = stubAdminLocation("#/testing/policies");
    const sharedData = governanceData();
    // Both persistent instances stay mounted, exactly like the parent host.
    const renderHost = (
      <>
        <div className="adminSectionView">
          <GovernanceWorkspace view="policy" user={authUser("admin")} data={sharedData} />
        </div>
        <div className="adminSectionView">
          <GovernanceWorkspace view="audit" user={authUser("admin")} data={sharedData} />
        </div>
      </>
    );
    await act(async () => {
      renderer = create(renderHost);
    });
    const latency = latencyInput();
    const rationale = mounted().root.findByType("textarea");
    act(() => {
      latency.props.onChange({ target: { value: "999" } });
      rationale.props.onChange({ target: { value: "保留这份草稿" } });
    });

    // Enter the Administration audit section; the hidden policy instance must
    // never rewrite that route, and audit filters must own it exclusively.
    act(() => setWorkspaceLocation("audit", {}, false, "admin"));
    await flush();
    expect(locationStub.hash()).toBe("#/admin/audit");
    act(() =>
      governanceFilterField("操作人")
        .findByType("input")
        .props.onChange({ target: { value: "reviewer" } })
    );
    expect(locationStub.hash()).toBe("#/admin/audit?actor=reviewer");

    // Returning to the policy section restores the draft exactly as left.
    act(() => setWorkspaceLocation("policies", {}, false, "testing"));
    await flush();
    expect(locationStub.hash()).toBe("#/testing/policies");
    expect(latency.props.value).toBe("999");
    expect(rationale.props.value).toBe("保留这份草稿");
    expect(
      mounted()
        .root.findAllByType("input")
        .some((field) => field.props.type === "number")
    ).toBe(true);
  });

  it("never adopts another section's URL params into the wrong view", async () => {
    // A policy instance mounted on the audit route must ignore its policy param.
    vi.stubGlobal("location", { hash: "#/admin/audit?policy=v0" });
    try {
      const active = policy("v1", 800);
      const older = policy("v0", 900);
      await act(async () => {
        renderer = create(
          governanceRender("policy", "admin", governanceData({ ...operations(active) }, [active, older]))
        );
      });
      const history = mounted().root.findByProps({ className: "policyHistory" });
      expect(text(history)).toContain("正在查看当前生效版本。");

      await act(async () => mounted().unmount());
      renderer = null;
      // An audit instance mounted on the policies route must ignore audit filters.
      vi.stubGlobal("location", { hash: "#/testing/policies?actor=reviewer" });
      await act(async () => {
        renderer = create(governanceRender("audit", "admin", governanceData()));
      });
      expect(text(mounted().root)).toContain("显示 4 / 4 条记录");
      expect(governanceFilterField("操作人").findByType("input").props.value).toBe("");
    } finally {
      vi.stubGlobal("location", undefined);
    }
  });
});
