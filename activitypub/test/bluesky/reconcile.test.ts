import { describe, expect, it } from "vitest";
import { markBlueskyDeleted, openDb, recentInteractions, recordInteraction, saveBlueskyPost } from "../../src/db.ts";
import { reconcileIfDue } from "../../src/bluesky/reconcile.ts";
import { FakeSink } from "../helpers.ts";
import { FakeBluesky } from "./fake.ts";

const OURS = "at://did:plc:me/app.bsky.feed.post/3ours";
const NOW = new Date("2026-10-04T12:00:00Z");
const reply = (n: number) => `at://did:plc:u${n}/app.bsky.feed.post/3r${n}`;

function setup() {
  const db = openDb(":memory:");
  const bsky = new FakeBluesky();
  const sink = new FakeSink();
  const run = (now = NOW) => reconcileIfDue({ db, client: bsky, sink, days: 30, now });
  return { db, bsky, sink, run };
}

describe("reconcileIfDue", () => {
  it("removes deleted replies, unliked likes and undone reposts within the window", async () => {
    const { db, bsky, sink, run } = setup();
    const at = "2026-10-01T00:00:00Z";
    recordInteraction(db, reply(1), "reply", reply(1), at);
    recordInteraction(db, reply(2), "mention", reply(2), at);
    recordInteraction(db, "at://did:plc:a/app.bsky.feed.like/1", "like", OURS, at);
    recordInteraction(db, "at://did:plc:b/app.bsky.feed.like/2", "like", OURS, at);
    recordInteraction(db, "at://did:plc:c/app.bsky.feed.repost/3", "repost", OURS, at);
    recordInteraction(db, reply(9), "reply", reply(9), "2026-08-01T00:00:00Z"); // outside the window
    bsky.remotePosts.set(reply(1), { uri: reply(1), cid: "c", record: {} });
    bsky.likes.set(OURS, new Set(["did:plc:a"]));
    expect(await run()).toEqual({ checked: 5, removed: 3 });
    expect(sink.deletes.sort()).toEqual([reply(2), "at://did:plc:b/app.bsky.feed.like/2", "at://did:plc:c/app.bsky.feed.repost/3"].sort());
    expect(recentInteractions(db, "2026-09-01T00:00:00Z").map((r) => r.key).sort())
      .toEqual([reply(1), "at://did:plc:a/app.bsky.feed.like/1"].sort());
  });

  it("runs at most once a day", async () => {
    const { run } = setup();
    expect(await run()).not.toBeNull();
    expect(await run(new Date(NOW.getTime() + 3_600_000))).toBeNull();
    expect(await run(new Date(NOW.getTime() + 86_400_000))).not.toBeNull();
  });

  it("deletes nothing when lookups fail or a whole batch comes back empty", async () => {
    const { db, bsky, sink, run } = setup();
    for (let i = 1; i <= 5; i++) recordInteraction(db, reply(i), "reply", reply(i), "2026-10-01T00:00:00Z");
    expect(await run()).toEqual({ checked: 5, removed: 0 }); // AppView knows none of 5: treated as a hiccup
    bsky.failGetPosts = true;
    expect(await run(new Date(NOW.getTime() + 86_400_000))).toEqual({ checked: 5, removed: 0 });
    expect(sink.deletes).toEqual([]);
  });

  it("skips likes/reposts when AppView returns empty set for batch of 5+ on same subject", async () => {
    const { db, bsky, sink, run } = setup();
    const at = "2026-10-01T00:00:00Z";
    for (let i = 1; i <= 5; i++) recordInteraction(db, `at://did:plc:l${i}/app.bsky.feed.like/${i}`, "like", OURS, at);
    // bsky.likes does not have an entry for OURS, so likedBy returns empty Set
    expect(await run()).toEqual({ checked: 5, removed: 0 });
    expect(sink.deletes).toEqual([]);
  });

  it("removes likes/reposts with fewer than 5 when AppView returns empty set", async () => {
    const { db, bsky, sink, run } = setup();
    const at = "2026-10-01T00:00:00Z";
    recordInteraction(db, "at://did:plc:x/app.bsky.feed.like/1", "like", OURS, at);
    recordInteraction(db, "at://did:plc:y/app.bsky.feed.like/2", "like", OURS, at);
    recordInteraction(db, "at://did:plc:z/app.bsky.feed.repost/3", "repost", OURS, at);
    // bsky.likes does not have an entry for OURS, so likedBy returns empty Set
    expect(await run()).toEqual({ checked: 3, removed: 3 });
    expect(sink.deletes.sort()).toEqual([
      "at://did:plc:x/app.bsky.feed.like/1",
      "at://did:plc:y/app.bsky.feed.like/2",
      "at://did:plc:z/app.bsky.feed.repost/3"
    ].sort());
  });

  it("removes likes and reposts of a post we deleted even though Bluesky cannot look them up", async () => {
    const { db, bsky, sink, run } = setup();
    saveBlueskyPost(db, { slug: "gone", hash: "h", rkey: "3ours", uri: OURS, cid: "c", status: "sent" });
    markBlueskyDeleted(db, "gone", "2026-10-02T00:00:00Z");
    const at = "2026-10-01T00:00:00Z";
    for (let i = 1; i <= 6; i++) recordInteraction(db, `at://did:plc:a${i}/app.bsky.feed.like/${i}`, "like", OURS, at);
    recordInteraction(db, "at://did:plc:b/app.bsky.feed.repost/1", "repost", OURS, at);
    bsky.likedBy = async () => { throw new Error("InternalServerError"); };
    bsky.repostedBy = async () => { throw new Error("InternalServerError"); };
    expect(await run()).toEqual({ checked: 7, removed: 7 });
    expect(sink.deletes).toHaveLength(7);
  });

  it("still removes nothing when the lookup fails for a live post", async () => {
    const { db, bsky, sink, run } = setup();
    saveBlueskyPost(db, { slug: "live", hash: "h", rkey: "3ours", uri: OURS, cid: "c", status: "sent" });
    recordInteraction(db, "at://did:plc:a/app.bsky.feed.like/1", "like", OURS, "2026-10-01T00:00:00Z");
    bsky.likedBy = async () => { throw new Error("InternalServerError"); };
    expect(await run()).toEqual({ checked: 1, removed: 0 });
    expect(sink.deletes).toEqual([]);
  });
});
