# Max：为任何产品接入实时语音智能体

简体中文 · [English](README.md)

[![npm](https://img.shields.io/npm/v/max-voice-agent?label=max-voice-agent&color=C6F432&labelColor=0B0C0E)](https://www.npmjs.com/package/max-voice-agent)
[![License: MIT](https://img.shields.io/badge/license-MIT-2FD08A?labelColor=0B0C0E)](LICENSE)
[![Live site](https://img.shields.io/badge/live-max.bionicloud.net-12B0A0?labelColor=0B0C0E)](https://max.bionicloud.net)

[![Max: realtime voice agents for any product](public/social-preview.png)](https://max.bionicloud.net)

Max 是一套开源工具包，帮你把能说会听的 AI 智能体放进自己的产品：网站、Web 或移动应用、自助终端、可穿戴设备。你只需运行一个小型中继服务器：它保管你的 API 密钥，连接你选定的语音模型，并为所有客户端提供同一套简单的 WebSocket 协议。页面里用一个 script 标签、一个 React Hook 或几行 JavaScript 就能接入智能体，智能体在说话的同时还能调用你自己的代码和 API。

```html
<script src="https://voice.example.com/sdk/voice-agent.iife.js"></script>
<voice-agent relay="https://voice.example.com" token-url="/api/voice-token"></voice-agent>
```

- **任意语音模型，同一套接口。** 支持 OpenAI Realtime、Google Gemini Live、xAI Grok Voice、字节跳动豆包，也支持级联的语音转文字 → 任意聊天模型 → 文字转语音流水线，或完全本地运行的开源权重模型。改一个环境变量即可切换，客户端无需改动。
- **工具调用。** 智能体可以在说话途中查询信息、执行操作：可以是中继里的函数，任意语言后端的 webhook（带 HMAC 签名），远程 MCP 服务器，基于你自己文件的内置知识库，也可以是页面本身的函数（滚动、填表、加入购物车）。
- **电话通话。** 同一个助手可以通过 Twilio 或 Telnyx 接听和拨打电话，也可以直接接入 SIP 中继或电话系统（测试版，使用 TLS 和 SRTP 加密），能转接给人工，事情办完后自行挂断。
- **整段对话，而不只是单个轮次。** 支持多个智能体交接、用户沉默时主动询问，并在每段对话结束后把摘要、结果和你指定的字段发到你的 webhook。已登录的用户可以在多次对话之间被记住；用户能查看助手了解到的关于自己的内容，并删除其中任意一条。
- **生产环境的细节都已处理。** 语音打断、回声消除、无间隙播放、保留对话的断线重连、文字输入、实时字幕、噪声处理、时延遥测、让浏览器永远接触不到密钥的短期会话令牌、来源白名单与限流。Web、iOS 和 Android 客户端可以用 WebRTC 代替 WebSocket 传输音频，在较差的网络上更稳定（见 [WebRTC](docs/webrtc.md)）。
- **不方便说话时可以打字。** 在网页、iOS 和 Android 应用里给同一个助手打字，直接看它的文字回复：不开麦克风，也不出声，你的工具和它的记忆照常可用。回答来自聊天模型，所以任何语音后端都能用（见[文字聊天](docs/protocol.md#text-chats)）。
- **应用在线更新。** 中继保存 Android 应用和头盔主板软件的新版本，设备先核对签名再安装。iPhone 的更新通过 TestFlight 发布（见[应用更新](docs/updates.md)）。
- **覆盖所有平台。** 带现成组件的 Web SDK、原生 iOS 与 Android 客户端、Python 参考设备客户端和嵌入式 Linux 客户端，全部使用同一套[公开协议](docs/protocol.md)。
- **自己的外观。** 十套设计模板和十种语音显示，或者用你自己的颜色和标志。应用、组件和 Cloud 控制台的“测试”标签页用语音显示（Visor）展示正在连接、聆听、思考和说话，而不是写状态文字；屏幕阅读器仍会读出每个状态。
- **无需密钥即可试用。** 免密钥的演示后端可以跑通完整流程（包括工具调用），不必先注册任何服务。

## 看看效果

每张图都是产品现在的样子。点开手机和 Studio 的图片，可以看它所出自的录屏。

### 手机上

<table>
  <tr>
    <td align="center" valign="top" width="33%">
      <a href="https://max.bionicloud.net/video/phone-ios-zh.mp4"><img src="public/video/phone-ios-zh.jpg" width="230" alt="免提骑行中的 iPhone 应用：语音显示，以及聊天里的一句提问和回答。" /></a>
      <br /><b>iPhone</b><br /><sub>引导演示骑行，聊天已打开，录自 iOS 模拟器</sub>
    </td>
    <td align="center" valign="top" width="33%">
      <a href="https://max.bionicloud.net/video/phone-android-zh.mp4"><img src="public/video/phone-android-zh.jpg" width="230" alt="同一段骑行中的 Android 应用，聊天已打开。" /></a>
      <br /><b>Android</b><br /><sub>同一段骑行，录自 Android 模拟器</sub>
    </td>
    <td align="center" valign="top" width="33%">
      <a href="https://max.bionicloud.net/video/phone-templates-zh.mp4"><img src="public/video/phone-templates-zh.jpg" width="230" alt="iPhone 应用的设置页，列出十套设计模板。" /></a>
      <br /><b>设计模板</b><br /><sub>十套外观，在应用的设置里切换</sub>
    </td>
  </tr>
</table>

### 在你自己的页面里

[![打开语音组件的示例商店：助手的问候、一次订单查询及其结果，以及被页面标出的夹克。](docs/screenshots/widget.jpg)](examples/web-embed/README.md)

这是[快速开始](#手动用示例商店)里的示例商店，语音组件已打开，使用免密钥的演示后端（它接受打字输入的工具调用）。中继通过带签名的 webhook 向商店后端查询订单 A-1042，页面里的工具标出了那件夹克。

### Web 应用

[![Web 应用：带蜂鸟的语音显示、问候语，以及聊天、设置和免提按钮。](docs/screenshots/web-app-zh.jpg)](https://max.bionicloud.net/app)

中继在 `/app` 提供自己的 Web 应用，这里是默认的头盔助手：语音显示（Visor）、聊天、设置和免提。它和手机应用使用同一套模板、语音显示和语言。

### Studio

<table>
  <tr>
    <td align="center" valign="top" width="50%">
      <a href="https://max.bionicloud.net/video/studio-test-zh.mp4"><img src="public/video/studio-test-zh.jpg" width="380" alt="Studio 测试页：语音显示、访客询问订单在哪里、工具调用和助手的回答。" /></a>
      <br /><b>测试你的助手</b><br /><sub>一句提问、一次订单查询和回答。模型和查询为模拟</sub>
    </td>
    <td align="center" valign="top" width="50%">
      <a href="https://max.bionicloud.net/video/studio-design-zh.mp4"><img src="public/video/studio-design-zh.jpg" width="380" alt="Studio 声音设计页：声音描述、示例文本和可试听的候选声音。" /></a>
      <br /><b>设计声音</b><br /><sub>描述想要的声音，从三个候选里选一个，由 Max Speech 生成</sub>
    </td>
  </tr>
</table>

## 快速开始

需要 Node.js 22.13 或更新版本。

### 用模板，一分钟上手

```bash
npm create max-agent@latest my-agent
```

它会问你要做什么、用哪种语音后端，然后创建项目、安装依赖，并打开一个页面让你和智能体对话。三个模板任选：

| 模板            | 智能体做什么                                         |
| --------------- | ---------------------------------------------------- |
| `receptionist`  | 回答关于诊所的问题，查找空闲的预约时间并完成预约。   |
| `store-support` | 告诉顾客订单到哪了、有没有库存、多少钱，并发起退货。 |
| `smart-home`    | 按房间开关灯、设置暖气，并说出当前开着什么。         |

每个模板都带有自己的助手（`assistant.config.json`）、基于示例数据的可用工具（`agent-tools.ts`）和测试对话（`agent-tests/`）。演示后端不需要密钥；要真正对话，请选择 OpenAI、Gemini 或 Grok 并填入你的密钥，也可以以后再加到 `.env` 里。用 `npm run try` 再次启动。在本仓库的克隆里，`npm run template -- --template receptionist` 会对这份克隆做同样的事。见[模板](templates/README.md)。

如果想在线运行模板，用你自己的密钥、无需安装任何东西：

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/HenryCooper86/Max)

它会用 OpenAI Realtime 运行 `store-support` 模板；之后打开新地址的 `/app` 并注册（第一个账号是管理员）。其他模板和后端，以及 Railway：见[部署](docs/deployment.md#one-click-on-render)。

### 手动，用示例商店

```bash
git clone https://github.com/HenryCooper86/Max.git && cd Max
npm install
npm run build:sdk
```

用免密钥演示后端启动中继，并加载示例商店助手。中继令牌（relay token）是你自己的后端用来为浏览器签发短期令牌的密钥，本地开发时任意随机字符串都行：

```bash
RELAY_AUTH_TOKEN=dev-relay-secret TOOL_WEBHOOK_SECRET=dev-secret \
  ASSISTANT_CONFIG=examples/web-embed/assistant.config.json VOICE_PROVIDER=mock npx tsx server/index.ts
```

在第二个终端里，用同样的两个密钥启动示例商店（即你的“自有产品”）：

```bash
RELAY_AUTH_TOKEN=dev-relay-secret TOOL_WEBHOOK_SECRET=dev-secret node examples/web-embed/server.mjs
```

打开 <http://localhost:3000>，点击麦克风按钮。由于演示后端听不懂语音，请直接输入 `check stock {"product": "Trail Runner 2"}`，中继会调用一个代码工具；`get_order_status {"orderId": "A-1042"}` 会调用商店后端上带签名的 webhook；`show_product {"product": "storm-shell-jacket"}` 则会在页面内运行一个工具。

想真正开口对话，请换成真实后端重启中继：

```bash
RELAY_AUTH_TOKEN=dev-relay-secret TOOL_WEBHOOK_SECRET=dev-secret ASSISTANT_CONFIG=examples/web-embed/assistant.config.json \
  VOICE_PROVIDER=openai OPENAI_API_KEY=sk-... npx tsx server/index.ts
```

现在可以大声问：“Where is my order A-1042?”完整教程（包括配置你自己的助手和上线部署）见[快速上手](docs/getting-started.md)。

## 把智能体接入你的应用

**一个 script 标签。** 中继在 `/sdk/` 下提供 SDK。组件是一个悬浮的麦克风按钮，带实时转写，还可以带一个文字输入框。

```html
<script src="https://voice.example.com/sdk/voice-agent.iife.js"></script>
<voice-agent relay="https://voice.example.com" token-url="/api/voice-token" text-input></voice-agent>
```

**React。** 安装带类型的 SDK 包：

```bash
npm install max-voice-agent
```

```tsx
import { useVoiceAgent } from "max-voice-agent/react";

function Assistant() {
  const { status, transcript, start, stop } = useVoiceAgent({ url: "https://voice.example.com", token: fetchToken });
  return (
    <>
      <button onClick={status === "idle" ? start : stop}>{status === "idle" ? "Talk" : "Stop"}</button>
      {transcript.map((line) => (
        <p key={line.id}>
          {line.role}: {line.text}
        </p>
      ))}
    </>
  );
}
```

**原生 JavaScript**，用于自己的界面：

```js
import { VoiceAgent } from "max-voice-agent"; // or straight from your relay: https://voice.example.com/sdk/voice-agent.js

const agent = new VoiceAgent({ url: "https://voice.example.com", token: fetchToken, language: "en" });
agent.on("transcript", ({ transcript }) => render(transcript));
agent.on("status", (status) => (statusLabel.textContent = status));
talkButton.onclick = () => agent.start(); // from a click: browsers need a gesture for the microphone
```

`fetchToken` 向_你自己的_后端申请一个短期会话令牌，由你的后端用中继的密钥签发。每个选项、事件和方法见 [SDK 参考](sdk/README.md)。原生应用和设备请直接使用[协议](docs/protocol.md)。

## 给它配上工具

工具是智能体真正干活的方式。声明一次，所有支持函数调用的语音后端都能使用。

```ts
// agent-tools.ts：在中继里运行（即 assistant.config.json 里的 "toolsModule"）。
// 请把它保存在本仓库的根目录、与 assistant.config.json 并列：下面的导入路径是相对于这个文件的。
import { defineTool, defineTools } from "./server/tools/index";

export default defineTools([
  defineTool<{ orderId: string }>({
    name: "get_order_status",
    description: "Look up an order by its number, for example A-1042.",
    parameters: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"] },
    async handler({ orderId }, { userId, signal }) {
      return orders.lookup(orderId, { owner: userId, signal });
    }
  })
]);
```

```json
// assistant.config.json: a webhook tool, served by any backend in any language
{
  "tools": [
    {
      "name": "book_table",
      "description": "Book a table for a number of people at a time.",
      "parameters": {
        "type": "object",
        "properties": { "people": { "type": "integer" }, "time": { "type": "string" } },
        "required": ["people", "time"]
      },
      "webhook": { "url": "https://api.example.com/voice/book-table", "secret": "${BOOKING_WEBHOOK_SECRET}" }
    }
  ]
}
```

```js
// In the page: tools only the client can run. Pass them when you create the agent
// (with the widget, assign the same list: document.querySelector("voice-agent").tools = [...]).
const agent = new VoiceAgent({
  url: "https://voice.example.com",
  token: fetchToken,
  tools: [
    {
      name: "add_to_cart",
      description: "Add a product to the shopping cart.",
      parameters: { type: "object", properties: { sku: { type: "string" } }, required: ["sku"] },
      handler: ({ sku }) => cart.add(sku)
    }
  ]
});
```

参数、错误、超时、签名，以及如何写出模型好用的工具，见[工具指南](docs/tools.md)。

## 选择语音后端

| `VOICE_PROVIDER` | 后端                                                               | 需要                                                       | 工具 |
| ---------------- | ------------------------------------------------------------------ | ---------------------------------------------------------- | ---- |
| `mock`           | 免密钥演示（语音检测、文字轮次、真实工具调用）                     | 无                                                         | 是¹  |
| `openai`         | OpenAI Realtime，语音到语音                                        | `OPENAI_API_KEY`                                           | 是   |
| `gemini`         | Google Gemini Live，语音到语音                                     | `GEMINI_API_KEY`                                           | 是   |
| `grok`           | xAI Grok Voice，语音到语音                                         | `XAI_API_KEY`                                              | 是   |
| `doubao`         | 字节跳动豆包实时语音，中文表现最强                                 | `DOUBAO_API_KEY`                                           | 否   |
| `pipeline`       | 语音转文字 → 任意 OpenAI 兼容聊天模型 → 文字转语音                 | `PIPELINE_API_KEY` 或 `OPENAI_API_KEY`（本地端点无需密钥） | 是   |
| `local`          | 同一条流水线跑在你自己的硬件上（Whisper、Ollama、Kokoro）          | `LOCAL_VOICE=on`，或用 `LOCAL_*` 变量设置了本地端点或模型  | 是   |
| `local-realtime` | 自托管、兼容 OpenAI Realtime 协议的服务器                          | `LOCAL_REALTIME_URL`                                       | 是   |
| `max-speech`     | 我们自研的本地语音服务器：实时转写、智能轮次判断、任意本地聊天模型 | `MAX_SPEECH_URL` 或 `MAX_SPEECH=on`                        | 是   |

¹ 适用于 `"device": "app"` 的助手。默认头盔助手的演示是一段预设的骑行脚本。

**完全本地运行。** compose 需要先设置一个密钥：`echo "SPEECH_API_KEY=$(openssl rand -hex 24)" >> .env`。之后 `docker compose -f docker-compose.local-voice.yml up` 会启动 Max Speech 和 Ollama；在 Apple 芯片的 Mac 上，`start-speech.command` 可以原生运行 Max Speech。不需要云账号，也不需要模型密钥。见[本地运行](docs/local-models.md)和[部署 Max Speech](docs/speech-server-deployment.md)。

模型、音色和端点都可以覆盖，见[语音后端](docs/backends.md)和[本地运行](docs/local-models.md)。中继允许时，客户端可以按会话选择后端。

## 工作原理

![Max 如何组成：每个客户端都连接到你运行的一个中继，中继保管密钥，并连接你选定的语音模型和你的工具。](docs/architecture/overview.svg)

浏览器和应用从不持有模型密钥。每个连接在你选定的后端上拥有独立的会话。用户感知到的“助手”行为，从轮次切换、打断到工具调用和字幕，都集中在同一个共享的会话核心里，所以无论接入哪个模型，表现都一致。

![一个说话轮次：聆听、听到、思考、工具调用、说话和打断，跨越客户端、中继和模型。](docs/architecture/turn.svg)

### 在线更新

![应用在线更新：中继保存每个应用的最新版本；应用自己来问，先核对再安装，版本号只升不降。](docs/architecture/updates.svg)

骑手不用每次都重新装包。Android 应用和头盔主板从你的中继拿新版本，安装前先核对：Android 核对哈希，并确认签名密钥与已安装的应用相同；主板核对 Ed25519 签名。Android 在骑手点“安装”后才装，免提对话中不会安装；主板空闲 10 分钟后才切换，新版本起不来就退回。苹果不允许 iPhone 应用替换自己的代码，所以 iOS 通过 TestFlight 更新，应用会显示提示。[应用更新](docs/updates.md)说明每个应用怎么核对更新、怎么发布更新。

[架构文档](docs/architecture.md)有其余部分，带动画：中继内部、声音的路径、两种传输方式、工具、Max 记得什么、设备动作和对回复的检查、导航、谁可以连接、电话、应用更新和生产部署，配有时序图，并列出每个路由、配置层、数据文件和模块，以及改什么该从哪里入手。网站用中文或英文展示它们：[max.bionicloud.net/architecture](https://max.bionicloud.net/architecture)。

## 打造你自己的助手

助手的一切都写在一个文件 `assistant.config.json` 里：名称、用途（软件助手用 `"device": "app"`）、指令、问候语、语言、音色、外观和工具。运行 `npm run setup` 启动交互式向导，或在浏览器里通过 管理 → 助手设置编辑。在助手设置里保存的内容会写进 `ASSISTANT_CONFIG` 指向的文件；未设置时写进助手设置自己的那份 `~/.max-relay/assistant.config.json`（目录由 `STUDIO_DIR` 指定），此后以它为准，优先于仓库里的这个文件。每个配置项见[配置参考](docs/configuration.md)。

```json
{
  "name": "Ava",
  "device": "app",
  "languages": ["en"],
  "greeting": "Hi, I'm Ava. What can I help you with?",
  "instructions": "You are the voice assistant of the Acme Outdoor web shop. Prices are in US dollars.",
  "toolsModule": "./agent-tools.ts"
}
```

外观由这个文件里的两个键决定。`template` 选择十套设计模板之一（`visor`、`daylight`、`beacon`、`ember`、`holo`、`paper`、`blossom`、`forest`、`ocean`、`mono`），`visualizer` 选择十种语音显示之一（`wave`、`bars`、`mirror`、`dots`、`ring`、`curve`、`ribbon`、`pulse`、`beads`、`halo`）；Web、iOS 和 Android 应用都会跟随这两项。语音显示同时承载状态：连接时是一道扫过的光，助手聆听和说话时显示声音，思考或查询时是三个点。应用只为用户必须阅读的内容写文字，例如连接中断或麦克风静音。

`voice.style` 决定助手的说话方式，共十二种风格：`concise`、`friendly`、`technical`、`rally`、`calm`、`cheerful`、`professional`、`teacher`、`storyteller`、`caring`、`playful` 和 `coach`；听众可以在应用的设置里选自己的风格。

没有配置文件时，中继运行的是 **Max**，也就是这套工具包的前身：摩托车头盔助手，配有 iOS、Android 和嵌入式客户端，以及导航、摄像头和危险预警。这个参考产品的文档见 [docs/max-helmet.md](docs/max-helmet.md)。

## 定价

Max 在 MIT 许可下免费开源，商业产品同样适用。付费方案增加的是服务，而不是功能：

| 方案           | 价格                                                              | 适用对象                                           |
| -------------- | ----------------------------------------------------------------- | -------------------------------------------------- |
| **开源版**     | 免费                                                              | 这里的一切，自行托管                               |
| **Max Cloud**  | ¥0.15/分钟（约 $0.02），使用自己的模型密钥，含 1,000 分钟免费额度 | 托管的中继，无需自己运维服务器。早期试用阶段需邀请 |
| **Enterprise** | 定制                                                              | 带 SLA 的支持、部署协助、定制集成                  |

详情见[定价与许可](docs/pricing.md)；如需邀请或 Enterprise，请发邮件到 [henry.cooper86@gmail.com](mailto:henry.cooper86@gmail.com)。要向自己的客户收费？中继会按用户统计语音分钟数，可以设置上限，还能把每次会话发送到你的计费系统，见[用量与计费](docs/usage-and-billing.md)。

## 文档

| 指南                                                | 内容                                                        |
| --------------------------------------------------- | ----------------------------------------------------------- |
| [快速上手](docs/getting-started.md)                 | 从克隆仓库到在自己的应用里跑起语音智能体，再到上线          |
| [架构](docs/architecture.md)                        | 各部分如何组合在一起：组件、数据流、存储与部署              |
| [Web SDK](sdk/README.md)                            | 组件、`VoiceAgent`、React Hook、事件、客户端工具            |
| [故障排查](docs/troubleshooting.md)                 | 组件或 SDK 出问题：HTTPS、麦克风、被拦截的来源、关闭码      |
| [工具](docs/tools.md)                               | 代码、webhook、MCP 和客户端工具；知识库；签名；如何写好工具 |
| [运行一段对话](docs/conversations.md)               | 多个智能体与交接、结束、恢复、分析、webhook、追踪           |
| [WebRTC 传输](docs/webrtc.md)                       | 在手机和较差的网络上通过 UDP 传输音频                       |
| [电话通话](docs/telephony.md)                       | 呼入与呼出电话（Twilio、Telnyx、直连 SIP）、转接、按键输入  |
| [测试你的智能体](docs/testing-agents.md)            | 脚本化与模拟对话、LLM 评审、CI 报告                         |
| [Max 与同类产品的对比](docs/comparison.md)          | 各智能体平台做什么、Max 的定位，以及尚未实现的部分          |
| [配置](docs/configuration.md)                       | 每个 `assistant.config.json` 配置项和主要环境变量           |
| [语音后端](docs/backends.md)                        | 每个后端及其设置，以及如何添加自己的后端                    |
| [协议](docs/protocol.md)                            | `/agent` WebSocket 协议，供任意语言的自定义客户端使用       |
| [安全](docs/security.md)                            | 会话令牌、来源、webhook 签名、提示词注入防范建议            |
| [部署](docs/deployment.md)                          | Docker、TLS 反向代理、扩容、健康检查                        |
| [应用更新](docs/updates.md)                         | Android、iOS 应用和头盔主板如何自动更新                     |
| [用量与计费](docs/usage-and-billing.md)             | 按用户统计分钟数、月度额度、计费 webhook、Stripe            |
| [定价与许可](docs/pricing.md)                       | MIT 许可、Max Cloud 与 Enterprise                           |
| [运营 Max Cloud](docs/cloud.md)                     | 账号、项目、预付费充值、微信支付与支付宝                    |
| [硬件与音频](docs/audio/README.md)                  | 把智能体装进你自己的设备：音频规范与测试台                  |
| [本地运行](docs/local-models.md)                    | 在自己的机器上运行开源权重的语音和聊天模型                  |
| [部署 Max Speech](docs/speech-server-deployment.md) | 在 Mac、Docker 或反向代理后运行本地语音服务                 |
| [示例](examples/README.md)                          | 网上商店、Python 和 ESP32 设备客户端、本地文字转语音服务    |
| [模板](templates/README.md)                         | 接待员、商店客服和智能家居三个起点                          |

## 项目结构

```text
server/            中继：鉴权、会话核心、语音引擎、工具、Studio
  providers/       语音后端目录与工厂，以及豆包、mock 和 app-demo 引擎
  providers/live/  OpenAI Realtime、Gemini Live、pipeline 和 Max Speech 引擎，外加共享的会话核心
  tools/           工具定义、webhook 执行器、按会话的工具代理
speech-server/     Max Speech：本地 Python 语音服务
sdk/               浏览器 SDK：VoiceAgent、React Hook、<voice-agent> 组件
shared/            中继和 Web 客户端共享的协议类型
protocol/          协议的 JSON Schema；据此生成 TS、Kotlin 和 Swift 常量
src/               中继自己的 Web 应用：落地页、Studio、管理后台、头盔 HUD
examples/          可运行的示例
templates/         `npm create max-agent` 的起点模板
packages/          create-max-agent，模板生成器
docs/              指南和架构图
ios/ android/ rdk/ 参考头盔助手的原生客户端和嵌入式客户端
```

## 开发

```bash
npm run dev     # 中继在 :8787，Web 应用在 :5173，均支持热重载
npm test        # 单元测试和集成测试
npm run check   # 主 CI 检查：协议、架构图、格式、lint、死代码、类型、测试、构建
```

欢迎贡献代码。请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)，安全问题请按 [SECURITY.md](SECURITY.md) 的说明私下报告。

## 许可证

[MIT](LICENSE)。商业产品和开源产品均可使用。
