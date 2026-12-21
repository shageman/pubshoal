import { loadJson } from "../site.ts";
import type { Stats } from "./index.ts";

const rec = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

/**
 * The contract's stats.json: null when it is not one. A post whose daily list is not exactly one count per day is ignored,
 * the rest are kept.
 */
export function parseStats(json: unknown): Stats | null {
  const o = rec(json);
  if (!o || !Array.isArray(o.days) || !o.days.every((d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)) || !rec(o.posts)) return null;
  const days = o.days as string[];
  const posts: Stats["posts"] = {};
  for (const [slug, v] of Object.entries(o.posts as Record<string, unknown>)) {
    const p = rec(v);
    if (p && isCount(p.total) && Array.isArray(p.daily) && p.daily.length === days.length && p.daily.every(isCount)) posts[slug] = { total: p.total, daily: p.daily };
  }
  return { days, posts };
}

/** Reads the stats file (a path, or a URL, which gets the site files' token only when it is under them); throws when unreadable or not stats. */
export async function fetchFileStats(path: string, siteFiles: string, token: string | null): Promise<Stats> {
  const stats = parseStats(await loadJson(path, path.startsWith(`${siteFiles}/`) ? token : null));
  if (!stats) throw new Error("the stats file is missing or not post stats");
  return stats;
}
