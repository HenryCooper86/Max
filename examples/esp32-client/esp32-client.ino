// A reference device client for the Max voice kit, for an ESP32-S3.
//
// NOT YET RUN ON HARDWARE. It follows examples/device-client/max_device.py (the Python reference) call for call.
// Read that file and docs/protocol.md next to this one.
//
// It does what every device has to do:
//   capture       INMP441 (I2S, 32-bit slots) -> 16 kHz mono PCM16, 20 ms frames, to the relay
//   playback      24 kHz mono PCM16 from the relay -> MAX98357A (I2S) through a ring buffer
//   interruption  drop what has not played yet when the relay says the wearer is speaking
//   reconnect     come back with backoff, with a fresh token each time when MAX_TOKEN_URL is set
//
// Over one WebSocket (the relay's /agent path):
//   device -> relay   {"type":"session.start", sampleRate, channels, audio:{...}}
//   relay  -> device  {"type":"session.started", audio:{bargeIn,...}}   the relay is ready
//   device -> relay   {"type":"audio.start"}
//   device -> relay   binary frames: microphone PCM (640 bytes = 20 ms)
//   relay  -> device  binary frames: the assistant's voice; JSON events: status, transcript, error, ...
//
// Libraries: "WebSockets" by Markus Sattler (arduinoWebSockets), "ArduinoJson" v7.
// I2S: the legacy driver/i2s.h API, which compiles on Arduino-ESP32 core 2.x and 3.x.

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <WebSocketsClient.h>
#include <ArduinoJson.h>
#include <driver/i2s.h>
#include <math.h>

#include "config.h"

// A config.h written before these existed still builds.
#ifndef MAX_TOKEN_URL_KEY
#define MAX_TOKEN_URL_KEY ""
#endif
#ifndef MAX_DEVICE_ID
#define MAX_DEVICE_ID ""
#endif

#ifndef DEVICE_SPEAKER
#define DEVICE_SPEAKER "loudspeaker"   // sealed, open, bone or loudspeaker (docs/audio/contract.md)
#endif

#ifndef MIC_SHIFT
#define MIC_SHIFT 14
#endif

// ---- Audio constants (docs/audio/contract.md) -------------------------
static const int MIC_RATE = 16000;                     // what the relay accepts
static const int VOICE_RATE = 24000;                   // what the relay sends
static const int FRAME_SAMPLES = 320;                  // 20 ms at 16 kHz
static const int FRAME_BYTES = FRAME_SAMPLES * 2;      // 640
static const int PROTOCOL_VERSION = 1;                 // docs/protocol.md, "Versions"
static const i2s_port_t MIC_PORT = I2S_NUM_0;
static const i2s_port_t SPK_PORT = I2S_NUM_1;
static const float SPEECH_THRESHOLD = 900.0f;          // RMS 0..32768 that counts as speech, as in max_device.py
static const uint32_t PLAYBACK_TAIL_MS = 300;          // half-duplex: stay deaf this long after the last sample played
static const uint32_t SPEAKER_PREBUFFER_BYTES = VOICE_RATE * 2 / 12;  // ~80 ms before a reply starts playing

// ---- State ------------------------------------------------------------
enum State { ST_SLEEP, ST_BACKOFF, ST_FETCH, ST_CONNECTING, ST_STARTING, ST_STREAMING, ST_STOPPED };
static const char* const STATE_NAMES[] = {"sleep", "backoff", "fetch", "connecting", "starting", "streaming", "stopped"};

static WebSocketsClient ws;
static State state = ST_FETCH;
static uint32_t stateSince = 0;
static int attempt = 0;
static String token;                        // the token for this connection
static String plannedBargeIn = "relay";     // session.started audio.bargeIn
static String endedReason;                  // what session.ended said, if it came
static bool linkDown = false;               // set by the WebSocket callback, handled in loop()
static String linkDownWhy;
static bool cutRequested = false;
static uint32_t lastErrorMs = 0;            // the relay says why in an `error` event just before a final close
static bool lastErrorFinal = false;
static String lastErrorText;

// ---- Ring buffer for the assistant's voice (PSRAM when there is some) ---
static uint8_t* ring = nullptr;
static size_t ringSize = 0, ringHead = 0, ringTail = 0, ringCount = 0;
static SemaphoreHandle_t ringLock;
static volatile uint32_t lastPlayedMs = 0;
static uint8_t carry;                       // an odd byte left from the last binary message
static bool haveCarry = false;

static size_t ringWrite(const uint8_t* data, size_t len) {
  xSemaphoreTake(ringLock, portMAX_DELAY);
  size_t room = ringSize - ringCount, n = len < room ? len : room;
  for (size_t i = 0; i < n; i++) { ring[ringHead] = data[i]; ringHead = (ringHead + 1) % ringSize; }
  ringCount += n;
  xSemaphoreGive(ringLock);
  return n;
}

static size_t ringRead(uint8_t* out, size_t max) {
  xSemaphoreTake(ringLock, portMAX_DELAY);
  size_t n = ringCount < max ? ringCount : max;
  for (size_t i = 0; i < n; i++) { out[i] = ring[ringTail]; ringTail = (ringTail + 1) % ringSize; }
  ringCount -= n;
  xSemaphoreGive(ringLock);
  return n;
}

static size_t ringBytes() {
  xSemaphoreTake(ringLock, portMAX_DELAY);
  size_t n = ringCount;
  xSemaphoreGive(ringLock);
  return n;
}

// Writes all of `data`, waiting for the speaker task to make room. Returns false (and drops the rest) only when the
// ring has not moved for 2 s. Waiting here stalls ws.loop(), so the TCP window closes and the relay slows down
// (backpressure) instead of us losing audio. The cost: the microphone and pings pause for as long as we wait, which
// is why the wait is bounded and done in small steps.
static bool ringWriteWait(const uint8_t* data, size_t len) {
  uint32_t stalledSince = millis();
  while (len > 0) {
    size_t n = ringWrite(data, len);
    data += n; len -= n;
    if (n > 0) stalledSince = millis();
    if (len == 0) break;
    if (millis() - stalledSince > 2000) return false;
    vTaskDelay(pdMS_TO_TICKS(10));
  }
  return true;
}

// Interruption: nothing half-said survives. Drop the ring and what the I2S hardware has queued (about 40 ms).
static void flushSpeaker() {
  xSemaphoreTake(ringLock, portMAX_DELAY);
  ringHead = ringTail = ringCount = 0;
  xSemaphoreGive(ringLock);
  haveCarry = false;
  i2s_zero_dma_buffer(SPK_PORT);
}

static bool speakerActive() {
  return ringBytes() > 0 || (millis() - lastPlayedMs) < PLAYBACK_TAIL_MS;
}

// Runs on its own task: ring buffer -> mono-to-stereo -> I2S. i2s_write blocks while the hardware is full.
static void speakerTask(void*) {
  static int16_t mono[240];
  static int16_t stereo[480];
  uint32_t waitingSince = 0;
  bool playing = false;
  for (;;) {
    size_t queued = ringBytes();
    if (queued == 0) { playing = false; waitingSince = 0; vTaskDelay(pdMS_TO_TICKS(4)); continue; }
    if (!playing) {
      // A short head start so the first chunk does not underrun while the next is still on the network.
      if (!waitingSince) waitingSince = millis();
      if (queued < SPEAKER_PREBUFFER_BYTES && millis() - waitingSince < 200) { vTaskDelay(pdMS_TO_TICKS(4)); continue; }
      playing = true;
    }
    size_t n = ringRead((uint8_t*)mono, sizeof(mono));  // always an even number of bytes: only whole samples go in
    size_t samples = n / 2;
    for (size_t i = 0; i < samples; i++) { stereo[2 * i] = mono[i]; stereo[2 * i + 1] = mono[i]; }
    size_t written = 0;
    i2s_write(SPK_PORT, stereo, samples * 4, &written, portMAX_DELAY);
    lastPlayedMs = millis();
  }
}

// ---- I2S setup ---------------------------------------------------------
static void setupI2s() {
  // Microphone: the INMP441 sends 24-bit samples left-justified in 32-bit slots, on the left channel (L/R to GND).
  i2s_config_t mic = {};
  mic.mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_RX);
  mic.sample_rate = MIC_RATE;
  mic.bits_per_sample = I2S_BITS_PER_SAMPLE_32BIT;
  mic.channel_format = I2S_CHANNEL_FMT_ONLY_LEFT;
  mic.communication_format = I2S_COMM_FORMAT_STAND_I2S;
  mic.intr_alloc_flags = ESP_INTR_FLAG_LEVEL1;
  mic.dma_buf_count = 8;
  mic.dma_buf_len = FRAME_SAMPLES;
  i2s_pin_config_t micPins = {};
  micPins.mck_io_num = I2S_PIN_NO_CHANGE;
  micPins.bck_io_num = I2S_MIC_SCK;
  micPins.ws_io_num = I2S_MIC_WS;
  micPins.data_out_num = I2S_PIN_NO_CHANGE;
  micPins.data_in_num = I2S_MIC_SD;
  i2s_driver_install(MIC_PORT, &mic, 0, NULL);
  i2s_set_pin(MIC_PORT, &micPins);

  // Speaker: the MAX98357A takes 16-bit stereo; the mono voice is written to both slots.
  i2s_config_t spk = {};
  spk.mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_TX);
  spk.sample_rate = VOICE_RATE;
  spk.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT;
  spk.channel_format = I2S_CHANNEL_FMT_RIGHT_LEFT;
  spk.communication_format = I2S_COMM_FORMAT_STAND_I2S;
  spk.intr_alloc_flags = ESP_INTR_FLAG_LEVEL1;
  spk.dma_buf_count = 4;
  spk.dma_buf_len = 240;               // 10 ms each: a short buffer keeps interruption quick
  spk.tx_desc_auto_clear = true;       // silence, not a repeated buffer, when nothing is queued
  i2s_pin_config_t spkPins = {};
  spkPins.mck_io_num = I2S_PIN_NO_CHANGE;
  spkPins.bck_io_num = I2S_AMP_BCLK;
  spkPins.ws_io_num = I2S_AMP_LRC;
  spkPins.data_out_num = I2S_AMP_DIN;
  spkPins.data_in_num = I2S_PIN_NO_CHANGE;
  i2s_driver_install(SPK_PORT, &spk, 0, NULL);
  i2s_set_pin(SPK_PORT, &spkPins);
}

// ---- Microphone: 20 ms frames of PCM16 ----------------------------------
static int32_t micRaw[FRAME_SAMPLES];
static size_t micFill = 0;                 // bytes of micRaw filled so far
static int16_t micFrame[FRAME_SAMPLES];

// Returns true when a whole frame is ready in micFrame. Never blocks: a microphone that falls behind real time is
// worse than one with a gap (docs/audio/contract.md), so the hardware simply overwrites what we did not read.
static bool readMicFrame() {
  size_t got = 0;
  uint8_t* base = (uint8_t*)micRaw;
  i2s_read(MIC_PORT, base + micFill, sizeof(micRaw) - micFill, &got, 0);
  micFill += got;
  if (micFill < sizeof(micRaw)) return false;
  micFill = 0;
  for (int i = 0; i < FRAME_SAMPLES; i++) {
    int32_t s = micRaw[i] >> MIC_SHIFT;    // 32-bit slot -> 16-bit sample (with the gain MIC_SHIFT gives)
    micFrame[i] = s > 32767 ? 32767 : (s < -32768 ? -32768 : (int16_t)s);
  }
  return true;
}

static float frameRms() {
  uint64_t sum = 0;
  for (int i = 0; i < FRAME_SAMPLES; i++) sum += (int32_t)micFrame[i] * micFrame[i];
  return sqrtf((float)sum / FRAME_SAMPLES);
}

// Loudness tracking for two jobs, as VoiceGate and InterruptionGuard in max_device.py:
//   wake from sleep after a plain idle close, and confirm an interruption with our own microphone.
static int loudRun = 0;
static uint32_t heardAt = 0;
static bool heardEver = false;
static uint32_t confirmUntil = 0;          // an interruption waiting for this microphone to agree

static void observeLoudness(float rms) {
  loudRun = rms >= SPEECH_THRESHOLD ? loudRun + 1 : 0;
  if (loudRun >= 3) { heardAt = millis(); heardEver = true; }
}

static bool micRecentlyLoud() { return heardEver && millis() - heardAt <= 600; }

// ---- Logging and state changes -----------------------------------------
static void setState(State next) {
  if (next == state) return;
  state = next;
  stateSince = millis();
  Serial.printf("[state] %s\n", STATE_NAMES[next]);
}

static uint32_t backoffMs(int n) {         // 1, 2, 4, 8, 16, 30 s: the same as backoff_seconds()
  static const uint32_t table[] = {1000, 2000, 4000, 8000, 16000, 30000};
  return table[n > 5 ? 5 : n];
}

static uint32_t backoffWait = 1000;

static void enterBackoff() {
  backoffWait = backoffMs(attempt);
  attempt++;
  Serial.printf("[link] reconnecting in %u s\n", (unsigned)(backoffWait / 1000));
  setState(ST_BACKOFF);
  stateSince = millis();
}

// ---- Token ---------------------------------------------------------------
// With MAX_TOKEN_URL, POST (empty body, JSON) before every connect and use the `token` of the reply. Returns:
//   1 got a token, 0 failed (back off and ask again), -1 the URL answered 401/403 (final, as the relay refusing us).
// The id sent as x-device-id: MAX_DEVICE_ID, or "esp32-" and the chip's MAC address when that is "".
static String deviceId() {
  if (strlen(MAX_DEVICE_ID) > 0) return String(MAX_DEVICE_ID);
  uint64_t mac = ESP.getEfuseMac();
  char id[24];
  snprintf(id, sizeof(id), "esp32-%04x%08x", (unsigned)(mac >> 32) & 0xFFFF, (unsigned)mac);
  return String(id);
}

static int fetchToken() {
  if (strlen(MAX_TOKEN_URL) == 0) { token = MAX_RELAY_TOKEN; return 1; }
  WiFiClientSecure secure;
  WiFiClient plain;
  HTTPClient http;
  bool https = strncmp(MAX_TOKEN_URL, "https", 5) == 0;
  if (https) {
#ifdef MAX_TLS_CA_CERT
    secure.setCACert(MAX_TLS_CA_CERT);
#else
    secure.setInsecure();                  // testing only; see the README, "TLS"
#endif
    http.begin(secure, MAX_TOKEN_URL);
  } else {
    http.begin(plain, MAX_TOKEN_URL);
  }
  http.setConnectTimeout(10000);
  http.setTimeout(10000);                  // 10 s, as max_device.py
  http.addHeader("Content-Type", "application/json");
  if (strlen(MAX_TOKEN_URL_KEY) > 0) http.addHeader("Authorization", String("Bearer ") + MAX_TOKEN_URL_KEY);
  http.addHeader("x-device-id", deviceId());
  int status = http.POST("");              // empty body
  String body = status > 0 ? http.getString() : String();
  http.end();
  if (status == 401 || status == 403) { Serial.printf("[token] the token URL answered %d\n", status); return -1; }
  if (status != 200) {
    if (status > 0) Serial.printf("[token] the token URL answered %d\n", status);
    else Serial.printf("[token] could not reach the token URL: %s\n", HTTPClient::errorToString(status).c_str());
    return 0;
  }
  JsonDocument doc;
  if (deserializeJson(doc, body) || !doc["token"].is<const char*>() || strlen(doc["token"].as<const char*>()) == 0) {
    Serial.println("[token] the token URL's reply has no `token` string");
    return 0;
  }
  token = doc["token"].as<const char*>();
  Serial.println("[token] fetched a fresh token");
  return 1;
}

// ---- The session ---------------------------------------------------------
static void sendSessionStart() {
  JsonDocument doc;
  doc["type"] = "session.start";
  doc["sampleRate"] = MIC_RATE;            // must be 16000
  doc["channels"] = 1;                     // must be 1
  doc["platform"] = "embedded";
  doc["protocol"] = PROTOCOL_VERSION;
  doc["appVersion"] = "max-esp32-client/0.1";
  doc["deviceLabel"] = "ESP32-S3";
  // Say only what is true (docs/audio/contract.md, "Saying what the device already does").
  JsonObject audio = doc["audio"].to<JsonObject>();
  audio["echoCancellation"] = DEVICE_AEC != 0;
  audio["noiseSuppression"] = DEVICE_NS != 0;
  audio["microphones"] = DEVICE_MICROPHONES;
  audio["speaker"] = DEVICE_SPEAKER;       // sealed, open, bone or loudspeaker
  String out;
  serializeJson(doc, out);
  ws.sendTXT(out);
}

// A final close is one the client must not come back from. This library does not hand us the close code, so we go
// by the relay's `error` event, which comes just before the refusals the relay sends at connect time (4003 voice
// minutes used up, and 1008 for a bad token or a project that is not ready). Not every 1008 has one: a signed-out
// user, an expired session or a deleted account is closed with 1008 and no event, and is retried with backoff.
// The wording below is that of server/index.ts and server/cloud/live.ts.
static bool looksFinal(const String& message) {
  String m = message;
  m.toLowerCase();
  // Transient refusals mention a balance or a studio test too, but are worth retrying ("Try again in a moment").
  if (m.indexOf("in a moment") >= 0 || m.indexOf("try again") >= 0 || m.indexOf("30 seconds") >= 0) return false;
  return m.indexOf("minutes") >= 0 || m.indexOf("balance") >= 0 || m.indexOf("token") >= 0 ||
         m.indexOf("not ready") >= 0 || m.indexOf("rotated") >= 0 || m.indexOf("deleted") >= 0 ||
         m.indexOf("expired") >= 0 || m.indexOf("signed out") >= 0 || m.indexOf("unauthorized") >= 0 ||
         m.indexOf("studio") >= 0 || m.indexOf("project key") >= 0;
}

static void onText(uint8_t* payload, size_t length) {
  JsonDocument filter;                     // keep only what is used; events can be large
  for (const char* key : {"type", "state", "cause", "reason", "message", "interrupt", "final", "speaker", "text"}) filter[key] = true;
  filter["audio"]["bargeIn"] = true;
  JsonDocument event;
  if (deserializeJson(event, (const char*)payload, length, DeserializationOption::Filter(filter))) return;
  String kind = event["type"] | "";

  if (kind == "session.started") {
    // Only now is the relay ready for audio: sending earlier is an error, and after a reconnect it must be said again.
    plannedBargeIn = event["audio"]["bargeIn"] | "relay";   // an older relay sends none: "relay"
    Serial.printf("[relay] session started; bargeIn %s\n", plannedBargeIn.c_str());
    ws.sendTXT("{\"type\":\"audio.start\"}");
    setState(ST_STREAMING);
  } else if (kind == "status" && String(event["state"] | "") == "hearing") {
    if (String(event["cause"] | "") == "relay") {
      flushSpeaker();                      // the relay cut the reply itself: nothing for our microphone to confirm
    } else if (plannedBargeIn == "confirm" && !micRecentlyLoud()) {
      confirmUntil = millis() + 300;       // give this microphone a moment to agree before cutting the reply
    } else {
      flushSpeaker();
    }
  } else if (kind == "hazard.alert" && (event["interrupt"] | false)) {
    flushSpeaker();                        // a safety alert always cuts in
  } else if (kind == "transcript" && (event["final"] | false)) {
    Serial.printf("[%s] %s\n", event["speaker"] | "?", event["text"] | "");
  } else if (kind == "session.ended") {
    endedReason = String(event["reason"] | "");
    Serial.printf("[relay] session ended: %s\n", endedReason.length() ? endedReason.c_str() : "no reason given");
  } else if (kind == "error") {
    lastErrorText = String(event["message"] | "");
    lastErrorMs = millis();
    lastErrorFinal = looksFinal(lastErrorText);
    Serial.printf("[relay] error: %s\n", lastErrorText.c_str());
  }
}

// The assistant's voice: binary PCM16 24 kHz. Messages may split a sample, so carry an odd byte to the next one.
static void onVoice(uint8_t* payload, size_t length) {
  if (haveCarry && length) {
    uint8_t pair[2] = {carry, payload[0]};
    ringWrite(pair, 2);
    payload++; length--; haveCarry = false;
  }
  if (length & 1) { carry = payload[length - 1]; haveCarry = true; length--; }
  if (length && !ringWriteWait(payload, length)) Serial.println("[audio] playback buffer full, dropping voice");
}

static void onEvent(WStype_t type, uint8_t* payload, size_t length) {
  switch (type) {
    case WStype_CONNECTED:
      Serial.println("[link] connected");
      attempt = 0;                         // a successful connection resets the backoff
      endedReason = "";
      lastErrorFinal = false;
      setState(ST_STARTING);
      sendSessionStart();
      break;
    case WStype_TEXT:
      onText(payload, length);
      break;
    case WStype_BIN:
      onVoice(payload, length);
      break;
    case WStype_DISCONNECTED:
      ws.setReconnectInterval(0xFFFFFFFFUL);   // we decide when to come back, not the library
      linkDownWhy = (payload && length) ? String((const char*)payload).substring(0, 80) : String("closed");
      linkDown = true;
      break;
    default:
      break;
  }
}

static void startConnect() {
  Serial.printf("[link] connecting to %s://%s:%d%s\n", MAX_RELAY_TLS ? "wss" : "ws", MAX_RELAY_HOST, MAX_RELAY_PORT, MAX_RELAY_PATH);
  // Native clients send the token as a Bearer header, which keeps it out of URLs and proxy logs (docs/protocol.md).
  static String headers;
  headers = token.length() ? "Authorization: Bearer " + token : String("User-Agent: max-esp32-client");
  ws.setExtraHeaders(headers.c_str());
#if MAX_RELAY_TLS
#ifdef MAX_TLS_CA_CERT
  ws.beginSslWithCA(MAX_RELAY_HOST, MAX_RELAY_PORT, MAX_RELAY_PATH, MAX_TLS_CA_CERT);
#else
  ws.beginSSL(MAX_RELAY_HOST, MAX_RELAY_PORT, MAX_RELAY_PATH);   // certificate NOT checked; see the README, "TLS"
#endif
#else
  ws.begin(MAX_RELAY_HOST, MAX_RELAY_PORT, MAX_RELAY_PATH);
#endif
  ws.onEvent(onEvent);
  ws.enableHeartbeat(15000, 15000, 2);     // ping every 15 s, as max_device.py; a dead link often sends no close
  ws.setReconnectInterval(0);              // connect now (and only once: the disconnect handler holds it again)
  setState(ST_CONNECTING);
}

// What to do once the link is down.
static void handleLinkDown() {
  linkDown = false;
  if (state != ST_CONNECTING && state != ST_STARTING && state != ST_STREAMING) return;   // already dealt with
  Serial.printf("[link] down (%s)\n", linkDownWhy.c_str());
  flushSpeaker();
  confirmUntil = 0;
  // 4003 (voice minutes used up) and 1008 (credentials refused) are final: coming straight back would be refused the
  // same way. The relay's own reason came in the `error` event just before the close.
  if (lastErrorFinal && millis() - lastErrorMs < 3000) {
    Serial.printf("[link] the relay refused this device: %s. Not retrying; fix what it names and reset the board.\n", lastErrorText.c_str());
    setState(ST_STOPPED);
    return;
  }
  // 4001 is final for the conversation. If the relay ended it (the assistant finished, a guardrail, the time limit),
  // coming back would start one nobody asked for. After a plain idle end, sleep until the wearer speaks.
  if (endedReason == "agent" || endedReason == "guardrail" || endedReason == "max_duration") {
    Serial.printf("[link] the relay ended the conversation (%s); not reconnecting\n", endedReason.c_str());
    setState(ST_STOPPED);
  } else if (endedReason == "idle") {
    Serial.println("[link] idle; a new conversation starts when the wearer speaks");
    loudRun = 0; heardEver = false;
    setState(ST_SLEEP);
  } else {
    enterBackoff();                        // refused, dropped, timed out: all end up here
  }
}

// ---- Arduino ---------------------------------------------------------------
void setup() {
  Serial.begin(115200);
  delay(300);
  Serial.println("\nMax ESP32-S3 reference client (not yet run on hardware)");

  ringSize = psramFound() ? 512 * 1024 : 48 * 1024;   // ~10 s of voice in PSRAM, ~1 s without
  ring = (uint8_t*)(psramFound() ? ps_malloc(ringSize) : malloc(ringSize));
  if (!ring) { Serial.println("[audio] no memory for the playback buffer"); for (;;) delay(1000); }
  Serial.printf("[audio] playback buffer %u KB in %s\n", (unsigned)(ringSize / 1024), psramFound() ? "PSRAM" : "internal RAM");
  ringLock = xSemaphoreCreateMutex();
  setupI2s();
  xTaskCreatePinnedToCore(speakerTask, "speaker", 4096, NULL, 3, NULL, 1);

  Serial.printf("[wifi] connecting to %s\n", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  configTzTime("UTC0", "pool.ntp.org");    // the clock, in case a certificate check wants it
  setState(ST_FETCH);
}

void loop() {
  ws.loop();
  if (linkDown) handleLinkDown();

  // Microphone: read every frame in every state so the hardware buffer never backs up.
  if (readMicFrame()) {
    float rms = frameRms();
    observeLoudness(rms);
    if (confirmUntil) {                    // an interruption is waiting for this microphone to agree
      if (micRecentlyLoud()) { flushSpeaker(); confirmUntil = 0; }
      else if ((int32_t)(millis() - confirmUntil) > 0) confirmUntil = 0;   // the relay heard the speaker, not the wearer
    }
    if (state == ST_STREAMING && ws.isConnected()) {
      // No echo cancellation: stay deaf while the speaker plays, or the relay hears the assistant and answers it.
      bool halfDuplex = DEVICE_AEC == 0 && speakerActive();
      if (!halfDuplex) ws.sendBIN((uint8_t*)micFrame, FRAME_BYTES);   // send each frame as it is captured
    }
  } else {
    delay(1);
  }

  switch (state) {
    case ST_SLEEP:
      if (loudRun >= 3) { attempt = 0; setState(ST_FETCH); }
      break;
    case ST_BACKOFF:
      if (millis() - stateSince >= backoffWait) setState(ST_FETCH);
      break;
    case ST_FETCH: {
      if (WiFi.status() != WL_CONNECTED) {
        if (millis() - stateSince > 20000) { Serial.println("[wifi] not connected"); enterBackoff(); }
        break;
      }
      static bool wifiLogged = false;
      if (!wifiLogged) { Serial.printf("[wifi] connected, %s\n", WiFi.localIP().toString().c_str()); wifiLogged = true; }
      int got = fetchToken();              // blocks for up to 10 s; the microphone hardware buffer overwrites itself
      if (got < 0) {
        Serial.println("[token] the token URL refused this device, so this client is not retrying");
        setState(ST_STOPPED);
      } else if (got == 0) {
        enterBackoff();
      } else {
        startConnect();
      }
      break;
    }
    case ST_CONNECTING:
    case ST_STARTING:
      if (millis() - stateSince > 20000 && !linkDown) {   // never got an answer
        ws.disconnect();
        ws.setReconnectInterval(0xFFFFFFFFUL);
        linkDownWhy = "timed out";
        linkDown = true;
      }
      break;
    case ST_STREAMING:
    case ST_STOPPED:
      break;
  }
}
