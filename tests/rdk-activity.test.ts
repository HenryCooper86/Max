import { describe, expect, it } from "vitest";
import {
  activityFilePath,
  createActivityMarker,
  createMotionDetector,
  DEFAULT_ACTIVITY_FILE
} from "../rdk/agent/src/activity";

describe("activity marker", () => {
  it("throttles writes to one per window", () => {
    let clock = 1_000_000;
    const touched: number[] = [];
    const marker = createActivityMarker({
      path: "/x",
      now: () => clock,
      touch: (_path, at) => touched.push(at.getTime())
    });
    marker.mark();
    clock += 10_000;
    marker.mark();
    clock += 25_000;
    marker.mark();
    expect(touched).toEqual([1_000_000, 1_035_000]);
  });

  it("never throws when the file cannot be written, and retries later", () => {
    let clock = 0;
    let calls = 0;
    const marker = createActivityMarker({
      path: "/x",
      now: () => clock,
      touch: () => {
        calls += 1;
        throw new Error("read-only");
      }
    });
    expect(() => marker.mark()).not.toThrow();
    clock += 31_000;
    marker.mark();
    expect(calls).toBe(2);
  });

  it("takes the path from MAX_ACTIVITY_FILE", () => {
    expect(activityFilePath({})).toBe(DEFAULT_ACTIVITY_FILE);
    expect(activityFilePath({ MAX_ACTIVITY_FILE: "/tmp/a" })).toBe("/tmp/a");
  });
});

describe("motion detector", () => {
  const fix = (lat: number, timestamp: number, speedMps?: number) => ({
    position: { lat, lon: 116 },
    timestamp,
    ...(speedMps === undefined ? {} : { speedMps })
  });
  const detector = () => {
    let marks = 0;
    return { marks: () => marks, detector: createMotionDetector({ mark: () => marks++ }) };
  };

  it("marks on speed of at least 1 m/s only", () => {
    const { marks, detector: d } = detector();
    d.observe(fix(39, 0, 0.9));
    expect(marks()).toBe(0);
    d.observe(fix(39, 1000, 1.0));
    expect(marks()).toBe(1);
  });

  it("marks when two fixes within 60 s are more than 15 m apart", () => {
    const { marks, detector: d } = detector();
    d.observe(fix(39, 0));
    d.observe(fix(39 + 0.00005, 10_000)); // about 5.5 m
    expect(marks()).toBe(0);
    d.observe(fix(39 + 0.0002, 20_000)); // about 17 m from the last
    expect(marks()).toBe(1);
    d.observe(fix(39 + 0.0004, 90_000)); // far apart but 70 s later
    expect(marks()).toBe(1);
  });
});
