import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJwk } from "@fedify/fedify";
import {
  allPosts, countLivePosts, getKeyPairs, getPost, getState, initSchema, livePosts, markDeleted, openDb, savePost, setState,
  addFollower, removeFollower, followers, countFollowers, type PostRow,
  blueskyPostByUri, blueskyPosts, markBlueskyDeleted, markInteractionRemoved, recordInteraction, saveBlueskyPost,
  recentInteractions, authorizeQuote, getQuoteAuthorization,
} from "../src/db.ts";

const row = (slug: string, published: string): Omit<PostRow, "deleted_at"> => ({
  slug, hash: `h-${slug}`, data: "{}", reply_target: null, reply_author: null,
  reply_author_name: null, published,
});

describe("db", () => {
  it("creates RSA and Ed25519 keys once and keeps them", async () => {
    const db = openDb(":memory:");
    const first = await getKeyPairs(db, "stephanhagemann.com");
    expect(first.map((k) => k.privateKey.algorithm.name)).toEqual(["RSASSA-PKCS1-v1_5", "Ed25519"]);
    const again = await getKeyPairs(db, "stephanhagemann.com");
    expect(await exportJwk(again[0].publicKey)).toEqual(await exportJwk(first[0].publicKey));
    const other = await getKeyPairs(db, "test");
    expect(await exportJwk(other[0].publicKey)).not.toEqual(await exportJwk(first[0].publicKey));
  });

  it("stores posts, lists live ones newest first, and marks deletions", () => {
    const db = openDb(":memory:");
    savePost(db, row("a", "2026-01-01T00:00:00Z"));
    savePost(db, row("b", "2026-02-01T00:00:00Z"));
    expect(livePosts(db, 10, 0).map((r) => r.slug)).toEqual(["b", "a"]);
    markDeleted(db, "a", "2026-03-02T00:00:00Z");
    expect(countLivePosts(db)).toBe(1);
    expect(getPost(db, "a")?.deleted_at).toBe("2026-03-02T00:00:00Z");
    expect(allPosts(db)).toHaveLength(2);
    savePost(db, row("a", "2026-01-01T00:00:00Z"));
    expect(getPost(db, "a")?.deleted_at).toBeNull();
  });

  it("stores followers and state", () => {
    const db = openDb(":memory:");
    addFollower(db, "stephanhagemann.com", "https://r.example/u/a", "https://r.example/u/a/inbox", "https://r.example/inbox");
    addFollower(db, "stephanhagemann.com", "https://r.example/u/a", "https://r.example/u/a/inbox", null);
    expect(countFollowers(db, "stephanhagemann.com")).toBe(1);
    expect(followers(db, "stephanhagemann.com")[0].shared_inbox_id).toBeNull();
    removeFollower(db, "stephanhagemann.com", "https://r.example/u/a");
    expect(countFollowers(db, "stephanhagemann.com")).toBe(0);
    expect(getState(db, "profile")).toBeNull();
    setState(db, "profile", "{}");
    expect(getState(db, "profile")).toBe("{}");
  });
});

describe("bluesky tables", () => {
  it("upserts posts, finds live ones by uri, and revives deleted ones on save", () => {
    const db = openDb(":memory:");
    const row = { slug: "a", hash: "h1", rkey: "3k", uri: "at://did:plc:me/app.bsky.feed.post/3k", cid: "c1", status: "sent" as const };
    saveBlueskyPost(db, row);
    saveBlueskyPost(db, { ...row, hash: "h2", cid: "c2" });
    expect(blueskyPosts(db)).toMatchObject([{ ...row, hash: "h2", cid: "c2", deleted_at: null }]);
    expect(blueskyPostByUri(db, row.uri)?.slug).toBe("a");
    markBlueskyDeleted(db, "a", "2026-10-04T00:00:00Z");
    expect(blueskyPostByUri(db, row.uri)).toBeUndefined();
    saveBlueskyPost(db, row);
    expect(blueskyPosts(db)[0].deleted_at).toBeNull();
  });

  it("records interactions and lists recent, unremoved ones", () => {
    const db = openDb(":memory:");
    recordInteraction(db, "at://x/app.bsky.feed.like/1", "like", "at://me/p/1", "2026-09-01T00:00:00Z");
    recordInteraction(db, "at://x/app.bsky.feed.post/2", "reply", "at://x/app.bsky.feed.post/2", "2026-10-01T00:00:00Z");
    expect(recentInteractions(db, "2026-09-15T00:00:00Z").map((r) => r.key)).toEqual(["at://x/app.bsky.feed.post/2"]);
    markInteractionRemoved(db, "at://x/app.bsky.feed.post/2", "2026-10-02T00:00:00Z");
    expect(recentInteractions(db, "2026-09-15T00:00:00Z")).toEqual([]);
    recordInteraction(db, "at://x/app.bsky.feed.post/2", "reply", "at://x/app.bsky.feed.post/2", "2026-10-03T00:00:00Z");
    expect(recentInteractions(db, "2026-09-15T00:00:00Z")).toHaveLength(1);
  });

  it("creates one quote authorization per quote of a post and finds it by id", () => {
    const db = openDb(":memory:");
    const q = { slug: "a", quote_id: "https://r.example/s/1", actor_id: "https://r.example/u/b", created_at: "2026-10-06T00:00:00Z" };
    const first = authorizeQuote(db, q);
    expect(authorizeQuote(db, { ...q, created_at: "2026-10-07T00:00:00Z" })).toEqual(first);
    expect(authorizeQuote(db, { ...q, slug: "b" }).id).not.toBe(first.id);
    expect(getQuoteAuthorization(db, first.id)).toEqual(first);
    expect(getQuoteAuthorization(db, "nope")).toBeUndefined();
  });
});

describe("schema migration", () => {
  it("adds the updated_at column to a database from before it existed", () => {
    const old = new DatabaseSync(":memory:");
    old.exec(`CREATE TABLE posts (
      account TEXT NOT NULL, slug TEXT NOT NULL, hash TEXT NOT NULL, data TEXT NOT NULL,
      reply_target TEXT, reply_author TEXT, reply_author_name TEXT,
      published TEXT NOT NULL, deleted_at TEXT, PRIMARY KEY (account, slug))`);
    initSchema(old);
    initSchema(old); // idempotent
    const columns = (old.prepare("PRAGMA table_info(posts)").all() as { name: string }[]).map((c) => c.name);
    expect(columns).toContain("updated_at");
  });

  it("drops the test account's rows once", () => {
    const path = join(mkdtempSync(join(tmpdir(), "ap-db-")), "ap.db");
    const old = new DatabaseSync(path);
    old.exec(`
      CREATE TABLE posts (account TEXT NOT NULL, slug TEXT NOT NULL, hash TEXT NOT NULL, data TEXT NOT NULL,
        reply_target TEXT, reply_author TEXT, reply_author_name TEXT, published TEXT NOT NULL, deleted_at TEXT,
        PRIMARY KEY (account, slug));
      CREATE TABLE bluesky_posts (account TEXT NOT NULL, slug TEXT NOT NULL, hash TEXT NOT NULL, rkey TEXT NOT NULL,
        uri TEXT, cid TEXT, status TEXT NOT NULL, deleted_at TEXT, PRIMARY KEY (account, slug));
      CREATE TABLE bluesky_interactions (account TEXT NOT NULL, key TEXT NOT NULL, type TEXT NOT NULL,
        subject_uri TEXT NOT NULL, handed_at TEXT NOT NULL, removed_at TEXT, PRIMARY KEY (account, key));
      CREATE TABLE quote_authorizations (id TEXT PRIMARY KEY, account TEXT NOT NULL, slug TEXT NOT NULL,
        quote_id TEXT NOT NULL, actor_id TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (account, slug, quote_id));`);
    const seed = (db: DatabaseSync, account: string) => {
      db.prepare("INSERT INTO posts (account, slug, hash, data, published) VALUES (?, 's', 'h', '{}', '2026-01-01')").run(account);
      db.prepare("INSERT INTO bluesky_posts (account, slug, hash, rkey, status) VALUES (?, 's', 'h', 'r', 'sent')").run(account);
      db.prepare("INSERT INTO bluesky_interactions (account, key, type, subject_uri, handed_at) VALUES (?, 'k', 'like', 'u', '2026-01-01')").run(account);
      db.prepare("INSERT INTO quote_authorizations (id, account, slug, quote_id, actor_id, created_at) VALUES (?, ?, 's', 'q', 'a', '2026-01-01')").run(`id-${account}`, account);
    };
    const tables = ["posts", "bluesky_posts", "bluesky_interactions", "quote_authorizations"];
    const accounts = (db: DatabaseSync) => tables.map((t) =>
      (db.prepare(`SELECT account FROM ${t} ORDER BY account`).all() as { account: string }[]).map((r) => r.account));
    seed(old, "main");
    seed(old, "test");
    old.close();

    const db = openDb(path);
    expect(accounts(db)).toEqual(tables.map(() => ["main"]));
    expect(allPosts(db).map((r) => r.slug)).toEqual(["s"]);
    seed(db, "test");
    db.close();
    const reopened = openDb(path);
    expect(accounts(reopened)).toEqual(tables.map(() => ["main", "test"]));
    reopened.close();
  });
});
