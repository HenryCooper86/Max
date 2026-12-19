import { List, X } from "@phosphor-icons/react";
import { lazy, Suspense, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { AgentHealth } from "../../shared/agent";
import { LanguageProvider, LanguageToggle, useLanguage } from "../components/LanguageToggle";
import { fetchCurrentUser } from "../lib/auth";
import { localized } from "../lib/i18n";
import { loadStoredSettings } from "../lib/persistence";
import { APP_PATH, ARCHITECTURE_PATH, BUILD_PATH, CONSOLE_PATH, PRICING_PATH, REPOSITORY_URL } from "../lib/routes";
import { applyAppearance, resolveAppearance } from "../lib/templates";
import { applyBrandFavicon, resolveAssistant } from "../lib/assistant";
import { fetchAgentHealth } from "../lib/utils";
import { SiteMark } from "../components/SiteMark";
import { contactUrl, useContactEmail } from "../lib/contact";

// One chunk per page: /pricing does not download the landing page or the configurator.
const LandingPage = lazy(() => import("./LandingPage").then((module) => ({ default: module.LandingPage })));
const BuildPage = lazy(() => import("./BuildPage").then((module) => ({ default: module.BuildPage })));
const PricingPage = lazy(() => import("./PricingPage").then((module) => ({ default: module.PricingPage })));
const ArchitecturePage = lazy(() =>
  import("./ArchitecturePage").then((module) => ({ default: module.ArchitecturePage }))
);

type PublicView = "landing" | "build" | "pricing" | "architecture" | "notFound";

function SiteHeader({ signedIn, view, logoUrl }: { signedIn: boolean; view: PublicView; logoUrl?: string }) {
  const { language } = useLanguage();
  const say = (zh: string, en: string) => localized(language, zh, en);
  const home = view === "landing" ? "" : "/";
  const [menuOpen, setMenuOpen] = useState(false);
  const headerRef = useRef<HTMLElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const navId = useId();

  // Below the width where the whole nav fits (in either language) it is a
  // panel opened by the menu button; above it the button is not shown and
  // the nav sits in the header.
  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setMenuOpen(false);
      menuButtonRef.current?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !headerRef.current?.contains(event.target)) setMenuOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [menuOpen]);

  return (
    <header className="siteHeader" ref={headerRef}>
      <a className="siteBrand" href="/" aria-label={say("Max 首页", "Max home")}>
        <SiteMark logoUrl={logoUrl} />
        <span>Max</span>
      </a>
      <nav
        id={navId}
        className="siteNav"
        data-open={menuOpen ? "" : undefined}
        aria-label={say("页面导航", "Page")}
        onClick={(event) => {
          if (event.target instanceof Element && event.target.closest("a")) setMenuOpen(false);
        }}
      >
        <a href={`${home}#demo`}>{say("演示", "Demo")}</a>
        <a href={`${home}#apps`}>{say("手机应用", "Apps")}</a>
        <a href={`${home}#devices`}>{say("设备", "Devices")}</a>
        <a href={`${home}#backends`}>{say("语音后端", "Backends")}</a>
        <a href={`${home}#speech`}>Max Speech</a>
        <a href={BUILD_PATH} aria-current={view === "build" ? "page" : undefined}>
          {say("配置器", "Build yours")}
        </a>
        <a href={ARCHITECTURE_PATH} aria-current={view === "architecture" ? "page" : undefined}>
          {say("架构", "Architecture")}
        </a>
        <a href={PRICING_PATH} aria-current={view === "pricing" ? "page" : undefined}>
          {say("价格", "Pricing")}
        </a>
        <a href={CONSOLE_PATH}>{say("控制台", "Console")}</a>
      </nav>
      <div className="siteHeaderActions">
        <LanguageToggle />
        <a className="siteButton small" href={APP_PATH}>
          {signedIn ? say("打开应用", "Open the app") : say("登录", "Sign in")}
        </a>
        <button
          ref={menuButtonRef}
          type="button"
          className="siteMenuButton"
          aria-label={say("菜单", "Menu")}
          aria-expanded={menuOpen}
          aria-controls={navId}
          onClick={() => setMenuOpen((open) => !open)}
        >
          {menuOpen ? <X size={22} aria-hidden="true" /> : <List size={22} aria-hidden="true" />}
        </button>
      </div>
    </header>
  );
}

function SiteFooter({ developer }: { developer?: string }) {
  const contact = useContactEmail();
  const { language } = useLanguage();
  const say = (zh: string, en: string) => localized(language, zh, en);
  return (
    <footer className="siteFooter">
      <div>
        <strong>Max</strong>
        <p>
          {say(
            "开源的实时语音智能体工具包：放进网站、应用或可穿戴设备，自己部署或交给 Max Cloud。",
            "Open-source realtime voice agents for websites, apps and wearables. Host it yourself, or let Max Cloud run it."
          )}
        </p>
        {developer ? <p className="siteFooterMaker">{developer}</p> : null}
        {contact ? (
          <p className="siteFooterContact">
            {say("联系：", "Contact: ")}
            <a href={contactUrl(contact, "Max")}>{contact}</a>
          </p>
        ) : null}
      </div>
      <nav aria-label={say("页脚链接", "Footer")}>
        <a href={APP_PATH}>{say("打开应用", "Open the app")}</a>
        <a href={BUILD_PATH}>{say("配置器", "Build yours")}</a>
        <a href={ARCHITECTURE_PATH}>{say("架构", "Architecture")}</a>
        <a href="/#chat">{say("聊天", "Chat")}</a>
        <a href="/#updates">{say("在线更新", "Updates over the air")}</a>
        <a href={PRICING_PATH}>{say("价格", "Pricing")}</a>
        <a href={CONSOLE_PATH}>{say("控制台", "Console")}</a>
        {REPOSITORY_URL ? (
          <a href={REPOSITORY_URL} rel="noreferrer noopener">
            GitHub
          </a>
        ) : null}
      </nav>
    </footer>
  );
}

/** Held in the page's place while its chunk arrives, tall enough that the footer is not at the top. */
function PageFallback() {
  const { language } = useLanguage();
  return (
    <div className="sitePageFallback" role="status">
      <span className="visuallyHidden">{localized(language, "正在加载…", "Loading…")}</span>
    </div>
  );
}

function NotFound() {
  const { language } = useLanguage();
  const say = (zh: string, en: string) => localized(language, zh, en);
  return (
    <div className="notFoundPage">
      <header className="buildIntro">
        <h1>{say("找不到这个页面", "Page not found")}</h1>
        <p>
          {say(
            "这个地址没有对应的页面，可能是链接有误，或页面已经移走。",
            "There is no page at this address. The link may be wrong, or the page may have moved."
          )}
        </p>
      </header>
      <a className="siteButton" href="/">
        {say("回到首页", "Back to the home page")}
      </a>
    </div>
  );
}

/** The section the address names; none when it is not valid ("/#%"). */
function hashId(): string {
  try {
    return decodeURIComponent(window.location.hash.slice(1));
  } catch {
    return "";
  }
}

/** A link like /#studio cannot scroll until the page's chunk has rendered, so this
 *  sits beside the page inside its Suspense boundary and runs when both are in. */
function ScrollToHash() {
  useEffect(() => {
    const id = hashId();
    if (!id) return;
    let following = true;
    const align = () => {
      const target = document.getElementById(id);
      if (!following || !target) return;
      const header = document.querySelector<HTMLElement>(".siteHeader");
      // From the layout, not getBoundingClientRect: sections still fading in sit a few pixels low.
      let top = -(header?.offsetHeight ?? 0) - 8;
      for (let element: HTMLElement | null = target; element; element = element.offsetParent as HTMLElement | null) {
        top += element.offsetTop;
      }
      // Instant, so it is the same for visitors who ask for reduced motion.
      window.scrollTo({ top: Math.max(0, top), behavior: "auto" });
    };
    align();
    // Fonts and images that arrive afterwards move the section; follow it until the visitor scrolls themselves.
    const events = ["wheel", "touchstart", "keydown", "pointerdown"];
    // Content above the section (lazy images, fonts) changes the page's height as it arrives.
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(align) : undefined;
    resize?.observe(document.body);
    const stop = () => {
      following = false;
      resize?.disconnect();
      window.removeEventListener("load", align);
      for (const type of events) window.removeEventListener(type, stop);
      window.clearTimeout(timer);
    };
    const timer = window.setTimeout(stop, 5000);
    window.addEventListener("load", align);
    for (const type of events) window.addEventListener(type, stop, { passive: true });
    void document.fonts?.ready.then(align);
    return stop;
  }, []);
  return null;
}

function Site({ view }: { view: PublicView }) {
  const { language } = useLanguage();
  const [signedIn, setSignedIn] = useState(false);
  const [developer, setDeveloper] = useState<string | undefined>();
  const [logoUrl, setLogoUrl] = useState<string | undefined>();
  const [health, setHealth] = useState<AgentHealth | null>(null);

  // The visitor's own template from the app's Settings, else the default.
  useLayoutEffect(() => {
    applyAppearance(resolveAppearance({ viewerTemplate: loadStoredSettings().template }));
  }, []);

  useEffect(() => {
    document.title =
      view === "notFound"
        ? localized(language, "找不到页面 · Max", "Page not found · Max")
        : view === "build"
          ? localized(language, "配置你的助手 · Max", "Build your assistant · Max")
          : view === "pricing"
            ? localized(language, "价格 · Max", "Pricing · Max")
            : view === "architecture"
              ? localized(language, "架构 · Max", "Architecture · Max")
              : localized(language, "Max：给你的产品加上语音智能体", "Max: voice agents for your product");
  }, [language, view]);

  useEffect(() => {
    let active = true;
    void fetchCurrentUser().then((result) => {
      if (active) setSignedIn(result.status === "authenticated");
    });
    void fetchAgentHealth().then((health) => {
      if (!active) return;
      setDeveloper(health?.assistant?.developer);
      setHealth(health);
      // The owner's logo is the header mark and the favicon here too, as it
      // is in the app.
      const logo = resolveAssistant(health?.assistant ?? null).logoUrl;
      setLogoUrl(logo);
      applyBrandFavicon(document, logo);
    });
    return () => {
      active = false;
    };
  }, []);

  return (
    <div className="site">
      <a className="skipLink" href="#main">
        {localized(language, "跳到正文", "Skip to content")}
      </a>
      <SiteHeader signedIn={signedIn} view={view} logoUrl={logoUrl} />
      <main id="main" className="siteMain">
        {view === "notFound" ? (
          <NotFound />
        ) : (
          <Suspense fallback={<PageFallback />}>
            {view === "build" ? (
              <BuildPage />
            ) : view === "pricing" ? (
              <PricingPage />
            ) : view === "architecture" ? (
              <ArchitecturePage />
            ) : (
              <LandingPage signedIn={signedIn} health={health} />
            )}
            <ScrollToHash />
          </Suspense>
        )}
      </main>
      <SiteFooter developer={developer} />
    </div>
  );
}

/** The public surfaces: the landing page at /, the configurator at /build, pricing at /pricing and the
 *  architecture at /architecture. */
export function PublicSite({ view }: { view: PublicView }) {
  return (
    <LanguageProvider>
      <Site view={view} />
    </LanguageProvider>
  );
}
