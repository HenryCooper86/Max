import type { AgentEvent } from "../../../../shared/agent";
import type { RdkNavigationSnapshot } from "../navigation/controller";
import type { PhoneLocationState } from "../navigation/phone-location";

type HudTurn = {
  speaker: "rider" | "agent";
  text: string;
  final: boolean;
  turnId: string;
};

export type HudCompanion = {
  pairingCode?: string;
  pairingExpiresAt?: number;
  paired: boolean;
  locationState: PhoneLocationState["connection"];
  horizontalAccuracyMeters?: number;
  lastFixAgeMs?: number;
};

/** Route geometry for the bench schematic. Maneuvers are reduced to bare
 *  coordinates: the card needs marker positions, not maneuver semantics, and
 *  the narrower type keeps instruction text out of a second place. */
export type RdkHudRoute = {
  destinationName?: string;
  polyline: Array<{ lat: number; lon: number }>;
  steps: Array<{ lat: number; lon: number }>;
};

export type HudState = {
  connection: string;
  turnState: string;
  transcript: HudTurn[];
  latencyMs: number | null;
  lastError: string | null;
  companion: HudCompanion;
  navigation: RdkNavigationSnapshot | null;
  route: RdkHudRoute | null;
  discovery: string;
};

export type HudEvent =
  | AgentEvent
  | { type: "rdk.companion"; companion: HudCompanion }
  | { type: "rdk.navigation"; navigation: RdkNavigationSnapshot | null }
  | { type: "rdk.route"; route: RdkHudRoute | null }
  | { type: "rdk.discovery"; discovery: string }
  /** The relay connection is gone. Nothing the relay sends says so: it is the one that went. */
  | { type: "rdk.relay.closed" };

/**
 * How many turns the bench HUD keeps.
 *
 * `hudState` in main.ts is built once at process start and never reset — not
 * on reconnect, not on session close — so an uncapped transcript grows for the
 * life of the agent, which on this board is "until the next reboot". The cost
 * is not only memory: every transcript event rebuilds the whole array, and
 * streaming partials arrive many times per turn, so an unbounded list makes
 * each keystroke of caption O(n) and the ride O(n²).
 *
 * 50 is a scrollback for a bench instrument nobody reads mid-ride, not a
 * record: the relay owns session history.
 */
export const HUD_TRANSCRIPT_LIMIT = 50;

export function initialHudState(): HudState {
  return {
    connection: "offline",
    turnState: "idle",
    transcript: [],
    latencyMs: null,
    lastError: null,
    companion: { paired: false, locationState: "unpaired" },
    navigation: null,
    route: null,
    discovery: "off"
  };
}

function copyCompanion(companion: HudCompanion): HudCompanion {
  return {
    paired: companion.paired,
    locationState: companion.locationState,
    ...(companion.pairingCode === undefined ? {} : { pairingCode: companion.pairingCode }),
    ...(companion.pairingExpiresAt === undefined ? {} : { pairingExpiresAt: companion.pairingExpiresAt }),
    ...(companion.horizontalAccuracyMeters === undefined
      ? {}
      : { horizontalAccuracyMeters: companion.horizontalAccuracyMeters }),
    ...(companion.lastFixAgeMs === undefined ? {} : { lastFixAgeMs: companion.lastFixAgeMs })
  };
}

function copyLocation(location: PhoneLocationState): PhoneLocationState {
  return {
    connection: location.connection,
    usable: location.usable,
    ...(location.horizontalAccuracyMeters === undefined
      ? {}
      : { horizontalAccuracyMeters: location.horizontalAccuracyMeters }),
    ...(location.ageMs === undefined ? {} : { ageMs: location.ageMs }),
    ...(location.reason === undefined ? {} : { reason: location.reason })
  };
}

function copyNavigation(navigation: RdkNavigationSnapshot): RdkNavigationSnapshot {
  return {
    phase: navigation.phase,
    ...(navigation.destinationName === undefined ? {} : { destinationName: navigation.destinationName }),
    ...(navigation.instruction === undefined ? {} : { instruction: navigation.instruction }),
    ...(navigation.distanceToManeuverMeters === undefined
      ? {}
      : { distanceToManeuverMeters: navigation.distanceToManeuverMeters }),
    ...(navigation.remainingMeters === undefined ? {} : { remainingMeters: navigation.remainingMeters }),
    ...(navigation.remainingSeconds === undefined ? {} : { remainingSeconds: navigation.remainingSeconds }),
    ...(navigation.offRoute === undefined ? {} : { offRoute: navigation.offRoute }),
    ...(navigation.location === undefined ? {} : { location: copyLocation(navigation.location) }),
    ...(navigation.position === undefined
      ? {}
      : { position: { lat: navigation.position.lat, lon: navigation.position.lon } })
  };
}

function copyRoute(route: RdkHudRoute): RdkHudRoute {
  return {
    ...(route.destinationName === undefined ? {} : { destinationName: route.destinationName }),
    polyline: route.polyline.map((point) => ({ lat: point.lat, lon: point.lon })),
    steps: route.steps.map((point) => ({ lat: point.lat, lon: point.lon }))
  };
}

/**
 * Pure reducer for the bench HUD. Partial transcripts update in place by
 * `turnId`, matching how the other clients merge streaming captions.
 */
export function reduceHud(state: HudState, event: HudEvent): HudState {
  switch (event.type) {
    case "connection":
      // A session that is up again has put whatever the last one ended on behind it.
      return { ...state, connection: event.state, ...(event.state === "ready" ? { lastError: null } : {}) };
    case "rdk.relay.closed":
      // What the page showed of the session is no longer true: the connection, the turn it
      // was in, and a pairing code that only that session could have completed.
      return {
        ...state,
        connection: "offline",
        turnState: "idle",
        companion: copyCompanion({ ...state.companion, pairingCode: undefined, pairingExpiresAt: undefined })
      };
    case "status":
      return { ...state, turnState: event.state };
    case "metric":
      return { ...state, latencyMs: event.latencyMs };
    case "error":
      return { ...state, lastError: event.message };
    case "companion.pairing":
      return {
        ...state,
        companion: {
          ...state.companion,
          pairingCode: event.code,
          pairingExpiresAt: event.expiresAt,
          paired: event.paired
        }
      };
    case "phone.location.status":
      return {
        ...state,
        companion: { ...state.companion, locationState: event.state }
      };
    case "rdk.companion":
      return { ...state, companion: copyCompanion(event.companion) };
    case "rdk.navigation":
      return {
        ...state,
        navigation: event.navigation === null ? null : copyNavigation(event.navigation),
        // Navigation and its geometry are one HUD invariant. The controller
        // normally emits route:null immediately before the idle snapshot, but
        // a missed/re-entrant observer callback must not leave a cancelled
        // route painted forever after navigation itself is gone.
        ...(event.navigation === null ? { route: null } : {})
      };
    case "rdk.route":
      return { ...state, route: event.route === null ? null : copyRoute(event.route) };
    case "rdk.discovery":
      return { ...state, discovery: event.discovery };
    case "transcript": {
      const turn: HudTurn = {
        speaker: event.speaker,
        text: event.text,
        final: event.final === true,
        turnId: event.turnId
      };
      const index = state.transcript.findIndex((item) => item.turnId === event.turnId);
      if (index !== -1) {
        // A streaming partial for a turn already held. Updating in place can
        // never grow the list, so it never needs trimming.
        return { ...state, transcript: state.transcript.map((item, position) => (position === index ? turn : item)) };
      }
      const appended = [...state.transcript, turn];
      const transcript =
        appended.length > HUD_TRANSCRIPT_LIMIT ? appended.slice(appended.length - HUD_TRANSCRIPT_LIMIT) : appended;
      return { ...state, transcript };
    }
    default:
      return state;
  }
}
