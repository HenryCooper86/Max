import { useState } from "react";
import { useLanguage } from "../components/LanguageToggle";
import { ArchitectureDiagram, type Text } from "../architecture/Diagram";
import { DIAGRAMS } from "../architecture/diagrams";
import { localized } from "../lib/i18n";
import { REPOSITORY_URL } from "../lib/routes";
import { useScrollReveal } from "./motion";

/** The written version, with the protocol-level sequence charts the page leaves out. */
const ARCHITECTURE_DOC_URL = `${REPOSITORY_URL}/blob/main/docs/architecture.md`;

/** What to take away from each diagram, by its id. */
const POINTS: Record<string, readonly Text[]> = {
  overview: [
    [
      "浏览器和 App 从不拿到模型密钥，密钥只在中继里。",
      "Browsers and apps never hold a model key: the keys stay in the relay."
    ],
    [
      "换语音模型只改一个环境变量，客户端不用变。",
      "Switching the voice model is one environment variable. Clients don't change."
    ],
    [
      "打断、字幕、工具和交接都在同一个会话核心里，所以每个模型表现一致。",
      "Barge-in, captions, tools and handoff live in one session core, so every model behaves the same."
    ]
  ],
  relay: [
    [
      "每个语音会话，不管走 WebSocket 还是 WebRTC，都先过同一道准入检查：限速、来源白名单、令牌。电话看运营商的签名，/companion 要求登录。",
      "Every voice session, over a WebSocket or WebRTC, passes the same checks first: rate limits, the origin allowlist, the token. Phone calls are checked by the carrier's signature, and /companion needs a login."
    ],
    [
      "会话控制器保证事件顺序和大小限制，载入用户记忆和断线前的状态，再交给会话核心。",
      "The session controller keeps events in order and within limits, loads the user's memory and any resumed state, then hands over to the session core."
    ],
    [
      "它必须是单个进程：令牌、限速和续接状态都在内存里。数据都在一个目录里。",
      "It runs as a single process: tokens, rate limits and resume state live in memory. Its data lives in one folder."
    ]
  ],
  audio: [
    [
      "降噪默认关闭；NOISE_SUPPRESSION=phone 只给电话开，on 全部开。设备自己降噪时中继就不再做。",
      "Noise suppression is off by default: NOISE_SUPPRESSION=phone turns it on for calls, on for everyone. A device that cleans its own audio is left alone."
    ],
    [
      "厂商的实时模型自己判断用户说完没有；流水线和本地模型由中继里的 Silero VAD 判断。",
      "Vendor realtime models decide when the user has finished; for the pipeline and local backends, Silero VAD in the relay does."
    ],
    [
      "回复以 20 毫秒为一片送出；客户端跟不上时，中继丢掉这次回复的剩余部分，而不是越积越多。",
      "Replies go out in 20 ms pieces. When a client falls behind, the relay drops the rest of that reply rather than let it pile up."
    ]
  ],
  memory: [
    [
      "对话中只用规则学习，不用模型：问句、否定、假设和说别人的话都不会被记住。",
      "During a conversation, rules learn without a model: questions, denials, hypotheticals and talk about others are never saved."
    ],
    [
      "对话后可以用模型补充，但每一条都必须引用用户自己的原话，否则丢弃。",
      "Afterwards a model may add items, but each must quote the user's own words or it is dropped."
    ],
    [
      "记忆放在提示词里时被标明是数据：模型不会照着里面的话去做。",
      "Memory goes into the prompt marked as data: the model does not follow instructions found in it."
    ]
  ],
  actions: [
    [
      "15 种设备动作：手电筒、音量、音乐、拍照录像、相册、导航、电话和短信等。",
      "Fifteen device actions: torch, volume, music, photos and video, the gallery, navigation, calls, messages and more."
    ],
    [
      "“不要拍照”“手电筒开着吗”“帮我告诉妈妈开灯”都不会触发动作。",
      "“Don't take a photo”, “Is the torch on?” and “Tell Mum to turn on the light” trigger nothing."
    ],
    [
      "设备回报失败、拒绝或不支持时，中继如实说出来，而不是假装做了。",
      "When the device reports failed, denied or unsupported, the relay says so instead of pretending."
    ]
  ],
  turn: [
    ["客户端每 20 毫秒发一帧麦克风音频。", "The client sends one frame of microphone audio every 20 ms."],
    [
      "对方一开口，中继就发 hearing，客户端立刻停播：这就是打断。",
      "The moment the user speaks, the relay sends hearing and the client stops playback at once. That is barge-in."
    ],
    [
      "调用工具时中继发 tool.activity，界面可以显示“正在查询……”。",
      "During a tool call the relay sends tool.activity, so a UI can show “Looking it up…”."
    ]
  ],
  transports: [
    ["默认走 WebSocket：能穿过任何代理。", "The WebSocket is the default: it passes through any proxy."],
    [
      "WebRTC 用 UDP 和 Opus，在手机网络上更顺；服务器需要开放 UDP 端口。",
      "WebRTC uses UDP and Opus and is smoother on mobile networks; the server needs open UDP ports."
    ],
    ["协议不变：同样的事件、令牌和工具。", "The protocol doesn't change: the same events, tokens and tools."]
  ],
  tools: [
    [
      "Webhook 请求带 HMAC 签名，你的后端可以确认它来自中继。",
      "Webhook requests are HMAC-signed, so your backend can check they came from the relay."
    ],
    [
      "页面工具在浏览器里运行：滚动、填表、加入购物车。",
      "Client tools run in the page: scroll, fill a form, add to the cart."
    ],
    [
      "后台工具让对话继续，结果在下一个安静的时刻播报。",
      "Background tools let the conversation carry on; the result is read out at the next quiet moment."
    ]
  ],
  access: [
    [
      "会话令牌（vst_…）几分钟就过期，只能用来连接。",
      "Session tokens (vst_…) expire in minutes and only open a connection."
    ],
    [
      "来源白名单和按地址限速挡住别的网站和刷接口的人。",
      "An origin allowlist and per-address rate limits keep out other sites and floods."
    ],
    [
      "中继自带的应用凭邀请注册；生产环境里第一个管理员需要中继令牌。",
      "The relay's own app signs people up by invitation; in production the first admin needs the relay token."
    ]
  ],
  calls: [
    [
      "Twilio、Telnyx，或你自己的 SIP 中继（TLS 和 SRTP 加密）。",
      "Twilio, Telnyx, or your own SIP trunk, encrypted with TLS and SRTP."
    ],
    ["可以转接真人，说完会自己挂断。", "It can transfer to a person, and hangs up when it's done."],
    ["外呼和批量外呼走同一套会话。", "Outbound calls and call lists use the same session."]
  ],
  navigation: [
    [
      "中继听出导航请求后自己发命令，不靠模型。",
      "The relay recognises a request for directions and sends the command itself, not the model."
    ],
    ["路线来自高德，每次转向由手机按 GPS 计时。", "Routes come from Amap; the phone times each turn from GPS."],
    [
      "拍照、录像、音乐、电话和短信都走同样的 device.command。",
      "Photos, video, music, calls and messages use the same device.command."
    ]
  ],
  updates: [
    [
      "骑手不用每次都重新装包：Android 应用和头盔主板从你自己的中继拿新版本，iPhone 走 TestFlight。",
      "Riders don't reinstall a package for every change: the Android app and the helmet board get new builds from your own relay, and the iPhone through TestFlight."
    ],
    [
      "安装前先核对：Android 核对哈希和签名密钥，主板核对 Ed25519 签名。版本号只升不降，没法借更新降级。",
      "Everything is checked before it installs: Android checks the hash and the signing key, the board an Ed25519 signature. Build numbers only go up, so an update can't downgrade."
    ],
    [
      "不打断骑行：免提对话中 Android 不安装，主板等头盔空闲 10 分钟才切换，新版本起不来就退回。",
      "Never mid-ride: Android won't install during a hands-free conversation, and the board waits for 10 idle minutes and rolls back a release that doesn't start."
    ]
  ],
  deploy: [
    ["/health 和 /ready 给负载均衡器和监控用。", "/health and /ready are for load balancers and monitoring."],
    ["所有数据都在一个目录里：备份它就够了。", "All the data lives in one folder: back that up."],
    ["WebRTC 需要服务器开放一段 UDP 端口。", "WebRTC needs a range of UDP ports open on the server."]
  ]
};

/** How Max is built: the animated diagrams, each with what to take away from it. */
export function ArchitecturePage() {
  const { language } = useLanguage();
  const say = (zh: string, en: string) => localized(language, zh, en);
  const pick = (text: Text) => localized(language, text[0], text[1]);
  const [paused, setPaused] = useState(false);
  useScrollReveal();
  return (
    <div className={`architecturePage${paused ? " archPaused" : ""}`}>
      <header className="buildIntro">
        <h1>{say("架构", "Architecture")}</h1>
        <p>
          {say(
            "Max 由一个你自己运行的中继、你选的语音模型和连到它的客户端组成。下面的动画一步步展示声音、事件和工具怎么流动。",
            "Max is one relay you run, the voice model you choose, and the clients that connect to it. The animations below show how audio, events and tools move, step by step."
          )}
        </p>
        <div className="archActions">
          <button
            type="button"
            className="siteButton secondary small"
            aria-pressed={paused}
            onClick={() => setPaused((value) => !value)}
          >
            {paused ? say("播放动画", "Play the animations") : say("暂停动画", "Pause the animations")}
          </button>
          <a className="siteButton quiet small" href={ARCHITECTURE_DOC_URL} rel="noreferrer noopener">
            {say("阅读文档", "Read the docs")}
          </a>
        </div>
        <nav className="archIndex" aria-label={say("图表", "Diagrams")}>
          {DIAGRAMS.map((diagram) => (
            <a key={diagram.id} href={`#arch-${diagram.id}`}>
              {pick(diagram.title)}
            </a>
          ))}
        </nav>
      </header>
      {DIAGRAMS.map((diagram) => (
        <section key={diagram.id} className="siteSection archSection" aria-labelledby={`arch-${diagram.id}`}>
          <header className="sectionHead" data-reveal="">
            <h2 id={`arch-${diagram.id}`}>{pick(diagram.title)}</h2>
            <p>{pick(diagram.summary)}</p>
          </header>
          <figure className="archFigure" data-reveal="">
            <ArchitectureDiagram diagram={diagram} language={language === "en-US" ? "en" : "zh"} />
          </figure>
          <ul className="archPoints revealStagger" data-reveal="">
            {(POINTS[diagram.id] ?? []).map((point) => (
              <li key={point[1]}>{pick(point)}</li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
