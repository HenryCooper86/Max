import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TEMPLATES } from "../src/lib/templates";

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((start) => {
    const channel = parseInt(hex.slice(start, start + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light! + 0.05) / (dark! + 0.05);
}

// Muted text sits on the page and on cards (surface-1, surface-2); surface-3 is for controls and chips.
const SURFACES = ["bg", "surface-1", "surface-2"] as const;

describe("muted text (--text-3)", () => {
  it.each(TEMPLATES.map((template) => [template.id, template] as const))(
    "reads at 4.5:1 or better on the page and cards in the %s template",
    (_id, template) => {
      for (const surface of SURFACES) {
        const ratio = contrast(template.tokens["text-3"], template.tokens[surface]);
        expect(ratio, `${surface} ${template.tokens[surface]}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  );

  it("is the default template's value in the stylesheet's root tokens too", () => {
    const css = fs.readFileSync(path.join(__dirname, "..", "src", "styles.css"), "utf8");
    const visor = TEMPLATES.find((template) => template.id === "visor")!;
    expect(css).toContain(`--text-3: ${visor.tokens["text-3"]};`);
  });
});
