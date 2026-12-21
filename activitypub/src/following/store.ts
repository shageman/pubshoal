import type { DatabaseSync } from "node:sqlite";

export type Network = "fediverse" | "bluesky";
export type FollowStatus = "unresolved" | "pending" | "following" | "rejected" | "gone" | "moved";

/** One entry of the follow list and where following it stands. */
export interface FollowingRow {
  handle: string;
  network: Network;
  /** Actor URL (fediverse) or DID (Bluesky), once resolved. */
  target_id: string | null;
  inbox_id: string | null;
  /** Our Follow activity's id, or the Bluesky follow record's at:// URI. */
  follow_id: string | null;
  status: FollowStatus;
  moved_to: string | null;
  last_error: string | null;
  attempts: number;
  next_attempt_at: string | null;
  updated_at: string;
}

export interface Person { name: string | null; handle: string | null; url: string | null; photo: string | null }
export type TimelineKind = "post" | "reply" | "boost";

export interface TimelineEntry {
  id: string;
  network: Network;
  kind: TimelineKind;
  /** The followed account this entry came from (for a boost, the booster). */
  handle: string;
  /** The original post, for reading and for replying from a session. */
  url: string;
  author: Person;
  booster: Person | null;
  /** For a boost, the id of the boosted original, so deleting it removes the boost. */
  boost_of: string | null;
  in_reply_to: string | null;
  in_reply_to_author: string | null;
  content_html: string | null;
  content_text: string | null;
  /** The author's content warning (a Mastodon CW), shown before the content. */
  content_warning: string | null;
  /** Media to hide until clicked: marked sensitive, behind a CW, or labelled on Bluesky. */
  sensitive: boolean;
  images: { url: string; alt: string | null }[];
  published: string;
  received_at: string;
}

// Only the site's account follows; the account column is always the same value.
const ACCOUNT = "main";

export function initFollowingSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS following (
      account TEXT NOT NULL, handle TEXT NOT NULL, network TEXT NOT NULL,
      target_id TEXT, inbox_id TEXT, follow_id TEXT, status TEXT NOT NULL,
      moved_to TEXT, last_error TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (account, handle));
    CREATE TABLE IF NOT EXISTS timeline (
      account TEXT NOT NULL, id TEXT NOT NULL, network TEXT NOT NULL, kind TEXT NOT NULL,
      handle TEXT NOT NULL, url TEXT NOT NULL, author TEXT NOT NULL, booster TEXT, boost_of TEXT,
      in_reply_to TEXT, in_reply_to_author TEXT, content_html TEXT, content_text TEXT,
      content_warning TEXT, sensitive INTEGER NOT NULL DEFAULT 0,
      images TEXT NOT NULL DEFAULT '[]', published TEXT NOT NULL, received_at TEXT NOT NULL,
      PRIMARY KEY (account, id));
    CREATE INDEX IF NOT EXISTS timeline_received ON timeline (account, received_at);
    CREATE TABLE IF NOT EXISTS starred (
      account TEXT NOT NULL, id TEXT NOT NULL, entry TEXT NOT NULL, starred_at TEXT NOT NULL,
      PRIMARY KEY (account, id));
  `);
}

const FOLLOW_COLS =
  "handle, network, target_id, inbox_id, follow_id, status, moved_to, last_error, attempts, next_attempt_at, updated_at";

export function newFollowing(handle: string, network: Network, now: Date): FollowingRow {
  return {
    handle, network, target_id: null, inbox_id: null, follow_id: null, status: "unresolved",
    moved_to: null, last_error: null, attempts: 0, next_attempt_at: null, updated_at: now.toISOString(),
  };
}

export function followingRows(db: DatabaseSync, network?: Network): FollowingRow[] {
  const rows = network
    ? db.prepare(`SELECT ${FOLLOW_COLS} FROM following WHERE account = ? AND network = ? ORDER BY handle`).all(ACCOUNT, network)
    : db.prepare(`SELECT ${FOLLOW_COLS} FROM following WHERE account = ? ORDER BY handle`).all(ACCOUNT);
  return rows as unknown as FollowingRow[];
}

export function getFollowing(db: DatabaseSync, handle: string): FollowingRow | undefined {
  return db.prepare(`SELECT ${FOLLOW_COLS} FROM following WHERE account = ? AND handle = ?`).get(ACCOUNT, handle) as
    FollowingRow | undefined;
}

export function saveFollowing(db: DatabaseSync, row: FollowingRow): void {
  db.prepare(
    `INSERT INTO following (account, ${FOLLOW_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(account, handle) DO UPDATE SET network = excluded.network, target_id = excluded.target_id,
       inbox_id = excluded.inbox_id, follow_id = excluded.follow_id, status = excluded.status,
       moved_to = excluded.moved_to, last_error = excluded.last_error, attempts = excluded.attempts,
       next_attempt_at = excluded.next_attempt_at, updated_at = excluded.updated_at`,
  ).run(ACCOUNT, row.handle, row.network, row.target_id, row.inbox_id, row.follow_id, row.status, row.moved_to,
    row.last_error, row.attempts, row.next_attempt_at, row.updated_at);
}

export function deleteFollowing(db: DatabaseSync, handle: string): void {
  db.prepare("DELETE FROM following WHERE account = ? AND handle = ?").run(ACCOUNT, handle);
}

/** The follow whose resolved target (actor URL or DID) this is. */
export function followedTarget(db: DatabaseSync, network: Network, targetId: string): FollowingRow | undefined {
  return db.prepare(`SELECT ${FOLLOW_COLS} FROM following WHERE account = ? AND network = ? AND target_id = ?`)
    .get(ACCOUNT, network, targetId) as FollowingRow | undefined;
}

interface TimelineRecord extends Omit<TimelineEntry, "author" | "booster" | "images" | "sensitive"> {
  author: string;
  sensitive: number;
  booster: string | null;
  images: string;
}

/** Saving an entry again (an edit) keeps the time it first arrived, so it does not come back as unread. */
export function saveTimelineEntry(db: DatabaseSync, e: TimelineEntry): void {
  db.prepare(
    `INSERT INTO timeline (account, id, network, kind, handle, url, author, booster, boost_of, in_reply_to, in_reply_to_author,
       content_html, content_text, content_warning, sensitive, images, published, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(account, id) DO UPDATE SET network = excluded.network, kind = excluded.kind, handle = excluded.handle,
       url = excluded.url, author = excluded.author, booster = excluded.booster, boost_of = excluded.boost_of, in_reply_to = excluded.in_reply_to,
       in_reply_to_author = excluded.in_reply_to_author, content_html = excluded.content_html,
       content_text = excluded.content_text, content_warning = excluded.content_warning, sensitive = excluded.sensitive,
       images = excluded.images, published = excluded.published`,
  ).run(ACCOUNT, e.id, e.network, e.kind, e.handle, e.url, JSON.stringify(e.author), e.booster ? JSON.stringify(e.booster) : null, e.boost_of,
    e.in_reply_to, e.in_reply_to_author, e.content_html, e.content_text, e.content_warning, e.sensitive ? 1 : 0, JSON.stringify(e.images), e.published, e.received_at);
}

export function hasTimelineEntry(db: DatabaseSync, id: string): boolean {
  return db.prepare("SELECT 1 FROM timeline WHERE account = ? AND id = ?").get(ACCOUNT, id) !== undefined;
}

export function deleteTimelineEntry(db: DatabaseSync, id: string): void {
  db.prepare("DELETE FROM timeline WHERE account = ? AND id = ?").run(ACCOUNT, id);
}

/** Removes every boost of the given original. */
export function deleteTimelineBoostsOf(db: DatabaseSync, originalId: string): void {
  db.prepare("DELETE FROM timeline WHERE account = ? AND boost_of = ?").run(ACCOUNT, originalId);
}

export function deleteTimelineFor(db: DatabaseSync, handle: string): void {
  db.prepare("DELETE FROM timeline WHERE account = ? AND handle = ?").run(ACCOUNT, handle);
}

const TIMELINE_COLS = `id, network, kind, handle, url, author, booster, boost_of, in_reply_to, in_reply_to_author, content_html,
  content_text, content_warning, sensitive, images, published, received_at`;

const fromRecord = (r: TimelineRecord): TimelineEntry => ({
  ...r,
  author: JSON.parse(r.author),
  booster: r.booster ? JSON.parse(r.booster) : null,
  sensitive: r.sensitive === 1,
  images: JSON.parse(r.images),
});

export function timelineEntries(db: DatabaseSync): TimelineEntry[] {
  const rows = db.prepare(
    `SELECT ${TIMELINE_COLS} FROM timeline WHERE account = ? ORDER BY received_at DESC, published DESC, id`,
  ).all(ACCOUNT) as unknown as TimelineRecord[];
  return rows.map(fromRecord);
}

export function getTimelineEntry(db: DatabaseSync, id: string): TimelineEntry | undefined {
  const row = db.prepare(`SELECT ${TIMELINE_COLS} FROM timeline WHERE account = ? AND id = ?`).get(ACCOUNT, id) as
    TimelineRecord | undefined;
  return row && fromRecord(row);
}

export type StarredEntry = TimelineEntry & { starred_at: string };

/**
 * Stars an entry of the timeline. The star keeps its own copy, so pruning, unfollowing or the
 * author deleting the post never removes it. False when there is no such entry to star.
 */
export function starEntry(db: DatabaseSync, id: string, now: Date): boolean {
  const e = getTimelineEntry(db, id);
  if (!e) return isStarred(db, id);
  db.prepare(
    `INSERT INTO starred (account, id, entry, starred_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(account, id) DO UPDATE SET entry = excluded.entry`,
  ).run(ACCOUNT, id, JSON.stringify(e), now.toISOString());
  return true;
}

export function unstarEntry(db: DatabaseSync, id: string): void {
  db.prepare("DELETE FROM starred WHERE account = ? AND id = ?").run(ACCOUNT, id);
}

export function isStarred(db: DatabaseSync, id: string): boolean {
  return db.prepare("SELECT 1 FROM starred WHERE account = ? AND id = ?").get(ACCOUNT, id) !== undefined;
}

export function starredIds(db: DatabaseSync): string[] {
  return (db.prepare("SELECT id FROM starred WHERE account = ? ORDER BY starred_at DESC, id").all(ACCOUNT) as { id: string }[])
    .map((r) => r.id);
}

/** Starred entries, most recently starred first; one still in the timeline shows its latest edit. */
export function starredEntries(db: DatabaseSync): StarredEntry[] {
  const rows = db.prepare("SELECT id, entry, starred_at FROM starred WHERE account = ? ORDER BY starred_at DESC, id")
    .all(ACCOUNT) as { id: string; entry: string; starred_at: string }[];
  return rows.map((r) => ({ ...(getTimelineEntry(db, r.id) ?? JSON.parse(r.entry) as TimelineEntry), starred_at: r.starred_at }));
}

/** Deletes entries that arrived before the cutoff; returns how many. */
export function pruneTimeline(db: DatabaseSync, beforeIso: string): number {
  return Number(db.prepare("DELETE FROM timeline WHERE account = ? AND received_at < ?").run(ACCOUNT, beforeIso).changes);
}
