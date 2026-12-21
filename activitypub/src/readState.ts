import type { DatabaseSync } from "node:sqlite";
import { getState, setState } from "./db.ts";

/**
 * What the private app has marked read, per tab, kept here so it syncs across devices like the
 * stars. Social (timeline), Activity (webmentions) and Followers are a time: everything received
 * up to it is read. Following is a snapshot of each follow's status when last marked read.
 */
export const MARKERS = ["timeline", "webmentions", "followers"] as const;
export type Marker = (typeof MARKERS)[number];
export type FollowingSnapshot = Record<string, string>;
export type ReadState = Record<Marker, string | null> & { following: FollowingSnapshot | null };
export type ReadUpdate = Partial<Record<Marker, string>> & { following?: FollowingSnapshot };

const KEY = "app-read:";
const MAX_TIME = 64;
const MAX_FOLLOWS = 10_000;

export function readState(db: DatabaseSync): ReadState {
  const following = getState(db, `${KEY}following`);
  return {
    timeline: getState(db, `${KEY}timeline`),
    webmentions: getState(db, `${KEY}webmentions`),
    followers: getState(db, `${KEY}followers`),
    following: following === null ? null : JSON.parse(following) as FollowingSnapshot,
  };
}

/**
 * Applies an update and returns the merged state. A time only moves forward, so a page built
 * before the last "Mark read" on another device can't make read things unread again. The times
 * are the ISO strings the site writes, so they compare as strings, as the app compares them.
 * The Following snapshot is replaced whole: last mark wins.
 */
export function updateReadState(db: DatabaseSync, update: ReadUpdate): ReadState {
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const marker of MARKERS) {
      const value = update[marker];
      if (value === undefined) continue;
      const current = getState(db, `${KEY}${marker}`);
      if (current === null || value > current) setState(db, `${KEY}${marker}`, value);
    }
    if (update.following !== undefined) setState(db, `${KEY}following`, JSON.stringify(update.following));
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return readState(db);
}

/** The update in a request body, or null when it isn't one (unknown keys, wrong types, too big). */
export function parseReadUpdate(body: unknown): ReadUpdate | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const update: ReadUpdate = {};
  for (const [key, value] of Object.entries(body)) {
    if ((MARKERS as readonly string[]).includes(key)) {
      if (typeof value !== "string" || value.length > MAX_TIME) return null;
      update[key as Marker] = value;
    } else if (key === "following") {
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      const entries = Object.entries(value);
      if (entries.length > MAX_FOLLOWS) return null;
      if (!entries.every(([handle, status]) => handle.length <= 512 && typeof status === "string" && status.length <= MAX_TIME)) return null;
      update.following = Object.fromEntries(entries) as FollowingSnapshot;
    } else {
      return null;
    }
  }
  return Object.keys(update).length ? update : null;
}
