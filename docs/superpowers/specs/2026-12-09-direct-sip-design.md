# Direct SIP Calling Design

## Summary

Let a business connect its own phone system to Max. Today a call reaches the assistant only through Twilio's or
Telnyx's media streams: the carrier answers, and streams the audio to the relay over a WebSocket. With direct SIP the
relay is itself a SIP endpoint. A SIP trunk (Twilio Elastic SIP Trunking, Telnyx, Vonage, Bandwidth or any other) or a
PBX (Asterisk, FreeSWITCH, 3CX, a Cisco or Avaya system) sends calls straight to it with SIP and RTP, and the relay
places calls through them.

A call that arrives over SIP gets the same assistant session as any other call: the same backends, tools, keypad
input, hang-up, transfers, usage limits, conversation records and recordings. Only the way the audio and the call
control arrive is new.

## Why

- **Businesses keep their numbers.** Most companies that buy a voice agent already have a phone system. They won't
  move their numbers to Twilio to try Max. With SIP, their PBX routes one extension or one queue to the relay.
- **It's the biggest gap on the comparison page.** "Direct SIP trunks" is the first "No" in `docs/comparison.md`.
  Vapi, Retell and LiveKit offer it, mostly on paid plans.
- **Lower cost and latency.** Media streams are billed on top of the call, and add a hop. A SIP trunk sends RTP to
  the relay directly.
- **A fully local phone agent.** Asterisk, Max and the local speech models on one machine make a phone agent with no
  cloud at all. No competitor offers that, and it suits the launch's "no cloud" message.

## Scope

### Goals (first release)

- **Inbound calls** from a trunk or a PBX: the relay answers an `INVITE` and starts the assistant's session.
- **Outbound calls** through the trunk, from `POST /v1/calls` and from campaigns, with `carrier: "sip"`.
- **Audio:** G.711 μ-law and A-law (every trunk has them) and Opus (wideband, when the other side offers it), with
  20 ms frames.
- **Keypad digits** as RFC 4733 `telephone-event` packets, and as SIP `INFO` for systems that send them that way. They
  reach the assistant as `(keypad) 1234`, as on Twilio.
- **Barge-in.** The relay paces the assistant's audio itself, so when the caller speaks over it the relay just drops
  what it hasn't sent yet. That stops faster than on Twilio, where the relay has to ask Twilio to clear its buffer.
- **Hang-up** both ways (`BYE`, and `CANCEL` before an answer).
- **Blind transfers** with `REFER`, to the names in `TELEPHONY_TRANSFER_NUMBERS`. The trunk or PBX carries out the
  transfer.
- **Registration** (`REGISTER`), for a PBX that expects the relay as an extension and for trunks that register.
- **Digest authentication** (MD5 and SHA-256) when the trunk asks for it.
- **NAT:** a configured public address in `Contact` and SDP, `rport`, and symmetric RTP.
- **Holding and refreshes:** re-`INVITE` and `UPDATE` (hold, unhold and session timers) answered correctly, and
  `OPTIONS` pings answered.
- **TLS and SRTP**, so that calls over the internet are encrypted (last phase; see [Rollout](#rollout)).

### Non-goals (first release)

- **Warm transfers.** An attended transfer needs `REFER` with `Replaces` and a second call leg. It's a follow-up. The
  `transfer_call` tool on SIP takes no summary until then.
- **Answering-machine detection**, so no `voicemailMessage` on SIP. Twilio detects machines for the relay; SIP has no
  such service. The API says so with a 400, as it does on Telnyx.
- **Being a PBX.** The relay is an endpoint. It doesn't register phones, proxy calls between others or run queues.
- **G.722, video, fax (T.38) and SIP over WebSocket.** G.722 is the natural next codec for desk phones on a PBX.
- **More than one trunk.** One trunk configuration per relay at first.
- **Several relays behind one SIP address.** Call state is in memory, as it is for Twilio calls today.

## Honest limits

- **SIP has many dialects.** Each trunk and PBX reads the RFCs a little differently. The first release is proven
  against Asterisk and FreeSWITCH in CI, plus one real trunk. Others are "should work" until someone runs a call.
- **SIP needs UDP ports.** Render and Railway accept only HTTP, so SIP works on a VM, on Docker with published UDP
  ports, or on Kubernetes with host networking. The deploy buttons stay Twilio-only.
- **Without TLS and SRTP, the audio crosses the network unencrypted.** Until the last phase, use SIP on a private
  network, over a VPN, or with a trunk restricted to the relay's address. The relay warns at startup when it listens
  on a public address without TLS.
- **Caller ID is what the trunk says it is.** It's trusted from an allowed source, and the assistant is still told it
  can be faked, as on Twilio.

## Approaches considered

**A. A SIP endpoint written into the relay (recommended).** About 3,000 lines of TypeScript and no new runtime
dependency. The relay already has its own G.711 codec and an Opus wrapper (`server/webrtc/opus.ts`), and `werift`
(an optional dependency) can supply SRTP. It runs wherever the relay runs, and it can be tested in-process with fake
clocks. The risk is SIP's edge cases. The design keeps the profile narrow (an endpoint only, never a proxy) and tests
it against real Asterisk and FreeSWITCH.

**B. drachtio-server with rtpengine.** A proven SIP server in C++ plus a media server, each a separate container. That
breaks "one `npx` command and you have an agent", and it means three moving parts to deploy, update and secure. Not
chosen.

**C. PBX-side bridges only (Asterisk AudioSocket or ARI external media, FreeSWITCH `mod_audio_stream`).** Small to
build, but only for people who run that PBX. A business with only a trunk would have to install Asterisk, and
AudioSocket is narrow-band. It could come later as an extra path for Asterisk users. Not chosen as the main path.

**D. An existing JavaScript SIP library.** SIP.js and JsSIP are for browsers (SIP over WebSocket with WebRTC). The
Node `sip` package has been unmaintained since 2017. Not chosen.

## Architecture

### Step one: separate the call from the carrier

`server/telephony/twilio-calls.ts` mixes two things:

- the carrier's side: webhooks, XML, tickets and the media-stream messages;
- the call itself: open the session, tell the assistant the facts, offer `transfer_call`, collect keypad digits, drop
  audio on barge-in, let the last words finish before hanging up, and record why the call ended.

The second part moves into `server/telephony/call-core.ts`, behind a small interface that both Twilio's media stream
and SIP implement:

```ts
/** One live call's audio and call control, whatever carries it. */
type CallLeg = {
  /** The assistant's audio, PCM16 at 24 kHz. */
  play(pcm24k: Buffer): void;
  /** Drops the audio not yet heard: the caller spoke over the assistant. */
  clear(): void;
  /** Resolves when everything played so far has been heard (a mark on Twilio, an empty queue on SIP). */
  drained(): Promise<void>;
  /** Sends the call to a person. Resolves with whether the carrier took it. */
  transfer(target: TransferTarget): Promise<{ ok: true } | { ok: false; why: string }>;
  hangUp(): void;
};

type LegEvents = {
  /** The caller's audio: whole 20 ms frames of PCM16 at 16 kHz. */
  audio(frame: Buffer): void;
  digit(digit: string): void;
  /** The other side hung up, or the leg failed. */
  ended(reason: "caller" | "lost"): void;
};
```

`connectCall(leg, call, options)` runs the call and returns the hook for `LegEvents`. Twilio and Telnyx become one leg
built from a media stream; their tickets, webhooks and transfers stay where they are. This step changes no behaviour:
the 167 existing Twilio and Telnyx tests must pass unchanged, and it lands as its own PR.

### The SIP endpoint: `server/telephony/sip/`

| Module            | What it does                                                                                                                                                                                                          |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `message.ts`      | Parses and writes SIP messages (RFC 3261), with compact header names and strict size limits. Never throws: a message it can't read is dropped.                                                                        |
| `transport.ts`    | UDP and TCP (TLS in the last phase): one socket per listen address, framing by `Content-Length` on streams, `rport` (RFC 3581).                                                                                       |
| `transactions.ts` | Client and server transactions, `INVITE` and the rest, with RFC 3261's retransmission timers on UDP. Timers come from an injected clock, so tests run without waiting.                                                |
| `dialog.ts`       | A call's dialog: tags, CSeq, route set and in-dialog requests (`BYE`, re-`INVITE`, `UPDATE`, `REFER`, `NOTIFY`, `INFO`, `OPTIONS`).                                                                                   |
| `digest.ts`       | Digest authentication with MD5 and SHA-256 (RFC 8760), `qop=auth`. Answers a trunk's challenge; challenges a PBX when it's set to.                                                                                    |
| `register.ts`     | Registers with the trunk or PBX, refreshes before expiry, and backs off when refused.                                                                                                                                 |
| `sdp.ts`          | Offer and answer (RFC 3264) for one audio stream: codecs, `telephone-event`, `ptime`, direction and address. An offer with nothing the relay can use gets `488 Not Acceptable Here`.                                  |
| `rtp.ts`          | RTP in and out (RFC 3550): a port pool, a small jitter buffer that reorders by sequence number, 20 ms pacing for the assistant's audio, RFC 4733 digits, and hanging up after 30 seconds of silence from the network. |
| `codecs.ts`       | μ-law and A-law from `g711.ts`, Opus from `webrtc/opus.ts`, and resampling to the relay's 16 kHz in and from its 24 kHz out.                                                                                          |
| `sip-calls.ts`    | The calls: answering `INVITE`s, placing calls through the trunk, `REFER` transfers, and the same `placeCall`, `hasFreeLine` and `activeCalls` as the other carriers.                                                  |

The last module exposes the parts of the `Telephony` interface that `/v1/calls`, campaigns and `/health` use. So
`telephonyFor("sip")` works there without special cases. The webhook members don't apply to SIP and aren't
implemented.

### How a call flows

**Inbound:**

```text
trunk ── INVITE (offer) ──────────▶ relay   is the source allowed? a free line? (otherwise 403 / 486)
      ◀───────────── 100 Trying ──
                                            openSession(): refused → 503 with the reason in a Reason header
      ◀────────── 200 OK (answer) ──
      ── ACK ────────────────────▶          the session starts with the inbound facts
      ◀═════════ RTP both ways ════▶
      ── BYE ────────────────────▶          ended: "caller"   (or the relay sends BYE: "agent", "idle", …)
```

**Outbound:** `POST /v1/calls` with `carrier: "sip"` sends an `INVITE` to `sip:+14155550100@<trunk>`. The relay
answers a 401 or 407 challenge with the trunk's credentials. `180` and `183` mean ringing. A `200` starts the session
with the outbound facts. Failures map onto the existing call progress: `486` and `600` are `busy`, `408` and `480` are
`no-answer`, `487` is `canceled`, and any other `4xx`–`6xx` is `failed`.

**Transfer:** the assistant calls `transfer_call`, finishes its sentence, and the relay sends `REFER` with the listed
destination. An E.164 number becomes `sip:<number>@<trunk>`; a `sip:` destination is used as it is. A `NOTIFY`
carrying `200` means the transfer worked: the relay hangs up and the record ends with `transfer`. A failure brings the
assistant back to apologise, as on Twilio.

### What stays the same

`openSession` (usage limits, variants, conversation records, recordings, noise suppression and traces) is unchanged. A
SIP call's record has `session.channel` `"phone"` and a `session.phone` block whose `callSid` is the SIP `Call-ID`. The
numbers come from `P-Asserted-Identity` or `From` for the caller and the request URI or `To` for the number dialled.

## Configuration

SIP is off until `SIP_LISTEN` is set.

| Variable                      | Default          | What it does                                                                                                                                   |
| ----------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `SIP_LISTEN`                  | none             | Where to listen, such as `udp:0.0.0.0:5060,tcp:0.0.0.0:5060`. Turns SIP on.                                                                    |
| `SIP_PUBLIC_ADDRESS`          | the interface    | The address the other side reaches the relay at, for `Contact` and SDP. Needed behind NAT.                                                     |
| `SIP_RTP_PORTS`               | `10000-10199`    | The UDP ports for audio. Each call takes two (RTP and RTCP), so the default holds 100 calls. Publish the same range from Docker.               |
| `SIP_ALLOWED_SOURCES`         | none             | Addresses and CIDR ranges that may send calls. Without it, every incoming call is refused: SIP scanners find an open port 5060 within minutes. |
| `SIP_TRUNK`                   | none             | Where outbound calls and transfers go, such as `sip:example.pstn.twilio.com;transport=tcp`. Needed to place calls.                             |
| `SIP_USERNAME`                | none             | The trunk's digest user name, for calls the trunk challenges and for registering.                                                              |
| `SIP_PASSWORD`                | none             | The trunk's digest password.                                                                                                                   |
| `SIP_REGISTER`                | `off`            | `on`: register with the trunk or PBX as `SIP_USERNAME`, and keep the registration fresh.                                                       |
| `SIP_CALLER_ID`               | none             | The number outbound calls come from, in E.164 form.                                                                                            |
| `SIP_CODECS`                  | `opus,pcmu,pcma` | The codecs the relay offers and accepts, in order of preference.                                                                               |
| `SIP_INBOUND_SECRET`          | none             | A password a PBX must answer a digest challenge with, on top of the address check.                                                             |
| `SIP_TLS_CERT`, `SIP_TLS_KEY` | none             | Last phase: certificate and key for `tls:` listen addresses.                                                                                   |
| `SIP_SRTP`                    | `optional`       | Last phase: `required`, `optional` or `off`. Encrypted audio with SDES keys (RFC 4568), only over TLS.                                         |

`TELEPHONY_MAX_CALLS` and `TELEPHONY_TRANSFER_NUMBERS` apply to SIP as they do to the other carriers. Problems with
these variables are logged at startup, and the part that's wrong is left off, as for Twilio.

## Security

- **Off by default, and closed when on.** An incoming call is answered only from `SIP_ALLOWED_SOURCES`. A request from
  anywhere else gets no answer on UDP, so a scanner can't even tell a SIP endpoint is there. Each source is
  rate-limited.
- **No toll fraud.** The relay places calls only for `POST /v1/calls` and campaigns, which need the relay token.
  `transfer_call` can only name a destination from the owner's list. The model never supplies a number, and nothing
  that arrives over SIP makes the relay dial out.
- **Strict parsing.** Size limits on messages (16 KB on UDP, 64 KB on streams), on header counts and on SDP. The parser
  is fuzz-tested and never throws.
- **RTP from the right place only.** Audio is accepted only from the address in the other side's SDP, or from the
  first packets on that same IP when the other side is behind NAT. The relay then locks onto that address and SSRC.
  Ports are picked at random from the range.
- **Digest done carefully.** Random nonces that expire, constant-time comparison, and no MD5-only fallback when the
  other side offers SHA-256.
- **Caller ID** from `P-Asserted-Identity` is trusted only from an allowed source.
- **A startup warning** when listening on a public address without TLS.

## Testing

- **Unit tests:** the parser, including the RFC 4475 "torture test" messages; digest against the RFCs' examples; SDP
  negotiation; RTP, the jitter buffer and RFC 4733 digits; transaction timers on a fake clock.
- **Fuzzing:** random and mutated messages and SDP never throw and never answer from a disallowed source.
- **The refactor:** the existing Twilio and Telnyx tests pass unchanged.
- **In-process calls:** a test SIP endpoint calls the relay over loopback with the keyless demo backend. It checks the
  answer, audio both ways, barge-in, keypad digits, a `REFER` transfer and hang-up from both sides, and the same for an
  outbound call.
- **Interop in CI:** a new `sip-interop` job starts Asterisk (PJSIP) and FreeSWITCH in Docker. Each phones the relay,
  plays a recorded question and records the answer, and the job checks the answer has speech in it. SIPp scenarios
  cover retransmissions, `CANCEL`, re-`INVITE` and a trunk's digest challenge.
- **Nightly:** the live-backend check gets a SIP leg: Asterisk phones the relay with a real backend, and the existing
  voice check listens for the expected word.
- **A real trunk:** one call through a real trunk before the comparison page says "Yes". That needs your account (see
  the questions below).

## Rollout

Each phase is its own PR, and each leaves `main` working.

1. **Call core.** Move the call logic out of `twilio-calls.ts` behind `CallLeg`. No behaviour change.
2. **Signalling.** Messages, UDP and TCP, transactions, dialogs, digest and SDP, with unit and fuzz tests.
3. **Inbound calls.** RTP, codecs, keypad digits and barge-in, `connectCall` over SIP, and the Asterisk and
   FreeSWITCH CI job. SIP can be tried from here on.
4. **Outbound calls.** Through the trunk, for `/v1/calls` and campaigns, plus registration.
5. **Transfers and refreshes.** `REFER`, re-`INVITE` and hold, and session timers.
6. **TLS and SRTP.**
7. **Docs and the comparison page.** A "Direct SIP" section in `docs/telephony.md`, plus configuration and deployment.
   The comparison row reads "Partly" after phase 5 and "Yes" after phase 6 and a real trunk call.

Phases 1 to 5 are about the size of everything in PRs #42 to #45 together. Phase 6 is smaller.

## Questions for you

1. **Encryption before release?** I'd release phases 1 to 5 as "beta: private networks and address-restricted
   trunks", then add TLS and SRTP. The alternative is to hold the release until phase 6 is in.
2. **Codecs.** I'd start with G.711 and Opus, since the relay already has both, and add G.722 next for PBX desk
   phones. Does a phone system you know of need G.722 from the start?
3. **A real trunk to test on.** Which can you use for the one real call: Twilio Elastic SIP Trunking, Telnyx, or one
   you already pay for? It needs a trunk pointed at a relay with a public address, such as the production server.
