#!/usr/bin/env bash
# SIP interop: real SIP software (Asterisk and SIPp) phones the relay's SIP endpoint, and Asterisk plays the trunk the
# relay registers with and places a call through. Asterisk also refreshes a long call's session timer, carries out
# a transfer the relay asks for with REFER, a warm transfer the relay joins itself, and calls and is called over TLS with encrypted audio (SDES and SRTP).
# Needs `asterisk` and `sip-tester` (SIPp) installed, and `npm ci` done. Run from anywhere; works from the repo root.
# Logs go to $SIP_INTEROP_LOGS (default: a temp dir) so CI can upload them.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/sip-interop.XXXXXX")"
LOGS="${SIP_INTEROP_LOGS:-$WORK/logs}"
mkdir -p "$LOGS"
RELAY_LOG="$LOGS/relay.log"
AST_LOG="$LOGS/asterisk.log"
RELAY_HTTP_PORT="${RELAY_HTTP_PORT:-18787}"
SIP_PORT=5070
SIP_TLS_PORT=5071
XFER_PORT=5072
PLACE_TLS_PORT=5073
TRANSFER_TARGET="+15550002"
WARM_TARGET="+15550003"
AST_PORT=5080
AST_TLS_PORT=5081
SECURE_CALLER="tlsrelay"
PHONE="+14155550100"
DIALLED="+14155550123"
TRUNK_USER="relay"
TRUNK_PASSWORD="interop-trunk-password"
RELAY_TOKEN="interop-relay-token"
RELAY_PID=""
AST_PID=""
FAILED=0
FAILURES=()

say() { printf '\n== %s\n' "$*"; }
fail() { FAILED=1; FAILURES+=("$*"); printf 'FAIL: %s\n' "$*"; }
pass() { printf 'ok:   %s\n' "$*"; }

cleanup() {
  local status=$?
  set +e
  if [ -n "$AST_PID" ]; then
    asterisk -C "$WORK/asterisk/asterisk.conf" -rx "core stop now" >/dev/null 2>&1
    sleep 1
    kill "$AST_PID" 2>/dev/null
  fi
  [ -n "$RELAY_PID" ] && kill "$RELAY_PID" 2>/dev/null
  sleep 0.5
  [ -n "$RELAY_PID" ] && kill -9 "$RELAY_PID" 2>/dev/null
  if [ "$status" -ne 0 ] || [ "$FAILED" -ne 0 ]; then
    echo
    echo "---- last 80 lines of the relay log ($RELAY_LOG)"
    tail -n 80 "$RELAY_LOG" 2>/dev/null
    echo "---- last 80 lines of the Asterisk log ($AST_LOG)"
    tail -n 80 "$AST_LOG" 2>/dev/null
    echo "---- logs kept in $LOGS"
  fi
  return "$status"
}
trap cleanup EXIT

command -v asterisk >/dev/null || { echo "asterisk is not installed"; exit 2; }
command -v sipp >/dev/null || { echo "sipp is not installed (apt: sip-tester)"; exit 2; }
command -v openssl >/dev/null || { echo "openssl is not installed"; exit 2; }

# ---- a certificate for 127.0.0.1, which Asterisk and the relay both serve, and the relay trusts
TLS="$WORK/tls"
mkdir -p "$TLS"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -subj "/CN=127.0.0.1" \
  -addext "subjectAltName=IP:127.0.0.1" -keyout "$TLS/key.pem" -out "$TLS/cert.pem" 2>/dev/null

# ---- Asterisk
say "Starting Asterisk"
AST="$WORK/asterisk"
mkdir -p "$AST"/{run,log,spool,db,etc}
MODDIR=""
for d in /usr/lib/asterisk/modules /usr/lib/*/asterisk/modules; do
  [ -d "$d" ] && MODDIR="$d" && break
done
DATADIR=""
for d in /usr/share/asterisk /var/lib/asterisk; do
  [ -d "$d" ] && DATADIR="$d" && break
done
[ -n "$MODDIR" ] || { echo "cannot find the Asterisk modules directory"; exit 2; }
DATADIR="${DATADIR:-$AST/db}"

cat >"$AST/asterisk.conf" <<CONF
[directories]
astetcdir => $AST
astmoddir => $MODDIR
astvarlibdir => $DATADIR
astdbdir => $AST/db
astkeydir => $DATADIR
astdatadir => $DATADIR
astagidir => $DATADIR/agi-bin
astspooldir => $AST/spool
astrundir => $AST/run
astlogdir => $AST/log
astsbindir => /usr/sbin

[options]
runuser =
rungroup =
CONF

cat >"$AST/modules.conf" <<'CONF'
[modules]
autoload = yes
noload = chan_sip.so
noload = chan_dahdi.so
noload = res_hep.so
noload = res_hep_pjsip.so
noload = res_hep_rtcp.so
noload = chan_alsa.so
noload = chan_console.so
noload = res_timing_dahdi.so
noload = res_snmp.so
noload = res_http_websocket.so
noload = res_phoneprov.so
noload = res_pjsip_phoneprov_provider.so
noload = res_ari.so
noload = res_stasis.so
noload = res_config_mysql.so
noload = cdr_custom.so
noload = cel_custom.so
CONF

cat >"$AST/logger.conf" <<CONF
[general]
[logfiles]
$AST_LOG => notice,warning,error,verbose,debug
CONF

cat >"$AST/rtp.conf" <<'CONF'
[general]
rtpstart=41000
rtpend=41200
CONF

cat >"$AST/pjsip.conf" <<CONF
[transport-udp]
type=transport
protocol=udp
bind=127.0.0.1:$AST_PORT

[transport-tcp]
type=transport
protocol=tcp
bind=127.0.0.1:$AST_PORT

[transport-tls]
type=transport
protocol=tls
bind=127.0.0.1:$AST_TLS_PORT
cert_file=$TLS/cert.pem
priv_key_file=$TLS/key.pem
method=tlsv1_2

[global]
type=global
; Calls from the relay's address are the trunk customer's (relay), except those From $SECURE_CALLER.
endpoint_identifier_order=username,ip,anonymous

; Asterisk calls the relay over TLS, with SDES keys for SRTP.
[relay-tls]
type=endpoint
transport=transport-tls
context=to-relay
disallow=all
allow=ulaw
dtmf_mode=rfc4733
direct_media=no
rtp_symmetric=yes
media_encryption=sdes
aors=relay-tls
from_user=asterisk

[relay-tls]
type=aor
contact=sip:127.0.0.1:$SIP_TLS_PORT;transport=tls

; The placing script (scripts/sip-interop/place.ts) calls through Asterisk over TLS as $SECURE_CALLER, with SRTP.
[$SECURE_CALLER]
type=endpoint
transport=transport-tls
context=from-secure-relay
disallow=all
allow=ulaw
dtmf_mode=rfc4733
direct_media=no
rtp_symmetric=yes
media_encryption=sdes

[relay-udp]
type=endpoint
transport=transport-udp
context=to-relay
disallow=all
allow=ulaw
dtmf_mode=rfc4733
direct_media=no
rtp_symmetric=yes
aors=relay-udp
from_user=asterisk

[relay-udp]
type=aor
contact=sip:127.0.0.1:$SIP_PORT

[relay-tcp]
type=endpoint
transport=transport-tcp
context=to-relay
disallow=all
allow=ulaw
dtmf_mode=rfc4733
direct_media=no
rtp_symmetric=yes
aors=relay-tcp
from_user=asterisk

[relay-tcp]
type=aor
contact=sip:127.0.0.1:$SIP_PORT;transport=tcp

; The relay as a customer of this "trunk": it registers as $TRUNK_USER, and its calls are challenged for the password.
[relay]
type=endpoint
transport=transport-udp
context=from-relay
disallow=all
allow=ulaw
dtmf_mode=rfc4733
direct_media=no
rtp_symmetric=yes
auth=relay-auth
aors=$TRUNK_USER

[relay-auth]
type=auth
auth_type=userpass
username=$TRUNK_USER
password=$TRUNK_PASSWORD

[$TRUNK_USER]
type=aor
max_contacts=1
remove_existing=yes

; Calls to the transfer script (scripts/sip-interop/transfer.ts). Its REFER sends the other side of the call to the
; number in Refer-To, in this endpoint's context.
[relay-xfer]
type=endpoint
transport=transport-udp
context=xfer-target
disallow=all
allow=ulaw
dtmf_mode=rfc4733
direct_media=no
rtp_symmetric=yes
aors=relay-xfer

[relay-xfer]
type=aor
contact=sip:127.0.0.1:$XFER_PORT

; Calls with a 90-second session timer that Asterisk refreshes (RFC 4028): the relay must answer each refresh.
[relay-timer]
type=endpoint
transport=transport-udp
context=to-relay
disallow=all
allow=ulaw
dtmf_mode=rfc4733
direct_media=no
rtp_symmetric=yes
aors=relay-timer
timers=always
timers_min_se=90
timers_sess_expires=90

[relay-timer]
type=aor
contact=sip:127.0.0.1:$SIP_PORT

; Requests from the relay's address are the relay's: its INVITEs come From its caller ID, not its user name.
[relay-identify]
type=identify
endpoint=relay
match=127.0.0.1
CONF

cat >"$AST/extensions.conf" <<'CONF'
[general]
[globals]

; A call that lasts past two session refreshes, and says so when it reached the end.
[long-call]
exten => s,1,NoOp(The relay answered a long call)
 same => n,Wait(1)
 same => n,SendDTMF(12#)
 same => n,Playtones(440/500,0/500)
 same => n,Wait(100)
 same => n,Set(GLOBAL(LONGCALL)=done)
 same => n,StopPlaytones()
 same => n,Hangup()

; The call the transfer script gets: a dial, so there is someone on the other side to transfer.
[call-xfer]
exten => s,1,Dial(PJSIP/+14155550100@relay-xfer,30)
 same => n,Hangup()

; Where the transfer lands: it notes the number it was sent to, and rings someone who answers. Asterisk's NOTIFY
; says 200 once the caller is bridged with them (a target that only answers itself would end in 503).
[xfer-target]
exten => _+X.,1,Set(GLOBAL(TRANSFERRED)=${EXTEN})
 same => n,Dial(Local/s@xfer-answer,10)
 same => n,Hangup()

[xfer-answer]
exten => s,1,Answer()
 same => n,Wait(3)
 same => n,Hangup()

; An encrypted call the placing script makes: as from-relay, and it notes how many packets it could decrypt.
[from-secure-relay]
exten => _+X.,1,Answer()
 same => n,Wait(1)
 same => n,SendDTMF(34#)
 same => n,Playtones(440/500,0/500)
 same => n,Wait(3)
 same => n,Set(GLOBAL(SECURE_RX)=${CHANNEL(rtcp,rxcount)})
 same => n,Set(GLOBAL(SECURE_MEDIA)=${CHANNEL(rtp,secure)})
 same => n,StopPlaytones()
 same => n,Hangup()

; The number the relay dials through the trunk: answer, press keys, play tones, hang up.
[from-relay]
; The warm transfer's destination: it takes the call with a key press once the assistant has had a moment to brief it,
; talks a little, notes how many packets the relay sent it, and hangs up, which must end the caller's side too.
; (This file is written as it is, without expansion: the number is $WARM_TARGET.)
exten => +15550003,1,Answer()
 same => n,Wait(2)
 same => n,SendDTMF(5)
 same => n,Playtones(440/500,0/500)
 same => n,Wait(3)
 same => n,Set(GLOBAL(WARM_RX)=${CHANNEL(rtcp,rxcount)})
 same => n,StopPlaytones()
 same => n,Hangup()
exten => _+X.,1,Answer()
 same => n,Wait(1)
 same => n,SendDTMF(34#)
 same => n,Playtones(440/500,0/500)
 same => n,Wait(3)
 same => n,StopPlaytones()
 same => n,Hangup()

[to-relay]
exten => s,1,NoOp(The relay answered)
 same => n,Wait(1)
 same => n,SendDTMF(12#)
 same => n,Playtones(440/500,0/500)
 same => n,Wait(3)
 same => n,StopPlaytones()
 same => n,Hangup()
CONF

# Asterisk reads the same file for modules it needs but we do not configure.
asterisk -C "$AST/asterisk.conf" -f -c >"$LOGS/asterisk-console.log" 2>&1 </dev/null &
AST_PID=$!
ast() { asterisk -C "$AST/asterisk.conf" -rx "$1"; }
for _ in $(seq 1 60); do
  ast "core waitfullybooted" >/dev/null 2>&1 && break
  kill -0 "$AST_PID" 2>/dev/null || { echo "asterisk exited early"; cat "$LOGS/asterisk-console.log"; exit 1; }
  sleep 1
done
ast "core waitfullybooted" >/dev/null 2>&1 || { echo "asterisk did not finish booting"; exit 1; }
ast "pjsip show endpoints" | grep -E "Endpoint:" || true
pass "asterisk is up"

# ---- the relay
say "Starting the relay"
STUDIO_DIR="$WORK/studio"
mkdir -p "$STUDIO_DIR"
(
  cd "$ROOT"
  exec env \
    PORT="$RELAY_HTTP_PORT" \
    VOICE_PROVIDER=mock \
    STUDIO_DIR="$STUDIO_DIR" \
    USER_MEMORY_FILE=off \
    TESTING_DATABASE=off \
    TESTING_HISTORY_DIR=off \
    SIP_LISTEN="udp:127.0.0.1:$SIP_PORT,tcp:127.0.0.1:$SIP_PORT,tls:127.0.0.1:$SIP_TLS_PORT" \
    SIP_TLS_CERT="$TLS/cert.pem" \
    SIP_TLS_KEY="$TLS/key.pem" \
    SIP_ALLOWED_SOURCES=127.0.0.1 \
    SIP_RTP_PORTS=40000-40199 \
    SIP_PUBLIC_ADDRESS=127.0.0.1 \
    SIP_TRUNK="sip:127.0.0.1:$AST_PORT" \
    SIP_USERNAME="$TRUNK_USER" \
    SIP_PASSWORD="$TRUNK_PASSWORD" \
    SIP_REGISTER=on \
    SIP_CALLER_ID=+14155550199 \
    RELAY_AUTH_TOKEN="$RELAY_TOKEN" \
    node --import tsx server/index.ts
) >"$RELAY_LOG" 2>&1 &
RELAY_PID=$!
for _ in $(seq 1 120); do
  grep -q "SIP ready" "$RELAY_LOG" && break
  kill -0 "$RELAY_PID" 2>/dev/null || { echo "the relay exited early"; exit 1; }
  sleep 0.5
done
grep -q "SIP ready" "$RELAY_LOG" || { echo "the relay did not log 'SIP ready' within 60 s"; exit 1; }
pass "relay is up (SIP ready)"


# ---- Asterisk calls the relay
wait_for_no_channels() {
  for _ in $(seq 1 60); do
    # grep reads all its input (no -q): with pipefail, -q could end the pipe early and fail the writer.
    ast "core show channels count" 2>/dev/null | grep "^0 active channels" >/dev/null && return 0
    sleep 0.5
  done
  return 1
}

check_call() { # name, log offset (lines before the call)
  local name="$1" from="$2" seg line pin digits
  seg="$(tail -n +"$((from + 1))" "$RELAY_LOG")"
  if grep -q "call connected" <<<"$seg"; then pass "$name: relay logged call connected"; else fail "$name: no 'call connected'"; fi
  line="$(grep "SIP call ended" <<<"$seg" | tail -n 1 || true)"
  if [ -z "$line" ]; then fail "$name: no 'SIP call ended' line"; return; fi
  echo "      $line"
  pin="$(sed -n 's/.*"packetsIn":\([0-9]*\).*/\1/p' <<<"$line")"
  digits="$(sed -n 's/.*"digits":\([0-9]*\).*/\1/p' <<<"$line")"
  if [ "${pin:-0}" -gt 50 ]; then pass "$name: packetsIn=$pin (> 50)"; else fail "$name: packetsIn=${pin:-?} (need > 50)"; fi
  if [ "${digits:-0}" -ge 2 ]; then pass "$name: digits=$digits (>= 2)"; else fail "$name: digits=${digits:-?} (need >= 2)"; fi
  if grep -q 'call ended.*"reason":"caller"' <<<"$seg"; then pass "$name: call ended with reason caller"; else fail "$name: no 'reason\":\"caller\"' on call ended"; fi
}

for transport in udp tcp tls; do
  say "Asterisk calls the relay over $transport"
  before="$(wc -l <"$RELAY_LOG")"
  ast "channel originate PJSIP/$PHONE@relay-$transport extension s@to-relay"
  sleep 1
  if wait_for_no_channels; then pass "$transport: the call ended"; else fail "$transport: the call did not end within 30 s"; fi
  sleep 1
  check_call "asterisk-$transport" "$before"
done
if tail -n +"$((before + 1))" "$RELAY_LOG" | grep "SIP call answered" | grep '"transport":"tls","encrypted":true' >/dev/null; then
  pass "tls: the relay answered with encrypted audio"
else
  fail "tls: the relay did not log an encrypted call"
fi

say "The relay places an encrypted call through Asterisk over TLS"
PLACE_LOG="$LOGS/place.log"
set +e
(
  cd "$ROOT"
  exec env \
    SIP_LISTEN="tls:127.0.0.1:$PLACE_TLS_PORT" \
    SIP_TLS_CERT="$TLS/cert.pem" \
    SIP_TLS_KEY="$TLS/key.pem" \
    SIP_TLS_CA="$TLS/cert.pem" \
    SIP_SRTP=required \
    SIP_TRUNK="sips:127.0.0.1:$AST_TLS_PORT" \
    SIP_CALLER_ID="$SECURE_CALLER" \
    SIP_RTP_PORTS=40600-40699 \
    SIP_PUBLIC_ADDRESS=127.0.0.1 \
    SIP_CODECS=pcmu \
    CALL_TO="$DIALLED" \
    node --import tsx scripts/sip-interop/place.ts
) >"$PLACE_LOG" 2>&1
place_code=$?
set -e
if [ "$place_code" -eq 0 ]; then pass "place: the call ended with Asterisk hanging up"; else fail "place: exit $place_code (see place.log)"; fi
if grep "SIP call answered" "$PLACE_LOG" | grep '"transport":"tls","encrypted":true' >/dev/null; then
  pass "place: the call's audio was encrypted"
else
  fail "place: no encrypted call in place.log"
fi
line="$(grep "SIP call ended" "$PLACE_LOG" | tail -n 1 || true)"
echo "      $line"
pin="$(sed -n 's/.*"packetsIn":\([0-9]*\).*/\1/p' <<<"$line")"
digits="$(sed -n 's/.*"digits":\([0-9]*\).*/\1/p' <<<"$line")"
if [ "${pin:-0}" -gt 50 ]; then pass "place: the relay decrypted packetsIn=$pin (> 50)"; else fail "place: packetsIn=${pin:-?} (need > 50)"; fi
if [ "${digits:-0}" -ge 2 ]; then pass "place: digits=$digits (>= 2)"; else fail "place: digits=${digits:-?} (need >= 2)"; fi
secure_rx="$(ast "dialplan show globals" 2>/dev/null | sed -n 's/.*SECURE_RX=\([0-9]*\).*/\1/p')"
if ast "dialplan show globals" 2>/dev/null | grep "SECURE_MEDIA=1" >/dev/null; then
  pass "place: Asterisk saw the stream as encrypted"
else
  fail "place: Asterisk did not see the stream as encrypted"
fi
if [ "${secure_rx:-0}" -gt 50 ]; then
  pass "place: Asterisk decrypted ${secure_rx} of the relay's packets (> 50)"
else
  fail "place: Asterisk decrypted ${secure_rx:-no} packets of the relay's (need > 50)"
fi

# ---- the relay as Asterisk's customer: registration, a placed call, and a call to the registered Contact
say "The relay registers with Asterisk"
for _ in $(seq 1 40); do
  ast "pjsip show contacts" 2>/dev/null | grep "$TRUNK_USER/sip:$TRUNK_USER@127.0.0.1:$SIP_PORT" >/dev/null && break
  sleep 0.5
done
if ast "pjsip show contacts" 2>/dev/null | grep "$TRUNK_USER/sip:$TRUNK_USER@127.0.0.1:$SIP_PORT" >/dev/null; then
  pass "Asterisk has the relay's Contact"
else
  fail "the relay did not register with Asterisk"
  ast "pjsip show contacts" || true
fi
if grep "SIP registered" "$RELAY_LOG" >/dev/null; then pass "relay logged SIP registered"; else fail "no 'SIP registered' in the relay log"; fi

say "The relay places a call through Asterisk (POST /v1/calls, carrier sip)"
before="$(wc -l <"$RELAY_LOG")"
answer="$(curl -sS -X POST "http://127.0.0.1:$RELAY_HTTP_PORT/v1/calls" \
  -H "Authorization: Bearer $RELAY_TOKEN" -H "Content-Type: application/json" \
  -d "{\"carrier\":\"sip\",\"to\":\"$DIALLED\",\"context\":\"An interop test call.\"}" || true)"
echo "      $answer"
if grep '"ok":true' <<<"$answer" >/dev/null; then pass "POST /v1/calls answered ok"; else fail "POST /v1/calls did not place the call"; fi
sleep 1
if wait_for_no_channels; then pass "outbound: the call ended"; else fail "outbound: the call did not end within 30 s"; fi
sleep 1
check_call "outbound" "$before"

say "Asterisk calls the relay at its registered Contact"
before="$(wc -l <"$RELAY_LOG")"
ast "channel originate PJSIP/$TRUNK_USER extension s@to-relay"
sleep 1
if wait_for_no_channels; then pass "registered: the call ended"; else fail "registered: the call did not end within 30 s"; fi
sleep 1
check_call "registered-contact" "$before"

# ---- session timers and REFER
say "A 100-second call with a 90-second session timer that Asterisk refreshes"
timer_before="$(wc -l <"$RELAY_LOG")"
ast "channel originate PJSIP/$PHONE@relay-timer extension s@long-call"

say "A transfer with REFER, carried out by Asterisk (meanwhile)"
TRANSFER_LOG="$LOGS/transfer.log"
(
  cd "$ROOT"
  exec env \
    SIP_LISTEN="udp:127.0.0.1:$XFER_PORT" \
    SIP_ALLOWED_SOURCES=127.0.0.1 \
    SIP_RTP_PORTS=40400-40499 \
    SIP_PUBLIC_ADDRESS=127.0.0.1 \
    SIP_CODECS=pcmu \
    TELEPHONY_TRANSFER_NUMBERS="desk=$TRANSFER_TARGET" \
    TRANSFER_TO=desk \
    node --import tsx scripts/sip-interop/transfer.ts
) >"$TRANSFER_LOG" 2>&1 &
TRANSFER_PID=$!
for _ in $(seq 1 60); do
  grep "transfer: SIP ready" "$TRANSFER_LOG" >/dev/null && break
  sleep 0.5
done
ast "channel originate Local/s@call-xfer application Wait 40"
set +e
wait "$TRANSFER_PID"
transfer_code=$?
set -e
sed 's/^/      /' "$TRANSFER_LOG" | grep -E "transfer:|REFER|transfer answered|call transferred|call ended" || true
if [ "$transfer_code" -eq 0 ]; then pass "the transfer script saw the call end in a transfer"; else fail "the transfer did not complete (exit $transfer_code; see transfer.log)"; fi
if grep "SIP transfer answered" "$TRANSFER_LOG" | grep '"status":200' >/dev/null; then
  pass "Asterisk's NOTIFY said 200"
else
  fail "no NOTIFY with 200 from Asterisk"
fi
if ast "dialplan show globals" 2>/dev/null | grep "TRANSFERRED=$TRANSFER_TARGET" >/dev/null; then
  pass "Asterisk sent the caller to $TRANSFER_TARGET"
else
  fail "the transfer never reached $TRANSFER_TARGET"
fi

say "The long call reaches its end"
for _ in $(seq 1 150); do
  ast "core show channels count" 2>/dev/null | grep "^0 active channels" >/dev/null && break
  sleep 1
done
if ast "dialplan show globals" 2>/dev/null | grep "LONGCALL=done" >/dev/null; then
  pass "the long call lasted past two session refreshes"
else
  fail "the long call ended early: a session refresh may have failed"
fi
if grep "SIP session expired" "$RELAY_LOG" >/dev/null; then fail "the relay let a session expire"; else pass "no session expired"; fi
check_call "session-timer" "$timer_before"

say "A warm transfer: the relay calls through Asterisk, briefs whoever answers, and joins the two calls"
WARM_LOG="$LOGS/warm-transfer.log"
(
  cd "$ROOT"
  exec env \
    SIP_LISTEN="udp:127.0.0.1:$XFER_PORT" \
    SIP_ALLOWED_SOURCES=127.0.0.1 \
    SIP_RTP_PORTS=40400-40499 \
    SIP_PUBLIC_ADDRESS=127.0.0.1 \
    SIP_CODECS=pcmu \
    SIP_TRUNK="sip:127.0.0.1:$AST_PORT" \
    SIP_USERNAME="$TRUNK_USER" \
    SIP_PASSWORD="$TRUNK_PASSWORD" \
    TELEPHONY_TRANSFER_NUMBERS="desk=$WARM_TARGET" \
    TELEPHONY_WARM_TRANSFER=confirm \
    TRANSFER_TO=desk \
    node --import tsx scripts/sip-interop/transfer.ts
) >"$WARM_LOG" 2>&1 &
WARM_PID=$!
for _ in $(seq 1 60); do
  grep "transfer: SIP ready" "$WARM_LOG" >/dev/null && break
  sleep 0.5
done
ast "channel originate Local/s@call-xfer application Wait 40"
set +e
wait "$WARM_PID"
warm_code=$?
set -e
sed 's/^/      /' "$WARM_LOG" | grep -E "transfer:|transfer answered|warm transfer|transferred call|call ended" || true
if [ "$warm_code" -eq 0 ]; then
  pass "the warm transfer joined the calls, and the destination hanging up ended both"
else
  fail "the warm transfer did not complete (exit $warm_code; see warm-transfer.log)"
fi
if grep "SIP transfer answered" "$WARM_LOG" | grep '"warm":true' >/dev/null; then
  pass "Asterisk's key press took the call"
else
  fail "the warm transfer was never taken"
fi
warm_rx="$(ast "dialplan show globals" 2>/dev/null | sed -n 's/.*WARM_RX=\([0-9]*\).*/\1/p' | head -n 1)"
if [ "${warm_rx:-0}" -gt 0 ]; then
  pass "Asterisk got $warm_rx audio packets from the relay (the briefing)"
else
  fail "Asterisk got no audio from the relay during the warm transfer"
fi

# ---- SIPp
SIPP_COMMON=(-sn uac "127.0.0.1:$SIP_PORT" -s "$PHONE" -m 1 -d 2000 -timeout 20s -trace_err -error_file "$LOGS/sipp-error.log")

say "SIPp built-in UAC scenario over UDP"
before="$(wc -l <"$RELAY_LOG")"
if (cd "$LOGS" && sipp "${SIPP_COMMON[@]}" -i 127.0.0.1 -p 5090 -nostdin) >"$LOGS/sipp-uac.log" 2>&1; then
  pass "sipp uac exited 0"
else
  fail "sipp uac exited $? (see sipp-uac.log)"
  tail -n 30 "$LOGS/sipp-uac.log"
fi
sleep 1
tail -n +"$((before + 1))" "$RELAY_LOG" | grep -E "call connected|call ended" | sed 's/^/      /' || true
if tail -n +"$((before + 1))" "$RELAY_LOG" | grep "call connected" >/dev/null; then
  pass "sipp: relay logged call connected"
else
  fail "sipp: no 'call connected'"
fi

say "A disallowed source (127.0.0.2) is ignored"
before="$(wc -l <"$RELAY_LOG")"
set +e
(cd "$LOGS" && sipp -sn uac "127.0.0.1:$SIP_PORT" -s "$PHONE" -m 1 -d 2000 -timeout 8s -nostdin \
  -i 127.0.0.2 -p 5091 -trace_err -error_file "$LOGS/sipp-denied-error.log") >"$LOGS/sipp-denied.log" 2>&1
code=$?
set -e
if [ "$code" -ne 0 ]; then pass "sipp from 127.0.0.2 failed as expected (exit $code)"; else fail "sipp from 127.0.0.2 succeeded; the relay answered a disallowed source"; fi
if tail -n +"$((before + 1))" "$RELAY_LOG" | grep "call connected" >/dev/null; then fail "relay connected a call from 127.0.0.2"; else pass "no call connected from 127.0.0.2"; fi

say "Summary"
if [ "$FAILED" -ne 0 ]; then
  printf '%s\n' "${FAILURES[@]}"
  echo "SIP interop: FAILED (${#FAILURES[@]})"
  exit 1
fi
echo "SIP interop: all checks passed"
