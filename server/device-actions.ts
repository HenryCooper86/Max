/**
 * Turns a final rider utterance into a device command. Pure and dependency-free
 * so the whole grammar is table-testable, and so a Doubao function-calling
 * extractor can replace it later behind `IntentExtractor` without touching the
 * relay, the protocol, or any client.
 *
 * Import direction is load-bearing: every device-action type originates here and
 * flows outward. `shared/agent.ts` imports from this file, never the reverse.
 */

import { randomUUID } from "node:crypto";
import { navigationServiceProblem } from "./navigation-health";
import { normalizePlaceLabel } from "./profile-statements";

export type DeviceActionName =
  | "torch.set"
  | "volume.set"
  | "music.control"
  | "sms.compose"
  | "call.dial"
  | "destination.show"
  | "camera.photo"
  | "camera.record"
  | "camera.look"
  | "gallery.open"
  | "gallery.describe"
  | "vision.watch"
  | "navigation.start"
  | "navigation.stop"
  | "system.shutdown";

export type DeviceActionTier = "low" | "high";

export type DeviceActionStatus = "ok" | "failed" | "denied" | "unsupported";

/** One device action with its arguments: what the relay sends as `device.command`. */
export type DeviceCommand =
  | { action: "torch.set"; args: { on: boolean } }
  | { action: "volume.set"; args: { direction: "up" | "down" } }
  | { action: "music.control"; args: { control: "play" | "pause" | "next" | "previous"; app?: string } }
  | { action: "sms.compose"; args: { name: string; body: string } }
  | { action: "call.dial"; args: { name?: string; number?: string } }
  | { action: "destination.show"; args: { query: string } }
  | { action: "camera.photo"; args: Record<string, never> }
  | { action: "camera.record"; args: { start: boolean } }
  | { action: "camera.look"; args: { question?: string } }
  | { action: "gallery.open"; args: Record<string, never> }
  | { action: "gallery.describe"; args: { kind: "photo" | "video" | "latest"; question?: string } }
  | { action: "vision.watch"; args: { on: boolean } }
  | { action: "navigation.start"; args: { query: string; place?: SavedPlaceKind } }
  | { action: "navigation.stop"; args: Record<string, never> }
  | { action: "system.shutdown"; args: { cancel?: boolean } };

/** Declared risk. iOS satisfies the high tier with the native system
 *  confirmation that `tel:` and MFMessageComposeViewController already force;
 *  the field exists for the camera (Spec 2) and for Android. */
export const DEVICE_ACTION_TIERS: Record<DeviceActionName, DeviceActionTier> = {
  "torch.set": "low",
  "volume.set": "low",
  "music.control": "low",
  "sms.compose": "high",
  "call.dial": "high",
  "destination.show": "low",
  "camera.photo": "low",
  "camera.record": "low",
  "camera.look": "low",
  "gallery.open": "low",
  "gallery.describe": "low",
  "vision.watch": "low",
  "navigation.start": "low",
  "navigation.stop": "low",
  // High like dialing: consequential, and satisfied on the board by the 10 s
  // cancellable countdown the way iOS satisfies it with native confirms.
  "system.shutdown": "high"
};

export type IntentExtractor = (text: string) => DeviceCommand | null;

/**
 * Actions whose detection is restricted to certain client platforms, each one
 * listed by the platform string the session reports at `session.start`.
 *
 * `camera.look` is the first entry: it requires the relay to dispatch a
 * `device.command` that fetches a live frame, and only the embedded board's
 * dispatcher implements that action (`rdk/agent/src/device/dispatch.ts`). The
 * current iOS and Android apps answer an action they have no handler for with
 * `unsupported` (`action.unknown`) at once, but an older app build drops it,
 * and the rider then sits through the full `DEVICE_RESULT_TIMEOUT_MS` in
 * silence before a generic timeout line, instead of getting an ordinary spoken
 * answer from the model. Every other `DeviceActionName` already has a real
 * handler on every platform it is dispatched to, so it is absent from this map
 * and detected everywhere, as before.
 */
const PLATFORM_RESTRICTED_ACTIONS: Partial<Record<DeviceActionName, readonly string[]>> = {
  "camera.look": ["embedded"],
  // Phones cannot poweroff, and an older app build receiving an unknown
  // action would sit out the result timeout in silence.
  "system.shutdown": ["embedded"],
  // Describing a capture uploads it from the rider's photo library, which only
  // the phones have: both apps decode the command and answer with
  // `vision.frames` (Android: the "gallery.describe" branch of DeviceActions.kt).
  // The board has no library (EMBEDDED_CAPABILITIES refuses it) and a web
  // session has no handler at all.
  "gallery.describe": ["ios", "android"],
  // Proactive scene watching (V-C) drives the embedded board's own camera
  // loop; a phone has no such loop to toggle.
  "vision.watch": ["embedded"]
};

/**
 * extractDeviceCommand, plus the platform gate above. The extractor itself
 * stays pure and platform-agnostic (session/platform state does not exist at
 * that layer, and its existing tests assert detection with no platform in
 * scope at all) — this wrapper is what a caller that actually dispatches a
 * command to a live client (server/providers/doubao.ts,
 * server/providers/mock.ts) should call instead, so the phrase falls through
 * to ordinary conversation on any client that cannot act on it.
 *
 * The gate lives here, in one place keyed off the action, rather than as an
 * ad hoc platform check duplicated at each dispatch call site — the same
 * lesson server/hazard-injector.ts already draws from this codebase's history
 * of a platform allowlist copied across files that silently rejected the
 * embedded board once it existed.
 */
export function extractDeviceCommandForPlatform(text: string, platform: string | undefined): DeviceCommand | null {
  const command = extractDeviceCommand(text);
  return command && actionAllowedOn(command.action, platform) ? command : null;
}

/** Whether a client on `platform` acts on `action` (see PLATFORM_RESTRICTED_ACTIONS). */
function actionAllowedOn(action: DeviceActionName, platform: string | undefined): boolean {
  const allowedPlatforms = PLATFORM_RESTRICTED_ACTIONS[action];
  return !allowedPlatforms || allowedPlatforms.includes(platform ?? "");
}

export type DeviceActivityIntent = {
  target: "torch" | "recording" | "navigation" | "music";
  active: boolean;
};

/** Words around a short follow-up that change nothing about what it asks: a name, a yes, a please, a now. */
const FOLLOW_UP_FILLER =
  /^(?:max|马克斯|麦克斯|好嘞|好吧|好的?|嗯+|行|那|那你|你|现在|可以|请|麻烦你?|帮我|给我|ok(?:ay)?|sure|yes|yeah|please|now|then|and|alright|right)(?:[\s,，。.!！]+|(?=[\u4e00-\u9fff]))/i;

/** "关掉它", "把它关了", "turn it off": end whatever was started last. */
const FOLLOW_UP_OFF_ZH =
  /^(?:把|将)?(?:它|这个|那个)?(?:给)?(?:关掉|关闭|关上|关了|关一下|关下|关|熄灭|灭掉|灭了)(?:它|这个|那个|掉)?(?:吧|了|啦|呀|啊)?$/;
const FOLLOW_UP_OFF_EN =
  /^(?:(?:turn|switch|shut|put|flip)\s+(?:it|that|this)\s+off|(?:turn|switch|shut)\s+off(?:\s+(?:it|that|this))?|off)(?:\s+(?:please|now|again))*$/i;
/** "停一下", "取消", "stop it": said to end a recording or a route, but also to cut the assistant short, so
 *  it never reaches the music or the light. */
const FOLLOW_UP_STOP_ZH =
  /^(?:把|将)?(?:它|这个|那个)?(?:给)?(?:停掉|停止|停一下|停下|停了|停|取消)(?:它|这个|那个|掉)?(?:吧|了|啦|呀|啊)?$/;
const FOLLOW_UP_STOP_EN = /^(?:stop|cancel|end)(?:\s+(?:it|that|this))?(?:\s+(?:please|now))*$/i;
/** "再打开", "把它打开", "turn it back on": start again what was ended last. */
const FOLLOW_UP_ON_ZH =
  /^(?:再|重新)?(?:把|将)?(?:它|这个|那个)?(?:给)?(?:再|重新)?(?:打开|开开|开启|开一下|开)(?:它|这个|那个)?(?:吧|了|啦|呀|啊)?$/;
const FOLLOW_UP_ON_EN =
  /^(?:(?:turn|switch|put|flip)\s+(?:it|that|this)\s+(?:back\s+)?on|(?:turn|switch)\s+(?:it\s+)?back\s+on|on\s+again)(?:\s+(?:please|now|again))*$/i;

/** The words of a follow-up once its fillers are gone, or "" when nothing is left. */
function followUpCore(text: string): string {
  let rest = text
    .trim()
    .replace(/[。！!？?.]+$/g, "")
    .trim();
  for (let previous = ""; previous !== rest;) {
    previous = rest;
    rest = rest.replace(FOLLOW_UP_FILLER, "").trim();
  }
  return rest.replace(/[\s,，]+$/g, "");
}

/**
 * Resolves short follow-ups such as "帮我取消", "把它关了" or "turn it back on" against device state the
 * relay learned from real device results. A follow-up with nothing to refer to remains ordinary
 * conversation; guessing a target would be worse than asking the user to name it.
 *
 * A start is considered a candidate as soon as it is dispatched, so an immediate "turn it off" can still
 * reach hardware whose success response is delayed or lost. Failure reconciliation removes that candidate,
 * except for the honest "already recording" result, which proves the target is active.
 */
export class DeviceActivityContext {
  private readonly active: Record<DeviceActivityIntent["target"], boolean> = {
    torch: false,
    recording: false,
    navigation: false,
    music: false
  };
  /** Targets in the order last acted on, latest last, whether now on or off. */
  private recent: DeviceActivityIntent["target"][] = [];
  /** What each target was last asked to be, until its result says what it is. */
  private readonly asked: Partial<Record<DeviceActivityIntent["target"], boolean>> = {};

  commandFor(text: string, platform: string | undefined): DeviceCommand | null {
    const direct = extractDeviceCommandForPlatform(text, platform);
    if (direct) return direct;

    const core = followUpCore(text);
    if (!core) return null;
    const off = FOLLOW_UP_OFF_ZH.test(core) || FOLLOW_UP_OFF_EN.test(core);
    const stop = !off && (FOLLOW_UP_STOP_ZH.test(core) || FOLLOW_UP_STOP_EN.test(core));
    if (off || stop) {
      const target = [...this.recent]
        .reverse()
        .find(
          (candidate) => this.active[candidate] && (off || candidate === "recording" || candidate === "navigation")
        );
      if (target === "torch") return { action: "torch.set", args: { on: false } };
      if (target === "recording") return { action: "camera.record", args: { start: false } };
      if (target === "navigation") return { action: "navigation.stop", args: {} };
      if (target === "music") return { action: "music.control", args: { control: "pause" } };
      return null;
    }
    if (FOLLOW_UP_ON_ZH.test(core) || FOLLOW_UP_ON_EN.test(core)) {
      // Only what starts again without being told more: a recording or a route needs words of its own.
      const target = this.recent.at(-1);
      if (!target || this.active[target]) return null;
      if (target === "torch") return { action: "torch.set", args: { on: true } };
      if (target === "music") return { action: "music.control", args: { control: "play" } };
    }
    return null;
  }

  /** Whether the device is already as `command` would leave it, as far as its results have said. */
  alreadyAs(command: DeviceCommand): boolean {
    const intent = activityOf(command);
    if (!intent || !this.recent.includes(intent.target)) return false;
    return (this.asked[intent.target] ?? this.active[intent.target]) === intent.active;
  }

  track(command: DeviceCommand): DeviceActivityIntent | undefined {
    const intent = activityOf(command);
    if (!intent) return undefined;

    this.touch(intent.target);
    this.asked[intent.target] = intent.active;
    if (intent.active) this.active[intent.target] = true;
    return intent;
  }

  reconcile(intent: DeviceActivityIntent | undefined, result: { status: DeviceActionStatus; reason?: string }): void {
    if (!intent) return;
    delete this.asked[intent.target];
    if (result.status === "ok") {
      this.active[intent.target] = intent.active;
      this.touch(intent.target);
      return;
    }

    if (intent.active) {
      const provenActive = intent.target === "recording" && result.reason === "camera.recording";
      this.active[intent.target] = provenActive;
      return;
    }

    if (result.reason === "camera.notRecording" || result.reason === "navigation.notActive") {
      this.active[intent.target] = false;
    }
  }

  private touch(target: DeviceActivityIntent["target"]): void {
    this.recent = [...this.recent.filter((candidate) => candidate !== target), target];
  }
}

function activityOf(command: DeviceCommand): DeviceActivityIntent | undefined {
  switch (command.action) {
    case "torch.set":
      return { target: "torch", active: command.args.on };
    case "camera.record":
      return { target: "recording", active: command.args.start };
    case "navigation.start":
      return { target: "navigation", active: true };
    case "navigation.stop":
      return { target: "navigation", active: false };
    case "music.control":
      // Skipping a track keeps the music playing.
      return { target: "music", active: command.args.control !== "pause" };
    default:
      return undefined;
  }
}

/** Preserve explicitly named players so each client can route or refuse honestly. */
const THIRD_PARTY_PLAYERS: Array<[RegExp, string]> = [
  [/网易云(音乐)?/, "网易云音乐"],
  [/qq\s*(音乐|music)/i, "QQ音乐"],
  [/酷狗/, "酷狗音乐"],
  [/酷我/, "酷我音乐"],
  [/spotify/i, "Spotify"]
];

/** "没有关手电筒", "不是让你关灯", "I didn't turn on the flashlight": an action said not to have happened, or
 *  not to be wanted, A request after it still asks ("手电筒没有关，帮我关一下"). */
const NEGATED_ACT =
  /(?:没有?(?!关系)|不是让你|不是叫你|不是要|不是)(?:说要?|让你|叫你|要)?(?:把[^，,。]{0,6})?(?:打开|关闭|关掉|关|开|拍|录|放|播|停|暂停)|\b(?:didn'?t|did not|never|not|no need to|don'?t need to)\s+(?:[\w']+\s+){0,5}(?:turn|switch|shut|start|stop|take|play|pause|record|call)\b/i;

/** A clause said as a reason for a refusal ("拍照会分心", "开灯费电", "导航太烦了", "…later"). */
const REASON = /(会|太|费|很|麻烦|分心|烦|因为|所以|我知道|\b(?:too|later|because|anyway)\b)/i;
/** The words of a refusal, to read what it refused. */
const REFUSAL_WORDS = /(别|不要|不用|不想|没必要|don'?t|do not|no need to|no need)\s*/gi;

/** What a complaint names, as a request after it would name it. */
const REQUEST_TOPICS: [RegExp, string][] = [
  [/(手电|闪光灯|灯)/, "把手电筒"],
  [/(音乐|歌)/, "把音乐"],
  [/(录像|录制|录影|视频)/, "把录像"]
];

/** Rider said "don't" / "别" / "不用". Any command match is discarded. */
const NEGATION = /(别|不要|不用|不想|没必要|don'?t|do not|no need)/i;

const EMERGENCY_NUMBERS: Array<[RegExp, string]> = [
  [/(报警|叫警察|call the police)/i, "110"],
  [/(救护车|急救|ambulance)/i, "120"],
  [/(交警|事故报警|traffic police)/i, "122"]
];

/**
 * Help asked for in the words of a dictated message: an order ("帮我报警", "call an ambulance"),
 * not a report of one ("我报警了", "救护车到了", "I called the police").
 */
const EMERGENCY_ASKED: Array<[RegExp, string]> = [
  [/叫.{0,2}交警|打\s*122|call (the )?traffic police/i, "122"],
  [/(?<!已经|已|刚|刚刚)(报警|叫警察)(?!了|过)|打\s*110|call (the )?(police|cops)/i, "110"],
  [/叫.{0,3}(救护车|急救)|打\s*120|call (an |the )?ambulance/i, "120"]
];

function clean(value: string): string {
  return value.trim().replace(/^[，,。.、!！?？\s]+|[，,。.、!！?？\s]+$/g, "");
}

/** Every command but a dictated message, in words that hold no dictated message. */
const commandIn = (raw: string): DeviceCommand | null => {
  // Checked before the negation discard, as a documented exception: a negated
  // 关机 ("别关机", "不要关机") is the rider cancelling a countdown — a
  // command, not noise. Everything else negated stays discarded below.
  if (
    /(取消|别|不要|不用).{0,3}关机/.test(raw) ||
    /(cancel|don'?t|do not|stop)\s*(the\s+)?(shut\s?down|shutdown|power\s?off)/i.test(raw)
  ) {
    return { action: "system.shutdown", args: { cancel: true } };
  }

  // The same exception for a negated 录: "别录了" is the rider ending a
  // recording, not noise. Restricted to 录-forms — "别拍视频" stays discarded
  // because 拍 belongs to the photo grammar. 录 must be followed by an object
  // or a particle so prose like "不录音质" cannot match on the bare verb.
  if (/(别|不要|不用|不想|不)(再|继续)?录(像|制|影|个?视频|了|啦)/.test(raw)) {
    return { action: "camera.record", args: { start: false } };
  }

  // And a negated 导航 on its own ("不导航了", "别导航了"): the rider ending guidance.
  if (/^(?:max[\s,，]*)?(?:不|别|不要|不用)(?:再)?导航了?[。.!！]?$/i.test(raw)) {
    return { action: "navigation.stop", args: {} };
  }

  // "别关灯，放音乐", "录像没有关，停止录像": a refusal, or what was said not to have happened, then the request.
  // Only what comes after the last clause that refuses or denies is a request; with nothing after it, there is
  // none. Inside a message or call ("发短信给妈妈说我没有关灯"), the words are passed on: a refusal there is
  // nothing to act on, a denial is read with the message.
  const refuses = (clause: string) => NEGATION.test(clause) || NEGATED_ACT.test(clause);
  if (NEGATION.test(raw) && PASSED_ON.test(raw)) return null;
  if (refuses(raw) && !PASSED_ON.test(raw)) {
    const clauses = raw.split(/[，,；;。.!！?？]+/).filter((clause) => clause.trim());
    let last = -1;
    clauses.forEach((clause, index) => {
      if (refuses(clause)) last = index;
    });
    const rest = clauses.slice(last + 1).join("，");
    if (!rest || rest === raw) return null;
    // "音乐没有停，停一下": the request says what to do, the complaint before it to what.
    const topic = REQUEST_TOPICS.find(([named]) => named.test(clauses.slice(0, last + 1).join("")))?.[1];
    const asked = commandIn(rest) ?? (topic ? commandIn(topic + rest.replace(/^\s*(?:帮我|请|麻烦你?|你)/, "")) : null);
    // After a refusal, what follows may be the reason: "不要拍照，拍照会分心", "别开灯，开灯费电". Neither the refused
    // thing again, nor anything said as a reason, is a request.
    const refused = clauses[last]!;
    if (asked && NEGATION.test(refused)) {
      if (REASON.test(rest)) return null;
      const unrefused = commandIn(refused.replace(REFUSAL_WORDS, ""));
      if (unrefused && JSON.stringify(unrefused) === JSON.stringify(asked)) return null;
    }
    return asked;
  }

  // Emergency first: "报警" must never be read as a contact named 警.
  for (const [pattern, number] of EMERGENCY_NUMBERS) {
    if (pattern.test(raw)) return { action: "call.dial", args: { number } };
  }

  // "开始录像了吗", "灯关了没有": a question about how things are, which the model answers from the
  // device results it was told. Acting on it would start what was only asked about.
  if (STATE_QUESTION.test(raw) && !POLITE_REQUEST.test(raw)) return null;

  const torch = matchTorch(raw);
  if (torch) return torch;

  if (/(大声|响一点|声音.{0,2}大|调大|louder|speak up|volume up)/i.test(raw)) {
    return { action: "volume.set", args: { direction: "up" } };
  }
  if (/(小声|轻一点|声音.{0,2}小|调小|quieter|softer|volume down)/i.test(raw)) {
    return { action: "volume.set", args: { direction: "down" } };
  }

  // vision.watch (V-C): toggles the embedded board's proactive scene-watching
  // loop. 环境观察 collides with nothing else in this grammar, so it needs no
  // particular ordering relative to the other toggles above or below it.
  if (/(打开|开启).{0,4}环境观察/.test(raw) || /(start|begin)\s+(the\s+)?(scene\s+)?watching/i.test(raw)) {
    return { action: "vision.watch", args: { on: true } };
  }
  if (/(关闭|关掉|停止|取消)(一下)?环境观察/.test(raw) || /stop\s+watching/i.test(raw)) {
    return { action: "vision.watch", args: { on: false } };
  }

  // 关机 must not be preceded by 手/机 — "我手机关机了" is about the rider's
  // phone. English must not capture a device noun the torch/music grammars
  // own ("power off the flashlight").
  if (
    /(?<![手机])关机/.test(raw) ||
    /(shut\s?down|power\s?off)(?!\s*(the\s+)?(flash\s?light|torch|light|lights|lamp|music|song|camera|screen|phone))/i.test(
      raw
    )
  ) {
    return { action: "system.shutdown", args: {} };
  }

  // matchGalleryDescribe must run before matchCamera because the 拍-verbs
  // (拍照、拍视频) would otherwise collide with camera.photo, and 看看 with
  // the vision branches of camera.look. The gallery grammar requires explicit
  // recency markers (我刚拍的、刚才录的) to distinguish describe from taking a photo.
  const gallery = matchGalleryDescribe(raw);
  if (gallery) return gallery;

  const camera = matchCamera(raw);
  if (camera) return camera;

  const music = matchMusic(raw);
  if (music) return music;

  const navigation = matchNavigation(raw);
  if (navigation) return navigation;

  const call = matchCall(raw);
  if (call) return call;

  return null;
};

export const extractDeviceCommand: IntentExtractor = (text) => {
  const raw = text.trim();
  if (!raw) return null;
  const sms = matchSms(raw);
  if (!sms) return commandIn(raw);

  // A message the rider dictates is the contact's to read. Its words are neither a command
  // ("...说我开始录像了") nor a refusal of one ("...说别迟到"), so the grammar never sees them.
  // What was said before the message is judged as usual, and a command there comes first:
  // "停止录像，给老婆发消息说视频录好了" stops the recording.
  const first = commandIn(raw.slice(0, sms.at));
  const said = raw.slice(0, sms.bodyAt);
  if (NEGATION.test(said)) return first;
  for (const [pattern, number] of EMERGENCY_NUMBERS) {
    if (pattern.test(said)) return { action: "call.dial", args: { number } };
  }
  // The one thing a dictated message does not hide is a call for help made in it
  // ("...说我出车祸了，快叫救护车"). The call nobody places is the worse mistake.
  for (const [pattern, number] of EMERGENCY_ASKED) {
    if (pattern.test(sms.body)) return { action: "call.dial", args: { number } };
  }
  return first ?? { action: "sms.compose", args: { name: sms.name, body: sms.body } };
};

const STATE_QUESTION = /(?:了|着)(?:吗|么|没有?)[?？。.!！\s]*$/;
/** "可以开始录像了吗", "能帮我把灯关了吗": asked for, politely. */
const POLITE_REQUEST = /(能|可以|帮我|请|麻烦)/;

/** What lights the way: the phone's flashlight, which a helmet's wearer calls the light. */
const LIGHT_ZH = "(?:手电筒|手电|闪光灯|照明灯|照明|灯光|灯)";
const LIGHT_EN = "(?:flash\\s?light|torch|lights?)";
const OWNER_EN = "(?:the|my|your|that|this)\\s+";
const LIGHT_ON_ZH = "(?:打开|开开|开启|点亮|开一下|开下|开了|开)";
const LIGHT_OFF_ZH = "(?:关掉|关闭|关上|关了|关一下|关下|关|熄灭|熄掉|灭掉|灭了)";
const torchPatterns = (on: boolean): RegExp[] => {
  const verbZh = on ? LIGHT_ON_ZH : LIGHT_OFF_ZH;
  const particle = on ? "on" : "off";
  const verbEn = on ? "(?:turn|switch|put|flip)" : "(?:turn|switch|shut|put|flip)";
  return [
    // 打开手电筒, 开一下灯, 关灯: the verb straight before the light (a gap would read "开车的时候灯光暗").
    new RegExp(
      `(?:${on ? "打开|开启|点亮|亮起|开" : "关闭|关掉|关上|关|熄灭|熄"})(?:一下|下)?(?:我的|那个|这个)?${LIGHT_ZH}`
    ),
    // 把手电筒关掉, 帮我把灯打开一下, 手电筒关一下, 灯关了吧. Not a report ("我把灯关了", "他把灯打开了"),
    // a description ("灯开着呢", "这个灯开得好亮") or words passed on ("…说把灯关了").
    new RegExp(
      `(?:^|(?<![他她说讲]|(?<![帮给])我)(?:把|将)|帮我|请)(?:那个|这个|我的)?${LIGHT_ZH}(?:给)?${verbZh}(?![着得])`
    ),
    // turn on the flashlight, turn the flashlight on, switch my torch on
    new RegExp(`\\b${verbEn}\\s+${particle}\\s+(?:${OWNER_EN})?${LIGHT_EN}\\b`, "i"),
    new RegExp(`\\b${verbEn}\\s+(?:${OWNER_EN})?${LIGHT_EN}\\s+${particle}\\b`, "i"),
    // flashlight off, torch on please
    new RegExp(
      `^(?:(?:max|hey|ok(?:ay)?|please)[\\s,]+)*(?:${OWNER_EN})?${LIGHT_EN}\\s+${particle}(?:[\\s,]+(?:please|now|max))*[\\s.!。！]*$`,
      "i"
    ),
    ...(on ? [] : [/\b(?:kill|cut|power\s+off|shut\s+down)\s+(?:the\s+|my\s+)?(?:flash\s?light|torch|lights?)\b/i])
  ];
};
const TORCH_ON = torchPatterns(true);
const TORCH_OFF = torchPatterns(false);
/** "灯太亮了，关一下", "灯关了，帮我开": the light named, then asked for in the last clause, which is what is
 *  wanted whatever the first one said. Read before the rest. */
const laterClause = (verb: string) =>
  new RegExp(
    `${LIGHT_ZH}[^，,。]{0,8}[，,]\\s*(?:帮我|请|麻烦你?|你)?(?:再)?(?:把它)?${verb}(?:一下|下|掉|了|吧)*[。.!！]?$`
  );
const TORCH_OFF_LATER = laterClause(LIGHT_OFF_ZH);
const TORCH_ON_LATER = laterClause(LIGHT_ON_ZH);
/** "手电筒开着吗", "灯关了没", "is the flashlight on?": asking how it is, not asking for it. */
const TORCH_STATE_QUESTION =
  /(?:开|关|亮|灭)(?:着|了)(?:吗|么|没|没有)|^(?:is|are|was|were|did|does|has)\b[^?]*(?:flash\s?light|torch|lights?)/i;

/** Words for someone else: a message dictated, or something to tell a person ("…说把灯关了"). */
const PASSED_ON = /(短信|消息|信息|打电话|告诉|跟[^，,。]{1,8}说|给[^，,。]{1,8}说|\b(?:text|message|tell|call)\b)/i;

/** "怎么关手电筒", "how do I turn off the flashlight": asking how, which the model answers. */
const HOW_TO = /(怎么|如何|怎样|\bhow\s+(?:do|can|to|would|should)\b)/i;

function matchTorch(raw: string): DeviceCommand | null {
  if ((TORCH_STATE_QUESTION.test(raw) && !POLITE_REQUEST.test(raw)) || PASSED_ON.test(raw) || HOW_TO.test(raw)) {
    return null;
  }
  if (TORCH_OFF_LATER.test(raw)) return { action: "torch.set", args: { on: false } };
  if (TORCH_ON_LATER.test(raw)) return { action: "torch.set", args: { on: true } };
  // Off first: "把灯关了" holds 灯 and 了, and nothing in an off request reads as on.
  if (TORCH_OFF.some((pattern) => pattern.test(raw))) return { action: "torch.set", args: { on: false } };
  if (TORCH_ON.some((pattern) => pattern.test(raw))) return { action: "torch.set", args: { on: true } };
  return null;
}

const GALLERY_REF = /(我|刚|刚才).{0,4}(拍|录)的/;
const GALLERY_ACTION = /(看看|描述|讲讲)|\b(describe|show( me)?|look at|check)\b/i;
const GALLERY_QUESTION = /(是什么|什么样|写的什么|写着什么|有什么|有没有)/;

/** Truncate a string to at most maxBytes, cutting on a character boundary
 *  (never mid-codepoint). The wire's 500-byte cap on vision.frames.question
 *  would otherwise reject every chunk that echoes an over-long question — truncating
 *  here keeps the relay from breaking a contract with itself, and the model still
 *  sees the leading 500 bytes of the ask. */
function truncateToBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let result = "";
  for (const char of text) {
    if (Buffer.byteLength(result + char) > maxBytes) break;
    result += char;
  }
  return result;
}

function matchGalleryDescribe(raw: string): DeviceCommand | null {
  if (!GALLERY_REF.test(raw) && !/\b(photo|picture|video) (i|we) (just )?(took|recorded|shot)\b/i.test(raw))
    return null;
  // A gallery reference alone is not enough — the utterance must also carry a describe-verb
  // (either language) or a content question, which keeps delete/send/navigate phrasings out.
  if (!GALLERY_ACTION.test(raw) && !GALLERY_QUESTION.test(raw) && !/\bwhat('s| is)\b/i.test(raw)) return null;
  const kind = /(视频|录像|影片|video)/i.test(raw)
    ? ("video" as const)
    : /(照片|相片|photo|picture)/i.test(raw)
      ? ("photo" as const)
      : ("latest" as const);
  const question = GALLERY_QUESTION.test(raw) || /\bwhat('s| is)\b/i.test(raw) ? truncateToBytes(raw, 500) : undefined;
  return { action: "gallery.describe", args: question ? { kind, question } : { kind } };
}

function matchCamera(raw: string): DeviceCommand | null {
  // Stop is checked before start so "停止录像" is never read as "录像", and its
  // grammar is deliberately more generous than start's: an over-matched stop
  // fails honestly as "现在没有在录像", while an under-matched one leaves the
  // camera rolling behind a narrated save that never happened — live sessions
  // said "帮我停一下录视频" and "停止我们的拍视频", fell through to a
  // start grammar, and got a confirmation plus that fiction. (?!车) keeps 停车
  // (parking) from reading as a stop verb; the gap covers filler like 一下 /
  // 刚才的 / 我们的. 录音 is accepted on stop because this product has no
  // audio-only recorder, while Doubao ASR commonly substitutes it for 录像.
  if (
    /(停止|结束|暂停|关闭|关掉|关一下|关下|停一下|停下|停)(?!车).{0,3}(录像|录制|录影|录音|摄像|拍视频|视频|拍摄)/.test(
      raw
    ) ||
    /(stop|end|finish|pause)\s+(the\s+|this\s+)?(video|recording|filming|record)/i.test(raw) ||
    // 把录像停了, 录像停一下
    /(?:^|把|将|帮我)(?:录像|录制|录影|视频)(?:给)?(?:停了|停掉|停一下|停下|停止|关了|关掉|关一下|关下|结束)/.test(raw)
  ) {
    return { action: "camera.record", args: { start: false } };
  }
  // 拍-phrasings need an explicit 视频 object (bare 拍摄 needs 开始): a rider
  // said "帮我拍视频" on a live session, matched nothing here, and the model
  // narrated a recording that never happened — countdown, "已保存到相册", all
  // fiction. 拍 without 视频 must keep falling through to camera.photo.
  if (
    /(开始)?(录像|录制|录影|录个?视频|录一段|拍摄?一?(个|段|条)?视频)/.test(raw) ||
    /开始.{0,2}拍摄/.test(raw) ||
    // No audio-only recorder: ASR hears 录音 for 录像 (the stop grammar accepts it too).
    /开始.{0,2}录音/.test(raw) ||
    /(start\s+recording|(record|shoot|film|take)\s+(a\s+)?video)/i.test(raw)
  ) {
    return { action: "camera.record", args: { start: true } };
  }
  // matchCamera runs before matchNavigation. The vision question pattern is
  // greedy and can catch navigation-intent phrases whose destination sits near a
  // question word (e.g., "导航去前面那个什么样的加油站" would match the 前面/什么样
  // part and hijack into camera.look). Exclude navigation verbs first so the
  // phrase falls through to matchNavigation later.
  const navigationIntent = /(导航|带我去|怎么走|怎么去)/.test(raw);

  // Specific-question branch runs before generic so a phrase matching both
  // (e.g., "前面是什么") carries its question for the vision model.
  const visionQuestionPattern =
    /(前面|前方).{0,8}(是什么|什么样|写的什么|写着什么)|(路牌|标志|招牌|牌子).{0,6}(写的什么|写着什么|是什么)/;
  if (!navigationIntent && (visionQuestionPattern.test(raw) || /what('s| is)\s+(that|ahead)/i.test(raw))) {
    return { action: "camera.look", args: { question: raw } };
  }
  if (
    !navigationIntent &&
    (/(你能?看到?什么|看看前面|看一下前面)/.test(raw) || /what\s+(do|can)\s+you\s+see/i.test(raw))
  ) {
    return { action: "camera.look", args: {} };
  }
  if (/(拍照|拍个?照|拍张?照片?|照相)/.test(raw) || /(take|snap|shoot)\s+a\s+(photo|picture|pic)/i.test(raw)) {
    return { action: "camera.photo", args: {} };
  }
  if (/(打开|查看|看看).{0,3}(相册|图库|照片墙)/.test(raw) || /(open|show)\s+(the\s+)?(gallery|album)/i.test(raw)) {
    return { action: "gallery.open", args: {} };
  }
  return null;
}

function matchMusic(raw: string): DeviceCommand | null {
  let control: "play" | "pause" | "next" | "previous" | undefined;
  if (
    /(下一首|下一曲|换一?首(?:歌)?|切歌|next\s+(track|song)|\b(?:next|skip)(?:\s+(?:to\s+)?next)?\s+(?:on\s+|in\s+)?qq\s*(音乐|music))/i.test(
      raw
    ) ||
    /\bskip\s+(?:to\s+)?(?:the\s+)?next(?:\s+(?:one|please))?[.!?。！？，,\s]*$/i.test(raw) ||
    /^(?:(?:max|麦克斯)[，,\s]*)?(?:please\s+)?(?:skip|next)(?:\s+(?:one|please))?[.!?。！？，,\s]*$/i.test(raw) ||
    /\bskip\s+(?:(?:to\s+)?(?:another|the\s+next|a\s+different)|this|that|the|current)\s+(song|track)\b/i.test(raw) ||
    /\b(?:play|put\s+on)\s+(?:another|a\s+different)\s+(song|track)\b/i.test(raw) ||
    /\bchange\s+(?:the|this|current)\s+(song|track)\b/i.test(raw)
  )
    control = "next";
  else if (/(上一首|上一曲|previous (track|song)|\bprevious\s+(?:on\s+|in\s+)?qq\s*(音乐|music))/i.test(raw))
    control = "previous";
  else if (
    /(暂停|停一下|停止|取消|关闭|关掉|关了|关上|关一下|关下|\b(?:pause|stop|cancel|close|turn\s+off|switch\s+off)\b)/i.test(
      raw
    ) &&
    /(音乐|歌|music|song|playback)/i.test(raw)
  )
    control = "pause";
  else if (
    /(放歌|播放音乐|放音乐|来点音乐|继续播放音乐|恢复播放|(?:播放|打开|继续播放|恢复播放)\s*qq\s*(音乐|music)|(?:play|resume|open)\s+qq\s*(music|音乐)|(?:play|resume) (?:some |the )?music)/i.test(
      raw
    )
  )
    control = "play";
  if (!control) return null;

  for (const [pattern, label] of THIRD_PARTY_PLAYERS) {
    if (pattern.test(raw)) return { action: "music.control", args: { control, app: label } };
  }
  return { action: "music.control", args: { control } };
}

/** A dictated message: who it is for, what it says, and where in the utterance its words begin. */
function matchSms(raw: string): { name: string; body: string; at: number; bodyAt: number } | null {
  const match =
    /给\s*(?<name>[^\s，,。]{1,12})\s*发(?:条|个)?\s*(?:短信|信息|消息)\s*(?:说|内容是|:|：)?\s*(?<body>.+)/.exec(
      raw
    ) ?? /(?:text|message|send a (?:text|message) to)\s+(?<name>[^\s]+)\s+(?:saying|that)\s+(?<body>.+)/i.exec(raw);
  const name = match?.groups?.name;
  const body = match?.groups?.body;
  if (!match || !name || !body) return null;
  // The frame starts at `at`; the body runs from `bodyAt` to the end of what matched.
  return {
    name: clean(name),
    body: clean(body),
    at: match.index,
    bodyAt: match.index + match[0].length - body.length
  };
}

/** Words after 导航 that ask about navigation itself, not a place to go: "导航怎么用", "导航开了吗". */
const ABOUT_NAVIGATION_ZH =
  /^(?:怎么|怎样|如何|为什么|什么|吗|呢|吧|了|啊|模式|设置|功能|系统|软件|应用|声音|音量|语音|提示|的|是|有|在|还|没|能|可以|会|开|关|停|好|不|中|时|一下$)/;
/** Things one goes to do, not places: "我想去睡觉", "I want to go to bed". */
const ACTIVITY_ZH = /^(?:睡|吃|喝|玩|看|休息|洗澡|买|拍|录|听|上班|上学|工作|跑步|运动)/;
const ACTIVITY_EN = /^(?:bed|sleep|work|school|the\s+point)\b/i;
/** "这个怎么走", "下一个路口怎么走": a question about the way ahead, with no place in it. */
const NO_PLACE_ZH = /^(?:这|那|哪|下一|前面|前方|接下来|然后|今天|现在|路口|我|你)/;

/** The destination named in a request for directions, or null. Tried in order; the first that names one wins. */
const NAVIGATION_STARTS: Array<{ pattern: RegExp; reject?: RegExp }> = [
  // 导航到/去/回X, 带我去X, 我要去X, 送我去X, 帮我导航一下去X, 开导航去X
  { pattern: /(?:导航|带我|送我|我要|我想|想要|我得)\s*(?:一下)?\s*(?:去|到|回)\s*(?<query>.+)/, reject: ACTIVITY_ZH },
  // 去X怎么走, X怎么走, 到X怎么走, 怎么去X
  {
    pattern: /^(?:请问)?(?:去|到)?(?<query>[^，,。？?！!]{1,30}?)(?:要)?怎么(?:走|去)[吧呢啊呀?？。!！\s]*$/,
    reject: NO_PLACE_ZH
  },
  { pattern: /怎么(?:去|到)\s*(?<query>[^，,。？?！!]{1,30})/, reject: /^(?:掉|除|做|办)/ },
  // 规划(一条)?去X的路线, 去X的路线
  { pattern: /(?:规划|查|找|看看)?(?:一?条)?(?:去|到)(?<query>[^，,。？?！!]{1,30}?)的路线/ },
  // 导航X: a destination straight after 导航, but not a question about navigation itself.
  { pattern: /(?:开始|启动|打开|开)?导航(?:一下)?\s*(?<query>[^，,。？?！!]{2,30})/, reject: ABOUT_NAVIGATION_ZH },
  // navigate (me) to, take/get/drive/guide me to, directions to, route (me) to, start navigation to, show me the way to
  {
    pattern:
      /(?:navigate|directions|route)(?:\s+(?:me|us))?\s+to\s+(?<query>.+)|(?:guide|take|get|drive|bring)\s+(?:me|us)(?:\s+(?:a\s+)?(?:route|directions|the\s+way))?\s+to\s+(?<query2>.+)/i
  },
  { pattern: /(?:start|begin|open)\s+(?:the\s+)?navigation\s+(?:to|for)\s+(?<query>.+)/i },
  { pattern: /(?:show|tell)\s+(?:me|us)\s+(?:the\s+)?way\s+to\s+(?<query>.+)/i },
  { pattern: /how\s+(?:do|can|would|should)\s+(?:i|we)\s+(?:get|go)\s+to\s+(?<query>.+)/i, reject: ACTIVITY_EN },
  {
    pattern:
      /(?:i|we)\s*(?:'d|\s+would|\s+want|\s+need|\s+wanna)\s+(?:like\s+)?(?:to\s+)?(?:go|get)\s+to\s+(?<query>.+)/i,
    reject: ACTIVITY_EN
  }
];

function matchNavigation(raw: string): DeviceCommand | null {
  // Stop is checked before start so "停止导航" is never read as a destination.
  if (
    /(停止|结束|取消|退出|关闭|关掉|关)\s*导航/.test(raw) ||
    /导航.{0,2}(停|关)(掉|了|下|一下)/.test(raw) ||
    /(stop|end|cancel|exit|quit|turn\s+off|close)\s+(the\s+)?(navigation|navigating|directions|route\s+guidance)/i.test(
      raw
    ) ||
    /stop\s+navigating/i.test(raw)
  ) {
    return { action: "navigation.stop", args: {} };
  }
  const homeOrWork = matchHomeOrWork(raw);
  if (homeOrWork) return homeOrWork;
  for (const { pattern, reject } of NAVIGATION_STARTS) {
    const groups = pattern.exec(raw)?.groups;
    const query = clean(groups?.query ?? groups?.query2 ?? "")
      .replace(/^(?:the\s+way\s+to\s+)/i, "")
      .replace(/\s*(?:please|for me|now|thanks|thank you)$/i, "")
      .replace(/(?:吧|吗|呢|啊|呀|一下)$/, "")
      .trim();
    if (!query || reject?.test(query)) continue;
    // "我想回家了" and "I want to go to the office" are talk about home or work, not a request: only the
    // grammar above, which wants a clear request, may turn those words into a destination.
    if (isHomeOrWork(query)) continue;
    return { action: "navigation.start", args: { query } };
  }
  return null;
}

/** Which of the two places everyone has a request for names, once, in the words a profile uses. */
type SavedPlaceKind = "home" | "work";

function isHomeOrWork(query: string): boolean {
  const word = query.replace(/(?:了|啦|吧|啊|呀)$/u, "");
  const label = normalizePlaceLabel(word);
  return label === "home" || label === "work" || /^(?:上班|下班)$/u.test(word);
}

function placeKind(word: string): SavedPlaceKind | undefined {
  if (/^上班$/u.test(word)) return "work";
  const label = normalizePlaceLabel(word);
  return label === "home" || label === "work" ? label : undefined;
}

/** What is said before a request for directions: a wake word, a courtesy. */
const COURTESY_ZH = /^(?:max[\s,，]*)?(?:(?:请|麻烦你?|帮我|给我|你)\s*)*/iu;
const TRAILING_ZH = /(?:[，,。.!！?？\s]|吧|啊|呀|哈|谢谢|好吗|可以吗|一下)+$/u;
const PLACE_ZH = "(家里|我家|家|我公司|公司|单位|办公室|上班)";
/** 带我回家, 导航去公司, 送我去上班: a request that names its way of asking. */
const HOME_WORK_ASKED_ZH = new RegExp(
  `^(?:(?:开始|启动|打开|开)?导航(?:一下)?|带我们?|送我们?|载我|领我|陪我|开车送我|规划(?:一条)?(?:去|回|到)?)\\s*(?:回去|返回|去|到|回|往)?\\s*${PLACE_ZH}$`,
  "u"
);
/** 回家, 去公司: said on its own, a request. */
const HOME_WORK_BARE_ZH =
  /^(?:回家里|回我家|回家|回公司|回单位|回办公室|去公司|到公司|去单位|到单位|去办公室|到办公室)$/u;
const COURTESY_EN = /^(?:(?:hey\s+)?max[\s,]*)?(?:(?:please|can you|could you|would you|will you)\s+)*/iu;
const TRAILING_EN = /(?:[\s,.!?]|please|thanks|thank you|now|for me)+$/iu;
const HOME_WORK_ASKED_EN = new RegExp(
  "^(?:(?:navigate|route)(?:\\s+(?:me|us))?|(?:take|drive|bring|get|guide|send)\\s+(?:me|us)|(?:give\\s+(?:me|us)\\s+)?directions|(?:start|begin)\\s+navigation|show\\s+(?:me|us)\\s+the\\s+way)(?:\\s+back)?(?:\\s+(?:to|for))?\\s+(.+)$",
  "iu"
);

/** "带我回家", "navigate to work": the request for the user's own home or work, to be resolved to an address by
 *  the relay before anything reaches the device. Nothing that merely talks about home or work matches. */
function matchHomeOrWork(raw: string): DeviceCommand | null {
  const zh = raw.replace(COURTESY_ZH, "").replace(TRAILING_ZH, "");
  const asked = HOME_WORK_ASKED_ZH.exec(zh);
  const word = asked?.[1] ?? (HOME_WORK_BARE_ZH.test(zh) ? zh.replace(/^(?:回|去|到)/u, "").replace(/^我/u, "") : "");
  const zhKind = word ? placeKind(word) : undefined;
  if (zhKind) return { action: "navigation.start", args: { query: zhKind === "home" ? "家" : "公司", place: zhKind } };
  const en = raw.replace(COURTESY_EN, "").replace(TRAILING_EN, "");
  const english = HOME_WORK_ASKED_EN.exec(en)?.[1];
  const enKind = english ? placeKind(english.trim()) : undefined;
  if (enKind) return { action: "navigation.start", args: { query: enKind, place: enKind } };
  return null;
}

/** What the relay does with a request to navigate, once it knows what the user has said about their places. */
export type NavigationPlan =
  { kind: "send"; command: DeviceCommand; speech?: string } | { kind: "ask"; speech: string };

/** The address a place stands for, when the user has said it. Present only where Max remembers the user. */
export type SavedPlaceLookup = (label: string) => string | undefined;

/** The line for a home or work the relay does not know. Where nothing is remembered it does not promise to. */
function placeAskSpeech(place: SavedPlaceKind, canRemember: boolean): string {
  const word = place === "home" ? "家" : "公司";
  return canRemember
    ? `我还不知道你${word}在哪里。告诉我，比如“我${word}在某某路”，我就记住。`
    : `我不知道你${word}在哪里。请直接说地址，比如“导航到某某路”。`;
}

/** What is said when navigation starts to a saved place: its name, never the address. */
function placeNavSpeech(place: string): string {
  if (place === "home") return "好的，导航回家。";
  if (place === "work") return "好的，导航去公司。";
  return `好的，导航去${place}。`;
}

/**
 * Settles where a navigation.start goes before the device is told. "家" or "work" is never a destination a map
 * can find: the user's home or work is the address they gave, and with none the relay asks for it instead of
 * sending a word that would be searched for as a place. A named place ("妈妈家") is looked up the same way and
 * stays as spoken when there is no such place.
 */
export function planNavigation(command: DeviceCommand, savedPlace?: SavedPlaceLookup): NavigationPlan {
  if (command.action !== "navigation.start") return { kind: "send", command };
  const { query, place } = command.args;
  const address = savedPlace?.(place ?? query);
  if (address) {
    return {
      kind: "send",
      command: { action: "navigation.start", args: { query: address } },
      speech: placeNavSpeech(place ?? query)
    };
  }
  if (place) return { kind: "ask", speech: placeAskSpeech(place, savedPlace !== undefined) };
  return { kind: "send", command };
}

/** Ordinary device-result deadline. Navigation gets longer below because route
 *  planning includes the phone/RDK handoff before the result returns. */
export const DEVICE_RESULT_TIMEOUT_MS = 8_000;
/** Includes a 30-second GPS acquisition, 7-second route lookup, and a
 *  60-second destination confirmation window, plus a transport margin. */
export const NAVIGATION_RESULT_TIMEOUT_MS = 105_000;

const FAILURE_SPEECH: Record<string, string> = {
  "permission.contacts": "我没有通讯录权限，去设置里开启后我再帮你拨号。",
  "permission.music": "我没有音乐库权限，去设置里开启后我再帮你播放。",
  "device.locked": "手机锁屏了，解锁后我再执行。",
  "unsafe.speed": "骑行中我不发短信，停车以后我再帮你发。",
  "player.unsupported": "当前平台不支持控制这个音乐应用，请使用音乐卡片中的可用来源或本机音乐。",
  "music.qq.integrationRequired": "请在 QQ 音乐中播放或切歌，当前平台尚未接入 QQ 音乐播放授权。",
  "music.emptyQueue": "还没有播放队列，请在应用里的音乐卡片上点选择音乐。",
  "music.unavailable": "音乐暂时无法播放，请检查音乐卡片中的提示和当前播放来源。",
  "music.busy": "音乐正在准备，请稍后重试。",
  "music.queueEnd": "已经到播放队列末尾了，请选择更多音乐。",
  "music.controlUnavailable": "当前音乐应用不支持这个播放操作。",
  "music.playerUnavailable": "没有找到这个音乐应用的播放队列，请先在该应用中选择音乐。",
  "permission.musicControl": "请先在音乐卡片上点控制音乐应用，按提示授权后再试。",
  "gallery.uploadFailed": "照片或视频上传失败，请检查连接后再试。",
  "action.invalid": "这个设备操作暂时不支持。",
  "action.unknown": "这个设备操作暂时不支持。",
  "device.unavailable": "设备暂时无法完成这个操作，请检查权限后再试。",
  "permission.device": "没有执行这个操作所需的设备权限，请在系统设置中检查。",
  // Shared by the phone's destination.show device action and the relay's own
  // nav.request handling (server/routing.ts) and the embedded navigation
  // controller's device.result reason — one reason code, one truthful line.
  "destination.notFound": "没找到这个地方。",
  "route.unavailable": "路线规划失败。",
  // The relay's Amap key is refused, or its quota is used up (server/navigation-health.ts): no route can be
  // planned for anyone, and "路线规划失败" would send the rider off to try other places.
  "navigation.keyRejected": "这台服务器的导航服务还没配置好，请告诉管理员。",
  "navigation.quotaExhausted": "今天的导航用量已经用完了，明天再试。",
  "contact.notFound": "通讯录里没找到这个人。",
  "torch.unavailable": "这台设备没有可用的手电筒。",
  "permission.camera": "我没有相机权限，去设置里开启后我再帮你拍。",
  "storage.full": "存储快满了，导出或删除一些内容后我再帮你拍。",
  // The phone sheds camera and other heavy work when it overheats or enters a
  // power-saving mode; the voice session and crash detection keep running.
  "device.hot": "手机过热，这个操作先暂停，语音和摔车检测照常。",
  "device.powerSave": "手机在省电模式，暂时不录像。",
  // A phone app refuses what would cover its crash screen, or play over its
  // alarm, from the check-in until the incident is over. A call or a message
  // the rider asks for is still carried out, which is why the line offers them.
  "crash.incident": "正在处理疑似摔车，先不做这个。需要的话，我可以帮你打电话或发短信。",
  "camera.recording": "已经在录了。",
  "camera.notRecording": "现在没有在录像。",
  "shutdown.notPending": "现在没有要关机。",
  "capture.failed": "拍摄没成功。",
  "vision.sharingOff": "我现在不能看。",
  "navigation.notActive": "现在没有在导航。",
  "permission.location": "我没有定位权限，去设置里开启后我再帮你导航。",
  "gallery.empty": "相册里还没有照片或视频。",
  "gallery.unreadable": "这段内容我处理不了。",
  // Embedded (helmet) refusals. Worded generically because "device.noScreen"
  // serves both gallery.open and destination.show. Navigation gets its own code
  // rather than borrowing device.noPhone: audio-only turn-by-turn needs neither
  // a phone nor a screen, so either would be a false explanation.
  "device.noScreen": "头盔上没有屏幕，看不了。",
  "device.noPhone": "头盔上没有手机功能，这个我做不了。",
  "device.notYet": "这个功能头盔上还没上线。",
  // A navigation.start that never reaches a route (rider cancels mid-flight,
  // or a later stage supersedes it) reports this reason on its device.result
  // rather than the generic "导航操作没成功。".
  "navigation.cancelled": "已取消导航。",
  // A phone app does not start this from a typed chat: guidance runs on the location and voice of hands-free.
  "text.chat": "打字聊天时还不能做这个，请开启免提后再说一次。",
  "location.unavailable": "手机定位未连接，请打开 Max 并开始头盔骑行。"
};

/** Spoken names for the fallback line, so a failure with no known reason still
 *  tells the rider *what* failed rather than "something". */
const ACTION_LABELS: Record<DeviceActionName, string> = {
  "torch.set": "手电筒",
  "volume.set": "音量",
  "music.control": "音乐",
  "sms.compose": "短信",
  "call.dial": "电话",
  "destination.show": "目的地",
  "camera.photo": "拍照",
  "camera.record": "录像",
  "camera.look": "看看",
  "gallery.open": "相册",
  "gallery.describe": "描述照片",
  "vision.watch": "环境观察",
  "navigation.start": "导航",
  "navigation.stop": "导航",
  "system.shutdown": "关机"
};

/** The line Max speaks when a command did not succeed. Never claims success and
 *  never invents a cause it was not given. */
export function deviceFailureSpeech(
  action: DeviceActionName,
  status: DeviceActionStatus,
  reason: string | undefined
): string {
  if (status === "ok") throw new Error("deviceFailureSpeech called for a successful command");
  // A route the relay could not plan because Amap refuses its key says so, rather than "路线规划失败".
  const navigation = action === "navigation.start" && reason === "route.unavailable" && navigationServiceProblem();
  if (navigation) {
    return FAILURE_SPEECH[navigation.kind === "key-rejected" ? "navigation.keyRejected" : "navigation.quotaExhausted"]!;
  }
  if (reason && FAILURE_SPEECH[reason]) return FAILURE_SPEECH[reason];
  return `${ACTION_LABELS[action]}操作没成功。`;
}

const CONTACT_PLACEHOLDER = "[联系人]";

/** Strips spoken contact names before a rider turn is persisted for QA. Phone
 *  numbers never reach the relay at all; names would otherwise land in stored
 *  transcripts via metrics.recordTranscriptTurn. */
export function redactContactNames(text: string): string {
  // By the frame the name is said in, not by whether a command came of it: "别给老王打电话"
  // is no command, and it names the contact all the same.
  const raw = text.trim();
  const sms = matchSms(raw);
  if (sms) return sms.name ? text.replace(sms.name, CONTACT_PLACEHOLDER) : text;
  // "call the police" names nobody.
  if (EMERGENCY_NUMBERS.some(([pattern]) => pattern.test(raw))) return text;
  const call = matchCall(raw);
  return call?.action === "call.dial" && call.args.name ? text.replace(call.args.name, CONTACT_PLACEHOLDER) : text;
}

export type DeviceReconciliation = { truncate: boolean; speech: string | undefined };

/** Formats the whole-ride distance the way the relay speaks it: one decimal
 *  place below 10 km, a whole number at or above (10_000 m → "10", never
 *  "10.0"). Round-then-branch: round to one decimal FIRST, then branch on
 *  THAT rounded value. Branching on the raw km value first (distanceMeters <
 *  10_000 ? km.toFixed(1) : …) put every meter in [9_950, 9_999] on the
 *  one-decimal branch, and toFixed(1) rounds 9.975..9.999 up to "10.0" —
 *  the double-digit whole number bleeding a decimal back in. Rounding first
 *  (9_975 m → 9.975 → 10.0 → 10 >= 10) sends it to the whole-number branch
 *  instead, so it renders "10", matching every other value at or above 10 km.
 *
 *  The whole-number branch itself rounds the RAW km value (distanceMeters /
 *  1000), never `roundedKm` — rounding twice compounds: 10_460 m → 10.46 km
 *  → round to 1 decimal → 10.5 → round again → "11", when 10.46 km's one
 *  correct rounding is "10". `roundedKm` exists only to decide which branch
 *  applies; each branch does its own single, final rounding from the raw
 *  value. */
function formatRouteKm(distanceMeters: number): string {
  const km = distanceMeters / 1000;
  const roundedKm = Math.round(km * 10) / 10;
  return roundedKm >= 10 ? String(Math.round(km)) : roundedKm.toFixed(1);
}

/** The relay-spoken start summary, composed from the exact nav.route payload
 *  once `createNavHandler` has resolved a destination and planned a route.
 *  Pure so the wording is table-testable without a provider or a socket. */
export function navRouteOkSpeech(destinationName: string, distanceMeters: number, etaSeconds: number): string {
  const minutes = Math.ceil(etaSeconds / 60);
  return `已找到${destinationName}，全程${formatRouteKm(distanceMeters)}公里，预计${minutes}分钟。仅供参考，请注意实际路况。`;
}

/** The relay-spoken reroute-success line. Fired only by createNavHandler's
 *  FRESH, non-superseded, successful reroute path (see its
 *  onRerouteAnnounced option) — never for the cache-resend fast path, a
 *  superseded reroute, or a nav.error. Relay-side lines carry 。, the same
 *  trailing-punctuation convention navRouteOkSpeech uses. Exported (rather
 *  than inlined at the routing.ts call site) so the composer and its
 *  wording live in one place and the tests assert against the same
 *  constant instead of a duplicated string literal. */
export const REROUTE_OK_SPEECH = "已重新规划路线。";

/** The short line Max speaks when an action succeeds. Deterministic and tied to
 *  the real device result, so the rider hears the truth ("拍好了", "开始录像")
 *  instead of the model's chatter or a mistaken safety refusal. navigation.start
 *  returns undefined here for a different reason than the other actions below
 *  it that share this shape (dialing, SMS: system UI owns their confirmation):
 *  at dispatch time the relay has not resolved a destination or planned a
 *  route yet, so there is no summary to speak. `createNavHandler`'s
 *  `onRouteAnnounced` composes the real line via `navRouteOkSpeech` once the
 *  route is known, and attaches it after the fact through
 *  `PendingDeviceCommands.attachOkSpeech` — see server/session-controller.ts. */
export function deviceSuccessSpeech(command: DeviceCommand): string | undefined {
  switch (command.action) {
    case "camera.photo":
      return "拍好了。";
    case "camera.record":
      return command.args.start ? "开始录像。" : "已停止录像。";
    case "navigation.stop":
      return "已取消导航。";
    case "system.shutdown":
      // The board's countdown tones are the ground truth; this line matches
      // them rather than promising an instant poweroff.
      return command.args.cancel ? "已取消关机。" : "好的，10秒后关机；说取消关机可以撤销。";
    case "camera.look":
      // A filler, not the answer. The description arrives seconds later and is
      // spoken separately; silence here reads as "he didn't hear me" and gets
      // the question repeated, which would send a second frame.
      return "我看看…";
    case "gallery.describe":
      // A filler, not the answer. The description arrives seconds later and is
      // spoken separately; silence here reads as "he didn't hear me" and gets
      // the question repeated, which would send a second request.
      return "我看看…";
    case "torch.set":
      return command.args.on ? "手电筒开了。" : "手电筒关了。";
    case "volume.set":
      return command.args.direction === "up" ? "音量调大了。" : "音量调小了。";
    case "gallery.open":
      return "相册打开了。";
    case "vision.watch":
      return command.args.on ? "已开启环境观察。" : "已关闭环境观察。";
    case "music.control":
      switch (command.args.control) {
        case "play":
          return "开始播放。";
        case "pause":
          return "已暂停。";
        case "next":
          return "下一首。";
        case "previous":
          return "上一首。";
      }
      return undefined;
    default:
      return undefined;
  }
}

/** Decides what the relay does about a result. Pure so every branch is testable
 *  without a provider or a socket. On success, speaks the deterministic
 *  confirmation (cutting the model) when the action has one; otherwise stays
 *  silent so the action's own confirmation path stands. */
export function reconcileDeviceResult(
  action: DeviceActionName,
  result: { status: DeviceActionStatus; reason?: string; detail?: string },
  okSpeech?: string
): DeviceReconciliation {
  if (result.status === "ok") {
    return okSpeech ? { truncate: true, speech: okSpeech } : { truncate: false, speech: undefined };
  }
  const speech = result.detail?.trim() || deviceFailureSpeech(action, result.status, result.reason);
  return { truncate: true, speech };
}

export type IssuedDeviceCommand = {
  commandId: string;
  action: DeviceActionName;
  issuedAt: number;
  expiresAt: number;
  /** Deterministic confirmation to speak on success; see deviceSuccessSpeech. */
  okSpeech?: string;
  /** The line is the relay's own and stands: the route summary names the address, which a saved place does not say. */
  keepOkSpeech?: boolean;
  question?: string;
  /** The requested vision.watch toggle state. Task 3 flips the embedded
   *  watch governor on the matching device.result "ok". */
  watchOn?: boolean;
  /** Stateful follow-up target captured when the command was issued. */
  activity?: DeviceActivityIntent;
  /** Relay-owned route retirement, captured when navigation.stop is issued. */
  onNavigationStopped?: () => void;
};

/** Tracks dispatched commands so no command can be left pending forever. */
export class PendingDeviceCommands {
  private readonly pending = new Map<string, IssuedDeviceCommand>();

  issue(
    action: DeviceActionName,
    okSpeech?: string,
    now: number = Date.now(),
    question?: string,
    watchOn?: boolean,
    activity?: DeviceActivityIntent
  ): IssuedDeviceCommand {
    const expiresAt = now + (action === "navigation.start" ? NAVIGATION_RESULT_TIMEOUT_MS : DEVICE_RESULT_TIMEOUT_MS);
    const issued: IssuedDeviceCommand = {
      commandId: randomUUID(),
      action,
      issuedAt: now,
      expiresAt,
      okSpeech,
      question,
      watchOn,
      ...(activity === undefined ? {} : { activity })
    };
    this.pending.set(issued.commandId, issued);
    return issued;
  }

  resolve(commandId: string, now: number = Date.now()): IssuedDeviceCommand | undefined {
    const issued = this.pending.get(commandId);
    if (!issued || now >= issued.expiresAt) return undefined;
    this.pending.delete(commandId);
    return issued;
  }

  /** Looks up a still-pending command WITHOUT consuming it. Used to verify a
   *  `camera.frame`'s commandId corresponds to a `camera.look` this relay
   *  actually issued, before paying for a vision-model call on whatever image
   *  arrived — the frame is not itself the command's result and must not
   *  resolve (and thereby delete) the entry that the later `device.result`
   *  for the same commandId still needs to resolve. */
  peek(commandId: string, now: number = Date.now()): IssuedDeviceCommand | undefined {
    const issued = this.pending.get(commandId);
    return issued && now < issued.expiresAt ? issued : undefined;
  }

  /** Attaches okSpeech to the most recently issued unexpired command with this
   *  action — used by navigation.start, whose real confirmation is not known
   *  at dispatch time (see navRouteOkSpeech / createNavHandler's
   *  onRouteAnnounced). Silent no-op when none is outstanding: expired, or a
   *  reroute forward with no start currently in flight. Ties break by
   *  insertion order; last write wins if called more than once. */
  attachOkSpeech(action: DeviceActionName, okSpeech: string, now: number = Date.now()): void {
    let target: IssuedDeviceCommand | undefined;
    for (const issued of this.pending.values()) {
      if (issued.action !== action || now >= issued.expiresAt) continue;
      if (!target || issued.issuedAt >= target.issuedAt) target = issued;
    }
    if (target && !target.keepOkSpeech) target.okSpeech = okSpeech;
  }

  /** Removes and returns every command that has outlived the timeout. */
  expire(now: number = Date.now()): IssuedDeviceCommand[] {
    const expired: IssuedDeviceCommand[] = [];
    for (const issued of this.pending.values()) {
      if (now >= issued.expiresAt) expired.push(issued);
    }
    for (const issued of expired) this.pending.delete(issued.commandId);
    return expired;
  }

  nextExpiryAt(): number | undefined {
    let next: number | undefined;
    for (const issued of this.pending.values()) {
      if (next === undefined || issued.expiresAt < next) next = issued.expiresAt;
    }
    return next;
  }
}

function matchCall(raw: string): DeviceCommand | null {
  // The name ends where what to say begins: "打电话给妈妈说…".
  const zh = /(?:打电话给|打给|呼叫|拨给)\s*(?<name>[^\s，,。说]{1,12})/.exec(raw);
  if (zh?.groups?.name) {
    const name = clean(zh.groups.name);
    if (name) return { action: "call.dial", args: { name } };
  }
  const en = /\bcall\s+(?<name>[A-Za-z一-鿿][^\s,.]*)/i.exec(raw);
  if (en?.groups?.name) {
    const name = clean(en.groups.name);
    if (name) return { action: "call.dial", args: { name } };
  }
  return null;
}

/**
 * Companion pairing voice confirm. Deliberately narrow — the registry calls
 * this ONLY while a pairing confirm is pending on the device, so ordinary
 * conversation can never bind a phone. Decline wins over accept so 取消确认
 * ("cancel the confirmation") cannot pair.
 */
export function matchPairConfirmReply(text: string): "accept" | "decline" | undefined {
  if (/取消/.test(text)) return "decline";
  if (/确认/.test(text)) return "accept";
  return undefined;
}
