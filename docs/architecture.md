# Architecture

How Max is built, in pictures: what runs where, how one spoken turn moves through it, and how tools, transports,
access, phone calls, device actions and a production deployment fit around it. The website shows the same diagrams,
in Chinese or English: [max.bionicloud.net/architecture](https://max.bionicloud.net/architecture).

The animated diagrams are drawn from [`src/architecture/diagrams.ts`](../src/architecture/diagrams.ts) and written to
[`docs/architecture/`](architecture/) by `npm run docs:architecture`; `npm run check:architecture` fails when the files
are out of date. The sequence charts below them are Mermaid, which GitHub draws in place.

- [How Max fits together](#how-max-fits-together)
- [One spoken turn](#one-spoken-turn)
- [Two transports](#two-transports)
- [Calling tools](#calling-tools)
- [Who may connect](#who-may-connect)
- [Phone calls](#phone-calls)
- [Device actions: navigation](#device-actions-navigation)
- [In production](#in-production)
- [Where it lives in the repository](#where-it-lives-in-the-repository)

## How Max fits together

![Every client talks to one relay you run. It holds the keys and connects your chosen voice model and your tools.](architecture/overview.svg)

- **Clients** speak one protocol to the relay: the `<voice-agent>` widget and the web SDK, the relay's own web app and
  Studio, the iOS and Android apps, devices (the helmet's embedded board, the Python reference client), and phone
  calls through a carrier.
- **The relay** is one Node.js process. It holds every key, checks who connects, and runs each conversation in the
  shared **session core**: turns, barge-in, the wake word, memory, captions, handoff between agents, and resuming
  after a dropped connection. Because that lives in one place, every voice model behaves the same.
- **Voice models** sit behind one interface. `VOICE_PROVIDER` picks OpenAI Realtime, Gemini Live, Grok Voice, Doubao,
  a speech-to-text → chat model → text-to-speech pipeline, or local models; clients do not change.
- **Your systems** are reached through tools: webhooks signed with HMAC, and MCP servers.
- **Your backend** mints the short-lived session tokens browsers connect with.

See [voice backends](backends.md) and [the protocol](protocol.md).

## One spoken turn

![From the microphone to the answer, and being interrupted: what the client, the relay and the model each do.](architecture/turn.svg)

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant R as Relay
    participant M as Voice model
    C->>R: connect /agent?token=…
    R-->>C: connection
    C->>R: session.start
    R->>M: open the model's session (instructions, tools, voice)
    R-->>C: session.started (backend, capabilities)
    C->>R: audio.start, then PCM16 16 kHz frames (20 ms)
    R->>M: audio
    M-->>R: speech started
    R-->>C: status hearing (stop playback now)
    M-->>R: transcript
    R-->>C: transcript (partial, then final)
    R-->>C: status thinking
    M->>R: function call
    R-->>C: tool.activity started
    R->>R: run the tool (or tool.call to the client)
    R-->>C: tool.activity succeeded
    R->>M: function result
    M-->>R: reply audio
    R-->>C: status speaking, PCM16 24 kHz audio, captions
    Note over C,R: The user talks over the reply
    R-->>C: status hearing
    R->>M: cancel the reply
    C->>C: drop queued audio
```

The details, including barge-in on devices that hear their own speaker, are in [the protocol](protocol.md#session-lifecycle)
and [the audio contract](audio/contract.md).

## Two transports

![The same /agent session runs over a WebSocket or WebRTC; tokens, tools, handoff and resume are unchanged.](architecture/transports.svg)

Over WebRTC the events travel on a data channel named `events` and the audio as Opus tracks:

```mermaid
sequenceDiagram
    participant C as Client
    participant R as Relay
    C->>C: peer connection: one Opus audio transceiver, data channel "events"
    C->>R: POST /agent/webrtc {sdp: offer}, Authorization: Bearer token
    R-->>C: 201 {sdp: answer}
    Note over C,R: UDP between the client and the relay's WEBRTC_UDP_PORTS
    C->>R: session.start (data channel)
    R-->>C: session.started
    C-)R: microphone (Opus track)
    R-)C: the agent's voice (Opus track, paced, with a redundant copy of each frame)
    C->>R: transport.quality every 10 s (loss, concealment, jitter)
```

See [WebRTC transport](webrtc.md).

## Calling tools

![While it talks, the model can call tools: the relay runs them, times them, reports progress and hands back the result.](architecture/tools.svg)

```mermaid
flowchart LR
    M[Voice model] -->|function call| B{Relay tool broker}
    B -->|in process| Code[Code tool]
    B -->|POST, HMAC-signed| Hook[Webhook: your backend]
    B -->|MCP| MCP[MCP server]
    B -->|search| KB[(Knowledge base)]
    B -->|tool.call| Page[Client tool in the page]
    Page -->|tool.result| B
    B -->|tool.activity| UI[Client UI]
    B -->|result, or a timeout after 15 s| M
```

See [tools](tools.md).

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
    R->>R: origin allowlist, rate limit, token check
    R-->>P: connection
```

The relay's own web app has accounts. People join with single-use invitations, and an admin can send a single-use
reset link to someone who forgot their password:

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
    R-->>T: TwiML: connect a stream (with a ticket)
    T->>R: WS /telephony/twilio/stream
    R->>M: a session, told the caller's number
    Caller-)R: μ-law 8 kHz audio
    R-)Caller: the agent's voice
    R->>T: transfer to a person, or hang up when done
```

See [phone calls](telephony.md).

## Device actions: navigation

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

Photos, video, the torch, volume, music, calls and messages go the same way: the relay recognises the request, sends
`device.command`, and speaks the outcome the device reports. See [the helmet](max-helmet.md).

## In production

![One Node process behind a TLS reverse proxy, its data in one folder; WebRTC audio goes straight over UDP.](architecture/deploy.svg)

See [deployment](deployment.md).

## Where it lives in the repository

```mermaid
flowchart TB
    subgraph clients [Clients]
        sdk[sdk/: web SDK, widget, React hook]
        app[src/: website, web app, Studio, console]
        ios[ios/ and android/: native apps]
        rdk[rdk/: the helmet's embedded board]
        ex[examples/: shop, Python device client]
    end
    subgraph relay [Relay: server/]
        index[index.ts: HTTP routes, /agent]
        core[providers/live/session.ts: session core]
        prov[providers/: OpenAI, Gemini, Doubao, pipeline, local]
        tools[tools/: code, webhooks, MCP]
        cloud[cloud/: Max Cloud, Studio data]
        webrtc[webrtc/: WebRTC gateway]
        tel[telephony/: Twilio, Telnyx, SIP]
    end
    shared[shared/ and protocol/: the protocol, one schema] --> clients
    shared --> relay
    speech[speech-server/: Max Speech] -.-> prov
    clients -->|/agent| index
    index --> core
    core --> prov
    core --> tools
```
