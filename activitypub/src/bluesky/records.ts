import { createHash } from "node:crypto";
import { TID } from "@atproto/common-web";
import { kindFor, type SitePost, type SiteProfile } from "../site.ts";
import type { ReplyRef } from "./client.ts";
import { composePostText, graphemes } from "./text.ts";

export const POST_COLLECTION = "app.bsky.feed.post";
export const PROFILE_COLLECTION = "app.bsky.actor.profile";

/** The same post always gets the same key, so a retried putRecord overwrites instead of duplicating. */
export function rkeyFor(post: SitePost): string {
  const clock = parseInt(createHash("sha256").update(post.slug).digest("hex").slice(0, 8), 16) % 1024;
  return TID.fromTime(Date.parse(post.published) * 1000, clock).toString();
}

export interface PostParts {
  images: { blob: unknown; alt: string | null; aspectRatio: { width: number; height: number } | null }[];
  thumb: unknown | null;
  reply: ReplyRef | null;
}

export function buildPostRecord(post: SitePost, parts: PostParts): Record<string, unknown> {
  const article = kindFor(post.type) === "article";
  const imageEmbed = !article && parts.images.length > 0;
  const composed = composePostText(post, { linkEllipsis: imageEmbed });
  const record: Record<string, unknown> = {
    $type: POST_COLLECTION,
    text: composed.text,
    createdAt: new Date(post.published).toISOString(),
    langs: ["en"],
    bridgyOriginalUrl: post.url,
  };
  if (composed.facets.length) record.facets = composed.facets;
  if (composed.hiddenTags.length) record.tags = composed.hiddenTags.slice(0, 8);
  if (parts.reply) record.reply = parts.reply;
  if (imageEmbed) {
    record.embed = {
      $type: "app.bsky.embed.images",
      images: parts.images.slice(0, 4).map((i) => ({ image: i.blob, alt: i.alt ?? "", ...(i.aspectRatio ? { aspectRatio: i.aspectRatio } : {}) })),
    };
  } else if (article || composed.truncated) {
    record.embed = {
      $type: "app.bsky.embed.external",
      external: {
        uri: post.url,
        title: post.title ?? `Original post on ${new URL(post.url).hostname}`,
        description: post.summary ?? "",
        ...(parts.thumb ? { thumb: parts.thumb } : {}),
      },
    };
  }
  return record;
}

const cut = (s: string, max: number): string => {
  const g = graphemes(s);
  return g.length <= max ? s : `${g.slice(0, max - 1).join("").trimEnd()}…`;
};

export function buildProfileRecord(profile: SiteProfile, avatar: unknown | null, banner: unknown | null): Record<string, unknown> {
  return {
    $type: PROFILE_COLLECTION,
    displayName: cut(profile.name, 64),
    description: cut(profile.bio, 256),
    ...(avatar ? { avatar } : {}),
    ...(banner ? { banner } : {}),
  };
}
