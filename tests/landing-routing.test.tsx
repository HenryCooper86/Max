import { readdirSync, readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LanguageProvider } from "../src/components/LanguageToggle";
import { LandingPage } from "../src/landing/LandingPage";
import { PricingPage } from "../src/landing/PricingPage";
import { CLOUD_PRICE_PER_MINUTE_USD, CONTACT_EMAIL, PLANS, PRICING_FAQ } from "../src/lib/pricing";
import { findTemplate } from "../src/lib/agent-templates";
import { DEVICES } from "../src/lib/device-catalog";
import { REPOSITORY_URL, resolveRoute } from "../src/lib/routes";
import { demoFrame, scriptForDevice, scriptLength } from "../src/lib/scripted-demo";

const at = (pathname: string, hash = "", search = "") => resolveRoute({ pathname, hash, search });

describe("top-level routing", () => {
  it("shows the landing page at / and anything unknown", () => {
    expect(at("/")).toEqual({ surface: "landing" });
    expect(at("")).toEqual({ surface: "landing" });
    expect(at("/nope")).toEqual({ surface: "landing" });
    expect(at("/pricing")).toEqual({ surface: "pricing" });
    expect(at("/pricing/")).toEqual({ surface: "pricing" });
    expect(at("/", "#demo")).toEqual({ surface: "landing" });
  });

  it("shows the app under /app, hash routes included", () => {
    expect(at("/app")).toEqual({ surface: "app" });
    expect(at("/app/")).toEqual({ surface: "app" });
    expect(at("/app", "#/admin/studio")).toEqual({ surface: "app" });
    expect(at("/application")).toEqual({ surface: "landing" });
  });

  it("shows the configurator at /build", () => {
    expect(at("/build")).toEqual({ surface: "build" });
    expect(at("/build/")).toEqual({ surface: "build" });
  });

  it("sends a pre-landing-page workspace bookmark to the same hash under /app", () => {
    expect(at("/", "#/admin/accounts")).toEqual({ surface: "app", redirect: "/app#/admin/accounts" });
    expect(at("/", "#/testing/evidence?session=abc", "?token=t")).toEqual({
      surface: "app",
      redirect: "/app?token=t#/testing/evidence?session=abc"
    });
    expect(at("/", "#/testing")).toEqual({ surface: "app", redirect: "/app#/testing" });
    expect(at("/", "#/administrator")).toEqual({ surface: "landing" });
  });
});

describe("device marks", () => {
  it("are byte-for-byte the repo's brand/devices files", () => {
    const brand = new URL("../brand/devices/", import.meta.url);
    const copies = new URL("../src/assets/device-marks/", import.meta.url);
    const files = readdirSync(brand).filter((file) => file.endsWith(".svg"));
    expect(files.sort()).toEqual(DEVICES.map((device) => `${device.id}.svg`).sort());
    for (const file of files) {
      expect(readFileSync(new URL(file, copies), "utf8"), file).toBe(readFileSync(new URL(file, brand), "utf8"));
    }
  });
});

describe("scripted demo", () => {
  it("plays a conversation with a safety alert and a device action for every device", () => {
    for (const device of DEVICES) {
      const script = scriptForDevice(device.id);
      const frames = Array.from({ length: scriptLength(script) }, (_, beat) => demoFrame(script, beat));
      expect(frames[0]).toMatchObject({ phase: "idle", captions: [], hazard: null, action: null });
      expect(frames.some((frame) => frame.hazard)).toBe(true);
      expect(frames.some((frame) => frame.action)).toBe(true);
      expect(frames.some((frame) => frame.phase === "thinking")).toBe(true);
      expect(frames.some((frame) => frame.phase === "speaking")).toBe(true);
      expect(frames.every((frame) => frame.captions.length <= 4)).toBe(true);
      // It loops: the beat after the last is the opening again.
      expect(demoFrame(script, scriptLength(script))).toEqual(frames[0]);
    }
    expect(scriptForDevice("assistive-glasses")).toBe("assistive");
    expect(scriptForDevice("bicycle-helmet")).toBe("helmet");
    expect(scriptForDevice("vr-headset")).toBe("headset");
    expect(scriptForDevice("sunglasses")).toBe("glasses");
  });
});

describe("landing page", () => {
  const render = (signedIn: boolean) =>
    renderToStaticMarkup(
      <LanguageProvider>
        <LandingPage signedIn={signedIn} />
      </LanguageProvider>
    );

  it("says what it is, offers the demo and the configurator, and labels the demo as scripted", () => {
    const html = render(false);
    expect(html).toContain('href="#demo"');
    expect(html).toContain('href="/build"');
    expect(html).toContain("脚本预览");
    for (const id of ["demo", "devices", "backends", "speech", "look", "how", "start"]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain("npm run setup");
  });

  it("shows a labelled Studio test recording with its transcript and continues to the Cloud console", () => {
    const html = render(false);
    const sample = findTemplate("support")!.sample;
    expect(html).toContain('href="#studio"');
    expect(html).toContain('id="studio"');
    expect(html).toContain("/video/studio-test-zh.mp4");
    expect(html).toContain("模型回复和订单查询为模拟");
    expect(html).toContain("<summary>查看文字记录</summary>");
    expect(html).toContain(sample.question.zh);
    expect(html).toContain(sample.tool!.result.zh);
    expect(html).toContain(sample.reply.zh);
    expect(html).toContain('href="/console"');
  });

  it("shows the iOS and Android apps as simulator recordings and says they are built from source", () => {
    const html = render(false);
    expect(html).toContain('id="apps"');
    expect(html).toContain("/video/phone-ios.mp4");
    expect(html).toContain("/video/phone-android.mp4");
    expect(html).toContain("在 iOS 模拟器中录制");
    expect(html).toContain("在 Android 模拟器中录制");
    expect(html).toContain("尚未上架 App Store 或 Google Play");
    expect(html).toContain(`${REPOSITORY_URL}/tree/main/ios`);
    expect(html).toContain(`${REPOSITORY_URL}/tree/main/android`);
  });

  it("presents Max Speech as self-hosted, with its consent and hardware limits", () => {
    const html = render(false);
    expect(html).toContain("Max Speech");
    expect(html).toContain("Max，下一个加油站还有多远？");
    expect(html).toContain("/video/studio-design-zh.mp4");
    expect(html).toContain("同意声明");
    expect(html).toContain("24 GB");
    expect(html).toContain("不包含在 Max Cloud 中");
    expect(html).toContain(`${REPOSITORY_URL}/blob/main/docs/speech-server-deployment.md`);
  });

  it("turns the primary action into Open the app for a signed-in visitor", () => {
    const html = render(true);
    expect(html).toMatch(/class="siteButton" href="\/app"/);
  });

  it("lists every device and both kinds of backend", () => {
    const html = render(false);
    for (const device of DEVICES) expect(html).toContain(device.label.zh);
    for (const name of ["Doubao Realtime", "OpenAI Realtime", "Grok Voice", "Gemini Live", "Local models"]) {
      expect(html).toContain(name);
    }
  });

  it("links the public repository", () => {
    expect(REPOSITORY_URL).toBe("https://github.com/HenryCooper86/Max");
    expect(render(false)).toContain(`href="${REPOSITORY_URL}"`);
  });
});

describe("pricing page", () => {
  const html = renderToStaticMarkup(
    <LanguageProvider>
      <PricingPage />
    </LanguageProvider>
  );

  it("marks its plans and questions to arrive as they are scrolled to, and hides nothing until a script says so", () => {
    const html = renderToStaticMarkup(
      <LanguageProvider>
        <PricingPage />
      </LanguageProvider>
    );
    expect(html).toMatch(/class="planGrid revealStagger" data-reveal=""/);
    expect(html).toMatch(/<h2 id="pricing-faq" data-reveal="">/);
    expect(html).toMatch(/<dl class="revealStagger" data-reveal="">/);
    // Elements are hidden only while data-reveal-ready is on <html>, which
    // only the running page sets: the markup alone shows everything.
    expect(html).not.toContain("data-reveal-ready");
    expect(html).not.toContain('data-reveal="in"');
  });

  it("shows every plan with its price and a way to act on it", () => {
    for (const plan of PLANS) {
      expect(html).toContain(plan.name.zh);
      expect(html).toContain(plan.cta.href.replace(/&/g, "&amp;"));
    }
    expect(html).toContain(`$${CLOUD_PRICE_PER_MINUTE_USD}`);
  });

  it("names no address in the answers but the contact address", () => {
    const text = PRICING_FAQ.flatMap(({ answer }) => [answer.zh, answer.en]).join("\n");
    const addresses = text.match(/[\w.+-]+@[\w-]+\.[\w.-]+/g) ?? [];
    expect(addresses.length).toBeGreaterThan(0);
    expect(new Set(addresses)).toEqual(new Set([CONTACT_EMAIL]));
  });

  it("sends business conversations to the maker's email", () => {
    expect(CONTACT_EMAIL).toBe("henry.cooper86@gmail.com");
    for (const id of ["cloud", "enterprise"]) {
      expect(PLANS.find((plan) => plan.id === id)!.cta.href).toMatch(/^mailto:henry\.cooper86@gmail\.com\?subject=/);
    }
  });
});
