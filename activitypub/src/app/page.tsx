import type { Context, Hono, MiddlewareHandler } from "hono";
import type { Child } from "hono/jsx";
import type { AppData } from "../federation.ts";
import { followerEntries } from "../following/followers.ts";
import { followingRows, starredEntries, timelineEntries } from "../following/store.ts";
import { siteFile } from "../config.ts";
import { loadJson, parsePosts, parseUpcoming, type SitePost, type UpcomingPost } from "../site.ts";
import { statsCache } from "../stats/index.ts";
import { feedData, SwrCache, WebmentionsCache, fetchPage, summarize } from "../webmentions.ts";
import { ActivityItems, ActivityTab } from "./activity.tsx";
import type { Config } from "../config.ts";
import { parseFollowList } from "../following/list.ts";
import { followRows } from "./followList.ts";
import { PostsTab, recentViews } from "./posts.tsx";
import { FollowersTab, FollowingTab } from "./follows.tsx";
import { serveStatic } from "./static.ts";
import { TimelineTab, WeekPage, type AppContext } from "./timeline.tsx";
import { buildTimeline } from "./timelineModel.ts";

type AppConfig = Pick<Config, "appPath" | "appName" | "appThemeColor" | "pushUrl" | "siteUrl" | "postPath" | "alsoMine" | "timeZone">;

const nameOf = (config: AppConfig) => config.appName ?? "App";
const contextOf = (config: AppConfig): AppContext => ({ appPath: config.appPath, appName: nameOf(config), timeZone: config.timeZone });

/**
 * Strict by design: the page holds strangers' posts on the app's origin, so no inline script or style, no
 * framing, no other base, and the only server pwa.js may talk to besides this one is PUSH_URL's.
 */
export function contentSecurityPolicy(config: Pick<Config, "pushUrl">): string {
  const push = config.pushUrl ? ` ${new URL(config.pushUrl).origin}` : "";
  return `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https: data:; connect-src 'self'${push}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;
}

/** Adds the Content-Security-Policy to every response under the app's mount, the login form and redirects included. */
export function appSecurityHeaders(config: Pick<Config, "appPath" | "pushUrl">): MiddlewareHandler {
  const policy = contentSecurityPolicy(config);
  return async (c, next) => {
    await next();
    c.res.headers.set("content-security-policy", policy);
  };
}

const TABS: [string, string][] = [["timeline", "Social"], ["webmentions", "Activity"], ["following", "Following"], ["followers", "Followers"], ["posts", "Posts"]];

function Layout({ config, children }: { config: AppConfig; children?: Child }) {
  const name = nameOf(config);
  const root = `${config.appPath}/`;
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        {/* Private: no search engines, no referrers to the sites it links to, no analytics */}
        <meta name="robots" content="noindex, nofollow" />
        <meta name="referrer" content="no-referrer" />
        <title>{name}</title>
        <link rel="stylesheet" href={`${config.appPath}/static/app.css`} />
        <link rel="manifest" href={`${config.appPath}/manifest.webmanifest`} />
        <meta name="theme-color" content={config.appThemeColor} />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-title" content={name} />
        <link rel="apple-touch-icon" href={`${config.appPath}/static/icons/apple-touch-icon.png`} />
        <script defer src={`${config.appPath}/static/pwa.js`}></script>
      </head>
      <body data-app-root={root} {...(config.pushUrl ? { "data-push-url": config.pushUrl } : {})}>
        <div class="main">
          <div class="container">
            {children}
            {/* A plain form, so it works without pwa.js; the service worker sees the post and stops this device's notifications. */}
            <form class="sign-out" method="post" action={`${config.appPath}/logout`}>
              <button class="btn" type="submit">Sign out</button>
            </form>
          </div>
        </div>
      </body>
    </html>
  );
}

function NotConfigured({ title }: { title: string }) {
  return (
    <>
      <h1>{title}</h1>
      <p class="meta">Not configured.</p>
    </>
  );
}

const page = (c: Context, node: { toString(): string | Promise<string> }) => c.html(`<!DOCTYPE html>${node}`);

/** The private app's pages; registered after the login guard, so every route here needs a session (except the manifest and icons). */
export function mountAppPages(app: Hono, data: AppData): void {
  const { config } = data;
  const base = config.appPath;
  const ctx = contextOf(config);
  const timelineNow = () => buildTimeline({
    entries: timelineEntries(data.db), starred: starredEntries(data.db), followers: followerEntries(data.db, config.actorId), now: new Date(),
  });

  // The published posts, cached like the activity (posts.json is read at most every 60 s however often the page loads); the titles
  // by slug label what people replied to. Unreadable posts.json: no posts listed, labels come from the slug.
  const postsCache = new SwrCache<SitePost[]>(async () => {
    const posts = parsePosts(await loadJson(config.postsUrl, config.siteFilesToken));
    if (!posts) throw new Error("posts.json unreadable");
    return posts;
  }, { name: "posts.json" });
  const upcomingCache = new SwrCache<UpcomingPost[]>(async () => parseUpcoming(await loadJson(siteFile(config, "upcoming.json"), config.siteFilesToken)) ?? [], { name: "upcoming.json" });
  const stats = statsCache(config);
  const postTitles = async (): Promise<Map<string, string>> =>
    new Map(((await postsCache.get())?.entries ?? []).flatMap((p) => (p.title ? [[p.slug, p.title] as [string, string]] : [])));
  const wm = config.webmentionsPublicUrl;
  const mentions = wm ? new WebmentionsCache(wm) : null;
  let previous: Awaited<ReturnType<typeof summarize>> | undefined;
  const summaries = new SwrCache(async () => {
    const first = await mentions?.get();
    if (!wm || !first) throw new Error("activity unavailable");
    if (first.entries.revision && first.entries.revision === previous?.revision) return previous;
    previous = await summarize(first.entries, config, cursor => fetchPage(wm, cursor));
    return previous;
  }, { name: "activity totals", ttlMs: 5000 });

  app.get(`${base}/api/activity`, async c => {
    const cursor = c.req.query("cursor");
    if (!wm || !cursor || !/^[a-zA-Z0-9_-]{1,512}$/.test(cursor)) return c.json({ error: "invalid cursor" }, 400);
    try {
      const { entries, next } = await fetchPage(wm, cursor);
      const items = <ActivityItems entries={entries} titles={await postTitles()} config={config} ctx={ctx} />;
      return c.json({ html: await items.toString(), next });
    } catch {
      return c.json({ error: "activity unavailable" }, 503);
    }
  });

  app.get(`${base}/`, async (c) => {
    const timeline = timelineNow();
    // The independent loads run together; the stats never wait (they appear on the first render after they have arrived).
    const [followJson, titles, snapshot, posts, upcoming] = await Promise.all([
      loadJson(config.followingPath, config.siteFilesToken), postTitles(), mentions ? mentions.get() : null,
      postsCache.get(), upcomingCache.get(),
    ]);
    const currentStats = stats.peek();
    const listed = parseFollowList(followJson);
    const service = followingRows(data.db);
    // An unreadable or invalid file leaves the follows as they are (sync changes nothing either); say so instead of listing guesses.
    const rows = listed ? followRows(listed, service) : null;
    // Leave a cold archive scan running in the background if it would delay the app.
    const summary = snapshot && (summaries.peek() ?? await Promise.race([
      summaries.get(), new Promise<null>(resolve => setTimeout(() => resolve(null), 500)),
    ]));
    const activity = mentions ? <ActivityTab snapshot={snapshot && { ...snapshot, entries: snapshot.entries.entries }} next={snapshot?.entries.next} titles={titles} config={config} ctx={ctx} /> : <NotConfigured title="Activity" />;
    const views = recentViews(currentStats);
    const postsTab = (
      <PostsTab
        posts={posts?.entries ?? null} upcoming={upcoming?.entries ?? []} stats={currentStats}
        engagement={summary?.entries.totals ?? {}} titles={titles} config={config}
      />
    );
    return page(c, (
      <Layout config={config}>
        <nav class="tabs" aria-label="Sections">
          {TABS.map(([id, label]) => (
            <a href={`#${id}`} data-tab={id}>
              <span class="label">{label}</span>{" "}
              {id === "posts" && views !== null
                ? <span class="count" title={`${views.toLocaleString("en-US")} views in the last 30 days`}>{views.toLocaleString("en-US")}</span>
                : <span class="count"></span>}
            </a>
          ))}
        </nav>
        <p id="ptr-indicator" aria-hidden="true" hidden>↓ Pull to refresh</p>
        <section id="timeline" data-panel="timeline" data-latest={timeline.latestReceived ?? ""}>
          <TimelineTab timeline={timeline} ctx={ctx} now={new Date()} />
        </section>
        <section id="webmentions" data-panel="webmentions">{activity}</section>
        <section id="following" data-panel="following"><FollowingTab rows={rows} timeZone={config.timeZone} /></section>
        <section id="followers" data-panel="followers" data-latest={timeline.latestFollowerSince ?? ""}>
          <FollowersTab timeline={timeline} timeZone={config.timeZone} />
        </section>
        <section id="posts" data-panel="posts">
          {snapshot && !summary && <p class="meta">Interaction totals pending. Refresh to see them.</p>}
          {postsTab}
        </section>
      </Layout>
    ));
  });
  // What pwa.js and the service worker poll for new activity; from the same cached entries as the tab.
  app.get(`${base}/feed.json`, async (c) => {
    const snapshot = mentions ? await mentions.get() : null;
    c.header("cache-control", "no-store");
    if (!snapshot) return c.json({ error: "activity unavailable" }, 503);
    const summary = await summaries.get();
    if (!summary) return c.json({ error: "summary unavailable" }, 503);
    const { recent, comments, counts } = summary.entries;
    const titles = await postTitles();
    const feed = feedData(recent, config, titles, snapshot.fetchedAt);
    if (comments.length) {
      feed.comments = feedData([...recent, ...comments], config, titles, snapshot.fetchedAt).comments;
      feed.latestComment = feed.comments[0]?.received ?? null;
    }
    return c.json({ ...feed, counts });
  });
  app.get(base, (c) => c.redirect(`${base}/`, 302));

  app.get(`${base}/week/:week`, (c) => {
    const week = c.req.param("week");
    const timeline = timelineNow();
    const entries = timeline.week(week);
    if (!entries) return c.notFound();
    return page(c, <Layout config={config}><WeekPage week={week} entries={entries} timeline={timeline} ctx={ctx} /></Layout>);
  });

  app.get(`${base}/manifest.webmanifest`, (c) => {
    const name = nameOf(config);
    const icon = (file: string, sizes: string, purpose: string) => ({ src: `${base}/static/icons/${file}`, sizes, type: "image/png", purpose });
    c.header("content-type", "application/manifest+json");
    return c.body(JSON.stringify({
      name, short_name: name, description: `${name}: timeline, activity and follows.`,
      start_url: `${base}/`, scope: `${base}/`, display: "standalone", orientation: "portrait",
      theme_color: config.appThemeColor, background_color: "#101214",
      icons: [icon("icon-192.png", "192x192", "any"), icon("icon-512.png", "512x512", "any"), icon("icon-maskable-512.png", "512x512", "maskable")],
    }));
  });

  // At the app's root, so its default scope is the whole app.
  app.get(`${base}/sw.js`, (c) => serveStatic(c, "sw.js"));

  app.get(`${base}/static/*`, (c) => {
    let relative: string;
    try { relative = decodeURIComponent(c.req.path.slice(`${base}/static/`.length)); } catch { return c.notFound(); }
    return serveStatic(c, relative, relative.startsWith("icons/") ? "public, max-age=86400" : undefined);
  });
}
