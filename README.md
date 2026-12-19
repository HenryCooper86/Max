# Max: realtime voice agents for any product

English · [简体中文](README.zh-CN.md)

[![npm](https://img.shields.io/npm/v/max-voice-agent?label=max-voice-agent&color=C6F432&labelColor=0B0C0E)](https://www.npmjs.com/package/max-voice-agent)
[![License: MIT](https://img.shields.io/badge/license-MIT-2FD08A?labelColor=0B0C0E)](LICENSE)
[![Live site](https://img.shields.io/badge/live-max.bionicloud.net-12B0A0?labelColor=0B0C0E)](https://max.bionicloud.net)

[![Max: realtime voice agents for any product](public/social-preview.png)](https://max.bionicloud.net)

Max is an open kit for putting a talking, listening AI agent into your own product: a website, a web or mobile app,
a kiosk, a wearable. You run one small relay server. It holds your API keys, talks to the voice model you choose, and
gives every client the same simple WebSocket protocol. Your pages add the agent with one script tag, a React hook or a
few lines of JavaScript, and the agent can call your own code and APIs while it talks.

```html
<script src="https://voice.example.com/sdk/voice-agent.iife.js"></script>
<voice-agent relay="https://voice.example.com" token-url="/api/voice-token"></voice-agent>
```

- **Any voice model, one interface.** OpenAI Realtime, Google Gemini Live, xAI Grok Voice, ByteDance Doubao, a cascaded
  speech-to-text → any chat model → text-to-speech pipeline, or fully local open-weight models. Switch with one
  environment variable; your clients do not change.
- **Tools.** The agent looks things up and takes actions mid-sentence: functions in your relay, webhooks to any backend
  in any language (HMAC-signed), remote MCP servers, a built-in knowledge base over your own files, or functions in
  the page itself (scroll, fill a form, add to cart).
- **Phone calls.** The same assistant answers and places calls through Twilio or Telnyx, or straight from a SIP trunk or
  phone system (beta, encrypted with TLS and SRTP), transfers to a person and hangs up when it is done.
- **Whole conversations, not only turns.** Several agents with handoff, check-ins when the user goes quiet, and after
  each conversation a summary, an outcome and the fields you asked for, sent to your webhook. Signed-in users can be
  remembered between conversations; they can see what the assistant knows about them and delete any item.
- **Production details handled.** Barge-in, echo cancellation, gapless playback, reconnects that keep the
  conversation, typed input, live captions, noise handling, latency telemetry, short-lived session tokens so browsers
  never see a secret, origin allowlists and rate limits. Web, iOS and Android clients can send audio over WebRTC
  instead of a WebSocket, which holds up better on poor networks (see [WebRTC](docs/webrtc.md)).
- **Text when talking is inconvenient.** Type to the same assistant in the web, iOS and Android apps and read its
  replies: no microphone and no sound, with your tools and its memory still there. A chat model answers, so it works
  with every voice backend. An answer that runs long can be stopped, a reply can be heard in the assistant's own voice
  or copied, and it answers only in the language you chose (see [Chat](docs/chat.md)).
- **Apps that update over the air.** Your relay hosts new builds of the Android app and the helmet board's software, and
  each device checks the signature before it installs one. iPhone updates go through TestFlight (see
  [app updates](docs/updates.md)).
- **Every platform.** A web SDK with a ready-made widget, native iOS and Android clients, a Python reference device
  client and an embedded Linux client, all speaking the same [documented protocol](docs/protocol.md).
- **A look of its own.** Ten design templates and ten voice displays, or your own colours and logo. The apps, the
  widget and the Cloud console's Test tab show connecting, listening, thinking and speaking on the voice display (the
  Visor) instead of writing status text; screen readers still hear every state.
- **Try it with no keys.** The keyless demo backend runs the whole loop, tools included, before you sign up for
  anything.

## See it

Every picture shows the product as it runs today. The phone and Studio pictures open the recording they come from.

### On the phone

<table>
  <tr>
    <td align="center" valign="top" width="33%">
      <a href="https://max.bionicloud.net/video/phone-ios-en.mp4"><img src="public/video/phone-ios-en.jpg" width="230" alt="The iPhone app during a hands-free ride: the voice display, and Chat with a spoken question and its answer." /></a>
      <br /><b>iPhone</b><br /><sub>The guided demo ride with Chat open, in the iOS Simulator</sub>
    </td>
    <td align="center" valign="top" width="33%">
      <a href="https://max.bionicloud.net/video/phone-android-en.mp4"><img src="public/video/phone-android-en.jpg" width="230" alt="The Android app during the same ride, with Chat open." /></a>
      <br /><b>Android</b><br /><sub>The same ride in the Android Emulator</sub>
    </td>
    <td align="center" valign="top" width="33%">
      <a href="https://max.bionicloud.net/video/phone-templates-en.mp4"><img src="public/video/phone-templates-en.jpg" width="230" alt="The iPhone app's Settings with the list of ten design templates." /></a>
      <br /><b>Design templates</b><br /><sub>Ten looks, switched in the app's Settings</sub>
    </td>
  </tr>
</table>

### In your own page

[![The example shop with the voice widget open: the assistant's greeting, an order lookup and its result, and the jacket the page marked.](docs/screenshots/widget.jpg)](examples/web-embed/README.md)

The example shop from the [quick start](#by-hand-with-the-example-shop) with the widget open, on the keyless demo backend,
which takes typed tool calls. The relay asked the shop's backend about order A-1042 through a signed webhook, and a tool
in the page marked the jacket.

### The web app

[![The web app: the voice display with the hummingbird, the greeting, and Chat, Settings and the hands-free button.](docs/screenshots/web-app-en.jpg)](https://max.bionicloud.net/app)

The relay serves its own web app at `/app`, here with the stock helmet assistant: the voice display (the Visor), Chat,
Settings and hands-free. It follows the same template, voice display and language as the phone apps.

### Studio

<table>
  <tr>
    <td align="center" valign="top" width="50%">
      <a href="https://max.bionicloud.net/video/studio-test-en.mp4"><img src="public/video/studio-test-en.jpg" width="380" alt="The Studio test page: the voice display, a visitor asking where an order is, the tool call and the agent's answer." /></a>
      <br /><b>Test your agent</b><br /><sub>A question, an order lookup and the answer. The model and the lookup are simulated</sub>
    </td>
    <td align="center" valign="top" width="50%">
      <a href="https://max.bionicloud.net/video/studio-design-en.mp4"><img src="public/video/studio-design-en.jpg" width="380" alt="The Studio voice design page: a description of the voice, sample text, and candidates to listen to." /></a>
      <br /><b>Design a voice</b><br /><sub>Describe a voice and choose one of three candidates, with Max Speech</sub>
    </td>
  </tr>
</table>

## Quick start

You need Node.js 22.13 or newer.

### From a template, in a minute

```bash
npm create max-agent@latest my-agent
```

It asks what you are building and which voice backend to use, then makes the project, installs it and opens a page to
talk to your agent. Pick one of three templates:

| Template        | What the agent does                                                                       |
| --------------- | ----------------------------------------------------------------------------------------- |
| `receptionist`  | Answers questions about a clinic, finds free appointment times and books them.            |
| `store-support` | Tells shoppers where an order is, what is in stock and at what price, and starts returns. |
| `smart-home`    | Switches lights by room, sets the heating and says what is on.                            |

Each comes with its assistant (`assistant.config.json`), working tools on sample data (`agent-tools.ts`) and test
conversations (`agent-tests/`). The demo backend needs no key; for a real conversation, choose OpenAI, Gemini or Grok
and give your key, or add it to `.env` later. Start it again with `npm run try`. In a checkout of this repository,
`npm run template -- --template receptionist` does the same to the checkout. See [templates](templates/README.md).

To run a template online instead, with your key and nothing to install:

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/HenryCooper86/Max)

It runs the `store-support` template on OpenAI Realtime; then open `/app` on your new address and register (the first
account is the administrator). Other templates and backends, and Railway: [deployment](docs/deployment.md#one-click-on-render).

### By hand, with the example shop

```bash
git clone https://github.com/HenryCooper86/Max.git && cd Max
npm install
npm run build:sdk
```

Start the relay with the example shop assistant, using the keyless demo backend. The relay token is the secret your
own backend uses to mint short-lived tokens for browsers; any random string works locally:

```bash
RELAY_AUTH_TOKEN=dev-relay-secret TOOL_WEBHOOK_SECRET=dev-secret \
  ASSISTANT_CONFIG=examples/web-embed/assistant.config.json VOICE_PROVIDER=mock npx tsx server/index.ts
```

In a second terminal, start the example shop (your "own product") with the same two secrets:

```bash
RELAY_AUTH_TOKEN=dev-relay-secret TOOL_WEBHOOK_SECRET=dev-secret node examples/web-embed/server.mjs
```

Open <http://localhost:3000>, press the microphone button and, since the demo backend cannot understand speech, type `check stock {"product": "Trail Runner 2"}`. The
relay calls a code tool. `get_order_status {"orderId": "A-1042"}` calls a signed webhook on the shop's backend, and
`show_product {"product": "storm-shell-jacket"}` runs a tool inside the page.

To talk for real, restart the relay with a real backend:

```bash
RELAY_AUTH_TOKEN=dev-relay-secret TOOL_WEBHOOK_SECRET=dev-secret ASSISTANT_CONFIG=examples/web-embed/assistant.config.json \
  VOICE_PROVIDER=openai OPENAI_API_KEY=sk-... npx tsx server/index.ts
```

Now ask out loud: "Where is my order A-1042?" The full walkthrough, including your own assistant and production
setup, is in [getting started](docs/getting-started.md).

## Add the agent to your app

**One script tag.** The relay serves the SDK at `/sdk/`. The widget is a floating microphone button with a live
transcript and an optional text box.

```html
<script src="https://voice.example.com/sdk/voice-agent.iife.js"></script>
<voice-agent relay="https://voice.example.com" token-url="/api/voice-token" text-input></voice-agent>
```

**React.** Install the typed SDK package:

```bash
npm install max-voice-agent
```

```tsx
import { useVoiceAgent } from "max-voice-agent/react";

function Assistant() {
  const { status, transcript, start, stop } = useVoiceAgent({ url: "https://voice.example.com", token: fetchToken });
  return (
    <>
      <button onClick={status === "idle" ? start : stop}>{status === "idle" ? "Talk" : "Stop"}</button>
      {transcript.map((line) => (
        <p key={line.id}>
          {line.role}: {line.text}
        </p>
      ))}
    </>
  );
}
```

**Plain JavaScript**, for your own UI:

```js
import { VoiceAgent } from "max-voice-agent"; // or straight from your relay: https://voice.example.com/sdk/voice-agent.js

const agent = new VoiceAgent({ url: "https://voice.example.com", token: fetchToken, language: "en" });
agent.on("transcript", ({ transcript }) => render(transcript));
agent.on("status", (status) => (statusLabel.textContent = status));
talkButton.onclick = () => agent.start(); // from a click: browsers need a gesture for the microphone
```

`fetchToken` asks _your_ backend for a short-lived session token, which your backend mints with the relay's secret.
The [SDK reference](sdk/README.md) covers every option, event and method. Native apps and devices use the
[protocol](docs/protocol.md) directly.

## Give it tools

Tools are how the agent does real work. Declare them once and every voice backend that supports function calling can
use them.

```ts
// agent-tools.ts: runs inside the relay ("toolsModule" in assistant.config.json).
// Save it in the root of this checkout, next to assistant.config.json: the import below is relative to that file.
import { defineTool, defineTools } from "./server/tools/index";

export default defineTools([
  defineTool<{ orderId: string }>({
    name: "get_order_status",
    description: "Look up an order by its number, for example A-1042.",
    parameters: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"] },
    async handler({ orderId }, { userId, signal }) {
      return orders.lookup(orderId, { owner: userId, signal });
    }
  })
]);
```

```json
// assistant.config.json: a webhook tool, served by any backend in any language
{
  "tools": [
    {
      "name": "book_table",
      "description": "Book a table for a number of people at a time.",
      "parameters": {
        "type": "object",
        "properties": { "people": { "type": "integer" }, "time": { "type": "string" } },
        "required": ["people", "time"]
      },
      "webhook": { "url": "https://api.example.com/voice/book-table", "secret": "${BOOKING_WEBHOOK_SECRET}" }
    }
  ]
}
```

```js
// In the page: tools only the client can run. Pass them when you create the agent
// (with the widget, assign the same list: document.querySelector("voice-agent").tools = [...]).
const agent = new VoiceAgent({
  url: "https://voice.example.com",
  token: fetchToken,
  tools: [
    {
      name: "add_to_cart",
      description: "Add a product to the shopping cart.",
      parameters: { type: "object", properties: { sku: { type: "string" } }, required: ["sku"] },
      handler: ({ sku }) => cart.add(sku)
    }
  ]
});
```

The [tools guide](docs/tools.md) covers arguments, errors, timeouts, signatures and how to write tools a model uses
well.

## Choose a voice backend

| `VOICE_PROVIDER` | Backend                                                                                | Needs                                                                       | Tools |
| ---------------- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ----- |
| `mock`           | Keyless demo (speech detection, typed turns, real tool calls)                          | nothing                                                                     | yes¹  |
| `openai`         | OpenAI Realtime, speech to speech                                                      | `OPENAI_API_KEY`                                                            | yes   |
| `gemini`         | Google Gemini Live, speech to speech                                                   | `GEMINI_API_KEY`                                                            | yes   |
| `grok`           | xAI Grok Voice, speech to speech                                                       | `XAI_API_KEY`                                                               | yes   |
| `doubao`         | ByteDance Doubao realtime voice, strongest in Chinese                                  | `DOUBAO_API_KEY`                                                            | no    |
| `pipeline`       | Speech-to-text → any OpenAI-compatible chat model → text-to-speech                     | `PIPELINE_API_KEY` or `OPENAI_API_KEY` (none for local endpoints)           | yes   |
| `local`          | The same pipeline on your own hardware (Whisper, Ollama, Kokoro)                       | `LOCAL_VOICE=on`, or local endpoints or models set with `LOCAL_*` variables | yes   |
| `local-realtime` | A self-hosted server that speaks the OpenAI Realtime protocol                          | `LOCAL_REALTIME_URL`                                                        | yes   |
| `max-speech`     | Our own local speech server: live transcripts, smart turn-taking, any local chat model | `MAX_SPEECH_URL` or `MAX_SPEECH=on`                                         | yes   |

¹ For `"device": "app"` assistants. The stock helmet assistant's demo is a scripted ride.

**Run everything locally.** Compose needs one key set first: `echo "SPEECH_API_KEY=$(openssl rand -hex 24)" >> .env`.
`docker compose -f docker-compose.local-voice.yml up` then starts Max Speech and Ollama, and on an Apple silicon Mac
`start-speech.command` runs Max Speech natively. No cloud account or model key. See
[running locally](docs/local-models.md) and [deploying Max Speech](docs/speech-server-deployment.md).

Models, voices and endpoints are all overridable; see [voice backends](docs/backends.md) and
[running locally](docs/local-models.md). Clients may pick a backend per session when the relay allows it.

## How it works

![How Max fits together: every client talks to one relay you run, which holds the keys and connects your chosen voice model and your tools.](docs/architecture/overview.svg)

Browsers and apps never hold a model key. Each connection gets its own session on the backend you chose. Everything a
user experiences as "the assistant", from turn-taking and interruptions to tool calls and captions, lives in one shared
session core, so it behaves the same whichever model is plugged in.

![One spoken turn: listening, hearing, thinking, a tool call, speaking and barge-in, across the client, the relay and the model.](docs/architecture/turn.svg)

### Updates over the air

![App updates over the air: the relay holds the newest build of each app; the apps ask for it, check it before installing, and never go back a version.](docs/architecture/updates.svg)

Riders don't reinstall a package for every change. The Android app and the helmet board fetch new builds from your relay
and check them before installing: Android checks the hash and that the signing key is the installed app's own, and
the board checks an Ed25519 signature. Android installs when the rider taps Install, never during a hands-free
conversation; the board switches only after 10 idle minutes and rolls back a release that does not start. Apple does
not let an iPhone app replace its own code, so iOS updates come through TestFlight and the app shows a notice.
[App updates](docs/updates.md) covers how each app checks an update and how to publish one.

[Architecture](docs/architecture.md) has the rest, animated: inside the relay, the audio path, the two transports, tools,
what Max remembers, device actions and their guards, navigation, who may connect, phone calls, app updates and a
production deployment, with sequence charts, every route, setting layer, data file and module, and where to change what. The
website shows the diagrams in Chinese or English
at [max.bionicloud.net/architecture](https://max.bionicloud.net/architecture).

## Make it yours

Everything about the assistant lives in one file, `assistant.config.json`: its name, what it is for (`"device": "app"`
for a software assistant), its instructions, greeting, languages, voice, look and tools. Run `npm run setup` for an
interactive wizard, or edit it in the browser at Admin → Assistant settings. What you save there goes to the file named by
`ASSISTANT_CONFIG`, or when that is unset to Assistant settings' own copy, `~/.max-relay/assistant.config.json` (the default
`STUDIO_DIR`), which then takes precedence over this file. The [configuration reference](docs/configuration.md) lists
every key.

```json
{
  "name": "Ava",
  "device": "app",
  "languages": ["en"],
  "greeting": "Hi, I'm Ava. What can I help you with?",
  "instructions": "You are the voice assistant of the Acme Outdoor web shop. Prices are in US dollars.",
  "toolsModule": "./agent-tools.ts"
}
```

The look is two keys in that file. `template` picks one of ten design templates (`visor`, `daylight`, `beacon`, `ember`,
`holo`, `paper`, `blossom`, `forest`, `ocean`, `mono`) and `visualizer` one of ten voice displays (`wave`, `bars`,
`mirror`, `dots`, `ring`, `curve`, `ribbon`, `pulse`, `beads`, `halo`); the web, iOS and Android apps follow both. The voice display also carries the status: a
sweep while the session connects, the voice while the assistant listens and speaks, three dots while it thinks or looks
something up. The apps write words only for what a person has to read, such as a dropped connection or a muted
microphone.

`voice.style` sets how the assistant talks, one of twelve speaking styles (`concise`, `friendly`, `technical`, `rally`,
`calm`, `cheerful`, `professional`, `teacher`, `storyteller`, `caring`, `playful` and `coach`); a listener can pick
their own in the apps' Settings.

With no config file the relay runs **Max**, the motorcycle-helmet assistant this kit grew out of, with its iOS,
Android and embedded clients, navigation, camera and hazard alerts. That reference product is documented in
[docs/max-helmet.md](docs/max-helmet.md).

## Pricing

Max is free and open source under the MIT license, including for commercial products. Paid plans add services, not
features:

| Plan            | Price                                                       | For                                                                  |
| --------------- | ----------------------------------------------------------- | -------------------------------------------------------------------- |
| **Open source** | Free                                                        | Everything here, self-hosted                                         |
| **Max Cloud**   | ¥0.15/min (≈ $0.02) with your own model key, 1,000 min free | A hosted relay, no servers to run. By invitation during early access |
| **Enterprise**  | Custom                                                      | Support with an SLA, deployment help, custom integrations            |

Details in [pricing and licensing](docs/pricing.md); for an invitation or Enterprise, email
[henry.cooper86@gmail.com](mailto:henry.cooper86@gmail.com). Charging your own customers? The relay meters voice
minutes per user, can cap them, and can send each session to your billing system: see
[usage and billing](docs/usage-and-billing.md).

## Documentation

| Guide                                                    | What it covers                                                                   |
| -------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [Getting started](docs/getting-started.md)               | From clone to a voice agent in your own app, then to production                  |
| [Architecture](docs/architecture.md)                     | How every part fits together: components, data flows, storage and deployment     |
| [Web SDK](sdk/README.md)                                 | Widget, `VoiceAgent`, React hook, events, client tools                           |
| [Troubleshooting](docs/troubleshooting.md)               | The widget or SDK fails: HTTPS, microphone, blocked origins, close codes         |
| [Tools](docs/tools.md)                                   | Code, webhook, MCP and client tools; the knowledge base; signatures              |
| [Running a conversation](docs/conversations.md)          | Agents and handoff, ending, resuming, analysis, webhooks, traces                 |
| [WebRTC transport](docs/webrtc.md)                       | Sending audio over UDP on phones and poor networks                               |
| [Phone calls](docs/telephony.md)                         | Inbound and outbound calls (Twilio, Telnyx, direct SIP), transfers, keypad input |
| [Testing your agent](docs/testing-agents.md)             | Scripted and simulated conversations, an LLM judge, CI reports                   |
| [How Max compares](docs/comparison.md)                   | What agent platforms do, where Max stands, and what is not built                 |
| [Configuration](docs/configuration.md)                   | Every `assistant.config.json` key and the main environment variables             |
| [Voice backends](docs/backends.md)                       | Each backend, its settings, and adding your own                                  |
| [Protocol](docs/protocol.md)                             | The `/agent` WebSocket protocol, for custom clients in any language              |
| [Security](docs/security.md)                             | Session tokens, origins, webhook signing, prompt-injection advice                |
| [Deployment](docs/deployment.md)                         | Docker, TLS reverse proxies, scaling, health checks                              |
| [Chat](docs/chat.md)                                     | Typing to the assistant in the web, iPhone and Android apps                      |
| [App updates](docs/updates.md)                           | How the Android app, iOS app and helmet board update themselves                  |
| [Usage and billing](docs/usage-and-billing.md)           | Minutes per user, monthly allowances, billing webhooks, Stripe                   |
| [Pricing and licensing](docs/pricing.md)                 | The MIT license, Max Cloud and Enterprise                                        |
| [Running Max Cloud](docs/cloud.md)                       | Accounts, projects, prepaid top-ups, WeChat Pay and Alipay                       |
| [Hardware and audio](docs/audio/README.md)               | Putting the agent on your own device: audio contract and test bench              |
| [Running locally](docs/local-models.md)                  | Open-weight speech and chat models on your own machine                           |
| [Deploying Max Speech](docs/speech-server-deployment.md) | The local speech server on a Mac, in Docker or behind a proxy                    |
| [Examples](examples/README.md)                           | The web shop, a Python and an ESP32 device client, a local text-to-speech server |
| [Templates](templates/README.md)                         | Receptionist, store support and smart home starting points                       |

## Project layout

```text
server/            The relay: auth, session core, voice engines, tools, Studio
  providers/       The voice backend catalog and factory, plus the Doubao, mock and app-demo engines
  providers/live/  The OpenAI Realtime, Gemini Live, pipeline and Max Speech engines, plus the shared session core
  tools/           Tool definitions, webhook runner, per-session broker
speech-server/     Max Speech: the local Python speech server
sdk/               Browser SDK: VoiceAgent, React hook, <voice-agent> widget
shared/            Protocol types shared by the relay and the web clients
protocol/          JSON Schema of the protocol; generates TS, Kotlin and Swift constants
src/               The relay's own web app: landing page, Studio, admin, helmet HUD
examples/          Runnable examples
templates/         Starting points for `npm create max-agent`
packages/          create-max-agent, the template generator
docs/              Guides and the architecture diagrams
ios/ android/ rdk/ Native and embedded clients of the reference helmet assistant
```

## Development

```bash
npm run dev     # relay on :8787 and the web app on :5173 with hot reload
npm test        # unit and integration tests
npm run check   # the main CI gate: protocol, architecture diagrams, format, lint, dead code, types, tests, build
```

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first, and report security issues privately as
described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). Use it in commercial and open-source products alike.
