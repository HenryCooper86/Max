"""Checks which WAV files `max-aec --offline` reads, which it refuses, and that they give one output.

ffmpeg and sox add chunks and a longer fmt chunk, a pipe carries no usable lengths, and a rate the
offline path cannot use used to be read as if it were 16 kHz. This builds each kind of file, runs the
binary on it, and compares the outputs.

    python3 rdk/aec/tools/wav_input_test.py --bin ./max-aec
"""

from __future__ import annotations

import argparse
import math
import struct
import subprocess
import tempfile
import wave
from pathlib import Path

SAMPLES = 8000  # half a second at 16 kHz
# {00000001-0000-0010-8000-00aa00389b71}, PCM as the sub-format of a WAVE_FORMAT_EXTENSIBLE header.
PCM_SUBFORMAT = bytes.fromhex("0100000000001000800000aa00389b71")
# What an accepted case gives: the output of the 44-byte header file, or any output of the full length.
SAME = "same"
OWN = "own"


def tone(rate: int) -> bytes:
    """A 400 Hz tone for half a second, as mono 16-bit samples."""
    return b"".join(
        struct.pack("<h", round(6000 * math.sin(2 * math.pi * 400 * n / rate))) for n in range(rate // 2)
    )


def chunk(tag: bytes, payload: bytes) -> bytes:
    """A RIFF chunk with its pad byte: an odd length is followed by one."""
    return tag + struct.pack("<I", len(payload)) + payload + (b"\0" if len(payload) % 2 else b"")


def riff(body: bytes, size: int | None = None) -> bytes:
    return b"RIFF" + struct.pack("<I", len(body) if size is None else size) + body


def fmt(rate: int, extensible: bool = False) -> bytes:
    header = struct.pack("<HHIIHH", 0xFFFE if extensible else 1, 1, rate, rate * 2, 2, 16)
    if extensible:
        # The size of what follows the 18 bytes every fmt chunk has, the valid bits, the channel mask,
        # then the sub-format.
        header += struct.pack("<HHI", 22, 16, 0x4) + PCM_SUBFORMAT
    return chunk(b"fmt ", header)


def mono16(rate: int, before: bytes = b"", after: bytes = b"", extensible: bool = False) -> bytes:
    return riff(b"WAVE" + before + fmt(rate, extensible) + after + chunk(b"data", tone(rate)))


def stereo16() -> bytes:
    left = struct.unpack(f"<{SAMPLES}h", tone(16000))
    data = b"".join(struct.pack("<hh", sample, sample) for sample in left)
    return riff(b"WAVE" + chunk(b"fmt ", struct.pack("<HHIIHH", 1, 2, 16000, 64000, 4, 16)) + chunk(b"data", data))


def output_of(path: Path) -> tuple[int, bytes]:
    with wave.open(str(path)) as wav:
        return wav.getframerate(), wav.readframes(wav.getnframes())


def main() -> None:
    parser = argparse.ArgumentParser(description="Checks the WAV files max-aec --offline reads and refuses.")
    parser.add_argument("--bin", default="./max-aec")
    args = parser.parse_args()
    binary = str(Path(args.bin).resolve())

    with tempfile.TemporaryDirectory() as directory:
        tmp = Path(directory)
        sox_list = chunk(b"LIST", b"INFO" + chunk(b"ISFT", b"sox31"))

        def file(name: str, content: bytes) -> Path:
            path = tmp / name
            path.write_bytes(content)
            return path

        plain = file("plain16.wav", mono16(16000))
        mic16 = file("mic16.wav", mono16(16000))
        mic48 = file("mic48.wav", mono16(48000))
        listed = file("list16.wav", mono16(16000, before=sox_list))
        at44100 = file("rate44100.wav", mono16(44100))
        # No length in the file is right: only the stream knows where it ends.
        streamed = riff(
            b"WAVE" + sox_list + fmt(16000) + b"data" + b"\xff\xff\xff\xff" + tone(16000), size=0xFFFFFFFF
        )

        # name, reference, microphone, what the pipe carries instead of the reference, what is expected
        cases = [
            ("44-byte header", plain, mic16, None, SAME),
            ("LIST chunk before fmt", listed, mic16, None, SAME),
            ("40-byte extensible fmt", file("ext16.wav", mono16(16000, extensible=True)), mic16, None, SAME),
            ("streamed lengths, through a pipe", "/dev/stdin", mic16, streamed, SAME),
            ("file, through a pipe", "/dev/stdin", mic16, listed.read_bytes(), SAME),
            ("data longer than the file", file("longer16.wav", mono16(16000)[:-3000]), mic16, None, OWN),
            ("48 kHz", file("ref48.wav", mono16(48000)), mic48, None, OWN),
            ("44.1 kHz", at44100, at44100, None, "16000 or 48000"),
            ("ref at 16 kHz, mic at 48 kHz", plain, mic48, None, "16000 or 48000"),
            ("empty data", file("empty16.wav", riff(b"WAVE" + fmt(16000) + chunk(b"data", b""))), mic16, None, "cannot read"),
            ("stereo", file("stereo16.wav", stereo16()), mic16, None, "cannot read"),
            ("not a WAV", file("not-a-wav.txt", b"This text names RIFF and WAVE but is not a WAV file."), mic16, None, "cannot read"),
        ]
        failures = 0
        reference: bytes | None = None
        for name, ref, mic, piped, expected in cases:
            out = tmp / "out.wav"
            run = subprocess.run(
                [binary, "--offline", str(ref), str(mic), str(out)], input=piped, capture_output=True, check=False
            )
            stderr = run.stderr.decode(errors="replace").strip()
            problem = ""
            if expected in (SAME, OWN):
                if run.returncode != 0:
                    problem = f"exit {run.returncode}: {stderr[-200:]}"
                else:
                    rate, frames = output_of(out)
                    if (rate, len(frames)) != (16000, SAMPLES * 2):
                        problem = f"the output is {rate} Hz, {len(frames) // 2} samples"
                    elif expected == SAME:
                        if reference is None:
                            reference = frames
                        elif frames != reference:
                            problem = "the output differs from the 44-byte header file's"
            elif run.returncode == 0:
                problem = "accepted; it should be refused"
            elif expected not in stderr:
                problem = f"refused for another reason: {stderr[-200:]}"
            print(f"{'FAIL' if problem else 'ok  '}  {name}" + (f": {problem}" if problem else ""))
            failures += bool(problem)

    if failures:
        raise SystemExit(f"{failures} of {len(cases)} checks failed")
    print("max-aec reads every WAV form it should and refuses the rest")


if __name__ == "__main__":
    main()
