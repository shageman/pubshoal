import type { DatabaseSync } from "node:sqlite";
import { createFederation, type Federation, type KvStore, type MessageQueue } from "@fedify/fedify";
import type { Config, PostPath } from "./config.ts";
import type { WebmentionsSink } from "./handover.ts";

import { Accept, Announce, Create, Delete, Follow, Like, Move, Object as ASObject, PUBLIC_COLLECTION, QuoteAuthorization, QuoteRequest, Reject, Tombstone, Undo, Update, type Recipient } from "@fedify/vocab";
import type { Context } from "@fedify/fedify";
import { Temporal } from "temporal-polyfill";
import { countFollowers, countLivePosts, followers, getKeyPairs, getPost, getQuoteAuthorization, livePosts, type PostRow } from "./db.ts";
import { onAccept, onMove, onReject } from "./following/inbox.ts";
import { isBlocked, onAnnounce, onCreate, onDelete, onFollow, onLike, onQuoteRequest, onUndo, onUpdate } from "./inbox.ts";
import { buildPerson, buildPost, buildQuoteAuthorization, loadProfile, postUrl } from "./objects.ts";

export interface AppData {
  db: DatabaseSync;
  config: Config;
  webmentions: WebmentionsSink;
}

export interface BuildOptions {
  kv: KvStore;
  queue?: MessageQueue;
  origin: string;
  /** Config.postPath: post pages answer ActivityPub requests there. */
  postPath: PostPath;
  allowPrivateAddress?: boolean;
  inboxRetryPolicy?: Parameters<typeof createFederation>[0]["inboxRetryPolicy"];
  manuallyStartQueue?: boolean;
}

const PAGE = 20;

export function createFor(ctx: Context<AppData>, row: PostRow): Create {
  const post = buildPost(ctx, row);
  return new Create({
    // Unique per version of the post, stable across outbox reads.
    id: new URL(`${post.id!.href}#create-${row.hash.slice(0, 16)}`),
    actor: ctx.getActorUri(ctx.data.config.actorId),
    object: post,
    published: post.published,
    to: PUBLIC_COLLECTION,
    ccs: post.ccIds,
  });
}

export function buildFederation(opts: BuildOptions): Federation<AppData> {
  const federation = createFederation<AppData>({
    kv: opts.kv,
    queue: opts.queue,
    origin: opts.origin,
    trailingSlashInsensitive: true,
    // Other servers see only the site, not the software and its version.
    userAgent: new URL(opts.origin).host,
    allowPrivateAddress: opts.allowPrivateAddress,
    inboxRetryPolicy: opts.inboxRetryPolicy,
    manuallyStartQueue: opts.manuallyStartQueue,
  });

  const served = (ctx: Context<AppData>, identifier: string) => identifier === ctx.data.config.actorId;

  federation
    .setActorDispatcher("/ap/users/{identifier}", async (ctx, identifier) => {
      if (!served(ctx, identifier)) return null;
      return buildPerson(ctx, await ctx.getActorKeyPairs(identifier), loadProfile(ctx.data.db));
    })
    .setKeyPairsDispatcher((ctx, identifier) => getKeyPairs(ctx.data.db, identifier))
    // The short handle, and the old long one so existing mentions and links keep resolving.
    .mapHandle((ctx, username) => (username === ctx.data.config.username ? ctx.data.config.actorId : served(ctx, username) ? username : null));

  // Notes and Articles share the page URLs, so one dispatcher for the base type.
  federation.setObjectDispatcher(ASObject, opts.postPath, (ctx, { slug }) => {
    const row = getPost(ctx.data.db, slug);
    if (!row) return null;
    if (row.deleted_at) {
      return new Tombstone({ id: new URL(postUrl(ctx.data.config, slug)), deleted: Temporal.Instant.from(row.deleted_at) });
    }
    return buildPost(ctx, row);
  });

  // Revoked in effect once the quoted post is deleted or the quoter blocked: verifying servers get a 404.
  federation.setObjectDispatcher(QuoteAuthorization, "/ap/quote-authorizations/{id}", (ctx, { id }) => {
    const row = getQuoteAuthorization(ctx.data.db, id);
    if (!row || isBlocked(new URL(row.actor_id), ctx.data.config.blocked)) return null;
    const post = getPost(ctx.data.db, row.slug);
    if (!post || post.deleted_at) return null;
    return buildQuoteAuthorization(ctx, row);
  });

  federation
    .setOutboxDispatcher("/ap/users/{identifier}/outbox", async (ctx, identifier, cursor) => {
      if (cursor == null || !served(ctx, identifier)) return null;
      const offset = Number(cursor) || 0;
      const rows = livePosts(ctx.data.db, PAGE, offset);
      return {
        items: rows.map((row) => createFor(ctx, row)),
        nextCursor: offset + PAGE < countLivePosts(ctx.data.db) ? String(offset + PAGE) : null,
      };
    })
    .setCounter((ctx, identifier) => (served(ctx, identifier) ? countLivePosts(ctx.data.db) : 0))
    .setFirstCursor(() => "0");

  federation
    .setFollowersDispatcher("/ap/users/{identifier}/followers", async (ctx, identifier, cursor) => {
      if (!served(ctx, identifier) || cursor != null) return null;
      // Only a RequestContext (an HTTP GET) carries a request; sendActivity(..., "followers") enumerates through
      // a plain Context. Publish the count (the counter) to the web, but keep the list for delivery.
      if ("request" in ctx) return { items: [] };
      const items: Recipient[] = followers(ctx.data.db, identifier).map((r) => ({
        id: new URL(r.actor_id),
        inboxId: new URL(r.inbox_id),
        endpoints: r.shared_inbox_id ? { sharedInbox: new URL(r.shared_inbox_id) } : null,
      }));
      return { items };
    })
    .setCounter((ctx, identifier) => countFollowers(ctx.data.db, identifier));

  federation
    .setInboxListeners("/ap/users/{identifier}/inbox", "/ap/inbox")
    // Servers with authorized fetch (mastodon.social) only serve actors and keys to signed
    // requests, so verifying signatures and fetching authors must be signed too.
    .setSharedKeyDispatcher((ctx) => ({ identifier: ctx.data.config.actorId }))
    .on(Follow, onFollow)
    .on(Undo, onUndo)
    .on(Create, onCreate)
    .on(Update, onUpdate)
    .on(Like, onLike)
    .on(Announce, onAnnounce)
    .on(Delete, onDelete)
    .on(QuoteRequest, onQuoteRequest)
    .on(Accept, onAccept)
    .on(Reject, onReject)
    .on(Move, onMove)
    .onError((_ctx, error) => console.error("inbox:", error));

  return federation;
}
