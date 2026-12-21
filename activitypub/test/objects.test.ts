import { describe, expect, it } from "vitest";
import { Article, Hashtag, Image, Mention, Note, PropertyValue } from "@fedify/vocab";
import { savePost, getPost, type PostRow } from "../src/db.ts";
import { buildPerson, buildPost, mediaTypeFor, normalizeUrl, postUrl } from "../src/objects.ts";
import { postHash } from "../src/site.ts";
import { LOCAL, makeLocal, sitePost } from "./helpers.ts";

function store(local: ReturnType<typeof makeLocal>, post = sitePost(), extra: Partial<PostRow> = {}): PostRow {
  savePost(local.db, { slug: post.slug, hash: postHash(post), data: JSON.stringify(post),
    reply_target: null, reply_author: null, reply_author_name: null, published: post.published, ...extra });
  return getPost(local.db, post.slug)!;
}

describe("objects", () => {
  it("normalizes URLs the way people mean them", () => {
    expect(normalizeUrl("https://WWW.StephanHagemann.com/posts/x/#c")).toBe("https://stephanhagemann.com/posts/x");
    expect(normalizeUrl("not a url")).toBeNull();
    expect(postUrl({ siteUrl: LOCAL, postPath: "/posts/{slug}" }, "x")).toBe(`${LOCAL}/posts/x`);
    expect(postUrl({ siteUrl: "https://example.org", postPath: "/notes/{slug}.html" }, "x")).toBe("https://example.org/notes/x.html");
    expect(mediaTypeFor("https://x/a.JPG")).toBe("image/jpeg");
    expect(mediaTypeFor("https://x/a")).toBeUndefined();
  });

  it("builds a Note with content, images and hashtags", async () => {
    const local = makeLocal();
    const ctx = local.federation.createContext(new URL(LOCAL), local.data);
    const row = store(local, sitePost({ type: "photos", images: [{ url: `${LOCAL}/images/a.png`, alt: "A" }],
      tags: [{ name: "coding agents", url: `${LOCAL}/tags/coding---agents` }] }));
    const note = buildPost(ctx, row);
    expect(note).toBeInstanceOf(Note);
    expect(note.id?.href).toBe(`${LOCAL}/posts/2026-10-01-10-00-00-hello`);
    expect(note.content?.toString()).toBe("<p>Hello there</p>");
    expect(note.attributionId?.href).toBe(`${LOCAL}/ap/users/stephanhagemann.com`);
    const [img] = await Array.fromAsync(note.getAttachments());
    expect(img).toBeInstanceOf(Image);
    expect((img as Image).mediaType).toBe("image/png");
    const [tag] = await Array.fromAsync(note.getTags());
    expect(tag).toBeInstanceOf(Hashtag);
    expect((tag as Hashtag).name?.toString()).toBe("#codingagents");
    expect(note.ccIds.map((u) => u.href)).toEqual([`${LOCAL}/ap/users/stephanhagemann.com/followers`]);
  });

  it("builds an Article with title and summary", () => {
    const local = makeLocal();
    const ctx = local.federation.createContext(new URL(LOCAL), local.data);
    const article = buildPost(ctx, store(local, sitePost({ type: "article", title: "On packs" })));
    expect(article).toBeInstanceOf(Article);
    expect(article.name?.toString()).toBe("On packs");
    expect(article.summary?.toString()).toBe("Hello there");
  });

  it("threads replies and mentions the replied-to author", async () => {
    const local = makeLocal();
    const ctx = local.federation.createContext(new URL(LOCAL), local.data);
    const note = buildPost(ctx, store(local, sitePost({ type: "reply" }), {
      reply_target: "https://remote.example/notes/1", reply_author: "https://remote.example/users/alice",
      reply_author_name: "@alice@remote.example" }));
    expect(note.replyTargetId?.href).toBe("https://remote.example/notes/1");
    expect(note.ccIds.map((u) => u.href)).toContain("https://remote.example/users/alice");
    const mention = (await Array.fromAsync(note.getTags())).find((t) => t instanceof Mention) as Mention;
    expect(mention.name?.toString()).toBe("@alice@remote.example");
  });

  it("builds the site's Person with profile, links and old identities", async () => {
    const local = makeLocal();
    const ctx = local.federation.createContext(new URL(LOCAL), local.data);
    const keys = await ctx.getActorKeyPairs("stephanhagemann.com");
    const person = buildPerson(ctx, keys, {
      name: "Stephan Hagemann", bio: "Structure <3", photo: `${LOCAL}/images/root/stephan_profile.jpg`,
      banner: `${LOCAL}/images/root/stephan2.jpg`, url: `${LOCAL}/`, links: [{ name: "GitHub", url: "https://github.com/shageman/" }] });
    expect(person.name?.toString()).toBe("Stephan Hagemann");
    expect(person.summary?.toString()).toBe("<p>Structure &lt;3</p>");
    expect(person.url?.toString()).toBe(`${LOCAL}/`);
    expect(person.aliasIds.map((u) => u.href)).toEqual([`${LOCAL}/`, "https://web.brid.gy/stephanhagemann.com", "did:plc:6xkonga6gapmfxcvrkctashf"]);
    const [link] = await Array.fromAsync(person.getAttachments());
    expect((link as PropertyValue).name?.toString()).toBe("GitHub");
    expect(person.discoverable).toBe(true);
  });
});
