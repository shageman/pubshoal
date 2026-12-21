import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

export interface SitePost {
  slug: string;
  url: string;
  type: string;
  title: string | null;
  summary: string | null;
  html: string;
  images: { url: string; alt: string | null }[];
  tags: { name: string; url: string }[];
  published: string;
  in_reply_to: string | null;
}

export interface SiteProfile {
  name: string;
  bio: string;
  photo: string | null;
  banner: string | null;
  url: string;
  links: { name: string; url: string }[];
}

export interface UpcomingPost { slug: string; title: string; scheduled: string; previewUrl: string; url: string; inReplyTo: string | null }

const isStr = (v: unknown): v is string => typeof v === "string";
const optStr = (v: unknown): string | null => (isStr(v) ? v : null);
const rec = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** The build's posts.json, or null when it is not a list of well-formed posts. */
export function parsePosts(json: unknown): SitePost[] | null {
  if (!Array.isArray(json)) return null;
  const posts: SitePost[] = [];
  for (const item of json) {
    const o = rec(item);
    if (!o || !isStr(o.slug) || !isStr(o.url) || !isStr(o.html) || !isStr(o.published)) return null;
    posts.push({
      slug: o.slug,
      url: o.url,
      type: optStr(o.type) ?? "post",
      title: optStr(o.title),
      summary: optStr(o.summary),
      html: o.html,
      images: (Array.isArray(o.images) ? o.images : []).map(rec).filter((i) => i && isStr(i.url))
        .map((i) => ({ url: i!.url as string, alt: optStr(i!.alt) })),
      tags: (Array.isArray(o.tags) ? o.tags : []).map(rec).filter((t) => t && isStr(t.name) && isStr(t.url))
        .map((t) => ({ name: t!.name as string, url: t!.url as string })),
      published: o.published,
      in_reply_to: optStr(o.in_reply_to),
    });
  }
  return posts;
}

export function parseProfile(json: unknown): SiteProfile | null {
  const o = rec(json);
  if (!o || !isStr(o.name) || !isStr(o.url)) return null;
  return {
    name: o.name,
    bio: optStr(o.bio) ?? "",
    photo: optStr(o.photo),
    banner: optStr(o.banner),
    url: o.url,
    links: (Array.isArray(o.links) ? o.links : []).map(rec).filter((l) => l && isStr(l.name) && isStr(l.url))
      .map((l) => ({ name: l!.name as string, url: l!.url as string })),
  };
}

/** The build's optional upcoming.json (scheduled posts), or null when it is not a list of well-formed entries. */
export function parseUpcoming(json: unknown): UpcomingPost[] | null {
  if (!Array.isArray(json)) return null;
  const out: UpcomingPost[] = [];
  for (const item of json) {
    const o = rec(item);
    if (!o || !isStr(o.slug) || !isStr(o.title) || !isStr(o.scheduled) || !isStr(o.preview_url) || !isStr(o.url)) return null;
    out.push({ slug: o.slug, title: o.title, scheduled: o.scheduled, previewUrl: o.preview_url, url: o.url, inReplyTo: optStr(o.in_reply_to) });
  }
  return out;
}

export function kindFor(type: string): "note" | "article" {
  return type === "article" ? "article" : "note";
}

/** Changes to a post's content mean an Update; its date alone does not. */
export function postHash(post: SitePost): string {
  const { published: _published, ...content } = post;
  return createHash("sha256").update(JSON.stringify(content)).digest("hex");
}

export interface LoadOptions { timeoutMs?: number; maxBytes?: number }

async function boundedText(res: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(res.headers.get("content-length"));
  if (declared > maxBytes || !res.body) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) { await reader.cancel(); return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * A JSON file of the site build, which is private. A path is read from disk; a URL is fetched with
 * the bearer token, uncached, without following redirects, within 10 s and 20 MB. Null when missing, refused, too big or unreadable.
 * Never logs the token.
 */
export async function loadJson(source: string, token: string | null, opts: LoadOptions = {}): Promise<unknown | null> {
  try {
    if (!/^https?:\/\//.test(source)) return JSON.parse(await readFile(source, "utf8"));
    const res = await fetch(source, {
      headers: { accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
    if (!res.ok) return null;
    const text = await boundedText(res, opts.maxBytes ?? 20 * 1024 * 1024);
    return text === null ? null : JSON.parse(text);
  } catch {
    return null;
  }
}
