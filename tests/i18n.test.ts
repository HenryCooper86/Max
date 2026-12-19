import { audioProcessingLabel } from "../src/lib/utils";
import { NETWORK_LABELS_EN } from "../src/lib/constants";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_LANGUAGE,
  LANGUAGE_STORAGE_KEY,
  backendMissingKey,
  createTranslator,
  localized,
  readStoredLanguage,
  relayLine,
  systemLanguage
} from "../src/lib/i18n";

function storage(values: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(values));
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
    clear: () => data.clear(),
    key: (index) => [...data.keys()][index] ?? null,
    get length() {
      return data.size;
    }
  };
}

describe("UI language core", () => {
  it("is the system's language until one is chosen: Chinese for a Chinese system, English for any other", () => {
    expect(systemLanguage(["zh-CN", "en-US"])).toBe("zh-CN");
    expect(systemLanguage(["zh-Hant-TW"])).toBe("zh-CN");
    expect(systemLanguage(["zh"])).toBe("zh-CN");
    expect(systemLanguage(["en-GB", "zh-CN"])).toBe("en-US");
    // A language the pages are not written in gets English, as in the phone apps.
    expect(systemLanguage(["fr-FR"])).toBe("en-US");
    expect(systemLanguage(["zhx"])).toBe("en-US");
    // No browser to ask (a script, a test without one): the page's own default.
    expect(DEFAULT_LANGUAGE).toBe("zh-CN");
    expect(systemLanguage([])).toBe("zh-CN");

    expect(readStoredLanguage(storage(), ["en-US"])).toBe("en-US");
    expect(readStoredLanguage(storage(), ["zh-CN"])).toBe("zh-CN");
    // A stored value that is not a language of the pages is no choice.
    expect(readStoredLanguage(storage({ [LANGUAGE_STORAGE_KEY]: "fr-FR" }), ["en-US"])).toBe("en-US");
  });

  it("keeps the language that was chosen, whatever the system's is", () => {
    expect(readStoredLanguage(storage({ [LANGUAGE_STORAGE_KEY]: "zh-CN" }), ["en-US"])).toBe("zh-CN");
    expect(readStoredLanguage(storage({ [LANGUAGE_STORAGE_KEY]: "en-US" }), ["zh-CN"])).toBe("en-US");
    const unreadable = {
      getItem: () => {
        throw new Error("blocked");
      }
    } as unknown as Storage;
    expect(readStoredLanguage(unreadable, ["en-US"])).toBe("en-US");
  });

  it("restores English from storage", () => {
    expect(readStoredLanguage(storage({ [LANGUAGE_STORAGE_KEY]: "en-US" }))).toBe("en-US");
  });

  it("translates and interpolates UI copy", () => {
    const t = createTranslator("en-US");
    expect(t("settings.title")).toBe("Settings");
    expect(t("login.welcome", { product: "Max" })).toContain("Max");
  });

  it("selects paired copy without translating user data", () => {
    expect(localized("zh-CN", "质量", "Quality")).toBe("质量");
    expect(localized("en-US", "质量", "Quality")).toBe("Quality");
    expect(localized("en-US", "用户输入", "User input")).toBe("User input");
  });
  it("localizes network and audio diagnostics without changing unknown into off", () => {
    expect(NETWORK_LABELS_EN.offline).toBe("Offline");
    expect(NETWORK_LABELS_EN.degraded).toBe("Weak connection");
    expect(audioProcessingLabel(true, "en-US")).toBe("On");
    expect(audioProcessingLabel(false, "en-US")).toBe("Off");
    expect(audioProcessingLabel("unknown", "en-US")).toBe("Unknown");
    expect(audioProcessingLabel("unknown", "zh-CN")).toBe("未知");
  });

  it("shows a line from the relay in the viewer's language when the relay has that one", () => {
    expect(relayLine("zh-CN", "ByteDance Doubao live voice.", "字节跳动豆包实时语音。")).toBe("字节跳动豆包实时语音。");
    expect(relayLine("en-US", "ByteDance Doubao live voice.", "字节跳动豆包实时语音。")).toBe(
      "ByteDance Doubao live voice."
    );
    // A relay that predates the Chinese line still reads, in English.
    expect(relayLine("zh-CN", "Scripted conversation.", undefined)).toBe("Scripted conversation.");
    expect(relayLine("zh-CN", undefined, undefined)).toBeUndefined();
  });

  it("tells a local backend that is not set up from one that needs a key, in both languages", () => {
    expect(backendMissingKey({ local: true })).toBe("settings.needsSetup");
    expect(backendMissingKey({})).toBe("settings.needsKey");
    expect(createTranslator("zh-CN")(backendMissingKey({ local: true }))).toBe("尚未配置");
    expect(createTranslator("en-US")(backendMissingKey({ local: true }))).toBe("Not set up yet");
    expect(createTranslator("zh-CN")(backendMissingKey({}))).toBe("需要 API 密钥");
    expect(createTranslator("en-US")(backendMissingKey({}))).toBe("Needs API key");
  });
});
