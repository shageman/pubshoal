import type { Config } from "../config.ts";
import { activityRows, targetLabel, type ActivityRow, type Jf2Entry, type Snapshot } from "../webmentions.ts";
import { formatDateTime } from "./format.ts";
import { commentText, webUrl } from "./sanitize.tsx";
import type { AppContext } from "./timeline.tsx";

const REL = "nofollow noopener noreferrer";

type ActivityConfig = Pick<Config, "siteUrl" | "postPath" | "alsoMine" | "pushUrl" | "timeZone">;

const avatarOf = (w: Jf2Entry, ctx: AppContext) => w.author?.photo ?? `${ctx.appPath}/static/avatar.svg`;
const mentioned = (w: Jf2Entry) => w["wm-property"] === "mention-of" && !(w.content?.text ?? "").startsWith("Shared a post by ");

/** A comment to answer: who said what where; the time links to the original. */
function CommentRow({ w, label, ctx }: { w: Jf2Entry; label: string; ctx: AppContext }) {
  const who = (
    <>
      <img class="avatar" src={avatarOf(w, ctx)} alt="" width="24" height="24" loading="lazy" referrerpolicy="no-referrer" />
      {" "}{w.author?.name || "Anonymous"}
    </>
  );
  const time = formatDateTime(w["wm-received"], ctx.timeZone);
  return (
    <article data-received={w["wm-received"]}>
      <p class="meta">
        {w.author?.url ? <a href={w.author.url} rel={REL}>{who}</a> : <span>{who}</span>}{" "}
        {mentioned(w) ? "mentioned you on" : "replied on"} <a href={w["wm-target"]} rel={REL}>{label}</a>
        {" · "}{w.url ? <a href={w.url} rel={REL}>{time}</a> : time}
      </p>
      <blockquote><p>{commentText(w.content)}</p></blockquote>
    </article>
  );
}

/** Likes and reposts on one post: a count, then who (the first eight), then on what. */
function ReactionsRow({ row, label, ctx }: { row: Extract<ActivityRow, { targetUrl: string }>; label: string; ctx: AppContext }) {
  const groups: [string, string, Jf2Entry[]][] = ([["♥", "like", row.likes], ["↻", "repost", row.reposts]] as [string, string, Jf2Entry[]][]).filter((g) => g[2].length > 0);
  if (groups.length === 0) return <></>;
  return (
    <p class="meta" data-received={row.received}>
      {groups.map(([symbol, name, list], index) => (
        <>
          {index > 0 && " · "}
          <span aria-hidden="true">{symbol}</span> {list.length}{" "}
          {list.slice(0, 8).map((w) => {
            const who = w.author?.name ?? null;
            const title = [who, name].filter(Boolean).join(" — ");
            const avatar = <img class="avatar" src={avatarOf(w, ctx)} alt={who ?? ""} width="24" height="24" loading="lazy" referrerpolicy="no-referrer" />;
            return w.url
              ? <a class="h-card u-url" href={w.url} title={title} rel={REL}>{avatar}</a>
              : <span title={title}>{avatar}</span>;
          })}
          {list.length > 8 && <> +{list.length - 8}</>}
        </>
      ))}
      {" "}on {webUrl(row.targetUrl) ? <a href={row.targetUrl} rel={REL}>{label}</a> : label} · {formatDateTime(row.received, ctx.timeZone)}
    </p>
  );
}

/**
 * The Activity tab: who replied to, mentioned, liked or reposted the site. Its id stays "webmentions", so links and the saved
 * "last seen" keep working. `snapshot` is null when the service has never answered.
 */
export function ActivityTab({ snapshot, next, titles, config, ctx }: { snapshot: Snapshot | null; next?: string | null; titles: ReadonlyMap<string, string>; config: ActivityConfig; ctx: AppContext }) {
  if (!snapshot) {
    return (
      <>
        <h1>Activity</h1>
        <p class="meta">Activity unavailable.</p>
      </>
    );
  }

  const fetched = snapshot.fetchedAt.toISOString();
  return (
    <>
      <h1>Activity</h1>
      <p class="meta">
        Newest first. Last fetched <time datetime={fetched}>{formatDateTime(fetched, ctx.timeZone, true)}</time>.
      </p>
      {snapshot.stale && <p class="meta">The activity service did not answer; this is what it last said.</p>}
      {/* At the top: below a year of mentions nobody would find it */}
      {config.pushUrl && <button id="wm-enable-push" class="btn" type="button" hidden>Enable notifications</button>}
      <p id="wm-new-banner" hidden>
        <strong id="wm-new-text"></strong>
        <button id="wm-mark-read" class="btn" type="button">Mark read</button>
      </p>
      <button id="wm-latest" class="btn" type="button" hidden>Show new interactions</button>
      {!next && activityRows(snapshot.entries, config, null).length === 0 && <p>No activity yet.</p>}
      <div id="wm-pages" data-latest={snapshot.entries[0]?.["wm-received"] ?? ""}>
        <div class="wm-page"><ActivityItems entries={snapshot.entries} titles={titles} config={config} ctx={ctx} /></div>
      </div>
      <button id="wm-more" type="button" class="btn" data-cursor={next ?? ""} hidden={!next}>Load more</button>
      <p id="wm-status" role="status"></p>
    </>
  );
}

export function ActivityItems({ entries, titles, config, ctx }: {
  entries: Jf2Entry[]; titles: ReadonlyMap<string, string>; config: ActivityConfig; ctx: AppContext;
}) {
  const rows = activityRows(entries, config, null);
  return <>
      {rows.map((row) => {
        if ("comment" in row) return <CommentRow w={row.comment} label={targetLabel(row.comment["wm-target"], titles, config)} ctx={ctx} />;
        return <ReactionsRow row={row} label={targetLabel(row.targetUrl, titles, config)} ctx={ctx} />;
      })}
  </>;
}
