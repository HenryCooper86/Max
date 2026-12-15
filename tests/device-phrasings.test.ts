// The ways people really ask for each device action, in both languages the assistant speaks. Every
// phrase here was said, or is a plain variant of one that was: a miss leaves the model to answer, and
// it says "done" with nothing done (the flashlight that would not go off, 2026-12-14).
import { describe, expect, it } from "vitest";
import { DeviceActivityContext, extractDeviceCommand } from "../server/device-actions";

type Expected = { action: string; args?: Record<string, unknown> } | null;

const TORCH_ON = { action: "torch.set", args: { on: true } };
const TORCH_OFF = { action: "torch.set", args: { on: false } };
const RECORD_START = { action: "camera.record", args: { start: true } };
const RECORD_STOP = { action: "camera.record", args: { start: false } };
const PHOTO = { action: "camera.photo", args: {} };
const VOLUME_UP = { action: "volume.set", args: { direction: "up" } };
const VOLUME_DOWN = { action: "volume.set", args: { direction: "down" } };
const PLAY = { action: "music.control", args: { control: "play" } };
const PAUSE = { action: "music.control", args: { control: "pause" } };
const NEXT = { action: "music.control", args: { control: "next" } };
const PREVIOUS = { action: "music.control", args: { control: "previous" } };
const NAV_STOP = { action: "navigation.stop", args: {} };
const GALLERY = { action: "gallery.open", args: {} };
// The user's own home or work: the relay resolves these to the address they gave before the device is told.
const HOME_ZH = { action: "navigation.start", args: { query: "家", place: "home" } };
const HOME_EN = { action: "navigation.start", args: { query: "home", place: "home" } };
const HOME_ZH_WORK = { action: "navigation.start", args: { query: "公司", place: "work" } };
const WORK_EN = { action: "navigation.start", args: { query: "work", place: "work" } };

/** Asked on their own: the words alone say what to do. */
const DIRECT: Array<[string, Expected]> = [
  // Torch on
  ["打开手电筒", TORCH_ON],
  ["能帮我打开灯吗?", TORCH_ON],
  ["开灯", TORCH_ON],
  ["把手电筒打开", TORCH_ON],
  ["帮我把灯打开一下", TORCH_ON],
  ["手电筒打开", TORCH_ON],
  ["开一下手电筒", TORCH_ON],
  ["把手电筒开开", TORCH_ON],
  ["Turn on the flashlight", TORCH_ON],
  ["Hey, Max. Help me to turn on the torch.", TORCH_ON],
  ["turn the flashlight on", TORCH_ON],
  ["Can you switch my torch on please", TORCH_ON],
  ["turn on the light", TORCH_ON],
  ["Turn on the lights", TORCH_ON],
  ["flashlight on", TORCH_ON],
  ["Max, torch on please", TORCH_ON],
  ["put the flashlight on", TORCH_ON],
  ["light it up", null],
  // Torch off
  ["关闭手电筒", TORCH_OFF],
  ["关灯", TORCH_OFF],
  ["能帮我把手电筒关吗?", TORCH_OFF],
  ["把手电筒关掉", TORCH_OFF],
  ["把灯关了", TORCH_OFF],
  ["手电筒关掉", TORCH_OFF],
  ["手电筒关一下", TORCH_OFF],
  ["灯关了吧", TORCH_OFF],
  ["帮我把手电筒给关了", TORCH_OFF],
  ["熄灯", TORCH_OFF],
  ["Turn off the flashlight", TORCH_OFF],
  ["turn the flashlight off", TORCH_OFF],
  ["Turn the torch off please", TORCH_OFF],
  ["switch off the light", TORCH_OFF],
  ["turn off the lights", TORCH_OFF],
  ["flashlight off", TORCH_OFF],
  ["Torch off.", TORCH_OFF],
  ["kill the flashlight", TORCH_OFF],
  ["can you shut off the flashlight", TORCH_OFF],
  // Not a torch command
  ["开车的时候灯光暗", null],
  ["前面的灯好亮", null],
  ["the traffic light is red", null],
  ["别开灯", null],
  ["don't turn on the flashlight", null],
  ["is the flashlight on?", null],
  ["my flashlight on the phone is dead", null],
  ["我把灯关了", null],
  ["怎么关手电筒", null],
  ["how do I turn off the flashlight", null],
  ["我昨天关了手电筒", null],
  ["没有关手电筒", null],
  ["不是让你关灯", null],
  ["I didn't turn on the flashlight", null],
  ["never turn on the torch", null],
  ["I never turn off the flashlight", null],
  ["手电筒没有关，帮我关一下", TORCH_OFF],
  // A complaint, then the request: the request is what counts.
  ["没开灯，开灯", TORCH_ON],
  ["没关系 把灯关了", TORCH_OFF],
  ["录像没有关，关一下", { action: "camera.record", args: { start: false } }],
  ["关一下录像", { action: "camera.record", args: { start: false } }],
  ["I didn't ask you to turn on the flashlight", null],
  ["音乐没有停，停一下", { action: "music.control", args: { control: "pause" } }],
  ["我没有说要录像，停一下", { action: "camera.record", args: { start: false } }],
  ["没有关手电筒，算了", null],
  ["我没开灯，没事", null],
  ["没关灯，关灯", TORCH_OFF],
  ["灯关了，帮我开", TORCH_ON],
  ["灯太亮了，关一下", TORCH_OFF],
  ["录像没有开，开始录像", { action: "camera.record", args: { start: true } }],
  ["录像没有关，停止录像", { action: "camera.record", args: { start: false } }],
  ["音乐没有放，放音乐", { action: "music.control", args: { control: "play" } }],
  ["不是让你播放音乐，暂停", { action: "music.control", args: { control: "pause" } }],
  ["导航没有开，导航到公司", HOME_ZH_WORK],
  ["I didn't turn it on, turn on the flashlight", TORCH_ON],
  ["recording didn't start, start recording", { action: "camera.record", args: { start: true } }],
  ["这个灯开得好亮", null],
  ["灯开着呢", null],
  ["发短信给老王说把灯关了", null],
  ["打电话给妈妈说把灯关了", { action: "call.dial", args: { name: "妈妈" } }],
  ["text mom turn off the lights", null],
  ["能帮我把灯关了吗", TORCH_OFF],
  ["手电筒开着吗", null],
  // Home and work, asked for
  ["带我回家", HOME_ZH],
  ["导航回家", HOME_ZH],
  ["送我回家", HOME_ZH],
  ["请带我回家吧", HOME_ZH],
  ["回家", HOME_ZH],
  ["导航到家", HOME_ZH],
  ["导航去公司", HOME_ZH_WORK],
  ["去公司", HOME_ZH_WORK],
  ["带我去上班", HOME_ZH_WORK],
  ["take me home", HOME_EN],
  ["navigate home", HOME_EN],
  ["drive me home", HOME_EN],
  ["directions home", HOME_EN],
  ["Max, take me home please", HOME_EN],
  ["navigate to work", WORK_EN],
  ["take me to work", WORK_EN],
  ["take me to the office", WORK_EN],
  ["导航到妈妈家", { action: "navigation.start", args: { query: "妈妈家" } }],
  // Home and work, talked about
  ["我想回家了", null],
  ["我要下班回家了", null],
  ["回家的路上好堵", null],
  ["我想去公司", null],
  ["公司今天很忙", null],
  ["I want to go home", null],
  ["I want to go to the office", null],
  ["I'm going home soon", null],
  ["home sweet home", null],
  ["work was hard today", null],
  // Recording
  ["开始录像", RECORD_START],
  ["帮我录个视频", RECORD_START],
  ["帮我开始录音吧", RECORD_START],
  ["start recording", RECORD_START],
  ["record a video", RECORD_START],
  ["Max 帮我停一下录像", RECORD_STOP],
  ["停止录像", RECORD_STOP],
  ["把录像停了", RECORD_STOP],
  ["录像停一下", RECORD_STOP],
  ["stop recording", RECORD_STOP],
  ["stop the video", RECORD_STOP],
  ["开始录像了吗", null],
  ["可以开始录像了吗", RECORD_START],
  ["能帮我停止录像了吗", RECORD_STOP],
  ["可以停止导航了吗", NAV_STOP],
  ["现在可以拍照了吗", PHOTO],
  ["is it recording?", null],
  // Photo
  ["拍照", PHOTO],
  ["帮我拍张照片", PHOTO],
  ["take a photo", PHOTO],
  ["take a picture", PHOTO],
  ["snap a photo", PHOTO],
  // Volume
  ["大声点", VOLUME_UP],
  ["声音大一点", VOLUME_UP],
  ["louder", VOLUME_UP],
  ["turn the volume up", VOLUME_UP],
  ["turn it up", null],
  ["小声点", VOLUME_DOWN],
  ["turn the volume down", VOLUME_DOWN],
  ["quieter please", VOLUME_DOWN],
  // Music
  ["放歌", PLAY],
  ["播放音乐", PLAY],
  ["play some music", PLAY],
  ["play music", PLAY],
  ["暂停音乐", PAUSE],
  ["把音乐关了", PAUSE],
  ["音乐停一下", PAUSE],
  ["pause the music", PAUSE],
  ["stop the music", PAUSE],
  ["下一首", NEXT],
  ["next song", NEXT],
  ["skip this song", NEXT],
  ["上一首", PREVIOUS],
  ["previous song", PREVIOUS],
  // Navigation
  ["停止导航", NAV_STOP],
  ["把导航关了", NAV_STOP],
  ["stop navigation", NAV_STOP],
  ["end the navigation", NAV_STOP],
  // Gallery
  ["打开相册", GALLERY],
  ["open the gallery", GALLERY]
];

describe("device phrasings", () => {
  it.each(DIRECT)("%s", (text, expected) => {
    const command = extractDeviceCommand(text);
    if (expected === null) expect(command).toBeNull();
    else expect(command).toMatchObject(expected);
  });
});

/** Said right after something was switched on: "it" is the thing that is on. */
const AFTER: Array<[string, string, Expected]> = [
  ["打开手电筒", "Turn it off.", TORCH_OFF],
  ["打开手电筒", "turn it off please", TORCH_OFF],
  ["打开手电筒", "switch it off", TORCH_OFF],
  ["能帮我打开灯吗?", "好嘞,那你现在帮我把它关。", TORCH_OFF],
  ["打开手电筒", "关掉它", TORCH_OFF],
  ["打开手电筒", "关了吧", TORCH_OFF],
  ["打开手电筒", "把它关掉", TORCH_OFF],
  ["打开手电筒", "关掉", TORCH_OFF],
  ["打开手电筒", "可以关了", TORCH_OFF],
  ["打开手电筒", "ok, off", TORCH_OFF],
  ["开始录像", "Turn it off", RECORD_STOP],
  ["开始录像", "停一下", RECORD_STOP],
  ["开始录像", "stop it", RECORD_STOP],
  // "Stop" is also how one cuts the assistant short: it does not stop the music.
  ["播放音乐", "stop it", null],
  ["播放音乐", "停一下", null],
  ["打开手电筒", "stop", null],
  ["播放音乐", "关掉", PAUSE],
  ["播放音乐", "turn it off", PAUSE]
];

describe("device phrasings that refer back", () => {
  it.each(AFTER)("after %s: %s", (first, then, expected) => {
    const context = new DeviceActivityContext();
    const command = context.commandFor(first, "ios")!;
    context.reconcile(context.track(command), { status: "ok" });
    const next = context.commandFor(then, "ios");
    if (expected === null) expect(next).toBeNull();
    else expect(next).toMatchObject(expected);
  });

  it("turns back on what was just turned off", () => {
    const context = new DeviceActivityContext();
    for (const text of ["打开手电筒", "关闭手电筒"]) {
      const command = context.commandFor(text, "ios")!;
      context.reconcile(context.track(command), { status: "ok" });
    }
    expect(context.commandFor("turn it back on", "ios")).toMatchObject(TORCH_ON);
    expect(context.commandFor("再打开", "ios")).toMatchObject(TORCH_ON);
    expect(context.commandFor("把它打开", "ios")).toMatchObject(TORCH_ON);
  });

  it("acts on nothing when nothing was switched on", () => {
    const context = new DeviceActivityContext();
    expect(context.commandFor("Turn it off.", "ios")).toBeNull();
    expect(context.commandFor("关掉它", "ios")).toBeNull();
  });
});
