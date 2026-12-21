import { describe, expect, it } from "vitest";
import { openDb } from "../../src/db.ts";
import {
  deleteFollowing, deleteTimelineEntry, deleteTimelineFor, followedTarget, followingRows, getFollowing, hasTimelineEntry,
  newFollowing, pruneTimeline, saveFollowing, saveTimelineEntry, starEntry, starredEntries, starredIds, timelineEntries,
  unstarEntry,
} from "../../src/following/store.ts";

import { entry } from "./fixtures.ts";

const NOW = new Date("2026-10-09T12:00:00Z");

describe("following store", () => {
  it("creates, finds, updates and deletes follows", () => {
    const db = openDb(":memory:");
    const row = newFollowing("@alice@remote.example", "fediverse", NOW);
    expect(row).toMatchObject({ status: "unresolved", attempts: 0, next_attempt_at: null, updated_at: NOW.toISOString() });
    saveFollowing(db, row);
    saveFollowing(db, newFollowing("bob.bsky.social", "bluesky", NOW));
    saveFollowing(db, { ...row, status: "following", target_id: "https://remote.example/users/alice" });
    expect(followingRows(db).map((r) => r.handle)).toEqual(["@alice@remote.example", "bob.bsky.social"]);
    expect(followingRows(db, "bluesky").map((r) => r.handle)).toEqual(["bob.bsky.social"]);
    expect(getFollowing(db, "@alice@remote.example")?.status).toBe("following");
    expect(followedTarget(db, "fediverse", "https://remote.example/users/alice")?.handle).toBe("@alice@remote.example");
    expect(followedTarget(db, "bluesky", "https://remote.example/users/alice")).toBeUndefined();
    deleteFollowing(db, "@alice@remote.example");
    expect(getFollowing(db, "@alice@remote.example")).toBeUndefined();
  });

  it("stores timeline entries newest received first, round-tripping JSON fields", () => {
    const db = openDb(":memory:");
    saveTimelineEntry(db, entry());
    saveTimelineEntry(db, entry({ id: "b", received_at: "2026-10-09T11:30:00Z", booster: { name: "B", handle: null, url: null, photo: null } }));
    expect(timelineEntries(db).map((e) => e.id)).toEqual(["b", "https://remote.example/notes/1"]);
    expect(timelineEntries(db)[1]).toEqual(entry());
    expect(hasTimelineEntry(db, "b")).toBe(true);
  });

  it("round-trips content warnings and sensitive media", () => {
    const db = openDb(":memory:");
    saveTimelineEntry(db, entry({ content_warning: "spoilers", sensitive: true }));
    expect(timelineEntries(db)[0]).toEqual(entry({ content_warning: "spoilers", sensitive: true }));
  });

  it("keeps the first received time when an entry is saved again (an edit)", () => {
    const db = openDb(":memory:");
    saveTimelineEntry(db, entry());
    saveTimelineEntry(db, entry({ content_text: "edited", received_at: "2026-10-09T12:00:00Z" }));
    expect(timelineEntries(db)[0]).toMatchObject({ content_text: "edited", received_at: "2026-10-09T11:01:00Z" });
  });

  it("deletes one entry, everything from one followed account, and entries older than a cutoff", () => {
    const db = openDb(":memory:");
    saveTimelineEntry(db, entry({ id: "1" }));
    saveTimelineEntry(db, entry({ id: "2", handle: "bob.bsky.social" }));
    saveTimelineEntry(db, entry({ id: "3", received_at: "2026-07-01T00:00:00Z" }));
    deleteTimelineEntry(db, "1");
    expect(pruneTimeline(db, "2026-07-11T12:00:00Z")).toBe(1);
    deleteTimelineFor(db, "bob.bsky.social");
    expect(timelineEntries(db)).toEqual([]);
  });

  it("keeps starred entries through pruning, unfollowing and deletion, showing the latest edit while there is one", () => {
    const db = openDb(":memory:");
    saveTimelineEntry(db, entry({ id: "1" }));
    saveTimelineEntry(db, entry({ id: "2", handle: "bob.bsky.social" }));
    expect(starEntry(db, "missing", NOW)).toBe(false);
    expect(starEntry(db, "1", NOW)).toBe(true);
    expect(starEntry(db, "2", new Date("2026-10-10T12:00:00Z"))).toBe(true);
    expect(starredIds(db)).toEqual(["2", "1"]);
    saveTimelineEntry(db, entry({ id: "1", content_text: "edited" }));
    expect(starredEntries(db)[1]).toEqual({ ...entry({ id: "1", content_text: "edited" }), starred_at: NOW.toISOString() });
    pruneTimeline(db, "2030-01-01T00:00:00Z");
    expect(timelineEntries(db)).toEqual([]);
    expect(starredEntries(db).map((e) => [e.id, e.content_text])).toEqual([["2", "hi"], ["1", "hi"]]);
    expect(starEntry(db, "1", NOW)).toBe(true); // already starred: stays starred
    unstarEntry(db, "2");
    expect(starredIds(db)).toEqual(["1"]);
  });
});
