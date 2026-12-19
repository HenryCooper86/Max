import { readdirSync, readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../src/components/LanguageToggle";
import { LandingPage } from "../src/landing/LandingPage";
import { PricingPage } from "../src/landing/PricingPage";
import { answerText, CLOUD_PRICE_PER_MINUTE_USD, planHref, PLANS, PRICING_FAQ } from "../src/lib/pricing";
import { findTemplate } from "../src/lib/agent-templates";
import { DEVICES } from "../src/lib/device-catalog";
import { REPOSITORY_URL, resolveRoute } from "../src/lib/routes";
import { demoFrame, scriptForDevice, scriptLength } from "../src/lib/scripted-demo";
import { TEMPLATES } from "../src/lib/templates";
import { VISUALIZERS } from "../src/lib/visualizer";

const at = (pathname: string, hash = "", search = "") => resolveRoute({ pathname, hash, search });

describe("top-level routing", () => {
  it("shows the landing page at / and a not-found page for anything unknown", () => {
    expect(at("/")).toEqual({ surface: "landing" });
    expect(at("")).toEqual({ surface: "landing" });
    expect(at("/nope")).toEqual({ surface: "notFound" });
    expect(at("/robots.txt")).toEqual({ surface: "notFound" });
    expect(at("/pricing")).toEqual({ surface: "pricing" });
    expect(at("/pricing/")).toEqual({ surface: "pricing" });
    expect(at("/", "#demo")).toEqual({ surface: "landing" });
  });

  it("shows the app under /app, hash routes included", () => {
    expect(at("/app")).toEqual({ surface: "app" });
    expect(at("/app/")).toEqual({ surface: "app" });
    expect(at("/app", "#/admin/studio")).toEqual({ surface: "app" });
    expect(at("/application")).toEqual({ surface: "notFound" });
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

  it("sends an invitation link made before the app moved to /app to the sign-up form there", () => {
    expect(at("/", "", "?invite=inv_abc")).toEqual({ surface: "app", redirect: "/app?invite=inv_abc" });
    expect(at("/", "#top", "?lang=en&invite=inv_abc")).toEqual({
      surface: "app",
      redirect: "/app?lang=en&invite=inv_abc#top"
    });
    // Only at the root: the configurator and pricing pages have no invitations.
    expect(at("/pricing", "", "?invite=inv_abc")).toEqual({ surface: "pricing" });
    expect(at("/", "", "?invited=yes")).toEqual({ surface: "landing" });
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
    expect(html).toContain("/video/phone-ios-zh.mp4");
    expect(html).toContain("/video/phone-android-zh.mp4");
    expect(html).toContain("在 iOS 模拟器中录制");
    expect(html).toContain("在 Android 模拟器中录制");
    // The third recording walks through the design templates and links to their list on the page.
    expect(html).toContain("/video/phone-templates-zh.mp4");
    expect(html).toContain("/video/phone-templates-zh.jpg");
    expect(html).toContain("逐个切换设计模板的录屏");
    expect(html).toContain('href="#look"');
    expect(html).toContain('id="look"');
    expect(html).toContain("尚未上架 App Store 或 Google Play");
    expect(html).toContain(`${REPOSITORY_URL}/tree/main/ios`);
    expect(html).toContain(`${REPOSITORY_URL}/tree/main/android`);
  });

  it("gives updates over the air a section of their own, with the diagram and the write-up", () => {
    const html = render(false);
    const apps = html.indexOf('id="apps"');
    const updates = html.indexOf('id="updates"');
    // Right after the phone apps, where a reader of that section looks next.
    expect(updates).toBeGreaterThan(apps);
    expect(html.indexOf('id="studio"')).toBeGreaterThan(updates);
    expect(html).toContain(">在线更新</h2>");
    expect(html).toContain('<title id="ad-updates-title">应用在线更新</title>');
    expect(html).toContain("头盔主板");
    expect(html).toContain("TestFlight");
    expect(html).toContain(`${REPOSITORY_URL}/blob/main/docs/updates.md`);
    expect(html).toContain('href="/architecture#arch-updates"');
  });

  it("gives Chat a section of its own, with the app's own card and the write-up", () => {
    const html = render(false);
    const chat = html.indexOf('id="chat"');
    // After the phone apps, whose chat it also is, and before the updates.
    expect(chat).toBeGreaterThan(html.indexOf('id="apps"'));
    expect(html.indexOf('id="updates"')).toBeGreaterThan(chat);
    expect(html).toContain(">聊天：不方便说话时就打字</h2>");
    expect(html).toContain("只用你选的语言回答");
    expect(html).toContain("回答可以随时停下");
    expect(html).toContain(`${REPOSITORY_URL}/blob/main/docs/chat.md`);
    // The card is the app's, and it is shown, not used: nothing in it can be reached or is read out.
    const preview = html.slice(html.indexOf('class="chatPreview"'), html.indexOf('class="chatPoints'));
    expect(html).toMatch(/<div class="chatPreview"[^>]*inert=""[^>]*aria-hidden="true"/);
    expect(preview).toContain('class="voiceTranscript chat"');
    // Without motion the finished conversation is shown: both questions, both answers, each with its buttons.
    expect(preview).toContain("长途骑行前该检查什么？");
    expect(preview).toContain("每 90 分钟休息一次。");
    expect(preview.match(/class="chatCopyButton"/g)).toHaveLength(2);
    expect(preview.match(/class="chatSpeakButton"/g)).toHaveLength(2);
    expect(preview).not.toContain("chatStop");
  });

  it("plays the phone recordings in the language of the page, each with its still", () => {
    const recordings = (html: string) =>
      [...html.matchAll(/\/video\/(phone-[\w-]+\.(?:mp4|jpg))/g)].map(([, file]) => file!);
    const inEnglish = () => {
      vi.stubGlobal("window", { localStorage: { getItem: () => "en-US" }, location: { search: "" } });
      try {
        return render(false);
      } finally {
        vi.unstubAllGlobals();
      }
    };
    for (const [files, language] of [
      [recordings(render(false)), "zh"],
      [recordings(inEnglish()), "en"]
    ] as const) {
      expect(files).toHaveLength(6);
      expect(files.filter((file) => !file.includes(`-${language}.`))).toEqual([]);
      for (const file of files) expect(readdirSync("public/video")).toContain(file);
    }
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

  it("counts the design templates and voice displays it lists, and says the display shows the status", () => {
    const html = render(false);
    // The headings are made from the lists, so they cannot fall behind when a template is added.
    expect(TEMPLATES).toHaveLength(10);
    expect(VISUALIZERS).toHaveLength(10);
    expect(html).toContain("十个设计模板");
    expect(html).toContain("十种语音显示");
    expect(html).not.toContain("五个设计模板");
    expect(html).not.toContain("五种语音显示");
    for (const template of TEMPLATES) expect(html).toContain(template.label.zh);
    for (const display of VISUALIZERS) expect(html).toContain(display.label.zh);
    expect(html).toContain("不用文字");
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
      expect(html).toContain(planHref(plan, undefined).replace(/&/g, "&amp;"));
    }
    expect(html).toContain(`$${CLOUD_PRICE_PER_MINUTE_USD}`);
  });

  const addressesIn = (contact: string | undefined) => {
    const text = PRICING_FAQ.flatMap((question) => Object.values(answerText(question, contact))).join("\n");
    return text.match(/[\w.+-]+@[\w-]+\.[\w.-]+/g) ?? [];
  };

  it("names the relay's contact address in the answers, and no other", () => {
    expect(new Set(addressesIn("help@example.com"))).toEqual(new Set(["help@example.com"]));
    expect(addressesIn(undefined)).toEqual([]);
  });

  it("sends business conversations to the relay's contact address, or to the project's issues without one", () => {
    for (const id of ["cloud", "enterprise"]) {
      const plan = PLANS.find((candidate) => candidate.id === id)!;
      expect(planHref(plan, "help@example.com")).toMatch(/^mailto:help@example\.com\?subject=Max%20/);
      expect(planHref(plan, undefined)).toBe(`${REPOSITORY_URL}/issues`);
    }
    const openSource = PLANS.find((plan) => plan.id === "open-source")!;
    expect(planHref(openSource, "help@example.com")).toBe(`${REPOSITORY_URL}#quick-start`);
  });

  it("carries no personal address in the code", () => {
    const sources = ["src/lib/pricing.ts", "src/lib/contact.ts"].map((file) =>
      readFileSync(new URL(`../${file}`, import.meta.url), "utf8")
    );
    for (const source of sources) expect(source).not.toMatch(/[\w.+-]+@(gmail|qq|163|outlook|hotmail)\./);
  });
});
