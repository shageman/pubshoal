import type { TimelineEntry } from "../following/store.ts";
import { formatDateTime } from "./format.ts";
import { personLabel, timelineHtml, webUrl } from "./sanitize.tsx";
import type { Timeline } from "./timelineModel.ts";

const REL = "nofollow noopener noreferrer";

export interface AppContext { appPath: string; appName: string; timeZone: string }

/** One post from someone followed. The time links to the original: a reply post points there. pwa.js keeps the star in step with the service. */
export function TimelineEntryView({ entry, timeline, ctx }: { entry: TimelineEntry; timeline: Timeline; ctx: AppContext }) {
  const starred = timeline.isStarred(entry);
  const images = entry.images.filter((img) => webUrl(img.url));
  const replyTo = entry.in_reply_to_author || "a post";
  const body = (
    <>
      <div class="content" dangerouslySetInnerHTML={{ __html: timelineHtml(entry) }} />
      {images.length > 0 && (
        <p class="images">
          {images.map((img) => (
            <a href={webUrl(img.url)!} rel={REL}><img src={img.url} alt={img.alt ?? ""} loading="lazy" referrerpolicy="no-referrer" /></a>
          ))}
        </p>
      )}
    </>
  );
  return (
    <article class={starred ? "timeline-entry starred" : "timeline-entry"} data-received={entry.received_at} data-id={entry.id}>
      <p class="meta">
        <img class="avatar" src={webUrl(entry.author?.photo) ?? `${ctx.appPath}/static/avatar.svg`} alt="" width="24" height="24" loading="lazy" referrerpolicy="no-referrer" />
        {" "}{personLabel(entry.author)}{" "}
        <span class="network">{entry.network === "bluesky" ? "Bluesky" : "fediverse"}</span>
        {entry.kind === "boost" && <> · boosted by {personLabel(entry.booster)}</>}
        {entry.kind === "reply" && <> · replying to {webUrl(entry.in_reply_to) ? <a href={entry.in_reply_to!} rel={REL}>{replyTo}</a> : replyTo}</>}
        {" · "}{webUrl(entry.url) ? <a href={entry.url} rel={REL}>{formatDateTime(entry.published, ctx.timeZone)}</a> : formatDateTime(entry.published, ctx.timeZone)}{" "}
        <button class="star" type="button" data-star={entry.id} aria-pressed={starred ? "true" : "false"} title={starred ? "Unstar" : "Star"}>{starred ? "★" : "☆"}</button>
      </p>
      {timeline.hidden(entry)
        ? <details class="cw"><summary>{entry.content_warning?.trim() || "Sensitive media"}</summary>{body}</details>
        : body}
    </article>
  );
}

/** The Social tab. pwa.js lifts entries newer than the last visit into Unread. */
export function TimelineTab({ timeline, ctx, now }: { timeline: Timeline; ctx: AppContext; now: Date }) {
  const earlier = timeline.earlierStarred();
  const archive = [...timeline.archive()];
  return (
    <>
      <div class="tl-toolbar">
        <label class="tl-filter"><input type="checkbox" id="tl-starred-only" /> Starred only</label>
        <button id="tl-mark-read" class="btn" type="button" hidden>Mark read</button>
      </div>
      <h1>Social</h1>
      <p class="meta">Updated {formatDateTime(now.toISOString(), ctx.timeZone, true)}.</p>
      <div id="tl-unread" class="tl-group" hidden>
        <h2>Unread</h2>
        <div id="tl-unread-list"></div>
        <p id="tl-unread-older" class="meta" hidden></p>
      </div>
      {timeline.sections().map(([title, entries]) => (
        <div class="tl-group">
          <h2>{title}</h2>
          {entries.length === 0 && <p class="meta">Nothing.</p>}
          {entries.map((entry) => <TimelineEntryView entry={entry} timeline={timeline} ctx={ctx} />)}
        </div>
      ))}
      {earlier.length > 0 && (
        <div class="tl-group">
          <h2>Starred earlier</h2>
          {earlier.map((entry) => <TimelineEntryView entry={entry} timeline={timeline} ctx={ctx} />)}
        </div>
      )}
      <p class="meta tl-no-starred">Nothing starred.</p>
      {archive.length > 0 && (
        <div class="tl-group tl-weeks">
          <h2>Older weeks</h2>
          <ul class="weeks">
            {archive.map(([week, entries]) => (
              <li><a href={`${ctx.appPath}/week/${week}`} class="week-link" data-received={JSON.stringify(entries.map((e) => e.received_at))}>{week}</a> ({entries.length})</li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

/** One older week's entries, on a page of their own. */
export function WeekPage({ week, entries, timeline, ctx }: { week: string; entries: TimelineEntry[]; timeline: Timeline; ctx: AppContext }) {
  return (
    <>
      <p><a href={`${ctx.appPath}/`}>← {ctx.appName}</a></p>
      <section id="timeline-week">
        <h1>Week {week}</h1>
        {entries.map((entry) => <TimelineEntryView entry={entry} timeline={timeline} ctx={ctx} />)}
      </section>
    </>
  );
}
