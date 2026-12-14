import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isClientPath, PUBLIC_PAGES, registerClientRoutes, robotsTxt, sitemapXml } from "../server/public-pages";
import { resolveRoute } from "../src/lib/routes";

const ORIGIN = "https://max.example.test";
const template = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");

let dir: string;
let server: ReturnType<express.Express["listen"]> | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "public-pages-"));
  fs.mkdirSync(path.join(dir, "assets"));
  fs.writeFileSync(path.join(dir, "index.html"), template);
  fs.writeFileSync(path.join(dir, "assets", "app-abc123.js"), "console.log(1)");
});

afterEach(() => {
  server?.close();
  server = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

async function get(urlPath: string, origin: string | undefined, init: RequestInit = {}) {
  const app = express();
  registerClientRoutes(app, dir, () => origin);
  server = app.listen(0);
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    ...init,
    headers: { Connection: "close", ...init.headers }
  });
  return { response, body: await response.text() };
}

const tag = (html: string, pattern: RegExp) => html.match(pattern)?.[1];

describe("the head of each public page, in the HTML itself", () => {
  it.each(PUBLIC_PAGES)("$path carries its own title, description, canonical and previews", async (page) => {
    const { response, body } = await get(page.path, ORIGIN);
    const url = `${ORIGIN}${page.path}`;
    expect(response.status).toBe(200);
    expect(tag(body, /<title>(.*?)<\/title>/)).toBe(page.title);
    expect(tag(body, /<meta name="description" content="(.*?)"/)).toBe(page.description);
    expect(tag(body, /<link rel="canonical" href="(.*?)"/)).toBe(url);
    expect(tag(body, /property="og:url" content="(.*?)"/)).toBe(url);
    expect(tag(body, /property="og:title" content="(.*?)"/)).toBe(page.title);
    expect(tag(body, /property="og:description" content="(.*?)"/)).toBe(page.description);
    expect(tag(body, /property="og:image" content="(.*?)"/)).toBe(`${ORIGIN}/social-preview.png`);
    expect(tag(body, /name="twitter:title" content="(.*?)"/)).toBe(page.title);
    expect(tag(body, /name="twitter:description" content="(.*?)"/)).toBe(page.description);
    expect(tag(body, /name="twitter:image" content="(.*?)"/)).toBe(`${ORIGIN}/social-preview.png`);
    expect(body.match(/<title>/g)).toHaveLength(1);
    expect(body).toContain('src="/src/main.tsx"');
  });

  it("gives every public page its own title and description", () => {
    expect(new Set(PUBLIC_PAGES.map((page) => page.title)).size).toBe(PUBLIC_PAGES.length);
    expect(new Set(PUBLIC_PAGES.map((page) => page.description)).size).toBe(PUBLIC_PAGES.length);
  });

  it("names no address when the operator has configured none, and never takes one from the Host header", async () => {
    const { body } = await get("/pricing", undefined, { headers: { Host: "evil.example" } });
    expect(body).not.toMatch(/canonical|og:url|og:image|twitter:image|evil\.example|bionicloud/);
    expect(body).toContain("<title>Pricing · Max</title>");
    const withOrigin = await get("/pricing", ORIGIN, { headers: { Host: "evil.example" } });
    expect(withOrigin.body).not.toContain("evil.example");
  });

  it("keeps the revalidating cache policy and an ETag, and answers a matching one with 304", async () => {
    const first = await get("/build", ORIGIN);
    expect(first.response.headers.get("cache-control")).toBe("no-cache, max-age=0, must-revalidate");
    const etag = first.response.headers.get("etag");
    expect(etag).toBeTruthy();
    // fetch adds no-cache to a conditional request of its own accord, so ask with http.
    const status = await new Promise<number>((resolve, reject) => {
      const { port } = server!.address() as AddressInfo;
      http
        .get({ port, path: "/build", headers: { "If-None-Match": etag!, Connection: "close" } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        })
        .on("error", reject);
    });
    expect(status).toBe(304);
  });

  it("marks the app and the console noindex without giving them a canonical", async () => {
    for (const route of ["/app", "/app/x", "/console", "/console/reset"]) {
      const { response, body } = await get(route, ORIGIN);
      expect(response.status).toBe(200);
      expect(response.headers.get("x-robots-tag")).toBe("noindex");
      expect(body).toContain('<meta name="robots" content="noindex" />');
      expect(body).not.toContain("canonical");
    }
  });
});

describe("addresses the client has no page for", () => {
  it("answer 404 with the shell, so the client can say so", async () => {
    for (const route of ["/nope", "/pricing/extra", "/application", "/sdk-docs", "/assets/missing.js"]) {
      const { response, body } = await get(route, ORIGIN);
      expect(response.status, route).toBe(404);
      expect(response.headers.get("x-robots-tag")).toBe("noindex");
      expect(body).toContain("<title>Page not found · Max</title>");
      expect(body).toContain('src="/src/main.tsx"');
    }
  });

  it("still answer 200 for every address the client does show, as src/lib/routes.ts decides", async () => {
    for (const route of [
      "/",
      "/build",
      "/build/",
      "/pricing",
      "/architecture",
      "/app",
      "/app/",
      "/console",
      "/console/reset"
    ]) {
      const { response } = await get(`${route}?x=1`, ORIGIN);
      expect(response.status, route).toBe(200);
    }
  });

  it("agree with the client's own routing", () => {
    const paths = [
      "/",
      "",
      "/build",
      "/build/",
      "/pricing",
      "/architecture",
      "/app",
      "/app/",
      "/app/anything",
      "/console",
      "/console/reset",
      "/nope",
      "/application",
      "/robots.txt",
      "/pricing/x",
      "/Pricing"
    ];
    for (const route of paths) {
      expect(isClientPath(route), route).toBe(resolveRoute({ pathname: route, hash: "" }).surface !== "notFound");
    }
    for (const page of PUBLIC_PAGES)
      expect(resolveRoute({ pathname: page.path, hash: "" }).surface).not.toBe("notFound");
  });

  it("serve real files, such as hashed bundles, as before", async () => {
    const { response, body } = await get("/assets/app-abc123.js", ORIGIN);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("immutable");
    expect(body).toBe("console.log(1)");
  });
});

describe("robots.txt and sitemap.xml", () => {
  it("serve text and XML, not the app", async () => {
    const robots = await get("/robots.txt", ORIGIN);
    expect(robots.response.status).toBe(200);
    expect(robots.response.headers.get("content-type")).toContain("text/plain");
    expect(robots.body).toContain("User-agent: *\nAllow: /");
    expect(robots.body).toContain("Disallow: /v1/");
    expect(robots.body).toContain(`Sitemap: ${ORIGIN}/sitemap.xml`);
    expect(robots.body).not.toContain("<html");

    const map = await get("/sitemap.xml", ORIGIN);
    expect(map.response.headers.get("content-type")).toContain("xml");
    for (const page of PUBLIC_PAGES) expect(map.body).toContain(`<loc>${ORIGIN}${page.path}</loc>`);
    expect(map.body.match(/<loc>/g)).toHaveLength(4);
  });

  it("point to the sitemap only when an address is known, and have no sitemap without one", async () => {
    expect((await get("/robots.txt", undefined)).body).not.toContain("Sitemap:");
    expect(robotsTxt(undefined)).not.toContain("Sitemap:");
    expect(sitemapXml(undefined)).toBeUndefined();
    const { response, body } = await get("/sitemap.xml", undefined);
    expect(response.status).toBe(404);
    expect(body).not.toContain("<html");
  });

  it("leave /app and /console crawlable, so their noindex is read", () => {
    const robots = robotsTxt(ORIGIN);
    expect(robots).not.toMatch(/Disallow: \/(app|console)/);
  });

  it("match the copy of robots.txt that static hosting and the dev server use", () => {
    const shipped = fs.readFileSync(path.join(__dirname, "..", "public", "robots.txt"), "utf8");
    expect(shipped).toBe(robotsTxt(undefined));
  });
});
