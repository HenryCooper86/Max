import type { ClientEvent, CrashAckStatus } from "../shared/agent";
import { wgs84ToGcj02 } from "../shared/geo";
import { appendTestingAudit } from "./testing-store";

export type CrashAlertEvent = Extract<ClientEvent, { type: "crash.alert" }>;
export type CrashCancelEvent = Extract<ClientEvent, { type: "crash.cancel" }>;

type CrashNotifyOutcome = { status: CrashAckStatus; detail?: string };

/** A delivery channel for crash escalation. The log notifier is the honest
 *  default: it records the incident but texts nobody, so its outcome is
 *  "unconfigured" — Max must tell the rider to dial by hand. */
export type CrashNotifier = {
  name: string;
  notify(alert: CrashAlertEvent): Promise<CrashNotifyOutcome>;
  followUp(cancel: CrashCancelEvent): Promise<void>;
};

export function crashSmsBody(alert: CrashAlertEvent): string {
  const formatCoord = (n: number) => parseFloat(n.toFixed(5)).toString();
  // The text gives the fix as the phone reported it (WGS-84). The link is for Amap, whose maps of
  // mainland China are drawn in GCJ-02: the same numbers there would put the pin some hundreds of metres off.
  const onAmap =
    typeof alert.lat === "number" && typeof alert.lon === "number"
      ? wgs84ToGcj02({ lat: alert.lat, lon: alert.lon })
      : undefined;
  const location =
    onAmap && typeof alert.lat === "number" && typeof alert.lon === "number"
      ? `位置：${formatCoord(alert.lat)},${formatCoord(alert.lon)} https://uri.amap.com/marker?position=${formatCoord(onAmap.lon)},${formatCoord(onAmap.lat)}`
      : "位置未知";
  const when = alert.detectedAt
    ? new Date(alert.detectedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })
    : "";
  return `【Max头盔】检测到骑手疑似摔车，且未响应确认。${location}。${when ? `时间：${when}。` : ""}请尽快联系骑手或报警。`;
}

export function crashCancelSmsBody(): string {
  return "【Max头盔】刚才的事故警报是误报，骑手已确认没事。";
}

export function createLogNotifier(): CrashNotifier {
  return {
    name: "log",
    async notify() {
      return { status: "unconfigured", detail: "未配置短信通道" };
    },
    async followUp() {
      /* nothing to send; the incident audit already records the cancel */
    }
  };
}

export function selectCrashNotifier(name: string): CrashNotifier {
  if (name !== "log") {
    console.warn(`[crash] 未知的通知通道 "${name}"，退回仅记录模式`);
  }
  return createLogNotifier();
}

/** How long the relay remembers an incident it has taken, and how many it remembers. */
const INCIDENT_KEEP_MS = 60 * 60_000;
const INCIDENT_LIMIT = 500;

/**
 * The incidents the relay has already taken. A phone sends its alert again until it hears the answer,
 * and may send it over the voice socket and over HTTP: the incident is recorded and its contact told once,
 * and every copy gets the same answer.
 *
 * It also keeps the alert and its cancel in order. On a socket one follows the other; over HTTP they are
 * two requests, and a cancel can arrive while the alert is still being sent, or before a copy of the alert
 * that a slow network held back. A cancel waits for the alert in hand, and an alert for an incident already
 * cancelled is not taken: the contact is never told of a crash after being told it was a false alarm.
 */
export type CrashIncidents = {
  once(incidentId: string, take: () => Promise<CrashNotifyOutcome>): Promise<CrashNotifyOutcome>;
  /**
   * Marks the incident cancelled, once the alert in hand for it (if any) has been dealt with.
   * A phone sends its cancel again until it hears the answer, and may send it over the voice socket and
   * over HTTP: `first` is true for one copy only. `contactTold` is false when the relay knows nobody was
   * told of the crash (the alert was taken and its notification was not sent), so there is nobody to tell
   * it was a false alarm; with no record of the alert (it never came, or the relay has restarted since) it
   * is true, because the relay cannot know.
   */
  cancel(incidentId: string): Promise<{ first: boolean; contactTold: boolean }>;
};

const CANCELLED: CrashNotifyOutcome = { status: "unconfigured", detail: "事故已取消" };

export function createCrashIncidents(now: () => number = Date.now): CrashIncidents {
  const taken = new Map<string, { at: number; outcome: Promise<CrashNotifyOutcome> }>();
  /** Incidents whose notification failed: a later cancel has nobody to warn of a false alarm. */
  const failed = new Map<string, number>();
  const cancelled = Promise.resolve(CANCELLED);
  const forgetOld = (at: number) => {
    // Age is checked even for an incident asked about again: an hour-old one is a new incident.
    for (const [id, incident] of taken) if (at - incident.at >= INCIDENT_KEEP_MS) taken.delete(id);
    for (const [id, when] of failed) if (at - when >= INCIDENT_KEEP_MS) failed.delete(id);
  };
  const makeRoom = () => {
    // Oldest first: a Map keeps the order its keys were added in. Only a new incident needs room.
    for (const [id] of taken) {
      if (taken.size < INCIDENT_LIMIT) break;
      taken.delete(id);
    }
  };
  return {
    once(incidentId, take) {
      const at = now();
      forgetOld(at);
      // An incident asked about again is answered from the record, without making room for it:
      // only a new one can push the oldest out.
      const known = taken.get(incidentId);
      if (known) return known.outcome;
      makeRoom();
      const outcome = take();
      failed.delete(incidentId);
      taken.set(incidentId, { at, outcome });
      // A notification that failed is tried again when the phone asks again; its cancel has nobody to warn.
      const forgot = () => {
        if (taken.get(incidentId)?.outcome === outcome) {
          taken.delete(incidentId);
          failed.set(incidentId, now());
        }
      };
      void outcome.then((result) => {
        if (result.status === "failed") forgot();
      }, forgot);
      return outcome;
    },
    async cancel(incidentId) {
      forgetOld(now());
      const inHand = taken.get(incidentId)?.outcome;
      if (inHand === cancelled) return { first: false, contactTold: false };
      // Marked before the wait, so an alert that failed is not tried again behind the cancel,
      // and a second copy of the cancel finds the first.
      taken.delete(incidentId);
      makeRoom();
      taken.set(incidentId, { at: now(), outcome: cancelled });
      // Nobody was told of a crash whose notification failed, so there is no false alarm to tell of.
      const nobodyTold = failed.delete(incidentId);
      if (!inHand) return { first: true, contactTold: !nobodyTold };
      const outcome = await inHand.catch(() => undefined);
      return { first: true, contactTold: outcome?.status === "notified" };
    }
  };
}

/** The relay's own record, shared by every voice session and by the HTTP crash routes. */
export const crashIncidents = createCrashIncidents();

export async function handleCrashAlert(
  alert: CrashAlertEvent,
  notifier: CrashNotifier,
  send: (payload: unknown) => void,
  audit: typeof appendTestingAudit = appendTestingAudit,
  incidents?: CrashIncidents
): Promise<void> {
  const take = async (): Promise<CrashNotifyOutcome> => {
    audit("relay", "crash.alert", "session", alert.incidentId, {
      lat: alert.lat,
      lon: alert.lon,
      speedKmhRecent: alert.speedKmhRecent,
      contactOptIn: alert.contactOptIn,
      notifier: notifier.name
    });
    if (!alert.contactOptIn || !alert.contactNumber) {
      return { status: "unconfigured", detail: "未开启紧急联系人通知" };
    }
    try {
      return await notifier.notify(alert);
    } catch (error) {
      return { status: "failed", detail: error instanceof Error ? error.message : "notify failed" };
    }
  };
  const outcome = await (incidents ? incidents.once(alert.incidentId, take) : take());

  send({
    type: "crash.ack",
    incidentId: alert.incidentId,
    status: outcome.status,
    ...(outcome.detail ? { detail: outcome.detail } : {})
  });
}

export async function handleCrashCancel(
  cancel: CrashCancelEvent,
  notifier: CrashNotifier,
  audit: typeof appendTestingAudit = appendTestingAudit,
  incidents?: CrashIncidents
): Promise<void> {
  const known = (await incidents?.cancel(cancel.incidentId)) ?? { first: true, contactTold: true };
  // One record and one follow-up for an incident, however many copies of its cancel arrive.
  if (!known.first) return;
  audit("relay", "crash.cancel", "session", cancel.incidentId, { notifier: notifier.name });
  if (!known.contactTold) return;
  try {
    await notifier.followUp(cancel);
  } catch {
    /* follow-up is best-effort; the audit row is the durable record */
  }
}
