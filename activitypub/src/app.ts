import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { federation as fedify } from "@fedify/hono";
import type { Federation } from "@fedify/fedify";
import { createAppAuth } from "./app/auth.ts";
import { appSecurityHeaders, mountAppPages } from "./app/page.tsx";
import type { AppData } from "./federation.ts";
import { parseReadUpdate, readState, updateReadState } from "./readState.ts";
import { starEntry, starredIds, unstarEntry } from "./following/store.ts";

/**
 * Behind the reverse proxy requests arrive as http://127.0.0.1:PORT/...; Fedify builds some
 * links (collection first/next/partOf) from the request URL. Only scheme and host change, so
 * the signed request target (method, path, query) stays intact.
 */
export function rebaseRequest(request: Request, origin: string): Request {
  const url = new URL(request.url);
  const target = new URL(`${url.pathname}${url.search}`, origin);
  if (target.href === request.url) return request;
  return new Request(target, request);
}

export function buildApp(federation: Federation<AppData>, data: AppData): Hono {
  const app = new Hono();
  const auth = createAppAuth(data.config);
  app.use(async (c, next) => {
    c.req.raw = rebaseRequest(c.req.raw, data.config.siteUrl);
    await next();
  });
  // Post URLs answer browsers (Caddy, static HTML) and servers (here) differently.
  app.use(async (c, next) => {
    await next();
    c.res.headers.append("Vary", "Accept");
  });
  const security = appSecurityHeaders(data.config);
  app.use(data.config.appPath, security);
  app.use(`${data.config.appPath}/*`, security);
  auth.mount(app);
  mountAppPages(app, data);
  const getRead = (c: Context) => c.json(readState(data.db));
  // Any of {timeline, webmentions, followers} (times) and {following} (handle → status); answers
  // with the merged state.
  const postRead = async (c: Context) => {
    const update = parseReadUpdate(await c.req.json().catch(() => null));
    if (!update) return c.json({ error: "expected {timeline?, webmentions?, followers?, following?}" }, 400);
    return c.json(updateReadState(data.db, update));
  };
  const getStars = (c: Context) => c.json({ ids: starredIds(data.db) });
  // {id, starred}: 404 when there is no such entry to star (it was pruned before the page knew).
  const postStars = async (c: Context) => {
    const body = await c.req.json().catch(() => null) as { id?: unknown; starred?: unknown } | null;
    if (!body || typeof body.id !== "string" || typeof body.starred !== "boolean") return c.json({ error: "expected {id, starred}" }, 400);
    if (body.starred && !starEntry(data.db, body.id, new Date())) return c.json({ error: "no such entry" }, 404);
    if (!body.starred) unstarEntry(data.db, body.id);
    return c.json({ ids: starredIds(data.db) });
  };
  // Read state and stars for the app page: the session cookie is scoped to the app's path, so these live under it.
  // (The login guard has already answered 401 without a session, and 404 without APP_PASSWORD.)
  const api = `${data.config.appPath}/api`;
  app.get(`${api}/read`, getRead);
  app.post(`${api}/read`, postRead);
  app.get(`${api}/stars`, getStars);
  app.post(`${api}/stars`, postStars);
  const { pushUrl, webmentionsInternalUrl, internalToken } = data.config;
  if (pushUrl) {
    for (const action of ["subscribe", "unsubscribe"]) {
      app.post(`${api}/${action}`, bodyLimit({ maxSize: 8192 }), async (c) => {
        if (c.req.header("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
          return c.body(null, 415);
        }
        const body = await c.req.text();
        const res = await fetch(`${webmentionsInternalUrl.replace(/\/+$/, "")}/${action}`, {
          method: "POST", body, redirect: "error", signal: AbortSignal.timeout(5000),
          headers: { authorization: `Bearer ${internalToken}`, "content-type": "application/json" },
        }).catch(() => null);
        if (res?.status === 204) return c.body(null, 204);
        await res?.body?.cancel();
        return c.body(null, res?.status === 409 ? 409 : res && res.status < 500 ? 400 : 502);
      });
    }
  }
  app.use(fedify(federation, () => data));
  app.get("/healthz", (c) => c.text("ok"));
  // Fedify answers servers; a browser opening an actor URL goes to the site, like a Mastodon profile link.
  app.get("/ap/users/:identifier", (c) => c.redirect(`${data.config.siteUrl}/`, 302));
  return app;
}
