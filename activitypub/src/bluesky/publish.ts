import type { DatabaseSync } from "node:sqlite";
import {
  blueskyPosts, getState, markBlueskyDeleted, saveBlueskyPost, setState, type BlueskyPostRow,
} from "../db.ts";
import { normalizeUrl } from "../objects.ts";
import { kindFor, postHash, type SitePost, type SiteProfile } from "../site.ts";
import type { BlueskyClient, ReplyRef } from "./client.ts";
import { IMAGE_LIMIT, THUMB_LIMIT, type ImageLoader } from "./media.ts";
import { buildPostRecord, buildProfileRecord, POST_COLLECTION, PROFILE_COLLECTION, rkeyFor, type PostParts } from "./records.ts";
import { resolveReplyRef } from "./replies.ts";

export interface PublishInput {
  db: DatabaseSync;
  client: BlueskyClient;
  posts: SitePost[] | null;
  profile: SiteProfile | null;
  allowMassDelete: boolean;
  loadImage: ImageLoader;
}

export interface PublishReport {
  created: number;
  updated: number;
  deleted: number;
  skippedReplies: number;
  matched: number;
  profileUpdated: boolean;
  halted: "unreadable" | "empty" | "mass-delete" | null;
}

const rkeyOf = (uri: string): string => uri.slice(uri.lastIndexOf("/") + 1);

async function upload(input: PublishInput, url: string, limit: number): Promise<{ blob: unknown; aspectRatio: { width: number; height: number } | null }> {
  const image = await input.loadImage(url, limit);
  return { blob: await input.client.uploadBlob(image.bytes, image.mimeType), aspectRatio: image.aspectRatio };
}

async function partsFor(input: PublishInput, post: SitePost, reply: ReplyRef | null): Promise<PostParts> {
  if (kindFor(post.type) === "article") {
    return { images: [], thumb: post.images[0] ? (await upload(input, post.images[0].url, THUMB_LIMIT)).blob : null, reply };
  }
  const images: PostParts["images"] = [];
  for (const image of post.images.slice(0, 4)) {
    const { blob, aspectRatio } = await upload(input, image.url, IMAGE_LIMIT);
    images.push({ blob, alt: image.alt, aspectRatio });
  }
  return { images, thumb: null, reply };
}

/** First run: adopt records Bridgy Fed migrated, record the rest as backlog. Sends nothing. */
async function adopt(input: PublishInput, posts: SitePost[], report: PublishReport): Promise<void> {
  const migrated = new Map<string, { uri: string; cid: string }>();
  for (const r of await input.client.listRecords(POST_COLLECTION)) {
    const url = typeof r.value.bridgyOriginalUrl === "string" ? normalizeUrl(r.value.bridgyOriginalUrl) : null;
    if (url && !migrated.has(url)) migrated.set(url, r);
  }
  for (const post of posts) {
    const record = migrated.get(normalizeUrl(post.url) ?? "");
    let rkey: string;
    try {
      rkey = record ? rkeyOf(record.uri) : rkeyFor(post);
    } catch (error) {
      console.error(`bluesky: cannot build a record key for ${post.slug}; skipping it:`, error);
      continue;
    }
    if (record) report.matched++;
    saveBlueskyPost(input.db, {
      slug: post.slug, hash: postHash(post),
      rkey, uri: record?.uri ?? null, cid: record?.cid ?? null,
      status: record ? "sent" : "backlog",
    });
  }
}

async function publishPost(input: PublishInput, post: SitePost, before: BlueskyPostRow | undefined, report: PublishReport): Promise<void> {
  const { db, client } = input;
  const hash = postHash(post);
  const rkey = before?.rkey ?? rkeyFor(post);
  const keep = { uri: before?.uri ?? null, cid: before?.cid ?? null };
  if (before && before.status === "backlog") {
    // Never sent: an edit (or a template change) must not publish the archive.
    saveBlueskyPost(db, { slug: post.slug, hash, rkey, ...keep, status: "backlog" });
    return;
  }
  let reply: ReplyRef | null = null;
  if (post.in_reply_to) {
    const resolved = await resolveReplyRef(client, post.in_reply_to);
    if ("skip" in resolved) {
      saveBlueskyPost(db, { slug: post.slug, hash, rkey, ...keep, status: "skipped" });
      report.skippedReplies++;
      return;
    }
    reply = resolved.ref;
  }
  const record = buildPostRecord(post, await partsFor(input, post, reply));
  const ref = await client.putRecord(POST_COLLECTION, rkey, record);
  saveBlueskyPost(db, { slug: post.slug, hash, rkey, uri: ref.uri, cid: ref.cid, status: "sent" });
  if (before && !before.deleted_at && before.status === "sent") report.updated++; else report.created++;
}

async function publishProfile(input: PublishInput, report: PublishReport): Promise<void> {
  if (!input.profile) return;
  const key = "bluesky_profile:main";
  const json = JSON.stringify(input.profile);
  const previous = getState(input.db, key);
  if (previous === json) return;
  try {
    const blob = async (url: string | null) => (url ? (await upload(input, url, THUMB_LIMIT)).blob : null);
    const record = buildProfileRecord(input.profile, await blob(input.profile.photo), await blob(input.profile.banner));
    await input.client.putRecord(PROFILE_COLLECTION, "self", record);
    report.profileUpdated = true;
  } catch (error) {
    console.error("bluesky: could not update the profile:", error);
    return; // state not saved: retried next cycle
  }
  setState(input.db, key, json);
}

export async function publishAccount(input: PublishInput): Promise<PublishReport> {
  const { db, client, posts } = input;
  const report: PublishReport = { created: 0, updated: 0, deleted: 0, skippedReplies: 0, matched: 0, profileUpdated: false, halted: null };
  const known = blueskyPosts(db);
  const live = known.filter((r) => !r.deleted_at);

  if (!posts) report.halted = "unreadable";
  else if (posts.length === 0 && live.length > 0) report.halted = "empty";
  else if (known.length === 0) await adopt(input, posts, report);
  else {
    const bySlug = new Map(known.map((r) => [r.slug, r]));
    for (const post of posts) {
      const before = bySlug.get(post.slug);
      if (before && !before.deleted_at && before.hash === postHash(post)) continue;
      try {
        await publishPost(input, post, before, report);
      } catch (error) {
        // Not saved: retried next cycle; the fixed rkey makes a retry overwrite, not duplicate.
        console.error(`bluesky: could not publish ${post.slug}:`, error);
      }
    }

    const current = new Set(posts.map((p) => p.slug));
    const removed = live.filter((r) => !current.has(r.slug));
    if (!input.allowMassDelete && removed.length > 3 && removed.length > live.length * 0.1) {
      report.halted = "mass-delete";
      console.error(`bluesky: REFUSING to delete ${removed.length} of ${live.length} posts in one cycle; set ALLOW_MASS_DELETE=1 if this is intended`);
    } else {
      for (const row of removed) {
        try {
          if (row.uri) await client.deleteRecord(POST_COLLECTION, row.rkey);
          markBlueskyDeleted(db, row.slug, new Date().toISOString());
          report.deleted++;
        } catch (error) {
          console.error(`bluesky: could not delete ${row.slug}:`, error);
        }
      }
    }
  }
  if (posts) await publishProfile(input, report);
  return report;
}
