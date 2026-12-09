// The page to talk to your agent on, with no dependencies: `npm run try` starts it beside the relay.
//   GET  /                 a page with the voice widget and things to say to it
//   POST /api/voice-token  mints a short-lived session token from the relay
//
// It reads the same .env as the relay. MAX_TEMPLATE names the template the project was made from, for the page's
// title and suggestions; the assistant's name comes from assistant.config.json.
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

const PORT = Number(process.env.TRY_PORT ?? 3000);
const RELAY_URL = (process.env.RELAY_URL ?? `http://localhost:${process.env.PORT ?? 8787}`).replace(/\/+$/, "");
const RELAY_AUTH_TOKEN = process.env.RELAY_AUTH_TOKEN ?? "";
const TEMPLATE = (process.env.MAX_TEMPLATE ?? "").trim();
const DEMO = !process.env.VOICE_PROVIDER || ["mock", "demo"].includes(process.env.VOICE_PROVIDER.trim().toLowerCase());

const escape = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** What the page says: the template's description and suggestions, and on the demo backend the lines that run a tool. */
export async function pageModel(options = {}) {
  const base = options.root ?? root;
  const templateId = options.template ?? TEMPLATE;
  const assistant = (await readJson(path.join(base, "assistant.config.json"))) ?? {};
  const valid = /^[a-z0-9-]+$/.test(templateId);
  const template = valid ? ((await readJson(path.join(base, "templates", templateId, "template.json"))) ?? {}) : {};
  const demoTests = valid
    ? ((await readJson(path.join(base, "templates", templateId, "agent-tests", "demo.json"))) ?? [])
    : [];
  const typed = Array.isArray(demoTests)
    ? demoTests.flatMap((test) => (test.turns ?? []).map((turn) => turn.user))
    : [];
  return {
    name: typeof assistant.name === "string" ? assistant.name : "your agent",
    title: typeof template.title === "string" ? template.title : "Your voice agent",
    description: typeof template.description === "string" ? template.description : "",
    say: Array.isArray(template.try) ? template.try.filter((line) => typeof line === "string") : [],
    typed: typed.filter((line) => typeof line === "string"),
    demo: options.demo ?? DEMO
  };
}

export function renderPage(model, relayUrl) {
  const list = (lines) => lines.map((line) => `<li>${escape(line)}</li>`).join("");
  const demoNote = model.demo
    ? `<section class="note">
        <h2>You are on the demo backend</h2>
        <p>Nothing leaves your machine and no key is needed, but the demo has no speech recognition and no model: it
        answers with a fixed sentence. To see a tool run, type one of these lines into the widget:</p>
        <ul class="code">${list(model.typed)}</ul>
        <p>For a real conversation, put a key in <code>.env</code> (for example <code>VOICE_PROVIDER=openai</code> and
        <code>OPENAI_API_KEY=…</code>) and run <code>npm run try</code> again.</p>
      </section>`
    : "";
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escape(model.title)} · ${escape(model.name)}</title>
    <style>
      body { font: 16px/1.5 system-ui, sans-serif; margin: 0; background: #f6f7f9; color: #15171a; }
      main { max-width: 680px; margin: 0 auto; padding: 48px 24px 160px; }
      /* Leave the bottom-right corner to the widget's open panel (about 360 px wide). */
      @media (min-width: 1000px) { main { margin-left: max(24px, calc(50vw - 600px)); } }
      h1 { font-size: 30px; margin: 0 0 4px; }
      h2 { font-size: 18px; margin: 28px 0 8px; }
      .lead { color: #4a4f57; margin: 0 0 8px; }
      li { margin: 4px 0; }
      .code li, code { font-family: ui-monospace, monospace; font-size: 14px; }
      .note { background: #fff7e0; border: 1px solid #f0d78a; border-radius: 10px; padding: 4px 20px 12px; margin-top: 28px; }
      .files { color: #4a4f57; font-size: 15px; }
    </style>
  </head>
  <body>
    <main>
      <h1>${escape(model.name)}</h1>
      <p class="lead">${escape(model.title)}${model.description ? ` — ${escape(model.description)}` : ""}</p>
      <h2>Press the button and try saying</h2>
      <ul>${list(model.say.length ? model.say : ["Hello, what can you do?"])}</ul>
      ${demoNote}
      <h2>Make it yours</h2>
      <ul class="files">
        <li><code>assistant.config.json</code>: the name, greeting and instructions.</li>
        <li><code>agent-tools.ts</code>: the tools, with sample data to replace with your own systems.</li>
        <li><code>agent-tests/</code>: conversations to check after a change, with <code>npm run agent:test</code>.</li>
        <li><code>.env</code>: the voice backend and its key.</li>
      </ul>
    </main>
    <script src="${escape(relayUrl)}/sdk/voice-agent.iife.js"></script>
    <voice-agent relay="${escape(relayUrl)}" token-url="/api/voice-token" language="en" label="Talk to ${escape(model.name)}" text-input></voice-agent>
  </body>
</html>
`;
}

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function start() {
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(renderPage(await pageModel(), RELAY_URL));
        return;
      }
      // Anyone who can open this page gets a voice session: fine on localhost, not on the internet. Before you put
      // a page like this online, mint tokens only for your signed-in users (see examples/web-embed/server.mjs).
      if (req.method === "POST" && req.url === "/api/voice-token") {
        const response = await fetch(`${RELAY_URL}/v1/session-tokens`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(RELAY_AUTH_TOKEN ? { authorization: `Bearer ${RELAY_AUTH_TOKEN}` } : {})
          },
          body: JSON.stringify({ ttlSeconds: 600 })
        });
        json(res, response.status, await response.json());
        return;
      }
      json(res, 404, { error: "not found" });
    } catch (error) {
      // The details stay in this terminal: they can name hosts and paths a visitor should not see.
      console.error("the try page could not answer:", error instanceof Error ? error.message : error);
      json(res, 502, { error: "Something went wrong (is the relay running?). See the terminal for why." });
    }
  });
  server.listen(PORT, "127.0.0.1", () =>
    console.log(`\n  Talk to your agent: http://localhost:${PORT}\n  (relay ${RELAY_URL})\n`)
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) start();
