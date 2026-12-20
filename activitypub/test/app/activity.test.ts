import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it } from "vitest";
import { ActivityTab } from "../../src/app/activity.tsx";
import { buildApp } from "../../src/app.ts";
import { loadConfig } from "../../src/config.ts";
import {
  activityRows, canonicalTarget, feedData, isMine, normalizeEntries, WebmentionsCache, type ActivityRow, type Jf2Entry,
} from "../../src/webmentions.ts";
import { installFetchRouter, LOCAL, makeLocal, TEST_ENV } from "../helpers.ts";

const config = loadConfig({ ...TEST_ENV, ALSO_MINE: "www.cbra.info, twitter.com/me " });
const NOW = new Date("2026-12-01T10:00:00Z");
let n = 0;
const entry = (property: string, target: string, extra: Record<string, unknown> = {}): Jf2Entry => ({
  type: "entry", "wm-id": ++n, "wm-property": property, "wm-target": target, [property]: target,
  "wm-received": "2026-12-01T09:00:00Z", "wm-source": "https://x.example/", "wm-protocol": "webmention",
  url: `https://x.example/${n}`, published: "2026-12-01T08:00:00Z",
  author: { type: "card", name: "Someone", url: "https://x.example/", photo: null },
  content: { html: "<p>Hello</p>", text: "Hello" }, ...extra,
}) as Jf2Entry;
const at = (minute: number) => `2026-12-01T09:${String(minute).padStart(2, "0")}:00Z`;
const P = `${LOCAL}/posts/a`;

describe("canonicalTarget", () => {
  it("makes /posts/x, /posts/x/ and /posts/x/index.html one target", () => {
    expect(canonicalTarget(`${LOCAL}/posts/x`, config)).toBe(canonicalTarget(`${LOCAL}/posts/x/`, config));
    expect(canonicalTarget(`${LOCAL}/posts/x/index.html`, config)).toBe(canonicalTarget(`${LOCAL}/posts/x`, config));
    expect(canonicalTarget(`${LOCAL}/posts/x#frag`, config)).toBe(canonicalTarget(`${LOCAL}/posts/x`, config));
  });
});

describe("isMine", () => {
  const by = (url: unknown) => isMine(entry("like-of", P, { author: { name: "A", url } }), config);
  it("matches the site, ALSO_MINE hosts and profile paths, by host and path", () => {
    expect(by(`${LOCAL}/`)).toBe(true);
    expect(by("https://www.stephanhagemann.com/about")).toBe(true);
    expect(by("https://cbra.info/")).toBe(true);
    expect(by("https://twitter.com/me/")).toBe(true);
  });
  it("never matches look-alikes, other schemes or odd authors", () => {
    for (const u of ["https://stephanhagemann.com.evil.example/", "https://cbra.info.attacker.example/", "https://twitter.com/me_fake", "http://cbra.info/", "javascript:alert(1)", null, 5]) {
      expect(by(u)).toBe(false);
    }
    expect(isMine(entry("like-of", P, { author: null }), config)).toBe(false);
  });
});

describe("activityRows", () => {
  const rows = (entries: Jf2Entry[]) => activityRows(entries, config, NOW);
  const kinds = (r: ActivityRow[]) => r.map((x) => ("comment" in x ? "comment" : `${x.likes.length}L${x.reposts.length}R`));

  it("collapses consecutive likes on one post into one row, newest first", () => {
    const r = rows([entry("like-of", P, { "wm-received": at(1) }), entry("like-of", P, { "wm-received": at(3) }), entry("repost-of", P, { "wm-received": at(2) })]);
    expect(kinds(r)).toEqual(["2L1R"]);
    expect((r[0] as { received: string }).received).toBe(at(3));
  });

  it("a reply splits two like runs", () => {
    const r = rows([
      entry("like-of", P, { "wm-received": at(1) }), entry("in-reply-to", P, { "wm-received": at(2) }), entry("like-of", P, { "wm-received": at(3) }),
    ]);
    expect(kinds(r)).toEqual(["1L0R", "comment", "1L0R"]);
  });

  it("counts /posts/x and /posts/x/ as one target, and splits different posts", () => {
    const r = rows([
      entry("like-of", `${LOCAL}/posts/x`, { "wm-received": at(5) }), entry("like-of", `${LOCAL}/posts/x/`, { "wm-received": at(4) }),
      entry("like-of", `${LOCAL}/posts/y`, { "wm-received": at(3) }),
    ]);
    expect(kinds(r)).toEqual(["2L0R", "1L0R"]);
  });

  it("drops the site's own entries, tests, old ones and a homepage copy of a post comment", () => {
    const mine = { name: "Me", url: "https://cbra.info/" };
    const r = rows([
      entry("in-reply-to", P, { author: mine }), entry("like-of", P, { author: mine }),
      entry("in-reply-to", P, { url: "https://webmention.rocks/test/1" }),
      entry("like-of", P, { "wm-received": "2026-10-01T00:00:00Z" }),
      entry("mention-of", `${LOCAL}/`, { url: "https://x.example/same" }), entry("mention-of", `${LOCAL}/posts/z`, { url: "https://x.example/same" }),
      entry("in-reply-to", P, { url: "https://x.example/dup", "wm-received": at(1) }), entry("in-reply-to", P, { url: "https://x.example/dup", "wm-received": at(2) }),
    ]);
    expect(kinds(r)).toEqual(["comment", "comment"]);
    expect(r.map((x) => ("comment" in x ? x.comment["wm-received"] : ""))).toEqual([at(2), "2026-12-01T09:00:00Z"]);
  });

  it("a group account's 'Shared a post by' mention is a repost, not a comment", () => {
    const r = rows([entry("mention-of", P, { content: { text: "Shared a post by X" } })]);
    expect(kinds(r)).toEqual(["0L1R"]);
  });

  it("measures 30 days from the last fetch", () => {
    expect(rows([entry("like-of", P, { "wm-received": "2026-11-02T00:00:00Z" })])).toHaveLength(1);
    expect(rows([entry("like-of", P, { "wm-received": "2026-10-30T00:00:00Z" })])).toHaveLength(0);
  });
});

describe("normalizeEntries", () => {
  it("drops what is not an entry, an unknown property, a non-http(s) target and an unusable receive time", () => {
    const out = normalizeEntries(["x", 42, null, [], entry("in-reply-to", "javascript:alert(1)"), entry("hug-of", P),
      { ...entry("like-of", P), "wm-received": null }, entry("like-of", P, { "wm-received": "whenever" }), entry("like-of", P, { "wm-received": "1800-01-01T00:00:00Z" }), entry("like-of", P)]);
    expect(out).toHaveLength(1);
  });
  it("normalises the receive time to UTC ISO", () => {
    const [a] = normalizeEntries([entry("like-of", P, { "wm-received": "2026-12-01T03:00:00-07:00" })]);
    expect(a["wm-received"]).toBe("2026-12-01T10:00:00Z");
  });
  it("coerces odd authors and content, as the Rails cache did", () => {
    const [a, b, c, d, e] = normalizeEntries([
      entry("like-of", P, { author: "Just A Name" }), entry("like-of", P, { author: ["x"] }),
      entry("like-of", P, { content: ["x"], author: { name: { nested: true }, url: 3 } }), entry("like-of", P, { content: "plain text", author: "https://x.example/a" }),
      entry("like-of", P, { author: null, url: null, published: "yesterday" }),
    ]);
    expect(a.author).toEqual({ name: "Just A Name", url: null, photo: null });
    expect(b.author).toBeNull();
    expect(c.content).toBeNull();
    expect(c.author?.name).toBeNull();
    expect(d.content).toEqual({ text: "plain text" });
    expect(d.author).toMatchObject({ url: "https://x.example/a", name: null });
    expect(e).toMatchObject({ author: null, url: null });
  });
});

describe("WebmentionsCache", () => {
  const body = (...e: Jf2Entry[]) => new Response(JSON.stringify({ children: e }), { headers: { "content-type": "application/json" } });
  const tick = () => new Promise((r) => setTimeout(r, 0));
  it("fetches /webmentions?format=jf2 once a minute, keeps the last good data (stale) when a refresh fails", async () => {
    let calls = 0; let fail = false; let t = Date.parse("2026-12-01T10:00:00Z");
    const urls: string[] = [];
    const cache = new WebmentionsCache("https://wm.example", {
      now: () => new Date(t),
      fetch: async (url) => { calls++; urls.push(String(url)); if (fail) throw new Error("down"); return body(entry("like-of", P)); },
    });
    const first = await cache.get();
    expect(first).toMatchObject({ stale: false });
    expect(first!.entries.entries).toHaveLength(1);
    expect(urls[0]).toBe("https://wm.example/webmentions?format=jf2&limit=50");
    t += 30_000; await cache.get(); expect(calls).toBe(1);
    t += 31_000; fail = true;
    expect(await cache.get()).toMatchObject({ stale: false }); // answered at once; the refresh runs behind it
    await tick();
    expect(calls).toBe(2);
    const stale = await cache.get();
    expect(stale).toMatchObject({ stale: true });
    expect(stale!.entries.entries).toHaveLength(1);
    expect(stale!.fetchedAt).toEqual(first!.fetchedAt);
    expect(calls).toBe(2); // not retried right away
  });
  it("answers cached data at once after expiry even when the service hangs, with one refresh at a time", async () => {
    let calls = 0; let t = Date.parse("2026-12-01T10:00:00Z"); let hang = false;
    const cache = new WebmentionsCache("https://wm.example", {
      now: () => new Date(t),
      fetch: async () => { calls++; return hang ? new Promise<Response>(() => {}) : body(entry("like-of", P)); },
    });
    await cache.get();
    hang = true; t += 61_000;
    for (let i = 0; i < 3; i++) expect((await cache.get())!.entries.entries).toHaveLength(1);
    expect(calls).toBe(2);
  });
  it("answers null with no good data, and on an error status or a body of the wrong shape", async () => {
    for (const res of [new Response("no", { status: 500 }), new Response("{}"), new Response("not json")]) {
      const cache = new WebmentionsCache("https://wm.example", { fetch: async () => res });
      expect(await cache.get()).toBeNull();
    }
  });
  it("keeps only photos served from the service's own origin", async () => {
    const photo = (u: string) => entry("like-of", P, { author: { name: "A", photo: u } });
    const cache = new WebmentionsCache("https://wm.example", { fetch: async () => body(photo("https://wm.example/avatars/abc"), photo("https://tracker.example/p.gif"), photo("https://wm.example.evil.example/avatars/x")) });
    expect((await cache.get())!.entries.entries.map((e) => e.author?.photo)).toEqual(["https://wm.example/avatars/abc", null, null]);
  });
});

describe("feedData", () => {
  it("ports Posts::Webmention.feed_data", () => {
    const titles = new Map([["a", "Post A"]]);
    const feed = feedData([
      entry("in-reply-to", P, { "wm-id": 1, "wm-received": at(5), author: { name: "R" } }),
      entry("like-of", P, { "wm-id": 2, "wm-received": at(4), author: { name: "L" } }),
      entry("like-of", P, { "wm-id": 3, "wm-received": at(9), author: { name: "Me", url: "https://cbra.info/" } }),
    ], config, titles, NOW);
    expect(feed.generatedAt).toBe(NOW.toISOString());
    expect(feed.counts).toEqual({ total: 3, replies: 1, likes: 2, reposts: 0, mentions: 0 });
    expect(feed.latest).toBe(at(5));
    expect(feed.entries.map((e) => [e.id, e.author, e.action, e.post])).toEqual([[1, "R", "replied on", "Post A"], [2, "L", "liked", "Post A"]]);
    expect(feed.latestComment).toBe(at(5));
    expect(feed.comments[0]).toMatchObject({ id: 1, author: "R", post: "Post A", url: expect.stringContaining("https://x.example/") });
  });
});

describe("feed contract with the webmentions service", () => {
  it("produces what contract/app-feed.example.json shows, which the service's Feed struct reads", () => {
    const card = (name: string, extra = {}) => ({ name, url: "https://x.example/", photo: null, ...extra });
    const feed = feedData([
      entry("in-reply-to", P, { "wm-id": 1, "wm-received": at(5), author: card("Rae"), url: "https://x.example/r1" }),
      entry("like-of", P, { "wm-id": 2, "wm-received": at(4), author: card("Lou") }),
      entry("like-of", P, { "wm-id": 3, "wm-received": at(9), author: card("Me", { url: "https://cbra.info/" }) }),
    ], config, new Map([["a", "Post A"]]), NOW);
    const example = JSON.parse(readFileSync(join(import.meta.dirname, "../../../contract/app-feed.example.json"), "utf8"));
    expect(JSON.parse(JSON.stringify(feed))).toEqual(example);
  });
});

// ---- the page ----
const PASSWORD = "correct horse battery staple";
let router: { restore(): void } | null = null;
afterEach(() => { router?.restore(); router = null; });

function setup(entries: unknown[] | "down", opts: { config?: Record<string, unknown>; posts?: unknown[]; older?: unknown[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "app-activity-"));
  writeFileSync(join(dir, "posts.json"), JSON.stringify(opts.posts ?? []));
  const local = makeLocal({ config: { appPassword: PASSWORD, appName: "Test Inbox", pushUrl: null, postsUrl: join(dir, "posts.json"), webmentionsPublicUrl: "https://wm.example", alsoMine: ["cbra.info"], ...opts.config } });
  const app = buildApp(local.federation, local.data);
  let calls = 0;
  let mode: "up" | "down" = entries === "down" ? "down" : "up";
  router = installFetchRouter({
    "wm.example": async req => {
      calls++;
      if (mode === "down") return new Response("no", { status: 502 });
      if (new URL(req.url).searchParams.has("cursor")) return Response.json({ children: opts.older });
      return Response.json({ children: entries }, opts.older ? { headers: { Link: '<?cursor=older>; rel="next"' } } : {});
    },
  });
  const get = async (path: string) => {
    const login = await app.request(`${LOCAL}/app/login`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ password: PASSWORD }) });
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    return app.request(`${LOCAL}${path}`, { headers: { cookie } });
  };
  return { app, get, calls: () => calls, down: () => { mode = "down"; } };
}
const doc = (html: string) => parseHTML(html).document as unknown as Document;
const recent = new Date().toISOString();

describe("the Activity tab", () => {
  it("pages older activity behind authentication and includes it in totals", async () => {
    const t = setup([entry("like-of", P, { "wm-received": recent })], {
      older: [entry("in-reply-to", P, { "wm-received": "2020-01-01T12:00:00Z", content: { text: "<script>old()</script>" } })],
    });
    const path = "/app/api/activity?cursor=older";
    expect((await t.app.request(LOCAL + path)).status).toBe(401);
    const panel = doc(await (await t.get("/app/")).text());
    expect(panel.querySelector("#wm-more")?.getAttribute("data-cursor")).toBe("older");
    expect(panel.querySelector("#wm-pages article")).toBeNull();
    const page = await (await t.get(path)).json();
    expect(page.next).toBeNull();
    expect(page.html).toContain("2020-01-01");
    expect(page.html).not.toContain("<script>");
    expect((await (await t.get("/app/feed.json")).json()).counts).toMatchObject({ total: 2, replies: 1, likes: 1 });
    t.down();
    expect((await t.get(path)).status).toBe(503);
  });

  it("lists comments with the post's title and reactions with avatars", async () => {
    const t = setup([
      entry("in-reply-to", P, { "wm-received": recent, author: { name: "Rae", url: "https://rae.example/", photo: "https://rae.example/p.png" }, url: "https://rae.example/r1" }),
      entry("like-of", P, { "wm-received": recent, author: { name: "Lou", photo: "https://wm.example/avatars/lou" } }),
    ], { posts: [{ slug: "a", url: P, type: "post", title: "Post A", summary: null, html: "<p>x</p>", images: [], tags: [], published: "2026-10-01T10:00:00Z", in_reply_to: null }] });
    const res = await t.get("/app/");
    const d = doc(await res.text());
    const panel = d.querySelector("#webmentions")!;
    expect(panel.querySelector("h1")!.textContent).toBe("Activity");
    const article = panel.querySelector("article[data-received]")!;
    expect(article.textContent).toContain("Rae");
    expect(article.textContent).toContain("replied on");
    expect(article.querySelector(`a[href="${P}"]`)!.textContent).toBe("Post A");
    expect(article.querySelector(`a[href="https://rae.example/r1"]`)).not.toBeNull();
    expect(article.querySelector("blockquote")!.textContent).toContain("Hello");
    const reactions = panel.querySelector("p.meta[data-received]:not(:first-of-type)") ?? [...panel.querySelectorAll("p.meta[data-received]")][0];
    expect(reactions.textContent).toContain("♥");
    expect(panel.querySelector('img[alt="Lou"]')!.getAttribute("src")).toBe("https://wm.example/avatars/lou");
    expect(panel.querySelector("#wm-new-banner")).not.toBeNull();
  });

  it("falls back to a label from the slug when the post has no title", async () => {
    const t = setup([entry("in-reply-to", `${LOCAL}/posts/2026-10-01-14-05-00-weve-overloaded-ci/`, { "wm-received": recent })]);
    const text = doc(await (await t.get("/app/")).text()).querySelector("#webmentions article")!.textContent;
    expect(text).toContain("weve overloaded ci");
  });

  it("shows the push button only when PUSH_URL is set", async () => {
    const off = doc(await (await setup([]).get("/app/")).text());
    expect(off.querySelector("#wm-enable-push")).toBeNull();
    const on = doc(await (await setup([], { config: { pushUrl: "https://push.example" } }).get("/app/")).text());
    expect(on.querySelector("#wm-enable-push")).not.toBeNull();
  });

  it("says Not configured without WEBMENTIONS_PUBLIC_URL", async () => {
    const t = setup([], { config: { webmentionsPublicUrl: null } });
    expect(doc(await (await t.get("/app/")).text()).querySelector("#webmentions")!.textContent).toContain("Not configured");
    expect(t.calls()).toBe(0);
  });

  it("says Activity unavailable when the service is down and nothing is cached, and the page still renders", async () => {
    const t = setup("down");
    const res = await t.get("/app/");
    expect(res.status).toBe(200);
    expect(doc(await res.text()).querySelector("#webmentions")!.textContent).toContain("Activity unavailable");
    expect((await t.get("/app/feed.json")).status).toBe(503);
  });

  it("shows stale data with a notice", () => {
    const html = ActivityTab({
      snapshot: { entries: [entry("in-reply-to", P, { "wm-received": recent })], fetchedAt: new Date(), stale: true },
      titles: new Map(), config, ctx: { appPath: "/app", appName: "X", timeZone: "UTC" },
    }).toString();
    expect(html).toContain("did not answer");
    expect(html).toContain("<article");
  });

  it("serves feed.json behind the session, from the same data", async () => {
    const t = setup([entry("in-reply-to", P, { "wm-received": recent, author: { name: "Rae" } })]);
    expect((await t.app.request(`${LOCAL}/app/feed.json`)).status).not.toBe(200);
    const res = await t.get("/app/feed.json");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const feed = await res.json() as { counts: { replies: number }; entries: { author: string }[] };
    expect(feed.counts.replies).toBe(1);
    expect(feed.entries[0].author).toBe("Rae");
  });

  it("lets the webmentions service read feed.json with INTERNAL_TOKEN, and nothing else", async () => {
    const t = setup([entry("in-reply-to", P, { "wm-received": recent })]);
    const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });
    const ok = await t.app.request(`${LOCAL}/app/feed.json`, bearer("t"));
    expect(ok.status).toBe(200);
    expect((await ok.json() as { counts: { replies: number } }).counts.replies).toBe(1);
    for (const init of [bearer("wrong"), {}, { headers: { authorization: "t" } }]) {
      expect((await t.app.request(`${LOCAL}/app/feed.json`, init)).status).toBe(302);
    }
    expect((await t.app.request(`${LOCAL}/app/feed.json`, { method: "POST", ...bearer("t") })).status).not.toBe(200);
    expect((await t.app.request(`${LOCAL}/app/api/stars`, bearer("t"))).status).toBe(401);
    expect((await t.app.request(`${LOCAL}/app/`, bearer("t"))).status).toBe(302);
  });

  it("renders hostile webmentions inert, and never as the site's own", async () => {
    const o = `${LOCAL}/posts/a`;
    const t = setup([
      "not an entry", 42, null, [],
      entry("in-reply-to", o, { url: "javascript:alert(1)", "wm-received": recent }),
      entry("in-reply-to", "javascript:alert(1)", { "wm-received": recent }),
      entry("in-reply-to", o, { published: 5, "wm-received": "whenever" }),
      entry("in-reply-to", o, { "wm-received": null }),
      entry("hug-of", o, { "wm-received": recent, author: { name: "Hugger" } }),
      entry("in-reply-to", o, { url: null, author: { name: "NoUrl" }, "wm-received": recent }),
      entry("in-reply-to", o, { published: "yesterday", author: { name: "Yesterday" }, "wm-received": recent }),
      entry("in-reply-to", o, { author: null, content: "plain text", "wm-received": recent }),
      entry("in-reply-to", o, { author: { name: "Tracked", photo: "https://tracker.example/p.gif" }, "wm-received": recent }),
      ...["https://stephanhagemann.com.evil.example/", "https://twitter.com/shageman_fake", "https://cbra.info.attacker.example/"]
        .map((u) => entry("like-of", o, { author: { name: "LikeSpoofer", url: u }, "wm-received": recent })),
      entry("in-reply-to", o, { author: "Just A Name", "wm-received": recent }),
      entry("in-reply-to", o, { author: ["array"], content: ["array"], "wm-received": recent }),
      entry("in-reply-to", o, { author: { name: { nested: true }, url: "javascript:alert(1)", photo: "javascript:alert(1)" }, "wm-received": recent }),
      entry("in-reply-to", o, { content: { html: "<script>alert(1)</script><img src=x onerror=alert(1)><a href=\"javascript:alert(1)\">x</a>Hi", text: "Hi" }, "wm-received": recent }),
      entry("in-reply-to", o, { author: { name: "N".repeat(100_000) }, "wm-received": recent }),
      entry("like-of", o, { author: "Liker", url: "javascript:alert(1)", "wm-received": recent }),
      entry("repost-of", o, { author: { photo: "javascript:alert(1)" }, "wm-received": recent }),
      entry("like-of", o, { author: 7, "wm-received": recent }),
      ...["https://stephanhagemann.com.evil.example/", "https://twitter.com/shageman_fake", "https://cbra.info.attacker.example/"]
        .map((u) => entry("in-reply-to", o, { author: { name: "Spoofer", url: u }, "wm-received": recent })),
      entry("in-reply-to", o, { author: { name: "Real Me", url: "https://cbra.info/" }, "wm-received": recent }),
    ]);
    const html = await (await t.get("/app/")).text();
    const panel = html.slice(html.indexOf('id="webmentions"'), html.indexOf('id="following"'));
    expect(panel).not.toContain("javascript:");
    expect(panel).not.toMatch(/<script|onerror=/i);
    expect(panel).not.toContain("tracker.example");
    expect(panel).not.toContain("Hugger");
    for (const name of ["Spoofer", "LikeSpoofer", "NoUrl", "Yesterday", "Tracked"]) expect(panel).toContain(name);
    expect(panel).toContain("plain text");
    expect(panel).toContain("Anonymous");
    expect(panel).not.toContain("Real Me");
    expect(panel).toContain("Hi");
    expect(panel).not.toContain("<a href=\"javascript");
    const feed = await (await t.get("/app/feed.json")).text();
    expect(feed).not.toContain("Hugger");
    expect(feed).not.toContain("tracker.example");
    expect(feed).not.toContain("Real Me");
  });
});
