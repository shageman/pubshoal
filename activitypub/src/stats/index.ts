import type { Config } from "../config.ts";
import { SwrCache } from "../webmentions.ts";
import { fetchFileStats } from "./file.ts";
import { fetchUmamiStats, type UmamiOptions } from "./umami.ts";

/** Views per post: `days` are calendar dates in the configured zone, oldest first, and every post's `daily` has one count per day. */
export interface Stats { days: string[]; posts: Record<string, { total: number; daily: number[] }> }

export { engagement } from "../webmentions.ts";
export { fetchUmamiStats };

type StatsConfig = Pick<Config, "statsProvider" | "statsPath" | "umami" | "siteFiles" | "siteFilesToken" | "siteUrl" | "postPath" | "timeZone">;

/** Asks the provider; throws on any failure, with a message that is safe to log. */
export async function fetchStats(config: StatsConfig, opts: UmamiOptions = {}): Promise<Stats | null> {
  if (config.statsProvider === "file") return fetchFileStats(config.statsPath, config.siteFiles, config.siteFilesToken);
  if (config.statsProvider === "umami" && config.umami) return fetchUmamiStats(config, opts);
  return null;
}

/** The stats now, or null (with a warning) when there is no provider's answer: the tab then shows no views. */
export async function loadStats(config: StatsConfig, opts: UmamiOptions = {}): Promise<Stats | null> {
  try {
    return await fetchStats(config, opts);
  } catch (error) {
    console.warn(`stats: could not read the stats: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * The stats, cached stale-while-revalidate (Umami 15 minutes, the file 60 seconds), read without waiting: `peek` answers what is
 * cached (null until the first load has finished, or when it failed) and starts the refresh in the background, so a slow or
 * down provider never holds up a page. A failure is retried after 60 seconds.
 */
export function statsCache(config: StatsConfig): { peek(): Stats | null } {
  if (config.statsProvider === "none") return { peek: () => null };
  const cache = new SwrCache<Stats | null>(() => fetchStats(config), { name: "stats", ttlMs: config.statsProvider === "umami" ? 15 * 60_000 : 60_000, retryMs: 60_000 });
  return { peek: () => cache.peek()?.entries ?? null };
}
