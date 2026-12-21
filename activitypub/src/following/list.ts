import type { Network } from "./store.ts";

export interface FollowEntry { handle: string; network: Network }

const LABEL = /^[a-z0-9_.-]+$/;
const HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/**
 * `@user@host` (leading `@` optional) is a fediverse account; a bare domain-like handle is a
 * Bluesky handle. Handles are lowercased so a cosmetic edit of the list is not an unfollow.
 */
export function normalizeHandle(raw: string): FollowEntry | null {
  const h = raw.trim().toLowerCase().replace(/^@/, "");
  const parts = h.split("@");
  if (parts.length === 2 && LABEL.test(parts[0]) && HOST.test(parts[1])) return { handle: `@${h}`, network: "fediverse" };
  if (parts.length === 1 && HOST.test(h)) return { handle: h, network: "bluesky" };
  return null;
}

/** One entry of the build's following.json: a current follow, or (`past`) one that was ended and is kept as history. */
export interface ListEntry { handle: string; network: Network; past: boolean; followed: string | null; unfollowed: string | null }

/** A calendar date (`2026-10-09`) or an ISO date-time, and a real one. */
export function isListDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})(T.+(?:Z|[+-]\d{2}:\d{2}))?$/i.exec(value);
  if (!m || Number.isNaN(Date.parse(value))) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

/**
 * The build's following.json in full, or null when it is not a list of valid entries (then nothing changes, and
 * the app says so). An entry has a valid `handle` and optionally `following` (boolean, default true) and
 * `followed` / `unfollowed` (dates). A second current entry for a handle is ignored; past entries may repeat.
 */
export function parseFollowList(json: unknown): ListEntry[] | null {
  if (!Array.isArray(json)) return null;
  const out: ListEntry[] = [];
  const current = new Set<string>();
  for (const item of json) {
    if (!item || typeof item !== "object") return null;
    const raw = item as { handle?: unknown; following?: unknown; followed?: unknown; unfollowed?: unknown };
    if (typeof raw.handle !== "string") return null;
    const parsed = normalizeHandle(raw.handle);
    if (!parsed) return null;
    if (raw.following !== undefined && typeof raw.following !== "boolean") return null;
    for (const d of [raw.followed, raw.unfollowed]) if (d !== undefined && !isListDate(d)) return null;
    const past = raw.following === false;
    if (!past) {
      if (current.has(parsed.handle)) continue;
      current.add(parsed.handle);
    }
    out.push({ ...parsed, past, followed: (raw.followed as string | undefined) ?? null, unfollowed: (raw.unfollowed as string | undefined) ?? null });
  }
  return out;
}

/** The accounts to follow right now: `following: false` entries count as absent. Null when the file is invalid. */
export function parseFollowing(json: unknown): FollowEntry[] | null {
  const list = parseFollowList(json);
  return list && list.filter((e) => !e.past).map(({ handle, network }) => ({ handle, network }));
}
