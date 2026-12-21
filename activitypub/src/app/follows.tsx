import type { FollowRow } from "./followList.ts";
import { formatDate, formatPlainDate } from "./format.ts";
import { webUrl } from "./sanitize.tsx";
import type { Timeline } from "./timelineModel.ts";

/** A calendar date has no zone; a date-time is shown in the configured one. */
const listDate = (value: string, timeZone: string) => (/^\d{4}-\d{2}-\d{2}$/.test(value) ? formatPlainDate(value) : formatDate(value, timeZone));

/** The Following tab: the follow list joined with what the service reports. Problems first, then current follows, then past ones. */
export function FollowingTab({ rows, timeZone }: { rows: FollowRow[] | null; timeZone: string }) {
  return (
    <>
      <h1>Following</h1>
      {rows === null ? <p class="meta" role="alert">following.json is missing or invalid, so the follows are not being changed and cannot be listed.</p> : rows.length === 0 ? <p class="meta">Nobody yet.</p> : (
        <>
          <p id="fo-new-banner" hidden>
            <strong id="fo-new-text"></strong>
            <button id="fo-mark-read" class="btn" type="button">Mark read</button>
          </p>
          <table class="following">
            <thead><tr><th>Handle</th><th>Network</th><th>Status</th><th>Followed</th><th>Unfollowed</th><th>Details</th></tr></thead>
            <tbody>
              {rows.map((f) => (
                <tr class={f.attention ? "attention" : ""} data-follow={f.key} data-status={f.status}>
                  <td class="handle">{f.handle}</td>
                  <td data-label="Network">{f.network}</td>
                  <td data-label="Status">{f.status}</td>
                  <td data-label="Followed">{f.followed ? listDate(f.followed, timeZone) : ""}</td>
                  <td data-label="Unfollowed">{f.unfollowed ? listDate(f.unfollowed, timeZone) : ""}</td>
                  <td data-label="Details">{[f.movedTo && `moved to ${f.movedTo}`, f.lastError].filter(Boolean).join(" · ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </>
  );
}

/** The Followers tab: who follows on the fediverse and on Bluesky, newest first. Followers without a follow time render as read. */
export function FollowersTab({ timeline, timeZone }: { timeline: Timeline; timeZone: string }) {
  const { followers } = timeline;
  return (
    <>
      <h1>Followers</h1>
      {followers.length === 0 ? <p class="meta">Nobody yet, or not fetched yet.</p> : (
        <>
          <p class="meta">{followers.length} {followers.length === 1 ? "follower" : "followers"}.</p>
          <p id="fl-new-banner" hidden>
            <strong id="fl-new-text"></strong>
            <button id="fl-mark-read" class="btn" type="button">Mark read</button>
          </p>
          <table class="following">
            <thead><tr><th>Handle</th><th>Name</th><th>Network</th><th>Since</th></tr></thead>
            <tbody>
              {followers.map((f) => (
                <tr {...(f.since ? { "data-received": f.since } : { class: "seen" })}>
                  <td class="handle">{webUrl(f.url) ? <a href={f.url!} rel="nofollow noopener noreferrer">{f.handle}</a> : f.handle}</td>
                  <td data-label="Name">{f.name}</td>
                  <td data-label="Network">{f.network}</td>
                  <td data-label="Since">{f.since ? formatDate(f.since, timeZone) : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </>
  );
}
