/**
 * SIP interop: a transfer with REFER, carried out by real SIP software.
 *
 * Runs the relay's SIP calls with a scripted assistant: when a call starts, the assistant uses `transfer_call` and
 * stops speaking, as a real one does. The keyless demo backend never calls tools, so the relay itself cannot be made to
 * transfer in CI; this exercises the same code (sip-calls.ts and the call core) with the session played by the script.
 *
 * Reads the SIP_* settings and TELEPHONY_TRANSFER_NUMBERS from the environment, with TRANSFER_TO naming the
 * destination. Prints "transfer: closed <reason>" when the call is over, and exits 0 when that reason is "transfer".
 *
 * With TELEPHONY_WARM_TRANSFER the relay places the call to the destination itself: the scripted assistant speaks a
 * second of tone when told someone has picked up, as a real one briefs them, and the script waits for the joined calls
 * to end before it exits, so that the far end hanging up is what ends them.
 */

import { createLogger } from "../../server/logger";
import { sipSettingsFromEnv } from "../../server/telephony/sip/settings";
import { startSipCalls } from "../../server/telephony/sip/sip-calls";

const log = createLogger("sip-transfer");
const warmSetting = process.env.TELEPHONY_WARM_TRANSFER?.trim().toLowerCase();
const warm = Boolean(warmSetting && warmSetting !== "off");

/** A second of 440 Hz at 24 kHz: what the assistant "says" to the person who picked up. */
function briefingAudio(): Buffer {
  const rate = 24_000;
  const audio = Buffer.alloc(rate * 2);
  for (let index = 0; index < rate; index += 1) {
    audio.writeInt16LE(Math.round(6_000 * Math.sin((2 * Math.PI * 440 * index) / rate)), index * 2);
  }
  return audio;
}
const destination = process.env.TRANSFER_TO ?? "desk";
const { settings, problems } = sipSettingsFromEnv();
if (!settings || problems.length > 0) {
  console.error("transfer: bad settings", problems);
  process.exit(2);
}

const giveUp = setTimeout(() => {
  console.error("transfer: no transfer within 60 s");
  process.exit(1);
}, 60_000);

const sip = await startSipCalls({
  settings,
  log,
  openSession(client, call, extras) {
    log.info("transfer: call started", { callSid: call.callSid });
    const tool = extras.sessionTools.find((candidate) => candidate.name === "transfer_call");
    if (!tool) {
      console.error("transfer: no transfer_call tool; set TELEPHONY_TRANSFER_NUMBERS");
      process.exit(2);
    }
    const status = (state: string) => client.send(JSON.stringify({ type: "status", state }));
    // A moment into the call, the assistant transfers it, says so, and goes quiet.
    setTimeout(() => {
      const summary = "A caller from the interop test wants to talk to someone.";
      void Promise.resolve(tool.handler({ destination, summary }, {} as never)).then(() => {
        status("speaking");
        status("listening");
      });
    }, 1_500);
    return {
      handleMessage: async (data, isBinary) => {
        if (isBinary) return;
        const event = JSON.parse(data.toString()) as { type?: string; text?: string };
        // A warm transfer reached someone: brief them, and stop.
        if (event.type === "text.input" && event.text?.includes("has picked up")) {
          log.info("transfer: briefing whoever picked up");
          client.send(briefingAudio());
          status("speaking");
          status("listening");
        }
      },
      close(reason) {
        console.log(`transfer: closed ${reason ?? "unknown"}`);
        clearTimeout(giveUp);
        const exit = () => void sip.close().then(() => process.exit(reason === "transfer" ? 0 : 1));
        if (!warm || reason !== "transfer") {
          // Long enough for the relay's BYE to go out and be answered.
          setTimeout(exit, 1_000);
          return;
        }
        // The joined calls go on without the assistant: wait for the far end to end them.
        const deadline = Date.now() + 30_000;
        const wait = setInterval(() => {
          if (sip.activeCalls() > 0 && Date.now() < deadline) return;
          clearInterval(wait);
          if (sip.activeCalls() > 0) {
            console.error("transfer: the joined calls did not end within 30 s");
            void sip.close().then(() => process.exit(1));
            return;
          }
          console.log("transfer: the joined calls ended");
          setTimeout(exit, 1_000);
        }, 200);
      }
    };
  }
});
log.info("transfer: SIP ready", { listen: sip.bound() });
