# Max 头盔助手 — iOS App

[简体中文](README.zh-CN.md) · English

Native iOS (Swift + SwiftUI) client for the Max motorcycle helmet voice agent. It speaks the
same `/agent` relay protocol as the web HUD and the Android app, so the Node server, Doubao
integration, weather, and ride intelligence all work unchanged — this app replaces only the
client side.

<p align="center">
  <a href="https://max.bionicloud.net/video/phone-ios-en.mp4"><img src="../public/video/phone-ios-en.jpg" width="250" alt="The iPhone app during a hands-free ride: the voice display, and Chat with a spoken question and its answer." /></a>
  <a href="https://max.bionicloud.net/video/phone-templates-en.mp4"><img src="../public/video/phone-templates-en.jpg" width="250" alt="The iPhone app's Settings with the list of ten design templates." /></a>
  <br /><sub>The guided demo ride with Chat open, and the design templates in Settings. Each picture opens its recording.</sub>
</p>

```text
iPhone (this app)                       Mac / test server
┌─────────────────────────┐            ┌──────────────────────┐
│ SwiftUI HUD             │            │ Express + ws relay   │
│ AVAudioEngine 16kHz in  ├───────────▶│ /agent  (unchanged)  │
│ AVAudioPlayerNode 24kHz │◀───────────┤        │             │
│ Background audio mode   │  binary +  │        ▼             │
│ CoreLocation → weather  │  JSON WS   │ Doubao OpenSpeech    │
└─────────────────────────┘            └──────────────────────┘
```

## Requirements

- Xcode 16 or newer.
- iOS 17+ device or simulator
- An Apple Developer signing team for running on a physical device (Simulator needs none)
- Homebrew Ruby 3.2 through 4.x (Ruby 4.0.6 is verified); Apple's `/usr/bin/ruby` is too old.
- Bundler 4.0.16. The lockfile keeps CocoaPods on the reviewed 1.17.x minor (currently 1.17.0).

## Build & run

Bootstrap CocoaPods and create the ignored local key configuration from the repository root. Use
Homebrew Ruby explicitly because a default macOS shell may otherwise select Apple's unsupported
Ruby and Bundler:

```bash
brew install ruby
export PATH="$(brew --prefix ruby)/bin:$PATH"
gem install bundler -v 4.0.16

cd ios
bundle _4.0.16_ config set --local path vendor/bundle
bundle _4.0.16_ install
bundle _4.0.16_ exec pod install --repo-update
./scripts/verify-bootstrap.sh
test -e Config/Secrets.xcconfig || \
  cp Config/Secrets.xcconfig.example Config/Secrets.xcconfig
```

The verification script executes the selected Ruby, Bundler, installed dependency set, and
CocoaPods binary. It must report Ruby 3.2–4.x, Bundler 4.0.16, and CocoaPods 1.17.x before building.

Set `AMAP_IOS_KEY` only in the ignored `Config/Secrets.xcconfig`; never commit that file. Then
open `MaxHelmet.xcworkspace` in Xcode and press Run. The app uses `SwiftUI`, `AVFoundation`,
`CoreLocation`, `Combine`, and the native AMap iOS 3D Map SDK provided by CocoaPods.

### Signing, versions and the relay host

Per-machine values live in the ignored `Config/Secrets.xcconfig` (copy
`Config/Secrets.xcconfig.example`); shared defaults live in the tracked `Config/Base.xcconfig`.

| Setting                | Where                                            | Purpose                                                                                                               |
| ---------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `MAX_DEVELOPMENT_TEAM` | `Secrets.xcconfig`                               | Your Apple team ID for device builds. Empty by default, so Simulator builds and CI need no Apple account.             |
| `MAX_RELAY_HOST`       | `Secrets.xcconfig`                               | Relay host for device builds (`wss://<host>/agent`). A Release build for a device will not compile without it.        |
| `MARKETING_VERSION`    | `Base.xcconfig`                                  | The version riders see (`1.0.0`). Edit it there, never in the project file.                                           |
| `MAX_BUILD_NUMBER`     | `Base.xcconfig` default `1`, or the command line | Becomes `CFBundleVersion`. CI and release scripts pass `MAX_BUILD_NUMBER=<n>` to `xcodebuild`, like `MAX_GIT_COMMIT`. |

A device build without `MAX_RELAY_HOST` (a Debug build, since Release refuses to compile) shows
**Relay not configured** on the main screen with the fix, instead of failing to connect to the
placeholder host; typing a relay address under Settings › Connection also clears it. The bundle ID is
`io.github.henrycooper86.max`; change it if it collides.

> New Swift files dropped into `MaxHelmet/` are picked up automatically — the target uses a
> synchronized group, so there is no "add to target" step.

Return to the repository root before using the command-line examples below (`cd ..` if you are
continuing from the bootstrap shell). Command-line simulator build:

```bash
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer \
  /Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild \
  -workspace ios/MaxHelmet.xcworkspace \
  -scheme MaxHelmet \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' \
  MAX_GIT_COMMIT=$(git rev-parse --short=12 HEAD) build
```

If `xcodebuild` reports that the active developer directory is Command Line Tools, use the
explicit `DEVELOPER_DIR` command above or switch the machine to full Xcode with `xcode-select`.

### Release builds and App Store distribution

CI builds the app for the simulator twice: Debug for the tests, and Release with `CODE_SIGNING_ALLOWED=NO`, so that
whole-module optimisation and the Release-only code (no self-signed bypass, the hardened `Info.plist`) must compile on
every change. Neither needs an Apple account. The same Release build by hand, from the repository root:

```bash
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer \
  /Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild \
  -workspace ios/MaxHelmet.xcworkspace \
  -scheme MaxHelmet \
  -configuration Release \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' \
  CODE_SIGNING_ALLOWED=NO \
  MAX_GIT_COMMIT=$(git rev-parse --short=12 HEAD) build
```

The app is in `~/Library/Developer/Xcode/DerivedData/MaxHelmet-*/Build/Products/Release-iphonesimulator/MaxHelmet.app`.
It is for the simulator only: unsigned, and without `MAX_RELAY_HOST` it would not compile for a device.

A Release build for a device is what riders get. It must be signed under an Apple Developer Program account, so it is
not part of CI. `.github/workflows/ios-testflight.yml` builds it and uploads it to TestFlight instead; you start it by
hand (**Actions › iOS TestFlight › Run workflow**) and it refuses to run anywhere but `main`. It archives with
`xcodebuild archive`, then `-exportArchive` with `destination: upload`, using automatic signing authenticated by an App
Store Connect API key, so no certificate or provisioning profile is stored anywhere. The build number is
`git rev-list --count HEAD` (`CURRENT_PROJECT_VERSION`, which TestFlight needs to rise with every upload) and the
version is `version` in `package.json` (`MARKETING_VERSION`); local builds keep `1.0.0` (build 1).

Set these once (repository **Settings › Secrets and variables › Actions**). The first step of the workflow fails and
names whatever is missing.

| Name                          | Kind     | Value                                                                         |
| ----------------------------- | -------- | ----------------------------------------------------------------------------- |
| `MAX_RELAY_HOST`              | variable | The relay's host name, `max.bionicloud.net`                                   |
| `APPLE_TEAM_ID`               | secret   | The 10-character Team ID (developer.apple.com › Membership details)           |
| `APP_STORE_CONNECT_KEY_ID`    | secret   | The API key's Key ID                                                          |
| `APP_STORE_CONNECT_ISSUER_ID` | secret   | The Issuer ID shown above the key list                                        |
| `APP_STORE_CONNECT_KEY_P8`    | secret   | The downloaded `AuthKey_XXXX.p8`, base64-encoded: `base64 -i AuthKey_XXXX.p8` |

Create the key in App Store Connect › **Users and Access › Integrations › App Store Connect API**, with the **Admin**
or **App Manager** role (the `.p8` can be downloaded only once). The app record for `io.github.henrycooper86.max`
must exist in App Store Connect (My Apps › New App) before the first upload, and a TestFlight group with a public link
lets testers join. The workflow writes the key to the runner's temporary directory and deletes it at the end.

After that, TestFlight updates testers' phones by itself. The app also tells the rider: it reads
`/updates/ios/manifest.json` from the relay at launch and at most every six hours in the foreground, and when its
`build` is higher than the installed one, **Settings › App updates** shows "Version X (build N) is on TestFlight" with
the notes and an **Open TestFlight** button, and the settings button carries a small dot. It never interrupts a
conversation, and only a `testflight.apple.com` link is opened. Publishing the manifest is
`npm run publish:updates -- --ios` (needs `IOS_TESTFLIGHT_URL`), after the workflow's upload has finished processing.
Testing on TestFlight and submitting to the App Store stay manual steps in App Store Connect.

## Run against the relay

1. Start the relay on the Mac: `npm run dev:server` (or `npm run dev`) from the repo root.
   The server listens on `0.0.0.0:8787`, so it is reachable over the LAN.
2. Launch the app. Tap the **设置** (gear) button at the bottom to open the settings sheet; the
   **连接** section holds the 语音中继地址 field. The
   field is prefilled from an environment-aware default (`MainViewModel.defaultRelayURL`) —
   override it for any of the rows below:

| Where the app runs    | Relay URL                                                            | Default?                        |
| --------------------- | -------------------------------------------------------------------- | ------------------------------- |
| iOS Simulator         | `ws://localhost:8787/agent`                                          | ✅ on the simulator             |
| Physical iPhone       | `wss://<MAX_RELAY_HOST>/agent`, e.g. `wss://relay.example.com/agent` | ✅ when `MAX_RELAY_HOST` is set |
| Physical iPhone (LAN) | `ws://<Mac-LAN-IP>:8787/agent`                                       | override for a local Mac relay  |

On a physical device `localhost` is the phone itself, so the default comes from `MAX_RELAY_HOST`
in `Config/Secrets.xcconfig`. With none set, tapping the visor shows the **Relay not configured**
card instead of connecting anywhere. A Debug device build turns the self-signed trust toggle on by
default for a test relay; point the app at a Mac relay by typing the LAN URL (and toggling
self-signed off for `ws://`).

3. Tap the helmet. The app asks for microphone (required) and location (optional, used for live
   weather). With `VOICE_PROVIDER=mock` you get the scripted demo session; with
   `VOICE_PROVIDER=doubao` you get real speech-to-speech.

For release QA, the settings sheet's **QA 任务归因** section accepts Campaign, Test case, Run,
and Assignment IDs from the web control plane. The app persists them and sends them atomically
with `platform=ios` on the next `session.start`. Command-line/CI builds should always pass
`MAX_GIT_COMMIT`; an unstamped local Xcode build reports `unknown` honestly and cannot receive
credit for an assignment targeting a specific candidate commit.

### RDK 头盔配对与 Helmet Ride

RDK 导航位置转发是设置里的独立、显式流程，不会随登录、启动 App 或开启免提自动开始：

1. 先登录账号，在 **RDK 头盔** 设置中输入头盔显示的六位配对码，然后点 **配对头盔**。
   配对只建立账号与头盔的关系，不会启动定位。
2. 配对成功且头盔在线后，点 **开始 Helmet Ride**。首次使用时允许 **使用 App 期间**
   的位置权限，并在系统设置中保持 **精确位置** 开启。骑行期间 iOS 会显示连续的后台/锁屏
   位置指示器；锁屏后仍可继续把最新位置转发给 RDK 头盔导航。
3. 骑行结束时点 **停止 Helmet Ride**。**取消配对**和**退出登录**也会先停止定位与转发，
   再关闭独立的头盔连接。

头盔连接只使用登录取得的**账号会话令牌**；连接设置里的**手动操作员令牌**只服务于
`/agent` 语音会话，不能代替账号登录来配对头盔。App 不显示地图、不显示原始坐标，也不持久化位置；
配对码同样不会写入持久化存储。iOS **强制退出** App 会停止后台转发，重新启动后**不会自动恢复**
Helmet Ride，必须由骑手再次显式开始。

Debug 构建可通过设置开关连接使用自签名证书的测试中继；生产/Release 构建没有该绕过，必须使用
主机名匹配的受信任证书。这个区别同时适用于 `/agent` 和独立的 `/companion` 连接。

部署顺序固定为：已评审且 `/health`、`/ready` 均匹配目标 SHA 的中继 → 签名后的 iOS 构建 →
RDK。安装后先登录、配对并确认头盔 HUD 为 ready，再开始 Helmet Ride；不要用配对成功代替定位
许可或骑行启动的验收。回滚时先停止 Helmet Ride，再安装上一份已记录的签名构建；重新登录后
不会自动恢复骑行。完整的构建标识、设备/OS、锁屏十分钟、断网/精确位置恢复、ADAS 抢占、第二条
路线和隐私检查记录在 [`../docs/rdk-ios-companion-acceptance.md`](../docs/rdk-ios-companion-acceptance.md)。

### Simulator quick start

Run both terminals from the repository root:

```bash
# Terminal 1 — relay (repository root)
npm run dev:server

# Terminal 2 — build, install, and launch (repository root)
DEVICE="iPhone 17 Pro"
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer \
  /Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild \
  -workspace ios/MaxHelmet.xcworkspace \
  -scheme MaxHelmet \
  -destination "platform=iOS Simulator,name=$DEVICE" build

DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer /usr/bin/xcrun simctl boot "$DEVICE"
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer /usr/bin/xcrun simctl install "$DEVICE" \
  ~/Library/Developer/Xcode/DerivedData/MaxHelmet-*/Build/Products/Debug-iphonesimulator/MaxHelmet.app
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer /usr/bin/xcrun simctl launch "$DEVICE" \
  io.github.henrycooper86.max
```

The simulator can connect to the Mac relay at `ws://localhost:8787/agent`.

To record the guided demo ride without tapping (Debug builds only, relay on `VOICE_PROVIDER=mock`
with no `AMAP_API_KEY`, so the route is the built-in demo one), give the simulator a location and
launch with `--debug-demo-ride`, which opens Chat and turns on the guided tour and starts
hands-free. It also declines each "Confirm destination" card after a moment, as nobody is there to
answer it, so Chat stays in view. `--debug-language zh|en` picks the app language, and the scripted
ride follows it. The homepage shows each recording in the language of the page, so make both:
`public/video/phone-ios-zh.mp4` and `phone-ios-en.mp4` were made this way. `phone-templates-zh.mp4`
and `phone-templates-en.mp4` are the same build launched with `--debug-language` alone, then taken
through Settings to each template under Appearance.

```bash
xcrun simctl location "$DEVICE" set 31.2304,121.4737
xcrun simctl io "$DEVICE" recordVideo --codec h264 demo.mp4 &
xcrun simctl launch "$DEVICE" io.github.henrycooper86.max --debug-language zh --debug-demo-ride
```

### Physical device quick start

Running on a real iPhone needs a signing team. With a **free** Apple ID, add it once in
**Xcode ▸ Settings ▸ Accounts** so Xcode can provision an _Apple Development_ certificate, then put
your team ID in `Config/Secrets.xcconfig` as `MAX_DEVELOPMENT_TEAM = <TEAM_ID>` (Xcode shows it under
**Signing & Capabilities**). The project file no longer pins a team, so every contributor signs with
their own. Run the following commands from the repository root.

```bash
# Find your connected device's UDID
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer xcrun devicectl list devices

UDID=<your-device-udid>
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer

# Build, install, and launch on the device
xcodebuild -workspace ios/MaxHelmet.xcworkspace -scheme MaxHelmet \
  -destination "id=$UDID" -configuration Debug \
  -derivedDataPath /tmp/MaxHelmetBuild -allowProvisioningUpdates build
xcrun devicectl device install app --device "$UDID" \
  /tmp/MaxHelmetBuild/Build/Products/Debug-iphoneos/MaxHelmet.app
xcrun devicectl device process launch --device "$UDID" io.github.henrycooper86.max
```

The device must have **Developer Mode** enabled (Settings ▸ Privacy & Security ▸ Developer Mode).
On the first launch, trust the developer under **Settings ▸ General ▸ VPN & Device Management** if
iOS shows an "Untrusted Developer" prompt. A free personal team's signature **expires after 7 days** —
re-run the build/install to refresh it. The installed app defaults to `wss://<MAX_RELAY_HOST>/agent`.

### Permissions

| Permission / capability               | Why it is needed                                                                                                                               |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `NSMicrophoneUsageDescription`        | Stream rider speech to the relay.                                                                                                              |
| `NSLocationWhenInUseUsageDescription` | With precise When In Use approval, forward Helmet Ride navigation fixes.                                                                       |
| `NSLocalNetworkUsageDescription`      | Connect to a relay running on the same LAN during local development, and find nearby helmets to pair (`NSBonjourServices`, `_maxhelmet._tcp`). |
| `NSContactsUsageDescription`          | Look up a contact by name to place a call or send a message when the rider asks.                                                               |
| `NSAppleMusicUsageDescription`        | Control music playback from the music library.                                                                                                 |
| `NSCameraUsageDescription`            | Take photos and record video on request, and show the assistant the camera view when the rider turns it on.                                    |
| `NSPhotoLibraryAddUsageDescription`   | Save exported captures to the Photos library (add-only access).                                                                                |
| `NSMotionUsageDescription`            | Read the motion sensors to detect a crash.                                                                                                     |
| `UIBackgroundModes = audio, location` | Keep voice active and an explicitly started Helmet Ride alive while locked.                                                                    |
| `NSAllowsArbitraryLoads`              | Debug-plist-only support for `ws://` development relays.                                                                                       |

Location is optional. If denied, the server can use fallback weather coordinates.

Weather location and Helmet Ride are separate. Weather may operate with ordinary foreground
permission or a server fallback; RDK forwarding requires precise When-In-Use authorization plus
an explicit Start Helmet Ride. The system location indicator remains visible while forwarding
under lock. Force-quit terminates forwarding, and neither login nor relaunch resumes it.

### Self-signed test server

A test relay may use a self-signed certificate. In Debug only, the toggle
**信任自签名证书（仅调试）** gates a trust-all path and defaults on for a physical device. The
simulator defaults it off because it talks to local `ws://`. Release builds compile out the bypass,
hide the toggle, use the hardened `Info.plist`, and require a trusted certificate and hostname.

## What's implemented

- Helmet-only session toggle: tap the helmet once to start mic streaming and the relay session, then tap it again to stop. Mute is a separate, 44-point utility available only while the session is active.
- Native AMap route card: the first route shows a one-time Chinese disclosure before any AMap API use. Choosing **暂不启用** preserves maneuver text, ETA, prompts, rerouting, and stop-navigation while showing **地图未启用**; **启用地图** lets the rider reconsider. After acceptance, a configured key and valid geometry show the native AMap iOS 3D Map SDK; a missing key, invalid geometry, map load failure, or simulator shows an honest unavailable state instead. The app does not use the AMap Location SDK and has no MapKit fallback.
- SwiftUI turn-state HUD with the same chat, colors, controls, and ride cards as Android/web.
- Voice gender, speaking style, ride mode, and demo scenario selectors. Settings › Voice offers the twelve speaking
  styles (`VoicePersonality`). Until the listener picks one the app sends none, so the relay uses the owner's
  `voice.style` and the screen shows it as the current choice.
- Look: Settings › Appearance has the app language, the ten design templates (`UI/VisorTemplate.swift`: Visor,
  Daylight, Beacon, Ember, Holo, Paper, Blossom, Forest, Ocean, Mono) and the ten voice displays
  (`UI/VoiceVisualizer.swift`). The relay's `assistant.template` sets the default; when the owner pins it the
  choice is hidden and the screen says so. The app shows Max's hummingbird (`Assets.xcassets/hummingbird`) while
  the relay's `/brand/logo` is the stock one, and the owner's own PNG when there is one.
- Voice connection: Settings › Connection › **Voice connection** chooses `WebSocket` (the default) or `WebRTC`
  (`Agent/WebRTCRelaySocket.swift`). With WebRTC the app asks the relay for it at each start and, where the relay has
  it off or no UDP gets through, goes on over the WebSocket; the settings show which one is in use. The app's own
  audio engine still captures and plays: WebRTC only carries the audio. See
  [docs/webrtc.md](../docs/webrtc.md#in-the-ios-and-android-apps).
- What Max knows about you: when signed in, Settings lists what the relay remembers about the account (name, places,
  people, preferences, other things), with the user's own words and a mark on what Max picked up from a conversation.
  Each item has a delete with a confirmation, and **Forget all** removes everything. It calls `GET /auth/memory`,
  `DELETE /auth/memory/items/:id` and `DELETE /auth/memory` (`Agent/UserMemory.swift`, `UI/UserMemorySection.swift`)
  with the account session; the section is shown only when signed in.
- 16 kHz PCM16 mono microphone streaming through `AVAudioEngine`.
- 24 kHz PCM16 gapless playback through `AVAudioPlayerNode`.
- Acoustic echo cancellation: capture and playback share **one** `AVAudioEngine` with the
  voice-processing I/O unit enabled, so the built-in speaker does not feed the agent's own
  voice back into the mic. See _Platform notes_ below.
- Barge-in: rider speech stops queued provider audio and fallback TTS.
- ADAS hazard alerts: reacts to the server `hazard.alert` event by interrupting playback, speaking
  the warning, and showing a pulsing directional banner; an `ADAS` demo scenario showcases them.
- Voice-triggered camera: "拍照" captures a photo and "开始录像 / 停止录像" records **silent** video —
  silent by design so the capture session never takes the mic and Max keeps listening (stop-by-voice
  works mid-clip). Captures land in an in-app **Max gallery** (grid, full-screen viewer, video player)
  with per-item **export to Photos** (add-only permission, copy + `已导出` badge) and delete. Storage is
  keep-until-deleted with a low-space refusal; recording auto-stops at 10 minutes. Reachable by the
  相册 button or "打开相册".
- Voice-triggered device actions: spoken commands drive the phone through the `device.command` /
  `device.result` protocol — torch on/off, Max's own playback volume, Apple Music / local-library
  playback, SMS composition, and dialing (including 110/120/122, which are dialled as the local
  emergency number when the phone is known to be outside China). Max's spoken confirmation always
  matches the real outcome, and every failure is spoken. Limits are deliberate and honest: dialing
  and SMS require the native iOS confirmation tap (truly hands-free dialing is impossible on iOS);
  music reaches only Apple Music and the local library, never 网易云/QQ音乐; SMS is refused above
  5 km/h. Contact numbers never leave the device, and spoken contact names are redacted from stored
  QA transcripts.
  A command the app cannot carry out is answered at once with `unsupported`: `action.unknown` for
  an action it has never heard of (a newer relay's), `action.invalid` for one whose arguments it
  cannot read. Nothing is guessed: `torch.set` without `on` is refused, not read as "off".
- Music commands reveal an in-app player with track/artist, previous, play/pause, next,
  and an embedded Apple Music library picker. Touch and voice share the system music queue;
  no Music-app URL is opened. Media access denial, an empty queue, and preparation errors
  produce failures instead of a false spoken success. This selects library music, not a
  catalog search by song name. The voice audio session mixes with music so playback can
  coexist with microphone capture and agent speech.
- Voice-triggered live navigation: "导航去X" starts in-app turn-by-turn guidance built on a pure
  `GuidanceEngine` — route matching, off-route detection, and prompt timing, all unit-tested from
  lat/lon literals — and speaks maneuver prompts at ~400 m, ~150 m, and the turn, with one debounced
  reroute per wrong turn and an arrival announcement. "停止导航" ends it. The live card shows the next
  maneuver, distance, and ETA over a route map. Routing is relay-side: `nav.request`/`nav.route`/
  `nav.error` over the agent socket reach the same Amap driving service the web HUD uses (GCJ-02 on
  the wire, WGS-84 inside the app, converted at the protocol boundary), so the keyless mock route
  works end-to-end with no Amap key configured. Guidance runs during the foreground hands-free
  session (the screen stays awake), so it needs no background-location permission. Honest limits:
  car routing only, so it does not respect 摩托车禁行 roads, and there is no MKDirections fallback —
  a relay that's down or unreachable is a spoken failure, not a silent retry elsewhere.
- Reconnect with exponential backoff and user-visible connection status. An `NWPathMonitor`
  reconnects the moment the network returns (or the phone hands over between Wi-Fi and cellular) with
  a fresh retry budget; drops while there is no network at all do not spend that budget.
- Closes the relay sends for good end hands-free instead of reconnecting (docs/protocol.md, Close
  codes): idle (4001), voice minutes used up (4003) and refused credentials (1008). The idle screen
  then says why the session ended. After 1008 the account settings open, as after an HTTP 401 (during
  a crash incident, only once it is over), and a sign-in made while they are open restarts
  hands-free; closing them ends that. The app has no silent token refresh, so dead credentials are
  never retried.
- A dropped link resumes the conversation. The relay's `session.started` carries a `resume` id
  (docs/protocol.md, Resuming); the app keeps it for as long as hands-free lasts and sends it back in
  every later `session.start`, so the conversation carries on with its history and its agent instead
  of greeting again. It is forgotten when hands-free ends (rider stop, 4001, 4003, 1008): the next
  session is a new conversation. Relays older than resumption send no id and get none back.
- `session.ended` ends hands-free at once, as the idle close does, and the status under 设置 → 诊断
  says why the relay ended the conversation (the assistant finished it, the rider stayed silent, or
  the maximum duration was reached). `agent.changed` names the active agent on the status line. When
  the relay speaks a newer protocol than the app, the status line and a short banner say so once per
  hands-free session, and 设置 → 诊断 keeps the line.
- Interruption recovery: a phone call or Siri pauses capture and playback (the relay session stays
  open, with `audio.stop`/`audio.start` around the pause) and the HUD says so. When the interruption
  ends the session resumes even if iOS omits `shouldResume`, because a rider cannot reach the phone to
  restart hands-free; it waits a second first so the call can release the audio, retries after 1, 2, 4
  and 8 s, and tells the rider if the microphone still will not come back. Because iOS does not always
  send the end of an interruption, it then keeps trying every 15 s for as long as the session lasts,
  never while a call is in progress (CallKit's call observer), and a headset connecting triggers an
  attempt too. Route changes (a Bluetooth helmet
  connecting or dropping) are debounced and re-assert the voice route without dropping the relay, and
  a media-services reset rebuilds the audio engine.
- Chat (the pill that used to say Captions): the card holds the log of spoken and typed turns (the last 200
  stay on this phone, per account, and do not sync) and always has a composer: multi-line up to five
  lines, 2000 characters, send disabled while empty, the keyboard never covers it, the list follows the newest
  message unless the rider scrolled up, and the greeting steps aside while the keyboard is up. Messages
  can be selected and copied, bare http(s) links are tappable, replies are plain text. A "Clear chat"
  action (with confirmation) deletes the history stored on this device. The composer by case:
  - No hands-free session and `/health` has `textChat: true`: a **text chat**. Opening Chat connects
    nothing; the first send opens the `/agent` socket (same URL, credential and handling of 401, 1008, 4001
    and 4003 as hands-free) with `session.start` carrying `modality: "text"`, shows the message as
    sending, and sends `text.input` once the relay's `session.started` says `modality: "text"`. No
    microphone, audio session, permission prompt, crash detection or spoken reply is involved:
    hands-free never starts from it, and the Visor and the badge stay "not connected". For the weather it
    sends one position, one shot (up to about 8 s, a coarse fix is fine), only when location permission is
    already granted: in `session.start` if it is there in time, otherwise as one `location.update` (no speed)
    after `session.started`. It never asks for permission, leaves no location stream running, is not logged
    and feeds no ride speed or crash detection. Max answers in the app's language (Chinese when Settings
    or the system language says so, otherwise English, whatever is typed); changing the language closes
    the chat and the next message starts a new conversation in it. Without that
    modality the socket is closed with "Text chat is not available on this relay". The relay's echo of
    the words is the message in the log (nothing shows twice); the answer streams in under a typing
    indicator ("Max is thinking" to VoiceOver). The relay's idle close (4001) returns to "not connected"
    silently and the next send reconnects with the last `resume`. A drop before the echo reconnects once
    and sends again; after the echo nothing is sent twice and the turn shows "tap to retry". A 401 keeps
    the words as not sent and opens the sign-in. The socket lives only while Chat is open and the app is in
    front (30 s grace), then closes; starting hands-free closes it first (one socket at a time).
  - A hands-free session whose backend reports `capabilities.textInput`: the typed turn goes into that session.
  - A hands-free session without it (Doubao): the composer is visible but disabled, "End hands-free to type".
  - No hands-free session and no `textChat` on the relay: disabled, "This relay has no text chat".
  - Typing is locked at 5 km/h or more (when the speed is known) and during a crash check-in.

  Each assistant message has a small speaker that reads that one message with the system voice
  (`AVSpeechSynthesizer`); tap again to stop. It never starts by itself and is not offered during hands-free.
  In a voice session the composer also takes more than text: when the backend also reports
  `capabilities.imageInput`, the field has a picture button: it opens the system photo picker (which
  needs no photo-library permission), reads the photo with ImageIO upright and at 1024 pixels on its
  longer side, and sends it as `image.input`, a JPEG that fits the relay's limit (quality and then
  size are lowered until it does, like the web SDK's `sendImage`). What is typed goes with the
  picture as one turn; with nothing typed the assistant sees it with the next thing said. The
  relay's limits (one picture a second, 50 per connection) are kept on the phone too. When the session also reports
  `capabilities.videoInput`, the field has a camera button for live video: the assistant is sent what
  the camera shows, one `video.frame` a second (768 pixels on the longer side, JPEG quality 0.6 and then
  0.45; a frame that still does not fit is skipped), until it is turned off, the conversation ends, the
  connection drops or the app goes to the background, each with a `video.stop`. Frames use none of the
  50-picture budget. The front camera is used first, with a button for the back one and a small preview
  of what is being shown; frames and preview stay upright when the phone is turned. Like the field, the
  camera is not turned on while the bike is moving (turning it off always works). One camera is used at a time:
  live video is not turned on during a recording, and a photo or a recording asked for by voice ends it, as does
  the system taking the camera away (a phone call, another app beside this one). Without camera permission, or on the simulator (which has no camera), a short
  note says so. A frame starts no reply: the assistant sees the newest with the next thing said. While a relay-side tool runs (`tool.activity`) the Visor
  shows thinking (three dots); nothing is written. The app declares no client tools; an unexpected `tool.call` gets
  one `tool.result` error at once so the model does not wait out the timeout.

- Ride speed comes from the phone's own GPS (`CLLocation.speed` from the session's existing location
  stream). It feeds crash detection, the SMS gate and the typing lock. A fix counts only with speed
  accuracy of 3 m/s or better; a fix without a usable speed makes the speed unknown at once. GPS speed
  counts for 5 s, and for only 2 s in crash detection so a pre-impact speed cannot veto the stillness
  that confirms a crash. Crash detection uses the phone's GPS only; its speed gate also remembers the
  last usable GPS speed for 15 s, so a tunnel does not close the gate just before an impact (stillness
  never reads that value). For SMS, typing and the HUD, the relay's `ride.context.speedKmh` is used
  only in a mock session (a live relay just echoes the phone's own old speed) and is forgotten when the
  socket closes; otherwise the speed is unknown, never 0. Unknown speed
  refuses SMS composition (at 5 km/h or more it is refused too) and keeps crash detection on its
  stricter below-gate rule; typing is locked at 5 km/h or more and allowed when unknown, so it still
  works indoors without GPS. `location.update` carries `speedKmh` when a fresh GPS speed is known.
  Plain hands-free does not enable background location, so when the app leaves the foreground iOS
  stops delivering fixes; the screen normally stays awake while riding.
- Heat and Low Power Mode: at `serious` thermal state video recording stops (the clip is kept) and
  gallery image analysis is refused; at `critical` photos are refused too and the visor animation
  stops. The rider hears this once per hot spell; the voice session and crash detection are never shed.
  At `critical` the torch can't be turned on and music can only be paused (play, next and previous are
  refused), and entering `critical` turns the torch off; turning the torch off and pausing music are
  always allowed. Entering `critical` also stops music Max is playing (not QQ Music) and HUD casting,
  as on Android. Low Power Mode only refuses new recordings. Refusals are sent as `denied` with reason
  `device.hot` or `device.powerSave`.
- Live weather card and fused `态势摘要` ride-pulse card.
- Transcript with in-place updates, deduplication, timestamps, and JSON export via share sheet.
- `AVSpeechSynthesizer` fallback when the provider sends text without audio.
- Debug-only trust-all TLS path for a self-signed test relay.
- Keychain storage for relay/login bearer tokens, with migration from older `UserDefaults` values.
  Every socket the app opens to the relay (`/agent`, `/companion`) and the crash endpoints send the
  credential as `Authorization: Bearer …`, on every reconnect too; it is never put in the URL. A
  `?token=` pasted into the relay URL is taken out of it, and is used as the credential only when the
  app has none of its own.
- The login session belongs to the relay that issued it (same scheme, host and port; a default port
  is the same as writing it out). It is presented only to that relay: the voice and companion
  sockets, the crash endpoints and `/auth/*`. Typing another relay's address shows that relay's
  sign-in; going back restores the session. While another relay's address is typed, 设置 → 账号 shows
  "Signed in on <host>" (an internationalised host name shows in its xn-- form, which cannot pass
  for another host) with its own Sign out, which signs the phone out of that session without
  touching anything of the current relay (hands-free, crash delivery, the transcript). Signing out
  ends the session at the relay that issued it, and signing in on another relay ends the earlier
  session there. Ending it at the relay is best effort: when that relay cannot be reached the phone
  is signed out all the same, settings say the session at <host> ends when it expires (one notice
  per relay, cleared when the retry at that relay gets through), and the app
  tries again after 30 s, 2 min and 10 min while it runs (the token is held in memory for that and
  never written back). A sign-out the rider made never opens a sign-in prompt. The username goes in
  `session.start` only to the relay that issued the session. The token and its relay are kept
  together in one Keychain record. A session an earlier build kept is moved into it once, at the
  first launch: with the relay that build stored beside it, or, when it stored none, the relay the
  app had then; with no relay to bind it to, or one that is not a relay address, it is signed out
  and the token cleared. The earlier build's relay entry is removed only after the record was
  written. A record that does not add up (no token, or a relay that is not a relay address) is
  signed out, cleared and presented to no relay; a record a newer build wrote is left alone and this
  build is signed out. The operator token typed in settings is not bound to a relay. `/health` and
  the logo carry no credential.
- Crash detection: check-in, alarm with its own siren (on a second player node of the shared engine,
  so cutting the agent's speech never cuts the siren), then a `crash.alert` to the relay. Delivery
  follows the same rules as on Android:
  - A socket send is not a delivery. The alert goes on the socket when one is started on its relay
    with its credential; when no `crash.ack` has come after two socket sends, every later attempt is
    also posted to `POST /crash/alert`, and with no session started (the rider stopped hands-free,
    or the relay ended the session) it is only posted. Whichever answer comes first is the
    incident's ack, handled once. An unacknowledged alert is tried again after 1, 2, 4, 8, 8 and 8
    s, then every 30 s (the reconnect steps), until the relay acknowledges it or the rider cancels.
    A cancel (only when the alert went out at least once; one held back by a refusal or the
    per-minute limit and never sent owes none) is always posted to `POST /crash/cancel`,
    and also sent on the socket when that reaches the same relay with the same credential; it stays
    pending, retried on the same steps, until a POST is answered 204 or 400, and gives up after 10
    minutes. It never holds up a later incident's alert. At most one POST of each kind is on its way
    per incident, and at most 30 crash POSTs go in any minute, the last 6 of them kept for alerts. An
    alert and its cancel keep the relay and credential the alert was first sent with; only an owed
    cancel may go with another credential, one that same relay has accepted (below).
  - An HTTP 400 on the alert is not retried: the rider hears that the contact could not be notified
    and should call for help, as for a failed `crash.ack`.
  - A 401 or 403 on any crash POST (alert or cancel, for any incident), a 401 on the socket
    upgrade, or a 1008 close is a refused sign-in for that relay and credential (a 403 on the
    upgrade is the relay's "origin not allowed", not a refusal). Nothing more goes to that relay with
    that credential until the relay accepts it again (a session starts with it, or a crash POST made
    with it is taken). A refusal pauses, it never stops: the open incident's alert that the relay
    has not taken (nor refused with a 400, nor been cancelled) waits, and is sent again at once when
    the relay accepts the credential again, then on its steps. Meanwhile the crash screen says, once,
    that the contact was not notified: call for help now, sign in again later. It is the same sentence whether the credential was refused before or
    after the incident started, and it is said at escalation, when the alert would go.
    For a socket refusal this comes after hands-free has stopped; for a refused crash POST
    hands-free keeps running. If a POST already on its way is answered after that line, the answer
    wins and is spoken and shown.
  - A refusal never un-sends an alert the relay took (acknowledged, by socket or HTTP, before or
    after the cancel): its cancel is owed. It is tried on the same steps with the alert's
    credential, or, once that is refused, with another credential the same relay has accepted (a
    session started there, or a new sign-in there) after the alert's own was first used, until it
    lands or the 10-minute give-up. The rider is told "Your emergency contact may not know you are
    safe. Call them." (紧急联系人可能还不知道你没事，请打电话告诉他们。) when the cancel cannot get
    there: its credential refused with no other accepted on that relay, a 400 on it, the give-up, or
    iOS taking back the app's background time while it is still owed; never while a POST of it is
    still on its way, which the relay may yet take. Told means a notice on the main screen at once
    (shown whatever the hands-free and connection state, and read out by VoiceOver each time it is
    raised, even with the same words) that nothing else overwrites and that stays until the cancel
    lands or the rider dismisses it, and the line said aloud once, not cut off by the cancel that
    caused it, and only while its notice is still up and its cancel has not landed. While another
    incident is open the line waits until none is, so it is neither said over that incident nor
    heard back as an answer to its check-in. A refused cancel for an alert
    nobody took is dropped, not retried; if an ack for that alert comes later, the cancel is owed
    again, and retried on the same steps. A sign-out by the rider drops nothing owed either, and its
    refusal never opens a sign-in prompt. Signing in on another relay ends the earlier session there
    as the rider's own sign-out: a later refusal of it asks for nothing, and a refusal of a
    credential that is not the stored session never signs the rider out of the one they have.
  - What outlives the app: an owed cancel (for an alert the relay took) is written to the app's
    storage with the incident id, the relay address and its times, never the credential or the
    contact, and removed when it lands or when it is given up and the rider told. Dismissing the
    notice closes the reminder, not the cancel: the record stays on disk, flagged dismissed, and
    keeps being retried silently (a 401 on it shows no notice again). A crash POST is never sent
    without a credential, so a restored cancel with none for its relay waits for one until the
    give-up. With hands-free off iOS gives the app only about 30 s in the background;
    if that runs out with a cancel still owed, the rider is told then. On the next launch an owed
    cancel shows its notice again until it lands or is dismissed, and, within 10 minutes of the
    cancel, it is posted again with the credential the app then has for that relay. What does not
    outlive the app: an alert the relay has not yet taken. If iOS suspends the app (hands-free off
    and the app in the background or the phone locked) or the app is killed before the relay
    answers, nothing more is sent and the app can do nothing about it: the contact is not
    notified, and no one is told. The same holds for an incident still in its check-in or alarm:
    if the app is killed or crashes then, the incident is lost (nothing is sent, nothing is said
    on the next launch). Keep hands-free on (or the app in front) while riding. A refusal of the
    credential a cancel restored on launch goes with asks for no sign-in (its notice is already
    showing); it goes with the credential the app has for that relay then, so never with one the
    rider has signed out of.
  - A phone call during an incident: iOS takes the audio from the app as soon as a call rings (an
    audio-session interruption), not only once it is answered, and the app cannot keep sound
    playing over it; so on iOS a ringing call counts as a call. While the call has the audio no crash
    line is said and the siren is silent. A crash line the call cut, or one that came due during it,
    is held and said once the audio is back (when the call ends, or the ringing stops unanswered):
    the check-in line, the ack line and the signed-out line only if the incident is still open
    (the ack and signed-out lines once), the "contact may not know" line once no incident is open.
    The siren comes back with the audio if the incident is still in its alarm or escalated. The
    countdown and the escalation keep running through the call, and a tap still cancels.
  - Bounds: at most 32 incident records are kept; a record is dropped 11 minutes after its incident
    ended once nothing is owed for it, and an ack for it after that does nothing. The credentials a
    relay accepted are remembered in memory only, and only since the oldest incident kept started.
  - The notice is closed only by its labelled close button; a tap on its text does nothing.
  - The sign-in is asked for only after the incident is over, only if that relay and credential are
    still the app's, and not when the relay has accepted the credential again or the rider has
    signed out of it by then; a voice
    session that is still up stays up. Nothing here starts a voice session: after the sign-in,
    hands-free restarts by itself only when the refusal ended a running hands-free session (a 401
    upgrade or a 1008), the app is in front, and the sign-in is made while that prompt is open:
    closing the prompt ends the restart, and a later refused crash POST does not take it back.
  - While an incident is open (from the check-in to its end) the assistant is not heard: its reply
    audio is not played and its transcripts are not spoken (they still show in the transcript).
    Device commands the incident rule allows are still carried out, and what the rider says is
    still listened to. A crash line (the check-in, the "not notified, call now" line, the ack line,
    the "contact may not know" line) is cut only by a cancelling tap or answer, the incident
    ending, or a phone call taking the audio (it is then said again; see above): never by another crash line (they are said one after another, in order), a relay
    status, the rider stopping hands-free or a device result. The "contact may not know" line is not
    cut by the cancel that caused it. While an incident is open, or a crash line is being said
    (the "contact may not know" line after an incident too), nothing else is said or played at
    all: hazard alerts (during an incident neither said nor shown), the assistant's transcripts and
    reply audio, device results, "recording saved" and the rest are dropped, not kept for later. A
    crash line whose finish callback never comes counts as finished after its bound, so nothing
    waits behind a lost callback for ever.
- When a check-in starts: device commands still being carried out that the incident rule below
  refuses are answered `denied` / `crash.incident` at once, and their work, whenever it completes,
  has no effect (a route search still under way shows no card, no prompt and no guidance, then or
  afterwards); what the rule allows carries on. Every command gets exactly one answer: one still
  being carried out when hands-free ends (during an incident or not) is answered `failed` /
  `action.cancelled` then, and its late completion sends nothing. A destination
  waiting for the rider's yes is not confirmed, and nothing said during the
  incident confirms a route; music the app plays is paused and not resumed afterwards; the keyboard
  closes and the chat field takes no focus until the incident is over. The check-in line, the "not
  notified, call now" line and the ack line are not cut by rider speech, partial or final, unless it
  cancels the check-in (nor by anything else but a cancel; see above). From the check-in to the
  incident's end the crash screen is on top: every sheet, alert, dialog and picker the app has open
  (settings, gallery, route details, the share sheet, the photo and music pickers, the message
  composer and the rest) is closed, none opens until the incident is over, and none comes back by
  itself afterwards. The app has no menus (choices are dialogs, which close with the rest), and its links out of the
  app (QQ Music, the AMap terms) are hidden during an incident. The
  alarm's two buttons stay on screen in full at the largest text size on the smallest phone; the
  text above them scrolls. Device commands during an incident follow one rule, the same as on
  Android. A call or a message the rider asks for by voice goes through ("打电话给120", "text my wife"):
  the dialer, with the local emergency number, and the message composer open over the crash screen.
  A message is refused at a known speed of 5 km/h or more, but not for want of a speed reading (a
  rider who is down often has none). The app asks for no permission during an incident: a permission
  not already held counts as refused. A call by contact name without contacts access is answered
  `permission.contacts` (iOS cannot open the dialer without a number); a message by name without it
  opens the composer with the body and no recipient. The torch, the volume, pausing music, a photo
  or a recording (when the camera permission is held; the camera is video-only and leaves the audio
  session, and so the siren and the check-in voice, alone), stopping a recording or guidance and
  describing a capture go ahead. Opening the gallery, music that would play over the check-in and
  the siren (play, next, previous) and starting guidance are refused with `denied` /
  `crash.incident`, for which the relay says why. On a locked phone the incident rule answers first:
  what it refuses is `crash.incident` whether or not the phone is locked, and what it carries out
  still needs the phone unlocked (`device.locked`), except stopping guidance, which runs locked at
  any time. iOS's own permission prompts and its call confirmation are not the app's to close.
  During the check-in only a final transcript can answer, never the recogniser's partial guesses. An
  answer cancels when it is 我没事, 没事 or 取消, or an English cancel phrase (I'm OK, I'm fine, I'm all
  right, cancel, false alarm, no crash), alone or within what was heard, unless it is negated or a
  question (不是没事, 没事吧, 不要取消, I'm not OK, I don't want to cancel). One of these said on its own
  cancels even though the check-in line contains it; otherwise what repeats any line the phone says
  during or about an incident never cancels, whatever the app's language: text found in such a line,
  Chinese or English, or sharing a run of 5 characters with a Chinese line or 12 with an English one. The log-only switch (detect and record, never alarm)
  only keeps new incidents from being spoken, shown and sent; switched on during one, it never keeps
  the rider from ending it, and an incident already in its check-in still runs on to the alarm and
  the alert. It is under 设置 → 紧急求助 (Emergency help), next to the contact and the call button's
  target; a crash drill runs through the mock provider's 事故 scenario, whose `crash.simulate` starts
  the check-in. The app has no hidden developer mode.
- The crash call button shows and dials the emergency number for where the phone is: 120 in mainland
  China, 911, 999, 995, 000, 111, 119 or 112 elsewhere. The place comes from a mainland China time zone,
  else the locale's region; a Chinese locale outside a China time zone, or no region, keeps 120. The
  stored "120" setting still means "emergency services".
- Release-run/test-case/assignment attribution with explicit iOS platform and stamped git commit.

## Architecture

The app mirrors the Android client's two-layer split. The `Agent/` layer is pure protocol +
audio + session logic; the `UI/` layer is the SwiftUI HUD.

| File                            | Role                                                                                                                                                                                                                                                          | Ports from                                                                                |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `Agent/AgentProtocol.swift`     | Enums, event parsing, `session.start` builder, pure helpers (`combineHazardLevels`, `mapTurnState`, `detectLanguage`, `normalizeTranscriptText`, transcript export)                                                                                           | `shared/agent.ts`, `shared/ride.ts`, `shared/language.ts`, `android/.../AgentProtocol.kt` |
| `Agent/MicStreamer.swift`       | Mic capture → 16 kHz PCM16 mono, 320-sample (20 ms) frames; enables echo cancellation on the shared engine and owns its start/stop                                                                                                                            | `public/pcm-worklet.js`, `MicStreamer.kt`                                                 |
| `Agent/PcmPlayer.swift`         | Gapless 24 kHz PCM16 playback + barge-in; attaches its player node to the shared engine                                                                                                                                                                       | playback cursor in `src/hooks/useHelmetAgent.ts`, `PcmPlayer.kt`                          |
| `Agent/AudioRouter.swift`       | `AVAudioSession` voice-chat config + Bluetooth (HFP) routing                                                                                                                                                                                                  | `AudioRouter.kt`                                                                          |
| `Agent/WebRTCRelaySocket.swift` | The relay over WebRTC (the **Voice connection** setting): Google's WebRTC with the app's own audio device, so the engine above stays in charge of the audio. Falls back to the WebSocket. See [docs/webrtc.md](../docs/webrtc.md#in-the-ios-and-android-apps) | `sdk/src/webrtc.ts`                                                                       |
| `Agent/UserMemory.swift`        | The "what Max knows about you" list: decoding the `GET /auth/memory` answer (screen: `UI/UserMemorySection.swift`)                                                                                                                                            | `src/lib/auth.ts` (memory calls), profile menu                                            |
| `Agent/AgentSession.swift`      | Relay WebSocket, reconnect backoff, transcript dedup, barge-in, `AVSpeechSynthesizer` TTS fallback, location, self-signed TLS, published state                                                                                                                | `useHelmetAgent` in `src/hooks/useHelmetAgent.ts`, `AgentSession.kt`                      |
| `UI/AgentScreen.swift`          | Voice-mode screen: animated Visor and mascot centerpiece (the Visor shows the turn state; words only for what must be read), ADAS banner, Chat card (log and composer), minimal controls, and the unified 设置 sheet                                          | `src/components/VisorVisual.tsx`, `src/components/Mascot.tsx`, `AgentScreen.kt`           |
| `UI/MainViewModel.swift`        | Relay/cert preferences, Keychain-backed tokens, hands-free toggle, transcript export share sheet                                                                                                                                                              | `MainViewModel.kt`                                                                        |
| `UI/HudTheme.swift`             | Design tokens                                                                                                                                                                                                                                                 | `src/styles.css`, `theme/Theme.kt`                                                        |
| `UI/VisorTemplate.swift`        | The ten design templates and how the relay's, the owner's and the wearer's choices combine                                                                                                                                                                    | `src/lib/templates.ts`, `ui/theme/VisorTemplates.kt`                                      |
| `MaxHelmetApp.swift`            | App entry; keeps the screen awake, forces dark mode                                                                                                                                                                                                           | `MainActivity.kt`                                                                         |

### Platform notes vs. Android

- **Background audio and explicit Helmet Ride location** replace Android foreground services:
  `UIBackgroundModes = audio, location` keeps voice alive and permits an explicitly started
  Helmet Ride to continue forwarding under the iOS location indicator while locked. There is
  no separate Android-style service notification.
- **Bluetooth routing** is handled by iOS itself — `AVAudioSession` with `.playAndRecord` +
  Bluetooth category options automatically prefers a connected HFP headset, so there is no
  manual SCO start/stop.
- **Echo cancellation** is the iOS analogue of the web's `getUserMedia({ echoCancellation })`.
  iOS only cancels echo _within a single_ `AVAudioEngine`: enabling voice processing on the
  input node (`setVoiceProcessingEnabled(true)`) makes the voice-processing I/O unit subtract
  whatever is rendered through **that same engine's** output from the mic signal. So
  `MicStreamer` (capture) and `PcmPlayer` (playback) share one `AVAudioEngine` owned by
  `AgentSession` (`voiceEngine`): the player node is attached before the mic starts the engine,
  giving the canceller its reference signal. Two separate engines (the earlier design) gave the
  canceller no reference, so on the built-in speaker the mic picked up the agent's own voice and
  it replied to itself — AirPods masked the bug by isolating the audio path. Voice processing
  must be enabled while the engine is stopped; it can only be confirmed audibly on a physical
  device, since the Simulator does not model speaker→mic acoustic feedback.
- **TTS fallback** uses `AVSpeechSynthesizer` (the mock provider returns reply text but no
  audio; Doubao returns synthesized audio).

When the relay protocol or the web-side helpers (`shared/agent.ts`, `shared/ride.ts`,
`shared/language.ts`, the pure functions in `src/hooks/useHelmetAgent.ts`, or the dedup logic mirrored in
`server/providers/doubao.ts`) change, update this app's `Agent/` layer alongside the Android
counterparts.

## Verifying the build

CI/parity checks should run on a Mac runner with full Xcode installed:

```bash
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer \
  /Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild \
  -workspace ios/MaxHelmet.xcworkspace \
  -scheme MaxHelmet \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' \
  MAX_GIT_COMMIT=$(git rev-parse --short=12 HEAD) build
```

The WebRTC transport has its own test run against two local relays, one with WebRTC on and one with it off, on a
simulator: `ios/scripts/test-webrtc-relay.sh` (see [docs/webrtc.md](../docs/webrtc.md#in-the-ios-and-android-apps)).

For a release candidate, also record the full reviewed SHA, Xcode build configuration, app build
number, physical device model, and iOS version in the acceptance template. Debug self-signed trust
is for the controlled test relay only; a production build must connect through a hostname-matched,
publicly trusted TLS certificate.

### Checking music on a physical iPhone

Music changes require a physical-iPhone check with a populated Music library (cloud songs
also require the appropriate account/subscription and network): start hands-free, ask to
play music, verify Max stays foreground and the music card appears, then use both touch
and voice for pause/resume/next/previous. Select songs and cancel the in-app picker; verify
metadata also updates after a headset/lock-screen control. Repeat on speaker and Bluetooth,
checking the mic level and an audible assistant reply while music plays. Check denied media
permission, an empty library/queue, and unavailable cloud songs. Simulator tests cannot
validate Apple Music playback or simultaneous hardware input/output.

## Troubleshooting

| Symptom                               | Check                                                                                                                                                                                                                        |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `xcodebuild` cannot find simulators   | Use full Xcode via `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`.                                                                                                                                               |
| Simulator app stays offline           | Use `ws://localhost:8787/agent` and make sure `npm run dev:server` is running.                                                                                                                                               |
| Physical iPhone cannot connect        | Default is `wss://<MAX_RELAY_HOST>/agent` (e.g. `wss://relay.example.com/agent`, self-signed trust on in Debug); for a Mac relay use `ws://<Mac-LAN-IP>:8787/agent`, grant local-network permission, and check the firewall. |
| Device app won't launch after ~7 days | Free personal-team signature expired — re-run the device build/install to refresh it.                                                                                                                                        |
| Mic permission prompt does not appear | Reset app privacy in Simulator or delete/reinstall the app.                                                                                                                                                                  |
| Self-signed test server fails         | Use a Debug build and enable its self-signed certificate toggle. Release builds require trusted TLS.                                                                                                                         |
| App launches but no live weather      | Grant location permission or configure fallback coordinates on the server.                                                                                                                                                   |
| Bluetooth route is not selected       | iOS chooses HFP routing automatically; a headset that connects mid-session is picked up after the route settles. If it is not, end and restart hands-free.                                                                   |
| Relay not configured                  | The build has no `MAX_RELAY_HOST`: set it in `Config/Secrets.xcconfig` and rebuild, or type a relay address under Settings › Connection.                                                                                     |

## Known limitations

- **A phone call can suspend the app mid-ride.** In the background the app stays alive only because
  `UIBackgroundModes = audio` lets it run while its audio session is active and the engine is running
  (plus `location` while an explicit Helmet Ride is forwarding). A call or Siri interrupts the session
  and the system stops the engine; the app's own pause does not change that. With the call screen in
  front (or the screen off), iOS may then suspend the app: the relay socket stalls and may be dropped,
  and crash detection stops receiving motion data until the app runs again. iOS may or may not wake
  the app to deliver the end of the interruption; when it does not, recovery happens when the app next
  runs (an `.appWasSuspended` interruption is resumed at once, and the app retries every 15 s while it
  is running). Options, none enabled: (1) keep location updates running in the background during
  hands-free (`allowsBackgroundLocationUpdates`), which keeps the app alive but shows the location
  indicator, changes the privacy wording and needs App Review justification; (2) accept the gap and
  document it for riders. Playing silent audio to stay alive is not acceptable and is not done.
- **Ride speed needs the app in the foreground.** Plain hands-free does not use background location,
  so with the app in the background the speed is unknown after the freshness window (see ride speed above).

## Release caveats

- `NSAllowsArbitraryLoads` and the trust-all path are restricted to Debug; Release uses normal ATS
  certificate and hostname validation.
- Set `MAX_DEVELOPMENT_TEAM` and `MAX_RELAY_HOST`, pass `MAX_BUILD_NUMBER`, and check the bundle ID
  and icons before TestFlight. Permission prompts and the app name are localised in
  `MaxHelmet/en.lproj` and `MaxHelmet/zh-Hans.lproj` (`InfoPlist.strings`); keep them in step with
  both Info.plists.
- Keep the protocol parity checklist in sync with web and Android whenever `/agent` changes.

## Wi-Fi navigation HUD casting (bench prototype)

Phone-owned navigation can now be sent from either development app to the RDK
display. Open `/cast` on the board-local HUD server, then use **投屏到 HUD**
in the phone’s navigation details. See [setup, limits and acceptance checks](../docs/rdk-hud-casting.md).
