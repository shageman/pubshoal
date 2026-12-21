import { createHmac, timingSafeEqual } from "node:crypto";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { getConnInfo } from "@hono/node-server/conninfo";
import { normalizeIp, trustedProxyMatcher, type Config } from "../config.ts";

const COOKIE = "app_session";
const MAX_AGE_SECS = 90 * 86400;
const FUTURE_SKEW_SECS = 300;
const MAX_FAILURES = 5;
const WINDOW_MS = 60_000;

export const sameSecret = (given: string, expected: string): boolean => {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();

const loginPage = (action: string, error?: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Sign in</title></head>
<body><form method="post" action="${action}">
${error ? `<p role="alert">${error}</p>\n` : ""}<label>Password <input type="password" name="password" autocomplete="current-password" autofocus required></label>
<button type="submit">Sign in</button>
</form></body></html>
`;

/**
 * The private app's login: one shared password, a signed cookie, no server-side session state.
 * The cookie is `{issued}.{hex HMAC-SHA256(key, issued)}` with key = HMAC-SHA256(password, "app-session"),
 * so changing APP_PASSWORD signs everyone out. SameSite=Strict is the CSRF protection for every
 * state-changing route that accepts the cookie (login, logout, /ap/read, /ap/stars). Secure is always
 * set because the reverse proxy terminates TLS.
 */
export function createAppAuth(config: Pick<Config, "appPassword" | "appPath" | "trustedProxies" | "internalToken">) {
  const { appPassword, appPath } = config;
  const trusted = trustedProxyMatcher(config.trustedProxies);
  const key = appPassword ? hmac(appPassword, "app-session") : null;

  const valid = (value: string | undefined, nowSecs = Math.floor(Date.now() / 1000)): boolean => {
    if (!key || !value) return false;
    const match = /^(\d{1,12})\.([0-9a-f]{64})$/.exec(value);
    if (!match) return false;
    const issued = Number(match[1]);
    if (issued > nowSecs + FUTURE_SKEW_SECS || nowSecs - issued > MAX_AGE_SECS) return false;
    return sameSecret(match[2], hmac(key, match[1]).toString("hex"));
  };

  /** True when the request carries a valid session cookie. */
  const hasSession = (c: Context): boolean => valid(getCookie(c, COOKIE));

  const requireSession: MiddlewareHandler = async (c, next) => {
    if (!appPassword) return c.notFound();
    if (!hasSession(c)) return c.redirect(`${appPath}/login`, 302);
    c.header("cache-control", "no-store");
    await next();
  };

  // Failed attempts per client IP in a fixed window, in memory (a restart forgets them). An attempt is
  // counted before the body is read (so parallel requests cannot all slip under the limit) and
  // handed back on success.
  const failures = new Map<string, { count: number; resetAt: number }>();
  const reserve = (ip: string, now: number) => {
    let entry = failures.get(ip);
    if (!entry || entry.resetAt <= now) {
      if (failures.size > 1000) for (const [k, v] of failures) if (v.resetAt <= now) failures.delete(k);
      entry = { count: 0, resetAt: now + WINDOW_MS };
      failures.set(ip, entry);
    }
    if (entry.count >= MAX_FAILURES) return { entry, allowed: false };
    entry.count++;
    return { entry, allowed: true };
  };

  // The socket address, unless it is a trusted proxy: then the right-most X-Forwarded-For entry
  // that is not itself a trusted proxy (a client can only prepend to the header, never past a proxy).
  const clientIp = (c: Context): string => {
    let peer = "unknown";
    try { peer = normalizeIp(getConnInfo(c).remote.address ?? "unknown"); } catch { /* no socket, e.g. in-process calls */ }
    if (!trusted(peer)) return peer;
    const chain = (c.req.header("x-forwarded-for") ?? "").split(",").map((x) => normalizeIp(x.trim())).filter(Boolean);
    for (let i = chain.length - 1; i >= 0; i--) if (!trusted(chain[i])) return chain[i].slice(0, 64);
    return peer;
  };

  // Browsers fetch the manifest and its icons without the session cookie, so installing the app needs them open;
  // they hold nothing but the app's name, colors and artwork.
  const open = (c: Context) => {
    const path = c.req.path.replace(/\/+$/, "");
    return (path === `${appPath}/login` && (c.req.method === "GET" || c.req.method === "POST"))
      || (path === `${appPath}/logout` && c.req.method === "POST")
      || (c.req.method === "GET" && (path === `${appPath}/manifest.webmanifest` || path.startsWith(`${appPath}/static/icons/`)));
  };

  // The webmentions service polls the feed for push notifications without a browser session: it presents INTERNAL_TOKEN.
  // Only this one GET route accepts it; everything else stays session-only.
  const feedToken = (c: Context): boolean => {
    const token = config.internalToken;
    if (!token || c.req.method !== "GET" || c.req.path.replace(/\/+$/, "") !== `${appPath}/feed.json`) return false;
    return sameSecret(c.req.header("authorization") ?? "", `Bearer ${token}`);
  };

  /**
   * Everything under `{appPath}` needs a session except the login form, the login POST, logout, the manifest and its icons;
   * `GET {appPath}/feed.json` also takes `Authorization: Bearer INTERNAL_TOKEN`; `{appPath}/api/*` answers 401 JSON (it is called with fetch), the rest redirects to the login page.
   */
  const mount = (app: Hono) => {
    const guard: MiddlewareHandler = async (c, next) => {
      if (!appPassword) return c.notFound();
      if (open(c) || hasSession(c) || feedToken(c)) { c.header("cache-control", "no-store"); return next(); }
      if (c.req.path.startsWith(`${appPath}/api/`)) return c.json({ error: "unauthorized" }, 401);
      return c.redirect(`${appPath}/login`, 302);
    };
    app.use(appPath, guard);
    app.use(`${appPath}/*`, guard);
    if (!appPassword) return;
    const html = (c: Context, body: string, status: 200 | 401) => c.html(body, status);
    app.get(`${appPath}/login`, (c) => html(c, loginPage(`${appPath}/login`), 200));
    app.post(`${appPath}/login`, async (c) => {
      const now = Date.now();
      const { entry, allowed } = reserve(clientIp(c), now);
      if (!allowed) {
        c.header("retry-after", String(Math.ceil((entry.resetAt - now) / 1000)));
        return c.text("too many attempts", 429);
      }
      const body = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
      const given = typeof body.password === "string" ? body.password.trim() : "";
      if (!sameSecret(hmac(key!, given).toString("hex"), hmac(key!, appPassword).toString("hex"))) {
        return html(c, loginPage(`${appPath}/login`, "Wrong password."), 401);
      }
      entry.count = Math.max(0, entry.count - 1);
      const issued = String(Math.floor(now / 1000));
      setCookie(c, COOKIE, `${issued}.${hmac(key!, issued).toString("hex")}`, {
        httpOnly: true, secure: true, sameSite: "Strict", path: appPath, maxAge: MAX_AGE_SECS,
      });
      return c.redirect(`${appPath}/`, 303);
    });
    // POST, not GET: a link or image on another site must not be able to sign the owner out.
    app.post(`${appPath}/logout`, (c) => {
      deleteCookie(c, COOKIE, { path: appPath, secure: true, httpOnly: true, sameSite: "Strict" });
      return c.redirect(`${appPath}/login`, 303);
    });
  };

  return { requireSession, hasSession, mount };
}
