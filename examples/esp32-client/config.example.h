// Copy this file to config.h (same folder as esp32-client.ino) and fill it in.
// config.h is in .gitignore: it holds your Wi-Fi password and a token.
//
// The console's Studio ("Where it runs", Microcontroller) writes this file for you.
#pragma once

// ---- Wi-Fi ------------------------------------------------------------
#define WIFI_SSID     "your-wifi-name"
#define WIFI_PASSWORD "your-wifi-password"

// ---- The relay --------------------------------------------------------
// Host name only: no "wss://", no path. Max Cloud is a wss:// relay.
#define MAX_RELAY_HOST "relay.example.com"
#define MAX_RELAY_PORT 443
#define MAX_RELAY_TLS  1          // 1: wss:// (use it for anything beyond a bench)   0: ws://
#define MAX_RELAY_PATH "/agent"

// ---- The token --------------------------------------------------------
// Give the relay one way to know the board is allowed to connect. Fill in one of the two, leave the other "".
//
// MAX_TOKEN_URL: an endpoint on YOUR server. Before every connect and reconnect the board POSTs an empty body to it
//   and uses the "token" string of the JSON reply. Use this for Max Cloud: its session tokens (vst_...) last
//   minutes, so the board cannot hold one, and your server keeps the project key. Plain http:// works on a bench.
// MAX_RELAY_TOKEN: a fixed token, e.g. your own relay's RELAY_AUTH_TOKEN for a bench. Anyone who can read the
//   firmware can read it: a bench only, never a device you ship or hand to anyone.
#define MAX_TOKEN_URL   ""        // e.g. "https://your-server.example/max-token"
#define MAX_RELAY_TOKEN ""        // e.g. "dev-token"; "" when MAX_TOKEN_URL is used or the relay is open
// MAX_TOKEN_URL_KEY: the device key your token endpoint expects, sent as "Authorization: Bearer <key>" on the token
//   POST. "" when unused. Anyone holding the board can read it: give each device its own key in production.
// MAX_DEVICE_ID: sent as "x-device-id" so usage is counted per device. "" derives it from the chip's MAC address.
#define MAX_TOKEN_URL_KEY ""
#define MAX_DEVICE_ID     ""

// ---- What your hardware does (say only what is true) -------------------
// A bare INMP441 + MAX98357A has no echo cancellation and no noise suppression: leave both 0.
// With DEVICE_AEC 0 the sketch is half-duplex: it does not send the microphone while the speaker is playing.
#define DEVICE_AEC         0      // 1: the device removes its own speaker's sound from the microphone
#define DEVICE_NS          0      // 1: the device removes background noise before sending
#define DEVICE_MICROPHONES 1      // how many microphones
// What it speaks through: "sealed" (earbuds), "open" (open headphones or a speaker by the ear), "bone", or
// "loudspeaker" (a speaker out in the room). The relay uses it, with DEVICE_AEC, to decide about interruptions.
#define DEVICE_SPEAKER     "loudspeaker"

// ---- Pins (ESP32-S3) --------------------------------------------------
#define I2S_MIC_SCK  4           // INMP441 SCK
#define I2S_MIC_WS   5           // INMP441 WS
#define I2S_MIC_SD   6           // INMP441 SD
#define I2S_AMP_BCLK 15          // MAX98357A BCLK
#define I2S_AMP_LRC  16          // MAX98357A LRC
#define I2S_AMP_DIN  7           // MAX98357A DIN

// ---- Optional ---------------------------------------------------------
// With MAX_RELAY_TLS 1 or an https:// token URL, the sketch does NOT check the server's certificate unless you
// give it the root certificate (PEM). See the README, "TLS". Uncomment and paste it between the quotes:
// #define MAX_TLS_CA_CERT "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----\n"
//
// Microphone loudness: the INMP441 is quiet. The 24-bit sample is shifted right by this many bits (16 = no gain,
// 14 = +12 dB, the default). Lower it if your speech clips, raise it if it is too faint.
// #define MIC_SHIFT 14
