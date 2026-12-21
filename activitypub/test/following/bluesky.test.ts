import { describe, expect, it } from "vitest";
import { openDb } from "../../src/db.ts";
import type { Author, FeedItem } from "../../src/bluesky/client.ts";
import { collectBlueskyTimeline, FOLLOW_COLLECTION, reconcileBluesky } from "../../src/following/bluesky.ts";
import { getFollowing, saveFollowing, newFollowing, timelineEntries } from "../../src/following/store.ts";
import { FakeBluesky } from "../bluesky/fake.ts";

const NOW = new Date("2026-10-09T12:00:00Z");
const JARED = "jaredwhite.indieweb.social.ap.brid.gy";
const sarah: Author = { did: "did:plc:sarah", handle: "sarah.bsky.social", displayName: "Sarah", avatar: "https://cdn.example/s.jpg" };
const zed: Author = { did: "did:plc:zed", handle: "zed.bsky.social" };

function setup() {
  const db = openDb(":memory:");
  const bsky = new FakeBluesky();
  bsky.handles.set("sarah.bsky.social", "did:plc:sarah");
  bsky.handles.set(JARED, "did:plc:jared");
  return { db, bsky };
}

const item = (n: number, author: Author, extra: Partial<FeedItem> = {}): FeedItem => ({
  post: {
    uri: `at://${author.did}/app.bsky.feed.post/p${n}`, author, indexedAt: `2026-10-09T1${n % 10}:00:00Z`, embed: null, labels: [],
    record: { text: `post ${n} https://x.example`, createdAt: `2026-10-09T1${n % 10}:00:00Z`,
      facets: [{ index: { byteStart: 6 + String(n).length, byteEnd: 23 + String(n).length },
        features: [{ $type: "app.bsky.richtext.facet#link", uri: "https://x.example" }] }] },
  },
  replyTo: null, repost: null, ...extra,
});

describe("reconcileBluesky", () => {
  it("writes a follow record for a new handle and adopts one that already exists", async () => {
    const { db, bsky } = setup();
    await bsky.putRecord(FOLLOW_COLLECTION, "existing", { $type: FOLLOW_COLLECTION, subject: "did:plc:jared", createdAt: "2026-01-01T00:00:00Z" });
    await bsky.putRecord(FOLLOW_COLLECTION, "unrelated", { $type: FOLLOW_COLLECTION, subject: "did:plc:other", createdAt: "2026-01-01T00:00:00Z" });
    const r = await reconcileBluesky(db, bsky, [
      { handle: JARED, network: "bluesky" }, { handle: "sarah.bsky.social", network: "bluesky" },
    ], NOW, false);
    expect(r).toMatchObject({ added: 2, followed: 2, failed: 0 });
    const follows = await bsky.listRecords(FOLLOW_COLLECTION);
    expect(follows.map((f) => f.value.subject).sort()).toEqual(["did:plc:jared", "did:plc:other", "did:plc:sarah"]);
    expect(getFollowing(db, JARED)).toMatchObject({ status: "following", target_id: "did:plc:jared", follow_id: bsky.uri(FOLLOW_COLLECTION, "existing") });
    expect(getFollowing(db, "sarah.bsky.social")?.status).toBe("following");
  });

  it("writes one record when two handles resolve to the same account", async () => {
    const { db, bsky } = setup();
    bsky.handles.set("sarah.example.com", "did:plc:sarah");
    await reconcileBluesky(db, bsky, [{ handle: "sarah.bsky.social", network: "bluesky" }, { handle: "sarah.example.com", network: "bluesky" }], NOW, false);
    expect(await bsky.listRecords(FOLLOW_COLLECTION)).toHaveLength(1);
  });

  it("keeps the record when another listed handle still resolves to the same account", async () => {
    const { db, bsky } = setup();
    bsky.handles.set("sarah.example.com", "did:plc:sarah");
    const both = [{ handle: "sarah.bsky.social", network: "bluesky" as const }, { handle: "sarah.example.com", network: "bluesky" as const }];
    await reconcileBluesky(db, bsky, both, NOW, false);
    expect((await reconcileBluesky(db, bsky, [both[0]], NOW, false)).removed).toBe(1);
    expect((await bsky.listRecords(FOLLOW_COLLECTION)).map((f) => f.value.subject)).toEqual(["did:plc:sarah"]);
    expect(getFollowing(db, "sarah.bsky.social")?.status).toBe("following");
    expect(getFollowing(db, "sarah.example.com")).toBeUndefined();
  });

  it("deletes the record when a handle leaves the list, and leaves unrelated records alone", async () => {
    const { db, bsky } = setup();
    await bsky.putRecord(FOLLOW_COLLECTION, "unrelated", { $type: FOLLOW_COLLECTION, subject: "did:plc:other", createdAt: "x" });
    await reconcileBluesky(db, bsky, [{ handle: "sarah.bsky.social", network: "bluesky" }], NOW, false);
    expect((await reconcileBluesky(db, bsky, [], NOW, false)).removed).toBe(1);
    expect((await bsky.listRecords(FOLLOW_COLLECTION)).map((f) => f.value.subject)).toEqual(["did:plc:other"]);
    expect(getFollowing(db, "sarah.bsky.social")).toBeUndefined();
  });

  it("keeps a handle that does not resolve as unresolved and backs off", async () => {
    const { db, bsky } = setup();
    const r = await reconcileBluesky(db, bsky, [{ handle: "nobody.bsky.social", network: "bluesky" }], NOW, false);
    expect(r.failed).toBe(1);
    expect(getFollowing(db, "nobody.bsky.social")).toMatchObject({ status: "unresolved", attempts: 1, next_attempt_at: "2026-10-09T12:15:00.000Z" });
  });

  it("refuses to drop most follows at once unless allowed", async () => {
    const { db, bsky } = setup();
    await reconcileBluesky(db, bsky, [{ handle: JARED, network: "bluesky" }, { handle: "sarah.bsky.social", network: "bluesky" }], NOW, false);
    expect((await reconcileBluesky(db, bsky, [], NOW, false))).toMatchObject({ refused: true, removed: 0 });
    expect((await reconcileBluesky(db, bsky, [], NOW, true)).removed).toBe(2);
  });
});

describe("collectBlueskyTimeline", () => {
  function following(db: ReturnType<typeof openDb>, since = "2026-01-01T00:00:00Z") {
    saveFollowing(db, { ...newFollowing("sarah.bsky.social", "bluesky", NOW), status: "following", target_id: "did:plc:sarah", updated_at: since });
  }

  it("stores posts, replies and reposts from followed accounts only, with links", async () => {
    const { db, bsky } = setup();
    following(db);
    bsky.timeline = [
      item(4, zed, { repost: { by: sarah, uri: "at://did:plc:sarah/app.bsky.feed.repost/r1", indexedAt: "2026-10-09T11:30:00Z" } }),
      item(3, sarah, { replyTo: { uri: "at://did:plc:zed/app.bsky.feed.post/p0", author: zed } }),
      item(2, zed),
      item(1, sarah),
    ];
    expect((await collectBlueskyTimeline(db, bsky, NOW, [])).stored).toBe(3);
    const byId = Object.fromEntries(timelineEntries(db).map((e) => [e.id, e]));
    expect(byId["at://did:plc:sarah/app.bsky.feed.post/p1"]).toMatchObject({
      network: "bluesky", kind: "post", handle: "sarah.bsky.social",
      url: "https://bsky.app/profile/sarah.bsky.social/post/p1",
      author: { name: "Sarah", handle: "@sarah.bsky.social", url: "https://bsky.app/profile/sarah.bsky.social", photo: "https://cdn.example/s.jpg" },
      content_text: "post 1 https://x.example", published: "2026-10-09T11:00:00Z",
    });
    expect(byId["at://did:plc:sarah/app.bsky.feed.post/p1"].content_html).toContain('<a href="https://x.example">');
    expect(byId["at://did:plc:sarah/app.bsky.feed.post/p3"]).toMatchObject({
      kind: "reply", in_reply_to: "https://bsky.app/profile/zed.bsky.social/post/p0", in_reply_to_author: "@zed.bsky.social",
    });
    expect(byId["at://did:plc:sarah/app.bsky.feed.repost/r1"]).toMatchObject({
      kind: "boost", handle: "sarah.bsky.social", boost_of: "at://did:plc:zed/app.bsky.feed.post/p4", author: { handle: "@zed.bsky.social" }, booster: { handle: "@sarah.bsky.social" },
    });
  });

  it("stops paging at the first entry it already has", async () => {
    const { db, bsky } = setup();
    following(db);
    bsky.timeline = [item(2, sarah), item(1, sarah)];
    await collectBlueskyTimeline(db, bsky, NOW, []);
    bsky.timeline = [item(5, sarah), item(4, sarah), item(2, sarah), item(1, sarah)];
    expect((await collectBlueskyTimeline(db, bsky, NOW, [])).stored).toBe(2);
  });

  it("collects images from image embeds", async () => {
    const { db, bsky } = setup();
    following(db);
    bsky.timeline = [item(1, sarah, { post: { ...item(1, sarah).post, embed: {
      $type: "app.bsky.embed.images#view", images: [{ fullsize: "https://cdn.example/f.jpg", thumb: "https://cdn.example/t.jpg", alt: "a dog" }],
    } } })];
    await collectBlueskyTimeline(db, bsky, NOW, []);
    expect(timelineEntries(db)[0].images).toEqual([{ url: "https://cdn.example/f.jpg", alt: "a dog" }]);
  });

  it("skips items from before the follow took effect", async () => {
    const { db, bsky } = setup();
    following(db, "2026-10-09T11:30:00Z");
    bsky.timeline = [item(2, sarah, { post: { ...item(2, sarah).post, indexedAt: "2026-10-09T11:59:00Z" } }), item(1, sarah)];
    expect((await collectBlueskyTimeline(db, bsky, NOW, [])).stored).toBe(1);
    expect(timelineEntries(db).map((e) => e.id)).toEqual(["at://did:plc:sarah/app.bsky.feed.post/p2"]);
  });

  it("marks labelled media sensitive and skips posts hidden from logged-out viewers", async () => {
    const { db, bsky } = setup();
    following(db);
    const labelled = (n: number, labels: string[]) => item(n, sarah, { post: { ...item(n, sarah).post, labels } });
    bsky.timeline = [labelled(3, ["!no-unauthenticated"]), labelled(2, ["graphic-media"]), labelled(1, [])];
    expect((await collectBlueskyTimeline(db, bsky, NOW, [])).stored).toBe(2);
    const byId = Object.fromEntries(timelineEntries(db).map((e) => [e.id, e]));
    expect(byId["at://did:plc:sarah/app.bsky.feed.post/p2"]).toMatchObject({ sensitive: true, content_warning: null });
    expect(byId["at://did:plc:sarah/app.bsky.feed.post/p1"]).toMatchObject({ sensitive: false, content_warning: null });
    expect(byId["at://did:plc:sarah/app.bsky.feed.post/p3"]).toBeUndefined();
  });

  it("skips posts from authors who opted out of logged-out viewers", async () => {
    const { db, bsky } = setup();
    following(db);
    const noAuthAuthor: Author = { ...sarah, labels: ["!no-unauthenticated"] };
    bsky.timeline = [
      item(2, noAuthAuthor),
      item(1, sarah),
    ];
    expect((await collectBlueskyTimeline(db, bsky, NOW, [])).stored).toBe(1);
    const byId = Object.fromEntries(timelineEntries(db).map((e) => [e.id, e]));
    expect(byId["at://did:plc:sarah/app.bsky.feed.post/p2"]).toBeUndefined();
    expect(byId["at://did:plc:sarah/app.bsky.feed.post/p1"]).toBeDefined();
  });

  it("skips blocked authors and boosters, and reposts of our own posts", async () => {
    const { db, bsky } = setup();
    following(db);
    saveFollowing(db, { ...newFollowing("zed.bsky.social", "bluesky", NOW), status: "following", target_id: "did:plc:zed", updated_at: "2026-01-01T00:00:00Z" });
    const me: Author = { did: bsky.did, handle: "stephanhagemann.com" };
    const repost = (by: Author, r: string) => ({ repost: { by, uri: `at://${by.did}/app.bsky.feed.repost/${r}`, indexedAt: "2026-10-09T11:30:00Z" } });
    bsky.timeline = [
      item(5, me, repost(sarah, "r1")), // our own post, reposted
      item(4, zed, repost(sarah, "r2")), // a blocked author, reposted
      item(3, sarah, repost(zed, "r3")), // reposted by a blocked follow
      item(2, zed), // a blocked follow's own post
      item(1, sarah),
    ];
    expect((await collectBlueskyTimeline(db, bsky, NOW, ["zed.bsky.social"])).stored).toBe(1);
    expect(timelineEntries(db).map((e) => e.id)).toEqual(["at://did:plc:sarah/app.bsky.feed.post/p1"]);
  });

  it("knows a reply from its record even when the parent is not shown", async () => {
    const { db, bsky } = setup();
    following(db);
    const reply = item(1, sarah);
    reply.post.record = { ...reply.post.record, reply: { root: { uri: "at://x/y/z", cid: "c" }, parent: { uri: "at://x/y/z", cid: "c" } } };
    bsky.timeline = [reply];
    await collectBlueskyTimeline(db, bsky, NOW, []);
    expect(timelineEntries(db)[0]).toMatchObject({ kind: "reply", in_reply_to: null, in_reply_to_author: null });
  });

  it("does nothing when nobody is followed on Bluesky", async () => {
    const { db, bsky } = setup();
    bsky.timeline = [item(1, sarah)];
    expect((await collectBlueskyTimeline(db, bsky, NOW, [])).stored).toBe(0);
  });
});
