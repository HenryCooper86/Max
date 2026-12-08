import fs from "node:fs";
import { cloudDatabasePath } from "../server/cloud/store";

/**
 * What to tell the operator when there is no Max Cloud database where this
 * script looks, and nothing when there is one.
 *
 * Every operator script asks this before it touches the store: opening the
 * store creates the file, so a script run in the wrong directory would
 * otherwise work on a new, empty database and report on that one.
 */
export function missingCloudDatabase(): string | undefined {
  const source = cloudDatabasePath();
  if (source !== ":memory:" && fs.existsSync(source)) return undefined;
  return `There is no Max Cloud database at ${source}. Run this where the relay keeps its data.`;
}
