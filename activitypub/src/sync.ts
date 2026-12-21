import type { Context, Federation } from "@fedify/fedify";
import { Article, Delete, Note, PUBLIC_COLLECTION, Tombstone, Update, isActor, type Activity } from "@fedify/vocab";
import { Temporal } from "temporal-polyfill";
import { allPosts, getPost, getState, markAuthorSent, markDeleted, savePost, setState, type PostRow } from "./db.ts";
import { createFor, type AppData } from "./federation.ts";
import { buildPerson, buildPost, loadProfile, postUrl } from "./objects.ts";
import { loadJson, parsePosts, parseProfile, postHash, type SiteProfile } from "./site.ts";

export interface SyncReport {
  created: number;
  updated: number;
  deleted: number;
  /** Replies delivered to the author they answer. */
  toAuthors: number;
  skipped: string | null;
}

/** What a reply post answers: the object, its author and the author's handle. */
export async function resolveReply(ctx: Context<AppData>, url: string) {
  try {
    // Signed, because servers with authorized fetch (mastodon.social) refuse unsigned lookups.
    const documentLoader = await ctx.getDocumentLoader({ identifier: ctx.data.config.actorId });
    const object = await ctx.lookupObject(url, { documentLoader });
    if (!(object instanceof Note || object instanceof Article) || !object.id) return null;
    const author = object.attributionId;
    let authorName: string | null = null;
    if (author) {
      const actor = await ctx.lookupObject(author.href, { documentLoader });
      if (actor && isActor(actor) && actor.preferredUsername) authorName = `@${actor.preferredUsername}@${author.host}`;
    }
    return { target: object.id.href, author: author?.href ?? null, authorName };
  } catch {
    return null;
  }
}

/** Replies this recent that never reached their author are delivered once (a fix for replies sent before it). */
const AUTHOR_DELIVERY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Delivers an activity about a reply to the author it answers; their server may have none of our followers. */
async function sendToAuthor(ctx: Context<AppData>, row: PostRow, activity: Activity): Promise<void> {
  const documentLoader = await ctx.getDocumentLoader({ identifier: ctx.data.config.actorId });
  const author = await ctx.lookupObject(row.reply_author!, { documentLoader });
  if (!author || !isActor(author) || !author.id || !author.inboxId) throw new Error(`no actor found for ${row.reply_author}`);
  await ctx.sendActivity({ identifier: ctx.data.config.actorId }, author, activity);
}

const previousReplyTo = (row: PostRow): string | null => {
  try { return JSON.parse(row.data).in_reply_to ?? null; } catch { return null; }
};

/** Brings the followers' copies of the posts in line with the site's posts.json. */
async function syncPosts(
  ctx: Context<AppData>, send: (activity: Activity) => Promise<void>,
  fetchJsonFn: (url: string) => Promise<unknown | null>, now: Date,
): Promise<SyncReport> {
  const { db, config } = ctx.data;
  const report: SyncReport = { created: 0, updated: 0, deleted: 0, toAuthors: 0, skipped: null };
  const posts = parsePosts(await fetchJsonFn(config.postsUrl));
  const known = allPosts(db);
  const live = known.filter((r) => !r.deleted_at);
  if (!posts) { report.skipped = "unreadable"; return report; }
  if (posts.length === 0 && live.length > 0) { report.skipped = "empty"; return report; }
  const firstRun = known.length === 0;
  const bySlug = new Map(known.map((r) => [r.slug, r]));

  for (const post of posts) {
    const hash = postHash(post);
    const before = bySlug.get(post.slug);
    if (before && !before.deleted_at && before.hash === hash) continue;
    let activity: Activity;
    let row: PostRow;
    try {
      let reply = post.in_reply_to ? await resolveReply(ctx, post.in_reply_to) : null;
      if (!reply && post.in_reply_to && before?.reply_target && previousReplyTo(before) === post.in_reply_to) {
        // The lookup failed this time (the remote may be down); the reply's target has not changed, so keep what we knew.
        reply = { target: before.reply_target, author: before.reply_author, authorName: before.reply_author_name };
      }
      row = {
        slug: post.slug, hash, data: JSON.stringify(post), published: post.published,
        reply_target: reply?.target ?? null, reply_author: reply?.author ?? null, reply_author_name: reply?.authorName ?? null,
        // An edit of a post that was sent before; a new or re-created post has none.
        updated_at: before && !before.deleted_at ? new Date().toISOString() : null,
        deleted_at: null,
      };
      // Build first: a post that cannot be built must not be stored as live, or the outbox would break on it.
      if (!before || before.deleted_at) {
        activity = createFor(ctx, row);
      } else {
        const object = buildPost(ctx, row);
        activity = new Update({
          id: new URL(`${object.id!.href}#update-${hash.slice(0, 16)}`),
          actor: ctx.getActorUri(config.actorId), object, to: PUBLIC_COLLECTION, ccs: object.ccIds,
        });
      }
    } catch (error) {
      // Not saved: it is retried (and logged) every cycle until the site fixes it.
      console.error(`sync: could not build ${post.slug}:`, error);
      continue;
    }
    const { deleted_at: _d, ...saved } = row;
    savePost(db, saved);
    if (firstRun) continue;
    try {
      await send(activity);
      if (!before || before.deleted_at) report.created++; else report.updated++;
    } catch (error) {
      // Recorded already, so a post that cannot be sent is not retried every cycle.
      console.error(`sync: could not send ${post.slug}:`, error);
    }
    // An edit of a reply the author already has goes to them too; a new reply is delivered below.
    if (row.reply_author && before && !before.deleted_at && before.author_sent_at) {
      try {
        await sendToAuthor(ctx, row, activity);
      } catch (error) {
        console.error(`sync: could not send the edit of ${post.slug} to its author:`, error);
      }
    }
  }

  // Replies not yet delivered to their author; a failure is retried next cycle while the reply is recent.
  if (!firstRun) {
    const since = now.getTime() - AUTHOR_DELIVERY_WINDOW_MS;
    for (const row of allPosts(db)) {
      if (row.deleted_at || !row.reply_author || row.author_sent_at || Date.parse(row.published) < since) continue;
      try {
        await sendToAuthor(ctx, row, createFor(ctx, row));
        markAuthorSent(db, row.slug, now.toISOString());
        report.toAuthors++;
      } catch (error) {
        console.error(`sync: could not send ${row.slug} to its author:`, error);
      }
    }
  }

  const current = new Set(posts.map((p) => p.slug));
  const removed = live.filter((r) => !current.has(r.slug));
  if (!config.allowMassDelete && removed.length > 3 && removed.length > live.length * 0.1) {
    report.skipped = "mass-delete";
    console.error(`sync: REFUSING to delete ${removed.length} of ${live.length} posts in one cycle; set ALLOW_MASS_DELETE=1 if this is intended`);
    return report;
  }
  for (const row of removed) {
    const now = new Date().toISOString();
    markDeleted(db, row.slug, now);
    report.deleted++;
    if (firstRun) continue;
    try {
      const id = new URL(postUrl(config, row.slug));
      await send(new Delete({
        id: new URL(`${id.href}#delete-${Date.parse(now)}`), actor: ctx.getActorUri(config.actorId),
        object: new Tombstone({ id, deleted: Temporal.Instant.from(now) }),
        to: PUBLIC_COLLECTION, ccs: [ctx.getFollowersUri(config.actorId)],
      }));
    } catch (error) {
      console.error(`sync: could not send delete of ${row.slug}:`, error);
    }
  }
  return report;
}

export async function syncOnce(
  federation: Federation<AppData>,
  data: AppData,
  fetchJsonFn: (url: string) => Promise<unknown | null> = (url) => loadJson(url, data.config.siteFilesToken),
  now: Date = new Date(),
): Promise<{ posts: SyncReport; profileUpdated: boolean }> {
  const { db, config } = data;
  const ctx = federation.createContext(new URL(config.siteUrl), data);
  const send = (activity: Activity) =>
    ctx.sendActivity({ identifier: config.actorId }, "followers", activity, { preferSharedInbox: true });

  const posts = await syncPosts(ctx, send, fetchJsonFn, now);

  let profileUpdated = false;
  const previousProfile = getState(db, "profile");
  // Followers' servers learn about a new name, bio or picture only from an Update of the actor.
  const sendProfileUpdate = async (current: SiteProfile | null, what: string) => {
    try {
      const person = buildPerson(ctx, await ctx.getActorKeyPairs(config.actorId), current);
      await send(new Update({
        id: new URL(`${person.id!.href}#update-${Date.now()}`), actor: person.id, object: person,
        to: PUBLIC_COLLECTION, ccs: [ctx.getFollowersUri(config.actorId)],
      }));
      profileUpdated = true;
    } catch (error) {
      console.error(`sync: could not send the ${what}:`, error);
    }
  };
  const profile = parseProfile(await fetchJsonFn(config.profileUrl));
  if (profile) {
    const json = JSON.stringify(profile);
    if (previousProfile !== json) {
      setState(db, "profile", json);
      if (previousProfile !== null) await sendProfileUpdate(profile, "profile update");
    }
  }
  // A changed username reaches followers' servers only with a profile Update. A fresh database has
  // no followers to tell; a profile Update sent above already carries the new name.
  if (getState(db, "username") !== config.username) {
    if (previousProfile !== null && !profileUpdated) await sendProfileUpdate(profile ?? loadProfile(db), "username update");
    if (previousProfile === null || profileUpdated) setState(db, "username", config.username);
  }
  return { posts, profileUpdated };
}
