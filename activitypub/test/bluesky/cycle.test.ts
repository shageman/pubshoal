import { describe, expect, it } from "vitest";
import { blueskyPosts } from "../../src/db.ts";
import { newFollowing, saveFollowing } from "../../src/following/store.ts";
import { BlueskySync, type BlueskyDeps } from "../../src/bluesky/cycle.ts";
import { makeLocal, sitePost } from "../helpers.ts";
import { FakeBluesky } from "./fake.ts";

function setup() {
  const local = makeLocal({
    config: { blueskyPdsUrl: "https://pds.stephanhagemann.com", bluesky: { handle: "stephanhagemann.com", appPassword: "pw" } },
  });
  const bsky = new FakeBluesky();
  let logins = 0;
  let failLogin = false;
  let posts: unknown = [sitePost({ slug: "a" })];
  const deps: BlueskyDeps = {
    login: async (service, handle, password) => {
      logins++;
      expect([service, handle, password]).toEqual(["https://pds.stephanhagemann.com", "stephanhagemann.com", "pw"]);
      if (failLogin) throw new Error("pds unreachable");
      return bsky;
    },
    loadImage: async () => ({ bytes: new Uint8Array(1), mimeType: "image/png", aspectRatio: null }),
    fetchJson: async (url) => (url === local.config.postsUrl ? posts : null),
    now: () => new Date("2026-10-04T12:00:00Z"),
  };
  const sync = new BlueskySync(local.data, deps);
  return {
    local, bsky, sync,
    get logins() { return logins; },
    failLogin: (v: boolean) => { failLogin = v; },
    setPosts: (p: unknown) => { posts = p; },
  };
}

describe("BlueskySync", () => {
  it("logs in once, publishes the posts and polls notifications", async () => {
    const t = setup();
    const first = await t.sync.runOnce();
    expect(first).toMatchObject({ publish: { halted: null }, notifications: { handed: 0 } });
    expect(blueskyPosts(t.local.db).map((r) => r.slug)).toEqual(["a"]);
    t.setPosts([sitePost({ slug: "b" }), sitePost({ slug: "a" })]);
    await t.sync.runOnce();
    expect(t.bsky.records.size).toBe(1);
    expect(t.logins).toBe(1);
  });

  it("survives a failed login and retries it next cycle", async () => {
    const t = setup();
    t.failLogin(true);
    const report = await t.sync.runOnce();
    expect(String(report)).toContain("pds unreachable");
    t.failLogin(false);
    await t.sync.runOnce();
    expect(t.logins).toBe(2);
    expect(blueskyPosts(t.local.db)).toHaveLength(1);
  });

  it("keeps the rest of the cycle and the session when the timeline fails", async () => {
    const local = makeLocal({ config: { blueskyPdsUrl: "http://pds", bluesky: { handle: "stephanhagemann.com", appPassword: "pw" } } });
    saveFollowing(local.db, { ...newFollowing("sarah.bsky.social", "bluesky", new Date("2026-10-04T12:00:00Z")), status: "following", target_id: "did:plc:sarah" });
    const bsky = new FakeBluesky();
    bsky.getTimeline = async () => { throw new Error("appview down"); };
    let logins = 0;
    const sync = new BlueskySync(local.data, {
      login: async () => { logins++; return bsky; },
      loadImage: async () => ({ bytes: new Uint8Array(1), mimeType: "image/png", aspectRatio: null }),
      fetchJson: async (url) => (url === local.config.followingPath ? [{ handle: "sarah.bsky.social" }] : null),
      now: () => new Date("2026-10-04T12:00:00Z"),
    });
    const report = await sync.runOnce();
    expect(report).toMatchObject({ notifications: { handed: 0 }, followingError: "appview down" });
    await sync.runOnce();
    expect(logins).toBe(1);
  });

  it("does nothing without a configured account", async () => {
    const local = makeLocal();
    const sync = new BlueskySync(local.data, {
      login: async () => { throw new Error("must not log in"); },
      loadImage: async () => { throw new Error("unused"); },
      fetchJson: async () => null,
      now: () => new Date(),
    });
    expect(await sync.runOnce()).toBeNull();
  });
});
