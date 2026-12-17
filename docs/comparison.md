# How Max compares

This page lists what voice-agent platforms are expected to do, says for each whether Max does it, and names what Max
does not do yet. It was last checked in November 2026 against the public documentation of hosted agent platforms
(Vapi, Retell AI, ElevenLabs Agents, Bland), open-source frameworks (LiveKit Agents, Pipecat) and the vendors' own
realtime APIs (OpenAI Realtime, Gemini Live, Grok Voice). These products change every month. Check their documentation
before you rely on a comparison, and tell us when this page is out of date.

Max is a different kind of product from most of that list. It is a relay you run yourself, under the MIT license, that
puts one protocol in front of eight voice backends. A hosted platform is a service you rent that also resells the phone
numbers, models and voices. If you want nothing to run, a hosted platform or [Max Cloud](cloud.md) fits better. If you
want to own the stack, keep your own model keys, run on your own hardware or put an agent on a device, read on.

## What agent platforms do, and where Max stands

"Yes" means the feature is in this repository and covered by its tests. "Partly" is explained in the note. "No" means
it is not built; see [not built yet](#not-built-yet).

### The conversation

| Capability                                            | Max | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------- | --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Speech-to-speech models                               | Yes | OpenAI Realtime, Gemini Live, Grok Voice, Doubao. See [voice backends](backends.md).                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Cascaded speech-to-text → chat model → text-to-speech | Yes | Any OpenAI-compatible endpoints, hosted or local.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Barge-in                                              | Yes | On every live backend, including phone calls.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Turn detection                                        | Yes | Tunable per backend. Learned end-of-turn detection with OpenAI (`semantic_vad`) and Max Speech, and with `TURN_DETECTOR=max-speech` the relay's own in front of OpenAI Realtime, Gemini Live and Grok; the vendor's own otherwise.                                                                                                                                                                                                                                                                                    |
| Noise suppression                                     | Yes | In the relay for any backend and for phone calls (RNNoise), the browser's own on the web, and OpenAI's setting.                                                                                                                                                                                                                                                                                                                                                                                                       |
| Speech detection in noise                             | Yes | The cascaded backends find the user's turns in the relay with Silero VAD, a neural network that tells a voice from engine, traffic and wind noise; Max Speech has the same detector. The realtime backends use their vendor's. See [how the relay hears the user](backends.md#how-the-relay-hears-the-user).                                                                                                                                                                                                          |
| Voice equaliser                                       | Yes | Ten bands and a preamp on the reply audio of every backend, set in the assistant config or per session by the user.                                                                                                                                                                                                                                                                                                                                                                                                   |
| Typed input and live captions                         | Yes |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Greeting, check-ins on silence, time limit            | Yes | [Running a conversation](conversations.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| The agent ends the conversation itself                | Yes | The `end_session` tool; always on for phone calls.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Several agents with handoff, and a flow builder       | Yes | Per-agent instructions and tools. Handoffs can be limited to the arrows you draw, each with a condition, in the config or on a canvas (Admin → Flow). The relay refuses a handover along no arrow. Conditions are judged by the model. A step can also say a fixed sentence, call a tool and branch on its answer with no model deciding, on a handover (`onEnter`) or when a conversation starts (`onStart`), with values the assistant has to collect from the user first (`collect`) or kept from a tool's answer. |
| Conversation survives a dropped connection            | Yes | For 10 minutes, in the relay's memory.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Memory across conversations                           | Yes | Recent turns and a profile of what the user said about themselves (name, home, work, people, tastes, things to remember), per user, with routes to forget one item or the whole user. With `memorySummary`, older turns are folded into a summary a chat model writes.                                                                                                                                                                                                                                                |
| Images or video in the conversation                   | Yes | A picture, with or without words, to the conversation's model, and the camera or the screen as live video, a frame a second, which the model sees with what the user says: `sendImage` and `startVideo` in the web SDK, buttons in the widget. The iOS and Android clients have a picture button and a camera button. Camera frames for the helmet. See item 4 below for what it is not.                                                                                                                              |
| Wake word                                             | Yes | Uncommon on agent platforms; it comes from Max's device origins.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

### Tools and knowledge

| Capability                             | Max | Notes                                                                                                                                                 |
| -------------------------------------- | --- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server-side functions                  | Yes | Code tools and HMAC-signed webhook tools. See [tools](tools.md).                                                                                      |
| Client-side functions                  | Yes | The page or app runs the tool: scroll, fill a form, add to cart.                                                                                      |
| MCP servers                            | Yes | Streamable HTTP, and local servers the relay runs as programs (stdio).                                                                                |
| Knowledge base                         | Yes | Search over your files, built in: keyword (BM25), or hybrid with any embeddings endpoint. Up to 100,000 passages, with the embeddings cached on disk. |
| Tools that keep running while it talks | Yes | Mark a tool `background`, wherever it runs (webhook, code, the page, an MCP server): the agent carries on and reports the result when it comes.       |

### Phone calls

| Capability                                  | Max    | Notes                                                                                                                                                                                                         |
| ------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inbound and outbound calls                  | Yes    | Through Twilio or Telnyx, or straight from a SIP trunk or phone system. See [phone calls](telephony.md).                                                                                                      |
| Transfer to a person, keypad input, hang up | Yes    | To numbers you list. On Twilio and direct SIP a transfer can be warm: whoever picks up is told what the call is about, and the caller is back with the assistant when nobody takes it.                        |
| Answering-machine detection                 | Yes    | Twilio's; a voicemail message can be left. Not on Telnyx yet.                                                                                                                                                 |
| A second carrier                            | Yes    | Telnyx, written to its documentation; not run on a real call.                                                                                                                                                 |
| Direct SIP trunks and phone systems         | Partly | Beta: answers, places and transfers calls, registers, and encrypts them (TLS and SRTP). Tested against Asterisk and SIPp in CI, not yet through a real trunk. See [direct SIP](telephony.md#direct-sip-beta). |
| Call recording                              | Yes    | Stereo WAV, user and assistant on separate channels, off by default. See [recording](conversations.md#recording-the-audio).                                                                                   |
| Batch outbound campaigns                    | Yes    | A list of numbers, retries and calling hours. Tested against stand-ins, not on real calls. See [campaigns](telephony.md#calling-a-list-of-numbers).                                                           |
| Buying numbers                              | No     | Numbers stay in your carrier account.                                                                                                                                                                         |

### Operating it

| Capability                             | Max    | Notes                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Summary, outcome and extracted fields  | Yes    | After each conversation, to a webhook or a log file.                                                                                                                                                                                                                                                                                                                                                                   |
| Personal-data redaction                | Partly | Pattern-based: emails, phone numbers, card numbers, SSNs, IP addresses. Text only.                                                                                                                                                                                                                                                                                                                                     |
| Guardrails on what is said and done    | Partly | Blocked terms stopped before they are shown; rules for the assistant and for users judged by a model; rules for tools judged before a tool runs, and rules for what tools return judged before the assistant reads it. On the cascaded backends `hold` has each sentence judged before it is spoken; on the speech-to-speech backends rules are judged while it speaks. See [guardrails](conversations.md#guardrails). |
| Automated tests with simulated users   | Yes    | Scripted and model-played users, an LLM judge, pass rates. See [testing](testing-agents.md).                                                                                                                                                                                                                                                                                                                           |
| Traces                                 | Yes    | OpenTelemetry (OTLP/HTTP), a span per session, turn and tool call.                                                                                                                                                                                                                                                                                                                                                     |
| Metrics, latency per turn              | Yes    | Prometheus `/metrics` and per-turn telemetry events.                                                                                                                                                                                                                                                                                                                                                                   |
| Usage metering and limits              | Yes    | Per user and month. See [usage and billing](usage-and-billing.md).                                                                                                                                                                                                                                                                                                                                                     |
| Agent versions and A/B tests           | Yes    | A `version` label on every record, `variants` that split conversations by weight, with counts per variant and a test of whether their success rates differ by more than chance, and the last 50 configs kept with a way back to each. A Max Cloud project keeps only its live and previous settings, and can go back to the previous ones. See [versions and A/B tests](conversations.md#versions-and-ab-tests).       |
| Compliance attestations (SOC 2, HIPAA) | No     | Self-hosting puts compliance in your hands; we hold no attestations.                                                                                                                                                                                                                                                                                                                                                   |

### Reaching users

| Capability                     | Max | Notes                                                                                         |
| ------------------------------ | --- | --------------------------------------------------------------------------------------------- |
| Web widget and JavaScript SDK  | Yes | One script tag, a React hook, or the `VoiceAgent` class.                                      |
| Native iOS and Android clients | Yes | Source included.                                                                              |
| Devices and embedded Linux     | Yes | A Python reference client, an embedded client, a documented audio contract.                   |
| WebRTC transport               | Yes | In the web, iOS and Android clients, with fallback to the WebSocket. See [WebRTC](webrtc.md). |
| Avatars                        | No  |                                                                                               |

## What Max does that hosted platforms usually do not

- **You run it.** The whole stack is in this repository under the MIT license. Model keys, transcripts and audio stay
  on your servers, and nothing is billed per minute unless you choose Max Cloud.
- **One protocol in front of every model.** Clients speak one [documented protocol](protocol.md). Changing from OpenAI
  to Gemini to a local model is one environment variable, and a client can pick a backend per session.
- **It runs with no cloud at all.** [Max Speech](local-models.md) with a local chat model gives live transcripts,
  learned turn-taking and tool calls on your own hardware. Tools, knowledge search, MCP, handoff, ending a
  conversation and post-conversation analysis were all tested end to end with an 8-billion-parameter chat model
  running on a laptop.
- **It is built for devices as well as browsers.** Wake word, an audio contract for hardware, and clients for iOS,
  Android and embedded Linux.
- **Tools in the page.** The agent can act in the user's own browser tab, which a server-side platform cannot reach.
- **Small models are handled, not assumed away.** When a small model says "let me check" and then calls nothing, the
  cascaded backends notice and ask it again, so the user is not left waiting.

## Not built yet

In rough order of how much they would matter to most users:

1. **A turn detector that needs no server of yours, and telling voices apart.** With `TURN_DETECTOR=max-speech`
   the relay takes the turns on OpenAI Realtime, Gemini Live and Grok with a learned detector, which waits when the
   user pauses in the middle of a thought. It runs on a [Max Speech](speech-server-deployment.md) server (an Apple
   silicon Mac or a GPU); without one, each backend uses its own detection. Doubao always uses its own. What is sent
   to the three vendors for it was built to their documentation and not run against their servers. Noise
   suppression is steady-noise removal: it does not separate the user from other people talking nearby.
2. **Direct SIP through a real trunk, and Telnyx on a real call.** [Direct SIP](telephony.md#direct-sip-beta) is
   built, encrypted and tested against Asterisk in CI, but no call has gone through a real trunk yet, so it is a beta.
   Telnyx was written to its documentation and has not been run on a real call either.
3. **A vector database for very large knowledge bases.** The built-in knowledge base holds its index in memory and
   compares a question with every passage: measured at 100,000 passages, not beyond. For a larger collection, call
   your own search from a tool or an MCP server.
4. **A model that watches video by itself.** A user can show the assistant a picture (JPEG or PNG, at most one a
   second and 50 per connection), or their camera or screen as live video, a frame a second, on OpenAI Realtime,
   Gemini Live, or a multimodal chat model on the pipeline, local and Max Speech backends. The web SDK has
   `sendImage` and `startVideo`, the widget buttons for all three, and the iOS and Android clients a picture button
   and a camera button (the phone's camera as live video; they do not share the screen). The model sees the newest frame with what the user says (on Gemini Live, each frame as it
   arrives): it does not follow motion between frames or speak up about what it sees unprompted. The OpenAI and
   Gemini paths were built to the vendors' documentation and not run against their servers, and the camera in the
   iOS and Android clients was built and unit-tested but not yet run on a phone.
5. **Guardrails that hold speech back on the speech-to-speech backends.** Blocked terms are stopped before they are
   shown. With `guardrails.hold`, the cascaded backends (pipeline, local, Max Speech) have every sentence judged
   before it is spoken. On OpenAI Realtime, Gemini Live and Grok the vendor makes the speech, so rules are judged
   while the assistant speaks and the start of an answer that breaks one is usually heard before it is cut. Tool
   calls are judged before they run (`guardrails.toolRules`) and what tools return before the assistant reads it
   (`guardrails.resultRules`), on every backend that runs tools with a model. The demo backend has no judge and
   does not run a tool the rules cover.
6. **Fixed sentences on the speech-to-speech backends.** A step can say a fixed sentence, call a tool and branch on
   its answer by rule, on a handover (`onEnter`) or when a conversation starts (`onStart`), with values collected
   from the user or saved from a tool's answer. On OpenAI Realtime, Gemini Live and Grok a sentence said on a
   handover is spoken by the vendor's model, which is told the words; the sentence at the start of a conversation is
   said by the relay on every backend.
7. **Warm transfers on Telnyx, and a conversation with the person first.** On Twilio the person who picks up hears a
   summary the assistant wrote; on direct SIP the assistant tells them itself. Either way the caller comes back when
   nobody takes the call, but the assistant does not answer that person's questions before connecting the two.
8. **Avatars.**

Phone calls currently apply to the relay's own assistant only. Max Cloud projects have their own conversation
history in the console, with how long each answer took to begin, a [conversation webhook](cloud.md#the-studio) of
their own, the same
[conversation analysis](cloud.md#who-pays-for-an-analysis) (run with the project's own model key), the same
[flows](cloud.md#the-studio) of several agents, drawn in the console, and [traces](cloud.md#traces) to a collector of
their own (OTLP/HTTP, with the project's own headers), and do not have phone calls yet.
