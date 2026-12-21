import type { DatabaseSync } from "node:sqlite";
import type { InboxContext } from "@fedify/fedify";
import type { Accept, Move, Reject } from "@fedify/vocab";
import type { AppData } from "../federation.ts";
import { deleteTimelineFor, followedTarget, saveFollowing, type FollowStatus } from "./store.ts";

/** Applies an answer to our Follow; only the followed actor, answering our own Follow, counts. */
function answer(ctx: InboxContext<AppData>, activity: Accept | Reject, status: FollowStatus): void {
  if (!activity.actorId) return;
  const row = followedTarget(ctx.data.db, "fediverse", activity.actorId.href);
  if (!row || !row.follow_id || activity.objectId?.href !== row.follow_id) return;
  saveFollowing(ctx.data.db, {
    ...row, status, last_error: null, attempts: 0, next_attempt_at: null, updated_at: new Date().toISOString(),
  });
}

export async function onAccept(ctx: InboxContext<AppData>, accept: Accept): Promise<void> {
  answer(ctx, accept, "following");
}

export async function onReject(ctx: InboxContext<AppData>, reject: Reject): Promise<void> {
  answer(ctx, reject, "rejected");
}

/** A followed account moved. The list stays the source of truth, so we only record where to. */
export async function onMove(ctx: InboxContext<AppData>, move: Move): Promise<void> {
  if (!move.actorId || move.objectId?.href !== move.actorId.href || !move.targetId) return;
  const row = followedTarget(ctx.data.db, "fediverse", move.actorId.href);
  if (!row) return;
  saveFollowing(ctx.data.db, { ...row, status: "moved", moved_to: move.targetId.href, updated_at: new Date().toISOString() });
}

/** A followed account was deleted: stop trying and drop what it posted. */
export function onActorDeleted(db: DatabaseSync, actorId: string, now: Date): boolean {
  const row = followedTarget(db, "fediverse", actorId);
  if (!row) return false;
  saveFollowing(db, { ...row, status: "gone", updated_at: now.toISOString() });
  deleteTimelineFor(db, row.handle);
  return true;
}
