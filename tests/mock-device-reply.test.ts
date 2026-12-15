import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockProvider } from "../server/providers/mock";

// The keyless demo's scripted turns that ask the device to do something (the
// commute scenario's "Max，打开手电筒") must not claim a result the device has
// not reported: what the device answers is what the rider hears.

/** Starts an iOS session on the mock and runs the script up to its torch command. */
async function untilTorchCommand() {
  const messages: Array<Record<string, unknown>> = [];
  const client = {
    OPEN: 1,
    readyState: 1,
    send: (raw: string) => messages.push(JSON.parse(raw))
  } as unknown as Parameters<typeof createMockProvider>[0];
  const provider = createMockProvider(client);
  await provider.start({ type: "session.start", sampleRate: 16000, channels: 1, platform: "ios" });
  await provider.startAudio();
  const find = () => messages.find((message) => message.type === "device.command" && message.action === "torch.set");
  for (let step = 0; step < 20 && !find(); step += 1) vi.advanceTimersByTime(6000);
  const command = find();
  if (!command) throw new Error("the scripted torch turn never fired");
  const index = messages.indexOf(command);
  const agentLines = () =>
    messages
      .slice(index)
      .filter((message) => message.type === "transcript" && message.speaker === "agent" && message.final === true)
      .map((message) => message.text);
  return { provider, commandId: command.commandId as string, agentLines };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("mock provider device-action turns", () => {
  it("speaks only the failure when the device refuses before the reply is due", async () => {
    vi.useFakeTimers();
    const { provider, commandId, agentLines } = await untilTorchCommand();

    await provider.deviceResult!({
      type: "device.result",
      commandId,
      status: "unsupported",
      reason: "torch.unavailable"
    });
    vi.advanceTimersByTime(1000);

    expect(agentLines()).toEqual(["这台设备没有可用的手电筒。"]);
    await provider.close();
  });

  it("speaks the confirmation once when the device succeeds before the reply is due", async () => {
    vi.useFakeTimers();
    const { provider, commandId, agentLines } = await untilTorchCommand();

    await provider.deviceResult!({ type: "device.result", commandId, status: "ok" });
    vi.advanceTimersByTime(1000);

    expect(agentLines()).toEqual(["手电筒开了。"]);
    await provider.close();
  });

  it("keeps the scripted reply, then corrects it, when the device answers late", async () => {
    vi.useFakeTimers();
    const { provider, commandId, agentLines } = await untilTorchCommand();

    vi.advanceTimersByTime(1000);
    await provider.deviceResult!({
      type: "device.result",
      commandId,
      status: "unsupported",
      reason: "torch.unavailable"
    });

    expect(agentLines()).toEqual(["好的，手电筒已经打开。", "这台设备没有可用的手电筒。"]);
    await provider.close();
  });

  it("speaks the scripted line, then the confirmation, when the device succeeds late", async () => {
    vi.useFakeTimers();
    const { provider, commandId, agentLines } = await untilTorchCommand();

    vi.advanceTimersByTime(1000);
    await provider.deviceResult!({ type: "device.result", commandId, status: "ok" });

    expect(agentLines()).toEqual(["好的，手电筒已经打开。", "手电筒开了。"]);
    await provider.close();
  });

  it("does not let a late answer for a previous turn suppress the next turn's line", async () => {
    vi.useFakeTimers();
    const messages: Array<Record<string, unknown>> = [];
    const client = {
      OPEN: 1,
      readyState: 1,
      send: (raw: string) => messages.push(JSON.parse(raw))
    } as unknown as Parameters<typeof createMockProvider>[0];
    const provider = createMockProvider(client);
    await provider.start({ type: "session.start", sampleRate: 16000, channels: 1, platform: "ios" });
    await provider.startAudio();

    const commandByAction = (action: string) =>
      messages.find((message) => message.type === "device.command" && message.action === action);
    for (let step = 0; step < 20 && !commandByAction("torch.set"); step += 1) vi.advanceTimersByTime(6000);
    const torch = commandByAction("torch.set");
    if (!torch) throw new Error("the scripted torch turn never fired");

    // Start the next scripted turn ("Max，拍照" → camera.photo) so the torch
    // turn's answer lands while a different turn is mid-flight.
    vi.advanceTimersByTime(6000);
    if (!commandByAction("camera.photo")) throw new Error("the scripted camera.photo turn never fired");

    await provider.deviceResult!({
      type: "device.result",
      commandId: torch.commandId as string,
      status: "unsupported",
      reason: "torch.unavailable"
    });
    vi.advanceTimersByTime(650);

    const lines = messages
      .filter((message) => message.type === "transcript" && message.speaker === "agent" && message.final === true)
      .map((message) => message.text);

    // The late correction is still spoken…
    expect(lines).toContain("这台设备没有可用的手电筒。");
    // …and the next turn's scripted line is neither lost nor suppressed by a
    // stale `answered` flag left over from the torch turn.
    expect(lines.filter((line) => line === "好的，拍好了。")).toHaveLength(1);
    await provider.close();
  });

  it("speaks a scripted line normally when the turn has no device command", async () => {
    vi.useFakeTimers();
    const messages: Array<Record<string, unknown>> = [];
    const client = {
      OPEN: 1,
      readyState: 1,
      send: (raw: string) => messages.push(JSON.parse(raw))
    } as unknown as Parameters<typeof createMockProvider>[0];
    const provider = createMockProvider(client);
    await provider.start({ type: "session.start", sampleRate: 16000, channels: 1, platform: "ios" });
    await provider.startAudio();

    // "你是谁开发的？" is the 4th commute turn and matches no device action, so
    // dispatchDeviceCommand returns undefined and the reply timer must still
    // speak the scripted line (the `!command?.answered` guard's undefined path).
    vi.advanceTimersByTime(6000 * 3 + 650);

    const lines = messages
      .filter((message) => message.type === "transcript" && message.speaker === "agent" && message.final === true)
      .map((message) => message.text);

    expect(lines).toContain("我的开发者是 Henry，在网络安全圈里大家叫他 cooph2o，是他打造了我。");
    // Only the three action turns (navigation / torch / camera.photo) issued a
    // device.command; the developer turn did not.
    expect(messages.filter((message) => message.type === "device.command")).toHaveLength(3);
    await provider.close();
  });
});

describe("mock provider turn prompts", () => {
  it("does not announce a turn that is already behind the rider", async () => {
    const messages: Array<Record<string, unknown>> = [];
    const client = {
      OPEN: 1,
      readyState: 1,
      send: (raw: string) => messages.push(JSON.parse(raw))
    } as unknown as Parameters<typeof createMockProvider>[0];
    const provider = createMockProvider(client);
    await provider.start({ type: "session.start", sampleRate: 16000, channels: 1, platform: "ios" });
    const said = () => messages.filter((message) => message.type === "transcript").map((message) => message.text);
    provider.speakNavPrompt!({ text: "右转进入南京东路", interrupt: false, expiresAt: Date.now() - 1 });
    expect(said()).not.toContain("右转进入南京东路");
    provider.speakNavPrompt!({ text: "前方150米右转", interrupt: false, expiresAt: Date.now() + 5_000 });
    expect(said()).toContain("前方150米右转");
    await provider.close();
  });

  it("never sends the word home or work as a destination", async () => {
    vi.useFakeTimers();
    const messages: Array<Record<string, unknown>> = [];
    const client = {
      OPEN: 1,
      readyState: 1,
      send: (raw: string) => messages.push(JSON.parse(raw))
    } as unknown as Parameters<typeof createMockProvider>[0];
    const provider = createMockProvider(client);
    await provider.start({ type: "session.start", sampleRate: 16000, channels: 1, platform: "ios" });
    await provider.startAudio();
    for (let step = 0; step < 20; step += 1) vi.advanceTimersByTime(6000);
    const destinations = messages
      .filter((message) => message.type === "device.command" && message.action === "navigation.start")
      .map((message) => (message.args as { query?: string }).query);
    expect(destinations.length).toBeGreaterThan(0);
    for (const query of destinations) expect(query).not.toMatch(/^(?:家|公司|home|work)$/i);
    await provider.close();
  });
});
