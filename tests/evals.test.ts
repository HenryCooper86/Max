// The test sets in evals/ are kept true by CI: every case passes. A case that fails is either a regression or
// a wrong expectation, and either way is fixed here, not skipped. docs/evals.md says how to add one.
import { describe, expect, it } from "vitest";
import { runEvals } from "../scripts/eval-core";

describe("evals", () => {
  const report = runEvals();

  it.each(["device-actions", "user-memory"])("has the %s family, with cases in it", (name) => {
    const family = report.families.find((candidate) => candidate.family === name);
    expect(family?.total).toBeGreaterThan(100);
  });

  it("passes every case", () => {
    const lines = report.failures.map(
      (failure) =>
        `${failure.family}:${failure.line} ${JSON.stringify(failure.words)} expected ${failure.expected}, got ${failure.got}`
    );
    expect(lines).toEqual([]);
  });
});
