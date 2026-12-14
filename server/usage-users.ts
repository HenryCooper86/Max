/**
 * The names usage totals are kept under when the minutes are no named user's
 * (server/usage.ts). A `userId` an owner's backend sends may not be one of
 * them: its minutes would be added to everyone else's under that name, and
 * its monthly allowance judged by their total.
 */

/** Sessions that named no user. */
export const ANONYMOUS_USAGE_USER = "anonymous";
/** Phone calls that named no user. */
export const PHONE_USAGE_USER = "phone";
/** The public demo's visitors, all together (server/public-demo.ts). */
export const DEMO_USAGE_USER = "public-demo";
/** The users past the most a month's totals list one by one. */
export const OVERFLOW_USAGE_USER = "other";
/** A Max Cloud project's minutes are kept under this and its id. */
export const PROJECT_USAGE_PREFIX = "project:";

/** Why `userId` cannot be used as a user's id, or undefined when it can. */
export function reservedUserIdProblem(userId: string, name = "userId"): string | undefined {
  const id = userId.trim();
  const reserved =
    id === ANONYMOUS_USAGE_USER || id === PHONE_USAGE_USER || id === DEMO_USAGE_USER || id === OVERFLOW_USAGE_USER
      ? `"${id}"`
      : id.startsWith(PROJECT_USAGE_PREFIX)
        ? `a name that starts with "${PROJECT_USAGE_PREFIX}"`
        : undefined;
  return reserved
    ? `${name} cannot be ${reserved}: usage reports use it for minutes that are no one user's.`
    : undefined;
}
