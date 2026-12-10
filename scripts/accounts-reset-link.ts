/**
 * Makes the link that sets a new password for an account of the relay's web app, for when nobody who could make one
 * in the Admin workspace can sign in (the only admin has forgotten their password):
 *
 *   npm run accounts:reset-link -- <username>
 *
 * It asks the running relay for the link with the relay token (RELAY_AUTH_TOKEN), and prints it. On that page the
 * owner chooses a new password, every other device is signed out, and they are signed in. The link works once, for
 * 24 hours, and replaces any earlier one for the same account.
 *
 * Run it on the relay host, in the app directory, while the relay runs: accounts live in the relay's memory and its
 * accounts file, and the relay must make the link itself. The relay sends no email: give the link to its owner over
 * a channel you trust.
 */
// The relay reads its settings from .env in the app directory, and so does this script; exported variables win.
import "dotenv/config";
import { cloudPublicUrl, relayPublicUrl } from "../server/cloud/context";
import { config } from "../server/runtime-config";

const [argument] = process.argv.slice(2);
if (!argument || argument.startsWith("-")) {
  console.error("Usage: npm run accounts:reset-link -- <username>");
  process.exit(1);
}
const token = process.env.RELAY_AUTH_TOKEN?.trim();
if (!token) {
  console.error("RELAY_AUTH_TOKEN is not set: the relay makes reset links only for an admin, or for whoever holds it.");
  process.exit(1);
}

const local = `http://127.0.0.1:${config.port}`;
let answer: Response;
try {
  answer = await fetch(`${local}/auth/admin/users/reset-link`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ username: argument })
  });
} catch {
  console.error(`The relay does not answer at ${local}. Start it, then run this again.`);
  process.exit(1);
}
const body = (await answer.json().catch(() => ({}))) as {
  ok?: boolean;
  error?: string;
  reset?: { code: string; expiresAt: number; user: { username: string } };
};
if (!answer.ok || !body.reset) {
  console.error(`The relay refused: ${body.error ?? `HTTP ${answer.status}`}`);
  process.exit(1);
}

// Where people reach the relay: CLOUD_PUBLIC_URL, else its public address for telephony, else this machine.
const base = cloudPublicUrl() ?? relayPublicUrl();
const where = base ?? `http://localhost:${config.port}`;
const { reset } = body;
console.log(
  `Password reset link for ${reset.user.username}, for one use until ${new Date(reset.expiresAt).toISOString()}:`
);
console.log();
console.log(`  ${where}/app?reset=${reset.code}`);
console.log();
if (!base) {
  console.log("Neither CLOUD_PUBLIC_URL nor TELEPHONY_PUBLIC_URL is set, so the link names this machine.");
  console.log(`Replace http://localhost:${config.port} with the address people reach the relay at; the rest stays.`);
}
console.log("The relay sends no email: give the link to its owner over a channel you trust.");
console.log("It replaces any earlier link for this account. Once it is used, every other device is signed out.");
