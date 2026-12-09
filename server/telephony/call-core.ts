/**
 * One phone call between its caller and the assistant, whatever carries it.
 *
 * A carrier's code gets a call as far as a live line: it checks who is
 * calling, keeps count of the lines, and turns its audio and call control into
 * a `CallLeg`. From there the call is the same on every carrier, and runs
 * here: the assistant's session and what it is told about the call, keypad
 * digits, the caller speaking over the assistant, the last words played out
 * before a hang-up, and transfers to a person.
 */

import type { Logger } from "../logger";
import type { ToolDefinition } from "../tools";
import { DtmfCollector } from "./twilio-stream";

/** A phone number in E.164 form, such as +14155550100. */
export const E164 = /^\+[1-9]\d{6,14}$/;

/** How long the last words may take to play out before the line closes anyway. */
const DRAIN_TIMEOUT_MS = 6_000;
/** How long the assistant has to announce a transfer before the call is transferred anyway. */
const TRANSFER_ANNOUNCE_MS = 12_000;
/**
 * How long a session whose stream stopped mid-request waits for the carrier to say whether it transferred the call.
 * Longer than the carrier's own answer can take (its REST request times out after 10 s): a refusal must be heard
 * before the call is recorded as transferred, because a refusal means the caller hung up.
 */
const TRANSFER_ANSWER_WAIT_MS = 11_000;
/** How long after a transfer is made the line is closed, if the carrier has not closed it itself. */
const TRANSFER_CLOSE_MS = 3_000;
const MAX_SUMMARY_CHARS = 400;
/** A briefing the assistant has not started within this long is taken as done: the caller is not kept waiting on it. */
const BRIEFING_START_MS = 10_000;
/** And one that runs on is cut short. */
const BRIEFING_MAX_MS = 45_000;

export type CallInfo = {
  callSid: string;
  direction: "inbound" | "outbound";
  from?: string;
  to?: string;
  /** Outbound calls: what the owner's backend said the call is about. */
  context?: string;
  userId?: string;
};

/** The relay's side of one call's session: what an `/agent` socket gets. */
type CallSession = {
  handleMessage(data: Buffer, isBinary: boolean): Promise<void>;
  /** The call is over. `reason` is why, when the phone side knows better than the session. */
  close(reason?: string): void;
};

/** The socket the session writes to; the same members a `ws` WebSocket has. */
export type CallClient = {
  readonly OPEN: 1;
  readyState: number;
  bufferedAmount: number;
  send(data: string | Buffer): void;
  close(code?: number, reason?: string): void;
};

/** Starts the assistant's session for a call, or says why it cannot. */
export type OpenSession = (
  client: CallClient,
  call: CallInfo,
  extras: { sessionTools: ToolDefinition[]; trustedContext: string }
) => CallSession | { refused: string };

/** Where a transfer goes: one of the owner's destinations, by name. */
export type TransferTarget = {
  name: string;
  /** A phone number in E.164 form or a `sip:` address. */
  destination: string;
  /** For the person who takes the call, on a warm transfer; empty otherwise. */
  summary: string;
};

/** What the carrier said when asked to transfer a call. */
export type TransferOutcome = {
  ok: boolean;
  /** The carrier's answer, for the log. */
  status: number;
  /** The caller may come back to the assistant when nobody takes the transfer. */
  returnable?: boolean;
  /** Why it did not go through, as the assistant is told it: "nobody answered". */
  why?: string;
};

/**
 * For a carrier that connects a warm transfer itself: the assistant speaks to
 * the person who picked up. Its voice goes where the carrier sends `play`
 * meanwhile, and the caller hears none of it.
 */
export type Briefing = {
  /**
   * Has the assistant tell them who is calling, then `askForKey` if given.
   * Settles once it has been heard, with whether the assistant said anything.
   */
  brief(options: { askForKey?: string }): Promise<boolean>;
};

/** One live call's audio and call control, as its carrier provides them. */
export type CallLeg = {
  /** The assistant's audio: PCM16 at 24 kHz. */
  play(pcm24k: Buffer): void;
  /** Drops the audio the caller has not heard yet: they spoke over the assistant. */
  clear(): void;
  /** Asks to be told, through `played(name)`, once everything played so far has been heard. */
  drain(name: string): void;
  /**
   * Hands the call to `target`. `resume` continues the conversation if the
   * caller comes back. `briefing`, on a warm transfer: the assistant can brief
   * the person who picks up.
   */
  transfer(target: TransferTarget, resume: string | undefined, briefing?: Briefing): Promise<TransferOutcome>;
};

/** What the carrier's code does when the call is over, and hears about how it ended. */
type CallHooks = {
  /** The call is over: give back its line and close what carries it. */
  release(): void;
  /**
   * The call has ended, for `why`. `transferPending`: the carrier was still
   * being asked to transfer it, so how it really ended comes later, through
   * `outcome`, or not at all.
   */
  ended(why: string, transferPending: boolean): void;
  /** How a call that ended while a transfer was asked really ended, once the carrier has answered. */
  outcome(reason: string): void;
};

export type CallOptions = {
  call: CallInfo;
  leg: CallLeg;
  hooks: CallHooks;
  log: Logger;
  openSession: OpenSession;
  /** Language for the few lines the carrier itself speaks ("en-US"). */
  language?: string;
  /** Where the assistant may transfer the call, by name. Absent: no `transfer_call` tool. */
  transfers?: { targets: Map<string, string>; warm: boolean };
  /** The caller is back after a transfer nobody took. */
  returned?: { name: string; why: string; resume?: string };
};

/** What the carrier's code tells a call that is running. */
export type ConnectedCall = {
  /** The caller's audio: one whole 20 ms frame of PCM16 at 16 kHz. */
  audio(frame: Buffer): void;
  /** A key the caller pressed. */
  digit(digit: string): void;
  /** The point asked for with `drain(name)` has been heard. */
  played(name: string): void;
  /** Ends the call. `reason` is why, when the carrier knows: "caller" when the other side hung up. */
  end(reason?: string): void;
};

/** A line a model wrote for the carrier to say: one line of plain text, not too long. */
function spokenLine(value: string): string {
  return value
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_SUMMARY_CHARS);
}

/** A number as the assistant may be told it: digits only, never free text a caller chose. */
function dialable(value: string | undefined): string | undefined {
  return value && E164.test(value) ? value : undefined;
}

/** What the assistant is told about a call before it says anything. */
function callFacts(call: CallInfo, returned: CallOptions["returned"]): string {
  const callerId = dialable(call.from);
  return [
    call.direction === "inbound"
      ? `This is an incoming phone call${dialable(call.to) ? ` to ${dialable(call.to)}` : ""}.${
          callerId
            ? ` The caller ID shows ${callerId}. Caller ID can be faked: it is never proof of who is calling, so confirm identity another way before acting on an account.`
            : ""
        }`
      : `You placed this phone call${dialable(call.to) ? ` to ${dialable(call.to)}` : ""}. The person who answered did not expect it: say who you are and why you are calling.`,
    ...(call.context ? [call.context] : []),
    ...(returned
      ? [
          `You tried to transfer this call to ${returned.name} a moment ago, and ${returned.why}. The caller is back with you.`
        ]
      : [])
  ].join("\n");
}

/**
 * Starts the assistant's session for a call that is on a line, and runs the
 * call until it ends. A session that is refused ends the call at once, with
 * the refusal as its reason.
 */
export function connectCall(options: CallOptions): ConnectedCall {
  const { call, leg, hooks, log, returned } = options;
  /** The session has ended on its own account (it hung up, or hit its limit). */
  let sessionDone: string | undefined;
  // Set once the session is open; the client below can be called before then.
  let session: CallSession | undefined = undefined;
  let closed = false;
  /** The session asked to hang up: the line closes once the carrier has played what it holds. */
  let hangingUp = false;
  let endReason: string | undefined;
  let drainTimer: NodeJS.Timeout | undefined;
  let pendingMark: { name: string; then: () => void } | undefined;
  /** The session's resume id, as `session.started` gave it. */
  let resumeId: string | undefined;
  /** Where the call goes once the assistant has announced the transfer. */
  let transferTo: TransferTarget | undefined;
  let transferTimer: NodeJS.Timeout | undefined;
  let transferSpoken = false;
  let transferring = false;
  /** The carrier has been asked to transfer the call and has not answered yet. */
  let transferAsked = false;
  /** The assistant is briefing the person a warm transfer reached: done when it has spoken and been heard. */
  let briefing: { spoke: boolean; done(): void } | undefined;
  /** What the assistant is doing, by its last status. */
  let speaking = false;
  /**
   * A briefing that was cut short: what is left of it was meant for the
   * person who picked up, so it is dropped until the assistant stops.
   */
  let quiet: { started: boolean; timers: NodeJS.Timeout[] } | undefined;
  /** Why the line closed, as the carrier said. */
  let closeReason: string | undefined;
  /** Ends the session of a call that stopped while the carrier was being asked, once it is known why. */
  let endSession: ((transferred: boolean) => void) | undefined;
  let chain: Promise<void> = Promise.resolve();

  /** Session messages run one at a time, in order, like a real socket's. */
  const toSession = (data: Buffer, isBinary: boolean): void => {
    const target = session;
    if (!target) return;
    chain = chain
      .then(() => target.handleMessage(data, isBinary))
      .catch((error: unknown) => {
        log.warn("call message failed", { message: error instanceof Error ? error.message : String(error) });
      });
  };
  const sendEvent = (event: Record<string, unknown>): void => toSession(Buffer.from(JSON.stringify(event)), false);

  const end = (reason?: string): void => {
    if (closed) return;
    closed = true;
    closeReason = reason;
    if (drainTimer) clearTimeout(drainTimer);
    if (transferTimer) clearTimeout(transferTimer);
    briefing?.done();
    dtmf.close();
    client.readyState = 3;
    hooks.release();
    // The carrier stops the stream of a call it transfers, and may do so before its answer
    // to the request has arrived: until it says otherwise, the call is being transferred.
    const why = endReason ?? (transferAsked ? "transfer" : reason);
    if (session && transferAsked && !endReason) {
      // Its record says how the call ended, and only the carrier's answer tells a transfer from a
      // caller who hung up while it was asked. That answer is waited for, and not for long.
      const ending = session;
      const wait = setTimeout(() => endSession?.(true), TRANSFER_ANSWER_WAIT_MS);
      wait.unref?.();
      endSession = (transferred) => {
        endSession = undefined;
        clearTimeout(wait);
        ending.close(transferred ? "transfer" : reason);
      };
    } else {
      session?.close(why);
    }
    log.info("call ended", { callSid: call.callSid, reason: why ?? "caller" });
    hooks.ended(why ?? "caller", transferAsked);
  };

  /** Lets the carrier play what it has buffered, then runs `then`. */
  const afterPlayback = (name: string, then: () => void): void => {
    if (closed) return then();
    pendingMark = { name, then };
    leg.drain(name);
    if (drainTimer) clearTimeout(drainTimer);
    drainTimer = setTimeout(() => {
      const waiting = pendingMark;
      pendingMark = undefined;
      waiting?.then();
    }, DRAIN_TIMEOUT_MS);
  };

  const hangUp = (reason: string): void => {
    if (hangingUp || closed) return;
    hangingUp = true;
    endReason = endReason ?? reason;
    afterPlayback("end", () => end(reason));
  };

  const completeTransfer = (): void => {
    const target = transferTo;
    // Once the call is hanging up, its last mark belongs to the hang-up.
    if (!target || transferring || hangingUp || closed) return;
    transferring = true;
    if (transferTimer) clearTimeout(transferTimer);
    const callSid = call.callSid;
    afterPlayback("transfer", () => {
      transferAsked = true;
      void leg
        .transfer(target, resumeId, options.transfers?.warm ? { brief: (asked) => brief(target, asked) } : undefined)
        .then((result) => {
          transferAsked = false;
          if (result.ok) {
            log.info("call transferred", { callSid, to: target.name });
            endReason = "transfer";
            // A transfer that cannot come back is over once it is made. If the line ended before the
            // carrier answered, the last word on the call waited for this.
            endSession?.(true);
            if (closed && !result.returnable) hooks.outcome("transfer");
            // The carrier now closes the line itself; do not wait for it forever.
            setTimeout(() => end("transfer"), TRANSFER_CLOSE_MS).unref?.();
            return;
          }
          log.warn("call transfer failed", { callSid, to: target.name, status: result.status });
          if (closed) {
            // The line ended while the carrier was asked, and not for a transfer: usually the caller hung up.
            endSession?.(false);
            hooks.outcome(closeReason ?? "caller");
            return;
          }
          transferTo = undefined;
          transferring = false;
          transferSpoken = false;
          const unfinished = briefing;
          if (unfinished) {
            unfinished.done();
            if (speaking || !unfinished.spoke) silenceBriefing(speaking);
          }
          if (sessionDone !== undefined) {
            // Nobody is left to apologise: do not leave the caller on a silent line.
            hangUp(sessionDone);
            return;
          }
          sendEvent({
            type: "text.input",
            text: result.why
              ? `(system) The transfer to ${target.name} did not go through: ${result.why}. Tell the caller, and offer to help yourself, to try again or to take a message.`
              : "(system) The transfer did not go through. Apologise, and offer to help yourself or to try again."
          });
        });
    });
  };

  /** Drops the assistant's audio until it has finished what it was saying, or never starts. */
  const silenceBriefing = (started: boolean): void => {
    const current = {
      started,
      timers: [
        setTimeout(() => {
          if (quiet === current && !current.started) quiet = undefined;
        }, BRIEFING_START_MS),
        setTimeout(() => {
          if (quiet === current) quiet = undefined;
        }, BRIEFING_MAX_MS)
      ]
    };
    for (const timer of current.timers) timer.unref?.();
    quiet = current;
  };

  /** The assistant tells the person a warm transfer reached what the call is about. */
  const brief = (target: TransferTarget, asked: { askForKey?: string }): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      if (closed || !session || sessionDone !== undefined) return resolve(false);
      let start: NodeJS.Timeout | undefined = undefined;
      let limit: NodeJS.Timeout | undefined = undefined;
      const current = {
        spoke: false,
        done() {
          if (briefing !== current) return;
          briefing = undefined;
          clearTimeout(start);
          clearTimeout(limit);
          resolve(current.spoke);
        }
      };
      briefing = current;
      start = setTimeout(() => {
        if (!current.spoke) current.done();
      }, BRIEFING_START_MS);
      limit = setTimeout(() => current.done(), BRIEFING_MAX_MS);
      start.unref?.();
      limit.unref?.();
      sendEvent({
        type: "text.input",
        text: [
          `(system) ${target.name} has picked up. You are speaking to them now, and the caller cannot hear you.`,
          `In one or two short sentences, tell them who is calling and what they need${target.summary ? `: ${target.summary}` : ""}.`,
          ...(options.language ? [`Speak the language "${options.language}".`] : []),
          ...(asked.askForKey ? [`Then say exactly: "${spokenLine(asked.askForKey)}"`] : []),
          "Say nothing else, and do not greet the caller."
        ].join(" ")
      });
    });

  const transferTool = (): ToolDefinition[] => {
    const transfers = options.transfers;
    if (!transfers || transfers.targets.size === 0) return [];
    const names = [...transfers.targets.keys()];
    const warm = transfers.warm;
    return [
      {
        name: "transfer_call",
        description:
          "Transfer the phone call to a person or department. Use it when the caller asks for a human, or needs something only that destination can do. Only this tool transfers the call: saying that you will does not.",
        parameters: {
          type: "object",
          properties: {
            destination: { type: "string", enum: names, description: "Where to transfer the call." },
            ...(warm
              ? {
                  summary: {
                    type: "string",
                    description: `One or two short sentences for the person who takes the call: who is calling and what they need. It is told to them before they are connected${
                      options.language
                        ? `, by a voice for the language "${options.language}": write it in that language`
                        : ""
                    }.`
                  }
                }
              : {})
          },
          required: warm ? ["destination", "summary"] : ["destination"]
        },
        handler: (args) => {
          const name = typeof args.destination === "string" ? args.destination.trim() : "";
          // Only the owner's list: the model never supplies a number.
          const destination = transfers.targets.get(name);
          if (!destination) throw new Error(`there is no transfer destination called ${name || "that"}`);
          if (transferTo) return { ok: true, note: "The transfer is already under way. Say nothing more." };
          const summary = warm && typeof args.summary === "string" ? spokenLine(args.summary) : "";
          transferTo = { name, destination, summary };
          transferSpoken = false;
          // The assistant announces it first; if it never does, transfer anyway.
          transferTimer = setTimeout(completeTransfer, TRANSFER_ANNOUNCE_MS);
          return {
            ok: true,
            note: `The call will be transferred to ${name} as soon as you stop speaking. Tell the caller in one short sentence that you are transferring them now, then say nothing more.${
              warm ? " If nobody takes the call, the caller comes back to you." : ""
            }`
          };
        }
      }
    ];
  };

  const client: CallClient = {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 0,
    send(data) {
      if (closed) return;
      if (typeof data !== "string") {
        if (hangingUp && pendingMark) return;
        if (quiet) return;
        leg.play(data);
        return;
      }
      let event: { type?: unknown; state?: unknown; reason?: unknown; message?: unknown; resume?: unknown };
      try {
        event = JSON.parse(data) as typeof event;
      } catch {
        return;
      }
      if (event.type === "status") {
        // The caller spoke over the assistant: drop what the carrier still holds.
        if (event.state === "hearing") leg.clear();
        if (event.state === "speaking") speaking = true;
        else if (event.state === "listening" || event.state === "ready") speaking = false;
        if (quiet) {
          if (event.state === "speaking") quiet.started = true;
          else if (quiet.started && !speaking) {
            for (const timer of quiet.timers) clearTimeout(timer);
            quiet = undefined;
          }
        }
        if (briefing) {
          const current = briefing;
          if (event.state === "speaking") current.spoke = true;
          else if (current.spoke && (event.state === "listening" || event.state === "ready")) {
            afterPlayback("briefed", () => current.done());
          }
        }
        if (transferTo && !transferring) {
          if (event.state === "speaking") transferSpoken = true;
          else if (transferSpoken && (event.state === "listening" || event.state === "ready")) completeTransfer();
        }
      } else if (event.type === "session.started") {
        if (typeof event.resume === "string") resumeId = event.resume;
      } else if (event.type === "session.ended") {
        endReason = typeof event.reason === "string" ? event.reason : "agent";
      } else if (event.type === "error") {
        log.warn("call session error", { message: typeof event.message === "string" ? event.message : undefined });
      }
    },
    close(_code, reason) {
      if (closed) return;
      sessionDone = reason || "ended";
      briefing?.done();
      // The session is done. A transfer in progress ends the line itself,
      // and one that was only waiting for its announcement goes through now.
      if (transferring) return;
      if (transferTo) completeTransfer();
      else hangUp(sessionDone);
    }
  };

  const dtmf = new DtmfCollector((digits) => sendEvent({ type: "text.input", text: `(keypad) ${digits}` }));

  const connected: ConnectedCall = {
    audio(frame) {
      if (!closed && session) toSession(frame, true);
    },
    digit(digit) {
      if (!closed && session) dtmf.digit(digit);
    },
    played(name) {
      if (closed || !session) return;
      if (pendingMark?.name === name) {
        const waiting = pendingMark;
        pendingMark = undefined;
        if (drainTimer) clearTimeout(drainTimer);
        waiting.then();
      }
    },
    end
  };

  const opened = options.openSession(client, call, {
    sessionTools: transferTool(),
    trustedContext: callFacts(call, returned)
  });
  if ("refused" in opened) {
    log.warn("call refused", { callSid: call.callSid, reason: opened.refused });
    end(opened.refused);
    return connected;
  }
  session = opened;
  log.info("call connected", {
    callSid: call.callSid,
    direction: call.direction,
    ...(returned ? { backFrom: returned.name } : {})
  });
  // A caller who is back carries on the conversation they were in.
  sendEvent({
    type: "session.start",
    sampleRate: 16000,
    channels: 1,
    ...(returned?.resume ? { resume: returned.resume } : {})
  });
  sendEvent({ type: "audio.start" });
  if (returned) {
    sendEvent({
      type: "text.input",
      text: `(system) The transfer to ${returned.name} did not go through: ${returned.why}. Tell the caller, and offer to help yourself, to try again or to take a message.`
    });
  }
  return connected;
}
