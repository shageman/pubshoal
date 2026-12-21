import type { DatabaseSync } from "node:sqlite";
import { AtUri } from "@atproto/api";
import {
  getState, isDeletedBlueskyPost, markInteractionRemoved, recentInteractions, setState, type InteractionRow,
} from "../db.ts";
import type { WebmentionsSink } from "../handover.ts";
import type { BlueskyClient } from "./client.ts";

export interface ReconcileInput {
  db: DatabaseSync;
  client: BlueskyClient;
  sink: WebmentionsSink;
  days: number;
  now: Date;
}

const DAY = 86_400_000;
const BATCH = 25;
/** A batch this big that finds none of its posts is an AppView problem, not a wave of deletions. */
const SUSPICIOUS = 5;

/** Notifications never report unlikes or deleted replies; look for them once a day. */
export async function reconcileIfDue(input: ReconcileInput): Promise<{ checked: number; removed: number } | null> {
  const { db, client, sink, now } = input;
  const key = "bluesky_reconciled_at:main";
  const last = getState(db, key);
  if (last && now.getTime() - Date.parse(last) < DAY) return null;

  const rows = recentInteractions(db, new Date(now.getTime() - input.days * DAY).toISOString());
  const gone: InteractionRow[] = [];

  const posts = rows.filter((r) => r.type === "reply" || r.type === "mention");
  for (let i = 0; i < posts.length; i += BATCH) {
    const batch = posts.slice(i, i + BATCH);
    try {
      const found = new Set((await client.getPosts(batch.map((r) => r.key))).map((p) => p.uri));
      if (found.size === 0 && batch.length >= SUSPICIOUS) continue;
      gone.push(...batch.filter((r) => !found.has(r.key)));
    } catch (error) {
      console.error("bluesky: reconcile lookup failed:", error);
    }
  }

  for (const type of ["like", "repost"] as const) {
    const bySubject = new Map<string, InteractionRow[]>();
    for (const r of rows.filter((r) => r.type === type)) bySubject.set(r.subject_uri, [...(bySubject.get(r.subject_uri) ?? []), r]);
    for (const [subject, group] of bySubject) {
      // Bluesky answers lookups on a deleted post with an error, so ask our own records first.
      if (isDeletedBlueskyPost(db, subject)) {
        gone.push(...group);
        continue;
      }
      try {
        const actors = type === "like" ? await client.likedBy(subject) : await client.repostedBy(subject);
        if (actors.size === 0 && group.length >= SUSPICIOUS) continue;
        gone.push(...group.filter((r) => !actors.has(new AtUri(r.key).host)));
      } catch (error) {
        console.error(`bluesky: reconcile of ${type}s on ${subject} failed:`, error);
      }
    }
  }

  let removed = 0;
  for (const row of gone) {
    try {
      await sink.delete(row.key);
      markInteractionRemoved(db, row.key, now.toISOString());
      removed++;
    } catch (error) {
      console.error(`bluesky: could not remove ${row.key}:`, error);
    }
  }
  setState(db, key, now.toISOString());
  return { checked: rows.length, removed };
}
