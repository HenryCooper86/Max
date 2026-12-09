#!/bin/bash
# The iOS WebRTC transport against real relays on this Mac: one with WEBRTC=on, whose voice backend is a stand-in
# that answers every turn with a tone (fake-realtime-server.mjs), and one with WebRTC off for the fallback. Runs MaxHelmetTests/WebRTCRelaySocketTests on a simulator, which reaches the Mac's loopback.
#
#   ios/scripts/test-webrtc-relay.sh               # the first available iPhone simulator
#   MAX_SIMULATOR=<udid> ios/scripts/test-webrtc-relay.sh
set -euo pipefail
repo_dir="$(cd "$(dirname "$0")/../.." && pwd)"
work="$(mktemp -d "${TMPDIR:-/tmp}/max-ios-webrtc.XXXXXX")"
webrtc_port="${MAX_WEBRTC_PORT:-18790}"
plain_port="${MAX_WEBSOCKET_PORT:-18791}"
backend_port="${MAX_FAKE_BACKEND_PORT:-18792}"
token="ios-webrtc-test-$(openssl rand -hex 8)"
pids=()

cleanup() {
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
}
trap cleanup EXIT

device_id="${MAX_SIMULATOR:-$(xcrun simctl list devices available -j | ruby -rjson -e '
  devices = JSON.parse(STDIN.read).fetch("devices").values.flatten
  phone = devices.find { |device| device["name"].start_with?("iPhone") }
  abort "No available iPhone simulator" unless phone
  puts phone.fetch("udid")
')}"

node "$repo_dir/ios/scripts/fake-realtime-server.mjs" "$backend_port" >"$work/backend.log" 2>&1 &
pids+=($!)

start_relay() {
  local port="$1" webrtc="$2" log="$work/relay-$1.log"
  mkdir -p "$work/studio-$port"
  (
    cd "$repo_dir"
    exec env \
      PORT="$port" \
      VOICE_PROVIDER=local-realtime \
      LOCAL_REALTIME_URL="ws://127.0.0.1:$backend_port/v1/realtime" \
      STUDIO_DIR="$work/studio-$port" \
      USER_MEMORY_FILE=off \
      TESTING_DATABASE=off \
      TESTING_HISTORY_DIR=off \
      RELAY_AUTH_TOKEN="$token" \
      WEBRTC="$webrtc" \
      WEBRTC_PUBLIC_IP=127.0.0.1 \
      WEBRTC_UDP_PORTS=52000-52020 \
      node --import tsx server/index.ts
  ) >"$log" 2>&1 &
  pids+=($!)
  for _ in $(seq 1 120); do
    curl -fs "http://127.0.0.1:$port/health" >/dev/null 2>&1 && return 0
    sleep 0.5
  done
  echo "the relay on $port did not start; see $log" >&2
  tail -n 30 "$log" >&2
  exit 1
}

start_relay "$webrtc_port" on
start_relay "$plain_port" off

TEST_RUNNER_MAX_WEBRTC_RELAY="ws://127.0.0.1:$webrtc_port/agent" \
TEST_RUNNER_MAX_WEBSOCKET_ONLY_RELAY="ws://127.0.0.1:$plain_port/agent" \
TEST_RUNNER_MAX_RELAY_TOKEN="$token" \
  xcodebuild test \
    -workspace "$repo_dir/ios/MaxHelmet.xcworkspace" \
    -scheme MaxHelmet \
    -destination "platform=iOS Simulator,id=$device_id" \
    -only-testing:MaxHelmetTests/WebRTCRelaySocketTests \
    >"$work/xcodebuild.log" 2>&1 && status=0 || status=$?

grep -E "Test Case .*(passed|failed|skipped)|error:|\*\* TEST" "$work/xcodebuild.log" || true
if [ "$status" -ne 0 ]; then
  for log in "$work"/relay-*.log "$work/backend.log"; do
    echo "--- $(basename "$log")" >&2
    tail -n 40 "$log" >&2
  done
  echo "failed; logs in $work" >&2
  exit "$status"
fi
echo "ok; logs in $work"
