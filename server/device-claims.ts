/**
 * What the assistant says it is doing on the device, against what the relay did.
 *
 * Device actions come from the user's words (server/device-actions.ts), never from the model: a voice
 * model that cannot call functions still answers "好的，正在关闭手电筒" to words the grammar missed, and
 * the light stays on (2026-12-14). Each finished sentence of a reply is read for such a claim, which is
 * cut off, and the user told that nothing was done. The claim is never carried out: what the user wanted
 * can only be read from the user's own words ("别关手电筒" and "怎么关手电筒" are not requests), and
 * reading it from the model's was found to switch things the user had refused.
 *
 * Lexical like the navigation guard (shared/nav-fabrication.ts), and for the same reasons. It is narrow on
 * purpose: only "doing it now" or "done" said of an action counts, never a mention, an instruction, an
 * offer or a list of what the assistant can do. A claim it misses is heard as before.
 */

import { extractDeviceCommand, type DeviceActionName, type DeviceCommand } from "./device-actions";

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
const ASKS_STATE = /(吗|么|是不是|有没有|开着|关着|怎么样|状态|[?？]|^(?:is|are|was|did|does|what)\b|\bstatus\b)/i;

/** The finished sentences of a reply so far: up to the last mark that ends one. */
export function finishedSentences(reply: string): string {
  const end = Math.max(...[..."。！？.!?；;\n"].map((mark) => reply.lastIndexOf(mark)));
  return end < 0 ? "" : reply.slice(0, end + 1);
}

export type ClaimJudgement =
  | { kind: "none" }
  /** Said as done, and it was not: cut it off and say so. */
  | { kind: "undone"; command: DeviceCommand };

/**
 * What to do about what a reply says it did. `commanded`: the user's own words of this turn already sent
 * a command, which the device's result then speaks for. `alreadyAs`: the device is, or was just asked to
 * be, as the claim says, so the claim is a report and not a fabrication.
 */
export function judgeDeviceClaim(input: {
  reply: string;
  userText: string;
  commanded: boolean;
  alreadyAs: (command: DeviceCommand) => boolean;
}): ClaimJudgement {
  if (input.commanded) return { kind: "none" };
  const sentences = input.reply.split(/(?<=[。！？.!?；;\n])/);
  const claim = sentences.map(claimIn).find(Boolean) ?? null;
  if (!claim || input.alreadyAs(claim.command)) return { kind: "none" };
  // An answer to "is it on?" may be wrong, but the user asked how it is, and hears the model's answer.
  if (claim.state && ASKS_STATE.test(input.userText.trim())) return { kind: "none" };
  return { kind: "undone", command: claim.command };
}
