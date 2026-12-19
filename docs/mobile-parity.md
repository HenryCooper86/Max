# iOS / Android core feature parity

Audit and implementation pass: 2026-09-16; resilience pass: 2026-11-22 (see [that section](#resilience-pass-2026-11-22)); final relay closes: 2026-11-25 (see [that section](#final-relay-closes-2026-11-25)); conversation resume and relay lifecycle events: 2026-11-26 (see [that section](#conversation-resume-and-relay-lifecycle-events-2026-11-26)); crash delivery parity: 2026-12-05 (see [that section](#crash-delivery-parity-2026-12-05)); WebRTC, speaking styles, templates, memory and the hummingbird: 2026-12-17 (see [the last section](#settings-and-connection-features-2026-12-17)). This records functional behavior, not a claim that hardware-dependent features have been certified on both platforms. The iOS implementation in this checkout is the reference, including the new in-app music controls.

## Architecture direction

The iOS and Android app is the intended primary internet and GPS gateway. GPS forwarding to a helmet is an optional RDK-specific compatibility feature, not a requirement of the general mobile architecture. Keep the dedicated companion transport and location-sharing service isolated so they can be retired without affecting app-owned location, maps, navigation or other connected features.

## Feature comparison

| Feature                                                       | iOS baseline                                                | Android after this pass                                                                                                                                               | Verification / remaining difference                                                                                                                                                                                                                            |
| ------------------------------------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Voice session, mic mute, barge-in, reconnect, fallback speech | Implemented                                                 | Existing implementation retained; helmet is the sole session toggle                                                                                                   | Unit tests and emulator mic frames; real audio quality remains a device gate                                                                                                                                                                                   |
| Speaker / Bluetooth voice routing                             | Full-duplex voice session, music mixing                     | Communication mode and voice playback usage for both speaker and headset; previous mode restored                                                                      | Emulator capture continues during video and local music; physical Bluetooth/AEC still unverified                                                                                                                                                               |
| Authentication, secure tokens, QA attribution                 | Implemented                                                 | Existing account flow, Keystore tokens and attribution retained                                                                                                       | Existing Android tests/build; not a new live-account acceptance run                                                                                                                                                                                            |
| Transcript, captions, export, feedback                        | Implemented                                                 | Existing implementation retained                                                                                                                                      | Settings/captions remain reachable; account-scoped history retained                                                                                                                                                                                            |
| Weather, ride context, hazard/ADAS prompts                    | Implemented                                                 | Existing protocol and voice/UI behavior retained                                                                                                                      | Existing tests; no new on-road sensor/provider certification                                                                                                                                                                                                   |
| Navigation guidance                                           | Relay routing, maneuvers, ETA, reroute/arrival/stop         | Existing guidance engine retained, including destination.show compatibility                                                                                           | Existing 33 controller tests plus geometry tests; mocked relay route accepted on emulator                                                                                                                                                                      |
| Native route map                                              | Consent-gated AMap with honest fallbacks                    | AMap view, route/destination/rider, full-route camera, consent and timeout/error fallbacks                                                                            | Decline/enable/missing-key flows exercised. **A registered Android AMap key is still required to verify live tiles**                                                                                                                                           |
| Music                                                         | Apple Music/local library in-app controls                   | App-owned queue of document-selected audio; stops on background, close or session end                                                                                 | Pure playback regression tests cover cancellation, skip, timeout and lifecycle; protected Apple Music catalog is an iOS-only integration                                                                                                                       |
| Torch / assistant volume                                      | Device torch and Max's own gain                             | Camera permission and torch control; Max gain 0.5–4.0, same step as iOS                                                                                               | Gain/arguments tested; flashlight hardware still needs device acceptance                                                                                                                                                                                       |
| Dialing / SMS                                                 | Contact resolution and native confirmation; SMS speed guard | Exact contact resolution (ambiguous numbers refused), dialer/SMS composer, same speed guard                                                                           | Unknown-speed refusal tested; no real call or message was sent                                                                                                                                                                                                 |
| Photos / silent video                                         | App-private captures, ten-minute limit                      | CameraX capture, no audio input, ten-minute/1 GB limit, low-space guard, stop on background                                                                           | Emulator photo and record/start-stop succeeded; no audio track requested                                                                                                                                                                                       |
| Gallery / export / delete                                     | In-app viewer, export to Photos, delete                     | Grid/viewer, system gallery export, confirmed delete; Android 8–9 uses system save/share                                                                              | Emulator capture grid and vision upload verified; system media export and confirmed deletion exercised                                                                                                                                                         |
| Describe capture                                              | One photo / eight video chunks before result                | Same vision.frames wire contract, downscaled JPEG, EXIF-aware photos                                                                                                  | Emulator eight video chunks arrived before success; question and command ID preserved                                                                                                                                                                          |
| Portrait / landscape / accessibility                          | Bounded HUD regions, separate mute                          | Bounded alert/utility scrolling, adaptive helmet, wrapped actions, system-bar insets, labeled session/music controls                                                  | Emulator portrait/landscape checked; larger-font and physical-device QA remain recommended                                                                                                                                                                     |
| RDK helmet pairing and Helmet Ride location forwarding        | Implemented                                                 | Account-only code pairing, nearby mDNS discovery, explicit start/stop, WGS-84 location foreground service, reconnect/unpair/logout                                    | Unit tests cover stale callbacks, pairing synchronization, reconnect and location gating. Emulator covers pairing, background fixes, stop, unpair and logout with a synthetic relay. Real RDK discovery/confirmation remains a device gate.                    |
| Crash detection / check-in / siren / SOS                      | Implemented                                                 | Matching pure detector, linear acceleration/gyroscope feed, 15 s check-in, 30 s alarm, cancel/voice cancel, opt-in relay alert, acknowledgment timeout, manual dialer | State-machine/controller tests cover timing, delayed location cancellation, opt-in, reconnect and session/account teardown. Debug simulations never notify contacts. Physical sensor/audio calibration and production notification delivery remain unverified. |

## What was missing before this pass

Android only routed navigation device commands; other commands were silently ignored. Navigation had no map renderer or client map key configuration. There was no music controller/card, camera/gallery implementation, or device action permission/result layer. The fixed-size HUD could not accommodate these surfaces on small or sideways screens.

## Earlier verification (before the latest music lifecycle changes)

- `:app:assembleDebug`: passes.
- `:app:testDebugUnitTest`: 127 tests pass, including new command argument/result, SMS safety, volume, named-player matching, vision-frame and map-gating tests.
- `:app:lintDebug`: passes with warnings; no lint baseline was added. Android 8 compatibility was fixed for video thumbnail APIs instead of raising minSdk.
- All eight packaged arm64/x86_64 native libraries were inspected: their ELF load segments use at least 16 KB alignment.
- Android 15 emulator, isolated local relay (no live account/provider): camera permission, photo, silent video start/stop, continued mic frames, video frame upload, gallery open/export/delete, unknown action failure, SMS unknown-speed refusal, music empty queue, local file selection/playback, touch pause, relay resume, queue-end failure, and background media/voice service coexistence.
- Map consent decline preserves guidance; subsequent enable with an empty Android key shows a configuration fallback. The emulator test does **not** validate native tiles or key authorization.
- Calls/SMS use user-confirmed system UI; tests do not initiate a real communication.

The debug APK is `android/app/build/outputs/apk/debug/app-debug.apk`. It has not been installed on a user's physical phone or distributed.

## Follow-up implementation: helmet rides and crash workflows

- Companion uses the signed-in account token exclusively; manual operator tokens cannot authorize a ride. It uses a separate `/companion` socket, strips previous query parameters, and follows the explicit debug-only self-signed TLS preference. Release always verifies TLS.
- Pair/unpair waits for the relay's initial status before sending its mutation, so an old binding cannot confirm a new request. Pair-only connections close after confirmation and never send coordinates. Nearby discovery reads `_maxhelmet._tcp` TXT `dt` tokens only; it never connects to advertised hosts and stops when the screen/app leaves the foreground.
- Helmet rides require precise location and an explicit in-app start. A location foreground service continues in the background with a stop action. Raw WGS-84 fixes are validated, freshness-checked, sequenced and throttled to one per second. Stop, unpair, logout, account expiry and terminal transport failures retire location ownership; stale callbacks cannot reopen it. Rides do not auto-resume after process death.
- Crash detection uses the iOS thresholds with Android linear acceleration (converted from m/s² to g) and gyroscope samples. Unknown speed stays unknown. An active incident retains its countdown, siren, foreground notification and relay retry path when hands-free ends. Signing out ends the session at the relay that issued it and leaves hands-free, the ride and crash delivery on the current relay running: nothing owed for an alert the relay took is dropped, and no crash request is ever sent without a credential (see [the 2026-12-05 section](#crash-delivery-parity-2026-12-05)).
- Relay alerts contain a contact only after explicit opt-in. Late location callbacks cannot send a cancelled alert; retries retain the incident ID. Unknown acknowledgment status cannot claim success, and missing acknowledgment shows a manual-call message after ten seconds. Calls always open the dialer.
- Debug drills exercise check-in/alarm UI without sending `crash.alert` or `crash.cancel`. Nearby discovery, physical crash traces, actual siren loudness/routing and delivery through the production notification provider still require acceptance on real hardware.
- Emulator follow-up (synthetic relay/account): pairing closes without sending coordinates; explicit ride start forwards raw fixes while backgrounded; stop/unpair/logout remove the location service and close sharing. The complete 45-second crash drill survives ending hands-free and screen lock while microphone capture stops; it finishes without sending contact events. Cancelling then closes the relay and removes the foreground service.
- Follow-up relay regression suite: **84 tests pass** across companion protocol/registry/WebSocket and crash protocol/escalation tests. No real emergency contact was notified and no call was placed.

## Configuration and device acceptance

Copy `android/local.properties.example` to ignored `android/local.properties`, set the SDK path and `amap.android.key`, or supply `AMAP_ANDROID_KEY` to Gradle. Register the Android package and the correct debug/release signing SHA-1 in AMap; an iOS or server key will not authorize the Android SDK. The maintained AMap Maven bundle also contains location/search classes, but Max does not instantiate those SDKs.

On a physical Android phone, verify:

1. Real map tiles, consent decline/re-enable, route/rider alignment, rerouting, background/foreground restoration and a second route.
2. Phone speaker and Bluetooth helmet: audible music and assistant speech, live mic, interruption/reconnection, and route restoration after ending hands-free.
3. Select several audio files from both HUD and full-screen map. Verify touch/voice skip, queue boundaries, immediate close during loading, pause on screen lock/app exit/session end, and explicit resume only after returning. Android uses its own queue; protected Apple Music catalog playback is not implemented.
4. Camera denial/grant, front/back device support, photo orientation, video stop by voice, app background during recording, low storage, duration limit, and no captured audio track.
5. Gallery preview, export/cancel/delete, corrupted content, and actual relay vision response for photos and videos.
6. Native dialer/SMS confirmation, denied contacts, ambiguous contacts, and stopped/moving/unknown-speed cases. Verify without placing an emergency call or sending a real test message.
7. Actual RDK helmet on the same network: discovery, spoken confirmation, pairing code, precise-location denial, start/background/lock, stale GPS, lost relay/helmet, stop/unpair and logout. Confirm the helmet receives WGS-84 positions and stops using them when sharing ends.
8. Mounted phone/helmet sensor traces and false positives; check-in voice/tap cancellation, screen lock, notification cancellation, ending hands-free mid-countdown, local alarm audibility and manual dialer. Use a controlled test contact/provider only after explicit consent to validate actual notification delivery.

## Next improvements after core parity

Complete physical-device acceptance for RDK discovery/confirmation, Bluetooth voice/music and crash sensors/alarms, then validate live maps with a registered Android key. Feature implementations now exist on both platforms; do not treat emulator and unit-test results as hardware or emergency-delivery certification.

## Platform references

- [AMap Android integration](https://developer.amap.com/api/android-sdk/guide/create-project/android-studio-create-project) and [privacy initialization APIs](https://a.amap.com/lbs/static/unzip/Android_Map_Doc/3D/com/amap/api/maps/MapsInitializer.html) inform the consent-gated native map setup.
- [CameraX recording finalization](https://developer.android.com/reference/androidx/camera/video/VideoRecordEvent.Finalize) distinguishes usable partial recordings on background/limits from corrupt or empty output.

- [Android motion sensors](https://developer.android.com/develop/sensors-and-location/sensors/sensors_motion) defines linear acceleration and gyroscope units.
- [Foreground service launch requirements](https://developer.android.com/develop/background-work/services/fgs/launch) govern the explicit visible-activity start of helmet location sharing.

### Navigation confirmation and playback verification

Both mobile apps preview the resolved destination, route, distance, and current phone position before guidance begins. The rider confirms with the card or a final “确认导航” / “confirm” voice reply; cancellation, timeout, a replacement destination, or session teardown retires the preview. The relay voices the confirmation question using the resolved route, and acknowledges navigation only after acceptance. GPS acquisition allows 30 seconds, route lookup 7 seconds, and confirmation 60 seconds; the relay deadline is 105 seconds. Ship the relay before these mobile builds because the route-bound `nav.prompt` kind `confirm` is new.

The initial location fix remains visible on the map. Android accepts fresh accurate fixes from enabled GPS/network providers, including a synchronous cached fix. iOS requests continuous updates, rejects stale/inaccurate fixes, and surfaces permanent location errors. These changes use the phone's own location; RDK forwarding remains optional and separate.

Music commands recognize common skip phrases and wait for a changed media/queue identity before reporting success. A playing queue must also resume playback on the new item. The picker asks for multiple songs or a playlist; a one-song queue cannot provide another track. Hardware acceptance still requires actual Apple Music playback and an outdoor navigation trip; synthetic location and playback tests do not substitute for those checks.

After destination approval, both apps open a detailed navigation view. It includes a street-level following camera, an interactive full-route view, labeled destination/turn markers, the current maneuver, remaining distance/time and arrival time, and upcoming instructions with distances from the rider. Passed turns are omitted and reroutes replace the list. Collapsing the view returns to the voice HUD; its navigation card can reopen the details. iOS simulator layout checks use a map placeholder because the AMap SDK requires a physical device.

## Latest Android alignment

- Max's own music is an app-owned queue with no background music service. (Controlling QQ Music's media session through notification access is still there, as [the QQ Music guide](qq-music.md) says.) Close, background and session end stop playback, including pending preparation; stale callbacks cannot restart it. Voice results wait for actual playback. A ticketed activity-level picker works above the full-screen map, including results delivered before activity start.
- Portrait expanded navigation steps reserve a bounded visible height; large text or short portrait screens use a scrollable layout. The map-first layout retains the next-turn banner and compact music controls in both orientations.
- Hands-free phone location retries when the app returns or a device permission request completes, using only fresh accurate fixes. This is independent of optional RDK forwarding.
- Debug build, all 143 JVM regression tests, protocol generation check and Android lint pass for this pass. No Android device or emulator is currently connected, so the older emulator results above do not certify these new lifecycle/layout changes. Live map tiles still require a registered Android AMap key.

## Resilience pass, 2026-11-22

Both apps gained the same set of behaviours. Everything here is covered by unit tests with injected clocks, audio,
network and location sources (iOS: 755 tests on the simulator at the time; Android: 383 JVM tests, lint and an
unsigned release build at the time; the current counts are in the
[2026-12-05 section](#crash-delivery-parity-2026-12-05)). **None of it has run on a physical phone**, and audio,
Bluetooth, network handover, heat and GPS behaviour can only be confirmed there.

| Behaviour                      | iOS                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Android                                                                                                                                                                                                                                                                                                                               |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Phone call or Siri mid-session | Mic and playback pause, the relay socket stays open, both resume when the interruption ends (after 1 s if iOS gives no resume hint). If no end is ever reported, a resume is tried every 15 s once no call is in progress                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Transient focus loss pauses mic and playback; focus returning resumes them. A call is also recognised from the audio mode, so it pauses Max even when another app holds focus, and the route is re-applied when it ends. A session started during a call waits for it to end. Audio routing is left alone while a call is in progress |
| Other apps' audio              | Unchanged: mixes with music                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Max holds may-duck audio focus for the session, so music plays ducked. If another app keeps taking focus (a podcast player pauses instead of ducking), Max stops reclaiming it, keeps listening, says so once, and borrows focus only while it speaks. Focus never ends hands-free                                                    |
| Headset connects or drops      | Debounced 0.4 s, route re-applied, engine restarted if it stopped; replies no longer go silent after an engine stop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Debounced 0.4 s, route re-applied, mic restarted only if the device changed. A microphone that fails (a headset that dies) stops voice only: hands-free, the foreground service and crash detection stay on, Max says so once, and the mic is retried on every device change and every 15 s                                           |
| Network loss and handover      | Reconnects when the network returns; on a handover it pings the socket and replaces it only if there is no answer in 5 s. Drops while offline do not use up the 6 attempts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Reconnects when the network returns and there is no socket; a socket that survives a handover is kept. Mid-reply, a socket silent for 5 s after a handover is replaced; when idle a dead one is found by the 20 s ping (20 to 40 s). Drops while offline do not use up the attempts                                                   |
| Ride speed                     | Phone GPS only in a live session (fix no older than 5 s, 2 s for crash detection, speed accuracy 3 m/s or better), else unknown. A fix without a usable speed makes it unknown at once. The relay's value is used only in the mock demo, only for texting, typing and the HUD, and is forgotten when the socket closes; crash detection never uses it. For its 10 km/h gate, crash detection remembers the last GPS speed for 15 s (a tunnel). Stops when the app leaves the foreground                                                                                                                                                                                                                                                 | Same rules, from the location stream the session already runs                                                                                                                                                                                                                                                                         |
| Unknown speed                  | Crash detection needs impact and tumble together to start, and stillness is judged by motion alone; texting is refused; typing is allowed. Texting and typing are refused from 5 km/h                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Same                                                                                                                                                                                                                                                                                                                                  |
| Typed turns and lookups        | Text field in Chat for backends that report `textInput`; the Visor shows thinking during `tool.activity` (no written status)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Same                                                                                                                                                                                                                                                                                                                                  |
| Text chat                      | Typing with hands-free off opens a silent [text chat](protocol.md#text-chats): no microphone, audio session or crash monitoring; written replies, a speaker button per reply that plays it in Max's own voice from the relay and a copy button beside it, tap to retry what was not sent; while Max answers, the send button is a stop button ([`reply.stop`](protocol.md#replystop)); day lines, a way back to the newest message, and suggested questions in an empty chat. While the relay cannot be reached and nothing is remembered of it, the field says so and `/health` is asked again (after 2, 5, 10 and 20 seconds, then every 30); what the relay last offered is remembered, so Chat is there at once on the next launch. | Same                                                                                                                                                                                                                                                                                                                                  |
| Heat and power saving          | Serious: recording stops and is kept, video and gallery analysis refused. Critical: photos, torch-on and music (except pause) refused, animation stops, the torch, Max's own music and HUD casting are switched off. Low Power Mode: no new recordings, a running one continues. One spoken notice per 5 minutes                                                                                                                                                                                                                                                                                                                                                                                                                        | Severe: recording stops and is kept, video and gallery uploads refused. Critical: photos, torch, music, HUD casting and the map pause. Battery saver: no new recordings, a running one continues. One spoken notice per 5 minutes                                                                                                     |
| Never shed                     | Voice session, crash detection, alarm                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Voice session, crash detection, voice navigation                                                                                                                                                                                                                                                                                      |
| Version and signing            | 1.0.0, build number from `MAX_BUILD_NUMBER`, team from `MAX_DEVELOPMENT_TEAM`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 1.0.0, `-PversionCode=`, optional `MAX_RELEASE_*` signing                                                                                                                                                                                                                                                                             |
| Language                       | English and Simplified Chinese app name and permission prompts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | English default, Chinese in `values-zh`                                                                                                                                                                                                                                                                                               |
| Backups                        | Unchanged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Only language and display choices are backed up                                                                                                                                                                                                                                                                                       |

Differences that remain: iOS has no audio-focus equivalent, so other apps' music is mixed, not ducked. iOS loses GPS
speed when the screen locks because plain hands-free does not use background location, and during a phone call with
the screen off iOS may suspend the app, which stalls the relay socket and crash detection until it runs again
(`ios/README.md`, Known limitations). Keeping it alive would need background location for hands-free, with its
indicator and App Review implications; that is a product decision, not yet made. Neither app has a
continuous vision stream, so heat handling only affects one-off captures.

### Crash detection, as measured by synthetic scenarios

The scenario tests (`CrashScenarioTests.swift`, `CrashScenarioTest.kt`) use hand-built traces, not recorded rides.
They confirm a single pothole, hard braking and a too-short jolt stay silent, and that an impact followed by
stillness reaches check-in, alarm and escalation when GPS supplies the speed. They also pin three weaknesses that
need recorded rides before the thresholds are changed:

- Two potholes about 1.5 s apart at speed raise a check-in.
- A phone that is dropped spinning while parked raises a check-in, and escalates if nobody answers.
- A low-speed tip-over (under 10 km/h, roll below the tumble threshold, landing after the roll ends) is not
  detected on iOS.

### Checks on a physical phone

1. With hands-free on, take a phone call, hang up and speak: Max hears and answers without a tap. Repeat with the
   screen locked during the call (this decides whether iOS needs background location), with a call from another
   app, and (iOS) with Siri.
2. Start hands-free during a call (Android): it waits, then starts when the call ends.
3. Connect and switch off a Bluetooth helmet headset mid-session: audio moves within about a second each way, the
   mic keeps working and the relay does not reconnect. On the speaker afterwards, Max does not answer itself. On
   Android 8 to 11, do the same during a phone call: the call stays on its device.
4. Android, with music playing: is the ducked volume acceptable for a whole ride, does it return to full when
   hands-free ends, and does hands-free stay on after "play QQ music" or the helmet's play button? With a podcast
   app, press play several times: hands-free stays on, "another app is playing" is said once, and the podcast
   pauses only while Max speaks.
5. Walk from Wi-Fi to mobile data mid-reply (the reply is not cut), then use airplane mode for two minutes: the HUD
   shows it is waiting for the network and reconnects within seconds of its return.
6. Outdoors, the speed row follows GPS and shows "—" indoors. From 5 km/h texting is refused and the typing field
   locks; stopped with a fix, both work. Stop at a light, ride into a tunnel or garage and ask for a text: refused.
   Note whether a parked iPhone reports speed 0 or no speed, because texting stays refused without one.
7. Crash drill with GPS degraded: ride, stop hard and set the phone down face-down or in a pocket. The check-in
   comes within about 5 seconds. Repeat in a mock (demo) session, where the demo speed reads 58 km/h: the check-in
   still comes. Ride into a tunnel: an impact within 15 seconds still starts an incident.
8. Heat: on Android, `adb shell cmd thermalservice override-status 3`, then `4`, then `0`, and toggle battery
   saver; on iOS, record in the sun or while charging and turn on Low Power Mode. Recording stops and is saved under
   heat only, Max says why at most once in 5 minutes, and the voice session keeps running.
9. Android backup: `adb shell bmgr backupnow io.github.henrycooper86.max`, then confirm only `max_ui.xml` is in it.
10. iOS with VoiceOver: the crash alarm traps focus and "I'm OK, cancel the alarm" reads correctly.
11. A typed turn with a backend that reports `textInput` (not Doubao), including a long message with emoji.
12. Android: switch off the helmet headset mid-ride, or block the microphone. Voice stops, "crash detection still
    on" is said once, the foreground notification stays, a crash drill still raises a check-in, and voice returns
    when the headset reconnects.
13. Android: let a podcast take the audio (Max yields), then take a phone call. Max pauses and does not speak into
    the call, and is back on the helmet headset after hanging up (check Android 8 to 10 and 12 or later).
14. Critical heat (Android `override-status 4`; iOS in the sun): "turn on the torch" and "play music" are refused,
    a lit torch switches off, Max's own music pauses (QQ Music keeps playing) and HUD casting stops until it is
    started again. A recording started just as the phone turns hot stops and is kept.

## Final relay closes, 2026-11-25

Both apps treated only the idle close (4001) as final. Any other close from the relay went into the reconnect loop, so
an account out of voice minutes (4003) or with refused credentials (1008) was retried: every reconnect was refused
again, until the rider stopped hands-free or the relay rate-limited the phone. The apps now follow
[the close codes](protocol.md#close-codes) alike:

- **4003, voice minutes used up.** Hands-free ends at once and nothing reconnects. The status says the minutes are
  used up until next month.
- **1008, credentials refused.** Hands-free ends at once. The status says the sign-in expired, and the account
  settings open as after an HTTP 401: a stored login is dropped, and a new sign-in restarts hands-free. Neither app
  has a silent token refresh (signing in needs the password, and the relay has no refresh endpoint), so the dead
  credentials are never retried.
  Superseded on 2026-12-05: the account settings open only once a crash incident is over, only a sign-in made while
  they are open restarts hands-free, and a sign-in asked for because a crash post was refused restarts nothing
  ([the current rules](#crash-delivery-parity-2026-12-05)).
- **4001, idle.** Unchanged: hands-free ends and nothing reconnects. On Android it keeps retrying while a crash
  incident is open, as before.
- **Anything else.** Unchanged: the reconnect budget applies.

On Android, 1008 also ends an open crash incident's relay link, as an HTTP 401 does, because its alert cannot be sent
without credentials. 4003 leaves the incident running, as ending hands-free does.

Superseded on 2026-12-05: a refusal no longer stops an incident's delivery. It pauses it with that credential until
the relay accepts the credential again, and the alert then goes out at once.

A session that ends in an error now says why on the idle screen, in the line that otherwise says how to start. Before,
the reason was only under 设置 → 诊断. This covers every error that ends a session (relay refused, relay unreachable,
microphone permission), not only the two closes above.

Tests: `RelayCloseTests` closes a real iOS `AgentSession` through a loopback relay and its own `URLSessionWebSocketTask`.
`FinalRelayCloseTest` covers the Android classification on the JVM. Neither
has been tried against a live relay that refuses a session.

## Conversation resume and relay lifecycle events, 2026-11-26

Both apps started a new conversation on every connection. A dropped link therefore reconnected into a fresh one: Max
greeted again and had forgotten what was said. The relay has an answer for that, [resuming](protocol.md#resuming), and
both apps now use it alike:

- The relay's `session.started` carries a `resume` id. The app keeps it for as long as hands-free lasts and sends it
  back in every later `session.start` of that hands-free session, so the conversation carries on with its history and
  its agent and without a new greeting. A restart for a settings change resumes too: the rider changed a setting, not
  the conversation.
- The id is forgotten when hands-free ends, by the rider or on a final close (4001, 4003, 1008). The next session is a
  new conversation. On Android, a crash incident's reconnects after a 4001 start a new conversation as well.
- Relays older than resumption send no id and get none back. One the relay cannot use (malformed, unknown or expired)
  is dropped by the relay, which starts fresh and sends a new id.

`session.ended` and `agent.changed` are generated constants that both apps used to drop:

- **`session.ended`.** The relay ends the conversation itself and says why: the assistant finished it (`agent`), the
  rider stayed silent through every check-in (`idle`), or it reached its maximum duration (`max_duration`). Hands-free
  ends at once, as for the idle close, and the status under diagnostics says which it was. A reason the app does not
  know still ends the session, worded generally; the relay's own text is never shown. On Android it is not final while
  a crash incident is open, like a bare 4001: the alert still needs the relay.
- **`agent.changed`.** The app records the active agent and the status line says the conversation moved to it.

A device command the app cannot carry out is answered instead of dropped. iOS used to drop it, so the relay waited
out its 8-second timeout and then spoke a generic failure:

- An action the app has never heard of, from a newer relay (`camera.look`, `system.shutdown`), is answered
  `unsupported` with reason `action.unknown`.
- A known action with arguments the app cannot read is answered `unsupported` with reason `action.invalid`. Nothing is
  guessed: `torch.set` without `on` no longer reads as "off", and `camera.record` without `start` no longer reads as
  "stop".
- The answer goes out at once, before anything is unlocked, asked for or switched. A command whose id the relay would
  refuse (blank, or over 120 characters) is not answered, because that would only draw an error back.

Android already answered `action.invalid` for both cases, and only once the phone was unlocked and an activity was
attached. It now tells the two apart and answers whatever the lock state.

When the relay speaks a newer protocol than the app (`session.started.protocol` above the app's version 1), the status
line says so once per hands-free session (with a short banner on iOS), and diagnostics keeps the line for the rest of
the session. A relay that is behind, or too old to say, needs nothing from the app.

Tests: iOS `RelayResumeTests` and `RelayLifecycleStateTests` run a real `AgentSession` against a loopback relay that
speaks the WebSocket protocol. Android `AgentSessionRelayLifecycleTest` runs a real `AgentSession` under Robolectric
against the same kind of relay, with an injected capture that runs nothing; `DeviceActionsExecuteTest` covers the
answers to commands the app cannot carry out, and `AgentProtocolTest` and `FinalRelayCloseTest` the parsers and the
classification. None of this has been tried against a live relay that resumes a conversation.

## Android camera on an emulator, 2026-11-30

The 0.2.1 debug build (`44c6772`) on an Android 17 (API 37) emulator, with the virtual-scene back camera, against an
isolated scripted relay (no account or provider):

- `camera.photo` answers `ok` in about 0.6 s and saves a JPEG; `gallery.describe` of it uploads one `vision.frames`
  JPEG.
- `camera.record` start shows "Recording (no sound)"; stop answers `ok` with a 30 s 1280×720 H.264 file that has no
  audio stream. `gallery.describe` of it uploads eight frames in order.
- Mic frames kept arriving during both (longest gap 174 ms during the photo, 138 ms during 30 s of video).
- `gallery.open` shows the photo and the video. A first try answered `device.locked` because the emulator's Recents
  view had sent the app to the background; with the app back in front it answered `ok`.

This does not cover a real camera sensor, orientation on a phone, microphone quality or echo cancellation, or
camera and microphone sharing hardware on a real device.

## Crash delivery parity, 2026-12-05

A crash incident is where a dropped retry or a wrong word costs minutes. Both apps now follow one set of rules for
it, and each has seeded interleaving tests that drive its real crash controller, wired to its session as in
production as far as the test seams allow, through random orderings of the events below and check the rules after
every step. Hand-picked sequences had been fixed several times, and each round found the neighbouring sequence
broken; the generators are what closed that. The long form is in each app's README (`ios/README.md`,
`android/README.md`).

### Delivery

- **A socket send is not a delivery.** A cancel is always posted to `POST /crash/cancel` as well, to the relay and
  with the credential that took the alert, and stays owed until a POST is answered 204 (or 400, or its ten minutes
  are over); a 200 to a cancel's POST is the relay's answer about the alert and settles nothing about the cancel. The
  alert goes on the socket when the socket reaches its relay; if no `crash.ack` has come after two socket sends,
  every later attempt is posted too. Whichever acknowledgement comes first is the incident's.
- **Bound to its relay.** Everything about an incident goes only to the relay the alert was first sent to, with
  the credential it was first sent with. An owed cancel may go with a newer credential that relay has accepted;
  never with another relay's.
- **A refusal pauses, it never stops.** A 401 or 403 on a crash POST, a 401 upgrade or a 1008 close stops nothing
  for that credential for good. When the relay accepts it again (a session started with it, or a 2xx crash POST),
  an alert the relay has not taken, not refused with a 400 and not had cancelled is sent again at once.
- **Cadence.** 1, 2, 4, 8, 8 and 8 seconds, then every 30 seconds, socket and POST together; one POST of a kind in
  flight per incident; at most 30 crash POSTs in any minute. An attempt counts only when something was sent, and only
  a pair the relay has just accepted again after a refusal sends anything sooner.
- **No crash POST without a credential.** A cancel restored from disk whose relay has no credential waits for one,
  until the give-up.
- **Nothing after a cancel.** Once the rider cancelled, no `crash.alert` for that incident leaves the phone by any
  path, and nothing is spoken or shown as an acknowledgement of it.

### What the rider is told

The lines are the same words on both apps, spoken and shown, in both languages:

| Line                                          | zh                                                                       | en                                                                                                                     |
| --------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| Check-in                                      | 检测到疑似摔车。你还好吗？没事请回答“我没事”，或点一下屏幕。             | Possible crash detected. Are you OK? If you're fine, say I'm OK, or tap the screen.                                    |
| Contact notified                              | 已通知紧急联系人。                                                       | Your emergency contact has been notified.                                                                              |
| Notification failed (also a 400 on the alert) | 紧急联系人通知失败，请立即手动拨打求助电话。                             | Couldn't notify your emergency contact. Call for help yourself now.                                                    |
| No notification channel on the server         | 服务器没有配置通知通道，请立即手动拨打求助电话。                         | The server has no notification channel set up. Call for help yourself now.                                             |
| No answer from the relay for ten seconds      | 服务器没有确认，请立即手动拨打求助电话。                                 | The server didn't confirm. Call for help yourself now.                                                                 |
| Sign-in refused                               | 登录已失效，未能通知紧急联系人。请立即手动拨打求助电话，事后再重新登录。 | Your sign-in was refused, so your emergency contact was not notified. Call for help yourself now; sign in again later. |
| Cancel not confirmed                          | 紧急联系人可能还不知道你没事，请打电话告诉他们。                         | Your emergency contact may not know you are safe. Call them.                                                           |
| Notice button                                 | 关闭提醒                                                                 | Dismiss notice                                                                                                         |

- **The outcome is said once per incident** and names what happened: notified, failed, no channel on the server,
  no answer from the relay, or the sign-in was refused (at escalation, when the alert would go).
- **A refusal never un-sends an alert the relay took**, so its cancel is still owed. If the sign-in line was said
  and an acknowledgement then arrives, the acknowledgement wins and is said.
- **A cancel that cannot get through is told, not dropped.** If the relay took the alert and the rider cancelled,
  then either the cancel lands, or the rider is told that the contact may not know they are safe. That line is said
  once and not cut off. Its notice shows on the main screen at once, whatever the state of hands-free and the
  connection; nothing else overwrites it, and it stays until the cancel lands or the rider puts it away. Until the
  ten-minute give-up the cancel is tried again whenever a credential the relay accepts is available. The notice is
  not raised while a POST of that cancel is still on its way, which the relay may yet take.
- **The notice owns its line.** The "may not know" line belongs to its notice, not to an incident. A later incident
  does not cut it: one already being said finishes, and the new incident's check-in waits behind it. One not yet
  said waits while an incident is open and while a call is up, and is said once neither is, only while its notice
  is still up and its cancel has not landed.
- **Putting the notice away closes the reminder, not the cancel.** The cancel stays on disk and is retried silently
  until it lands or the ten minutes are over, and no notice or line comes for it again. The notice closes only by
  its labelled button; a tap on its text does nothing.

### Crash lines are heard

- A crash line being said (the check-in, the call-for-help line, the outcome line, the "may not know" line) is
  stopped only by a cancelling tap or final transcript or, for an incident's own line, by that incident ending. The
  "may not know" line is not cut by the cancel that caused it. A relay status, the end of hands-free and a device
  result do not silence one. Crash lines never cut each other: one that arrives while another is being said waits
  behind it.
- While an incident is open the assistant's reply audio is not played and its transcripts are not spoken by the
  phone. The rider is still listened to, and commands the incident allows are still carried out.
- Outside an incident a crash line being said (the "may not know" line usually comes after one) is not cut or
  talked over by a hazard alert or by the assistant's transcript or audio: what arrives meanwhile is dropped.
- None of the phone's own lines, heard back by the microphone, cancels a check-in. The cancel rule's echo test is
  applied to every crash line in both languages, whole and in part. A bare answer said on its own still cancels.
- A line whose finish callback never comes counts as finished after a bound, so nothing waits behind it for good:
  on Android 60 seconds without a callback; on iOS a second to start, about three Chinese characters or ten Latin
  letters a second, and ten seconds of grace. On Android the bound advances during an open incident too, so a line
  queued behind the stuck one still gets said.

### A phone call

- While a call has the phone's audio no crash line is said and the siren is silent. A line the call cut, or one
  that came due during it, is said once the audio is back: the check-in line again if the incident is still open,
  the outcome and sign-in lines once each, and the "may not know" line once no incident is open and only while its
  notice is still up. The siren comes back with the audio if the incident is still in its alarm or escalated phase.
  The countdown and the escalation keep running, and a tap or the notification still cancels.
- Ringing is not a call on Android: lines and the siren carry on until the rider answers. iOS takes the audio from
  the app as soon as a call rings, so there a ringing call counts as a call.
- A call in another app over the internet uses the phone's communication mode, which is also the mode Max's own
  voice uses. If that call already holds the mode when hands-free starts on Android, Max does not own it: crash
  lines and the siren wait for the call even while hands-free is on, and ending hands-free leaves the mode to the
  other app's call. When Max does own the mode, a call that starts later cannot be told from its own voice, so the
  lines and the siren carry on.

### What an incident's start stops

From the moment the check-in starts:

- No permission is asked for: one the app does not already hold counts as refused, with its usual reason.
- Carried out: calling a number, texting, the torch, volume, pausing or stopping music, stopping a recording,
  describing a capture and stopping navigation. A photo or a recording is taken only if its permission is already
  held and nothing is presented. Refused with `denied` / `crash.incident`, which the relay explains: anything that
  starts sound (playing or skipping music), opening the gallery, showing a destination and starting navigation.
- A command still under way that the incident refuses is abandoned and gets exactly one `device.result`
  (`denied` / `crash.incident`); its late completion has no visible or audible effect, a route search answering
  late included. A command the incident allows is not abandoned.
- A destination awaiting confirmation is not confirmed by "OK". Music the app is playing is paused and is not
  resumed afterwards.
- Commands still under way when hands-free ends during an incident are each answered `failed` / `action.cancelled`,
  once.

### Sign-in

- A sign-in is asked for only after the incident is over, only if the refused credential is still the one in use,
  and never because the rider signed out on purpose or for a cancel restored from disk. It is dropped if the relay
  accepts the credential again or the rider signs in by then. A voice session that is still up stays up.
- Nothing here starts a voice session. After the sign-in, hands-free restarts by itself only when the refusal ended
  a running hands-free session (a 401 upgrade or a 1008 close), the app is in front, and the sign-in is made while
  that prompt is open. Closing the prompt ends the restart. A sign-in asked for because a crash POST was refused
  restarts nothing.

### What outlives the app

- An owed cancel is written down when it becomes owed (the incident id, its relay and its times; never the
  credential, never the contact) and removed when it lands or when it is given up and the rider told. On the next
  launch its notice shows again until it lands or is dismissed, and within ten minutes of the cancel it is posted
  with the credential the app then has for that relay; a credential the rider signed out of is never used for it.
- iOS gives the app only about 30 seconds in the background with hands-free off: if that runs out with a cancel
  still owed, the rider is told then.
- What does not outlive the app: an alert the relay has not yet taken, and an incident still in its check-in or
  alarm. If the app is killed or suspended then, the incident is lost: nothing more is sent and nothing is said on
  the next launch. Keep hands-free on, or the app in front, while riding.

### Tests

Each app has two generators: one for delivery (the crash controller through the session's seams) and one for
commands over a relay session. They use fake clocks, sockets, HTTP, speech and location; answer crash POSTs with
204, 400, 401 and retries; let time run past the ten-minute give-up; and hear the phone's own lines back. A fixed
list of seeds runs in the normal suite. On iOS, `CRASH_INTERLEAVINGS=<n>` and `CRASH_SESSION_INTERLEAVINGS=<n>`
(passed to `xcodebuild` as `TEST_RUNNER_…`) raise the counts; on Android, `MAX_CRASH_SEQUENCES=<n>` and
`MAX_CRASH_SESSION_SEQUENCES=<n>`. 20,000 sequences of each pass on both apps, and each app has a table of
deliberately broken copies, one or more per rule, that the normal run fails.

iOS: `CrashDeliveryInterleavingTests`, `SessionLoopbackInterleavingTests`, `CrashDeliveryParityTests`,
`CrashDeliveryRegressionTests`, `CrashLinesAndOwedCancelTests`, `SessionCrashDeliveryTests`,
`SessionIncidentStartTests`, `IncidentDeviceActionTests` and `CrashCancelNoticeTests`. Android:
`CrashDeliveryInterleavingTest`, `CrashSessionInterleavingTest`, `CrashLineProtectionTest`,
`CrashLineCallStartTest`, `CrashControllerTest`, `CrashCancelNoticeTest` and `IncidentCommandsTest`. On Android
the gate for this pass is 668 JVM tests in 72 classes (debug and release), lint and an unsigned release build,
and 20,000 sequences of each generator on that code. On iOS it is 1059 tests in 125 classes on the simulator,
and the same 20,000 sequences of each generator.

**None of it has run on a physical phone.** No test has notified a real emergency contact, and the siren's
loudness, its route to a Bluetooth helmet and delivery through the production notification provider can only be
confirmed there.

## Settings and connection features, 2026-12-17

Both apps gained these in step. Each row is read from the code of both apps; none has been checked on a physical phone.

| Feature                  | iOS                                                                                                                       | Android                                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Voice connection         | Settings › Connection. `WebSocket` (default) or `WebRTC`; `Agent/WebRTCRelaySocket.swift`                                 | Same setting; `agent/WebRtcRelaySocket.kt`, `RelayAudioDevice.kt` and C++ in `src/main/cpp`                       |
| Fallback                 | Where the relay has WebRTC off or no UDP gets through, the session goes on over the WebSocket and WebRTC is retried later | Same                                                                                                              |
| Speaking styles          | Twelve in Settings › Voice; until the listener picks one, none is sent and the owner's `voice.style` applies              | The same twelve, in rows of three; the same rule for the owner's style                                            |
| Design templates         | Ten (`UI/VisorTemplate.swift`); the owner's `assistant.template` can pin one                                              | Ten (`ui/theme/VisorTemplates.kt`); the same pinning                                                              |
| Voice displays           | Ten (`UI/VoiceVisualizer.swift`)                                                                                          | Ten (`ui/VoiceDisplay.kt`)                                                                                        |
| What Max knows about you | Settings, when signed in (`UI/UserMemorySection.swift`): items by kind, delete one, forget all                            | Settings, when signed in (`MemorySection` in `ui/AgentSettingsPanel.kt`): the same groups, delete one, forget all |
| Hummingbird              | `DeviceMark` draws the bird when the relay's `/brand/logo` is the hummingbird; the owner's own logo still wins            | Same, with `ic_hummingbird`                                                                                       |

The memory screens call `GET /auth/memory`, `DELETE /auth/memory/items/:id` and `DELETE /auth/memory` with the signed-in
session (`server/index.ts`) and show only when signed in. Navigation to saved places ("take me home",
`planNavigation` in `server/device-actions.ts`, places from `server/user-memory.ts`), the wider navigation phrasings
and the device-action guards (`server/device-actions.ts`) live in the relay, so both apps get them with no app change.

WebRTC is covered in [the WebRTC guide](webrtc.md#in-the-ios-and-android-apps); its tests run on a simulator and an
emulator through `ios/scripts/test-webrtc-relay.sh` and `android/scripts/test-webrtc-relay.sh`.
