/**
 * The `<voice-agent>` custom element: a floating mic button with a live
 * transcript, built on {@link VoiceAgent}. Shadow DOM, no framework.
 *
 * ```html
 * <voice-agent relay="https://relay.example.com" token-url="/api/voice-token" text-input></voice-agent>
 * ```
 */

import { VoiceAgent, VoiceAgentError } from "./client.js";
import type { ClientTool, VoiceAgentOptions, VoiceAgentStatus } from "./client.js";
import type { ImageSource } from "./image.js";
import type { TranscriptItem, VoiceGender } from "./protocol.js";
import { resolveLocale, resolveStrings } from "./widget-strings.js";
import type { WidgetStringOverrides, WidgetStrings } from "./widget-strings.js";

export type { WidgetStringOverrides, WidgetStrings } from "./widget-strings.js";

const OBSERVED = [
  "relay",
  "project",
  "token",
  "token-url",
  "language",
  "voice",
  "backend",
  "transport",
  "context",
  "label",
  "accent",
  "position",
  "text-input",
  "image-input",
  "video-input"
] as const;
/** `lang` only picks the widget's text language; it never reaches the relay. */
const WATCHED = [...OBSERVED, "lang"];
/** Attributes that only matter when a session is created. */
const CONNECTION_ATTRS: ReadonlySet<string> = new Set([
  "relay",
  "project",
  "token",
  "token-url",
  "language",
  "voice",
  "backend",
  "transport",
  "context"
]);

/**
 * Server rendering imports this module too (a Next.js client component is
 * still rendered on the server) and `HTMLElement` does not exist there. A
 * stand-in keeps the import from throwing; the element is never constructed or
 * registered outside a browser.
 */
const ElementBase: typeof HTMLElement =
  typeof HTMLElement === "undefined" ? (class {} as unknown as typeof HTMLElement) : HTMLElement;

const TEMPLATE = `
<style>
  :host {
    --va-accent: #2f6df6;
    --va-bg: #ffffff;
    --va-fg: #14161a;
    --va-muted: #5b6270;
    --va-line: #e3e6ec;
    --va-user: #eef1f7;
    --va-error: #b3261e; /* 6.5:1 on --va-bg */
    --va-on-accent: #ffffff;
    all: initial;
    display: block;
    font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif;
    color: var(--va-fg);
  }
  @media (prefers-color-scheme: dark) {
    :host {
      --va-bg: #1b1e24;
      --va-fg: #f1f3f7;
      --va-muted: #9aa3b2;
      --va-line: #2f343d;
      --va-user: #2a2f38;
      --va-error: #ff8a80; /* 7.3:1 on --va-bg */
    }
  }
  :host([position="inline"]) { display: inline-block; position: relative; }
  :host(:not([position="inline"])) { position: fixed; right: 20px; bottom: 20px; z-index: 2147483000; }
  :host([position="bottom-left"]) { right: auto; left: 20px; }
  .root { display: flex; flex-direction: column; align-items: flex-end; gap: 12px; }
  :host([position="bottom-left"]) .root { align-items: flex-start; }
  .panel {
    width: min(340px, calc(100vw - 40px));
    max-height: min(420px, 60vh);
    display: flex; flex-direction: column;
    background: var(--va-bg); border: 1px solid var(--va-line); border-radius: 16px;
    box-shadow: 0 8px 32px rgb(0 0 0 / 0.18); overflow: hidden;
  }
  .panel[hidden] { display: none; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--va-line); }
  .status { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .state { color: var(--va-muted); font-size: 12px; }
  .state:empty { display: none; }
  /* The Visor: what the assistant is doing, drawn instead of written. */
  .visor {
    position: relative; flex: none; width: 64px; height: 24px; border-radius: 12px;
    border: 1px solid var(--va-line); overflow: hidden;
  }
  .visor > * { position: absolute; left: 10px; right: 10px; top: 0; bottom: 0; }
  .visor .base { top: 50%; bottom: auto; height: 2px; margin-top: -1px; border-radius: 1px; background: var(--va-muted); opacity: 0.35; }
  .visor .track { overflow: hidden; }
  .visor .sweep {
    position: absolute; left: 0; top: 50%; width: 40%; height: 2px; margin-top: -1px; border-radius: 1px;
    background: linear-gradient(90deg, transparent, var(--va-accent) 35%, var(--va-accent) 65%, transparent);
    transform: translateX(75%); opacity: 0;
  }
  .visor .dots, .visor .bars { display: flex; align-items: center; justify-content: center; opacity: 0; }
  .visor .dots { gap: 4px; }
  .visor .dots i { width: 4px; height: 4px; border-radius: 50%; background: var(--va-accent); transform: translateY(-3px); }
  .visor .bars { gap: 3px; }
  .visor .bars i {
    width: 2px; height: 16px; border-radius: 1px; background: var(--va-accent);
    transform: scaleY(calc(0.1 + var(--level, 0) * var(--k)));
    transition: transform 0.08s linear;
  }
  .visor .bars i:nth-child(1), .visor .bars i:nth-child(9) { --k: 0.3; }
  .visor .bars i:nth-child(2), .visor .bars i:nth-child(8) { --k: 0.55; }
  .visor .bars i:nth-child(3), .visor .bars i:nth-child(7) { --k: 0.75; }
  .visor .bars i:nth-child(4), .visor .bars i:nth-child(6) { --k: 0.9; }
  .visor .bars i:nth-child(5) { --k: 1; }
  /* Connecting: a bright stretch runs along the line. */
  .root[data-visor="connecting"] .sweep { opacity: 1; animation: sweep 1.4s linear infinite; }
  /* Listening: the line is lit and rises with the voice. */
  .root[data-visor="listening"] .base { background: var(--va-accent); opacity: 1; }
  .root[data-visor="listening"] .bars { opacity: 1; }
  /* Thinking: three dots lift in turn. */
  .root[data-visor="thinking"] .dots { opacity: 1; }
  .root[data-visor="thinking"] .dots i { animation: lift 1.1s ease-in-out infinite; }
  .root[data-visor="thinking"] .dots i:nth-child(2) { animation-delay: 0.15s; }
  .root[data-visor="thinking"] .dots i:nth-child(3) { animation-delay: 0.3s; }
  /* Speaking: the bars keep moving, whatever the level. */
  .root[data-visor="speaking"] .bars { opacity: 1; }
  .root[data-visor="speaking"] .bars i { transition: none; animation: talk 0.9s ease-in-out infinite; }
  .root[data-visor="speaking"] .bars i:nth-child(odd) { animation-duration: 0.7s; }
  .root[data-visor="speaking"] .bars i:nth-child(3n) { animation-delay: -0.3s; }
  .root[data-visor="speaking"] .bars i:nth-child(3n + 1) { animation-delay: -0.55s; }
  @keyframes sweep { from { transform: translateX(-100%); } to { transform: translateX(250%); } }
  @keyframes lift {
    0%, 80%, 100% { transform: translateY(0); opacity: 0.3; }
    40% { transform: translateY(-3px); opacity: 1; }
  }
  @keyframes talk {
    0%, 100% { transform: scaleY(calc(var(--k) * 0.3)); }
    50% { transform: scaleY(calc(var(--k) * (0.75 + var(--level, 0) * 0.25))); }
  }
  .lines { list-style: none; margin: 0; padding: 12px; overflow-y: auto; flex: 1; display: flex; flex-direction: column; gap: 8px; min-height: 64px; }
  .lines li { max-width: 88%; padding: 8px 10px; border-radius: 12px; background: var(--va-user); overflow-wrap: anywhere; }
  .lines li[data-role="agent"] { align-self: flex-start; border: 1px solid var(--va-line); background: transparent; }
  .lines li[data-role="user"] { align-self: flex-end; }
  .lines li[data-final="false"] { opacity: 0.65; }
  .note { margin: 0; padding: 8px 12px; color: var(--va-error); font-size: 13px; }
  .note:empty { display: none; }
  form { display: flex; gap: 8px; padding: 10px 12px; border-top: 1px solid var(--va-line); }
  form[hidden] { display: none; }
  input {
    flex: 1; min-width: 0; font: inherit; color: inherit; background: transparent;
    border: 1px solid var(--va-line); border-radius: 10px; padding: 8px 10px;
  }
  button { font: inherit; color: inherit; cursor: pointer; }
  .small { background: transparent; border: 1px solid var(--va-line); border-radius: 10px; padding: 6px 10px; }
  .small[aria-pressed="true"] { background: var(--va-user); }
  .small[hidden] { display: none; }
  .actions { display: flex; gap: 8px; }
  .sound { margin: 0 12px 8px; align-self: flex-start; }
  .picture { margin: 0 12px 8px; align-self: flex-start; }
  .picture[aria-disabled="true"] { opacity: 0.55; cursor: default; }
  .watch { display: flex; flex-wrap: wrap; gap: 8px; margin: 0 12px 8px; }
  .watch[hidden], .preview[hidden] { display: none; }
  .preview {
    display: block; margin: 0 12px 8px; width: 160px; max-height: 120px; object-fit: contain;
    border: 1px solid var(--va-line); border-radius: 8px; background: #000;
  }
  input[type="file"] { display: none; }
  .lines li[data-picture] { padding: 4px; }
  .lines li img { display: block; max-width: 160px; max-height: 120px; border-radius: 8px; }
  .panel:focus-visible { outline: 3px solid var(--va-accent); outline-offset: -3px; }
  .fab {
    position: relative; width: 56px; height: 56px; border-radius: 50%; border: 0; padding: 0;
    background: var(--va-accent); color: var(--va-on-accent);
    display: grid; place-items: center; box-shadow: 0 4px 16px rgb(0 0 0 / 0.25);
    transition: transform 0.15s ease;
  }
  .fab:hover { transform: scale(1.05); }
  .fab svg { width: 26px; height: 26px; position: relative; }
  .ring {
    position: absolute; inset: 0; border-radius: 50%; background: var(--va-accent); opacity: 0; pointer-events: none;
    transform: scale(calc(1 + var(--level, 0) * 0.6)); opacity: calc(var(--level, 0) * 0.55);
    transition: transform 0.08s linear, opacity 0.08s linear;
  }
  .root[data-visor="connecting"] .ring, .root[data-visor="thinking"] .ring {
    animation: pulse 1.2s ease-in-out infinite;
  }
  @keyframes pulse { 50% { opacity: 0.35; transform: scale(1.25); } }
  button:focus-visible, input:focus-visible { outline: 3px solid var(--va-accent); outline-offset: 2px; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  @media (prefers-reduced-motion: reduce) {
    .fab, .ring { transition: none; animation: none !important; }
    .ring { transform: none; }
    .fab:hover { transform: none; }
    /* Each state keeps a still frame of its own: a lit stretch, a lit line, three dots, a row of bars. */
    .visor .sweep, .visor .dots i, .visor .bars i { transition: none; animation: none !important; }
    .root[data-visor="listening"] .bars { opacity: 0; }
    .root[data-visor="speaking"] .bars i { transform: scaleY(calc(var(--k) * 0.8)); }
  }
</style>
<div class="root" part="root">
  <section class="panel" part="panel" role="dialog" aria-modal="false" tabindex="-1" hidden>
    <header part="header">
      <span class="status">
        <span class="visor" part="visor" aria-hidden="true">
          <span class="base"></span>
          <span class="track"><span class="sweep"></span></span>
          <span class="dots"><i></i><i></i><i></i></span>
          <span class="bars"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></span>
        </span>
        <span class="state" part="status"></span>
      </span>
      <span class="actions">
        <button class="small mute" part="mute" type="button" aria-pressed="false"></button>
        <button class="small close" part="close" type="button"></button>
      </span>
    </header>
    <ul class="lines" part="lines" role="log" aria-live="polite" aria-relevant="additions text"></ul>
    <button class="small sound" part="sound" type="button" hidden></button>
    <button class="small picture" part="picture" type="button" hidden></button>
    <div class="watch" part="watch" hidden>
      <button class="small camera" part="camera" type="button" aria-pressed="false"></button>
      <button class="small screen" part="screen" type="button" aria-pressed="false"></button>
    </div>
    <video class="preview" part="preview" muted playsinline hidden></video>
    <p class="note" part="note" role="alert"></p>
    <form hidden>
      <input type="text" part="input" maxlength="2000" autocomplete="off" />
      <button class="small" part="send" type="submit"></button>
    </form>
    <input class="file" type="file" accept="image/jpeg,image/png" tabindex="-1" />
  </section>
  <button class="fab" part="button" type="button" aria-pressed="false">
    <span class="ring" aria-hidden="true"></span>
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4"/>
    </svg>
  </button>
  <span class="sr" role="status"></span>
</div>`;

/** What the Visor draws. `rest` is the plain line: nothing going on, or nothing a drawing should claim. */
type VisorLook = "rest" | "connecting" | "listening" | "thinking" | "speaking";

/**
 * A status as the Visor shows it. Hearing is listening with a voice in it; a lookup in flight is thinking, unless
 * the user or the assistant is speaking; a session with the microphone off rests.
 */
function visorLook(status: VoiceAgentStatus, lookingUp: boolean): VisorLook {
  switch (status) {
    case "connecting":
    case "thinking":
    case "speaking":
      return status;
    case "hearing":
      return "listening";
    case "listening":
      return lookingUp ? "thinking" : "listening";
    case "ready":
      return lookingUp ? "thinking" : "rest";
    default:
      return "rest";
  }
}

/** The statuses a person has to read: the rest is the Visor's to show. */
const WRITTEN: ReadonlySet<VoiceAgentStatus> = new Set<VoiceAgentStatus>(["error", "closed"]);

function select<T extends Element>(root: ParentNode, selector: string): T {
  const found = root.querySelector<T>(selector);
  if (!found) throw new Error(`voice-agent: missing ${selector}`);
  return found;
}

async function fetchToken(url: string): Promise<string> {
  const request = async (method: "POST" | "GET") =>
    fetch(url, { method, credentials: "same-origin", headers: { Accept: "application/json" } });
  let response = await request("POST");
  if (response.status === 404 || response.status === 405) response = await request("GET");
  if (!response.ok) throw new Error(`Token endpoint returned ${response.status}`);
  const body = (await response.json()) as { token?: unknown };
  if (typeof body.token !== "string" || !body.token) throw new Error("Token endpoint did not return a token");
  return body.token;
}

/**
 * `<voice-agent>`: a voice assistant button for any page.
 *
 * Attributes: `relay`, `project` (a Max Cloud public agent id: no backend needed), `token`, `token-url`, `language`, `voice`, `backend`,
 * `transport` (`webrtc` to send audio over WebRTC where the relay offers it),
 * `context` (facts about the page, for the assistant), `label`, `accent`, `position` (`bottom-right` by default,
 * `bottom-left`, or `inline` to place it in the flow), `text-input`, `image-input` (a button for showing the
 * assistant a picture, on relays whose model can see one), `video-input` (buttons that show the assistant the
 * camera or the screen while the conversation goes on, with a small preview of what it sees).
 * Set the `tools` property to give the agent client tools, and `strings` to override any of its text (built-in English and
 * Simplified Chinese, chosen from `language`, then `lang`). Dispatches `voice-agent:status`, `:transcript`, `:toolcall`,
 * `:error`, `:warning`, `:image` and `:video` events.
 */
export class VoiceAgentElement extends ElementBase {
  static readonly observedAttributes = WATCHED;

  #agent: VoiceAgent | undefined;
  #dirty = false;
  #tools: ClientTool[] = [];
  #off: Array<() => void> = [];
  #lines = new Map<string, HTMLLIElement>();
  /** Tool calls that have started and not finished: the Visor thinks while there is one. */
  #lookups = new Set<string>();
  #strings: WidgetStringOverrides = {};
  #error: VoiceAgentError | undefined;
  /** The last try to start had nothing to start with; the panel stays up to say so. */
  #setupFailed = false;
  /** Why the last picture did not go out, until the next one does or a session starts. */
  #notice: "pictureNotSent" | "pictureUnusable" | "videoUnavailable" | undefined;
  /** The session the browser is being asked for a camera or a screen for. */
  #openingVideoFor: VoiceAgent | undefined;
  /** The session a picture is being prepared and sent for. */
  #sendingFor: VoiceAgent | undefined;
  /** Object URLs of the thumbnails shown, to release with the list. */
  #thumbnails: string[] = [];
  /** The user closed the panel; it stays closed until the next session starts. */
  #dismissed = false;
  readonly #root: ShadowRoot;
  #ui!: {
    wrap: HTMLElement;
    panel: HTMLElement;
    state: HTMLElement;
    list: HTMLUListElement;
    note: HTMLElement;
    form: HTMLFormElement;
    input: HTMLInputElement;
    fab: HTMLButtonElement;
    mute: HTMLButtonElement;
    close: HTMLButtonElement;
    sound: HTMLButtonElement;
    picture: HTMLButtonElement;
    watch: HTMLElement;
    camera: HTMLButtonElement;
    screen: HTMLButtonElement;
    preview: HTMLVideoElement;
    file: HTMLInputElement;
    send: HTMLButtonElement;
    live: HTMLElement;
  };

  constructor() {
    super();
    this.#root = this.attachShadow({ mode: "open" });
  }

  /** Client tools the agent may call. Takes effect the next time a session starts. */
  get tools(): ClientTool[] {
    return this.#tools;
  }
  set tools(value: ClientTool[]) {
    this.#tools = value;
    this.#dirty = true;
  }

  /**
   * Overrides for any of the widget's text, laid over the built-in English or
   * Chinese. Takes effect immediately. See {@link WidgetStrings} for the keys.
   */
  get strings(): WidgetStringOverrides {
    return this.#strings;
  }
  set strings(value: WidgetStringOverrides) {
    this.#strings = value ?? {};
    if (this.#ui) this.#renderAll();
  }

  /** The underlying client, once a session has been started. */
  get agent(): VoiceAgent | undefined {
    return this.#agent;
  }

  connectedCallback(): void {
    if (this.#ui) return;
    this.#root.innerHTML = TEMPLATE;
    const root = this.#root;
    this.#ui = {
      wrap: select(root, ".root"),
      panel: select(root, ".panel"),
      state: select(root, ".state"),
      list: select(root, ".lines"),
      note: select(root, ".note"),
      form: select(root, "form"),
      input: select(root, 'input[type="text"]'),
      fab: select(root, ".fab"),
      mute: select(root, ".mute"),
      close: select(root, ".close"),
      sound: select(root, ".sound"),
      picture: select(root, ".picture"),
      watch: select(root, ".watch"),
      camera: select(root, ".camera"),
      screen: select(root, ".screen"),
      preview: select(root, ".preview"),
      file: select(root, ".file"),
      send: select(root, 'button[type="submit"]'),
      live: select(root, ".sr")
    };
    const ui = this.#ui;
    ui.fab.addEventListener("click", () => void this.#toggle());
    ui.mute.addEventListener("click", () => {
      const agent = this.#agent;
      if (!agent) return;
      if (agent.muted) agent.unmute();
      else agent.mute();
      this.#renderStatus();
    });
    ui.close.addEventListener("click", () => this.#dismiss());
    ui.sound.addEventListener("click", () => {
      void this.#agent?.resumeAudio().then(() => this.#renderStatus());
    });
    ui.picture.addEventListener("click", () => {
      // Not `disabled` while a picture is on its way: that would throw the keyboard's focus away.
      if (ui.picture.getAttribute("aria-disabled") !== "true") ui.file.click();
    });
    ui.camera.addEventListener("click", () => void this.#toggleVideo("camera"));
    ui.screen.addEventListener("click", () => void this.#toggleVideo("screen"));
    ui.file.addEventListener("change", () => {
      const file = ui.file.files?.[0];
      // The same file can be chosen again next time.
      ui.file.value = "";
      if (file) void this.sendImage(file);
    });
    ui.form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (this.#agent?.sendText(ui.input.value)) ui.input.value = "";
    });
    this.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !ui.panel.hidden) {
        this.#dismiss();
      }
    });
    this.#renderAll();
  }

  disconnectedCallback(): void {
    this.#off.forEach((unsubscribe) => unsubscribe());
    this.#off = [];
    // The transcript goes with the session: pictures in it could not be shown again once released.
    this.#lines.clear();
    this.#ui?.list.replaceChildren();
    this.#releaseThumbnails();
    this.#notice = undefined;
    this.#sendingFor = undefined;
    this.#openingVideoFor = undefined;
    // Nobody is listening any more when the client lets the camera go.
    if (this.#ui) this.#renderPreview(undefined);
    this.#agent?.destroy();
    this.#agent = undefined;
  }

  attributeChangedCallback(name: string): void {
    if (!this.#ui) return;
    if (CONNECTION_ATTRS.has(name)) this.#dirty = true;
    this.#renderAll();
  }

  /** Starts a conversation. Call from a user gesture. */
  async start(): Promise<void> {
    this.#dismissed = false;
    let agent: VoiceAgent;
    try {
      agent = this.#ensureAgent();
      this.#setupFailed = false;
    } catch (cause) {
      // The page gave the widget something no conversation can start with (a tool the relay would
      // refuse). The page hears what, and the visitor is told that something is wrong.
      const error = new VoiceAgentError("relay", cause instanceof Error ? cause.message : String(cause), { cause });
      this.#error = error;
      this.#notice = undefined;
      this.#setupFailed = true;
      this.#renderNote();
      this.#renderStatus();
      this.dispatchEvent(new CustomEvent("voice-agent:error", { detail: { error }, bubbles: true, composed: true }));
      return;
    }
    // What went wrong last time is not this conversation's news.
    this.#error = undefined;
    this.#notice = undefined;
    this.#renderNote();
    try {
      await agent.start();
    } catch {
      /* surfaced through the error event */
    }
  }

  /** Ends the conversation. */
  stop(): void {
    this.#agent?.stop();
  }

  /**
   * Shows the assistant a picture, as the picture button does: with what is
   * typed in the text box as the words that go with it, when there is a text
   * box and something in it. The picture appears in the transcript. Resolves
   * to whether it was sent, and `voice-agent:image` says the same; when a
   * picture was not sent in a conversation, the panel says so.
   */
  async sendImage(source: ImageSource, options: { text?: string; maxSide?: number } = {}): Promise<boolean> {
    const agent = this.#agent;
    // No conversation to send it in, or this one is still preparing a picture.
    if (!agent || this.#sendingFor === agent) return this.#pictureDone(false);
    const ui = this.#ui;
    const typed = options.text === undefined && !ui.form.hidden ? ui.input.value.trim() : "";
    const text = options.text ?? typed;
    // The words go with the picture from here on: out of the box, so that Send cannot send them a second time.
    if (typed) ui.input.value = "";
    this.#sendingFor = agent;
    this.#renderStatus();
    let sent = false;
    let unusable = false;
    try {
      sent = await agent.sendImage(source, {
        ...(text ? { text } : {}),
        ...(options.maxSide ? { maxSide: options.maxSide } : {})
      });
    } catch {
      unusable = true;
    }
    if (this.#sendingFor === agent) this.#sendingFor = undefined;
    // The session was replaced, or the element removed, while the picture was prepared: nothing of it belongs in this panel.
    if (this.#agent !== agent) {
      if (this.#ui) this.#renderStatus();
      return this.#pictureDone(false);
    }
    // Words that did not go out come back, unless the user has typed something else meanwhile.
    if (!sent && typed && !ui.input.value) ui.input.value = typed;
    // Outside a conversation the panel is closed, and there is nobody to tell.
    this.#notice = sent || !this.#active() ? undefined : unusable ? "pictureUnusable" : "pictureNotSent";
    if (sent) {
      try {
        this.#renderPicture(source);
      } catch {
        // The picture went out; a browser that cannot show it back is no reason to say it did not.
      }
    }
    this.#renderNote();
    this.#renderStatus();
    return this.#pictureDone(sent);
  }

  /** The camera or the screen button: on, off, or from one to the other. */
  async #toggleVideo(source: "camera" | "screen"): Promise<void> {
    const agent = this.#agent;
    // One question to the user at a time.
    if (!agent || this.#openingVideoFor === agent) return;
    if (agent.videoSource === source) {
      agent.stopVideo();
      return;
    }
    this.#openingVideoFor = agent;
    this.#notice = undefined;
    this.#renderNote();
    try {
      await agent.startVideo(source);
    } catch {
      // The user's "no" looks the same as a camera that is missing: one thing to say for both.
      if (this.#agent === agent && this.#active()) this.#notice = "videoUnavailable";
    } finally {
      if (this.#openingVideoFor === agent) this.#openingVideoFor = undefined;
    }
    if (this.#agent !== agent) return;
    this.#renderNote();
    this.#renderStatus();
  }

  /** Shows what the assistant sees, or takes the preview away. */
  #renderPreview(stream: MediaStream | undefined): void {
    const preview = this.#ui.preview;
    preview.srcObject = stream ?? null;
    preview.hidden = !stream;
    if (stream) void preview.play?.()?.catch(() => undefined);
  }

  #pictureDone(sent: boolean): boolean {
    this.dispatchEvent(new CustomEvent("voice-agent:image", { detail: { sent }, bubbles: true, composed: true }));
    return sent;
  }

  #active(): boolean {
    const status = this.#agent?.status ?? "idle";
    return status !== "idle" && status !== "error" && status !== "closed";
  }

  async #toggle(): Promise<void> {
    if (this.#active()) this.stop();
    else {
      await this.start();
      // Keyboard and screen-reader users clicked the button; take them to what it opened.
      if (this.#active() && !this.#ui.panel.hidden) this.#ui.panel.focus();
    }
  }

  /** Closes the panel (and the conversation with it) and gives focus back to the button. */
  #dismiss(): void {
    const hadFocus = this.#root.activeElement !== null && this.#root.activeElement !== this.#ui.fab;
    this.#dismissed = true;
    this.#notice = undefined;
    this.stop();
    this.#renderNote();
    this.#renderStatus();
    if (hadFocus) this.#ui.fab.focus();
  }

  #t(): WidgetStrings {
    const locale = resolveLocale(
      this.getAttribute("language"),
      this.closest("[lang]")?.getAttribute("lang"),
      typeof document === "undefined" ? undefined : document.documentElement.lang
    );
    return resolveStrings(locale, this.#strings);
  }

  /** Re-applies attributes and every piece of localised text. */
  #renderAll(): void {
    this.#applyAttributes();
    this.#renderNote();
    this.#renderStatus();
  }

  #renderNote(): void {
    // The newer of the two: a picture's notice is dropped when an error comes after it.
    if (this.#notice) {
      this.#ui.note.textContent = this.#t()[this.#notice];
      return;
    }
    const error = this.#error;
    if (!error) {
      this.#ui.note.textContent = "";
      return;
    }
    const known = (this.#t().errors as Record<string, string | undefined>)[error.code];
    // An unknown code still tells the user something specific before the generic text.
    this.#ui.note.textContent = known ?? (error.message || this.#t().errors.connection);
  }

  #applyAttributes(): void {
    const ui = this.#ui;
    const t = this.#t();
    const label = this.getAttribute("label") || t.label;
    ui.fab.setAttribute("aria-label", label);
    ui.panel.setAttribute("aria-label", t.conversation);
    ui.close.textContent = t.close;
    ui.close.setAttribute("aria-label", t.close);
    ui.sound.textContent = t.enableSound;
    ui.picture.textContent = t.picture;
    ui.camera.textContent = t.camera;
    ui.screen.textContent = t.screen;
    ui.preview.setAttribute("aria-label", t.videoPreview);
    ui.send.textContent = t.send;
    ui.input.setAttribute("aria-label", t.typeMessage);
    ui.input.setAttribute("placeholder", t.typeMessage);
    const accent = this.getAttribute("accent");
    if (accent) this.style.setProperty("--va-accent", accent);
    else this.style.removeProperty("--va-accent");
    ui.form.hidden = !this.hasAttribute("text-input");
  }

  #ensureAgent(): VoiceAgent {
    if (this.#agent && !(this.#dirty && !this.#active())) return this.#agent;
    const relay = this.getAttribute("relay");
    const tokenUrl = this.getAttribute("token-url");
    const token = this.getAttribute("token");
    const voice = this.getAttribute("voice");
    const options: VoiceAgentOptions = {
      url: relay ?? "",
      ...(tokenUrl ? { token: () => fetchToken(tokenUrl) } : token ? { token } : {}),
      ...(this.getAttribute("project") ? { project: this.getAttribute("project")! } : {}),
      ...(this.getAttribute("language") ? { language: this.getAttribute("language")! } : {}),
      ...(voice === "female" || voice === "male" ? { voice: voice as VoiceGender } : {}),
      ...(this.getAttribute("backend") ? { backend: this.getAttribute("backend")! } : {}),
      ...(this.getAttribute("transport") === "webrtc" ? { transport: "webrtc" as const } : {}),
      ...(this.getAttribute("context") ? { context: this.getAttribute("context")! } : {}),
      ...(this.#tools.length ? { tools: this.#tools } : {})
    };
    // Built before the one it replaces is let go: if it cannot be built, that one is still whole.
    const agent = new VoiceAgent(options);
    this.#off.forEach((unsubscribe) => unsubscribe());
    this.#agent?.destroy();
    this.#dirty = false;
    this.#lines.clear();
    this.#lookups.clear();
    this.#ui.list.replaceChildren();
    this.#releaseThumbnails();
    this.#error = undefined;
    this.#notice = undefined;
    const emit = (type: string, detail: unknown) =>
      this.dispatchEvent(new CustomEvent(`voice-agent:${type}`, { detail, bubbles: true, composed: true }));
    this.#off = [
      agent.on("status", (status) => {
        this.#renderStatus();
        emit("status", { status });
      }),
      agent.on("transcript", ({ transcript, item }) => {
        this.#renderLine(item);
        emit("transcript", { transcript, item });
      }),
      agent.on("toolcall", (call) => emit("toolcall", call)),
      agent.on("toolactivity", ({ callId, state }) => {
        if (state === "started") this.#lookups.add(callId);
        else this.#lookups.delete(callId);
        this.#renderStatus();
      }),
      agent.on("error", (error) => {
        this.#error = error;
        this.#notice = undefined;
        this.#renderNote();
        emit("error", { error });
      }),
      agent.on("warning", (warning) => {
        this.#renderStatus();
        emit("warning", { warning });
      }),
      agent.on("audioresume", () => this.#renderStatus()),
      agent.on("video", ({ active, source }) => {
        this.#renderPreview(active ? agent.videoStream : undefined);
        this.#renderStatus();
        emit("video", { active, ...(source ? { source } : {}) });
      }),
      agent.on("level", ({ mic, output }) => this.#ui.wrap.style.setProperty("--level", String(Math.max(mic, output))))
    ];
    this.#agent = agent;
    this.#renderNote();
    return agent;
  }

  #renderStatus(): void {
    const ui = this.#ui;
    const status = this.#agent?.status ?? "idle";
    const active = this.#active();
    // A lookup belongs to the turn it started in: it is over once the session is, or the user speaks again.
    if (!active || status === "hearing") this.#lookups.clear();
    const look = visorLook(status, this.#lookups.size > 0);
    ui.wrap.dataset.status = status;
    ui.wrap.dataset.visor = look;
    ui.fab.setAttribute("aria-pressed", String(active));
    const t = this.#t();
    ui.panel.hidden =
      this.#dismissed || (!active && status !== "error" && this.#lines.size === 0 && !this.#setupFailed);
    // The Visor shows the routine states; words are kept for the two a person has to read. Screen readers hear all.
    const spoken = look === "thinking" ? t.status.thinking : t.status[status];
    ui.state.textContent = WRITTEN.has(status) ? t.status[status] : "";
    if (ui.live.textContent !== spoken) ui.live.textContent = spoken;
    const muted = this.#agent?.muted ?? false;
    ui.mute.setAttribute("aria-pressed", String(muted));
    ui.mute.textContent = muted ? t.unmute : t.mute;
    ui.mute.hidden = !active;
    ui.sound.hidden = !(this.#agent?.audioBlocked ?? false);
    // Only where it can work: asked for on the page, in a conversation, with a model that sees pictures.
    // A session that is still connecting has not said yet what its model takes: what the last one said does not count.
    ui.picture.hidden = !(
      this.hasAttribute("image-input") &&
      active &&
      status !== "connecting" &&
      this.#agent?.capabilities?.imageInput === true
    );
    ui.picture.setAttribute(
      "aria-disabled",
      String(this.#sendingFor !== undefined && this.#sendingFor === this.#agent)
    );
    // The same for live video, with a model that takes it. No screen button where the browser cannot share one.
    ui.watch.hidden = !(
      this.hasAttribute("video-input") &&
      active &&
      status !== "connecting" &&
      this.#agent?.capabilities?.videoInput === true
    );
    const showing = this.#agent?.videoSource;
    ui.camera.setAttribute("aria-pressed", String(showing === "camera"));
    ui.screen.setAttribute("aria-pressed", String(showing === "screen"));
    ui.screen.hidden = typeof navigator === "undefined" || !navigator.mediaDevices?.getDisplayMedia;
    if (!active) ui.wrap.style.setProperty("--level", "0");
  }

  #renderLine(item: TranscriptItem): void {
    let line = this.#lines.get(item.id);
    if (!line) {
      line = document.createElement("li");
      this.#lines.set(item.id, line);
      this.#ui.list.append(line);
    }
    line.dataset.role = item.role;
    line.dataset.final = String(item.final);
    line.textContent = item.text;
    this.#ui.list.scrollTop = this.#ui.list.scrollHeight;
    this.#renderStatus();
  }

  #releaseThumbnails(): void {
    for (const url of this.#thumbnails) URL.revokeObjectURL(url);
    this.#thumbnails = [];
  }

  /** Puts a picture the user sent into the transcript: the picture itself where the browser can show it. */
  #renderPicture(source: ImageSource): void {
    const t = this.#t();
    const line = document.createElement("li");
    line.dataset.role = "user";
    line.dataset.final = "true";
    line.dataset.picture = "";
    const shown =
      typeof source === "string"
        ? pictureUrl(source)
        : source instanceof Blob && typeof URL.createObjectURL === "function"
          ? URL.createObjectURL(source)
          : undefined;
    if (shown) {
      if (typeof source !== "string") this.#thumbnails.push(shown);
      const image = document.createElement("img");
      image.src = shown;
      image.alt = t.pictureSent;
      line.append(image);
    } else line.textContent = t.pictureSent;
    this.#lines.set(`picture-${this.#lines.size}-${Date.now()}`, line);
    this.#ui.list.append(line);
    this.#ui.list.scrollTop = this.#ui.list.scrollHeight;
  }
}

/** Registers `<voice-agent>` if it is not defined yet. */
/**
 * A picture's address as the page may show it: http(s), a blob, or an image as data. Anything else (a
 * `javascript:` address, a data URL that is not an image) is not shown.
 */
function pictureUrl(value: string): string | undefined {
  let href: string;
  try {
    href = new URL(value, document.baseURI).href;
  } catch {
    return undefined;
  }
  // Only an address a picture can come from: never javascript: or another scheme that runs or embeds something.
  return /^(?:https?:\/\/|blob:|data:image\/[a-z0-9.+-]+[;,])/i.test(href) ? href : undefined;
}

export function defineVoiceAgentElement(): void {
  if (typeof customElements !== "undefined" && !customElements.get("voice-agent")) {
    customElements.define("voice-agent", VoiceAgentElement);
  }
}

/**
 * Appends a `<voice-agent>` configured from a script tag's `data-*` attributes
 * (`data-relay`, `data-project`, `data-token`, `data-token-url`, `data-language`, `data-voice`,
 * `data-backend`, `data-transport`, `data-context`, `data-label`, `data-accent`, `data-position`,
 * `data-text-input`, `data-image-input`, `data-video-input`). Does nothing without `data-relay`.
 *
 * @returns the created element, if any.
 */
export function mountFromScript(script: HTMLScriptElement | null): VoiceAgentElement | undefined {
  if (!script?.dataset.relay) return undefined;
  const element = document.createElement("voice-agent") as VoiceAgentElement;
  for (const name of OBSERVED) {
    const key = name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
    const value = script.dataset[key];
    if (value === undefined) continue;
    element.setAttribute(name === "relay" ? "relay" : name, value);
  }
  const attach = () => document.body.append(element);
  if (document.body) attach();
  else document.addEventListener("DOMContentLoaded", attach, { once: true });
  return element;
}
