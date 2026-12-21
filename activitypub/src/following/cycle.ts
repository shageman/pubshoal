import type { Federation } from "@fedify/fedify";
import type { AppData } from "../federation.ts";
import { loadJson } from "../site.ts";
import { reconcileFediverse, type FediverseReport } from "./fediverse.ts";
import { fillFollowerProfiles } from "./followers.ts";
import { parseFollowing } from "./list.ts";
import { pruneTimeline } from "./store.ts";

const KEEP_MS = 90 * 24 * 60 * 60 * 1000;

/** One following cycle on the fediverse side (Bluesky runs in its own cycle), the 90-day prune, then follower lookups. */
export async function followingOnce(
  federation: Federation<AppData>, data: AppData,
  load: (source: string) => Promise<unknown | null> = (source) => loadJson(source, data.config.siteFilesToken), now: Date = new Date(),
): Promise<{ fediverse: FediverseReport | "unreadable"; pruned: number; profiles: number }> {
  const list = parseFollowing(await load(data.config.followingPath));
  const fediverse = list
    ? await reconcileFediverse(federation, data, list.filter((e) => e.network === "fediverse"), now)
    : "unreadable";
  const pruned = pruneTimeline(data.db, new Date(now.getTime() - KEEP_MS).toISOString());
  const profiles = await fillFollowerProfiles(federation, data);
  return { fediverse, pruned, profiles };
}
