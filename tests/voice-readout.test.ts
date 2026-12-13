import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { VoiceStateReadout, sessionSettingUp } from "../src/components/VisorVisual";
import type { TurnState } from "../src/components/VisorVisual";

/** What a sighted wearer can read: the markup without the screen-reader-only elements. */
function visibleText(html: string): string {
  return html
    .replace(/<(\w+) class="visuallyHidden">.*?<\/\1>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

describe("voice session readout", () => {
  it("gives an inactive session a clear first action", () => {
    const html = renderToStaticMarkup(
      createElement(VoiceStateReadout, { connected: false, turnState: "idle", sessionState: "inactive" })
    );
    expect(html).toContain("你好，我是 Max");
    expect(html).toContain("开启免提");
    expect(html).not.toContain("离线");
  });

  it("leaves connecting to the Visor: no words on screen, the state still read out", () => {
    const html = renderToStaticMarkup(
      createElement(VoiceStateReadout, { connected: false, turnState: "idle", sessionState: "starting" })
    );
    expect(visibleText(html)).toBe("");
    expect(html).toContain('<h1 class="visuallyHidden">正在连接免提</h1>');
  });

  it.each<[TurnState, string]>([
    ["listening", "免提待命 · 请讲话"],
    ["hearing", "正在聆听"],
    ["thinking", "Max 思考中…"],
    ["speaking", "Max 回答中"]
  ])("never writes that the assistant is %s, and keeps it for screen readers", (turnState, spoken) => {
    const html = renderToStaticMarkup(createElement(VoiceStateReadout, { connected: true, turnState }));
    expect(visibleText(html)).not.toContain(spoken);
    expect(html).toContain(spoken);
  });

  it("shows the same one line of guidance whatever the turn is doing", () => {
    const shown = (["listening", "hearing", "thinking", "speaking"] as const).map((turnState) =>
      visibleText(renderToStaticMarkup(createElement(VoiceStateReadout, { connected: true, turnState })))
    );
    expect(new Set(shown).size).toBe(1);
    expect(shown[0]).not.toBe("");
  });

  it("keeps disconnected sessions and live hazards in words", () => {
    expect(
      visibleText(renderToStaticMarkup(createElement(VoiceStateReadout, { connected: false, turnState: "listening" })))
    ).toContain("离线");
    const html = renderToStaticMarkup(
      createElement(VoiceStateReadout, {
        connected: true,
        turnState: "thinking",
        hazardLevel: "critical",
        sessionState: "inactive"
      })
    );
    expect(visibleText(html)).toContain("高风险");
    expect(visibleText(html)).not.toContain("思考中");
    expect(html).not.toContain("你好，我是 Max");
  });
});

describe("a session that is still coming up", () => {
  const live = { starting: false, listening: true, connected: true } as const;

  it("is not live until the assistant's session has started", () => {
    expect(sessionSettingUp({ ...live, connectionState: "relay" })).toBe(true);
    expect(sessionSettingUp({ ...live, connectionState: "provider" })).toBe(true);
    expect(sessionSettingUp({ ...live, connectionState: "connecting" })).toBe(true);
    expect(sessionSettingUp({ ...live, connectionState: "ready" })).toBe(false);
  });

  it("covers the start itself, before any socket", () => {
    expect(sessionSettingUp({ starting: true, listening: false, connected: false, connectionState: "offline" })).toBe(
      true
    );
  });

  it("does not call a stopped or dropped session connecting", () => {
    expect(sessionSettingUp({ starting: false, listening: false, connected: true, connectionState: "relay" })).toBe(
      false
    );
    expect(sessionSettingUp({ ...live, connected: false, connectionState: "offline" })).toBe(false);
    expect(sessionSettingUp({ ...live, connectionState: "degraded" })).toBe(false);
  });
});
