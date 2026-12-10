#!/bin/bash
# The iOS WebRTC transport against real relays on this Mac (scripts/webrtc-test/relays.sh): runs
# MaxHelmetTests/WebRTCRelaySocketTests on a simulator, which reaches the Mac's loopback.
#
#   ios/scripts/test-webrtc-relay.sh               # the first available iPhone simulator
#   MAX_SIMULATOR=<udid> ios/scripts/test-webrtc-relay.sh
set -euo pipefail
repo_dir="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=../../scripts/webrtc-test/relays.sh
source "$repo_dir/scripts/webrtc-test/relays.sh"

device_id="${MAX_SIMULATOR:-$(xcrun simctl list devices available -j | ruby -rjson -e '
  devices = JSON.parse(STDIN.read).fetch("devices").values.flatten
  phone = devices.find { |device| device["name"].start_with?("iPhone") }
  abort "No available iPhone simulator" unless phone
  puts phone.fetch("udid")
')}"

start_webrtc_test_relays 127.0.0.1

TEST_RUNNER_MAX_WEBRTC_RELAY="ws://127.0.0.1:$webrtc_test_webrtc/agent" \
TEST_RUNNER_MAX_WEBSOCKET_ONLY_RELAY="ws://127.0.0.1:$webrtc_test_plain/agent" \
TEST_RUNNER_MAX_RELAY_TOKEN="$webrtc_test_token" \
TEST_RUNNER_MAX_METRICS_TOKEN="$webrtc_test_metrics_token" \
  xcodebuild test \
    -workspace "$repo_dir/ios/MaxHelmet.xcworkspace" \
    -scheme MaxHelmet \
    -destination "platform=iOS Simulator,id=$device_id" \
    -only-testing:MaxHelmetTests/WebRTCRelaySocketTests \
    >"$webrtc_test_work/xcodebuild.log" 2>&1 && status=0 || status=$?

grep -E "Test Case .*(passed|failed|skipped)|error:|\*\* TEST" "$webrtc_test_work/xcodebuild.log" || true
if [ "$status" -ne 0 ]; then
  webrtc_test_logs
  echo "failed; logs in $webrtc_test_work" >&2
  exit "$status"
fi
echo "ok; logs in $webrtc_test_work"
