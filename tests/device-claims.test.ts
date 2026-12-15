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
    // The relay's own lines about a saved place.
    "好的，导航回家。",
    "好的，导航去公司。",
    "Navigating home.",
    "Navigating to work.",
    "我还不知道你家在哪里。告诉我，比如“我家在某某路”，我就记住。",
    "我不知道你公司在哪里。请直接说地址，比如“导航到某某路”。",
    "I don't know where your home is yet. Tell me, for example “my home is on Main Street”, and I'll remember it.",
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
    judgeDeviceClaim({ reply, userText, commanded: false, alreadyAs: () => false, ...extra });

  it("cuts off a claim the user's words did not send, and never carries it out", () => {
    // Read from the model's words, what to do was found to be what the user had refused, or only asked about.
    for (const [reply, words] of [
      ["好的,正在关闭手电筒。", "好嘞,那你现在帮我把它弄一下。"],
      ["好的，正在关闭手电筒。", "别关手电筒"],
      ["好的，正在关闭手电筒。", "怎么关手电筒"],
      ["Turning on the flashlight.", "don't turn on the flashlight"],
      ["正在把声音调小。", "声音太小了"],
      ["正在暂停音乐。", "我想听音乐"],
      ["好的,正在帮你拨打电话给妈妈。", "今天风好大"]
    ] as const) {
      expect(judge(reply, words), `${words} / ${reply}`).toMatchObject({ kind: "undone" });
    }
  });

  it("leaves the reply alone when the user's words sent the command", () => {
    expect(judge("好的,正在关闭手电筒。", "关闭手电筒", { commanded: true })).toEqual({ kind: "none" });
  });

  it("lets a true report through, and an answer to a question about how things are", () => {
    expect(judge("手电筒已经关了。", "手电筒关了吗", { alreadyAs: () => true })).toEqual({ kind: "none" });
    expect(judge("手电筒已经开了。", "手电筒开着吗")).toEqual({ kind: "none" });
    expect(judge("The flashlight is off.", "is the flashlight on?")).toEqual({ kind: "none" });
  });

  it("leaves a description alone", () => {
    expect(judge("Playing music helps you relax.", "I like music")).toEqual({ kind: "none" });
  });
});
