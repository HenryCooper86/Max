import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentProvider } from "../server/providers/types";
import { metricsWindow, relayMetrics, resetRelayMetrics } from "../server/relay-metrics";
import { AgentSessionController } from "../server/session-controller";

// How long a voice session takes to come online, from the client's session.start to the relay's
// session.started: counted once per session, so /health and /metrics can show the average.

function controllerWith(start: (socket: { send: (data: string) => void }) => Promise<void>) {
  const client = { readyState: 1, OPEN: 1, send: vi.fn(), close: vi.fn() };
  let backend!: { send: (data: string) => void };
  const controller = new AgentSessionController(client as never, (socket) => {
    backend = socket as never;
    const provider: AgentProvider = {
      start: () => start(backend),
      startAudio: async () => undefined,
      sendAudio: async () => undefined,
      stopAudio: async () => undefined,
      close: async () => undefined
    };
    return provider;
  });
  const send = (event: unknown) => controller.handleMessage(Buffer.from(JSON.stringify(event)), false);
  return { client, send, announce: () => backend.send(STARTED) };
}

const STARTED = JSON.stringify({ type: "session.started", provider: "x", mode: "live", capabilities: {} });

afterEach(() => {
  vi.useRealTimers();
  resetRelayMetrics();
});

describe("time to come online", () => {
  it("counts the time from session.start to session.started, once per session", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    resetRelayMetrics();
    const { client, send, announce } = controllerWith(async () => undefined);
    await send({ type: "session.start", sampleRate: 16000, channels: 1 });
    vi.advanceTimersByTime(750);
    announce();
    expect(client.send.mock.calls.some(([data]) => String(data).startsWith('{"type":"session.started"'))).toBe(true);

    // A backend that announces again (an in-place reconnect) is not a second start.
    vi.advanceTimersByTime(5_000);
    announce();

    const counted = relayMetrics.snapshot();
    expect(counted.sessionsReady).toBe(1);
    expect(counted.sessionReadyMsTotal).toBe(750);
    expect(metricsWindow()).toMatchObject({ sessionsReady: 1, sessionReadyMsTotal: 750 });
  });

  it("counts nothing for a session that never came online", async () => {
    resetRelayMetrics();
    const { send } = controllerWith(async () => undefined);
    await send({ type: "session.start", sampleRate: 16000, channels: 1 });
    expect(relayMetrics.snapshot().sessionsReady).toBe(0);
  });
});
