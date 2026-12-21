import type { DatabaseSync } from "node:sqlite";
import { AtUri } from "@atproto/api";
import { TID } from "@atproto/common-web";
import type { Author, BlueskyClient, FeedItem } from "../bluesky/client.ts";
import { isBlockedAuthor } from "../bluesky/notifications.ts";
import { richTextToHtml } from "../bluesky/text.ts";
import type { FollowEntry } from "./list.ts";
import { backoff, isDue, planReconcile } from "./plan.ts";
import {
  deleteFollowing, deleteTimelineFor, followingRows, hasTimelineEntry, newFollowing, saveFollowing, saveTimelineEntry,
  type Person, type TimelineEntry,
} from "./store.ts";

export const FOLLOW_COLLECTION = "app.bsky.graph.follow";
const KEEP_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_PAGES = 20;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Brings the account's follow records in line with the list's Bluesky entries. Records we did not
 * create or adopt (follows made elsewhere) are left alone.
 */
export async function reconcileBluesky(
  db: DatabaseSync, client: BlueskyClient, entries: FollowEntry[], now: Date, allowMass: boolean,
) {
  const report = { added: 0, removed: 0, followed: 0, failed: 0, refused: false };
  const plan = planReconcile(entries, followingRows(db, "bluesky"), allowMass);
  for (const entry of plan.add) {
    saveFollowing(db, newFollowing(entry.handle, "bluesky", now));
    report.added++;
  }
  if (plan.refused) {
    report.refused = true;
    console.error(`following: REFUSING to unfollow ${plan.remove.length} Bluesky accounts in one cycle; set ALLOW_MASS_UNFOLLOW=1 if this is intended`);
  } else {
    // Two listed handles can be one account; keep the record while one of them stays.
    const removing = new Set(plan.remove.map((r) => r.handle));
    const kept = new Set(followingRows(db, "bluesky").filter((r) => !removing.has(r.handle) && r.target_id).map((r) => r.target_id));
    for (const row of plan.remove) {
      if (row.follow_id && !kept.has(row.target_id)) await client.deleteRecord(FOLLOW_COLLECTION, new AtUri(row.follow_id).rkey);
      deleteFollowing(db, row.handle);
      deleteTimelineFor(db, row.handle);
      report.removed++;
    }
  }

  const due = followingRows(db, "bluesky").filter((r) => isDue(r, now));
  if (!due.length) return report;
  const existing = new Map<string, string>();
  for (const record of await client.listRecords(FOLLOW_COLLECTION)) {
    if (typeof record.value.subject === "string") existing.set(record.value.subject, record.uri);
  }
  for (const row of due) {
    try {
      const did = await client.resolveHandle(row.handle);
      if (!did) throw new Error(`handle not found: ${row.handle}`);
      const uri = existing.get(did) ?? (await client.putRecord(FOLLOW_COLLECTION, TID.nextStr(), {
        $type: FOLLOW_COLLECTION, subject: did, createdAt: now.toISOString(),
      })).uri;
      existing.set(did, uri);
      saveFollowing(db, { ...row, target_id: did, follow_id: uri, status: "following", last_error: null, attempts: 0,
        next_attempt_at: null, updated_at: now.toISOString() });
      report.followed++;
    } catch (error) {
      const attempts = row.attempts + 1;
      saveFollowing(db, { ...row, last_error: message(error), attempts, next_attempt_at: backoff(attempts, now), updated_at: now.toISOString() });
      report.failed++;
    }
  }
  return report;
}

const profileName = (a: Author) => (a.handle === "handle.invalid" ? a.did : a.handle);
const profileUrl = (a: Author) => `https://bsky.app/profile/${profileName(a)}`;
const postUrl = (uri: string, a: Author) => `${profileUrl(a)}/post/${new AtUri(uri).rkey}`;
const httpUrl = (raw: unknown): string | null => (typeof raw === "string" && /^https?:\/\//i.test(raw) ? raw : null);

const person = (a: Author): Person => ({
  name: a.displayName?.trim() || null, handle: `@${profileName(a)}`, url: profileUrl(a), photo: httpUrl(a.avatar),
});

function imagesOf(embed: unknown): TimelineEntry["images"] {
  const e = embed as { $type?: string; images?: unknown; media?: unknown } | null;
  if (!e || typeof e !== "object") return [];
  if (e.$type === "app.bsky.embed.recordWithMedia#view") return imagesOf(e.media);
  if (e.$type !== "app.bsky.embed.images#view" || !Array.isArray(e.images)) return [];
  return e.images.flatMap((i: { fullsize?: unknown; alt?: unknown }) => {
    const url = httpUrl(i?.fullsize);
    return url ? [{ url, alt: typeof i.alt === "string" && i.alt ? i.alt : null }] : [];
  });
}

const SENSITIVE_LABELS = new Set(["sexual", "nudity", "porn", "graphic-media"]);
/** The author asked that logged-out viewers not see the post; the timeline page is logged-out. */
const NO_UNAUTHENTICATED = "!no-unauthenticated";

function entryFor(item: FeedItem, handle: string, now: Date): TimelineEntry {
  const { post, replyTo, repost } = item;
  const text = typeof post.record.text === "string" ? post.record.text : "";
  return {
    id: repost ? (repost.uri ?? `repost:${repost.by.did}:${post.uri}`) : post.uri,
    network: "bluesky",
    // The record says it is a reply even when the AppView cannot show the parent (blocked, deleted).
    kind: repost ? "boost" : replyTo || post.record.reply ? "reply" : "post",
    handle,
    url: postUrl(post.uri, post.author),
    author: person(post.author),
    booster: repost ? person(repost.by) : null,
    boost_of: repost ? post.uri : null,
    in_reply_to: replyTo ? postUrl(replyTo.uri, replyTo.author) : null,
    in_reply_to_author: replyTo ? `@${profileName(replyTo.author)}` : null,
    content_html: richTextToHtml(text, post.record.facets),
    content_text: text,
    content_warning: null,
    sensitive: post.labels.some((l) => SENSITIVE_LABELS.has(l)),
    images: imagesOf(post.embed),
    published: typeof post.record.createdAt === "string" ? post.record.createdAt : post.indexedAt,
    received_at: now.toISOString(),
  };
}

/**
 * New entries from the home timeline since the newest one we have, from followed accounts only.
 * Blocked authors and boosters, and reposts of our own posts, are skipped.
 */
export async function collectBlueskyTimeline(
  db: DatabaseSync, client: BlueskyClient, now: Date, blocked: string[],
): Promise<{ stored: number }> {
  const followed = new Map<string, { handle: string; since: number }>(followingRows(db, "bluesky")
    .filter((r) => r.status === "following" && r.target_id).map((r) => [r.target_id!, { handle: r.handle, since: Date.parse(r.updated_at) }]));
  if (!followed.size) return { stored: 0 };
  const cutoff = now.getTime() - KEEP_MS;
  let stored = 0;
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { feed, cursor: next } = await client.getTimeline(cursor);
    for (const item of feed) {
      const follow = followed.get(item.repost?.by.did ?? item.post.author.did);
      const at = Date.parse(item.repost?.indexedAt ?? item.post.indexedAt);
      if (at < cutoff) return { stored };
      // No backfill: skip what predates the follow, but keep paging for other accounts.
      if (!follow || at < follow.since) continue;
      if (item.post.labels.includes(NO_UNAUTHENTICATED) || item.post.author.labels?.includes(NO_UNAUTHENTICATED)) continue;
      if (isBlockedAuthor(item.post.author, blocked) || (item.repost && isBlockedAuthor(item.repost.by, blocked))) continue;
      if (item.post.author.did === client.did) continue;
      const handle = follow.handle;
      const entry = entryFor(item, handle, now);
      if (hasTimelineEntry(db, entry.id)) return { stored };
      saveTimelineEntry(db, entry);
      stored++;
    }
    if (!next || !feed.length) break;
    cursor = next;
  }
  return { stored };
}
