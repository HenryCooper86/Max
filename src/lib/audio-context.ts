/**
 * The browser is not running this context and may be asked to. Besides `suspended`, Safari has `interrupted`,
 * which a phone call or Siri leaves behind and which the DOM types may not list.
 */
export function isHeldBack(context: AudioContext): boolean {
  return context.state !== "running" && context.state !== "closed";
}

/**
 * Brings a context back after an interruption, as soon as the browser allows it: when its state changes, and when
 * the page is looked at again. Only while `wanted`. Returns what ends it.
 */
export function keepRunning(context: AudioContext, wanted: () => boolean): () => void {
  const resume = () => {
    if (isHeldBack(context) && wanted()) void context.resume().catch(() => undefined);
  };
  context.addEventListener?.("statechange", resume);
  globalThis.document?.addEventListener("visibilitychange", resume);
  return () => {
    context.removeEventListener?.("statechange", resume);
    globalThis.document?.removeEventListener("visibilitychange", resume);
  };
}
