import type { NavPromptEvent, NavRouteEvent } from "../shared/agent";
import type { NavPromptSpeech } from "./routing";

const MAX_ID_BYTES = 120;
const ONE_MINUTE_MS = 60_000;
const DEFAULT_MAX_PER_MINUTE = 30;
const MAX_RETAINED_PROMPT_IDS = 256;

const NAV_FIXED_TEXT = {
  offRoute: "已偏离路线，正在重新规划。",
  rerouteFailed: "无法重新规划路线，已停止导航。",
  arrived: "已到达目的地。",
  locationLost: "手机定位已断开，导航已暂停。"
} as const;

/** How long a "far" or "near" turn prompt stays worth saying: past it the turn is closer than it says. */
const MANEUVER_PROMPT_LIFETIME_MS = 3_000;
/**
 * How long each prompt that does not interrupt may wait for an answer under way to end before it cuts
 * it (docs/max-helmet.md). Leaving the route is said at once: at speed, every second takes the rider
 * further the wrong way. Guidance that stopped or paused is due soon; an arrival, and the question
 * that asks the rider to confirm a destination, can let an answer finish.
 */
const NAV_PROMPT_WAIT_MS = {
  rerouteFailed: 3_000,
  locationLost: 3_000,
  arrived: 8_000,
  confirm: 10_000
} as const;

function validId(value: unknown): value is string {
  return typeof value === "string" && Boolean(value.trim()) && Buffer.byteLength(value) <= MAX_ID_BYTES;
}

export function createNavPromptHandler(options: {
  activeRoute: () => NavRouteEvent | undefined;
  speak: (speech: NavPromptSpeech) => void;
  /** Drop the cached route now that the client has reported it is over.
   *  Called only for "arrived"/"rerouteFailed" (below) — the two prompt
   *  kinds that unambiguously mean no further guidance is coming for this
   *  route; "offRoute" is mid-recovery and "locationLost" is a pause, not an
   *  end. Optional so callers with no route-cache owner to notify (tests,
   *  future non-relay embedders) can omit it. */
  clearRoute?: () => void;
  now?: () => number;
  maxPerMinute?: number;
}): (event: NavPromptEvent) => void {
  const { activeRoute, speak, clearRoute, now = Date.now, maxPerMinute = DEFAULT_MAX_PER_MINUTE } = options;
  const seenPromptIds = new Set<string>();
  const acceptedAt: number[] = [];
  let accountingRouteCommandId: string | undefined;

  return function handleNavPrompt(event: NavPromptEvent): void {
    const receivedAt = now();
    if (!validId(event.promptId) || !validId(event.routeCommandId)) return;
    const route = activeRoute();
    if (route?.commandId !== accountingRouteCommandId) {
      accountingRouteCommandId = route?.commandId;
      seenPromptIds.clear();
    }
    if (!route || event.routeCommandId !== route.commandId) return;

    let speech: NavPromptSpeech;
    if (event.kind === "maneuver") {
      if (
        !Number.isInteger(event.maneuverIndex) ||
        event.maneuverIndex < 0 ||
        event.maneuverIndex >= route.steps.length ||
        (event.threshold !== "far" && event.threshold !== "near" && event.threshold !== "now") ||
        typeof event.distanceMeters !== "number" ||
        !Number.isFinite(event.distanceMeters) ||
        event.distanceMeters < 0 ||
        event.distanceMeters > 20_000
      ) {
        return;
      }
      const instruction = route.steps[event.maneuverIndex]?.instruction;
      if (typeof instruction !== "string") return;
      if (event.threshold === "now") {
        speech = { text: instruction, interrupt: true };
      } else {
        speech = {
          text: `前方${Math.round(event.distanceMeters / 50) * 50}米，${instruction}`,
          interrupt: false,
          expiresAt: receivedAt + MANEUVER_PROMPT_LIFETIME_MS,
          waitMs: MANEUVER_PROMPT_LIFETIME_MS
        };
      }
    } else if (event.kind === "confirm") {
      speech = {
        text: `请确认目的地：${route.destinationName}。请说“确认导航”或点击确认，确认后开始逐向导航。`,
        interrupt: false,
        waitMs: NAV_PROMPT_WAIT_MS.confirm
      };
    } else {
      if (
        event.kind !== "offRoute" &&
        event.kind !== "rerouteFailed" &&
        event.kind !== "arrived" &&
        event.kind !== "locationLost"
      ) {
        return;
      }
      const text = NAV_FIXED_TEXT[event.kind];
      speech =
        event.kind === "offRoute"
          ? { text, interrupt: true }
          : { text, interrupt: false, waitMs: NAV_PROMPT_WAIT_MS[event.kind] };
    }

    if (seenPromptIds.has(event.promptId)) return;
    while (acceptedAt.length && receivedAt - acceptedAt[0]! >= ONE_MINUTE_MS) acceptedAt.shift();
    if (acceptedAt.length >= Math.max(0, Math.floor(maxPerMinute))) return;

    acceptedAt.push(receivedAt);
    seenPromptIds.add(event.promptId);
    if (seenPromptIds.size > MAX_RETAINED_PROMPT_IDS) {
      const oldest = seenPromptIds.values().next().value;
      if (oldest !== undefined) seenPromptIds.delete(oldest);
    }
    // The only two prompt kinds that mean the route itself is over, not just
    // paused or being recovered from — see clearRoute's own doc comment.
    if (event.kind === "arrived" || event.kind === "rerouteFailed") clearRoute?.();
    speak(speech);
  };
}
