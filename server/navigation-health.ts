// What Amap last said about the relay's key, for /ready and for what a rider hears when a route fails.
//
// The relay uses one Amap key for every session, so this belongs to the process, not to a session: a key Amap
// refuses fails every rider's route until it is fixed in the Amap console, and the next answer Amap accepts
// clears it, without a restart. Other failures (a timeout, a place with no route) say nothing about the key and
// leave this as it is.

/** Amap info codes that refuse the key itself: wrong or recycled key, wrong key type, an IP address or domain
 *  not on its allow-list, a bad signature, or a service the key may not use. Retrying cannot fix them. */
const KEY_REJECTED = new Set(["10001", "10002", "10005", "10006", "10007", "10008", "10009", "10012", "10013"]);
/** Amap info codes for a used-up daily quota: routes work again the next day, or with a larger quota. */
const QUOTA_EXHAUSTED = new Set(["10003", "10044"]);

export type NavigationServiceProblem = {
  kind: "key-rejected" | "quota-exhausted";
  /** Amap's info code, such as "10005". */
  code: string;
};

let problem: NavigationServiceProblem | undefined;

/** Amap's own explanations of the codes above, for the operator's log. */
const EXPLANATIONS: Record<string, string> = {
  "10001": "the key is not valid",
  "10002": "the key may not use this service (it must be a Web 服务 key)",
  "10003": "the key's daily quota is used up",
  "10005": "this server's IP address is not on the key's IP allow-list (IP白名单)",
  "10006": "this server's domain is not on the key's allow-list",
  "10007": "the request signature is wrong",
  "10008": "the key's security code does not match",
  "10009": "the key is for another platform (it must be a Web 服务 key)",
  "10012": "the key's account may not use this service",
  "10013": "the key was deleted or recycled",
  "10044": "the account's daily quota is used up"
};

/** Records a failed Amap call by its reason (as server/routing.ts reports it, e.g. "api.10005"). Returns the
 *  problem when this call is what found it, so the caller logs it once rather than on every route. */
export function noteAmapFailure(reason: string): NavigationServiceProblem | undefined {
  const code = /^api\.(\d{5})$/.exec(reason)?.[1];
  if (!code) return undefined;
  const kind: NavigationServiceProblem["kind"] | undefined = KEY_REJECTED.has(code)
    ? "key-rejected"
    : QUOTA_EXHAUSTED.has(code)
      ? "quota-exhausted"
      : undefined;
  if (!kind) return undefined;
  const found = problem?.kind === kind && problem.code === code ? undefined : { kind, code };
  problem = { kind, code };
  return found;
}

/** Records an Amap call that succeeded. Returns true when it ends a problem recorded before. */
export function noteAmapSuccess(): boolean {
  const ended = problem !== undefined;
  problem = undefined;
  return ended;
}

/** The problem Amap reported last, while no call has succeeded since. */
export function navigationServiceProblem(): NavigationServiceProblem | undefined {
  return problem;
}

/** One line for the operator's log. */
export function describeNavigationServiceProblem(found: NavigationServiceProblem): string {
  const why = EXPLANATIONS[found.code] ?? `Amap info code ${found.code}`;
  return found.kind === "key-rejected"
    ? `Amap refuses AMAP_API_KEY (${found.code}: ${why}). Every route fails until it is fixed in the Amap console.`
    : `Amap stopped answering routes (${found.code}: ${why}). Routes work again when the quota resets.`;
}

/** For tests: forget what Amap said. */
export function resetNavigationServiceProblem(): void {
  problem = undefined;
}
