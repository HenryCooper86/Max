import { describe, expect, it } from "vitest";
import { claimedDeviceCommand, judgeDeviceClaim } from "../server/device-claims";

const TORCH_OFF = { action: "torch.set", args: { on: false } };
const TORCH_ON = { action: "torch.set", args: { on: true } };

describe("what a reply claims to have done", () => {
  it.each([
    // Said on a phone, 2026-12-14, with no command sent.
    ["好的,正在关闭手电筒,马上就好。", TORCH_OFF],
    ["好的,正在关闭手电筒。这次应该可以了。", TORCH_OFF],
    ["正在准备录像,稍等一下就能开始。", { action: "camera.record", args: { start: true } }],
    ["好的，我这就帮你把手电筒关掉。", TORCH_OFF],
    ["手电筒已经关了。", TORCH_OFF],
    ["好的，手电筒已经打开了", TORCH_ON],
    ["Okay, turning off the flashlight.", TORCH_OFF],
    ["I've turned the flashlight off.", TORCH_OFF],
    ["Sure, the flashlight is on now.", TORCH_ON],
    ["Sure, taking a photo.", { action: "camera.photo", args: {} }],
    ["好的，正在给你播放音乐。", { action: "music.control", args: { control: "play" } }],
    ["好的，正在拨打给妈妈。", { action: "call.dial" }]
  ])("%s", (sentence, expected) => {
    expect(claimedDeviceCommand(sentence)).toMatchObject(expected);
  });

  it.each([
    "我没法关闭手电筒。",
    "你可以说“关闭手电筒”。",
    "要不要我帮你打开手电筒？",
    "Would you like me to turn on the flashlight?",
    "I can't turn off the flashlight from here.",
    "If you want, say turn off the flashlight.",
    "手电筒在设置里也能打开",
    "今天天气不错，适合骑行。",
    "好的，我在。",
    "开车的时候注意灯光。",
    // Found in review: mentions, instructions, abilities, negations and the start of an offer.
    "好的，录像文件保存在相册里。",
    "好的，拍照的时候注意光线。",
    "好的，记得骑车时打开灯光。",
    "OK, the light is on your left.",
    "好的，下次你说打开手电筒就行",
    "Sure. Just say turn on the flashlight",
    "我可以帮你打开手电筒、拍照，还能播放音乐。",
    "I'm not going to turn off the flashlight.",
    "我不会帮你关手电筒",
    "好的，我帮你打开手电",
    "Sure, I can turn on the flashlight if you want.",
    // Found in the second review: promises, descriptions.
    "I'll turn on the flashlight when it gets dark.",
    "Playing the music you like is my thing.",
    "Now turning off the flashlight is easy: just ask.",
    "手电筒还没开",
    // Found in the third review.
    "Playing music helps you relax."
  ])("claims nothing: %s", (sentence) => {
    expect(claimedDeviceCommand(sentence)).toBeNull();
  });
});

describe("what is done about it", () => {
  const judge = (reply: string, userText: string, extra: Partial<Parameters<typeof judgeDeviceClaim>[0]> = {}) =>
    judgeDeviceClaim({ reply, userText, commanded: false, platform: "android", alreadyAs: () => false, ...extra });

  it("does what the user asked when only the reply put it in words the grammar knows", () => {
    const torch = { lastSwitched: "torch.set" as const };
    expect(judge("好的,正在关闭手电筒。", "好嘞,那你现在帮我把它关。", torch)).toEqual({
      kind: "act",
      command: TORCH_OFF
    });
    expect(judge("Okay, turning off the flashlight.", "could you kill it", torch)).toEqual({
      kind: "act",
      command: TORCH_OFF
    });
    expect(judge("Okay, turning on the flashlight.", "Max, 转 on the flashlight")).toEqual({
      kind: "act",
      command: TORCH_ON
    });
  });

  it("does nothing the user did not name", () => {
    // "It" is the music, not the light.
    expect(judge("好的,正在关闭手电筒。", "把它关了", { lastSwitched: "music.control" })).toMatchObject({
      kind: "undone"
    });
  });

  it("switches nothing the user did not ask that way, or only asked about", () => {
    expect(judge("好的，正在打开手电筒。", "太亮了")).toMatchObject({ kind: "undone" });
    expect(judge("好的，正在关闭手电筒。", "前面红绿灯怎么样")).toMatchObject({ kind: "undone" });
    expect(judge("手电筒已经开了。", "手电筒开着吗")).toEqual({ kind: "none" });
    expect(judge("The flashlight is off.", "is the flashlight on?")).toEqual({ kind: "none" });
    // Said as how things are, never switched on its word.
    expect(judge("手电筒已经开了。", "手电筒")).toMatchObject({ kind: "undone" });
  });

  it("never does the opposite of what was asked", () => {
    expect(judge("正在把声音调小。", "声音太小了")).toMatchObject({ kind: "undone" });
    expect(judge("正在暂停音乐。", "我想听音乐")).toMatchObject({ kind: "undone" });
    expect(judge("正在把声音调大。", "声音太小了")).toMatchObject({ kind: "act" });
    expect(judge("好的，正在为你播放音乐。", "我想听音乐")).toMatchObject({ kind: "act" });
    expect(judge("Playing music helps you relax.", "I like music")).toEqual({ kind: "none" });
  });

  it("never takes a photo or records on the model's word", () => {
    expect(judge("好的，正在帮你拍照。", "帮我拍一下前面")).toMatchObject({ kind: "undone" });
    expect(judge("好的，正在开始录像。", "录一下这段路")).toMatchObject({ kind: "undone" });
  });

  it("says a claim was not done when nobody asked for it", () => {
    expect(judge("好的,正在关闭手电筒。", "今天风好大")).toEqual({ kind: "undone", command: TORCH_OFF });
  });

  it("never places a call or sends a message on the model's word", () => {
    expect(judge("好的，正在拨打给妈妈。", "帮我打给妈妈")).toMatchObject({ kind: "undone" });
  });

  it("leaves a reply alone when the user's words sent the command", () => {
    expect(judge("好的,正在关闭手电筒。", "关闭手电筒", { commanded: true })).toEqual({ kind: "none" });
  });

  it("lets a true report through", () => {
    expect(judge("手电筒已经关了。", "手电筒关了吗", { alreadyAs: () => true })).toEqual({ kind: "none" });
  });
});
