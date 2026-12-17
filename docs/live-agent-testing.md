# Live Agent Testing Guide

This document describes every function of the Max helmet voice agent and how to
test it with our three-layer testing framework. "Live agent" means the real
Doubao realtime voice provider (`VOICE_PROVIDER=doubao`); the **mock provider**
is a faithful stand-in that replays the same event stream, so most behavior can
be exercised without Doubao credentials.

The three layers, from cheapest to most realistic:

| Layer                | What it exercises                                                       | How to run                                                                    | When to use it                                                                                            |
| -------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| **1. Unit (vitest)** | Pure functions & protocol — no sockets, no audio                        | `npm test`                                                                    | Every change. Fast, deterministic, the regression gate.                                                   |
| **2. Mock relay**    | Full client ↔ relay ↔ provider event flow, binary PCM, scenario cycling | `npm run dev` (web) or the iOS simulator with `VOICE_PROVIDER=mock` (default) | UI, HUD, turn-state, ADAS timing, scenario demos — no credentials needed.                                 |
| **3. Live Doubao**   | Real ASR + TTS through ByteDance's realtime WebSocket                   | `VOICE_PROVIDER=doubao` + Doubao creds, any client                            | Voice quality, wake-word suppression, latency, weather Q&A — the things only the real provider can prove. |

Prerequisites for layers 2–3:

```bash
# Relay must be listening on :8787 before any client connects.
npm run dev                 # relay + web client together (http://localhost:5173)
# — or —
npm run dev:server          # relay only, for native clients
# — or double-click —
./start-relay.command
```

The relay URL for a voice client is exactly `ws://localhost:8787/agent`. The relay
also takes WebSockets at `/companion` and for telephony streams; it drops any
other path. To test against a relay you have deployed, use
`wss://<your-relay-host>/agent` instead.

For the iOS client end-to-end, build and run it on a simulator as described in
the [iOS guide](../ios/README.md), grant microphone access, point it at the relay,
and start hands-free.

---

## How to run a single test

vitest filters by substring against the file path **and** the test name:

```bash
npm test -- wake                  # every test whose name/path contains "wake"
npm test -- "matches the bare name"
npm test -- tests/doubao-frame.test.ts
npm test -- -t "rejects frames that are too short"
npm run test:watch                # watch mode, reruns on change
```

The Vitest suite is in `tests/` (more than 350 test files). The test sets under `evals/` score the relay's word-reading separately; see [evals](evals.md).

---

## 1. Wake word — "Max"

**What it does:** On the live Doubao path the agent only replies when the rider
addresses it by name. The matcher tolerates casing, CJK/fullwidth punctuation,
common ASR mishearings, the name glued to Chinese, and an optional "Hey/你好"
greeting — but ignores the name embedded in a larger word ("maximum"). A 12 s
follow-up window keeps a conversation open without repeating the name. Disable
with `AGENT_WAKE_WORD=off` (mock is unaffected — its scripted demo always
responds).

**Code:** `shared/wake.ts` (`containsWakePhrase`, `WAKE_FOLLOWUP_WINDOW_MS`).
Applied in `server/providers/doubao.ts`: cumulative ASR and early TTS stay in
bounded private buffers until addressed. Unaddressed turns emit no rider/agent
transcript, do not update memory, are not logged as text, and are deleted from
the provider conversation.

**Unit test:** `tests/wake.test.ts` — 12 cases covering bare name, name-anywhere,
optional greeting, punctuation/fullwidth, mishearings, glued-to-Chinese,
word-boundary rejection, and no-name negatives.

```bash
npm test -- wake
```

**Live test (mock):** Start the relay with `VOICE_PROVIDER=mock` (default) and the
web client. Because the mock always responds, wake-word behavior is **not**
exercised here — use the live path below.

**Live test (Doubao):**

```bash
VOICE_PROVIDER=doubao npm run dev:server   # + DOUBAO_* creds in .env
```

Connect any client, open hands-free, and speak:

- "今天天气怎么样" (no name) → Max stays silent (reply suppressed).
- "Max，今天天气怎么样" → Max answers; status shows `speaking`.
- Continue "前面路况呢？" within 12 s (no name) → Max still answers (follow-up window).

Expected: neither side of an unaddressed turn appears in transcript/history and
the memory snapshot does not change. TTS only fires for the name or follow-up
window. Toggle `AGENT_WAKE_WORD=off` and confirm every utterance gets a reply.

---

## 2. Language detection

**What it does:** Any Han character → Chinese (`zh`); everything else → English
(`en`), the only other supported voice. Drives which voice/language the agent
uses and how transcript items are tagged.

**Code:** `shared/language.ts` (`detectLanguage`). Ported to
`ios/.../AgentProtocol.swift` and `android/.../AgentProtocol.kt`.

**Unit test:** `tests/language.test.ts` — Han-only, Latin, kanji-as-Chinese, and
the non-Han/non-Latin fallback (Cyrillic/Arabic/kana → `en`).

```bash
npm test -- language
```

**Live test:** On any client with the relay running, the transcript log tags each
turn with its language. Speak a Chinese sentence then an English one and confirm
the language tag switches. On the live Doubao path, a Chinese utterance gets the
Chinese voice and vice-versa.

---

## 3. Provider capabilities

**What it does:** Declares what each provider can do (server VAD, synthesized
audio, transcript events, barge-in, voice selection, weather context, session
memory, emergency mode). Sent to clients in `session.started.capabilities`.

**Code:** `shared/agent.ts` (`providerCapabilities`, `ProviderCapabilities`,
`DEFAULT_CAPABILITIES`). Mirrored on native as `ProviderCapabilities` in
`AgentProtocol.swift` / `AgentProtocol.kt` and stored on session `State`.

**Unit test:** `tests/agent.test.ts` — Doubao declares `serverVad`,
`synthesizedAudio`, `weatherContext`, `emergencyMode`; mock declares
`transcriptEvents` + `sessionMemory` but no synthesized audio.

```bash
npm test -- "agent contracts"
```

**Live test:** Connect a client and inspect the first `session.started` event.
With `VOICE_PROVIDER=mock`, `capabilities.synthesizedAudio` is false (the mock
emits text only, the client uses browser TTS). With `VOICE_PROVIDER=doubao`,
`synthesizedAudio` and `serverVad` are true (Doubao sends real PCM voice and
does its own VAD). To read the event, use the web client with the browser's
developer tools open (Network → WS → `/agent` → Messages); the phone apps have
no raw-event view.

---

## 4. Session memory & safety policy

**What it does:** Tracks language, last intent, destination, and response mode
across a ride. For authenticated users, the relay also stores a private,
server-owned 24-turn window across later conversations and devices. The full
24 turns plus up to 12 facts explicitly introduced with “remember” / “记住” are
supplied to Doubao with direct recall instructions and as explicitly untrusted
data. Anonymous and operator-token sessions never share memory. It infers emergency intent and
escalates the response mode; keeps riding/navigation answers concise; and
builds the safety, personality, intent, and session-memory prompt fragments fed
to Doubao.

**Code:** `shared/session.ts` (`createSessionMemory`, `updateSessionMemory`,
`inferIntent`, `responseModeForRide`, `buildSafetyPrompt`,
`buildPersonalityPrompt`, `buildIntentGuidancePrompt`, `buildSessionMemoryPrompt`),
plus `server/user-memory.ts` (durable user isolation, bounds, sanitization,
forgetting, and safe prompt formatting).

**Unit test:** `tests/session.test.ts` — emergency escalation, concise-vs-normal
mode, language/destination/intent inference (including the bare-infinitive
destination negative), per-personality prompt fragments, intent guidance
fallback, and high-speed safety policy (>60 km/h).

```bash
npm test -- "session memory"
npm test -- "per-user conversation memory"
```

**Live test (mock):** Start the relay and web client, pick the `紧急` scenario.
The HUD shows `紧急模式` and the safety prompt fragment; speak "帮我回家" and the
`session.memory` event updates `destination`. Watch the raw event stream in the
browser's developer tools (Network → WS → `/agent` → Messages) to confirm
`responseMode` and `destination` propagate.

**Live test (Doubao):** With `VOICE_PROVIDER=doubao`, say "I crashed, I need
help" — `inferIntent` flips to `emergency`, `responseModeForRide` returns
`emergency`, and Max switches to the emergency persona. Confirm the change
through the assistant's behavior: the assembled system prompt is not printed at
runtime. Say “Max, remember that my bike is named Nova”, disconnect,
and start a new session with the same login; ask “我的摩托车叫什么？” and
“上次我们聊到哪里？” and verify Max uses the pinned fact and prior context. Log in as a
second user and verify it cannot. The account bar shows the saved-turn count
and pinned-fact count (refreshing within 15 seconds) and provides a two-step clear action; after clearing, a new session must not
recall the old exchange.

---

## 5. Ride intelligence (ride context)

**What it does:** Turns the selected `rideMode` + `scenario` into a safety
policy, response style, hazard level, and HUD focus; builds the `态势摘要`
situation-summary card; fuses ride hazard with weather risk into
normal/caution/critical. `combineHazardLevels` is `max` (only raises).

**Code:** `shared/ride.ts` (`scenarioDefaultMode`, `rideModeFromScenario`,
`describeRideMode`, `buildRideContextSummary`, `combineHazardLevels`,
`scenarioLabel`). Mirrored on native (`scenarioDefaultMode`,
`combineHazardLevels`, `rideModeHazard`, `RideContext`).

**Unit test:** `tests/ride.test.ts` — scenario→mode mapping, explicit-mode
override, emergency hazard/safety rule, ride-context summary content, and the
max-hazard fusion.

```bash
npm test -- "ride intelligence"
```

> **Bug note (fixed):** because `combineHazardLevels` only raises, mutating
> `rideContext.hazardLevel` on every weather event left the HUD stuck high when
> weather improved — on the live path a whole session can pass between
> `ride.context` events. The web, iOS, and Android clients now fold the current
> weather in at render time and leave `rideContext.hazardLevel` to the server's
> `ride.context` events. When re-testing this, confirm weather risk is reflected
> in the `态势摘要` card **without** ratcheting the ride-pulse hazard.

**Live test (mock):** Cycle scenarios via the web scenario selector or the mock
provider's auto-cruise. Each `ride.context` event updates speed, route phase,
network, battery, hazard level, and glanceable focus on the HUD. Pick `横风`
(caution) then `紧急` (critical) and confirm the ride pulse escalates and the
summary card's rider action changes.

---

## 6. Weather risk

**What it does:** Maps Open-Meteo weather codes to Chinese descriptions, assesses
risk (normal/caution/critical) from description + wind speed, and builds a rider
summary including crosswind warnings above the wind threshold.

**Code:** `server/weather.ts` (`describeWeatherCode`, `assessWeatherRisk`,
`buildWeatherSummary`). Fetch runs in `server/providers/doubao.ts` and the mock
provider; a mid-ride refresh runs every `WEATHER_REFRESH_MS` (default 10 min).

**Unit test:** `tests/weather.test.ts` — code mapping (clear/rain/thunder/unknown),
risk thresholds (calm→normal, rain/strong-wind→caution, severe→critical), and
summary content incl. crosswind.

```bash
npm test -- weather
```

**Live test:** Grant location permission on the client (or set
`DEFAULT_RIDER_LAT`/`DEFAULT_RIDER_LON`). On connect, Max greets with real
weather and the `实时天气` card shows description, temp, wind, risk, and advice.
On the live path, ask "前面天气怎么样" and confirm the spoken answer matches the
card. To test a refresh, set `WEATHER_REFRESH_MS=15000` and watch for a new
`weather` event after 15 s.

---

## 7. ADAS proactive hazard alerts

**What it does:** A catalog of simulated directional hazards (rear approach,
forward collision, blind spot, cross-traffic, pedestrian, lane departure,
tailgating). The hazard injector fires an **interrupting** `hazard.alert` that
raises the ride-pulse hazard and announces the danger via a display-only
transcript (so the client's TTS reads it once, not twice).

**Code:** `shared/adas.ts` (`ADAS_SCENARIOS`, `getAdasScenario`,
`formatAdasAlert`, `adasDirectionLabel`) and `server/hazard-injector.ts`
(`createHazardInjector`).

**Unit test:** `tests/adas.test.ts` — catalog well-formedness, unique threat
ids, rear/front/side coverage, the canonical rear-approach scenario, alert
formatting, the injector firing an interrupting display-only alert that raises
the hazard, and the mock provider auto-injecting after `startAudio`.

```bash
npm test -- adas
```

**Live test (mock):** The mock auto-injects on every session (~11 s; ~5 s on the
`ADAS` scenario). Open hands-free on any client, pick `ADAS`, and within ~5 s an
interrupting alert appears: the ride pulse jumps to caution/critical, the
agent's transcript line shows the directional warning, and TTS reads it once.
Confirm there is no double-read (display-only transcript + client TTS).

**Live test (Doubao):** Only the `ADAS` scenario injects on the live path. With
`VOICE_PROVIDER=doubao` and the `ADAS` scenario, confirm the interrupting alert
cuts off any in-progress agent speech (barge-in) and Max announces the hazard.

---

## 8. Doubao realtime frame protocol

**What it does:** Speaks Volcengine's realtime dialogue framing — a 4-byte header
then big-endian `uint32` event/length fields and a JSON or raw payload. The send
and parse halves must stay in sync.

**Code:** `server/providers/doubao.ts` (`buildHeader`, `buildFullClientRequest`,
`buildAudioRequest`, `parseDoubaoFrame`, `EventSend`, `EventReceive`,
`MessageType`, `extractChatText`, `extractAsrText`, `normalizeTranscriptText`).

**Unit test:** `tests/doubao-frame.test.ts` — client-request header/event
construction, audio-only PCM request, JSON server-response parse, raw audio
parse, and rejection of too-short / unsupported-message-type / truncated-payload
frames; plus `extractAsrText`, `extractChatText` (incl. deep-payload recursion
guard), and `normalizeTranscriptText` space-tolerance.

```bash
npm test -- "doubao-frame"
```

**Live test (Doubao):** This is only reachable on the live path. With
`VOICE_PROVIDER=doubao`, watch the relay log: you'll see outbound
`StartConnection` / `TaskRequest` frames and inbound JSON (ASR/chat) and raw PCM
(audio) frames. If the frame parser ever throws on a real Doubao frame, the
session drops with a parse error — that's the regression signal for this layer.

---

## 9. Doubao voice & prompt building

**What it does:** Picks the Doubao speaker voice by gender (with env overrides
`DOUBAO_VOICE` / `DOUBAO_VOICE_MALE` and a fallback off the unsupported male
realtime speaker), and builds the identity, language-interaction, and
voice-setting prompts, provider-supported realtime controls, and an explicit
capability boundary that prevents unsupported navigation, messaging, vehicle,
phone, and emergency actions from being reported as completed. The agent names no
company — **never** ByteDance/Doubao — and speaks Chinese first, English second,
nothing else.

**Code:** `server/providers/doubao.ts` (`doubaoSpeaker`,
`DEFAULT_AGENT_SYSTEM_PROMPT`, `buildIdentityPrompt`,
`buildLanguageInteractionPrompt`, `buildVoiceSettingPrompt`,
`buildToolGroundingPrompt`, `buildDoubaoSessionConfig`).

**Unit test:** `tests/doubao-voice.test.ts` — default + overridden speakers per
gender, the unsupported-speaker fallback, shared Max role / "音色只影响声音",
the no-company identity with the explicit ByteDance/Doubao forbid, and the
Chinese-first/English-second/other-rejected language rule.

```bash
npm test -- "doubaoSpeaker"
```

**Live test (Doubao):** Set `DOUBAO_VOICE=zh_female_custom_bigtts` (or any valid
voice id) and confirm Max speaks in that voice. The assembled system prompt is
not shown anywhere at run time (the unit tests above cover its identity rule
and language rule); confirm its effect: the agent refuses to attribute itself
to ByteDance if asked "你是哪家公司的".

---

## 10. Relay auth & rate limiting

**What it does:** Gates the WebSocket upgrade — optional shared token
(`RELAY_AUTH_TOKEN`), origin allowlist for browsers (`RELAY_ALLOWED_ORIGINS`,
native apps send no `Origin` and pass), and a per-IP connection rate limit
(`RELAY_CONN_PER_MINUTE`, default 30) enforced as a **true sliding 60 s window**
(no burst at the minute boundary).

**Behind a reverse proxy** (the Caddy/Lightsail deploy) set `RELAY_TRUST_PROXY=on`
so the real client IP is read from `X-Forwarded-For` — `RELAY_TRUSTED_PROXY_HOPS`
entries from the **right** (default 1 = single Caddy). Left of that is
client-supplied and never trusted, so a forged `X-Forwarded-For` can't dodge the
limit. With trust off behind a proxy, every client collapses onto the proxy's
address and the per-IP limit becomes a single global bucket — the relay logs a
startup warning for exactly this misconfiguration.

**Code:** `server/auth.ts` (`authorizeUpgrade`, `checkRateLimit`, `clientAddress`,
`resetRateLimit`).

**Unit test:** `tests/auth.test.ts` — open-when-unconfigured, token required when
set, browser origin allowlist with native bypass, the sliding rate-limit window
(cap, unaffected other IPs, recovery after 60 s, partial-expiry — one slot frees
without a full reset), and proxy IP handling (trust-off ignores the header,
right-anchored real IP, spoofed-leftmost entry rejected, multi-hop peeling).

```bash
npm test -- "authorizeUpgrade"
```

**Live test:** With `RELAY_AUTH_TOKEN=s3cret`, connect from the web client
without `?token=` → handshake rejected; with `?token=s3cret` → accepted. Set
`RELAY_ALLOWED_ORIGINS=https://max.example.com` and open the client from a
different origin → rejected. Set `RELAY_CONN_PER_MINUTE=3` and reconnect
repeatedly from one IP → 4th attempt within a minute is rejected, recovers a
minute later. Behind Caddy, confirm the startup log prints `Relay proxy trust:
on (1 hop via X-Forwarded-For)` — and that leaving `RELAY_TRUST_PROXY=off` there
prints the proxy-collapse warning instead.

---

## 11. WebSocket relay lifecycle

**What it does:** The `/agent` relay runs a full session lifecycle —
`session.start` → `session.started` → `ride.context` → `session.memory` →
`weather` → turn cycle (`status`/`transcript`/`metric`) — over JSON events with
binary PCM interleaved.

**Code:** `server/session-controller.ts` (`AgentSessionController`,
`parseClientEvent`, `normalizeRawData`).

**Unit test:** `tests/websocket.test.ts` — a real `ws` server on an ephemeral
port runs a mock session end-to-end (JSON + binary audio) and asserts the
expected event sequence; plus client-event validation and fragmented-frame
normalization.

```bash
npm test -- "WebSocket relay"
```

**Live test:** The whole mock layer (any client) is this test, just through a
real client instead of a raw socket. Open hands-free and confirm the same event
sequence appears in the socket's messages (the browser's developer tools on the
web client): `connection` → `session.started`
→ `ride.context` → `session.memory` → `weather` → `status`/`transcript` cycle.

---

## 12. Client event validation (incl. `demo.guided`)

**What it does:** `parseClientEvent` validates inbound client events before they
reach a provider — rejects bad `sampleRate`/`channels`/`scenario`/`voiceGender`/
`voicePersonality`, unsupported event types, and a malformed `demo.guided`
enabled flag. `normalizeRawData` reassembles fragmented binary frames.

**Code:** `server/session-controller.ts` (`parseClientEvent`, `normalizeRawData`).

**Unit test:** `tests/websocket.test.ts` — valid `session.start` accepted,
invalid `sampleRate`/`scenario` and unknown events rejected, `demo.guided`
accepted with `enabled:true` and rejected when the flag is missing, and
fragmented-frame normalization.

```bash
npm test -- "client event validation"
```

**Live test:** From a client, send `{"type":"session.start","sampleRate":44100}`
(with a raw `ws` client) → the relay closes with
"Invalid sampleRate". Send `{"type":"demo.guided","enabled":true}` → the mock
enters guided-cruise mode ("巡游演示已开启"). Native clients currently do not send
`demo.guided` (it's a web/dev toggle); if you want it on native, that's a
feature addition — see the open item in the project notes.

---

## 13. Audio packet metrics

**What it does:** Tracks outgoing frame rate and dropped frames over a sliding
window for the up-link PCM stream (16 kHz, mono, Int16).

**Code:** `shared/audio.ts` (`createPacketWindow`, `recordSentFrame`,
`recordDroppedFrame`).

**Unit test:** `tests/audio.test.ts` — emits FPS once the window elapses, and
tracks dropped frames while preserving the active window.

```bash
npm test -- "audio packet"
```

**Live test:** On the web client with hands-free open, the audio HUD shows
outgoing FPS and dropped-frame count. Speak continuously and confirm FPS tracks
~the configured send rate; induce load (e.g. throttle the tab) and confirm
dropped frames increment rather than the stream stalling.

---

## 14. QA evidence and release operations

The testing surface is a release control plane rather than a large health
payload. Every completed session retains tester, run/assignment, case, build,
device, platform, locale, network, latency, deterministic evaluation,
captured-policy result, transcript, and aggregate audio-pipeline quality.

### Roles and evidence scope

| Role           | Access                                                                                       |
| -------------- | -------------------------------------------------------------------------------------------- |
| Tester         | Own summary, own evidence pages, and assigned release work only                              |
| Reviewer       | All evidence, release runs/assignments, issue triage, notes, and audit history               |
| Admin          | Reviewer access plus account roles, versioned policy changes, deletion, and release approval |
| Operator token | Full operational API access for automation                                                   |

The public `/health` response is deliberately small and contains liveness,
build, provider, and counters only. `/ready` is the production traffic gate: it
returns `503` when provider credentials or access control are missing and while
unprotected registration is open or the process is shutting down. Authenticated
QA data uses:

- `GET /testing/summary` — scoped dashboard totals, gate, regression, and catalog.
- `GET /testing/sessions?limit=25&cursor=...` — scoped, filterable evidence
  pages without transcript turns. Filters include `search` (transcript, feedback,
  notes and metadata), `testerId`, `testCaseId`, `build`, `platform`, `quality`,
  `validity=valid|invalid`, `runId`, and `reviewStatus=open|triaged|resolved|waived`.
  Review status matches any independent review on the session. Quality and
  validity use current-catalog reevaluation, not capture-time claims. Their
  existing bounded scan covers up to 5,000 newest rows matching the other
  predicates; totals cover that recent candidate window, before cursor paging.
  Other queries count the full filtered index. Tester credentials can never
  expand their own scope by supplying a different tester ID.
- `GET /testing/sessions/:id` — one authorized full replay.
- `GET/POST/PATCH /testing/runs...` — release runs and assignments.
- `GET/POST /testing/reviews` — durable issue triage.
- `GET/POST /testing/policies` — policy history; writes are admin-only.
- `GET /testing/audit` — retained operational change history.

### Separate Testing and Administration workspaces

- **Navigation:** Testing uses `/#/testing/overview`, `plans`, `evidence`, and —
  for reviewers/admins — `quality`, `releases`, `diagnostics`, and `policies`.
  Administration uses `/#/admin/overview`, `accounts`, and `audit` for admins
  only. Settings has separate entries; admins can switch panels from the header,
  while reviewers and testers stay in Testing. Authentication and server
  permissions remain authoritative for direct links.
  Release URLs use `run`; session URLs use `session`, `q`, `tester`, `quality`,
  `platform`, `review`, and optional `reviewId`; diagnostics use `tab`. The
  `build` filter is diagnostics-only and is removed when entering ordinary
  Testing sessions. Refresh and browser Back/Forward retain the represented view.
- **Testing:** the overview summarizes the displayed recent records rather
  than presenting a partial page as an all-history total. Plans show assigned
  tasks, readable instructions, device requirements, due dates, and scoped,
  capped progress—not the administrative coverage matrix. Browser-compatible
  assignments in active/blocked plans can configure the next voice test;
  native-device tasks explain which client to use. Setup runs only after
  workspace departure/draft guards accept.
- **Conversations and results:** Testing displays readable names and result
  reasons without hashes, system IDs, raw checks, or diagnostic tables by
  default. Passed/Needs attention/Failed filters combine quality with
  `validity=valid`; Incomplete uses `validity=invalid`, regardless of automated
  quality. A missing response-time sample is not described as a slow response.
  All testers is available to reviewers/admins; tester credentials remain
  self-scoped. Search includes transcripts not loaded by the browser. More
  filters contains device/platform and review status. Testing has Conversation
  and authorized Review views. Diagnostics, execution setup, telemetry, raw
  exports and destructive evidence controls are exposed only to reviewers and
  admins behind explicitly labelled, initially closed **Technical details**
  disclosures; the daily Sessions view stays human-only for everyone.
  Mobile detail hides list filters until **Back to results**.
- **Drafts:** notes and review drafts survive filtering, selection changes,
  section/panel switches and reload in the same browser tab. They are scoped by
  account/role in `sessionStorage`; unavailable storage preserves them only
  while mounted. Reload/close warns while dirty. Leaving the workspace can be
  cancelled; accepting discard removes the saved draft. Account/role changes
  invalidate the old authority scope. Release and policy forms remain mounted
  across section switches and warn before workspace exit or reload.
- **Releases:** coverage is grouped by test case and platform. Evidence in one
  requirement cannot inflate another requirement's progress. Blockers link to
  evidence or missing coverage. **Approve release… → Confirm approval** is an
  administrator-only action, separate from the lifecycle selector. The dialog
  rechecks readiness, build identity and current data; the server remains
  authoritative. Unavailable run links do not fall back to another editable run.
- **Policies and audit:** Testing `policies` lets reviewers/admins inspect every
  release/regression threshold and compare a historical version with the active
  version. **Review & publish** shows the old/new values and reason before
  **Confirm publish**, and publication is admin-only. An external policy version
  never overwrites a dirty draft: publication is blocked until the operator
  explicitly loads the latest policy. Administration `audit` is a read-only
  history of account and QA change events with search and actor/action/date
  filters; technical identifiers remain available in expandable details.
- **Accounts and preferences:** Administration `overview` summarizes accounts
  and invitations; Users and Invitations are separate groups. Invite revocation
  and account deletion retain their two-step confirmation. Both profile menus
  contain language, password, memory and sign-out controls; app-token copying
  appears only in Administration.

### Release workflow

1. A reviewer creates a run for the exact candidate git commit.
2. The run expands the active risk-weighted policy into case/platform/network/
   language requirements.
3. Assign each requirement. Web testers can select **Use in next session**;
   iOS and Android expose Campaign, Test case, Run, and Assignment fields in
   the testing group of their settings.
4. Capture evidence. An assignment receives credit only if assignee, run,
   build, case, platform, network, language, validity, and evidence integrity
   match. It auto-completes only after the required sample count.
5. Triage watch/fail sessions in the durable issue queue. Reviewer notes and
   dispositions are audit events.
6. The run becomes `ready` after coverage is complete. Admin approval is
   rejected unless the current-build gate passes, matched-cohort regression
   passes when a baseline exists, coverage is complete, and no reviews remain
   unresolved. Approval promotes that build to the explicit baseline.

### Durable evidence and deterministic decisions

SQLite at `~/.max-relay/testing.sqlite` indexes evidence, runs,
assignments, reviews, policy versions, audit events, and the approved baseline.
The append-oriented JSONL file at
`~/.max-relay/sessions.jsonl` remains a recovery/export archive.
Both live outside the deploy tree. Configure `TESTING_DATABASE` and
`TESTING_HISTORY_DIR`; use `off` only for ephemeral/test environments.
The default storage directory is enforced as owner-only (`0700`), and SQLite,
its journal files, and the JSONL archive are enforced as `0600` because they
may contain tester identities and transcripts.
The recovery archive retains all captures by default. Set
`TESTING_ARCHIVE_MAX_SESSIONS` only when an explicit retention policy requires
compaction; `TESTING_HISTORY_MAX_SESSIONS` controls the dashboard cache, not
durable evidence retention.

New captures include a SHA-256 hash over immutable captured evidence. Mutable
reviewer notes and current-policy replays are excluded from that hash; a hash
mismatch is excluded from gate/regression decisions. The UI shows both the
captured evaluation and a current-policy replay when they differ. Raw
microphone audio is not retained by default—only aggregate FPS, dropped frames,
jitter, clipping, and silence percentages.

The release gate uses risk-weighted minimums and required platforms. Regression
compares the approved baseline (or latest valid build before first approval)
using matched case/platform/network/language cohorts. This prevents a fast
desktop Wi-Fi run from hiding a mobile field regression.

### Automated checks

```bash
npm test                    # full Vitest regression suite
npm run test:fault-matrix   # 24 nominal/error/latency/unsafe variants
npm run check               # format + lint + both checks above + production build

TESTING_GATE_URL=https://qa.example.com \
TESTING_GATE_TOKEN=... \
TESTING_GATE_EXPECTED_BUILD=$(git rev-parse --short=12 HEAD) \
TESTING_GATE_REPORT=artifacts/release-gate.json \
npm run test:release-gate
```

Before merging, reviewers must record the local `npm run check` and
`npm audit --omit=dev` results in the pull request. The live release-gate command remains
available for an operator to run manually. It needs the exact candidate SHA: set
`TESTING_GATE_EXPECTED_BUILD`, or run it in a CI job, where it takes `CI_COMMIT_SHA` (GitLab) or
`GITHUB_SHA` (GitHub Actions); without one it refuses to decide. It passes only after an administrator has approved
that same build, so a passing metric snapshot without an audited release approval
cannot authorize a deployment. `deploy-lightsail.command` runs it before building when `TESTING_GATE_URL` is set
(in `deploy.local.env` or the environment) and deploys nothing unless it passes for the commit being deployed.

Native releases must carry the actual commit:

```bash
MAX_GIT_COMMIT=$(git rev-parse --short=12 HEAD) ./android/gradlew -p android assembleRelease
xcodebuild -workspace ios/MaxHelmet.xcworkspace -scheme MaxHelmet \
  MAX_GIT_COMMIT=$(git rev-parse --short=12 HEAD) build
```

### Evidence telemetry details

**What it does:** All clients send QA attribution with `session.start`: tester
identity, campaign/test case, app/build identity, device label, locale, network
class, and time-zone/region where available. The relay keys rows by tester ID +
client IP, so a tester name is attached to the network that ran it; clients that
omit `testerId` become `ip:<address>` instead of `anonymous`. The relay
aggregates sessions, active runs, duration, mic uplink bytes, audio/control
downlink bytes, first-audio average/p95 latency, errors, TTS fallbacks, recent
transcript turns, completed session summaries, deterministic evaluation checks,
quality flags, release-gate status, build-to-build regression, invalid-evidence
classification, and 30-minute graph buckets by tester/IP. In the HUD, selecting
a campaign/test case sets the expected scenario and mode; selecting a tester ID
or IP opens that tester's recent chat history; the release/regression panels show
current-build blockers and drift against the previous retained build; the session
replay panel filters retained runs by pass/watch/fail, shows per-run
bandwidth/latency/error/evaluation metrics, and exports one session as JSON
evidence.

The catalog lives in `shared/testing.ts`: campaigns, test cases, and golden
replay fixtures. `server/testing-evaluator.ts` scores completed sessions with
deterministic checks for server errors, p95 latency, provider fallback, mic
audio, transcript capture, rider/agent exchange shape, response order and
transcript response budget, wake-word gating, language policy, unsafe riding
advice, emergency guidance, ADAS alert language, and case-specific evidence
signals for wind/noise and degraded-network scenarios. Sessions that are too
short, have no required rider/agent turns, lack transcript capture, or lack
required mic audio are classified as invalid evidence and excluded from release
gate and regression scoring.

Completed sessions are indexed in SQLite and also appended to the JSONL
recovery archive. Deploys do not delete either evidence store. Use
`TESTING_HISTORY_MAX_SESSIONS=500` to raise the in-memory/replay window.

**Code:** `shared/testing.ts` (campaign/test-case/golden catalog),
`server/testing-evaluator.ts` (deterministic scoring), `server/metrics.ts`
(`beginTesterSession`, `recordTesterClientAudio`, `recordTesterServerEvent`,
`testingSnapshot`), `server/session-controller.ts` (`testerId` + QA metadata
validation/attribution), and `src/App.tsx` (testing dashboard).

**Unit test:** `tests/metrics.test.ts` covers scoped paging, audio quality,
evidence integrity, notes, gates, and matched cohorts;
`tests/testing-store.test.ts` covers assignment credit, bounded policy versions,
reviews, and audit; `tests/auth.test.ts` covers tester/reviewer scope;
`tests/golden-replay.test.ts` and the fault matrix protect deterministic behavior.

```bash
npm test -- "per-tester"
npm test -- "testing evaluator"
npm test -- "golden replay"
npm test -- "tester ids"
```

**Live test:** Start the web client, set `Tester ID`, open hands-free, and speak
through a short mock or Doubao run. Confirm the testing panel increments active
sessions, mic up/downlink bandwidth, latency, and per-user rows. Then check:

```bash
curl -s -H "Authorization: Bearer $TOKEN" \
  http://localhost:8787/testing/summary | jq '.testing.releaseGate'
```

Expected: the summary includes catalog, scoped users, graph buckets, release
gate, and regression. Fetch operational state from `/testing/operations`, and
session pages/replays from `/testing/sessions`; the summary never embeds the
retained transcript corpus. Behind Caddy/Lightsail,
`RELAY_TRUST_PROXY=on` is required or the IP will be the local proxy address.

---

## 15. Mock provider scenario cycling

**What it does:** The mock provider replays scripted rider/agent transcripts and
metrics per scenario, auto-cycles through scenarios in guided-cruise mode, and
auto-injects ADAS alerts (every session; faster on `ADAS`). Exercises the full
streaming path with no credentials.

**Code:** `server/providers/mock.ts` (`createMockProvider`), driven by
`server/hazard-injector.ts` for alerts.

**Unit test:** `tests/adas.test.ts` ("mock provider ADAS injection") and
`tests/websocket.test.ts` (full lifecycle).

```bash
npm test -- "mock provider"
```

**Live test:** Default `VOICE_PROVIDER=mock`. On the web client, enable
guided-cruise (the `demo.guided` toggle or the scenario selector) and watch
scenarios rotate (`通勤` → `横风` → `低油` → …) with matching speed/route-phase/
weather/hazard on the HUD, plus a scripted rider/agent transcript each cycle.

---

## End-to-end: live Doubao on a real client

This is the only layer that proves voice quality, wake-word suppression, and
real latency.

```bash
# 1. Put Doubao credentials in .env (server/config.ts reads these):
#    DOUBAO_API_KEY=...           (or DOUBAO_APP_ID + DOUBAO_APP_KEY + DOUBAO_ACCESS_KEY)
#    VOICE_PROVIDER=doubao
#    AGENT_WAKE_WORD=on           (default; "off" disables name gating)

# 2. Start the relay
npm run dev:server

# 3. Connect a client at ws://localhost:8787/agent
#    - web:        http://localhost:5173  (npm run dev:client)
#    - iOS:        build and run on a simulator (ios/README.md)
#    - Android:    Android Studio run against the same relay
```

What to confirm in one pass:

1. `session.started` with `provider: "doubao"`, `mode: "live"`, and
   `capabilities.synthesizedAudio: true`.
2. Speaking the wake name → agent replies in real Doubao PCM; no name → silent.
3. Real weather Q&A matches the `实时天气` card.
4. Barge-in: speaking while Max talks interrupts and restarts the turn.
5. `ADAS` scenario → an interrupting hazard alert cuts off speech and announces.
6. Latency `metric` events appear with realistic ASR/think/firstAudio/total ms.

---

## Test matrix (all functions, one table)

| #   | Function                          | Code                                                                         | Unit test                                                                                                       | Live layer                                      |
| --- | --------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| 1   | Wake word "Max"                   | `shared/wake.ts`                                                             | `tests/wake.test.ts`                                                                                            | Doubao                                          |
| 2   | Language detection                | `shared/language.ts`                                                         | `tests/language.test.ts`                                                                                        | any                                             |
| 3   | Provider capabilities             | `shared/agent.ts`                                                            | `tests/agent.test.ts`                                                                                           | any (inspect `session.started`)                 |
| 4   | Session memory & safety           | `shared/session.ts`                                                          | `tests/session.test.ts`                                                                                         | mock + Doubao                                   |
| 5   | Ride intelligence                 | `shared/ride.ts`                                                             | `tests/ride.test.ts`                                                                                            | mock                                            |
| 6   | Weather risk                      | `server/weather.ts`                                                          | `tests/weather.test.ts`                                                                                         | any (location)                                  |
| 7   | ADAS hazard alerts                | `shared/adas.ts`, `server/hazard-injector.ts`                                | `tests/adas.test.ts`                                                                                            | mock (auto); Doubao (ADAS)                      |
| 8   | Doubao frame protocol             | `server/providers/doubao.ts`                                                 | `tests/doubao-frame.test.ts`                                                                                    | Doubao                                          |
| 9   | Doubao voice & prompts            | `server/providers/doubao.ts`                                                 | `tests/doubao-voice.test.ts`                                                                                    | Doubao                                          |
| 10  | Relay auth & rate limit           | `server/auth.ts`                                                             | `tests/auth.test.ts`                                                                                            | any (reconnect)                                 |
| 11  | WebSocket relay lifecycle         | `server/session-controller.ts`                                               | `tests/websocket.test.ts`                                                                                       | any                                             |
| 12  | Client event validation           | `server/session-controller.ts`                                               | `tests/websocket.test.ts`                                                                                       | any (raw `ws`)                                  |
| 13  | Audio packet metrics              | `shared/audio.ts`                                                            | `tests/audio.test.ts`                                                                                           | web                                             |
| 14  | Per-tester statistics             | `server/metrics.ts`, `src/App.tsx`                                           | `tests/metrics.test.ts`, `tests/websocket.test.ts`                                                              | web + `/health`                                 |
| 15  | Mock scenario cycling             | `server/providers/mock.ts`                                                   | `tests/adas.test.ts`, `tests/websocket.test.ts`                                                                 | mock                                            |
| 16  | Per-user conversation memory      | `server/user-memory.ts`                                                      | `tests/user-memory.test.ts`, `tests/websocket.test.ts`                                                          | authenticated mock + Doubao                     |
| 17  | Production process lifecycle      | `server/index.ts`                                                            | `tests/server-integration.test.ts`                                                                              | health/readiness/auth/logout                    |
| 18  | Device actions and guards         | `server/device-actions.ts`, `server/device-claims.ts`                        | `tests/device-actions.test.ts`, `tests/device-claims.test.ts`, `tests/device-phrasings.test.ts`; `npm run eval` | phone app (torch, recording, music, navigation) |
| 19  | Navigation phrasing, saved places | `server/device-actions.ts` (`planNavigation`), `server/navigation-health.ts` | `tests/device-phrasings.test.ts`, `tests/navigation-readiness.test.ts`, `tests/nav-fabrication.test.ts`         | phone app, Amap key                             |
| 20  | Noise handling (Silero VAD)       | `server/silero-vad.ts`, `server/noise-suppression.ts`                        | `tests/vad.test.ts`, `tests/noise-suppression.test.ts`                                                          | `pipeline`, `local`, app demo                   |
| 21  | WebRTC transport                  | `server/webrtc/gateway.ts`                                                   | `tests/webrtc-gateway.test.ts`, `tests/webrtc-integration.test.ts`                                              | web, iOS, Android (Voice connection)            |

Run the whole unit suite at any time:

```bash
npm test      # full Vitest suite
npm run lint
npm run check:dead-code
npm run format:check
npm run check     # all local/CI gates in one command
```

For the native clients, compile-check before relying on a run:

```bash
# Android (Kotlin, full type-check)
cd android && ./gradlew :app:compileDebugKotlin
# iOS (needs Xcode and the CocoaPods bootstrap): build for the simulator, as in ios/README.md
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer \
  xcodebuild -workspace ios/MaxHelmet.xcworkspace -scheme MaxHelmet \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' build
```
