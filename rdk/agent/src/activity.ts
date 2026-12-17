/**
 * A marker file whose modification time says "someone is using Max right now".
 * The board's self-updater (rdk/remote/self-update.sh) only swaps in a new
 * release when the marker is missing or older than ten minutes, so an update
 * never cuts a conversation, a navigation prompt or a hazard alert short.
 *
 * It lives in /var/lib/max (the agent's StateDirectory, writable under the
 * hardening drop-in) unless MAX_ACTIVITY_FILE says otherwise. Only the
 * modification time matters, so a file left over from before a reboot just
 * reads as "idle". Writes are throttled and never throw: a marker that cannot
 * be written must not hurt the helmet.
 */

import { closeSync, openSync, utimesSync } from "node:fs";

export const DEFAULT_ACTIVITY_FILE = "/var/lib/max/activity";
const THROTTLE_MS = 30_000;

export type ActivityMarkerOptions = {
  path?: string;
  throttleMs?: number;
  now?: () => number;
  touch?: (path: string, at: Date) => void;
};

function touchFile(path: string, at: Date): void {
  try {
    utimesSync(path, at, at);
  } catch {
    closeSync(openSync(path, "a", 0o600));
    utimesSync(path, at, at);
  }
}

export function activityFilePath(env: Record<string, string | undefined>): string {
  const configured = env.MAX_ACTIVITY_FILE?.trim();
  return configured ? configured : DEFAULT_ACTIVITY_FILE;
}

const DEFAULT_MOTION_FILE = "/var/lib/max/motion";

export function motionFilePath(env: Record<string, string | undefined>): string {
  const configured = env.MAX_MOTION_FILE?.trim();
  return configured ? configured : DEFAULT_MOTION_FILE;
}

const MOVING_SPEED_MPS = 1.0;
const MOVED_METERS = 15;
const MOVED_WITHIN_MS = 60_000;

function distanceMeters(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Marks the helmet as moving from accepted phone fixes: a reported speed of at
 * least 1 m/s, or two fixes within 60 s more than 15 m apart. The updater never
 * restarts the vision sidecar (which would drop hazard alerts) on a silent ride.
 */
export function createMotionDetector(marker: { mark(): void }): {
  observe(fix: { position: { lat: number; lon: number }; timestamp: number; speedMps?: number }): void;
} {
  let previous: { position: { lat: number; lon: number }; timestamp: number } | undefined;
  return {
    observe(fix): void {
      try {
        const fast = fix.speedMps !== undefined && fix.speedMps >= MOVING_SPEED_MPS;
        const moved =
          previous !== undefined &&
          fix.timestamp - previous.timestamp >= 0 &&
          fix.timestamp - previous.timestamp <= MOVED_WITHIN_MS &&
          distanceMeters(previous.position, fix.position) > MOVED_METERS;
        if (fast || moved) marker.mark();
        previous = { position: { ...fix.position }, timestamp: fix.timestamp };
      } catch {
        // Best effort, like the marker itself.
      }
    }
  };
}

export function createActivityMarker(options: ActivityMarkerOptions = {}): { mark(): void } {
  const path = options.path ?? activityFilePath(process.env);
  const throttleMs = options.throttleMs ?? THROTTLE_MS;
  const now = options.now ?? Date.now;
  const touch = options.touch ?? touchFile;
  let last = Number.NEGATIVE_INFINITY;

  return {
    mark(): void {
      const at = now();
      if (at - last < throttleMs) return;
      last = at;
      try {
        touch(path, new Date(at));
      } catch {
        // Best effort: the next call tries again after the throttle window.
      }
    }
  };
}
