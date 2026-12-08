# Studio: build once, run it anywhere

Date: 2026-12-08. Status: approved scope (guide and generate; console Studio only; all four device kinds).

## Problem

The console Studio gets someone from nothing to a voice agent **on a website**, running on one of three hosted
speech-to-speech models (OpenAI Realtime, Gemini Live, Grok Voice). The relay itself does far more: Doubao,
speech-to-text → chat model → text-to-speech pipelines, fully local voice on Max Speech and Ollama, noise suppression,
phone calls, devices with their own echo cancellation. All of that is reachable only through `.env`, compose files and
long docs, and it assumes the reader already knows what STT, TTS, ASR, VAD, AEC and noise suppression mean.

Someone with no voice background should be able to say where their agent will live, and get everything they need
for that, in one place, in words they understand.

## Decisions

- **Guide and generate.** Max Cloud keeps running what it runs today. Every other choice produces finished files the
  person runs themselves. No change to the cloud data model, the relay or billing.
- **In the console Studio only.** The existing **Install** tab becomes **Where it runs** (`运行在哪`), keeping the tab id
  `install` so links, the onboarding checklist and `goTo("install")` keep working.
- **Every scenario:** website, phone app (iOS and Android), Linux board (Raspberry Pi, RDK), microcontroller (ESP32-S3),
  phone calls (Twilio, Telnyx), and your own server (online or fully offline).
- **Nothing secret is generated.** Keys and tokens are placeholders the person fills in (`<OPENAI_API_KEY>` style), and
  the page says where each comes from. The project key and model key are never put in generated files.

## What the person sees

1. **Where will your agent run?** Six cards, each one sentence and an icon: Website · Phone app · Linux board ·
   Microcontroller · Phone calls · My own server. Website is selected by default and shows the current Install content
   unchanged.
2. **Who hosts the voice?** For the device and app cards: "Max Cloud (this project, nothing to run)" or "My own server".
   Phone calls and My own server are self-hosted only, and say so.
3. **How should it listen and speak?** (self-hosted only) Three plain choices with a one-line trade-off each:
   - _Live voice_ — one model hears and answers directly. Fastest replies. OpenAI, Gemini, Grok, or Doubao (best in Chinese).
   - _Step by step_ — speech to text, then any chat model, then text to speech. Mix vendors; a little slower.
   - _On my own hardware_ — Max Speech and a local chat model (Ollama). Works offline; nothing leaves the machine.
     A **Help me choose** form asks three questions (must it work offline or keep audio private? mainly Chinese? fastest
     replies or lowest cost?) and selects a recommendation with the reason.
4. **Your hardware** (Linux board and microcontroller): plain questions, each with what it means — "Does your
   microphone remove the speaker's own sound (echo cancellation)?", "Does it remove background noise?", how many
   microphones, what kind of speaker. The answers become the device client's declaration flags, and turn on the relay's
   noise suppression when the device does not do its own.
5. **Your files.** Each output is a copyable, downloadable block with its file name: `assistant.config.json`, `.env`,
   the `docker compose` command, the device command or `config.h`, and app snippets. Then numbered steps to run them
   and a "check it works" step.
6. **Voice words, in plain language.** A collapsible glossary, linked from every term the page uses: live voice,
   pipeline, STT/ASR, TTS, chat model (LLM), turn detection (VAD), barge-in, echo cancellation (AEC), noise
   suppression (ANC/NS), wake word, local/offline, session token.

## Generated content

- **`assistant.config.json`** from the draft: `name` (assistant name), `device` (`app`, or `wearable` for boards and
  microcontrollers), `instructions`, `greeting`, `languages` (from the project language, or `["en"]`), `knowledge`
  (`{ "text": … }` when the project has knowledge), webhook `tools` (name, description, parameters, url, a
  `<WEBHOOK_SECRET>` placeholder for `secret`), and the flow as `agents` when there is one.
- **`.env`** for the chosen engine, with only the variables it needs, each with a comment: `VOICE_PROVIDER`, the
  vendor key placeholders, `ASSISTANT_CONFIG=/app/assistant.config.json`, `RELAY_AUTH_TOKEN` placeholder, `NOISE_SUPPRESSION`
  (`on` for boards and microcontrollers that do not suppress noise, `phone` for phone calls), the telephony block for
  phone calls, and the local stack block (option B of `docker-compose.local-voice.yml`) for the offline engine.
- **Run commands:** `docker compose up -d --build`, plus the local-voice file and the `ollama pull` for offline.
- **Linux board:** `pip install`, then the `examples/device-client/max_device.py` command with `--relay`, the token
  source and the hardware flags. For Max Cloud, how the board gets a session token (a small token endpoint on the
  person's server, the same as the website backend snippets).
- **Microcontroller:** a new reference client, `examples/esp32-client/` (Arduino, ESP32-S3, an I2S microphone such as
  INMP441 and an I2S amplifier such as MAX98357A), and the Studio fills its `config.h`.
- **Phone app:** the simplest path first (a WebView showing the widget page), then native Swift and Kotlin snippets
  that fetch a token from the person's backend and open the `/agent` socket, with a link to the protocol.
- **Phone calls:** the Twilio or Telnyx `.env` block and the webhook address to paste into the provider's console.

## Testing

Generators are pure functions in `src/console/studio/` with unit tests, like `install-snippets.ts`. The tab gets
component tests for choosing scenarios, the recommendation, and that no generated file contains the project key or a
saved model key. The ESP32 client cannot be compiled here (no Arduino toolchain); its README says it is a reference that
has not been run on hardware.
