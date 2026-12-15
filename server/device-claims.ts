/**
 * What the assistant says it is doing on the device, against what the relay did.
 *
 * Device actions come from the user's words (server/device-actions.ts), never from the model: a voice
 * model that cannot call functions still answers "好的，正在关闭手电筒" to words the grammar missed, and
 * the light stays on (2026-12-14). Each finished sentence of a reply is read for such a claim. Where the
 * user's own words named the same thing and the action is a harmless switch, the relay does it, and the
 * device's result is what the user then hears. Otherwise the claim is cut off and the user is told
 * nothing was done.
 *
 * Lexical like the navigation guard (shared/nav-fabrication.ts), and for the same reasons. It is narrow on
 * purpose: only "doing it now" or "done" said of an action counts, never a mention, an instruction, an
 * offer or a list of what the assistant can do. A claim it misses is heard as before.
 */

import { actionAllowedOn, extractDeviceCommand, type DeviceActionName, type DeviceCommand } from "./device-actions";

/** What the relay says in place of a claim it could not make true. Translated in relay-speech.ts. */
export const UNDONE_LINE = "我刚才没有真的执行这个操作，请再说一遍。";

/** Actions a reply may claim and the relay can check. Navigation to a place has its own guard. */
const CLAIMABLE = new Set<DeviceActionName>([
  "torch.set",
  "camera.record",
  "camera.photo",
  "music.control",
  "volume.set",
  "navigation.stop",
  "call.dial",
  "sms.compose"
]);

/** Switches the relay sends on a claim, when the user named the same thing: nothing that records or
 *  reaches another person. A photo or a recording is taken only on the user's own words. */
const ACTED_ON_CLAIM = new Set<DeviceActionName>(["torch.set", "music.control", "volume.set", "navigation.stop"]);

/** The words that name what an action acts on, in the user's turn. */
const NAMED_IN_WORDS: Partial<Record<DeviceActionName, RegExp>> = {
  "torch.set":
    /(手电|闪光灯|(?<!红绿|路|车|台|信号)灯|照明|flash\s?light|torch|(?<!traffic\s|street\s|head)\blights?\b)/i,
  "music.control": /(音乐|歌|曲|music|song|track|playback)/i,
  "volume.set": /(声音|音量|大声|小声|听不清|听不见|volume|louder|quieter|softer|can'?t hear)/i,
  "navigation.stop": /(导航|路线|navigation|directions|route)/i
};
/** Whether the user's words ask for what the claim does, and not its opposite: "太亮了" turns nothing on,
 *  "声音太小了" turns nothing down, "我想听音乐" pauses nothing. */
function askedThatWay(command: DeviceCommand, words: string): boolean {
  switch (command.action) {
    case "torch.set":
      return (command.args.on ? /(打开|开启|点亮|开|\bon\b)/i : /(关|灭|熄|\boff\b|\bkill\b|\bcut\b)/i).test(words);
    case "volume.set":
      return (
        command.args.direction === "up"
          ? /(大声|大一?点|调大|调高|太小|太轻|听不清|听不见|louder|volume up|turn (?:it )?up|speak up|can'?t hear|too quiet)/i
          : /(小声|小一?点|调小|调低|太大|太吵|太响|quieter|softer|volume down|turn (?:it )?down|too loud|lower)/i
      ).test(words);
    case "music.control":
      return {
        play: /(放|播|听|继续|来点|\b(?:play|resume|put on|listen)\b)/i,
        pause: /(停|暂停|关|安静|\b(?:pause|stop|turn off|quiet)\b)/i,
        next: /(下一|切|换|\b(?:next|skip|another)\b)/i,
        previous: /(上一|\b(?:previous|back|last)\b)/i
      }[command.args.control].test(words);
    case "navigation.stop":
      return /(停|结束|取消|关|退出|不用|\b(?:stop|end|cancel|exit|quit|off)\b)/i.test(words);
    default:
      return false;
  }
}
/** "它", "it": the thing last switched, when the claim names that one. */
const POINTS_BACK = /(它|这个|那个|\bit\b|\bthat\b)/i;

/** The action verb straight after a "doing it now": 正在关闭, 这就帮你打开, 已经把手电筒关掉. */
const DOING_ZH =
  /(?:正在|已经|已|这就|马上|立刻|现在就)(?:为你|给你|帮你|替你)?(?:把[^，。！？,.!?]{1,8}?)?(?:给)?(?:准备)?(?:打开|开启|开|关闭|关掉|关上|关|熄灭|开始|停止|结束|拍|录|播放|放|暂停|切|调大|调小|调高|调低|拨打|打给|发送|发)/;
/** "I'm turning", "I've turned", "turning off the…" at the start of a sentence. Not "I'll": a promise. */
const DOING_EN =
  /\b(?:i'?m|i am|i'?ve|i have)\s+(?:now\s+|just\s+|already\s+)?(?:turn|switch|shut|start|stop|tak|took|play|paus|call|dial|send|sent)\w*|^(?:(?:ok(?:ay)?|sure|done|alright|right)[\s,!.]+)?(?:now\s+)?(?:turning|switching|starting|stopping|taking|playing|pausing|calling|dialing|sending)\b/i;
/** A refusal, a condition, an offer, a question, an instruction or a list of abilities. */
const NOT_DOING =
  /(没法|无法|不能|不了|没有|还没|做不到|不支持|暂不|不会|不用|不要|别|如果|可以说|你可以|就行|记得|建议|下次|的时候|功能|要不要|需要我|是否|吗|？|\?|\bnot\b|n'?t\b|cannot|unable|\bif\b|\bwhen(?:ever)?\b|\bonce\b|as soon as|\blater\b|\bis\b|\bare\b|\b(?:helps?|makes?|keeps?|gives?|lets|can|will|would|could|may|might)\b|you can|just say|just ask|try saying|remember|would you like|do you want|shall i|should i|not supported)/i;

/** The model's -ing and -ed forms, as the grammar reads a request. */
const VERB_FORMS: Array<[RegExp, string]> = [
  [/\bturn(?:ing|ed)\b/gi, "turn"],
  [/\bswitch(?:ing|ed)\b/gi, "switch"],
  [/\bshutting\b/gi, "shut"],
  [/\bstart(?:ing|ed)\b/gi, "start"],
  [/\bstopp(?:ing|ed)\b/gi, "stop"],
  [/\b(?:taking|took|taken)\b/gi, "take"],
  [/\bplay(?:ing|ed)\b/gi, "play"],
  [/\bpaus(?:ing|ed)\b/gi, "pause"]
];

/** "手电筒已经关了", "the flashlight is off now": the state, said as done, as a whole sentence. Checked
 *  before NOT_DOING (it holds "is"), with its own refusals. */
const TORCH_DONE_ZH = /(?:手电筒|手电|闪光灯)(?:已经?|现在)?(?:给你)?(打开|开启|开|关闭|关掉|关上|关|熄灭)(?:好)?了/;
const TORCH_DONE_EN = /\b(?:flash\s?light|torch)\s+(?:is|are)\s+(?:now\s+)?(on|off)(?:\s+now)?[\s.!。！]*$/i;

/** The device action a finished sentence of the assistant's says it is doing or has done, or null. */
export function claimedDeviceCommand(sentence: string): DeviceCommand | null {
  return claimIn(sentence)?.command ?? null;
}

type Claim = { command: DeviceCommand; state: boolean };

/** The claim in a sentence, and whether it is said as how things are (`state`) rather than as doing. */
function claimIn(sentence: string): Claim | null {
  const text = sentence.trim();
  if (!text) return null;
  const done = TORCH_DONE_ZH.exec(text) ?? TORCH_DONE_EN.exec(text);
  if (done && !/(没|不|还|吗|\?|？|\bnot\b|n'?t\b)/i.test(text)) {
    return { command: { action: "torch.set", args: { on: !/^(?:关|熄|off)/i.test(done[1]!) } }, state: true };
  }
  if (NOT_DOING.test(text)) return null;
  if (!DOING_ZH.test(text) && !DOING_EN.test(text)) return null;
  let read = text;
  for (const [form, base] of VERB_FORMS) read = read.replace(form, base);
  const command = extractDeviceCommand(read);
  return command && CLAIMABLE.has(command.action) ? { command, state: false } : null;
}

/** "手电筒开着吗", "is it on?": the user asked how things are, which the reply may answer. */
const ASKS_STATE = /(吗|么|是不是|有没有|开着|关着|[?？]|^(?:is|are|was|did|does)\b)/i;

/** The finished sentences of a reply so far: up to the last mark that ends one. */
export function finishedSentences(reply: string): string {
  const end = Math.max(...[..."。！？.!?；;\n"].map((mark) => reply.lastIndexOf(mark)));
  return end < 0 ? "" : reply.slice(0, end + 1);
}

export type ClaimJudgement =
  | { kind: "none" }
  /** The user named it, the switch is harmless and the relay can send it: do it. */
  | { kind: "act"; command: DeviceCommand }
  /** Said as done, and it was not: cut it off and say so. */
  | { kind: "undone"; command: DeviceCommand };

/**
 * What to do about what a reply says it did. `commanded`: the user's own words of this turn already sent
 * a command, which the device's result then speaks for. `alreadyAs`: the device is, or was just asked to
 * be, as the claim says, so the claim is a report and not a fabrication. `lastSwitched`: the action of the
 * thing last switched, for a user who said "it".
 */
export function judgeDeviceClaim(input: {
  reply: string;
  userText: string;
  commanded: boolean;
  platform: string | undefined;
  alreadyAs: (command: DeviceCommand) => boolean;
  lastSwitched?: DeviceActionName;
}): ClaimJudgement {
  if (input.commanded) return { kind: "none" };
  const sentences = input.reply.split(/(?<=[。！？.!?；;\n])/);
  const claim = sentences.map(claimIn).find(Boolean) ?? null;
  if (!claim || input.alreadyAs(claim.command)) return { kind: "none" };
  const { command } = claim;
  // An answer to "is it on?" may be wrong, but it is not something to switch on its word.
  if (claim.state && ASKS_STATE.test(input.userText.trim())) return { kind: "none" };
  const named =
    NAMED_IN_WORDS[command.action]?.test(input.userText) ||
    (POINTS_BACK.test(input.userText) && input.lastSwitched === command.action);
  const way = askedThatWay(command, input.userText);
  if (
    !claim.state &&
    way &&
    named &&
    ACTED_ON_CLAIM.has(command.action) &&
    actionAllowedOn(command.action, input.platform)
  ) {
    return { kind: "act", command };
  }
  return { kind: "undone", command };
}
