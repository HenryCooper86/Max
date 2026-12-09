/**
 * Session timers (RFC 4028): a call whose dialog is not refreshed in time is
 * over. One side, the refresher, sends a re-INVITE or UPDATE every half
 * interval; the other hangs up once the interval has nearly passed without
 * one. Trunks use this to clear calls whose other end vanished without a BYE.
 */

import { header, headerValues, type SipMessage } from "./message";

/** The shortest interval the relay accepts (RFC 4028 section 4: never below 90 seconds). */
export const MIN_SESSION_EXPIRES = 90;
/** What the relay asks for on the calls it places: the RFC's recommended 30 minutes. */
export const DEFAULT_SESSION_EXPIRES = 1800;

export type Refresher = "uac" | "uas";

/** The Session-Expires header: its interval in seconds and, when given, who refreshes. */
export function readSessionExpires(message: SipMessage): { seconds: number; refresher?: Refresher } | undefined {
  const value = header(message, "session-expires");
  if (!value) return undefined;
  const match = /^\s*(\d{1,10})\s*((?:;[^;]*)*)$/.exec(value);
  if (!match) return undefined;
  const seconds = Number(match[1]);
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return undefined;
  const refresher = /;\s*refresher\s*=\s*(uac|uas)\b/i.exec(match[2] ?? "")?.[1]?.toLowerCase() as
    Refresher | undefined;
  return { seconds, ...(refresher ? { refresher } : {}) };
}

/** The Min-SE header's seconds, if there is a usable one. */
export function readMinSe(message: SipMessage): number | undefined {
  const seconds = Number(/^\s*(\d{1,10})/.exec(header(message, "min-se") ?? "")?.[1]);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined;
}

/** Whether the message's Supported (or Require) lists `option`. */
export function supports(message: SipMessage, option: string): boolean {
  return [...headerValues(message, "supported"), ...headerValues(message, "require")].some(
    (value) => value.trim().toLowerCase() === option
  );
}

/** Whether the message's Allow lists `method`. No Allow at all says nothing, and counts as no. */
export function allows(message: SipMessage, method: string): boolean {
  return headerValues(message, "allow").some((value) => value.trim().toUpperCase() === method);
}

/** When the refresher refreshes: halfway through the interval (section 7.4). */
export function refreshAfterMs(seconds: number): number {
  return (seconds / 2) * 1000;
}

/** When the side that does not refresh gives up: the interval less a third of it or 32 seconds, whichever is less (section 10). */
export function expireAfterMs(seconds: number): number {
  return (seconds - Math.min(32, seconds / 3)) * 1000;
}
