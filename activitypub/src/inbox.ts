import type { Context, InboxContext } from "@fedify/fedify";
import { Accept, Announce, Create, Delete, Follow, Like, Mention, Note, PUBLIC_COLLECTION, QuoteAuthorization, QuoteRequest, Reject, Undo, Update, isActor, type Actor } from "@fedify/vocab";
import { addFollower, allPosts, authorizeQuote, removeFollower } from "./db.ts";
import type { AppData } from "./federation.ts";
import { captureAnnounce, captureDelete, captureNote, captureUndo } from "./following/capture.ts";
import { profileOf } from "./following/followers.ts";
import { onActorDeleted } from "./following/inbox.ts";
import type { Interaction } from "./handover.ts";
import { normalizeUrl, postUrl } from "./objects.ts";

/** A blocked entry is an exact actor ID or a domain (which also blocks its subdomains). */
export function isBlocked(actorId: URL | null | undefined, blocked: string[]): boolean {
  if (!actorId) return false;
  return blocked.some((b) =>
    b.includes("/") ? b === actorId.href : actorId.hostname === b || actorId.hostname.endsWith(`.${b}`));
}

export async function onFollow(ctx: InboxContext<AppData>, follow: Follow): Promise<void> {
  if (!follow.objectId || !follow.actorId) return;
  const parsed = ctx.parseUri(follow.objectId);
  if (parsed?.type !== "actor" || parsed.identifier !== ctx.data.config.actorId) return;
  const follower = await follow.getActor(ctx);
  if (!isActor(follower) || !follower.id || !follower.inboxId) return;
  const reply = { id: new URL(`#replies/${crypto.randomUUID()}`, ctx.getActorUri(parsed.identifier)), actor: follow.objectId, object: follow };
  if (isBlocked(follower.id, ctx.data.config.blocked)) {
    await ctx.sendActivity({ identifier: parsed.identifier }, follower, new Reject(reply));
    return;
  }
  addFollower(ctx.data.db, parsed.identifier, follower.id.href, follower.inboxId.href, follower.endpoints?.sharedInbox?.href ?? null,
    profileOf(follower));
  await ctx.sendActivity({ identifier: parsed.identifier }, follower, new Accept(reply));
}

/** Fedify only proves the signer is the activity's actor; keys we act on must live on that actor's origin. */
const sameOrigin = (a: URL | null | undefined, b: URL | null | undefined): boolean => !!a && !!b && a.origin === b.origin;

/** Timeline capture is extra: when it fails, the webmention handling still runs. */
async function safely(capture: () => void | Promise<void>): Promise<void> {
  try {
    await capture();
  } catch (error) {
    console.error("timeline:", error);
  }
}

export async function onUndo(ctx: InboxContext<AppData>, undo: Undo): Promise<void> {
  await safely(() => captureUndo(ctx, undo));
  const inner = await undo.getObject(ctx);
  if (inner instanceof Follow && undo.actorId && inner.objectId) {
    const parsed = ctx.parseUri(inner.objectId);
    if (parsed?.type === "actor" && parsed.identifier === ctx.data.config.actorId) removeFollower(ctx.data.db, parsed.identifier, undo.actorId.href);
  } else if ((inner instanceof Like || inner instanceof Announce) && inner.id) {
    if (isBlocked(undo.actorId, ctx.data.config.blocked)) return;
    if (!sameOrigin(inner.id, undo.actorId) || inner.actorId?.href !== undo.actorId?.href) return;
    await ctx.data.webmentions.delete(inner.id.href);
  }
}
/**
 * Mastodon starts quotes with <p class="quote-inline">RE: <link></p> for software that cannot
 * show quotes. On the site a quote appears under the quoted post, so the line only repeats it.
 */
export const withoutQuoteFallback = (html: string): string =>
  html.replace(/<p\b[^>]*\bclass="[^"]*\bquote-inline\b[^"]*"[^>]*>[\s\S]*?<\/p>/gi, "").trim();

export function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>\s*/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")
    .trim();
}

/** The URL if it is http(s), else null: remote servers can send any scheme. */
export const webUrl = (raw: string | null | undefined): string | null => {
  if (!raw) return null;
  try { const u = new URL(raw); return u.protocol === "http:" || u.protocol === "https:" ? u.href : null; } catch { return null; }
};

interface PostRef { slug: string; url: string }

/** The live post a reference points at, or null. */
export function findPost(data: AppData, raw: string | null | undefined): PostRef | null {
  const wanted = raw ? normalizeUrl(raw) : null;
  if (!wanted) return null;
  for (const row of allPosts(data.db)) {
    if (row.deleted_at) continue;
    const url = postUrl(data.config, row.slug);
    if (normalizeUrl(url) === wanted) return { slug: row.slug, url };
  }
  return null;
}

/** The canonical URL of the live post a reference points at, or null. */
export const knownPost = (data: AppData, raw: string | null | undefined): string | null => findPost(data, raw)?.url ?? null;

export async function authorOf(ctx: Context<AppData>, actor: Actor | null): Promise<Interaction["author"]> {
  if (!actor) return { name: null, url: null, photo: null };
  const icon = await actor.getIcon(ctx).catch(() => null);
  const url = actor.url instanceof URL ? actor.url.href : (actor.url?.href?.href ?? actor.id?.href ?? null);
  return {
    name: actor.name?.toString() ?? actor.preferredUsername?.toString() ?? null,
    url: webUrl(url),
    photo: webUrl(icon?.url instanceof URL ? icon.url.href : null),
  };
}

async function noteInteraction(ctx: InboxContext<AppData>, note: Note, actor: Actor | null): Promise<Interaction | null> {
  let type: Interaction["type"];
  let target = knownPost(ctx.data, note.replyTargetId?.href);
  if (target) {
    type = "reply";
  } else if ((target = knownPost(ctx.data, (note.quoteId ?? note.quoteUrl)?.href))) {
    // Bridgy Fed delivered quotes as mentions of the quoted post; keep doing that.
    type = "mention";
  } else {
    const me = ctx.getActorUri(ctx.data.config.actorId).href;
    let mentioned = false;
    for await (const tag of note.getTags(ctx)) {
      if (tag instanceof Mention && tag.href?.href === me) mentioned = true;
    }
    if (!mentioned) return null;
    type = "mention";
    target = `${ctx.data.config.siteUrl}/`;
  }
  const html = withoutQuoteFallback(note.content?.toString() ?? "");
  const url = note.url instanceof URL ? note.url.href : (note.url?.href?.href ?? null);
  return {
    type,
    target,
    url: webUrl(url) ?? webUrl(note.id?.href),
    author: await authorOf(ctx, actor),
    content: { html, text: htmlToText(html) },
    published: note.published?.toString() ?? null,
    // A reply to someone else's reply is filed as a mention; keep what it answers so the site can thread it.
    ...(type === "mention" && webUrl(note.replyTargetId?.href) ? { reply_to: webUrl(note.replyTargetId?.href) } : {}),
  };
}

const PUBLIC_IDS = new Set([PUBLIC_COLLECTION.href, "https://www.w3.org/ns/activitystreams#Public", "as:Public"]);

/** Public or unlisted: the public collection is addressed in to or cc. Anything else is private. */
export const isPublic = (note: { toIds: URL[]; ccIds: URL[] }): boolean => [...note.toIds, ...note.ccIds].some((id) => PUBLIC_IDS.has(id.href));

async function onNote(ctx: InboxContext<AppData>, activity: Create | Update): Promise<void> {
  if (isBlocked(activity.actorId, ctx.data.config.blocked)) return;
  const note = await activity.getObject(ctx);
  if (!(note instanceof Note) || !note.id) return;
  if (!sameOrigin(note.id, activity.actorId) || note.attributionId?.href !== activity.actorId?.href) return;
  if (!isPublic(note)) {
    // A public reply edited to private must disappear.
    if (activity instanceof Update) await ctx.data.webmentions.delete(note.id.href);
    return;
  }
  const interaction = await noteInteraction(ctx, note, await activity.getActor(ctx));
  if (interaction) await ctx.data.webmentions.put(note.id.href, interaction);
}

export const onCreate = async (ctx: InboxContext<AppData>, create: Create) => {
  await safely(() => captureNote(ctx, create));
  await onNote(ctx, create);
};
export const onUpdate = async (ctx: InboxContext<AppData>, update: Update) => {
  await safely(() => captureNote(ctx, update));
  await onNote(ctx, update);
};

async function onReaction(ctx: InboxContext<AppData>, activity: Like | Announce, type: "like" | "repost"): Promise<void> {
  if (!activity.id || isBlocked(activity.actorId, ctx.data.config.blocked)) return;
  if (!sameOrigin(activity.id, activity.actorId)) return;
  const target = knownPost(ctx.data, activity.objectId?.href);
  if (!target) return;
  const author = await authorOf(ctx, await activity.getActor(ctx));
  await ctx.data.webmentions.put(activity.id.href, {
    type, target, url: author.url ?? webUrl(activity.id.href), author, content: null, published: null,
  });
}

export const onLike = (ctx: InboxContext<AppData>, like: Like) => onReaction(ctx, like, "like");
export const onAnnounce = async (ctx: InboxContext<AppData>, announce: Announce) => {
  await safely(() => captureAnnounce(ctx, announce));
  await onReaction(ctx, announce, "repost");
};

export async function onDelete(ctx: InboxContext<AppData>, del: Delete): Promise<void> {
  if (!del.objectId || isBlocked(del.actorId, ctx.data.config.blocked) || !sameOrigin(del.objectId, del.actorId)) return;
  if (del.objectId.href === del.actorId?.href) await safely(() => { onActorDeleted(ctx.data.db, del.objectId!.href, new Date()); });
  await safely(() => captureDelete(ctx, del));
  await ctx.data.webmentions.delete(del.objectId.href);
}

/**
 * FEP-044f: anyone may quote a live post, so a QuoteRequest gets an Accept whose result is a
 * stored QuoteAuthorization that servers fetch to verify the quote. Like Mastodon, requests for
 * unknown posts get no answer and blocked actors get a Reject.
 */
export async function onQuoteRequest(ctx: InboxContext<AppData>, request: QuoteRequest): Promise<void> {
  if (!request.id || !request.actorId || !sameOrigin(request.id, request.actorId)) return;
  const post = findPost(ctx.data, request.objectId?.href);
  if (!post) return;
  const requester = await request.getActor(ctx);
  if (!isActor(requester) || requester.id?.href !== request.actorId.href) return;
  const identifier = ctx.data.config.actorId;
  const me = ctx.getActorUri(identifier);
  const reply = { id: new URL(`#quote-requests/${crypto.randomUUID()}`, me), actor: me, object: request, to: request.actorId };
  if (isBlocked(request.actorId, ctx.data.config.blocked)) {
    await ctx.sendActivity({ identifier }, requester, new Reject(reply));
    return;
  }
  // The quote post must be the requester's own and actually quote this post (Mastodon's sanity check too).
  const quote = await request.getInstrument(ctx);
  if (!(quote instanceof Note) || !quote.id || !sameOrigin(quote.id, request.actorId)) return;
  if (quote.attributionId?.href !== request.actorId.href) return;
  if (knownPost(ctx.data, (quote.quoteId ?? quote.quoteUrl)?.href) !== post.url) return;
  const authorization = authorizeQuote(ctx.data.db, {
    slug: post.slug, quote_id: quote.id.href, actor_id: request.actorId.href, created_at: new Date().toISOString(),
  });
  const result = ctx.getObjectUri(QuoteAuthorization, { id: authorization.id });
  await ctx.sendActivity({ identifier }, requester, new Accept({ ...reply, result }));
  // The quote's Create may never reach us, so hand it over now; a later Create updates the same interaction.
  if (!isPublic(quote)) return;
  const interaction = await noteInteraction(ctx, quote, requester);
  if (interaction) await ctx.data.webmentions.put(quote.id.href, interaction);
}
