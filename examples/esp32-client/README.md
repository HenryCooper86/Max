# ESP32-S3 reference client

**This sketch has not been compiled or run on hardware.** It was written against the relay's
[protocol](../../docs/protocol.md), the [audio contract](../../docs/audio/contract.md) and the library sources, and it
mirrors [`device-client/max_device.py`](../device-client/max_device.py), which is tested. Expect to fix a compile error
or a pin on the first try, and tell us what you changed.

One sketch, [`esp32-client.ino`](esp32-client.ino), written to be read. It does what every device has to do:

|                                                                  | Where in the sketch                           |
| ---------------------------------------------------------------- | --------------------------------------------- |
| **Capture**: INMP441 → 16 kHz mono PCM16, 20 ms frames, to relay | `readMicFrame`, `loop`                        |
| **Playback**: the assistant's 24 kHz voice → MAX98357A           | `onVoice`, ring buffer, `speakerTask`         |
| **Interruption**: drop queued voice when the wearer speaks       | `onText` (`status` `hearing`), `flushSpeaker` |
| **Reconnect**: backoff, a fresh token each time, stop when final | `handleLinkDown`, `backoffMs`, `fetchToken`   |

## Parts

- An **ESP32-S3** board with **PSRAM** (for example an ESP32-S3-DevKitC-1 N16R8). PSRAM holds a 512 KB playback
  buffer (about 10 s of voice). Without it the buffer is 48 KB (about 1 s) and long replies can be cut short.
- An **INMP441** I2S microphone breakout.
- A **MAX98357A** I2S amplifier breakout and a small speaker (4 to 8 ohm, 3 W or less).
- Jumper wires, a USB cable.

## Wiring

Pins are set in `config.h`. These are the defaults:

| Part      | Pin on the part | ESP32-S3 pin                                        | Macro          |
| --------- | --------------- | --------------------------------------------------- | -------------- |
| INMP441   | SCK             | GPIO 4                                              | `I2S_MIC_SCK`  |
| INMP441   | WS              | GPIO 5                                              | `I2S_MIC_WS`   |
| INMP441   | SD              | GPIO 6                                              | `I2S_MIC_SD`   |
| INMP441   | L/R             | GND                                                 | (left channel) |
| INMP441   | VDD, GND        | 3V3, GND                                            |                |
| MAX98357A | BCLK            | GPIO 15                                             | `I2S_AMP_BCLK` |
| MAX98357A | LRC             | GPIO 16                                             | `I2S_AMP_LRC`  |
| MAX98357A | DIN             | GPIO 7                                              | `I2S_AMP_DIN`  |
| MAX98357A | VIN, GND        | 5V (or 3V3), GND                                    |                |
| MAX98357A | SD, GAIN        | leave open (see the datasheet for gain and channel) |                |

Keep the microphone away from the speaker and the speaker's wires away from the microphone's.

## Set up the Arduino IDE

1. Install the **esp32** board package by Espressif (Boards Manager). Arduino-ESP32 core 2.x and 3.x both work in
   principle. The sketch uses the legacy `driver/i2s.h` API, which compiles on both; core 3.x may print a warning that
   it is deprecated. (The 3.x `ESP_I2S.h` API would be cleaner, but it could not be checked here, so it is not used.)
2. Install two libraries (Library Manager):
   - **WebSockets** by Markus Sattler (arduinoWebSockets, 2.4 or later)
   - **ArduinoJson** by Benoit Blanchon, **version 7**
3. Tools menu: Board **ESP32S3 Dev Module**, **PSRAM: OPI PSRAM** (or QSPI, to match your board), USB CDC On Boot
   **Enabled** if you read the serial monitor over the native USB port.
4. Copy `config.example.h` to `config.h` in this folder and fill it in. `config.h` is in `.gitignore`, because it holds
   your Wi-Fi password. The console's Studio (Where it runs, Microcontroller) writes it for you.
5. Open `esp32-client.ino`, press Upload, open the serial monitor at 115200 baud.

## Getting a token

The relay needs a token unless it is open (see [authentication](../../docs/protocol.md#authentication)). The sketch sends
it as `Authorization: Bearer <token>`, which keeps it out of URLs and logs.

- **Max Cloud.** Session tokens (`vst_...`) last minutes, so a board cannot hold one, and the project key must never
  go into firmware. Put a small endpoint on your own server that mints a token with the project key and answers
  `{"token": "vst_..."}`, the same one a website backend uses. Set `MAX_TOKEN_URL` to its address. Before every connect
  and reconnect the board POSTs an empty body (`content-type: application/json`, 10 s timeout) and uses the `token` of
  the reply. A 401 or 403 from your endpoint stops the board. Protect that endpoint: anyone who can call it can start
  a session on your balance. Set `MAX_TOKEN_URL_KEY` to the device key your endpoint checks (sent as
  `Authorization: Bearer <key>`), and optionally `MAX_DEVICE_ID` (sent as `x-device-id`; when `""` it is derived from the
  chip's MAC address). The key can be read by anyone holding the board, so give each device its own in production.
- **Your own relay, on a bench.** Put the relay's `RELAY_AUTH_TOKEN` in `MAX_RELAY_TOKEN`. Anyone who reads the firmware
  can read it, so this is for a bench only: never ship it in a device. In production, use session tokens and
  `MAX_TOKEN_URL`, with a token endpoint on your own server that holds `RELAY_AUTH_TOKEN`.
- An open relay (no `RELAY_AUTH_TOKEN`, no accounts): leave both empty.

## What you should see

```
Max ESP32-S3 reference client (not yet run on hardware)
[audio] playback buffer 512 KB in PSRAM
[wifi] connecting to your-wifi-name
[wifi] connected, 192.168.1.50
[token] fetched a fresh token
[link] connecting to wss://relay.example.com:443/agent
[link] connected
[state] starting
[relay] session started; bargeIn relay
[state] streaming
[user] what's the weather like
[assistant] It looks sunny this afternoon.
```

When the link drops you see `[link] down (...)` and `[link] reconnecting in 1 s`, then the wait doubles up to 30 s. A
reply is cut short on an interruption without a log line.

What it does and does not come back from, mirroring `max_device.py`:

- `session.ended` with reason `agent`, `guardrail` or `max_duration`: it stops (`[state] stopped`). After `idle` it
  sleeps until it hears speech, then starts a new conversation.
- Usage limit (close 4003) and refused credentials or a project that is not ready (close 1008 at connect): it stops and
  prints the relay's message. **One difference:** the WebSocket library does not report the close code to the sketch.
  The sketch instead reads the relay's `error` event that comes just before those closes and stops when its text names
  minutes, a balance, a token, a key or a project that is not ready (this covers Max Cloud's used-up balance and monthly
  limit messages). The relay does not send an `error` event before every 1008: a user who signed out, an expired session
  or a deleted account is closed with 1008 and no event. Those, and any refusal worded differently, are retried with
  backoff (up to 30 s between tries).
- A refused upgrade (HTTP 401, 429, 503), a dropped link, close 1011 or 1013: backoff and retry, as the Python client.

## Limits

- **No echo cancellation: half-duplex.** A bare INMP441 and MAX98357A cannot tell the speaker's sound from the
  wearer's. With `DEVICE_AEC 0` (the default) the sketch does not send the microphone while the speaker is playing, and
  for 300 ms after, and tells the relay `echoCancellation: false`. So the assistant cannot be interrupted by voice while
  it speaks: wait for it to finish. Set `DEVICE_AEC 1` only when your hardware really cancels echo; the sketch then
  keeps the microphone open and honours the relay's interruptions (`bargeIn: confirm` is checked against this
  microphone's loudness).
- **Playback backpressure.** When the playback buffer is full the sketch waits up to 2 s for the speaker to drain it
  before dropping audio, so a fast relay is slowed down by TCP instead of cut. While it waits, the microphone and the
  WebSocket pause, which is harmless on a half-duplex device.
- **Speaker.** Set `DEVICE_SPEAKER` (`sealed`, `open`, `bone` or `loudspeaker`) to say what the board speaks through. It
  is sent as `audio.speaker` in `session.start` and, with `DEVICE_AEC`, decides how the relay treats interruptions.
- **No noise suppression, gain control or wake word.** Set `NOISE_SUPPRESSION=on` on your relay for noisy places (not with the `pipeline`, `local` or `max-speech` backends: it can make recognition worse, see [configuration](../../docs/configuration.md#noise-suppression)). The
  microphone is amplified by a fixed shift (`MIC_SHIFT`, 14 by default, +12 dB over taking the top 16 bits).
- **TLS.** With `MAX_RELAY_TLS 1` the sketch connects over `wss://` but, unless you define `MAX_TLS_CA_CERT`, **does not
  check the server's certificate** (the library's `setInsecure`). That is fine on a bench and is not secure: someone on
  your network could pose as the relay and read the token. For anything real, paste your server's root certificate
  (PEM) into `config.h` as `MAX_TLS_CA_CERT`; the same certificate is used for an `https://` token URL, so concatenate
  two PEMs if the relay and the token server use different roots. The certificate expires and has to be updated by
  re-flashing. Plain `ws://` (`MAX_RELAY_TLS 0`) sends everything in the clear: a bench only.
- **Resume and tools.** It does not resume a conversation after a drop (a reconnect starts a new one), does not send
  client tools, pictures or video, and ignores the relay's other events.
- **Voice detection while asleep** is a loudness threshold, like the Python client's.
- Playback is mono 24 kHz, written to both slots of the amplifier's stereo frame, so either channel setting of the
  MAX98357A plays it.
