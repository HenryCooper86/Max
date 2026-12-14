import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The stylesheet is the whole of this: at 560px the back button and the profile menu show only an icon, and
// display:none on their text would take their names away with it.
const css = fs.readFileSync(path.join(__dirname, "..", "src", "styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

function declarationsFor(selector: string): string[] {
  const blocks: string[] = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1]!.split(",").map((part) => part.trim());
    if (selectors.includes(selector)) blocks.push(match[2]!);
  }
  return blocks;
}

describe("icon-only buttons on a narrow screen", () => {
  it.each([".adminBackLabel", ".profileMenu > summary span"])(
    "%s is hidden to the eye, not removed from the tree",
    (selector) => {
      const blocks = declarationsFor(selector);
      expect(blocks.length).toBeGreaterThan(0);
      for (const block of blocks) expect(block).not.toMatch(/display:\s*none/);
    }
  );

  it("does not hide the profile menu's name with a combined display:none rule", () => {
    expect(css).not.toMatch(/\.profileMenu > summary :is\(span[^)]*\)\s*\{[^}]*display:\s*none/);
  });
});
