# shellcheck shell=bash
# Relays for the native apps' WebRTC tests (ios/scripts/test-webrtc-relay.sh, android/scripts/test-webrtc-relay.sh),
# on this machine: one with WEBRTC=on, whose voice backend is a stand-in that answers every turn with a tone
# (fake-realtime-server.mjs), and one with WebRTC off for the fallback. No credentials or models are needed.
#
# Source it, then call start_webrtc_test_relays with the address the device reaches this machine at (127.0.0.1 for an
# iOS simulator, 10.0.2.2 for an Android emulator). It sets:
#   webrtc_test_work     a directory with the logs
#   webrtc_test_token    the relays' RELAY_AUTH_TOKEN
#   webrtc_test_metrics_token  their METRICS_TOKEN, for GET /metrics
#   webrtc_test_webrtc   the WebRTC relay's port
#   webrtc_test_plain    the other relay's port
# and stops everything when the script exits. webrtc_test_logs prints the end of each log.

webrtc_test_repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
webrtc_test_work="$(mktemp -d "${TMPDIR:-/tmp}/max-webrtc-test.XXXXXX")"
webrtc_test_webrtc="${MAX_WEBRTC_PORT:-18790}"
webrtc_test_plain="${MAX_WEBSOCKET_PORT:-18791}"
webrtc_test_backend="${MAX_FAKE_BACKEND_PORT:-18792}"
webrtc_test_token="webrtc-test-$(openssl rand -hex 8)"
webrtc_test_metrics_token="webrtc-metrics-$(openssl rand -hex 16)"
webrtc_test_pids=()

webrtc_test_cleanup() {
  for pid in "${webrtc_test_pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
}
trap webrtc_test_cleanup EXIT

webrtc_test_logs() {
  for log in "$webrtc_test_work"/relay-*.log "$webrtc_test_work/backend.log"; do
    echo "--- $(basename "$log")" >&2
    tail -n 40 "$log" >&2
  done
}

webrtc_test_relay() {
  local port="$1" webrtc="$2" address="$3" log="$webrtc_test_work/relay-$1.log"
  mkdir -p "$webrtc_test_work/studio-$port"
  (
    cd "$webrtc_test_repo" || exit 1
    exec env \
      PORT="$port" \
      VOICE_PROVIDER=local-realtime \
      LOCAL_REALTIME_URL="ws://127.0.0.1:$webrtc_test_backend/v1/realtime" \
      STUDIO_DIR="$webrtc_test_work/studio-$port" \
      USER_MEMORY_FILE=off \
      TESTING_DATABASE=off \
      TESTING_HISTORY_DIR=off \
      RELAY_AUTH_TOKEN="$webrtc_test_token" \
      METRICS_TOKEN="$webrtc_test_metrics_token" \
      WEBRTC="$webrtc" \
      WEBRTC_PUBLIC_IP="$address" \
      WEBRTC_UDP_PORTS=52000-52020 \
      node --import tsx server/index.ts
  ) >"$log" 2>&1 &
  webrtc_test_pids+=($!)
  for _ in $(seq 1 120); do
    curl -fs "http://127.0.0.1:$port/health" >/dev/null 2>&1 && return 0
    sleep 0.5
  done
  echo "the relay on $port did not start; see $log" >&2
  tail -n 30 "$log" >&2
  exit 1
}

start_webrtc_test_relays() {
  local address="$1"
  node "$webrtc_test_repo/scripts/webrtc-test/fake-realtime-server.mjs" "$webrtc_test_backend" \
    >"$webrtc_test_work/backend.log" 2>&1 &
  webrtc_test_pids+=($!)
  webrtc_test_relay "$webrtc_test_webrtc" on "$address"
  webrtc_test_relay "$webrtc_test_plain" off "$address"
}
