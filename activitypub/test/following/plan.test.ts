import { describe, expect, it } from "vitest";
import { normalizeHandle, parseFollowing } from "../../src/following/list.ts";
import { backoff, isDue, planReconcile } from "../../src/following/plan.ts";
import { newFollowing, type FollowingRow } from "../../src/following/store.ts";

const NOW = new Date("2026-10-09T12:00:00Z");
const row = (handle: string, overrides: Partial<FollowingRow> = {}): FollowingRow =>
  ({ ...newFollowing(handle, handle.includes("@") ? "fediverse" : "bluesky", NOW), status: "following", ...overrides });

describe("normalizeHandle", () => {
  it("tells the networks apart and writes each handle one way", () => {
    expect(normalizeHandle(" Alice@Remote.Example ")).toEqual({ handle: "@alice@remote.example", network: "fediverse" });
    expect(normalizeHandle("@alice@remote.example")).toEqual({ handle: "@alice@remote.example", network: "fediverse" });
    expect(normalizeHandle("@Sarah.bsky.social")).toEqual({ handle: "sarah.bsky.social", network: "bluesky" });
    expect(normalizeHandle("jaredwhite.indieweb.social.ap.brid.gy")).toEqual({
      handle: "jaredwhite.indieweb.social.ap.brid.gy", network: "bluesky",
    });
  });

  it("rejects things that are not handles", () => {
    for (const bad of ["", "alice", "@a@b@c", "https://remote.example/@alice", "has space.bsky.social"]) {
      expect(normalizeHandle(bad)).toBeNull();
    }
  });
});

describe("parseFollowing", () => {
  it("reads the build's list and drops duplicates written differently", () => {
    expect(parseFollowing([
      { handle: "@alice@remote.example", network: "fediverse" },
      { handle: "Alice@Remote.Example", network: "fediverse" },
      { handle: "bob.bsky.social", network: "bluesky" },
    ])).toEqual([
      { handle: "@alice@remote.example", network: "fediverse" },
      { handle: "bob.bsky.social", network: "bluesky" },
    ]);
  });

  it("returns null for anything malformed, so nothing is unfollowed", () => {
    expect(parseFollowing(null)).toBeNull();
    expect(parseFollowing({ handle: "x" })).toBeNull();
    expect(parseFollowing([{ handle: "not a handle" }])).toBeNull();
    expect(parseFollowing([])).toEqual([]);
    expect(parseFollowing([{ handle: "a.bsky.social", following: "false" }])).toBeNull();
    expect(parseFollowing([{ handle: "a.bsky.social", followed: "yesterday" }])).toBeNull();
  });

  it("treats following: false like an absent entry, and keeps the dates out of the plan", () => {
    expect(parseFollowing([
      { handle: "@alice@remote.example", following: true, followed: "2026-09-01" },
      { handle: "bob.bsky.social", following: false, followed: "2026-08-01", unfollowed: "2026-09-01" },
    ])).toEqual([{ handle: "@alice@remote.example", network: "fediverse" }]);
  });
});

describe("planReconcile", () => {
  it("adds new handles and removes ones that left the list", () => {
    const plan = planReconcile(
      [{ handle: "@alice@remote.example", network: "fediverse" }, { handle: "@carol@remote.example", network: "fediverse" }],
      [row("@alice@remote.example"), row("@bob@remote.example"), row("@dan@remote.example"), row("@erin@remote.example")],
      false,
    );
    expect(plan.add.map((e) => e.handle)).toEqual(["@carol@remote.example"]);
    expect(plan.remove.map((r) => r.handle)).toEqual(["@bob@remote.example", "@dan@remote.example", "@erin@remote.example"]);
    expect(plan.refused).toBe(true);
  });

  it("refuses an emptied list but allows it when told to", () => {
    const rows = [row("@a@x.example"), row("@b@x.example")];
    expect(planReconcile([], rows, false).refused).toBe(true);
    expect(planReconcile([], rows, true).refused).toBe(false);
  });

  it("never refuses a single removal, and does not count gone follows", () => {
    expect(planReconcile([], [row("@a@x.example")], false).refused).toBe(false);
    const rows = [row("@a@x.example"), row("@b@x.example"), row("@c@x.example", { status: "gone" }), row("@d@x.example", { status: "gone" })];
    expect(planReconcile([{ handle: "@a@x.example", network: "fediverse" }], rows, false).refused).toBe(false);
  });
});

describe("retry timing", () => {
  it("backs off from 15 minutes, doubling, up to a day", () => {
    expect(backoff(1, NOW)).toBe("2026-10-09T12:15:00.000Z");
    expect(backoff(3, NOW)).toBe("2026-10-09T13:00:00.000Z");
    expect(backoff(30, NOW)).toBe("2026-10-10T12:00:00.000Z");
  });

  it("is due when there is no next attempt or it has passed, and only while unresolved or pending", () => {
    expect(isDue(row("@a@x.example", { status: "unresolved" }), NOW)).toBe(true);
    expect(isDue(row("@a@x.example", { status: "pending", next_attempt_at: "2026-10-09T11:00:00.000Z" }), NOW)).toBe(true);
    expect(isDue(row("@a@x.example", { status: "pending", next_attempt_at: "2026-10-10T00:00:00.000Z" }), NOW)).toBe(false);
    for (const status of ["following", "rejected", "gone", "moved"] as const) {
      expect(isDue(row("@a@x.example", { status }), NOW)).toBe(false);
    }
  });
});
