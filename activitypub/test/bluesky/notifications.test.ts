import { describe, expect, it } from "vitest";
import { getState, openDb, recentInteractions, saveBlueskyPost } from "../../src/db.ts";
import type { BlueskyNotification } from "../../src/bluesky/client.ts";
import { isBlockedAuthor, mapNotification, pollNotifications, type NotificationContext } from "../../src/bluesky/notifications.ts";
import { FakeSink, LOCAL } from "../helpers.ts";
import { FakeBluesky } from "./fake.ts";

const OURS = "at://did:plc:me/app.bsky.feed.post/3ours";
const POST_URL = `${LOCAL}/posts/a`;
const alice = { did: "did:plc:alice", handle: "alice.test", displayName: "Alice", avatar: "https://cdn.example/alice.jpg" };
let seq = 0;
const notif = (reason: string, record: Record<string, unknown>, extra: Partial<BlueskyNotification> = {}): BlueskyNotification => {
  seq++;
  const collection = reason === "like" ? "app.bsky.feed.like" : reason === "repost" ? "app.bsky.feed.repost" : "app.bsky.feed.post";
  return {
    uri: `at://did:plc:alice/${collection}/3n${seq}`, cid: `c${seq}`, author: alice, reason,
    record: { createdAt: "2026-10-04T10:00:00.000Z", ...record }, indexedAt: new Date(Date.UTC(2026, 9, 4, 10) + seq * 1000).toISOString(), ...extra,
  };
};
const ctx: NotificationContext = { siteUrl: LOCAL, blocked: [], postUrlFor: (uri) => (uri === OURS ? POST_URL : null) };
const ref = (uri: string) => ({ uri, cid: "x" });

describe("mapNotification", () => {
  it("maps a reply to our post", () => {
    const n = notif("reply", { text: "Nice!", reply: { root: ref(OURS), parent: ref(OURS) } });
    expect(mapNotification(n, ctx)).toEqual({
      key: n.uri, type: "reply", subjectUri: n.uri,
      interaction: {
        type: "reply", target: POST_URL, url: `https://bsky.app/profile/alice.test/post/${n.uri.split("/").pop()}`,
        author: { name: "Alice", url: "https://bsky.app/profile/alice.test", photo: "https://cdn.example/alice.jpg" },
        content: { html: "<p>Nice!</p>", text: "Nice!" }, published: "2026-10-04T10:00:00.000Z",
      },
    });
  });

  it("maps likes and reposts of our posts to the author's profile", () => {
    const like = mapNotification(notif("like", { subject: ref(OURS) }), ctx)!;
    expect(like).toMatchObject({ type: "like", subjectUri: OURS, interaction: { type: "like", target: POST_URL, url: "https://bsky.app/profile/alice.test", content: null } });
    expect(mapNotification(notif("repost", { subject: ref(OURS) }), ctx)).toMatchObject({ type: "repost", subjectUri: OURS });
  });

  it("maps quotes (plain and with media) to mentions of the quoted post", () => {
    expect(mapNotification(notif("quote", { text: "q", embed: { $type: "app.bsky.embed.record", record: ref(OURS) } }), ctx))
      .toMatchObject({ type: "mention", interaction: { type: "mention", target: POST_URL } });
    expect(mapNotification(notif("quote", { text: "q", embed: { $type: "app.bsky.embed.recordWithMedia", record: { record: ref(OURS) } } }), ctx))
      .toMatchObject({ type: "mention", interaction: { target: POST_URL } });
  });

  it("maps mentions to the homepage, unless they reply to our post", () => {
    expect(mapNotification(notif("mention", { text: "@me hi" }), ctx)!.interaction.target).toBe(`${LOCAL}/`);
    expect(mapNotification(notif("mention", { text: "x", reply: { root: ref(OURS), parent: ref(OURS) } }), ctx))
      .toMatchObject({ type: "reply", interaction: { type: "reply", target: POST_URL } });
  });

  it("maps a mention that quotes our post to a mention of that post", () => {
    expect(mapNotification(notif("mention", { text: "@me q", embed: { $type: "app.bsky.embed.record", record: ref(OURS) } }), ctx))
      .toMatchObject({ type: "mention", interaction: { type: "mention", target: POST_URL } });
  });

  it("ignores other reasons, other people's posts, malformed records and blocked authors", () => {
    expect(mapNotification(notif("follow", {}), ctx)).toBeNull();
    expect(mapNotification(notif("like-via-repost", { subject: ref(OURS) }), ctx)).toBeNull();
    expect(mapNotification(notif("like", { subject: ref("at://did:plc:bob/app.bsky.feed.post/1") }), ctx)).toBeNull();
    expect(mapNotification(notif("reply", { reply: "garbage" }), ctx)).toBeNull();
    expect(mapNotification(notif("like", { subject: null }), ctx)).toBeNull();
    expect(mapNotification(notif("quote", { embed: 5 }), ctx)).toBeNull();
    expect(mapNotification(notif("like", { subject: ref(OURS) }), { ...ctx, blocked: ["did:plc:alice"] })).toBeNull();
  });

  it("blocks by DID, handle or handle domain", () => {
    expect(isBlockedAuthor(alice, ["alice.test"])).toBe(true);
    expect(isBlockedAuthor(alice, ["test"])).toBe(true);
    expect(isBlockedAuthor(alice, ["did:plc:alice"])).toBe(true);
    expect(isBlockedAuthor(alice, ["other.test", "https://remote.example/users/x"])).toBe(false);
  });

  it("uses the DID in URLs when the handle is invalid", () => {
    const n = notif("reply", { text: "x", reply: { root: ref(OURS), parent: ref(OURS) } }, { author: { did: "did:plc:x", handle: "handle.invalid" } });
    expect(mapNotification(n, ctx)!.interaction).toMatchObject({ author: { name: "handle.invalid", url: "https://bsky.app/profile/did:plc:x", photo: null } });
  });
});

describe("pollNotifications", () => {
  function setup() {
    const db = openDb(":memory:");
    saveBlueskyPost(db, { slug: "a", hash: "h", rkey: "3ours", uri: OURS, cid: "c", status: "sent" });
    const bsky = new FakeBluesky();
    const sink = new FakeSink();
    const poll = () => pollNotifications({ db, client: bsky, sink, siteUrl: LOCAL, postPath: "/posts/{slug}", blocked: [], now: () => new Date("2026-10-04T12:00:00Z") });
    return { db, bsky, sink, poll };
  }
  const like = () => notif("like", { subject: ref(OURS) });

  it("ignores the backlog on the first run, then hands over new notifications oldest first", async () => {
    const { db, bsky, sink, poll } = setup();
    bsky.notifications = [like()];
    expect(await poll()).toMatchObject({ handed: 0 });
    const [n1, n2, n3] = [like(), notif("follow", {}), like()];
    bsky.notifications = [n3, n2, n1, ...bsky.notifications];
    expect(await poll()).toEqual({ handed: 2, ignored: 1, stopped: false });
    expect(sink.puts.map((p) => p.key)).toEqual([n1.uri, n3.uri]);
    expect(recentInteractions(db, "2026-01-01T00:00:00Z").map((r) => r.key).sort()).toEqual([n1.uri, n3.uri].sort());
    expect(await poll()).toMatchObject({ handed: 0 });
  });

  it("leaves a mark on a first run with no notifications, so later ones are handed over", async () => {
    const { db, bsky, sink, poll } = setup();
    await poll();
    expect(getState(db, "bluesky_mark:main")).not.toBeNull();
    bsky.notifications = [like()];
    expect(await poll()).toMatchObject({ handed: 1 });
    expect(sink.puts).toHaveLength(1);
  });

  it("stops at a failed handover and resumes there next cycle", async () => {
    const { bsky, sink, poll } = setup();
    bsky.notifications = [like()];
    await poll();
    const [n1, n2] = [like(), like()];
    bsky.notifications = [n2, n1, ...bsky.notifications];
    sink.failures = 1;
    expect(await poll()).toEqual({ handed: 0, ignored: 0, stopped: true });
    expect(await poll()).toEqual({ handed: 2, ignored: 0, stopped: false });
    expect(sink.puts.map((p) => p.key)).toEqual([n1.uri, n2.uri]);
  });

  it("ignores a notification that cannot be mapped and carries on", async () => {
    const { bsky, sink, poll } = setup();
    bsky.notifications = [like()];
    await poll();
    const bad = notif("reply", { text: "x", reply: { root: ref(OURS), parent: ref(OURS) } }, { uri: "not-an-at-uri" });
    const good = like();
    bsky.notifications = [good, bad, ...bsky.notifications];
    expect(await poll()).toEqual({ handed: 1, ignored: 1, stopped: false });
    expect(sink.puts.map((p) => p.key)).toEqual([good.uri]);
  });
});
