import { describe, expect, it } from "vitest";
import { buildTimeline } from "../../src/app/timelineModel.ts";
import { followRows } from "../../src/app/followList.ts";
import { parseFollowList } from "../../src/following/list.ts";
import type { FollowingRow, StarredEntry, TimelineEntry } from "../../src/following/store.ts";

const NOW = new Date("2026-10-10T12:00:00Z");
const entry = (id: string, received_at: string, extra: Partial<TimelineEntry> = {}): TimelineEntry => ({
  id, network: "fediverse", kind: "post", handle: "@a@x.example", url: `https://x.example/${id}`,
  author: { name: "A", handle: null, url: null, photo: null }, booster: null, boost_of: null, in_reply_to: null,
  in_reply_to_author: null, content_html: null, content_text: null, content_warning: null, sensitive: false, images: [],
  published: received_at, received_at, ...extra,
});
const starred = (e: TimelineEntry, at = "2026-10-09T11:00:00Z"): StarredEntry => ({ ...e, starred_at: at });
const tl = (entries: TimelineEntry[], s: StarredEntry[] = [], followers: { since: string | null }[] = []) =>
  buildTimeline({ entries, starred: s, followers: followers.map((f) => ({ handle: "h", network: "fediverse" as const, name: null, url: null, ...f })), now: NOW });
const ids = (es: { id: string }[]) => es.map((e) => e.id);

describe("timeline model (port of Posts::Timeline)", () => {
  it("falls back to received_at when published does not parse", () => {
    const t = tl([entry("a", "2026-10-09T10:00:00Z", { published: "garbage" }), entry("b", "2026-10-09T11:00:00Z", { published: "2026-02-30T10:00:00Z" }),
      entry("c", "2026-10-09T12:00:00Z", { published: "" })]);
    expect(t.entries.map((e) => e.published === e.received_at)).toEqual([true, true, true]);
  });

  it("orders entries with the same time by id, newest first", () => {
    expect(ids(tl([entry("a", "2026-10-09T10:00:00Z"), entry("b", "2026-10-09T10:00:00Z")]).entries)).toEqual(["b", "a"]);
  });

  it("splits the main page into the last 7 days and the week before", () => {
    const t = tl([entry("old", "2026-09-20T10:00:00Z"), entry("a", "2026-10-09T10:00:00Z"), entry("b", "2026-10-01T10:00:00Z"), entry("c", "2026-10-08T10:00:00Z")]);
    expect(t.sections().map(([title, es]) => [title, ids(es)])).toEqual([["Last 7 days", ["a", "c"]], ["The week before", ["b"]]]);
    expect(t.latestReceived).toBe("2026-10-09T10:00:00Z");
  });

  it("groups older entries by ISO week, newest week first, and shows nothing older than 30 days", () => {
    const t = tl([entry("w38", "2026-09-16T10:00:00Z"), entry("w39", "2026-09-22T10:00:00Z"), entry("w39b", "2026-09-25T23:00:00Z"),
      entry("in", "2026-09-11T12:00:00Z"), entry("out", "2026-09-10T11:59:59Z")]);
    expect([...t.archive()].map(([week, es]) => [week, ids(es)])).toEqual([["2026-W39", ["w39b", "w39"]], ["2026-W38", ["w38"]], ["2026-W37", ["in"]]]);
    expect(ids(t.week("2026-W38")!)).toEqual(["w38"]);
    expect(t.week("2020-W01")).toBeUndefined();
  });

  it("hides entries behind a content warning or a sensitive flag", () => {
    const t = tl([entry("cw", "2026-10-09T10:00:00Z", { content_warning: "spoilers" }), entry("ws", "2026-10-09T10:00:00Z", { content_warning: "  " }),
      entry("nsfw", "2026-10-09T10:00:00Z", { sensitive: true })]);
    expect(Object.fromEntries(t.entries.map((e) => [e.id, t.hidden(e)]))).toEqual({ cw: true, ws: false, nsfw: true });
  });

  it("keeps starred entries, however old or pruned, below the sections", () => {
    const a = entry("a", "2026-10-09T10:00:00Z"), b = entry("b", "2026-09-20T10:00:00Z");
    const t = tl([a, b], [starred(a), starred(b), starred(entry("gone", "2025-01-01T10:00:00Z"))]);
    expect(ids(t.earlierStarred())).toEqual(["b", "gone"]);
    expect(t.isStarred(a)).toBe(true);
  });

  it("reads the newest follower time, ignoring ones that do not parse", () => {
    const t = tl([], [], [{ since: "2026-10-09T10:00:00Z" }, { since: "garbage" }, { since: null }]);
    expect(t.followers.map((f) => f.since)).toEqual(["2026-10-09T10:00:00Z", null, null]);
    expect(t.latestFollowerSince).toBe("2026-10-09T10:00:00Z");
    expect(tl([]).latestFollowerSince).toBeNull();
  });
});

const service = (handle: string, status: FollowingRow["status"], extra: Partial<FollowingRow> = {}): FollowingRow => ({
  handle, network: handle.startsWith("@") ? "fediverse" : "bluesky", target_id: null, inbox_id: null, follow_id: null, status,
  moved_to: null, last_error: null, attempts: 0, next_attempt_at: null, updated_at: "2026-10-10T00:00:00Z", ...extra,
});
const listed = (handle: string, extra: Record<string, unknown> = {}) => ({ handle, ...extra });

describe("follow list (port of Posts::FollowList)", () => {
  it("parses following.json with optional past follows and dates, and rejects anything invalid", () => {
    expect(parseFollowList([{ handle: "Ann@X.example" }, { handle: "b.bsky.social", following: false, followed: "2026-09-01", unfollowed: "2026-09-10T08:00:00Z" },
      { handle: "c.bsky.social", following: true, followed: "2026-09-01" }, { handle: "@ann@x.example" }])).toEqual([
      { handle: "@ann@x.example", network: "fediverse", past: false, followed: null, unfollowed: null },
      { handle: "b.bsky.social", network: "bluesky", past: true, followed: "2026-09-01", unfollowed: "2026-09-10T08:00:00Z" },
      { handle: "c.bsky.social", network: "bluesky", past: false, followed: "2026-09-01", unfollowed: null },
    ]);
    for (const bad of [null, {}, ["x"], [{ handle: "bad handle" }], [{ handle: "a.bsky.social", following: "no" }], [{ handle: "a.bsky.social", followed: "nope" }],
      [{ handle: "a.bsky.social", unfollowed: "2026-02-30" }], [{ handle: "a.bsky.social", followed: 5 }], [{ handle: "a.bsky.social", followed: "2026-09-01T10:00:00" }]]) {
      expect(parseFollowList(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("orders attention first, then current follows, then past ones newest first", () => {
    const entries = parseFollowList([listed("b.bsky.social"), listed("@z@x.example"), listed("a.bsky.social"), listed("@m@x.example"),
      listed("old.bsky.social", { following: false, followed: "2026-09-01", unfollowed: "2026-09-10" }),
      listed("older.bsky.social", { following: false, followed: "2026-08-01", unfollowed: "2026-08-10" }),
      listed("old.bsky.social", { following: false, followed: "2026-07-01", unfollowed: "2026-09-10" })])!;
    const rows = followRows(entries, [service("b.bsky.social", "following"), service("@z@x.example", "pending"), service("a.bsky.social", "following"),
      service("@m@x.example", "unresolved", { last_error: "no actor" })]);
    expect(rows.map((r) => [r.handle, r.status])).toEqual([["@m@x.example", "unresolved"], ["@z@x.example", "pending"], ["a.bsky.social", "following"],
      ["b.bsky.social", "following"], ["old.bsky.social", "unfollowed"], ["old.bsky.social", "unfollowed"], ["older.bsky.social", "unfollowed"]]);
    expect(rows.map((r) => r.followed).slice(-3)).toEqual(["2026-09-01", "2026-07-01", "2026-08-01"]);
    expect(rows.map((r) => r.attention)).toEqual([true, true, false, false, false, false, false]);
  });

  it("gives an unknown current follow a status and keeps stale service rows visible", () => {
    const rows = followRows(parseFollowList([listed("new.bsky.social")])!, [service("left.bsky.social", "following", { last_error: "boom" })]);
    expect(rows.map((r) => [r.handle, r.status, r.lastError])).toEqual([["left.bsky.social", "following", "not in following.json · boom"], ["new.bsky.social", "not synced yet", null]]);
    expect(rows.every((r) => r.attention)).toBe(true);
  });

  it("keys a handle's current and past rows apart", () => {
    const rows = followRows(parseFollowList([listed("again.bsky.social"), listed("again.bsky.social", { following: false, followed: "2026-09-01", unfollowed: "2026-09-10" })])!,
      [service("again.bsky.social", "following")]);
    expect(rows.map((r) => r.key)).toEqual(["again.bsky.social", "again.bsky.social 2026-09-01"]);
  });
});
