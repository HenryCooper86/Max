import { WEBRTC_RELAY } from "../playwright.config";

/**
 * Makes the one account the web app's tests use (webrtc.spec.ts). Once for the whole run: the relay allows ten
 * sign-ins a minute, and a failed test starts its next one in a new worker. Workers inherit the environment.
 */
export default async function globalSetup(): Promise<void> {
  const response = await fetch(`${WEBRTC_RELAY}/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "browser-test", password: "browser-test-password" })
  });
  const { token } = (await response.json()) as { token?: string };
  if (!token) throw new Error(`could not make an account on the test relay (${response.status})`);
  process.env.MAX_BROWSER_TEST_TOKEN = token;
}
