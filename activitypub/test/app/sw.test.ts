import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { STATIC_DIR } from "../../src/app/static.ts";

const source = readFileSync(`${STATIC_DIR}/sw.js`, "utf8");
const ORIGIN = "https://app.example";

/** Runs sw.js against a fake worker scope: a Cache Storage in memory and a scripted network. */
function worker(network: (url: string, init?: any) => any, registration: Record<string, unknown> = {}) {
  const listeners: Record<string, (event: any) => void> = {};
  const stores = new Map<string, Map<string, any>>();
  const store = (name: string) => stores.get(name) ?? stores.set(name, new Map()).get(name)!;
  const key = (r: any) => (typeof r === "string" ? r : r.url);
  const caches = {
    open: async (name: string) => ({
      put: async (r: any, res: any) => { store(name).set(key(r), res); },
      addAll: async () => { throw new Error("addAll must not be used"); },
    }),
    match: async (r: any) => { for (const s of stores.values()) if (s.has(key(r))) return s.get(key(r)); return undefined; },
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
  };
  const fetch = async (r: any, init?: any) => network(key(r), init ?? r);
  const self = { location: new URL(`${ORIGIN}/app/sw.js`), addEventListener: (type: string, fn: any) => { listeners[type] = fn; }, skipWaiting: async () => {}, clients: { claim: async () => {} }, registration };
  class Response {
    static error() { return new Response(null, { status: 0, type: "error" }); }
    status: number; type: string; headers: Map<string, string>;
    constructor(readonly body: string | null, init: { status?: number; type?: string; headers?: Record<string, string> } = {}) {
      this.status = init.status ?? 200; this.type = init.type ?? "default"; this.headers = new Map(Object.entries(init.headers ?? {}));
    }
  }
  runInNewContext(source, { self, caches, fetch, Response, Request: class { url: string; constructor(u: string) { this.url = new URL(u, ORIGIN).href; } }, URL, indexedDB: {} });
  const run = async (type: string, event: any) => {
    const waits: Promise<unknown>[] = [];
    let responded: Promise<any> | undefined;
    listeners[type]({ ...event, waitUntil: (p: Promise<unknown>) => waits.push(p), respondWith: (p: Promise<any>) => { responded = p; } });
    await Promise.all(waits);
    return responded ? await responded : undefined;
  };
  /** A GET as the browser makes it: a page load (navigate) or a subresource or fetch() call (no-cors / cors). */
  const get = (path: string, mode = "no-cors") => run("fetch", { request: { method: "GET", mode, url: `${ORIGIN}${path}` } });
  const visit = (path: string) => get(path, "navigate");
  return { stores, run, get, visit, listeners };
}
const res = (over: Record<string, unknown> = {}) => ({ status: 200, ok: true, redirected: false, type: "basic", clone() { return this; }, ...over });

const cached = (w: ReturnType<typeof worker>) => [...(w.stores.get("app-v3")?.keys() ?? [])].sort();

describe("service worker cache", () => {
  it("caches static files and answers them from the cache offline", async () => {
    let online = true;
    const w = worker(() => { if (!online) throw new Error("offline"); return res(); });
    await w.get("/app/static/pwa.js");
    await w.get("/app/static/icons/icon-512.png");
    await w.get("/app/manifest.webmanifest");
    expect(cached(w)).toEqual([`${ORIGIN}/app/manifest.webmanifest`, `${ORIGIN}/app/static/icons/icon-512.png`, `${ORIGIN}/app/static/pwa.js`]);
    online = false;
    expect(await w.get("/app/static/pwa.js")).toMatchObject({ status: 200 });
    expect(await w.get("/app/static/app.css")).toMatchObject({ type: "error" }); // never cached: a network error, not a page
  });

  it("never keeps a page, the API, the feed, redirects, errors or opaque responses", async () => {
    const w = worker((url) => {
      if (url.includes("redirected")) return res({ redirected: true });
      if (url.includes("missing")) return res({ status: 404, ok: false });
      if (url.includes("opaque")) return res({ type: "opaque" });
      return res();
    });
    for (const path of ["/app/", "/app/week/2026-W40", "/app/login"]) await w.visit(path);
    for (const path of ["/app/api/read", "/app/api/stars", "/app/feed.json", "/app/static/redirected.js", "/app/static/missing.js", "/app/static/opaque.js"]) {
      await w.get(path, "cors");
    }
    expect(cached(w)).toEqual([]);
  });

  it("answers a page load that fails with an offline page holding nothing private, even if an old cache has the page", async () => {
    let online = true;
    const w = worker(() => { if (!online) throw new Error("offline"); return res({ body: "<p>private</p>" }); });
    w.stores.set("app-v2", new Map([[`${ORIGIN}/app/`, res({ body: "<p>private</p>" })]]));
    expect(await w.visit("/app/")).toMatchObject({ status: 200, body: "<p>private</p>" }); // online: the network's answer
    online = false;
    for (const path of ["/app/", "/app/week/2026-W40"]) {
      const page = await w.visit(path);
      expect(page.status).toBe(503);
      expect(page.headers.get("content-type")).toContain("text/html");
      expect(page.headers.get("cache-control")).toBe("no-store");
      expect(page.body).toContain("Offline");
      expect(page.body).toContain('href="/app/"');
      expect(page.body).not.toContain("private");
    }
  });

  it("leaves everything but static files and page loads to the browser", async () => {
    const w = worker(() => res());
    expect(await w.run("fetch", { request: { method: "POST", mode: "cors", url: `${ORIGIN}/app/api/read` } })).toBeUndefined();
    expect(await w.get("/app/api/read", "cors")).toBeUndefined();
    expect(await w.get("/app/feed.json", "cors")).toBeUndefined();
    expect(await w.get("/app/", "cors")).toBeUndefined(); // a page fetched by a script, not a page load
    expect(await w.visit("/other")).toBeUndefined();
    expect(await w.run("fetch", { request: { method: "GET", mode: "navigate", url: "https://elsewhere.example/app/" } })).toBeUndefined();
  });

  it("precaches only static files, without keeping redirects or errors", async () => {
    const requested: string[] = [];
    const w = worker((url) => { requested.push(url); return url.endsWith("app.css") ? res({ status: 404, ok: false }) : url.endsWith("pwa.js") ? res({ redirected: true }) : res(); });
    await w.run("install", {});
    expect(requested).not.toContain(`${ORIGIN}/app/`);
    expect(cached(w)).toEqual([`${ORIGIN}/app/manifest.webmanifest`, `${ORIGIN}/app/static/icons/icon-192.png`]);
  });

  it("clears the app's cache when the logout form is posted, and still lets the request through", async () => {
    const w = worker(() => res());
    await w.get("/app/static/pwa.js");
    expect(cached(w).length).toBe(1);
    const answered = await w.run("fetch", { request: { method: "POST", url: `${ORIGIN}/app/logout` } });
    expect(answered).toBeUndefined();
    expect(w.stores.has("app-v3")).toBe(false);
  });

  /** A browser push subscription that records whether it was dropped; `fails` makes unsubscribe() reject. */
  function subscription(fails = false) {
    const sub = { endpoint: "https://push.example/sub-1", dropped: false, unsubscribe: async () => { if (fails) throw new Error("nope"); sub.dropped = true; return true; } };
    return sub;
  }
  const signOut = (w: ReturnType<typeof worker>) => w.run("fetch", { request: { method: "POST", mode: "navigate", url: `${ORIGIN}/app/logout` } });

  it("stops this device's notifications on sign-out: drops the subscription and tells the service", async () => {
    const sub = subscription();
    const calls: { url: string; init: any }[] = [];
    const w = worker((url, init) => { calls.push({ url, init }); return res({ status: 204 }); }, { pushManager: { getSubscription: async () => sub } });
    expect(await signOut(w)).toBeUndefined(); // the sign-out itself still goes to the server
    expect(sub.dropped).toBe(true);
    expect(calls.map((c) => c.url)).toEqual(["/app/api/unsubscribe"]); // relative: the browser resolves it against the worker's origin
    expect(calls[0].init).toMatchObject({ method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" } });
    expect(JSON.parse(calls[0].init.body)).toEqual({ endpoint: "https://push.example/sub-1" });
  });

  it("drops the subscription even when the service cannot be told, and signs out even when dropping fails", async () => {
    const sub = subscription();
    const w = worker(() => { throw new Error("offline"); }, { pushManager: { getSubscription: async () => sub } });
    await signOut(w);
    expect(sub.dropped).toBe(true);

    const stubborn = subscription(true);
    const w2 = worker(() => res(), { pushManager: { getSubscription: async () => stubborn } });
    await w2.get("/app/static/pwa.js");
    expect(await signOut(w2)).toBeUndefined();
    expect(w2.stores.has("app-v3")).toBe(false); // the cache is still cleared

    const broken = worker(() => res(), { pushManager: { getSubscription: async () => { throw new Error("denied"); } } });
    expect(await signOut(broken)).toBeUndefined();
  });

  it("calls nothing on sign-out without a subscription or push support", async () => {
    const calls: string[] = [];
    const none = worker((url) => { calls.push(url); return res(); }, { pushManager: { getSubscription: async () => null } });
    await signOut(none);
    const unsupported = worker((url) => { calls.push(url); return res(); });
    await signOut(unsupported);
    expect(calls).toEqual([]);
  });

  it("does not store a response that was in flight when the user signed out", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const w = worker(async () => { await gate; return res(); });
    const pending = w.get("/app/static/pwa.js");
    await w.run("fetch", { request: { method: "POST", url: `${ORIGIN}/app/logout` } });
    release();
    await pending;
    await new Promise((r) => setTimeout(r, 0));
    expect(cached(w)).toEqual([]);
    await w.get("/app/static/pwa.js"); // after the sign-out, caching works again
    expect(cached(w).length).toBe(1);
  });

  it("drops the caches of older versions, with the pages they kept, when it activates", async () => {
    const w = worker(() => res());
    w.stores.set("app-v1", new Map([["x", 1]]));
    w.stores.set("app-v2", new Map([[`${ORIGIN}/app/`, res()]]));
    w.stores.set("app-v3", new Map());
    await w.run("activate", {});
    expect([...w.stores.keys()]).toEqual(["app-v3"]);
  });
});
