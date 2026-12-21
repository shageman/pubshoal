import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.ts";
import { engagement, type Jf2Entry } from "../../src/webmentions.ts";
import { installFetchRouter, LOCAL, makeLocal } from "../helpers.ts";

const PASSWORD = "correct horse battery staple";
let router: { restore(): void } | null = null;
afterEach(() => { router?.restore(); router = null; vi.restoreAllMocks(); });

const post = (slug: string, extra: Record<string, unknown> = {}) => ({
  slug, url: `${LOCAL}/posts/${slug}`, type: "post", title: `Title ${slug}`, summary: null, html: "<p>x</p>", images: [], tags: [],
  published: "2026-10-01T10:00:00Z", in_reply_to: null, ...extra,
});
const wm = (property: string, target: string, extra: Partial<Jf2Entry> = {}): Jf2Entry => ({
  "wm-id": Math.random(), "wm-property": property, "wm-target": target, "wm-received": "2026-12-01T00:00:00Z",
  author: { name: "Rae", url: "https://rae.example/", photo: null }, content: null, url: `https://rae.example/${Math.random()}`, published: null, ...extra,
});

function setup(opts: { posts?: unknown[]; upcoming?: unknown[] | null; stats?: unknown | null; entries?: Jf2Entry[]; config?: Record<string, unknown> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "app-posts-"));
  writeFileSync(join(dir, "posts.json"), JSON.stringify(opts.posts ?? []));
  if (opts.upcoming) writeFileSync(join(dir, "upcoming.json"), JSON.stringify(opts.upcoming));
  if (opts.stats) writeFileSync(join(dir, "stats.json"), JSON.stringify(opts.stats));
  const local = makeLocal({ config: {
    appPassword: PASSWORD, appName: "Test Inbox", pushUrl: null, siteFiles: dir, postsUrl: join(dir, "posts.json"),
    webmentionsPublicUrl: "https://wm.example", timeZone: "America/Denver",
    ...(opts.stats ? { statsProvider: "file", statsPath: join(dir, "stats.json") } : {}), ...opts.config,
  } });
  const app = buildApp(local.federation, local.data);
  router = installFetchRouter({ "wm.example": async () => Response.json({ children: opts.entries ?? [] }) });
  const get = async (path: string) => {
    const login = await app.request(`${LOCAL}/app/login`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ password: PASSWORD }) });
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    return app.request(`${LOCAL}${path}`, { headers: { cookie } });
  };
  return { app, get };
}
// Stats load in the background and never hold up a render: the first page starts the load, a later one has the views.
const render = async (t: ReturnType<typeof setup>) => {
  await t.get("/app/");
  await new Promise((r) => setTimeout(r, 100));
  return parseHTML(await (await t.get("/app/")).text()).document as unknown as Document;
};
const panel = async (t: ReturnType<typeof setup>) => (await render(t)).querySelector("#posts")!;

describe("engagement", () => {
  const config = { siteUrl: LOCAL, postPath: "/posts/{slug}" as const, alsoMine: ["cbra.info"], timeZone: "UTC" };
  it("counts likes, reposts and replies per slug, once each, without own and test mentions", () => {
    const a = `${LOCAL}/posts/a`;
    const reply = wm("in-reply-to", `${a}/`, { url: "https://rae.example/r" });
    const result = engagement([
      wm("like-of", a), wm("like-of", `${a}/`), wm("repost-of", `${a}/index.html`),
      reply, { ...reply, "wm-id": 99, "wm-target": a }, // the same reply sent to /posts/a and /posts/a/
      wm("mention-of", a, { content: { text: "Shared a post by someone" } }),
      wm("mention-of", a, { content: { text: "hi" } }),
      wm("like-of", a, { author: { name: "Me", url: "https://stephanhagemann.com/", photo: null } }),
      wm("like-of", a, { url: "https://webmention.rocks/test/1" }),
      wm("like-of", LOCAL + "/"), wm("like-of", "https://other.example/posts/a"),
    ], config);
    expect(result).toEqual({ a: { likes: 2, reposts: 2, replies: 2 } });
  });
});

describe("the Posts tab", () => {
  it("renders published posts newest first with engagement and Copy link, without sparklines when there are no stats", async () => {
    const t = setup({
      posts: [post("a", { published: "2026-10-01T10:00:00Z" }), post("b", { published: "2026-11-01T10:00:00Z", in_reply_to: "https://x.example/p" })],
      entries: [wm("like-of", `${LOCAL}/posts/a`), wm("in-reply-to", `${LOCAL}/posts/a/`)],
    });
    const p = await panel(t);
    expect(p.querySelector("h1")!.textContent).toBe("Posts");
    const items = [...p.querySelectorAll("ol.posts > li")];
    expect(items.map((li) => li.querySelector(".post-title a")!.textContent)).toEqual(["Title b", "Title a"]);
    expect(items[0].querySelector(".post-title a")!.getAttribute("href")).toBe(`${LOCAL}/posts/b`);
    expect(items[0].querySelector(".reply-icon")).not.toBeNull();
    expect(items[1].querySelector("button[data-copy]")!.getAttribute("data-copy")).toBe(`${LOCAL}/posts/a`);
    expect(items[1].querySelector(".stats")!.textContent).toContain("1 like");
    expect(items[1].querySelector(".stats")!.textContent).toContain("1 reply");
    expect(p.querySelector("svg.sparkline")).toBeNull();
    expect(p.textContent).toContain("2 posts");
    expect(p.textContent).not.toContain("Not configured");
  });

  it("renders sparklines and views from the stats, in the configured zone", async () => {
    const days = Array.from({ length: 5 }, (_, i) => `2026-12-0${i + 1}`);
    const t = setup({
      posts: [post("a", { published: "2026-11-01T10:00:00Z" }), post("n", { published: "2026-12-04T06:00:00Z" })], // the 3rd at 23:00 in Denver
      stats: { days, posts: { a: { total: 1234, daily: [0, 3, 0, 1, 0] } } },
    });
    const p = await panel(t);
    const items = [...p.querySelectorAll("ol.posts > li")];
    const a = items.find((li) => li.textContent!.includes("Title a"))!;
    expect(a.querySelector("svg.sparkline polyline")!.getAttribute("points")).toBeTruthy();
    expect(a.querySelector(".stats")!.textContent).toContain("4 views in the last 30 days, 1,234 in all");
    // no views at all for n: still a (flat) sparkline, starting from its own day
    const n = items.find((li) => li.textContent!.includes("Title n"))!;
    expect(n.querySelector("svg.sparkline")).not.toBeNull();
    expect(p.innerHTML).not.toMatch(/style=/);
  });

  it("shows the 30-day view total in the tab bar, delimited, with a title; empty without views", async () => {
    const days = ["2026-12-01", "2026-12-02"];
    const withViews = setup({ posts: [post("a")], stats: { days, posts: { a: { total: 5000, daily: [600, 700] } } } });
    const d = await render(withViews);
    const count = d.querySelector('nav.tabs a[data-tab="posts"] .count')!;
    expect(count.textContent).toBe("1,300");
    expect(count.getAttribute("title")).toBe("1,300 views in the last 30 days");
    const without = setup({ posts: [post("a")] });
    const e = await render(without);
    expect(e.querySelector('nav.tabs a[data-tab="posts"] .count')!.textContent).toBe("");
  });

  it("lists scheduled posts first, linked to the preview, with Copy link giving the final URL", async () => {
    const t = setup({
      posts: [post("a")],
      upcoming: [{ slug: "soon", title: "Soon", scheduled: "2026-12-20T17:00:00Z", preview_url: `${LOCAL}/preview/soon`, url: `${LOCAL}/posts/soon`, in_reply_to: "https://x.example/p" }],
    });
    const p = await panel(t);
    expect(p.textContent).toContain("1 post, 1 scheduled");
    const headings = [...p.querySelectorAll("h2")].map((h) => h.textContent);
    expect(headings).toEqual(["Scheduled", "Published"]);
    const li = p.querySelector("ol.upcoming li")!;
    expect(li.querySelector("a")!.getAttribute("href")).toBe(`${LOCAL}/preview/soon`);
    expect(li.querySelector(".reply-icon")).not.toBeNull();
    expect(li.querySelector("button[data-copy]")!.getAttribute("data-copy")).toBe(`${LOCAL}/posts/soon`);
    expect(li.textContent).toContain("December 20, 2026 at 10:00 AM"); // Denver
    expect(p.querySelector("ol.posts:not(.upcoming)")).not.toBeNull();
  });

  it("still renders when posts.json is unreadable", async () => {
    const t = setup({ config: { postsUrl: "/nonexistent/posts.json" } });
    const res = await t.get("/app/");
    expect(res.status).toBe(200);
    expect((await panel(t)).textContent).toContain("Posts");
  });

  it("renders without sparklines when the stats file is broken", async () => {
    const dir = mkdtempSync(join(tmpdir(), "app-posts-bad-"));
    writeFileSync(join(dir, "stats.json"), "{nope");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = setup({ posts: [post("a")], config: { statsProvider: "file", statsPath: join(dir, "stats.json") } });
    const p = await panel(t);
    expect(p.querySelectorAll("ol.posts > li")).toHaveLength(1);
    expect(p.querySelector("svg.sparkline")).toBeNull();
  });
});
