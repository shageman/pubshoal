import type { DatabaseSync } from "node:sqlite";
import type { Federation } from "@fedify/fedify";
import { isActor, type Actor } from "@fedify/vocab";
import type { BlueskyClient } from "../bluesky/client.ts";
import { followerProfiles, setFollowerProfile, type FollowerProfile } from "../db.ts";
import type { AppData } from "../federation.ts";
import type { Network } from "./store.ts";

/** Who follows the site, on both networks, for the private app's Followers tab. */
export interface FollowerEntry { handle: string; network: Network; name: string | null; url: string | null; since: string | null }

/** Pages of 100; a larger set is only partly seen, and then nobody is removed. */
const MAX_FOLLOWER_PAGES = 50;
/** Fediverse followers from before profiles were recorded are looked up a few per cycle. */
const LOOKUPS_PER_CYCLE = 20;

/** A fediverse actor as a follower: `@user@host`, display name and profile page. */
export function profileOf(actor: Actor): FollowerProfile {
  const user = actor.preferredUsername?.toString();
  const url = actor.url instanceof URL ? actor.url.href : actor.id?.href ?? null;
  return {
    handle: user && actor.id ? `@${user}@${actor.id.hostname}` : null,
    name: actor.name?.toString() || null,
    url,
  };
}

/** Looks up fediverse followers whose profile is unknown; a failed lookup is retried next cycle. */
export async function fillFollowerProfiles(federation: Federation<AppData>, data: AppData): Promise<number> {
  const ctx = federation.createContext(new URL(data.config.siteUrl), data);
  const missing = followerProfiles(data.db, data.config.actorId).filter((f) => !f.handle).slice(0, LOOKUPS_PER_CYCLE);
  let filled = 0;
  for (const follower of missing) {
    try {
      const documentLoader = await ctx.getDocumentLoader({ identifier: data.config.actorId });
      const actor = await ctx.lookupObject(follower.actor_id, { documentLoader });
      if (!actor || !isActor(actor)) continue;
      setFollowerProfile(data.db, data.config.actorId, follower.actor_id, profileOf(actor));
      filled++;
    } catch (error) {
      console.error(`followers: could not look up ${follower.actor_id}:`, error);
    }
  }
  return filled;
}

/** Replaces the stored Bluesky followers with the AppView's list, keeping when each was first seen. */
export async function syncBlueskyFollowers(db: DatabaseSync, client: BlueskyClient, now: Date): Promise<{ followers: number; complete: boolean }> {
  const seen = new Map<string, { handle: string; name: string | null }>();
  let cursor: string | undefined;
  let complete = false;
  for (let page = 0; page < MAX_FOLLOWER_PAGES; page++) {
    const { followers: batch, cursor: next } = await client.getFollowers(cursor);
    for (const f of batch) seen.set(f.did, { handle: f.handle, name: f.displayName || null });
    if (!next || !batch.length) { complete = true; break; }
    cursor = next;
  }
  const upsert = db.prepare(`INSERT INTO bluesky_followers (did, handle, name, first_seen_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (did) DO UPDATE SET handle = excluded.handle, name = excluded.name`);
  for (const [did, f] of seen) upsert.run(did, f.handle, f.name, now.toISOString());
  if (complete) {
    const stored = db.prepare("SELECT did FROM bluesky_followers").all() as { did: string }[];
    const remove = db.prepare("DELETE FROM bluesky_followers WHERE did = ?");
    for (const { did } of stored) if (!seen.has(did)) remove.run(did);
  }
  return { followers: seen.size, complete };
}

/** Everyone following the main account, newest first; those without a known date last. */
export function followerEntries(db: DatabaseSync, actorId: string): FollowerEntry[] {
  const fediverse: FollowerEntry[] = followerProfiles(db, actorId).map((f) => ({
    handle: f.handle ?? f.actor_id, network: "fediverse", name: f.name, url: f.url ?? f.actor_id, since: f.followed_at,
  }));
  const bluesky = (db.prepare("SELECT did, handle, name, first_seen_at FROM bluesky_followers").all() as
    { did: string; handle: string; name: string | null; first_seen_at: string }[]).map((f): FollowerEntry => ({
    handle: f.handle, network: "bluesky", name: f.name, url: `https://bsky.app/profile/${f.did}`, since: f.first_seen_at,
  }));
  return [...fediverse, ...bluesky].sort((a, b) =>
    (b.since ?? "").localeCompare(a.since ?? "") || a.handle.localeCompare(b.handle));
}
