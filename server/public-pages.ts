// What the relay says about each page of the web client in the HTML itself.
// Link previews and search crawlers do not run the client, so the title,
// description and canonical address of each public page are written here.
// This file must not import from src/: the production image has no src/.
// tests/public-pages.test.ts keeps PUBLIC_PAGES and the known paths in step
// with src/lib/routes.ts.

import express from "express";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { staticCacheControl } from "./static-cache";

type PublicPage = { path: string; title: string; description: string };

const SOCIAL_IMAGE = "/social-preview.png";

export const PUBLIC_PAGES: readonly PublicPage[] = [
  {
    path: "/",
    title: "Max: realtime voice agents for any product",
    description:
      "Max: open-source realtime voice agents for any product. One script tag or a typed SDK, any voice model (OpenAI Realtime, Gemini Live, xAI Grok, local), tools that call your code. Self-host free or use Max Cloud."
  },
  {
    path: "/build",
    title: "Build your assistant · Max",
    description:
      "Configure a Max voice assistant in your browser: pick the device, voice backend and personality, then take away the assistant.config.json and .env lines it needs. Nothing is sent to a server."
  },
  {
    path: "/pricing",
    title: "Pricing · Max",
    description:
      "Max is free and open source. You pay only if you want Max Cloud to run it for you, or to have the team on call."
  },
  {
    path: "/architecture",
    title: "Architecture · Max",
    description:
      "How Max is built: one relay you run, the voice model you choose and the clients that connect to it, with the path of audio, events and tools shown step by step."
  }
];

/** Pages that exist but are not for search: the signed-in app and the Cloud console. */
const PRIVATE_PREFIXES = ["/app", "/console"] as const;

function normalizePath(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

function privatePrefix(path: string): boolean {
  return PRIVATE_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/** True for the addresses the web client shows a page for (src/lib/routes.ts). */
export function isClientPath(pathname: string): boolean {
  const path = normalizePath(pathname);
  return privatePrefix(path) || PUBLIC_PAGES.some((page) => page.path === path);
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function meta(attribute: "name" | "property", key: string, content: string): string {
  return `    <meta ${attribute}="${key}" content="${escapeAttribute(content)}" />`;
}

/** index.html carries its default head between these two comments. */
const HEAD_BLOCK = /[ \t]*<!-- head:start -->[\s\S]*?<!-- head:end -->/;

function headFor(pathname: string, origin: string | undefined): { block: string; status: number } {
  const path = normalizePath(pathname);
  const page = PUBLIC_PAGES.find((entry) => entry.path === path);
  if (page) {
    const url = origin ? `${origin}${page.path === "/" ? "/" : page.path}` : undefined;
    const lines = [
      `    <title>${escapeAttribute(page.title)}</title>`,
      meta("name", "description", page.description),
      ...(url ? [`    <link rel="canonical" href="${escapeAttribute(url)}" />`] : []),
      meta("property", "og:type", "website"),
      meta("property", "og:site_name", "Max"),
      meta("property", "og:title", page.title),
      meta("property", "og:description", page.description),
      ...(url ? [meta("property", "og:url", url)] : []),
      ...(origin
        ? [
            meta("property", "og:image", `${origin}${SOCIAL_IMAGE}`),
            meta("property", "og:image:width", "1280"),
            meta("property", "og:image:height", "640"),
            meta("property", "og:image:alt", "Max: realtime voice agents for any product")
          ]
        : []),
      meta("name", "twitter:card", origin ? "summary_large_image" : "summary"),
      meta("name", "twitter:title", page.title),
      meta("name", "twitter:description", page.description),
      ...(origin ? [meta("name", "twitter:image", `${origin}${SOCIAL_IMAGE}`)] : [])
    ];
    return { block: lines.join("\n"), status: 200 };
  }
  if (privatePrefix(path)) {
    return {
      block: [`    <title>Max</title>`, meta("name", "robots", "noindex")].join("\n"),
      status: 200
    };
  }
  return {
    block: [`    <title>Page not found · Max</title>`, meta("name", "robots", "noindex")].join("\n"),
    status: 404
  };
}

/**
 * The HTML shell for one address: the head of that page, and the status to
 * send it with (404 for an address the client has no page for; the client
 * shows its own not-found page).
 * `origin` is the operator's configured public address, never a request header.
 */
function renderClientHtml(
  template: string,
  pathname: string,
  origin: string | undefined
): { html: string; status: number; noindex: boolean } {
  const { block, status } = headFor(pathname, origin);
  const html = HEAD_BLOCK.test(template) ? template.replace(HEAD_BLOCK, () => block) : template;
  return { html, status, noindex: status !== 200 || privatePrefix(normalizePath(pathname)) };
}

/** Paths the relay answers itself; keeping crawlers off them saves load and noise. */
const API_PREFIXES = ["/auth/", "/testing/", "/v1/", "/cloud/", "/telephony/", "/health", "/ready", "/metrics"];

/**
 * /app and /console are not disallowed on purpose: a crawler that may not
 * fetch a page never sees its noindex, and the pages are linked from the site.
 */
export function robotsTxt(origin: string | undefined): string {
  const lines = ["User-agent: *", "Allow: /", ...API_PREFIXES.map((prefix) => `Disallow: ${prefix}`)];
  if (origin) lines.push("", `Sitemap: ${origin}/sitemap.xml`);
  return `${lines.join("\n")}\n`;
}

/** The four public pages, or undefined while no public address is configured (a sitemap needs absolute URLs). */
export function sitemapXml(origin: string | undefined): string | undefined {
  if (!origin) return undefined;
  const entries = PUBLIC_PAGES.map(
    (page) => `  <url><loc>${escapeAttribute(`${origin}${page.path === "/" ? "/" : page.path}`)}</loc></url>`
  );
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join("\n")}\n</urlset>\n`;
}

/**
 * Serves the built client from `clientDir`: its files, robots.txt, sitemap.xml,
 * and the HTML shell (with the head of the page asked for) for the client's
 * own addresses. Anything else that reaches here is a 404, shown by the client's not-found page.
 * `publicOrigin` is read per request so the setting is the operator's, never a request header.
 */
export function registerClientRoutes(
  app: express.Express,
  clientDir: string,
  publicOrigin: () => string | undefined
): void {
  const indexPath = path.join(clientDir, "index.html");
  let indexCache: { mtimeMs: number; html: string } | undefined;
  // Read again when a deploy replaces the file.
  const indexTemplate = () => {
    const { mtimeMs } = statSync(indexPath);
    if (indexCache?.mtimeMs !== mtimeMs) indexCache = { mtimeMs, html: readFileSync(indexPath, "utf8") };
    return indexCache.html;
  };

  app.get("/robots.txt", (_req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.type("text/plain").send(robotsTxt(publicOrigin()));
  });
  app.get("/sitemap.xml", (_req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    const xml = sitemapXml(publicOrigin());
    if (xml) res.type("application/xml").send(xml);
    else
      res
        .status(404)
        .type("text/plain")
        .send("No public address is configured (TELEPHONY_PUBLIC_URL or CLOUD_PUBLIC_URL).");
  });
  app.use(
    express.static(clientDir, {
      // The shell is answered below, with the head of the page asked for.
      index: false,
      setHeaders: (res, filePath) => {
        // Vite's content-hashed bundles (…/assets/) are safe to cache forever.
        // Fixed-name fonts revalidate so a deploy can safely replace them;
        // content-hashed bundles remain immutable for one year.
        res.setHeader("Cache-Control", staticCacheControl(filePath));
      }
    })
  );
  app.use((req, res) => {
    // The HTML shell points at hashed bundles and must revalidate so a deploy
    // never leaves a returning rider pinned to yesterday's asset names.
    res.setHeader("Cache-Control", "no-cache, max-age=0, must-revalidate");
    const page = renderClientHtml(indexTemplate(), req.path, publicOrigin());
    if (page.noindex) res.setHeader("X-Robots-Tag", "noindex");
    res.status(page.status).type("html").send(page.html);
  });
}
