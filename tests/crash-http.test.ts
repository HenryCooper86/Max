import { describe, expect, it, vi } from "vitest";
import { createCrashIncidents, type CrashNotifier } from "../server/crash-escalation";
import { answerCrashPost } from "../server/crash-http";

const body = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
const alert = { type: "crash.alert", incidentId: "i-http", contactOptIn: true, contactNumber: "+8613800000000" };

function spyNotifier(): CrashNotifier & { notify: ReturnType<typeof vi.fn>; followUp: ReturnType<typeof vi.fn> } {
  return {
    name: "spy",
    notify: vi.fn(async () => ({ status: "notified" as const })),
    followUp: vi.fn(async () => undefined)
  };
}

describe("crash events over HTTP", () => {
  it("answers an alert with the ack the socket would send", async () => {
    const notifier = spyNotifier();
    const answer = await answerCrashPost("alert", body(alert), notifier, createCrashIncidents());
    expect(answer).toEqual({ status: 200, body: { type: "crash.ack", incidentId: "i-http", status: "notified" } });
    expect(notifier.notify).toHaveBeenCalledTimes(1);
  });

  it("tells the contact once when the phone sends the alert again", async () => {
    const notifier = spyNotifier();
    const incidents = createCrashIncidents();
    const first = await answerCrashPost("alert", body(alert), notifier, incidents);
    const again = await answerCrashPost("alert", body(alert), notifier, incidents);
    expect(again).toEqual(first);
    expect(notifier.notify).toHaveBeenCalledTimes(1);
  });

  it("takes a cancel and passes it on", async () => {
    const notifier = spyNotifier();
    const answer = await answerCrashPost(
      "cancel",
      body({ type: "crash.cancel", incidentId: "i-http" }),
      notifier,
      createCrashIncidents()
    );
    expect(answer).toEqual({ status: 204 });
    expect(notifier.followUp).toHaveBeenCalledWith({ type: "crash.cancel", incidentId: "i-http" });
  });

  it("tells the contact of a false alarm once, however many copies of the cancel arrive", async () => {
    const notifier = spyNotifier();
    const incidents = createCrashIncidents();
    const cancel = { type: "crash.cancel", incidentId: "i-http" };
    await answerCrashPost("alert", body(alert), notifier, incidents);
    // The phone sends its cancel over the socket and over HTTP, and again until it hears the answer.
    const answers = await Promise.all([
      answerCrashPost("cancel", body(cancel), notifier, incidents),
      answerCrashPost("cancel", body(cancel), notifier, incidents)
    ]);
    answers.push(await answerCrashPost("cancel", body(cancel), notifier, incidents));
    expect(answers).toEqual([{ status: 204 }, { status: 204 }, { status: 204 }]);
    expect(notifier.followUp).toHaveBeenCalledTimes(1);
  });

  it("has nobody to tell of a false alarm when nobody was told of the crash", async () => {
    const notifier = spyNotifier();
    const incidents = createCrashIncidents();
    // The rider has not opted in to telling a contact: the alert is recorded and nobody is notified.
    await answerCrashPost("alert", body({ ...alert, contactOptIn: false }), notifier, incidents);
    expect(
      await answerCrashPost("cancel", body({ type: "crash.cancel", incidentId: "i-http" }), notifier, incidents)
    ).toEqual({ status: 204 });
    expect(notifier.notify).not.toHaveBeenCalled();
    expect(notifier.followUp).not.toHaveBeenCalled();
  });

  it("refuses a body that is not the event its address takes", async () => {
    const notifier = spyNotifier();
    const incidents = createCrashIncidents();
    const refusals = [
      await answerCrashPost("alert", body({ type: "crash.cancel", incidentId: "i-http" }), notifier, incidents),
      await answerCrashPost("cancel", body(alert), notifier, incidents),
      await answerCrashPost("alert", body({ type: "crash.alert", contactOptIn: true }), notifier, incidents),
      await answerCrashPost("alert", body({ type: "text", text: "hello" }), notifier, incidents),
      // A body sent with another content type is not read at all.
      await answerCrashPost("alert", undefined, notifier, incidents),
      await answerCrashPost("alert", {}, notifier, incidents)
    ];
    for (const refusal of refusals) expect(refusal).toMatchObject({ status: 400, body: { ok: false } });
    expect(notifier.notify).not.toHaveBeenCalled();
    expect(notifier.followUp).not.toHaveBeenCalled();
  });
  it("holds a cancel until the alert it follows has been dealt with", async () => {
    const order: string[] = [];
    const sent = Promise.withResolvers<{ status: "notified" }>();
    const notifier: CrashNotifier = {
      name: "slow",
      notify: async () => {
        order.push("alert begun");
        const outcome = await sent.promise;
        order.push("alert sent");
        return outcome;
      },
      followUp: async () => void order.push("false alarm sent")
    };
    const incidents = createCrashIncidents();
    const alerting = answerCrashPost("alert", body(alert), notifier, incidents);
    const cancelling = answerCrashPost(
      "cancel",
      body({ type: "crash.cancel", incidentId: "i-http" }),
      notifier,
      incidents
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual(["alert begun"]);
    sent.resolve({ status: "notified" });
    expect(await alerting).toMatchObject({ status: 200, body: { status: "notified" } });
    expect(await cancelling).toEqual({ status: 204 });
    expect(order).toEqual(["alert begun", "alert sent", "false alarm sent"]);
  });

  it("does not take an alert that arrives after its cancel", async () => {
    const notifier = spyNotifier();
    const incidents = createCrashIncidents();
    await answerCrashPost("cancel", body({ type: "crash.cancel", incidentId: "i-http" }), notifier, incidents);
    // A copy of the alert that a slow network held back.
    const late = await answerCrashPost("alert", body(alert), notifier, incidents);
    expect(late).toMatchObject({
      status: 200,
      body: { type: "crash.ack", incidentId: "i-http", status: "unconfigured" }
    });
    expect(notifier.notify).not.toHaveBeenCalled();
    // Another incident is its own.
    await answerCrashPost("alert", body({ ...alert, incidentId: "i-next" }), notifier, incidents);
    expect(notifier.notify).toHaveBeenCalledTimes(1);
  });

  it("does not try a failed alert again once it is cancelled", async () => {
    const notifier = spyNotifier();
    notifier.notify.mockResolvedValue({ status: "failed" });
    const incidents = createCrashIncidents();
    await answerCrashPost("alert", body(alert), notifier, incidents);
    await answerCrashPost("cancel", body({ type: "crash.cancel", incidentId: "i-http" }), notifier, incidents);
    await answerCrashPost("alert", body(alert), notifier, incidents);
    expect(notifier.notify).toHaveBeenCalledTimes(1);
  });

  it("has no false alarm to tell of when the alert could not be sent", async () => {
    const notifier = spyNotifier();
    notifier.notify.mockResolvedValue({ status: "failed" });
    const incidents = createCrashIncidents();
    await answerCrashPost("alert", body(alert), notifier, incidents);
    await answerCrashPost("cancel", body({ type: "crash.cancel", incidentId: "i-http" }), notifier, incidents);
    expect(notifier.followUp).not.toHaveBeenCalled();
    // A cancel for an incident the relay has no record of still warns, in case the contact was told.
    await answerCrashPost("cancel", body({ type: "crash.cancel", incidentId: "i-unknown" }), notifier, incidents);
    expect(notifier.followUp).toHaveBeenCalledTimes(1);
  });

  it("answers a repeat at capacity without forgetting another incident", async () => {
    const incidents = createCrashIncidents();
    let retried = 0;
    const again = async () => {
      retried += 1;
      return { status: "notified" as const };
    };
    const sent = async () => ({ status: "notified" as const });
    for (let i = 0; i < 500; i += 1) await incidents.once(`i-${i}`, sent);
    // A repeat of a known incident is no new incident: nothing is let go for it, and it is not told again.
    await incidents.once("i-0", again);
    await incidents.once("i-1", again);
    expect(retried).toBe(0);
    // The genuinely new incident costs the oldest its place, and only that one.
    await incidents.once("i-new", sent);
    await incidents.once("i-1", again);
    expect(retried).toBe(0);
    await incidents.once("i-0", again);
    expect(retried).toBe(1);
  });
});
