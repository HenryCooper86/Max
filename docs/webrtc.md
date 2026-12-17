# WebRTC transport

Max has two connections for voice, and the user or the page chooses. By default a client talks to the relay over a
WebSocket. That works everywhere, and on a good network you will not
hear the difference. On a poor one you will: a WebSocket runs over TCP, so one lost packet holds back all the audio
behind it until it is sent again, and the agent's voice stalls and then rushes.

With WebRTC the audio travels over UDP as Opus. A lost packet is skipped, and the browser hides the gap. The browser
also runs its own jitter buffer, and the relay sends a low-bitrate copy of every frame in the next packet, so the
browser can repair a single loss outright. That is the agent's voice. In the other direction the relay puts late
packets back in order, and a microphone packet that is lost is left out: the relay does not conceal or repair it.

The protocol does not change. A WebRTC session is the same `/agent` session with a different transport, so tokens,
usage limits, tools, handoff, resume and every voice backend work as before.

| What                  | WebSocket                      | WebRTC                                                     |
| --------------------- | ------------------------------ | ---------------------------------------------------------- |
| Works through         | Any HTTPS proxy                | Needs UDP from the client to the relay                     |
| Audio on the wire     | PCM16: 384 kbit/s down, 256 up | Opus: about 24 kbit/s down, the browser's choice up        |
| A lost packet         | Stalls the stream              | Agent's voice: concealed or repaired. Microphone: skipped. |
| Relay CPU per session | Almost none                    | Opus encode and decode, in the relay process               |
| Clients               | Web, iOS, Android, device      | Web app, web SDK, iOS and Android apps                     |

Use WebRTC when your users are on phones or other networks you do not control. Keep the WebSocket when the relay sits
behind a proxy you cannot open UDP ports on. You do not have to choose once: a page that asks for WebRTC falls back to
the WebSocket by itself wherever WebRTC cannot be used.

## Turn it on

In the relay's environment:

```bash
WEBRTC=on
WEBRTC_PUBLIC_IP=203.0.113.5      # the address clients reach this server at
WEBRTC_UDP_PORTS=50000-50100      # open these in the firewall
```

In Max's own clients the user chooses it under Settings → Connection → **Voice connection**: `WebSocket` (the default)
or `WebRTC`. The choice is kept on the device, and the settings show which of the two the running session uses. See
[the web app](#in-the-web-app) and [the phone apps](#in-the-ios-and-android-apps).

In a page of your own, ask for it in the SDK:

```ts
const agent = new VoiceAgent({ url: "https://relay.example.com", token, transport: "webrtc" });
agent.on("warning", (w) => {
  if (w.code === "webrtc_unavailable") console.info(w.message); // the session runs over the WebSocket
});
await agent.start();
agent.transport; // "webrtc" or "websocket"
```

With the script tag or the `<voice-agent>` element, add `data-transport="webrtc"` or `transport="webrtc"`.

Nothing else changes in your code. Captions, tools, `interrupt()`, `mute()` and reconnecting behave the same.

## What the network needs

Signalling is one HTTPS request to the relay (`POST /agent/webrtc`), so it passes through your reverse proxy like any
other route. The audio does not: it goes straight from the browser to the relay's UDP ports.

- **Open the UDP ports.** Set `WEBRTC_UDP_PORTS` to a range and allow inbound UDP on it in the server's firewall and
  your cloud provider's (a security group on AWS, the networking tab on Lightsail). One session uses one port, so
  the relay runs at most as many WebRTC sessions as the range has ports. Without the variable the relay uses any free
  port, which only suits a machine with no firewall.
- **Tell the relay its public address.** Most cloud servers have a private address and reach the internet through 1:1
  NAT, so the relay cannot see the address clients use. Set `WEBRTC_PUBLIC_IP` to it. Several addresses can be listed
  with commas, for example an IPv4 and an IPv6 one. With it set, clients are told only these addresses. Without it
  they are told every address of the machine's network interfaces, private, VPN and container ones included, which is
  fine on your own machine and not something to publish.
- **In Docker,** publish the range as UDP and set `WEBRTC_PUBLIC_IP` to the host's address, because the container sees
  only its own:

  ```bash
  docker run -d -p 8787:8787 -p 50000-50100:50000-50100/udp --env-file .env -v relay-data:/data voice-agent-kit
  ```

  A wide published range makes Docker slow to start. A hundred ports is plenty for a hundred simultaneous sessions.

- **Networks that block UDP.** Some corporate and hotel networks allow only HTTPS. There the browser cannot reach the
  relay over UDP, the connection attempt gives up after 8 seconds, and the SDK continues over the WebSocket. If you
  want WebRTC on those networks too, run a TURN server (coturn is the usual choice) and give it to both sides: the
  relay with `WEBRTC_ICE_SERVERS`, the page with the `iceServers` option.

The relay contacts no outside server on its own. It uses a STUN or TURN server only if you name one in
`WEBRTC_ICE_SERVERS`.

## Settings

| Variable              | Default | What it does                                                                                                             |
| --------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------ |
| `WEBRTC`              | off     | `on` turns the transport on. Off, `POST /agent/webrtc` answers 404 and clients use the WebSocket.                        |
| `WEBRTC_PUBLIC_IP`    | none    | The relay's public IP addresses, comma-separated. Needed behind NAT, which is most cloud servers.                        |
| `WEBRTC_UDP_PORTS`    | any     | The UDP port range to use, such as `50000-50100`, within 1024 to 65535.                                                  |
| `WEBRTC_ICE_SERVERS`  | none    | STUN and TURN servers for the relay, as JSON: `[{"urls":"turn:turn.example.com:3478","username":"u","credential":"p"}]`. |
| `WEBRTC_MAX_SESSIONS` | `100`   | Simultaneous WebRTC sessions, 1 to 5000, and never more than the port range holds. Further clients use the WebSocket.    |

A setting the relay cannot use is reported in the log at startup and ignored.

## When it cannot be used

A page that asks for `transport: "webrtc"` uses the WebSocket instead, and emits a `webrtc_unavailable` warning, when:

- the relay does not have WebRTC on, or is an older version;
- the relay has reached `WEBRTC_MAX_SESSIONS`, has no free UDP port, or already has eight connections being set up
  from the same address;
- the browser has no `RTCPeerConnection`;
- the peer connection does not open within 8 seconds, which is what a blocked UDP path looks like.

The fallback happens before the session starts, so nothing is lost. Later in the same session, a reconnect after a
dropped connection tries WebRTC again once a minute or more has passed, so a moment of bad network as the session
started does not keep it off WebRTC for good. A relay that answered that it has WebRTC off is not asked again until
the next `start()`. On a network that blocks UDP, that costs a reconnect the 8 seconds of waiting at most once a
minute. A refused token or origin is not a reason to fall back: it fails the same way on both transports.

A relay with WebRTC on says so in every `session.started` (`webrtc: true`), over either transport. When a session
starts without it, the relay has WebRTC off or is older than WebRTC, and the SDK remembers that relay in the page's
`localStorage`: the next page load goes straight to the WebSocket, with no request and no warning. Without that, every
page load would send a request that fails, and on a relay older than WebRTC the browser writes a CORS error to its
console, which a page cannot hide. The memory is per relay address, holds no token, and is forgotten as soon as a
session there says `webrtc: true`, so turning WebRTC on reaches a page at its next start after one session on the
WebSocket.

## Watching it

With `METRICS_TOKEN` set ([metrics](deployment.md#metrics)), `GET /metrics` says how often clients got WebRTC and why
they did not:

| Counter                                        | Counts                                                                        |
| ---------------------------------------------- | ----------------------------------------------------------------------------- |
| `max_webrtc_offers_total`                      | Offers received.                                                              |
| `max_webrtc_offers_answered_total`             | Offers answered.                                                              |
| `max_webrtc_peers_connected_total`             | Answered peers that connected: sessions over WebRTC.                          |
| `max_webrtc_peers_never_connected_total`       | Answered peers that never connected. Mostly networks that let no UDP through. |
| `max_webrtc_offers_refused_full_total`         | Refused: `WEBRTC_MAX_SESSIONS` reached.                                       |
| `max_webrtc_offers_refused_no_port_total`      | Refused: no port of `WEBRTC_UDP_PORTS` free.                                  |
| `max_webrtc_offers_refused_address_busy_total` | Refused: too many connections being set up from one address.                  |
| `max_webrtc_offers_refused_bad_offer_total`    | Refused: an offer the relay could not answer.                                 |
| `max_webrtc_offers_refused_unavailable_total`  | Refused: the WebRTC libraries could not be loaded. See the log.               |
| `max_webrtc_offers_while_off_total`            | Offers to a relay with WebRTC off: clients that would have used it.           |

Every refused or never-connected offer is a client that went on over the WebSocket. A rising share of
`never_connected` against `answered` means the UDP ports are closed somewhere, or users are on networks that block
UDP (see [what the network needs](#what-the-network-needs)). Two client-side cases never reach the relay and are not
counted: a browser without WebRTC, and an offer whose signalling request does not get through.

A WebRTC session that drops later reconnects like a WebSocket one, and carries the conversation on where the relay
supports [resuming](conversations.md#carrying-a-conversation-across-a-dropped-connection).

### How it sounds

Every 10 seconds in which the agent's voice reached it, a client on WebRTC (the web SDK, and the iOS and Android apps)
tells the relay what its WebRTC stack measured of that voice. The relay counts it, by `platform` (`web`, `ios`,
`android`, or `other`):

| Metric                                    | Type      | What it measures, per 10 s report                                      |
| ----------------------------------------- | --------- | ---------------------------------------------------------------------- |
| `max_webrtc_client_quality_reports_total` | counter   | Reports: one per 10 s in which the agent's voice arrived.              |
| `max_webrtc_client_loss_percent`          | histogram | Packets of the agent's voice lost on the way to the client.            |
| `max_webrtc_client_concealed_percent`     | histogram | Audio the client made up for lost or late packets that could be heard. |
| `max_webrtc_client_jitter_ms`             | histogram | Jitter of the agent's voice at the client.                             |

All three are measured at the client from what arrived. Between replies the relay sends nothing, and the silence WebRTC
plays then is not counted as concealed. The relay ends every reply with 100 ms of silence, and fades a reply cut short
(the user spoke over it) over 20 ms before that silence, so the client never has to draw a last sound out on its own.
The round trip to the relay is not reported: the relay's WebRTC library answers the checks it
is measured with late, so the number would not be the network's.

For example, the share of reports with more than 2 % concealed audio on phones, over a day:

```promql
1 - sum(increase(max_webrtc_client_concealed_percent_bucket{le="2",platform=~"ios|android"}[1d]))
  / sum(increase(max_webrtc_client_concealed_percent_count{platform=~"ios|android"}[1d]))
```

The reports carry these numbers and the platform, nothing that identifies the user, and the relay does not log them. A
relay older than them drops them unread, like every `transport.` message it does not know.

## Security

Signalling goes through the same checks as the WebSocket upgrade: the relay token, a session token or a login; the
origin allowlist; and the connection rate limit. The token travels in the `Authorization` header, not in the URL. The
media and the events are encrypted with DTLS-SRTP, as in every WebRTC connection, with keys the two sides agree on
through the HTTPS signalling request. Serve the relay over HTTPS, as you already must for the microphone.

A peer that has been answered but never connects is dropped after 15 seconds, and `WEBRTC_MAX_SESSIONS` counts such
peers too. One address may have eight of them at a time. When the peer does connect, the relay checks the token and
the origin again, so a token that expired or was revoked in between does not start a session.

An offer must hold exactly one audio track and one data channel on one transport, so a session takes one UDP port and
no more. Microphone audio is accepted at little more than real time, and a peer that sends more data than the relay's
receive window allows is dropped.

## What it costs

Each WebRTC session encodes and decodes Opus inside the relay process, and holds the agent's speech that has not been
played yet: up to two minutes of it, about 6 MB, for a long reply that the model produced quickly. Measured on an
Apple M5 Max laptop, with test clients in the same process: 60 sessions at once, each with three seconds of speech in
both directions, lost no audio and used about 70% of one core, clients included. The codec itself was run with 12,000
sessions' worth of encoders and decoders open at once, at about 170 KB of memory for each session. Not measured: a
relay under that load for hours, or on a small cloud server.

## What was tested

- A real browser (Chrome, headless, on the same machine as the relay) through the built SDK: a session over WebRTC from
  a page on another origin, typed and spoken turns, the agent's voice played and metered, `interrupt()`, a relay token
  in the header, a refused token, an origin outside the allowlist, and fallback to a relay with WebRTC off. Chrome
  reported the negotiated codec as Opus with in-band error correction and a jitter buffer of about 35 ms.
- Chromium, Firefox and WebKit (Playwright's builds, headless, on the same machine as the relay,
  `browser-tests/webrtc.spec.ts`): spoken turns over WebRTC through the SDK, the agent's voice arriving, `interrupt()`,
  and speaking over the agent; and in the web app, choosing WebRTC in the settings, a spoken turn, changing to the
  WebSocket while the session runs, and going on over the WebSocket where WebRTC cannot be used. All of it on a Mac. CI
  runs it on Linux on every change, but there in WebKit only the last of these: WebKit's Linux build adds a constant
  noise to the sound the test makes.
- A bad network, simulated: Chromium and the relay in one Linux container, with an 80 ms round trip and packets dropped
  at random in both directions, three spoken turns for each row. The voice backend spoke in real time. Every turn was
  heard on both connections. This is the silence that losses left in three replies, 14 seconds of speech together:

  | Packets lost | WebSocket | WebRTC |
  | ------------ | --------- | ------ |
  | 0 %          | 0 ms      | 0 ms   |
  | 2 %          | 150 ms    | 5 ms   |
  | 5 %          | 175 ms    | 270 ms |
  | 10 %         | 530 ms    | 145 ms |

  It was one run, and the 270 ms at 5 % were a single gap. A real mobile network loses packets in bursts, which this
  does not show.

- A TURN server (coturn): the same conversation with the browser allowed to connect through it only.
- The relay side in automated tests with real peer connections: pacing, barge-in, reordering of late packets, closing
  with a reason, limits, shutdown, offers that ask for more than one transport, a flood of microphone audio, and 300
  calls' worth of Opus codecs working at the same time.

Not tested yet: Safari itself (WebKit is its engine, not the whole browser), and a real mobile network. Tell us what you
find.

## In the web app

With WebRTC chosen, the app connects over it at every start, and goes on over the WebSocket where that does not work
within 5 seconds. It then leaves WebRTC alone for a minute, so that a reconnect does not wait for it again. Where the
relay has WebRTC off (`webrtc: false` in `GET /health`) it is not asked, and the settings say so. Changing the choice
during a session starts a new one on the other connection.

The app plays the voice through the same volume and limiter as over the WebSocket. A safety warning is spoken by the app
itself, and the voice is turned down under it. To interrupt, the relay's word is final: it has dropped the rest of the
reply by the time it says the user is speaking.

## In the iOS and Android apps

In the app's connection settings, **Voice connection** (语音传输方式) chooses between `WebSocket`, the default, and
`WebRTC`. With WebRTC, the app asks for it at every start, and wherever it cannot be
used (the relay has it off or full, or no UDP gets through) the session goes on over the WebSocket at once. It tries
WebRTC again as the web SDK does ([when it cannot be used](#when-it-cannot-be-used)). While hands-free runs, the
settings show which of the two is in use.

The app keeps its own audio engine: the microphone, echo cancellation, playback volume and the siren are those of the
WebSocket. WebRTC only carries the audio, as Opus, and its own echo cancellation, gain control and noise suppression
are off. Both apps use Google's WebRTC library, about 12 MB on a device: the `WebRTC-lib` pod on iOS, and
`io.github.webrtc-sdk:android` on Android.

WebRTC's Android library, unlike its iOS one, has no audio device an app can write in Java or Kotlin. The Android app's
is a little C++ (`android/app/src/main/cpp`) compiled against WebRTC's own declarations of the classes involved, at the
exact version the app uses. `android/scripts/check-webrtc-abi.py` checks that they still match; run it after changing
the version, and CI runs it on every change.

`ios/scripts/test-webrtc-relay.sh` and `android/scripts/test-webrtc-relay.sh` run each app's WebRTC tests on a simulator
or emulator against two local relays (`scripts/webrtc-test`), one with WebRTC on and one with it off. The relays' voice
backend is a stand-in that answers every turn with a tone, so the tests check both directions of audio, a reply cut
short, closing, sessions one after another, a refused token and the fallback, with no credentials. CI runs both.

## For client authors

You only need this if you are writing your own WebRTC client. The browser SDK does all of it, and
`ios/MaxHelmet/Agent/WebRTCRelaySocket.swift` and `android/app/src/main/java/io/github/henrycooper86/max/agent/WebRtcRelaySocket.kt`
are native examples.

1. Create a peer connection with one audio transceiver (`sendrecv`, Opus) and one data channel named `events`,
   bundled on one transport (`a=group:BUNDLE`, which browsers do by default). An offer with any other media section is
   refused.
2. Create an offer, wait for candidate gathering, and send it:

   ```text
   POST /agent/webrtc
   Authorization: Bearer <token>
   Content-Type: application/json

   { "sdp": "<the offer>" }
   ```

   The answer is `201` with `{ "ok": true, "sdp": "<the answer>" }`, candidates included. `401` and `403` mean what
   they mean for the WebSocket (`403` also for a token from the [public demo](security.md#the-public-demo), which runs
   over the WebSocket only), `404` means WebRTC is off, `503` means no room. `400` means the offer was not
   acceptable.

3. When the data channel opens, send `session.start` on it. From here the JSON events are exactly those of the
   [protocol](protocol.md), one event per message, up to 256 KiB each. An event from the relay that is larger than
   your client accepts is not delivered.
4. Audio is not sent as binary messages. The microphone is the audio track; it counts only between `audio.start` and
   `audio.stop`, as over a WebSocket. The agent's voice arrives on the relay's track, already paced in real time.
5. Four messages exist only on this transport:

   | Message                                                                                      | From   | Meaning                                                                                                                                                                |
   | -------------------------------------------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `{ "type": "transport.close", "code": 4001, "reason": "agent" }`                             | relay  | The close code and reason a WebSocket would have carried. The connection closes right after.                                                                           |
   | `{ "type": "transport.close" }`                                                              | client | The client is leaving on purpose. Without it the relay sees a lost connection.                                                                                         |
   | `{ "type": "transport.clear" }`                                                              | client | Drop the agent speech not yet sent (the user silenced it). The relay holds that speech, not the client. With `"rest": true`, also what is still to come of this reply. |
   | `{ "type": "transport.quality", "platform", "lossPercent", "concealedPercent", "jitterMs" }` | client | How the agent's voice reached the client in the last 10 s ([how it sounds](#how-it-sounds)).                                                                           |

   The codes are the [close codes](protocol.md#close-codes) of the protocol.
