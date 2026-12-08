import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * True when the module at `moduleUrl` (its `import.meta.url`) is the file Node
 * was started with, so a script runs its `main` and a test that imports it does not.
 *
 * The URL is turned into a path, not read as one: in a URL a space is `%20` and a
 * Windows drive has a slash before it, and neither equals what `process.argv` holds.
 * Node names a module by its real path, so a link in the path it was started with is followed too.
 */
export function runAsScript(moduleUrl: string, entry = process.argv[1]): boolean {
  if (!entry) return false;
  const started = path.resolve(entry);
  const own = fileURLToPath(moduleUrl);
  if (started === own) return true;
  try {
    return fs.realpathSync(started) === own;
  } catch {
    return false;
  }
}
