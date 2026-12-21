import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.ts";
import { loadConfig } from "../../src/config.ts";
import { LOCAL, makeLocal, TEST_ENV } from "../helpers.ts";

const PASSWORD = "correct horse battery staple";
const form = (password: string) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ password }),
});
const sign = (password: string, issued: number) => {
  const key = createHmac("sha256", password).update("app-session").digest();
  return `${issued}.${createHmac("sha256", key).update(String(issued)).digest("hex")}`;
};
const setup = (appPassword: string | null = PASSWORD, extra: Record<string, unknown> = {}) => {
  const local = makeLocal({ config: { appPassword, ...extra } });
  return buildApp(local.federation, local.data);
};
const cookieOf = (res: Response) => res.headers.get("set-cookie")?.split(";")[0] ?? "";
const login = async (app: ReturnType<typeof setup>) => cookieOf(await app.request(`${LOCAL}/app/login`, form(PASSWORD)));
const now = () => Math.floor(Date.now() / 1000);

describe("app login", () => {
  it("redirects to the login page without a session", async () => {
    const res = await setup().request(`${LOCAL}/app/`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/app/login");
  });

  it("serves a login form", async () => {
    const res = await setup().request(`${LOCAL}/app/login`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('type="password"');
    expect(html).toContain('action="/app/login"');
  });

  it("refuses a wrong password with 401 and no cookie", async () => {
    const res = await setup().request(`${LOCAL}/app/login`, form("nope"));
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.text()).toContain('type="password"');
  });

  it("sets a hardened cookie on the right password and lets the session in", async () => {
    const app = setup();
    const res = await app.request(`${LOCAL}/app/login`, form(PASSWORD));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/app/");
    const set = res.headers.get("set-cookie")!;
    expect(set).toMatch(/^app_session=\d+\.[0-9a-f]{64};/);
    for (const part of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/app", "Max-Age=7776000"]) expect(set).toContain(part);
    const page = await app.request(`${LOCAL}/app/`, { headers: { cookie: cookieOf(res) } });
    expect(page.status).toBe(200);
  });

  it("rejects cookies signed under another password, old, future, malformed or tampered", async () => {
    const app = setup();
    const t = now();
    const cookies = [
      `app_session=${sign("another password entirely!!", t)}`,
      `app_session=${sign(PASSWORD, t - 91 * 86400)}`,
      `app_session=${sign(PASSWORD, t + 3600)}`,
      "app_session=garbage",
      "app_session=.",
      `app_session=${sign(PASSWORD, t).replace(/.$/, (c) => (c === "0" ? "1" : "0"))}`,
    ];
    for (const cookie of cookies) {
      const res = await app.request(`${LOCAL}/app/`, { headers: { cookie } });
      expect(res.status, cookie).toBe(302);
    }
    expect((await app.request(`${LOCAL}/app/`, { headers: { cookie: `app_session=${sign(PASSWORD, t - 89 * 86400)}` } })).status).toBe(200);
  });

  it("serves the app's API to the session cookie, as a browser would send it", async () => {
    const app = setup();
    const set = (await app.request(`${LOCAL}/app/login`, form(PASSWORD))).headers.get("set-cookie")!;
    const cookie = set.split(";")[0];
    expect(set).toContain("Path=/app");
    for (const path of ["/app/api/stars", "/app/api/read"]) {
      expect((await app.request(`${LOCAL}${path}`, { headers: { cookie } })).status, path).toBe(200);
      const denied = await app.request(`${LOCAL}${path}`);
      expect(denied.status, path).toBe(401);
      expect(await denied.json()).toEqual({ error: "unauthorized" });
    }
    const post = await app.request(`${LOCAL}/app/api/stars`, {
      method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ id: "x", starred: false }),
    });
    expect(post.status).toBe(200);
    expect((await app.request(`${LOCAL}/app/api/read`, { method: "POST", headers: { cookie }, body: "{}" })).status).toBe(400);
  });

  it("guards everything under the mount, exempting only login and logout", async () => {
    const app = setup();
    const html = await app.request(`${LOCAL}/app/anything`);
    expect(html.status).toBe(302);
    expect(html.headers.get("location")).toBe("/app/login");
    expect((await app.request(`${LOCAL}/app`)).status).toBe(302);
    expect((await app.request(`${LOCAL}/app/api/anything`)).status).toBe(401);
    expect((await app.request(`${LOCAL}/app/api/stars`, { method: "DELETE" })).status).toBe(401);
    expect((await app.request(`${LOCAL}/app/login`, { method: "PUT" })).status).toBe(302);
    const cookie = await login(app);
    expect((await app.request(`${LOCAL}/app/anything`, { headers: { cookie } })).status).toBe(404);
  });

  it("trims the submitted password", async () => {
    expect((await setup().request(`${LOCAL}/app/login`, form(`  ${PASSWORD}\n`))).status).toBe(303);
  });

  it("logs out with a POST that clears the cookie", async () => {
    const app = setup();
    const res = await app.request(`${LOCAL}/app/logout`, { method: "POST" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/app/login");
    expect(res.headers.get("set-cookie")).toMatch(/app_session=;.*Max-Age=0/);
    const get = await app.request(`${LOCAL}/app/logout`);
    expect(get.status).toBe(302);
    expect(get.headers.get("set-cookie")).toBeNull();
  });

  it("limits failed logins to five a minute per client", async () => {
    const app = setup();
    const from = (ip: string) => ({ incoming: { socket: { remoteAddress: ip } } });
    for (let i = 0; i < 5; i++) expect((await app.request(`${LOCAL}/app/login`, form("bad"), from("203.0.113.9"))).status).toBe(401);
    expect((await app.request(`${LOCAL}/app/login`, form("bad"), from("203.0.113.9"))).status).toBe(429);
    expect((await app.request(`${LOCAL}/app/login`, form(PASSWORD), from("203.0.113.9"))).status).toBe(429);
    expect((await app.request(`${LOCAL}/app/login`, form("bad"), from("203.0.113.10"))).status).toBe(401);
  });

  it("counts parallel wrong guesses atomically", async () => {
    const app = setup();
    const env = { incoming: { socket: { remoteAddress: "203.0.113.5" } } };
    const results = await Promise.all(Array.from({ length: 10 }, () => app.request(`${LOCAL}/app/login`, form("bad"), env)));
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 401).length).toBe(5);
    expect(statuses.filter((s) => s === 429).length).toBe(5);
    expect((await app.request(`${LOCAL}/app/login`, form(PASSWORD), env)).status).toBe(429);
  });

  describe("client address", () => {
    const attempt = (app: ReturnType<typeof setup>, peer: string, xff?: string) =>
      app.request(`${LOCAL}/app/login`, { ...form("bad"), headers: { ...form("bad").headers, ...(xff ? { "x-forwarded-for": xff } : {}) } },
        { incoming: { socket: { remoteAddress: peer } } });
    const exhaust = async (app: ReturnType<typeof setup>, peer: string, xff?: string) => {
      for (let i = 0; i < 5; i++) await attempt(app, peer, xff);
    };

    it("uses the socket address when no proxy is trusted, whatever X-Forwarded-For says", async () => {
      const app = setup();
      await exhaust(app, "203.0.113.7", "198.51.100.1");
      expect((await attempt(app, "203.0.113.7", "198.51.100.2")).status).toBe(429);
      expect((await attempt(app, "203.0.113.8", "198.51.100.1")).status).toBe(401);
      await exhaust(app, "127.0.0.1", "198.51.100.1");
      expect((await attempt(app, "127.0.0.1", "198.51.100.2")).status).toBe(429);
    });

    it("uses the right-most untrusted entry behind a trusted proxy", async () => {
      const app = setup(PASSWORD, { trustedProxies: ["172.18.0.1"] });
      await exhaust(app, "172.18.0.1", "spoofed, 198.51.100.1");
      expect((await attempt(app, "172.18.0.1", "other-spoof, 198.51.100.1")).status).toBe(429);
      expect((await attempt(app, "172.18.0.1", "198.51.100.1, 198.51.100.2")).status).toBe(401);
      // An untrusted peer cannot choose its bucket.
      await exhaust(app, "203.0.113.7", "198.51.100.77");
      expect((await attempt(app, "203.0.113.7", "198.51.100.78")).status).toBe(429);
    });

    it("walks a chain of trusted proxies, with CIDRs, IPv6 and mapped addresses", async () => {
      const app = setup(PASSWORD, { trustedProxies: ["10.0.0.0/8", "fd00::/8"] });
      await exhaust(app, "::ffff:10.1.2.3", "198.51.100.5, 10.9.9.9, fd00::1");
      expect((await attempt(app, "10.1.2.3", "x, 198.51.100.5, fd00::2")).status).toBe(429);
      // All trusted: falls back to the peer.
      await exhaust(app, "10.0.0.2", "10.0.0.3");
      expect((await attempt(app, "10.0.0.2", "10.0.0.4")).status).toBe(429);
      expect((await attempt(app, "10.0.0.5", "10.0.0.4")).status).toBe(401);
    });
  });

  it("404s every app route without APP_PASSWORD, and honors APP_MOUNT", async () => {
    const off = setup(null);
    for (const path of ["/app/", "/app/login"]) expect((await off.request(`${LOCAL}${path}`)).status).toBe(404);
    expect((await off.request(`${LOCAL}/app/login`, form("x"))).status).toBe(404);
    const local = makeLocal({ config: { appPassword: PASSWORD, appPath: "/me/console" } });
    const app = buildApp(local.federation, local.data);
    expect((await app.request(`${LOCAL}/me/console/`)).headers.get("location")).toBe("/me/console/login");
    expect((await app.request(`${LOCAL}/app/login`)).status).toBe(404);
  });
});

describe("app config", () => {
  const env = (extra: Record<string, string>) => loadConfig({ ...TEST_ENV, ...(extra.APP_PASSWORD ? { APP_NAME: "Inbox" } : {}), ...extra });
  it("reads TRUSTED_PROXIES and refuses bad entries", () => {
    expect(env({}).trustedProxies).toEqual([]);
    expect(env({ TRUSTED_PROXIES: " 172.18.0.1, 10.0.0.0/8 ,fd00::/8, ::ffff:1.2.3.4" }).trustedProxies)
      .toEqual(["172.18.0.1", "10.0.0.0/8", "fd00::/8", "::ffff:1.2.3.4"]);
    for (const bad of ["nope", "10.0.0.0/33", "10.0.0.0/x", "1.2.3.4/8/8", "fd00::/129", "example.org"]) {
      expect(() => env({ TRUSTED_PROXIES: bad }), bad).toThrow(/TRUSTED_PROXIES/);
    }
  });
  it("defaults and reads the settings", () => {
    expect(env({}).appPassword).toBeNull();
    expect(env({}).appPath).toBe("/app");
    const c = env({ APP_PASSWORD: PASSWORD, APP_MOUNT: "/console" });
    expect(c.appPassword).toBe(PASSWORD);
    expect(c.appPath).toBe("/console");
  });
  it("refuses a short password, naming APP_PASSWORD", () => {
    expect(() => env({ APP_PASSWORD: "short" })).toThrow(/APP_PASSWORD/);
    expect(() => env({ APP_PASSWORD: "x".repeat(19) })).toThrow(/APP_PASSWORD/);
    expect(env({ APP_PASSWORD: "x".repeat(20) }).appPassword).toHaveLength(20);
  });
  it("refuses a mount that is not a clean path or collides with federation routes", () => {
    for (const bad of ["app", "/app/", "/ap", "/ap/x", "/.well-known", "/.well-known/x", "/"]) {
      expect(() => env({ APP_MOUNT: bad }), bad).toThrow(/APP_MOUNT/);
    }
    expect(env({ APP_MOUNT: "/apps" }).appPath).toBe("/apps");
  });
});
