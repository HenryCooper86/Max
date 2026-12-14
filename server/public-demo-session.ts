import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import { IDLE_CLOSE_CODE } from "../shared/agent";
import { createLogger, shortSessionId, type Logger } from "./logger";
import { metrics } from "./metrics";
import type { AgentProvider, ProviderTelemetry } from "./providers/types";
import type { PublicDemo } from "./public-demo";
import { AgentSessionController } from "./session-controller";
import type { UsageMeter } from "./usage";
import { DEMO_USAGE_USER } from "./usage-users";
import { markClientActivity, trackClient } from "./watchdog";

/** A page streams its microphone from the moment the session starts. Silent for this long, which is also how long
 *  the SDK waits for a session, the line is dead or held by a script. */
const QUIET_MS = 15_000;
/** A client that does not answer the close is cut off after this long. */
const CLOSE_GRACE_MS = 5_000;

export type DemoSessionDeps = {
  demo: PublicDemo;
  usage: UsageMeter;
  /** The relay's configured voice backend, without the owner's tools. */
  provider(client: WebSocket, log: Logger, telemetry: ProviderTelemetry): AgentProvider;
  /** Every session the relay runs, for its shutdown. */
  sessions: Map<WebSocket, AgentSessionController>;
  noiseSuppression: boolean;
};

/**
 * Runs one conversation of the public demo on a connection whose token was
 * good. It is built here from nothing rather than by the handler of every
 * other connection, so that what a visitor of the homepage has is what is
 * listed here: no account, owner's tools, recording, conversation record,
 * webhook, companion or device.
 *
 * The close reason is the machine-readable part a page goes by: one of the
 * refusals of server/public-demo.ts, or "demo-over".
 *
 * Nothing logged here names the visitor's address.
 */
export function openDemoSession(client: WebSocket, address: string, deps: DemoSessionDeps): void {
  const id = randomUUID();
  const log = createLogger(`demo:${shortSessionId(id)}`);
  // Seconds may have passed since the token was asked for, and others may have asked too.
  const line = deps.demo.admit(address);
  if (!line.ok) {
    log.info("demo conversation refused", { reason: line.reason });
    client.on("error", () => undefined);
    client.close(1008, line.reason);
    return;
  }
  log.info("demo conversation opened", { seconds: line.seconds });
  const metered = deps.usage.open(id, DEMO_USAGE_USER);
  metrics.sessionOpened();
  trackClient(client);
  const session = new AgentSessionController(
    client,
    (socket, telemetry) => deps.provider(socket, log, telemetry),
    log,
    "public-demo",
    undefined,
    undefined,
    {
      deviceRegistrationAuthorized: false,
      privateSession: true,
      publicDemo: true,
      noiseSuppression: deps.noiseSuppression,
      trustedContext:
        `This is a public trial on the assistant's website. The conversation ends after ${line.seconds} seconds, ` +
        "so answer in one or two short sentences. There is no device, map, camera or other tool here: if asked to " +
        "use one, say that it works in the app. You do not know where the visitor is and have no weather report, for " +
        "any place: if asked, say so, and never guess."
    }
  );
  deps.sessions.set(client, session);

  let over = false;
  /** Frees the line and stops the voice model at once, whatever the client does about the close. */
  const settle = () => {
    if (over) return;
    over = true;
    clearTimeout(limit);
    clearTimeout(quiet);
    line.close();
    const seconds = metered.close()?.seconds;
    deps.sessions.delete(client);
    metrics.sessionClosed();
    log.info("demo conversation closed", { seconds });
    void session.close().catch((error: unknown) => {
      log.warn("session close failed", { message: error instanceof Error ? error.message : String(error) });
    });
  };
  const end = (reason: "max_duration" | "idle", code: number) => {
    if (over) return;
    if (client.readyState === client.OPEN) {
      client.send(JSON.stringify({ type: "session.ended", reason }));
      client.close(code, "demo-over");
    }
    settle();
    setTimeout(() => client.terminate(), CLOSE_GRACE_MS).unref();
  };
  const limit = setTimeout(() => end("max_duration", 1000), line.seconds * 1000);
  const quiet = setTimeout(() => end("idle", IDLE_CLOSE_CODE), QUIET_MS);

  client.on("message", (data, isBinary) => {
    markClientActivity(client);
    if (over) return;
    quiet.refresh();
    void session.handleMessage(data, isBinary).catch((error: unknown) => {
      log.warn("message handling failed", { message: error instanceof Error ? error.message : String(error) });
    });
  });
  client.on("close", settle);
  client.on("error", (error) => log.warn("client socket error", { message: error.message }));
}
