import { describe, expect, it } from "vitest";
import { requestsPerMinuteFrom } from "../server/runtime-config";

describe("RELAY_RATE_LIMIT_PER_MINUTE", () => {
  it("defaults to 1200 a minute, and to that for a value it cannot read", () => {
    expect(requestsPerMinuteFrom(undefined)).toBe(1200);
    expect(requestsPerMinuteFrom("  ")).toBe(1200);
    expect(requestsPerMinuteFrom("lots")).toBe(1200);
  });

  it("turns off with off or 0", () => {
    expect(requestsPerMinuteFrom("off")).toBe(0);
    expect(requestsPerMinuteFrom(" OFF ")).toBe(0);
    expect(requestsPerMinuteFrom("0")).toBe(0);
  });

  it("keeps a number between 1 and 100000", () => {
    expect(requestsPerMinuteFrom("300")).toBe(300);
    expect(requestsPerMinuteFrom("-5")).toBe(1);
    expect(requestsPerMinuteFrom("9999999")).toBe(100_000);
  });
});
