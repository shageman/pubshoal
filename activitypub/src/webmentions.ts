import { DatabaseSync } from "node:sqlite";
import type { Config } from "./config.ts";
import { formatDateTime, formatPlainDate } from "./app/format.ts";
import { normalizeUrl } from "./objects.ts";
import { webUrl } from "./app/sanitize.tsx";

/** The webmentions service's `?format=jf2` entry, cut down to what the Activity tab reads and made safe to read. */
export interface Jf2Card { name: string | null; url: string | null; photo: string | null }
export interface Jf2Entry {
  "wm-id": number | string | null;
  "wm-property": string;
  "wm-target": string;
  "wm-received": string;
  author: Jf2Card | null;
  content: { html?: string; text?: string } | null;
  url: string | null;
  published: string | null;
}

export type ActivityRow =
  | { comment: Jf2Entry }
  | { targetUrl: string; likes: Jf2Entry[]; reposts: Jf2Entry[]; received: string };

type Mine = Pick<Config, "siteUrl" | "alsoMine">;
type Targets = Pick<Config, "siteUrl" | "postPath" | "timeZone">;

const DAY = 86_400_000;
const WINDOW_DAYS = 30;
const MAX_TEXT = 300;
const rec = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown, max = 2000): string | null => (typeof v === "string" ? v.slice(0, max) : null);

const PROPERTIES = ["in-reply-to", "like-of", "repost-of", "bookmark-of", "mention-of"];

/** A time as UTC ISO (`…Z`), or null when it is not one the page can sort and show (years 1990 to 2200). */
function isoTime(value: unknown): string | null {
  const text = str(value, 64)?.trim();
  if (!text) return null;
  const t = new Date(text);
  const year = t.getUTCFullYear();
  return Number.isNaN(t.getTime()) || year < 1990 || year > 2200 ? null : t.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * The service sends strangers' pages as entries, unsanitised, and anything can be in them. Only what is the right shape is kept:
 * a non-object, or an entry without a known property, an http(s) target and a receive time
 * that parses, is dropped; an author or content of the wrong shape becomes none, no URL survives that is not http(s), and an
 * author's photo only when it is served from `avatarOrigin` (the service keeps a copy of each; a photo anywhere else would let a
 * stranger's server see every visit). `wm-received` becomes UTC ISO.
 */
export function normalizeEntries(raw: unknown, avatarOrigin: string | null = null): Jf2Entry[] {
  if (!Array.isArray(raw)) return [];
  const photo = (v: unknown) => { const u = webUrl(str(v)); return u && avatarOrigin && u.startsWith(`${avatarOrigin}/`) ? u : null; };
  const out: Jf2Entry[] = [];
  for (const item of raw) {
    const o = rec(item);
    if (!o) continue;
    const property = str(o["wm-property"], 50);
    const target = webUrl(str(o["wm-target"], 2000));
    const received = isoTime(o["wm-received"]);
    if (!property || !PROPERTIES.includes(property) || !target || !received) continue;
    const a = rec(o.author);
    const c = rec(o.content);
    const id = o["wm-id"];
    const card = a ? { name: str(a.name, 200), url: webUrl(str(a.url)), photo: photo(a.photo) }
      : typeof o.author === "string" ? (webUrl(o.author) ? { name: null, url: o.author, photo: null } : { name: str(o.author, 200), url: null, photo: null }) : null;
    const html = c ? str(c.html, 20_000) : null;
    const text = c ? str(c.text, 10_000) : typeof o.content === "string" ? str(o.content, 10_000) : null;
    out.push({
      "wm-id": typeof id === "number" || typeof id === "string" ? id : null,
      "wm-property": property,
      "wm-target": target,
      "wm-received": received,
      author: card,
      content: html !== null || text !== null ? { ...(html !== null ? { html } : {}), ...(text !== null ? { text } : {}) } : null,
      url: webUrl(str(o.url)),
      published: str(o.published, 50),
    });
  }
  return out;
}

/** "/posts/x", "/posts/x/", "/posts/x/index.html" and "/posts/x#y" are one post; `config.postPath` is the same everywhere it is used. */
export function canonicalTarget(url: string, _config?: Pick<Config, "siteUrl" | "postPath">): string {
  const bare = url.replace(/\/index\.html(?=$|[?#])/, "");
  return normalizeUrl(bare.replace(/#.*$/, "")) ?? bare.replace(/\/+$/, "");
}

const like = (w: Jf2Entry) => w["wm-property"] === "like-of";
const reshare = (w: Jf2Entry) => w["wm-property"] === "mention-of" && (w.content?.text ?? "").startsWith("Shared a post by ");
const repost = (w: Jf2Entry) => w["wm-property"] === "repost-of" || reshare(w);
const reply = (w: Jf2Entry) => w["wm-property"] === "in-reply-to";
const mention = (w: Jf2Entry) => w["wm-property"] === "mention-of" && !reshare(w);
const comment = (w: Jf2Entry) => reply(w) || mention(w);
const time = (w: Jf2Entry) => { const t = Date.parse(w["wm-received"]); return Number.isNaN(t) ? null : t; };
const newestFirst = (list: Jf2Entry[]) => [...list].sort((a, b) => (time(b) ?? -Infinity) - (time(a) ?? -Infinity));

/** Whether the entry's author is the site's own: https, and by host (and path, for a profile), never by prefix, so look-alike hosts are strangers. */
export function isMine(w: Jf2Entry, config: Mine): boolean {
  let u: URL;
  try { u = new URL(w.author?.url ?? ""); } catch { return false; }
  if (u.protocol !== "https:" || !u.hostname) return false;
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const own = new Set([new URL(config.siteUrl).hostname.toLowerCase().replace(/^www\./, ""), ...config.alsoMine]);
  return own.has(host) || config.alsoMine.includes(`${host}${u.pathname.replace(/\/+$/, "").toLowerCase()}`);
}

/** webmention.rocks sends test webmentions: nothing to answer. */
const isTest = (w: Jf2Entry) => (w.url ?? "").startsWith("https://webmention.rocks/");

/** Comments worth answering, newest first. A comment sent to the homepage and to a post keeps only its post copy, one sent again after an edit only its newest. */
function inbox(entries: Jf2Entry[], config: Mine & Targets): Jf2Entry[] {
  const home = canonicalTarget(`${config.siteUrl}/`, config);
  const onHome = (w: Jf2Entry) => canonicalTarget(w["wm-target"], config) === home;
  const comments = entries.filter((w) => comment(w) && !isMine(w, config) && !isTest(w));
  const onPosts = new Set(comments.filter((w) => !onHome(w) && w.url).map((w) => w.url));
  const seen = new Set<string>();
  return newestFirst(comments.filter((w) => !(onHome(w) && w.url && onPosts.has(w.url)))).filter((w) => {
    const key = `${w.url ?? w["wm-id"]}\n${w["wm-target"]}`;
    return seen.has(key) ? false : (seen.add(key), true);
  });
}

/** What the tab lists, newest first: the inbox plus likes and reposts by others, from the 30 days before the last fetch. */
function timeline(entries: Jf2Entry[], config: Mine & Targets, lastFetched: Date | null): Jf2Entry[] {
  const since = lastFetched === null ? -Infinity : lastFetched.getTime() - WINDOW_DAYS * DAY;
  const reactions = entries.filter((w) => (like(w) || repost(w)) && !isMine(w, config));
  return newestFirst([...inbox(entries, config), ...reactions].filter((w) => (time(w) ?? -Infinity) >= since));
}

/**
 * Newest first: each comment to answer, and between two comments one row of likes and reposts per post.
 * `lastFetched` is when the entries were fetched; null selects all dates on a cursor page.
 */
export function activityRows(entries: Jf2Entry[], config: Mine & Targets, lastFetched: Date | null = new Date()): ActivityRow[] {
  const rows: ActivityRow[] = [];
  let run: Jf2Entry[] = [];
  const flush = () => {
    const byTarget = new Map<string, Jf2Entry[]>();
    for (const w of run) {
      const key = canonicalTarget(w["wm-target"], config);
      byTarget.set(key, [...(byTarget.get(key) ?? []), w]);
    }
    for (const [targetUrl, wms] of byTarget) {
      rows.push({
        targetUrl, likes: wms.filter(like), reposts: wms.filter(repost),
        received: wms.map((w) => w["wm-received"]).reduce((a, b) => ((time({ "wm-received": b } as Jf2Entry) ?? 0) > (time({ "wm-received": a } as Jf2Entry) ?? 0) ? b : a)),
      });
    }
    run = [];
  };
  for (const w of timeline(entries, config, lastFetched)) {
    if (comment(w)) { flush(); rows.push({ comment: w }); } else run.push(w);
  }
  flush();
  return rows;
}

/** The slug of a post's URL (any form of it) by `postPath`, or null when it is not on the site or not a post. */
export function postSlugOf(url: string, config: Targets): string | null {
  const site = normalizeUrl(config.siteUrl);
  const canonical = canonicalTarget(url, config);
  if (!site || !canonical.startsWith(site) || !/^[/?#]/.test(canonical.slice(site.length))) return null;
  return postPattern(config.postPath).exec(canonical.slice(site.length))?.[1] ?? null;
}

const postPattern = (postPath: string) => new RegExp(`^${postPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace("\\{slug\\}", "([^/]+)")}$`);

export interface Engagement { likes: number; reposts: number; replies: number }

/** Likes, reposts and replies per post slug, by others and without test mentions, each one once even when sent to /posts/x and /posts/x/. */
export function engagement(entries: Jf2Entry[], config: Mine & Targets): Record<string, Engagement> {
  const bySlug = new Map<string, Jf2Entry[]>();
  for (const w of entries) {
    if (isMine(w, config) || isTest(w)) continue;
    const slug = postSlugOf(w["wm-target"], config);
    if (slug) bySlug.set(slug, [...(bySlug.get(slug) ?? []), w]);
  }
  const out: Record<string, Engagement> = {};
  for (const [slug, list] of bySlug) {
    const seen = new Set<string>();
    const unique = list.filter((w) => {
      const key = `${w.url ?? w["wm-id"]}\n${w["wm-property"]}`;
      return seen.has(key) ? false : (seen.add(key), true);
    });
    out[slug] = { likes: unique.filter(like).length, reposts: unique.filter(repost).length, replies: unique.filter((w) => reply(w) || mention(w)).length };
  }
  return out;
}

/** The slug of the post a target URL is, by `postPath`, else the last path segment; "Home" for the site's front page. */
export function targetLabel(target: string, titles: ReadonlyMap<string, string>, config: Targets): string {
  const site = normalizeUrl(config.siteUrl);
  const canonical = canonicalTarget(target, config);
  const path = site && canonical.startsWith(site) && /^(?:[/?#]|$)/.test(canonical.slice(site.length)) ? canonical.slice(site.length) : canonical;
  if (path === "" || path === "/") return "Home";
  const slug = postPattern(config.postPath).exec(path)?.[1] ?? path.split("/").pop() ?? "";
  const title = titles.get(slug);
  if (title) return title;
  const cleaned = slug.replace(/^\d{4}-\d{2}-\d{2}(-\d{2}-\d{2}-\d{2})?-?/, "").replace(/-/g, " ").trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:-(\d{2})-(\d{2})-(\d{2}))?/.exec(slug);
  if (m) {
    const stamp = m[4] ? formatDateTime(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`, config.timeZone) : formatPlainDate(`${m[1]}-${m[2]}-${m[3]}`);
    return cleaned ? `${cleaned} · ${stamp}` : `note from ${stamp}`;
  }
  return cleaned || path;
}

export interface Feed {
  generatedAt: string;
  counts: { total: number; replies: number; likes: number; reposts: number; mentions: number };
  latest: string | null;
  entries: { id: Jf2Entry["wm-id"]; author: string; action: string; received: string; post: string }[];
  latestComment: string | null;
  comments: { id: Jf2Entry["wm-id"]; author: string; received: string; post: string; url: string | null }[];
}

const latestOf = (list: Jf2Entry[]) => list.map((w) => w["wm-received"]).filter((r) => time({ "wm-received": r } as Jf2Entry) !== null)
  .reduce<string | null>((a, b) => (a === null || Date.parse(b) > Date.parse(a) ? b : a), null);

/** The summary pwa.js and the service worker poll for the unread count (and the push service reads): counts over everything, the rest from the tab's own entries. */
export function feedData(entries: Jf2Entry[], config: Mine & Targets, titles: ReadonlyMap<string, string>, lastFetched: Date): Feed {
  const listed = timeline(entries, config, lastFetched);
  const comments = inbox(entries, config);
  const label = (w: Jf2Entry) => targetLabel(w["wm-target"], titles, config);
  return {
    generatedAt: lastFetched.toISOString(),
    counts: {
      total: entries.length, replies: entries.filter(reply).length, likes: entries.filter(like).length,
      reposts: entries.filter(repost).length, mentions: entries.filter(mention).length,
    },
    latest: latestOf(listed),
    entries: listed.map((w) => ({
      id: w["wm-id"], author: w.author?.name || "Anonymous",
      action: like(w) ? "liked" : repost(w) ? "reposted" : mention(w) ? "mentioned you on" : "replied on",
      received: w["wm-received"], post: label(w),
    })),
    latestComment: latestOf(comments),
    comments: comments.slice(0, 100).map((w) => ({ id: w["wm-id"], author: w.author?.name || "Anonymous", received: w["wm-received"], post: label(w), url: w.url })),
  };
}

export interface Snapshot<T = Jf2Entry[]> { entries: T; fetchedAt: Date; stale: boolean }
export interface CacheOptions { name?: string; fetch?: (url: string, init: RequestInit) => Promise<Response>; now?: () => Date; ttlMs?: number; retryMs?: number }

/** `GET /webmentions?format=jf2` of the service; throws when it does not answer with `{children: [...]}`. */
export interface MentionPage { entries: Jf2Entry[]; next: string | null; revision: string | null }

export async function fetchPage(baseUrl: string, cursor = "", doFetch: NonNullable<CacheOptions["fetch"]> = fetch): Promise<MentionPage> {
  const query = new URLSearchParams({ format: "jf2", limit: "50" });
  if (cursor) query.set("cursor", cursor);
  const res = await doFetch(`${baseUrl}/webmentions?${query}`, {
    headers: { accept: "application/json" }, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`webmentions answered ${res.status}`);
  const body = rec(await res.json());
  if (!body || !Array.isArray(body.children)) throw new Error("webmentions answered an unexpected body");
  const link = res.headers.get("link");
  // Only take the opaque cursor. Never fetch a URL supplied by the remote service.
  const next = link && new URL(link.match(/^<([^>]+)>; rel="next"$/)?.[1] ?? "", baseUrl).searchParams.get("cursor");
  if (link && (!next || !/^[a-zA-Z0-9_-]{1,512}$/.test(next) || next === cursor)) throw new Error("Invalid continuation");
  return { entries: normalizeEntries(body.children, new URL(baseUrl).origin), next, revision: res.headers.get("x-mentions-revision") };
}

/**
 * Stale-while-revalidate: with a good value cached, `get` answers it at once (marked stale only when the last refresh failed)
 * and, once it is older than the TTL, refreshes in the background, one load at a time and not again for a few seconds after a
 * failure. Only with nothing cached does a request wait (as long as `load` takes, which should be bounded); a failure then answers null.
 */
export class SwrCache<T> {
  private good: { value: T; fetchedAt: Date } | null = null;
  private failedAt: number | null = null;
  private warned = false;
  private inflight: Promise<void> | null = null;
  private readonly now: () => Date;
  private readonly ttl: number;
  private readonly retry: number;
  private readonly name: string;

  constructor(private readonly load: () => Promise<T>, opts: Pick<CacheOptions, "name" | "now" | "ttlMs" | "retryMs"> = {}) {
    this.name = opts.name ?? "cache";
    this.now = opts.now ?? (() => new Date());
    this.ttl = opts.ttlMs ?? 60_000;
    this.retry = opts.retryMs ?? 10_000;
  }

  private refresh(): Promise<void> {
    this.inflight ??= this.load().then(
      (value) => {
        this.good = { value, fetchedAt: this.now() };
        this.failedAt = null;
        if (this.warned) { this.warned = false; console.log(`${this.name}: refresh works again`); }
      },
      (error: unknown) => {
        this.failedAt = this.now().getTime();
        // Once per failure streak, and only the message: loaders keep URLs with credentials and tokens out of it.
        if (!this.warned) { this.warned = true; console.warn(`${this.name}: refresh failed: ${error instanceof Error ? error.message : String(error)}`); }
      },
    ).finally(() => { this.inflight = null; });
    return this.inflight;
  }

  /**
   * Never waits: the cached value (null when there is none yet), starting a single refresh in the background when there is none or
   * it is older than the TTL (not again for a few seconds after a failure).
   */
  peek(): Snapshot<T> | null {
    const t = this.now().getTime();
    const backoff = this.failedAt !== null && t - this.failedAt < this.retry;
    if ((!this.good || t - this.good.fetchedAt.getTime() >= this.ttl) && !backoff) void this.refresh();
    return this.good ? { entries: this.good.value, fetchedAt: this.good.fetchedAt, stale: this.failedAt !== null } : null;
  }

  async get(): Promise<Snapshot<T> | null> {
    const t = this.now().getTime();
    const backoff = this.failedAt !== null && t - this.failedAt < this.retry;
    if (this.good) {
      if (t - this.good.fetchedAt.getTime() >= this.ttl && !backoff) void this.refresh();
      return { entries: this.good.value, fetchedAt: this.good.fetchedAt, stale: this.failedAt !== null };
    }
    if (!backoff) await this.refresh();
    return this.good ? this.get() : null;
  }
}

/** The activity entries, cached. */
export class WebmentionsCache extends SwrCache<MentionPage> {
  constructor(baseUrl: string, opts: CacheOptions = {}) {
    super(() => fetchPage(baseUrl, "", opts.fetch), { name: "activity", ...opts });
  }
}

/** Keep only the recent feed and per-post totals. SQLite spills the archive-wide
 * deduplication keys to a temporary file, closed even on a failed refresh. */
export async function summarize(first: MentionPage, config: Mine & Targets, load: (cursor: string) => Promise<MentionPage>) {
  const counts = { total: 0, replies: 0, likes: 0, reposts: 0, mentions: 0 };
  const totals: Record<string, Engagement> = Object.create(null);
  const recent: Jf2Entry[] = [];
  const comments: Jf2Entry[] = [];
  const db = new DatabaseSync("");
  try {
    db.exec("BEGIN; CREATE TABLE seen(slug TEXT, source TEXT, property TEXT, PRIMARY KEY(slug,source,property)) WITHOUT ROWID");
    const insert = db.prepare("INSERT OR IGNORE INTO seen VALUES (?, ?, ?)");
    const deadline = Date.now() + 120_000;
    let page = first;
    for (;;) {
      for (const w of page.entries) {
        counts.total++;
        if (reply(w)) counts.replies++;
        if (like(w)) counts.likes++;
        if (repost(w)) counts.reposts++;
        if (mention(w)) counts.mentions++;
        if (isMine(w, config) || isTest(w)) continue;
        // The feed needs only the reshare prefix, never the post body.
        const compact = { ...w, content: reshare(w) ? { text: "Shared a post by " } : null };
        if (recent.length < 1000) recent.push(compact);
        else if (comment(w) && comments.length < 100) comments.push(compact);
        const slug = postSlugOf(w["wm-target"], config);
        if (!slug || !insert.run(slug, String(w.url ?? w["wm-id"]), w["wm-property"]).changes) continue;
        const t = totals[slug] ??= { likes: 0, reposts: 0, replies: 0 };
        if (like(w)) t.likes++;
        if (repost(w)) t.reposts++;
        if (reply(w) || mention(w)) t.replies++;
      }
      if (!page.next) break;
      if (Date.now() >= deadline) throw new Error("activity summary timed out");
      page = await load(page.next);
    }
    return { counts, totals, recent, comments, revision: first.revision };
  } finally {
    db.close();
  }
}
