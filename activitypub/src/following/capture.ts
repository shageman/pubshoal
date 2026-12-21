import type { Context, InboxContext } from "@fedify/fedify";
import { Announce, Article, Create, Delete, Document, Image, Mention, Note, Undo, Update, isActor, type Actor } from "@fedify/vocab";
import type { AppData } from "../federation.ts";
import { authorOf, htmlToText, isBlocked, isPublic, knownPost, webUrl } from "../inbox.ts";
import {
  deleteTimelineBoostsOf, deleteTimelineEntry, followedTarget, hasTimelineEntry, saveTimelineEntry, type FollowingRow, type Person, type TimelineEntry,
} from "./store.ts";

type Post = Note | Article;
const isPost = (o: unknown): o is Post => o instanceof Note || o instanceof Article;
const NOBODY: Person = { name: null, handle: null, url: null, photo: null };

/** The follow this actor is, if we follow (or asked to follow) them. */
function followed(ctx: Context<AppData>, actorId: URL | null): FollowingRow | null {
  if (!actorId || isBlocked(actorId, ctx.data.config.blocked)) return null;
  const row = followedTarget(ctx.data.db, "fediverse", actorId.href);
  return row && (row.status === "following" || row.status === "pending") ? row : null;
}

export async function personOf(ctx: Context<AppData>, actor: Actor | null): Promise<Person> {
  if (!actor) return NOBODY;
  const { name, url, photo } = await authorOf(ctx, actor);
  const handle = actor.preferredUsername && actor.id ? `@${actor.preferredUsername}@${actor.id.host}` : null;
  return { name, handle, url, photo };
}

const hrefOf = (u: unknown): string | null =>
  u instanceof URL ? u.href : ((u as { href?: URL | null } | null)?.href?.href ?? null);

async function postFields(ctx: Context<AppData>, post: Post) {
  const html = post.content?.toString() ?? "";
  const images: TimelineEntry["images"] = [];
  for await (const a of post.getAttachments(ctx)) {
    if (!(a instanceof Image || a instanceof Document)) continue;
    const url = webUrl(hrefOf(a.url));
    if (url && (a instanceof Image || a.mediaType?.startsWith("image/"))) images.push({ url, alt: a.name?.toString() ?? null });
  }
  let replyAuthor: string | null = null;
  const inReplyTo = webUrl(post.replyTargetId?.href);
  if (inReplyTo) {
    for await (const tag of post.getTags(ctx)) {
      if (tag instanceof Mention && tag.name) { replyAuthor = tag.name.toString(); break; }
    }
  }
  const warning = htmlToText(post.summary?.toString() ?? "") || null;
  return {
    url: webUrl(hrefOf(post.url)) ?? post.id!.href,
    in_reply_to: inReplyTo,
    in_reply_to_author: replyAuthor,
    content_html: html,
    content_text: htmlToText(html),
    content_warning: warning,
    sensitive: post.sensitive === true || warning !== null,
    images,
    published: post.published?.toString() ?? new Date().toISOString(),
  };
}

/** A public post or reply by someone we follow; an Update refreshes only what we already have. */
export async function captureNote(ctx: InboxContext<AppData>, activity: Create | Update): Promise<void> {
  const row = followed(ctx, activity.actorId);
  if (!row) return;
  const post = await activity.getObject(ctx);
  if (!isPost(post) || !post.id || post.attributionId?.href !== activity.actorId?.href) return;
  if (post.id.origin !== activity.actorId?.origin) return;
  if (!isPublic(post)) {
    deleteTimelineEntry(ctx.data.db, post.id.href);
    return;
  }
  if (activity instanceof Update && !hasTimelineEntry(ctx.data.db, post.id.href)) return;
  const fields = await postFields(ctx, post);
  saveTimelineEntry(ctx.data.db, {
    id: post.id.href, network: "fediverse", kind: fields.in_reply_to ? "reply" : "post", handle: row.handle,
    author: await personOf(ctx, await activity.getActor(ctx)), booster: null, boost_of: null, ...fields,
    received_at: new Date().toISOString(),
  });
}

/** A boost of a post by someone we follow. If the original cannot be fetched, keep a bare link to it. */
export async function captureAnnounce(ctx: InboxContext<AppData>, announce: Announce): Promise<void> {
  const row = followed(ctx, announce.actorId);
  if (!row || !announce.id || !announce.objectId || announce.id.origin !== announce.actorId?.origin) return;
  if (!isPublic(announce)) return; // followers-only boosts never go in the timeline
  if (knownPost(ctx.data, announce.objectId.href)) return; // a boost of our own post is a webmention
  const booster = await personOf(ctx, await announce.getActor(ctx));
  const post = await announce.getObject(ctx).catch(() => null);
  if (post !== null && !isPost(post)) return; // an activity, a Question, a Page, …: not a post to show
  const base = { id: announce.id.href, network: "fediverse" as const, kind: "boost" as const, handle: row.handle, booster, boost_of: announce.objectId.href,
    received_at: new Date().toISOString() };
  if (post && (!isPublic(post) || isBlocked(post.attributionId, ctx.data.config.blocked))) return;
  if (!post || !post.id) {
    const link = webUrl(announce.objectId.href);
    if (!link) return;
    saveTimelineEntry(ctx.data.db, {
      ...base, url: link, author: NOBODY, in_reply_to: null, in_reply_to_author: null,
      content_html: null, content_text: null, content_warning: null, sensitive: false, images: [], published: announce.published?.toString() ?? base.received_at,
    });
    return;
  }
  const author = await post.getAttribution(ctx).catch(() => null);
  saveTimelineEntry(ctx.data.db, { ...base, author: await personOf(ctx, isActor(author) ? author : null), ...(await postFields(ctx, post)) });
}

/** Undoing a boost removes it. */
export async function captureUndo(ctx: InboxContext<AppData>, undo: Undo): Promise<void> {
  if (!undo.actorId || !followed(ctx, undo.actorId)) return;
  const inner = await undo.getObject(ctx).catch(() => null);
  if (inner instanceof Announce && inner.id && inner.id.origin === undo.actorId.origin && inner.actorId?.href === undo.actorId.href) {
    deleteTimelineEntry(ctx.data.db, inner.id.href);
  }
}

/** A deleted post disappears; ids are only ever deleted by their own server. */
export function captureDelete(ctx: InboxContext<AppData>, del: Delete): void {
  if (!del.objectId || del.objectId.origin !== del.actorId?.origin) return;
  deleteTimelineEntry(ctx.data.db, del.objectId.href);
  deleteTimelineBoostsOf(ctx.data.db, del.objectId.href);
}
