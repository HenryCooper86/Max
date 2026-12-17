# Voice backends

A backend is the service that listens, thinks and speaks. The relay hides the differences: your client, your tools and
your assistant configuration stay the same whichever one you pick.

Choose the default with `VOICE_PROVIDER` in `.env`. The relay knows eight voice backends and the keyless demo:

| `VOICE_PROVIDER` | Kind     | What it is                                                     | Key needed                             |
| ---------------- | -------- | -------------------------------------------------------------- | -------------------------------------- |
| `mock`           | demo     | Scripted conversation. Nothing leaves your machine.            | none                                   |
| `doubao`         | live     | ByteDance Doubao realtime dialogue. Strongest in Chinese.      | `DOUBAO_API_KEY`                       |
| `openai`         | live     | OpenAI Realtime, speech to speech.                             | `OPENAI_API_KEY`                       |
| `grok`           | live     | xAI Grok Voice, over an OpenAI-compatible realtime protocol.   | `XAI_API_KEY`                          |
| `gemini`         | live     | Google Gemini Live.                                            | `GEMINI_API_KEY`                       |
| `pipeline`       | pipeline | Speech-to-text, then any chat model, then text-to-speech.      | `PIPELINE_API_KEY` or `OPENAI_API_KEY` |
| `local`          | pipeline | The same pipeline on open-weight models you run yourself.      | none (`LOCAL_VOICE=on`)                |
| `local-realtime` | live     | A self-hosted server that speaks the OpenAI Realtime protocol. | `LOCAL_REALTIME_URL`                   |
| `max-speech`     | pipeline | Max Speech listens and speaks; any local chat model answers.   | `MAX_SPEECH_URL` or `MAX_SPEECH=on`    |

Friendly aliases also work: `demo`, `xai`, `chatgpt`, `google`, `whisper`, `cascade`, `ollama`, `offline`. An unknown
value falls back to `mock`, and the relay says so at startup.

"Live" backends move audio over one realtime socket and answer as soon as the user stops speaking. "Pipeline" backends
chain three steps, so the relay transcribes the whole sentence before the model starts. Live backends usually reply
sooner. Pipeline backends let you mix vendors and run each step on your own hardware.

## Capabilities

The `capabilities` object in `session.started` tells the client what the backend can do.

| Backend                           | Tools | Typed input (`text.input`) | Pictures (`image.input`)        | Synthesized audio | Notes                                                                            |
| --------------------------------- | ----- | -------------------------- | ------------------------------- | ----------------- | -------------------------------------------------------------------------------- |
| `mock` (app assistant)            | yes   | yes                        | no                              | no                | Speech is left to the client (`useBrowserSpeech`). Type a tool's name to run it. |
| `mock` (helmet default)           | no    | no (see below)             | no                              | no                | The scripted riding demo.                                                        |
| `doubao`                          | no    | no                         | no                              | yes               | No function calling and no typed turns.                                          |
| `openai`                          | yes   | yes                        | yes (see [Pictures](#pictures)) | yes               |                                                                                  |
| `gemini`                          | yes   | yes                        | yes                             | yes               |                                                                                  |
| `pipeline`, `local`, `max-speech` | yes   | yes                        | only when you turn it on        | yes               | Needs a chat model that can see pictures.                                        |
| `grok`, `local-realtime`          | yes   | yes                        | no                              | yes               |                                                                                  |

The "app assistant" row applies when the assistant's device is `app` (a general software assistant, see
`assistant.config.json`). Without an assistant config the relay is the original "Max" helmet assistant and uses the
helmet demo.

The helmet demo is a scripted ride: it takes no typed turns or tools and reports `textInput: false` and
`tools: false`. Use the app preset for anything that is not the helmet.

A message typed while the user is still speaking replaces the spoken turn: what had been transcribed of it is shown,
and nothing of it is acted on after that; the rest of its words, which the backend may still send, are not taken for a
new turn. A spoken turn that was over when the message was typed (its speech had ended, its words were still on their
way) is not replaced: its words, as they come, complete it.

With a wake word, a typed message opens the follow-up window only for speech that starts after the message. Speech
whose audio came before the message is judged by the window as it stood before the message, whenever its words arrive.
The window is counted from the end of a turn's speech wherever the backend or the relay's detector says when that was,
not from when its words were written down. Where the relay cannot tell when the speech started (Gemini's own detection
gives no start of speech), it takes the cautious reading, set out under Gemini below. When in doubt, the name is
required. This holds on every live backend. For the same reason, a turn not meant for the assistant that ends while
the answer to a tool's result is still to come takes that answer's place: the result still reaches the model, but what
follows cannot be told from an answer to that turn, and is judged as one.

A backend that answers turns by itself (every live backend but an OpenAI-dialect one with a wake word, for which the
relay asks for each reply) may still answer the audio of a turn a typed message replaced. The relay cannot tell that
reply from another: it may be heard, and a tool it asks for is run, though the replaced turn's own words are not acted
on. On an OpenAI-dialect backend with a wake word, a reply the relay asked for is let through: the relay asks only for
the answer to a turn it has already judged, or to a typed message. A spoken turn's answer the relay was waiting to ask
for, behind a reply under way, is not asked for once the user starts speaking again: the new turn is answered instead.

A reply held for the wake decision that ends with nothing in it (no sound, text or tool call) once its turn's speech
is over, and before the turn is decided, leaves the turn to its words, as it would have been had the reply gone on:
it is not decided on none, nor on the first of them (the rest may hold the name). Any other is decided when it ends,
on the words it has by then: one that carried sound, text or a tool call, and one that carried nothing while the
speech was still going on.
A tool call the backend takes back (Gemini does when the user talks over the reply that made it) is not run if the relay
still holds it for the wake decision, and is not waited for. One the relay has already passed on runs to its end: the
relay cannot recall a device action, and neither the device nor the user is told that the backend took it back.

When the connection to a live backend drops, the relay acts only on words the backend gave as final: a turn whose
words were still settling is shown with what came of it and not acted on. If the user had already heard a reply that
may be its answer (not a typed message's, nor one that answers an earlier turn), and those words asked the device for
something, the relay says so, aloud and in a caption, in the session's language:
"连接断了，刚才的事没有做，请再说一遍。" ("The connection dropped, so that wasn't done. Please say it again."). Phones
and browsers speak it at once. The helmet's board, which hears the relay's lines in the backend's voice, is shown the
caption at once and hears the line once the connection is back, with any other line the relay said meanwhile (the last
four, each for up to 20 seconds, a navigation prompt only until it is out of date). If the connection does not come
back, the caption on its HUD is all the board gets of them (see the RDK board in
[max-helmet.md](max-helmet.md#max-navigation-reliability)).

A line the relay asks the backend to say (a greeting, a device result, a navigation prompt on the board) is heard as
that line: a reply the backend says answers the user's speech, or a typed message, is not taken for it, whatever lines
are waiting, and is judged as any other reply. Where the backend labels no reply, the one taken for the line's is held
until it is done; under a wake word it is then heard only if every spoken turn it might answer instead was meant for
the assistant. An unlabelled reply is not taken for the line at all while a tool call is outstanding or a continuation
of its result (including a refused call's) may still be due: it is judged by the ordinary tool rules, and the line
stays pending for a later reply, bounded by its expiry. If the line waits past its expiry and is never said, its
caption remains final: the protocol has no caption-withdrawal event.

On every live backend, `doubao` included, an app assistant is given none of what a wearable carries: no riding
context, no device actions (torch, volume, camera, calls), no weather and no use of the user's position.

## Pictures

A user can show the assistant a picture during a conversation (`image.input`, see the [protocol](protocol.md#imageinput)
and the web SDK's `sendImage`). The conversation's own model sees it; this is separate from the helmet's camera, which
goes to a vision service. `session.started.capabilities.imageInput` says whether it will work. It is true only where the
picture reaches a model that can see it:

| Backend                                    | `imageInput`                                                                                                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openai`                                   | True unless `OPENAI_REALTIME_MODEL` contains "preview". OpenAI documents image input for `gpt-realtime` and `gpt-realtime-2`, and not for the preview models. |
| `gemini`                                   | True. Sent as a video frame, which Gemini Live takes at most once a second.                                                                                   |
| `pipeline`                                 | True when `PIPELINE_LLM_IMAGES=on`.                                                                                                                           |
| `local`                                    | True when `LOCAL_LLM_IMAGES=on`.                                                                                                                              |
| `max-speech`                               | True when `LOCAL_LLM_IMAGES=on`: its chat model is the one `local` uses (`LOCAL_LLM_*`).                                                                      |
| `grok`, `local-realtime`, `doubao`, `mock` | False. The relay sends no pictures to them.                                                                                                                   |

The chat-model backends talk to an OpenAI-compatible chat endpoint, and the relay cannot tell whether the model behind
it can see pictures, so you say so with the setting above. Leave it off for a text-only model. If you turn it on for a
model that cannot see, its server refuses the request that carries the picture (Ollama answers HTTP 400 for
`qwen3:8b`); the relay reports that error, drops the pictures from the conversation so the next turns work, and the
user can go on.

How these backends handle pictures: a picture sent with words is a user message with the text and the picture. A
picture sent without words waits and goes with the user's next turn. Only the two most recent pictures are sent again
with each request; older ones become the text "[a picture the user showed earlier]".

Pictures go to the model's vendor (or to your own model server) and the relay does not write picture bytes to conversation records, logs, traces, resume state or memory. The OpenAI and Gemini
paths were built to the vendors' documentation and have not been run against their servers. The `local` backend was run
against Ollama with `gemma3:4b`.

### Live video

A user can also show the assistant their camera or their screen while they talk (`video.frame`, see the
[protocol](protocol.md#videoframe-and-videostop); `startVideo` in the [web SDK](../sdk/README.md#live-video), buttons
in the widget). It works wherever pictures do, with the same settings: `session.started.capabilities.videoInput` is
true exactly where `imageInput` is. The client sends about a frame a second, and the relay keeps the newest only.

| Backend                           | What the model sees                                                                                                                                                                                                     |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gemini`                          | Every frame as it arrives, at most one a second: Gemini Live takes video itself.                                                                                                                                        |
| `openai`                          | The newest frame, put into the conversation when the user begins to speak or sends a typed turn. The conversation keeps the last two frames; older ones are taken out, because each is paid for again with every reply. |
| `pipeline`, `local`, `max-speech` | The newest frame, attached to the user's turn when it is answered. Like pictures, only the two most recent are sent again with later requests.                                                                          |

So this is a model that looks when it is spoken to, a frame a turn (Gemini: a frame a second), not one that watches a
film: it does not see motion between two frames, and it does not speak up about what it sees unless the user says
something. Frames are not kept or recorded by the relay. The `local` backend was run with live video against Ollama
with `gemma3:4b`, from a script and from the widget in Chrome with a camera; the OpenAI and Gemini paths were built to
the vendors' documentation and have not been run against their servers.

## How the relay hears the user

The live backends listen to the microphone themselves. The speech-to-text pipelines (`pipeline` and `local`, and the
mock app demo) have no upstream doing that, so the relay finds the user's turns itself, with
[Silero VAD](https://github.com/snakers4/silero-vad), a small neural network that runs inside the relay (no download
or native library). It tells a voice from engine, traffic or wind noise at the same loudness. A turn opens after three
32 ms frames of speech, and only for a voice above a level of 450 (PCM16 RMS, measured after low rumble is filtered
out), so a television next door or what an echo canceller left of the assistant does not open one. It ends after 700
ms of quiet, and a turn with under 200 ms of speech is dropped as a blip. The audio from 300 ms before the turn opens
is kept, so the first word is not lost. `max-speech` uses the Max Speech server's own detector instead.

Two things apply to every backend:

- `NOISE_SUPPRESSION=phone` or `on` cleans the microphone audio before any backend hears it. It can make recognition
  worse, so leave `on` off with `pipeline`, `local` and `max-speech`. See
  [noise suppression](configuration.md#noise-suppression).
- The relay passes the reply audio through a ten-band equaliser. The default comes from the assistant config
  (`voice.equalizer`) or the device preset, and a user can change it per session unless `VOICE_EQUALIZER_ADJUSTABLE=off`.

Only the start of the user's speech, or a typed message, interrupts the assistant. The words of a question can arrive
after its answer has begun, and they do not cut the answer off.

## The relay's own turn detector

OpenAI Realtime, Gemini Live and Grok each decide by themselves when the user has finished speaking, mostly from how
long the silence is. A silence is a poor judge: someone reading out a phone number, or looking for a word, pauses in
the middle and is answered too soon. With `TURN_DETECTOR=max-speech` the relay decides instead, with the voice
detector and the learned turn detector (Smart Turn) of a [Max Speech](speech-server-deployment.md) server you run. It
judges from the sound of the last words whether the speaker is done or only pausing.

```dotenv
TURN_DETECTOR=max-speech
# The Max Speech server. MAX_SPEECH_URL is used when this is not set, and http://localhost:8790 when neither is.
TURN_DETECTOR_URL=http://localhost:8790
```

| Setting                   | Default              | What it does                                                                                                                         |
| ------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `TURN_DETECTOR`           | `off`                | `max-speech`: the relay takes the turns on `openai`, `gemini` and `grok`. `off`: each backend's own detection.                       |
| `TURN_DETECTOR_URL`       | `MAX_SPEECH_URL`     | The Max Speech server to use for it.                                                                                                 |
| `TURN_DETECTOR_API_KEY`   | `MAX_SPEECH_API_KEY` | Its key, when it has one. `MAX_SPEECH_API_KEY` is used only when `TURN_DETECTOR_URL` is not set: that key goes to that server alone. |
| `TURN_DETECTOR_EAGERNESS` | `normal`             | `low`, `normal` or `high`. A pause ends the turn whatever the detector thinks after 2, 1.5 or 0.8 seconds of silence.                |

How it works: the microphone audio goes to Max Speech as well. When it hears speech begin, the relay opens the turn on
the backend and sends the audio from 600 ms before that moment on; when it judges the turn over, the relay closes it
and the backend answers. Between turns the backend is sent no audio at all. The backend's own detection is switched
off for the connection (`audio.input.turn_detection: null` on OpenAI, `turn_detection.type: null` on Grok,
`automaticActivityDetection.disabled` on Gemini), so the settings for it in the sections below do not apply. Speech
that begins while the assistant talks interrupts it, as before, and so does speech that begins in the moment after a
reply was asked for and before it began. A sound too short to be speech (under 200 ms), with no speech right after
it, is not answered. Speech that Max Speech's own transcriber made nothing of (a short "yes", a language it does not
know) is still a turn: the backend hears it and answers. Something typed, and a line the relay has the assistant
say, is sent to Gemini as a turn of its own, since Gemini with its detection off answers nothing else.

What to know before turning it on:

- It needs a Max Speech server: an Apple silicon Mac or a machine with a GPU. Each conversation takes one of its live
  sessions (4 at a time on a Mac and 8 with a GPU by default, `SPEECH_MAX_SESSIONS`). The user's audio goes to that
  server as well as to the backend; nothing is stored there.
- The detector is a helper, not a requirement. When it cannot be reached as a conversation starts (not running, full,
  still loading), that conversation uses the backend's own detection, and the log says so. When it goes away in the
  middle of a conversation, the relay connects to the backend again and carries on with the backend's own; what the
  user was saying at that moment is lost. A detector that stops answering without closing (the machine went to
  sleep) is found out by a ping every 5 seconds and given up after 15 seconds of silence, which is how long the
  assistant can be deaf. A turn the detector never ends is ended by the relay after 36 seconds.
- A conversation holds its place on the Max Speech server only while its connection to the backend is up: when the
  backend drops it (Gemini ends a session every ten minutes or so) the place is given back at once and taken again
  by the connection that follows.
- On [Max Cloud](cloud.md) the detector is the operator's: every project's conversations use it, their audio goes to
  that Max Speech server, and they share its live sessions.
- An older Max Speech server does not say why a turn ended. With one, a turn in which it made out no words is taken
  for a noise and not answered, so update it with the relay.
- It applies to `openai`, `gemini` and `grok`. `max-speech` already works this way; `pipeline` and `local` take turns
  by silence, `doubao` and `local-realtime` by their own detection.

Run on a Mac with Max Speech and the real detector, with stand-ins for the three vendors: a phone number spoken with
a one-second pause in the middle was one turn, the end of a turn was reported about 0.4 seconds after the last word, and both fallbacks above happened as described. What is sent to OpenAI, Google and xAI follows their
documentation for manual turns and was not run against their servers.

## Backend reference

### mock

No account, no key, no cost. Use it to build and test your integration.

- With an `app` assistant it is the app demo: it detects speech, shows the status changes, answers typed messages and
  really runs your tools. Type `get_order_status {"orderId":"A-1042"}` (a tool name, optionally followed by JSON
  arguments) and it calls the tool the way a live model would. It cannot recognise speech, and says so.
- Replies are text with `useBrowserSpeech: true`, so the browser speaks them.
- A client that reconnects with `session.start.resume` carries the conversation on: the demo does not greet again,
  and keeps what is said for the next reconnect. See
  [Resuming](conversations.md#carrying-a-conversation-across-a-dropped-connection).

### doubao

```dotenv
VOICE_PROVIDER=doubao
DOUBAO_API_KEY=...
DOUBAO_RESOURCE_ID=volc.speech.dialog
DOUBAO_AGENT_WS_URL=wss://openspeech.bytedance.com/api/v3/realtime/dialogue
```

| Setting                                                | Default                          | Purpose                                                                                                                                  |
| ------------------------------------------------------ | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `DOUBAO_API_KEY`                                       | none                             | Speech console API key. The usual way to authenticate.                                                                                   |
| `DOUBAO_APP_ID`, `DOUBAO_APP_KEY`, `DOUBAO_ACCESS_KEY` | none                             | Legacy credentials, used only when `DOUBAO_API_KEY` is empty.                                                                            |
| `DOUBAO_VOICE`                                         | `zh_female_vv_jupiter_bigtts`    | Female voice.                                                                                                                            |
| `DOUBAO_VOICE_MALE`                                    | `zh_male_yunzhou_jupiter_bigtts` | Male voice.                                                                                                                              |
| `DOUBAO_REALTIME_MODEL`                                | `1.2.1.1`                        | Model version.                                                                                                                           |
| `DOUBAO_VAD_END_MS`                                    | `900`                            | Silence that ends a turn.                                                                                                                |
| `DOUBAO_ASR_TURN_TIMEOUT_MS`                           | `30000`                          | Longest a rider's turn may go unrecognised before the relay reconnects (5000 to 60000).                                                  |
| `DOUBAO_TTS_APPID`, `DOUBAO_TTS_TOKEN`                 | none                             | Credentials of Doubao's separate speech synthesis, which speaks the relay's confirmations to an RDK board. Without both it says nothing. |
| `DOUBAO_TTS_VOICE`                                     | `zh_female_qingxin`              | Voice of that synthesis. Not a realtime speaker ID: it does not follow `DOUBAO_VOICE` or the 女声/男声 toggle.                           |

Doubao has more tuning variables (speech rate, loudness, timeouts). They are listed in `.env.example`. Doubao cannot
call tools and does not accept typed input.

A conversation that is [resumed](conversations.md#carrying-a-conversation-across-a-dropped-connection) gives Doubao
the turns so far as its dialog context, as complete question-and-answer pairs, and a note in its system role to carry
on without greeting again. This is for a software assistant (`device: app`): a wearable has its own session memory.

### openai

```dotenv
VOICE_PROVIDER=openai
OPENAI_API_KEY=sk-...
```

| Setting                   | Default                            |
| ------------------------- | ---------------------------------- |
| `OPENAI_REALTIME_MODEL`   | `gpt-realtime`                     |
| `OPENAI_TRANSCRIBE_MODEL` | `gpt-4o-mini-transcribe`           |
| `OPENAI_VOICE`            | `marin` (female)                   |
| `OPENAI_VOICE_MALE`       | `cedar`                            |
| `OPENAI_REALTIME_URL`     | `wss://api.openai.com/v1/realtime` |

How the model decides that the user has finished speaking, and what it does about background noise:

| Setting                  | Default      | What it does                                                                                                                        |
| ------------------------ | ------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `OPENAI_TURN_DETECTION`  | `server_vad` | `server_vad` ends a turn after a silence. `semantic_vad` also listens to the words, and waits when the user is plainly mid-thought. |
| `OPENAI_TURN_EAGERNESS`  | OpenAI's     | With `semantic_vad`: `low` gives the user time, `high` answers as soon as it can, `medium`, `auto`.                                 |
| `OPENAI_VAD_THRESHOLD`   | OpenAI's     | With `server_vad`: 0 to 1. Higher needs louder speech, which helps in a noisy room.                                                 |
| `OPENAI_VAD_SILENCE_MS`  | OpenAI's     | With `server_vad`: the silence that ends a turn, 100 to 5000 ms. Shorter answers sooner and interrupts more.                        |
| `OPENAI_VAD_PREFIX_MS`   | OpenAI's     | With `server_vad`: audio kept from before speech was detected, 0 to 2000 ms.                                                        |
| `OPENAI_NOISE_REDUCTION` | OpenAI's     | `near_field` for a headset or a phone at the ear, `far_field` for a laptop or a room, `off` for none.                               |

A value the relay cannot use is reported in the log at startup and left out. These settings were checked against
OpenAI's documentation and the relay's tests cover what is sent; they were not run against OpenAI's servers.

### grok

```dotenv
VOICE_PROVIDER=grok
XAI_API_KEY=...
```

| Setting            | Default                      |
| ------------------ | ---------------------------- |
| `XAI_VOICE_MODEL`  | `grok-voice-latest`          |
| `XAI_VOICE`        | `eve` (female)               |
| `XAI_VOICE_MALE`   | `rex`                        |
| `XAI_REALTIME_URL` | `wss://api.x.ai/v1/realtime` |

`GROK_API_KEY` is accepted in place of `XAI_API_KEY`.

### gemini

```dotenv
VOICE_PROVIDER=gemini
GEMINI_API_KEY=...
```

| Setting             | Default           |
| ------------------- | ----------------- |
| `GEMINI_LIVE_MODEL` | `gemini-3.8-live` |
| `GEMINI_VOICE`      | `Aoede` (female)  |
| `GEMINI_VOICE_MALE` | `Puck`            |
| `GEMINI_LIVE_URL`   | Google's Live API |

`GOOGLE_API_KEY` is accepted in place of `GEMINI_API_KEY`.

Gemini detects the user's speech itself. To tune it:

| Setting                    | Default  | What it does                                                                            |
| -------------------------- | -------- | --------------------------------------------------------------------------------------- |
| `GEMINI_START_SENSITIVITY` | Gemini's | `high` or `low`: how readily a sound counts as the start of speech.                     |
| `GEMINI_END_SENSITIVITY`   | Gemini's | `high` or `low`: how readily a pause ends the turn. `low` suits slow, careful speakers. |
| `GEMINI_VAD_SILENCE_MS`    | Gemini's | The silence that ends a turn, 50 to 5000 ms.                                            |
| `GEMINI_VAD_PREFIX_MS`     | Gemini's | The speech needed before a turn starts, 0 to 2000 ms.                                   |

As with OpenAI, these were checked against Google's documentation and the relay's tests, not against Google's servers.

Gemini often starts to answer before its transcript of what the user said has arrived. With a wake word on, the relay
holds such a reply, its sound, text and tool calls, until the turn's words are complete: when Gemini finishes the reply
(`turnComplete`), when the user talks over it (`interrupted`), or when a new turn of speech starts. The reply is let
through when the words name the assistant, or the turn falls in the follow-up window, and dropped otherwise. If none of that has happened after 1.5 seconds,
the relay decides on the words it has by then, and a reply with no words to go on is dropped; words that come later
complete the turn's transcript but do not change the decision. With the relay's turn detector, within 5 seconds of a
tool's result, what Gemini says is not taken for an answer to a turn the user spoke, and is not held, unless the user
spoke over the reply that asked for the tool (see below). With Gemini's own detection, any continuation of a tool's
result is held until it is done and judged on every spoken turn it might answer instead: the reply could be that
continuation, or the answer to speech whose words have not arrived yet. While such a continuation is still playing,
the ordinary 1.5-second wait does not decide a turn with no words yet: it is judged on the words that arrive as the
continuation plays, or on none when the continuation ends.

Gemini says nothing of which turn a reply answers, so with a wake word the relay sends typed messages to it one at a
time, and only when it owes no answer: a message waits while Gemini is replying, while an earlier message has not been
answered, while a spoken turn that ended has not been answered, and while a tool call Gemini made is still waiting for
its result (what Gemini makes of the result would follow the message). A reply under way is waited for to its end; past
that, a message waits until the answer it is behind has had 3 seconds to begin (5 seconds after a tool's result, or
after the answer to a typed message when a spoken turn's answer may follow it, or after a reply that may be either what
Gemini makes of a tool's result or the answer to speech, the other then still to come) and has not, and never into speech the
relay's turn detector has open. Speech that starts meanwhile does not send it sooner. With Gemini's own detection, a
turn whose words are in but which Gemini has not answered holds the message for up to 8 seconds; talk over a reply
that brings no words and no answer (wind, say) instead holds it for the remainder of 3 seconds from that talk's start,
so a message waiting is sent for as long as the connection lasts. A typed message's answer is expected within 5 seconds of the message (or of the end
of the speech the message waited through); a reply that begins later is not taken for it. The first reply Gemini gives
after a typed message is its answer and is not held. When Gemini's reply after a message waited may answer a spoken turn
instead, the relay holds it as it holds any reply, and lets it through only if every spoken turn it might answer was
meant for the assistant; the same goes for a reply that may answer any of several spoken turns, and for a spoken turn's
answer that Gemini gives after a typed message's.

A line the relay asks Gemini to say (a greeting, a device result, a navigation prompt on the board) waits in the same
queue and for the same things, and for speech the relay's turn detector has open rather than end it. With the relay's
detector, what Gemini says next after it is the line and is not held. With Gemini's own detection, speech the relay
does not know of yet may be what that reply answers instead, so it is held until done and judged on every such turn.
Speech that starts meanwhile does not send the line sooner, and its answer is
waited for too: sent while Gemini owes an answer to speech, the line could be answered in one reply with that speech,
and an answer to speech not meant for the assistant taken for the line's. So a line can wait through the user's next
turn and its answer; it is given up if it cannot be sent within 20 seconds, and a navigation prompt as soon as it is
out of date.

With the relay's turn detector, a typed message replaces the turn the detector has open; with Gemini's own detection,
which says nothing of where a turn ends, it replaces the turn Gemini has heard words of (or heard talk over a reply)
and not yet begun to answer. Words Gemini still transcribes of a replaced turn are not taken for a new turn: with the
relay's turn detector, until it hears the user again; with Gemini's own detection, until the user talks over a reply or
the next reply ends (the message's own, or one Gemini gives before it while the message waits).

Gemini's own detection says when the user talked over a reply (`interrupted`), but not when other speech began: the
relay knows that speech by its words alone. Words that arrive during a typed message's reply without an `interrupted`,
in the 5 seconds after it, or while the reply Gemini gives next plays (a line's excepted), are taken to be from speech
before it, and judged by the window as it stood before the message; a turn is let through then only if that window and
the one open when its words came both allow it. When that reply is what Gemini makes of the message's tool results,
words are taken the same way while it plays and for 5 seconds after it, unless the words that came as it played named
the assistant: then what follows is judged by the window open at the time. A turn known only by its words is taken to
have begun 4 seconds before they came, and the window it opens is counted from then; one a message is typed over is
judged at the message, as its speech may have gone on until then.
When Gemini finishes answering a turn before any of its words arrived, words within the next 5 seconds may still be
that turn's late transcript. If they run into another turn, a name in them is not trusted to belong to the new turn:
only the follow-up window can address it. Late words of a turn a typed message replaced are instead discarded, so they
cannot make a later turn's name suspect. When a reply that may instead answer new speech is playing, words that come
then are not reported as that turn's either: the relay opens a turn of its own, undecided until its words decide it,
rather than let the reply through on the typed message's verdict alone. And a fresh address to the assistant while an
earlier turn's late words are still open begins a new turn, not more of that turn, whose command would otherwise run
a second time on the combined transcript.
What Gemini makes of a tool's result, after the user spoke over the reply that asked for it, is not taken for that
reply's: it may answer the speech, and is let through only if the speech was meant for the assistant too.
For the same reason, a spoken turn's answer that Gemini begins after a typed message's answer has begun (one owed from
before the message, or the answer to the latest turn when a message waited) may instead answer speech whose words have
not come yet. The relay holds all of it, sound, text and tool calls, until Gemini has finished that reply, and then
lets it through only if every turn it might answer was meant for the assistant: the turn it is owed to, any spoken
since the message, and any whose words came while it was held. Gemini may write down such speech after it has finished
the reply, so the relay gives those words 1.5 seconds more (less if Gemini begins its next reply, or the connection goes,
first); a turn they open that is not decided by then counts as not meant for the assistant. A reply it drops has its tool calls refused, as for any reply not meant for the assistant. A
reply longer than 80 seconds is not held to its end: it is given up whole, none of it heard or shown and its tool calls
refused, rather than let out cut short.

### pipeline

Three steps, each an OpenAI-compatible HTTP endpoint. They may be different vendors.

```dotenv
VOICE_PROVIDER=pipeline
OPENAI_API_KEY=sk-...
```

| Step           | Variables                                                             | Default           |
| -------------- | --------------------------------------------------------------------- | ----------------- |
| Speech-to-text | `PIPELINE_STT_BASE_URL`, `PIPELINE_STT_API_KEY`, `PIPELINE_STT_MODEL` | `whisper-1`       |
| Chat model     | `PIPELINE_LLM_BASE_URL`, `PIPELINE_LLM_API_KEY`, `PIPELINE_LLM_MODEL` | `gpt-4o-mini`     |
| Text-to-speech | `PIPELINE_TTS_BASE_URL`, `PIPELINE_TTS_API_KEY`, `PIPELINE_TTS_MODEL` | `gpt-4o-mini-tts` |
| Voices         | `PIPELINE_TTS_VOICE`, `PIPELINE_TTS_VOICE_MALE`                       | `nova`, `onyx`    |

`PIPELINE_LLM_IMAGES=on` lets users show the assistant pictures; set it only when the chat model can see them. Off by
default. See [Pictures](#pictures).

`PIPELINE_API_KEY` and `PIPELINE_BASE_URL` apply to every step unless a step overrides them. With neither set, the relay
uses `OPENAI_API_KEY` and `https://api.openai.com/v1`. The text-to-speech step must return raw PCM16
(`response_format=pcm`); set `PIPELINE_TTS_SAMPLE_RATE` if it is not 24000.

A key is not required for endpoints on `localhost`, `127.0.0.1` or a `.local` name.

The chat step runs tool calls in up to four rounds per turn. A typed message replaces the transcribed turn.

Every request to the chat model and to the text-to-speech server has two deadlines. A reply is ended with an error,
not left open for ever, when the first byte of an answer does not arrive in time or when the bytes stop coming. The
wearer sees a `status` event with state `degraded` that says which it was.

| Setting                                                  | Default | What it does                                                             |
| -------------------------------------------------------- | ------- | ------------------------------------------------------------------------ |
| `PIPELINE_FIRST_BYTE_MS`                                 | `30000` | Time from a request to the first byte of its answer.                     |
| `PIPELINE_STALL_MS`                                      | `15000` | Longest silence between two bytes of an answer.                          |
| `PIPELINE_LLM_FIRST_BYTE_MS`, `PIPELINE_TTS_STALL_MS`, … |         | The same for one step: `LLM` is the chat model, `TTS` the speech server. |

`0` turns a deadline off. A model that thinks before it writes needs a longer time to first byte.

### local

The pipeline on open-weight models you host: Whisper-class speech-to-text, an Ollama chat model and Kokoro speech.
Nothing leaves your network. Setup, default servers and a ready-made compose file (Max Speech and Ollama) are in
[local-models.md](local-models.md).

```dotenv
VOICE_PROVIDER=local
LOCAL_VOICE=on
```

| Step           | Variables                                 | Default                                                    |
| -------------- | ----------------------------------------- | ---------------------------------------------------------- |
| Speech-to-text | `LOCAL_STT_BASE_URL`, `LOCAL_STT_MODEL`   | `http://localhost:8000/v1`, `Systran/faster-whisper-small` |
| Chat model     | `LOCAL_LLM_BASE_URL`, `LOCAL_LLM_MODEL`   | `http://localhost:11434/v1`, `qwen3:8b`                    |
| Text-to-speech | `LOCAL_TTS_BASE_URL`, `LOCAL_TTS_MODEL`   | `http://localhost:8880/v1`, `kokoro`                       |
| Voices         | `LOCAL_TTS_VOICE`, `LOCAL_TTS_VOICE_MALE` | `af_heart`, `am_michael`                                   |

Tool calling needs a chat model that supports it. Small local models are less reliable at choosing tools and filling
arguments than hosted ones.

The chat model and the speech server have the [same deadlines](#pipeline) as `pipeline`'s, read from `LOCAL_*`:
`LOCAL_FIRST_BYTE_MS` defaults to `60000`, because a local model may first have to be loaded into memory, and
`LOCAL_STALL_MS` to `15000`. The `max-speech` backend uses the chat model's.

To let users show the assistant pictures, set `LOCAL_LLM_IMAGES=on` and use a multimodal chat model such as
`gemma3:4b`. See [Pictures](#pictures).

### local-realtime

A self-hosted server that implements the OpenAI Realtime WebSocket protocol.

```dotenv
VOICE_PROVIDER=local-realtime
LOCAL_REALTIME_URL=ws://localhost:8000/v1/realtime
LOCAL_REALTIME_MODEL=qwen3:8b
```

Optional: `LOCAL_REALTIME_TRANSCRIBE_MODEL` (default `Systran/faster-whisper-small`), `LOCAL_REALTIME_VOICE` (`af_heart`),
`LOCAL_REALTIME_VOICE_MALE` (`am_michael`), `LOCAL_REALTIME_API_KEY`.

### max-speech

[Max Speech](../speech-server/README.md), our own speech server, listens and speaks over one WebSocket; the relay
runs the chat model and tools exactly as for `local`.

```dotenv
VOICE_PROVIDER=max-speech
MAX_SPEECH_URL=ws://localhost:8790/v1/speech/session
LOCAL_LLM_MODEL=qwen3:8b
```

Optional: `MAX_SPEECH_API_KEY` (when the server sets `SPEECH_API_KEY`; required for a Docker server) and
`MAX_SPEECH_VOICE`, the default voice (a Kokoro preset or a custom voice id). The assistant's own `voice.id` in its
config, which Admin → Assistant settings → Voices sets, takes precedence. That section also clones and designs voices and
edits pronunciations, through the relay; it needs `MAX_SPEECH=on` or `MAX_SPEECH_URL`. Unlike `local`, the user's
words arrive while they are still talking, and a learned turn detector decides when they have finished instead of a
fixed silence. See [local models](local-models.md) and
[deploying Max Speech](speech-server-deployment.md).

## Trade-offs

Numbers depend on your region, network and models, so measure with your own audio. Qualitatively:

- Live speech-to-speech backends (`openai`, `grok`, `gemini`, `doubao`, `local-realtime`) answer fastest and handle
  interruptions most naturally.
- `pipeline` and `local` add the time to transcribe a whole sentence, then to start the model, then to start speech.
  The relay speaks the reply sentence by sentence while the model is still writing, which hides much of the wait.
- `pipeline` is the most flexible: pick the cheapest or best model for each step, or mix vendors.
- `max-speech` sits between the two: it streams the user's words and ends turns with a learned turn detector, so it
  answers sooner than `local`, while the chat model still starts only after the turn ends.
- `local`, `local-realtime` and `max-speech` cost nothing per minute and keep audio on your hardware, in return for hardware, setup
  and a smaller choice of voices and languages.
- `mock` is instant and free, and is not an assistant.

## Switching per session

By default a client may pick a backend for its own session, with `voiceProvider` in `session.start`. The relay honours
the request only when switching is allowed and it holds that backend's credentials. Otherwise the session uses
`VOICE_PROVIDER`. A client can never make the relay try a backend that its owner did not set up.

`GET /health` lists the backends and whether each is configured:

```bash
curl -s http://localhost:8787/health | python3 -c "import json,sys; v=json.load(sys.stdin)['voice']; print(v['active'], v['switching']); [print(p['id'], p['configured']) for p in v['providers']]"
```

To pin every session to `VOICE_PROVIDER`, set `VOICE_PROVIDER_SWITCHING=off`. Do this when you do not want a client to
choose a more expensive backend than the one you picked.

## Add a backend

A live backend is a `VoiceEngine`: a thin adapter that moves audio and text between the relay and one upstream
service. Everything else a user experiences (the persona, the wake word, tools, memory, the transcript events, barge-in
bookkeeping) lives once in `server/providers/live/session.ts` and is shared.

1. **Write the engine.** Create `server/providers/live/<name>.ts` that exports a function returning a `VoiceEngine`
   (see `server/providers/live/engine.ts`, which documents each member):

   ```ts
   export type VoiceEngine = {
     readonly responseMode: "auto" | "manual-capable" | "manual-only";
     connect(config: EngineConfig, events: EngineEvents): Promise<void>;
     sendAudio(pcm: Buffer): void; // 16 kHz mono PCM16 from the user
     respond(): void; // answer the latest turn (no-op if the upstream answers by itself)
     cancel(): void; // stop the reply in progress
     say?(text: string): void;
     updateInstructions?(instructions: string): void;
     addContext?(text: string): void;
     sendToolResult?(callId: string, output: string): void; // the result of a tool call
     sendText?(text: string): void; // a typed turn
     sendImage?(image: { data: string; mimeType: string }, text?: string): void; // a picture, with or without words
     sendVideoFrame?(image: { data: string; mimeType: string } | undefined): void; // the newest frame of live video; undefined when it stops
     close(): void;
   };
   ```

   - `connect` receives `EngineConfig` (`instructions`, `voiceGender`, `languages`, `keyterms`, `tools`) and
     `EngineEvents`, the callbacks you call as things happen: `onSpeechStarted`, `onRiderTranscript`,
     `onResponseStarted`, `onAgentText`, `onAgentAudio` (24 kHz mono PCM16), `onResponseDone`, `onError`, `onClosed`.
   - For tools, offer `config.tools` to the model, call `events.onToolCall({ callId, name, arguments })` when the model
     uses one, and implement `sendToolResult(callId, output)` to hand the result back and let the model continue. The
     relay runs the tool (relay-side or on the client) and always calls you back, even on failure or timeout.
   - Implement `sendText` if the upstream can take a typed turn.
   - Implement `sendImage` only if the upstream and its model can see pictures. With `text` it is a typed turn with the
     picture attached; without, the picture joins the conversation and the reply waits for the next turn. Also give the
     catalog entry an `imageInput()` check, so `capabilities.imageInput` is true only where it works.
   - Use the helpers in `engine.ts`: `resamplePcm16`, `wavFromPcm16`, `pcm16Rms`, `env`, and the constants
     `CLIENT_INPUT_RATE` (16000) and `CLIENT_OUTPUT_RATE` (24000).
   - `connect` should reject with a message fit for the person setting the kit up, such as "set MYVENDOR_API_KEY".

2. **Register it in the catalog.** In `server/providers/catalog.ts`, add the id to `VoiceProviderId` and an entry to
   `VOICE_PROVIDERS` with a label, a `kind`, a one-line description in English (`description`) and in Chinese
   (`descriptionZh`), its `capabilities` (`LIVE_CAPABILITIES` unless the upstream lacks tools or typed input), a
   `configured()` check and a `requires` hint. Add aliases if useful.

3. **Create it in the factory.** In `server/providers/factory.ts`, add a `case` to `createVoiceProvider` that wraps your
   engine with `createLiveProvider(client, liveBackend(id, (engineLog) => createMyEngine(engineLog)), log, telemetry)`.

4. **Document the variables.** Add them to `.env.example` (commented) and to the table above.

5. **Test it.** Look at `tests/live-engines.test.ts` and `tests/live-engines-tools.test.ts` for how engines are tested
   against a fake upstream socket, then run `npm run check`.
