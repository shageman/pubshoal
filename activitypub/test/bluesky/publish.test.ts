import { describe, expect, it } from "vitest";
import { blueskyPosts, openDb, saveBlueskyPost } from "../../src/db.ts";
import type { ImageLoader } from "../../src/bluesky/media.ts";
import { publishAccount, type PublishInput } from "../../src/bluesky/publish.ts";
import { rkeyFor } from "../../src/bluesky/records.ts";
import { postHash, type SitePost } from "../../src/site.ts";
import { LOCAL, sitePost } from "../helpers.ts";
import { FakeBluesky } from "./fake.ts";

const loadImage: ImageLoader = async () => ({ bytes: new Uint8Array(10), mimeType: "image/png", aspectRatio: { width: 2, height: 1 } });
const profile = { name: "Stephan", bio: "Bio", photo: `${LOCAL}/me.jpg`, banner: null, url: `${LOCAL}/`, links: [] };

function setup() {
  const db = openDb(":memory:");
  const bsky = new FakeBluesky();
  const run = (posts: SitePost[] | null, extra: Partial<PublishInput> = {}) =>
    publishAccount({ db, client: bsky, posts, profile: null, allowMassDelete: false, loadImage, ...extra });
  return { db, bsky, run };
}

const a = sitePost({ slug: "a", published: "2026-10-01T10:00:00Z" });
const b = sitePost({ slug: "b", published: "2026-10-02T10:00:00Z" });
/** A first run with an empty feed records nothing (as in A), so tests start from one seed post. */
const seed = sitePost({ slug: "seed", published: "2026-01-01T00:00:00Z" });

describe("publishAccount", () => {
  it("records everything silently on the first run, then posts only new posts", async () => {
    const { db, bsky, run } = setup();
    expect(await run([a])).toMatchObject({ created: 0 });
    expect(bsky.calls).toEqual([]);
    expect(blueskyPosts(db)[0]).toMatchObject({ slug: "a", status: "backlog", uri: null });
    const report = await run([b, a]);
    expect(report).toMatchObject({ created: 1, updated: 0 });
    expect(bsky.calls).toEqual([`put app.bsky.feed.post/${rkeyFor(b)}`]);
    expect(blueskyPosts(db).find((r) => r.slug === "b")).toMatchObject({ status: "sent", rkey: rkeyFor(b) });
  });

  it("on the first run adopts migrated records by their bridgyOriginalUrl", async () => {
    const { db, bsky, run } = setup();
    bsky.records.set("app.bsky.feed.post/3old", { cid: "c0", value: { text: "old", bridgyOriginalUrl: `${a.url}/` } });
    expect(await run([b, a])).toMatchObject({ matched: 1, created: 0 });
    expect(bsky.calls).toEqual([]);
    const rows = blueskyPosts(db);
    expect(rows.find((r) => r.slug === "a")).toMatchObject({ status: "sent", rkey: "3old", uri: `at://did:plc:me/app.bsky.feed.post/3old`, cid: "c0" });
    expect(rows.find((r) => r.slug === "b")).toMatchObject({ status: "backlog", uri: null });
  });

  it("updates a sent post in place and leaves a changed backlog post unpublished", async () => {
    const { db, bsky, run } = setup();
    bsky.records.set("app.bsky.feed.post/3old", { cid: "c0", value: { bridgyOriginalUrl: a.url } });
    await run([b, a]);
    const changed = [{ ...b, html: "<p>new b</p>" }, { ...a, html: "<p>new a</p>" }];
    expect(await run(changed)).toMatchObject({ created: 0, updated: 1 });
    expect(bsky.calls).toEqual(["put app.bsky.feed.post/3old"]);
    expect(bsky.records.get("app.bsky.feed.post/3old")!.value.text).toBe("new a");
    expect(blueskyPosts(db).find((r) => r.slug === "b")).toMatchObject({ status: "backlog", hash: postHash(changed[0]) });
  });

  it("retries a failed put next cycle under the same record key", async () => {
    const { bsky, run } = setup();
    await run([seed]);
    bsky.failPut = 1;
    expect(await run([seed, a])).toMatchObject({ created: 0 });
    expect(await run([seed, a])).toMatchObject({ created: 1 });
    expect(bsky.calls).toEqual([`put app.bsky.feed.post/${rkeyFor(a)}`, `put app.bsky.feed.post/${rkeyFor(a)}`]);
    expect(bsky.records.size).toBe(1);
  });

  it("deletes sent records of removed posts, and only marks backlog ones", async () => {
    const { db, bsky, run } = setup();
    await run([a]);            // a: backlog
    await run([b, a]);         // b: sent
    bsky.calls.length = 0;
    expect(await run([])).toMatchObject({ halted: "empty" });
    expect(await run([sitePost({ slug: "c" })])).toMatchObject({ deleted: 2 });
    expect(bsky.calls).toEqual([`put app.bsky.feed.post/${rkeyFor(sitePost({ slug: "c" }))}`, `delete app.bsky.feed.post/${rkeyFor(b)}`]);
    expect(blueskyPosts(db).filter((r) => r.deleted_at).map((r) => r.slug)).toEqual(["a", "b"]);
  });

  it("refuses mass deletions unless allowed, and does nothing on an unreadable feed", async () => {
    const { bsky, run } = setup();
    const many = ["1", "2", "3", "4", "5"].map((s) => sitePost({ slug: s }));
    await run(many);
    expect(await run(null)).toMatchObject({ halted: "unreadable" });
    expect(await run([many[0]])).toMatchObject({ halted: "mass-delete", deleted: 0 });
    expect(await run([many[0]], { allowMassDelete: true })).toMatchObject({ halted: null, deleted: 4 });
    expect(bsky.calls).toEqual([]); // all were backlog: nothing to delete remotely
  });

  it("threads replies to Bluesky posts and skips the rest without retrying", async () => {
    const { db, bsky, run } = setup();
    await run([seed]);
    const parentUri = "at://did:plc:alice/app.bsky.feed.post/3p";
    bsky.handles.set("alice.test", "did:plc:alice");
    bsky.remotePosts.set(parentUri, { uri: parentUri, cid: "cp", record: {} });
    const toBsky = sitePost({ slug: "r1", type: "reply", in_reply_to: "https://bsky.app/profile/alice.test/post/3p" });
    const toFedi = sitePost({ slug: "r2", type: "reply", in_reply_to: "https://ruby.social/@x/1" });
    const toGone = sitePost({ slug: "r3", type: "reply", in_reply_to: "https://bsky.app/profile/gone.test/post/3x" });
    expect(await run([seed, toBsky, toFedi, toGone])).toMatchObject({ created: 1, skippedReplies: 2 });
    expect(bsky.records.get(`app.bsky.feed.post/${rkeyFor(toBsky)}`)!.value.reply)
      .toEqual({ root: { uri: parentUri, cid: "cp" }, parent: { uri: parentUri, cid: "cp" } });
    expect(blueskyPosts(db).filter((r) => r.status === "skipped").map((r) => r.slug)).toEqual(["r2", "r3"]);
    bsky.calls.length = 0;
    await run([seed, toBsky, toFedi, toGone]);
    expect(bsky.calls).toEqual([]);
  });

  it("uploads images for posts and a thumbnail for articles", async () => {
    const { bsky, run } = setup();
    await run([seed]);
    const photos = sitePost({ slug: "p", type: "photos", images: [{ url: `${LOCAL}/1.png`, alt: "one" }, { url: `${LOCAL}/2.png`, alt: null }] });
    const article = sitePost({ slug: "art", type: "article", title: "T", images: [{ url: `${LOCAL}/3.png`, alt: null }] });
    await run([seed, photos, article]);
    expect(bsky.blobs).toHaveLength(3);
    expect((bsky.records.get(`app.bsky.feed.post/${rkeyFor(photos)}`)!.value.embed as { $type: string }).$type).toBe("app.bsky.embed.images");
    expect((bsky.records.get(`app.bsky.feed.post/${rkeyFor(article)}`)!.value.embed as { external: { thumb?: unknown } }).external.thumb).toBeDefined();
  });

  it("writes the profile on the first run, then only when it changes", async () => {
    const { bsky, run } = setup();
    expect(await run([a], { profile })).toMatchObject({ profileUpdated: true, created: 0 });
    expect(bsky.calls).toEqual(["put app.bsky.actor.profile/self"]);
    expect(bsky.records.get("app.bsky.actor.profile/self")!.value).toMatchObject({ description: "Bio", displayName: "Stephan" });
    expect(bsky.blobs).toHaveLength(1);
    bsky.calls.length = 0;
    expect(await run([a], { profile })).toMatchObject({ profileUpdated: false });
    expect(bsky.calls).toEqual([]);
    expect(await run([a], { profile: { ...profile, bio: "New bio" } })).toMatchObject({ profileUpdated: true });
    expect(bsky.records.get("app.bsky.actor.profile/self")!.value).toMatchObject({ description: "New bio", displayName: "Stephan" });
    expect(bsky.blobs).toHaveLength(2);
  });

  it("skips a post it cannot build a record key for on the first run", async () => {
    const { db, run } = setup();
    const bad = sitePost({ slug: "bad", published: "not a date" });
    await run([a, bad]);
    expect(blueskyPosts(db).map((r) => r.slug)).toEqual(["a"]);
  });

  it("does not touch posts already up to date", async () => {
    const { bsky, run, db } = setup();
    saveBlueskyPost(db, { slug: "a", hash: postHash(a), rkey: "3x", uri: "at://did:plc:me/app.bsky.feed.post/3x", cid: "c", status: "sent" });
    expect(await run([a])).toMatchObject({ created: 0, updated: 0, deleted: 0 });
    expect(bsky.calls).toEqual([]);
  });

  it("keeps a restored backlog post unpublished", async () => {
    const { db, bsky, run } = setup();
    await run([a, b]);
    await run([b]);
    await run([a, b]);
    expect(bsky.calls).toEqual([]);
    expect(blueskyPosts(db).find((r) => r.slug === "a")).toMatchObject({ status: "backlog", deleted_at: null });
  });

  it("deletes the record of a sent reply that was later skipped", async () => {
    const { db, bsky, run } = setup();
    await run([seed]);
    const parentUri = "at://did:plc:alice/app.bsky.feed.post/3p";
    bsky.handles.set("alice.test", "did:plc:alice");
    bsky.remotePosts.set(parentUri, { uri: parentUri, cid: "cp", record: {} });
    const reply = sitePost({ slug: "r1", type: "reply", in_reply_to: "https://bsky.app/profile/alice.test/post/3p" });
    await run([seed, reply]);
    bsky.remotePosts.delete(parentUri);
    bsky.calls.length = 0;
    await run([seed, { ...reply, html: "<p>edited</p>" }]);
    expect(bsky.calls).toEqual([]);
    expect(blueskyPosts(db).find((r) => r.slug === "r1")).toMatchObject({ status: "skipped", rkey: rkeyFor(reply) });
    expect(blueskyPosts(db).find((r) => r.slug === "r1")!.uri).not.toBeNull();
    await run([seed]);
    expect(bsky.calls).toEqual([`delete app.bsky.feed.post/${rkeyFor(reply)}`]);
  });
});
