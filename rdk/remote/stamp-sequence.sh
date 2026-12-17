#!/usr/bin/env bash
# Runs ON the board as root, streamed by rdk/deploy.sh. Usage: stamp-sequence.sh STAGE SHA SEQUENCE
#
# Records the staged release's position in history (its commit count) in
# STAGE/.rdk-release-sequence, so rdk/remote/self-update.sh can compare a release
# deployed from a Mac with one installed over the air.
set -euo pipefail

ROOT=${RDK_REMOTE_ROOT:-/opt/max}
[ "$#" -eq 3 ] || { echo "usage: stamp-sequence.sh STAGE SHA SEQUENCE" >&2; exit 64; }
STAGE=$1
SHA=$2
SEQUENCE=$3

sha_pattern='^[0-9a-f]{40}$'
[[ $SHA =~ $sha_pattern ]] || { echo "bad SHA" >&2; exit 64; }
[ "$STAGE" = "$ROOT.stage-$SHA" ] || { echo "stage path does not match the SHA" >&2; exit 64; }
[[ $SEQUENCE =~ ^[0-9]{1,9}$ ]] || { echo "bad sequence" >&2; exit 64; }
[ -d "$STAGE" ] && [ ! -L "$STAGE" ] || { echo "no stage" >&2; exit 64; }

printf '%s\n' "$SEQUENCE" >"$STAGE/.rdk-release-sequence"
