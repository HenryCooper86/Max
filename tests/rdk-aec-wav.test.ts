import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

const compiler = process.env.CXX ?? "c++";
const repositoryRoot = resolve(import.meta.dirname, "..");
const driverSource = `
#include <cstdio>
#include "wav.h"
int main(int, char** argv) {
  int rate = 0;
  std::vector<int16_t> samples;
  const bool ok = wav_read_mono16(argv[1], rate, samples);
  std::printf("%d %d %zu", ok ? 1 : 0, rate, samples.size());
  if (!samples.empty()) std::printf(" %d %d", samples.front(), samples.back());
  // What the reader set aside, for the test of a header that claims far more than the file holds.
  if (argv[2]) std::printf(" room=%zu", samples.capacity());
  return 0;
}
`;

let directory = "";
let driver = "";

function u16(value: number): Buffer {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16LE(value);
  return buffer;
}

function u32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value);
  return buffer;
}

function chunk(tag: string, body: Buffer, declaredSize = body.length): Buffer {
  return Buffer.concat([Buffer.from(tag, "latin1"), u32(declaredSize), body]);
}

function pcmFormat(rate: number, channels = 1, bits = 16, format = 1): Buffer {
  const blockAlign = (channels * bits) / 8;
  return chunk(
    "fmt ",
    Buffer.concat([u16(format), u16(channels), u32(rate), u32(rate * blockAlign), u16(blockAlign), u16(bits)])
  );
}

function extensibleFormat(rate: number, subFormat: number): Buffer {
  const guidTail = Buffer.from("000000001000800000aa00389b71", "hex");
  return chunk(
    "fmt ",
    Buffer.concat([
      u16(0xfffe),
      u16(1),
      u32(rate),
      u32(rate * 2),
      u16(2),
      u16(16),
      u16(22),
      u16(16),
      u32(4),
      u16(subFormat),
      guidTail
    ])
  );
}

function samples(...values: number[]): Buffer {
  const buffer = Buffer.alloc(values.length * 2);
  values.forEach((value, index) => buffer.writeInt16LE(value, index * 2));
  return buffer;
}

function wav(...chunks: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from("WAVE", "latin1"), ...chunks]);
  return Buffer.concat([Buffer.from("RIFF", "latin1"), u32(body.length), body]);
}

let counter = 0;
function read(bytes: Buffer, ...more: string[]): string {
  const path = join(directory, `case-${counter++}.wav`);
  writeFileSync(path, bytes);
  return execFileSync(driver, [path, ...more], { encoding: "utf8" });
}

/** Feeds the bytes through a pipe (the driver opens /dev/stdin), where nothing can seek or measure the file. */
function readPiped(bytes: Buffer, ...more: string[]): string {
  const path = join(directory, `pipe-${counter++}.wav`);
  writeFileSync(path, bytes);
  // A pipe from cat, not Node's own stdin pipe: on Linux /dev/stdin keeps Node's non-blocking flag, which the
  // reader cannot use, and Node reports EPIPE when the reader stops at the declared length with bytes left over.
  return execFileSync(
    "sh",
    ["-c", `cat "$1" | "$2" /dev/stdin ${more.map((arg) => `"${arg}"`).join(" ")}`, "sh", path, driver],
    {
      encoding: "utf8"
    }
  );
}

describe("max-aec WAV reader", () => {
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), "max-aec-wav-"));
    const source = join(directory, "driver.cpp");
    writeFileSync(source, driverSource);
    driver = join(directory, "driver");
    execFileSync(compiler, [
      "-std=c++14",
      "-Wall",
      "-Wextra",
      `-I${join(repositoryRoot, "rdk/aec/src")}`,
      "-o",
      driver,
      source,
      join(repositoryRoot, "rdk/aec/src/wav.cpp")
    ]);
  });

  afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("reads a plain 44-byte-header file", () => {
    expect(read(wav(pcmFormat(16000), chunk("data", samples(1, -2, 3))))).toBe("1 16000 3 1 3");
  });

  it("skips a LIST chunk (with an odd size and its pad byte) before and after fmt", () => {
    const list = chunk("LIST", Buffer.from("INFOx"), 5);
    const padded = Buffer.concat([list, Buffer.alloc(1)]);
    expect(read(wav(padded, pcmFormat(48000), padded, chunk("data", samples(7, 8))))).toBe("1 48000 2 7 8");
  });

  it("accepts an extensible fmt chunk with a PCM sub-format and refuses a float one", () => {
    expect(read(wav(extensibleFormat(16000, 1), chunk("data", samples(5, 6))))).toBe("1 16000 2 5 6");
    expect(read(wav(extensibleFormat(16000, 3), chunk("data", samples(5, 6)))).startsWith("0 ")).toBe(true);
  });

  it("clamps a streamed 0xFFFFFFFF data length to what the file holds", () => {
    const streamed = wav(pcmFormat(16000), chunk("data", samples(9, 10, 11, 12), 0xffffffff));
    expect(read(streamed)).toBe("1 16000 4 9 12");
    // It never makes room for the two thousand million samples the header claims.
    expect(read(streamed, "room")).toBe("1 16000 4 9 12 room=4");
  });

  it("skips the pad byte after an odd-sized fmt chunk", () => {
    const body = Buffer.concat([pcmFormat(16000).subarray(8), Buffer.from([0xee])]);
    const oddFormat = Buffer.concat([chunk("fmt ", body, 17), Buffer.alloc(1)]);
    expect(read(wav(oddFormat, chunk("data", samples(3, 4))))).toBe("1 16000 2 3 4");
    expect(readPiped(wav(oddFormat, chunk("data", samples(3, 4))))).toBe("1 16000 2 3 4");
  });

  it("reads a WAV from a pipe, skipping chunks it cannot seek past", () => {
    const list = Buffer.concat([chunk("LIST", Buffer.from("INFOx"), 5), Buffer.alloc(1)]);
    expect(readPiped(wav(pcmFormat(16000), chunk("data", samples(1, -2, 3))))).toBe("1 16000 3 1 3");
    expect(readPiped(wav(list, pcmFormat(48000), list, chunk("data", samples(7, 8))))).toBe("1 48000 2 7 8");
  });

  it("reads a streamed pipe with a 0xFFFFFFFF length to its end without reserving the claimed size", () => {
    const many = Array.from({ length: 10_000 }, (_, index) => index - 5000);
    const streamed = wav(pcmFormat(16000), chunk("data", samples(...many), 0xffffffff));
    expect(readPiped(streamed)).toBe("1 16000 10000 -5000 4999");
    const room = Number(/room=(\d+)/.exec(readPiped(streamed, "room"))![1]);
    expect(room).toBeGreaterThanOrEqual(10_000);
    expect(room).toBeLessThan(65_536);
  });

  it("stops a piped data chunk at its declared length and drops a half sample at the end", () => {
    const declared = wav(pcmFormat(16000), chunk("data", samples(1, 2, 3, 4), 4), chunk("LIST", Buffer.from("INFO")));
    expect(readPiped(declared)).toBe("1 16000 2 1 2");
    const half = wav(pcmFormat(16000), chunk("data", Buffer.concat([samples(1, 2), Buffer.from([9])]), 0xffffffff));
    expect(readPiped(half)).toBe("1 16000 2 1 2");
  });

  it("refuses a pipe that ends inside a chunk or before the data", () => {
    expect(readPiped(wav(pcmFormat(16000))).startsWith("0 ")).toBe(true);
    expect(readPiped(wav(chunk("LIST", Buffer.alloc(10), 5000), pcmFormat(16000))).startsWith("0 ")).toBe(true);
  });

  it("ignores trailing chunks after the declared data length", () => {
    const trailing = chunk("LIST", Buffer.from("INFO"));
    expect(read(wav(pcmFormat(16000), chunk("data", samples(1, 2)), trailing))).toBe("1 16000 2 1 2");
  });

  it("refuses empty data, a missing data chunk and a data chunk before fmt", () => {
    expect(read(wav(pcmFormat(16000), chunk("data", Buffer.alloc(0)))).startsWith("0 ")).toBe(true);
    expect(read(wav(pcmFormat(16000))).startsWith("0 ")).toBe(true);
    expect(read(wav(chunk("data", samples(1, 2)), pcmFormat(16000))).startsWith("0 ")).toBe(true);
  });

  it("refuses stereo, 8-bit, non-PCM formats and wrong tags", () => {
    expect(read(wav(pcmFormat(16000, 2), chunk("data", samples(1, 2)))).startsWith("0 ")).toBe(true);
    expect(read(wav(pcmFormat(16000, 1, 8), chunk("data", samples(1, 2)))).startsWith("0 ")).toBe(true);
    expect(read(wav(pcmFormat(16000, 1, 16, 3), chunk("data", samples(1, 2)))).startsWith("0 ")).toBe(true);
    const notWave = wav(pcmFormat(16000), chunk("data", samples(1, 2)));
    notWave.write("AVI ", 8, "latin1");
    expect(read(notWave).startsWith("0 ")).toBe(true);
    expect(read(Buffer.from("RIFF"))).toBe("0 0 0");
  });
});
