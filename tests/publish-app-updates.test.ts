import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  PINNED_SIGNER_SHA256,
  PublishError,
  androidManifest,
  checkBadging,
  checkSigner,
  checkTestFlightUrl,
  decideUpload,
  deleteCommand,
  filesToDelete,
  iosManifest,
  keysMatch,
  manifestBytes,
  parseArgs,
  parseEnvFile,
  parseListing,
  rdkManifest,
  renameCommand,
  signManifest,
  uploadSteps,
  verifyManifest
} from "../scripts/publish-app-updates";

function keyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  return {
    privatePem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicPem: publicKey.export({ type: "spki", format: "pem" }).toString()
  };
}

const rdk = () =>
  rdkManifest({
    sha: "a".repeat(40),
    sequence: 1507,
    file: `max-rdk-${"a".repeat(40)}.tar.gz`,
    sha256: "b".repeat(64),
    size: 12,
    publishedAt: "2026-12-17T03:00:00Z"
  });

describe("signing", () => {
  it("signs and verifies a manifest, as one line of base64 over 64 bytes", () => {
    const keys = keyPair();
    const bytes = manifestBytes(rdk());
    const signature = signManifest(bytes, keys.privatePem);
    expect(signature).not.toContain("\n");
    expect(Buffer.from(signature, "base64")).toHaveLength(64);
    expect(verifyManifest(bytes, signature, keys.publicPem)).toBe(true);
    expect(verifyManifest(bytes, `${signature}\n`, keys.publicPem)).toBe(true);
  });

  it("rejects a tampered manifest, another key and garbage", () => {
    const keys = keyPair();
    const bytes = manifestBytes(rdk());
    const signature = signManifest(bytes, keys.privatePem);
    const tampered = Buffer.from(bytes.toString().replace("1507", "1508"));
    expect(verifyManifest(tampered, signature, keys.publicPem)).toBe(false);
    expect(verifyManifest(bytes, signature, keyPair().publicPem)).toBe(false);
    expect(verifyManifest(bytes, "not a signature", keys.publicPem)).toBe(false);
  });

  it("tells whether a private key belongs to a public key", () => {
    const a = keyPair();
    expect(keysMatch(a.privatePem, a.publicPem)).toBe(true);
    expect(keysMatch(a.privatePem, keyPair().publicPem)).toBe(false);
  });
});

describe("manifests", () => {
  it("has the field shapes the clients read", () => {
    expect(rdk()).toEqual({
      schema: 1,
      platform: "rdk",
      sha: "a".repeat(40),
      sequence: 1507,
      file: `max-rdk-${"a".repeat(40)}.tar.gz`,
      sha256: "b".repeat(64),
      size: 12,
      publishedAt: "2026-12-17T03:00:00Z"
    });
    const android = androidManifest({
      versionName: "0.2.1",
      versionCode: 1507,
      commit: "a56a12a5dee638cab21e7e9c2a9b222b348d5590",
      file: "max-android-1507.apk",
      sha256: "c".repeat(64),
      size: 5,
      signerSha256: PINNED_SIGNER_SHA256,
      publishedAt: "2026-12-17T03:00:00Z",
      notes: { en: "Fixes", zh: "修复" }
    });
    expect(android).toMatchObject({
      schema: 1,
      platform: "android",
      commit: "a56a12a5dee6",
      versionCode: 1507,
      notes: { en: "Fixes", zh: "修复" }
    });
    const ios = iosManifest({
      version: "0.2.1",
      build: 1507,
      commit: "a56a12a5dee638",
      url: "https://testflight.apple.com/join/X",
      publishedAt: "t",
      notes: {}
    });
    expect(ios).toEqual({
      schema: 1,
      platform: "ios",
      version: "0.2.1",
      build: 1507,
      commit: "a56a12a5dee6",
      url: "https://testflight.apple.com/join/X",
      publishedAt: "t"
    });
  });

  it("serializes as UTF-8 JSON with a trailing newline", () => {
    const bytes = manifestBytes({ notes: { zh: "可选" } });
    expect(bytes.toString("utf8").endsWith("}\n")).toBe(true);
    expect(JSON.parse(bytes.toString("utf8"))).toEqual({ notes: { zh: "可选" } });
  });

  it("accepts only a TestFlight address", () => {
    expect(checkTestFlightUrl("https://testflight.apple.com/join/ABC")).toContain("ABC");
    expect(() => checkTestFlightUrl("https://example.com/join/ABC")).toThrow(PublishError);
    expect(() => checkTestFlightUrl(undefined)).toThrow(PublishError);
  });
});

describe("Android checks", () => {
  const signed = (digest: string) =>
    `Verifies\nSigner #1 certificate DN: CN=Max\nSigner #1 certificate SHA-256 digest: ${digest}\n`;
  it("accepts only the pinned signer", () => {
    expect(checkSigner(signed(PINNED_SIGNER_SHA256.toUpperCase()))).toBe(PINNED_SIGNER_SHA256);
    expect(() => checkSigner(signed("0".repeat(64)))).toThrow(/pinned/);
    expect(() => checkSigner("Verifies\n")).toThrow(/no signer/);
  });
  const badging =
    "package: name='io.github.henrycooper86.max' versionCode='1507' versionName='0.2.1' platformBuildVersionName='16'\n";
  it("reads package and versionCode from the badging", () => {
    expect(() => checkBadging(badging, 1507, "0.2.1")).not.toThrow();
    expect(() => checkBadging(badging, 1508)).toThrow(/versionCode/);
    expect(() => checkBadging(badging.replace("henrycooper86", "other"), 1507)).toThrow(/package/);
    expect(() => checkBadging(badging, 1507, "9.9.9")).toThrow(/versionName/);
  });
});

describe("retention", () => {
  const entry = (name: string, mtimeMs: number) => ({ name, mtimeMs });
  it("keeps the newest three content files and never the manifest files", () => {
    const entries = [
      entry("max-android-1.apk", 1),
      entry("max-android-2.apk", 2),
      entry("max-android-3.apk", 3),
      entry("max-android-4.apk", 4),
      entry("max-android-5.apk", 5),
      entry("manifest.json", 0),
      entry("manifest.json.sig", 0),
      entry(".upload-x", 0)
    ];
    expect(filesToDelete(entries).sort()).toEqual(["max-android-1.apk", "max-android-2.apk"]);
    expect(filesToDelete(entries.slice(0, 3))).toEqual([]);
  });
  it("never deletes what was just published", () => {
    const entries = [1, 2, 3, 4].map((n) => entry(`f${n}.apk`, n));
    expect(filesToDelete(entries, 3, ["f1.apk"])).toEqual([]);
  });
  it("parses a find listing", () => {
    expect(parseListing("1700000000.5 a.apk\nbad\n1700000001.0 manifest.json\n")).toEqual([
      { name: "a.apk", mtimeMs: 1700000000500 },
      { name: "manifest.json", mtimeMs: 1700000001000 }
    ]);
  });
  it("refuses an unsafe name in a delete or rename", () => {
    expect(() => deleteCommand("rdk", ["a; rm -rf /"])).toThrow(PublishError);
    expect(() => renameCommand("rdk", ["../x"], true)).toThrow(PublishError);
  });
});

describe("upload order", () => {
  it("copies every file under a temporary name, then renames with the manifest last", () => {
    const steps = uploadSteps("rdk", ["max-rdk-1.tar.gz"], true);
    expect(steps).toEqual([
      "prepare rdk",
      "copy .upload-max-rdk-1.tar.gz",
      "copy .upload-manifest.json.sig",
      "copy .upload-manifest.json",
      "rename max-rdk-1.tar.gz manifest.json.sig manifest.json"
    ]);
    const command = renameCommand("rdk", ["max-rdk-1.tar.gz"], true);
    const order = ["max-rdk-1.tar.gz", "manifest.json.sig", "manifest.json"].map((n) =>
      command.indexOf(`mv -f -- '.upload-${n}'`)
    );
    expect(order.every((at) => at >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(command.endsWith("'.upload-manifest.json' 'manifest.json'")).toBe(true);
    expect(command).toContain("mv -f -- '.upload-max-rdk-1.tar.gz' 'max-rdk-1.tar.gz'");
  });

  it("moves only the manifest and signature when the content file was already on the server", () => {
    const command = renameCommand("rdk", [], true);
    expect(command).not.toContain("max-rdk");
    expect(command).toContain("mv -f -- '.upload-manifest.json.sig' 'manifest.json.sig'");
    expect(command.endsWith("'.upload-manifest.json' 'manifest.json'")).toBe(true);
  });
});

describe("arguments and settings", () => {
  it("parses the options", () => {
    expect(parseArgs(["--android", "--rdk", "--notes-en", "Hi", "--notes-zh", "你好", "--dry-run"])).toEqual({
      platforms: ["android", "rdk"],
      notesEn: "Hi",
      notesZh: "你好",
      dryRun: true
    });
    expect(() => parseArgs([])).toThrow(/at least one/);
    expect(() => parseArgs(["--android", "--bogus"])).toThrow(/Unknown/);
    expect(() => parseArgs(["--android", "--notes-en"])).toThrow(/needs a text/);
  });
  it("reads deploy.local.env lines", () => {
    expect(
      parseEnvFile('# c\nLIGHTSAIL_HOST=ubuntu@h\nexport LIGHTSAIL_KEY="/k y.pem"\nX=1 # note\nbad line\n')
    ).toEqual({
      LIGHTSAIL_HOST: "ubuntu@h",
      LIGHTSAIL_KEY: "/k y.pem",
      X: "1"
    });
  });
});

describe("republishing a name", () => {
  it("uploads a new name, skips identical bytes and refuses different bytes", () => {
    expect(decideUpload("a.apk", undefined, "a".repeat(64))).toBe("upload");
    expect(decideUpload("a.apk", "", "a".repeat(64))).toBe("upload");
    expect(decideUpload("a.apk", `${"A".repeat(64)}\n`, "a".repeat(64))).toBe("skip");
    expect(() => decideUpload("a.apk", "b".repeat(64), "a".repeat(64))).toThrow(
      /already published with different bytes/
    );
  });
});
