/**
 * SIP interop: the relay places a call through a trunk, with a scripted assistant that speaks for two seconds.
 *
 * Runs the relay's SIP calls on their own, so the interop job can place a call through a TLS trunk with encrypted
 * audio beside the relay it already runs over UDP. Reads the SIP_* settings from the environment, and CALL_TO for the
 * number. Prints "place: closed <reason>" when the call is over, and exits 0 when the far end hung up.
 */

import { createLogger } from "../../server/logger";
import { sipSettingsFromEnv } from "../../server/telephony/sip/settings";
import { startSipCalls } from "../../server/telephony/sip/sip-calls";

const log = createLogger("sip-place");
const to = process.env.CALL_TO ?? "+14155550123";
const { settings, problems } = sipSettingsFromEnv();
if (!settings || problems.length > 0) {
  console.error("place: bad settings", problems);
  process.exit(2);
}

const giveUp = setTimeout(() => {
  console.error("place: the call did not end within 60 s");
  process.exit(1);
}, 60_000);

const sip = await startSipCalls({
  settings,
  log,
  openSession(client, call) {
    log.info("place: call started", { callSid: call.callSid });
    // Two seconds of assistant audio (PCM16, 24 kHz): the far end can count what it decrypts.
    client.send(Buffer.alloc(24_000 * 2 * 2));
    return {
      handleMessage: async () => {},
      close(reason) {
        console.log(`place: closed ${reason ?? "unknown"}`);
        clearTimeout(giveUp);
        setTimeout(() => void sip.close().then(() => process.exit(reason === "caller" ? 0 : 1)), 500);
      }
    };
  }
});
log.info("place: SIP ready", { listen: sip.bound() });
const placed = await sip.placeCall({ to }, "");
log.info("place: placed", { ...placed });
if (!placed.ok) process.exit(1);
