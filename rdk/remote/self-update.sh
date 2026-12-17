#!/usr/bin/env bash
# Runs ON the board as root, from max-update.service (started by max-update.timer).
# Usage: self-update.sh            (no arguments)
#
# Over-the-air update of the helmet board. Looks on the relay for a newer release,
# checks its Ed25519 signature against the public key of the release that is
# running now, downloads and builds it next to the live one with the same
# stage.sh (from the running release) and the NEW release's own build.sh and
# activate.sh, exactly as rdk/deploy.sh runs them, and activates it only
# while nobody is using Max. activate.sh proves the new release and rolls back if
# it does not prove itself. Everything goes to the journal:
#   journalctl -u max-update
#
# Settings (/etc/max/agent.env, never printed):
#   MAX_AUTO_UPDATE=0         switch updates off (also false/no/off); the lasting off switch
#   MAX_UPDATES_URL           where manifests live; default: the relay's own host
#                             (MAX_RELAY_URL with wss->https, ws->http, no path)
#   MAX_RELAY_INSECURE_TLS=1  skip certificate checks, exactly as the agent does
#   MAX_ACTIVITY_FILE, MAX_MOTION_FILE  the markers the agent and vision sidecar touch;
#                             they must be under /var/lib/max, anything else is ignored
#   MAX_UPDATE_IDLE_AFTER_S   quiet time required before activating (default 600)
#   MAX_UPDATE_IDLE_WAIT_S    how long to wait for Max to go idle (default 21600)
#
# Test seams, read from the PROCESS environment only (the unit never sets them,
# and agent.env cannot redirect them): RDK_REMOTE_ROOT, RDK_REMOTE_ETC,
# RDK_UPDATE_PUBKEY, RDK_STATE_DIR, RDK_UPDATE_POLL_S, RDK_UPDATE_IDLE_AFTER_S,
# RDK_UPDATE_UNIT_LIMIT_S, RDK_UPDATE_MIN_FREE_KB, RDK_ACTIVATE_DIRECT.
#
# Exit 0: nothing to do, or updated, or gave up waiting for an idle moment.
# Exit 1: a step failed (the live release was not touched, or activate.sh rolled back).
# Exit 2: activate.sh could not roll back: a human is needed.
set -euo pipefail

ROOT=${RDK_REMOTE_ROOT:-/opt/max}
ETC=${RDK_REMOTE_ETC:-/etc}
ENV_FILE=$ETC/max/agent.env
UNIT_DIR=$ETC/systemd/system
STATE_DIR=${RDK_STATE_DIR:-/var/lib/max}
PUBKEY=${RDK_UPDATE_PUBKEY:-$ROOT/rdk/update-signing.pub.pem}
FAILED_FILE=$STATE_DIR/update-failed
DEVICE_ID_FILE=/var/lib/max/device-id
VISION_SETTLE_S=45
IDLE_AFTER_S=${RDK_UPDATE_IDLE_AFTER_S:-}
POLL_S=${RDK_UPDATE_POLL_S:-60}
LOCK_DIR=$ROOT.update.lock
ACTIVATE_LOCK=$ROOT.activate.lock
WORK=
insecure=0
START_S=$(date +%s)
# systemd's TimeoutStartSec for max-update.service (7h); keep in sync with the unit.
UNIT_LIMIT_S=${RDK_UPDATE_UNIT_LIMIT_S:-25200}
# Never start an activation with less than this left before that limit.
ACTIVATE_MARGIN_S=1200
MIN_FREE_KB=${RDK_UPDATE_MIN_FREE_KB:-1048576}

log() { printf '[max-update] %s\n' "$*"; }
fail() {
  printf '[max-update] ERROR: %s\n' "$*" >&2
  exit 1
}

# Value of KEY in agent.env: the last KEY=value line. Whitespace around the value
# is trimmed; a quoted value ends at its closing quote; an unquoted one loses a
# trailing " # comment". The file is parsed, never sourced, and no value is ever
# logged.
env_get() {
  [ -f "$ENV_FILE" ] || return 0
  local line
  line=$(grep -E "^(export[[:space:]]+)?$1=" "$ENV_FILE" | tail -n 1 || true)
  line=${line#export}
  line=${line#"${line%%[![:space:]]*}"}
  line=${line#"$1="}
  line=${line%$'\r'}
  line=${line#"${line%%[![:space:]]*}"}
  case $line in
    \"*)
      line=${line#\"}
      line=${line%%\"*}
      ;;
    \'*)
      line=${line#\'}
      line=${line%%\'*}
      ;;
    *)
      if [[ $line =~ ^(.*[^[:space:]])?[[:space:]]+#.*$ ]]; then line=${BASH_REMATCH[1]}; fi
      ;;
  esac
  line=${line#"${line%%[![:space:]]*}"}
  line=${line%"${line##*[![:space:]]}"}
  printf '%s' "$line"
}

# Small helpers in node, which the board has (the agent runs on it) and which
# behaves the same on a Mac, where the tests run.
# shellcheck disable=SC2016
read -r -d '' NODE_TOOL <<'JS' || true
const fs = require("node:fs");
const crypto = require("node:crypto");
const [cmd, ...args] = process.argv.slice(1);
const die = (m) => { process.stderr.write(m + "\n"); process.exit(1); };
if (cmd === "origin") {
  let u;
  try { u = new URL(args[0]); } catch { die("not a URL"); }
  const map = { "wss:": "https:", "ws:": "http:", "https:": "https:", "http:": "http:" };
  if (!map[u.protocol]) die("unsupported scheme");
  process.stdout.write(map[u.protocol] + "//" + u.host);
} else if (cmd === "base") {
  let u;
  try { u = new URL(args[0]); } catch { die("not a URL"); }
  if (u.protocol !== "https:" && u.protocol !== "http:") die("unsupported scheme");
  process.stdout.write(u.protocol + "//" + u.host + u.pathname.replace(/\/+$/, ""));
} else if (cmd === "sha256") {
  process.stdout.write(crypto.createHash("sha256").update(fs.readFileSync(args[0])).digest("hex"));
} else if (cmd === "size") {
  process.stdout.write(String(fs.statSync(args[0]).size));
} else if (cmd === "mtime") {
  process.stdout.write(String(Math.floor(fs.statSync(args[0]).mtimeMs / 1000)));
} else if (cmd === "verify") {
  const [manifestPath, sigPath, keyPath] = args;
  const bytes = fs.readFileSync(manifestPath);
  const sigText = fs.readFileSync(sigPath, "utf8").trim();
  if (!/^[A-Za-z0-9+/]{86}==$/.test(sigText)) die("signature is not a base64 Ed25519 signature");
  const sig = Buffer.from(sigText, "base64");
  const key = crypto.createPublicKey(fs.readFileSync(keyPath));
  if (key.asymmetricKeyType !== "ed25519") die("public key is not Ed25519");
  if (!crypto.verify(null, bytes, key, sig)) die("signature does not match the manifest");
  let m;
  try { m = JSON.parse(bytes.toString("utf8")); } catch { die("manifest is not JSON"); }
  if (m === null || typeof m !== "object" || Array.isArray(m)) die("manifest is not an object");
  if (m.schema !== 1) die("unsupported manifest schema");
  if (m.platform !== "rdk") die("manifest is not for the rdk platform");
  if (typeof m.sha !== "string" || !/^[0-9a-f]{40}$/.test(m.sha)) die("manifest sha is not 40 hex");
  if (m.file !== "max-rdk-" + m.sha + ".tar.gz") die("manifest file name does not match its sha");
  if (!Number.isSafeInteger(m.sequence) || m.sequence < 1) die("manifest sequence is not a positive integer");
  if (typeof m.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(m.sha256)) die("manifest sha256 is not 64 hex");
  if (!Number.isSafeInteger(m.size) || m.size < 1 || m.size > 1024 * 1024 * 1024) die("manifest size is out of range");
  process.stdout.write([m.sha, m.sequence, m.file, m.sha256, m.size].join("\n") + "\n");
} else {
  die("unknown command");
}
JS

nodetool() { node -e "$NODE_TOOL" -- "$@"; }

cleanup() {
  [ -z "$WORK" ] || rm -rf -- "${WORK:?}"
  rm -f -- "${LOCK_DIR:?}/pid" "${LOCK_DIR:?}/boot" 2>/dev/null || true
  rmdir "$LOCK_DIR" 2>/dev/null || true
}

holder_alive() {
  local dir=$1 pid boot
  pid=$(cat "$dir/pid" 2>/dev/null) || return 1
  [[ $pid =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  boot=$(cat "$dir/boot" 2>/dev/null || true)
  [ "$boot" = "$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || true)" ]
}

take_lock() {
  if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    [ -e "$LOCK_DIR/pid" ] || sleep 1
    if holder_alive "$LOCK_DIR"; then
      log "another update run is in progress; nothing to do"
      exit 0
    fi
    rm -f -- "${LOCK_DIR:?}/pid" "${LOCK_DIR:?}/boot"
    rmdir "$LOCK_DIR" 2>/dev/null || fail "cannot reclaim the stale lock $LOCK_DIR"
    mkdir "$LOCK_DIR" 2>/dev/null || fail "cannot take the lock $LOCK_DIR"
  fi
  printf '%s\n' "$$" >"$LOCK_DIR/pid"
  cat /proc/sys/kernel/random/boot_id >"$LOCK_DIR/boot" 2>/dev/null || : >"$LOCK_DIR/boot"
  trap cleanup EXIT
}

activation_running() {
  [ -d "$ACTIVATE_LOCK" ] && holder_alive "$ACTIVATE_LOCK"
}

# Seconds since the freshest marker was touched: conversation (activity) and
# movement (motion: the agent's phone fixes and the vision sidecar's camera
# check both touch it). A missing marker counts as 999999999.
marker_age() {
  local file=$1 mtime now
  if [ ! -e "$file" ]; then
    printf '999999999'
    return 0
  fi
  mtime=$(nodetool mtime "$file" 2>/dev/null) || {
    printf '999999999'
    return 0
  }
  now=$(date +%s)
  if [ "$mtime" -gt "$now" ]; then printf '0'; else printf '%s' $((now - mtime)); fi
}

# The agent can only write under /var/lib/max (ProtectSystem=strict), so a marker
# configured anywhere else could never be touched: ignore it, use the default.
marker_path() {
  local file
  file=$(env_get "$1")
  case $file in
    "$STATE_DIR"/*)
      case $file in *..*) file= ;; esac
      ;;
    *) file= ;;
  esac
  printf '%s' "${file:-$STATE_DIR/$2}"
}

idle_seconds() {
  local file age best=999999999
  file=$(marker_path MAX_ACTIVITY_FILE activity)
  age=$(marker_age "$file")
  [ "$age" -ge "$best" ] || best=$age
  file=$(marker_path MAX_MOTION_FILE motion)
  age=$(marker_age "$file")
  [ "$age" -ge "$best" ] || best=$age
  printf '%s' "$best"
}

# fetch URL OUTPUT MAX_BYTES MAX_SECONDS
# curl's --max-filesize is not reliable for streams without a Content-Length
# (curl 7.81 on Ubuntu 22.04), so the limit is enforced here too: head stops the
# stream one byte past it, and anything over is refused.
fetch() {
  local args=(--fail --silent --show-error --location --max-redirs 3 --proto '=http,https'
    --connect-timeout 15 --max-time "$4" --max-filesize "$3" --output -)
  local got
  if [ "$insecure" = 1 ]; then args+=(--insecure); fi
  if ! curl "${args[@]}" "$1" | head -c $(($3 + 1)) >"$2"; then
    rm -f -- "$2"
    return 1
  fi
  got=$(wc -c <"$2")
  if [ "$got" -gt "$3" ]; then
    rm -f -- "$2"
    echo "[max-update] ERROR: the download is larger than the allowed $3 bytes" >&2
    return 1
  fi
}

# Free kilobytes on the filesystem holding $1.
free_kb() {
  df -Pk "$1" | awk 'NR == 2 { print $4 }'
}

# Removes every $ROOT.stage-<40 hex> but the target: a stage is a whole tree with
# its own node_modules, and failed attempts used to leave one per release. Same
# rules as prune_old_releases in activate.sh: exact canonical name, a real
# directory, never a symlink.
prune_stages() {
  local keep=$1 d
  for d in "$ROOT".stage-*; do
    [ -d "$d" ] && [ ! -L "$d" ] || continue
    [[ ${d#"$ROOT".stage-} =~ ^[0-9a-f]{40}$ ]] || continue
    [ "$d" != "$keep" ] || continue
    log "removing a stage left by an earlier attempt: $d"
    rm -rf -- "${d:?}"
  done
}

record_failed() {
  install -d -m 0700 "$STATE_DIR"
  printf '%s\n' "$1" >>"$FAILED_FILE"
}

# A release whose build fails, or whose activation is refused before anything
# moved (exit 64), three runs in a row is recorded as failed, so a permanent
# failure stops being retried every few hours.
count_build_failure() {
  local file=$STATE_DIR/build-failures-$1 n=0
  [ ! -f "$file" ] || n=$(cat "$file" 2>/dev/null || echo 0)
  [[ $n =~ ^[0-9]{1,3}$ ]] || n=0
  n=$((n + 1))
  install -d -m 0700 "$STATE_DIR"
  printf '%s\n' "$n" >"$file"
  if [ "$n" -ge 3 ]; then
    record_failed "$1"
    printf '[max-update] ERROR: %s failed to build or start %s times in a row; it will not be retried\n' "$1" "$n" >&2
  fi
}

main() {
  case $(env_get MAX_AUTO_UPDATE | tr '[:upper:]' '[:lower:]') in
    0 | false | no | off)
      log "automatic updates are switched off (MAX_AUTO_UPDATE in $ENV_FILE)"
      exit 0
      ;;
  esac
  [ -d "$ROOT" ] || fail "$ROOT does not exist"
  if [ ! -f "$PUBKEY" ]; then
    log "the active release has no update key ($PUBKEY); deploy once with rdk/deploy.sh from a current checkout"
    exit 0
  fi

  local base relay
  base=$(env_get MAX_UPDATES_URL)
  if [ -n "$base" ]; then
    base=$(nodetool base "$base") || fail "MAX_UPDATES_URL is not a usable http(s) URL"
  else
    relay=$(env_get MAX_RELAY_URL)
    [ -n "$relay" ] || fail "neither MAX_UPDATES_URL nor MAX_RELAY_URL is set in $ENV_FILE"
    base=$(nodetool origin "$relay") || fail "MAX_RELAY_URL is not a usable URL"
  fi
  if [ "$(env_get MAX_RELAY_INSECURE_TLS)" = 1 ]; then insecure=1; fi

  take_lock
  if activation_running; then
    log "an activation is running; nothing to do"
    exit 0
  fi
  log "checking $base/updates/rdk/manifest.json"

  WORK=$(umask 077 && mktemp -d "${TMPDIR:-/var/tmp}/max-update.XXXXXX")
  fetch "$base/updates/rdk/manifest.json" "$WORK/manifest.json" 65536 60 || {
    log "no manifest available (offline or none published); will retry later"
    exit 0
  }
  fetch "$base/updates/rdk/manifest.json.sig" "$WORK/manifest.json.sig" 1024 60 || {
    log "no manifest signature available; will retry later"
    exit 0
  }

  local fields sha sequence file archive_sha256 size
  fields=$(nodetool verify "$WORK/manifest.json" "$WORK/manifest.json.sig" "$PUBKEY") || fail "refusing the manifest (see above)"
  {
    read -r sha
    read -r sequence
    read -r file
    read -r archive_sha256
    read -r size
  } <<<"$fields"

  local active_sha="" active_seq=0
  if [ -f "$ROOT/.rdk-release-sha" ]; then active_sha=$(cat "$ROOT/.rdk-release-sha"); fi
  if [ -f "$ROOT/.rdk-release-sequence" ]; then
    active_seq=$(cat "$ROOT/.rdk-release-sequence")
    [[ $active_seq =~ ^[0-9]{1,12}$ ]] || active_seq=0
  fi
  if [ "$sha" = "$active_sha" ]; then
    log "already on $sha"
    exit 0
  fi
  if [ "$sequence" -le "$active_seq" ]; then
    log "the published release (sequence $sequence) is not newer than this board's ($active_seq)"
    exit 0
  fi
  if [ -f "$FAILED_FILE" ] && grep -Fxq "$sha" "$FAILED_FILE"; then
    log "$sha failed to activate here before; not trying it again"
    exit 0
  fi
  log "update available: $sha (sequence $sequence; this board: ${active_sha:-unknown}, sequence $active_seq)"

  local wait_s idle
  wait_s=$(env_get MAX_UPDATE_IDLE_WAIT_S)
  wait_s=${wait_s:-${MAX_UPDATE_IDLE_WAIT_S:-21600}}
  [[ $wait_s =~ ^[0-9]{1,9}$ ]] || wait_s=21600
  if [ -z "$IDLE_AFTER_S" ]; then IDLE_AFTER_S=$(env_get MAX_UPDATE_IDLE_AFTER_S); fi
  [[ $IDLE_AFTER_S =~ ^[0-9]{1,6}$ ]] || IDLE_AFTER_S=600

  local stage=$ROOT.stage-$sha
  prune_stages "$stage"
  if [ -f "$stage/.rdk-release-sha" ] && [ -f "$stage/.rdk-release-sequence" ] &&
    [ "$(cat "$stage/.rdk-release-sha")" = "$sha" ]; then
    log "reusing the release built earlier at $stage"
  else
    # A build is heavy: do not start one under a rider either.
    idle=$(idle_seconds)
    if [ "$idle" -lt "$IDLE_AFTER_S" ]; then
      log "Max is in use (idle ${idle}s of ${IDLE_AFTER_S}s); not downloading or building now, will try next run"
      exit 0
    fi
    local need_tmp=$((size + 64 * 1024 * 1024))
    local free_tmp free_root
    free_tmp=$(free_kb "$WORK")
    free_root=$(free_kb "$(dirname "$ROOT")")
    if [ "${free_tmp:-0}" -lt $((need_tmp / 1024)) ] || [ "${free_root:-0}" -lt "$MIN_FREE_KB" ]; then
      fail "not enough free disk space to download and build $sha (temp ${free_tmp:-?} KB, release area ${free_root:-?} KB)"
    fi
    fetch "$base/updates/rdk/$file" "$WORK/$file" "$size" 1800 || fail "could not download $file"
    [ "$(nodetool size "$WORK/$file")" = "$size" ] || fail "downloaded size differs from the manifest"
    [ "$(nodetool sha256 "$WORK/$file")" = "$archive_sha256" ] || fail "downloaded archive does not match the manifest's sha256; refusing it"
    log "archive verified"
    bash "$ROOT/rdk/remote/stage.sh" "$stage" "$sha"
    # --no-same-owner: nothing in the archive picks a file's owner; build.sh sets root.
    if ! tar -xzf "$WORK/$file" --no-same-owner -C "$stage"; then
      rm -rf -- "${stage:?}"
      fail "could not unpack the archive"
    fi
    # The new release's own build.sh, as rdk/deploy.sh does (it is signed content).
    if ! bash "$stage/rdk/remote/build.sh" "$stage" "$sha"; then
      rm -rf -- "${stage:?}"
      count_build_failure "$sha"
      fail "building $sha failed; the running release was not touched"
    fi
    printf '%s\n' "$sequence" >"$stage/.rdk-release-sequence"
    log "built $sha at $stage"
  fi

  # Wait for a quiet moment: nobody has used Max for IDLE_AFTER_S seconds.
  # Wall-clock deadlines: the idle wait ends after wait_s, and an activation never
  # starts with less than ACTIVATE_MARGIN_S left before the unit's timeout.
  local wait_started now
  wait_started=$(date +%s)
  while :; do
    now=$(date +%s)
    if [ $((now - START_S + ACTIVATE_MARGIN_S)) -gt "$UNIT_LIMIT_S" ]; then
      log "too close to this run's time limit to activate safely; leaving $sha built for the next run"
      exit 0
    fi
    idle=$(idle_seconds)
    if [ "$idle" -ge "$IDLE_AFTER_S" ]; then break; fi
    if [ $((now - wait_started)) -ge "$wait_s" ]; then
      log "Max stayed in use for $wait_s s; leaving $sha built for the next run"
      exit 0
    fi
    sleep "$POLL_S"
  done
  log "Max is idle (${idle}s since last use); activating $sha"

  # The world may have changed while we waited.
  if activation_running; then
    log "an activation started meanwhile; leaving it alone"
    exit 0
  fi
  local now_active=""
  if [ -f "$ROOT/.rdk-release-sha" ]; then now_active=$(cat "$ROOT/.rdk-release-sha"); fi
  if [ "$now_active" != "$active_sha" ]; then
    log "the active release changed while waiting ($now_active); stopping"
    exit 0
  fi

  local stamp previous failed harden=0 rc=0
  stamp=$(date -u +%Y%m%d%H%M%S)
  previous=$ROOT.previous-$sha-$stamp
  failed=$ROOT.failed-$sha-$stamp
  if [ -f "$UNIT_DIR/max-agent.service.d/hardening.conf" ]; then harden=1; fi
  # The new release's own activate.sh, as rdk/deploy.sh runs it. It runs in its own
  # transient unit so that stopping or timing out max-update.service cannot
  # SIGTERM an activation halfway through a swap. Same exit status either way.
  local activate=("$stage/rdk/remote/activate.sh" "$stage" "$previous" "$failed" "$DEVICE_ID_FILE" "$sha" "$harden" "$VISION_SETTLE_S")
  # No TimeoutStartSec on the transient unit: for a Type=simple unit it would not
  # bound anything, and an activation must never be killed mid-swap. activate.sh
  # bounds itself (20 s for a new invocation, 60 s for the relay session, the
  # vision settle time, and the rollback's own proofs).
  local activate_status=$ROOT.activate-$sha.status
  rm -f -- "$activate_status" "$ROOT.activate-$sha.log"
  if [ "${RDK_ACTIVATE_DIRECT:-}" = 1 ]; then
    bash "${activate[@]}" || rc=$?
  else
    systemd-run --wait --collect --quiet "--unit=max-activate-${sha:0:12}" bash "${activate[@]}" || rc=$?
  fi
  # systemd-run's own failures (no bus, unit busy, a killed unit) also exit 1 or 2.
  # Believe "rolled back" / "rollback failed" only if activate.sh itself wrote it.
  local reported=""
  if [ -f "$activate_status" ]; then reported=$(cat "$activate_status" 2>/dev/null || true); fi
  if [ "$rc" = 1 ] && [ "$reported" != "rolled-back $sha" ]; then rc=70; fi
  if [ "$rc" = 2 ] && [ "$reported" != "rollback-failed $sha" ]; then rc=70; fi

  local activate_log=$ROOT.activate-$sha.log
  if [ -f "$activate_log" ]; then
    log "--- activation log (last lines) ---"
    tail -n 40 "$activate_log" || true
    log "--- end ---"
  fi
  case $rc in
    0)
      rm -f -- "${STATE_DIR:?}/build-failures-$sha"
      log "updated to $sha"
      ;;
    3)
      rm -f -- "${STATE_DIR:?}/build-failures-$sha"
      log "updated to $sha; the agent could not reach the relay yet (the release itself is healthy and stays)" ;;
    1)
      record_failed "$sha"
      printf '[max-update] ERROR: activating %s failed and the previous release is running again; it will not be retried\n' "$sha" >&2
      exit 1
      ;;
    2)
      record_failed "$sha"
      printf '[max-update] ERROR: activating %s failed AND the rollback failed. A HUMAN IS NEEDED: follow the manual rollback in rdk/README.md\n' "$sha" >&2
      exit 2
      ;;
    *)
      count_build_failure "$sha"
      printf '[max-update] ERROR: activation of %s did not complete or was refused (status %s, activate.sh reported "%s"); it will be retried unless this keeps happening\n' "$sha" "$rc" "${reported:-nothing}" >&2
      exit 1
      ;;
  esac
}

main "$@"
