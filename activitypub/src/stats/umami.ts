import { Temporal } from "temporal-polyfill";
import { postSlugOf } from "../webmentions.ts";
import type { Config } from "../config.ts";
import type { Stats } from "./index.ts";

const DAYS = 30;
const LIMIT = 1000;
const PARALLEL = 8;
const OVERALL_TIMEOUT_MS = 20_000;

type UmamiConfig = Pick<Config, "siteUrl" | "postPath" | "timeZone" | "umami">;
export interface UmamiOptions { now?: Date; fetch?: (url: string, init: RequestInit) => Promise<Response> }

/** The calendar days (in `timeZone`), the last one today, each with its first and last millisecond. */
export function dayWindows(now: Date, timeZone: string): { date: string; start: number; end: number }[] {
  const today = Temporal.Instant.fromEpochMilliseconds(now.getTime()).toZonedDateTimeISO(timeZone).toPlainDate();
  return Array.from({ length: DAYS }, (_, i) => {
    const date = today.subtract({ days: DAYS - 1 - i });
    const start = date.toZonedDateTime(timeZone).epochMilliseconds;
    return { date: date.toString(), start, end: date.add({ days: 1 }).toZonedDateTime(timeZone).epochMilliseconds - 1 };
  });
}

async function metrics(config: UmamiConfig, startAt: number, endAt: number, signal: AbortSignal, doFetch: NonNullable<UmamiOptions["fetch"]>): Promise<unknown[]> {
  const { url, websiteId, apiKey } = config.umami!;
  const query = new URLSearchParams({ type: "path", limit: String(LIMIT), startAt: String(startAt), endAt: String(endAt) });
  const res = await doFetch(`${url}/api/websites/${encodeURIComponent(websiteId)}/metrics?${query}`, {
    headers: { accept: "application/json", authorization: `Bearer ${apiKey}` }, cache: "no-store", redirect: "error", signal,
  });
  // Umami answers 401 both for a bad key and for a user who cannot see the website.
  if (res.status === 401) throw new Error("Umami answered 401: the key was rejected, or its user cannot see the website");
  if (!res.ok) throw new Error(`Umami answered ${res.status}`);
  const rows: unknown = await res.json();
  if (!Array.isArray(rows)) throw new Error("Umami's metrics are not a list");
  return rows;
}

/** Views per slug of one answer, duplicate paths of a post added up; paths that are not posts are left out. */
function viewsBySlug(rows: unknown[], config: UmamiConfig): Map<string, number> {
  const views = new Map<string, number>();
  for (const row of rows) {
    const r = row as { x?: unknown; y?: unknown } | null;
    if (!r || typeof r.x !== "string" || typeof r.y !== "number" || !Number.isInteger(r.y)) continue;
    const path = r.x.replace(/[?#].*$/s, "");
    const slug = postSlugOf(`${config.siteUrl}${path.startsWith("/") ? path : `/${path}`}`, config);
    if (slug) views.set(slug, (views.get(slug) ?? 0) + r.y);
  }
  return views;
}

/** All-time totals and one count per day of the last 30 (in TIMEZONE): 31 requests of every path each. Throws on any failure; never puts the key in a message. */
export async function fetchUmamiStats(config: UmamiConfig, opts: UmamiOptions = {}): Promise<Stats> {
  const doFetch = opts.fetch ?? ((u, i) => fetch(u, i));
  const now = opts.now ?? new Date();
  const signal = AbortSignal.timeout(OVERALL_TIMEOUT_MS);
  const windows = dayWindows(now, config.timeZone);
  const ranges: [number, number][] = [[0, now.getTime()], ...windows.map((w): [number, number] => [w.start, w.end])];
  const results: Map<string, number>[] = [];
  for (let i = 0; i < ranges.length; i += PARALLEL) {
    results.push(...await Promise.all(ranges.slice(i, i + PARALLEL).map(async ([a, b]) => viewsBySlug(await metrics(config, a, b, signal, doFetch), config))));
  }
  const [totals, ...daily] = results;
  const slugs = new Set([...totals.keys(), ...daily.flatMap((d) => [...d.keys()])]);
  const posts: Stats["posts"] = {};
  for (const slug of [...slugs].sort()) posts[slug] = { total: totals.get(slug) ?? 0, daily: daily.map((d) => d.get(slug) ?? 0) };
  return { days: windows.map((w) => w.date), posts };
}
