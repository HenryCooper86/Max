import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type express from "express";

/**
 * Over-the-air updates for the apps and the helmet board: a read-only, public file server for what the maintainer's
 * `npm run publish:updates` uploads. Layout: `<UPDATES_DIR>/<platform>/<file>`.
 *
 * No auth: the Android APK is distributed anyway and the repository is public. Nothing here lists a directory, and
 * nothing outside the platform's own directory is ever served, not even through a symbolic link.
 */
const PLATFORMS = new Set(["android", "ios", "rdk"]);
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Where the published files live. Not under STUDIO_DIR: a deploy and the Studio never touch it. */
export function updatesDir(): string {
  return process.env.UPDATES_DIR?.trim() || path.join(os.homedir(), ".max-relay", "updates");
}

function contentType(file: string): string {
  if (file.endsWith(".json")) return "application/json";
  if (file.endsWith(".apk")) return "application/vnd.android.package-archive";
  if (file.endsWith(".tar.gz") || file.endsWith(".tgz")) return "application/gzip";
  if (file.endsWith(".sig")) return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

/** The one place a name from the request becomes a path: undefined for anything that is not a published file. */
async function resolvePublished(platform: string, file: string): Promise<string | undefined> {
  if (!PLATFORMS.has(platform) || !FILE_NAME.test(file) || file.includes("..")) return undefined;
  try {
    const root = await fsPromises.realpath(path.join(updatesDir(), platform));
    const real = await fsPromises.realpath(path.join(root, file));
    if (path.dirname(real) !== root) return undefined;
    if (!(await fsPromises.stat(real)).isFile()) return undefined;
    return real;
  } catch {
    return undefined;
  }
}

export function registerAppUpdateRoutes(app: express.Express): void {
  app.get("/updates/:platform/:file", async (req, res, next) => {
    const file = String(req.params.file);
    const real = await resolvePublished(String(req.params.platform), file);
    if (!real) {
      res.setHeader("Cache-Control", "no-store");
      res.status(404).json({ error: "not found" });
      return;
    }
    res.setHeader("Content-Type", contentType(file));
    res.setHeader("X-Content-Type-Options", "nosniff");
    // A manifest names the newest build and must be asked for again; every other file's name carries its version.
    res.setHeader(
      "Cache-Control",
      file === "manifest.json" || file === "manifest.json.sig" ? "no-cache" : "public, max-age=31536000, immutable"
    );
    res.sendFile(real, { dotfiles: "allow", cacheControl: false }, (error) => {
      if (error && !res.headersSent) next(error);
    });
  });
  // Anything else under /updates is not a published file either, never the client's pages.
  app.use("/updates", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(404).json({ error: "not found" });
  });
}
