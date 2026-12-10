import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  ArchitectureDiagram,
  LINE_SIZE,
  NODE_PADDING,
  nodeTextLayout,
  titleSize,
  type Diagram,
  type Text
} from "../src/architecture/Diagram";
import { DIAGRAMS } from "../src/architecture/diagrams";
import { resolveRoute } from "../src/lib/routes";

// The diagrams are hand-placed, and nothing measures text when they are drawn. These checks stand in: a label that
// would spill out of its box, in either language, fails here instead of on the website or in the README.

/** A generous estimate of how wide a label is drawn: Chinese a full em, everything else a little over half. */
function textWidth(text: string, size: number): number {
  let width = 0;
  for (const char of text) {
    if (/[\p{Script=Han}\u3000-\u303f\uff00-\uffef\u201c\u201d\u2026]/u.test(char)) width += size;
    else if (char === " ") width += size * 0.3;
    else if (/[A-Z]/.test(char)) width += size * 0.66;
    else width += size * 0.58;
  }
  return width;
}

const both = (text: Text) => [text[0], text[1]];

describe.each(DIAGRAMS.map((diagram) => [diagram.id, diagram] as [string, Diagram]))("the %s diagram", (_, diagram) => {
  it("keeps every box and group inside the drawing", () => {
    for (const box of [...diagram.nodes, ...(diagram.groups ?? [])]) {
      expect(box.x, box.title[1]).toBeGreaterThanOrEqual(0);
      expect(box.y, box.title[1]).toBeGreaterThanOrEqual(0);
      expect(box.x + box.w, box.title[1]).toBeLessThanOrEqual(diagram.width);
      expect(box.y + box.h, box.title[1]).toBeLessThanOrEqual(diagram.height);
    }
  });

  it("fits every label in its box, in Chinese and in English", () => {
    for (const node of diagram.nodes) {
      const room = node.w - NODE_PADDING - 8;
      for (const title of both(node.title)) expect(textWidth(title, titleSize(node)), title).toBeLessThanOrEqual(room);
      for (const line of node.lines ?? []) {
        for (const text of both(line)) expect(textWidth(text, LINE_SIZE), text).toBeLessThanOrEqual(room);
      }
      const layout = nodeTextLayout(node);
      const last = layout.lineYs.at(-1) ?? layout.titleY;
      expect(layout.titleY - titleSize(node), node.title[1]).toBeGreaterThanOrEqual(node.y);
      expect(last + 4, node.title[1]).toBeLessThanOrEqual(node.y + node.h);
    }
  });

  it("keeps every note inside the drawing", () => {
    for (const note of diagram.notes ?? []) {
      for (const text of both(note.text)) {
        const width = textWidth(text, note.size ?? 12);
        const left = note.anchor === "middle" ? note.x - width / 2 : note.anchor === "end" ? note.x - width : note.x;
        expect(left, text).toBeGreaterThanOrEqual(8);
        expect(left + width, text).toBeLessThanOrEqual(diagram.width - 8);
      }
    }
  });

  it("only lights steps the diagram has", () => {
    const steps = [...diagram.nodes, ...(diagram.flows ?? []), ...(diagram.notes ?? [])]
      .map((part) => part.step)
      .filter((step) => step !== undefined);
    if (!diagram.steps) expect(steps).toEqual([]);
    else for (const step of steps) expect(step).toBeLessThan(diagram.steps.count);
  });

  it("draws in either language, titled for a screen reader", () => {
    const zh = renderToStaticMarkup(createElement(ArchitectureDiagram, { diagram, language: "zh" }));
    const en = renderToStaticMarkup(createElement(ArchitectureDiagram, { diagram, language: "en" }));
    expect(zh).toContain(`<title id="ad-${diagram.id}-title">${diagram.title[0]}</title>`);
    expect(en).toContain(`<title id="ad-${diagram.id}-title">${diagram.title[1]}</title>`);
    expect(zh).toContain('role="img"');
    // Packets stop for visitors who ask for less motion.
    expect(en).toContain("prefers-reduced-motion: reduce");
  });

  it("is written to docs/architecture/ as the README shows it", () => {
    const file = readFileSync(new URL(`../docs/architecture/${diagram.id}.svg`, import.meta.url), "utf8");
    const svg = renderToStaticMarkup(createElement(ArchitectureDiagram, { diagram, language: "en", framed: true }));
    expect(file, "run npm run docs:architecture").toContain(svg);
  });
});

describe("the architecture page", () => {
  it("lives at /architecture", () => {
    expect(resolveRoute({ pathname: "/architecture", hash: "" })).toEqual({ surface: "architecture" });
    expect(resolveRoute({ pathname: "/architecture/", hash: "" })).toEqual({ surface: "architecture" });
  });

  it("gives every diagram its own id", () => {
    const ids = DIAGRAMS.map((diagram) => diagram.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
