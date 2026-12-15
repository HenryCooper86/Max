import { describe, expect, it } from "vitest";
import {
  DEVICE_ACTION_TIERS,
  DEVICE_RESULT_TIMEOUT_MS,
  DeviceActivityContext,
  PendingDeviceCommands,
  deviceFailureSpeech,
  deviceSuccessSpeech,
  extractDeviceCommand,
  extractDeviceCommandForPlatform,
  matchPairConfirmReply,
  navRouteOkSpeech
} from "../server/device-actions";
import { parseClientEvent } from "../server/session-controller";

describe("music skip requests", () => {
  it.each(["skip to another song", "skip this song", "change the song", "play another song", "换一首歌", "切歌"])(
    "dispatches %s",
    (text) => {
      expect(extractDeviceCommand(text)).toEqual({ action: "music.control", args: { control: "next" } });
    }
  );
  it.each(["don't skip this song", "不要换一首歌", "skip this video"])("does not dispatch %s", (text) => {
    expect(extractDeviceCommand(text)?.action).not.toBe("music.control");
  });
});

describe("extractDeviceCommand — torch", () => {
  it("turns the torch on in Chinese and English", () => {
    expect(extractDeviceCommand("Max 打开手电筒")).toEqual({ action: "torch.set", args: { on: true } });
    expect(extractDeviceCommand("Max，开灯")).toEqual({ action: "torch.set", args: { on: true } });
    expect(extractDeviceCommand("Max turn on the flashlight")).toEqual({ action: "torch.set", args: { on: true } });
  });

  it("turns the torch off", () => {
    expect(extractDeviceCommand("Max 关闭手电筒")).toEqual({ action: "torch.set", args: { on: false } });
    expect(extractDeviceCommand("Max turn off the torch")).toEqual({ action: "torch.set", args: { on: false } });
  });
});

describe("extractDeviceCommand — volume", () => {
  it("raises and lowers Max's own voice", () => {
    expect(extractDeviceCommand("Max 大声一点")).toEqual({ action: "volume.set", args: { direction: "up" } });
    expect(extractDeviceCommand("Max louder please")).toEqual({ action: "volume.set", args: { direction: "up" } });
    expect(extractDeviceCommand("Max 小声一点")).toEqual({ action: "volume.set", args: { direction: "down" } });
    expect(extractDeviceCommand("Max quieter")).toEqual({ action: "volume.set", args: { direction: "down" } });
  });
});

describe("extractDeviceCommand — music", () => {
  it.each([
    ["播放QQ音乐", "play"],
    ["Max play QQ Music", "play"],
    ["打开QQ音乐", "play"],
    ["暂停QQ音乐", "pause"],
    ["QQ音乐下一首", "next"],
    ["skip to next on QQ Music", "next"],
    ["next on QQ Music", "next"],
    ["previous on QQ Music", "previous"],
    ["QQ音乐上一首", "previous"]
  ])("preserves QQ Music routing for %s", (text, control) => {
    expect(extractDeviceCommand(text)).toEqual({ action: "music.control", args: { control, app: "QQ音乐" } });
  });
  it.each(["不要播放QQ音乐", "don't play QQ Music"])("ignores negated QQ request %s", (text) => {
    expect(extractDeviceCommand(text)).toBeNull();
  });

  it("controls the system player", () => {
    expect(extractDeviceCommand("Max 放歌")).toEqual({ action: "music.control", args: { control: "play" } });
    expect(extractDeviceCommand("Max 下一首")).toEqual({ action: "music.control", args: { control: "next" } });
    expect(extractDeviceCommand("Max 上一首")).toEqual({ action: "music.control", args: { control: "previous" } });
    expect(extractDeviceCommand("Max pause the music")).toEqual({
      action: "music.control",
      args: { control: "pause" }
    });
  });

  it.each([
    "Max stop the music",
    "Max cancel music",
    "Max close music",
    "Max 停止音乐",
    "Max 取消音乐",
    "Max 关闭音乐"
  ])("stops music for %s", (text) => {
    expect(extractDeviceCommand(text)).toEqual({ action: "music.control", args: { control: "pause" } });
  });

  it("tags a named third-party player so the handler can refuse it", () => {
    expect(extractDeviceCommand("Max 用网易云放歌")).toEqual({
      action: "music.control",
      args: { control: "play", app: "网易云音乐" }
    });
    expect(extractDeviceCommand("Max play music on Spotify")).toEqual({
      action: "music.control",
      args: { control: "play", app: "Spotify" }
    });
  });
});

describe("extractDeviceCommand — sms", () => {
  it("extracts recipient and body", () => {
    expect(extractDeviceCommand("Max 给老王发条短信说我晚点到")).toEqual({
      action: "sms.compose",
      args: { name: "老王", body: "我晚点到" }
    });
    expect(extractDeviceCommand("Max text Wang saying running late")).toEqual({
      action: "sms.compose",
      args: { name: "Wang", body: "running late" }
    });
  });
});

describe("extractDeviceCommand — what a dictated message says", () => {
  const to = (name: string, body: string) => ({ action: "sms.compose", args: { name, body } });

  it("is not read as a refusal", () => {
    expect(extractDeviceCommand("给老王发短信说别迟到")).toEqual(to("老王", "别迟到"));
    expect(extractDeviceCommand("text Wang saying don't wait")).toEqual(to("Wang", "don't wait"));
  });

  it("is not read as another command", () => {
    expect(extractDeviceCommand("给老王发短信说我开始录像了")).toEqual(to("老王", "我开始录像了"));
    expect(extractDeviceCommand("给老王发短信说我声音大")).toEqual(to("老王", "我声音大"));
    expect(extractDeviceCommand("给老王发短信说别关机")).toEqual(to("老王", "别关机"));
    expect(extractDeviceCommand("给老王发短信说我报警了")).toEqual(to("老王", "我报警了"));
    expect(extractDeviceCommand("text Wang saying turn on the flashlight")).toEqual(
      to("Wang", "turn on the flashlight")
    );
  });

  it("still gives way to a refusal or an emergency said before it", () => {
    expect(extractDeviceCommand("别给老王发短信说我到了")).toBeNull();
    expect(extractDeviceCommand("don't text Wang saying hi")).toBeNull();
    expect(extractDeviceCommand("快报警，再给老王发短信说我出事了")).toEqual({
      action: "call.dial",
      args: { number: "110" }
    });
  });
});

describe("extractDeviceCommand — what a dictated message does not hide", () => {
  const to = (name: string, body: string) => ({ action: "sms.compose", args: { name, body } });
  const dial = (number: string) => ({ action: "call.dial", args: { number } });

  it("places the call for help that the message asks for", () => {
    expect(extractDeviceCommand("给妈妈发消息说我出车祸了，快叫救护车")).toEqual(dial("120"));
    expect(extractDeviceCommand("给老婆发短信说有人跟踪我，帮我报警")).toEqual(dial("110"));
    expect(extractDeviceCommand("send a text to mom saying I crashed, call an ambulance")).toEqual(dial("120"));
    expect(extractDeviceCommand("text Wang saying call the police")).toEqual(dial("110"));
  });

  it("sends the message when the help is only reported", () => {
    expect(extractDeviceCommand("给老王发短信说我已经报警")).toEqual(to("老王", "我已经报警"));
    expect(extractDeviceCommand("给老王发短信说救护车到了")).toEqual(to("老王", "救护车到了"));
    expect(extractDeviceCommand("text Wang saying I called the police")).toEqual(to("Wang", "I called the police"));
    expect(extractDeviceCommand("text Wang saying the ambulance is here")).toEqual(to("Wang", "the ambulance is here"));
  });

  it("does the command said before the message", () => {
    expect(extractDeviceCommand("停止录像，给老婆发消息说视频录好了")).toEqual({
      action: "camera.record",
      args: { start: false }
    });
    expect(extractDeviceCommand("把音乐声音调大，给他发个消息说我在路上")).toEqual({
      action: "volume.set",
      args: { direction: "up" }
    });
    expect(extractDeviceCommand("别录了，给老王发短信说录好了")).toEqual({
      action: "camera.record",
      args: { start: false }
    });
  });
});

describe("extractDeviceCommand — calling", () => {
  it("extracts a spoken contact name", () => {
    expect(extractDeviceCommand("Max 打给老王")).toEqual({ action: "call.dial", args: { name: "老王" } });
    expect(extractDeviceCommand("Max call Wang")).toEqual({ action: "call.dial", args: { name: "Wang" } });
  });

  it("maps emergency phrases to fixed numbers", () => {
    expect(extractDeviceCommand("Max 报警")).toEqual({ action: "call.dial", args: { number: "110" } });
    expect(extractDeviceCommand("Max 叫救护车")).toEqual({ action: "call.dial", args: { number: "120" } });
    expect(extractDeviceCommand("Max 叫交警")).toEqual({ action: "call.dial", args: { number: "122" } });
  });
});

describe("extractDeviceCommand — negatives", () => {
  it("ignores utterances that are not commands", () => {
    expect(extractDeviceCommand("Max 今天天气怎么样")).toBeNull();
    expect(extractDeviceCommand("Max 刚才那个电话是谁打的")).toBeNull();
    expect(extractDeviceCommand("Max what is the next exit")).toBeNull();
    expect(extractDeviceCommand("")).toBeNull();
  });

  it("respects negation", () => {
    expect(extractDeviceCommand("Max 别开手电筒")).toBeNull();
    expect(extractDeviceCommand("Max 不用放歌了")).toBeNull();
    expect(extractDeviceCommand("Max don't call Wang")).toBeNull();
  });
});

describe("deviceFailureSpeech", () => {
  it("says why a phone refuses a command during a crash incident, and what it will still do", () => {
    const line = deviceFailureSpeech("gallery.open", "denied", "crash.incident");
    expect(line).toContain("摔车");
    expect(line).toContain("打电话");
    expect(line).not.toContain("操作没成功");
  });

  it("explains a denied permission", () => {
    expect(deviceFailureSpeech("call.dial", "denied", "permission.contacts")).toContain("通讯录");
  });

  it("explains a locked phone", () => {
    expect(deviceFailureSpeech("torch.set", "failed", "device.locked")).toContain("锁屏");
  });

  it("explains the speed refusal", () => {
    expect(deviceFailureSpeech("sms.compose", "denied", "unsafe.speed")).toContain("停车");
  });

  it("explains an unreachable third-party player", () => {
    expect(deviceFailureSpeech("music.control", "unsupported", "player.unsupported")).toContain("本机音乐");
    expect(deviceFailureSpeech("music.control", "failed", "music.emptyQueue")).toContain("选择音乐");
    expect(deviceFailureSpeech("music.control", "failed", "music.unavailable")).toContain("播放来源");
    expect(deviceFailureSpeech("music.control", "failed", "music.busy")).toContain("稍后重试");
    expect(deviceFailureSpeech("music.control", "failed", "music.playerUnavailable")).toContain("播放队列");
    expect(deviceFailureSpeech("music.control", "denied", "permission.musicControl")).toContain("授权");
    expect(deviceFailureSpeech("music.control", "failed", "music.queueEnd")).toContain("末尾");
  });

  it("explains an unresolvable destination", () => {
    expect(deviceFailureSpeech("destination.show", "unsupported", "route.unavailable")).toContain("路线");
  });

  it("names the failed action when no known reason is supplied", () => {
    expect(deviceFailureSpeech("torch.set", "failed", undefined)).toBe("手电筒操作没成功。");
    expect(deviceFailureSpeech("call.dial", "failed", "unrecognized-key")).toBe("电话操作没成功。");
  });

  it("explains a cancelled navigation", () => {
    expect(deviceFailureSpeech("navigation.start", "failed", "navigation.cancelled")).toBe("已取消导航。");
  });

  it("tells the rider how to restore navigation when the phone location is unavailable", () => {
    expect(deviceFailureSpeech("navigation.start", "failed", "location.unavailable")).toBe(
      "手机定位未连接，请打开 Max 并开始头盔骑行。"
    );
  });
});

describe("navRouteOkSpeech", () => {
  it("composes the relay-spoken route summary, whole km at/above 10", () => {
    expect(navRouteOkSpeech("人民广场", 12_300, 1_500)).toBe(
      "已找到人民广场，全程12公里，预计25分钟。仅供参考，请注意实际路况。"
    );
  });

  it("uses one decimal below 10 km, and ceils minutes", () => {
    expect(navRouteOkSpeech("外滩", 2_450, 301)).toBe("已找到外滩，全程2.5公里，预计6分钟。仅供参考，请注意实际路况。");
  });

  it("treats exactly 10_000 m as the whole-number boundary", () => {
    expect(navRouteOkSpeech("虹桥机场", 10_000, 600)).toBe(
      "已找到虹桥机场，全程10公里，预计10分钟。仅供参考，请注意实际路况。"
    );
  });

  it("rounds up to the whole-number branch before formatting (round-then-branch)", () => {
    // 9_975 m → 9.975 km, which floating-point .toFixed(1) mis-renders as
    // "10.0" — round to one decimal FIRST (9.975 → 10.0), then branch on
    // that rounded value (>= 10 → whole number), so it renders "10" not "10.0".
    expect(navRouteOkSpeech("人民广场", 9_975, 600)).toBe(
      "已找到人民广场，全程10公里，预计10分钟。仅供参考，请注意实际路况。"
    );
  });

  it("stays on the one-decimal branch just below the rounded boundary", () => {
    // 9_949 m → 9.949 km, which rounds to 9.9 (not 10) at one decimal, so it
    // stays on the one-decimal branch.
    expect(navRouteOkSpeech("人民广场", 9_949, 600)).toBe(
      "已找到人民广场，全程9.9公里，预计10分钟。仅供参考，请注意实际路况。"
    );
  });

  it("does not double-round the whole-number branch (final-review fold-in)", () => {
    // Formatting the whole-number branch FROM the already-rounded 1-decimal
    // value double-rounds: 10_460 m → 10.46 km → round to 1 decimal → 10.5 →
    // round again → "11", when the correct single rounding of 10.46 km is
    // "10". The whole-number branch must round the RAW km value directly,
    // never the intermediate 1-decimal value.
    expect(navRouteOkSpeech("人民广场", 10_460, 600)).toBe(
      "已找到人民广场，全程10公里，预计10分钟。仅供参考，请注意实际路况。"
    );
  });

  it("does not double-round a second whole-number boundary", () => {
    // 12_460 m → 12.46 km → 1-decimal rounds to 12.5 → double-rounding would
    // render "13"; the correct single rounding of 12.46 km is "12".
    expect(navRouteOkSpeech("人民广场", 12_460, 600)).toBe(
      "已找到人民广场，全程12公里，预计10分钟。仅供参考，请注意实际路况。"
    );
  });
});

describe("deviceSuccessSpeech", () => {
  it("gives a short deterministic confirmation per action", () => {
    expect(deviceSuccessSpeech({ action: "camera.photo", args: {} })).toBe("拍好了。");
    expect(deviceSuccessSpeech({ action: "camera.record", args: { start: true } })).toBe("开始录像。");
    expect(deviceSuccessSpeech({ action: "camera.record", args: { start: false } })).toBe("已停止录像。");
    expect(deviceSuccessSpeech({ action: "torch.set", args: { on: true } })).toBe("手电筒开了。");
    expect(deviceSuccessSpeech({ action: "torch.set", args: { on: false } })).toBe("手电筒关了。");
    expect(deviceSuccessSpeech({ action: "navigation.stop", args: {} })).toBe("已取消导航。");
  });

  it("leaves navigation and dialing to their own confirmation path", () => {
    expect(deviceSuccessSpeech({ action: "navigation.start", args: { query: "x" } })).toBeUndefined();
    expect(deviceSuccessSpeech({ action: "call.dial", args: { number: "110" } })).toBeUndefined();
  });
});

describe("DeviceActivityContext", () => {
  it("turns the exact live-session follow-up into a real recording stop only while recording is active", () => {
    const context = new DeviceActivityContext();

    expect(context.commandFor("那好的，帮我取消。", "embedded")).toBeNull();

    const started = context.track({ action: "camera.record", args: { start: true } });
    context.reconcile(started, { status: "ok" });
    expect(context.commandFor("那好的，帮我取消。", "embedded")).toEqual({
      action: "camera.record",
      args: { start: false }
    });

    const stopped = context.track({ action: "camera.record", args: { start: false } });
    context.reconcile(stopped, { status: "ok" });
    expect(context.commandFor("帮我取消", "embedded")).toBeNull();
  });

  it("cancels active navigation and chooses the most recently activated operation when both are live", () => {
    const context = new DeviceActivityContext();
    const navigation = context.track({ action: "navigation.start", args: { query: "外滩" } });
    context.reconcile(navigation, { status: "ok" });
    expect(context.commandFor("Max, cancel it", "embedded")).toEqual({ action: "navigation.stop", args: {} });

    const recording = context.track({ action: "camera.record", args: { start: true } });
    context.reconcile(recording, { status: "ok" });
    expect(context.commandFor("stop it", "embedded")).toEqual({
      action: "camera.record",
      args: { start: false }
    });
  });

  it("does not leave failed starts active, while already-recording remains safely cancellable", () => {
    const context = new DeviceActivityContext();
    const failed = context.track({ action: "navigation.start", args: { query: "外滩" } });
    context.reconcile(failed, { status: "failed", reason: "route.unavailable" });
    expect(context.commandFor("取消", "embedded")).toBeNull();

    const alreadyRecording = context.track({ action: "camera.record", args: { start: true } });
    context.reconcile(alreadyRecording, { status: "failed", reason: "camera.recording" });
    expect(context.commandFor("cancel it", "embedded")).toEqual({
      action: "camera.record",
      args: { start: false }
    });
  });
});

describe("PendingDeviceCommands", () => {
  it("issues unique ids and resolves them once", () => {
    const pending = new PendingDeviceCommands();
    const a = pending.issue("torch.set");
    const b = pending.issue("torch.set");
    expect(a.commandId).not.toEqual(b.commandId);
    expect(pending.resolve(a.commandId)?.action).toBe("torch.set");
    expect(pending.resolve(a.commandId)).toBeUndefined();
  });

  it("expires commands past the timeout and only those", () => {
    const pending = new PendingDeviceCommands();
    const issued = pending.issue("call.dial");
    expect(pending.expire(issued.issuedAt + DEVICE_RESULT_TIMEOUT_MS - 1)).toEqual([]);
    expect(pending.expire(issued.issuedAt + DEVICE_RESULT_TIMEOUT_MS)).toEqual([
      { commandId: issued.commandId, action: "call.dial", issuedAt: issued.issuedAt, expiresAt: issued.expiresAt }
    ]);
    expect(pending.expire(issued.issuedAt + DEVICE_RESULT_TIMEOUT_MS)).toEqual([]);
  });

  it("assigns ordinary and navigation-specific deadlines", () => {
    const pending = new PendingDeviceCommands();
    expect(pending.issue("camera.photo", undefined, 100).expiresAt).toBe(8_100);
    expect(pending.issue("navigation.start", undefined, 100).expiresAt).toBe(105_100);
  });

  it("returns the next live deadline after an earlier command expires", () => {
    const pending = new PendingDeviceCommands();
    pending.issue("camera.photo", undefined, 100);
    pending.issue("navigation.start", undefined, 200);
    expect(pending.nextExpiryAt()).toBe(8_100);
    pending.expire(8_100);
    expect(pending.nextExpiryAt()).toBe(105_200);
  });

  it("resolves a result just before its deadline", () => {
    const pending = new PendingDeviceCommands();
    const issued = pending.issue("camera.photo", undefined, 100);
    expect(pending.resolve(issued.commandId, 8_099)).toBe(issued);
  });

  it("rejects a result exactly at its deadline and leaves it for the timeout outcome", () => {
    const pending = new PendingDeviceCommands();
    const issued = pending.issue("camera.photo", undefined, 100);
    expect(pending.resolve(issued.commandId, 8_100)).toBeUndefined();
    expect(pending.expire(8_100)).toEqual([issued]);
  });

  it("rejects a result after its deadline and leaves it for the timeout outcome", () => {
    const pending = new PendingDeviceCommands();
    const issued = pending.issue("navigation.start", undefined, 100);
    expect(pending.resolve(issued.commandId, 105_101)).toBeUndefined();
    expect(pending.expire(105_101)).toEqual([issued]);
  });

  it("keeps mixed ordinary and navigation deadlines independent", () => {
    const pending = new PendingDeviceCommands();
    const ordinary = pending.issue("camera.photo", undefined, 100);
    const navigation = pending.issue("navigation.start", undefined, 100);

    expect(pending.resolve(ordinary.commandId, 8_100)).toBeUndefined();
    expect(pending.resolve(navigation.commandId, 8_100)).toBe(navigation);
    expect(pending.expire(8_100)).toEqual([ordinary]);
    expect(pending.nextExpiryAt()).toBeUndefined();
  });

  it("does not authorize expired peeks or attach speech to expired commands", () => {
    const pending = new PendingDeviceCommands();
    const issued = pending.issue("navigation.start", undefined, 100);
    expect(pending.peek(issued.commandId, 105_100)).toBeUndefined();
    pending.attachOkSpeech("navigation.start", "不应附加。", 105_100);
    expect(pending.expire(105_100)[0]?.okSpeech).toBeUndefined();
  });

  it("peek finds a pending command without consuming it", () => {
    const pending = new PendingDeviceCommands();
    const issued = pending.issue("camera.look");
    expect(pending.peek(issued.commandId)?.action).toBe("camera.look");
    // Still there — unlike resolve(), peek() must not remove the entry, since
    // the device.result that actually resolves it (deviceResult() in
    // server/providers/doubao.ts) arrives after the camera.frame that peeks it.
    expect(pending.peek(issued.commandId)?.action).toBe("camera.look");
    expect(pending.resolve(issued.commandId)?.action).toBe("camera.look");
    expect(pending.peek(issued.commandId)).toBeUndefined();
  });

  it("peek returns undefined for a commandId nobody issued", () => {
    const pending = new PendingDeviceCommands();
    expect(pending.peek("no-such-id")).toBeUndefined();
  });

  describe("attachOkSpeech", () => {
    it("attaches to the most recently issued unexpired command with that action", () => {
      const pending = new PendingDeviceCommands();
      const older = pending.issue("navigation.start", undefined, 1_000);
      const newer = pending.issue("navigation.start", undefined, 2_000);
      pending.attachOkSpeech("navigation.start", "已找到目的地。", 2_000);
      expect(pending.resolve(older.commandId, 2_000)?.okSpeech).toBeUndefined();
      expect(pending.resolve(newer.commandId, 2_000)?.okSpeech).toBe("已找到目的地。");
    });

    it("is a silent no-op when nothing is outstanding for that action", () => {
      const pending = new PendingDeviceCommands();
      expect(() => pending.attachOkSpeech("navigation.start", "已找到目的地。")).not.toThrow();
    });

    it("is a silent no-op once the entry has expired", () => {
      const pending = new PendingDeviceCommands();
      const issued = pending.issue("navigation.start", undefined, 1_000);
      pending.expire(issued.expiresAt);
      expect(() => pending.attachOkSpeech("navigation.start", "已找到目的地。")).not.toThrow();
      expect(pending.resolve(issued.commandId)).toBeUndefined();
    });

    it("last write wins when attached twice", () => {
      const pending = new PendingDeviceCommands();
      const issued = pending.issue("navigation.start", undefined, 1_000);
      pending.attachOkSpeech("navigation.start", "第一次。", 1_000);
      pending.attachOkSpeech("navigation.start", "第二次。", 1_000);
      expect(pending.resolve(issued.commandId, 1_000)?.okSpeech).toBe("第二次。");
    });
  });
});

describe("extractDeviceCommand — camera", () => {
  it("takes a photo in Chinese and English", () => {
    expect(extractDeviceCommand("Max 拍照")).toEqual({ action: "camera.photo", args: {} });
    expect(extractDeviceCommand("Max 拍张照片")).toEqual({ action: "camera.photo", args: {} });
    expect(extractDeviceCommand("Max take a photo")).toEqual({ action: "camera.photo", args: {} });
  });

  it("starts and stops recording, checking stop before start", () => {
    expect(extractDeviceCommand("Max 开始录像")).toEqual({ action: "camera.record", args: { start: true } });
    expect(extractDeviceCommand("Max 录个视频")).toEqual({ action: "camera.record", args: { start: true } });
    expect(extractDeviceCommand("Max start recording")).toEqual({ action: "camera.record", args: { start: true } });
    expect(extractDeviceCommand("Max 停止录像")).toEqual({ action: "camera.record", args: { start: false } });
    expect(extractDeviceCommand("Max stop recording")).toEqual({ action: "camera.record", args: { start: false } });
  });

  it("understands 拍-phrasings for video — a live session said 拍视频, matched nothing, and Max narrated a recording that never happened", () => {
    expect(extractDeviceCommand("Max 帮我拍视频")).toEqual({ action: "camera.record", args: { start: true } });
    expect(extractDeviceCommand("Max 拍个视频")).toEqual({ action: "camera.record", args: { start: true } });
    expect(extractDeviceCommand("Max 拍一段视频")).toEqual({ action: "camera.record", args: { start: true } });
    expect(extractDeviceCommand("Max 拍摄视频")).toEqual({ action: "camera.record", args: { start: true } });
    expect(extractDeviceCommand("Max 开始拍摄")).toEqual({ action: "camera.record", args: { start: true } });
    expect(extractDeviceCommand("Max shoot a video")).toEqual({ action: "camera.record", args: { start: true } });
    expect(extractDeviceCommand("Max take a video")).toEqual({ action: "camera.record", args: { start: true } });
    expect(extractDeviceCommand("Max 停止拍摄")).toEqual({ action: "camera.record", args: { start: false } });
    expect(extractDeviceCommand("Max 停止拍视频")).toEqual({ action: "camera.record", args: { start: false } });
  });

  it("stops for 停一下/暂停/关掉 phrasings — a live session said 帮我停一下录视频, was read as start, and Max narrated a save that never happened", () => {
    expect(extractDeviceCommand("Max 帮我停一下录视频")).toEqual({ action: "camera.record", args: { start: false } });
    expect(extractDeviceCommand("Max 停一下视频")).toEqual({ action: "camera.record", args: { start: false } });
    expect(extractDeviceCommand("Max 暂停录像")).toEqual({ action: "camera.record", args: { start: false } });
    expect(extractDeviceCommand("Max 关掉录像")).toEqual({ action: "camera.record", args: { start: false } });
    expect(extractDeviceCommand("Max 关闭录像")).toEqual({ action: "camera.record", args: { start: false } });
    expect(extractDeviceCommand("Max 停止摄像")).toEqual({ action: "camera.record", args: { start: false } });
    expect(extractDeviceCommand("Max 停止刚才的录像")).toEqual({ action: "camera.record", args: { start: false } });
  });

  it("never turns the observed ASR stop phrases into silence or another recording start", () => {
    expect(extractDeviceCommand("Max 帮我停止录音。")).toEqual({
      action: "camera.record",
      args: { start: false }
    });
    expect(extractDeviceCommand("Max，帮我取消要么，停止我们的拍视频。")).toEqual({
      action: "camera.record",
      args: { start: false }
    });
  });

  it("treats a negated 录 as a stop command, like the negated 关机 — not noise", () => {
    expect(extractDeviceCommand("Max 别录了")).toEqual({ action: "camera.record", args: { start: false } });
    expect(extractDeviceCommand("Max 不要录了")).toEqual({ action: "camera.record", args: { start: false } });
    expect(extractDeviceCommand("Max 别再录视频了")).toEqual({ action: "camera.record", args: { start: false } });
    expect(extractDeviceCommand("Max 不录了")).toEqual({ action: "camera.record", args: { start: false } });
  });

  it("stops for wider English phrasings than the bare 'stop recording'", () => {
    expect(extractDeviceCommand("Max stop the recording")).toEqual({ action: "camera.record", args: { start: false } });
    expect(extractDeviceCommand("Max stop the video")).toEqual({ action: "camera.record", args: { start: false } });
    expect(extractDeviceCommand("Max end the recording")).toEqual({ action: "camera.record", args: { start: false } });
    expect(extractDeviceCommand("Max finish recording")).toEqual({ action: "camera.record", args: { start: false } });
    expect(extractDeviceCommand("Max stop filming")).toEqual({ action: "camera.record", args: { start: false } });
    expect(extractDeviceCommand("Max pause the video")).toEqual({ action: "camera.record", args: { start: false } });
  });

  it("keeps parking (停车) and music playback out of the stop grammar", () => {
    expect(extractDeviceCommand("Max 停车后帮我录个视频")).toEqual({ action: "camera.record", args: { start: true } });
    expect(extractDeviceCommand("Max 停车再录制")).toEqual({ action: "camera.record", args: { start: true } });
    expect(extractDeviceCommand("Max 暂停音乐")).toEqual({ action: "music.control", args: { control: "pause" } });
    expect(extractDeviceCommand("Max pause the music")).toEqual({
      action: "music.control",
      args: { control: "pause" }
    });
  });

  it("keeps 拍视频 clear of photo, negation, and garbled ASR", () => {
    expect(extractDeviceCommand("Max 拍张照片")?.action).toBe("camera.photo");
    expect(extractDeviceCommand("Max 别拍视频")).toBeNull();
    // The 22:13 stop attempt arrived garbled as this; it must stay unmatched
    // rather than start a recording.
    expect(extractDeviceCommand("Max 帮我听一下开视频")).toBeNull();
  });

  it("arms a shutdown, in Chinese and English", () => {
    expect(extractDeviceCommand("Max 关机")).toEqual({ action: "system.shutdown", args: {} });
    expect(extractDeviceCommand("Max 帮我关机")).toEqual({ action: "system.shutdown", args: {} });
    expect(extractDeviceCommand("Max shut down")).toEqual({ action: "system.shutdown", args: {} });
    expect(extractDeviceCommand("Max power off")).toEqual({ action: "system.shutdown", args: {} });
  });

  it("cancels a shutdown — including negated phrasings, which are commands here, not noise", () => {
    expect(extractDeviceCommand("Max 取消关机")).toEqual({ action: "system.shutdown", args: { cancel: true } });
    expect(extractDeviceCommand("Max 别关机")).toEqual({ action: "system.shutdown", args: { cancel: true } });
    expect(extractDeviceCommand("Max 不要关机")).toEqual({ action: "system.shutdown", args: { cancel: true } });
    expect(extractDeviceCommand("Max cancel the shutdown")).toEqual({
      action: "system.shutdown",
      args: { cancel: true }
    });
  });

  it("does not read the rider's dead phone, the torch, or music as a shutdown", () => {
    expect(extractDeviceCommand("Max 我手机关机了")).toBeNull();
    expect(extractDeviceCommand("Max power off the flashlight")?.action).toBe("torch.set");
    expect(extractDeviceCommand("Max shut down the music")).toBeNull();
  });

  it("only the embedded platform may receive a shutdown", () => {
    expect(extractDeviceCommandForPlatform("Max 关机", "embedded")?.action).toBe("system.shutdown");
    expect(extractDeviceCommandForPlatform("Max 关机", "ios")).toBeNull();
    expect(extractDeviceCommandForPlatform("Max 关机", undefined)).toBeNull();
  });

  it("speaks the countdown truthfully", () => {
    expect(deviceSuccessSpeech({ action: "system.shutdown", args: {} })).toBe("好的，10秒后关机；说取消关机可以撤销。");
    expect(deviceSuccessSpeech({ action: "system.shutdown", args: { cancel: true } })).toBe("已取消关机。");
    expect(deviceFailureSpeech("system.shutdown", "failed", "shutdown.notPending")).toBe("现在没有要关机。");
  });

  it("opens the gallery", () => {
    expect(extractDeviceCommand("Max 打开相册")).toEqual({ action: "gallery.open", args: {} });
    expect(extractDeviceCommand("Max open the gallery")).toEqual({ action: "gallery.open", args: {} });
  });

  it("respects negation and non-commands", () => {
    expect(extractDeviceCommand("Max 别拍照")).toBeNull();
    expect(extractDeviceCommand("Max 我们刚才拍的照片在哪")).toBeNull();
  });

  it("detects a request to look", () => {
    for (const phrase of ["你能看到什么", "前面是什么", "看看前面", "what do you see"]) {
      expect(extractDeviceCommand(phrase)?.action).toBe("camera.look");
    }
  });

  it("does not mistake looking for taking a photo", () => {
    // 拍照 must still win; the two are separate actions with separate speech.
    expect(extractDeviceCommand("帮我拍照")?.action).toBe("camera.photo");
    expect(extractDeviceCommand("打开相册")?.action).toBe("gallery.open");
  });
});

describe("extractDeviceCommandForPlatform — camera.look is embedded-only", () => {
  // Only the embedded board's dispatcher fetches a frame for camera.look
  // (rdk/agent/src/device/dispatch.ts). On any other client, dispatching a
  // device.command no one answers would sit the rider through the full
  // DEVICE_RESULT_TIMEOUT_MS in silence before a generic timeout line — so
  // detection itself is gated to an "embedded" session, and the phrase must
  // fall through to ordinary conversation everywhere else.
  it("detects camera.look for an embedded session", () => {
    expect(extractDeviceCommandForPlatform("你能看到什么", "embedded")).toEqual({
      action: "camera.look",
      args: {}
    });
  });

  it("does not detect camera.look for a web session — falls through to conversation", () => {
    expect(extractDeviceCommandForPlatform("你能看到什么", "web")).toBeNull();
  });

  it("does not detect camera.look for an ios session", () => {
    expect(extractDeviceCommandForPlatform("看看前面", "ios")).toBeNull();
  });

  it("does not detect camera.look when the platform is unknown", () => {
    expect(extractDeviceCommandForPlatform("what do you see", undefined)).toBeNull();
  });

  it("leaves every other action ungated by platform", () => {
    expect(extractDeviceCommandForPlatform("Max 拍照", "web")).toEqual({ action: "camera.photo", args: {} });
    expect(extractDeviceCommandForPlatform("Max 打开手电筒", "web")).toEqual({
      action: "torch.set",
      args: { on: true }
    });
  });
});

describe("extractDeviceCommand — navigation", () => {
  it("starts guidance in Chinese and English", () => {
    expect(extractDeviceCommand("Max 导航去天安门")).toEqual({ action: "navigation.start", args: { query: "天安门" } });
    // Work is the user's saved place, which the relay looks up (planNavigation).
    expect(extractDeviceCommand("Max 带我去公司")).toEqual({
      action: "navigation.start",
      args: { query: "公司", place: "work" }
    });
    expect(extractDeviceCommand("Max navigate to the airport")).toEqual({
      action: "navigation.start",
      args: { query: "the airport" }
    });
  });

  it.each([
    ["导航天安门", "天安门"],
    ["我想去天安门", "天安门"],
    ["去天安门怎么走？", "天安门"],
    ["天安门怎么走", "天安门"],
    ["怎么去机场", "机场"],
    ["帮我导航一下去机场", "机场"],
    ["规划一条去机场的路线", "机场"],
    ["帮我导航到外滩吧", "外滩"],
    ["Navigate me to the airport please", "the airport"],
    ["Start navigation to Central Park", "Central Park"],
    ["How do I get to the station?", "the station"],
    ["I want to go to the airport", "the airport"],
    ["I'd like to go to Central Park", "Central Park"],
    ["guide me to Central Park", "Central Park"],
    ["show me the way to Central Park", "Central Park"],
    ["Get me directions to the airport", "the airport"],
    ["route me to Central Park", "Central Park"]
  ])("starts guidance for %s", (text, query) => {
    expect(extractDeviceCommand(text)).toEqual({ action: "navigation.start", args: { query } });
  });

  it.each([
    "导航怎么用",
    "导航开了吗",
    "导航模式",
    "打开导航",
    "我想去睡觉",
    "我想去吃饭",
    "这个怎么走",
    "今天怎么走路",
    "怎么走",
    "怎么去掉这个",
    "I want to go to bed",
    "how do I get to sleep",
    "get to the point",
    "how do I get there"
  ])("does not read %s as a destination", (text) => {
    expect(extractDeviceCommand(text)?.action).not.toBe("navigation.start");
  });

  it.each([
    "stop navigating",
    "cancel navigation",
    "end the navigation",
    "turn off navigation",
    "关闭导航",
    "导航关掉",
    "不导航了",
    "别导航了"
  ])("stops guidance for %s", (text) => {
    expect(extractDeviceCommand(text)).toEqual({ action: "navigation.stop", args: {} });
  });

  it("stops guidance, checked before start so 停止导航 is not a destination", () => {
    expect(extractDeviceCommand("Max 停止导航")).toEqual({ action: "navigation.stop", args: {} });
    expect(extractDeviceCommand("Max 取消导航")).toEqual({ action: "navigation.stop", args: {} });
    expect(extractDeviceCommand("Max stop navigation")).toEqual({ action: "navigation.stop", args: {} });
  });

  it("no longer emits destination.show for navigation phrasing", () => {
    expect(extractDeviceCommand("Max 导航去天安门")?.action).not.toBe("destination.show");
  });
});

describe("DEVICE_ACTION_TIERS", () => {
  it("marks messaging, calling, and shutdown as high risk", () => {
    expect(DEVICE_ACTION_TIERS).toEqual({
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
      "system.shutdown": "high"
    });
  });
});

describe("camera.look vision questions", () => {
  it("keeps generic look phrases question-free (fixed prompt)", () => {
    for (const phrase of ["你能看到什么", "看看前面", "what do you see"]) {
      const command = extractDeviceCommand(phrase);
      expect(command).toMatchObject({ action: "camera.look", args: {} });
      expect(command?.args).not.toHaveProperty("question");
    }
  });

  it("carries the raw utterance for specific questions", () => {
    for (const phrase of ["前面那个路牌写的什么", "前方的标志是什么", "前面那辆车是什么样", "what is that ahead"]) {
      const command = extractDeviceCommand(phrase);
      expect(command).toMatchObject({ action: "camera.look", args: { question: phrase } });
    }
  });

  it("does not swallow gallery phrases", () => {
    expect(extractDeviceCommand("看看相册")).toMatchObject({ action: "gallery.open" });
    expect(extractDeviceCommand("打开相册")).toMatchObject({ action: "gallery.open" });
  });

  it("threads the question through PendingDeviceCommands.issue", () => {
    const pending = new PendingDeviceCommands();
    const issued = pending.issue("camera.look", "我看看…", Date.now(), "路牌写的什么");
    expect(pending.peek(issued.commandId)?.question).toBe("路牌写的什么");
    const plain = pending.issue("torch.set", "好的");
    expect(pending.peek(plain.commandId)?.question).toBeUndefined();
  });

  it("keeps navigation-intent phrases out of the vision grammar — guard prevents matchCamera from hijacking them before matchNavigation runs", () => {
    // A phrase with both a nav verb and nearby question words must go to navigation, not vision.
    // This probe-verified defect would have hijacked "导航去前面那个什么样的加油站" into camera.look.
    expect(extractDeviceCommand("导航去前面那个什么样的加油站")).toMatchObject({
      action: "navigation.start",
      args: { query: "前面那个什么样的加油站" }
    });
  });

  it("brings a 带我去 phrase out of vision grammar toward navigation", () => {
    expect(extractDeviceCommand("带我去前面是什么路的那个路口")).toMatchObject({
      action: "navigation.start",
      args: { query: "前面是什么路的那个路口" }
    });
  });

  it("distinguishes no-nav-verb vision questions from navigation phrases — the guard is verb-scoped", () => {
    // Without a nav verb, "前面那个路口是什么路" is genuinely asking about what is visible, not
    // requesting navigation. The guard must not exclude it; only the presence of 导航/带我去/怎么走 does.
    expect(extractDeviceCommand("前面那个路口是什么路")).toMatchObject({
      action: "camera.look",
      args: { question: "前面那个路口是什么路" }
    });
  });
});

describe("gallery.describe", () => {
  it("detects photo, video, and latest references", () => {
    expect(extractDeviceCommand("看看我刚拍的照片")).toMatchObject({
      action: "gallery.describe",
      args: { kind: "photo" }
    });
    expect(extractDeviceCommand("描述一下我拍的相片")).toMatchObject({
      action: "gallery.describe",
      args: { kind: "photo" }
    });
    expect(extractDeviceCommand("刚才录的视频里有什么")).toMatchObject({
      action: "gallery.describe",
      args: { kind: "video", question: "刚才录的视频里有什么" }
    });
    expect(extractDeviceCommand("看看我刚拍的")).toMatchObject({
      action: "gallery.describe",
      args: { kind: "latest" }
    });
  });

  it("carries a question only when one is asked", () => {
    const bare = extractDeviceCommand("看看我刚拍的照片");
    expect(bare?.args).not.toHaveProperty("question");
    expect(extractDeviceCommand("我刚拍的照片里那辆车是什么")).toMatchObject({
      action: "gallery.describe",
      args: { kind: "photo", question: "我刚拍的照片里那辆车是什么" }
    });
  });

  it("does not steal neighboring commands", () => {
    expect(extractDeviceCommand("拍照")).toMatchObject({ action: "camera.photo" });
    expect(extractDeviceCommand("看看相册")).toMatchObject({ action: "gallery.open" });
    expect(extractDeviceCommand("打开相册")).toMatchObject({ action: "gallery.open" });
    expect(extractDeviceCommand("你能看到什么")).toMatchObject({ action: "camera.look" });
  });

  it("is gated to the phones that can answer it", () => {
    // Both apps decode the command and upload the capture as vision.frames
    // (iOS AgentProtocol.swift, Android DeviceActions.kt).
    expect(extractDeviceCommandForPlatform("看看我刚拍的照片", "ios")).toMatchObject({ action: "gallery.describe" });
    expect(extractDeviceCommandForPlatform("看看我刚拍的照片", "android")).toMatchObject({
      action: "gallery.describe"
    });
    // The board has no photo library and a web session has no handler, so
    // there the phrase falls through to ordinary conversation.
    expect(extractDeviceCommandForPlatform("看看我刚拍的照片", "embedded")).toBeNull();
    expect(extractDeviceCommandForPlatform("看看我刚拍的照片", "web")).toBeNull();
    expect(extractDeviceCommandForPlatform("看看我刚拍的照片", undefined)).toBeNull();
  });

  it("speaks the filler on success and honest failures", () => {
    expect(deviceSuccessSpeech({ action: "gallery.describe", args: { kind: "photo" } })).toBe("我看看…");
    expect(deviceFailureSpeech("gallery.describe", "failed", "gallery.empty")).toBe("相册里还没有照片或视频。");
    expect(deviceFailureSpeech("gallery.describe", "failed", "gallery.unreadable")).toBe("这段内容我处理不了。");
  });

  it("recognizes English describe verbs", () => {
    expect(extractDeviceCommand("describe the video I just recorded")).toMatchObject({
      action: "gallery.describe",
      args: { kind: "video" }
    });
    expect(extractDeviceCommand("show me the photo I just took")).toMatchObject({
      action: "gallery.describe",
      args: { kind: "photo" }
    });
    expect(extractDeviceCommand("check the video we just recorded")).toMatchObject({
      action: "gallery.describe",
      args: { kind: "video" }
    });
  });

  it("carries English what questions", () => {
    expect(extractDeviceCommand("what's in the photo I just took")).toMatchObject({
      action: "gallery.describe",
      args: { kind: "photo", question: "what's in the photo I just took" }
    });
  });

  it("rejects delete, send, and navigate phrasings that reference recent media", () => {
    expect(extractDeviceCommand("把刚拍的照片删了")?.action).not.toBe("gallery.describe");
    expect(extractDeviceCommand("导航去我刚拍的地方")?.action).not.toBe("gallery.describe");
    expect(extractDeviceCommand("拍的照片发给我")?.action).not.toBe("gallery.describe");
  });

  it("caps the question at 500 bytes to respect the wire contract", () => {
    // Construct a phrase that exceeds 500 bytes when UTF-8 encoded.
    // "看看我刚拍的视频里有什么" is ~36 bytes; repeat "细节" (6 bytes per char) to push past 500.
    const base = "看看我刚拍的视频里有什么";
    const padded = base + "细节".repeat(120); // ~36 + 6*2*120 = ~1476 bytes
    const command = extractDeviceCommand(padded);
    expect(command).toMatchObject({ action: "gallery.describe", args: { kind: "video" } });
    expect(command?.args).toHaveProperty("question");
    const question = (command?.args as Record<string, unknown>)?.question;
    expect(Buffer.byteLength(question as string)).toBeLessThanOrEqual(500);
    expect(question).toBe(padded.substring(0, (question as string).length));
  });

  it("truncated question round-trips parseClientEvent", () => {
    const base = "看看我刚拍的视频里有什么";
    const padded = base + "细节".repeat(120);
    const command = extractDeviceCommand(padded);
    expect(command?.action).toBe("gallery.describe");
    const truncatedQuestion = (command?.args as Record<string, unknown>)?.question;
    expect(Buffer.byteLength(truncatedQuestion as string)).toBeLessThanOrEqual(500);
    // Construct a full vision.frames event with the truncated question and verify
    // parseClientEvent accepts it (the way tests/vision-frames-protocol.test.ts does).
    const event = {
      type: "vision.frames",
      commandId: "c1",
      reason: "gallery",
      index: 0,
      total: 1,
      image: "aGVsbG8=",
      question: truncatedQuestion
    };
    const parsed = parseClientEvent(Buffer.from(JSON.stringify(event)));
    expect(parsed).toMatchObject({ type: "vision.frames", question: truncatedQuestion });
  });
});

describe("vision.watch", () => {
  it("detects the toggle phrases in both languages", () => {
    expect(extractDeviceCommand("开启环境观察")).toMatchObject({ action: "vision.watch", args: { on: true } });
    expect(extractDeviceCommand("打开一下环境观察")).toMatchObject({ action: "vision.watch", args: { on: true } });
    expect(extractDeviceCommand("关闭环境观察")).toMatchObject({ action: "vision.watch", args: { on: false } });
    expect(extractDeviceCommand("停止环境观察")).toMatchObject({ action: "vision.watch", args: { on: false } });
    expect(extractDeviceCommand("取消环境观察")).toMatchObject({ action: "vision.watch", args: { on: false } });
    expect(extractDeviceCommand("stop watching")).toMatchObject({ action: "vision.watch", args: { on: false } });
    expect(extractDeviceCommand("start scene watching")).toMatchObject({ action: "vision.watch", args: { on: true } });
  });

  it("does not fire on unrelated 观察/watch phrases", () => {
    expect(extractDeviceCommand("观察一下路况")).toBeNull();
    expect(extractDeviceCommand("watch out")).toBeNull();
  });

  it("does not treat 关于环境观察 as the off-toggle — bare 关 is not a match", () => {
    expect(extractDeviceCommand("关于环境观察")?.action).not.toBe("vision.watch");
  });

  it("is embedded-gated with honest toggle speech", () => {
    expect(extractDeviceCommandForPlatform("开启环境观察", "embedded")).toMatchObject({ action: "vision.watch" });
    expect(extractDeviceCommandForPlatform("开启环境观察", "ios")).toBeNull();
    expect(deviceSuccessSpeech({ action: "vision.watch", args: { on: true } })).toBe("已开启环境观察。");
    expect(deviceSuccessSpeech({ action: "vision.watch", args: { on: false } })).toBe("已关闭环境观察。");
  });

  it("carries watchOn through PendingDeviceCommands", () => {
    const pending = new PendingDeviceCommands();
    const issued = pending.issue("vision.watch", "已开启环境观察。", Date.now(), undefined, true);
    expect(pending.peek(issued.commandId)?.watchOn).toBe(true);
  });
});

describe("matchPairConfirmReply", () => {
  it.each([
    ["确认", "accept"],
    ["确认。", "accept"],
    ["好，确认", "accept"],
    ["取消", "decline"],
    ["取消配对", "decline"],
    ["算了，取消吧", "decline"]
  ] as const)("matches %s as %s", (text, expected) => {
    expect(matchPairConfirmReply(text)).toBe(expected);
  });

  it.each(["帮我导航到外滩", "确", "好的", "不要", "把音量调大", ""])("leaves %s unmatched", (text) => {
    expect(matchPairConfirmReply(text)).toBeUndefined();
  });

  it("prefers decline when both words appear", () => {
    // 取消确认 means "cancel the confirmation" — never bind on it.
    expect(matchPairConfirmReply("取消确认")).toBe("decline");
  });
});

describe("short spoken music controls", () => {
  it.each([
    "Max skip to next",
    "skip next",
    "skip to the next",
    "Max next",
    "Max skip",
    "next please",
    "please skip",
    "下一首"
  ])("recognizes %s", (phrase) => {
    expect(extractDeviceCommand(phrase)).toEqual({ action: "music.control", args: { control: "next" } });
  });
  it.each([
    "what is next",
    "next exit",
    "skip this question",
    "next week",
    "please skip the introduction",
    "skip to next exit"
  ])("does not hijack %s", (phrase) => {
    expect(extractDeviceCommand(phrase)?.action).not.toBe("music.control");
  });
});
