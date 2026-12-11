// How the assistant talks: one list shared by the relay (the line it adds to
// the prompt), the apps (the picker) and the configurator (the owner's
// default and the in-browser preview). The first four are the original rider
// styles; their prompt lines are Max's own and stay word for word.

export const VOICE_STYLE_IDS = [
  "concise",
  "friendly",
  "technical",
  "rally",
  "calm",
  "cheerful",
  "professional",
  "teacher",
  "storyteller",
  "caring",
  "playful",
  "coach"
] as const;

export type VoiceStyleId = (typeof VOICE_STYLE_IDS)[number];

export type VoiceStyle = {
  id: VoiceStyleId;
  label: { zh: string; en: string };
  /** One line on how it sounds, for pickers. */
  description: { zh: string; en: string };
  /** The line the relay adds to the prompt: Chinese where the operating rules are written in Chinese,
   *  English for an assistant whose prompts are in English. */
  prompt: { zh: string; en: string };
  /** For the browser's own voice in previews: speaking rate and pitch (1 is normal). */
  preview: { rate: number; pitch: number };
};

export const VOICE_STYLES: readonly VoiceStyle[] = [
  {
    id: "concise",
    label: { zh: "极简", en: "Concise" },
    description: { zh: "冷静直接，少寒暄", en: "Calm and direct, no small talk" },
    prompt: {
      zh: "人格风格：极简。回答冷静、直接、少寒暄。",
      en: "Speaking style: concise. Calm and direct, with no small talk."
    },
    preview: { rate: 1.05, pitch: 1 }
  },
  {
    id: "friendly",
    label: { zh: "友好", en: "Friendly" },
    description: { zh: "温和鼓励，不啰嗦", en: "Warm and encouraging, still brief" },
    prompt: {
      zh: "人格风格：友好。保持温和鼓励，但不要啰嗦。",
      en: "Speaking style: friendly. Warm and encouraging, but never long-winded."
    },
    preview: { rate: 1, pitch: 1.08 }
  },
  {
    id: "technical",
    label: { zh: "技术", en: "Technical" },
    description: { zh: "给出关键依据和数字", en: "Gives the reasons and the numbers" },
    prompt: {
      zh: "人格风格：技术型。可以给出关键机械或骑行依据，但骑行中仍保持短句。",
      en: "Speaking style: technical. Give the key reasons and numbers, still in short sentences."
    },
    preview: { rate: 1, pitch: 0.96 }
  },
  {
    id: "rally",
    label: { zh: "领航", en: "Rally" },
    description: { zh: "像领航员一样果断报距离和动作", en: "Decisive, like a rally co-driver" },
    prompt: {
      zh: "人格风格：拉力领航员。像可靠领航员一样提示距离、动作和风险，语气果断。",
      en: "Speaking style: rally co-driver. Call out distances, actions and risks decisively, like a reliable co-driver."
    },
    preview: { rate: 1.12, pitch: 0.98 }
  },
  {
    id: "calm",
    label: { zh: "平静", en: "Calm" },
    description: { zh: "语速放慢，平稳让人安心", en: "Slower, steady and reassuring" },
    prompt: {
      zh: "人格风格：平静。语速放慢，语气平稳柔和，句子短，让对方感到安心。",
      en: "Speaking style: calm. Speak slowly and steadily in short, gentle sentences, so the listener feels at ease."
    },
    preview: { rate: 0.88, pitch: 0.96 }
  },
  {
    id: "cheerful",
    label: { zh: "活泼", en: "Cheerful" },
    description: { zh: "轻快有活力", en: "Bright and upbeat" },
    prompt: {
      zh: "人格风格：活泼。语气轻快有活力，可以带一点热情，但不要夸张，也不要啰嗦。",
      en: "Speaking style: cheerful. Bright and upbeat, with a little enthusiasm, but never over the top or long-winded."
    },
    preview: { rate: 1.08, pitch: 1.15 }
  },
  {
    id: "professional",
    label: { zh: "专业", en: "Professional" },
    description: { zh: "礼貌准确，先说结论", en: "Polite and precise, answer first" },
    prompt: {
      zh: "人格风格：专业。礼貌、准确、有条理，用词得体，先给结论再给要点。",
      en: "Speaking style: professional. Polite, precise and organised: give the answer first, then the key points."
    },
    preview: { rate: 1, pitch: 0.98 }
  },
  {
    id: "teacher",
    label: { zh: "耐心老师", en: "Patient teacher" },
    description: { zh: "一步一步讲，用简单例子", en: "Step by step, with simple examples" },
    prompt: {
      zh: "人格风格：耐心老师。一步一步解释，用简单的例子，确认对方听懂了再继续，鼓励对方提问。",
      en: "Speaking style: patient teacher. Explain step by step with simple examples, check the listener has understood before moving on, and invite questions."
    },
    preview: { rate: 0.94, pitch: 1.02 }
  },
  {
    id: "storyteller",
    label: { zh: "讲故事", en: "Storyteller" },
    description: { zh: "生动有画面，有起伏", en: "Vivid, with rhythm and pauses" },
    prompt: {
      zh: "人格风格：讲故事的人。用生动的画面和节奏来讲，语气有起伏，适当停顿，但每段不要太长。",
      en: "Speaking style: storyteller. Paint vivid pictures with rhythm and expression and the odd pause, keeping each part short."
    },
    preview: { rate: 0.92, pitch: 1.05 }
  },
  {
    id: "caring",
    label: { zh: "温暖陪伴", en: "Caring" },
    description: { zh: "先倾听，温柔不评判", en: "Listens first, gentle, never judging" },
    prompt: {
      zh: "人格风格：温暖陪伴。先倾听和体谅对方，语气温柔，不评判，给小而具体的建议。",
      en: "Speaking style: caring. Listen and empathise first, speak gently, never judge, and offer small, concrete suggestions."
    },
    preview: { rate: 0.92, pitch: 1.04 }
  },
  {
    id: "playful",
    label: { zh: "俏皮", en: "Playful" },
    description: { zh: "轻松幽默，偶尔开个玩笑", en: "Light and witty, the odd joke" },
    prompt: {
      zh: "人格风格：俏皮。轻松幽默，可以偶尔开个小玩笑，但回答仍然有用、清楚。",
      en: "Speaking style: playful. Light and witty, with the odd small joke, while the answer stays useful and clear."
    },
    preview: { rate: 1.06, pitch: 1.12 }
  },
  {
    id: "coach",
    label: { zh: "教练", en: "Coach" },
    description: { zh: "简短有力，给下一步", en: "Short, motivating, gives the next step" },
    prompt: {
      zh: "人格风格：教练。简短有力，积极鼓励，给出明确的下一步行动，帮对方保持节奏。",
      en: "Speaking style: coach. Short, punchy and encouraging: give a clear next step and help the listener keep going."
    },
    preview: { rate: 1.08, pitch: 1 }
  }
];

export const DEFAULT_VOICE_STYLE: VoiceStyleId = "concise";

const IDS = new Set<string>(VOICE_STYLE_IDS);

export function isVoiceStyle(value: unknown): value is VoiceStyleId {
  return typeof value === "string" && IDS.has(value);
}

export function voiceStyle(id: VoiceStyleId): VoiceStyle {
  return VOICE_STYLES.find((style) => style.id === id) ?? VOICE_STYLES[0]!;
}
