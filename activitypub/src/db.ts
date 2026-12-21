import { DatabaseSync } from "node:sqlite";
import { exportJwk, generateCryptoKeyPair, importJwk } from "@fedify/fedify";
import { initFollowingSchema } from "./following/store.ts";

export interface PostRow {
  slug: string;
  hash: string;
  data: string;
  reply_target: string | null;
  reply_author: string | null;
  reply_author_name: string | null;
  published: string;
  /** When the sync last saw the content change after it was first sent; servers need it to apply edits. */
  updated_at?: string | null;
  /** When a reply was delivered to the author it answers (followers alone may not include their server). */
  author_sent_at?: string | null;
  deleted_at: string | null;
}

export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  initSchema(db);
  return db;
}

export function initSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS actor_keys (
      identifier TEXT NOT NULL, alg TEXT NOT NULL,
      public_jwk TEXT NOT NULL, private_jwk TEXT NOT NULL,
      PRIMARY KEY (identifier, alg));
    CREATE TABLE IF NOT EXISTS followers (
      identifier TEXT NOT NULL, actor_id TEXT NOT NULL,
      inbox_id TEXT NOT NULL, shared_inbox_id TEXT,
      PRIMARY KEY (identifier, actor_id));
    CREATE TABLE IF NOT EXISTS posts (
      account TEXT NOT NULL, slug TEXT NOT NULL, hash TEXT NOT NULL, data TEXT NOT NULL,
      reply_target TEXT, reply_author TEXT, reply_author_name TEXT,
      published TEXT NOT NULL, deleted_at TEXT,
      PRIMARY KEY (account, slug));
    CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS bluesky_posts (
      account TEXT NOT NULL, slug TEXT NOT NULL, hash TEXT NOT NULL, rkey TEXT NOT NULL,
      uri TEXT, cid TEXT, status TEXT NOT NULL, deleted_at TEXT,
      PRIMARY KEY (account, slug));
    CREATE TABLE IF NOT EXISTS bluesky_interactions (
      account TEXT NOT NULL, key TEXT NOT NULL, type TEXT NOT NULL, subject_uri TEXT NOT NULL,
      handed_at TEXT NOT NULL, removed_at TEXT,
      PRIMARY KEY (account, key));
    CREATE TABLE IF NOT EXISTS quote_authorizations (
      id TEXT PRIMARY KEY, account TEXT NOT NULL, slug TEXT NOT NULL,
      quote_id TEXT NOT NULL, actor_id TEXT NOT NULL, created_at TEXT NOT NULL,
      UNIQUE (account, slug, quote_id));
    CREATE TABLE IF NOT EXISTS bluesky_followers (
      did TEXT PRIMARY KEY, handle TEXT NOT NULL, name TEXT, first_seen_at TEXT NOT NULL);
  `);
  // Added after the first deployment: existing databases get the column here.
  const columns = db.prepare("PRAGMA table_info(posts)").all() as { name: string }[];
  if (!columns.some((c) => c.name === "updated_at")) db.exec("ALTER TABLE posts ADD COLUMN updated_at TEXT");
  if (!columns.some((c) => c.name === "author_sent_at")) db.exec("ALTER TABLE posts ADD COLUMN author_sent_at TEXT");
  // Who a follower is, for the private app; rows from before these columns get them from a lookup.
  const followerColumns = (db.prepare("PRAGMA table_info(followers)").all() as { name: string }[]).map((c) => c.name);
  for (const column of ["handle", "name", "url", "followed_at"]) {
    if (!followerColumns.includes(column)) db.exec(`ALTER TABLE followers ADD COLUMN ${column} TEXT`);
  }
  initFollowingSchema(db);
  dropTestAccount(db);
}

/**
 * The service once ran a second, test-only account. Its rows are deleted once, so nothing federates
 * or counts them. The account columns stay (always 'main') to avoid rebuilding the tables.
 */
function dropTestAccount(db: DatabaseSync): void {
  const done = "migrated:drop-test-account";
  if (getState(db, done) !== null) return;
  for (const table of ["posts", "bluesky_posts", "bluesky_interactions", "quote_authorizations"]) {
    db.prepare(`DELETE FROM ${table} WHERE account <> 'main'`).run();
  }
  setState(db, done, new Date().toISOString());
}

/** The account's signing keys, RSA first. Created once; losing them loses the account. */
export async function getKeyPairs(db: DatabaseSync, identifier: string): Promise<CryptoKeyPair[]> {
  const out: CryptoKeyPair[] = [];
  for (const alg of ["RSASSA-PKCS1-v1_5", "Ed25519"] as const) {
    const row = db
      .prepare("SELECT public_jwk, private_jwk FROM actor_keys WHERE identifier = ? AND alg = ?")
      .get(identifier, alg) as { public_jwk: string; private_jwk: string } | undefined;
    if (row) {
      out.push({
        publicKey: await importJwk(JSON.parse(row.public_jwk), "public"),
        privateKey: await importJwk(JSON.parse(row.private_jwk), "private"),
      });
    } else {
      const pair = await generateCryptoKeyPair(alg);
      db.prepare("INSERT INTO actor_keys VALUES (?, ?, ?, ?)").run(
        identifier, alg,
        JSON.stringify(await exportJwk(pair.publicKey)),
        JSON.stringify(await exportJwk(pair.privateKey)),
      );
      out.push(pair);
    }
  }
  return out;
}

export function getPost(db: DatabaseSync, slug: string): PostRow | undefined {
  return db.prepare("SELECT * FROM posts WHERE account = 'main' AND slug = ?").get(slug) as PostRow | undefined;
}

export function allPosts(db: DatabaseSync): PostRow[] {
  return db.prepare("SELECT * FROM posts WHERE account = 'main'").all() as unknown as PostRow[];
}

export function livePosts(db: DatabaseSync, limit: number, offset: number): PostRow[] {
  return db
    .prepare("SELECT * FROM posts WHERE account = 'main' AND deleted_at IS NULL ORDER BY published DESC, slug DESC LIMIT ? OFFSET ?")
    .all(limit, offset) as unknown as PostRow[];
}

export function countLivePosts(db: DatabaseSync): number {
  return (db.prepare("SELECT count(*) AS c FROM posts WHERE account = 'main' AND deleted_at IS NULL").get() as { c: number }).c;
}

export function savePost(db: DatabaseSync, row: Omit<PostRow, "deleted_at">): void {
  db.prepare(
    `INSERT INTO posts (account, slug, hash, data, reply_target, reply_author, reply_author_name, published, updated_at, deleted_at)
     VALUES ('main', ?, ?, ?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT(account, slug) DO UPDATE SET hash = excluded.hash, data = excluded.data,
       reply_target = excluded.reply_target, reply_author = excluded.reply_author,
       reply_author_name = excluded.reply_author_name, published = excluded.published,
       updated_at = excluded.updated_at, deleted_at = NULL`,
  ).run(row.slug, row.hash, row.data, row.reply_target, row.reply_author, row.reply_author_name, row.published,
    row.updated_at ?? null);
}

export function markAuthorSent(db: DatabaseSync, slug: string, at: string): void {
  db.prepare("UPDATE posts SET author_sent_at = ? WHERE account = 'main' AND slug = ?").run(at, slug);
}

export function markDeleted(db: DatabaseSync, slug: string, at: string): void {
  db.prepare("UPDATE posts SET deleted_at = ? WHERE account = 'main' AND slug = ?").run(at, slug);
}

/** Who a follower is: their handle (`@user@host`), display name and profile page. */
export interface FollowerProfile { handle: string | null; name: string | null; url: string | null }

/** A repeated Follow updates the inboxes and profile but keeps when they first followed. */
export function addFollower(
  db: DatabaseSync, identifier: string, actorId: string, inboxId: string, sharedInboxId: string | null,
  profile: FollowerProfile = { handle: null, name: null, url: null }, now: Date = new Date(),
): void {
  db.prepare(`INSERT INTO followers (identifier, actor_id, inbox_id, shared_inbox_id, handle, name, url, followed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (identifier, actor_id) DO UPDATE SET inbox_id = excluded.inbox_id, shared_inbox_id = excluded.shared_inbox_id,
      handle = coalesce(excluded.handle, handle), name = coalesce(excluded.name, name), url = coalesce(excluded.url, url)`)
    .run(identifier, actorId, inboxId, sharedInboxId, profile.handle, profile.name, profile.url, now.toISOString());
}

export function setFollowerProfile(db: DatabaseSync, identifier: string, actorId: string, profile: FollowerProfile): void {
  db.prepare("UPDATE followers SET handle = ?, name = ?, url = ? WHERE identifier = ? AND actor_id = ?")
    .run(profile.handle, profile.name, profile.url, identifier, actorId);
}

/** Followers with what is known about them; followed_at is null for those from before it was recorded. */
export function followerProfiles(db: DatabaseSync, identifier: string): ({ actor_id: string; followed_at: string | null } & FollowerProfile)[] {
  return db.prepare("SELECT actor_id, handle, name, url, followed_at FROM followers WHERE identifier = ? ORDER BY followed_at DESC, actor_id")
    .all(identifier) as never;
}

export function removeFollower(db: DatabaseSync, identifier: string, actorId: string): void {
  db.prepare("DELETE FROM followers WHERE identifier = ? AND actor_id = ?").run(identifier, actorId);
}

export function followers(db: DatabaseSync, identifier: string): { actor_id: string; inbox_id: string; shared_inbox_id: string | null }[] {
  return db.prepare("SELECT actor_id, inbox_id, shared_inbox_id FROM followers WHERE identifier = ?").all(identifier) as never;
}

export function countFollowers(db: DatabaseSync, identifier: string): number {
  return (db.prepare("SELECT count(*) AS c FROM followers WHERE identifier = ?").get(identifier) as { c: number }).c;
}

export function getState(db: DatabaseSync, key: string): string | null {
  const row = db.prepare("SELECT value FROM state WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setState(db: DatabaseSync, key: string, value: string): void {
  db.prepare("INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

export type BlueskyStatus = "sent" | "skipped" | "backlog";

export interface BlueskyPostRow {
  slug: string;
  hash: string;
  rkey: string;
  uri: string | null;
  cid: string | null;
  status: BlueskyStatus;
  deleted_at: string | null;
}

export interface InteractionRow {
  key: string;
  type: string;
  subject_uri: string;
  handed_at: string;
  removed_at: string | null;
}

export function blueskyPosts(db: DatabaseSync): BlueskyPostRow[] {
  return db.prepare("SELECT * FROM bluesky_posts WHERE account = 'main' ORDER BY slug").all() as unknown as BlueskyPostRow[];
}

export function saveBlueskyPost(db: DatabaseSync, row: Omit<BlueskyPostRow, "deleted_at">): void {
  db.prepare(
    `INSERT INTO bluesky_posts (account, slug, hash, rkey, uri, cid, status, deleted_at) VALUES ('main', ?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT(account, slug) DO UPDATE SET hash = excluded.hash, rkey = excluded.rkey, uri = excluded.uri,
       cid = excluded.cid, status = excluded.status, deleted_at = NULL`,
  ).run(row.slug, row.hash, row.rkey, row.uri, row.cid, row.status);
}

export function markBlueskyDeleted(db: DatabaseSync, slug: string, at: string): void {
  db.prepare("UPDATE bluesky_posts SET deleted_at = ? WHERE account = 'main' AND slug = ?").run(at, slug);
}

export function blueskyPostByUri(db: DatabaseSync, uri: string): BlueskyPostRow | undefined {
  return db.prepare("SELECT * FROM bluesky_posts WHERE account = 'main' AND uri = ? AND deleted_at IS NULL")
    .get(uri) as BlueskyPostRow | undefined;
}

/** Whether this at:// URI is one of our records that we deleted (and did not publish again). */
export function isDeletedBlueskyPost(db: DatabaseSync, uri: string): boolean {
  const rows = db.prepare("SELECT deleted_at FROM bluesky_posts WHERE account = 'main' AND uri = ?").all(uri) as { deleted_at: string | null }[];
  return rows.length > 0 && rows.every((r) => r.deleted_at !== null);
}

export function recordInteraction(db: DatabaseSync, key: string, type: string, subjectUri: string, at: string): void {
  db.prepare(
    `INSERT INTO bluesky_interactions (account, key, type, subject_uri, handed_at, removed_at) VALUES ('main', ?, ?, ?, ?, NULL)
     ON CONFLICT(account, key) DO UPDATE SET type = excluded.type, subject_uri = excluded.subject_uri,
       handed_at = excluded.handed_at, removed_at = NULL`,
  ).run(key, type, subjectUri, at);
}

export function recentInteractions(db: DatabaseSync, sinceIso: string): InteractionRow[] {
  return db.prepare(
    "SELECT * FROM bluesky_interactions WHERE account = 'main' AND removed_at IS NULL AND handed_at >= ? ORDER BY handed_at",
  ).all(sinceIso) as unknown as InteractionRow[];
}

export function markInteractionRemoved(db: DatabaseSync, key: string, at: string): void {
  db.prepare("UPDATE bluesky_interactions SET removed_at = ? WHERE account = 'main' AND key = ?").run(at, key);
}

/** An FEP-044f approval stamp: our post may be quoted by this quote post. */
export interface QuoteAuthorizationRow {
  id: string;
  slug: string;
  quote_id: string;
  actor_id: string;
  created_at: string;
}

/** The authorization for this quote of this post; created once so repeated requests get the same one. */
export function authorizeQuote(db: DatabaseSync, row: Omit<QuoteAuthorizationRow, "id">): QuoteAuthorizationRow {
  db.prepare(
    `INSERT INTO quote_authorizations (id, account, slug, quote_id, actor_id, created_at) VALUES (?, 'main', ?, ?, ?, ?)
     ON CONFLICT(account, slug, quote_id) DO NOTHING`,
  ).run(crypto.randomUUID(), row.slug, row.quote_id, row.actor_id, row.created_at);
  return db.prepare("SELECT * FROM quote_authorizations WHERE account = 'main' AND slug = ? AND quote_id = ?")
    .get(row.slug, row.quote_id) as unknown as QuoteAuthorizationRow;
}

export function getQuoteAuthorization(db: DatabaseSync, id: string): QuoteAuthorizationRow | undefined {
  return db.prepare("SELECT * FROM quote_authorizations WHERE id = ?").get(id) as QuoteAuthorizationRow | undefined;
}
