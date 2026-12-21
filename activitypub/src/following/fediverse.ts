import { createHash } from "node:crypto";
import type { Context, Federation } from "@fedify/fedify";
import { Follow, Undo, isActor } from "@fedify/vocab";
import type { AppData } from "../federation.ts";
import type { FollowEntry } from "./list.ts";
import { backoff, isDue, planReconcile, RESEND_PENDING_MS } from "./plan.ts";
import {
  deleteFollowing, deleteTimelineFor, followingRows, getFollowing, newFollowing, saveFollowing, type FollowingRow,
} from "./store.ts";

export interface FediverseReport { added: number; removed: number; followed: number; resent: number; failed: number; refused: boolean }

/** Our Follow of a target; the same target always gets the same id, so a resend is recognizable. */
export function followFor(me: URL, target: URL): Follow {
  const hash = createHash("sha256").update(target.href).digest("hex").slice(0, 16);
  return new Follow({ id: new URL(`${me.href}#follows/${hash}`), actor: me, object: target });
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Brings the fediverse follows in line with the list's fediverse entries. */
export async function reconcileFediverse(
  federation: Federation<AppData>, data: AppData, entries: FollowEntry[], now: Date,
): Promise<FediverseReport> {
  const { db, config } = data;
  const ctx = federation.createContext(new URL(config.siteUrl), data);
  const me = ctx.getActorUri(config.actorId);
  const report: FediverseReport = { added: 0, removed: 0, followed: 0, resent: 0, failed: 0, refused: false };
  const plan = planReconcile(entries, followingRows(db, "fediverse"), config.allowMassUnfollow);

  for (const entry of plan.add) {
    saveFollowing(db, newFollowing(entry.handle, "fediverse", now));
    report.added++;
  }

  if (plan.refused) {
    report.refused = true;
    console.error(`following: REFUSING to unfollow ${plan.remove.length} fediverse accounts in one cycle; set ALLOW_MASS_UNFOLLOW=1 if this is intended`);
  } else {
    // Two listed handles can be one actor; keep following while one of them stays.
    const removing = new Set(plan.remove.map((r) => r.handle));
    const kept = new Set(followingRows(db, "fediverse").filter((r) => !removing.has(r.handle) && r.target_id).map((r) => r.target_id));
    for (const row of plan.remove) {
      try {
        if (row.follow_id && row.target_id && row.inbox_id && !kept.has(row.target_id)) {
          const follow = new Follow({ id: new URL(row.follow_id), actor: me, object: new URL(row.target_id) });
          await ctx.sendActivity({ identifier: config.actorId }, { id: new URL(row.target_id), inboxId: new URL(row.inbox_id) },
            new Undo({ id: new URL(`${row.follow_id}/undo/${now.getTime()}`), actor: me, object: follow }));
        }
      } catch (error) {
        // The remote may keep us as a follower; we stop reading them either way.
        console.error(`following: could not send Undo to ${row.handle}:`, error);
      }
      deleteFollowing(db, row.handle);
      deleteTimelineFor(db, row.handle);
      report.removed++;
    }
  }

  for (const row of followingRows(db, "fediverse")) {
    if (!isDue(row, now)) continue;
    const resend = row.status === "pending";
    const ok = await follow(ctx, me, row, now);
    if (!ok) report.failed++;
    else if (resend) report.resent++;
    else report.followed++;
  }
  return report;
}

/** Resolves (if needed) and sends the Follow; records the outcome on the row. */
async function follow(ctx: Context<AppData>, me: URL, row: FollowingRow, now: Date): Promise<boolean> {
  const { db, config } = ctx.data;
  try {
    let target = row.target_id ? new URL(row.target_id) : null;
    let inbox = row.inbox_id ? new URL(row.inbox_id) : null;
    if (!target || !inbox) {
      const documentLoader = await ctx.getDocumentLoader({ identifier: config.actorId });
      const actor = await ctx.lookupObject(row.handle, { documentLoader });
      if (!actor || !isActor(actor) || !actor.id || !actor.inboxId) throw new Error(`no actor found for ${row.handle}`);
      target = actor.id;
      inbox = actor.inboxId;
    }
    const activity = followFor(me, target);
    await ctx.sendActivity({ identifier: config.actorId }, { id: target, inboxId: inbox }, activity);
    saveFollowing(db, {
      ...row, target_id: target.href, inbox_id: inbox.href, follow_id: activity.id!.href, status: "pending",
      last_error: null, attempts: 0, next_attempt_at: new Date(now.getTime() + RESEND_PENDING_MS).toISOString(),
      updated_at: now.toISOString(),
    });
    return true;
  } catch (error) {
    const attempts = row.attempts + 1;
    saveFollowing(db, { ...(getFollowing(db, row.handle) ?? row), last_error: message(error), attempts,
      next_attempt_at: backoff(attempts, now), updated_at: now.toISOString() });
    return false;
  }
}
