import type { DatabaseSync } from "node:sqlite";
import type { Context } from "@fedify/fedify";
import { Article, Endpoints, Hashtag, Image, InteractionPolicy, InteractionRule, Mention, Note, Person, PropertyValue, PUBLIC_COLLECTION, QuoteAuthorization } from "@fedify/vocab";
import { Temporal } from "temporal-polyfill";
import { getState, type PostRow, type QuoteAuthorizationRow } from "./db.ts";
import type { Config } from "./config.ts";
import type { AppData } from "./federation.ts";
import { kindFor, parseProfile, type SitePost, type SiteProfile } from "./site.ts";

type ActorKeyPair = Awaited<ReturnType<Context<AppData>["getActorKeyPairs"]>>[number];

/** Compare URLs the way people mean them: no www., trailing slash or fragment; case-insensitive host. */
export function normalizeUrl(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  return `${u.protocol}//${host}${u.port ? `:${u.port}` : ""}${u.pathname.replace(/\/+$/, "")}${u.search}`;
}

const MEDIA_TYPES: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
};

export function mediaTypeFor(url: string): string | undefined {
  const ext = new URL(url).pathname.split(".").pop()?.toLowerCase();
  return ext ? MEDIA_TYPES[ext] : undefined;
}

type PostUrls = Pick<Config, "siteUrl" | "postPath">;

/** A post's page URL, which is also its fediverse ID. */
export function postUrl(config: PostUrls, slug: string): string {
  return `${config.siteUrl}${config.postPath.replace("{slug}", slug)}`;
}

export function buildPost(ctx: Context<AppData>, row: PostRow): Note | Article {
  const { actorId } = ctx.data.config;
  const post = JSON.parse(row.data) as SitePost;
  const tags: (Hashtag | Mention)[] = post.tags.map(
    (t) => new Hashtag({ href: new URL(t.url), name: `#${t.name.replace(/\s+/g, "")}` }),
  );
  const ccs = [ctx.getFollowersUri(actorId)];
  if (row.reply_author) {
    ccs.push(new URL(row.reply_author));
    tags.push(new Mention({ href: new URL(row.reply_author), name: row.reply_author_name ?? row.reply_author }));
  }
  const values = {
    id: new URL(postUrl(ctx.data.config, row.slug)),
    attribution: ctx.getActorUri(actorId),
    content: post.html,
    url: new URL(post.url),
    published: Temporal.Instant.from(post.published),
    updated: row.updated_at ? Temporal.Instant.from(row.updated_at) : null,
    to: PUBLIC_COLLECTION,
    ccs,
    attachments: post.images.map((i) => new Image({ url: new URL(i.url), mediaType: mediaTypeFor(i.url), name: i.alt })),
    tags,
    replyTarget: row.reply_target ? new URL(row.reply_target) : null,
    // FEP-044f: Mastodon only offers to quote posts that advertise who may; anyone may, and QuoteRequests are accepted.
    interactionPolicy: new InteractionPolicy({ canQuote: new InteractionRule({ automaticApproval: PUBLIC_COLLECTION }) }),
  };
  return kindFor(post.type) === "article"
    ? new Article({ ...values, name: post.title, summary: post.summary })
    : new Note(values);
}

/** FEP-044f approval stamp; servers verify a quote against these three properties. */
export function buildQuoteAuthorization(ctx: Context<AppData>, row: QuoteAuthorizationRow): QuoteAuthorization {
  return new QuoteAuthorization({
    id: ctx.getObjectUri(QuoteAuthorization, { id: row.id }),
    attribution: ctx.getActorUri(ctx.data.config.actorId),
    interactingObject: new URL(row.quote_id),
    interactionTarget: new URL(postUrl(ctx.data.config, row.slug)),
  });
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function buildPerson(ctx: Context<AppData>, keys: ActorKeyPair[], profile: SiteProfile | null): Person {
  const { siteUrl: site, actorId, username, alsoKnownAs } = ctx.data.config;
  const image = (url: string | null) => (url ? new Image({ url: new URL(url), mediaType: mediaTypeFor(url) }) : null);
  return new Person({
    id: ctx.getActorUri(actorId),
    preferredUsername: username,
    name: profile?.name ?? null,
    summary: profile ? `<p>${escapeHtml(profile.bio)}</p>` : null,
    url: new URL(profile ? profile.url : `${site}/`),
    icon: image(profile?.photo ?? null),
    image: image(profile?.banner ?? null),
    aliases: [new URL(`${site}/`), ...alsoKnownAs.map((u) => new URL(u))],
    attachments: profile
      ? profile.links.map((l) => new PropertyValue({
          name: l.name,
          value: `<a href="${escapeHtml(l.url)}" rel="me">${escapeHtml(l.url.replace(/^https?:\/\//, ""))}</a>`,
        }))
      : [],
    manuallyApprovesFollowers: false,
    discoverable: true,
    inbox: ctx.getInboxUri(actorId),
    outbox: ctx.getOutboxUri(actorId),
    followers: ctx.getFollowersUri(actorId),
    endpoints: new Endpoints({ sharedInbox: ctx.getInboxUri() }),
    publicKey: keys[0]?.cryptographicKey ?? null,
    assertionMethods: keys.map((k) => k.multikey),
  });
}

export function loadProfile(db: DatabaseSync): SiteProfile | null {
  const json = getState(db, "profile");
  return json ? parseProfile(JSON.parse(json)) : null;
}
