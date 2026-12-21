import { Temporal } from "temporal-polyfill";
import type { Config } from "../config.ts";
import type { SitePost, UpcomingPost } from "../site.ts";
import type { Stats } from "../stats/index.ts";
import { targetLabel, type Engagement } from "../webmentions.ts";
import { formatDate, formatDateTime } from "./format.ts";
import { webUrl } from "./sanitize.tsx";

type PostsConfig = Pick<Config, "siteUrl" | "postPath" | "timeZone">;

const SPARK_WIDTH = 90;
const SPARK_HEIGHT = 18;
const NO_ENGAGEMENT: Engagement = { likes: 0, reposts: 0, replies: 0 };
const pluralize = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const delimited = (n: number) => n.toLocaleString("en-US");
const round1 = (n: number) => Math.round(n * 10) / 10;

const Eye = () => (
  <svg class="icon" viewBox="0 0 16 16" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="1.4">
    <path d="M1 8s2.5-4.5 7-4.5S15 8 15 8s-2.5 4.5-7 4.5S1 8 1 8z" /><circle cx="8" cy="8" r="2.2" />
  </svg>
);
const Bubble = () => (
  <svg class="icon" viewBox="0 0 16 16" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round">
    <path d="M2 3h12v8H8l-3.5 2.5V11H2z" />
  </svg>
);

/**
 * All posts share one scale, the busiest day of any post (`scale`), so the lines compare at a glance; the label carries the post's own
 * numbers. A post younger than the window (`from`: its first day's index) gets only its own days, at the right end, plus the day before
 * at zero, so the line rises from where views could start.
 */
export function Sparkline({ daily, scale, from }: { daily: number[]; scale: number; from: number }) {
  if (daily.length < 2) return <></>;
  const start = Math.min(Math.max(from, 0), daily.length - 1);
  const shown = daily.slice(start);
  const max = Math.max(0, ...shown);
  const top = Math.max(scale, max);
  // One unit of inset on every side, so the stroke isn't cut off at the edges.
  const step = (SPARK_WIDTH - 2) / (daily.length - 1);
  const points = shown.map((count, i) => `${round1(1 + (start + i) * step)},${round1(SPARK_HEIGHT - 1 - (top === 0 ? 0 : (count / top) * (SPARK_HEIGHT - 2)))}`);
  if (start > 0) points.unshift(`${round1(1 + (start - 1) * step)},${SPARK_HEIGHT - 1}`);
  const period = shown.length === 1 ? "today" : `last ${shown.length} days`;
  const label = max === 0 ? `Views per day, ${period}: none` : `Views per day, ${period}: ${shown.reduce((a, b) => a + b, 0)} in total, at most ${max} on one day`;
  return (
    <svg class="sparkline" width={SPARK_WIDTH} height={SPARK_HEIGHT} viewBox={`0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`} role="img" aria-label={label}>
      <title>{label}</title>
      <polyline points={points.join(" ")} fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" />
    </svg>
  );
}

/** One fixed slot per number, empty when zero, so the columns line up from post to post. Views only when there are stats at all. */
function PostStats({ views, engagement, withViews }: { views: Stats["posts"][string] | undefined; engagement: Engagement; withViews: boolean }) {
  const slots: { count: number; noun: string; icon: unknown; description: string; always: boolean }[] = [
    { count: engagement.likes, noun: "like", icon: "♥", description: pluralize(engagement.likes, "like"), always: false },
    { count: engagement.reposts, noun: "repost", icon: "↻", description: pluralize(engagement.reposts, "repost"), always: false },
    { count: engagement.replies, noun: "reply", icon: <Bubble />, description: pluralize(engagement.replies, "reply").replace("replys", "replies"), always: false },
  ];
  if (withViews) {
    const recent = views ? views.daily.reduce((a, b) => a + b, 0) : 0;
    slots.push({ count: recent, noun: "view", icon: <Eye />, description: `${pluralize(recent, "view")} in the last 30 days, ${delimited(views?.total ?? 0)} in all`, always: true });
  }
  return (
    <span class="stats">
      {slots.map((s) => (s.count === 0 && !s.always ? <span class="stat"></span> : (
        <span class="stat" title={s.description}>
          <span aria-hidden="true">{s.icon as never}</span><span aria-hidden="true">{delimited(s.count)}</span><span class="sr">{s.description}</span>
        </span>
      )))}
    </span>
  );
}

const ReplyIcon = () => (
  <>
    <span class="reply-icon" aria-hidden="true"><Bubble /></span><span class="sr">Reply: </span>
  </>
);

const CopyLink = ({ url }: { url: string }) => <button class="btn" type="button" data-copy={url}>Copy link</button>;

/** All post views over the days the stats cover (the last 30), for the tab's count; null without any views. */
export function recentViews(stats: Stats | null): number | null {
  if (!stats || Object.keys(stats.posts).length === 0) return null;
  return Object.values(stats.posts).reduce((sum, v) => sum + v.daily.reduce((a, b) => a + b, 0), 0);
}

/** The calendar day of `published` in `timeZone`, YYYY-MM-DD; null when it is not a time. */
function dayOf(published: string, timeZone: string): string | null {
  const ms = Date.parse(published);
  return Number.isNaN(ms) ? null : Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(timeZone).toPlainDate().toString();
}

/**
 * The Posts tab: scheduled posts first (linked to their unlisted previews, Copy link gives the URL they will have), then every
 * published post, newest first, each with its public URL to open or copy. With stats, a sparkline of the last 30 days sits right of the
 * title and the numbers right of the date. pwa.js handles Copy link. `posts` is null when posts.json is unreadable.
 */
export function PostsTab({ posts, upcoming, stats, engagement, titles, config }: {
  posts: SitePost[] | null; upcoming: UpcomingPost[]; stats: Stats | null; engagement: Record<string, Engagement>; titles: ReadonlyMap<string, string>; config: PostsConfig;
}) {
  const tz = config.timeZone;
  if (!posts) {
    return (
      <>
        <h1>Posts</h1>
        <p class="meta">Posts unavailable.</p>
      </>
    );
  }
  const published = [...posts].sort((a, b) => (Date.parse(b.published) || 0) - (Date.parse(a.published) || 0));
  const soonest = [...upcoming].sort((a, b) => (Date.parse(a.scheduled) || 0) - (Date.parse(b.scheduled) || 0));
  const withViews = stats !== null && Object.keys(stats.posts).length > 0;
  const days = stats?.days ?? [];
  const busiest = stats ? Math.max(0, ...Object.values(stats.posts).map((v) => Math.max(0, ...v.daily))) : 0;
  const firstDay = (post: SitePost) => {
    const day = dayOf(post.published, tz);
    if (!day) return 0;
    const index = days.findIndex((d) => d >= day);
    return index === -1 ? days.length : index;
  };
  const link = (url: string, text: string) => (webUrl(url) ? <a href={url}>{text}</a> : <>{text}</>);
  return (
    <>
      <h1>Posts</h1>
      <p class="meta">{pluralize(published.length, "post")}{soonest.length > 0 && `, ${soonest.length} scheduled`}.</p>
      {soonest.length > 0 && (
        <>
          <h2>Scheduled</h2>
          <ol class="posts upcoming">
            {soonest.map((post) => (
              <li>
                <span class="post-title">{post.inReplyTo && <ReplyIcon />}{link(post.previewUrl, post.title)}</span>
                <div class="meta">
                  <span>{formatDateTime(post.scheduled, tz)} {webUrl(post.url) && <CopyLink url={post.url} />}</span>
                </div>
              </li>
            ))}
          </ol>
          <h2>Published</h2>
        </>
      )}
      <ol class="posts">
        {published.map((post) => {
          const views = stats?.posts[post.slug];
          const title = post.title || targetLabel(post.url, titles, config);
          return (
            <li>
              <span class="post-title">{post.in_reply_to && <ReplyIcon />}{link(post.url, title)}</span>
              {withViews && <Sparkline daily={views ? views.daily : days.map(() => 0)} scale={busiest} from={firstDay(post)} />}
              <div class="meta">
                <span>{formatDate(post.published, tz)} {webUrl(post.url) && <CopyLink url={post.url} />}</span>
                <PostStats views={views} engagement={engagement[post.slug] ?? NO_ENGAGEMENT} withViews={withViews} />
              </div>
            </li>
          );
        })}
      </ol>
    </>
  );
}
