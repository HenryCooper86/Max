#!/bin/bash
# The Android WebRTC transport against real relays on this machine (scripts/webrtc-test/relays.sh): runs
# WebRtcRelaySocketDeviceTest on the emulator adb is connected to, which reaches this machine at 10.0.2.2.
#
#   android/scripts/test-webrtc-relay.sh        # with one emulator running
set -euo pipefail
repo_dir="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=../../scripts/webrtc-test/relays.sh
source "$repo_dir/scripts/webrtc-test/relays.sh"

adb get-state >/dev/null 2>&1 || { echo "no emulator: start one first (adb get-state)" >&2; exit 1; }

start_webrtc_test_relays 10.0.2.2

prefix=-Pandroid.testInstrumentationRunnerArguments
"$repo_dir/android/gradlew" -p "$repo_dir/android" :app:connectedDebugAndroidTest --console=plain \
  "$prefix.class=io.github.henrycooper86.max.agent.WebRtcRelaySocketDeviceTest" \
  "$prefix.webrtcRelay=ws://10.0.2.2:$webrtc_test_webrtc/agent" \
  "$prefix.websocketOnlyRelay=ws://10.0.2.2:$webrtc_test_plain/agent" \
  "$prefix.relayToken=$webrtc_test_token" \
  "$prefix.metricsToken=$webrtc_test_metrics_token" \
  >"$webrtc_test_work/gradle.log" 2>&1 && status=0 || status=$?

grep -E "WebRtcRelaySocketDeviceTest|Tests on|FAILED|BUILD" "$webrtc_test_work/gradle.log" || true
if [ "$status" -ne 0 ]; then
  grep -A12 "FAILED$" "$webrtc_test_work/gradle.log" | head -60 >&2 || true
  webrtc_test_logs
  echo "failed; logs in $webrtc_test_work" >&2
  exit "$status"
fi
echo "ok; logs in $webrtc_test_work"
