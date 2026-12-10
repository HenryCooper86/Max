import { describe, expect, it } from "vitest";
import type { MetricFamily } from "../server/metric-families";
import { WebRtcQuality } from "../server/webrtc/quality";

/** A family's sample value, by suffix and labels. */
function value(families: MetricFamily[], name: string, suffix: string, labels: Record<string, string>): number {
  const family = families.find((candidate) => candidate.name === name);
  const sample = family?.samples.find(
    (candidate) =>
      (candidate.suffix ?? "") === suffix &&
      Object.entries(labels).every(([key, wanted]) => candidate.labels?.[key] === wanted) &&
      Object.keys(candidate.labels ?? {}).length === Object.keys(labels).length
  );
  if (!sample) throw new Error(`no ${name}${suffix} ${JSON.stringify(labels)}`);
  return sample.value;
}

const report = (fields: Record<string, unknown>) => JSON.stringify({ type: "transport.quality", ...fields });

describe("WebRTC quality reports", () => {
  it("adds each measure to its histogram, by platform", () => {
    const quality = new WebRtcQuality();
    expect(
      quality.record(
        report({ platform: "ios", lossPercent: 0, concealedPercent: 1.5, jitterMs: 12, roundTripMs: 80 }),
        0,
        undefined
      )
    ).toBe(0);
    expect(quality.record(report({ platform: "ios", lossPercent: 30, jitterMs: 400 }), 10_000, 0)).toBe(10_000);
    const families = quality.families();

    expect(value(families, "max_webrtc_client_quality_reports_total", "", { platform: "ios" })).toBe(2);
    expect(value(families, "max_webrtc_client_quality_reports_total", "", { platform: "web" })).toBe(0);
    // Loss: one report at 0 %, one above the last bound.
    const loss = "max_webrtc_client_loss_percent";
    expect(value(families, loss, "_bucket", { platform: "ios", le: "0" })).toBe(1);
    expect(value(families, loss, "_bucket", { platform: "ios", le: "20" })).toBe(1);
    expect(value(families, loss, "_bucket", { platform: "ios", le: "+Inf" })).toBe(2);
    expect(value(families, loss, "_sum", { platform: "ios" })).toBe(30);
    expect(value(families, loss, "_count", { platform: "ios" })).toBe(2);
    // A measure a report left out is not counted for it.
    expect(value(families, "max_webrtc_client_concealed_percent", "_count", { platform: "ios" })).toBe(1);
    expect(value(families, "max_webrtc_client_concealed_percent", "_bucket", { platform: "ios", le: "1" })).toBe(0);
    expect(value(families, "max_webrtc_client_concealed_percent", "_bucket", { platform: "ios", le: "2" })).toBe(1);
    // Every platform has its series from the start, so a graph has no gaps.
    expect(value(families, "max_webrtc_client_jitter_ms", "_count", { platform: "android" })).toBe(0);
  });

  it("counts a platform it does not know as other", () => {
    const quality = new WebRtcQuality();
    quality.record(report({ platform: "windows", lossPercent: 1 }), 0, undefined);
    quality.record(report({ lossPercent: 1 }), 0, undefined);
    expect(value(quality.families(), "max_webrtc_client_quality_reports_total", "", { platform: "other" })).toBe(2);
  });

  it("ignores reports that are not reports, and values it cannot believe", () => {
    const quality = new WebRtcQuality();
    for (const text of ["{", "null", "[]", '"x"', report({ platform: "web" })]) {
      expect(quality.record(text, 0, undefined)).toBeUndefined();
    }
    for (const lossPercent of [-1, 101, "5", null, Number.MAX_VALUE]) {
      expect(quality.record(report({ platform: "web", lossPercent }), 0, undefined)).toBeUndefined();
    }
    // One measure out of range does not spoil the others.
    expect(quality.record(report({ platform: "web", lossPercent: 500, jitterMs: 20 }), 0, undefined)).toBe(0);
    const families = quality.families();
    expect(value(families, "max_webrtc_client_quality_reports_total", "", { platform: "web" })).toBe(1);
    expect(value(families, "max_webrtc_client_loss_percent", "_count", { platform: "web" })).toBe(0);
    expect(value(families, "max_webrtc_client_jitter_ms", "_count", { platform: "web" })).toBe(1);
  });

  it("drops a report that comes too soon after the last one from the same peer", () => {
    const quality = new WebRtcQuality();
    expect(quality.record(report({ platform: "web", lossPercent: 1 }), 10_000, 9_000)).toBeUndefined();
    expect(quality.record(report({ platform: "web", lossPercent: 1 }), 15_000, 10_000)).toBe(15_000);
    expect(value(quality.families(), "max_webrtc_client_quality_reports_total", "", { platform: "web" })).toBe(1);
  });
});
