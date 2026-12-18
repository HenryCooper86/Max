import type { Diagram, DiagramFlow, DiagramNode, Text, Tone } from "./Diagram";

/**
 * The architecture diagrams: the website's /architecture page draws them, and
 * scripts/render-architecture.ts writes them to docs/architecture/ for the
 * README and the docs. Every label is [Chinese, English].
 *
 * Coordinates are in a 960-wide drawing. tests/architecture-diagrams.test.ts
 * checks that every label fits its box in both languages and every box fits the
 * drawing, so a longer label fails a test instead of spilling out.
 */

const AUDIO_IN: { tone: Tone; text: Text } = { tone: "user", text: ["麦克风音频", "Microphone audio"] };
const VOICE_OUT: { tone: Tone; text: Text } = { tone: "accent", text: ["助手的声音", "The agent's voice"] };
const EVENTS: { tone: Tone; text: Text } = { tone: "ok", text: ["事件、工具和令牌", "Events, tools and tokens"] };

/** A horizontal connection. */
const across = (x1: number, y: number, x2: number) => `M${x1} ${y} H${x2}`;
/** A vertical connection. */
const down = (x: number, y1: number, y2: number) => `M${x} ${y1} V${y2}`;
/** An S-curve from one point to another, leaving and arriving horizontally. */
const curve = (x1: number, y1: number, x2: number, y2: number) => {
  const mid = (x1 + x2) / 2;
  return `M${x1} ${y1} C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}`;
};

/* ------------------------------------------------------------------ overview */

const CLIENTS: [Text, Text, Tone?][] = [
  [["网站组件", "Website widget"], ["<voice-agent>、SDK、React", "<voice-agent>, SDK, React"], "user"],
  [
    ["网页应用与 Studio", "Web app and Studio"],
    ["中继自带的应用", "The relay's own app"]
  ],
  [
    ["iOS 和 Android", "iOS and Android"],
    ["原生应用", "Native apps"]
  ],
  [
    ["设备", "Devices"],
    ["头盔主板、Python 客户端", "Helmet board, Python client"]
  ],
  [
    ["电话", "Phone calls"],
    ["Twilio、Telnyx、SIP", "Twilio, Telnyx, SIP"]
  ]
];

const overview: Diagram = {
  id: "overview",
  width: 960,
  height: 480,
  title: ["Max 是怎么组成的", "How Max fits together"],
  summary: [
    "每个客户端都连到你自己运行的中继；中继保管密钥，连接你选的语音模型和你的工具。",
    "Every client talks to one relay you run. It holds the keys and connects your chosen voice model and your tools."
  ],
  groups: [
    { x: 20, y: 16, w: 244, h: 448, title: ["客户端", "Clients"] },
    { x: 300, y: 16, w: 360, h: 448, title: ["中继 · Node.js", "Relay · Node.js"], tone: "accent" },
    { x: 696, y: 16, w: 244, h: 296, title: ["语音模型", "Voice models"] },
    { x: 696, y: 332, w: 244, h: 132, title: ["你的系统", "Your systems"] }
  ],
  nodes: [
    ...CLIENTS.map(([title, line, tone], index): DiagramNode => ({
      x: 36,
      y: 48 + index * 64,
      w: 212,
      h: 52,
      title,
      lines: [line],
      tone: tone ?? "plain"
    })),
    {
      x: 36,
      y: 392,
      w: 212,
      h: 56,
      title: ["你的后端", "Your backend"],
      lines: [["签发会话令牌", "Mints session tokens"]],
      tone: "warn"
    },
    {
      x: 316,
      y: 48,
      w: 328,
      h: 52,
      title: ["传输", "Transports"],
      lines: [["WebSocket /agent · WebRTC（UDP 上的 Opus）", "WebSocket /agent · WebRTC (Opus over UDP)"]],
      tone: "accent"
    },
    {
      x: 316,
      y: 112,
      w: 328,
      h: 68,
      title: ["会话核心", "Session core"],
      lines: [
        ["轮次、打断、唤醒词、记忆", "Turns, barge-in, wake word, memory"],
        ["字幕、多智能体交接、断线续接", "Captions, handoff, resume"]
      ],
      tone: "accent"
    },
    {
      x: 316,
      y: 192,
      w: 328,
      h: 52,
      title: ["工具", "Tools"],
      lines: [["代码、Webhook、MCP、知识库、页面", "Code, webhooks, MCP, knowledge, page"]],
      tone: "ok"
    },
    {
      x: 316,
      y: 256,
      w: 328,
      h: 52,
      title: ["设备动作与导航", "Device actions and navigation"],
      lines: [["拍照、音乐、电话、路线规划", "Photos, music, calls, routes"]]
    },
    {
      x: 316,
      y: 320,
      w: 328,
      h: 52,
      title: ["Studio 与 Max Cloud", "Studio and Max Cloud"],
      lines: [["项目、密钥、用量、计费、追踪", "Projects, keys, usage, billing, traces"]]
    },
    {
      x: 316,
      y: 392,
      w: 328,
      h: 56,
      title: ["认证与账号", "Auth and accounts"],
      lines: [["会话令牌、来源、限速、邀请", "Session tokens, origins, limits, invites"]],
      tone: "warn"
    },
    ...(
      [
        ["OpenAI Realtime", "OpenAI Realtime"],
        ["Gemini Live", "Gemini Live"],
        ["Grok Voice", "Grok Voice"],
        ["豆包实时语音", "Doubao Realtime"]
      ] as Text[]
    ).map((title, index): DiagramNode => ({ x: 712, y: 48 + index * 48, w: 212, h: 40, title, tone: "plain" })),
    {
      x: 712,
      y: 240,
      w: 212,
      h: 56,
      title: ["流水线与本地模型", "Pipeline and local"],
      lines: [["识别 → 任意模型 → 合成", "STT → any LLM → TTS"]],
      tone: "plain"
    },
    {
      x: 712,
      y: 368,
      w: 212,
      h: 56,
      title: ["你的 API 与数据", "Your APIs and data"],
      lines: [["Webhook（HMAC 签名）、MCP", "Webhooks (HMAC), MCP"]],
      tone: "ok"
    }
  ],
  flows: [
    ...CLIENTS.flatMap((_, index): DiagramFlow[] => {
      const mid = 48 + index * 64 + 26;
      return [
        { d: across(248, mid - 7, 300), tone: "user", speed: 1.2 + index * 0.1 },
        { d: across(300, mid + 7, 248), tone: "accent", speed: 1.3 + index * 0.1 }
      ];
    }),
    { d: across(248, 420, 316), tone: "ok" },
    { d: across(644, 140, 696), tone: "user", speed: 1.2 },
    { d: across(696, 154, 644), tone: "accent", speed: 1.4 },
    { d: curve(644, 218, 712, 396), tone: "ok", speed: 2 }
  ],
  legend: [AUDIO_IN, VOICE_OUT, EVENTS]
};

/* --------------------------------------------------------------------- relay */

const RELAY_WAYS_IN: [Text, Text][] = [
  [
    ["WebSocket /agent", "WebSocket /agent"],
    ["PCM 和 JSON 事件", "PCM and JSON events"]
  ],
  [
    ["WebRTC", "WebRTC"],
    ["Opus 和数据通道", "Opus and data channel"]
  ],
  [
    ["电话", "Phone calls"],
    ["Twilio、Telnyx、SIP", "Twilio, Telnyx, SIP"]
  ],
  [
    ["/companion", "/companion"],
    ["手机和头盔配对", "Phone–helmet pairing"]
  ],
  [
    ["HTTP API", "HTTP API"],
    ["令牌、账号、Cloud", "Tokens, auth, Cloud"]
  ]
];

const relay: Diagram = {
  id: "relay",
  width: 960,
  height: 500,
  title: ["中继内部", "Inside the relay"],
  summary: [
    "一个 Node.js 进程：每个语音会话都经过同样的准入检查、会话控制器和会话核心，再到你选的语音模型。",
    "One Node.js process: every voice session passes the same access checks, session controller and session core on its way to the voice model you chose."
  ],
  groups: [
    { x: 20, y: 16, w: 200, h: 420, title: ["入口", "Ways in"] },
    { x: 240, y: 16, w: 480, h: 468, title: ["中继进程", "The relay process"], tone: "accent" },
    { x: 740, y: 16, w: 200, h: 468, title: ["它连到的", "What it reaches"] }
  ],
  nodes: [
    ...RELAY_WAYS_IN.map(([title, line], index): DiagramNode => ({
      x: 36,
      y: 48 + index * 76,
      w: 168,
      h: 64,
      title,
      lines: [line],
      tone: index === 4 ? "warn" : "user"
    })),
    {
      x: 256,
      y: 48,
      w: 448,
      h: 64,
      title: ["准入检查", "Access checks"],
      lines: [["限速、来源、令牌；电话看运营商签名", "Rate limit, origin, token; calls: carrier signature"]],
      tone: "warn"
    },
    {
      x: 256,
      y: 128,
      w: 448,
      h: 80,
      title: ["会话控制器", "Session controller"],
      lines: [
        ["事件顺序、大小限制、关闭代码", "Event order, size limits, close codes"],
        ["载入记忆和续接、降噪、录音", "Memory, resume, noise suppression, recording"]
      ],
      tone: "accent"
    },
    {
      x: 256,
      y: 224,
      w: 448,
      h: 96,
      title: ["会话核心", "Session core"],
      lines: [
        ["轮次、唤醒词、打断、字幕", "Turns, wake word, barge-in, captions"],
        ["多智能体交接、超时、护栏", "Handoff, timers, guardrails"],
        ["均衡器、背压", "Equaliser, back-pressure"]
      ],
      tone: "accent"
    },
    {
      x: 256,
      y: 336,
      w: 140,
      h: 68,
      title: ["工具代理", "Tool broker"],
      lines: [["代码、MCP、页面", "Code, MCP, page"]],
      tone: "ok",
      small: true
    },
    {
      x: 410,
      y: 336,
      w: 140,
      h: 68,
      title: ["设备动作", "Device actions"],
      lines: [["只听用户的话", "User's words only"]],
      tone: "plain",
      small: true
    },
    {
      x: 564,
      y: 336,
      w: 140,
      h: 68,
      title: ["用户记忆", "User memory"],
      lines: [["学习与遗忘", "Learn and forget"]],
      tone: "plain",
      small: true
    },
    {
      x: 256,
      y: 420,
      w: 448,
      h: 52,
      title: ["对话结束后", "After each conversation"],
      lines: [["记录、分析、Webhook、追踪、计费", "Records, analysis, webhooks, traces, billing"]],
      tone: "plain"
    },
    {
      x: 752,
      y: 48,
      w: 176,
      h: 136,
      title: ["语音模型适配", "Voice backends"],
      lines: [
        ["OpenAI、Gemini", "OpenAI, Gemini"],
        ["Grok、豆包", "Grok, Doubao"],
        ["流水线、本地", "Pipeline, local"],
        ["Max Speech", "Max Speech"]
      ],
      tone: "plain"
    },
    {
      x: 752,
      y: 200,
      w: 176,
      h: 80,
      title: ["你的系统", "Your systems"],
      lines: [
        ["Webhook、MCP", "Webhooks, MCP"],
        ["地图、天气", "Maps, weather"]
      ],
      tone: "ok"
    },
    {
      x: 752,
      y: 296,
      w: 176,
      h: 96,
      title: ["数据目录", "Data folder"],
      lines: [
        ["账号、记忆", "Accounts, memory"],
        ["用量、Cloud SQLite", "Usage, Cloud SQLite"],
        ["~/.max-relay", "~/.max-relay"]
      ],
      tone: "plain"
    },
    {
      x: 752,
      y: 408,
      w: 176,
      h: 64,
      title: ["监控", "Monitoring"],
      lines: [["/metrics、OTLP 追踪", "/metrics, OTLP traces"]],
      tone: "plain"
    }
  ],
  flows: [
    ...RELAY_WAYS_IN.map((_, index): DiagramFlow => ({
      d: curve(204, 80 + index * 76, 256, 80),
      tone: index === 4 ? "ok" : "user",
      speed: 1.3 + index * 0.1
    })),
    { d: down(480, 112, 128), tone: "user", speed: 1 },
    { d: down(480, 208, 224), tone: "user", speed: 1 },
    { d: down(326, 320, 336), tone: "ok", speed: 1.2 },
    { d: down(480, 320, 336), tone: "ok", speed: 1.2 },
    { d: down(634, 320, 336), tone: "ok", speed: 1.2 },
    { d: curve(704, 248, 752, 104), tone: "user", speed: 1.2 },
    { d: curve(752, 136, 704, 272), tone: "accent", speed: 1.3 },
    { d: curve(704, 300, 752, 240), tone: "ok", speed: 1.6 },
    { d: curve(704, 370, 752, 330), tone: "plain", speed: 1.8 },
    { d: curve(704, 446, 752, 360), tone: "plain", speed: 1.8 },
    { d: across(704, 456, 752), tone: "plain", speed: 1.8 }
  ],
  notes: [
    {
      x: 120,
      y: 462,
      text: ["密钥只留在中继里", "Keys stay in the relay"],
      tone: "muted",
      anchor: "middle"
    }
  ],
  legend: [AUDIO_IN, VOICE_OUT, EVENTS]
};

/* ---------------------------------------------------------------------- turn */

const TURN_STEPS: { name: Text; client: [Text, Text[]]; relay: [Text, Text[]]; model: [Text, Text[]] }[] = [
  {
    name: ["聆听", "Listening"],
    client: [
      ["开麦", "Mic on"],
      [
        ["audio.start", "audio.start"],
        ["20 毫秒一帧", "20 ms frames"]
      ]
    ],
    relay: [
      ["收音", "Receives"],
      [
        ["16 kHz PCM16", "16 kHz PCM16"],
        ["或 Opus", "or Opus"]
      ]
    ],
    model: [["收听", "Listening"], [["实时音频", "live audio"]]]
  },
  {
    name: ["听到说话", "Hearing"],
    client: [["停止播放", "Stops audio"], [["收到 hearing", "on hearing"]]],
    relay: [
      ["检测到说话", "Speech found"],
      [
        ["status:", "status:"],
        ["hearing", "hearing"]
      ]
    ],
    model: [["对方在说", "User talks"], [["服务端 VAD", "server VAD"]]]
  },
  {
    name: ["思考", "Thinking"],
    client: [["实时字幕", "Captions"], [["transcript", "transcript"]]],
    relay: [
      ["轮次结束", "Turn over"],
      [
        ["status:", "status:"],
        ["thinking", "thinking"]
      ]
    ],
    model: [["转写并思考", "Transcribes"], [["想好回答", "plans reply"]]]
  },
  {
    name: ["调用工具", "Tool call"],
    client: [
      ["页面工具", "Page tools"],
      [
        ["tool.call", "tool.call"],
        ["tool.result", "tool.result"]
      ]
    ],
    relay: [["执行工具", "Runs tools"], [["tool.activity", "tool.activity"]]],
    model: [["调用函数", "Calls a tool"], [["拿到结果", "gets result"]]]
  },
  {
    name: ["说话", "Speaking"],
    client: [["播放声音", "Plays voice"], [["无缝衔接", "gapless"]]],
    relay: [
      ["转发声音", "Sends voice"],
      [
        ["24 kHz PCM16", "24 kHz PCM16"],
        ["或 Opus", "or Opus"]
      ]
    ],
    model: [["说话", "Speaks"], [["音频流", "audio stream"]]]
  },
  {
    name: ["打断", "Barge-in"],
    client: [["丢弃余音", "Drops queue"], [["立刻静音", "silent at once"]]],
    relay: [
      ["切断回答", "Cuts reply"],
      [
        ["status:", "status:"],
        ["hearing", "hearing"]
      ]
    ],
    model: [["已取消", "Cancelled"], [["听新的话", "hears you"]]]
  }
];

/** Which way each step's audio and events move between the lanes. */
const TURN_FLOWS: { from: "client" | "relay" | "model"; to: "client" | "relay" | "model"; tone: Tone }[][] = [
  [
    { from: "client", to: "relay", tone: "user" },
    { from: "relay", to: "model", tone: "user" }
  ],
  [
    { from: "relay", to: "client", tone: "ok" },
    { from: "model", to: "relay", tone: "ok" }
  ],
  [
    { from: "model", to: "relay", tone: "ok" },
    { from: "relay", to: "client", tone: "ok" }
  ],
  [
    { from: "model", to: "relay", tone: "ok" },
    { from: "relay", to: "client", tone: "ok" }
  ],
  [
    { from: "model", to: "relay", tone: "accent" },
    { from: "relay", to: "client", tone: "accent" }
  ],
  [
    { from: "client", to: "relay", tone: "user" },
    { from: "relay", to: "model", tone: "warn" }
  ]
];

const LANE_Y = { client: 64, relay: 176, model: 288 } as const;
const LANE_H = 72;
const COLUMN = 133;
const columnX = (index: number) => 146 + index * COLUMN;

const turn: Diagram = {
  id: "turn",
  width: 960,
  height: 376,
  title: ["一次说话的来回", "One spoken turn"],
  summary: [
    "从开麦到回答，再到被打断：客户端、中继和语音模型各做什么。",
    "From the microphone to the answer, and being interrupted: what the client, the relay and the model each do."
  ],
  nodes: [
    { x: 16, y: LANE_Y.client, w: 116, h: LANE_H, title: ["客户端", "Client"], tone: "user" },
    { x: 16, y: LANE_Y.relay, w: 116, h: LANE_H, title: ["中继", "Relay"], tone: "accent" },
    { x: 16, y: LANE_Y.model, w: 116, h: LANE_H, title: ["语音模型", "Voice model"], tone: "plain" },
    ...TURN_STEPS.flatMap((step, index): DiagramNode[] =>
      (["client", "relay", "model"] as const).map((lane) => ({
        x: columnX(index) + 5,
        y: LANE_Y[lane],
        w: COLUMN - 10,
        h: LANE_H,
        title: step[lane][0],
        lines: step[lane][1],
        tone: lane === "client" ? "user" : lane === "relay" ? "accent" : "plain",
        step: index,
        small: true
      }))
    )
  ],
  flows: TURN_FLOWS.flatMap((moves, index) =>
    moves.map((move): DiagramFlow => {
      const center = columnX(index) + COLUMN / 2;
      const downward = LANE_Y[move.to] > LANE_Y[move.from];
      const x = center + (downward ? -12 : 12);
      const upper = Math.min(LANE_Y[move.from], LANE_Y[move.to]) + LANE_H;
      const lower = Math.max(LANE_Y[move.from], LANE_Y[move.to]);
      return {
        d: downward ? down(x, upper, lower) : down(x, lower, upper),
        tone: move.tone,
        step: index,
        speed: 0.9
      };
    })
  ),
  notes: TURN_STEPS.map((step, index) => ({
    x: columnX(index) + COLUMN / 2,
    y: 40,
    text: step.name,
    tone: "accent",
    anchor: "middle",
    mono: true,
    step: index
  })),
  legend: [AUDIO_IN, VOICE_OUT, EVENTS],
  steps: { count: TURN_STEPS.length, seconds: 2.2 }
};

/* --------------------------------------------------------------------- audio */

const AUDIO_COLUMN = (index: number) => 20 + index * 188;

const AUDIO_IN_STEPS: [Text, Text[]][] = [
  [
    ["客户端麦克风", "Client mic"],
    [
      ["16 kHz PCM16", "16 kHz PCM16"],
      ["每帧 20 毫秒", "20 ms frames"],
      ["WebRTC 时是 Opus", "Opus over WebRTC"]
    ]
  ],
  [
    ["解码", "Decode"],
    [
      ["WebRTC：Opus → PCM", "WebRTC: Opus → PCM"],
      ["电话：G.711 或 Opus", "Phone: G.711 or Opus"],
      ["迟到的包重新排序", "Reorders late packets"]
    ]
  ],
  [
    ["降噪（可选）", "Noise suppression"],
    [
      ["RNNoise（WASM）", "RNNoise (WASM)"],
      ["每帧 10 毫秒", "10 ms frames"],
      ["电话或全部开启", "For calls, or all"]
    ]
  ],
  [
    ["判断说完", "Turn detection"],
    [
      ["模型自带的检测", "The model's own"],
      ["或中继里的 Silero", "or Silero in the relay"],
      ["或 Max Speech", "or Max Speech"]
    ]
  ],
  [
    ["语音模型", "Voice model"],
    [
      ["OpenAI 协议：24 kHz", "OpenAI-style: 24 kHz"],
      ["其他：16 kHz", "Others: 16 kHz"]
    ]
  ]
];

const AUDIO_OUT_STEPS: [Text, Text[]][] = [
  [
    ["客户端播放", "Client playback"],
    [
      ["无缝衔接", "Gapless"],
      ["收到 hearing 清空", "Flushed on hearing"]
    ]
  ],
  [
    ["切片与限流", "Pacing"],
    [
      ["20 毫秒一片", "20 ms pieces"],
      ["积压 512 KiB 就丢弃", "Drops past 512 KiB"],
      ["WebRTC：编成 Opus", "WebRTC: to Opus"]
    ]
  ],
  [
    ["均衡器", "Equaliser"],
    [
      ["十段，60 Hz–9 kHz", "10 bands, 60 Hz–9 kHz"],
      ["软限幅，±12 dB", "Soft limiter, ±12 dB"]
    ]
  ],
  [
    ["回复闸门", "Reply gate"],
    [
      ["等唤醒词判定", "Held for the wake word"],
      ["没叫到就丢弃", "Not called: dropped"],
      ["被打断就截断", "Cut on barge-in"]
    ]
  ],
  [
    ["语音模型", "Voice model"],
    [
      ["24 kHz PCM16", "24 kHz PCM16"],
      ["其他采样率会被转换", "Other rates resampled"]
    ]
  ]
];

const audio: Diagram = {
  id: "audio",
  width: 960,
  height: 424,
  title: ["声音在中继里怎么走", "The audio path"],
  summary: [
    "用户的声音和助手的声音在中继里各走一条固定的路：每一步做什么、在哪里做。",
    "The user's voice and the agent's voice each take a fixed path through the relay: what each step does, and where."
  ],
  groups: [
    { x: 10, y: 16, w: 940, h: 176, title: ["麦克风 → 模型", "Microphone → model"] },
    { x: 10, y: 208, w: 940, h: 176, title: ["模型 → 扬声器", "Model → speaker"], tone: "accent" }
  ],
  nodes: [
    ...AUDIO_IN_STEPS.map(([title, lines], index): DiagramNode => ({
      x: AUDIO_COLUMN(index),
      y: 52,
      w: 168,
      h: 124,
      title,
      lines,
      tone: index === 0 ? "user" : index === 4 ? "plain" : "accent"
    })),
    ...AUDIO_OUT_STEPS.map(([title, lines], index): DiagramNode => ({
      x: AUDIO_COLUMN(index),
      y: 244,
      w: 168,
      h: 124,
      title,
      lines,
      tone: index === 0 ? "user" : index === 4 ? "plain" : "accent"
    }))
  ],
  flows: [
    ...[0, 1, 2, 3].map((index): DiagramFlow => ({
      d: across(AUDIO_COLUMN(index) + 168, 114, AUDIO_COLUMN(index + 1)),
      tone: "user",
      speed: 1.1
    })),
    ...[0, 1, 2, 3].map((index): DiagramFlow => ({
      d: across(AUDIO_COLUMN(index + 1), 306, AUDIO_COLUMN(index) + 168),
      tone: "accent",
      speed: 1.1
    }))
  ],
  notes: [
    {
      x: 480,
      y: 408,
      text: [
        "可选录音：降噪后的用户声音在左声道，助手的声音在右声道，存成一个 WAV。",
        "Optional recording: the cleaned user audio on the left, the agent's on the right, in one WAV."
      ],
      tone: "muted",
      anchor: "middle"
    }
  ],
  legend: [AUDIO_IN, VOICE_OUT]
};

/* ---------------------------------------------------------------- transports */

const transportPanel = (
  top: number,
  client: Text[],
  relay: Text[],
  motion: "steady" | "stall",
  note: Text
): { nodes: DiagramNode[]; flows: DiagramFlow[]; notes: Diagram["notes"] } => ({
  nodes: [
    { x: 40, y: top + 44, w: 240, h: 96, title: ["客户端", "Client"], lines: client, tone: "user" },
    { x: 680, y: top + 44, w: 240, h: 96, title: ["中继", "Relay"], lines: relay, tone: "accent" }
  ],
  flows: [
    { d: across(680, top + 80, 280), tone: "accent", motion, speed: motion === "stall" ? 3.6 : 1.4 },
    { d: across(280, top + 106, 680), tone: "user", speed: 1.4 }
  ],
  notes: [
    { x: 480, y: top + 85, text: ["✕", "✕"], tone: "danger", anchor: "middle", size: 16 },
    { x: 480, y: top + 160, text: note, anchor: "middle" }
  ]
});

const webSocketPanel = transportPanel(
  16,
  [
    ["浏览器、App、设备", "Browser, app, device"],
    ["能穿过任何 HTTPS 代理", "Passes any HTTPS proxy"]
  ],
  [
    ["PCM16 音频", "PCM16 audio"],
    ["下行 384 kbit/s", "384 kbit/s down"]
  ],
  "stall",
  [
    "丢一个包，后面的声音都得等它重发：先卡住，再一下子涌来。",
    "One lost packet holds back everything behind it until it is resent: a stall, then a rush."
  ]
);

const webRtcPanel = transportPanel(
  216,
  [
    ["Web SDK、iOS、Android", "Web SDK, iOS, Android"],
    ["信令：POST /agent/webrtc", "Signalling: POST /agent/webrtc"]
  ],
  [
    ["Opus，约 24 kbit/s", "Opus, about 24 kbit/s"],
    ["音频走 UDP 端口直连", "Audio straight over UDP"]
  ],
  "steady",
  [
    "丢失的包直接跳过，浏览器把空隙补上；下一个包里还带着它的低码率副本。",
    "A lost packet is skipped and the browser hides the gap; the next packet carries a low-bitrate copy of it."
  ]
);

const transports: Diagram = {
  id: "transports",
  width: 960,
  height: 436,
  title: ["两种传输方式", "Two transports"],
  summary: [
    "同一个 /agent 会话，既能走 WebSocket，也能走 WebRTC；令牌、工具、交接和续接都不变。",
    "The same /agent session runs over a WebSocket or WebRTC; tokens, tools, handoff and resume are unchanged."
  ],
  groups: [
    { x: 20, y: 16, w: 920, h: 180, title: ["WebSocket（TCP），默认", "WebSocket (TCP), the default"] },
    {
      x: 20,
      y: 216,
      w: 920,
      h: 180,
      title: ["WebRTC（UDP），适合手机网络", "WebRTC (UDP), for mobile networks"],
      tone: "accent"
    }
  ],
  nodes: [...webSocketPanel.nodes, ...webRtcPanel.nodes],
  flows: [...webSocketPanel.flows, ...webRtcPanel.flows],
  notes: [
    ...(webSocketPanel.notes ?? []),
    ...(webRtcPanel.notes ?? []),
    {
      x: 480,
      y: 424,
      text: [
        "页面请求 WebRTC 而网络不支持时，会自己退回 WebSocket。",
        "A page that asks for WebRTC falls back to the WebSocket by itself where it cannot be used."
      ],
      tone: "muted",
      anchor: "middle"
    }
  ],
  legend: [AUDIO_IN, VOICE_OUT]
};

/* --------------------------------------------------------------------- tools */

const TOOL_TARGETS: [Text, Text][] = [
  [
    ["代码工具", "Code tools"],
    ["中继里的函数", "Functions in the relay"]
  ],
  [
    ["Webhook 工具", "Webhook tools"],
    ["任何后端，HMAC 签名", "Any backend, HMAC-signed"]
  ],
  [
    ["MCP 服务器", "MCP servers"],
    ["远程的，或由中继运行", "Remote, or run by the relay"]
  ],
  [
    ["知识库", "Knowledge base"],
    ["检索你自己的文件", "Searches your own files"]
  ],
  [
    ["页面工具", "Client tools"],
    ["在页面或 App 里运行", "Run in the page or app"]
  ]
];

const tools: Diagram = {
  id: "tools",
  width: 960,
  height: 384,
  title: ["工具调用", "Calling tools"],
  summary: [
    "模型说话时可以调用工具：中继执行它、限时、上报进度，再把结果交回模型。",
    "While it talks, the model can call tools: the relay runs them, times them, reports progress and hands back the result."
  ],
  nodes: [
    {
      x: 20,
      y: 146,
      w: 196,
      h: 80,
      title: ["语音模型", "Voice model"],
      lines: [["决定调用哪个工具", "Picks a tool to call"]],
      tone: "plain"
    },
    {
      x: 296,
      y: 106,
      w: 316,
      h: 160,
      title: ["中继的工具代理", "The relay's tool broker"],
      lines: [
        ["校验参数", "Validates the arguments"],
        ["15 秒超时，后台工具 120 秒", "15 s timeout, 120 s in background"],
        ["向客户端发 tool.activity", "Sends tool.activity to the client"],
        ["把结果交回模型", "Hands the result to the model"]
      ],
      tone: "ok"
    },
    ...TOOL_TARGETS.map(([title, line], index): DiagramNode => ({
      x: 700,
      y: 16 + index * 72,
      w: 240,
      h: 56,
      title,
      lines: [line],
      tone: index === 4 ? "user" : "ok"
    }))
  ],
  flows: [
    { d: across(216, 174, 296), tone: "ok", speed: 1.2 },
    { d: across(296, 202, 216), tone: "accent", speed: 1.2 },
    ...TOOL_TARGETS.map((_, index): DiagramFlow => ({
      d: curve(612, 186, 700, 16 + index * 72 + 28),
      tone: "ok",
      speed: 1.4 + index * 0.15
    }))
  ],
  notes: [
    {
      x: 300,
      y: 330,
      text: ["等结果时模型可以继续说：“我查一下……”", "Meanwhile the model can keep talking: “Let me check…”"],
      anchor: "start"
    }
  ],
  legend: [
    { tone: "ok", text: ["调用", "Calls"] },
    { tone: "accent", text: ["结果", "Results"] }
  ]
};

/* -------------------------------------------------------------------- access */

const access: Diagram = {
  id: "access",
  width: 960,
  height: 376,
  title: ["谁可以连接", "Who may connect"],
  summary: [
    "浏览器从不拿到密钥：你的后端换来一个几分钟有效的会话令牌，页面用它连接。",
    "A browser never holds a secret: your backend trades the relay token for a session token that lasts minutes."
  ],
  nodes: [
    {
      x: 20,
      y: 40,
      w: 200,
      h: 96,
      title: ["浏览器或 App", "Browser or app"],
      lines: [["你的页面", "Your page"]],
      tone: "user"
    },
    {
      x: 380,
      y: 40,
      w: 200,
      h: 96,
      title: ["你的后端", "Your backend"],
      lines: [
        ["用你的方式登录用户", "Signs users in your way"],
        ["持有中继令牌", "Holds the relay token"]
      ],
      tone: "warn"
    },
    {
      x: 740,
      y: 40,
      w: 200,
      h: 128,
      title: ["中继", "Relay"],
      lines: [
        ["来源白名单", "Origin allowlist"],
        ["按地址限速", "Rate limits per address"],
        ["校验令牌", "Token check"],
        ["会话开始", "Session starts"]
      ],
      tone: "accent"
    },
    {
      x: 36,
      y: 268,
      w: 284,
      h: 76,
      title: ["中继令牌", "Relay token"],
      lines: [
        ["运营方的密钥", "The operator's secret"],
        ["只给可信代码用", "For trusted code only"]
      ],
      tone: "warn"
    },
    {
      x: 338,
      y: 268,
      w: 284,
      h: 76,
      title: ["登录会话", "Login sessions"],
      lines: [
        ["中继自带应用的用户", "Users of the relay's own app"],
        ["凭邀请注册，可重置密码", "Invited sign-up, password resets"]
      ],
      tone: "accent"
    },
    {
      x: 640,
      y: 268,
      w: 284,
      h: 76,
      title: ["Max Cloud 项目", "Max Cloud projects"],
      lines: [
        ["一行嵌入用项目密钥", "Project keys for a one-line embed"],
        ["从余额扣费", "Billed from a balance"]
      ],
      tone: "ok"
    }
  ],
  groups: [{ x: 20, y: 236, w: 920, h: 124, title: ["其他接入方式", "Other ways in"] }],
  flows: [
    { d: across(220, 70, 380), tone: "user", step: 0 },
    { d: across(580, 70, 740), tone: "ok", step: 1 },
    { d: across(740, 110, 580), tone: "ok", step: 2 },
    { d: across(380, 110, 220), tone: "ok", step: 2 },
    { d: "M120 136 V206 H840 V168", tone: "user", step: 3, speed: 2.2 }
  ],
  notes: [
    { x: 300, y: 60, text: ["登录", "Sign in"], anchor: "middle", step: 0 },
    {
      x: 660,
      y: 60,
      text: ["POST /v1/session-tokens", "POST /v1/session-tokens"],
      anchor: "middle",
      mono: true,
      size: 11,
      step: 1
    },
    { x: 660, y: 128, text: ["vst_… 令牌", "vst_… token"], anchor: "middle", mono: true, size: 11, step: 2 },
    { x: 300, y: 128, text: ["交给页面", "To the page"], anchor: "middle", step: 2 },
    {
      x: 480,
      y: 198,
      text: ["连接 /agent?token=vst_…", "Connects to /agent?token=vst_…"],
      anchor: "middle",
      mono: true,
      size: 11,
      step: 3
    }
  ],
  steps: { count: 4, seconds: 2 }
};

/* --------------------------------------------------------------------- calls */

const calls: Diagram = {
  id: "calls",
  width: 960,
  height: 272,
  title: ["电话", "Phone calls"],
  summary: [
    "电话和网页走同一个会话核心：同样的助手、工具和记录，只是声音来自电话线。",
    "A call runs on the same session core as a web page: the same assistant, tools and records, over a phone line."
  ],
  nodes: [
    { x: 20, y: 64, w: 150, h: 96, title: ["来电者", "Caller"], lines: [["任何电话", "Any phone"]], tone: "user" },
    { x: 200, y: 64, w: 150, h: 96, title: ["电话网络", "Phone network"], lines: [["PSTN", "PSTN"]], tone: "plain" },
    {
      x: 380,
      y: 64,
      w: 190,
      h: 96,
      title: ["运营商", "Carrier"],
      lines: [
        ["Twilio、Telnyx", "Twilio, Telnyx"],
        ["或直连 SIP 中继", "or a SIP trunk"]
      ],
      tone: "plain"
    },
    {
      x: 600,
      y: 64,
      w: 190,
      h: 96,
      title: ["中继", "Relay"],
      lines: [
        ["校验运营商签名", "Checks signatures"],
        ["8 kHz μ-law 媒体流", "8 kHz μ-law stream"],
        ["同一个会话核心", "Same session core"]
      ],
      tone: "accent"
    },
    { x: 820, y: 64, w: 120, h: 96, title: ["语音模型", "Voice model"], lines: [["照常", "As usual"]], tone: "plain" }
  ],
  flows: [
    { d: across(170, 100, 820), tone: "user", speed: 2.4, arrow: false },
    { d: across(820, 126, 170), tone: "accent", speed: 2.4, arrow: false },
    { d: "M475 64 V36 H695 V64", tone: "ok", dashed: true, speed: 2 },
    { d: "M695 160 V200 H475 V160", tone: "warn", dashed: true, speed: 2 }
  ],
  notes: [
    { x: 585, y: 28, text: ["来电 webhook（签名）", "Call webhook (signed)"], anchor: "middle" },
    { x: 585, y: 220, text: ["转接真人", "Transfer to a person"], anchor: "middle", tone: "warn" },
    {
      x: 480,
      y: 258,
      text: [
        "外呼：POST /v1/calls 让运营商拨号，接通后流程相同。",
        "Outbound: POST /v1/calls has the carrier dial, then the same flow."
      ],
      anchor: "middle",
      tone: "muted"
    }
  ],
  legend: [AUDIO_IN, VOICE_OUT, EVENTS]
};

/* ---------------------------------------------------------------- navigation */

const NAVIGATION_STEPS: Text[] = [
  ["1  骑手说：“Max，导航去机场”", "1  The rider says “Max, navigate to the airport”"],
  ["2  中继认出这是导航请求，向手机发 device.command", "2  The relay recognises the request and sends device.command"],
  ["3  手机带上当前位置，发 nav.request", "3  The phone sends nav.request with its position"],
  ["4  中继向高德搜索地点、规划驾车路线", "4  The relay asks Amap for the place and a driving route"],
  [
    "5  路线回到手机（nav.route），中继播报距离和时间",
    "5  The route goes back (nav.route); the relay reads out distance and time"
  ],
  [
    "6  手机按位置提示转向（nav.prompt），中继把它说出来",
    "6  The phone times each turn (nav.prompt) and the relay speaks it"
  ]
];

const navigation: Diagram = {
  id: "navigation",
  width: 960,
  height: 452,
  title: ["设备动作：导航", "Device actions: navigation"],
  summary: [
    "路线只来自真实的地图服务；模型不许自己指路，编造的方向会被拦下。",
    "Directions come only from a real map service; the model may not give them, and made-up ones are cut off."
  ],
  nodes: [
    {
      x: 20,
      y: 116,
      w: 220,
      h: 152,
      title: ["头盔与手机应用", "Helmet and phone app"],
      lines: [
        ["手机定位（GPS）", "Phone GPS"],
        ["转向引擎", "Guidance engine"],
        ["地图（高德 SDK）", "Map (AMap SDK)"]
      ],
      tone: "user"
    },
    {
      x: 370,
      y: 100,
      w: 240,
      h: 184,
      title: ["中继", "Relay"],
      lines: [
        ["听出“导航去……”", "Hears “navigate to…”"],
        ["发出 device.command", "Sends device.command"],
        ["规划并缓存路线", "Plans and caches routes"],
        ["用会话语言播报", "Speaks in your language"]
      ],
      tone: "accent"
    },
    {
      x: 740,
      y: 20,
      w: 200,
      h: 96,
      title: ["语音模型", "Voice model"],
      lines: [
        ["不许自己指路", "Never gives directions"],
        ["编造的会被拦下", "Made-up ones are cut"]
      ],
      tone: "muted"
    },
    {
      x: 740,
      y: 196,
      w: 200,
      h: 96,
      title: ["高德地图", "Amap"],
      lines: [
        ["地点搜索", "Place search"],
        ["驾车路线", "Driving route"]
      ],
      tone: "ok"
    }
  ],
  flows: [
    { d: across(240, 136, 370), tone: "user", step: 0 },
    { d: across(370, 162, 240), tone: "ok", step: 1 },
    { d: across(240, 188, 370), tone: "ok", step: 2 },
    { d: across(610, 230, 740), tone: "ok", step: 3 },
    { d: across(740, 258, 610), tone: "ok", step: 3 },
    { d: across(370, 214, 240), tone: "accent", step: 4 },
    { d: across(240, 240, 370), tone: "ok", step: 5 },
    { d: across(370, 262, 240), tone: "accent", step: 5 },
    { d: curve(610, 130, 740, 68), tone: "muted", quiet: true, dashed: true, arrow: false }
  ],
  notes: NAVIGATION_STEPS.map((text, index) => ({ x: 36, y: 322 + index * 22, text, step: index })),
  legend: [AUDIO_IN, VOICE_OUT, EVENTS],
  steps: { count: NAVIGATION_STEPS.length, seconds: 2.4 }
};

/* -------------------------------------------------------------------- memory */

const memory: Diagram = {
  id: "memory",
  width: 960,
  height: 420,
  title: ["Max 记得什么", "What Max remembers"],
  summary: [
    "只记用户明白说出的关于自己的事；下次对话当作数据放进提示词，用户可以逐条查看和删除。",
    "Only what users plainly say about themselves; it goes into the next conversation as data, and users see and delete each item."
  ],
  nodes: [
    {
      x: 20,
      y: 150,
      w: 190,
      h: 104,
      title: ["用户", "The user"],
      lines: [
        ["“我叫小明”", "“Call me Mike”"],
        ["“我家在长安街”", "“My home is on…”"]
      ],
      tone: "user"
    },
    {
      x: 270,
      y: 32,
      w: 240,
      h: 112,
      title: ["对话中：规则", "During: rules"],
      lines: [
        ["不用模型，中英文都认", "No model, zh and en"],
        ["只认第一人称陈述", "First-person statements"],
        ["问句、否定、别人：不记", "Skips questions, denials"]
      ],
      tone: "accent",
      step: 0
    },
    {
      x: 270,
      y: 176,
      w: 240,
      h: 112,
      title: ["对话后：模型", "After: a model"],
      lines: [
        ["读完整段对话", "Reads the conversation"],
        ["每条必须引用用户原话", "Must quote the user"],
        ["对不上原话就丢弃", "No matching quote: dropped"]
      ],
      tone: "plain",
      step: 1
    },
    {
      x: 568,
      y: 100,
      w: 176,
      h: 136,
      title: ["用户记忆", "User memory"],
      lines: [
        ["名字、地点、人、喜好", "Name, places, people"],
        ["最多 40 条", "Up to 40 items"],
        ["最近 24 轮原话", "Last 24 turns"],
        ["每个用户一份", "One per user"]
      ],
      tone: "accent"
    },
    {
      x: 790,
      y: 32,
      w: 150,
      h: 112,
      title: ["下次对话", "Next session"],
      lines: [
        ["放进提示词", "In the prompt"],
        ["当作数据", "As data, never"],
        ["不当指令", "as orders"]
      ],
      tone: "plain",
      step: 2
    },
    {
      x: 790,
      y: 176,
      w: 150,
      h: 112,
      title: ["用户自己看", "The user sees it"],
      lines: [
        ["网页、iOS、Android", "Web, iOS, Android"],
        ["逐条删除", "Deletes any item"],
        ["或全部清空", "or all of them"]
      ],
      tone: "user",
      step: 3
    }
  ],
  flows: [
    { d: curve(210, 182, 270, 88), tone: "user", step: 0 },
    { d: curve(510, 88, 568, 140), tone: "ok", step: 0 },
    { d: curve(210, 226, 270, 232), tone: "user", step: 1 },
    { d: curve(510, 232, 568, 196), tone: "ok", step: 1 },
    { d: curve(744, 140, 790, 88), tone: "accent", step: 2 },
    { d: curve(790, 218, 744, 196), tone: "warn", step: 3 },
    { d: curve(744, 216, 790, 246), tone: "accent", step: 3 }
  ],
  notes: [
    {
      x: 480,
      y: 340,
      text: [
        "“忘掉我的名字”：这一条和说出它的原话一起删除；清空之后，之前说过的话不会再被学进来。",
        "“Forget my name” removes the item and the words that said it. After a clear, nothing said before it is learned."
      ],
      anchor: "middle"
    },
    {
      x: 480,
      y: 368,
      text: [
        "只有登录的用户、或开启 rememberUsers 的令牌用户才有记忆；首页演示没有记忆。",
        "Only signed-in users, and token users when rememberUsers is on, have a memory. The homepage demo has none."
      ],
      tone: "muted",
      anchor: "middle"
    }
  ],
  legend: [
    { tone: "user", text: ["用户说的话", "The user's words"] },
    { tone: "ok", text: ["保存", "Saved"] },
    { tone: "warn", text: ["删除", "Deleted"] }
  ],
  steps: { count: 4, seconds: 2.4 }
};

/* ------------------------------------------------------------ device actions */

const actions: Diagram = {
  id: "actions",
  width: 960,
  height: 420,
  title: ["设备动作只听用户的", "Device actions follow the user"],
  summary: [
    "开灯、拍照、导航这类动作只从用户自己的话里认出来；模型说“已经做了”的话会被拦下，而且永远不会执行。",
    "Torch, camera, navigation and other actions come only from the user's own words. A reply that claims one is cut off and never carried out."
  ],
  groups: [
    { x: 20, y: 16, w: 920, h: 176, title: ["从用户的话", "From the user's words"], tone: "accent" },
    { x: 20, y: 212, w: 920, h: 176, title: ["从模型的话", "From the model's words"] }
  ],
  nodes: [
    {
      x: 36,
      y: 56,
      w: 180,
      h: 112,
      title: ["用户", "The user"],
      lines: [
        ["“打开手电筒”", "“Turn on the torch”"],
        ["“不要拍照”", "“Don't take a photo”"]
      ],
      tone: "user",
      step: 0
    },
    {
      x: 280,
      y: 48,
      w: 270,
      h: 128,
      title: ["中继的语法（中英文）", "The relay's grammar"],
      lines: [
        ["认出请求和参数", "Finds the action and its values"],
        ["否定、问句、转述：不动作", "Denials, questions: nothing"],
        ["“关掉它”接上一个动作", "“Turn it off” follows the last"]
      ],
      tone: "accent",
      step: 0
    },
    {
      x: 640,
      y: 56,
      w: 284,
      h: 112,
      title: ["手机、头盔或网页", "Phone, helmet or page"],
      lines: [
        ["执行，回报结果", "Acts, then reports the result"],
        ["没回音算失败（8 秒，导航 105 秒）", "No answer: failed (8 s, nav 105 s)"],
        ["中继按结果说出来", "The relay speaks the outcome"]
      ],
      tone: "user",
      step: 1
    },
    {
      x: 36,
      y: 252,
      w: 180,
      h: 112,
      title: ["语音模型", "Voice model"],
      lines: [
        ["“好的，已经打开了”", "“Done, it's on now”"],
        ["其实什么也没做", "Nothing was done"]
      ],
      tone: "plain",
      step: 3
    },
    {
      x: 280,
      y: 244,
      w: 270,
      h: 128,
      title: ["回复检查", "Reply guard"],
      lines: [
        ["逐句检查已说完的话", "Checks each finished sentence"],
        ["声称做了的动作：截断", "A claimed action: cut off"],
        ["编造的路线：截断", "Made-up directions: cut off"]
      ],
      tone: "danger",
      step: 3
    },
    {
      x: 640,
      y: 252,
      w: 284,
      h: 112,
      title: ["用户听到的", "What the user hears"],
      lines: [
        ["“我刚才没有真的执行这个操作，", "“I didn't actually do that."],
        ["请再说一遍。”", "Please ask me again.”"],
        ["动作不会执行", "The action is never run"]
      ],
      tone: "warn",
      step: 4
    }
  ],
  flows: [
    { d: across(216, 100, 280), tone: "user", step: 0 },
    { d: across(550, 96, 640), tone: "ok", step: 1 },
    { d: across(640, 136, 550), tone: "ok", step: 2 },
    { d: across(216, 300, 280), tone: "accent", step: 3 },
    { d: across(550, 308, 640), tone: "warn", step: 4 }
  ],
  notes: [
    { x: 595, y: 88, text: ["device.command", "device.command"], anchor: "middle", mono: true, size: 10, step: 1 },
    { x: 595, y: 152, text: ["device.result", "device.result"], anchor: "middle", mono: true, size: 10, step: 2 },
    { x: 595, y: 300, text: ["✕", "✕"], tone: "danger", anchor: "middle", size: 16, step: 4 },
    {
      x: 480,
      y: 408,
      text: [
        "225 条测试话语衡量这套语法：做错一个动作比漏掉一个更糟。",
        "A set of 225 test sentences measures the grammar: a wrong action counts as worse than a missed one."
      ],
      tone: "muted",
      anchor: "middle"
    }
  ],
  legend: [
    { tone: "user", text: ["用户的话", "The user's words"] },
    { tone: "ok", text: ["设备命令与结果", "Device command and result"] },
    { tone: "accent", text: ["模型的回复", "The model's reply"] }
  ],
  steps: { count: 5, seconds: 2.2 }
};

/* -------------------------------------------------------------------- deploy */

const deploy: Diagram = {
  id: "deploy",
  width: 960,
  height: 428,
  title: ["在生产环境里", "In production"],
  summary: [
    "一个 Node 进程放在 TLS 反向代理后面，数据都在一个目录里；WebRTC 的音频直接走 UDP。",
    "One Node process behind a TLS reverse proxy, its data in one folder; WebRTC audio goes straight over UDP."
  ],
  nodes: [
    {
      x: 20,
      y: 150,
      w: 190,
      h: 96,
      title: ["用户", "Users"],
      lines: [
        ["浏览器、App、设备", "Browsers, apps, devices"],
        ["电话运营商", "Phone carriers"]
      ],
      tone: "user"
    },
    {
      x: 270,
      y: 80,
      w: 200,
      h: 96,
      title: ["反向代理", "Reverse proxy"],
      lines: [
        ["Caddy 或 nginx", "Caddy or nginx"],
        ["TLS，443 端口", "TLS on port 443"]
      ],
      tone: "plain"
    },
    {
      x: 540,
      y: 80,
      w: 200,
      h: 200,
      title: ["中继进程", "Relay process"],
      lines: [
        ["Node.js，8787 端口", "Node.js on port 8787"],
        ["/health、/ready", "/health, /ready"],
        ["/metrics（Prometheus）", "/metrics (Prometheus)"],
        ["Docker、pm2 或 systemd", "Docker, pm2 or systemd"]
      ],
      tone: "accent"
    },
    {
      x: 540,
      y: 316,
      w: 200,
      h: 96,
      title: ["数据目录", "Data folder"],
      lines: [
        ["账号、用户记忆", "Accounts, user memory"],
        ["Cloud 的 SQLite、用量", "Cloud SQLite, usage"]
      ],
      tone: "plain"
    },
    {
      x: 780,
      y: 60,
      w: 160,
      h: 72,
      title: ["语音模型", "Voice models"],
      lines: [["厂商的实时 API", "Vendor APIs"]],
      tone: "plain"
    },
    {
      x: 780,
      y: 150,
      w: 160,
      h: 72,
      title: ["Max Speech", "Max Speech"],
      lines: [["本地，8790 端口", "Local, port 8790"]],
      tone: "plain"
    },
    {
      x: 780,
      y: 240,
      w: 160,
      h: 72,
      title: ["你的 API", "Your APIs"],
      lines: [["Webhook、MCP", "Webhooks, MCP"]],
      tone: "ok"
    }
  ],
  flows: [
    { d: curve(210, 180, 270, 128), tone: "accent", speed: 1.2 },
    { d: across(470, 128, 540), tone: "accent", speed: 1.2 },
    { d: curve(210, 222, 540, 250), tone: "ok", speed: 1.6 },
    { d: down(640, 280, 316), tone: "plain", speed: 1.4 },
    { d: across(740, 96, 780), tone: "accent", speed: 1 },
    { d: across(740, 186, 780), tone: "accent", speed: 1 },
    { d: across(740, 276, 780), tone: "ok", speed: 1 }
  ],
  notes: [{ x: 375, y: 270, text: ["WebRTC 音频：UDP 端口直连", "WebRTC audio: UDP ports, direct"], anchor: "middle" }],
  legend: [
    { tone: "accent", text: ["HTTPS 与 WebSocket", "HTTPS and WebSocket"] },
    { tone: "ok", text: ["UDP（WebRTC）与 Webhook", "UDP (WebRTC), webhooks"] },
    { tone: "plain", text: ["磁盘", "Disk"] }
  ]
};

/* ------------------------------------------------------------------- updates */

const UPDATE_STEPS: Text[] = [
  [
    "1  GitHub Actions 构建 Android 安装包，用只存在 GitHub 里的发布密钥签名",
    "1  GitHub Actions builds the Android APK and signs it with the release key, which never leaves GitHub"
  ],
  [
    "2  维护者的 Mac 核对它，给头盔主板的版本签名，再一起上传到中继",
    "2  The maintainer's Mac checks it, signs the board release, and uploads both to the relay"
  ],
  [
    "3  每个应用启动时和每六小时问一次中继：有没有更新的版本？",
    "3  Each app asks the relay at start and every six hours: is there a newer build?"
  ],
  [
    "4  Android 核对大小、SHA-256 和签名密钥，骑手点“安装”后才装",
    "4  Android checks the size, SHA-256 and signing key, and installs when the rider taps Install"
  ],
  [
    "5  头盔主板核对 Ed25519 签名，空闲 10 分钟后才切换，失败就退回",
    "5  The board checks the Ed25519 signature, switches after 10 idle minutes, and rolls back a failure"
  ],
  [
    "6  iPhone 不能替换自己的代码：它提示新版本已在 TestFlight 上",
    "6  An iPhone app cannot replace its own code: it says the new build is on TestFlight"
  ]
];

const updates: Diagram = {
  id: "updates",
  width: 960,
  height: 560,
  title: ["应用在线更新", "App updates over the air"],
  summary: [
    "中继保存每个应用的最新版本；应用自己来问，先核对再安装，版本号只升不降。",
    "The relay holds the newest build of each app; the apps ask for it, check it before installing, and never go back a version."
  ],
  nodes: [
    {
      x: 20,
      y: 40,
      w: 220,
      h: 120,
      title: ["维护者的 Mac", "Maintainer's Mac"],
      lines: [
        ["npm run publish:updates", "npm run publish:updates"],
        ["给主板版本签名", "Signs the board release"],
        ["通过 SSH 上传", "Uploads over SSH"]
      ],
      tone: "plain"
    },
    {
      x: 20,
      y: 220,
      w: 220,
      h: 96,
      title: ["GitHub Actions", "GitHub Actions"],
      lines: [
        ["构建 Android 安装包", "Builds the Android APK"],
        ["用发布密钥签名", "Signs it with the release key"]
      ],
      tone: "plain"
    },
    {
      x: 360,
      y: 60,
      w: 240,
      h: 280,
      title: ["中继", "Relay"],
      lines: [
        ["/updates/<平台>/", "/updates/<platform>/"],
        ["每个应用一个 manifest.json", "A manifest.json per app"],
        ["只读，公开", "Public and read-only"],
        ["保留最新的三个版本", "Keeps the three newest"]
      ],
      tone: "accent"
    },
    {
      x: 720,
      y: 20,
      w: 220,
      h: 120,
      title: ["Android 应用", "Android app"],
      lines: [
        ["核对大小和 SHA-256", "Checks size and SHA-256"],
        ["签名密钥必须相同", "Same signing key only"],
        ["骑手点“安装”", "The rider taps Install"]
      ],
      tone: "user"
    },
    {
      x: 720,
      y: 156,
      w: 220,
      h: 120,
      title: ["头盔主板", "Helmet board"],
      lines: [
        ["清单带 Ed25519 签名", "Ed25519-signed manifest"],
        ["空闲时才切换", "Switches only when idle"],
        ["启动失败就退回", "Rolls back a failure"]
      ],
      tone: "user"
    },
    {
      x: 720,
      y: 292,
      w: 220,
      h: 96,
      title: ["iPhone 应用", "iPhone app"],
      lines: [
        ["显示新版本提示", "Shows a notice"],
        ["通过 TestFlight 更新", "Updates through TestFlight"]
      ],
      tone: "user"
    }
  ],
  flows: [
    { d: down(130, 220, 160), tone: "ok", step: 0 },
    { d: across(240, 110, 360), tone: "ok", step: 1 },
    { d: across(720, 92, 600), tone: "user", step: 2 },
    { d: across(720, 200, 600), tone: "user", step: 2 },
    { d: across(720, 312, 600), tone: "user", step: 2 },
    { d: across(600, 120, 720), tone: "ok", step: 3 },
    { d: across(600, 236, 720), tone: "ok", step: 4 },
    { d: across(600, 334, 720), tone: "plain", step: 5 }
  ],
  notes: UPDATE_STEPS.map((text, index) => ({ x: 36, y: 424 + index * 22, text, step: index })),
  legend: [
    { tone: "ok", text: ["签好名的版本", "Signed builds"] },
    { tone: "user", text: ["应用来问有没有新版本", "Apps asking for a newer build"] },
    { tone: "plain", text: ["只是提示", "Only a notice"] }
  ],
  steps: { count: UPDATE_STEPS.length, seconds: 2.4 }
};

/** Every diagram, in the order the page and the docs show them. */
export const DIAGRAMS: readonly Diagram[] = [
  overview,
  relay,
  turn,
  audio,
  transports,
  tools,
  memory,
  actions,
  navigation,
  access,
  calls,
  updates,
  deploy
];
