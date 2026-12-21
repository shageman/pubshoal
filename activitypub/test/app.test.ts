import { describe, expect, it, vi } from "vitest";
import { buildApp, rebaseRequest } from "../src/app.ts";
import { LOCAL, makeLocal } from "./helpers.ts";
import { pruneTimeline, saveTimelineEntry } from "../src/following/store.ts";
import { entry } from "./following/fixtures.ts";

describe("app", () => {
  it("answers health checks and varies on Accept", async () => {
    const local = makeLocal();
    const app = buildApp(local.federation, local.data);
    const health = await app.request(`${LOCAL}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.text()).toBe("ok");
    const actor = await app.request(`${LOCAL}/ap/users/stephanhagemann.com`, { headers: { accept: "application/activity+json" } });
    expect(actor.status).toBe(200);
    expect(actor.headers.get("vary")).toContain("Accept");
    expect((await app.request(`${LOCAL}/nothing`)).status).toBe(404);
  });

  it("sends browsers asking for an actor to the homepage, and servers the actor", async () => {
    const local = makeLocal();
    const app = buildApp(local.federation, local.data);
    const browser = await app.request(`${LOCAL}/ap/users/stephanhagemann.com`, { headers: { accept: "text/html" } });
    expect(browser.status).toBe(302);
    expect(browser.headers.get("location")).toBe(`${LOCAL}/`);
    const server = await app.request(`${LOCAL}/ap/users/stephanhagemann.com`, { headers: { accept: "application/activity+json" } });
    expect(server.status).toBe(200);
  });

  it("builds collection links on the public origin when proxied over plain http", async () => {
    const local = makeLocal();
    const app = buildApp(local.federation, local.data);
    const upstream = "http://127.0.0.1:8090/ap/users/stephanhagemann.com/outbox";
    const headers = { accept: "application/activity+json", "x-forwarded-proto": "https" };
    const collection = await (await app.request(upstream, { headers })).json();
    expect(collection.first).toMatch(/^https:\/\/stephanhagemann\.com\//);
    const page = await (await app.request(`${upstream}?cursor=0`, { headers })).json();
    expect(page.id).toMatch(/^https:\/\/stephanhagemann\.com\//);
    expect(page.partOf).toMatch(/^https:\/\/stephanhagemann\.com\//);
    expect((await app.request("http://127.0.0.1:8090/healthz")).status).toBe(200);
  });

  it("keeps method, path, query, headers and body when rebasing a request", async () => {
    const original = new Request("http://127.0.0.1:8090/ap/inbox?a=1", { method: "POST", body: "payload", headers: { digest: "x" } });
    const rebased = rebaseRequest(original, LOCAL);
    expect(rebased.url).toBe(`${LOCAL}/ap/inbox?a=1`);
    expect(rebased.method).toBe("POST");
    expect(rebased.headers.get("digest")).toBe("x");
    expect(await rebased.text()).toBe("payload");
  });

  const PASSWORD = "correct horse battery staple";
  const signedIn = async (local: ReturnType<typeof makeLocal>) => {
    const app = buildApp(local.federation, local.data);
    const res = await app.request(`${LOCAL}/app/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: PASSWORD }),
    });
    return { app, cookie: res.headers.get("set-cookie")?.split(";")[0] ?? "" };
  };

  it.each(["subscribe", "unsubscribe"])("requires a session for %s and forwards only server credentials", async (action) => {
    const local = makeLocal({ config: { appPassword: PASSWORD, pushUrl: "https://push.example",
      internalToken: "private", webmentionsInternalUrl: "http://webmentions:8081" } });
    const { app, cookie } = await signedIn(local);
    const url = `${LOCAL}/app/api/${action}`;
    const request = { method: "POST", body: "{}" };
    const send = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    try {
      expect((await app.request(url, request)).status).toBe(401);
      expect((await app.request(url, { ...request, headers: { cookie } })).status).toBe(415);
      expect(send).not.toHaveBeenCalled();
      const headers = { cookie, "content-type": "application/json" };
      expect((await app.request(url, { ...request, headers })).status).toBe(204);
      expect(send).toHaveBeenCalledWith(`http://webmentions:8081/${action}`, expect.objectContaining({
        ...request, redirect: "error", headers: { authorization: "Bearer private", "content-type": "application/json" },
      }));
    } finally {
      send.mockRestore();
    }
  });

  it("keeps the app's read state for the session: times only move forward, the follow snapshot is replaced", async () => {
    const local = makeLocal({ config: { appPassword: PASSWORD } });
    const { app, cookie } = await signedIn(local);
    const auth = { cookie };
    const post = (body: unknown) =>
      app.request(`${LOCAL}/app/api/read`, { method: "POST", headers: auth, body: JSON.stringify(body) });
    expect((await app.request(`${LOCAL}/app/api/read`)).status).toBe(401);
    expect(await (await app.request(`${LOCAL}/app/api/read`, { headers: auth })).json())
      .toEqual({ timeline: null, webmentions: null, followers: null, following: null });

    expect((await post({})).status).toBe(400);
    expect((await post({ timeline: 5 })).status).toBe(400);
    expect((await post({ starred: "x" })).status).toBe(400);
    expect((await post({ following: ["a"] })).status).toBe(400);
    expect((await post({ following: { a: 1 } })).status).toBe(400);

    const first = await post({ timeline: "2026-12-02T00:00:00Z", webmentions: "", following: { "@a@x.example": "following" } });
    expect(await first.json()).toEqual({ timeline: "2026-12-02T00:00:00Z", webmentions: "", followers: null, following: { "@a@x.example": "following" } });
    // An older page marks read: the times stay; the snapshot is whatever was marked last.
    const stale = await post({ timeline: "2026-12-01T00:00:00Z", webmentions: "2026-11-30T00:00:00Z", following: { "@b@x.example": "pending" } });
    expect(await stale.json()).toEqual({ timeline: "2026-12-02T00:00:00Z", webmentions: "2026-11-30T00:00:00Z", followers: null, following: { "@b@x.example": "pending" } });
  });

  it("stars and unstars entries for the session, and keeps a star after the entry is pruned", async () => {
    const local = makeLocal({ config: { appPassword: PASSWORD } });
    saveTimelineEntry(local.db, entry());
    const { app, cookie } = await signedIn(local);
    const auth = { cookie, "content-type": "application/json" };
    const post = (body: unknown) =>
      app.request(`${LOCAL}/app/api/stars`, { method: "POST", headers: auth, body: JSON.stringify(body) });
    const id = entry().id;
    expect((await app.request(`${LOCAL}/app/api/stars`)).status).toBe(401);
    expect((await post({ id })).status).toBe(400);
    expect((await post({ id: "https://remote.example/notes/gone", starred: true })).status).toBe(404);
    const starred = await post({ id, starred: true });
    expect(starred.status).toBe(200);
    expect(await starred.json()).toEqual({ ids: [id] });
    pruneTimeline(local.db, "2030-01-01T00:00:00Z");
    expect(await (await app.request(`${LOCAL}/app/api/stars`, { headers: auth })).json()).toEqual({ ids: [id] });
    expect(await (await post({ id, starred: false })).json()).toEqual({ ids: [] });
  });

  it("has no token routes for the timeline, read state or stars", async () => {
    const local = makeLocal({ config: { appPassword: PASSWORD } });
    const app = buildApp(local.federation, local.data);
    for (const path of ["/ap/timeline", "/ap/read", "/ap/stars"]) {
      expect((await app.request(`${LOCAL}${path}`, { headers: { authorization: "Bearer x" } })).status).toBe(404);
    }
  });
});
