import { handleCrashAlert, handleCrashCancel, type CrashIncidents, type CrashNotifier } from "./crash-escalation";
import { parseClientEvent } from "./session-controller";

export type CrashPostAnswer =
  { status: 200; body: unknown } | { status: 204 } | { status: 400; body: { ok: false; error: string } };

/**
 * Takes a crash event sent over HTTP. A phone uses this when it has no voice session to send the event
 * on: the rider stopped hands-free, or the relay ended the session. The body is the same event the socket
 * carries (`body` is the request's JSON, already read), checked the same way, and an alert is answered
 * with the `crash.ack` the socket would have sent.
 */
export async function answerCrashPost(
  kind: "alert" | "cancel",
  body: unknown,
  notifier: CrashNotifier,
  incidents: CrashIncidents
): Promise<CrashPostAnswer> {
  const refused = (error: string): CrashPostAnswer => ({ status: 400, body: { ok: false, error } });
  if (!body || typeof body !== "object") return refused("Send the event as application/json.");
  let event;
  try {
    event = parseClientEvent(Buffer.from(JSON.stringify(body)));
  } catch (error) {
    return refused(error instanceof Error ? error.message : "Invalid event");
  }
  if (event.type === "crash.alert" && kind === "alert") {
    let ack: unknown;
    await handleCrashAlert(event, notifier, (payload) => (ack = payload), undefined, incidents);
    return { status: 200, body: ack };
  }
  if (event.type === "crash.cancel" && kind === "cancel") {
    await handleCrashCancel(event, notifier, undefined, incidents);
    return { status: 204 };
  }
  return refused(`This address takes crash.${kind} events.`);
}
