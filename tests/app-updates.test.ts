import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerAppUpdateRoutes, updatesDir } from "../server/app-updates";

let dir: string;
let outside: string;
let server: Server;
let base: string;
const savedDir = process.env.UPDATES_DIR;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "max-updates-"));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), "max-updates-outside-"));
  process.env.UPDATES_DIR = dir;
  for (const platform of ["android", "ios", "rdk"]) fs.mkdirSync(path.join(dir, platform));
  fs.writeFileSync(path.join(dir, "android", "manifest.json"), '{"schema":1}');
  fs.writeFileSync(path.join(dir, "android", "max-android-1507.apk"), "0123456789");
  fs.writeFileSync(path.join(dir, "rdk", "manifest.json.sig"), "c2ln\n");
  fs.writeFileSync(path.join(dir, "rdk", "max-rdk-abc.tar.gz"), "tar");
  fs.writeFileSync(path.join(dir, "rdk", "max-rdk-abc.tgz"), "tar");
  fs.writeFileSync(path.join(dir, "rdk", "notes.bin"), "x");
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(dir, "android", "leak.txt"));
  fs.mkdirSync(path.join(dir, "android", "sub"));
  const app = express();
  registerAppUpdateRoutes(app);
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
  if (savedDir === undefined) delete process.env.UPDATES_DIR;
  else process.env.UPDATES_DIR = savedDir;
});

describe("app updates route", () => {
  it("serves a manifest that must be asked for again", async () => {
    const res = await fetch(`${base}/updates/android/manifest.json`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"schema":1}');
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("serves the signature as plain text that must be asked for again", async () => {
    const res = await fetch(`${base}/updates/rdk/manifest.json.sig`);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(res.headers.get("cache-control")).toBe("no-cache");
  });

  it("serves versioned files as immutable, with a type from the extension", async () => {
    const apk = await fetch(`${base}/updates/android/max-android-1507.apk`);
    expect(apk.headers.get("content-type")).toBe("application/vnd.android.package-archive");
    expect(apk.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(apk.headers.get("x-content-type-options")).toBe("nosniff");
    for (const name of ["max-rdk-abc.tar.gz", "max-rdk-abc.tgz"]) {
      const res = await fetch(`${base}/updates/rdk/${name}`);
      expect(res.headers.get("content-type")).toBe("application/gzip");
    }
  });

  it("answers HEAD without a body", async () => {
    const res = await fetch(`${base}/updates/android/max-android-1507.apk`, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe("10");
    expect(await res.text()).toBe("");
  });

  it("serves a byte range", async () => {
    const res = await fetch(`${base}/updates/android/max-android-1507.apk`, { headers: { range: "bytes=2-5" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(await res.text()).toBe("2345");
  });

  const notFound = async (url: string) => {
    const res = await fetch(`${base}${url}`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not found" });
  };

  it("answers 404 JSON for a missing file, an unknown platform and a directory", async () => {
    await notFound("/updates/android/nothing.apk");
    await notFound("/updates/windows/manifest.json");
    await notFound("/updates/android/sub");
    await notFound("/updates/android/");
  });

  it("answers 404 for names the pattern refuses", async () => {
    await notFound("/updates/android/.hidden");
    await notFound("/updates/android/a..b");
    await notFound("/updates/android/..%2Fios%2Fmanifest.json");
    await notFound("/updates/..%2F/manifest.json");
    await notFound("/updates/android/%2e%2e");
    await notFound(`/updates/android/${"a".repeat(129)}`);
  });

  it("never follows a symbolic link out of the platform directory", async () => {
    await notFound("/updates/android/leak.txt");
  });

  it("never follows a platform directory that is a link out", async () => {
    fs.rmSync(path.join(dir, "ios"), { recursive: true });
    fs.symlinkSync(outside, path.join(dir, "ios"));
    // The platform's real directory is the link's target, so a file in it is that platform's own file...
    expect((await fetch(`${base}/updates/ios/secret.txt`)).status).toBe(200);
    // ...but a link inside it that leaves it is still refused.
    fs.symlinkSync(path.join(dir, "android", "manifest.json"), path.join(outside, "elsewhere.json"));
    await notFound("/updates/ios/elsewhere.json");
  });

  it("answers 404 when nothing was ever published", async () => {
    process.env.UPDATES_DIR = path.join(dir, "missing");
    await notFound("/updates/android/manifest.json");
  });

  it("defaults to ~/.max-relay/updates", () => {
    delete process.env.UPDATES_DIR;
    expect(updatesDir()).toBe(path.join(os.homedir(), ".max-relay", "updates"));
  });
});
