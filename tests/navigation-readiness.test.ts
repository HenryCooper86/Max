import { afterEach, describe, expect, it, vi } from "vitest";
import { assistantProfileFrom, setAssistantProfileForTests } from "../server/assistant";
import { readinessWarnings } from "../server/config";
import { config } from "../server/runtime-config";

// Without AMAP_API_KEY the relay plans every route on the built-in demo one, wherever the rider
// asked to go. That is right for a demo and wrong for real riders, so production says so on /ready.

const originalKey = config.amapApiKey;

afterEach(() => {
  config.amapApiKey = originalKey;
  setAssistantProfileForTests();
  vi.unstubAllEnvs();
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
