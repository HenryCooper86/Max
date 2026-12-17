# Configuration

Two places configure the relay:

- **`assistant.config.json`**: who the assistant is, what it does and how it looks. It is safe to keep in version
  control. `npm run setup` writes it interactively (run again, it changes only what it asks about and keeps the rest),
  and admins can edit most of it at Admin → Assistant settings.
- **Environment variables** (`.env`): secrets, the voice backend, and how the relay runs. Start from `.env.example`,
  which documents every variable.

## Where the config file is read from

The first of these that exists wins:

1. The file named by `ASSISTANT_CONFIG` (set `ASSISTANT_CONFIG=off` to ignore every config file).
2. The file Assistant settings saved: `$STUDIO_DIR/assistant.config.json` (default `~/.max-relay/`). It lives
   outside the app directory so a deploy does not erase it.
3. `assistant.config.json` in the directory the relay was started from.
4. A starter template's, when `MAX_TEMPLATE` names one: `templates/<name>/assistant.config.json`, such as
   `MAX_TEMPLATE=store-support`. This is how a relay deployed straight from the repository runs a template (see
   [one click on Render](deployment.md#one-click-on-render)); edits saved from Assistant settings still win over it.
   A name with no such folder stops the relay at startup.

With none of them, the relay runs the built-in reference assistant, Max (a motorcycle-helmet assistant). A file that
exists but is not valid JSON stops the relay at startup instead of quietly running a different assistant. Relative
paths inside the file (`logo`, `toolsModule`) are resolved against the file's own directory.

## `assistant.config.json`

Every key is optional.

### Identity and behaviour

| Key               | Type                   | Default                                 | What it does                                                                                                                                            |
| ----------------- | ---------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`            | string (≤ 24)          | `"Max"`                                 | The assistant's name. It is also its wake word, when the wake word is on.                                                                               |
| `device`          | string                 | `"motorcycle-helmet"`                   | Where the assistant lives. `"app"` is a software assistant for a website, app, kiosk or phone line. The wearables are listed [below](#devices).         |
| `instructions`    | string (≤ 8000)        | none                                    | Your instructions, added after the generated persona: product knowledge, house rules, tone, what not to do. Kept when `persona` is set.                 |
| `greeting`        | string (≤ 300)         | none                                    | Spoken once, when the microphone first opens in a session.                                                                                              |
| `persona`         | string (≤ 6000)        | generated                               | Replaces the generated persona entirely. Most assistants only need `instructions`.                                                                      |
| `developer`       | string or `null`       | none for a renamed assistant            | Who the assistant says built it. `null` or absent: it names no company and never names the underlying model.                                            |
| `identityNotes`   | string (≤ 400)         | none                                    | One or two more facts it may state about itself.                                                                                                        |
| `tagline`         | string (≤ 80)          | none                                    | A short line the apps show under the name.                                                                                                              |
| `languages`       | string array (≤ 8)     | `["en"]` for `app`; else `["zh", "en"]` | Languages it speaks, most preferred first. Prompts are written in Chinese when the first is `zh`, otherwise in English.                                 |
| `strictLanguages` | boolean                | `false` (stock Max: `true`)             | `true`: refuse other languages. `false`: prefer the listed ones but follow the user.                                                                    |
| `wakeWord`        | boolean                | `false` for `app`, else `true`          | `true`: answer only speech that says the assistant's name (then a short follow-up window). `AGENT_WAKE_WORD=off` turns it off for every assistant.      |
| `wake`            | object                 | from `name`                             | `names`: other names or common mishearings it answers to; `label`: the name shown in hints; `falseFriends`: words that contain the name but are not it. |
| `deviceLabel`     | string or `{ zh, en }` | from `device`                           | How the device is named in prompts, such as "smart ring".                                                                                               |
| `wearer`          | string or `{ zh, en }` | from `device`                           | What the person is called in prompts: "user", "rider", "guest".                                                                                         |

### Tools

| Key           | Type   | What it does                                                                                                |
| ------------- | ------ | ----------------------------------------------------------------------------------------------------------- |
| `toolsModule` | string | A TypeScript or JavaScript module whose default export is a list of code tools. Relative to this file.      |
| `tools`       | array  | Webhook tools: `name`, `description`, `parameters` and `webhook` (`url`, `headers`, `secret`, `timeoutMs`). |

Both are described in the [tools guide](tools.md). Assistant settings keeps them when it saves, but does not edit them: a
module path is code on the server's disk, so it is set by whoever deploys the relay.

Two more keys add tools from other places:

| Key          | Type                    | What it does                                                                                                                                                                                                                                                                          |
| ------------ | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcpServers` | array (≤ 8)             | MCP servers whose tools the assistant may use: `name`, `url` and `headers` (or `command`, `args`, `env`, `cwd` for a program the relay runs), `allowedTools`, `prefix`, `timeoutMs`, `backgroundTools`, `backgroundTimeoutMs`. See [remote MCP servers](tools.md#remote-mcp-servers). |
| `knowledge`  | string, array or object | Documents the assistant searches with `search_knowledge`: `files`, `text`, `maxResults`, `chunkChars`. See [knowledge base](tools.md#knowledge-base).                                                                                                                                 |

### Conversation, agents and records

These keys shape how a conversation runs and what happens to it afterwards. They apply to the relay's own assistant, not
to Max Cloud projects. Each is explained in [running a conversation](conversations.md).

| Key              | Type                     | What it does                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `conversation`   | object                   | `idleReminderSeconds`, `idleReminders`, `maxIdleReminders`, `maxDurationSeconds`, `farewell`, `endSession`, `rememberUsers`, `memorySummary` and `learnAboutUsers`: checking in on a silent user, a time limit, letting the assistant end the conversation, and remembering a user between conversations. See [checking in](conversations.md#checking-in-a-time-limit-and-ending-the-conversation). |
| `agents`         | array (≤ 12)             | Specialist agents the conversation can be handed to, each with `id`, `description`, `instructions`, an optional `tools` list, `handoffs`, `collect` (what the assistant asks the user before a handover), `onStart` on `main`, and `onEnter` for what the relay does itself on arriving. See [several agents](conversations.md#several-agents-and-handing-over).                                    |
| `analysis`       | `true` or object         | Summary, sentiment, success criteria and extracted `fields` for each finished conversation. Runs only when `CONVERSATION_WEBHOOK_URL` or `CONVERSATION_LOG_FILE` is set. See [analysis](conversations.md#analysis).                                                                                                                                                                                 |
| `privacy.redact` | `true`, `"all"` or array | Removes personal data from records that leave the relay. Kinds: `email`, `card`, `ssn`, `ip`, `phone`. See [redacting](conversations.md#redacting-personal-data).                                                                                                                                                                                                                                   |
| `guardrails`     | object                   | What the assistant must not say and users must not do, checked by the relay: `blockedTerms`, `rules`, `userRules`, `toolRules`, `checkedTools`, `resultRules`, `checkedResults`, `say`, `endConversation`, `hold`. See [guardrails](conversations.md#guardrails).                                                                                                                                   |
| `version`        | string                   | A label of your own for this state of the config, up to 64 characters. Every conversation record carries it. See [versions and A/B tests](conversations.md#versions-and-ab-tests).                                                                                                                                                                                                                  |
| `variants`       | list                     | Two to eight versions of the assistant to compare: each an `id`, a `weight` and the keys it replaces. See [versions and A/B tests](conversations.md#versions-and-ab-tests).                                                                                                                                                                                                                         |

A bad entry in any of these is skipped or ignored with a line in the relay's startup log, and the rest of the file still
applies.

Admin → Assistant settings edits only the identity, look and sound keys. When it saves, it copies `tools`, `toolsModule`,
`conversation`, `agents`, `analysis`, `privacy`, `guardrails`, `variants`, `version`, `knowledge` and `mcpServers` into its own file from the config the
relay is running (relative `knowledge` paths become absolute), so a save never drops them. Assistant settings' file then wins
over `./assistant.config.json`: change these keys there afterwards, or keep your config in a file named by
`ASSISTANT_CONFIG`, which wins over Assistant settings'.

Admin → Flow edits `agents` on a canvas and leaves the other keys as they are. It writes the same file as a save
in Assistant settings, with the same carry-over when that file does not exist yet: see [flows](conversations.md#flows).

The relay keeps the last 50 configs that were live, and Admin → Assistant settings → History goes back to any of them. See
[going back to an earlier config](conversations.md#going-back-to-an-earlier-config).

### Look and sound

These shape the relay's own web app and the native apps. The SDK widget takes its colour from its `accent` attribute
instead.

| Key                 | Type    | What it does                                                                                                                                                                                                                                                                                            |
| ------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `template`          | string  | Design template: `visor`, `daylight`, `beacon`, `ember`, `holo`, `paper`, `blossom`, `forest`, `ocean` or `mono`. Defaults to the device's.                                                                                                                                                             |
| `theme`             | object  | Token overrides on top of the template, such as `{ "radius-card": "20px" }`. Values must be colours, lengths or numbers.                                                                                                                                                                                |
| `templateSwitching` | boolean | `false` pins the template so viewers cannot pick their own.                                                                                                                                                                                                                                             |
| `accentColor`       | string  | Brand colour, `#RRGGBB`.                                                                                                                                                                                                                                                                                |
| `logo`              | string  | A square `.svg` or `.png` (≤ 512 KiB). `npm run brand` turns it into the favicon and app icons. Without one, stock Max shows its hummingbird and a configured device shows its own mark.                                                                                                                |
| `logoBackground`    | string  | Colour behind the logo where a platform needs one, `#RRGGBB`.                                                                                                                                                                                                                                           |
| `visualizer`        | string  | How the live voice is drawn: `wave`, `bars`, `mirror`, `dots`, `ring`, `curve`, `ribbon`, `pulse`, `beads` or `halo`.                                                                                                                                                                                   |
| `voice.equalizer`   | object  | Shapes the assistant's voice for every client: a `preset` (such as `flat`, `clarity`, `warm`, `open-ear`, `telephone`) and/or ten `bands` in dB (−12 to 12) and `preamp`.                                                                                                                               |
| `voice.style`       | string  | How it talks unless the listener picks a style of their own: `concise` (the default), `friendly`, `technical`, `rally`, `calm`, `cheerful`, `professional`, `teacher`, `storyteller`, `caring`, `playful` or `coach`. The web, iOS and Android apps follow it until the listener picks one in Settings. |

### Devices

`device` picks the defaults and the device-specific conduct of the generated persona.

| `device`            | For                                 | Notes                                                                         |
| ------------------- | ----------------------------------- | ----------------------------------------------------------------------------- |
| `app`               | Websites, apps, kiosks, phone lines | No wake word, riding context, built-in device actions or weather. Tools only. |
| `motorcycle-helmet` | The reference assistant             | Navigation, weather, hazard alerts, device actions                            |
| `bicycle-helmet`    | Cycling                             | Even shorter answers                                                          |
| `sunglasses`        | Open-ear audio glasses              | Asks before reading private things aloud                                      |
| `smart-glasses`     | Glasses with camera or display      |                                                                               |
| `assistive-glasses` | Blind and low-vision wearers        | Clock-direction positions, never "as you can see"                             |
| `ar-headset`        | AR glasses                          | Does not repeat what the display shows                                        |
| `vr-headset`        | VR headsets                         | Remembers the wearer cannot see the room                                      |
| `wearable`          | Any other wearable                  |                                                                               |

Capitals, surrounding spaces and `_` are ignored (`Bike_Helmet` is `bike-helmet`). These aliases name the same devices:

| Alias                                                     | Device              |
| --------------------------------------------------------- | ------------------- |
| `web`, `website`, `software`, `general`, `kiosk`, `phone` | `app`               |
| `motorcycle`, `moto`                                      | `motorcycle-helmet` |
| `bicycle`, `bike`, `bike-helmet`                          | `bicycle-helmet`    |
| `smart-sunglasses`                                        | `sunglasses`        |
| `assistive`, `low-vision`, `visually-impaired`            | `assistive-glasses` |
| `ar`, `ar-glasses`                                        | `ar-headset`        |
| `vr`, `xr`                                                | `vr-headset`        |

A family name resolves to its default device: `helmet` to `motorcycle-helmet`, `glasses` to `smart-glasses` and `other`
to `wearable`. A value that matches none of these, or none at all, gives `motorcycle-helmet`. Adding a device is adding
an entry to `server/device-presets.ts`.

### A complete example

```json
{
  "name": "Ava",
  "device": "app",
  "developer": "Acme Outdoor",
  "languages": ["en", "es"],
  "greeting": "Hi, I'm Ava from Acme Outdoor. Ask me about an order, or what's in stock.",
  "instructions": "You are the voice assistant of the Acme Outdoor web shop. Help shoppers find products, check orders and navigate the site. Prices are in US dollars. Never promise delivery dates a tool did not give you.",
  "toolsModule": "./agent-tools.ts",
  "tools": [
    {
      "name": "get_order_status",
      "description": "Look up an order by its order number, for example A-1042.",
      "parameters": {
        "type": "object",
        "properties": { "orderId": { "type": "string" } },
        "required": ["orderId"]
      },
      "webhook": { "url": "https://api.acme.example/voice/order-status", "secret": "${ORDER_WEBHOOK_SECRET}" }
    }
  ],
  "accentColor": "#0B6BFF",
  "voice": { "equalizer": { "preset": "clarity" } }
}
```

## Environment variables

The most used ones. `.env.example` documents all of them, including each backend's models and voices.

### Voice backend

| Variable                                                               | Default          | What it does                                                                                                                                                                                                                                       |
| ---------------------------------------------------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VOICE_PROVIDER`                                                       | `mock`           | The default backend: `mock`, `openai`, `gemini`, `grok`, `doubao`, `pipeline`, `local`, `local-realtime`, `max-speech`.                                                                                                                            |
| `VOICE_PROVIDER_SWITCHING`                                             | `on`             | `off` pins every session to the default. Otherwise a client may choose any backend that is set up.                                                                                                                                                 |
| `OPENAI_API_KEY`, `GEMINI_API_KEY`, `XAI_API_KEY`, `DOUBAO_API_KEY`, … |                  | Each backend's credentials. See [voice backends](backends.md).                                                                                                                                                                                     |
| `PIPELINE_LLM_IMAGES`                                                  | `off`            | `on` lets users show the assistant pictures on the `pipeline` backend. Set it only for a chat model that can see them.                                                                                                                             |
| `LOCAL_LLM_IMAGES`                                                     | `off`            | The same for the `local` and `max-speech` backends, which share `LOCAL_LLM_*`. See [pictures](backends.md#pictures).                                                                                                                               |
| `PIPELINE_FIRST_BYTE_MS`, `PIPELINE_STALL_MS`                          | `30000`, `15000` | How long the `pipeline` backend's chat model and speech server may each take to start answering, and to stall, before the reply is ended with an error. `LOCAL_*` for the `local` backend, `60000` to start. See [pipeline](backends.md#pipeline). |

### Security and access

| Variable                      | Default | What it does                                                                                                                                                                                               |
| ----------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RELAY_AUTH_TOKEN`            | none    | The relay's secret. Once set, `/agent` needs it, a [session token](security.md#session-tokens) or a login.                                                                                                 |
| `RELAY_ALLOWED_ORIGINS`       | any     | Comma-separated origins allowed to open `/agent` from a browser, such as `https://www.example.com`.                                                                                                        |
| `RELAY_CONN_PER_MINUTE`       | `30`    | `/agent` connection attempts per minute per client address.                                                                                                                                                |
| `RELAY_TRUST_PROXY`           | `off`   | `on` behind a reverse proxy, so rate limits see the real client address (`RELAY_TRUSTED_PROXY_HOPS` hops).                                                                                                 |
| `RELAY_RATE_LIMIT_PER_MINUTE` | `1200`  | HTTP requests one client address may make a minute, across every route (1 to 100000). Beyond it the relay answers 429 until the minute is over. A backstop under the per-route limits; `off` turns it off. |
| `AUTH_REGISTRATION`           | `on`    | Whether people may create accounts on the relay's own web app. The first account is the admin.                                                                                                             |
| `CONTACT_EMAIL`               | none    | Where your users write for an account, an invitation or help: shown on the sign-in page, in the console and on the pricing page, and reported in `/health`. Without it no address is shown.                |

Behind Caddy, nginx or any other proxy, `RELAY_TRUST_PROXY=on` is required: with it off, every visitor shares the proxy's
address and one of them can use up the login and connection limits for everyone. See
[deployment](deployment.md#reverse-proxy-with-tls).

### Public demo

With `PUBLIC_DEMO=on`, a visitor of the relay's own homepage can talk to the assistant without an account. It uses the
configured `VOICE_PROVIDER`, and you pay for it. Every limit is the relay's own.

| Variable                    | Default | What it does                                                                                                                 |
| --------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_DEMO`               | `off`   | `on` puts a "Talk to Max" button in the homepage's demo section.                                                             |
| `PUBLIC_DEMO_SECONDS`       | `60`    | Conversation time for one visitor a day, in one conversation or several (5 to 600). A visitor is an address, or an IPv6 /64. |
| `PUBLIC_DEMO_DAILY_MINUTES` | `60`    | Conversation time for all visitors together a day (1 to 1440).                                                               |
| `PUBLIC_DEMO_CONCURRENT`    | `3`     | Demo conversations at the same time (1 to 100).                                                                              |

- Days are UTC. A conversation counts as at least 5 seconds.
- A value the relay cannot use is reported in the startup log, and the default is used.
- The button is shown only while the voice backend has its credentials.
- The day's total is kept in `public-demo.json` in the relay's data directory. If that file cannot be read, nobody is
  let in and `/ready` lists `public-demo-storage-unavailable`. Repair or delete the file, then restart the relay.
- Demo minutes are in the [usage report](usage-and-billing.md#see-usage) as `public-demo`. `USAGE_MONTHLY_MINUTES` does
  not apply to them.
- Behind a reverse proxy, set `RELAY_TRUST_PROXY=on`, or all visitors share one visitor's time.

What a demo conversation can do is in [security](security.md#the-public-demo).

### Map tiles (Amap)

With `AMAP_JS_KEY` and `AMAP_JS_SECRET` set, the web app draws the route on an Amap map. The map's requests go through
the relay (`/_AMapService/…`), which signs them with the secret, so the secret never reaches a browser. Each signed
request spends your Amap quota, and anyone who can reach the relay can send one, so the proxy is bounded:

| Variable                | Default | What it does                                                                    |
| ----------------------- | ------- | ------------------------------------------------------------------------------- |
| `AMAP_PROXY_PER_MINUTE` | `600`   | Requests one client address may send through the proxy per minute (1 to 10000). |

- A map stays far below the limit: a tile, a style or a search result is one request. Beyond it the proxy answers `429`.
  Behind a reverse proxy, set `RELAY_TRUST_PROXY=on`, or all visitors share one limit.
- An answer larger than 8 MiB is not passed on (the map gets `502`). A real one is a few hundred KB.
- A request whose `Referer` names another site is refused. One with no `Referer` is served, because the relay sends its
  own pages with `Referrer-Policy: no-referrer`: that is what the real map's requests look like. Any script can invent
  a `Referer`, so the limit and the size cap are what bound the proxy.

### Monitoring and logs

| Variable        | Default | What it does                                                                                                      |
| --------------- | ------- | ----------------------------------------------------------------------------------------------------------------- |
| `METRICS_TOKEN` | none    | Turns on `GET /metrics` (Prometheus text format) for `Authorization: Bearer <token>`. Unset: the endpoint is 404. |
| `LOG_FORMAT`    | `text`  | `json` writes one JSON object per line: `time`, `level`, `scope`, `message` and the event's fields.               |
| `LOG_LEVEL`     | `info`  | `debug`, `info`, `warn` or `error`.                                                                               |

`METRICS_TOKEN` is its own secret, separate from `RELAY_AUTH_TOKEN`, so a monitoring system can read counters without
being able to open voice sessions. Use a long random value (`openssl rand -hex 32`). What `/metrics` exports is listed in
[deployment](deployment.md#metrics).

Code in the relay can add its own numbers to `/metrics` with `registerMetricsSource(() => ({ ... }))` from
`server/prometheus.ts`. Each key becomes a metric name (camelCase is snake-cased and `max_` is prefixed). A name ending
in `_total` is exposed as a counter, anything else as a gauge.

### Conversation records and analysis

All of these are off until set. See [after the conversation](conversations.md#after-the-conversation).

| Variable                           | Default    | What it does                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CONVERSATION_WEBHOOK_URL`         | off        | POSTed a signed `conversation.ended` record when each conversation ends. HTTPS, or plain HTTP to a local or private host.                                                                                                                                                                                                                                                                     |
| `CONVERSATION_WEBHOOK_SECRET`      | none       | Signs those requests, exactly like [tool webhooks](tools.md#verifying-the-signature).                                                                                                                                                                                                                                                                                                         |
| `CONVERSATION_LOG_FILE`            | off        | A file the same record is appended to, one JSON object per line.                                                                                                                                                                                                                                                                                                                              |
| `CONVERSATION_RECORDING`           | off        | `phone` records the audio of phone calls, `on` of every conversation. See [recording the audio](conversations.md#recording-the-audio).                                                                                                                                                                                                                                                        |
| `CONVERSATION_RECORDING_DIR`       | none       | Where the recordings go, one WAV file for each conversation. Required for recording.                                                                                                                                                                                                                                                                                                          |
| `CONVERSATION_RECORDING_KEEP_DAYS` | for ever   | Delete recordings older than this many days (1 to 3650).                                                                                                                                                                                                                                                                                                                                      |
| `TEXT_LLM_BASE_URL`                | by backend | The OpenAI-compatible endpoint that answers [text chats](protocol.md#text-chats), used together with `TEXT_LLM_MODEL`. Unset, it follows the voice backend the user talks to. A local one: `LOCAL_LLM_*` and nothing else, so typed words stay on your hardware. Doubao: `ARK_*`, then `PIPELINE_LLM_*` or `OPENAI_API_KEY`. Any other: the same two the other way round, then `LOCAL_LLM_*`. |
| `TEXT_LLM_API_KEY`                 | none       | That endpoint's key.                                                                                                                                                                                                                                                                                                                                                                          |
| `TEXT_LLM_MODEL`                   | by backend | The model that answers text chats.                                                                                                                                                                                                                                                                                                                                                            |
| `TEXT_LLM_REASONING_EFFORT`        | none       | Sent as `reasoning_effort` to that model.                                                                                                                                                                                                                                                                                                                                                     |
| `TEXT_LLM_IMAGES`                  | `off`      | `on` when that model can see pictures. The Ark model is taken to.                                                                                                                                                                                                                                                                                                                             |
| `TEXT_CHAT`                        | on         | `off` refuses text chats. They are also off when there is no chat model.                                                                                                                                                                                                                                                                                                                      |
| `ANALYSIS_LLM_BASE_URL`            | none       | An OpenAI-compatible endpoint for the `analysis` key. Without it, the pipeline's chat model or a local one is used.                                                                                                                                                                                                                                                                           |
| `ANALYSIS_LLM_API_KEY`             | none       | That endpoint's key.                                                                                                                                                                                                                                                                                                                                                                          |
| `ANALYSIS_LLM_MODEL`               | none       | The model for the analysis. Falls back to `PIPELINE_LLM_MODEL`, then `gpt-4o-mini` (or `LOCAL_LLM_MODEL`, then `qwen3:8b`, for a local model).                                                                                                                                                                                                                                                |
| `GUARDRAILS_LLM_BASE_URL`          | none       | An OpenAI-compatible endpoint that judges `guardrails.rules`, `userRules`, `toolRules` and `resultRules`. Without it, the analysis model above. See [guardrails](conversations.md#guardrails).                                                                                                                                                                                                |
| `GUARDRAILS_LLM_API_KEY`           | none       | That endpoint's key.                                                                                                                                                                                                                                                                                                                                                                          |
| `GUARDRAILS_LLM_MODEL`             | none       | The model that judges. Alone, it changes only the model name.                                                                                                                                                                                                                                                                                                                                 |

### Knowledge base

See [turning on embeddings](tools.md#turning-on-embeddings). Off until `KNOWLEDGE_EMBEDDINGS_MODEL` is set.

| Variable                        | Default                             | What it does                                                                                  |
| ------------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------- |
| `KNOWLEDGE_EMBEDDINGS_MODEL`    | off                                 | An embeddings model. Turns on hybrid (keyword and meaning) search of the knowledge base.      |
| `KNOWLEDGE_EMBEDDINGS_BASE_URL` | `https://api.openai.com/v1`         | An OpenAI-compatible `/embeddings` endpoint. HTTPS, or plain HTTP to a local or private host. |
| `KNOWLEDGE_EMBEDDINGS_API_KEY`  | `OPENAI_API_KEY`                    | The key. `OPENAI_API_KEY` is used only with the default OpenAI URL.                           |
| `KNOWLEDGE_EMBEDDINGS_CACHE`    | `<studio dir>/knowledge-embeddings` | A directory where vectors are cached across restarts, or `off`.                               |
| `KNOWLEDGE_MAX_PASSAGES`        | `100000`                            | The most passages that get embeddings. Above it the whole knowledge base stays on keywords.   |

### Tracing

Conversations are exported as OpenTelemetry traces (OTLP over HTTP with JSON) when an endpoint is set. See
[tracing](conversations.md#tracing).

| Variable                             | Default     | What it does                                                               |
| ------------------------------------ | ----------- | -------------------------------------------------------------------------- |
| `OTEL_EXPORTER_OTLP_ENDPOINT`        | none        | The collector's base URL; `/v1/traces` is added.                           |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | none        | The full traces URL. Wins over the one above.                              |
| `OTEL_EXPORTER_OTLP_HEADERS`         | none        | Headers on every export, as `name=value,name2=value2`, values URL-encoded. |
| `OTEL_EXPORTER_OTLP_TRACES_HEADERS`  | none        | The same, for traces only. Wins when it is not empty.                      |
| `OTEL_SERVICE_NAME`                  | `max-relay` | The service name on the spans.                                             |
| `OTEL_SDK_DISABLED`                  | off         | `true` turns tracing off.                                                  |
| `MAX_TRACE_CONTENT`                  | off         | `on` adds what was said to the spans (redacted per `privacy.redact`).      |

### Phone calls

Set `TWILIO_AUTH_TOKEN` to turn phone calls on through Twilio, or `TELNYX_WEBHOOK_SECRET` and `TELNYX_PUBLIC_KEY` for
Telnyx. Both carriers can be set. `SIP_LISTEN` turns on [direct SIP](telephony.md#direct-sip-beta) (beta) as well.
See [phone calls](telephony.md).

| Variable                      | Default          | What it does                                                                                                                        |
| ----------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `TWILIO_AUTH_TOKEN`           | none             | Your Twilio auth token. Turns telephony on and checks Twilio's webhook signatures.                                                  |
| `TWILIO_ACCOUNT_SID`          | none             | Needed to transfer calls and place outbound calls.                                                                                  |
| `TWILIO_PHONE_NUMBER`         | none             | The number outbound calls come from, in E.164 form.                                                                                 |
| `TELEPHONY_PUBLIC_URL`        | derived          | The relay's public address as Twilio reaches it. Set it behind a proxy or a tunnel.                                                 |
| `TELEPHONY_TRANSFER_NUMBERS`  | none             | Where the assistant may transfer a call: `support=+14155550100,sales=sip:sales@example.com`.                                        |
| `TELEPHONY_WARM_TRANSFER`     | `off`            | `on` or `confirm`: [warm transfers](telephony.md#warm-transfers) on Twilio, and on direct SIP with a `SIP_TRUNK`.                   |
| `TELEPHONY_TRANSFER_PROMPT`   | English          | With `confirm`: the line that asks the person who picks up to press a key.                                                          |
| `TELEPHONY_MAX_CALLS`         | `20`             | Simultaneous calls, 1 to 1000, on each carrier.                                                                                     |
| `CAMPAIGNS_FILE`              | none             | Where [call campaigns](telephony.md#calling-a-list-of-numbers) are kept between restarts. Without it they are lost at a restart.    |
| `TELNYX_WEBHOOK_SECRET`       | none             | The secret in the voice URL you give Telnyx. With the public key, turns Telnyx calls on.                                            |
| `TELNYX_PUBLIC_KEY`           | none             | Your Telnyx account's public key. Required: it checks Telnyx's signature on every media stream.                                     |
| `TELNYX_API_KEY`              | none             | With `TELNYX_ACCOUNT_SID`: needed to transfer calls and place outbound calls.                                                       |
| `TELNYX_ACCOUNT_SID`          | none             | Your Telnyx account id.                                                                                                             |
| `TELNYX_APPLICATION_SID`      | none             | The TeXML application outbound calls are placed through.                                                                            |
| `TELNYX_PHONE_NUMBER`         | none             | The Telnyx number outbound calls come from, in E.164 form.                                                                          |
| `TELNYX_UNSIGNED_STREAMS`     | off              | `allow` runs Telnyx without the public key. See [phone calls](telephony.md#how-the-relay-knows-it-is-telnyx) first.                 |
| `SIP_LISTEN`                  | none             | Beta. Where to listen for SIP, such as `udp:0.0.0.0:5060,tls:0.0.0.0:5061`. Turns [direct SIP](telephony.md#direct-sip-beta) on.    |
| `SIP_ALLOWED_SOURCES`         | none             | Addresses and ranges (`203.0.113.0/24`) that may send SIP. Without it every request is ignored.                                     |
| `SIP_PUBLIC_ADDRESS`          | derived          | The IP address the trunk or PBX reaches the relay at, for `Contact` and SDP. Set it behind NAT.                                     |
| `SIP_RTP_PORTS`               | `10000-10199`    | UDP ports for call audio. Each call takes two, so the default holds 100 calls.                                                      |
| `SIP_CODECS`                  | `opus,pcmu,pcma` | The codecs accepted, in order of preference.                                                                                        |
| `SIP_INBOUND_SECRET`          | none             | A password callers must also answer a digest challenge with, on top of the address check.                                           |
| `SIP_TRUNK`                   | none             | Where placed calls go, such as `sip:trunk.example.com;transport=tcp` or `sips:trunk.example.com`. Its addresses may also send SIP.  |
| `SIP_USERNAME`                | none             | The trunk's digest user name, for calls it challenges and for registering.                                                          |
| `SIP_PASSWORD`                | none             | The trunk's digest password.                                                                                                        |
| `SIP_REGISTER`                | `off`            | `on`: register with the trunk or PBX as `SIP_USERNAME`, and keep the registration fresh.                                            |
| `SIP_CALLER_ID`               | none             | The number placed calls come from, in E.164 form (or a user name the PBX knows).                                                    |
| `SIP_TLS_CERT`, `SIP_TLS_KEY` | none             | The relay's certificate and key for `tls:` addresses, as files or PEM text. See [encryption](telephony.md#encryption-tls-and-srtp). |
| `SIP_TLS_CA`                  | none             | A CA to trust besides the ones Node.js ships with, for a trunk or PBX with its own.                                                 |
| `SIP_SRTP`                    | `optional`       | Encrypted audio (SRTP with SDES keys, over TLS only): `required`, `optional` or `off`.                                              |

### Noise suppression

A browser cleans up its own microphone. A phone call from a street, or a device with a bare microphone, does not, and
a fan or traffic can make a model think the user is speaking. With `NOISE_SUPPRESSION=phone` or `on`, the relay runs
[RNNoise](https://jmvalin.ca/demo/rnnoise/), a small neural noise suppressor, over the microphone audio before any
backend hears it. It works the same for every backend. A device that says it suppresses noise itself
(`audio.noiseSuppression: true` in `session.start`, or with `audio.start`, which the web app and the web SDK send
from what the browser reports about its microphone) is left alone: cleaning audio twice costs speech.

- It costs about 0.2 ms of CPU for each 10 ms of audio, and adds 20 ms of delay.
- Steady noise (fans, hum, hiss, road noise) is removed almost entirely. A second person talking is not noise to it.
- Web clients already have the browser's own suppression, so `phone` is the usual choice.
- It can make speech harder to recognise. On 335 recordings, clean and in noise, transcribed by Whisper large-v3-turbo, 12% of the
  words were wrong without it and 19% with it. Leave `on` off with the `pipeline`, `local` and `max-speech` backends:
  their speech detector does not need it. With a realtime backend, try both on your device. Phone audio was not
  measured.
- OpenAI Realtime has its own setting as well, `OPENAI_NOISE_REDUCTION`: see [voice backends](backends.md#openai).

In the relay's tests it is run on a recorded voice in fan noise: the voice comes through within 3 dB of its level and
the noise between words drops by more than 20 dB.

### WebRTC

Set `WEBRTC=on` to let clients choose WebRTC instead of the WebSocket for their audio. See [WebRTC transport](webrtc.md).

| Variable              | Default | What it does                                                                                      |
| --------------------- | ------- | ------------------------------------------------------------------------------------------------- |
| `WEBRTC`              | off     | `on` turns the transport on.                                                                      |
| `WEBRTC_PUBLIC_IP`    | none    | The relay's public IP addresses, comma-separated. Needed behind NAT.                              |
| `WEBRTC_UDP_PORTS`    | any     | The UDP port range to use, such as `50000-50100`. Open it in the firewall.                        |
| `WEBRTC_ICE_SERVERS`  | none    | STUN and TURN servers for the relay, as a JSON list. The relay contacts none unless you set this. |
| `WEBRTC_MAX_SESSIONS` | `100`   | Simultaneous WebRTC sessions, 1 to 5000, and never more than the port range holds.                |

### Behaviour

| Variable                                    | Default                         | What it does                                                                                                                                                             |
| ------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ASSISTANT_CONFIG`                          | none                            | Path of the config file, or `off`.                                                                                                                                       |
| `MAX_TEMPLATE`                              | none                            | A starter template to run when there is no config file: `receptionist`, `store-support` or `smart-home`.                                                                 |
| `STUDIO_DIR`                                | `~/.max-relay`                  | Where Assistant settings keeps its config, its history, the logo and saved backend keys.                                                                                 |
| `UPDATES_DIR`                               | `~/.max-relay/updates`          | Where the relay serves app updates from (`/updates/…`); `npm run publish:updates` fills it. It does not follow `STUDIO_DIR`. See [updates](updates.md).                  |
| `USER_MEMORY_FILE`                          | `~/.max-relay/user-memory.json` | Where what the relay remembers about each user is kept. `off` turns all memory off. See [remembering a user](conversations.md#remembering-a-user-between-conversations). |
| `AGENT_WAKE_WORD`                           | `on`                            | `off` turns the wake word off for every assistant.                                                                                                                       |
| `NOISE_SUPPRESSION`                         | `off`                           | `phone` cleans the audio of phone calls, `on` of every session. See below.                                                                                               |
| `VOICE_EQUALIZER_ADJUSTABLE`                | `on`                            | `off` stops users changing the voice equaliser.                                                                                                                          |
| `RELAY_IDLE_TIMEOUT_MS`                     | `600000`                        | Closes a session with no client traffic after this long (close code 4001).                                                                                               |
| `RELAY_HEARTBEAT_MS`                        | `30000`                         | How often the relay pings clients to find dead connections.                                                                                                              |
| `PORT`                                      | `8787`                          | The relay's port.                                                                                                                                                        |
| `USAGE_MONTHLY_MINUTES`                     | off                             | Voice minutes each user may use per month. See [usage and billing](usage-and-billing.md).                                                                                |
| `USAGE_WEBHOOK_URL`, `USAGE_WEBHOOK_SECRET` | off                             | Where each finished session's usage is POSTed, and its signing secret.                                                                                                   |
