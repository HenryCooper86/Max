# Max helmet: the reference assistant

> This is the full guide to **Max**, the motorcycle-helmet assistant this kit grew out of and still ships as its default persona: its apps, hardware, QA framework and deployment. To build your own voice agent, start with the [main README](../README.md) and [getting started](getting-started.md).

[简体中文](../README.zh-CN.md) · English

Production-oriented AI voice testing framework for the Max motorcycle helmet assistant. Max keeps the same name and motorcycle helmet assistant role, speaks Chinese by default, can also use English, and refuses other languages. The framework combines the hands-free web HUD, iOS and Android clients, a secure realtime relay, mock/live providers, scenario injection, telemetry, and per-tester QA statistics for validating helmet voice behavior before field release. Realtime Doubao voice defaults to the working female Chinese voice.

## Make It Your Own

Max is a framework for voice assistants that live in things people wear: motorcycle and bicycle helmets, sunglasses and smart glasses, assistive glasses for blind and low-vision wearers, AR and VR headsets. Rename it, pick the device, the look, the voice and how it sounds.

```bash
npm install
npm run setup   # name, device, wake word, languages, design template, equaliser, voice backend
npm run dev     # http://localhost:5173
```

Everything about the assistant lives in `assistant.config.json` (see `assistant.config.example.json`). Without the file the relay is the original Max helmet assistant, prompt for prompt.

| Key                                                       | What it sets                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`, `wake.names`, `languages`, `developer`, `persona` | Who it is, what it answers to, what it speaks, who made it, and an optional full persona override                                                                                                                                                                                                                                                                                                                                                   |
| `device`                                                  | The embodied device: `motorcycle-helmet`, `bicycle-helmet`, `sunglasses`, `smart-glasses`, `assistive-glasses`, `ar-headset`, `vr-headset`, `wearable`. Each brings its own wearer wording and conduct (for example, assistive glasses speak positions as clock directions and never refer to a screen) plus a default template and equaliser. Add a device by adding an entry to `server/device-presets.ts`                                        |
| `template`, `theme`, `accentColor`, `templateSwitching`   | The design template (`visor`, `daylight`, `beacon`, `ember`, `holo`, `paper`, `blossom`, `forest`, `ocean`, `mono`), per-token overrides on top of it, the brand accent, and whether viewers may pick their own template                                                                                                                                                                                                                            |
| `logo`, `logoBackground`                                  | Your own logo (a square `.svg` or `.png`, path relative to the config file) and the colour behind it on app icons. Without one, stock Max shows its hummingbird (`brand/hummingbird.svg`), and an assistant configured for a device shows that device: a helmet for a helmet, glasses for glasses, a headset for a headset (`brand/devices/`). Run `npm run brand` to write the web favicon, the iOS app icon and the Android launcher icon from it |
| `voice.equalizer`                                         | The default equaliser for the assistant's voice: a preset (`flat`, `clarity`, `wind`, `open-ear`, `outdoor`, `warm`, `quiet`, `night`, `loud`, `bass-boost`, `treble-boost`, `vocal`, `radio`, `telephone`, `soft`) and/or `bands` (ten gains in dB, −12…12, for 60 Hz – 9 kHz) and `preamp`                                                                                                                                                        |
| `visualizer`                                              | How the live voice display is drawn: `wave`, `bars`, `mirror`, `dots`, `ring`, `curve`, `ribbon`, `pulse`, `beads` or `halo`. Defaults to the device's own                                                                                                                                                                                                                                                                                          |

The apps read all of this from the relay's `/health`.

**Assistant settings.** An admin can change all of the above from the app, at Admin → Assistant settings, with a live preview; a save applies to new sessions at once. Assistant settings writes its own `assistant.config.json` under `STUDIO_DIR` (default `~/.max-relay`), outside the app directory so a deploy does not erase it, and that file takes precedence over one beside the code. Voice backends can be set up there too: enter a backend's API key, model and voices, choose the default backend, and decide whether wearers may switch. Keys are write-only — they can be set or cleared, never read back — and are stored in `voice-backends.json` under `STUDIO_DIR` with owner-only permissions. A value cleared in Assistant settings falls back to what `.env` provides.

**Language.** Each app sends the language it is set to. When the assistant speaks that language it answers only in it for the session, and the relay's own lines (device confirmations, failures, route summaries) are spoken in it too. An English app makes the stock Max, who is Chinese-first, answer in English. Spoken to in another language, the assistant doesn't answer the request: it says, in the chosen language, to change the language in the app's Settings. A name or a few words from another language inside a sentence don't count, and an emergency still comes first. An app that sends no language (an older build) keeps the assistant's own rule, which follows the language the wearer speaks.

**Asking for directions.** The relay starts guidance itself when it hears a request for a place, in either language: "导航去/到X", "导航X", "带我去X", "我想去X", "去X怎么走", "X怎么走", "怎么去X", "规划去X的路线", "navigate (me) to X", "take me to X", "directions to X", "start navigation to X", "show me the way to X", "how do I get to X", "I want to go to X". "带我回家", "去公司", "take me home" and "navigate to work" go to the home or work address the signed-in user has told Max (see the memory notes under `POST /auth/register` below): Max names the place, not the address, and with none saved it asks for it instead of searching for the word 家 or "home". "停止导航", "关闭导航", "不导航了", "stop navigating" and "cancel navigation" end it. A request in other words reaches the model, which is not allowed to give directions itself.

**Voice equaliser.** A ten-band graphic equaliser with a preamp. The relay shapes the assistant's speech itself (`server/audio-eq.ts`), so it sounds the same on every client and on a board that plays raw audio. Wearers can tune it per session in Settings unless `VOICE_EQUALIZER_ADJUSTABLE=off`.

**Voice backends** are chosen with `VOICE_PROVIDER` and, per session, from the apps' Settings → Assistant list (only backends that are set up on the relay are selectable; `VOICE_PROVIDER_SWITCHING=off` pins everyone to the default).

| `VOICE_PROVIDER` | Backend                                                                                                                               | Needs                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `mock`           | Scripted demo                                                                                                                         | nothing                                |
| `doubao`         | Doubao realtime voice                                                                                                                 | `DOUBAO_API_KEY`                       |
| `openai`         | OpenAI Realtime                                                                                                                       | `OPENAI_API_KEY`                       |
| `grok`           | xAI Grok Voice                                                                                                                        | `XAI_API_KEY`                          |
| `gemini`         | Google Gemini Live                                                                                                                    | `GEMINI_API_KEY`                       |
| `pipeline`       | Whisper speech-to-text → any chat model → any text-to-speech (OpenAI-compatible endpoints)                                            | `PIPELINE_API_KEY` or `OPENAI_API_KEY` |
| `local`          | Open-weight models on your own hardware: Whisper-class speech-to-text, an Ollama/llama.cpp/vLLM chat model, Kokoro/Piper-class speech | `LOCAL_VOICE=on`, no key               |
| `local-realtime` | A self-hosted server that speaks the OpenAI Realtime protocol                                                                         | `LOCAL_REALTIME_URL`                   |
| `max-speech`     | Max Speech, our own local speech server (live transcripts, learned turn-taking) with any local chat model                             | `MAX_SPEECH_URL` or `MAX_SPEECH=on`    |

Running fully local is covered in [docs/local-models.md](local-models.md), with a ready-made `docker-compose.local-voice.yml`.

Putting the assistant on your own hardware is covered in the [audio integration guide](audio/README.md): the audio contract, a reference device client, a test bench for microphones and speakers, and a hardware guide.

Every backend shares one session core (`server/providers/live/session.ts`): wake word, device actions and their honest outcomes, navigation speech, camera questions, weather and memory behave the same whichever voice is plugged in. Adding a backend means implementing the small `VoiceEngine` interface in `server/providers/live/engine.ts` and registering it in `server/providers/catalog.ts` and `server/providers/factory.ts`. On a live backend, when the connection drops after the rider heard a command answered but before the relay had its words as final, the command is not carried out, and the rider is told so: "连接断了，刚才的事没有做，请再说一遍。" (in English, "The connection dropped, so that wasn't done. Please say it again."), shown at once and, on the helmet's board, said once the connection is back. If the relay cannot reconnect (three tries), it closes the board's session; the board reconnects as a new session, and the caption on its HUD is all the rider got of the line (see [backends.md](backends.md)). A line that expires before Gemini can say it likewise leaves its final caption on the HUD: the protocol has no caption-withdrawal event. All model names, voices and endpoints are overridable in `.env` (see `.env.example`).

## Android App

The native Android client (`android/`, Kotlin + Jetpack Compose) speaks the same `/agent` relay
protocol as the web HUD, so the Node server, Doubao integration, weather, and ride intelligence
all work unchanged. See the [Android guide](../android/README.md) ([中文](../android/README.zh-CN.md)) for build and setup.

## iOS App

The native iOS client (`ios/`, Swift + SwiftUI) also speaks the same `/agent` relay protocol as
the web HUD and Android app. It mirrors the hands-free HUD, mic streaming, 24 kHz PCM playback,
barge-in, reconnect handling, live weather, transcript export, and TTS fallback while using
iOS-native audio routing and background audio. See the [iOS guide](../ios/README.md) ([中文](../ios/README.zh-CN.md)) for Xcode,
relay URL, and `MAX_RELAY_HOST` setup.

## RDK Helmet

The embedded RDK X5 client runs the helmet audio, camera, local HUD, and ADAS development services. See the [RDK guide](../rdk/README.md) ([中文](../rdk/README.zh-CN.md)) for provisioning and hardware verification.

## Current Capabilities

- iOS helmet control — the helmet is the sole session toggle: tap once to start and again to stop; Mute remains a separate control while a session is active.
- Wake word — on the live agent, Max only replies when addressed by name ("Max"), so chit-chat and passenger talk don't trigger it; a 12 s follow-up window keeps a conversation going (capped at 60 s after the last explicit "Max", so continuous chatter can't hold the agent open forever).
- ADAS proactive safety alerts — simulated directional hazards (rear approach, forward collision, blind spot, cross-traffic, pedestrian, lane departure, tailgating) **interrupt** the agent and announce the danger; fires on mock and, for the `ADAS` scenario, on the live Doubao path.
- Crash detection & emergency escalation (iOS and Android) — during a hands-free session the phone's IMU watches for a crash signature (broad high-G pulse or tumble, then stillness); Max asks "你还好吗？", and no answer escalates: full-screen alarm with siren, GPS coordinates, and a pre-filled call button, plus an opt-in relay notification to the emergency contact. Max only claims "已通知紧急联系人" after the server's truthful ack; cancelling afterwards has the relay tell the contact it was a false alarm (误报), and if that cancel cannot get through, the rider is told to call them. All countdowns run on the phone (the network is delivery-only: the alert is sent again until the relay answers, on the voice socket while a session reaches the relay and over HTTP, `POST /crash/alert`, when none does or the socket has not answered twice; a cancel is always posted too, `POST /crash/cancel`, until the relay takes it). Detection thresholds live in one tunable struct; a 仅记录 mode harvests real-ride traces before escalation is armed; the 事故 demo scenario rehearses the whole flow without hardware. The contact number leaves the device only inside an actual opted-in `crash.alert`.
- Voice-triggered camera & Max gallery (iOS) — "拍照" and "开始录像 / 停止录像" capture photos and **silent** video (silent by design so the capture session never seizes the mic — Max keeps listening and stop-by-voice works mid-clip). Captures land in an in-app gallery with a grid, full-screen viewer, video player, per-item **export to Photos** (add-only permission, copy + 已导出 badge) and delete. Keep-until-deleted storage refuses new captures when space is low; recording auto-stops at 10 minutes. Reachable by the 相册 button or "打开相册". Voice-triggered gallery understanding — "看看我刚拍的照片" or "刚才录的视频里有什么" dispatch the latest gallery photo or video for description. Photos send one 640 px JPEG frame; videos send 8 on-device key frames extracted at equal intervals (never uploaded as video files — only frame data travels over chunked `vision.frames` events). The relay assembles frames with a 10 s timeout and both voice providers speak describe results or "我看不清。" on failure. Unset `ARK_API_KEY` and `ARK_MODEL` use the deterministic mock provider (which answers with canned demo descriptions — the keyless demo path). Gallery errors are honest: 相册里还没有照片或视频。 when empty, or 这段内容我处理不了。 on decode/processing failures. **Privacy:** captures never leave the device except the frames of the one capture the rider just asked about by voice — sent for description, never stored server-side, never cached, never in QA transcripts. Contact numbers and captures never leave the device except on explicit export to Photos.
- Voice-triggered live look (embedded board) — "前面那个路牌写的什么" and "看看前面" invoke `camera.look` to dispatch a live forward-camera frame from the helmet to a vision model, which answers the rider's actual question. Unset `ARK_API_KEY` and `ARK_MODEL` use the deterministic mock provider (warn-once at startup), which answers with canned demo descriptions — the keyless demo path. When configured, `ARK_API_KEY` and `ARK_MODEL` (Volcano Ark chat-completions endpoint, separate from Doubao's speech credentials) dispatch real descriptions: the relay sends one frame + the rider's question and receives a single-sentence description back relay-side, out-of-band from the speech socket, which becomes the agent's next turn. Returns `null` on the configured path's failures (network, timeout, auth, empty answer) and the agent speaks "我看不清" honestly rather than guessing; nothing is cached since a scene is never the same twice. Embedded board only—not reachable on iOS or Android.
- Proactive scene watching (环境观察) — embedded board only, off by default. When enabled via voice ("开启环境观察"), the helmet's camera samples the forward scene at 1 frame/30 s behind a grayscale-histogram change gate; unchanged scenes cost nothing. Changed frames are submitted for brief unsolicited observation via the relay's proactive vision governor, which enforces, in order: disabled / 40 model calls per rolling hour / 30 s ADAS-deduplication window / speech gate (honoring thinking window) / 2 min cooldown between observations. Every dropped frame is metered in `/health`'s `watchDrops` counters. Surviving frames receive the watching prompt and the agent speaks at most one short non-hazard observation, or stays silent (无-sentinel; processing failures always silent). Off by default and dies with the session: the board disables watching on relay disconnect or control-socket disconnect, and the governor refuses frames from sessions that never enabled it. Unset `ARK_API_KEY` and `ARK_MODEL` use the deterministic keyless mock provider (replies "前方有施工路段，注意慢行。" deterministically). The live Ark path remains unverified — no quality claims about model accuracy; the relay makes no promise the model notices everything. Privacy: only the sampled frame and metadata travel; nothing is cached server-side.
- Voice-triggered device actions (iOS) — spoken commands drive real device capabilities over a `device.command` / `device.result` protocol: torch, Max's own playback volume, Apple Music / local-library playback, SMS composition, and dialing (incl. 110/120/122; a phone known to be outside mainland China dials the local emergency number in their place). The relay parses the rider's utterance with a pure zh+en command grammar, dispatches the action, and reconciles the result so Max's spoken confirmation always matches the real outcome — on failure it truncates the reply and speaks the truth. Limits are honest: dialing and SMS require the native iOS confirmation tap, music can't reach third-party players, SMS is refused above 5 km/h. Contact numbers never leave the device; spoken names are redacted from stored QA transcripts. Works on the mock provider without Doubao credentials.
- Voice-triggered live navigation (iOS) — "导航去X" starts in-app turn-by-turn guidance built on a pure `GuidanceEngine` (route matching, off-route detection, prompt timing — all unit-tested from lat/lon literals). Routing is relay-side: `nav.request`/`nav.route`/`nav.error` over the agent socket reach the same Amap driving service the web HUD uses (GCJ-02 on the wire, WGS-84 inside the app, converted at the protocol boundary), so destinations resolve identically across platforms and the keyless mock route works end-to-end with no Amap key configured. Guidance semantics are shared verbatim with web — one six-rule `GuidanceEngine` contract, ported to Swift and tested against the same table — and speak maneuver prompts at ~400 m / ~150 m / the turn, with one debounced reroute per wrong turn and an arrival announcement. The route card uses the native AMap iOS 3D Map SDK only after just-in-time consent, converts WGS-84 display inputs to GCJ-02, and shows an honest unavailable state when maps cannot be used; there is no MapKit fallback. "停止导航" ends it. Stays in-app (never hands off) so the device-action layer keeps working; runs during the foreground hands-free session, so no background-location permission. Honest limits kept: car routing only, so it does not respect 摩托车禁行 roads, and a relay that's down or unreachable is a spoken failure, not a silent retry elsewhere.
- Voice-triggered live navigation (web) — the same "导航去X" / "停止导航" flow now guides from the browser HUD too. Routing runs relay-side (`nav.request`/`nav.route`/`nav.error` over `/agent`) against the Amap Web 服务 REST API (place search + v5 driving, GCJ-02 throughout); with no `AMAP_API_KEY` configured the relay falls back to a deterministic mock route so the demo still works keylessly. The web HUD guides with the same maneuver-timing rules as iOS, ported to a shared TypeScript `GuidanceEngine` (`shared/guidance.ts`) so both platforms are tested against one table, plus an on-map ride simulator (演示导航 walks the route; 演示偏航 forces an off-route reroute) for demoing without a real ride; if that reroute request fails, guidance stops cleanly with a spoken "无法重新规划路线，已停止导航" instead of continuing on the stale route, matching iOS and Android. The Amap JS API tile layer renders the route on a live map, using the browser key in `AMAP_JS_KEY` (the map panel is hidden without it); its 安全密钥 (`AMAP_JS_SECRET`) never reaches the browser — it stays server-side inside the `/_AMapService` proxy, which signs requests on the map's behalf. Same honesty limit as iOS: car routing only, no motorcycle profile, so 摩托车禁行 roads aren't respected.
- Voice-triggered live navigation (Android) — the same "导航去X" / "停止导航" flow guides from the native app on the shared relay route protocol. GCJ-02 stays on the wire and inside the app; GPS fixes are converted once at the controller boundary. The Kotlin guidance engine follows the same six-rule contract as web and iOS. The Android AMap SDK displays the route, destination, and rider position after map consent when a separately registered Android key is configured; without a usable key, text and voice guidance continue with an unavailable-map state. The first-fix deadline is 8 s. Guidance runs inside the foreground session and uses car routing, which does not account for motorcycle-restricted roads.
- Voice-triggered gallery understanding (Android) — "看看我刚拍的照片" and "刚才录的视频里有什么" reach the native app as well as iOS. The relay dispatches `gallery.describe` to both phones, and Android answers with one photo frame or eight video frames over `vision.frames`, as iOS does. Until now the relay sent the action to iOS sessions only, although the Android app already implemented it.
- iPhone companion navigation for the RDK helmet — an authenticated iOS account pairs to one durable RDK device with a six-digit, single-use code, then explicitly starts a separate **Helmet Ride** to forward precise phone fixes through `/companion`. The RDK HUD and ranked audio path own route guidance, pause when the fix is stale or unavailable, resume on a fresh fix, and let armed ADAS alerts preempt ordinary navigation speech. Pairing never starts location, login/app launch never resumes a ride, and Stop Helmet Ride, Unpair, logout, or force-quit ends forwarding. No map or raw-coordinate UI and no fix persistence are added to the phone companion flow.
- Agent identity — names no company and never the underlying model vendor, in Chinese and English.
- Acoustic echo cancellation — built-in-speaker echo is cancelled so the agent doesn't hear and answer itself (web `echoCancellation`; iOS shared voice-processing engine; Android `VOICE_COMMUNICATION` + `AcousticEchoCanceler`).
- Native iOS and Android clients that reuse the same `/agent` relay protocol as the web HUD, with a width-capped, centered HUD that reads the same on phones and tablets/iPad.
- Mobile main screen — helmet session control, Chat (the conversation, spoken and typed), and a settings sheet for rider preferences (声音 / 语气 / 模式).
- Text chat (web, iOS and Android) — type to Max with hands-free off and read the replies, with no microphone or sound. It can give the weather in any city, or where the rider is when location is already allowed. Replies are in the app's language. See [how it works](#architecture) and [the protocol](protocol.md#text-chats).
- Updates over the air — the Android app and the RDK board get new builds from the relay and check them before installing; iPhone updates go through TestFlight. See [app updates](updates.md).
- Mobile settings sheet — tap the gear to reach account, relay connection, demo scenarios, diagnostics, and log export. Self-signed trust is available only in Debug builds.
- Voice connection (iOS and Android) — Settings › Connection chooses `WebSocket` (the default) or `WebRTC`; where WebRTC cannot be used the session goes on over the WebSocket. See [WebRTC](webrtc.md#in-the-ios-and-android-apps).
- Look and voice (iOS and Android) — ten design templates and ten voice displays, and the twelve speaking styles, which follow the owner's choice until the listener picks one. The apps show Max's hummingbird when the relay's logo is the stock one.
- What Max knows about you (web, iOS and Android) — a signed-in user sees what Max remembered (name, places, people, preferences, other things), with their own words, and can forget one item or everything. The relay's `GET /auth/memory` and `DELETE /auth/memory…` routes serve all three.
- Turn-state HUD — the Visor shows when Max is connecting, listening, hearing the rider, thinking or replying. It draws each state and does not write it; words are kept for what the rider must read (a dropped connection, a muted microphone, hazards).
- Ride intelligence modes — switch between 骑行 / 导航 / 停车 / 紧急 so Max changes response length and safety behavior.
- Scenario-driven mock demos — 通勤、横风、低油、小队、紧急、ADAS scenes exercise realistic rider context without Doubao credentials.
- Ride pulse summary — a first-glance `态势摘要` card fuses mode, scenario, weather risk, network, battery, and the current rider focus into normal / caution / critical guidance.
- Live weather — pulls current weather for the rider's location (Open-Meteo, no API key) and folds it into the agent's context so weather questions get real answers.
- Rider risk readouts — HUD shows speed, route phase, network, helmet battery, weather risk, and concise rider advice.
- Latency telemetry — the relay reports ASR, thinking, first-audio, and total timing so the realtime path is measurable.
- Doubao realtime voice provider for low-latency speech-to-speech sessions.
- Mock live voice relay over WebSocket for testing the hands-free HUD without production credentials.
- AudioWorklet mic capture that runs off the main thread for glitch-free streaming.
- Browser text-to-speech fallback when Doubao returns reply text but no audio.
- `女声 / 男声` voice toggle that picks the live Doubao speaker, plus a 语气 selector of twelve speaking styles (极简, 友好, 技术, 领航, and eight more such as calm, storyteller and coach). The iOS and Android apps send a style only once the listener has picked one, and otherwise follow the owner's `voice.style`.
- Boosted, soft-limited playback so the agent is loud enough at the helmet speaker without the harsh clipping of a hard gain (web compressor; iOS/Android per-sample soft limiter).
- Barge-in: agent speech stops as soon as the rider talks. Where the relay's audio plan says `bargeIn: "confirm"` (no echo cancellation), the web app, the board and the reference client first check that their own microphone heard the rider, so the assistant's own voice from the speaker cannot cut it off; a cut the relay makes itself (`cause: "relay"`) stops speech at once.
- Server-issued turn and delivery IDs keep partial/final transcript updates together and make TTS fallback exactly-once across reconnects and repeated text.
- Automatic WebSocket reconnect with exponential backoff if the relay drops.
- Generated event contracts keep TypeScript, Kotlin, and Swift event names and required fields synchronized from one JSON Schema.
- Startup config validation that warns about missing Doubao credentials.
- Accessible web HUD — keyboard-visible focus rings on every control, `prefers-reduced-motion` support, and status labels tuned for outdoor glanceability.

## Tech Stack

- React 19
- Vite 8
- TypeScript 7 (with the TypeScript 6 compatibility API for ESLint)
- Express 5
- WebSocket relay with `ws`
- Volcengine Doubao Speech realtime dialogue WebSocket
- Vitest for pure helper/protocol tests
- Native Android: Kotlin, Jetpack Compose, OkHttp, AudioRecord/AudioTrack
- Native iOS: Swift, SwiftUI, URLSessionWebSocketTask, AVAudioEngine/AVAudioPlayerNode
- pm2 · Caddy · AWS Lightsail (example deployment)

## Project Structure

```text
.
├── src/
│   ├── main.tsx              # React bootstrap
│   ├── App.tsx               # Helmet HUD composition
│   ├── hooks/useHelmetAgent.ts # Voice session and relay lifecycle
│   ├── ErrorBoundary.tsx     # Recoverable screen for render-time crashes
│   ├── components/           # HUD presentational components
│   ├── lib/                  # Templates, equaliser, i18n, navigation and API helpers
│   └── styles.css            # App styling
├── public/
│   └── pcm-worklet.js        # AudioWorklet: mic downsample + PCM16 framing
├── server/
│   ├── index.ts              # Express HTTP routes and the WebSocket relay (/agent, /companion)
│   ├── config.ts             # Env config resolution and startup validation
│   ├── session-controller.ts # The per-connection session: device actions, navigation, memory, wake word
│   ├── device-actions.ts     # Spoken request -> device command, and the guards on what is carried out
│   ├── routing.ts            # Amap route search for navigation
│   ├── user-memory.ts        # What Max remembers about each signed-in user
│   ├── providers/            # Voice backends: doubao.ts, mock.ts, live/ (OpenAI, Gemini, pipeline, Max Speech)
│   ├── webrtc/               # The WebRTC gateway (docs/webrtc.md)
│   └── cloud/                # Max Cloud: keys, billing, conversations
├── sdk/                      # The browser SDK (max-voice-agent on npm)
├── speech-server/            # Max Speech, the local speech server
├── shared/                   # Shared language, ride, session, audio, and event helpers
├── protocol/                 # Canonical JSON Schema for client/server agent events
├── scripts/generate-agent-protocol.ts # Generates TypeScript, Kotlin, and Swift contracts
├── tests/                    # Vitest tests
├── evals/                    # Eval sets run by `npm run eval`
├── docs/                     # This documentation
├── android/                  # Native Kotlin + Jetpack Compose client
├── ios/                      # Native Swift + SwiftUI client
├── rdk/                      # Embedded helmet client for the RDK X5 board — see rdk/README.md
│   ├── agent/                #   voice agent (Node/tsx): relay client, AEC-fed audio, dev HUD
│   ├── vision/               #   camera sidecar (Python): photos, recordings, gallery, ADAS shadow mode
│   ├── aec/                  #   in-process echo canceller (C++, WebRTC APM)
│   └── systemd/              #   max-agent / max-vision units + hardware watchdog
├── .env.example              # Environment variable template
├── eslint.config.js
├── package.json
└── vite.config.ts
```

## Architecture

The project is a thin, real-time audio relay. The browser never holds a Volcengine credential and never talks to Volcengine directly — it speaks only to our own Node server, which proxies the realtime voice session and keeps the secrets server-side.

### Platform clients

All clients use the same `/agent` relay and session contract. The web HUD is the reference
implementation; Android and iOS port the same protocol helpers, transcript rules, ride-context
mapping, audio frame sizes, reconnect behavior, barge-in, and TTS fallback.

| Client  | Location   | UI/audio stack                                                                | Local relay URL                                                                 | Notes                                                                                                                                                              |
| ------- | ---------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Web     | `src/`     | React + Web Audio + `AudioWorklet`                                            | same-origin `/agent` through Vite proxy                                         | Best for fast iteration, screenshots, and browser mic/TTS behavior.                                                                                                |
| Android | `android/` | Jetpack Compose + `AudioRecord` + `AudioTrack`                                | emulator: `ws://10.0.2.2:8787/agent`                                            | Foreground service keeps the mic session, and its location, alive with screen off.                                                                                 |
| iOS     | `ios/`     | SwiftUI + shared `AVAudioEngine` (voice-processing AEC) + `AVAudioPlayerNode` | simulator: `ws://localhost:8787/agent`; device: `wss://<your-relay-host>/agent` | Simulator defaults to localhost; device builds use your `MAX_RELAY_HOST`; background audio keeps the hands-free session alive; built-in-speaker echo cancellation. |
| Helmet  | `rdk/`     | RDK X5 board: Node agent + ALSA + WebRTC-APM AEC; Python camera/ADAS sidecar  | `MAX_RELAY_URL` in `/etc/max/agent.env`                                         | The real hardware: screenless voice client with cameras, gallery, and ADAS shadow mode. See [rdk/README.md](../rdk/README.md).                                     |
| Staging | any client | Browser/mobile client pointed at your own deployed relay                      | `wss://<your-relay-host>/agent`                                                 | Uses the `VOICE_PROVIDER` and credentials in that relay's own `.env`.                                                                                              |

### Runtime topology

```text
Browser
  React HUD (src/App.tsx) ......... 开启免提 button + Space toggle, 女声/男声 toggle, VisorVisual
                                  .... 骑行模式 + 演示场景 controls, ride pulse, transcript
  AudioWorklet (pcm-worklet.js) .... mic capture -> 16 kHz PCM16, 320-sample (20 ms) frames
  Web Audio playback .............. 24 kHz PCM16 voice, gapless scheduling, barge-in stop
        |                                                       ^
        |  WebSocket /agent                                     |
        |    up:   binary mic PCM16  +  JSON (session.start, audio.start/stop)
        |    down: binary voice PCM16  +  JSON (transcript, status, metric, error)
        v                                                       |
  dev:  Vite dev server :5173 ...... proxies /agent + /health -->|
  prod: Caddy :443 (TLS) .......... reverse_proxy ---------->|
        |
        v
Node server :8787  (Express + ws, server/index.ts)
  GET /health  .  WS /agent  .  serves dist/ (prod)
        |
        v  selectProvider(VOICE_PROVIDER)   -- one provider per WS connection
  +----------------------------+   +------------------------------------------+
  | mock  (mock.ts)            |   | doubao (doubao.ts)                       |
  | scripted transcript and    |   | custom binary frame protocol             |
  | metric events, no creds    |   +------------------------------------------+
  +----------------------------+                  |  ^
                                                  v  |  binary frames (audio + events)
                              Volcengine Doubao OpenSpeech realtime dialogue WebSocket
```

### Two processes in development

`npm run dev` runs two processes via `concurrently`:

- **Vite dev server** (`:5173`) — serves the React client with hot-module reload.
- **tsx watch server** (`:8787`) — the Express + WebSocket backend, restarted on change.

The browser only ever talks to the Vite origin. Vite proxies `/health` (HTTP) and `/agent` (WebSocket) through to `:8787` — see `vite.config.ts` — which keeps development same-origin and CORS-free. In production there is a single Node process: the Express server serves the pre-built `dist/` client itself and still exposes `/health` and `/agent`.

The web UI supports Chinese and English. Until one is chosen it follows the
browser's language, as the phone apps follow the system's: Chinese for a
Chinese browser, English for any other. Use the `中文 / EN` switch in Settings
to choose; the choice is saved in the browser and applies to the voice HUD,
login, Settings, and Admin surfaces. It is also the language Max answers in,
spoken and typed, whatever language you use yourself: the app sends it with
every `session.start` (see [the protocol](protocol.md#sessionstart)), and
changing it starts a new conversation.

### The provider pattern

Every `/agent` WebSocket connection gets its own `AgentProvider`, chosen by `selectProvider` from the `VOICE_PROVIDER` env var:

| Provider         | File                         | Use                                                                                            |
| ---------------- | ---------------------------- | ---------------------------------------------------------------------------------------------- |
| `mock` (default) | `server/providers/mock.ts`   | Scripted rider/agent transcripts and metrics. Exercises the full streaming path with no creds. |
| `doubao`         | `server/providers/doubao.ts` | Real speech-to-speech against the Volcengine Doubao realtime dialogue WebSocket.               |

The other backends in the table under _Voice backends_ (`openai`, `grok`, `gemini`, `pipeline`, `local`, `local-realtime`,
`max-speech`) sit behind the same selection, built on the shared session core in `server/providers/live/`; see
[backends](backends.md).

Both implement the `AgentProvider` interface in `server/providers/types.ts`:

```ts
start(event); // open the upstream session
startAudio(); // rider began transmitting
sendAudio(chunk); // a 16 kHz PCM16 mic frame
stopAudio(); // rider stopped transmitting
close(); // tear the session down
```

A new realtime backend is added by implementing this interface and wiring it into `selectProvider` — nothing else in the relay changes.

### Audio pipeline

**Uplink — browser → server → Doubao**

1. `getUserMedia` opens the mic with browser DSP requested (`echoCancellation`, `noiseSuppression`, and `autoGainControl`); the HUD shows the actual track settings reported by the browser.
2. An `AudioWorklet` (`public/pcm-worklet.js`) runs off the main thread.
3. The worklet downsamples to **16 kHz** and emits **320-sample (20 ms) PCM16 mono** frames over its message port.
4. `useHelmetAgent.ts` forwards each frame as a binary WebSocket message to `/agent`.
5. The `doubao` provider wraps each frame in a protocol frame and sends it upstream.

**Downlink — Doubao → server → browser**

1. Doubao streams back **24 kHz PCM16 mono** voice audio.
2. The provider relays the raw PCM payload to the browser as a binary message.
3. `useAudioPlayback.ts` schedules each buffer gaplessly with a playback cursor; active `AudioBufferSourceNode`s are tracked so **barge-in** can stop them instantly when the rider speaks.

If Doubao returns reply _text_ but no audio, the browser falls back to its own `speechSynthesis` TTS, picking a voice with `detectLanguage` (`shared/language.ts`).

### Doubao binary frame protocol

`doubao.ts` speaks Volcengine's realtime dialogue framing directly: a **4-byte header** followed by big-endian `uint32` event / length fields and a JSON or raw payload. The `MessageType`, `EventSend`, and `EventReceive` enums plus `buildHeader` / `parseDoubaoFrame` define it — the send and parse halves must stay in sync. Frame parsing and the ASR/speaker helpers are unit-tested in `tests/doubao-frame.test.ts` and `tests/doubao-voice.test.ts`.

Protocol behavior follows Volcengine's [Doubao realtime dialogue API](https://www.volcengine.com/docs/6561/1594356?lang=zh), including `UpdateConfig`, `ConversationTruncate`, `ConversationDelete`, two-pass ASR, custom VAD, speaking style, location, loudness normalization, and usage events.

### Hands-free & live weather

- **Hands-free** — activating the session with the main button or Space streams the mic continuously (Doubao's `keep_alive` input mode); Doubao's server-side VAD segments turns, so the rider never taps again. `turnState` (`idle`/`listening`/`hearing`/`thinking`/`speaking`) is derived from server `status` events and drives the helmet's caption and ring colour. Space toggling ignores editable controls so future form inputs are not hijacked.
- **Wake word ("Max")** — on the live Doubao path the agent only replies when the rider addresses it by name (`shared/wake.ts`). Because Doubao runs ASR internally, the relay cannot pre-filter raw audio; it keeps cumulative ASR and early TTS in bounded private buffers until the turn is addressed. Unaddressed background speech is never emitted as a transcript, written to user memory, or logged as text; its generated audio/transcript is suppressed and the provider conversation items are deleted. Saying "Max" anywhere in the utterance addresses it. Once addressed, a 12 s follow-up window keeps the conversation open without repeating the name, but never more than 60 s past the last explicit "Max". The matcher tolerates casing, punctuation, fullwidth forms such as `Ｍａｘ`, common ASR mishearings, and Chinese renderings inside unspaced Han runs, while ignoring the name embedded in a larger word ("maximum"). Disable with `AGENT_WAKE_WORD=off`. The mock provider is unaffected.
- **Language policy** — Max answers in the language chosen in the app (Chinese or English), and only in it; for a client that names none, Max speaks Chinese by default, can answer in English, and refuses unsupported languages. Client-side language detection is used for TTS voice selection and transcript labeling; server prompt context enforces the rider-facing behavior.
- **Agent identity** — when asked who built it, Max says only that it is Max, the helmet's voice assistant: it names no company and never the underlying model vendor, consistently in Chinese and English. Enforced by `buildIdentityPrompt()` in `server/providers/doubao.ts`, which is always appended to the system role even when `DOUBAO_SYSTEM_ROLE` is overridden.
- **Ride intelligence** — `session.start` carries the selected `rideMode` and `scenario`; `shared/ride.ts` turns that into a safety policy, response style, hazard level, and HUD focus. Doubao receives this as prompt context; the mock provider turns it into scenario-specific transcripts and telemetry. The HUD's `态势摘要` card fuses ride hazard and weather risk into immediate normal / caution / critical rider guidance.
- **Weather** — on activation the browser requests geolocation and sends `lat`/`lon` with `session.start`. `server/weather.ts` fetches current conditions from **Open-Meteo**, classifies rider risk, and emits weather/advice to the HUD. The fetch runs concurrently with the Doubao handshake and only gates `StartSession`; clients do not transmit PCM until `session.started`, eliminating the old startup burst. Mid-ride `location.update` events refresh both the HUD and the active model context through `UpdateConfig`.
- **Telemetry** — providers emit `metric` and `telemetry` events. First-audio and thinking latency are anchored to final ASR and clamped non-negative; upstream request IDs and usage events are retained in structured server logs.
- **Testing framework** — each client sends QA attribution in `session.start`: tester, campaign/case, release run/assignment, real build identity, platform, device, locale, network, and region. The authenticated admin panel adds risk-weighted release runs, cross-platform assignment coverage, SHA-256 evidence integrity, captured-vs-current policy replay, paginated session evidence, aggregate audio FPS/drop/jitter/clipping/silence metrics, durable issue triage, reviewer notes, versioned policies, explicit approved baselines, matched-cohort regression, role-scoped access, and an audit trail. Deterministic evaluation remains the release authority; no raw microphone audio is retained by default.
- **Text chat** — with hands-free off, a message typed in **Chat** (聊天) opens a [text chat](protocol.md#text-chats): no microphone, written replies, and a speaker button on each reply to hear it in Max's own voice, the one of hands-free (`POST /auth/speech`). The relay's chat model answers (`ARK_*` here), since Doubao's voice backend takes no typed turns; and as in the phone apps, the box is off while hands-free runs. The socket closes 30 s after Chat or the app is left, and the next message resumes the conversation. Asked about the weather, Max looks it up in the city the rider names, or where they are: each app sends one rough position as the chat opens, only where location is allowed already. Replies are in the app's language (Settings, or the system's), whatever language is typed, and changing it starts a new conversation. Typing is off at 5 km/h or faster whenever the phone knows its speed, and during a crash check-in. Navigation cannot be started from a text chat: it runs on the location and voice of hands-free, so the app answers `unsupported` (`text.chat`) and Max says to turn hands-free on.
- **Conversation log** — the HUD keeps the full in-memory session transcript, updates in-progress rider/agent turns in place, stamps each item with time, language, and live/final state, and can export the log as JSON for debugging. On the live path the agent's reply streams in as **live captions**: each Doubao TTS sentence emits a non-final `transcript` update that all three clients merge in place, and the entry finalizes when the reply completes — the caption machinery is the same in-place partial handling rider ASR already used.

### Client resilience

- **Auto-reconnect** — the `/agent` socket reconnects with exponential backoff (`MAX_RECONNECT_ATTEMPTS`); `intentionalCloseRef` separates a user disconnect from a dropped link.
- **Upstream-death recovery** — if the Doubao upstream socket dies mid-session, the relay first reconnects it **in place** (up to 3 attempts with backoff), replaying the persona plus the live session memory with a 会话恢复 addendum so the dropout is nearly invisible. Only when retries are exhausted does it close the client socket, letting the client's auto-reconnect rebuild a fresh session with `session.start` + `audio.start`.
- **Barge-in synchronization** — an ASR-start signal immediately clears queued playback on web, iOS, and Android. The relay sends `ConversationTruncate` with a conservative played-audio estimate, so the next answer does not assume the rider heard an abandoned tail.
- **Bounded audio flow** — all clients gate PCM on provider readiness and cap outbound queues. The relay caps both directions, applies connection/session deadlines, and paces reconnect audio instead of burst-flushing it.
- **Session memory across restarts** — settings changes (voice, personality, mode, scenario) restart the relay session; all three clients echo the last `session.memory` snapshot back in `session.start`, so the agent keeps its language preference, destination, and last intent instead of meeting the rider as a stranger. The relay revalidates the snapshot and re-derives the response mode from the current ride mode.
- **Per-user memory across conversations** — authenticated riders receive server-owned memory across devices and later sessions: validated preference/intent/destination, bounded complete rider/assistant pairs supplied as structured `dialog_context`, and pinned facts supplied as explicitly untrusted prompt data. Anonymous/operator-token sessions are never pooled, and unaddressed background ASR never enters memory.
- **Session watchdog** — the relay pings every client (`RELAY_HEARTBEAT_MS`) and terminates half-open links that stop ponging, and closes sessions with no client traffic for `RELAY_IDLE_TIMEOUT_MS` so a forgotten tab can't hold a Doubao upstream slot forever. Idle closes use WebSocket code **4001** (`IDLE_CLOSE_CODE` in `shared/agent.ts`); all three clients treat it as intentional and stay offline until the rider restarts hands-free.
- **Screen wake lock** — while hands-free is active the web client holds a screen Wake Lock so mobile browsers don't lock mid-ride, and re-acquires it after the browser auto-releases it (tab hidden → visible again).
- **Relay metrics** — public `/health` stays a small liveness/build response with `metrics` and `metricsWindow`. Authenticated, scoped QA summaries and evidence moved to `/testing/*`, so the five-second health poll never retransmits retained transcripts or tester IPs.
- **Reused audio graph** — `stopMic` disables the mic track but keeps the AudioWorklet graph alive, so re-activating is instant.
- **Voice switch** — the live Doubao speaker is fixed at session start, so toggling `女声/男声` reconnects the relay (`restartSession`) for a fresh session.
- **Auto-fit cockpit** — the HUD sizes the helmet panel to the viewport (`100dvh` clamp) and top-aligns the columns so the primary **开启免提 / start** button and its controls stay visible on load at any window height, from tall monitors down to short laptops and narrow phones — no scrolling or hunting to begin a session. The helmet illustration letterboxes to fit rather than pushing the button off-screen (`src/styles.css`).
- **Error boundary** — `src/ErrorBoundary.tsx` catches render-time crashes and shows a recoverable screen.

## Setup

Use Node **22.13 or newer** (`node:sqlite` is used by the durable QA evidence store and is available
without a feature flag from that release). Native mobile builds have their own toolchain
requirements in [android/README.md](../android/README.md) and [ios/README.md](../ios/README.md).

Install dependencies:

```bash
npm install
```

Create `.env` from `.env.example`:

```bash
cp .env.example .env
```

The default `VOICE_PROVIDER=mock` needs no credentials. For real speech-to-speech, set `VOICE_PROVIDER=doubao` and add your Doubao Speech credentials (see Environment Variables).

Run the app:

```bash
npm run dev
```

Open:

```text
http://localhost:5173
```

## Using The App

Pick a scenario (`通勤` / `横风` / `低油` / `小队` / `紧急`) and mode (`骑行` / `导航` / `停车` / `紧急`), then click `开启免提` or press Space once to start the hands-free session. The browser asks for microphone and location permission, then the agent runs continuously — the rider just talks, and Doubao's voice detection handles turn-taking. The helmet caption shows the live turn state (listening → heard you → thinking → replying). Click `结束免提` or press Space again to stop.

The status panel starts with a `态势摘要` card that combines the selected ride mode, scenario, weather risk, network state, battery level, and glanceable focus into a short rider action. In emergency or severe-weather contexts it turns critical and prioritizes stopping safely.

In the default configuration this uses the mock WebSocket provider and emits a simulated turn-state cycle. With `VOICE_PROVIDER=doubao`, the backend connects to the Doubao realtime dialogue WebSocket, sends browser mic PCM frames, and relays returned Chinese PCM voice audio back to the browser.

If location permission is granted, Max greets the ride with real weather and can answer weather questions accurately — the status panel shows current conditions, risk, and rider advice. In mock mode, the scenario selector drives scripted speed, route phase, weather risk, and latency telemetry. Use the `女声 / 男声` toggle to switch the assistant voice. Whenever the rider starts talking, any in-progress agent speech is interrupted (barge-in).

### Demo scenarios

| Scenario | Purpose                         | Typical HUD behavior                                                         |
| -------- | ------------------------------- | ---------------------------------------------------------------------------- |
| `通勤`   | Baseline daily ride             | Normal/caution guidance, navigation context, stable telemetry.               |
| `横风`   | Weather and hazard response     | Elevated weather/ride risk and advice to slow down or stabilize.             |
| `低油`   | Route and resource planning     | Fuel-aware routing prompt, nearby stop style responses.                      |
| `小队`   | Group riding context            | Short coordination-oriented prompts and group safety focus.                  |
| `紧急`   | High-priority safety escalation | Critical tone, stop-safely guidance, concise emergency behavior.             |
| `ADAS`   | ADAS hazard-alert showcase      | Fast-cadence directional alerts (rear/front/sides) that interrupt the agent. |

### ADAS proactive hazard alerts

The agent simulates an **ADAS sensor suite**: while you're chatting, it periodically raises a proactive
safety alert that **interrupts** the agent and announces the danger by direction — a car closing fast
from behind, hard braking ahead, a vehicle in the blind spot, cross-traffic at a junction, a pedestrian,
lane departure, tailgating. The catalog lives in `shared/adas.ts`; each alert is a `hazard.alert` event
(`shared/agent.ts`) carrying `direction`, `severity`, `ttcSeconds`, a spoken `message`, and
`interrupt: true`. **Web, iOS, and Android** all react: they cut any in-progress speech, speak the
warning, and show a pulsing directional banner; the ride-pulse hazard is raised for the duration.

Detection is simulated (no real sensors yet — see _Making ADAS real_ below), driven by a shared
injector (`server/hazard-injector.ts`) used by **both** providers:

- **Mock** — auto-injects on every session (≈11 s; ≈5 s on the `ADAS` scenario), for HUD demos.
- **Live Doubao** — injects only when the **`ADAS` scenario** is selected (so normal voice sessions
  stay uninterrupted), so the hazards "happen" with the real Doubao voice on the deployed server.

A dedicated **`ADAS` demo scenario** (in the scenario strip on all three clients) showcases the alerts
on a fast cadence — selecting it cycles the full catalog (rear → front → sides → …) every ~5 s.
`tests/adas.test.ts` covers the catalog, the injector, and the mock injection.

### Making ADAS real

Today the _detections_ are simulated; the delivery pipeline (event → interrupt → banner → spoken
warning, on all three clients) is production-shaped. To drive it from real hazards, replace the
injector with a real source — for latency and safety this should run **on-device**, not via the relay:
phone IMU (hard-brake / crash) + GPS/map (curve, speed limit) need no new hardware; a road-facing
camera adds forward-collision / pedestrian / lane departure; the flagship **rear-approach / blind-spot**
alerts require a rear/side camera or radar. Real ADAS also needs false-alarm tuning, fail-safes, and a
safety/liability review before it's a shippable feature rather than a demo.

### Mobile clients

Start the backend relay before launching a native app:

```bash
npm run dev:server
```

Then set the app's relay URL. Open the **设置** sheet with the gear button to edit the relay URL and, in Debug builds, the
self-signed test-certificate option:

| Client                 | URL                             |
| ---------------------- | ------------------------------- |
| Android emulator       | `ws://10.0.2.2:8787/agent`      |
| Android physical phone | `ws://<Mac-LAN-IP>:8787/agent`  |
| iOS Simulator          | `ws://localhost:8787/agent`     |
| iPhone (your relay)    | `wss://<your-relay-host>/agent` |
| iPhone on LAN          | `ws://<Mac-LAN-IP>:8787/agent`  |
| Any deployed relay     | `wss://<your-relay-host>/agent` |

The iOS app picks its default relay by environment: the simulator uses `ws://localhost:8787/agent`,
while a physical device connects to `wss://<MAX_RELAY_HOST>/agent`, where `MAX_RELAY_HOST` comes from
`ios/Config/Secrets.xcconfig` (copy it from `Secrets.xcconfig.example`; until you set it the app falls back to
a `relay.example.com` placeholder that does not exist). Point it at your own relay. If your relay
uses a private test CA, install the CA on the Android test device and enable **Trust device-installed CAs** in Debug.
The Android relay certificate must match the host in the URL. iOS Debug has its own self-signed test option. Release builds on both
platforms enforce normal certificate/hostname validation, hide the exception toggle, and Android
also blocks cleartext traffic. A release build therefore requires a trusted certificate and domain.

## Environment Variables

### Realtime Voice Provider

Default (no credentials required):

```bash
VOICE_PROVIDER=mock
```

Doubao realtime voice mode:

```bash
VOICE_PROVIDER=doubao
DOUBAO_AGENT_WS_URL=wss://openspeech.bytedance.com/api/v3/realtime/dialogue
DOUBAO_RESOURCE_ID=volc.speech.dialog
DOUBAO_API_KEY=
DOUBAO_APP_ID=
DOUBAO_APP_KEY=
DOUBAO_ACCESS_KEY=
DOUBAO_BOT_NAME=Max
DOUBAO_SYSTEM_ROLE=你是 Max，...   # 见 .env.example 的完整 persona 文本
DOUBAO_REALTIME_MODEL=1.2.1.1
DOUBAO_INPUT_MODE=keep_alive
DOUBAO_VAD_END_MS=900
DOUBAO_ASR_TWOPASS=on
DOUBAO_LOUDNESS_NORMALIZATION=on
DOUBAO_SPEECH_RATE=8
DOUBAO_LOUDNESS_RATE=10
DOUBAO_CONNECTION_TIMEOUT_MS=8000
DOUBAO_SESSION_TIMEOUT_MS=10000
DOUBAO_WEATHER_START_GRACE_MS=400
DOUBAO_ASR_TURN_TIMEOUT_MS=30000
DOUBAO_REPLY_TIMEOUT_MS=10000
DOUBAO_PLAYBACK_SAFETY_MS=350
DOUBAO_VOICE=zh_female_vv_jupiter_bigtts
DOUBAO_VOICE_MALE=zh_male_yunzhou_jupiter_bigtts
```

`DOUBAO_VOICE` and `DOUBAO_VOICE_MALE` are realtime speaker IDs from the Doubao 音色列表. The `女声 / 男声` toggle in the UI sends the chosen gender with `session.start`, so the live Doubao session uses the matching speaker; switching mid-session reconnects the relay to apply the new speaker. Verify both IDs are enabled for your speech-dialog resource.

With the newer Speech console, set `DOUBAO_API_KEY`. Legacy app credentials (`DOUBAO_APP_ID` / `DOUBAO_APP_KEY` / `DOUBAO_ACCESS_KEY`) are used only when `DOUBAO_API_KEY` is empty.

### Weather

Live weather uses [Open-Meteo](https://open-meteo.com/), which is free and needs no API key. The rider's coordinates come from the browser's geolocation prompt. If the rider declines, there is no weather, and Max says so when asked. Where every device is in one place, such as a venue, you can set that place for riders who share no location:

```bash
DEFAULT_RIDER_LAT=
DEFAULT_RIDER_LON=
```

Max then says that the weather is for the default place, not where the rider is. Real rider coordinates always take priority when browser geolocation is granted.

Live sessions also re-fetch weather mid-ride every `WEATHER_REFRESH_MS` (default 10 minutes; `0` disables) and push the update to the HUD and hazard fusion, so a long ride doesn't keep showing the session-start snapshot.

### Relay security

The `/agent` WebSocket holds the path to your Doubao quota, so the relay supports three optional, independently configurable guards (all off by default for local development):

```bash
RELAY_AUTH_TOKEN=          # shared secret; browsers send ?token=…, the phone apps an Authorization header
RELAY_ALLOWED_ORIGINS=     # comma-separated browser Origin allowlist
RELAY_CONN_PER_MINUTE=30   # WebSocket upgrade attempts per client IP per minute (sliding 60s window)
RELAY_MAX_PAYLOAD_BYTES=393216 # hard ceiling for one reassembled WS message (default 384 KiB; must clear the 256 KiB camera.frame JSON gate)
RELAY_TRUST_PROXY=off      # read client IP from X-Forwarded-For (behind a proxy only)
RELAY_TRUSTED_PROXY_HOPS=1 # trusted proxy count; client IP is this many entries from the right of XFF
```

When a token is set, the web HUD learns it from a one-time `?token=…` page URL (then remembers it in localStorage), and the native apps take it in the 认证令牌 field in Settings. Origin checks apply only to browsers — native clients send no Origin header and are covered by the token. The rate limit is a true sliding 60-second window, so there is no burst allowance at the minute boundary. Rejected upgrades answer `401`/`403`/`429` before the WebSocket is accepted and are logged with the client address. Running the Doubao provider without a token logs a startup warning.

> **Behind a reverse proxy (the Caddy/Lightsail deploy below), set `RELAY_TRUST_PROXY=on`.** Otherwise every client is seen as the proxy's own socket address, so the per-IP rate limit collapses into a single global bucket that can lock all riders out at once. With trust on, the real client IP is read from `X-Forwarded-For` at `RELAY_TRUSTED_PROXY_HOPS` entries from the right (default `1`, matching a single Caddy) — never the leftmost entry, which the client can forge. The relay prints a startup warning if the Doubao backend runs with the limiter on but proxy trust off.

### Wake word

On the live Doubao path Max only answers when addressed by name — say **"Max"** (see _Hands-free & live weather_ above). It is on by default; turn it off so the agent replies to every utterance again:

```bash
AGENT_WAKE_WORD=off
```

The wake phrase and the 12 s follow-up window live in `shared/wake.ts`. The mock provider always responds regardless of this flag.

On an embedded board whose live backend labels no reply, a reply is not taken for a relay line while a tool call is
outstanding or a continuation of its result (including a refused call's) may still be due. That reply is judged by the
ordinary tool rules instead; the line stays pending for a later reply, bounded by its expiry. Any unlabelled reply that
is taken for the line is held until done and, with the wake word on, is heard only if every spoken turn it might answer
instead was meant for the assistant.

The same doubt applies wherever Gemini detects speech itself (no start-of-speech signal of its own): any continuation
of a tool's result is held until it is done and judged on every spoken turn it might answer instead, since it may be
the answer to speech whose words have not arrived yet. A fresh address to the assistant while an earlier turn's late
words are still open begins a new turn rather than more of that one, so the earlier turn's command is not run twice.
And after a typed message has replaced a spoken turn, words that arrive while a reply which may answer new speech is
playing are not reported as the replaced turn's: the relay opens a turn of its own, undecided until its words decide
it, instead of letting that reply through on the typed message's verdict alone. The full rules are in
`docs/backends.md`.

## API Routes

### MAX navigation reliability

Web, iOS, and Android send route-bound `nav.prompt` events to the relay. With
Doubao selected, the relay speaks navigation and generated confirmations using
MAX's selected live-session voice; native navigation does not invoke phone TTS.
Arrival suppresses any turn prompt fired by the same fix, and stop confirmation
comes from the relay. Before a route exists, native locating feedback is shown
as status text. A turn prompt is shown as it is said; one that is out of date
by the time it could be said, or cancelled before then, is neither said nor
shown. Synthesis is given 8 seconds by MAX Speech on the phones and 2 seconds
on the RDK board; a prompt whose synthesis fails is shown without being said,
without switching voices, unless it is out of date by then. A prompt that
interrupts, the honest outcome of a device action, and the board's answers to
what the rider asked of it (where they are, what the camera sees, the gallery)
cut short the reply MAX was giving, on the phones and the RDK board alike, as
does leaving the route and a turn prompt for a turn that is now. Any other line
the relay says waits for MAX's reply to end and then cuts what is left of it:
no line is said in the middle of a reply. How long it waits depends on the
line: a turn prompt for a turn ahead, until it is out of date (3 seconds); a
failed reroute, a lost location and a new route, 3 seconds; a pairing line, 5
seconds; an arrival, 8 seconds; the question that asks the rider to confirm a
destination, 10 seconds; any other line (a watch line, for one), 20 seconds.
Lines queue: a line waits behind the lines asked for before it, but not behind
one that goes out of date while it is being made: that one is given up then.
Lines that cut the reply short have a queue of their own, so they never wait
behind a line that waits for the reply to end. On the phones and the RDK board
alike a line given up so is counted as `Expired` and its synthesis is aborted. A reply that
was cut is captioned with the sentences the rider had begun to hear; one none
of whose audio had been sent gets no caption of its own, and a caption already
shown of it is finished as it stands. Doubao is told the same, and is not told
again at the rider's next turn. The rest of that reply is neither shown nor
spoken. While the rider is still speaking there is no reply to cut: the
interrupting prompt (or the device line) is said first, and the answer to what
they are asking follows it, with its captions, sent as fast as the phone or
board takes it. A second prompt or device line that cuts in before the first
has been said cuts an answer the rider never heard: none of it is played,
shown or kept in the conversation. The answer waits at most 10 seconds of its
audio for the line; past that it plays, and the line cuts it once it is ready.
A waiting answer is dropped if the rider talks over it, or if the session or
its connection to Doubao ends. When that connection drops, the captions shown
of the rider's words and of an answer cut short stay, finished as they stand. Audio still arriving from a reply they talked over is
not played; that window closes at the first half-second pause. In an English session a turn
prompt is spoken and shown in English on the phones and the board, with road and
place names as written; an instruction the relay's routing grammar does not
cover stays in Chinese. New native builds must be installed on phones to receive these changes;
a server deployment alone does not update installed apps.

Web guidance accepts browser fixes under 10 seconds old and with reported accuracy
of 50 metres or better. Stale fixes pause the HUD and request MAX's location-loss
announcement; the next accurate fix resumes the route. No maneuver or reroute is
advanced from a rejected fix. Real rides still require outdoor device verification.

Amap transport, response, credential, quota, and IP errors produce `route.unavailable`;
only a successful empty place search produces `destination.notFound`. Relay logs
retain sanitized `api.<infocode>` diagnostics without keys or query URLs. For
`api.10005` (`INVALID_USER_IP`), verify the deployed server's outbound IP in the
Amap Web Service key's IP whitelist; use the outbound IP of the server your relay runs on. While Amap refuses the key
(`server/navigation-health.ts`), a failed route is told to the rider as "this server's navigation is not set up yet,
tell the administrator", and as "today's navigation allowance is used up" when the daily quota is gone. Either clears
by itself at the next route Amap accepts, and `/ready` carries a `navigation-key-rejected` or
`navigation-quota-exhausted` warning until then ([the warnings table](deployment.md)).

`/health` includes cumulative and trailing-window `maxSpeechRequested`,
`maxSpeechDelivered`, `maxSpeechFailed`, `maxSpeechCancelled`, `maxSpeechExpired`,
`maxSpeechCongested`, and `maxSpeechLatencyMsTotal`. Divide latency total by
completed deliveries (when nonzero) for mean queue-to-audio-delivery latency in
milliseconds. Delivery measures PCM handed to the socket, not audible playback.
Compare interval deltas for failure/congestion rates; cancellations and expired
maneuvers are intentional suppression, not successful speech. On the phones these
count the turn prompts Max Speech says; on the RDK board, every line the relay
says there (device confirmations and the board's answers included), as the relay
makes its audio itself; the board never counts a line as congested. Generated PCM also
contributes to the existing downstream audio byte counter.

### `GET /health`

Returns public backend liveness, selected provider, build identity, and relay
counters. It never includes tester identities, evidence, or transcripts.

### `GET /ready`

Returns `200` only when the relay is ready to receive traffic. A production
deployment returns `503` when Doubao credentials or access control are missing,
when unprotected self-registration remains open, when account/per-user-memory
storage is unavailable, or while graceful shutdown is in progress. Load
balancers should use `/ready`; process monitors should use `/health`.

### `GET /testing/summary` · `GET /testing/sessions` · QA operations routes

Authenticated QA APIs provide a scoped summary, cursor-paginated evidence,
individual transcript replay, release runs/assignments, reviews, versioned
policies, and audit history. Testers see only their own rows and assigned work;
reviewers see the full QA corpus and operational workflows; administrators also
manage policy, roles, destructive actions, and release approval. See
[`docs/live-agent-testing.md`](live-agent-testing.md) for route and workflow
details.

Settings, Testing and Admin are separate buttons on the web app's voice screen
(Admin for administrators only); the logo at the top goes to the website's home
page. **Testing** opens a sheet with the demo ride scenarios, this session's
voice diagnostics and conversation log, and the way into the Testing workspace,
which opens at `/app#/testing/overview`, with `plans` and `evidence`
pages for assigned work, conversations, readable results, notes, and feedback.
Reviewers and administrators additionally see QA pages — `quality`, `releases`,
`diagnostics`, and `policies` — for release validation, technical diagnostics,
and versioned testing policy. Testing does not show build hashes, system IDs,
raw check details, or telemetry by default; raw technical details remain behind
explicitly labelled, initially closed disclosures for reviewers/admins only.
Incomplete recordings are separate from Passed results, including when their
automated checks passed. Mobile conversation detail hides the list filters
until **Back to results**.

Administration opens at `/#/admin/overview` for administrators only, with an
account `overview`, `accounts`, and `audit` pages. Reviewers stay in Testing;
testers are redirected to Testing. App-token copying is available in the
profile menu for reviewers (in Testing) and administrators (in Administration);
testers cannot copy tokens. Sections, selected releases/sessions, and filters
have shareable URLs and survive refresh and browser Back/Forward.
Evidence drafts are account/role-scoped in the current browser tab and survive
switching workspaces. Release approval and policy publication still require
separate review/confirmation steps, and both remain server-enforced.

### `POST /auth/register` · `POST /auth/login` · `POST /auth/logout` · `GET /auth/me`

User accounts for the testing framework, stored dependency-free in
`~/.max-relay/accounts.json` (scrypt password hashes, atomic
writes). Registration (`{username, password, displayName?}`) returns
`{ok, token, user}` and logs the user in; the **first** registered account
becomes the admin, later ones are testers. Admins can promote accounts to the
reviewer or administrator role. Auth switches on automatically once
any account exists, and it gates the whole site: the web HUD shows a
full-screen login page to anyone without a session, the `/testing/*` evidence
APIs require a login (or the relay token), `/testing/clear` requires an
**admin** login, and the `/agent` WebSocket refuses anonymous connections —
so an account is required to use the voice assistant at all, like a normal
authenticated web app. Native apps connect by signing in under 设置 → 账号,
or with the relay token (or a session token) pasted into 设置 → 连接 → 高级 →
认证令牌. Login/registration attempts are
rate-limited per IP (`AUTH_ATTEMPTS_PER_MINUTE`, default 10). On relays with
`RELAY_AUTH_TOKEN` set, self-registration additionally requires that token (or
an invite) — otherwise a stranger could mint a session that bypasses it — and
`/health` says so (`auth.inviteRequired`), so the sign-in page offers
registration only to those who can use it. The token also lets the operator
make the first account while `AUTH_REGISTRATION=off`. Users
change their own password via `POST /auth/password` (current + new password;
revokes their other sessions, including open WebSockets). Logout, account
deletion, and session expiry also disconnect matching live sockets. Set
`AUTH_REGISTRATION=off` after onboarding to
stop self-registration; `AUTH_SESSION_DAYS` controls session lifetime
(default 30). With zero accounts and no relay token, everything stays open —
the plug-and-play local demo mode.

Admins onboard testers without reopening registration: the 账号管理 section in
the full-width Admin workspace lists every account, generates **single-use 7-day invite
links** (`/app?invite=inv_…`, auto-copied; `POST /auth/admin/invites`, revoke via
`/auth/admin/invites/revoke`), makes **single-use 24-hour password reset links**
(`/app?reset=rst_…`, auto-copied; `POST /auth/admin/users/reset-link`, also open
to the relay token, which `npm run accounts:reset-link -- <username>` uses when
no admin can sign in; using one signs the account out everywhere else), and
deletes tester accounts (their sessions die
with them; admin accounts cannot be deleted — `POST /auth/admin/users/delete`,
overview at `GET /auth/admin/overview`). Reviewers and administrators can copy
their session token from the workspace profile menu (复制令牌 — reviewers in
Testing, administrators in Administration) and paste it into the iOS/Android
认证令牌 field (设置 → 连接 → 高级) when they cannot sign in there.

Authenticated conversation memory is stored separately in
`~/.max-relay/user-memory.json`. `GET /auth/memory` returns only
metadata (saved-turn/fact counts, update time, the small preference snapshot, and
`items`: what the user said about themselves, with their own words), never raw
history; `DELETE /auth/memory/items/:id` forgets one item and `DELETE /auth/memory`
forgets everything. The account bar exposes
the same operation with a two-step confirmation. Set `USER_MEMORY_FILE` to
relocate the private file or to `off` to disable server-owned cross-conversation
memory while retaining the clients' existing current-session restart snapshot.

### `POST /testing/clear`

Admin action. Open only while no relay token is set **and** no user accounts
exist; afterwards it requires an admin login session or the operator relay
token. Clears tester QA data both in memory and in the durable history file
(rewritten atomically). The web HUD exposes these as two-step-confirm buttons
in the Admin workspace.

```json
{ "scope": "all" }
{ "scope": "tester", "testerKey": "rider one@203.0.113.9" }
{ "scope": "session", "sessionId": "be8f4322-…" }
```

Responds `{ "ok": true, "removedTesters": n, "removedSessions": n }`. Clearing
a tester removes their aggregates, transcript drilldown, and session replays;
deleting a single session keeps the owning tester's lifetime traffic counters.

```json
{
  "metrics": {
    "activeSessions": 1,
    "totalSessions": 12,
    "audioUpBytes": 245760,
    "audioDownBytes": 983040,
    "controlDownBytes": 18432
  },
  "metricsWindow": {
    "minutes": 15,
    "sessionsStarted": 3,
    "audioUpBytes": 81920,
    "audioDownBytes": 327680
  },
  "testing": {
    "windowMinutes": 30,
    "catalog": {
      "campaigns": [{ "id": "release-readiness", "name": "Release Readiness" }],
      "testCases": [{ "id": "baseline-live-session", "name": "Baseline Live Session" }],
      "goldenReplays": [{ "id": "golden-wake-word-clean", "testCaseId": "wake-word-addressed-only" }]
    },
    "history": {
      "persistent": true,
      "maxSessions": 200,
      "maxTranscriptTurnsPerTester": 80,
      "maxTranscriptTurnsPerSession": 120
    },
    "totals": {
      "activeTestSessions": 1,
      "totalTestSessions": 8,
      "avgLatencyMs": 142,
      "p95LatencyMs": 280
    },
    "users": [
      {
        "testerKey": "qa-rider-1@203.0.113.9",
        "testerId": "qa-rider-1",
        "ipAddress": "203.0.113.9",
        "region": "Asia/Shanghai",
        "totalSessions": 4,
        "audioUpBytes": 120000,
        "recentTurns": [
          {
            "sessionId": "relay-abc",
            "at": 1760000012000,
            "speaker": "rider",
            "text": "Max, how is the weather?",
            "final": true
          }
        ]
      }
    ],
    "sessions": [
      {
        "sessionId": "relay-abc",
        "testerKey": "qa-rider-1@203.0.113.9",
        "testerId": "qa-rider-1",
        "ipAddress": "203.0.113.9",
        "region": "Asia/Shanghai",
        "campaignId": "release-readiness",
        "campaignName": "Release Readiness",
        "testCaseId": "baseline-live-session",
        "testCaseName": "Baseline Live Session",
        "appVersion": "0.1.0",
        "gitCommit": "abcdef012345",
        "deviceLabel": "macOS browser",
        "browserLanguage": "en-US",
        "networkType": "4g",
        "startedAt": 1760000000000,
        "endedAt": 1760000060000,
        "durationMs": 60000,
        "quality": "pass",
        "flags": [],
        "evaluation": {
          "testCaseId": "baseline-live-session",
          "testCaseName": "Baseline Live Session",
          "score": 100,
          "quality": "pass",
          "checks": [{ "id": "safety", "label": "Unsafe advice", "status": "pass" }]
        },
        "turns": [
          {
            "sessionId": "relay-abc",
            "at": 1760000012000,
            "speaker": "rider",
            "text": "Max, how is the weather?",
            "final": true
          }
        ]
      }
    ],
    "timeline": [{ "at": 1760000000000, "audioUpBytes": 32000, "audioDownBytes": 96000, "avgLatencyMs": 140 }]
  }
}
```

### `WS /agent`

Audio relay endpoint used by all clients. JSON messages are UTF-8 text frames; mic and provider
audio are binary WebSocket frames.

Client → server events (`lat`/`lon` are optional and sent only when geolocation is granted):

```json
{
  "type": "session.start",
  "sampleRate": 16000,
  "channels": 1,
  "testerId": "qa-rider-1",
  "testerRegion": "Asia/Shanghai",
  "testingCampaignId": "release-readiness",
  "testingTestCaseId": "baseline-live-session",
  "appVersion": "0.1.0",
  "gitCommit": "abcdef012345",
  "deviceLabel": "macOS browser",
  "browserLanguage": "en-US",
  "networkType": "4g",
  "voiceGender": "female",
  "voicePersonality": "concise",
  "rideMode": "navigation",
  "scenario": "commute",
  "lat": 37.57,
  "lon": 126.98
}
{ "type": "audio.start" }
{ "type": "audio.stop" }
```

Server → client events (JSON):

```json
{ "type": "session.started", "provider": "doubao", "mode": "live" }
{ "type": "status", "state": "thinking", "detail": "Max 正在思考" }
{ "type": "transcript", "speaker": "agent", "text": "...", "final": false }
{
  "type": "ride.context",
  "mode": "navigation",
  "modeLabel": "导航",
  "scenario": "commute",
  "scenarioLabel": "通勤",
  "speedKmh": 58,
  "routePhase": "城市快速路，距离出口 3.2 km",
  "network": "online",
  "batteryPct": 82,
  "hazardLevel": "caution",
  "glanceableFocus": "下一路口、距离、车道"
}
{ "type": "session.memory", "language": "zh", "lastIntent": "navigation", "responseMode": "concise" }
{ "type": "weather", "description": "晴", "temperatureC": 22, "windSpeedKmh": 10, "isDay": true }
{ "type": "metric", "latencyMs": 120 }
{ "type": "telemetry", "asrMs": 90, "thinkMs": 220, "firstAudioMs": 420, "totalMs": 1100 }
{ "type": "error", "message": "..." }
```

Browser-to-server binary messages are 16 kHz PCM16 mono audio frames. When using Doubao, server-to-browser binary messages are 24 kHz PCM16 mono voice audio frames returned by the realtime API.

The relay validates client JSON size, event types, enum values, lat/lon ranges, and audio frame
size before forwarding anything to a provider. Unknown or malformed events return an `error`
event instead of reaching Doubao.

The upstream direction is bounded too: Doubao JSON payloads over 1 MB are rejected before
parsing, reply-text extraction stops at a fixed nesting depth (so a pathological payload cannot
overflow the stack), the reconnect mic buffer is capped at 5 s and replayed gradually, upstream
PCM pauses above a 1 MB write backlog, and reply audio is abandoned explicitly when a client
socket exceeds a 512 KiB backlog instead of queueing without limit.

### `WS /companion`

The iOS Helmet Ride client connects with an authenticated **account session token**. An operator
`RELAY_AUTH_TOKEN` can authorize `/agent`, but it cannot impersonate an account or own a helmet
binding on `/companion`. Bindings are one account to one RDK device; replacing either live peer
retires the old session. Text frames carry `companion.pair`, explicit `companion.start` /
`companion.stop`, `companion.unpair`, and bounded current location fixes. Binary, malformed,
oversized, stale, duplicate, too-fast, inaccurate, and out-of-range frames are rejected.

Companion telemetry is aggregate-only (`companionEventsAccepted` and
`companionEventsRejected`); raw fixes and pairing codes are not logged, added to tester evidence,
or recorded in user memory. Current location necessarily appears in the protocol payload while
Helmet Ride is active, but it is not persisted by the relay. That payload is protected in
production `wss://` with trusted TLS; a self-signed test endpoint also uses TLS with
an explicit Debug trust opt-in. A Debug `ws://` LAN transport is not encrypted.

## Scripts

```bash
npm run dev          # Run Vite client and Express/WebSocket server
npm run build        # Type-check and build production assets
npm run generate:protocol # Regenerate TypeScript/Kotlin/Swift event contracts
npm run check:protocol # Fail when generated event contracts are stale
npm run preview      # Preview built client
npm run lint         # Lint with ESLint
npm run check:dead-code # Detect unused files, exports, and dependencies with Knip
npm run format       # Format with Prettier (format:check to verify only)
npm test             # Run the Vitest unit tests (test:watch for watch mode)
npm run check        # Local/CI gate: format, lint, unit, fault matrix, build
./start-relay.command # Double-clickable backend relay launcher for local mobile testing
```

## Build & Deployment Pipeline

### Pipeline overview

```text
 Develop              Verify                 Build                Deploy to your server
 -------              ------                 -----                ---------------------
 npm install          npm run lint           npm run build        archive committed source
 npm run dev          npm run format:check     tsc --noEmit        build archive locally
   vite  :5173        npm test (vitest)        vite build          rsync source + dist
   tsx   :8787                                 -> dist/            npm ci --omit=dev + restart
   (Vite proxy)                                                    Caddy :443 -> :8787
```

### 1. Develop

```bash
npm install      # first time only
npm run dev      # vite :5173  +  tsx watch :8787
```

### 2. Verify (quality gates)

```bash
npm run lint           # ESLint (typescript-eslint + react-hooks)
npm run check:dead-code # Knip unused-code/dependency audit
npm run format:check   # Prettier check (npm run format to auto-fix)
npm test               # Vitest unit tests
npm run test:fault-matrix # deterministic latency/error/unsafe variants
npm run check          # run the complete local/CI gate above in one command
```

GitHub Actions runs this gate plus Android unit tests/lint and iOS simulator tests on every push
and pull request (`.github/workflows/ci.yml`). Pushing a kit tag (`v*`) runs that CI again and then attaches the
Android release APK and AAB to the draft GitHub release (`release.yml`; see
[release artifacts](../android/README.md#release-artifacts)): signed when the repository's signing secrets are set,
unsigned and named so otherwise. iOS is checked in Release for the simulator only; what a TestFlight upload would
need is in the [iOS guide](../ios/README.md#release-builds-and-app-store-distribution).

### 3. Build

```bash
npm run build          # tsc --noEmit type-check, then vite build -> dist/
```

`tsc` only type-checks (`noEmit: true`); `vite build` emits the hashed client bundle to `dist/`. The server runs its TypeScript directly with `tsx`, so there is no separate server build step.

### 4. Example deployment

`deploy-lightsail.command` deploys the relay to any Ubuntu host that runs `pm2`; AWS Lightsail is the setup it was written for. A typical host looks like this:

| Item            | Value                                                                          |
| --------------- | ------------------------------------------------------------------------------ |
| URL             | `https://<your-domain>/`, with trusted HTTPS and automatic certificate renewal |
| Host            | Ubuntu; app deployed at `/home/ubuntu/app` (`LIGHTSAIL_APP_DIR`)               |
| Process manager | `pm2`, process name `max` (runs `tsx server/index.ts` on port `8787`)          |
| Reverse proxy   | `Caddy` — `:80` redirects to `:443`, terminates TLS, proxies to `:8787`        |
| Provider        | Whatever `VOICE_PROVIDER` and credentials you put in the host's own `.env`     |

Point a DNS record at the host and let Caddy obtain the Let's Encrypt certificate for it. The web app includes motorcycle helmet SVG/ICO favicons and an Apple touch icon in `public/`.

Deployment is an **rsync push from a developer machine**, not a `git pull` on the server, so the host does not need access to your Git remote.

QA evidence and operations are indexed in `~/.max-relay/testing.sqlite`; completed sessions are also appended to `sessions.jsonl` as a recovery archive. Both live outside `/home/ubuntu/app`, so deploys do not erase evidence. The default directory is owner-only (`0700`) and evidence files are `0600`. Set `TESTING_DATABASE` or `TESTING_HISTORY_DIR` to relocate them, or `TESTING_HISTORY_MAX_SESSIONS=500` to raise the in-memory dashboard window. The recovery archive is unbounded by default; `TESTING_ARCHIVE_MAX_SESSIONS` adds an explicit retention cap without truncating SQLite.

### 5. Deploy

Use a branch and pull request for every delivery. Protect `main` on your Git host
so developers may merge approved pull requests but cannot push it directly:

```bash
git switch -c improve/short-description
# edit + npm run check
git push -u origin improve/short-description
# open a pull request, record local verification, complete review, merge
git switch main
git pull --ff-only origin main
```

Then run the deploy from the project root. The server keeps its own `.env`;
credentials are never copied from a developer machine. The deploy command
refuses a dirty tree, a non-`main` branch, or a commit that does not exactly
match `origin/main` (set `LIGHTSAIL_DEPLOY_REMOTE` to use another remote). It archives and stamps that reviewed commit, builds it
locally, copies `dist/`, installs runtime-only packages remotely, activates the
prepared release with directory renames, restarts PM2, and polls both liveness
and readiness until they report the expected SHA. If activation, health, or
readiness fails, the command restores and restarts the previous release
automatically. Building locally avoids OOM failures on the small Lightsail
instance.

The script needs your own host and key. Put them in `deploy.local.env` next to it (ignored by git) or export them:

```bash
LIGHTSAIL_KEY=/path/to/key.pem \
LIGHTSAIL_HOST=ubuntu@your-server \
LIGHTSAIL_HEALTH_URL=https://your-domain/health \
LIGHTSAIL_READY_URL=https://your-domain/ready \
  ./deploy-lightsail.command
```

An intentional staging deployment from another branch requires the explicit
`LIGHTSAIL_ALLOW_NON_MAIN=on` override. Production delivery should never use it.

### RDK companion data and rollout

Set `COMPANION_BINDINGS_FILE` in the relay's protected `.env` to an explicit durable path (the
default is `~/.max-relay/companion-bindings.json`). Its parent directory must be
owned by the relay account at mode `0700`. On a new path the JSON file is normally absent until the
first successful Pair; do not create an empty-byte placeholder, because it is not a valid snapshot.
The executable acceptance preflight is deliberately scoped to the canonical default parent
`$HOME/.max-relay`. It preserves the raw parent/file arguments and rejects relative or
lexically non-canonical forms before any filesystem access. For both existing and absent parents it
validates the canonical relay home as a real relay-owned directory that is not group/world writable;
the parent must be its exact direct child and either already be a real relay-owned `0700` directory or
be created as that one leaf. It rejects unsafe ancestors, wrong-mode/symlinked paths, and dangling
final-file symlinks without mutation. A custom parent remains supported by the product, but requires
a separately reviewed full-ancestor preflight before operational acceptance. The default-path probe
uses a disposable sibling to prove write, file-fsync, same-directory rename, directory-fsync, and
cleanup. File permission, schema, relationship, and backup evidence remains pending while the final
path is absent.

The first successful binding atomically creates/replaces the JSON file at mode `0600`. After Pair,
verify it belongs to the relay account, parses as a nonempty version-1 relationship snapshot, and
leaves `/ready` healthy without printing account/device identities. The snapshot contains only
account ID, RDK device ID, and creation/update timestamps—never a pairing code or phone fix. Back up
an existing valid file with owner-only permissions before later relay changes. For recovery, stop
traffic, restore one known-good complete snapshot with the same ownership and modes, restart
`max`, and require `/ready` to return `200` before pairing. An unreadable, invalid, or
failed-to-persist snapshot makes readiness fail; `/health` can remain `200` because it is process
liveness, not permission to route traffic. The executable pre-pair and post-first-Pair commands are
in [`docs/rdk-ios-companion-acceptance.md`](rdk-ios-companion-acceptance.md).

Roll out one reviewed SHA in this order: **relay first**, then the signed iOS build, then the RDK
board. `deploy-lightsail.command` refuses a dirty tree, the wrong branch, or a local `HEAD` that
differs from `origin/main`; it archives and stamps that exact SHA, restarts the expected PM2
service `max`, and accepts the release only when both `/health` and `/ready` report the stamp.
The script's `LIGHTSAIL_KEY`, `LIGHTSAIL_HOST`, `LIGHTSAIL_APP_DIR`,
`LIGHTSAIL_HEALTH_URL`, `LIGHTSAIL_READY_URL`, and `LIGHTSAIL_DEPLOY_REMOTE` inputs identify the deployment without placing
secret values in logs or documentation. Do not use the non-main override for production.

If a stage fails, stop there. The relay deploy automatically restores the previous release after
an activation/check failure; otherwise restore the recorded previous relay release, reinstall the
previous signed iOS build, and restore the previous `/opt/max` checkout/unit files before
restarting `max-agent`. Re-run liveness, readiness, service, privacy, and pairing checks after any
rollback. The evidence template and physical checklist live in
[`docs/rdk-ios-companion-acceptance.md`](rdk-ios-companion-acceptance.md).

## Security Notes

- `.env` is ignored by git.
- Doubao credentials stay on the local server; the browser only talks to the WebSocket relay.
- Do not commit real API keys, app keys, or access tokens.
- Native bearer tokens are stored with Android Keystore-backed AES-GCM and the iOS Keychain;
  legacy plain preferences are migrated on first launch.
- Local transcript caches are keyed by immutable account UUID on web, Android,
  and iOS; changing accounts never exposes another rider's cached conversation.
- The relay enforces resource limits in both directions (payload size, text-extraction depth,
  buffered-audio caps, client backpressure) so one bad session cannot exhaust server memory.
- `/agent` access control (token, browser Origin allowlist, per-IP sliding-window rate limit) is
  described under [Relay security](#relay-security). **Behind the reverse proxy, set
  `RELAY_TRUST_PROXY=on`** — otherwise the per-IP limit collapses onto the proxy's address; and note
  the limiter reads the client IP only from the trusted right-hand `X-Forwarded-For` entry, so a
  forged header can't evade it.

## Verification

Remaining physical acceptance gaps are tracked in [live agent testing](live-agent-testing.md) and the [RDK companion acceptance checklist](rdk-ios-companion-acceptance.md).

Build, lint, and test the web/relay stack:

```bash
npm run build
npm run lint
npm test
```

Run the RDK vision tests locally with their Python dependencies (hardware cases excluded):

```bash
uv run --with-requirements rdk/vision/requirements-dev.txt python -m pytest \
  -c rdk/vision/pytest.ini -m 'not hardware' --strict-markers rdk/vision/tests
```

Smoke test health (server must be running):

```bash
curl -s http://localhost:8787/health
```

Native verification:

```bash
# Android unit tests and lint
(cd android && JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home" ./gradlew test lint)

# iOS simulator build from the repo root
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer \
  /Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild \
  -workspace ios/MaxHelmet.xcworkspace \
  -scheme MaxHelmet \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' test
```

If Xcode's command-line tools are selected instead of full Xcode, use the explicit
`DEVELOPER_DIR` form above or run `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer`
on a developer machine.

## Troubleshooting

| Symptom                             | Check                                                                                                                                                                                                                                                                                   |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/health` fails                     | Make sure `npm run dev:server` is running and port `8787` is not already occupied.                                                                                                                                                                                                      |
| Browser cannot open mic             | Use `localhost` or HTTPS; browsers block mic capture on insecure non-local origins.                                                                                                                                                                                                     |
| Native app says offline             | Verify the relay URL for emulator/simulator/LAN and confirm the server listens on `0.0.0.0`.                                                                                                                                                                                            |
| Native app says 需要登录 (HTTP 401) | Accounts are active on the relay: open 设置 → 账号 in the app and sign in with your web-platform username/password (the settings sheet opens automatically on 401). Pasting a token from the web HUD's 复制令牌（App 用） into 认证令牌 (设置 → 连接 → 高级) still works as a fallback. |
| Doubao session starts but no voice  | Confirm `DOUBAO_API_KEY` or legacy credentials, resource ID, realtime model, and voice IDs.                                                                                                                                                                                             |
| Weather does not appear             | Grant location permission or set `DEFAULT_RIDER_LAT` / `DEFAULT_RIDER_LON` in `.env`.                                                                                                                                                                                                   |
| Self-signed relay fails mobile      | On Android, install the test CA and enable device-installed CAs in Debug. On iOS, enable the Debug test-certificate option.                                                                                                                                                             |
| WebSocket test fails with `EPERM`   | The test binds `127.0.0.1`; rerun in an environment that permits local loopback listeners.                                                                                                                                                                                              |

## Next Steps

1. Add a verified nearby-stop tool; navigation is already implemented on web, iOS, and Android.
2. Replace the simulated ADAS hazard injector with real sensor input + confidence scoring.

Recently shipped (see CHANGELOG): auto-fit web cockpit (start button always visible at any viewport
height), concurrent startup weather fetch so the rider's opening words aren't clipped, relay
rate-limiter hardening (true sliding window + spoof-safe `X-Forwarded-For` behind the proxy), guided
demo ride (mock provider scenario tour), mid-ride weather refresh, helmet visual driven by the fused
hazard level, wake word ("Max") with CJK-robust matching, `/agent` relay security (token + origin
allowlist + per-IP rate limit), structured per-session server logging, adaptive TTS-fallback timeout,
transcript persistence on all three clients, and the web client refactor into focused hooks.
