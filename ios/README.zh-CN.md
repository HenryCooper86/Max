# Max 头盔助手 — iOS App

简体中文 · [English](README.md)

本页是摘要，只概述构建、配置和功能；完整说明请以[英文版 iOS README](README.md)为准。

iOS 客户端使用 Swift 和 SwiftUI，与网页及 Android 使用相同的 `/agent` 中继协议。App 实现原生音频路由、后台音频、定位、拍摄、音乐、导航和 RDK 头盔配对；豆包与高德 Web 服务凭据留在中继端。

<p align="center">
  <a href="https://max.bionicloud.net/video/phone-ios-zh.mp4"><img src="../public/video/phone-ios-zh.jpg" width="250" alt="免提骑行中的 iPhone 应用：语音显示，以及聊天里的一句提问和回答。" /></a>
  <a href="https://max.bionicloud.net/video/phone-templates-zh.mp4"><img src="../public/video/phone-templates-zh.jpg" width="250" alt="iPhone 应用的设置页，列出十套设计模板。" /></a>
  <br /><sub>引导演示骑行（聊天已打开），以及设置里的设计模板。点开图片可看录屏。</sub>
</p>

## 环境要求

- Xcode 16 或更新版本；iOS 17 或更新版本的模拟器或设备。
- 真机需要 Apple Developer 签名团队；模拟器不需要。
- Homebrew Ruby 3.2–4.x、Bundler 4.0.16。仓库锁定 CocoaPods 1.17.x；系统自带 `/usr/bin/ruby` 版本太旧。

## 安装依赖与构建

在仓库根目录执行，明确选用 Homebrew Ruby：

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

脚本会核对 Ruby、Bundler、CocoaPods 和依赖。只在忽略提交的 `Config/Secrets.xcconfig` 中设置 `AMAP_IOS_KEY`，不要提交真实密钥。用 Xcode 打开 `ios/MaxHelmet.xcworkspace` 运行；真机构建需在 `Config/Secrets.xcconfig` 中写入 `MAX_DEVELOPMENT_TEAM = <你的团队 ID>`（项目文件不再固定团队），并设置 `MAX_RELAY_HOST`（Release 真机构建缺少它会直接编译失败）。版本号在 `Config/Base.xcconfig` 的 `MARKETING_VERSION`，构建号通过 `xcodebuild ... MAX_BUILD_NUMBER=<n>` 传入。新增 Swift 源文件由同步文件组自动纳入 target。

从仓库根目录构建模拟器版本：

```bash
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer \
  /Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild \
  -workspace ios/MaxHelmet.xcworkspace \
  -scheme MaxHelmet \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' \
  MAX_GIT_COMMIT=$(git rev-parse --short=12 HEAD) build
```

如果命令行工具当前指向 Command Line Tools，保留上面的 `DEVELOPER_DIR` 设置即可。CI 与发布候选构建应写入 `MAX_GIT_COMMIT`；未标记的本地构建会诚实报告 `unknown`。

## 连接中继

在仓库根目录运行 `npm run dev:server`，然后打开 App，点底部齿轮进入 **设置 → 连接** 修改 **语音中继地址**。

| 运行位置           | 中继 URL                                                             | 默认值                             |
| ------------------ | -------------------------------------------------------------------- | ---------------------------------- |
| iOS 模拟器         | `ws://localhost:8787/agent`                                          | 是                                 |
| iPhone 真机        | `wss://<MAX_RELAY_HOST>/agent`，例如 `wss://relay.example.com/agent` | 设置了 `MAX_RELAY_HOST` 时为默认值 |
| 同一局域网的开发机 | `ws://<开发机局域网 IP>:8787/agent`                                  | 需手动填写                         |

在真机上，`localhost` 指向手机本身，默认中继来自 `Config/Secrets.xcconfig` 中的 `MAX_RELAY_HOST`；未设置时点头盔会显示「未配置语音中继」卡片，而不会去连接任何地址。Debug 构建可使用设置中的自签名测试证书选项；Release 构建没有该绕过，必须使用主机名匹配的可信证书。点头盔开始或结束会话。麦克风必需，天气定位可选；`VOICE_PROVIDER=mock` 为脚本演示，`doubao` 为实时语音。

**QA 任务归因**可输入活动、用例、发布批次和分配 ID；下一次 `session.start` 会连同 `platform=ios` 与构建 SHA 一起发送。

## RDK 头盔配对与 Helmet Ride

RDK 定位转发是独立、显式的流程。登录、打开 App 或启动手机免手会话都不会自动开始：

1. 先登录账号，在 **RDK 头盔** 设置中输入头盔显示的六位配对码并点 **配对头盔**。配对不会启动定位。
2. 确认头盔在线后点 **开始 Helmet Ride**。首次使用时授权 **使用 App 期间**，并保持 **精确位置** 开启。骑行时 iOS 会显示位置指示器；锁屏后仍可向头盔转发新位置。
3. 结束时点 **停止 Helmet Ride**。**取消配对**和**退出登录**也会先停止转发。

头盔连接只接受登录取得的**账号会话令牌**；连接设置中的**手动操作员令牌**仅用于 `/agent`，不能替代账号登录。App 不显示地图、不显示原始坐标、不持久化位置或配对码。**强制退出** App 会结束后台转发，重新启动后**不会自动恢复** Helmet Ride。Debug 可连接自签名测试中继；生产/Release 必须使用受信任证书。部署与回滚、锁屏十分钟、断网恢复、ADAS 抢占和隐私验收详见 [RDK 伴侣验收说明](../docs/rdk-ios-companion-acceptance.md)。

## 快速运行

模拟器：先在一个终端从仓库根目录执行 `npm run dev:server`，再构建、启动、安装 App：

```bash
DEVICE="iPhone 17 Pro"
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer \
  /Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild \
  -workspace ios/MaxHelmet.xcworkspace -scheme MaxHelmet \
  -destination "platform=iOS Simulator,name=$DEVICE" build
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer /usr/bin/xcrun simctl boot "$DEVICE"
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer /usr/bin/xcrun simctl install "$DEVICE" \
  ~/Library/Developer/Xcode/DerivedData/MaxHelmet-*/Build/Products/Debug-iphonesimulator/MaxHelmet.app
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer /usr/bin/xcrun simctl launch "$DEVICE" \
  io.github.henrycooper86.max
```

真机需签名团队，开启 **设置 → 隐私与安全性 → 开发者模式**。在 Xcode 的账号和 target 签名设置中选择自己的团队；如提示不受信任的开发者，在设备的 VPN 与设备管理中信任。免费个人团队签名约七天后过期，需要重新安装。

```bash
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
xcrun devicectl list devices
UDID="replace-with-device-udid"
xcodebuild -workspace ios/MaxHelmet.xcworkspace -scheme MaxHelmet \
  -destination "id=$UDID" -configuration Debug \
  -derivedDataPath /tmp/MaxHelmetBuild -allowProvisioningUpdates build
xcrun devicectl device install app --device "$UDID" \
  /tmp/MaxHelmetBuild/Build/Products/Debug-iphoneos/MaxHelmet.app
xcrun devicectl device process launch --device "$UDID" io.github.henrycooper86.max
```

## 权限与隐私

| 权限或能力                                 | 用途                                       |
| ------------------------------------------ | ------------------------------------------ |
| 麦克风                                     | 向中继发送骑手语音                         |
| 使用期间定位与精确位置                     | 天气、导航和显式启动的 Helmet Ride         |
| 本地网络                                   | 连接局域网中继、发现附近头盔               |
| 后台模式 `audio`、`location`               | 维持音频，以及锁屏时显式启动的 Helmet Ride |
| 相机、照片添加、通讯录、音乐库、运动传感器 | 按需拍摄/导出、联系、音乐与事故检测        |

普通天气可使用前台定位或服务端备用坐标；Helmet Ride 需要精确定位与明确的启动操作。Debug 的 `Info-Debug.plist` 允许开发用 `ws://` 与自签名测试服务器；Release 的 `Info.plist` 不提供信任绕过。

## 已实现能力

- 点头盔开关免手会话；会话中可单独静音。界面提供状态、可选聊天（原“字幕”）、ADAS 横幅、天气、风险摘要、场景和设置。
- 聊天（原“字幕”按钮）：卡片显示语音和打字的对话记录（每个账号在本机保留最近 200 条，不跨设备同步），并始终带有输入框：最多约 5 行、2000 字，为空时发送键不可用，键盘不会遮住输入框，列表跟随最新消息（骑手向上翻看时不跟随）。消息可选择、复制，裸 http(s) 链接可点，回复为纯文本。“清空聊天”（需确认）删除本机保存的记录。输入框随情况而定：
  - 没有免提会话且 `/health` 带 `textChat: true`：**文字聊天**。打开聊天不会连接；第一次发送才打开 `/agent` 套接字（地址、凭据以及对 401、1008、4001、4003 的处理与免提相同），`session.start` 带 `modality: "text"`，消息先显示为“发送中”，待中继的 `session.started` 确认 `modality: "text"` 后发送 `text.input`。不涉及麦克风、音频会话、权限弹窗、摔车检测，也不朗读回复；不会由此启动免提，头盔和状态标签保持“未连接”。为了天气，它只在定位权限已授予时发送一次位置（单次，最多约 8 秒，粗略位置即可）：来得及就放进 `session.start`，否则在 `session.started` 之后发一条 `location.update`（不带速度）；从不弹出权限请求，不留下定位流，不记录位置，也不用于骑行速度或摔车检测。Max 用 App 的语言回答（设置或系统语言为中文时用中文，否则用英文，与输入的语言无关）；更改语言会关闭聊天，下一条消息在新语言下开始新的对话。中继没有确认该模式时关闭套接字并提示“此中继暂不能文字聊天”。中继回传的原话即对话中的那条消息（不会重复）；回答流式显示，并有输入中指示（读屏为“Max 正在思考”）。中继空闲关闭（4001）静默回到“未连接”，下次发送用上次的 `resume` 重连。回显前断线只重连一次并重发；回显之后不会再发第二遍，该轮显示“点按重试”。401 时保留未发出的文字并打开登录。只在聊天打开且 App 在前台时保持连接（约 30 秒宽限），之后关闭；开启免提会先关闭文字聊天（同一时间只有一个套接字）。
  - 免提会话且后端报告 `capabilities.textInput`：打字进入该会话。
  - 免提会话但后端不支持（豆包）：输入框可见但不可用，“结束免提后可打字”。
  - 没有免提且中继没有 `textChat`：不可用，“此中继不支持文字聊天”。
  - 已知车速 ≥ 5 km/h 或摔车询问期间不能打字。

  每条 Max 的消息有小喇叭，用系统语音（`AVSpeechSynthesizer`）朗读这一条，再点停止；绝不自动朗读，免提期间不提供。

- 设置 › 语音 提供十二种说话风格（`VoicePersonality`）。听者没选之前，App 不发送风格，中继使用主人的 `voice.style`，界面也把它显示为当前选择。
- 外观：设置 › 外观 提供 App 语言、十种设计模板（`UI/VisorTemplate.swift`：Visor、Daylight、Beacon、Ember、Holo、Paper、Blossom、Forest、Ocean、Mono）和十种语音显示（`UI/VoiceVisualizer.swift`）。中继的 `assistant.template` 设定默认值；主人固定模板后，选择项隐藏并有说明。中继的 `/brand/logo` 是默认标志时，App 显示 Max 的蜂鸟；主人有自己的 PNG 时显示它。
- 语音传输方式：设置 › 连接 › **语音传输方式** 可选 `WebSocket`（默认）或 `WebRTC`（`Agent/WebRTCRelaySocket.swift`）。选 WebRTC 时，App 每次开始都向中继请求；中继关闭了它或没有 UDP 通路时，改用 WebSocket，设置里显示当前在用哪一种。采集和播放仍由 App 自己的音频引擎负责，WebRTC 只承载音频。见 [docs/webrtc.md](../docs/webrtc.md#in-the-ios-and-android-apps)。WebRTC 测试用 `ios/scripts/test-webrtc-relay.sh` 在模拟器上对两个本地中继运行（一个开启 WebRTC，一个关闭）。
- Max 了解你的什么：登录后，设置里列出中继为该账号记住的内容（姓名、地点、人物、偏好、其他），附上用户的原话，以及“从对话中学到”的标记。每一条都可删除（需确认），**全部忘记**会清空。它用账号会话调用 `GET /auth/memory`、`DELETE /auth/memory/items/:id` 和 `DELETE /auth/memory`（`Agent/UserMemory.swift`、`UI/UserMemorySection.swift`），只在登录后显示。
- 上行 `AVAudioEngine` 发送 16 kHz PCM16、20 ms 帧；下行 `AVAudioPlayerNode` 播放 24 kHz PCM16。采集和播放共享一套语音处理引擎以提供回声消除；骑手说话时可打断播放。真实扬声器与蓝牙表现需真机确认。
- WebSocket 断线重连、实时字幕去重、JSON 日志导出、`AVSpeechSynthesizer` 文字兜底；Keychain 保存令牌并迁移旧偏好设置。连接中继的每个套接字（`/agent`、`/companion`）和事故接口都用 `Authorization: Bearer …` 请求头携带凭据，重连时同样如此，凭据不会出现在 URL 中。中继地址里粘贴的 `?token=` 会被去掉，仅在 App 自身没有凭据时用作凭据。
- 登录会话属于签发它的中继（协议、主机和端口相同；默认端口与显式写出视为相同），只出示给该中继：语音与伴侣套接字、事故接口和 `/auth/*`。输入另一个中继的地址会显示该中继的登录；改回原地址即恢复会话。填写其他中继地址时，设置 → 账号 显示“已在 <主机> 登录”（国际化域名以 xn-- 形式显示，无法冒充其他主机）及其单独的退出登录：让本机退出该会话，不影响当前中继的任何内容（免提、事故发送、对话记录）。退出登录在签发会话的中继上结束会话；在另一个中继登录会在原中继结束之前的会话。在中继上结束会话是尽力而为：连不上该中继时，本机照样退出登录，设置中说明 <主机> 上的会话将在过期时结束（每个中继一条提示，在该中继上的重试成功后清除），App 运行期间会在 30 秒、2 分钟和 10 分钟后再尝试（为此令牌只保存在内存中，不会写回）。骑手主动退出登录，绝不会因此弹出登录提示。用户名只随 `session.start` 发给签发会话的中继。令牌与其中继一起保存在同一条钥匙串记录中。旧版本保存的会话在首次启动时迁入该记录，只决定一次：使用旧版本一并保存的中继，没有保存时使用当时 App 使用的中继；没有可绑定的中继，或该中继不是有效的中继地址，则退出登录并清除令牌。旧版本的中继条目只在记录写入成功后才删除。内容不一致的记录（没有令牌，或中继不是有效的中继地址）会退出登录、被清除，且不出示给任何中继；更新版本写入的记录保持不动，本版本按未登录处理。设置中手动填写的运营令牌不绑定中继。`/health` 和标志图片不携带凭据。
- 事故检测：询问、报警（警笛使用共享引擎上的独立播放节点，打断 Max 说话不会打断警笛），然后向中继发送 `crash.alert`。发送规则与 Android 相同：
  - 套接字发出不等于送达。警报在已用该凭据连到其中继的会话上经套接字发送；经套接字发送两次后仍没有收到 `crash.ack`，之后每次重试同时 `POST /crash/alert`；没有已开始的会话时（骑手关闭了免提，或中继结束了会话）只走 POST。先到的答复即为该事故的确认，只处理一次。未确认的警报在 1、2、4、8、8、8 秒后重试，之后每 30 秒一次（与重连间隔相同），直到中继确认或骑手取消。取消（仅当警报至少发出过一次；因登录被拒或每分钟上限而一直未发出的警报不需要取消）总是 `POST /crash/cancel`，套接字连到同一中继、使用同一凭据时也经套接字发送；在 POST 得到 204 或 400 之前一直保留并按同样的间隔重试，10 分钟后放弃，且不会耽误之后新事故的警报。每个事故每种请求同时最多只有一个 POST 在途，任意一分钟内事故 POST 最多 30 个，其中最后 6 个留给警报。警报及其取消始终使用警报首次发送时的中继和凭据；只有仍须送达的取消可以改用同一中继已接受的另一个凭据（见下文）。
  - 警报遇到 HTTP 400 不再重试：与 `crash.ack` 为 `failed` 时一样，告诉骑手未能通知紧急联系人、请手动呼救。
  - 任何事故请求（警报或取消，任一事故）遇到 401 或 403、套接字握手遇到 401，或收到 1008 关闭，视为该中继和凭据的登录被拒（握手遇到 403 表示中继不允许该来源，不算被拒）。不再用该凭据向该中继发送任何内容，直到该中继重新接受它（用它开始会话，或用它发出的事故请求被接受）；被拒只是暂停，不是停止：进行中事故的警报，中继尚未接收（也未以 400 拒绝、也未被取消）的，就此等待，中继重新接受该凭据时立即重新发送，之后按间隔重试。在此期间事故界面显示并朗读一次：未能通知紧急联系人，请立即手动呼救，事后再重新登录。无论凭据在事故开始之前还是之后被拒，都是同一句话，都在升级报警（警报本应发出）时朗读。套接字被拒时这发生在免提停止之后；事故 POST 被拒时免提继续运行。若这句话之后，此前已发出的 POST 收到答复，以该答复为准，朗读并显示。
  - 被拒绝不会撤销中继已接收的警报（取消之前或之后收到确认，经套接字或 HTTP）：其取消仍须送达。取消按同样的间隔用警报的凭据重试；该凭据被拒后，改用同一中继在警报的凭据首次使用之后接受的另一个凭据（在该中继上开始会话，或在该中继重新登录），直到送达或 10 分钟放弃为止。取消无法送达时（其凭据被拒且该中继没有其他已接受的凭据、取消得到 400、已放弃，或 iOS 收回 App 的后台时间时取消仍未送达），告诉骑手“紧急联系人可能还不知道你没事，请打电话告诉他们。”（Your emergency contact may not know you are safe. Call them.）；取消的 POST 仍在途时不告诉，因为中继仍可能接收它。告诉的方式是：立即在主界面显示一条提示（无论免提和连接状态如何都显示，每次显示时 VoiceOver 都会朗读，即使文字相同），不会被其他内容覆盖，直到取消送达或骑手关闭它；并朗读一次，不会被引起它的那次取消打断，且只在其提示仍显示、该取消尚未送达时朗读。另一个事故正在进行时，这句话等到没有事故进行时再说，既不会盖过那次事故，也不会被听回当作对其询问的回答。中继从未接收的警报，其被拒的取消直接丢弃，不再重试；若之后该警报收到确认，取消重新变为仍须送达，并按同样的间隔重试。骑手主动退出登录同样不会丢弃仍须送达的内容，其被拒也绝不会弹出登录提示。在另一个中继登录会结束原中继上之前的会话，视同骑手主动退出：之后该会话被拒不会弹出任何提示；被拒的凭据不是已保存的会话时，绝不会让骑手退出当前的登录。
  - App 关闭后仍保留的内容：仍须送达的取消（中继已接收其警报）会写入 App 的存储，只含事故编号、中继地址和时间，绝不包含凭据或紧急联系人；取消送达或放弃并已告诉骑手时删除。关闭提示只是关闭提醒、不是取消：记录仍留在磁盘上、标记为已关闭，并继续静默重试（此后对它再收到 401 也不再提示）。事故 POST 绝不会在没有任何凭据时发送，因此恢复出来的、没有该中继凭据的取消会一直等到有凭据，直到放弃。免提关闭时，iOS 只给 App 约 30 秒后台时间；时间用完时取消仍未送达，即在那时告诉骑手。下次启动时，仍须送达的取消会再次显示提示，直到送达或骑手关闭它；距取消 10 分钟以内的，还会用 App 当时在该中继的凭据再次 POST。App 关闭后不保留的内容：中继尚未接收的警报。如果 iOS 挂起 App（免提关闭且 App 在后台或手机锁屏），或 App 在中继答复之前被结束，就不会再发送任何内容，App 对此无能为力：紧急联系人不会收到通知，也不会有人被告知。仍在询问或报警阶段的事故同样如此：此时 App 被结束或崩溃，这次事故就丢失了（不会发送任何内容，下次启动时也不会提及）。骑行时请保持免提开启（或 App 在前台）。启动时恢复的取消所用的凭据被拒，不会弹出登录提示（提示已在显示）；它使用 App 当时在该中继的凭据，因此绝不会使用骑手已退出的凭据。
  - 事故期间来电：来电一响铃（不必等到接听），iOS 就会收走 App 的音频（音频会话中断），App 无法在来电之上继续发声；因此在 iOS 上，响铃即视为通话。通话占用音频期间不朗读任何事故语句，警笛也没有声音。被来电打断的事故语句，或通话期间到了该说的事故语句，会保留下来，在音频恢复后（通话结束，或响铃后未接）再说：询问语句、确认语句和“登录已失效”语句只在事故仍在进行时说（确认语句和“登录已失效”语句只说一次），“紧急联系人可能还不知道”语句在没有事故进行时说。事故仍在报警或升级阶段时，警笛随音频恢复。倒计时和升级在通话期间照常进行，点按仍可取消。
  - 上限：最多保留 32 条事故记录；事故结束 11 分钟后、且没有仍须送达的内容时，删除该记录，此后收到它的确认不起作用。中继已接受的凭据只保存在内存中，且只记录最早保留的事故开始以来的。
  - 这条提示只能用其带标签的关闭按钮关闭；点按提示文字没有任何作用。
  - 事故结束后，且该中继和凭据仍是 App 当前使用的，而中继此前也未重新接受该凭据、骑手也未主动退出该登录，才请骑手重新登录；仍在进行的语音会话保持不断。这一过程不会开启语音会话：登录后，只有当被拒结束了正在运行的免提会话（握手 401 或 1008）、App 在前台，且在该登录提示仍打开时完成登录，免提才会自动重新开始：关闭提示即取消这次重新开始，之后事故 POST 被拒也不会撤回它。
  - 事故进行期间（从询问开始到事故结束）听不到 Max：其回复音频不播放，其字幕不朗读（仍显示在对话记录中）。事故规则允许的设备指令照常执行，骑手说的话仍会被听取。事故语句（询问、“未能通知，请立即呼救”、确认语句、“紧急联系人可能还不知道”语句）只会被取消的点按或回答、事故结束或来电收走音频打断（此时之后会再说一遍，见上文）：另一条事故语句（按顺序逐条朗读）、中继的状态、骑手关闭免提或设备指令的结果都不会打断它。“紧急联系人可能还不知道”语句不会被引起它的那次取消打断。事故进行期间，或正在朗读事故语句时（包括事故结束后朗读的“紧急联系人可能还不知道”语句），App 不说也不播放其他任何内容：危险提醒（事故期间不朗读也不显示）、Max 的字幕朗读和回复音频、设备指令结果、“录像已保存”等一律丢弃，事后也不补说。事故语句的完成回调始终未到时，超过时限即视为已完成，不会因丢失回调而让后面的语句永远等下去。
- 询问开始时：仍在执行、而下述事故规则拒绝的设备指令立即以 `denied` / `crash.incident` 答复，其工作无论何时完成都不产生任何效果（仍在进行的路线搜索不会显示卡片、提示或导航，当时和之后都不会）；规则允许的指令继续执行。每条指令只答复一次：免提结束时（无论是否在事故中）仍在执行的指令，此时以 `failed` / `action.cancelled` 答复，其之后的完成不再发送任何内容。等待骑手确认的目的地按未确认处理，事故期间说什么都不会确认路线；App 正在播放的音乐暂停，事后也不会自动恢复；键盘收起，事故结束前输入框不会获得焦点。询问语句、“未能通知，请立即呼救”语句和确认语句不会被骑手的语音（中间结果或最终结果）打断，除非该语音取消了询问（除取消外也不会被其他任何事情打断，见上文）。从询问开始到事故结束，事故界面始终在最上层：App 打开的所有面板、提示、对话框和选择器（设置、相册、路线详情、分享面板、照片和音乐选择、短信编辑等）都会关闭，事故结束前不会打开，结束后也不会自动恢复。App 没有菜单（选项都用对话框，随其他界面一起关闭），通往 App 之外的链接（QQ 音乐、高德条款）在事故期间隐藏。在最小屏幕的手机上、最大字号下，报警界面的两个按钮仍完整显示，其上方的文字可滚动。事故期间的设备指令遵循同一规则，与 Android 相同。骑手用语音要求的电话和短信照常进行（“打电话给120”“给老婆发短信”）：拨号界面（拨打当地急救号码）和短信编辑界面会显示在事故界面之上。已知车速达到 5 km/h 及以上时仍拒绝发短信，但没有车速读数不算拒绝理由（摔倒的骑手往往没有车速读数）。事故期间 App 不请求任何权限：尚未获得的权限视为被拒。没有通讯录权限时，按联系人姓名打电话会回答 `permission.contacts`（iOS 没有号码无法打开拨号界面）；按姓名发短信则打开只有正文、没有收件人的短信编辑界面。手电筒、音量、暂停音乐、拍照或录像（已有相机权限时；相机只录视频，不改动音频会话，因此不影响警报声和询问语音）、停止录像或导航、描述已拍内容照常执行。打开相册、会盖过询问和警报声的音乐指令（播放、下一首、上一首）以及开始导航，一律以 `denied` / `crash.incident` 拒绝，由中继告诉骑手原因。手机锁定时先按事故规则答复：规则拒绝的指令无论是否锁定都答复 `crash.incident`；规则允许的指令仍须解锁（`device.locked`），只有停止导航随时可在锁定时执行。iOS 自身的权限请求和拨号确认不在 App 控制范围内。询问期间只有最终识别结果才算回答，识别过程中的中间结果不算。回答为“我没事”“没事”或“取消”，或英文取消用语（I'm OK、I'm fine、I'm all right、cancel、false alarm、no crash），单独说出或包含在听到的内容中，即取消；否定或疑问除外（不是没事、没事吧、不要取消、I'm not OK、I don't want to cancel）。这些回答单独说出时，即使询问语句中也包含它，仍会取消；除此之外，复述手机在事故期间或就事故所说任何语句的内容都不会取消，无论 App 使用哪种语言：包含在这类中文或英文语句中的文字，或与某句中文语句有连续 5 个字、与某句英文语句有连续 12 个字符相同的内容。“仅记录模式”（只记录检测，不报警）只阻止新事故的朗读、显示和发送；事故进行中打开它，不会妨碍骑手结束这次事故，已在询问中的事故仍会继续进入报警并发出警报。它在 设置 → 紧急求助 中，与紧急联系人和呼叫对象放在一起；事故演练通过模拟服务的“事故”场景进行，其 `crash.simulate` 会启动询问。App 没有隐藏的开发者模式。
- 事故呼叫按钮显示并拨打手机所在地的急救号码：中国大陆为 120，其他地区为 911、999、995、000、111、119 或 112。所在地取自中国大陆时区，否则取系统区域；不在中国时区却是中国区域，或没有区域时，仍为 120。已保存的“120”设置仍表示“急救服务”。
- 高德原生路线卡仅在用户同意后初始化 SDK。拒绝地图、缺少密钥、几何无效或加载失败时，文字、ETA、语音提示与偏航重算继续工作。地图不使用 MapKit 兜底。
- “导航去 X”经中继请求驾车路线，约 400 米、150 米和转弯处提示，偏航后限频重算，到达后宣布结束；“停止导航”终止。当前不识别摩托车禁行道路。
- 语音拍照和**无声录像**，不会占用 Max 的麦克风。Max 相册可浏览、删除、导出到系统照片；低空间时拒绝拍摄，录像十分钟后自动结束。相册描述仅发送所选照片或视频关键帧。
- 语音控制手电筒、Max 自身音量、Apple Music/本地音乐、短信撰写与拨号（中继要求拨打的 110/120/122 在确知手机位于中国以外时改拨当地急救号码）。短信和拨号仍需 iOS 系统确认；车速达到 5 km/h 及以上时拒绝短信，事故之外车速未知时也拒绝。无法控制网易云/QQ 音乐等第三方队列。
- 模拟 ADAS 警告可打断语音并显示方向；真实危险检测仍需硬件与道路验证。

## 代码结构与同步检查

| 路径                                          | 职责                                            |
| --------------------------------------------- | ----------------------------------------------- |
| `Agent/AgentProtocol.swift`、`TextChat.swift` | 事件、字幕、骑行状态、文字聊天纯逻辑            |
| `Agent/MicStreamer.swift`、`PcmPlayer.swift`  | 音频采集、播放、回声消除与打断                  |
| `Agent/AgentSession.swift`                    | WebSocket 会话、文字聊天、重连、字幕、TTS、定位 |
| `UI/AgentScreen.swift`、`MainViewModel.swift` | 主界面、设置和状态                              |
| `MaxHelmetApp.swift`                          | App 入口                                        |

网页/服务端的事件、骑行模式、语言和字幕规则变更时，应同步检查 `Agent/`、Android 对应模块与协议测试。Apple Music、蓝牙、扬声器回声、锁屏导航、后台定位、实际地图图块均需要物理 iPhone 验收。

## 构建验证、故障排查与发布

```bash
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer \
  /Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild \
  -workspace ios/MaxHelmet.xcworkspace -scheme MaxHelmet \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' test
```

| 现象             | 检查项                                                     |
| ---------------- | ---------------------------------------------------------- |
| 找不到模拟器     | 明确设置完整 Xcode 的 `DEVELOPER_DIR`                      |
| 模拟器离线       | 使用 `ws://localhost:8787/agent`，确认中继已启动           |
| 真机离线         | 核对中继 URL、局域网权限与防火墙；自签名选项仅适用于 Debug |
| 约七天后无法打开 | 免费个人团队签名可能已过期，重新构建安装                   |
| 无声音或回声     | 检查麦克风/蓝牙路由，并用真机测试扬声器与耳机              |

发布候选应记录已评审 SHA、Xcode 配置、构建号、设备和 iOS 版本。生产中继需要主机名匹配、公开受信任的 TLS 证书。手机导航可通过开发版的 **投屏到 HUD** 发往 RDK 的 `/cast` 页面；设置和验收见 [HUD 投屏说明](../docs/rdk-hud-casting.md)。

### 发布构建与 App Store 分发

CI 会把 App 构建两次：Debug 用于测试，Release 带 `CODE_SIGNING_ALLOWED=NO` 构建，让全模块优化和 Release 专属代码
（无自签名绕过、使用加固的 `Info.plist`）每次变更都必须能编译。两者都不需要 Apple 账号。在仓库根目录手动构建同样的
Release 模拟器版本：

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

App 位于 `~/Library/Developer/Xcode/DerivedData/MaxHelmet-*/Build/Products/Release-iphonesimulator/MaxHelmet.app`，
仅供模拟器使用：未签名，且没有 `MAX_RELAY_HOST` 就无法为真机编译。

真机的 Release 构建才是骑手使用的版本，必须由 Apple Developer Program 账号签名，所以不放在 CI 里。
`.github/workflows/ios-testflight.yml` 负责构建并上传到 TestFlight：手动启动（**Actions › iOS TestFlight › Run
workflow**），且只能在 `main` 上运行。它先 `xcodebuild archive`，再用 `-exportArchive`（`destination: upload`）上传，
使用自动签名并通过 App Store Connect API 密钥认证，因此无需保存任何证书或描述文件。构建号是
`git rev-list --count HEAD`（`CURRENT_PROJECT_VERSION`，TestFlight 要求每次上传递增），版本号取自 `package.json` 的
`version`（`MARKETING_VERSION`）；本地构建仍是 `1.0.0`（build 1）。

一次性设置以下内容（仓库 **Settings › Secrets and variables › Actions**）。工作流的第一步会失败并指出缺少哪一项。

| 名称                          | 类型     | 值                                                              |
| ----------------------------- | -------- | --------------------------------------------------------------- |
| `MAX_RELAY_HOST`              | variable | 中继的主机名，`max.bionicloud.net`                              |
| `APPLE_TEAM_ID`               | secret   | 10 位团队 ID（developer.apple.com › Membership details）        |
| `APP_STORE_CONNECT_KEY_ID`    | secret   | API 密钥的 Key ID                                               |
| `APP_STORE_CONNECT_ISSUER_ID` | secret   | 密钥列表上方显示的 Issuer ID                                    |
| `APP_STORE_CONNECT_KEY_P8`    | secret   | 下载的 `AuthKey_XXXX.p8` 的 base64：`base64 -i AuthKey_XXXX.p8` |

在 App Store Connect › **Users and Access › Integrations › App Store Connect API** 创建密钥，角色选 **Admin** 或
**App Manager**（`.p8` 只能下载一次）。首次上传前，App Store Connect 中必须已有 `io.github.henrycooper86.max` 的 App
记录（My Apps › New App），并建立带公开链接的 TestFlight 测试组供测试员加入。工作流把密钥写到运行器的临时目录，结束时删除。

之后 TestFlight 会自动更新测试员的手机。App 也会提示骑手：启动时以及前台运行期间每 6 小时最多一次，从中继读取
`/updates/ios/manifest.json`；当其 `build` 高于已安装的版本时，**设置 › App 更新** 会显示“TestFlight 上有新版本 X
（build N）”、更新说明和**打开 TestFlight**按钮，设置按钮上会出现一个小圆点。它不会打断对话，且只会打开
`testflight.apple.com` 的链接。发布该清单用 `npm run publish:updates -- --ios`（需要 `IOS_TESTFLIGHT_URL`），应在工作流
上传处理完成之后进行。在 TestFlight 中测试和提交 App Store 仍需在 App Store Connect 手动完成。
