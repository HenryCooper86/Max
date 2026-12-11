import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assistantProfileFrom, setAssistantProfileForTests } from "../server/assistant";
import { readinessWarnings } from "../server/config";
import { deviceFailureSpeech } from "../server/device-actions";
import { navigationServiceProblem, resetNavigationServiceProblem } from "../server/navigation-health";
import { relaySpeech } from "../server/relay-speech";
import { selectRouteProvider } from "../server/routing";
import { config } from "../server/runtime-config";

// Without AMAP_API_KEY the relay plans every route on the built-in demo one, wherever the rider
// asked to go. That is right for a demo and wrong for real riders, so production says so on /ready.

const originalKey = config.amapApiKey;

afterEach(() => {
  config.amapApiKey = originalKey;
  setAssistantProfileForTests();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetNavigationServiceProblem();
});

describe("navigation readiness", () => {
  it("warns a production helmet relay with no map key that its routes are the demo route", () => {
    vi.stubEnv("NODE_ENV", "production");
    config.amapApiKey = "";
    expect(readinessWarnings()).toContain("navigation-demo-routes");
    config.amapApiKey = "amap-key";
    expect(readinessWarnings()).not.toContain("navigation-demo-routes");
  });

  it("says nothing in development, or for a software assistant, which does not navigate", () => {
    config.amapApiKey = "";
    vi.stubEnv("NODE_ENV", "development");
    expect(readinessWarnings()).not.toContain("navigation-demo-routes");
    vi.stubEnv("NODE_ENV", "production");
    setAssistantProfileForTests(assistantProfileFrom({ name: "Ava", device: "app" }));
    expect(readinessWarnings()).not.toContain("navigation-demo-routes");
  });
});

// Amap refuses a key whose allow-list leaves out the server's IP address (10005), among other set-up mistakes.
// Then every rider's route fails, and "I couldn't plan a route" sent people off to try other places for weeks.

/** Amap, as fetch reaches it. Installed before each provider is made, which keeps the fetch it finds. */
const amap = vi.fn<typeof fetch>();

/** Amap's answer to every call from now on. */
function amapAnswers(body: Record<string, unknown>) {
  amap.mockImplementation(
    async () => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } })
  );
}

beforeEach(() => {
  amap.mockReset();
  vi.stubGlobal("fetch", amap);
});

const origin = { lat: 31.23, lon: 121.47 };
const refused = { status: "0", info: "INVALID_USER_IP", infocode: "10005" };
const found = {
  status: "1",
  infocode: "10000",
  pois: [{ name: "浦东国际机场", location: "121.80,31.15" }]
};

describe("a map key Amap refuses", () => {
  it("is on /ready, in the log once, and what the rider hears", async () => {
    const log = { warn: vi.fn() };
    const provider = selectRouteProvider("amap-key", log);
    amapAnswers(refused);
    await expect(provider.resolveDestination("the airport", origin)).rejects.toThrow("api.10005");
    await expect(provider.resolveDestination("the airport", origin)).rejects.toThrow("api.10005");

    expect(readinessWarnings()).toContain("navigation-key-rejected");
    const explained = log.warn.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes("IP allow-list"));
    expect(explained).toHaveLength(1);
    expect(explained[0]).toContain("Amap refuses AMAP_API_KEY (10005");

    const speech = deviceFailureSpeech("navigation.start", "failed", "route.unavailable");
    expect(speech).toBe("这台服务器的导航服务还没配置好，请告诉管理员。");
    expect(relaySpeech(speech, "en")).toBe(
      "Navigation isn't set up on this server yet. Please tell the administrator."
    );
  });

  it("clears once Amap answers again, without a restart", async () => {
    const log = { warn: vi.fn() };
    const provider = selectRouteProvider("amap-key", log);
    amapAnswers(refused);
    await expect(provider.resolveDestination("机场", origin)).rejects.toThrow();
    amapAnswers(found);
    expect(await provider.resolveDestination("机场", origin)).toEqual({
      name: "浦东国际机场",
      location: { lat: 31.15, lon: 121.8 }
    });

    expect(navigationServiceProblem()).toBeUndefined();
    expect(readinessWarnings()).not.toContain("navigation-key-rejected");
    expect(log.warn).toHaveBeenLastCalledWith("Amap accepts AMAP_API_KEY again: navigation works.");
    expect(deviceFailureSpeech("navigation.start", "failed", "route.unavailable")).toBe("路线规划失败。");
  });

  it("tells a used-up quota apart from a refused key", async () => {
    const provider = selectRouteProvider("amap-key", { warn: vi.fn() });
    amapAnswers({ status: "0", info: "DAILY_QUERY_OVER_LIMIT", infocode: "10003" });
    await expect(provider.resolveDestination("机场", origin)).rejects.toThrow();

    expect(readinessWarnings()).toContain("navigation-quota-exhausted");
    expect(readinessWarnings()).not.toContain("navigation-key-rejected");
    const speech = deviceFailureSpeech("navigation.start", "failed", "route.unavailable");
    expect(relaySpeech(speech, "en")).toBe("Navigation has used up today's quota. Please try again tomorrow.");
  });

  it("is not blamed for failures that say nothing about the key", async () => {
    const provider = selectRouteProvider("amap-key", { warn: vi.fn() });
    // A malformed request or an Amap fault is not the key's doing.
    amapAnswers({ status: "0", info: "INVALID_PARAMS", infocode: "20000" });
    await expect(provider.resolveDestination("机场", origin)).rejects.toThrow();
    amap.mockImplementation(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(provider.resolveDestination("机场", origin)).rejects.toThrow("network");

    expect(navigationServiceProblem()).toBeUndefined();
    expect(readinessWarnings().filter((warning) => warning.startsWith("navigation-key"))).toEqual([]);
    expect(deviceFailureSpeech("navigation.start", "failed", "route.unavailable")).toBe("路线规划失败。");
  });

  it("changes only what a failed route start says", async () => {
    const provider = selectRouteProvider("amap-key", { warn: vi.fn() });
    amapAnswers(refused);
    await expect(provider.resolveDestination("机场", origin)).rejects.toThrow();

    // The phone's own failures and other actions keep their words.
    expect(deviceFailureSpeech("navigation.start", "failed", "permission.location")).toBe(
      "我没有定位权限，去设置里开启后我再帮你导航。"
    );
    expect(deviceFailureSpeech("destination.show", "failed", "route.unavailable")).toBe("路线规划失败。");
  });
});
