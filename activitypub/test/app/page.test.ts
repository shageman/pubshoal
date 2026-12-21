import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.ts";
import { addFollower } from "../../src/db.ts";
import { newFollowing, saveFollowing, saveTimelineEntry, starEntry, type TimelineEntry } from "../../src/following/store.ts";
import { LOCAL, makeLocal } from "../helpers.ts";

const PASSWORD = "correct horse battery staple";
const iso = (daysAgo: number, hour = 10) => new Date(Date.now() - daysAgo * 86_400_000 - (12 - hour) * 3_600_000).toISOString();
const entry = (id: string, received_at: string, extra: Partial<TimelineEntry> = {}): TimelineEntry => ({
  id, network: "fediverse", kind: "post", handle: "@a@x.example", url: `https://x.example/${id}`,
  author: { name: `Author of ${id}`, handle: "@a@x.example", url: "https://x.example/@a", photo: "https://x.example/a.png" }, booster: null, boost_of: null,
  in_reply_to: null, in_reply_to_author: null, content_html: `<p>Body of ${id}</p>`, content_text: null, content_warning: null, sensitive: false,
  images: [], published: received_at, received_at, ...extra,
});

function setup(opts: { following?: unknown; config?: Record<string, unknown> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "app-page-"));
  if (opts.following !== undefined) writeFileSync(join(dir, "following.json"), JSON.stringify(opts.following));
  const local = makeLocal({
    config: { appPassword: PASSWORD, appName: "Test Inbox", appThemeColor: "#6c5a91", pushUrl: null, followingPath: join(dir, "following.json"), ...opts.config },
  });
  const app = buildApp(local.federation, local.data);
  const get = async (path: string, init: RequestInit = {}) => {
    const login = await app.request(`${LOCAL}/app/login`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ password: PASSWORD }),
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    return app.request(`${LOCAL}${path}`, { ...init, headers: { cookie, ...(init.headers as Record<string, string>) } });
  };
  return { ...local, app, get };
}
const doc = (html: string) => {
  const { document } = parseHTML(html);
  return document as unknown as Document;
};

describe("app page", () => {
  it("renders the five tabs in order, Social first, with the markup pwa.js expects", async () => {
    const { get } = setup();
    const res = await get("/app/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    const d = doc(html);
    expect([...d.querySelectorAll("nav.tabs a")].map((a) => a.getAttribute("href"))).toEqual(["#timeline", "#webmentions", "#following", "#followers", "#posts"]);
    expect([...d.querySelectorAll("nav.tabs a .label")].map((a) => a.textContent)).toEqual(["Social", "Activity", "Following", "Followers", "Posts"]);
    expect([...d.querySelectorAll("section[data-panel]")].map((s) => s.id)).toEqual(["timeline", "webmentions", "following", "followers", "posts"]);
    expect(d.title).toBe("Test Inbox");
    expect(d.body.getAttribute("data-app-root")).toBe("/app/");
    expect(d.querySelector('link[rel="manifest"]')!.getAttribute("href")).toBe("/app/manifest.webmanifest");
    expect(d.querySelector('meta[name="theme-color"]')!.getAttribute("content")).toBe("#6c5a91");
    expect(d.querySelector('script[src]')!.getAttribute("src")).toBe("/app/static/pwa.js");
    expect(d.querySelector('link[rel="stylesheet"]')!.getAttribute("href")).toBe("/app/static/app.css");
    expect(d.querySelector('meta[name="robots"]')!.getAttribute("content")).toBe("noindex, nofollow");
    // No inline script or style: the Content-Security-Policy forbids them.
    expect(html).not.toMatch(/<script(?![^>]*\ssrc=)/);
    expect(html).not.toMatch(/<style|\sstyle=|\sonclick=/);
  });

  it("offers a sign-out form on every app page, posting to logout, and none on the login page", async () => {
    const s = setup();
    const form = '<form class="sign-out" method="post" action="/app/logout"><button class="btn" type="submit">Sign out</button></form>';
    expect(await (await s.get("/app/")).text()).toContain(form); // the week pages share the layout: see the week test
    expect(await (await s.app.request(`${LOCAL}/app/login`)).text()).not.toContain("sign-out");
  });

  it("says Activity is not configured, and Posts unavailable without posts.json", async () => {
    const d = doc(await (await setup().get("/app/")).text());
    expect(d.querySelector("#webmentions")!.textContent).toContain("Not configured");
    expect(d.querySelector("#posts")!.textContent).toContain("Posts unavailable");
  });

  it("lists each entry with its author and a star button, newest first, starred marked", async () => {
    const s = setup();
    saveTimelineEntry(s.db, entry("one", iso(1)));
    saveTimelineEntry(s.db, entry("two", iso(2), { kind: "reply", in_reply_to: "https://y.example/p", in_reply_to_author: "Yolanda" }));
    saveTimelineEntry(s.db, entry("three", iso(3), { kind: "boost", booster: { name: "Booster", handle: null, url: null, photo: null }, network: "bluesky" }));
    starEntry(s.db, "two", new Date());
    const html = await (await s.get("/app/")).text();
    const d = doc(html);
    const articles = [...d.querySelectorAll("#timeline article.timeline-entry")];
    expect(articles.map((a) => a.getAttribute("data-id"))).toEqual(["one", "two", "three"]);
    for (const a of articles) {
      expect(a.textContent).toContain(`Author of ${a.getAttribute("data-id")}`);
      expect(a.querySelector("button.star[data-star]")!.getAttribute("data-star")).toBe(a.getAttribute("data-id"));
      expect(a.getAttribute("data-received")).toMatch(/^\d{4}-/);
      expect(a.querySelector(".content")!.textContent).toContain(`Body of ${a.getAttribute("data-id")}`);
    }
    const [one, two, three] = articles;
    expect(one.classList.contains("starred")).toBe(false);
    expect(one.querySelector("button.star")!.textContent).toBe("☆");
    expect(two.classList.contains("starred")).toBe(true);
    expect(two.querySelector("button.star")!.getAttribute("aria-pressed")).toBe("true");
    expect(two.querySelector("button.star")!.textContent).toBe("★");
    expect(two.textContent).toContain("replying to");
    expect(two.querySelector('a[href="https://y.example/p"]')!.textContent).toBe("Yolanda");
    expect(three.textContent).toContain("boosted by");
    expect(three.querySelector(".network")!.textContent).toBe("Bluesky");
    expect(one.querySelector("img.avatar")!.getAttribute("src")).toBe("https://x.example/a.png");
    expect(d.querySelector("#timeline")!.getAttribute("data-latest")).toBe(articles[0].getAttribute("data-received"));
    expect(d.querySelector("#tl-starred-only")).not.toBeNull();
  });

  it("falls back to the placeholder avatar, never a non-http photo", async () => {
    const s = setup();
    saveTimelineEntry(s.db, entry("one", iso(1), { author: { name: "N", handle: null, url: null, photo: "javascript:alert(1)" } }));
    const d = doc(await (await s.get("/app/")).text());
    expect(d.querySelector("img.avatar")!.getAttribute("src")).toBe("/app/static/avatar.svg");
  });

  it("sanitises strangers' HTML, links, images and warnings", async () => {
    const s = setup();
    saveTimelineEntry(s.db, entry("bad", iso(1), {
      content_html: '<p onclick="x()">hi</p><script>alert(1)</script><a href="javascript:alert(1)">j</a><iframe src="https://e.example"></iframe>',
      url: "javascript:alert(1)",
      author: { name: "<b>Eve</b>", handle: null, url: "javascript:alert(2)", photo: null },
      images: [{ url: "javascript:alert(3)", alt: null }, { url: "https://x.example/i.png", alt: 'a "quoted" alt' }],
    }));
    saveTimelineEntry(s.db, entry("cw", iso(2), { content_warning: "spoilers", content_text: "<b>x</b>", content_html: null }));
    const html = await (await s.get("/app/")).text();
    expect(html).not.toMatch(/<script(?![^>]*\ssrc=)|onclick|<iframe|javascript:/i);
    expect(html).not.toContain("<b>Eve</b>");
    const d = doc(html);
    const bad = d.querySelector('[data-id="bad"]')!;
    expect(bad.querySelectorAll(".images img")).toHaveLength(1);
    expect(bad.querySelector(".images img")!.getAttribute("alt")).toBe('a "quoted" alt');
    expect(bad.querySelector(".images img")!.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(bad.querySelector(".images a")!.getAttribute("rel")).toBe("nofollow noopener noreferrer");
    expect(d.querySelector('[data-id="cw"] details.cw summary')!.textContent).toBe("spoilers");
    expect(d.querySelector('[data-id="cw"] .content')!.textContent).toBe("<b>x</b>");
  });

  it("groups by age and links older weeks, and the week page lists only that week", async () => {
    const s = setup();
    saveTimelineEntry(s.db, entry("new", iso(1)));
    const midAt = iso(20);
    saveTimelineEntry(s.db, entry("mid", midAt));
    saveTimelineEntry(s.db, entry("mid2", iso(20, 11)));
    saveTimelineEntry(s.db, entry("late", iso(26)));
    saveTimelineEntry(s.db, entry("ancient", iso(45)));
    const d = doc(await (await s.get("/app/")).text());
    expect([...d.querySelectorAll("#timeline .tl-group > h2")].map((h) => h.textContent)).toContain("Last 7 days");
    const links = [...d.querySelectorAll("a.week-link")];
    expect(links.length).toBeGreaterThanOrEqual(1);
    const midWeek = links.find((a) => a.getAttribute("data-received")!.includes(midAt))!;
    expect(midWeek.getAttribute("href")).toMatch(/^\/app\/week\/\d{4}-W\d{2}$/);
    expect(JSON.parse(midWeek.getAttribute("data-received")!).length).toBeGreaterThanOrEqual(1);
    const week = await s.get(midWeek.getAttribute("href")!);
    expect(week.status).toBe(200);
    const weekHtml = await week.text();
    expect(weekHtml).toContain('<form class="sign-out" method="post" action="/app/logout">');
    const wd = doc(weekHtml);
    const shown = [...wd.querySelectorAll("#timeline-week article")].map((a) => a.getAttribute("data-id"));
    expect(shown).toContain("mid");
    expect(shown).not.toContain("new");
    expect(shown).not.toContain("ancient");
    expect(wd.querySelector("#timeline-week h1")!.textContent).toMatch(/^Week \d{4}-W\d{2}$/);
    expect(wd.querySelector('a[href="/app/"]')).not.toBeNull();
    expect((await s.get("/app/week/2020-W01")).status).toBe(404);
    expect((await s.get("/app/week/nonsense")).status).toBe(404);
  });

  it("joins following.json with the service's rows on the Following tab", async () => {
    const s = setup({ following: [{ handle: "@z@x.example" }, { handle: "a.bsky.social" }, { handle: "@m@x.example" }] });
    const now = new Date();
    for (const [h, status] of [["@z@x.example", "pending"], ["a.bsky.social", "following"], ["@m@x.example", "unresolved"], ["@gone@x.example", "following"]] as const) {
      saveFollowing(s.db, { ...newFollowing(h, h.startsWith("@") ? "fediverse" : "bluesky", now), status, last_error: status === "unresolved" ? "no actor" : null });
    }
    const d = doc(await (await s.get("/app/")).text());
    const rows = [...d.querySelectorAll("#following tr[data-follow]")];
    expect(rows.map((r) => [r.getAttribute("data-follow"), r.getAttribute("data-status")])).toEqual([
      ["@gone@x.example", "following"], ["@m@x.example", "unresolved"], ["@z@x.example", "pending"], ["a.bsky.social", "following"]]);
    expect(rows[0].className).toBe("attention");
    expect(rows[0].textContent).toContain("not in following.json");
    expect(rows[1].textContent).toContain("no actor");
    expect(rows[3].className).toBe("");
    expect(d.querySelector("#fo-mark-read")).not.toBeNull();
  });

  it("shows a friendly line when nobody is followed", async () => {
    const d = doc(await (await setup({ following: [] }).get("/app/")).text());
    expect(d.querySelector("#following")!.textContent).toContain("Nobody yet");
  });

  it("says so instead of listing rows when following.json is missing or invalid", async () => {
    for (const s of [setup(), setup({ following: [{ handle: "bad handle" }] }), setup({ following: { not: "a list" } })]) {
      saveFollowing(s.db, { ...newFollowing("@z@x.example", "fediverse", new Date()), status: "following" });
      const d = doc(await (await s.get("/app/")).text());
      expect(d.querySelector("#following")!.textContent).toContain("missing or invalid");
      expect(d.querySelectorAll("#following tr[data-follow]")).toHaveLength(0);
    }
  });

  it("shows the dates of current and past follows", async () => {
    const s = setup({ following: [
      { handle: "a.bsky.social", followed: "2026-10-09" },
      { handle: "old.bsky.social", following: false, followed: "2026-09-01", unfollowed: "2026-09-10" },
    ] });
    saveFollowing(s.db, { ...newFollowing("a.bsky.social", "bluesky", new Date()), status: "following" });
    const d = doc(await (await s.get("/app/")).text());
    const [a, old] = [...d.querySelectorAll("#following tr[data-follow]")];
    expect(a.querySelector('[data-label="Followed"]')!.textContent).toBe("October 9, 2026");
    expect(a.querySelector('[data-label="Unfollowed"]')!.textContent).toBe("");
    expect(old.getAttribute("data-status")).toBe("unfollowed");
    expect(old.getAttribute("data-follow")).toBe("old.bsky.social 2026-09-01");
    expect(old.querySelector('[data-label="Followed"]')!.textContent).toBe("September 1, 2026");
    expect(old.querySelector('[data-label="Unfollowed"]')!.textContent).toBe("September 10, 2026");
  });

  it("lists followers newest first with their since times", async () => {
    const s = setup();
    addFollower(s.db, s.config.actorId, "https://r.example/users/old", "https://r.example/inbox", null,
      { handle: "@old@r.example", name: "Old One", url: "https://r.example/@old" }, new Date("2026-09-01T12:00:00Z"));
    addFollower(s.db, s.config.actorId, "https://r.example/users/new", "https://r.example/inbox", null,
      { handle: "@new@r.example", name: "New <i>One</i>", url: "javascript:alert(1)" }, new Date("2026-10-05T12:00:00Z"));
    const html = await (await s.get("/app/")).text();
    const d = doc(html);
    const panel = d.querySelector("#followers")!;
    expect(panel.getAttribute("data-latest")).toBe("2026-10-05T12:00:00.000Z");
    const rows = [...panel.querySelectorAll("tbody tr")];
    expect(rows.map((r) => r.querySelector(".handle")!.textContent)).toEqual(["@new@r.example", "@old@r.example"]);
    expect(rows[0].getAttribute("data-received")).toBe("2026-10-05T12:00:00.000Z");
    expect(rows[0].querySelector(".handle a")).toBeNull();
    expect(rows[1].querySelector(".handle a")!.getAttribute("href")).toBe("https://r.example/@old");
    expect(rows[1].textContent).toContain("Old One");
    expect(panel.textContent).toContain("2 followers");
    expect(rows[1].textContent).toMatch(/September 01, 2026/);
    expect(html).not.toContain("<i>One</i>");
  });

  it("has a manifest scoped to the app, and no stephanhagemann.com in it", async () => {
    const s = setup({ config: { appName: "Test Inbox", appThemeColor: "#123456" } });
    const res = await s.app.request(`${LOCAL}/app/manifest.webmanifest`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/manifest+json");
    const m = await res.json() as Record<string, unknown> & { icons: { src: string }[] };
    expect(m).toMatchObject({ name: "Test Inbox", short_name: "Test Inbox", start_url: "/app/", scope: "/app/", display: "standalone", theme_color: "#123456" });
    expect(m.description).toContain("Test Inbox");
    expect(JSON.stringify(m)).not.toContain("stephanhagemann");
    expect(m.icons.length).toBe(3);
    for (const icon of m.icons) {
      expect(icon.src).toMatch(/^\/app\/static\/icons\//);
      const r = await s.app.request(`${LOCAL}${icon.src}`);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toBe("image/png");
    }
  });

  it("follows APP_MOUNT", async () => {
    const s = setup({ config: { appPath: "/inbox-x" } });
    const login = await s.app.request(`${LOCAL}/inbox-x/login`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ password: PASSWORD }) });
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    const html = await (await s.app.request(`${LOCAL}/inbox-x/`, { headers: { cookie } })).text();
    expect(html).toContain('data-app-root="/inbox-x/"');
    expect(html).toContain('<form class="sign-out" method="post" action="/inbox-x/logout">');
    expect(html).toContain("/inbox-x/static/pwa.js");
    expect((await s.app.request(`${LOCAL}/inbox-x/manifest.webmanifest`)).status).toBe(200);
    expect((await s.app.request(`${LOCAL}/app/manifest.webmanifest`)).status).toBe(404);
  });

  it("serves the service worker from the app root with the app's scope", async () => {
    const s = setup();
    const res = await s.get("/app/sw.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/javascript");
    expect(await res.text()).toContain("self.addEventListener('install'");
    expect((await s.app.request(`${LOCAL}/app/sw.js`)).status).toBe(302);
  });

  it("keeps everything but the manifest and icons behind the session", async () => {
    const s = setup();
    for (const path of ["/app/", "/app/static/pwa.js", "/app/static/app.css", "/app/static/avatar.svg", "/app/week/2026-W40", "/app/sw.js"]) {
      const res = await s.app.request(`${LOCAL}${path}`);
      expect([path, res.status]).toEqual([path, 302]);
    }
    expect((await s.get("/app/static/pwa.js")).status).toBe(200);
    expect((await s.get("/app/static/app.css")).headers.get("content-type")).toContain("text/css");
    for (const sneaky of ["/app/static/icons/%2e%2e/pwa.js", "/app/static/icons/..%2fpwa.js", "/app/static/icons/%2e%2e%2fsw.js"]) {
      const res = await s.app.request(`${LOCAL}${sneaky}`);
      expect([sneaky, res.status === 200 && (res.headers.get("content-type") ?? "").includes("javascript")]).toEqual([sneaky, false]);
    }
    expect((await s.get("/app/static/nope.js")).status).toBe(404);
    expect((await s.get("/app/static/..%2fpackage.json")).status).toBe(404);
    expect((await s.get("/app/static/icons/../pwa.js")).status).toBe(200);
  });

  it("sends a strict Content-Security-Policy on every app response", async () => {
    const s = setup({ config: { pushUrl: "https://push.example" } });
    const expected = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https: data:; connect-src 'self' https://push.example; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
    for (const res of [await s.get("/app/"), await s.get("/app/week/2020-W01"), await s.app.request(`${LOCAL}/app/login`), await s.app.request(`${LOCAL}/app/`)]) {
      expect(res.headers.get("content-security-policy")).toBe(expected);
    }
    const plain = setup();
    expect((await plain.get("/app/")).headers.get("content-security-policy")).toContain("connect-src 'self'; frame-ancestors");
  });

  it("shows the push button only with PUSH_URL", async () => {
    const without = await (await setup().get("/app/")).text();
    expect(without).not.toContain("wm-enable-push");
    expect(without).not.toContain("data-push-url");
    const withPush = doc(await (await setup({ config: { pushUrl: "https://push.example" } }).get("/app/")).text());
    expect(withPush.body.getAttribute("data-push-url")).toBe("https://push.example");
  });

  it("is a 404 without APP_PASSWORD", async () => {
    const s = setup({ config: { appPassword: null } });
    expect((await s.app.request(`${LOCAL}/app/manifest.webmanifest`)).status).toBe(404);
    expect((await s.app.request(`${LOCAL}/app/`)).status).toBe(404);
  });
});
