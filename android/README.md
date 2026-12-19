# Max 头盔助手 — Android App

[简体中文](README.zh-CN.md) · English

Native Android (Kotlin + Jetpack Compose) client for the Max motorcycle helmet voice agent.
It speaks the same `/agent` relay protocol as the web HUD, so the Node server, Doubao
integration, weather, and ride intelligence all work unchanged — this app replaces only the
browser side.

<p align="center">
  <a href="https://max.bionicloud.net/video/phone-android-en.mp4"><img src="../public/video/phone-android-en.jpg" width="250" alt="The Android app during a hands-free ride: the voice display, and Chat with a spoken question and its answer." /></a>
  <br /><sub>The guided demo ride with Chat open, in the Android Emulator. The picture opens the recording.</sub>
</p>

```text
Phone (this app)                        Mac / test server
┌─────────────────────────┐            ┌──────────────────────┐
│ Jetpack Compose HUD     │            │ Express + ws relay   │
│ AudioRecord 16kHz PCM16 ├───────────▶│ /agent  (unchanged)  │
│ AudioTrack  24kHz PCM16 │◀───────────┤        │             │
│ Foreground service      │  binary +  │        ▼             │
│ Location → weather      │  JSON WS   │ Doubao OpenSpeech    │
└─────────────────────────┘            └──────────────────────┘
```

## Requirements

- Android Studio with its bundled JBR/JDK. Gradle requires JDK 17-21; avoid Homebrew Java 25+.
- Android SDK with platform 37.2, NDK 29.0.14206865 and CMake 3.31.5 (install both from Android Studio's SDK Manager).
  The NDK and CMake build the C++ audio device that WebRTC needs (`app/src/main/cpp`).
- A device or emulator running Android 8.0+ (API 26+)
- Gradle wrapper 9.9.2, Android Gradle Plugin 9.5.3, Kotlin 2.4.21, Compose BOM 2026.11.01.

## Build

This project needs a gitignored `android/local.properties` pointing at your Android SDK:

```
sdk.dir=/Users/<you>/Library/Android/sdk
```

Android Studio writes this automatically on first open; command-line Gradle (including
`./gradlew test`, which needs no device or emulator) needs it too.

From this `android/` directory:

```bash
MAX_GIT_COMMIT=$(git -C .. rev-parse --short=12 HEAD) \
  JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home" ./gradlew assembleDebug
```

The APK lands at `app/build/outputs/apk/debug/app-debug.apk`. Or open `android/` in
Android Studio and press Run.

A debug build starts on the emulator's relay address. Any other build refuses cleartext, so it starts on
`wss://<MAX_RELAY_HOST>/agent`: set your relay's host name or address (an optional `:port`, no scheme or path)
as `-PmaxRelayHost=`, the `MAX_RELAY_HOST` environment variable, or `max.relay.host` in `local.properties`.
Unset, a release build starts on the placeholder `wss://relay.example.com/agent`: the top bar says the relay is
not configured, the relay field asks for an address, and nothing is sent to the placeholder (no connection,
health check, logo or sign-in) until one is typed in Settings. A value that is not a bare host fails the build.

### Version and release signing

`versionName` defaults to `1.0.0`, matching iOS; `-PversionName=<version>` overrides it (the release workflow passes
the tag's version). `versionCode` comes from a Gradle property and defaults to 1; CI passes a build number that only
ever increases:

```bash
./gradlew assembleRelease -PversionCode=42 -PversionName=0.2.0
```

Release signing is optional. With none of the values below set, `assembleRelease` and `bundleRelease` still produce
an unsigned APK (`app/build/outputs/apk/release/app-release-unsigned.apk`) and an unsigned AAB
(`app/build/outputs/bundle/release/app-release.aab`). To sign, set all four, either as Gradle properties (`-P...` or
`~/.gradle/gradle.properties`, never a file in this repository) or as environment variables. Setting only some of them
fails the build. Signed, the APK is `app/build/outputs/apk/release/app-release.apk`.

| Gradle property           | Environment variable         | Value                       |
| ------------------------- | ---------------------------- | --------------------------- |
| `maxReleaseStoreFile`     | `MAX_RELEASE_STORE_FILE`     | Path to the keystore file   |
| `maxReleaseStorePassword` | `MAX_RELEASE_STORE_PASSWORD` | Keystore password           |
| `maxReleaseKeyAlias`      | `MAX_RELEASE_KEY_ALIAS`      | Alias of the release key    |
| `maxReleaseKeyPassword`   | `MAX_RELEASE_KEY_PASSWORD`   | Password of the release key |

Release builds run without R8 minification for now; `app/proguard-rules.pro` lists what must be
checked before it is turned on.

### Release artifacts

Pushing a kit tag (`v<version>`, which must match `version` in the root `package.json`) runs
[`.github/workflows/release.yml`](../.github/workflows/release.yml). Once every CI job has passed for the tagged
commit, its `android` job runs `bundleRelease assembleRelease` with `versionCode` set to the workflow's run number and
`versionName` to the tag without `v`, reads both back from the APK, and checks that the signature is as intended. The
`draft` job then attaches the files to the draft GitHub release (the repository's **Releases** page, visible to
maintainers until one of them publishes it):

| File                              | For                                           |
| --------------------------------- | --------------------------------------------- |
| `max-android-<version>-<run>.apk` | Installing by hand (sideloading)              |
| `max-android-<version>-<run>.aab` | Google Play, which takes the AAB for new apps |

`<version>` is `0.2.0` for tag `v0.2.0`; `<run>` is the run number, which is also the APK's `versionCode`. Whether the
files are signed depends on the repository's signing secrets:

- **All four set:** both files are signed and named as above.
- **None set:** both are built unsigned and named `max-android-<version>-<run>-unsigned.apk` and
  `max-android-<version>-<run>-unsigned.aab`, and the run's build step is titled "Build the unsigned release APK and
  AAB". Android does not install an unsigned APK and Google Play rejects an unsigned AAB, so such a draft is for
  checking a release, not for publishing to riders.
- **Only some set:** the job fails, as the build does.

Nothing is uploaded to Google Play: that needs the owner's Play Console account. To publish, download the signed AAB
from the draft release and upload it to Play Console by hand. The same two files are also listed on the workflow run's
**Artifacts** tab (`android-release`, kept for 7 days), which is where to find them if the draft was not created.

#### Signing secrets

Under **Settings › Secrets and variables › Actions** add four repository secrets:

| Secret                      | Value                                            |
| --------------------------- | ------------------------------------------------ |
| `ANDROID_KEYSTORE_BASE64`   | The release keystore, base64-encoded (see below) |
| `ANDROID_KEYSTORE_PASSWORD` | The keystore's password                          |
| `ANDROID_KEY_ALIAS`         | The alias of the release key                     |
| `ANDROID_KEY_PASSWORD`      | The password of the release key                  |

The workflow decodes the keystore into the runner's temporary directory and hands the four values to Gradle as
`MAX_RELEASE_STORE_FILE`, `MAX_RELEASE_STORE_PASSWORD`, `MAX_RELEASE_KEY_ALIAS` and `MAX_RELEASE_KEY_PASSWORD`, so
nothing else needs to be configured. To create a keystore (keep it and its passwords somewhere safe outside the
repository: Android installs an update only when it is signed with the key of the installed app) and encode it. With the
default PKCS12 keystore, `keytool` protects the store and the key with one password, so set `ANDROID_KEY_PASSWORD` to
the same value as `ANDROID_KEYSTORE_PASSWORD` (use `-storetype JKS` if they must differ):

```bash
keytool -genkeypair -keystore max-release.jks -alias max -keyalg RSA -keysize 2048 -validity 10000
base64 -w0 max-release.jks   # Linux; on macOS: base64 -i max-release.jks
```

The AMap Android key is registered for the app's package name and signing certificate (see [Navigation](#navigation)),
so the map of a signed release works only if the key was registered for the release certificate.

Useful Gradle checks:

```bash
JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home" ./gradlew test
JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home" ./gradlew assembleDebug
JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home" ./gradlew lintDebug
```

`./gradlew test` also starts the real app once with no emulator: `MainLaunchTest` opens `MainActivity` and its view
model under Robolectric (Android 15, animations off). Its Android runtime (about 200 MB) is downloaded to
`~/.m2/repository` on the first run.

Dependency versions are locked (`app/gradle.lockfile` for the app's debug/release classpaths and
`buildscript-gradle.lockfile` for AGP/Kotlin plugin deps) so `osv-scanner` can audit the full graph now that
Dependabot is off. After upgrading any dependency, regenerate the locks with `./gradlew --write-locks` and commit the
changed lockfiles; a lock mismatch fails the build by design.

## Updates

Release builds update themselves over the air from the relay, so nobody has to carry a new APK around.

- **What it checks.** On start, and then at most every six hours while the app is in the foreground, the app reads
  `https://<relay host>/updates/android/manifest.json` (the relay address you set, as `https://`). _Settings → App
  updates_ shows the installed version, "Up to date" or "Version X is ready (build N)" with the release notes in the UI
  language, a **Check now** button and an **Install** button. A small "Update ready" hint appears on the Settings pill.
- **Only newer, only genuine.** An update is offered only when the manifest's `versionCode` is higher than the running
  build. Before installing, the app checks the downloaded file's size and SHA-256 against the manifest, then asks Android
  to read the archive: its package must be `io.github.henrycooper86.max`, its version code the manifest's, and its signing
  certificate the same as the one on the installed app and the one the manifest pins (`signerSha256`). Any mismatch deletes the file
  and shows an error. Downloads go to `cacheDir/updates` and older files are removed.
- **Never mid-conversation.** Install is disabled, with a short reason, while hands-free is on. It is checked again just
  before the install is handed to Android: if a conversation started during the download, the verified file is kept, the
  row says to tap Install after the conversation, and nothing installs by itself. Android's confirmation screen is shown
  only while the app is in front and hands-free is off (until then the row offers "Show confirmation"). If Android reports
  nothing within 2 minutes, the row shows a failure with Try again.
- **The system installer does the install** (`PackageInstaller`), and **every update shows Android's own confirmation**.
  Max does not ask for silent installs (that permission would restart the app mid-ride).
- **One-time permission.** Android requires "Install unknown apps" for Max. Tapping Install without it explains this and
  opens the right Settings page; allow it once and tap Install again.
- **Who does not self-update.** Debug builds (they are signed with the debug key, which the update APK is not) and installs
  from Google Play (Play updates those) never show the section or request installs. Neither does a build whose signing
  certificate differs from the manifest's. A phone that runs a debug-key build must be uninstalled once, then the
  release-signed APK installed; after that it updates in place. (Uninstalling erases the app's data, including its sign-in.)

## Run against the relay

1. Start the relay on the Mac: `npm run dev:server` (or `npm run dev`) from the repo root.
   The server listens on `0.0.0.0:8787`, so it is reachable over the LAN.
2. Install and launch the app, then set the 语音中继地址 field — tap the **设置** (gear) button
   at the bottom to open the settings sheet; the **连接** section holds the field:

| Where the app runs   | Relay URL                                                                        |
| -------------------- | -------------------------------------------------------------------------------- |
| Android emulator     | `ws://10.0.2.2:8787/agent` (debug default — host loopback)                       |
| Physical phone (LAN) | `ws://<Mac-LAN-IP>:8787/agent`                                                   |
| Physical phone (USB) | `ws://127.0.0.1:8787/agent` after `adb reverse tcp:8787 tcp:8787`                |
| Release build        | `wss://<MAX_RELAY_HOST>/agent` (release default, set at build time; see _Build_) |

A relay token (the settings field, or a signed-in account) is sent in the `Authorization: Bearer` header of
the relay socket and the crash requests, never in the URL. Companion pairing and rides present only the
signed-in session, and account requests only the session they act on. The public `/health` and `/brand/logo`
requests carry no credential. A `?token=` pasted into the address is taken out of it: the
app's own credential wins, and with none set the pasted token moves into the header.

A signed-in session belongs to the relay that issued it (same scheme, host and port). Typing another
server's address does not hand it the session: the account settings show the sign-in form for that relay,
and the session comes back when the issuing address does. Meanwhile the account settings show "Signed in on
<host>" with a Sign out button, and the username is sent (as `testerId` in `session.start`) only to the relay that issued the session. Signing out ends the session at the relay that issued it and forgets it;
hands-free, the ride and crash delivery on the current relay carry on. Signing in on another relay ends the
earlier session there, first marking it as ended by the rider, so a later refusal of it asks for no sign-in and never
signs the rider out of the new session. The manual token is not bound to
a relay.

3. Tap the helmet. The app asks for microphone (required) and location (optional, used for
   live weather). With `VOICE_PROVIDER=mock` you get the scripted demo session; with
   `VOICE_PROVIDER=doubao` you get real speech-to-speech.

For release QA, the settings sheet's **QA 任务归因** section accepts Campaign, Test case, Run,
and Assignment IDs from the web control plane. The app persists them and sends them atomically
with `platform=android` on the next `session.start`. Gradle resolves the current repository commit
automatically; CI can set `MAX_GIT_COMMIT` explicitly so the APK and release run always use the
same candidate identity.

### Permissions

The manifest requests only the permissions needed for the prototype:

| Permission                      | Why it is needed                                                                                                                                                                                                             |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INTERNET`                      | Connect to the local or test `/agent` WebSocket relay.                                                                                                                                                                       |
| `RECORD_AUDIO`                  | Stream the rider's microphone as 16 kHz PCM16 frames.                                                                                                                                                                        |
| `ACCESS_COARSE/FINE_LOCATION`   | Send coordinates to the relay for live weather and risk advice.                                                                                                                                                              |
| `FOREGROUND_SERVICE`            | Run the voice session and the Helmet Ride location relay as foreground services.                                                                                                                                             |
| `FOREGROUND_SERVICE_LOCATION`   | Keep location updates (navigation, weather, crash location) reaching hands-free, and the Helmet Ride service forwarding location, while the app is backgrounded.                                                             |
| `FOREGROUND_SERVICE_MICROPHONE` | Keep the hands-free mic session alive when the app is backgrounded.                                                                                                                                                          |
| `WAKE_LOCK`                     | Hold the CPU awake for a whole crash incident, and for up to 10 minutes after it while its cancel is being retried (each hold lasts at most 10 minutes and is renewed at every tick while still needed, so it never lapses). |
| `POST_NOTIFICATIONS`            | Show the foreground-service notification on newer Android versions.                                                                                                                                                          |
| `BLUETOOTH_CONNECT`             | Route audio to an in-helmet Bluetooth headset on Android 12+.                                                                                                                                                                |
| `MODIFY_AUDIO_SETTINGS`         | Start/stop headset routing and speaker/mic mode adjustments.                                                                                                                                                                 |
| `CAMERA`                        | Requested only for photo/video or torch commands.                                                                                                                                                                            |
| `READ_CONTACTS`                 | Requested only when resolving a spoken contact name.                                                                                                                                                                         |
| `ACCESS_NETWORK_STATE`          | Notice network loss and Wi-Fi/mobile handover to reconnect at once.                                                                                                                                                          |

Location is optional. If the rider denies it, the relay can still use server-side fallback
weather coordinates.

## Emulator quick start

```bash
# Terminal 1 — relay
npm run dev:server

# Terminal 2 — emulator + install
~/Library/Android/sdk/emulator/emulator -avd Medium_Tablet &
JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home" ./gradlew installDebug
~/Library/Android/sdk/platform-tools/adb shell am start -n io.github.henrycooper86.max/.MainActivity
```

The emulator forwards the host Mac's microphone, so the full voice loop is testable.

To record the guided demo ride for the homepage (`public/video/phone-android-zh.mp4` and `phone-android-en.mp4`), run
the relay with `VOICE_PROVIDER=mock` and no `AMAP_API_KEY`, so the ride uses the built-in demo route, and use a
phone-sized emulator. The **Guided tour** switch is under **Settings › Demo scenarios**, and it appears only once the
app knows the backend is the scripted one, so start hands-free once first. Then end hands-free, set the scenario back to
**Commute**, clear the chat and close Chat. Start the recording, tap the visor and open Chat: the card is brought whole
into view as it opens. The ride asks to navigate twice in its first seconds; tap **Cancel** on each "Confirm
destination" card so that Chat stays in view.

```bash
adb shell settings put global sysui_demo_allowed 1
adb shell am broadcast -a com.android.systemui.demo -e command clock -e hhmm 0941
adb shell screenrecord --time-limit 86 /sdcard/ride.mp4
```

Each recording is made in both languages (**Settings › 语言 / Language**), cut to 71 seconds from the moment Chat is
open, and scaled to 540 pixels wide at 24 frames a second, as the iOS ones are (see [the iOS README](../ios/README.md)).

## Core mobile features

- Tap the helmet to start/stop the voice session, matching iOS. Mute remains a separate utility action.
- Responsive portrait/landscape regions keep the helmet, map, music, chat, and utilities reachable, with system-bar insets and labeled controls.
- Turn-state ring with the web HUD's captions and palette (待机 / 请讲话 / 聆听 / 思考 / 回答)
- Live transcript (the Chat card) with in-place partial updates and agent-line dedup (same rules as the web client)
- Transcript JSON export via the system share sheet (导出日志, same payload as the web export). A new export
  deletes earlier exports in the app's cache that are at least 5 minutes old (a newer one may still be
  read by the app it was shared with); clearing the transcript or signing out deletes every export.
- Weather card with risk colour and rider advice
- 女声 / 男声 toggle — restarts the realtime session like the web `restartSession`
- 语气 (speaking style) selector with twelve styles (`VoicePersonality`), laid out in rows of three. Until the listener
  picks one the app sends none, so the relay uses the owner's `voice.style`, which the screen shows as the current choice.
- Look: Settings › Appearance has the ten design templates (`ui/theme/VisorTemplates.kt`: Visor, Daylight, Beacon,
  Ember, Holo, Paper, Blossom, Forest, Ocean, Mono) and the ten voice displays (`ui/VoiceDisplay.kt`). The relay's
  `assistant.template` sets the default, and an owner can pin it. The app shows Max's hummingbird
  (`res/drawable/ic_hummingbird.xml`) while the relay's `/brand/logo` is the stock one.
- Voice connection: Settings › Connection › **Voice connection** chooses `WebSocket` (the default) or `WebRTC`
  (`agent/WebRtcRelaySocket.kt`). Where the relay has WebRTC off or no UDP gets through, the session goes on over the
  WebSocket; the settings show which one is in use. See [docs/webrtc.md](../docs/webrtc.md#in-the-ios-and-android-apps).
  `android/scripts/check-webrtc-abi.py` checks the C++ audio device against the WebRTC version in use (CI runs it), and
  `android/scripts/test-webrtc-relay.sh` runs the WebRTC tests on a connected emulator against two local relays.
- What Max knows about you: when signed in, Settings lists what the relay remembers about the account (name, places,
  people, preferences, other things) with the user's own words, a delete for each item (with a confirmation) and
  **Forget all**. It calls `GET /auth/memory`, `DELETE /auth/memory/items/:id` and `DELETE /auth/memory`
  (`agent/AuthClient.kt`, `MemorySection` in `ui/AgentSettingsPanel.kt`) and says so when the relay has memory off.
- 骑行模式 selector (骑行 / 导航 / 停车 / 紧急) and 演示场景 strip (通勤 / 横风 / 低油 / 小队 / 紧急)
- 态势摘要 (ride pulse) card: fused ride + weather hazard, rider action, mode/scenario/network/battery
  grid, speed + route phase, session-memory chips
- Telemetry readouts: relay latency tone plus ASR / 思考 / 首音 / 总计 timings
- Barge-in: rider speech stops queued Doubao audio and device TTS
- ADAS hazard alerts: reacts to the server `hazard.alert` event by interrupting playback, speaking
  the warning, and showing a pulsing directional banner; an `ADAS` demo scenario showcases them
- Device-TTS fallback when the provider sends text without audio (mock provider, Doubao text-only replies)
- Auto-reconnect with exponential backoff (6 attempts, mirrors the web client). Only drops while
  the phone has a network count: in a tunnel the session waits, and when the network returns or
  changes (Wi-Fi to mobile) the budget is refilled. With no socket it reconnects at once; an open
  socket is kept rather than cutting the current turn. If the change killed it, the platform
  usually closes it at once. Mid-reply, a socket that stays silent for 5 s after the change is
  replaced. When idle, OkHttp's 20-second ping is the bound (20-40 s): the relay has no message a
  client can send to get an answer.
- Closes the relay sends for good end hands-free instead of reconnecting (docs/protocol.md, Close
  codes): idle (4001), voice minutes used up (4003) and refused credentials (1008). The idle screen
  then says why the session ended. After 1008 the account settings open, as after an HTTP 401
  (during a crash incident, only once the incident is over), if the refused credential is still the one in use (a token typed since is left alone), and a sign-in at that relay then restarts hands-free, only with the app in front (otherwise the idle screen asks the rider to open the app). Closing the account settings without signing in, starting hands-free or signing out ends that restart, and a sign-in elsewhere never opens the microphone. A sign-in asked for because a crash post was refused restarts nothing, and a crash post refused after the 1008 does not take the restart back. The app has no silent token refresh, so dead credentials are never
  retried.
- A dropped link resumes the conversation. The relay's `session.started` carries a `resume` id
  (docs/protocol.md, Resuming); the app keeps it for as long as hands-free lasts and sends it back in
  every later `session.start`, so the conversation carries on with its history and its agent instead
  of greeting again. It is forgotten when hands-free ends (rider stop, 4001, 4003, 1008): the next
  session is a new conversation, crash-alert reconnects after a 4001 included. Relays older than
  resumption send no id and get none back.
- `session.ended` ends hands-free at once, as the idle close does, and the status under diagnostics
  says why the relay ended the conversation (the assistant finished it, the rider stayed silent, or
  the maximum duration was reached). It is not final while a crash incident is open, like a bare
  4001: the alert still needs the relay. `agent.changed` names the active agent on the status line.
  When the relay speaks a newer protocol than the app, the status line says so once per hands-free
  session, and diagnostics keeps the line.
- A microphone that stops working (a helmet headset that dies, a dead mic) switches voice off
  only: hands-free, the foreground service and crash detection stay on. Max says so once and
  retries the microphone on every audio-device change and every 15 s until it works. Phone calls
  are also detected from the audio mode, so a call pauses Max even when another app holds audio
  focus, and the call ending resumes listening and re-applies the headset route.
- Foreground service so the session keeps running with the screen off
- Bluetooth headset (SCO) routing for in-helmet headsets, with phone mic/speaker fallback. A headset
  that connects or drops mid-session is picked up within half a second: routing is re-applied and
  the microphone restarted on the new device without reconnecting to the relay. Nothing is
  re-routed while a phone call has the audio (that could move the call to the loudspeaker on
  Android 8-11); the route is re-applied when the call ends.
- Audio focus for the whole hands-free session (see _Audio notes_): a phone call pauses listening
  and Max's voice, and hanging up resumes both.
- Chat (the old captions pill): the card with the conversation log, voice turns and typed turns
  together (the last 200, kept on this device for a signed-in account), and a composer that is always
  there. It is multi-line, grows to about five lines, takes 2000 characters, and its send button waits
  for text. What it does depends on the state:
  - **No voice session, and `/health` says `textChat: true`:** a silent text chat. Opening Chat
    connects nothing; the first send opens the same `/agent` socket with `session.start` carrying
    `modality: "text"` (same auth header, close codes and `resume` id as voice), shows the message as
    sending, and sends `text.input` once `session.started` confirms `modality: "text"`. A relay that
    does not confirm it is closed at once with "Text chat is not available on this relay". No
    microphone, audio session, `audio.start`, playback, foreground service, wake lock, location
    stream, crash monitoring or camera starts for it, and the status line, visor and top bar never
    look like a voice session. Weather needs a position, so each connect (and reconnect) takes one
    position, only when location permission is already granted (typing never asks): a fix at most
    10 minutes old and within 25 km goes into `session.start` as `lat`/`lon`; otherwise one current-location
    request (network or GPS, up to 8 s) is made and its result goes out as a single `location.update`
    (no speed) once the session has started. Nothing is sent without permission, with location off, or
    when no fix comes; the request is cancelled when the chat closes or hands-free starts, and the
    position is never logged. Max answers in the app's language (Chinese only when Settings picks it or
    the system language is Chinese under "follow system"), whatever language is typed; changing the
    language, or the system language under "follow system", ends the open chat so the next message
    starts a new conversation in it (nothing unsent is lost). The relay's idle close (4001) returns the chat to "not connected"
    without an error and the next send resumes the conversation. The socket is kept only while Chat
    is open and the app in front (about 30 s of grace, longer while a reply is still coming).
  - **Voice session whose backend reports `capabilities.textInput`:** the typed turn goes into the
    voice session, as before (with the picture and camera buttons when those capabilities are
    reported).
  - **Voice session without it (Doubao):** the composer is shown disabled, "End hands-free to type".
  - **No voice session and no `textChat` in `/health`:** disabled, "This relay has no text chat".
  - **Moving at 5 km/h or more, or a crash check-in:** locked. A text chat alone runs no GPS, so
    speed is known only while hands-free runs (an unknown speed leaves typing open).
    A 401 or a 1008 opens the usual sign-in and keeps the message ("Sign in, then tap to retry"). If the
    link drops before the relay has echoed a message, it is sent again once after a reconnect, then
    marked "Not sent · tap to retry"; once the rider echo has come it is never sent again by itself, and
    a missing answer is offered as "tap to ask again". While waiting for the answer an assistant bubble
    shows a typing indicator ("Max is thinking" to TalkBack). Message text can be selected and copied,
    bare http(s) links are tappable, and replies are plain text. Each assistant message has a speaker
    button that reads that one message aloud with the phone's own voice (tap again to stop); it is never
    automatic and not shown during hands-free. "Clear chat" asks first, then deletes the history stored
    on the device and starts a fresh conversation. Opening Chat refreshes `/health`.
- Pictures: when the backend also reports `capabilities.imageInput`, the field has a picture button.
  It opens the system photo picker (no storage permission), turns the photo upright by its EXIF
  data, scales it to 1024 pixels on its longer side and sends it as `image.input`, a JPEG that fits
  the relay's limit (quality and then size are lowered until it does, like the web SDK's
  `sendImage`). What is typed in the field goes with the picture as one turn; with nothing typed
  the assistant sees the picture with the next thing said. The relay's limits (one picture a
  second, 50 per connection) are kept on the phone too, so the reason is shown at once.
- Live video: when the backend reports `capabilities.videoInput`, the field has a camera button.
  The first time it is turned on the app asks for the camera permission; a refusal shows a short
  note. While on, CameraX's image analysis (the front camera first, with a control to switch to the
  back one) hands frames to a background thread, which keeps the newest, turns it upright by the
  sensor's orientation and sends it as `video.frame` about once a second: a JPEG of at most 768
  pixels on its longer side, at quality 60 and then 45 if it does not fit (a frame that still does
  not fit is skipped). Frames do not use up the 50 pictures of `image.input`, and none goes less
  than 500 ms after the last. A small preview shows what the assistant is shown. `video.stop` is
  sent when the user turns it off, the conversation ends or the app goes to the background. A lost
  connection turns the camera off too (it is not left on with nobody to show), as does a
  `session.started` without `videoInput`. Like the field, the camera is not turned on while the bike
  is moving; turning it off always works. One camera is used at a time: live video is not turned on
  during a recording, and a photo or a recording asked for by voice ends it.
- Tool activity: while a `tool.activity` is in flight the Visor shows thinking (three dots), with no written
  status; only a tool that failed is written out. The
  app declares no client tools, so an unexpected `tool.call` is answered at once with an
  `unknown tool` error, as the protocol requires.
- Heat and battery saver (the same tiers as iOS): at severe phone temperature video recording
  stops, and new recordings and gallery uploads are refused; at critical temperature photos, the
  torch, music, HUD casting and the map pause too. Battery saver only refuses new recordings; one
  already running continues. Heat that arrives while a recording is starting stops it straight
  after the start (the short clip is kept). Max speaks a heat warning once per hot spell, never the same warning
  twice within 5 minutes, and shows when it has cooled down. The voice session, crash detection and
  voice navigation always keep running.
- Acoustic echo cancellation: mic capture uses the `VOICE_COMMUNICATION` source plus
  `AcousticEchoCanceler` / `NoiseSuppressor`, so the agent's voice is not fed back into the
  mic (the Android analogue of the web's `getUserMedia({ echoCancellation })`). See _Audio
  notes_ below for a known built-in-speaker limitation.
- `wss://` support with a debug-only toggle for the installed CA of a test relay;
  release builds require trusted TLS and block cleartext
- Keystore-backed AES-GCM storage for relay/login tokens, including migration from older preferences
- Release-run/test-case/assignment attribution with explicit Android platform and stamped git commit
- Every supported device command returns a result: torch, Max voice volume, music, contact/number dialing, SMS composition, photo/video capture, gallery, and navigation. A command the app cannot carry out is answered at once with `unsupported`, whatever the lock state: `action.unknown` for an action it has never heard of (a newer relay's), `action.invalid` for one whose arguments it cannot read. Nothing is guessed: `torch.set` without `on` is refused, not read as "off". Dialing/SMS open the system confirmation UI; SMS is refused at 5 km/h and above, and while the speed is unknown (during a crash incident an unknown speed does not refuse it).
- App-owned music queue with play/pause/previous/next and close, available in both the HUD and full-screen map. Select multiple audio files through Android's document picker. Leaving Max, locking the screen, closing the card, or ending the session pauses playback; returning never resumes automatically. Stop cancels loading immediately, and voice skip succeeds only after the next file actually starts. Android does not integrate the protected Apple Music catalog or control another app's queue.
- CameraX photos and silent video (no microphone input), with permission prompts, low-storage refusal, a ten-minute/1 GB recording limit, and stop-on-background behavior. Captures stay private until exported.
- Max gallery with photo/video viewing, deletion confirmation, export to system Photos on Android 10+, system save/share on Android 8–9, and gallery.describe uploads using one photo or eight video frames. Photo previews respect EXIF orientation.

See [the mobile parity audit](../docs/mobile-parity.md) for verification evidence, platform differences, and remaining work.

## Navigation

Voice-triggered turn-by-turn guidance: "导航去X" starts an in-app session, "停止导航" ends it.
Routing is relay-side — the app sends `nav.request` and receives `nav.route` / `nav.error` over
the same `/agent` socket the voice session already uses, reaching the same Amap driving service
web and iOS use. A missing `AMAP_API_KEY` on the relay still resolves a deterministic mock route
end-to-end. Voice/text guidance therefore works without a client map key. Native map tiles
require a separately registered **Android** AMap key for the app package and signing certificate.
Set `AMAP_ANDROID_KEY` for the build, or `amap.android.key=...` in ignored `android/local.properties`.
The iOS key and relay web-service key cannot be substituted. Never commit a real key.

- **Coordinates.** GCJ-02 on the wire _and_ inside the app — routes arrive already GCJ-02 and stay
  that way. Raw WGS-84 exists only for the instant between a GPS fix and
  `NavigationController`'s one `CoordinateDatum.wgs84ToGcj02` call, the app's single datum
  conversion site. The reverse direction is never implemented anywhere in the app.
- **Guidance logic.** `GuidanceEngine.kt` is a Kotlin port of the same six-rule contract as
  `shared/guidance.ts` (web) and the iOS Swift port, tested against the identical shared table:
  maneuver prompts at ~400 m / ~150 m / the turn, one debounced reroute per wrong turn, an arrival
  announcement, and a clean stop (not a silent retry) when the relay fails.
- **Display.** Native AMap route geometry, destination and rider markers, and a full-route camera control inside the guidance card. All map coordinates are already GCJ-02; the renderer does not convert them again. The SDK is initialized only after the rider accepts the disclosure. Declining preserves text/voice guidance and exposes an enable-map action. Missing keys, invalid geometry, initialization errors, and map-load timeouts show an unavailable state.
- **Location.** `LocationManagerSource` requests GPS fixes. Fine location is required; the first-fix deadline is eight seconds, with a locating announcement after 1.5 seconds. A timeout returns a spoken failure rather than silently starting without a location.
- **Session scope.** Navigation lives entirely inside the foreground hands-free session: it wires
  up with `AgentSession` and tears down with it, the same lifetime as the mic. No
  background-location permission, no guidance outside a live session.
- **Honest limits.** Car routing profile only — 摩托车禁行 (motorcycle-restricted) roads are not
  respected, matching iOS and web.

## Protocol parity checklist

When changing shared web/server behavior, update Android at the same time:

- Event names and payloads in `shared/agent.ts` and `agent/AgentProtocol.kt`
- Ride modes, scenarios, hazard fusion, and prompt labels from `shared/ride.ts`
- Language detection and transcript normalization from `shared/language.ts` and `src/hooks/useHelmetAgent.ts`
- Audio frame assumptions: uplink 16 kHz PCM16 mono, 320 samples / 20 ms; downlink 24 kHz PCM16
- Reconnect/backoff behavior, barge-in behavior, and transcript JSON export payload
- Conversation resume (`session.start.resume`), `session.ended`, `agent.changed`, the answers to commands the app
  cannot carry out, and the newer-relay warning, as the web SDK does in `sdk/src/client.ts`
- Self-signed test-server handling and relay URL defaults

## Architecture

| File                                                                      | Role                                                                                                                                                                                                                                                                  | Web counterpart                                                                                     |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `agent/AgentProtocol.kt`                                                  | Event types, JSON parsing, ride/hazard/turn-state/language helpers, export payload                                                                                                                                                                                    | `shared/agent.ts`, `shared/ride.ts`, `shared/language.ts`, helpers in `src/hooks/useHelmetAgent.ts` |
| `agent/MicStreamer.kt`                                                    | 16 kHz PCM16 mic capture, 20 ms frames; `VOICE_COMMUNICATION` source + `AcousticEchoCanceler` / `NoiseSuppressor`                                                                                                                                                     | `public/pcm-worklet.js`                                                                             |
| `agent/PcmPlayer.kt`                                                      | 24 kHz PCM16 gapless playback + barge-in flush                                                                                                                                                                                                                        | playback scheduling in `src/hooks/useHelmetAgent.ts`                                                |
| `agent/AudioRouter.kt`                                                    | Bluetooth headset (SCO) routing for in-helmet headsets                                                                                                                                                                                                                | — (browsers can't control routing)                                                                  |
| `agent/WebRtcRelaySocket.kt`, `agent/RelayAudioDevice.kt`, `src/main/cpp` | The relay over WebRTC (the **Voice connection** setting), as an OkHttp `WebSocket`; WebRTC's audio device is native code fed by the app's own microphone and player. Falls back to the WebSocket. See [docs/webrtc.md](../docs/webrtc.md#in-the-ios-and-android-apps) | `sdk/src/webrtc.ts`, `ios/MaxHelmet/Agent/WebRTCRelaySocket.swift`                                  |
| `agent/AgentSession.kt`                                                   | Session orchestration, reconnect, transcript, state                                                                                                                                                                                                                   | `useHelmetAgent` hook in `src/hooks/useHelmetAgent.ts`                                              |
| `service/VoiceAgentService.kt`                                            | Microphone and location foreground service                                                                                                                                                                                                                            | — (browser tabs can't do this)                                                                      |
| `ui/AgentScreen.kt`                                                       | Compose HUD: ring, ride pulse, telemetry, transcript, controls                                                                                                                                                                                                        | `src/components/` + HUD layout in `src/hooks/useHelmetAgent.ts`                                     |

## Connecting to your own TLS relay

Run the relay on a host you control and enter its address, for example
`wss://relay.example.com/agent`. For a private test relay, install its CA certificate in Android’s trusted credentials on the test device.
In a **Debug** build, enable **Trust device-installed CAs**. The relay certificate must cover the hostname
or IP address in the URL. Release builds use the default Android trust policy.

## Troubleshooting

| Symptom                                 | Check                                                                                                   |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| App stays offline in emulator           | Use `ws://10.0.2.2:8787/agent`, not `localhost`; `localhost` means the emulator itself.                 |
| Release build shows `relay.example.com` | The APK was built without `MAX_RELAY_HOST`. Rebuild with it set, or type the relay address in Settings. |
| Physical phone cannot connect           | Put phone and Mac on the same LAN, use the Mac LAN IP, and allow firewall access.                       |
| USB device cannot connect               | Run `adb reverse tcp:8787 tcp:8787`, then use `ws://127.0.0.1:8787/agent`.                              |
| Mic does not start                      | Grant microphone permission. A phone call pauses hands-free until it ends (the HUD says so).            |
| "Another app is playing audio"          | An app kept taking audio focus back. Max still listens and lowers that app only to speak.               |
| Bluetooth headset is ignored            | Grant Bluetooth permission on Android 12+ and confirm the headset supports HFP/SCO.                     |
| Test server TLS fails                   | Check the relay hostname, install its CA on Android, and enable device-installed CAs in Debug.          |
| Build fails with Java version errors    | Use Android Studio's JBR as `JAVA_HOME`; do not build with Homebrew Java 25+.                           |

## Audio notes

- **Echo cancellation** is handled by the platform: `MicStreamer` records from
  `MediaRecorder.AudioSource.VOICE_COMMUNICATION` (which engages the device AEC/AGC/NS) and
  additionally attaches `AcousticEchoCanceler` + `NoiseSuppressor` to the record session. Unlike
  iOS's voice-processing unit — which only cancels audio rendered through the _same_
  `AVAudioEngine` — Android's `VOICE_COMMUNICATION` AEC references the actual speaker output at
  the HAL level, so capture and playback do **not** have to share one graph.
- **Speaker and headset routing.** A live voice session now uses `MODE_IN_COMMUNICATION` and `USAGE_VOICE_COMMUNICATION` on the phone speaker as well as Bluetooth. It prefers a connected headset, otherwise the speaker, and restores the prior mode on teardown. Starting or ending a session during a cellular call leaves the call's mode alone, and ending one after the call never puts the phone back into it. Music uses its own media path; it does not mute the mic. Speaker echo cancellation, helmet HFP/SCO behavior, and audible voice/music balance still require physical-device checks.
- **Audio focus.** Hands-free holds `AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK` focus (voice communication,
  speech) for the whole session, so the rider's music keeps playing, ducked under Max, and returns
  to full volume when hands-free ends. In-app music plays under that focus, ducked the same way.
  A transient loss (a phone call) pauses capture and Max's voice and tells the rider (a crash line being said goes on until a call is answered); focus coming
  back re-routes and restarts the microphone. A navigation prompt (a may-duck request) does not
  pause listening, and is not ducked under Max either: it plays over Max's voice. A permanent loss
  usually means the rider started music (by voice or the helmet's play button), so Max takes focus
  back and the music plays ducked. Speech apps such as podcasts are not auto-ducked; they pause
  and take focus back when the rider presses play. After three reclaims in a minute (or a refused
  one) Max stops competing: hands-free keeps running without focus (the microphone does not need
  it, and crash detection stays armed), the rider is told once, and Max asks for focus again only
  to speak (handing it back afterwards) or when the other app stops playing. Audio focus never
  ends hands-free. Safety warnings still play during a call.

## Release caveats

- Release builds hide and compile-gate the self-signed trust path and reject cleartext traffic.
- The debug APK is unsigned for distribution. Configure release signing (see _Version and release signing_) before shipping.
- Backups are limited by `res/xml/backup_rules.xml` and `res/xml/data_extraction_rules.xml` to
  interface preferences (language, visor template, voice display). Transcripts, account data,
  tokens, the emergency contact, crash settings, captures and their metadata never leave the phone.
- The launcher and system labels default to English (`res/values/`), with Chinese in
  `res/values-zh/`, matching the in-app language rule (Chinese only for Chinese system locales).
- The app targets API 36, matching the 2026 Play gate, and compiles against Android SDK Platform 37.2, which its
  AndroidX, Compose and OkHttp versions require.
- Keep the foreground-service notification clear and user-visible for Android policy compliance.

## Remaining validation and follow-ups

- Validate Bluetooth routing, speaker echo cancellation, crash sensing, and emergency delivery on physical devices.
- Background location under hands-free, on a physical Android 14+ phone (and once on Android 10–13):
  1. Grant microphone and precise location, start hands-free, and check that
     `adb shell dumpsys activity services io.github.henrycooper86.max/.service.VoiceAgentService` shows the
     foreground service type `0x88` (microphone `0x80` and location `0x08`).
  2. Lock the screen for two minutes while moving (or replaying a GPX route in the emulator): navigation prompts keep
     coming and the relay keeps receiving `location.update`.
  3. Deny location, start hands-free: the service starts with the microphone type only (`0x80`) and the app does
     not crash. Then grant location from a navigation request with the app open: the type becomes `0x88` without
     restarting hands-free.
  4. On Android 14+, with neither microphone nor location granted, hands-free does not start and the idle
     screen says to allow the microphone. A sign-in finished with the app in the background does not restart
     hands-free; the idle screen says to open the app and tap the visor. Each such line is shown in the app's
     current language and goes once its cause does: the microphone granted, a relay address set, the app back in
     front.
  5. During an incident with the screen off, the crash alert carries a fresh position.
- Verify live AMap key authorization and map tiles with a signed Android build. The map implementation and keyless text/voice fallback are present.
- Finish the physical RDK pairing and helmet-ride acceptance checks in [mobile parity](../docs/mobile-parity.md).
- Wake-word gating currently applies to the live Doubao relay; microphone streaming continues during a hands-free session.

### Helmet rides and crash checks

Settings now includes RDK code/nearby pairing and explicit helmet ride start/stop. Sign in with an account first; the manually pasted relay token does not authorize companion sharing. Starting a ride requires precise location and keeps a visible foreground notification with a stop action. Phone hands-free and helmet ride modes are mutually exclusive. Logout and unpair stop sharing; rides do not resume automatically after process death.

Phone hands-free arms the iOS-equivalent crash detector when linear acceleration and gyroscope sensors are available. Its speed comes from the phone's own GPS (the session's existing location stream), so detection does not depend on the relay. For the crash detector's stillness check a GPS speed counts for 2 s, so a pre-impact speed cannot block the check that confirms a crash; a GPS fix without a usable speed makes the speed unknown at once. The 10 km/h speed gate also accepts the last usable GPS speed for up to 15 s, so a crash in a tunnel or under poor GPS still starts an incident. Crash detection never uses the relay's speed. Other uses accept a fix up to 5 s old. A live relay's `ride.context` speed is only the phone's own speed echoed back and is ignored; a mock relay's scenario speed (mode exactly "mock") is used for SMS, typing and the HUD when there is no fresh GPS, and is forgotten whenever the socket closes or reconnects. Otherwise speed is unknown, never zero, and a crash then needs an impact together with a tumble to raise a check-in. The same speed drives the SMS rule (refused at 5 km/h and above, and while speed is unknown, for example indoors without GPS; dialling is unaffected) and the typing field (locked at 5 km/h and above, usable when speed is unknown). `location.update` carries the fresh GPS speed as optional `speedKmh` for the relay's own fast-moving rule. An incident progresses through a 15-second check-in and 30-second alarm. “我没事”/“取消”, the crash screen or notification cancels it. From check-in to resolution the crash screen is the app's top window: settings, the gallery, navigation details, confirmations, menus and the keyboard close when the check-in starts, none of them opens until the incident is over, and none comes back afterwards. When the check-in starts, a device command still being carried out that the rule below refuses is abandoned and answered `denied("crash.incident")`, a permission prompt a command still waits on counts as refused (so a call asked for next does not wait behind it), a destination awaiting confirmation is declined (no reply confirms a route during the incident), and music the app is playing is paused and not resumed. Meanwhile device commands follow one rule shared with the iOS app: nothing asks for a permission (one not already held counts as refused); a call or message the rider asks for by voice is carried out, the emergency-number mapping included, and opens the dialer or composer over the alarm (by contact name without contacts access, the dialer or composer opens empty and the answer is `permission.contacts`); a message at an unknown speed is not refused, a known speed of 5 km/h or more still is; torch, volume, pausing music, photos and recordings (video is silent, so neither touches the siren or the check-in voice), describing the gallery and stopping navigation are carried out; music that would start sound (play, next, previous), opening the gallery, showing a destination and starting navigation are refused with `denied("crash.incident")`, for which the relay speaks its own line. A refused command is refused whether or not the phone is locked; one that is carried out meets the lock check as at any other time, except stopping navigation, which is carried out on a locked phone at any time. A command that waited for another to finish is checked again once its turn comes, and a gallery request is answered with what the screen did; one the screen has not taken when the check-in starts is withdrawn, so it does not open once the incident is over. A system permission dialog already open when the check-in starts (asked for by a command before it) stays over the crash screen until the rider answers it or dismisses it with Back: its answer is ignored for the command, which already counts as refused, though a grant still stands in the system; the siren and the spoken check-in carry on behind it; “我没事” still cancels, and so does the notification's cancel; the crash screen's buttons can be reached only once the dialog is gone. With the app in the background or the phone locked, the alarm notification (shown in full on the lock screen, with its cancel action), the siren and the spoken check-in carry the incident. Ending hands-free preserves an active alarm; a device command it cuts short during the incident, and one the relay sends while the incident still keeps the socket, is answered `failed("action.cancelled")`. A process death during the check-in or the alarm (Android ending the app, or the app crashing) loses the incident: its alarm, siren and countdown stop, an alert not yet sent is never sent, and one already sent is never cancelled; an open incident is not kept on the phone, so the next launch says nothing of it. Signing out keeps the local alarm and dialer and drops nothing owed for an alert the relay answered: its cancel is still tried with the credential the alert had, and a refusal of a credential the rider signed out of never asks for a sign-in. An alert and its cancel go to the relay, with the credential, that the alert was first sent with: changing the relay address or signing in elsewhere does not move them, and they go over the socket only when its session is with that relay and credential. A credential the relay refuses (401 or 403 on a crash post, 401 on the socket upgrade, close 1008) is not used again for any crash event until the relay accepts it again: a session started with it, a sign-in on that relay, or a crash post with it that the relay takes. A refusal only pauses an alert that is not taken, refused for good or cancelled, it never stops it: once the relay accepts the credential again, the alert is sent again at once and then on its cadence. A 403 on the socket upgrade is the relay's origin rule or a proxy, not the credential. A refusal never un-sends an alert the relay answered, and an answer that arrives after the rider cancelled, or after the refusal, counts the same: the cancel stays owed and goes out, on its usual cadence until its 10 minutes are over, with a credential that relay accepted after the alert first went out. When it cannot go out (no such credential), or it is given up or answered 400 for an alert the relay took, the rider is told once, aloud and in a notice on the main screen whatever the hands-free or connection state: "Your emergency contact may not know you are safe. Call them." The notice stays until the cancel is taken (it then goes) or the rider dismisses it with its button (tapping its text does nothing), and a cancel whose POST is still on its way is not told about. While another incident is open the notice shows at once and the line waits until that incident is over, and is then said only while its notice is still up. A cancel still owed is kept on the phone (the incident's id, the relay address and when the incident started and was called off; never the credential or the contact), so it survives the app being closed or killed: the next launch shows the notice at once (unless the rider dismissed it) and, within the 10 minutes, tries the cancel again, on its cadence, with the credential the app then has for that relay; it never goes with an empty credential or one the relay has refused (it waits for the next), and its refusal never asks for a sign-in. A cancel held up by a refused credential for an alert the relay never answered is dropped, unless an answer for that alert arrives later. The check-in and alarm keep their instructions and countdown; once help is being called with a refused credential (refused before the incident or during it) the crash screen says the sign-in was refused, the contact was not notified and to call for help directly, says it aloud once (the same sentence as on iOS), and keeps its buttons, and an answer from a post already on its way that arrives after that still wins and is spoken. The sign-in request opens only once the incident is over, only if the refused credential is still the one in use, and not at all once the rider has signed in again, changed the relay address or token, or the relay has taken the same credential again. The cancel rule only hears final transcripts: a partial hypothesis of the check-in line starts with a bare "我没事" or "I'm OK". Emergency contact notification is opt-in, and relay failures are shown explicitly. The alert goes over the voice socket while a session is started on it; when there is none (the relay closed the session with 4003, or the link is down and not back yet) it is posted to the relay's `/crash/alert` with the same credential, and a cancel follows it to `/crash/cancel`. A cancel is posted whenever its alert may have left the phone, on either path (an alert that never left needs no cancel), on the same cadence until a POST is taken (204), and also sent on the socket when a session is started there with its relay and credential; the socket gives no answer to a cancel, so a socket send never settles one, and the relay handles a repeated cancel once; a 200 to a cancel's POST is the relay's answer about the alert and settles nothing about the cancel. It stops for good on 400, waits on a refused credential as above, and is given up after 10 minutes (not while one of its POSTs is still on its way: that one is waited for, since the relay may yet take it); it keeps going after the session ends and never holds up a later incident's alert. While a cancel is on its way the app keeps the voice service it already has running (it never starts one for this) and a wake lock, and lets both go once the cancel is taken or given up. Without that service (hands-free was off, or Android stopped it) the retries go on only while the process lives: the app schedules no background job for them (it does not use WorkManager), so if Android ends the process the cancel waits on the phone, the notice stays, and the next launch tries again within the 10 minutes. A session started with a relay and credential that had refused it sends what the refusal held back at once (the alert if it is still unanswered, and the cancels owed with that pair); a session started on a pair nothing held back sends nothing early, and an unanswered alert or an owed cancel keeps its cadence. The relay's answer to an alert is spoken once, however many copies it answers. An unacknowledged alert is sent again on the reconnect cadence (1, 2, 4, 8, 8, 8 s, then every 30 s), each time over the socket if it is ready and over HTTP if not, until it is acknowledged or cancelled (a moment when nothing can go, its last POST still on its way, is not an attempt); after two socket sends with no ack every later attempt is posted as well, and the first answer on either path is the incident's ack. The HTTP path never starts a voice session. Crash posts are kept to 30 a minute in all, counted within one launch of the app; a cancel the cap holds back is posted as soon as there is room. The check-in line, the call-for-help line, the relay's answer and the "may not know" line are said to the end: the rider's speech (the line's own echo included), the relay's statuses, stopping a reply, a hazard alert, the app taking the audio focus back and device results do not cut them; only a reply or tap that cancels the incident does (never the line that cancel itself brings), and an answered phone call. A crash line that comes while another is being said waits for it, so one line is with the phone's voice at a time. A "may not know" line of an earlier incident that the voice has not begun is not heard over a new incident: it is taken back and said once that incident is over, while its notice is still up; one already begun is left to finish, and the new incident's check-in waits for it. One that comes due while a later incident is open waits for that incident too, and calling that incident off does not drop it: the line belongs to its notice, not to any incident. Ending hands-free gives the phone's voice route back, so the communication mode from then on is another app's call and holds the crash lines like a cellular one. From the check-in to the end of the incident, and while any crash line is being said (the "may not know" line is usually said after the incident), the assistant's reply audio is not played, its transcripts are not spoken, a hazard alert is neither spoken nor played, and no other spoken note (the phone's heat, audio focus, the microphone) is said; if the voice reports no crash line finished for 60 s, that line is given up and the next one is said, so a voice engine that drops its callbacks cannot silence the assistant for good. A phone that only rings cuts nothing: the crash lines and the siren carry on. Once a call is answered, the crash line being said stops, the siren pauses and every crash line that comes due is held, while the countdown and the alert carry on; the microphone is paused from the ring until the call is over, so meanwhile a tap or the notification's cancel is what calls the incident off; when the call is over, each held line is said once if it still stands (its incident still open, the check-in line included; the "may not know" line while its notice is up), and the siren comes back if the alarm is still sounding. Android reports an answered call to the app only as a cellular call (`MODE_IN_CALL`), checked twice a second while it matters, so a line can run on for up to half a second into the call; a call in another app over the internet uses `MODE_IN_COMMUNICATION`, the mode Max's own voice uses too: while hands-free has the phone in that mode the two cannot be told apart, so the lines and siren carry on over it and the rider is still listened to, under the rule above; once hands-free has ended and its route is given back, that mode is another app's call and holds the crash lines and the siren like a cellular one; hands-free started while another app already has the phone in that mode leaves the call's mode alone and treats it as a call from the start. None of the phone's own crash lines (the check-in, the signed-out line, each answer line, the "may not know" line), in either language, heard back through the microphone whole or in part, ever cancels. A reply that is a bare answer on its own (“我没事”, “没事”, “取消”, “I'm OK” and the other English cancel phrases), however punctuated, cancels; otherwise a reply one of those lines contains, or one that shares a run of 5 characters with a Chinese line or 12 with an English one (spaces and punctuation ignored), is its echo. Negations and questions (“不是没事”, “没事吧”, “I'm not OK”) never cancel. The iOS app decides every reply the same way. The manual call target is the emergency number where the phone is, from the mobile network's country (else the SIM's): 120 in China and whenever the country is unknown, 911, 999, 112 and so on elsewhere; settings can select the configured contact instead. Outside China the relay's spoken-emergency 110/120/122 dial the local number. No call is placed automatically.

In a debug build, a long press on the device logo in the top bar (or the logo's accessibility action) switches developer mode, which is kept across launches; a line under the visor says (and TalkBack reads) whether it is now on or off. Developer mode adds a local-only crash drill and the log-only crash switch to the ride safety settings; the drill cannot notify an emergency contact. Release builds have neither. Hardware sensor validation, real RDK discovery, Bluetooth audio, live AMap authorization and actual notification-provider delivery remain device/release acceptance gates; see [the parity audit](../docs/mobile-parity.md).

### Latest riding-screen parity

Navigation requires destination approval before turn-by-turn voice guidance. The full-screen map prioritizes the next turn, route, trip summary and compact music controls; expanded steps reserve visible space in portrait. Music selection is owned by the activity so it remains available above the map. Fresh phone GPS updates reach Max during hands-free without navigation or RDK sharing, and location tracking retries after returning from Settings or granting permission. RDK location forwarding remains a separate optional feature.

## Wi-Fi navigation HUD casting (bench prototype)

Phone-owned navigation can now be sent from either development app to the RDK
display. Open `/cast` on the board-local HUD server, then use **投屏到 HUD**
in the phone’s navigation details. See [setup, limits and acceptance checks](../docs/rdk-hud-casting.md).
