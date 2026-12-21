import { describe, expect, it } from "vitest";
import { addFollower, followerProfiles, openDb } from "../../src/db.ts";
import { followerEntries, syncBlueskyFollowers } from "../../src/following/followers.ts";
import { FakeBluesky } from "../bluesky/fake.ts";

const ME = "stephanhagemann.com";
const T1 = new Date("2026-10-01T12:00:00Z");
const T2 = new Date("2026-10-12T12:00:00Z");
const person = (n: number) => ({ did: `did:plc:p${n}`, handle: `p${n}.bsky.social`, displayName: `P${n}` });

describe("followers", () => {
  it("keeps when a fediverse follower first followed across repeated Follows", () => {
    const db = openDb(":memory:");
    addFollower(db, ME, "https://r.example/u/a", "https://r.example/u/a/inbox", null, { handle: "@a@r.example", name: "A", url: null }, T1);
    addFollower(db, ME, "https://r.example/u/a", "https://r.example/u/a/inbox", null, { handle: null, name: null, url: null }, T2);
    expect(followerProfiles(db, ME)).toEqual([
      { actor_id: "https://r.example/u/a", handle: "@a@r.example", name: "A", url: null, followed_at: T1.toISOString() },
    ]);
  });

  it("syncs Bluesky followers over all pages, keeping first-seen times and dropping unfollowers", async () => {
    const db = openDb(":memory:");
    const bsky = new FakeBluesky();
    bsky.followers = [person(1), person(2), person(3)];
    expect(await syncBlueskyFollowers(db, bsky, T1)).toEqual({ followers: 3, complete: true });
    bsky.followers = [person(4), person(1), person(3)];
    await syncBlueskyFollowers(db, bsky, T2);
    expect(followerEntries(db, "stephanhagemann.com").map((f) => [f.handle, f.since])).toEqual([
      ["p4.bsky.social", T2.toISOString()],
      ["p1.bsky.social", T1.toISOString()],
      ["p3.bsky.social", T1.toISOString()],
    ]);
  });

  it("removes nobody when the AppView fails midway", async () => {
    const db = openDb(":memory:");
    const bsky = new FakeBluesky();
    bsky.followers = [person(1), person(2), person(3)];
    await syncBlueskyFollowers(db, bsky, T1);
    bsky.followers = [person(1)];
    bsky.getFollowers = async () => { throw new Error("appview down"); };
    await expect(syncBlueskyFollowers(db, bsky, T2)).rejects.toThrow("appview down");
    expect(followerEntries(db, "stephanhagemann.com")).toHaveLength(3);
  });

  it("lists both networks, newest first, with unknown dates and handles last", () => {
    const db = openDb(":memory:");
    db.prepare("INSERT INTO followers (identifier, actor_id, inbox_id) VALUES (?, ?, ?)").run(ME, "https://old.example/u/x", "https://old.example/inbox");
    addFollower(db, ME, "https://r.example/u/a", "https://r.example/inbox", null, { handle: "@a@r.example", name: "A", url: "https://r.example/@a" }, T2);
    db.prepare("INSERT INTO bluesky_followers VALUES (?, ?, ?, ?)").run("did:plc:b", "b.bsky.social", null, T1.toISOString());
    expect(followerEntries(db, "stephanhagemann.com")).toEqual([
      { handle: "@a@r.example", network: "fediverse", name: "A", url: "https://r.example/@a", since: T2.toISOString() },
      { handle: "b.bsky.social", network: "bluesky", name: null, url: "https://bsky.app/profile/did:plc:b", since: T1.toISOString() },
      { handle: "https://old.example/u/x", network: "fediverse", name: null, url: "https://old.example/u/x", since: null },
    ]);
  });
});
