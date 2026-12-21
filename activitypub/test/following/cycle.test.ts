import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { followingOnce } from "../../src/following/cycle.ts";
import { followingRows, saveFollowing, newFollowing, saveTimelineEntry, timelineEntries } from "../../src/following/store.ts";
import { buildRemote, connect, makeLocal } from "../helpers.ts";
import { entry } from "./fixtures.ts";

const NOW = new Date("2026-10-09T12:00:00Z");

describe("followingOnce", () => {
  let local: ReturnType<typeof makeLocal>;
  let router: { restore: () => void };
  beforeEach(async () => {
    local = makeLocal();
    router = connect(local, await buildRemote());
  });
  afterEach(() => router.restore());

  it("changes nothing when the list is missing or broken", async () => {
    saveFollowing(local.db, { ...newFollowing("@alice@remote.example", "fediverse", NOW), status: "following" });
    for (const file of [null, { not: "a list" }]) {
      const r = await followingOnce(local.federation, local.data, async () => file, NOW);
      expect(r.fediverse).toBe("unreadable");
    }
    expect(followingRows(local.db).map((r) => r.handle)).toEqual(["@alice@remote.example"]);
  });

  it("reconciles only the fediverse entries and reads the configured path", async () => {
    const seen: string[] = [];
    const r = await followingOnce(local.federation, local.data, async (path) => {
      seen.push(path);
      return [{ handle: "@alice@remote.example" }, { handle: "sarah.bsky.social" }];
    }, NOW);
    expect(seen).toEqual([local.config.followingPath]);
    expect(r.fediverse).toMatchObject({ added: 1 });
    expect(followingRows(local.db).map((r) => r.handle)).toEqual(["@alice@remote.example"]);
  });

  it("unfollows an entry flipped to following: false, and never follows one that was past from the start", async () => {
    saveFollowing(local.db, { ...newFollowing("@alice@remote.example", "fediverse", NOW), status: "following" });
    saveFollowing(local.db, { ...newFollowing("@bob@remote.example", "fediverse", NOW), status: "following" });
    const r = await followingOnce(local.federation, local.data, async () => [
      { handle: "@alice@remote.example", following: false, followed: "2026-09-01", unfollowed: "2026-10-09" },
      { handle: "@bob@remote.example", following: true },
      { handle: "@carol@remote.example", following: false, followed: "2026-08-01", unfollowed: "2026-08-02" },
    ], NOW);
    expect(r.fediverse).toMatchObject({ added: 0, removed: 1 });
    expect(followingRows(local.db).map((x) => x.handle)).toEqual(["@bob@remote.example"]);
  });

  it("still refuses a mass unfollow written as following: false entries", async () => {
    for (const h of ["@a", "@b", "@c", "@d"]) saveFollowing(local.db, { ...newFollowing(`${h}@remote.example`, "fediverse", NOW), status: "following" });
    const r = await followingOnce(local.federation, local.data, async () => [
      { handle: "@a@remote.example" }, ...["@b", "@c", "@d"].map((h) => ({ handle: `${h}@remote.example`, following: false, unfollowed: "2026-10-09" })),
    ], NOW);
    expect(r.fediverse).toMatchObject({ refused: true, removed: 0 });
    expect(followingRows(local.db)).toHaveLength(4);
  });

  it("prunes entries older than 90 days", async () => {
    saveTimelineEntry(local.db, entry({ id: "old", received_at: "2026-07-01T00:00:00Z" }));
    saveTimelineEntry(local.db, entry({ id: "new", received_at: "2026-10-01T00:00:00Z" }));
    expect((await followingOnce(local.federation, local.data, async () => [], NOW)).pruned).toBe(1);
    expect(timelineEntries(local.db).map((e) => e.id)).toEqual(["new"]);
  });
});
