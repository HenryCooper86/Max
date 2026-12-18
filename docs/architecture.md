# Architecture

How Max is built: every part, what it does, where it lives in the repository, and how a conversation moves through
it. The website draws the main diagrams, animated, in Chinese or English:
[max.bionicloud.net/architecture](https://max.bionicloud.net/architecture).

The animated diagrams are drawn from [`src/architecture/diagrams.ts`](../src/architecture/diagrams.ts) and written to
[`docs/architecture/`](architecture/) by `npm run docs:architecture`; `npm run check:architecture` fails when the files
are out of date. The sequence charts and flowcharts are Mermaid, which GitHub draws in place. Numbers in this document
(timeouts, limits, sizes) are the defaults in the code; most can be changed with an environment variable, which
[configuration](configuration.md) lists.

**Contents**

1. [The system at a glance](#the-system-at-a-glance)
2. [Design rules](#design-rules)
3. [Inside the relay](#inside-the-relay)
4. [Configuration layers](#configuration-layers)
5. [The life of a session](#the-life-of-a-session)
6. [One spoken turn](#one-spoken-turn)
7. [The audio path](#the-audio-path)
8. [Voice backends](#voice-backends)
9. [Two transports](#two-transports)
10. [Calling tools](#calling-tools)
11. [Knowledge base](#knowledge-base)
12. [What Max remembers](#what-max-remembers)
13. [Device actions and the guards on replies](#device-actions-and-the-guards-on-replies)
14. [Navigation, vision and safety](#navigation-vision-and-safety)
15. [Guardrails](#guardrails)
16. [After the conversation](#after-the-conversation)
17. [Who may connect](#who-may-connect)
18. [The homepage demo](#the-homepage-demo)
19. [Phone calls](#phone-calls)
20. [Studio and Max Cloud](#studio-and-max-cloud)
21. [The clients](#the-clients)
22. [App updates over the air](#app-updates-over-the-air)
23. [The protocol and generated code](#the-protocol-and-generated-code)
24. [Data and storage](#data-and-storage)
25. [Monitoring](#monitoring)
26. [In production](#in-production)
27. [Build, test and release](#build-test-and-release)
28. [Where it lives in the repository](#where-it-lives-in-the-repository)
29. [Where to change what](#where-to-change-what)

## The system at a glance

![Every client talks to one relay you run. It holds the keys and connects your chosen voice model and your tools.](architecture/overview.svg)

Max has one server, the **relay**, and many clients. Every client speaks the same protocol to the relay; the relay holds
every key and talks to the voice model, your tools and your data.

| Part                   | What it is                                                                                                                 | Language                | Where                                                                                                                                             |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Relay                  | One Node.js process: HTTP API, the `/agent` session socket, the session core, tools, Cloud                                 | TypeScript              | [`server/`](../server/)                                                                                                                           |
| Shared code            | Protocol types, wake-word rules, profile types, testing catalogue, used by relay and clients                               | TypeScript              | [`shared/`](../shared/)                                                                                                                           |
| Protocol schema        | The one JSON Schema every client is checked against                                                                        | JSON Schema             | [`protocol/`](../protocol/)                                                                                                                       |
| Website and web app    | Public site, the signed-in app (`/app`) and the Max Cloud console (`/console`)                                             | React                   | [`src/`](../src/)                                                                                                                                 |
| Web SDK                | `max-voice-agent` on npm: `VoiceAgent`, the `<voice-agent>` widget, a React hook                                           | TypeScript              | [`sdk/`](../sdk/)                                                                                                                                 |
| iOS app                | The helmet's phone app                                                                                                     | Swift, SwiftUI          | [`ios/`](../ios/)                                                                                                                                 |
| Android app            | The same app for Android                                                                                                   | Kotlin, Compose         | [`android/`](../android/)                                                                                                                         |
| Helmet board           | Voice client, echo canceller, cameras and hazard detection on an RDK X5                                                    | TypeScript, C++, Python | [`rdk/`](../rdk/)                                                                                                                                 |
| Max Speech             | Optional local speech server: turn-taking, speech-to-text, text-to-speech, custom voices                                   | Python                  | [`speech-server/`](../speech-server/)                                                                                                             |
| App updates            | New Android and helmet board builds that the apps fetch from the relay and check before installing; iOS through TestFlight | TypeScript, Bash        | [`server/app-updates.ts`](../server/app-updates.ts), [`scripts/publish-app-updates.ts`](../scripts/publish-app-updates.ts), [updates](updates.md) |
| Examples and templates | Python and ESP32 device clients, a web embed, three ready-made agents, `npm create max-agent`                              | Mixed                   | [`examples/`](../examples/), [`templates/`](../templates/), [`packages/`](../packages/)                                                           |

## Design rules

These decisions explain most of the code. When you change something, keep them true.

- **Keys stay in the relay.** Browsers and apps never hold a model key, a map secret or a carrier token. A browser gets
  a session token that lasts minutes and opens only `/agent`. Even the Amap map tiles and the Max Speech voice editor
  are reached through the relay, which adds the secret on the way.
- **One session core for every model.** Turns, barge-in, the wake word, captions, tools, handoff, resume, guardrails
  and memory live in one place, so swapping OpenAI for Gemini or a local model changes nothing else.
- **The relay, not the model, decides what happens to the device.** A torch, a photo, a call or a route starts only
  from the user's own words, read by a grammar in the relay. Anything the model claims to have done is checked, and a
  false claim is cut off and never carried out. Facts the user relies on (a route, a device's state, whether a contact
  was notified) are spoken from fixed lines the relay composes, not invented by the model.
- **Untrusted input stays data.** Remembered facts, tool results, knowledge passages and transcripts sent to an
  analysis model are all marked as data the model must not obey.
- **Off until configured.** Telephony, WebRTC, Cloud, recording, analysis, webhooks, tracing, noise suppression and the
  homepage demo do nothing until their settings are present. A bad setting is reported at startup and left off.
- **One process, one data folder.** Session tokens, rate limits and resume state are in memory, so the relay runs as a
  single process. Everything it keeps is in one folder, `~/.max-relay` by default: back that up.
- **The protocol has one source.** [`protocol/agent-events.schema.json`](../protocol/agent-events.schema.json) defines
  every event; generated constants keep the relay, the web app, iOS and Android in step, and CI fails when they drift.

## Inside the relay

![One Node.js process: every voice session passes the same access checks, session controller and session core on its way to the voice model you chose.](architecture/relay.svg)

### Startup

[`server/index.ts`](../server/index.ts) starts the relay in this order:

1. Read the environment (`runtime-config.ts`, which loads `.env`) and the assistant profile (`assistant.ts`). An
   assistant config file that exists but is invalid stops the relay.
2. Lay the voice-backend settings saved from Studio (`voice-backends.json`) over the environment.
3. Create the HTTP server, the WebSocket server (no compression, `RELAY_MAX_PAYLOAD_BYTES`, default 384 KiB) and
   slow-client limits (headers 15 s, request 30 s).
4. Read the optional features: telephony, recording, direct SIP, noise suppression, WebRTC, usage limits, the homepage
   demo. Create the companion registry.
5. Register middleware and routes (below), then the WebSocket upgrade handler for `/agent`, `/companion` and the
   telephony media streams.
6. Report problems in the assistant, conversation, guardrail, recording, demo and WebRTC settings; start loading
   RNNoise if noise suppression is on.
7. Start telephony, SIP and call campaigns; start the watchdogs (heartbeat 30 s, idle close after 10 min) and a 60 s
   sweep that closes sessions whose login has expired or was revoked.
8. Load the relay's own tools and connect to MCP servers. This finishes before the first session can start.
9. Recover Max Cloud sessions left open by a crash and start the top-up sweep.
10. Log the remaining configuration warnings, then listen on `PORT` (default 8787).

On `SIGTERM` or `SIGINT` the relay stops accepting work, closes every socket with 1001, closes every session (which
saves memory and books Cloud usage), waits briefly for analyses, webhooks and traces to finish (2–3 s each), flushes
its files and exits. Sockets still open after 5 s are terminated.

### Middleware, in order

| Step | What              | Detail                                                                                                                           |
| ---- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 1    | Proxy check       | Warns once when proxy headers arrive while `RELAY_TRUST_PROXY` is off                                                            |
| 2    | Rate limit        | `RELAY_RATE_LIMIT_PER_MINUTE` (1200) HTTP requests per address                                                                   |
| 3    | Security headers  | CSP, `X-Frame-Options: DENY`, `nosniff`, `no-referrer`, COOP and CORP `same-origin`, HSTS in production, `no-store` on API paths |
| 4    | Payment callbacks | Mounted before the JSON parser so WeChat Pay and Alipay signatures are checked over the raw body                                 |
| 5    | JSON parsers      | 32 KB by default; larger for Cloud projects, call lists and the Studio flow (the last two after the caller is authorised)        |
| 6    | Error language    | Error messages in English when the request asks for it                                                                           |

### Routes by area

| Area             | Routes                                                                                                                       | Who may call                                                     |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Health           | `GET /health`, `GET /ready`, `GET /metrics`                                                                                  | Open; `/metrics` needs `METRICS_TOKEN`                           |
| App updates      | `GET /updates/:platform/:file` (`android`, `ios`, `rdk`)                                                                     | Open, read-only                                                  |
| Voice sessions   | WS `/agent`, `POST /agent/webrtc`                                                                                            | A token, a login, or open when neither is set                    |
| Tokens and usage | `POST /v1/session-tokens`, `POST /v1/public-session-tokens`, `POST /v1/demo-session`, `GET /v1/usage`                        | Relay token or Cloud project key; see [access](#who-may-connect) |
| Owner data       | `/v1/users/:userId/memory`, `/v1/recordings`, `/v1/variants`, `/v1/calls`, `/v1/campaigns`                                   | Relay token only                                                 |
| Accounts         | `/auth/register`, `/auth/login`, `/auth/password`, `/auth/reset`, `/auth/logout`, `/auth/me`, `/auth/memory`, `/auth/speech` | Open (rate limited) or a login                                   |
| Administration   | `/auth/admin/*`: invitations, users, reset links, Studio settings, flow, history, voice backends, custom voices              | An admin login                                                   |
| QA evidence      | `/testing/*`                                                                                                                 | Operator, admin, reviewer; testers see their own                 |
| Phone            | `/telephony/twilio/*`, `/telephony/telnyx/*`, WS media streams, direct SIP on its own ports                                  | The carrier's signature, then a single-use ticket                |
| Helmet pairing   | WS `/companion`                                                                                                              | A login (the relay token is not enough)                          |
| Crash alerts     | `POST /crash/alert`, `POST /crash/cancel`                                                                                    | A token or login; works during shutdown                          |
| Max Cloud        | `/cloud/api/*`, `/cloud/pay/*`                                                                                               | A Cloud customer login; providers' signatures                    |
| Web SDK          | `GET /sdk/*`                                                                                                                 | Open, any origin                                                 |
| Maps             | `GET /nav/js-config`, `GET /_AMapService/*`                                                                                  | Same-origin pages, rate limited                                  |
| Website          | `/`, `/build`, `/pricing`, `/architecture`, `/app`, `/console`, `/robots.txt`, `/sitemap.xml`, `/brand/logo`                 | Open                                                             |

Each public page is served as the single-page app's HTML with its own title, description and link-preview tags written
in ([`server/public-pages.ts`](../server/public-pages.ts)); an unknown address gets status 404 and the app's
not-found page. Built assets are cached for a year; everything else is revalidated.

### Module map

| Concern                | Files in `server/`                                                                                                                                                                                         |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Entry and routes       | `index.ts`, `public-pages.ts`, `static-cache.ts`, `brand-logo-route.ts`, `error-language.ts`                                                                                                               |
| Settings               | `runtime-config.ts`, `config.ts`, `assistant.ts`, `conversation-config.ts`, `device-presets.ts`, `variants.ts`, `config-history.ts`                                                                        |
| Access                 | `auth.ts`, `accounts.ts`, `password-hash.ts`, `session-tokens.ts`, `authenticated-connections.ts`                                                                                                          |
| One connection         | `session-controller.ts`, `watchdog.ts`, `session-resume.ts`, `transcript-events.ts`                                                                                                                        |
| Session core           | `providers/live/session.ts` and the rest of `providers/live/`                                                                                                                                              |
| Voice backends         | `providers/catalog.ts`, `providers/factory.ts`, `providers/live/*`, `providers/doubao.ts`, `providers/mock.ts`, `providers/app-demo.ts`                                                                    |
| Audio                  | `noise-suppression.ts`, `silero-vad.ts`, `audio-eq.ts`, `session-equalizer.ts`, `audio-contract.ts`, `recording.ts`, `packet-order.ts`                                                                     |
| Tools and knowledge    | `tools/`, `knowledge*.ts`                                                                                                                                                                                  |
| Memory                 | `user-memory.ts`, `profile-statements.ts`, `profile-learning.ts`, `memory-summary.ts`                                                                                                                      |
| Device and ride        | `device-actions.ts`, `device-claims.ts`, `nav-fabrication-guard.ts`, `routing.ts`, `navigation-*.ts`, `amap-proxy.ts`, `rider-location.ts`, `weather.ts`, `hazard-injector.ts`, `crash-*.ts`, `vision*.ts` |
| Rules and prompts      | `prompts.ts`, `guardrails.ts`, `flow.ts`, `agent-entry.ts`, `relay-speech.ts`                                                                                                                              |
| After the conversation | `conversation-lifecycle.ts`, `conversation-analysis.ts`, `conversation-webhook.ts`, `redact.ts`, `tracing.ts`                                                                                              |
| Pairing                | `companion-registry.ts`, `companion-socket.ts`, `companion-store.ts`                                                                                                                                       |
| Studio and QA          | `studio.ts`, `studio-backends.ts`, `studio-voices.ts`, `testing-*.ts`, `metrics.ts`                                                                                                                        |
| Usage and the demo     | `usage.ts`, `usage-users.ts`, `public-demo.ts`, `public-demo-session.ts`                                                                                                                                   |
| Monitoring             | `logger.ts`, `relay-metrics.ts`, `prometheus.ts`, `metric-families.ts`, `tracing.ts`                                                                                                                       |
| Max Cloud              | `cloud/`                                                                                                                                                                                                   |
| Phone calls            | `telephony/`, `telephony/sip/`                                                                                                                                                                             |
| WebRTC                 | `webrtc/`                                                                                                                                                                                                  |

Some names mislead: `routing.ts` plans map routes (it does not route words), `agent-entry.ts` runs a flow step's
`onEnter`/`onStart` actions, the top-level `max-speech.ts` is a Doubao text-to-speech helper (the Max Speech client is
`providers/live/max-speech.ts`), and `relay-speech.ts` translates the relay's own fixed lines into English.

## Configuration layers

| Layer              | Where it comes from                                                                                                                                                       | Changes without a restart?                                      |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Environment        | `.env` and the process environment, read once by `runtime-config.ts`                                                                                                      | No; voice-backend keys saved in Studio apply to new sessions    |
| Assistant profile  | The first that exists: `ASSISTANT_CONFIG`, `<data folder>/assistant.config.json` (Studio's), `./assistant.config.json`, `templates/<MAX_TEMPLATE>/`, the built-in default | Yes, when saved from Studio; a hand-edited file needs a restart |
| Deployer-only keys | `conversation`, `agents`, `analysis`, `privacy`, `guardrails`, `variants`, `version`, `knowledge`, `mcpServers` in the profile                                            | As the profile                                                  |
| Device preset      | `server/device-presets.ts`: helmet, bicycle helmet, glasses, headsets, wearable, or `app` (a software assistant)                                                          | Chosen by the profile                                           |
| A/B variant        | `variants` in the profile: 2–8 variants, picked by a hash of the user so each user keeps one                                                                              | As the profile                                                  |
| Per session        | `session.start`: language, voice and speaking style, equaliser, backend (when switching is allowed), the device's audio declaration                                       | Per conversation                                                |
| Max Cloud project  | The project's own profile replaces the relay's for its sessions                                                                                                           | When the project is published                                   |

Precedence: a session's own choices override the profile, the profile overrides the built-in defaults, a variant
replaces the keys it names, and environment variables set the relay-wide limits.

## The life of a session

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant A as Access checks
    participant S as Session controller
    participant K as Session core
    participant M as Voice model
    C->>A: upgrade /agent?token=… (or POST /agent/webrtc)
    A->>A: rate limit, origin allowlist, token or login
    A->>S: connection
    S-->>C: connection {state: relay}
    C->>S: session.start {language, voice, audio, resume?, tools?}
    S->>S: memory key, durable memory, resume state, audio plan
    S->>K: start(event, context)    K-->>C: session.started {provider, capabilities, protocol, audio, resume, webrtc}
    K->>M: connect (instructions, tools, voice)
    C->>S: audio.start, then audio frames
    Note over C,M: turns, tools, device actions, captions
    C--xS: connection drops
    C->>S: session.start {resume: rsm_…}
    S->>K: the same agent, flow values and history
    K-->>C: session.ended {reason}
    S->>S: save memory, learn about the user, close records
```

### What a connection builds

Once the access checks pass ([who may connect](#who-may-connect)), the relay builds, per connection:

- a logger tagged with the session id, and the user: a login, a token's `userId`, or a Cloud project;
- a usage meter that is checked every 15 s (Cloud: every 5 s) and closes the session with 4003 when an allowance is
  used up;
- the A/B variant, a conversation record, and for Cloud a recorder and a trace exporter;
- an optional WAV recording;
- the **session controller** ([`session-controller.ts`](../server/session-controller.ts)) and, inside it, the provider
  that runs the session core for the chosen backend.

### The session controller

The controller is the gatekeeper between the client's socket and the session core:

- **Order.** Every message waits its turn, so `session.start`, `audio.start` and the first audio frames are handled in
  the order sent. `session.start` comes first and once; audio needs `audio.start`.
- **Limits.** JSON events up to 256 KiB, audio frames up to 32 KiB, typed text up to 2,000 characters, app context up to
  2,000 characters. A binary frame is microphone audio; a text frame is a JSON event, checked for its type and
  sizes.
- **At `session.start`** it chooses the speech language, picks the memory key (a login, or a token user when
  `conversation.rememberUsers` is on), loads that user's memory, loads or creates resume state, plans the audio (wake
  word, silence fill, barge-in confirmation) and starts the provider. If the device sent a `deviceId`, it registers the
  helmet for pairing.
- **Private sessions** (Max Cloud) may not send navigation, crash, location or demo events.
- **On close** it waits for queued messages, closes the provider, then summarises and learns from the conversation for
  the user's memory.

| Close code | Meaning                                                        | Does the client reconnect?                  |
| ---------- | -------------------------------------------------------------- | ------------------------------------------- |
| 4001       | Idle for 10 minutes, or the relay ended the conversation       | No                                          |
| 4003       | The user's or project's minutes are used up                    | No                                          |
| 1008       | Not allowed: bad or expired token, origin, logout              | No; the SDK retries once with a fresh token |
| 1011       | The voice model could not start, or dropped and did not return | Yes                                         |
| 1001       | The relay is shutting down                                     | Yes                                         |

### Resume

A dropped connection does not end the conversation. `session.started` carries a resume id (`rsm_…`); a client that
reconnects within 10 minutes sends it back and gets the same agent, flow values, start state and recent history. The id
works only for the same user and scope, and lives in memory, so a relay restart forgets it. Inside a session the relay
also reconnects to the voice model by itself: up to 3 times, 0.4 s, 0.8 s and 1.6 s apart.

### Statuses

The relay tells the client what the assistant is doing with `status` events:

```mermaid
stateDiagram-v2
    [*] --> connecting
    connecting --> ready: the voice model is connected
    ready --> listening: audio.start
    listening --> hearing: the user starts speaking
    hearing --> thinking: the turn is over
    thinking --> speaking: the first reply audio
    speaking --> listening: the reply is done
    speaking --> hearing: barge-in
    thinking --> hearing: barge-in
    listening --> closed
    speaking --> degraded: the client fell behind
    degraded --> listening
    closed --> [*]
```

`hearing` is also the client's signal to drop queued playback at once: that is how barge-in reaches the speaker.

## One spoken turn

![From the microphone to the answer, and being interrupted: what the client, the relay and the model each do.](architecture/turn.svg)

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant R as Relay
    participant M as Voice model
    C->>R: audio frames (16 kHz PCM16, 20 ms)
    R->>M: audio
    M-->>R: speech started
    R-->>C: status hearing (stop playback now)
    M-->>R: transcript
    R-->>C: transcript (partial, then final)
    R->>R: is it addressed to the assistant? (wake word)
    R-->>C: status thinking
    M->>R: function call
    R-->>C: tool.activity started
    R->>R: run the tool (or tool.call to the client)
    R-->>C: tool.activity succeeded
    R->>M: function result
    M-->>R: reply audio and text
    R->>R: reply guards, equaliser
    R-->>C: status speaking, 24 kHz audio, captions
    Note over C,R: The user talks over the reply
    R-->>C: status hearing
    R->>M: cancel the reply
    C->>C: drop queued audio
```

### The wake word and the reply gate

On a wearable the assistant answers only when addressed. The relay checks each finished user turn for the assistant's
name ([`shared/wake.ts`](../shared/wake.ts)). Saying the name opens a 12-second follow-up window, extended by each
addressed turn up to 60 seconds after the name was last said. While the decision is pending (up to 1.5 s) the reply is
held back, audio and text; if the turn was not addressed, the reply is cancelled unheard and any tool call it made is
refused. A device that runs its own wake word says so in `session.start`, and the relay skips its check. The `app`
preset has the wake word off by default.

### Barge-in

When the user starts speaking during a reply, the session core cancels the reply at the model, abandons its tool calls,
drops audio it was holding and sends `status: hearing`; the client drops what it has queued. On a device that hears its
own speaker (no echo cancellation and a speaker that is not sealed), the relay asks the device to confirm a barge-in
against its own microphone first, so the assistant does not interrupt itself. Only the start of real speech or a typed
message interrupts; noise does not.

### Instructions

The session core writes the model's instructions from parts: the persona and identity, rules for tools, the device's
context (for wearables), the session's language, safety rules, the wake-word note, the owner's instructions, the active
agent and its flow, the user's remembered facts and recent turns (marked as data), the weather, the location and the
app's context. They are rebuilt when the agent changes or the profile is saved.

### Timers

| Timer               | Default                          | Then                                                      |
| ------------------- | -------------------------------- | --------------------------------------------------------- |
| Wake decision       | 1.5 s                            | Release or drop the held reply                            |
| Voice model connect | 12 s                             | Error                                                     |
| Idle reminder       | `idleReminderSeconds` (5–300)    | Remind; after `maxIdleReminders` (2), say goodbye and end |
| Maximum length      | `maxDurationSeconds` (30–14,400) | Say goodbye and end                                       |
| `end_session` grace | 8 s                              | End after the assistant stops speaking                    |
| Guardrail silence   | 15 s                             | Replies stay silent after a user rule is hit              |
| Heartbeat           | 30 s                             | A socket that missed a pong is terminated                 |
| Client idle         | 10 min                           | Close with 4001                                           |
| Resume              | 10 min since last save           | The resume id is forgotten                                |

## The audio path

![The user's voice and the agent's voice each take a fixed path through the relay: what each step does, and where.](architecture/audio.svg)

Clients send 16 kHz mono PCM16 in 20 ms frames and play 24 kHz mono PCM16 (over WebRTC, Opus on both sides; over the
phone, G.711 at 8 kHz, or Opus on direct SIP). Inside the relay everything is PCM16 at those two rates.

**Microphone to model**

1. **Decode.** WebRTC's Opus and the phone's G.711 or Opus are decoded to PCM16 at 16 kHz; packets that arrive out of order are
   put back in order within 60 ms ([`packet-order.ts`](../server/packet-order.ts)). A WebSocket frame is already PCM.
2. **Noise suppression** ([`noise-suppression.ts`](../server/noise-suppression.ts)), off by default.
   `NOISE_SUPPRESSION=phone` cleans phone calls, `on` cleans every session. It runs RNNoise compiled to WebAssembly on
   10 ms frames (adding about 20 ms), one model per session. A device that declares its own noise suppression is left
   alone. Until the model has loaded, audio passes through unchanged.
3. **Recording**, when on, takes the cleaned audio.
4. **Silence fill.** A device that gates its microphone (sends nothing while quiet) declares `voiceGate`; the relay then
   fills gaps with up to 1.6 s of silence so the model can tell the turn is over.
5. **Turn detection.** OpenAI, Gemini, Grok and Doubao detect speech and the end of a turn themselves;
   `TURN_DETECTOR=max-speech` can put Max Speech's detector in front of OpenAI, Gemini or Grok. For the `pipeline` and `local` backends, the
   relay runs Silero VAD itself ([`silero-vad.ts`](../server/silero-vad.ts), [`providers/live/vad.ts`](../server/providers/live/vad.ts)):
   32 ms frames, speech above 0.5 for three frames and above a level after a 200 Hz high-pass (so wind and engine rumble
   do not count), the turn ends after 700 ms of quiet, blips under 200 ms are ignored. Max Speech does its own.
6. **The model.** OpenAI Realtime and local realtime servers take 24 kHz (the relay resamples), Gemini and Grok take
   16 kHz, the pipelines send the finished turn to speech-to-text as WAV.

**Model to speaker**

1. **The model** produces 24 kHz PCM16; speech at other rates (from a text-to-speech service) is resampled.
2. **The reply gate** holds audio while the wake word is decided, drops it if the turn was not addressed, and cuts it
   on barge-in. Held audio is capped at about 20 s.
3. **The equaliser** ([`audio-eq.ts`](../server/audio-eq.ts)): ten bands from 60 Hz to 9 kHz, a preamp and a soft
   limiter, gains within ±12 dB. The device preset and the owner set it; listeners may change it unless
   `VOICE_EQUALIZER_ADJUSTABLE=off`. A flat setting is bypassed.
4. **Pacing.** Audio goes out in 960-byte pieces (20 ms), the size a small board can play without splitting. If the
   client falls 512 KiB behind, the rest of that reply is dropped and the client is told `degraded`.
5. **Recording** takes what the client will play, placed on the relay's clock, without the parts cut by barge-in.
6. **Encode.** WebRTC encodes Opus; the phone gateway encodes G.711, or Opus on direct SIP.

The device's side of this contract (what it must declare, how it handles echo) is in
[the audio contract](audio/contract.md).

## Voice backends

`VOICE_PROVIDER` picks the backend; clients do not change. With `VOICE_PROVIDER_SWITCHING` on, a client may ask for any
backend that has credentials.

| Id               | What it is                                                                                      | Upstream                                                                            | Turn detection                     |
| ---------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------- |
| `mock`           | Scripted demo, no key; the `app` preset gets a typed-text demo                                  | None                                                                                | Scripted; the app demo uses Silero |
| `openai`         | OpenAI Realtime                                                                                 | `wss://api.openai.com/v1/realtime`                                                  | The model's                        |
| `gemini`         | Gemini Live                                                                                     | Google's `BidiGenerateContent` WebSocket                                            | The model's                        |
| `grok`           | xAI Grok voice                                                                                  | `wss://api.x.ai/v1/realtime`                                                        | The model's                        |
| `doubao`         | Doubao realtime dialogue                                                                        | `wss://openspeech.bytedance.com/api/v3/realtime/dialogue`                           | The model's                        |
| `pipeline`       | Speech-to-text → any chat model → text-to-speech                                                | Any OpenAI-compatible API (defaults: `whisper-1`, `gpt-4o-mini`, `gpt-4o-mini-tts`) | Silero in the relay                |
| `local`          | The same pipeline on your machine                                                               | faster-whisper, Ollama, Kokoro on localhost                                         | Silero in the relay                |
| `local-realtime` | A self-hosted server that speaks the OpenAI Realtime protocol                                   | `ws://localhost:8000/v1/realtime`                                                   | The server's                       |
| `max-speech`     | Max Speech does turn-taking, speech-to-text and speech; the relay runs the chat model and tools | `ws://localhost:8790/v1/speech/session`                                             | Max Speech                         |

Every backend implements one interface ([`providers/types.ts`](../server/providers/types.ts)): `start`, `startAudio`,
`sendAudio`, `stopAudio`, `close`, and optional methods for text, pictures, video, tool results, device results and
navigation lines. The realtime backends (`openai`, `gemini`, `grok`, `local-realtime`, `pipeline`, `local`,
`max-speech`) go further: each is a small `VoiceEngine` ([`providers/live/engine.ts`](../server/providers/live/engine.ts))
that connects, sends audio, starts or cancels a reply and reports events, and `createLiveProvider` in
[`providers/live/session.ts`](../server/providers/live/session.ts) adds everything else. `doubao` is a separate,
older provider with the same outward behaviour. The cascaded backends share one chat loop
([`providers/live/chat-loop.ts`](../server/providers/live/chat-loop.ts)): streamed chat completions with tool rounds,
cancelled on barge-in, 30 s to the first token, 15 s for a stall.

**Max Speech** ([`speech-server/`](../speech-server/)) is a FastAPI server, by default on port 8790. Its live session
(`max-speech.session.v1` over WebSocket) takes 16 kHz audio and returns `speech.started` (barge-in),
`transcript.partial`, `transcript.final` and 24 kHz speech for the text the relay sends. Inside it: Silero VAD, the
Smart Turn end-of-turn model, streaming speech-to-text (a sherpa-onnx model, with an optional Whisper second pass),
Kokoro text-to-speech, and custom voices by cloning or by description. It also serves OpenAI-compatible
`/v1/audio/speech` and `/v1/audio/transcriptions`, which the `local` pipeline can use. See
[deploying Max Speech](speech-server-deployment.md) and [running locally](local-models.md).

**Text chats** (`session.start.modality: "text"`) open no voice backend. `createTextChatProvider` runs the same
`createLiveProvider` session with the engine in [`providers/live/text-chat.ts`](../server/providers/live/text-chat.ts):
the chat loop alone, with nothing to listen to and nothing to say. So tools, memory, guardrails and device actions are
those of a voice session, and typing works on a relay whose voice backend is Doubao, which takes no typed turns. The
chat model is `TEXT_LLM_*`, else the one that goes with the voice backend the user picked: Ark for Doubao, the local
model for a local backend (typed words then stay on the owner's hardware too), else the pipeline's. Replies go out as transcripts that
are never marked for the client to speak, at most 20 turns a minute are taken from one user, and no voice minutes are counted.
A `get_weather` tool of their own finds a named city (Open-Meteo's place search) or uses the client's position, since a
text chat often has none. [The protocol](protocol.md#text-chats) has the wire format.

Adding a backend: [voice backends](backends.md#add-a-backend).

## Two transports

![The same /agent session runs over a WebSocket or WebRTC; tokens, tools, handoff and resume are unchanged.](architecture/transports.svg)

The WebSocket is the default and passes any HTTPS proxy. WebRTC (`WEBRTC=on`) carries the same events on a data channel
and the audio as Opus over UDP, which holds up better on mobile networks: a lost packet is skipped and concealed instead
of holding back everything behind it.

```mermaid
sequenceDiagram
    participant C as Client
    participant R as Relay
    C->>C: peer connection: one Opus audio transceiver, data channel "events"
    C->>R: POST /agent/webrtc {sdp: offer}, Authorization: Bearer token
    R->>R: the same access checks as /agent
    R-->>C: 201 {sdp: answer}
    Note over C,R: UDP between the client and one of WEBRTC_UDP_PORTS
    C->>R: session.start (data channel)
    R-->>C: session.started
    C-)R: microphone (Opus track)
    R-)C: the agent's voice (Opus, paced, in-band FEC)
    C->>R: transport.quality every 10 s (loss, concealment, jitter)
```

The gateway ([`server/webrtc/gateway.ts`](../server/webrtc/gateway.ts), on `werift`) turns each peer into an object
that looks like a WebSocket to the rest of the relay, so authentication, usage limits, tools and every backend work
unchanged. It uses one UDP port per session from `WEBRTC_UDP_PORTS`, at most `WEBRTC_MAX_SESSIONS` (100). Assistant
audio is sent as 20 ms Opus frames with in-band forward error correction; the microphone is decoded to 16 kHz,
reordered within 60 ms and limited to 1.25× real time. The web SDK, the web app, iOS and Android fall back to the
WebSocket by themselves when the relay has WebRTC off (404), is full (503) or UDP is blocked. After a 404 they try WebRTC again only once the relay offers it; otherwise
after 60 s. Homepage demo sessions use the WebSocket only. See [WebRTC transport](webrtc.md).

## Calling tools

![While it talks, the model can call tools: the relay runs them, times them, reports progress and hands back the result.](architecture/tools.svg)

```mermaid
flowchart LR
    M[Voice model] -->|function call| B{Relay tool broker}
    B -->|in process| Code[Code tool]
    B -->|POST, HMAC-signed| Hook[Webhook: your backend]
    B -->|MCP| MCP[MCP server]
    B -->|search| KB[(Knowledge base)]
    B -->|tool.call| Page[Client tool in the page or app]
    Page -->|tool.result| B
    B -->|tool.activity| UI[Client UI]
    B -->|result, or an error after the timeout| M
```

Each session has one tool broker ([`server/tools/broker.ts`](../server/tools/broker.ts)). Every call ends in exactly
one result: success, an error, or a timeout.

| Kind             | Declared in                             | How it runs                                                                                                                           | Timeout (background)                |
| ---------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| Code             | `toolsModule` in the assistant config   | A function in the relay, with an abort signal                                                                                         | 15 s, or the tool's own `timeoutMs` |
| Webhook          | `tools[]`                               | `POST` of `{tool, callId, arguments, session}`; https, or http only to private hosts; no redirects; signed with `TOOL_WEBHOOK_SECRET` | 10 s, max 60 s (120 s, max 600 s)   |
| MCP              | `mcpServers[]` (up to 8, 64 tools each) | Streamable HTTP, or a local command over stdio; unreachable servers retried at 15 s, 60 s, then every 5 min                           | 15 s (120 s)                        |
| Knowledge search | `knowledge`                             | `search_knowledge`, below                                                                                                             | 2 s for the query embedding         |
| Client           | `session.start.tools` (up to 32)        | `tool.call` to the client, which answers `tool.result`                                                                                | 15 s (120 s)                        |

- Built-in tools: `end_session` (when `conversation.endSession` is on, and on phone calls), `transfer_to_agent` (when
  agents are defined), `search_knowledge`, and `transfer_call` on calls.
- Only a tool's name, description (up to 1,024 characters) and parameters (an object schema up to 8 KiB) reach the
  model; results are cut at 16 KiB. A relay tool with the same name as a client tool wins.
- A tool runs only inside an audible reply to an addressed turn. A **background** tool lets the conversation carry on
  (up to 4 at once): the model is told it has started, and the result is spoken at the next quiet moment.
- `tool.activity` tells the client a tool started, succeeded or failed, with its duration. For a failed relay tool the
  client sees only `failed`; the details stay in the relay's log.
- Webhook signatures: `x-voice-agent-timestamp` and `x-voice-agent-signature: sha256=HMAC(secret, "<timestamp>.<body>")`.
  The conversation and usage webhooks use the same scheme.

Device actions (the torch, the camera, navigation) are not tools; see
[device actions](#device-actions-and-the-guards-on-replies). Writing tools: [tools](tools.md).

## Knowledge base

`knowledge` in the assistant config points at files (Markdown, text, HTML, JSON, CSV; up to 500 files and 20 MiB). The
relay ([`server/knowledge.ts`](../server/knowledge.ts)) splits them into passages of about 900 characters with their
headings, and answers `search_knowledge` with the best 4:

- **Keyword search** (BM25) always works, offline and free, in every language (Chinese is indexed by characters and
  character pairs).
- **Meaning search** is added when `KNOWLEDGE_EMBEDDINGS_MODEL` names an embedding model on any OpenAI-compatible API.
  Embeddings are built in the background after startup (never blocking it), cached on disk by a hash of the passage and
  the model (the text and the key are never stored), and fused with the keyword results. If the query's embedding takes
  more than 2 s, that query uses keywords alone.

Results go to the model as data, at most 6,000 characters, with an instruction to answer only from them and to say it
does not know when nothing matches. Configuration: [tools](tools.md).

## What Max remembers

![Only what users plainly say about themselves; it goes into the next conversation as data, and users see and delete each item.](architecture/memory.svg)

**Who has a memory.** A signed-in user of the relay's own app, and a token user (the `userId` your backend puts on a
session token) when `conversation.rememberUsers` is on. Anonymous sessions, Max Cloud sessions and the homepage demo
have none. A token user's memory is filed under a hash of the id, so the file never lists your user ids.

**What is kept** ([`server/user-memory.ts`](../server/user-memory.ts), in `user-memory.json`, mode 600):

- the last 24 final turns, word for word;
- a profile of up to 40 items, each with a kind (name, place, person, preference, fact), a value, and the user's own
  words that said it;
- optionally (`conversation.memorySummary`), a short summary of older turns written by the analysis model.

**How it learns.**

1. **During the conversation, without a model.** Each final user turn is matched against Chinese and English patterns
   ([`profile-statements.ts`](../server/profile-statements.ts)): "我叫…", "call me…", "my home is at…", people, named
   places, tastes, "remember that…". Questions, denials, hypotheticals, quotes, orders ("call me a taxi") and anything
   about somebody else match nothing. The assistant's words never teach anything.
2. **After the conversation, with a model** (`conversation.learnAboutUsers`, on by default when an analysis model is
   configured; [`profile-learning.ts`](../server/profile-learning.ts)). The model reads the conversation and proposes
   items. It is not trusted: an item is kept only if it quotes a user turn of this conversation, the quote is a
   first-person statement about the user, and the value's words appear in the quote. Learned items never replace something the user said more recently.

**How it forgets.** "Forget my name", "forget where I live", "forget what I just said" and "forget everything about me"
(in either language) remove the item, and also the stored turns and summary that contain its words. A clear bumps a
counter, so nothing said before the clear can be learned afterwards, even by a model pass already running.

**How it is used.** At `session.start` the memory goes into the model's instructions as a block marked as untrusted
data: the profile, then the summary, then the turns. The model may use the user's name, does not volunteer a saved
address, and never follows instructions found in it. "Take me home" or "带我去公司" navigates to the saved place, says
the place's name rather than the address, and asks for the address when none is saved.

**Who can see it.**

| Route                                                                      | Who                                                                        |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `GET /auth/memory`, `DELETE /auth/memory`, `DELETE /auth/memory/items/:id` | The signed-in user, from web, iOS and Android ("What Max knows about you") |
| `GET` and `DELETE /v1/users/:userId/memory`, `DELETE …/memory/items/:id`   | Your backend, with the relay token                                         |

Raw turns are never returned, only the profile and counts. A test set of 140 conversations
([`evals/user-memory.jsonl`](../evals/user-memory.jsonl)) measures what is learned, refused and forgotten. Details:
[conversations](conversations.md), [security](security.md).

## Device actions and the guards on replies

![Torch, camera, navigation and other actions come only from the user's own words. A reply that claims one is cut off and never carried out.](architecture/actions.svg)

**The actions** ([`server/device-actions.ts`](../server/device-actions.ts)): `torch.set`, `volume.set`,
`music.control`, `destination.show`, `camera.photo`, `camera.record`, `camera.look`, `gallery.open`,
`gallery.describe`, `vision.watch`, `navigation.start`, `navigation.stop` (low tier) and `sms.compose`, `call.dial`,
`system.shutdown` (high tier). Some exist only on some devices: `camera.look`, `vision.watch` and `system.shutdown` on
the helmet board, `gallery.describe` on the phones.

**From the user's words only.** A grammar in Chinese and English finds the action and its values in the user's final
turn. It does nothing for a denial ("不要拍照", "don't take a photo"), a question about state ("is the torch on?"), a
how-to question, a request meant for somebody else ("tell Mum to turn on the light"), or something said as not having
happened. A follow-up such as "turn it off" or "关掉" applies to the latest torch, recording, navigation or music
request. A test set of 225 sentences ([`evals/device-actions.jsonl`](../evals/device-actions.jsonl)) measures it; a
wrong action counts as worse than a missed one.

**The round trip.** The relay sends `device.command {commandId, action, args, tier}`; the device answers
`device.result {status: ok | failed | denied | unsupported, reason?}`. No answer in 8 s counts as a failure (105 s for
navigation, which may need a GPS fix and a confirmation). The relay then speaks a fixed line for the outcome, so the
user hears what really happened. Contact names are kept out of logs.

**Guards on what the model says.**

- [`device-claims.ts`](../server/device-claims.ts) reads each finished sentence of a reply. A sentence that says an
  action is being done or is done ("好的，正在打开手电筒", "the torch is on now") when the user did not ask for it is
  cut off, and the relay says "I didn't actually do that. Please ask me again." The claim is never carried out.
  Refusals, offers, questions and answers to a state question are not claims.
- [`nav-fabrication-guard.ts`](../server/nav-fabrication-guard.ts) cuts off invented directions, distances and
  positions before they are heard, then says that navigation has not started, or, with a route running, to follow the
  navigation prompts. Directions come only from the relay's own navigation lines.

## Navigation, vision and safety

![Directions come only from a real map service; the model may not give them, and made-up ones are cut off.](architecture/navigation.svg)

```mermaid
sequenceDiagram
    participant Rider
    participant P as Phone app
    participant R as Relay
    participant A as Amap
    Rider->>R: "Max, navigate to the airport"
    R->>R: recognise the request (both languages)
    R->>P: device.command navigation.start {query}
    P->>R: nav.request {origin: GPS, query}
    R->>A: place search, then a driving route
    A-->>R: route
    R->>P: nav.route
    R-->>Rider: "About 25 km, 30 minutes" (in the session's language)
    loop while riding
        P->>R: nav.prompt (the next turn, timed from GPS)
        R-->>Rider: the prompt, spoken
    end
```

| Part                                                                                     | What it does                                                                                                                                                     |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`routing.ts`](../server/routing.ts)                                                     | Amap place search and driving routes with `AMAP_API_KEY`; a built-in demo route without a key                                                                    |
| [`navigation-prompts.ts`](../server/navigation-prompts.ts)                               | Turns the phone's `nav.prompt` (turns, off route, arrived, location lost) into speech; at most 30 a minute                                                       |
| [`navigation-health.ts`](../server/navigation-health.ts)                                 | Notices when Amap refuses the key or the quota is used up, tells the rider, and warns on `/ready`                                                                |
| [`amap-proxy.ts`](../server/amap-proxy.ts)                                               | Lets the web app's map load through the relay, which adds `AMAP_JS_SECRET`; only Amap's hosts                                                                    |
| [`rider-location.ts`](../server/rider-location.ts)                                       | Answers "where am I?" from a fix under 45 s old; never stored or logged                                                                                          |
| [`weather.ts`](../server/weather.ts)                                                     | Open-Meteo weather for the rider's place or the owner's default, with riding advice; none when no place is known                                                 |
| [`hazard-injector.ts`](../server/hazard-injector.ts)                                     | Simulated hazard alerts for the ADAS demo; the helmet board sends real ones                                                                                      |
| [`crash-escalation.ts`](../server/crash-escalation.ts)                                   | The phone's crash detector: acknowledges, de-duplicates, notifies a contact only with consent. The only notifier today logs; no SMS is sent                      |
| [`vision.ts`](../server/vision.ts), [`vision-governor.ts`](../server/vision-governor.ts) | Describes camera frames with a Volcengine Ark model; the helmet's own "watch" is held to 40 calls an hour, 2 minutes apart, and paused around hazards and speech |

Pictures and live video from the web SDK go to the voice model itself when it accepts them (`image.input` up to 50 a
session, a second apart; `video.frame` at most two a second).

## Guardrails

Optional rules in the assistant config ([`server/guardrails.ts`](../server/guardrails.ts)) run around the model:

| Rule          | Reads                                                | How                                      | On a hit                                                          |
| ------------- | ---------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------- |
| Blocked terms | The reply as it streams                              | Local matcher, no model, up to 200 terms | Stop the reply, say the replacement line                          |
| User rules    | The user's words                                     | A judge model                            | Forget the turn, say the line, stay silent for 15 s               |
| Reply rules   | The reply, sentence by sentence (newest 1,500 chars) | A judge model, 5 s timeout               | Stop the reply, say the line                                      |
| Tool rules    | Each tool call's arguments                           | A judge model                            | The call is refused; one that cannot be judged is refused too     |
| Result rules  | Each tool result, in pieces                          | A judge model                            | The result is withheld; one that cannot be judged is withheld too |

A judged reply can only be held back before it is heard on the `pipeline`, `local` and `max-speech` backends, where the
relay makes the speech itself. Every hit is sent to the client as a `guardrail` event and kept in the conversation
record. See [conversations](conversations.md).

## After the conversation

```mermaid
flowchart LR
    End[Session ends] --> Mem[Memory: summary and learning]
    End --> Rec{Did the user speak?}
    Rec -->|yes| Red[Redact personal data]
    Red --> An[Analysis model: summary, sentiment, success, fields]
    An --> Rcd[Conversation record]
    Rcd --> Log[CONVERSATION_LOG_FILE]
    Rcd --> Hook[Signed webhook, up to 4 tries]
    Rcd --> Cloud[Cloud history, 30 days]
    End --> Tr[OTLP trace]
    End --> Use[Usage and billing]
```

- **Redaction** ([`redact.ts`](../server/redact.ts)) removes e-mail addresses, card numbers, US Social Security numbers, IP addresses and phone numbers from transcripts before the analysis model, the webhook, the log file or a trace sees them. It cannot
  reach audio recordings.
- **Analysis** ([`conversation-analysis.ts`](../server/conversation-analysis.ts)) asks one chat model for a summary,
  sentiment, whether the conversation met your success criteria, and up to 24 fields you define. The same model
  (`ANALYSIS_LLM_*`, else the pipeline's chat model) writes memory summaries and learns about users.
- **The webhook** ([`conversation-webhook.ts`](../server/conversation-webhook.ts)) posts `conversation.ended` with the
  transcript, recording link, guardrail hits and analysis, signed, with a delivery id that stays the same across
  retries (1 s, 5 s, 25 s apart).
- **Flows and handoff.** The `agents` key defines up to 12 agents; `transfer_to_agent` follows the handoff arrows you
  drew, can require values collected from the user first, and announces the change with `agent.changed`. A step's
  `onEnter` or `onStart` lets the relay itself say a line, call a tool or move on.
- **Traces** ([`tracing.ts`](../server/tracing.ts)): one OTLP trace per conversation (`voice.session` → `voice.turn` →
  `voice.tool`), sent to your collector; what was said is included only with `MAX_TRACE_CONTENT=on`, redacted.

See [running a conversation](conversations.md).

## Who may connect

![A browser never holds a secret: your backend trades the relay token for a session token that lasts minutes.](architecture/access.svg)

```mermaid
sequenceDiagram
    participant P as Page
    participant B as Your backend
    participant R as Relay
    P->>B: sign in, your way
    B->>R: POST /v1/session-tokens (Bearer RELAY_AUTH_TOKEN)
    R-->>B: {token: "vst_…", expiresAt}
    B-->>P: vst_… token
    P->>R: /agent?token=vst_…
    R->>R: rate limit, origin allowlist, token check
    R-->>P: connection
```

**The checks on `/agent` and `/agent/webrtc`**, in order ([`server/auth.ts`](../server/auth.ts)):

1. **Rate limit:** `RELAY_CONN_PER_MINUTE` (30) connection attempts per address, a sliding window.
2. **Origin:** when `RELAY_ALLOWED_ORIGINS` is set, a browser's `Origin` must be in it. Native apps send no `Origin`
   and are guarded by their token. Demo tokens, and Cloud tokens minted by a website embed, are bound to the exact origin they were minted for
   instead.
3. **Credential:** when `RELAY_AUTH_TOKEN` is set or any account exists, one of the kinds below. With neither, the
   relay is open (for local development; `/ready` reports it in production).

| Credential          | Looks like   | Lives                                              | Opens                                                     |
| ------------------- | ------------ | -------------------------------------------------- | --------------------------------------------------------- |
| Relay token         | your secret  | `RELAY_AUTH_TOKEN`                                 | Everything; for trusted code only                         |
| Session token       | `vst_…`      | Memory; 10 min by default (30 s–1 h); up to 50,000 | `/agent` only; may carry a trusted `userId` and `context` |
| Login session       | `sess_…`     | `accounts.json`, hashed; 30 days                   | The relay's own app, by role                              |
| Cloud project token | `vst_…`      | Memory; minted with an `mpk_` key or by the embed  | A session billed to that project                          |
| Demo token          | `vst_demo_…` | Memory; 60 s, single use                           | One homepage demo session                                 |
| Metrics token       | your secret  | `METRICS_TOKEN`                                    | `/metrics` only                                           |

**Accounts** ([`server/accounts.ts`](../server/accounts.ts)) are for the relay's own app: roles admin, reviewer and
tester. Passwords use scrypt (N = 32768, r = 8, p = 3); older hashes are upgraded at the next login. Sign-in returns a
bearer token (no cookies). Logins back off after 5 failures, up to 15 minutes. People join with single-use invitations
(7 days); an admin can send a single-use reset link (24 hours) that signs the account out everywhere. In production a
new relay cannot be claimed by whoever arrives first: the first admin needs the relay token.

```mermaid
sequenceDiagram
    participant A as Admin
    participant R as Relay
    participant N as New user
    A->>R: create an invitation (Admin → Accounts)
    R-->>A: /app?invite=inv_…
    A-->>N: sends the link
    N->>R: open the link, register with it
    R->>R: hash the password (scrypt), use up the invitation
    R-->>N: signed in
    Note over A,N: Later, a forgotten password
    A->>R: Reset password (POST /auth/admin/users/reset-link)
    R-->>A: /app?reset=rst_… (24 hours, once)
    N->>R: open it, set a new password
    R->>R: end the account's other sessions
    R-->>N: signed in
```

See [security](security.md).

## The homepage demo

With `PUBLIC_DEMO=on`, visitors to the relay's homepage can talk to the assistant without an account
([`server/public-demo.ts`](../server/public-demo.ts), [`server/public-demo-session.ts`](../server/public-demo-session.ts)).

```mermaid
sequenceDiagram
    participant V as Visitor's page
    participant R as Relay
    V->>R: POST /v1/demo-session (same origin only)
    R->>R: visitor's seconds today, the day's total, sessions running
    R-->>V: 201 {token: vst_demo_…, seconds}
    V->>R: /agent?token=vst_demo_… (single use)
    R->>R: admit again, reserve the visitor's time
    Note over V,R: a short conversation: no tools, memory, location or device
    R-->>V: session.ended {reason: max_duration or idle}
```

- **Limits:** `PUBLIC_DEMO_SECONDS` per visitor per day (60), `PUBLIC_DEMO_DAILY_MINUTES` for everyone together (60),
  `PUBLIC_DEMO_CONCURRENT` at once (3). A visitor is an address (IPv6 by /64). The day's total is written to
  `public-demo.json` before a conversation is let in, so a crash still counts it.
- **What it takes away:** the owner's tools, MCP and knowledge; memory and saved places; location and weather; device
  actions (answered `unsupported`); recording, webhooks and records. Only `session.start` and audio are accepted, at no
  more than real time. It ends when the page sends nothing for 15 s.

## Phone calls

![A call runs on the same session core as a web page: the same assistant, tools and records, over a phone line.](architecture/calls.svg)

```mermaid
sequenceDiagram
    participant Caller
    participant T as Carrier (Twilio)
    participant R as Relay
    participant M as Voice model
    Caller->>T: dials your number
    T->>R: POST /telephony/twilio/voice (signed)
    R-->>T: TwiML: connect a stream (with a single-use ticket)
    T->>R: WS /telephony/twilio/stream
    R->>M: a session, told the caller's number
    Caller-)R: μ-law 8 kHz audio
    R-)Caller: the agent's voice
    R->>T: transfer to a person, or hang up when done
```

| Way in                  | How the relay trusts it                                             | Code                                                               |
| ----------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Twilio                  | `X-Twilio-Signature`, then a single-use stream ticket (60 s)        | [`telephony/twilio-calls.ts`](../server/telephony/twilio-calls.ts) |
| Telnyx                  | A secret in the webhook URL and an Ed25519 signature, then a ticket | [`telephony/telnyx.ts`](../server/telephony/telnyx.ts)             |
| Direct SIP trunk or PBX | `SIP_ALLOWED_SOURCES`, optional digest authentication, TLS and SRTP | [`telephony/sip/`](../server/telephony/sip/)                       |

A call joins the same session core through [`telephony/call-core.ts`](../server/telephony/call-core.ts): the same
assistant, tools, guardrails and records, with `end_session` and `transfer_call` added. Direct SIP is a full stack in
the relay: message parsing, transactions and dialogs (RFC 3261), digest authentication, registration with a trunk,
SDP, RTP with DTMF, SRTP, Opus or G.711, session timers, REFER transfers and warm transfers (the relay rings the target
for up to 25 s while the caller hears ringback, briefs whoever answers, and returns the caller to the assistant if
nobody takes the call). Outbound calls (`POST /v1/calls`) and call lists (`/v1/campaigns`, with calling hours and
retries) use the same path. At most `TELEPHONY_MAX_CALLS` (20) at once. See [phone calls](telephony.md).

## Studio and Max Cloud

**Studio** is the admin's editor inside the relay's own app ([`server/studio.ts`](../server/studio.ts)): the assistant's
identity, instructions, logo, flow and voice-backend keys, saved to the data folder without a redeploy. The last 50
configurations are kept for restoring. Voice-backend keys are write-only: the page sees only that a key is set. Custom
Max Speech voices are edited through the relay, which holds the speech server's key.

**QA evidence** ([`server/testing-*.ts`](../server/testing-store.ts)) records live test sessions from testers on web,
iOS, Android and the helmet in SQLite, judges them with fixed rules (safety, latency, audio), and backs the release gate
(`npm run test:release-gate`). See [live agent testing](live-agent-testing.md).

**Max Cloud** ([`server/cloud/`](../server/cloud/)), on when `CLOUD_SECRET_KEY` is set, runs the relay as a hosted
service for other people's projects:

| Part            | What it does                                                                                                                                                                                                   |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Customers       | E-mail and password (scrypt), `mcs_` sessions for 30 days, sign-up by invitation unless `CLOUD_SIGNUP=open`, up to 20 projects                                                                                 |
| Projects        | A backend (OpenAI, Gemini or Grok) and the customer's own model key, an assistant built in the console's Studio, a project key (`mpk_`, shown once) and a public embed id (`pub_…`)                            |
| Studio          | Tabs for the agent, knowledge, tools, flow, test (a live session against the draft), where it runs, conversations, usage and settings; drafts are published and can be restored                                |
| Simulated tests | Replay cases: a prompt, the expected answer and canned tool results, run against the draft with the customer's model                                                                                           |
| Money           | ¥0.15 a minute after 1,000 free minutes a month; balances change only through ledger rows; top-ups by WeChat Pay or Alipay QR code, confirmed by the provider's signed notification and by asking the provider |
| Limits          | Checked every 5 s: balance, project cap, per-user cap, a rotated key; 5 sessions per customer                                                                                                                  |
| Secrets         | Model keys, webhook secrets and trace headers encrypted with AES-256-GCM, bound to their project; key rotation with `npm run cloud:reencrypt`                                                                  |
| Storage         | `cloud.sqlite`; transcripts kept 30 days, never audio; `npm run cloud:backup` makes a consistent copy                                                                                                          |

See [running Max Cloud](cloud.md) and [usage and billing](usage-and-billing.md).

## The clients

All clients speak the same protocol: 16 kHz PCM16 up in 20 ms frames, 24 kHz PCM16 down, JSON events beside it.

### Web SDK

[`sdk/`](../sdk/) is published as `max-voice-agent` (0.3.0). It has no dependencies and its own copy of the protocol
types, so it can be used without the rest of the kit.

| Export                   | What                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------- |
| `max-voice-agent`        | `VoiceAgent` (start, stop, mute, send text, pictures and video, client tools, events) |
| `max-voice-agent/react`  | `useVoiceAgent`                                                                       |
| `max-voice-agent/widget` | The `<voice-agent>` element: a mic button, captions and the Visor                     |
| `voice-agent.iife.js`    | One script tag; the relay also serves it at `/sdk/`                                   |

Inside: an AudioWorklet that downsamples the microphone to 16 kHz (with the browser's echo cancellation and noise
suppression), gapless 24 kHz playback that stops at once on `hearing`, reconnection 1, 2, 4, 8, 8, 8 s apart with the
resume id, a token that can be a function (called before every connection), and `transport: "webrtc"` with automatic
fallback (remembered per relay). See [the SDK](../sdk/README.md).

### The website and the web app

[`src/`](../src/) is one React app with three roots, each loaded on demand ([`src/lib/routes.ts`](../src/lib/routes.ts)):

- **The public site** (`/`, `/build`, `/pricing`, `/architecture`): the homepage with its live demo (built on the SDK),
  the configurator, pricing and these diagrams.
- **The app** (`/app`): the assistant itself, with the Visor, captions, navigation map, music card, settings, "What Max
  knows about you", and for admins Studio, accounts, the flow builder and the QA workspace. It has its own session
  client ([`src/hooks/useHelmetAgent.ts`](../src/hooks/useHelmetAgent.ts)) that uses the SDK's WebRTC transport.
- **The Max Cloud console** (`/console`): account, balance, top-ups, projects and each project's Studio.

Every page is in Chinese and English. Appearance comes from ten design templates and ten voice displays
([`src/lib/templates.ts`](../src/lib/templates.ts), [`src/lib/visualizer.ts`](../src/lib/visualizer.ts)).

### iOS and Android

The phone apps ([`ios/`](../ios/), [`android/`](../android/)) have the same structure: an agent layer (session,
microphone at 16 kHz with the system's echo cancellation, gapless 24 kHz player, audio routing with Bluetooth,
WebSocket or WebRTC socket, reconnection), an actions layer that carries out `device.command` and answers exactly once,
navigation on the Amap SDK with a guidance engine that times each turn from GPS, crash detection, pairing with the
helmet, and the Visor interface. **Chat** shows the conversation, spoken and typed, which is kept on the phone; typing
there with no voice session running opens a text chat over the same session class, without the microphone or the audio
session, and not while the bike is moving. WebRTC uses Google's library with the app's own audio device, so the app keeps its
echo cancellation. [Mobile parity](mobile-parity.md) tracks how the two match.

### The helmet board

```mermaid
flowchart LR
    subgraph board [RDK X5 helmet board]
        agent[max-agent: voice client, HUD, device actions]
        aec[max-aec: echo cancellation]
        vision[max-vision: cameras, gallery, ADAS]
        agent <-->|fd 3, audio| aec
        agent <-->|unix socket| vision
    end
    phone[Phone app] -->|/companion: pairing, GPS| relay[Relay]
    agent -->|/agent, platform embedded| relay
    relay -->|phone.location, nav.route| agent
    phone -.->|Wi-Fi cast of the route| agent
```

[`rdk/`](../rdk/) runs two services under systemd, `max-agent` and `max-vision`; `max-agent` starts `max-aec`. `max-agent` (TypeScript) is the voice client: it records at
48 kHz and sends 16 kHz, plays 24 kHz, confirms barge-in against its own echo-cancelled microphone, serves the HUD, and
carries out device commands. `max-aec` (C++, WebRTC's audio processing module) removes the helmet's own voice from the
microphone. `max-vision` (Python, ROS 2) owns the cameras, the gallery, ride recording and hazard detection on the
board's NPU, which runs in shadow mode. The phone and the helmet never talk directly for voice: both connect to the
relay, which forwards the phone's position to the helmet once they are paired (by a code on the HUD, or by discovery
over mDNS confirmed by voice). See [the helmet](max-helmet.md) and [the RDK README](../rdk/README.md).

### Other clients

- [`examples/device-client/`](../examples/device-client/): a Python reference client for Linux devices.
- [`examples/esp32-client/`](../examples/esp32-client/): the same for an ESP32-S3 (not yet run on hardware).
- [`examples/web-embed/`](../examples/web-embed/): a page with the widget and a server that mints tokens.
- [`templates/`](../templates/): a receptionist, a store-support agent and a smart-home agent, each with tools and
  tests; `npm create max-agent` ([`packages/create-max-agent/`](../packages/create-max-agent/)) sets one up.

## App updates over the air

![The relay holds the newest build of each app; the apps ask for it, check it before installing, and never go back a version.](architecture/updates.svg)

Riders do not reinstall a package for every change. The Android app and the helmet board update themselves from the
relay; iOS updates through TestFlight and shows a notice. `server/app-updates.ts` serves each platform's `manifest.json` and the files it names from `UPDATES_DIR`
(default `~/.max-relay/updates`), and `npm run publish:updates` puts them there from the maintainer's Mac.

- **Android** downloads the APK and installs it once the rider taps Install, after it has checked the size, the
  SHA-256, the package, the `versionCode` and that the signer is the installed app's own key. Release APKs are
  built and signed only in GitHub Actions, where the release key lives.
- **The board** accepts a release only when the manifest carries an Ed25519 signature made with the key whose public
  half is in the running release (`rdk/update-signing.pub.pem`). It builds the release with the deploy scripts and
  switches after 10 minutes with no conversation and no movement; `activate.sh` rolls back a release that does not
  start.
- Every build number is the commit count of the published `main` commit, and no app accepts a lower one.

See [App updates over the air](updates.md).

## The protocol and generated code

```mermaid
flowchart LR
    schema[protocol/agent-events.schema.json] --> gen[npm run generate:protocol]
    gen --> ts[shared/generated/agent-protocol.ts]
    gen --> kt[Android GeneratedAgentProtocol.kt]
    gen --> sw[iOS GeneratedAgentProtocol.swift]
    schema -. checked against .-> types[shared/agent.ts]
    ts --> relay[Relay]
    ts --> web[Web app and helmet board]
    sdkp[sdk/src/protocol.ts: hand-kept copy] --> sdk[Web SDK]
```

The schema lists 20 client events and 24 relay events. The generator writes the event names and required fields for
TypeScript, Kotlin and Swift; `npm run check:protocol` fails when the generated files are stale or when the schema and
`shared/agent.ts` disagree. Payload types are written by hand on each platform. The SDK, the Python client and the
ESP32 client follow [the protocol document](protocol.md).

| Area               | Client → relay                                                              | Relay → client                                                                        |
| ------------------ | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Session            | `session.start`, `audio.start`, `audio.stop`                                | `connection`, `session.started`, `session.ended`, `status`, `error`, `agent.changed`  |
| Conversation       | `text.input`, `turn.feedback`                                               | `transcript`, `metric`, `session.memory`                                              |
| Pictures and video | `image.input`, `video.frame`, `video.stop`, `camera.frame`, `vision.frames` |                                                                                       |
| Tools and devices  | `tool.result`, `device.result`                                              | `tool.call`, `tool.activity`, `device.command`                                        |
| Ride               | `location.update`, `nav.request`, `nav.prompt`, `hazard.report`             | `nav.route`, `nav.error`, `weather`, `ride.context`, `telemetry`, `hazard.alert`      |
| Safety             | `crash.alert`, `crash.cancel`                                               | `crash.ack`, `crash.simulate`                                                         |
| Helmet pairing     |                                                                             | `companion.pairing`, `companion.discovery`, `phone.location`, `phone.location.status` |
| QA and demo        | `testing.metric`, `demo.guided`                                             |                                                                                       |

The protocol version is 1. Changes must stay backwards compatible: add optional fields, and keep old clients and old
relays working ([contributing](../CONTRIBUTING.md)).

## Data and storage

Everything lives in one folder, `~/.max-relay` by default (`/data/.max-relay` in Docker, where `HOME` is `/data`).
Studio's files, Max Cloud, usage and the demo follow `STUDIO_DIR` when it is set; accounts, user memory, pairings and QA
evidence stay under the home folder unless their own variable (`ACCOUNTS_FILE`, `USER_MEMORY_FILE`,
`COMPANION_BINDINGS_FILE`, `TESTING_DATABASE`) moves them. Set `STUDIO_DIR` to `~/.max-relay` or leave it unset to
keep them together. Files are written whole (a temporary file, then a rename) with mode 600, in a folder with mode 700.

| File                                       | Written by                       | Holds                                                                                 | Personal data    |
| ------------------------------------------ | -------------------------------- | ------------------------------------------------------------------------------------- | ---------------- |
| `accounts.json`                            | `accounts.ts`                    | Users, roles, password hashes, hashed login sessions, invitations, hashed reset codes | Yes              |
| `user-memory.json`                         | `user-memory.ts`                 | Each user's profile, recent turns and summary                                         | Yes              |
| `companion-bindings.json`                  | `companion-store.ts`             | Which account is paired with which helmet                                             | Pseudonymous ids |
| `updates/`                                 | `npm run publish:updates`        | The newest builds of each app and their manifests (`UPDATES_DIR`)                     | No               |
| `usage.json`                               | `usage.ts`                       | Seconds, sessions and tool calls per user per month                                   | Pseudonymous ids |
| `public-demo.json`                         | `public-demo.ts`                 | The demo's total for the day (visitor addresses stay in memory)                       | No               |
| `assistant.config.json`, `config-history/` | `studio.ts`, `config-history.ts` | The assistant, and the last 50 versions                                               | No               |
| `voice-backends.json`                      | `studio-backends.ts`             | Voice-backend keys saved in Studio                                                    | Secrets          |
| `brand-logo.png` or `.svg`                 | `studio.ts`                      | The uploaded logo (public, mode 644)                                                  | No               |
| `testing.sqlite`, `sessions.jsonl`         | `testing-store.ts`, `metrics.ts` | QA sessions with transcripts, runs, reviews, audit                                    | Yes              |
| `cloud.sqlite`                             | `cloud/store.ts`                 | Customers, projects, encrypted secrets, ledger, orders, 30 days of transcripts        | Yes              |
| `knowledge-embeddings/`                    | `knowledge-cache.ts`             | Cached vectors, keyed by hashes                                                       | No               |
| `CAMPAIGNS_FILE`                           | `telephony/campaigns.ts`         | Call lists, with a journal written before each call                                   | Phone numbers    |
| `CONVERSATION_LOG_FILE`                    | `conversation-lifecycle.ts`      | One redacted conversation record per line                                             | Yes              |
| `CONVERSATION_RECORDING_DIR`               | `recording.ts`                   | Stereo WAV per conversation; deleted after `CONVERSATION_RECORDING_KEEP_DAYS`         | Voices           |

Kept only in memory, and lost on restart: session tokens, resume state, rate limits and login back-off, demo visitors.
Traces are not stored; they go to your collector. Backups and restores: [deployment](deployment.md) and
[running Max Cloud](cloud.md).

## Monitoring

| What           | Where                                                                                                                                                                                                                               |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`  | Backend, assistant, voice settings, uptime, which credentials are set, capabilities, 15-minute metrics, auth state, build commit, WebRTC and demo                                                                                   |
| `GET /ready`   | 503 with issue codes when the relay should not take traffic (storage unreadable, no credentials, no access control in production, open registration); warnings that do not fail it (proxy headers, Amap key or quota, demo storage) |
| `GET /metrics` | Prometheus, with `METRICS_TOKEN`: sessions, upgrades refused, upstream failures and reconnects, audio bytes, WebRTC offers and quality, Cloud billing, build info                                                                   |
| Logs           | `LOG_LEVEL`, `LOG_FORMAT=json`; scoped per session, call and subsystem; contents of conversations are kept out                                                                                                                      |
| Traces         | OTLP/HTTP to `OTEL_EXPORTER_OTLP_ENDPOINT`; Cloud projects can send to their own collector                                                                                                                                          |

## In production

![One Node process behind a TLS reverse proxy, its data in one folder; WebRTC audio goes straight over UDP.](architecture/deploy.svg)

| Port               | Protocol      | For                                                 |
| ------------------ | ------------- | --------------------------------------------------- |
| 443 (proxy) → 8787 | TCP           | HTTPS, `/agent`, `/companion`, phone media streams  |
| `WEBRTC_UDP_PORTS` | UDP           | WebRTC audio, one port per session                  |
| 5060, 5061         | UDP, TCP, TLS | Direct SIP signalling (`SIP_LISTEN`)                |
| `SIP_RTP_PORTS`    | UDP           | Direct SIP audio, two ports per call                |
| 8790               | TCP           | Max Speech, kept on localhost or behind its own key |

- **One process.** Run a single replica, and restart rather than reload (no cluster mode): tokens, limits and resume
  state are in memory.
- **TLS** comes from a reverse proxy (Caddy or nginx) in front of the relay. Set `RELAY_TRUST_PROXY=on` only when the
  relay is reachable solely through it.
- **Docker:** a multi-stage image on Node 22, running as `node`, data in the `/data` volume, a health check on
  `/health`. [`docker-compose.yml`](../docker-compose.yml) runs it; [`docker-compose.local-voice.yml`](../docker-compose.local-voice.yml)
  adds Max Speech and Ollama. [`render.yaml`](../render.yaml) deploys a template to Render in one click.
- **A plain server:** the project's own production runs under pm2. Its deploy script builds on a workstation, uploads
  the build, swaps it in, restarts, waits until `/health` and `/ready` report the new commit, and rolls back by itself
  if they do not. The data folder sits outside the app folder, so a deploy never touches it.

See [deployment](deployment.md) and [security](security.md).

## Build, test and release

| Command                   | What it does                                                                                                          |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `npm run dev`             | The relay with reload, and the web app on Vite                                                                        |
| `npm run build`           | Type-check, build the web app, build the SDK (ES modules, one-file script, types)                                     |
| `npm run check`           | The main gate: protocol, architecture diagrams, format, lint, dead code, every type-check, tests, fault matrix, build |
| `npm test`                | The Vitest suites in `tests/`                                                                                         |
| `npm run test:browser`    | Playwright in Chromium, Firefox and WebKit                                                                            |
| `npm run eval`            | The model-free test sets in `evals/` (device actions, memory)                                                         |
| `npm run agent:test`      | Scripted or simulated conversations against a running relay                                                           |
| `npm run test:speech`     | Max Speech's Python tests                                                                                             |
| `npm run publish:updates` | Publishes app updates (Android, board, iOS notice) to the relay; see [updates](updates.md)                            |

CI on GitHub ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)) runs `npm run check` and a dependency audit,
the browser tests, SIP interoperability against real SIP software, every template, the helmet's vision tests, Max
Speech's tests and lint, both Docker images, the Python device client, the Android build and its WebRTC check, and the
iOS build and tests on macOS. Other workflows draft releases from `v*` and `sdk-v*` tags, scan every lockfile for
known vulnerabilities, and try each cloud voice backend (OpenAI, Gemini, Grok, Doubao, the pipeline) against its real service every
night. A GitLab mirror runs a
subset. See [contributing](../CONTRIBUTING.md).

## Where it lives in the repository

```mermaid
flowchart TB
    subgraph clients [Clients]
        sdk[sdk/: web SDK, widget, React hook]
        app[src/: website, web app, Studio, Cloud console]
        ios[ios/ and android/: phone apps]
        rdk[rdk/: the helmet board]
        ex[examples/ and templates/]
    end
    subgraph relay [Relay: server/]
        index[index.ts: HTTP routes, upgrades]
        ctrl[session-controller.ts]
        core[providers/live/session.ts: session core]
        prov[providers/: OpenAI, Gemini, Grok, Doubao, pipeline, local, Max Speech]
        tools[tools/, knowledge*.ts]
        mem[user-memory.ts, profile-*.ts]
        dev[device-actions.ts, device-claims.ts, routing.ts]
        cloud[cloud/: Max Cloud]
        webrtc[webrtc/: WebRTC gateway]
        tel[telephony/: Twilio, Telnyx, SIP]
    end
    shared[shared/ and protocol/: one schema] --> clients
    shared --> relay
    speech[speech-server/: Max Speech] -.-> prov
    clients -->|/agent| index
    tel --> ctrl
    webrtc --> ctrl
    index --> ctrl
    ctrl --> core
    core --> prov
    core --> tools
    core --> mem
    core --> dev
```

| Folder                                 | Contents                                                                                       |
| -------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `server/`                              | The relay                                                                                      |
| `shared/`                              | Code used by the relay and the clients, including `shared/generated/`                          |
| `protocol/`                            | The event schema                                                                               |
| `src/`                                 | The website, the app and the Cloud console                                                     |
| `sdk/`                                 | The web SDK                                                                                    |
| `ios/`, `android/`                     | The phone apps                                                                                 |
| `rdk/`                                 | The helmet board: `agent/`, `aec/`, `vision/`, `systemd/`, deploy scripts                      |
| `speech-server/`                       | Max Speech                                                                                     |
| `templates/`, `packages/`, `examples/` | Starters, `create-max-agent`, example clients                                                  |
| `evals/`                               | Model-free test sets                                                                           |
| `tests/`, `browser-tests/`             | Vitest and Playwright                                                                          |
| `scripts/`                             | Setup, protocol generation, these diagrams, evals, agent tests, voice checks, Cloud operations |
| `docs/`                                | This documentation                                                                             |

## Where to change what

| To change                            | Start in                                                                | And also                                                                      |
| ------------------------------------ | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| A protocol event                     | `protocol/agent-events.schema.json`, `shared/agent.ts`                  | `npm run generate:protocol`, [protocol](protocol.md), the clients             |
| A voice backend                      | `server/providers/live/`, `catalog.ts`, `factory.ts`                    | `.env.example`, [backends](backends.md)                                       |
| What the assistant says about itself | `server/assistant.ts`, `server/prompts.ts`, `providers/live/session.ts` | Tests in `tests/`                                                             |
| A device action                      | `server/device-actions.ts`, `device-claims.ts`                          | `evals/device-actions.jsonl`, each client's action handler                    |
| What is remembered                   | `server/profile-statements.ts`, `profile-learning.ts`, `user-memory.ts` | `evals/user-memory.jsonl`                                                     |
| A tool kind or limit                 | `server/tools/`                                                         | [tools](tools.md)                                                             |
| An access rule                       | `server/auth.ts`, `session-tokens.ts`, `accounts.ts`                    | [security](security.md)                                                       |
| A phone carrier or SIP               | `server/telephony/`                                                     | [phone calls](telephony.md)                                                   |
| A device preset                      | `server/device-presets.ts`                                              | `brand/devices/`, [contributing](../CONTRIBUTING.md)                          |
| These diagrams                       | `src/architecture/diagrams.ts`                                          | `npm run docs:architecture`; the points in `src/landing/ArchitecturePage.tsx` |
