import { describe, expect, it } from "vitest";
import { TID } from "@atproto/common-web";
import { buildPostRecord, buildProfileRecord, rkeyFor } from "../../src/bluesky/records.ts";
import { LOCAL, sitePost } from "../helpers.ts";

const none = { images: [], thumb: null, reply: null };
const blob = (n: number) => ({ $type: "blob", ref: { $link: `b${n}` }, mimeType: "image/jpeg", size: 10 });

describe("rkeyFor", () => {
  it("is a TID at the post's time, stable per slug and different between slugs", () => {
    const a = sitePost({ slug: "a", published: "2026-10-03T14:10:00Z" });
    const key = rkeyFor(a);
    expect(TID.is(key)).toBe(true);
    expect(TID.fromStr(key).timestamp()).toBe(Date.parse("2026-10-03T14:10:00Z") * 1000);
    expect(rkeyFor(a)).toBe(key);
    expect(rkeyFor(sitePost({ slug: "b", published: "2026-10-03T14:10:00Z" }))).not.toBe(key);
  });
});

describe("buildPostRecord", () => {
  it("writes a short post like Bridgy Fed, with the original URL", () => {
    const post = sitePost({ html: "<p>Hello</p>", tags: [{ name: "ai", url: `${LOCAL}/tags/ai` }] });
    expect(buildPostRecord(post, none)).toEqual({
      $type: "app.bsky.feed.post",
      text: "Hello\n\n#ai",
      createdAt: "2026-10-01T10:00:00.000Z",
      langs: ["en"],
      bridgyOriginalUrl: post.url,
      facets: [{ $type: "app.bsky.richtext.facet", index: { byteStart: 7, byteEnd: 10 }, features: [{ $type: "app.bsky.richtext.facet#tag", tag: "ai" }] }],
    });
  });

  it("gives a truncated post a link card and hidden tags", () => {
    const post = sitePost({ html: `<p>${"word ".repeat(100)}</p>`, summary: "Sum", tags: [{ name: "ai", url: "x" }] });
    const r = buildPostRecord(post, none);
    expect(r.tags).toEqual(["ai"]);
    expect(r.embed).toEqual({
      $type: "app.bsky.embed.external",
      external: { uri: post.url, title: "Original post on stephanhagemann.com", description: "Sum" },
    });
  });

  it("always gives an article a link card with title, summary and thumbnail, never an image embed", () => {
    const post = sitePost({ type: "article", title: "Title", summary: "Sum", html: "<p>Body</p>", images: [{ url: `${LOCAL}/i.png`, alt: null }] });
    const r = buildPostRecord(post, { images: [], thumb: blob(1), reply: null });
    expect(r.embed).toEqual({
      $type: "app.bsky.embed.external",
      external: { uri: post.url, title: "Title", description: "Sum", thumb: blob(1) },
    });
  });

  it("embeds images with alt text and aspect ratio, and links the ellipsis when truncated", () => {
    const post = sitePost({ type: "photos", html: `<p>${"word ".repeat(100)}</p>` });
    const r = buildPostRecord(post, {
      images: [{ blob: blob(1), alt: "A tree", aspectRatio: { width: 4, height: 3 } }, { blob: blob(2), alt: null, aspectRatio: null }],
      thumb: null, reply: null,
    });
    expect(r.embed).toEqual({
      $type: "app.bsky.embed.images",
      images: [{ image: blob(1), alt: "A tree", aspectRatio: { width: 4, height: 3 } }, { image: blob(2), alt: "" }],
    });
    const facets = r.facets as { features: { uri?: string }[] }[];
    expect(facets.at(-1)!.features[0].uri).toBe(post.url);
  });

  it("adds reply refs", () => {
    const ref = { root: { uri: "at://r", cid: "cr" }, parent: { uri: "at://p", cid: "cp" } };
    expect(buildPostRecord(sitePost({ type: "reply" }), { ...none, reply: ref }).reply).toEqual(ref);
  });
});

describe("buildProfileRecord", () => {
  it("cuts the bio to 256 graphemes and includes the blobs it has", () => {
    const profile = { name: "Stephan Hagemann", bio: "b".repeat(300), photo: null, banner: null, url: `${LOCAL}/`, links: [] };
    const r = buildProfileRecord(profile, blob(1), null);
    expect(r).toMatchObject({ $type: "app.bsky.actor.profile", displayName: "Stephan Hagemann", avatar: blob(1) });
    expect((r.description as string).length).toBe(256);
    expect((r.description as string).endsWith("…")).toBe(true);
    expect(r).not.toHaveProperty("banner");
  });
});
