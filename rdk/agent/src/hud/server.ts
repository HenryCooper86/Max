import { createServer, type IncomingMessage } from "node:http";
import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { BlockList, isIP } from "node:net";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { WebSocketServer } from "ws";
import { createCastReceiver } from "../hud-cast/server";
import type { HudState, RdkHudRoute } from "./state";

const localHudPeers = new BlockList();
localHudPeers.addSubnet("127.0.0.0", 8, "ipv4");
localHudPeers.addAddress("::1", "ipv6");

function isLocalHudPeerAddress(address: string | undefined): boolean {
  const family = isIP(address ?? "");
  if (family === 0 || address === undefined) return false;
  return localHudPeers.check(address, family === 4 ? "ipv4" : "ipv6");
}

function tokenMatches(supplied: string, expected: string): boolean {
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  // timingSafeEqual throws on a length mismatch, which is itself the answer.
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Whether a request may have the HUD at all.
 *
 * The page carries the sidecar's bench token so the browser's fetches to 8081
 * work, which means serving the page to a stranger hands them that token and
 * the gate on 8081 buys nothing. So the same rule applies here: the board
 * itself is always allowed, and anyone else brings the token in the URL
 * (`http://<board>:8080/?t=…`).
 *
 * With no token configured, nothing off-box is served. Fail closed, matching
 * bench_server.authorized — this page shows the rider's live transcript,
 * destination and location accuracy.
 */
function hudRequestAllowed(request: IncomingMessage, token: string): boolean {
  if (isLocalHudPeerAddress(request.socket.remoteAddress)) return true;
  if (!token) return false;
  const supplied = new URL(request.url ?? "/", "http://hud.invalid").searchParams.get("t") ?? "";
  return tokenMatches(supplied, token);
}

/**
 * What a refused peer is told.
 *
 * "bench token required" alone is true and useless: whoever reads it is in a
 * browser address bar with no other clue, and the two ways in suit different
 * jobs. The query parameter is the ordinary bench look. The forward matters
 * because loopback is exempt *and* because pairing-code redaction keys off the
 * peer address — a direct-LAN browser never sees a code however good its token.
 *
 * Both ports say this, in the same words, so it does not matter which one you
 * happen to hit first.
 */
const REFUSAL_TEXT = `bench token required.

Append the board's token to the URL:
  ?t=<MAX_VISION_TOKEN>

Or reach the board over an SSH local forward, which is exempt from the token
and is the only route that shows pairing codes:
  ssh -N -L 8080:127.0.0.1:8080 -L 8081:127.0.0.1:8081 root@<board>
  then open http://127.0.0.1:8080

Both ports must map to the same numbers: the HUD page asks the browser for
<host>:8081, so a forward on any other local port leaves its camera and
gallery panels dead. See rdk/README.md "Bench access — MAX_VISION_TOKEN".
`;

/**
 * What a served-but-not-local peer sees. The token got them in; it does not
 * make them local. Pairing secrets and the rider's position stay loopback-only.
 * The route is reduced to a translation- and scale-free schematic: enough for
 * the authenticated bench browser to draw the card, but not the raw Amap
 * coordinates carried by the board's navigation session.
 */
function remoteRouteSchematic(route: RdkHudRoute): RdkHudRoute {
  const boundsPoints = route.polyline.length > 0 ? route.polyline : route.steps;
  if (boundsPoints.length === 0) {
    return {
      ...(route.destinationName === undefined ? {} : { destinationName: route.destinationName }),
      polyline: [],
      steps: []
    };
  }

  const minLat = Math.min(...boundsPoints.map((point) => point.lat));
  const maxLat = Math.max(...boundsPoints.map((point) => point.lat));
  const minLon = Math.min(...boundsPoints.map((point) => point.lon));
  const maxLon = Math.max(...boundsPoints.map((point) => point.lon));
  // One shared span preserves the route's aspect ratio. Rounding makes the
  // topology payload deterministic without retaining meaningless precision.
  const span = Math.max(maxLat - minLat, maxLon - minLon) || 1;
  const normalize = (value: number, minimum: number): number => {
    const rounded = Math.round(((value - minimum) / span) * 1_000_000) / 1_000_000;
    return Object.is(rounded, -0) ? 0 : rounded;
  };
  const point = ({ lat, lon }: { lat: number; lon: number }): { lat: number; lon: number } => ({
    lat: normalize(lat, minLat),
    lon: normalize(lon, minLon)
  });

  return {
    ...(route.destinationName === undefined ? {} : { destinationName: route.destinationName }),
    polyline: route.polyline.map(point),
    steps: route.steps.map(point)
  };
}

function remoteHudSnapshot(state: HudState): HudState {
  const companion = { ...state.companion };
  delete companion.pairingCode;
  delete companion.pairingExpiresAt;
  const navigation = state.navigation === null ? null : { ...state.navigation };
  if (navigation !== null) delete navigation.position;
  const route = state.route === null ? null : remoteRouteSchematic(state.route);
  return { ...state, companion, navigation, route };
}

/**
 * Bench instrument, not a rider surface. It costs nothing when nobody has it
 * open, which is the normal case in a helmet.
 */
/**
 * Fills the page's placeholders.
 *
 * Exported so the render test can evaluate the page exactly as it is served:
 * the raw file's `__PREVIEW_PORT__` is not a valid URL port, so a test that
 * substituted differently — or not at all — would be exercising a page no
 * browser ever receives.
 */
export function renderHudPage(source: string, previewPort: number, visionToken: string): string {
  return source.replace(/__PREVIEW_PORT__/g, String(previewPort)).replace(/__VISION_TOKEN__/g, visionToken);
}

export function createHudServer(
  port: number,
  previewPort: number,
  visionToken = ""
): {
  publish(state: HudState): void;
  /** Resolves with the port actually bound (the one asked for, or the one the system chose for port 0). */
  listening: Promise<number>;
  /** Resolves once the listener and every open connection are gone. */
  close(): Promise<void>;
} {
  const here = dirname(fileURLToPath(import.meta.url));
  const page = renderHudPage(readFileSync(join(here, "index.html"), "utf8"), previewPort, visionToken);

  const cast = createCastReceiver(readFileSync(join(here, "../hud-cast/index.html"), "utf8"));
  const http = createServer((request, response) => {
    if (cast.handle(request, response)) return;
    if (!hudRequestAllowed(request, visionToken)) {
      response.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" });
      response.end(REFUSAL_TEXT);
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(page);
  });
  // Route casting upgrades separately while retaining the bench socket gate:
  // a sender connection never grants access to transcripts or bench state.
  const sockets = new WebSocketServer({
    noServer: true,
    // The page only listens; nothing it sends is read. A small cap keeps a
    // permitted peer from making the board buffer up to the library's 100 MiB.
    maxPayload: 1024,
    verifyClient: ({ req }: { req: IncomingMessage }) => hudRequestAllowed(req, visionToken)
  });
  http.on("upgrade", (request, socket, head) => {
    if (cast.upgrade(request, socket, head)) return;
    sockets.handleUpgrade(request, socket, head, (ws) => sockets.emit("connection", ws, request));
  });
  const localSockets = new WeakSet<object>();
  let latest: HudState | null = null;

  sockets.on("connection", (socket, request) => {
    const isLocal = isLocalHudPeerAddress(request.socket.remoteAddress);
    if (isLocal) localSockets.add(socket);
    // A malformed or oversize frame makes ws emit an error; unhandled it would
    // take the whole agent down. Drop just this peer.
    socket.on("error", () => socket.terminate());
    if (latest) socket.send(JSON.stringify(isLocal ? latest : remoteHudSnapshot(latest)));
  });

  // A failed bind (the port is taken) rejects `listening`. Nothing awaits it in the agent, so it surfaces as the
  // unhandled rejection that already stops the agent with a log line, as the unhandled error event did.
  const listening = new Promise<number>((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, () => {
      http.off("error", reject);
      const address = http.address();
      if (address === null || typeof address === "string") reject(new Error("HUD server has no TCP address"));
      else resolve(address.port);
    });
  });

  return {
    listening,
    publish(state: HudState): void {
      latest = state;
      let localPayload: string | undefined;
      let remotePayload: string | undefined;
      for (const socket of sockets.clients) {
        if (socket.readyState !== socket.OPEN) continue;
        const payload = localSockets.has(socket)
          ? (localPayload ??= JSON.stringify(state))
          : (remotePayload ??= JSON.stringify(remoteHudSnapshot(state)));
        socket.send(payload);
      }
    },
    close(): Promise<void> {
      cast.close();
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      return new Promise<void>((resolve) => {
        // http.close() waits for open connections: drop the idle ones (and the upgraded ones are terminated above).
        http.close(() => resolve());
        http.closeAllConnections();
      });
    }
  };
}
