import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.ts";
import { fetchUmamiStats, loadStats } from "../../src/stats/index.ts";
import { TEST_ENV } from "../helpers.ts";

const KEY = "secret-umami-key-123";
let server: Server | null = null;
afterEach(() => { server?.close(); server = null; vi.restoreAllMocks(); });

interface Hit { url: URL; authorization: string | undefined }
/** A fake Umami: `views` are [time, path] pairs; metrics answers the views inside startAt..endAt. */
async function fakeUmami(views: [string, string][], status = 200) {
  const hits: Hit[] = [];
  server = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    hits.push({ url, authorization: req.headers.authorization });
    if (status !== 200) { res.writeHead(status).end("no"); return; }
    const start = Number(url.searchParams.get("startAt"));
    const end = Number(url.searchParams.get("endAt"));
    const counts = new Map<string, number>();
    for (const [t, path] of views) { const ms = Date.parse(t); if (ms >= start && ms <= end) counts.set(path, (counts.get(path) ?? 0) + 1); }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([...counts].map(([x, y]) => ({ x, y }))));
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  const config = { ...loadConfig(TEST_ENV), timeZone: "America/Denver", statsProvider: "umami" as const,
    umami: { url: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, websiteId: "site-id", apiKey: KEY } };
  return { hits, config };
}
const now = new Date("2026-12-08T12:00:00Z"); // 05:00 on the 8th in Denver

describe("the Umami stats provider", () => {
  it("makes 31 requests, maps paths to slugs and buckets days in TIMEZONE", async () => {
    const { hits, config } = await fakeUmami([
      ["2026-12-08T05:00:00Z", "/posts/a/"], // 22:00 on the 7th in Denver
      ["2026-12-08T09:00:00Z", "/posts/a"],  // the 8th; the same post
      ["2026-11-20T18:00:00Z", "/posts/b/index.html"],
      ["2026-12-08T09:30:00Z", "/about"],
      ["2025-01-01T00:00:00Z", "/posts/old/"], // before the window: in the total only
    ]);
    const stats = await fetchUmamiStats(config, { now });
    expect(hits).toHaveLength(31);
    expect(stats.days).toHaveLength(30);
    expect(stats.days[0]).toBe("2026-11-09");
    expect(stats.days[29]).toBe("2026-12-08");
    expect(Object.keys(stats.posts).sort()).toEqual(["a", "b", "old"]);
    expect(stats.posts.a.total).toBe(2);
    expect(stats.posts.a.daily[28]).toBe(1); // 2026-12-07
    expect(stats.posts.a.daily[29]).toBe(1); // 2026-12-08
    expect(stats.posts.a.daily.reduce((x, y) => x + y)).toBe(2);
    expect(stats.posts.b.daily[stats.days.indexOf("2026-11-20")]).toBe(1);
    expect(stats.posts.old).toEqual({ total: 1, daily: new Array(30).fill(0) });
  });

  it("sends the key as a bearer header, to the metrics of the website, and never in the URL", async () => {
    const { hits, config } = await fakeUmami([]);
    await fetchUmamiStats(config, { now });
    for (const h of hits) {
      expect(h.authorization).toBe(`Bearer ${KEY}`);
      expect(h.url.pathname).toBe("/api/websites/site-id/metrics");
      expect(h.url.searchParams.get("type")).toBe("path");
      expect(h.url.toString()).not.toContain(KEY);
    }
  });

  it("answers null for an Umami error, warning without the key", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { config } = await fakeUmami([], 500);
    expect(await loadStats(config, { now })).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(KEY);
    expect(String(warn.mock.calls[0][0])).toContain("500");
  });

  it("says what a 401 means, without the key", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { config } = await fakeUmami([], 401);
    expect(await loadStats(config, { now })).toBeNull();
    expect(String(warn.mock.calls[0][0])).toContain("401");
    expect(JSON.stringify(warn.mock.calls)).not.toContain(KEY);
  });
});

describe("the page and a slow Umami", () => {
  it("renders at once without views, and the next render has them once Umami has answered", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { parseHTML } = await import("linkedom");
    const { buildApp } = await import("../../src/app.ts");
    const { makeLocal, LOCAL } = await import("../helpers.ts");
    const dir = mkdtempSync(join(tmpdir(), "slow-umami-"));
    writeFileSync(join(dir, "posts.json"), JSON.stringify([{ slug: "a", url: `${LOCAL}/posts/a`, type: "post", title: "A", summary: null, html: "<p>x</p>", images: [], tags: [], published: "2026-10-01T10:00:00Z", in_reply_to: null }]));
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    server = createServer(async (_req, res) => { await gate; res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([{ x: "/posts/a/", y: 3 }])); });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const PASSWORD = "correct horse battery staple";
    const local = makeLocal({ config: {
      appPassword: PASSWORD, appName: "T", pushUrl: null, siteFiles: dir, postsUrl: join(dir, "posts.json"), webmentionsPublicUrl: null,
      timeZone: "UTC", statsProvider: "umami", umami: { url: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, websiteId: "w", apiKey: KEY },
    } });
    const app = buildApp(local.federation, local.data);
    const get = async () => {
      const login = await app.request(`${LOCAL}/app/login`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ password: PASSWORD }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0];
      return parseHTML(await (await app.request(`${LOCAL}/app/`, { headers: { cookie } })).text()).document as unknown as Document;
    };
    const first = await get(); // Umami never answers: the page must not wait for it
    expect(first.querySelector("#posts ol.posts li")).not.toBeNull();
    expect(first.querySelector("#posts svg.sparkline")).toBeNull();
    release();
    await new Promise((r) => setTimeout(r, 1000));
    const later = await get();
    expect(later.querySelector("#posts svg.sparkline")).not.toBeNull();
    expect(later.querySelector('nav.tabs a[data-tab="posts"] .count')!.textContent).toBe("90"); // the fake answers 3 for every one of the 30 days
  });
});
