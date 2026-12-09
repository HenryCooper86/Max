/**
 * SIP interop: a transfer with REFER, carried out by real SIP software.
 *
 * Runs the relay's SIP calls with a scripted assistant: when a call starts, the assistant uses `transfer_call` and
 * stops speaking, as a real one does. The keyless demo backend never calls tools, so the relay itself cannot be made to
 * transfer in CI; this exercises the same code (sip-calls.ts and the call core) with the session played by the script.
 *
 * Reads the SIP_* settings and TELEPHONY_TRANSFER_NUMBERS from the environment, with TRANSFER_TO naming the
 * destination. Prints "transfer: closed <reason>" when the call is over, and exits 0 when that reason is "transfer".
 */

import { createLogger } from "../../server/logger";
import { sipSettingsFromEnv } from "../../server/telephony/sip/settings";
import { startSipCalls } from "../../server/telephony/sip/sip-calls";

const log = createLogger("sip-transfer");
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
      void Promise.resolve(tool.handler({ destination }, {} as never)).then(() => {
        status("speaking");
        status("listening");
      });
    }, 1_500);
    return {
      handleMessage: async () => {},
      close(reason) {
        console.log(`transfer: closed ${reason ?? "unknown"}`);
        clearTimeout(giveUp);
        // Long enough for the relay's BYE to go out and be answered.
        setTimeout(() => void sip.close().then(() => process.exit(reason === "transfer" ? 0 : 1)), 1_000);
      }
    };
  }
});
log.info("transfer: SIP ready", { listen: sip.bound() });
