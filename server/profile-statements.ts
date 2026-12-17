// What a user says about themselves in so many words, read without a model.
//
// "我叫小明", "my home is at 12 Main Street", "forget my name". Each phrasing is
// matched against its whole clause, from the first word to the last, so what
// is not a plain statement of the user's own is never matched at all: a
// question, a negation, the past or the future, a guess, something about
// somebody else, an order ("call me back"). A wrongly saved name or home is
// worse than none, so anything doubtful returns nothing and the conversation
// goes on as before. The model that reads conversations afterwards
// (profile-learning.ts) is where recall comes from, not here.

import type { ProfileKind } from "../shared/profile";

export type ProfileChange =
  | { type: "upsert"; kind: ProfileKind; label?: string; value: string; said: string }
  /** Forgets what the user said about one thing: their name, or their home or work. */
  | { type: "forget"; kind: ProfileKind; label?: string }
  /** "Forget what I just said": the latest thing saved from this conversation. */
  | { type: "forgetLatest" }
  /** "Forget everything about me": the profile, not the conversation turns. */
  | { type: "forgetAll" };

export const MAX_PROFILE_VALUE_CHARS = 120;
export const MAX_PROFILE_LABEL_CHARS = 40;
export const MAX_PROFILE_SAID_CHARS = 240;
const MAX_NAME_CHARS = 12;
const MAX_CHANGES_PER_TURN = 6;
const MAX_TURN_CHARS = 500;

/** Text as the rider said it: no control characters, one space between words, cut to a length. */
export function cleanText(value: unknown, maxChars = MAX_TURN_CHARS): string {
  if (typeof value !== "string") return "";
  // NFC preserves rider-facing punctuation and wording. NFKC is appropriate
  // for usernames, but turns Chinese `，` into ASCII `,` and changes the
  // remembered transcript the agent sees.
  const clean = value
    .normalize("NFC")
    .split("")
    .map((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127 ? " " : character;
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  return [...clean].slice(0, maxChars).join("");
}

const length = (text: string) => [...text].length;

// ---------------------------------------------------------------------------
// "Remember …" and the words around a statement

const WAKE_WORD =
  /^(?:(?:hey|hi|hello|ok|okay|yo)[\s,，]+)?max\b[\s,，:：.!！?？-]*|^(?:麦克斯|马克思)[\s,，:：.!！?？-]*/iu;

const REMEMBER_PATTERNS = [
  /^(?:please\s+)?remember(?:\s+that)?[\s,，:：-]+(.+)$/iu,
  /^(?:please\s+)?(?:do\s+not|don't)\s+forget(?:\s+that)?[\s,，:：-]+(.+)$/iu,
  /^(?:(?:请|请你|你要)\s*)?记住[\s,，:：-]*(.+)$/u,
  /^(?:(?:请|请你)\s*)?别忘(?:了|记得)?[\s,，:：-]*(.+)$/u
];

function withoutWakeWord(text: string): string {
  return text.replace(WAKE_WORD, "").trim();
}

/** What follows "remember" / "记住", or "" when the text does not start that way. */
function afterRemember(text: string): string {
  for (const pattern of REMEMBER_PATTERNS) {
    const inner = cleanText(pattern.exec(text)?.[1], MAX_PROFILE_SAID_CHARS);
    if (inner) return inner;
  }
  return "";
}

/**
 * Pulls only facts the rider explicitly asked Max to remember. General turns
 * remain available in the bounded dialogue window, while these pinned items
 * survive that window without guessing which personal details are important.
 */
export function extractExplicitMemoryFact(value: unknown): string {
  const text = cleanText(value, MAX_TURN_CHARS);
  const fact = text ? afterRemember(withoutWakeWord(text)) : "";
  return BARE_THING.test(fact) ? "" : fact;
}

/** A thing named with nothing said about it: "别忘了我的名字" asks Max to keep what it knows, and is no note. */
const BARE_THING =
  /^(?:(?:我的?|我们的?)\s*(?:名字|姓名|生日|地址|住址|家|家的地址|公司|单位|工作|电话|电话号码|手机号|车|车牌)|(?:my|our)\s+(?:name|birthday|address|home|home address|house|work|office|job|phone number|number|car|plate)|me|我)[\s。.!！]*$/iu;

/** Words that open a sentence without being part of it: "对了，我叫…", "Hi, my name is…". */
const FILLER =
  /^(?:(?:你好|您好|嗨|哈喽|喂|嘿)[\s,，、]*|(?:对了|嗯+|哦+|噢|呃|额|好的|好吧|好|行|那个|那么|就是|其实|顺便说一下|顺便|告诉你|跟你说|我跟你说|我告诉你|请问|那|所以|然后|还有|另外|而且)[\s,，、]+|(?:hi|hello|hey|oh|ok|okay|so|well|yeah|yes|um|uh|and|also|then|by the way|btw|actually|just|please|anyway)[\s,，]+)/iu;

/** The same words with no space after, which Chinese does not need. */
const FILLER_JOINED =
  /^(?:对了|嗯+|哦+|好的|其实|顺便|那个|就是|然后|还有|另外|请问)(?=我|叫我|你可以|你就?叫我|现在|目前)/u;

function stripOpening(text: string): string {
  let current = text.trim();
  for (let round = 0; round < 5; round += 1) {
    const next = withoutWakeWord(current).replace(FILLER, "").replace(FILLER_JOINED, "").trim();
    if (next === current) break;
    current = next;
  }
  return current;
}

// ---------------------------------------------------------------------------
// Which text is not a plain statement

const QUESTION =
  /[?？]|吗|嘛|么|呢|什么|啥|哪|谁|几|多少|怎么|为什么|是不是|对不对|有没有|能不能|可不可以|\b(?:what|what's|whats|where|where's|who|whom|whose|which|when|why|how|do you|did you|can you|could you|would you|will you|are you|is it|do i|am i|is my|are my|does)\b/iu;

/** What is imagined or an example, not what is so. */
const HYPOTHETICAL =
  /如果|假如|假设|比如|例如|万一|要是|\b(?:if|suppose|imagine|hypothetically|for example|for instance|what if|let's say)\b/iu;

/** A guess, or a doubt. */
const HEDGE =
  /我觉得|我猜|我想应该|大概|大约|好像|可能|应该|也许|似乎|估计|不确定|记不清|不太记得|\b(?:i think|i guess|i believe|i suppose|maybe|probably|perhaps|not sure|might)\b/iu;

/** Somebody quoted, or read out: not the user's own statement. */
const QUOTED = /[“”"「」『』]/u;

/** A change of mind inside the same breath: which of the two was meant is not known. */
const CORRECTION =
  /不对|不是|说错|错了|哦不|算了|其实|更正|改成|撤回|重新说|\b(?:actually|no wait|wait no|sorry|i mean|scratch that|never ?mind|rather|not|isn't|wasn't|no longer)\b|n['’]t\b/iu;

// ---------------------------------------------------------------------------
// Clauses

/** What can start a new statement or an order, after a comma: the text is cut there. */
const NEW_CLAUSE = [
  "我",
  "你",
  "您",
  "叫我",
  "忘",
  "删",
  "别记",
  "不要记",
  "导航",
  "带我",
  "送我",
  "帮我",
  "给我",
  "告诉我",
  "播放",
  "打开",
  "关闭",
  "开启",
  "停止",
  "暂停",
  "请",
  "麻烦",
  "对了",
  "顺便",
  "还有",
  "另外",
  "然后",
  "所以",
  "现在",
  "目前",
  "而且",
  "并且",
  String.raw`i\b`,
  String.raw`i['’]`,
  String.raw`my\b`,
  String.raw`you\b`,
  String.raw`call me\b`,
  String.raw`forget\b`,
  String.raw`please\b`,
  String.raw`navigate\b`,
  String.raw`take me\b`,
  String.raw`play\b`,
  String.raw`open\b`,
  String.raw`turn\b`,
  String.raw`start\b`,
  String.raw`stop\b`,
  String.raw`call\b`,
  String.raw`remind\b`,
  String.raw`tell\b`,
  String.raw`show\b`,
  String.raw`give\b`,
  String.raw`can\b`,
  String.raw`could\b`,
  String.raw`also\b`,
  String.raw`work\b`,
  String.raw`live\b`,
  String.raw`now\b`,
  String.raw`so\b`,
  String.raw`btw\b`,
  String.raw`by the way\b`,
  String.raw`what\b`,
  String.raw`how\b`
].join("|");

const CLAUSE_SPLIT = new RegExp(`(?:[，,、]\\s*|\\s+(?:and|then|but)\\s+|\\.\\s+)(?=${NEW_CLAUSE})`, "iu");

type Clause = { text: string; question: boolean };

function clausesOf(text: string): Clause[] {
  const out: Clause[] = [];
  for (const sentence of text.match(/[^。！？!?；;\n]+[。！？!?；;\n]*/gu) ?? []) {
    const body = sentence
      .replace(/[。！？!?；;\n]+$/u, "")
      .replace(/[.\s]+$/u, "")
      .trim();
    if (!body || HYPOTHETICAL.test(body) || HEDGE.test(body)) continue;
    const askedAloud = /[?？]/u.test(sentence);
    const parts = body
      .split(CLAUSE_SPLIT)
      .map((part) => part.trim())
      .filter(Boolean);
    parts.forEach((part, index) => out.push({ text: part, question: askedAloud && index === parts.length - 1 }));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Names

const LATIN_NAME = /^[A-Za-z][A-Za-z'’.-]*(?: [A-Za-z][A-Za-z'’.-]*){0,2}$/u;
const CJK_NAME = /^[一-鿿]{2,6}$/u;
/** A character a name does not have, or a word that makes the rest something else. */
const NOT_IN_CJK_NAME =
  /[你我他她它们您咱吗吧呢啊嘛么什谁哪不没别要想会能可是在有去走回到给帮让把被看说听等拿买打带送接找写读做当算吃喝睡玩起醒关了的和与跟及或但而就也都还又再很太最真好行个]/u;
const NOT_A_NAME_CJK =
  /下车|上车|到站|到了|睡觉|吃饭|起床|下去|爸爸|妈妈|爷爷|奶奶|外公|外婆|姥姥|姥爷|哥哥|姐姐|弟弟|妹妹|老公|老婆|宝宝|宝贝|起来|出来|过来|回来|下来|上来|进来|开会|开门|开灯|开车|关灯|关门|上班|下班|上学|放学|出发|出门|回家|回去|一声|一下|一遍|一会|一起|一次|明天|今天|待会|等会|马上|现在|早点|晚点|外卖|出租|滴滴|专车|快车|代驾|救护|救援|拖车|警察|客服|师傅|司机|医生|大夫|服务|帮手|朋友|孩子|大家|别人|人家|自己|本人/u;
const NOT_A_NAME_WORDS = new Set(
  (
    "a an the you your yours me my mine him his her hers it its us we our them they their this that these those here there " +
    "i i'm im is am are was were be been do does did have has had will would can could should may might must shall " +
    "and or but so if then than when while where what who whom which why how because since until after before again once " +
    "at on in to of for from by with without about into onto out off up down over under back later soon now today tonight " +
    "tomorrow yesterday tomorrow morning evening night anytime sometime whenever whatever whoever never always maybe " +
    "please thanks thank sorry yes no not ok okay fine sure right well just only also very too much more some any all " +
    "first last next another other same such like crazy stupid dumb names name nothing anything something everything " +
    "asap secret private unknown classified confidential hidden anonymous taxi cab uber lyft ambulance police doctor home work office sir madam maam mister miss"
  ).split(" ")
);

// Polite endings after a name ("就行了", "吧"…), stripped as a run from the end. A regular expression of these
// alternatives under `+` overlaps ("就行了" or "就行" + "了") and backtracks exponentially on hostile input, so
// stripTrailingRun finds the same longest run in linear time.
const NAME_TAIL_ZH = [
  "就行了",
  "就行",
  "就好了",
  "就好",
  "就可以了",
  "就可以",
  "可以了",
  "都行",
  "都可以",
  "也行",
  "就是了",
  "就这样",
  "吧",
  "啊",
  "呀",
  "哦",
  "哈",
  "啦",
  "了",
  "呢"
];

/** Removes the longest suffix of `text` made only of `pieces`, the way `(?:a|b|…)+$` would. */
function stripTrailingRun(text: string, pieces: readonly string[]): string {
  // ends[i] is true when text.slice(i) splits into pieces; the smallest such i (below length) starts the run.
  const ends = new Array<boolean>(text.length + 1).fill(false);
  ends[text.length] = true;
  let start = text.length;
  for (let i = text.length - 1; i >= 0; i--) {
    ends[i] = pieces.some((piece) => ends[i + piece.length] === true && text.startsWith(piece, i));
    if (ends[i]) start = i;
  }
  return text.slice(0, start);
}

function trimNameTail(raw: string): string {
  return stripTrailingRun(raw, NAME_TAIL_ZH)
    .replace(/(?:\s+(?:for short|please|thanks|thank you|if you like|if you want|ok|okay|for now|then))+$/iu, "")
    .replace(/[\s.,!！。]+$/u, "")
    .trim();
}

/** The name in what follows "my name is" and the like, or undefined when what follows is not a name. */
function nameOf(raw: string, options: { needsCapital: boolean }): string | undefined {
  const comma = raw.search(/[，,、]/u);
  if (comma >= 0 && CORRECTION.test(raw.slice(comma))) return undefined;
  const name = trimNameTail(comma >= 0 ? raw.slice(0, comma) : raw);
  if (!name || length(name) > MAX_NAME_CHARS || CORRECTION.test(name)) return undefined;
  // "我叫张三来" is an order to someone; no name ends that way.
  if (/[来去]$|一下$/u.test(name)) return undefined;
  if (CJK_NAME.test(name)) return NOT_IN_CJK_NAME.test(name) || NOT_A_NAME_CJK.test(name) ? undefined : name;
  if (!LATIN_NAME.test(name) || length(name) < 2) return undefined;
  const words = name.split(" ");
  if (words.some((word) => NOT_A_NAME_WORDS.has(word.toLowerCase().replace(/[.’]/gu, "'").replace(/\.$/u, "")))) {
    return undefined;
  }
  if (options.needsCapital && words.some((word) => !/^\p{Lu}/u.test(word))) return undefined;
  return name;
}

// ---------------------------------------------------------------------------
// Places

const HOME = "home";
const WORK = "work";

const HOME_WORDS = new Set(["home", "house", "my home", "my house", "家", "我家", "家里", "家庭", "住处", "家的地址"]);
const WORK_WORDS = new Set([
  "work",
  "office",
  "workplace",
  "the office",
  "my office",
  "my work",
  "公司",
  "我的公司",
  "我公司",
  "单位",
  "办公室",
  "上班",
  "上班的地方",
  "工作",
  "工作地点"
]);

/** One way to write a place's label: "Home", "我家" and "my house" are all "home". */
export function normalizePlaceLabel(label: unknown): string {
  if (typeof label !== "string") return "";
  const said = label.normalize("NFKC").toLowerCase().replace(/[’‘`]/gu, "'").replace(/\s+/gu, " ").trim();
  if (HOME_WORDS.has(said)) return HOME;
  if (WORK_WORDS.has(said)) return WORK;
  // "take me to the gym" is the gym the user saved as "my gym is at…".
  const text = said.replace(/^(?:the|my|our) (?=\S)/u, "");
  if (HOME_WORDS.has(text)) return HOME;
  if (WORK_WORDS.has(text)) return WORK;
  return text;
}

const GENERIC_PLACE = new Set(
  (
    "家 家里 公司 单位 办公室 学校 这里 这儿 那里 那儿 附近 这边 那边 外面 外地 国外 国内 本地 当地 市区 郊区 城里 城外 农村 乡下 " +
    "路上 楼上 楼下 对面 旁边 隔壁"
  ).split(" ")
);
const NOT_A_COMPANY = /(?:国企|私企|外企|民企|事业单位|机关|创业公司|小公司|大公司|私营企业|个体)$/u;
const NOT_A_PLACE_START =
  /^(?:这|那|哪|一家|一个|一间|一所|做|搞|招|裁|干|办|推|卖|生产|研发|进行|准备|筹|搬|装修|拆|整顿|发展|倒闭|破产|开(?!发区)|开着|骑着|开车|骑车|骑行|坐车|走路|赶|去|回|正在|靠|离|挨|紧挨|临近|邻近|漏|停电|停水|着火|失火|施工|被|很|太|特别|非常|挺|比较|真)/u;
const NOT_A_PLACE_END =
  /(?:的地方|的位置|的某个|附近|旁边|对面|隔壁|周边|一带|里面|里边|外面|楼上|楼下|里头|车上|车里|路上|船上|飞机上|火车上|高铁上|地铁上)$/u;
/** Something happening at the place, or at the user: "我家在吃饭", "我公司在放假". */
const VERB_INITIAL =
  /^(?:吃|睡|看|断|打|吵|加班|放假|下雨|下雪|休息|聊|玩|喝|学习|开会|生病|发烧|干活|修|洗|煮|烧|唱|跳|跑|哭|笑)/u;
const PLACE_SHAPE = /[路街区市省县镇村厦场园号楼心苑城湾道巷弄里站港桥院山河湖岛岸]|小区|大厦|广场|中心/u;
/** The user is saying how they live or work, not where. */
const NOT_A_CONFIDENCE = /保密|秘密|不告诉|不方便|不说|隐私|机密/u;
const A_TIME =
  /\b\d{1,2}(?::\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.)|o['’]clock|\b(?:noon|midnight)\b|[0-9一二三四五六七八九十两]点|早上|晚上|中午|下午|上午|凌晨/iu;
const FLOOR = /^[0-9一二三四五六七八九十]+(?:楼|层)$/u;
const TEMPORARY = /酒店|宾馆|旅馆|民宿|旅店|医院|\b(?:hotel|hostel|motel|airbnb|inn|hospital)\b/iu;
const NOT_A_PLACE_ZH =
  /但是|不过|可是|然而|因为|所以|的时候|时候|以前|曾经|过去|之前|从前|以后|之后|将来|将要|打算|准备|计划|下个月|下周|明天|后天|昨天|马上|即将|快要|不久|暂时|临时|搬家|搬到|搬去|搬走|租房|出差|旅游|旅行|度假|差不多|左右|不太|不想|不要|不住|不在|没有|没在|还没|还是|或者|导航|带我|送我|帮我|给我|告诉我|播放|打开|关闭|开启|停止|暂停|拨打|打电话|发消息|提醒|设置|查一下|查询|搜索|天气|上班|上学|上课|在.{1,15}工作/u;
const NOT_A_PLACE_EN = new Set(
  (
    "and but or because when while if since until though although however then so which that who where used will would going " +
    "moving plan planning about around maybe probably perhaps somewhere sometimes usually before after ago yesterday tomorrow " +
    "soon later next last not never no temporarily visiting staying vacation holiday trip travel traveling travelling here there " +
    "navigate navigation directions drive play open turn start stop call remind search tell show give take"
  ).split(" ")
);
const NOT_A_PLACE_EN_START =
  /^(?:a|an|the|my|your|our|his|her|their|this|that|these|those|some|any|no|near|next|close|far|around|between|behind|across|with|without|like|just|here|there)\b/iu;
const INDUSTRY = new Set(
  (
    "it hr pr tech finance sales marketing retail education healthcare construction software hospitality banking consulting " +
    "law medicine engineering insurance advertising media logistics manufacturing farming agriculture transport transportation " +
    "government security accounting design"
  ).split(" ")
);

/** The address or area in what the user said, or undefined when it is not one. */
function placeOf(raw: string): string | undefined {
  const value = raw
    .replace(/[\s，,、。.!！?？]+$/u, "")
    .replace(
      /(?:\s+(?:now|currently|nowadays|these days|at the moment|right now|please|thanks|thank you|though|for now|ok|okay))+$/iu,
      ""
    )
    .replace(/(?:(?<![酒网书茶氧])吧|[了啦啊呀哦哈呢嘛喔噢])+$/u, "")
    .replace(/[\s，,、。.!！?？]+$/u, "")
    .replace(/^[\s，,、]+/u, "");
  if (!value) return undefined;
  if (length(value) < 2 || length(value) > MAX_PROFILE_VALUE_CHARS) return undefined;
  if (CORRECTION.test(value) || QUESTION.test(value) || QUOTED.test(value)) return undefined;
  // "我住在北京的话", "我家地址是保密的": a condition or a secret, not an address.
  if (/(?:的话|的)$/u.test(value) || NOT_A_CONFIDENCE.test(value) || A_TIME.test(value)) return undefined;
  if (VERB_INITIAL.test(value) && !PLACE_SHAPE.test(value)) return undefined;
  if (GENERIC_PLACE.has(value) || FLOOR.test(value) || NOT_A_PLACE_START.test(value) || NOT_A_PLACE_END.test(value)) {
    return undefined;
  }
  if (NOT_A_COMPANY.test(value) || NOT_A_PLACE_ZH.test(value) || TEMPORARY.test(value)) return undefined;
  const words = value.toLowerCase().match(/[a-z']+/gu) ?? [];
  if (words.some((word) => NOT_A_PLACE_EN.has(word))) return undefined;
  if (NOT_A_PLACE_EN_START.test(value) || INDUSTRY.has(value.toLowerCase())) return undefined;
  // A Latin address or area has a capital or a number: "Shanghai", "12 Main Street". "home" and "marketing" have neither.
  if (!/[A-Z0-9一-鿿]/u.test(value)) return undefined;
  return value;
}

// ---------------------------------------------------------------------------
// Preferences

const NOT_MUSIC_ZH = /^(?:你|我|他|她|别|人|大家|着|到)|说话|讲话|唠叨|吵|骂|废话|抱怨|不|没/u;
const GENERIC_MUSIC = new Set([
  "音乐",
  "歌",
  "歌曲",
  "歌儿",
  "广播",
  "收音机",
  "东西",
  "whatever",
  "anything",
  "everything",
  "nothing",
  "something",
  "idk",
  "dunno",
  "stuff",
  "music",
  "songs",
  "radio",
  "it",
  "that",
  "this"
]);
const NOT_MUSIC_EN = new Set(
  "you him her them people me us my your while when if but and or not never because since to".split(" ")
);

function musicOf(raw: string): string | undefined {
  const value = raw
    .replace(/[\s，,、。.!！?？]+$/u, "")
    .replace(/[了啦啊呀哦哈吧呢嘛喔噢]+$/u, "")
    .replace(/(?:\s+(?:a lot|lately|these days|nowadays|please|thanks|though))+$/iu, "")
    .trim();
  if (length(value) < 2 || length(value) > MAX_PROFILE_VALUE_CHARS) return undefined;
  if (GENERIC_MUSIC.has(value.toLowerCase()) || NOT_MUSIC_ZH.test(value) || CORRECTION.test(value)) return undefined;
  if (QUESTION.test(value) || HYPOTHETICAL.test(value) || NOT_A_PLACE_ZH.test(value)) return undefined;
  const words = value.toLowerCase().match(/[a-z']+/gu) ?? [];
  if (words.some((word) => NOT_MUSIC_EN.has(word) || word === "while")) return undefined;
  return value;
}

// ---------------------------------------------------------------------------
// Statements

const PERSON_ZH = [
  "老婆",
  "妻子",
  "媳妇",
  "太太",
  "老公",
  "丈夫",
  "爱人",
  "女朋友",
  "男朋友",
  "女儿",
  "儿子",
  "爸爸",
  "妈妈",
  "父亲",
  "母亲",
  "哥哥",
  "姐姐",
  "弟弟",
  "妹妹",
  "爷爷",
  "奶奶",
  "外公",
  "外婆",
  "姥姥",
  "姥爷",
  "爸",
  "妈",
  "哥",
  "姐",
  "弟",
  "妹",
  "狗",
  "猫",
  "宠物"
].join("|");
const PERSON_EN =
  "wife|husband|son|daughter|mom|mum|mother|dad|father|brother|sister|girlfriend|boyfriend|partner|dog|cat|pet";

/** Places the user may name, apart from home and work. Conservative: who "the gym" is is clear. */
const NAMED_PLACE_ZH = [
  "妈妈家",
  "爸爸家",
  "爸妈家",
  "父母家",
  "岳父母家",
  "公婆家",
  "奶奶家",
  "爷爷家",
  "外婆家",
  "外公家",
  "姥姥家",
  "姥爷家",
  "岳母家",
  "岳父家",
  "婆婆家",
  "丈母娘家",
  "姐姐家",
  "哥哥家",
  "弟弟家",
  "妹妹家",
  "儿子家",
  "女儿家",
  "女朋友家",
  "男朋友家",
  "老家",
  "健身房",
  "学校"
].join("|");
const NAMED_PLACE_EN = String.raw`gym|school|(?:mom|mum|mother|dad|father|grandma|grandpa|grandmother|grandfather|brother|sister|girlfriend|boyfriend|wife|husband)['’]s (?:place|house|home|apartment|flat)|(?:parents|grandparents)['’] (?:place|house|home|apartment|flat)`;

/** Ways of working, which are not places. */
const WAY_OF_WORKING = /^(?:地铁|远程|家里?|线上|网上|在线|居家|手机|电脑|摸鱼|公交|开车|骑车)|上$/u;

const SAY = (text: string) => cleanText(text, MAX_PROFILE_SAID_CHARS);

type Match = ProfileChange[] | undefined;

function upsert(said: string, kind: ProfileKind, value: string, label?: string): ProfileChange[] {
  return [{ type: "upsert", kind, ...(label ? { label } : {}), value, said: SAY(said) }];
}

function place(said: string, label: string, raw: string): Match {
  const value = label === WORK && WAY_OF_WORKING.test(raw.trim()) ? undefined : placeOf(raw);
  return value ? upsert(said, "place", value, label) : undefined;
}

type Rule = { pattern: RegExp; read: (match: RegExpExecArray, said: string) => Match };

const OPTIONAL_NOW_ZH = String.raw`(?:现在|目前)?`;
const WITH_PLACE_PREPOSITION = String.raw`(?:(?:at|in|on|located (?:at|in|on)) )?`;

const RULES: Rule[] = [
  // --- name
  {
    pattern: /^我(?:的)?(?:名字|姓名|大名|全名)(?:是|叫|就是|叫做)(.+)$/u,
    read: (match, said) => {
      const name = nameOf(match[1]!, { needsCapital: false });
      return name ? upsert(said, "name", name) : undefined;
    }
  },
  {
    pattern: /^我(?:叫|名叫|叫做)(.+)$/u,
    read: (match, said) => {
      const name = nameOf(match[1]!, { needsCapital: false });
      return name ? upsert(said, "name", name) : undefined;
    }
  },
  {
    pattern: /^(?:(?:你|您)?(?:也)?(?:可以|能|就可以|就|请|直接|不妨|随便)?)叫我(.+)$/u,
    read: (match, said) => {
      const name = nameOf(match[1]!, { needsCapital: false });
      return name ? upsert(said, "name", name) : undefined;
    }
  },
  {
    pattern: /^my (?:full |first )?name(?: is|['’]s) (.+)$/iu,
    read: (match, said) => {
      const name = nameOf(match[1]!, { needsCapital: false });
      return name ? upsert(said, "name", name) : undefined;
    }
  },
  {
    // "just" is its own alternative: an optional "just" after "you can" as well would overlap it and backtrack
    // exponentially on "u can just u can just …".
    pattern: /^(?:(?:you|u) (?:can|may|could) |(?:please|just|pls) )*call me (.+)$/iu,
    read: (match, said) => {
      const name = nameOf(match[1]!, { needsCapital: true });
      return name ? upsert(said, "name", name) : undefined;
    }
  },
  // --- a person
  {
    pattern: new RegExp(`^我(?:的)?(${PERSON_ZH})(?:的?名字(?:是|叫)|名叫|叫做|叫)(.+)$`, "u"),
    read: (match, said) => {
      const name = nameOf(match[2]!, { needsCapital: false });
      return name ? upsert(said, "person", name, match[1]) : undefined;
    }
  },
  {
    pattern: new RegExp(
      `^my (${PERSON_EN})(?:['’]s name is| is (?:called|named)|['’]s (?:called|named)| name is| is name) (.+)$`,
      "iu"
    ),
    read: (match, said) => {
      const name = nameOf(match[2]!, { needsCapital: true });
      return name ? upsert(said, "person", name, match[1]!.toLowerCase()) : undefined;
    }
  },
  // --- home
  {
    pattern: new RegExp(`^我${OPTIONAL_NOW_ZH}住在(.+)$`, "u"),
    read: (match, said) => place(said, HOME, match[1]!)
  },
  {
    pattern: new RegExp(`^我家${OPTIONAL_NOW_ZH}(?:的?(?:地址|住址)(?:是|在)|在|就在|位于)(.+)$`, "u"),
    read: (match, said) => place(said, HOME, match[1]!)
  },
  {
    pattern: /^i (?:currently |now )?live (?:in|at|on) (.+)$/iu,
    read: (match, said) => place(said, HOME, match[1]!)
  },
  {
    pattern: new RegExp(
      `^(?:my (?:home|house)(?: address)?|my (?:current |home )?address|home(?: address)?) is ${WITH_PLACE_PREPOSITION}(.+)$`,
      "iu"
    ),
    read: (match, said) => place(said, HOME, match[1]!)
  },
  // --- work
  {
    pattern: new RegExp(`^我${OPTIONAL_NOW_ZH}在(.+?)(?:上班|工作)$`, "u"),
    read: (match, said) => place(said, WORK, match[1]!)
  },
  {
    pattern: new RegExp(
      `^(?:我的?|我们的?)(?:公司|单位)${OPTIONAL_NOW_ZH}(?:的?(?:地址|住址)(?:是|在)|是|在|位于)(.+)$`,
      "u"
    ),
    read: (match, said) => place(said, WORK, match[1]!)
  },
  {
    pattern: /^我的?(?:公司地址|单位地址|工作地址|办公地址|办公室地址|工作地点)(?:是|在)(.+)$/u,
    read: (match, said) => place(said, WORK, match[1]!)
  },
  {
    pattern: /^i (?:currently |now )?work (?:at|in) (.+)$/iu,
    read: (match, said) => place(said, WORK, match[1]!)
  },
  {
    pattern: /^my (?:work|office|workplace) address is (.+)$/iu,
    read: (match, said) => place(said, WORK, match[1]!)
  },
  {
    pattern: /^my (?:work|office|workplace) is (?:at|in|on|located (?:at|in|on)) (.+)$/iu,
    read: (match, said) => place(said, WORK, match[1]!)
  },
  {
    // "my office is Google" says where; "my office is a mess" and "my work is hard" must not, and do not pass placeOf.
    pattern: /^my (?:office|workplace) is (.+)$/iu,
    read: (match, said) => place(said, WORK, match[1]!)
  },
  {
    pattern: /^work is (?:at|in|on) (.+)$/iu,
    read: (match, said) => place(said, WORK, match[1]!)
  },
  // --- a place with a name of its own
  {
    pattern: new RegExp(`^(?:我的?|我们的?)?(${NAMED_PLACE_ZH})(?:的?(?:地址|位置|住址)(?:是|在)|在)(.+)$`, "u"),
    read: (match, said) => place(said, normalizePlaceLabel(match[1]), match[2]!)
  },
  {
    pattern: new RegExp(`^(?:the )?address (?:of|for) (?:my |the )?(${NAMED_PLACE_EN}) is (.+)$`, "iu"),
    read: (match, said) => place(said, normalizePlaceLabel(match[1]), match[2]!)
  },
  {
    pattern: new RegExp(`^(?:my |the )(${NAMED_PLACE_EN})(?: address|['’]s address) is (.+)$`, "iu"),
    read: (match, said) => place(said, normalizePlaceLabel(match[1]), match[2]!)
  },
  {
    pattern: new RegExp(`^(?:my |the )?(${NAMED_PLACE_EN}) is (?:located )?(?:at|in|on) (.+)$`, "iu"),
    read: (match, said) => place(said, normalizePlaceLabel(match[1]), match[2]!)
  },
  // --- music
  {
    pattern: /^我(?:特别|最|很|比较|挺|也|平时|一直|就)?喜欢听(.+)$/u,
    read: (match, said) => {
      const value = musicOf(match[1]!);
      return value ? upsert(said, "preference", value, "music") : undefined;
    }
  },
  {
    pattern: /^i (?:really |also |mostly |usually )?(?:like|love|enjoy) listening to (.+)$/iu,
    read: (match, said) => {
      const value = musicOf(match[1]!);
      return value ? upsert(said, "preference", value, "music") : undefined;
    }
  },
  {
    pattern: /^my favou?rite music(?: genre)? is (.+)$/iu,
    read: (match, said) => {
      const value = musicOf(match[1]!);
      return value ? upsert(said, "preference", value, "music") : undefined;
    }
  }
];

// --- forgetting

const FORGET_ZH_PREFIX = String.raw`(?:请你?|麻烦你?|你(?:可以|能不能|能|可不可以|要)?|能不能|可不可以|可以|能|帮我|那就|就|再)*`;
const FORGET_ZH_VERB = String.raw`(?:(?:忘掉|忘记|删掉|删除|清除|清掉|抹掉|擦掉)(?:一下)?|(?:别|不要|不用|不必|别再|不要再)(?:记住|记着|记|保存|存))`;
const FORGET_ZH_END = String.raw`(?:吧|好吗|可以吗|行吗|好不好|行不行|谢谢|了|一下)*`;
const FORGET_ZH_NAME = String.raw`我(?:的)?(?:名字|姓名|称呼)`;
const FORGET_ZH_HOME = String.raw`我(?:的)?(?:家的地址|家庭地址|家庭住址|家地址|家住址|住址|家|住的地方)`;
const FORGET_ZH_WORK = String.raw`我(?:的)?(?:公司地址|公司的地址|单位地址|工作地址|工作地点|办公地址|公司|单位|上班的地方|上班地点)`;
const FORGET_ZH_LATEST = String.raw`(?:我)?(?:刚才|刚刚|刚|方才)(?:说的|讲的|告诉你的)(?:话|那些|那句|那句话|内容|事|事情)?|(?:刚才|刚刚)那句(?:话)?`;
const FORGET_ZH_ALL = String.raw`(?:所有|一切|全部)(?:关于我的|有关我的|我的)?(?:信息|事情|东西|内容|资料|记忆)?|关于我的(?:所有|一切|全部)(?:信息|事情|东西|内容|资料|记忆)?|我告诉你的(?:所有|一切|全部)(?:事情|东西|信息)?`;

const FORGET_EN_PREFIX = String.raw`(?:(?:please|pls|just|ok|okay|and|so|hey max)[,\s]+)*(?:(?:can|could|would|will) you (?:please )?|you (?:can|could|should|may) |i (?:want|need|would like) you to |i['’]d like you to |go ahead and |let's |please )*`;
const FORGET_EN_VERB = String.raw`(?:forget|delete|remove|erase|clear)(?: about)?`;
const FORGET_EN_END = String.raw`(?: please| now| for me| ok| okay| thanks| thank you)*`;

type ForgetTarget = "name" | "home" | "work" | "latest" | "all";

function forgetChange(target: ForgetTarget): ProfileChange {
  if (target === "name") return { type: "forget", kind: "name" };
  if (target === "home") return { type: "forget", kind: "place", label: HOME };
  if (target === "work") return { type: "forget", kind: "place", label: WORK };
  return target === "latest" ? { type: "forgetLatest" } : { type: "forgetAll" };
}

const FORGET_ZH_TARGETS: Array<[RegExp, ForgetTarget]> = [
  [new RegExp(`^(?:${FORGET_ZH_NAME})$`, "u"), "name"],
  [new RegExp(`^(?:${FORGET_ZH_HOME})$`, "u"), "home"],
  [new RegExp(`^(?:${FORGET_ZH_WORK})$`, "u"), "work"],
  [new RegExp(`^(?:${FORGET_ZH_LATEST})$`, "u"), "latest"],
  [new RegExp(`^(?:${FORGET_ZH_ALL})$`, "u"), "all"]
];
const FORGET_ZH = new RegExp(`^${FORGET_ZH_PREFIX}${FORGET_ZH_VERB}(?:掉)?(.+?)${FORGET_ZH_END}$`, "u");
const FORGET_ZH_BA = new RegExp(
  `^${FORGET_ZH_PREFIX}把(.+?)(?:都)?(?:忘掉|忘记|删掉|删除|清除|清掉)${FORGET_ZH_END}$`,
  "u"
);

const FORGET_EN_TARGETS: Array<[RegExp, ForgetTarget]> = [
  [/^my (?:name|first name|full name|nickname)$/iu, "name"],
  [/^(?:my (?:home|house)(?: address)?|my address|where i live)$/iu, "home"],
  [/^(?:my (?:work|office|workplace)(?: address)?|where i work)$/iu, "work"],
  [/^(?:what i (?:just )?(?:said|told you)|the last thing i said)$/iu, "latest"],
  [
    /^(?:everything (?:about me|i (?:told|said to) you|i['’]ve (?:told|said to) you|you know about me)|all about me|all my (?:info|information|details|data))$/iu,
    "all"
  ]
];
const FORGET_EN = new RegExp(`^${FORGET_EN_PREFIX}${FORGET_EN_VERB} (.+?)${FORGET_EN_END}$`, "iu");

function forgetOf(clause: string): ProfileChange[] | undefined {
  const zh = FORGET_ZH.exec(clause) ?? FORGET_ZH_BA.exec(clause);
  if (zh) {
    const target = FORGET_ZH_TARGETS.find(([pattern]) => pattern.test(zh[1]!))?.[1];
    if (target) return [forgetChange(target)];
  }
  const en = FORGET_EN.exec(clause);
  if (en) {
    const target = FORGET_EN_TARGETS.find(([pattern]) => pattern.test(en[1]!.trim()))?.[1];
    if (target) return [forgetChange(target)];
  }
  return undefined;
}

function changesOfClause(raw: string, question: boolean): ProfileChange[] {
  let clause = stripOpening(raw);
  // "记住我家在浦东" is a statement first and a note second.
  clause = stripOpening(afterRemember(clause) || clause);
  if (!clause) return [];
  // Forgetting is a request, so a polite "can you forget my name?" counts.
  const forget = forgetOf(clause);
  if (forget) return forget;
  if (question || QUESTION.test(clause) || QUOTED.test(clause)) return [];
  // "现在住在上海" after "我以前住在北京，": the same speaker, still "I".
  if (/^(?:现在|目前)(?:住在|在.+(?:上班|工作)|家|公司|单位)/u.test(clause)) clause = `我${clause}`;
  for (const rule of RULES) {
    const match = rule.pattern.exec(clause);
    if (!match) continue;
    // Whatever the matching pattern leaves unreadable is the end of it: another pattern is not tried.
    return rule.read(match, clause) ?? [];
  }
  return [];
}

/**
 * What the user said about themselves in this turn, when it is clear: their
 * name, home, work, a person or place they named, a taste in music, or a
 * request to forget one of these. `[]` for everything else.
 */
export function extractProfileStatements(value: unknown): ProfileChange[] {
  const text = cleanText(value, MAX_TURN_CHARS);
  if (!text) return [];
  const changes: ProfileChange[] = [];
  for (const clause of clausesOf(withoutWakeWord(text))) {
    changes.push(...changesOfClause(clause.text, clause.question));
    if (changes.length >= MAX_CHANGES_PER_TURN) break;
  }
  return changes.slice(0, MAX_CHANGES_PER_TURN);
}
