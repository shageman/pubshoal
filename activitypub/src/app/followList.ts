import type { ListEntry } from "../following/list.ts";
import type { FollowingRow, Network } from "../following/store.ts";

export const NOT_SYNCED = "not synced yet";
export const NOT_LISTED = "not in following.json";
export const UNFOLLOWED = "unfollowed";

export interface FollowRow {
  handle: string;
  network: Network;
  status: string;
  followed: string | null;
  unfollowed: string | null;
  lastError: string | null;
  movedTo: string | null;
  stale: boolean;
  past: boolean;
  /** Needs a look: the service no longer matches the list, or a current follow is not `following`. */
  attention: boolean;
  /** pwa.js remembers each row's status under this key; a handle followed twice has two rows. */
  key: string;
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The Following tab's rows: the list joined with what the service reports about each current follow.
 * Problems first, then current follows, then past ones, newest first.
 */
export function followRows(entries: ListEntry[], service: FollowingRow[]): FollowRow[] {
  const byHandle = new Map(service.map((s) => [s.handle, s]));
  const rows: FollowRow[] = entries.map((e) => {
    const known = e.past ? undefined : byHandle.get(e.handle);
    if (known) byHandle.delete(e.handle);
    const status = e.past ? UNFOLLOWED : known?.status ?? NOT_SYNCED;
    return {
      handle: e.handle, network: e.network, status, followed: e.followed, unfollowed: e.unfollowed,
      lastError: known?.last_error ?? null, movedTo: known?.moved_to ?? null, stale: false, past: e.past,
      attention: !e.past && status !== "following",
      key: e.past ? `${e.handle} ${e.followed ?? ""}` : e.handle,
    };
  });
  // The service still knows these; they left the list and will go once it reconciles.
  for (const s of byHandle.values()) {
    rows.push({
      handle: s.handle, network: s.network, status: s.status, followed: null, unfollowed: null,
      lastError: [NOT_LISTED, s.last_error].filter(Boolean).join(" · "), movedTo: s.moved_to, stale: true, past: false,
      attention: true, key: s.handle,
    });
  }
  const group = (r: FollowRow) => (r.attention ? 0 : r.past ? 2 : 1);
  return rows.sort((a, b) =>
    group(a) - group(b)
    || (group(a) === 2 ? byText(b.unfollowed ?? "", a.unfollowed ?? "") || byText(b.followed ?? "", a.followed ?? "") : 0)
    || byText(a.handle, b.handle));
}
