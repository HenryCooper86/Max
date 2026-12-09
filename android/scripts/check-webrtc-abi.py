#!/usr/bin/env python3
"""Checks that the app's WebRTC audio device still fits the WebRTC library it is built with.

The device (android/app/src/main/cpp) is compiled apart from WebRTC and meets it only through virtual calls, so it
must declare WebRTC's classes exactly as WebRTC was built, and lay its virtual tables out the same way. This checks,
for the version in android/gradle/libs.versions.toml:

1. that webrtc_audio_device_abi.h was taken from the source commit that version was built from;
2. that its virtual functions are WebRTC's, in the same order, with the same signatures;
3. with --binaries, that each ABI of the published library calls virtual functions the way CMakeLists.txt compiles the
   device for it (relative tables on arm64, ordinary ones elsewhere). Needs the NDK's llvm-objdump.

Run it after changing the version: a failure says what to regenerate. Needs the network (GitHub and Maven Central).
"""

import argparse
import io
import os
import re
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path

ANDROID = Path(__file__).resolve().parent.parent
HEADER = ANDROID / "app/src/main/cpp/webrtc_audio_device_abi.h"
CMAKE = ANDROID / "app/src/main/cpp/CMakeLists.txt"
VERSIONS = ANDROID / "gradle/libs.versions.toml"
ABIS = ["arm64-v8a", "armeabi-v7a", "x86", "x86_64"]


def fetch(url: str) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": "max-webrtc-abi-check"})
    with urllib.request.urlopen(request, timeout=120) as response:
        return response.read()


def version() -> str:
    found = re.search(r'^webrtc = "([^"]+)"', VERSIONS.read_text(), re.M)
    if not found:
        sys.exit("no webrtc version in libs.versions.toml")
    return found.group(1)


def source_commit(release: str) -> str:
    """The webrtc-sdk/webrtc commit a webrtc-sdk/android release was built from, as its changelog records it."""
    changes = fetch(f"https://raw.githubusercontent.com/webrtc-sdk/android/v{release}/CHANGES.md").decode()
    section = changes.split(f"[{release}]", 1)
    if len(section) < 2:
        sys.exit(f"CHANGES.md of v{release} has no [{release}] section")
    found = re.search(r"webrtc-sdk/webrtc/commit/([0-9a-f]{40})", section[1].split("\n[", 1)[0])
    if not found:
        sys.exit(f"CHANGES.md of v{release} names no source commit")
    return found.group(1)


def strip_apple(text: str) -> str:
    """What WebRTC compiles for Android: Apple-only blocks removed."""
    out, skipping = [], 0
    for line in text.split("\n"):
        stripped = line.strip()
        if skipping:
            if stripped.startswith("#if"):
                skipping += 1
            elif stripped.startswith("#endif"):
                skipping -= 1
            continue
        if re.match(r"#if defined\(WEBRTC_IOS\)", stripped):
            skipping = 1
            continue
        out.append(line)
    return "\n".join(out)


def class_body(text: str, name: str) -> str:
    start = re.search(rf"^class {name}\b[^;{{]*{{", text, re.M)
    if not start:
        sys.exit(f"class {name} not found")
    end = text.index("\n};", start.end())
    return text[start.end() : end]


def virtuals(body: str) -> list[str]:
    """Each virtual function's declaration, comments and default bodies dropped, whitespace normalised."""
    body = re.sub(r"//[^\n]*", "", body)
    body = re.sub(r"/\*.*?\*/", "", body, flags=re.S)
    found = []
    for match in re.finditer(r"\bvirtual\b", body):
        rest = body[match.start() :]
        depth, end = 0, None
        for index, char in enumerate(rest):
            if char == "(":
                depth += 1
            elif char == ")":
                depth -= 1
            elif depth == 0 and char in ";{":
                end = index
                break
        declaration = " ".join(rest[:end].split())
        found.append(re.sub(r"\s*=\s*0$", " = 0", declaration))
    return found


def compare_declarations(commit: str) -> list[str]:
    base = f"https://raw.githubusercontent.com/webrtc-sdk/webrtc/{commit}"
    upstream = {
        "AudioDeviceModule": strip_apple(fetch(f"{base}/api/audio/audio_device.h").decode()),
        "AudioTransport": fetch(f"{base}/api/audio/audio_device_defines.h").decode(),
        "RefCountInterface": fetch(f"{base}/api/ref_count.h").decode(),
    }
    ours = HEADER.read_text()
    problems = []
    for name, text in upstream.items():
        theirs, mine = virtuals(class_body(text, name)), virtuals(class_body(ours, name))
        if theirs != mine:
            problems.append(f"{name}'s virtual functions differ from WebRTC's at {commit}:")
            for index in range(max(len(theirs), len(mine))):
                a = theirs[index] if index < len(theirs) else "(none)"
                b = mine[index] if index < len(mine) else "(none)"
                if a != b:
                    problems.append(f"  #{index}: WebRTC: {a}\n        ours:   {b}")
    return problems


def relative_abis() -> set[str]:
    """The ABIs CMakeLists.txt compiles with relative virtual tables."""
    text = CMAKE.read_text()
    return {abi for abi in ABIS if re.search(rf'ANDROID_ABI STREQUAL "{abi}"\)\s*\n[^\n]*relative-c\+\+-abi-vtables', text)}


def compare_binaries(release: str, objdump: str) -> list[str]:
    """How the library's own code makes its first virtual call (AddRef on the audio device) in each ABI."""
    url = f"https://repo1.maven.org/maven2/io/github/webrtc-sdk/android/{release}/android-{release}.aar"
    aar = zipfile.ZipFile(io.BytesIO(fetch(url)))
    expected = relative_abis()
    problems = []
    with tempfile.TemporaryDirectory() as work:
        for abi in ABIS:
            library = Path(work) / f"{abi}.so"
            library.write_bytes(aar.read(f"jni/{abi}/libjingle_peerconnection_so.so"))
            symbols = os.popen(f'"{objdump}" -T "{library}"').read()
            entry = next(
                (line.split()[0] for line in symbols.splitlines()
                 if line.endswith(" Java_org_webrtc_PeerConnectionFactory_nativeCreatePeerConnectionFactory")),
                None,
            )
            if entry is None:
                problems.append(f"{abi}: nativeCreatePeerConnectionFactory not found")
                continue
            start = int(entry, 16) & ~1
            triple = "--triple=thumbv7" if abi == "armeabi-v7a" else ""
            code = os.popen(
                f'"{objdump}" -d {triple} --start-address={start:#x} --stop-address={start + 240:#x} "{library}"'
            ).read()
            relative = bool(re.search(r"ldrsw\s+(x\d+), \[(x\d+)\]\s*\n[^\n]*add\s+\2, \2, \1", code))
            if relative != (abi in expected):
                problems.append(
                    f"{abi}: WebRTC uses {'relative' if relative else 'ordinary'} virtual tables, "
                    f"CMakeLists.txt compiles the device with {'relative' if abi in expected else 'ordinary'} ones"
                )
    return problems


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--binaries", metavar="LLVM_OBJDUMP", help="also check the library's virtual table layout")
    arguments = parser.parse_args()

    release = version()
    commit = source_commit(release)
    problems = []
    if commit not in HEADER.read_text():
        problems.append(
            f"webrtc_audio_device_abi.h is not from {commit}, the source of {release}: take the classes from "
            "api/audio/audio_device.h, api/audio/audio_device_defines.h and api/ref_count.h at that commit"
        )
    problems += compare_declarations(commit)
    if arguments.binaries:
        problems += compare_binaries(release, arguments.binaries)
    if problems:
        print("\n".join(problems))
        sys.exit(1)
    print(f"WebRTC {release} ({commit[:12]}): the audio device's declarations match"
          + (", and so do the virtual tables of every ABI" if arguments.binaries else ""))


if __name__ == "__main__":
    main()
