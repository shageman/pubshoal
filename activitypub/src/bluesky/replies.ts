import type { BlueskyClient, ReplyRef, StrongRef } from "./client.ts";

const RKEY = "[A-Za-z0-9._:~-]+";

/** The author and record key of a Bluesky post link, or null for anything else. */
export function parseBlueskyPostUrl(raw: string): { actor: string; rkey: string } | null {
  const at = new RegExp(`^at://([^/]+)/app\\.bsky\\.feed\\.post/(${RKEY})$`).exec(raw);
  if (at) return { actor: at[1], rkey: at[2] };
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.hostname.replace(/^www\./, "") !== "bsky.app") return null;
  const m = new RegExp(`^/profile/([^/]+)/post/(${RKEY})/?$`).exec(url.pathname);
  if (!m) return null;
  try { return { actor: decodeURIComponent(m[1]), rkey: m[2] }; } catch { return null; }
}

const strongRef = (v: unknown): StrongRef | null => {
  const o = v as { uri?: unknown; cid?: unknown } | null;
  return o && typeof o.uri === "string" && typeof o.cid === "string" ? { uri: o.uri, cid: o.cid } : null;
};

export type ReplyResolution = { ref: ReplyRef } | { skip: "not-bluesky" | "missing" };

/** Like Bridgy Fed: a reply goes to Bluesky only when its parent is a Bluesky post. Lookup errors throw. */
export async function resolveReplyRef(client: BlueskyClient, raw: string): Promise<ReplyResolution> {
  const parsed = parseBlueskyPostUrl(raw);
  if (!parsed) return { skip: "not-bluesky" };
  const did = parsed.actor.startsWith("did:") ? parsed.actor : await client.resolveHandle(parsed.actor);
  if (!did) return { skip: "missing" };
  const [view] = await client.getPosts([`at://${did}/app.bsky.feed.post/${parsed.rkey}`]);
  if (!view) return { skip: "missing" };
  const parent = { uri: view.uri, cid: view.cid };
  const root = strongRef((view.record.reply as { root?: unknown } | undefined)?.root) ?? parent;
  return { ref: { root, parent } };
}
