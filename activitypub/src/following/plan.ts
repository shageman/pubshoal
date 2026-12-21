import type { FollowEntry } from "./list.ts";
import type { FollowingRow } from "./store.ts";

export interface ReconcilePlan { add: FollowEntry[]; remove: FollowingRow[]; refused: boolean }

const MINUTE = 60_000;
export const RESEND_PENDING_MS = 7 * 24 * 60 * MINUTE;
const MAX_BACKOFF_MS = 24 * 60 * MINUTE;

/**
 * What to change for one network. Removing 2+ follows that are more than half of the live ones
 * looks like a broken list, so those removals are refused unless allowed (additions still go ahead).
 */
export function planReconcile(entries: FollowEntry[], rows: FollowingRow[], allowMass: boolean): ReconcilePlan {
  const wanted = new Set(entries.map((e) => e.handle));
  const known = new Set(rows.map((r) => r.handle));
  const add = entries.filter((e) => !known.has(e.handle));
  const remove = rows.filter((r) => !wanted.has(r.handle));
  const live = rows.filter((r) => r.status !== "gone").length;
  const removing = remove.filter((r) => r.status !== "gone").length;
  const refused = !allowMass && removing >= 2 && removing > live / 2;
  return { add, remove, refused };
}

/** The next attempt after a failure: 15 minutes, doubling per attempt, at most a day. */
export function backoff(attempts: number, now: Date): string {
  const ms = Math.min(15 * MINUTE * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
  return new Date(now.getTime() + ms).toISOString();
}

/** Only unresolved and pending follows are retried, once their next attempt is due. */
export function isDue(row: FollowingRow, now: Date): boolean {
  if (row.status !== "unresolved" && row.status !== "pending") return false;
  return !row.next_attempt_at || Date.parse(row.next_attempt_at) <= now.getTime();
}
