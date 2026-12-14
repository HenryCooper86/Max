import { describe, expect, it } from "vitest";
import { BUILT_IN_EQUALIZER, builtInEqualizerFor } from "../src/lib/device-catalog";

describe("the built-in equaliser offer", () => {
  it("keeps the English names and notes for English", () => {
    expect(builtInEqualizerFor("en-US")).toBe(BUILT_IN_EQUALIZER);
  });

  it("names every preset in Chinese, with the same bands", () => {
    const zh = builtInEqualizerFor("zh-CN");
    expect(zh.presets.map((preset) => preset.id)).toEqual(BUILT_IN_EQUALIZER.presets.map((preset) => preset.id));
    for (const [index, preset] of zh.presets.entries()) {
      const original = BUILT_IN_EQUALIZER.presets[index]!;
      expect(preset.label, preset.id).toMatch(/[一-鿿]/);
      expect(preset.description, preset.id).toMatch(/[一-鿿]/);
      expect(preset.bands).toEqual(original.bands);
      expect(preset.preamp).toBe(original.preamp);
    }
    expect(zh.default).toEqual(BUILT_IN_EQUALIZER.default);
  });
});
