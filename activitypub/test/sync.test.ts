import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryKvStore } from "@fedify/fedify";
import { buildFederation } from "../src/federation.ts";
import { Create, Delete, Note, Update } from "@fedify/vocab";
import { addFollower, getPost, getState, removeFollower, setState } from "../src/db.ts";
import { syncOnce } from "../src/sync.ts";
import { buildRemote, connect, installFetchRouter, LOCAL, makeLocal, REMOTE, sitePost } from "./helpers.ts";

const profile = { name: "Stephan Hagemann", bio: "B", photo: null, banner: null, url: `${LOCAL}/`, links: [] };

describe("sync", () => {
  let local: ReturnType<typeof makeLocal>;
  let remote: Awaited<ReturnType<typeof buildRemote>>;
  let router: { restore: () => void };
  let files: Record<string, unknown>;
  const run = () => syncOnce(local.federation, local.data, async (url) => files[url] ?? null);

  beforeEach(async () => {
    local = makeLocal();
    remote = await buildRemote();
    router = connect(local, remote);
    addFollower(local.db, "stephanhagemann.com", `${REMOTE}/users/alice`, `${REMOTE}/users/alice/inbox`, `${REMOTE}/inbox`);
    files = { [local.config.postsUrl]: [sitePost({ slug: "a" })], [local.config.profileUrl]: profile };
  });
  afterEach(() => router.restore());

  it("records everything on the first run and sends nothing", async () => {
    const r = await run();
    expect(r.posts).toMatchObject({ created: 0, updated: 0, deleted: 0, skipped: null });
    expect(getPost(local.db, "a")).toBeDefined();
    expect(getState(local.db, "profile")).toBe(JSON.stringify(profile));
    expect(remote.received).toEqual([]);
  });

  it("sync never reads upcoming.json", async () => {
    const upcoming = `${local.config.postsUrl.replace(/posts\.json$/, "")}upcoming.json`;
    const asked: string[] = [];
    files[upcoming] = [{ slug: "later", title: "T", scheduled: "2099-01-01T00:00:00Z", preview_url: `${LOCAL}/p`, url: `${LOCAL}/posts/later` }];
    await syncOnce(local.federation, local.data, async (url) => { asked.push(url); return files[url] ?? null; });
    await run();
    expect(asked).not.toContain(upcoming);
    expect(getPost(local.db, "later")).toBeUndefined();
    expect(remote.received).toEqual([]);
  });

  it("sends Create for new posts, Update for changed ones and Delete for removed ones", async () => {
    await run();
    files[local.config.postsUrl] = [sitePost({ slug: "b", published: "2026-10-02T10:00:00Z" }), sitePost({ slug: "a" })];
    expect((await run()).posts.created).toBe(1);
    expect(remote.received.map((a) => a.constructor.name)).toEqual(["Create"]);
    expect((remote.received[0] as Create).objectId?.href).toBe(`${LOCAL}/posts/b`);

    files[local.config.postsUrl] = [sitePost({ slug: "b", published: "2026-10-02T10:00:00Z", html: "<p>edited</p>" }), sitePost({ slug: "a" })];
    expect((await run()).posts.updated).toBe(1);
    expect(remote.received.at(-1)).toBeInstanceOf(Update);

    files[local.config.postsUrl] = [sitePost({ slug: "b", published: "2026-10-02T10:00:00Z", html: "<p>edited</p>" })];
    expect((await run()).posts.deleted).toBe(1);
    expect(remote.received.at(-1)).toBeInstanceOf(Delete);
    expect(getPost(local.db, "a")?.deleted_at).not.toBeNull();
  });

  it("tells followers once when the account's username changed, but not on a fresh database", async () => {
    await run();
    expect(remote.received).toEqual([]);
    expect(getState(local.db, "username")).toBe("stephan");
    setState(local.db, "username", "stephanhagemann.com"); // as stored before the handle was shortened
    await run();
    const update = remote.received.at(-1) as Update;
    expect(update).toBeInstanceOf(Update);
    expect(((await update.getObject()) as any).preferredUsername).toBe("stephan");
    const sent = remote.received.length;
    await run();
    expect(remote.received.length).toBe(sent);
  });

  it("does not resend anything on a run with no changes, e.g. after a restart", async () => {
    await run();
    files[local.config.postsUrl] = [sitePost({ slug: "b" }), sitePost({ slug: "a" })];
    await run();
    const before = remote.received.length;
    await run();
    expect(remote.received.length).toBe(before);
  });

  it("skips an unreadable or empty posts file instead of deleting", async () => {
    await run();
    files[local.config.postsUrl] = null;
    expect((await run()).posts.skipped).toBe("unreadable");
    files[local.config.postsUrl] = [];
    expect((await run()).posts.skipped).toBe("empty");
    expect(getPost(local.db, "a")?.deleted_at).toBeNull();
    expect(remote.received).toEqual([]);
  });

  it("marks edits with an updated time, which Mastodon needs to apply them", async () => {
    await run();
    files[local.config.postsUrl] = [sitePost({ slug: "b", published: "2026-10-02T10:00:00Z" }), sitePost({ slug: "a" })];
    await run();
    const created = await (remote.received.at(-1) as Create).getObject();
    expect((created as Note).updated).toBeNull();

    const before = Date.now();
    files[local.config.postsUrl] = [sitePost({ slug: "b", published: "2026-10-02T10:00:00Z", html: "<p>edited</p>" }), sitePost({ slug: "a" })];
    await run();
    const edited = await (remote.received.at(-1) as Update).getObject() as Note;
    expect(edited.updated).not.toBeNull();
    expect(edited.updated!.epochMilliseconds).toBeGreaterThanOrEqual(before - 1000);
    // Compare instants: the stored ISO string keeps trailing zeros in the milliseconds, Temporal drops them.
    expect(Date.parse(getPost(local.db, "b")!.updated_at!)).toBe(edited.updated!.epochMilliseconds);

    const served = await local.federation.fetch(
      new Request(`${LOCAL}/posts/b`, { headers: { accept: "application/activity+json" } }), { contextData: local.data });
    expect(Date.parse((await served.json()).updated)).toBe(edited.updated!.epochMilliseconds);
  });

  it("sends Update(Person) when the profile changes", async () => {
    await run();
    files[local.config.profileUrl] = { ...profile, bio: "New bio" };
    expect((await run()).profileUpdated).toBe(true);
    const update = remote.received.at(-1) as Update;
    expect(update).toBeInstanceOf(Update);
    expect(update.objectId?.href).toBe(`${LOCAL}/ap/users/stephanhagemann.com`);
  });

  it("threads replies it can resolve and still sends the ones it cannot", async () => {
    await run();
    files[local.config.postsUrl] = [
      sitePost({ slug: "r1", type: "reply", in_reply_to: `${REMOTE}/notes/1` }),
      sitePost({ slug: "r2", type: "reply", in_reply_to: `${REMOTE}/missing/2` }),
      sitePost({ slug: "a" }),
    ];
    expect((await run()).posts.created).toBe(2);
    expect(getPost(local.db, "r1")).toMatchObject({
      reply_target: `${REMOTE}/notes/1`, reply_author: `${REMOTE}/users/alice`, reply_author_name: "@alice@remote.example" });
    expect(getPost(local.db, "r2")?.reply_target).toBeNull();
    const notes = await Promise.all(remote.received.map((a) => (a as Create).getObject()));
    expect(notes.map((n) => (n as Note).replyTargetId?.href ?? null).sort()).toEqual([`${REMOTE}/notes/1`, null].sort());
  });

  it("delivers a new reply to its author even when nobody on their server follows", async () => {
    removeFollower(local.db, "stephanhagemann.com", `${REMOTE}/users/alice`);
    const at = new Date("2026-10-03T10:00:00Z");
    await syncOnce(local.federation, local.data, async (url) => files[url] ?? null, at);
    files[local.config.postsUrl] = [sitePost({ slug: "r1", type: "reply", in_reply_to: `${REMOTE}/notes/1`, published: "2026-10-03T09:00:00Z" }), sitePost({ slug: "a" })];
    expect((await syncOnce(local.federation, local.data, async (url) => files[url] ?? null, at)).posts.toAuthors).toBe(1);
    expect(remote.received.map((a) => a.constructor.name)).toEqual(["Create"]);
    expect(getPost(local.db, "r1")?.author_sent_at).toBe(at.toISOString());
    await syncOnce(local.federation, local.data, async (url) => files[url] ?? null, at);
    expect(remote.received).toHaveLength(1);
  });

  it("delivers recent replies that never reached their author once, but not old ones", async () => {
    files[local.config.postsUrl] = [
      sitePost({ slug: "old", type: "reply", in_reply_to: `${REMOTE}/notes/1`, published: "2026-09-01T09:00:00Z" }),
      sitePost({ slug: "new", type: "reply", in_reply_to: `${REMOTE}/notes/2`, published: "2026-10-02T09:00:00Z" }),
    ];
    const at = new Date("2026-10-03T10:00:00Z");
    await syncOnce(local.federation, local.data, async (url) => files[url] ?? null, at); // first run: recorded, nothing sent
    expect(remote.received).toEqual([]);
    expect((await syncOnce(local.federation, local.data, async (url) => files[url] ?? null, at)).posts.toAuthors).toBe(1);
    expect(((await (remote.received[0] as Create).getObject()) as Note).replyTargetId?.href).toBe(`${REMOTE}/notes/2`);
  });

  it("threads replies to posts on servers that only answer signed requests", async () => {
    router.restore();
    remote = await buildRemote({ authorizedFetch: true });
    router = connect(local, remote);
    await run();
    files[local.config.postsUrl] = [sitePost({ slug: "r1", type: "reply", in_reply_to: `${REMOTE}/notes/1` }), sitePost({ slug: "a" })];
    await run();
    expect(getPost(local.db, "r1")).toMatchObject({
      reply_target: `${REMOTE}/notes/1`, reply_author: `${REMOTE}/users/alice`, reply_author_name: "@alice@remote.example" });
  });

  it("does not store or send a post that cannot be built, and retries it each cycle", async () => {
    await run();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      files[local.config.postsUrl] = [
        sitePost({ slug: "bad", published: "not-a-date" }),
        sitePost({ slug: "good", published: "2026-10-02T10:00:00Z" }),
        sitePost({ slug: "a" }),
      ];
      expect((await run()).posts.created).toBe(1);
      expect(error).toHaveBeenCalledTimes(1);
      expect(remote.received.map((a) => (a as Create).objectId?.href)).toEqual([`${LOCAL}/posts/good`]);
      expect(getPost(local.db, "bad")).toBeUndefined();

      const res = await local.federation.fetch(
        new Request(`${LOCAL}/ap/users/stephanhagemann.com/outbox?cursor=0`, { headers: { accept: "application/activity+json" } }),
        { contextData: local.data },
      );
      expect(res.status).toBe(200);

      expect((await run()).posts.created).toBe(0);
      expect(error).toHaveBeenCalledTimes(2);
      expect(remote.received.length).toBe(1);
    } finally {
      error.mockRestore();
    }
  });

  describe("mass delete guard", () => {
    const ten = () => Array.from({ length: 10 }, (_, i) => sitePost({ slug: `p${i}`, published: `2026-10-0${i % 9 + 1}T10:00:00Z` }));
    const seed = async () => { files[local.config.postsUrl] = ten(); await run(); };

    it("skips all deletions when more than 3 posts and more than 10% would go", async () => {
      await seed();
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        files[local.config.postsUrl] = ten().slice(5);
        const r = await run();
        expect(r.posts).toMatchObject({ deleted: 0, skipped: "mass-delete" });
        expect(error).toHaveBeenCalled();
        expect(remote.received).toEqual([]);
        for (let i = 0; i < 5; i++) expect(getPost(local.db, `p${i}`)?.deleted_at).toBeNull();
      } finally { error.mockRestore(); }
    });

    it("still processes creates while skipping the deletions", async () => {
      await seed();
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        files[local.config.postsUrl] = [...ten().slice(5), sitePost({ slug: "new", published: "2026-10-09T10:00:00Z" })];
        const r = await run();
        expect(r.posts).toMatchObject({ created: 1, deleted: 0, skipped: "mass-delete" });
      } finally { error.mockRestore(); }
    });

    it("deletes when ALLOW_MASS_DELETE is set", async () => {
      await seed();
      local.data.config.allowMassDelete = true;
      files[local.config.postsUrl] = ten().slice(5);
      const r = await run();
      expect(r.posts).toMatchObject({ deleted: 5, skipped: null });
      expect(remote.received.filter((a) => a instanceof Delete)).toHaveLength(5);
      expect(getPost(local.db, "p0")?.deleted_at).not.toBeNull();
    });

    it("deletes a single post of ten as usual", async () => {
      await seed();
      files[local.config.postsUrl] = ten().slice(1);
      expect((await run()).posts).toMatchObject({ deleted: 1, skipped: null });
      expect(remote.received.at(-1)).toBeInstanceOf(Delete);
    });
  });

  it("keeps the previous reply target when the reply post is edited and the lookup now fails", async () => {
    await run();
    files[local.config.postsUrl] = [sitePost({ slug: "r1", type: "reply", in_reply_to: `${REMOTE}/notes/1` }), sitePost({ slug: "a" })];
    await run();
    expect(getPost(local.db, "r1")?.reply_target).toBe(`${REMOTE}/notes/1`);

    // A fresh federation has an empty document cache, so the lookup really goes out (and fails).
    local.federation = buildFederation({ kv: new MemoryKvStore(), origin: LOCAL, postPath: local.config.postPath, allowPrivateAddress: true });
    router.restore();
    router = installFetchRouter({
      "stephanhagemann.com": (req) => local.federation.fetch(req, { contextData: local.data }),
      "remote.example": async (req) => {
        if (new URL(req.url).pathname.startsWith("/notes/")) throw new Error("lookup down");
        return remote.remote.fetch(req, { contextData: undefined });
      },
    });
    files[local.config.postsUrl] = [
      sitePost({ slug: "r1", type: "reply", in_reply_to: `${REMOTE}/notes/1`, html: "<p>edited</p>" }), sitePost({ slug: "a" })];
    expect((await run()).posts.updated).toBe(1);
    expect(getPost(local.db, "r1")).toMatchObject({
      reply_target: `${REMOTE}/notes/1`, reply_author: `${REMOTE}/users/alice`, reply_author_name: "@alice@remote.example" });
    const update = remote.received.at(-1) as Update;
    expect(update).toBeInstanceOf(Update);
    expect(((await update.getObject()) as Note).replyTargetId?.href).toBe(`${REMOTE}/notes/1`);
  });

  it("gives every Create and Delete its own activity id", async () => {
    await run();
    files[local.config.postsUrl] = [sitePost({ slug: "b", published: "2026-10-02T10:00:00Z" }), sitePost({ slug: "a" })];
    await run();
    const hash = getPost(local.db, "b")!.hash;
    expect(remote.received.at(-1)!.id!.href).toBe(`${LOCAL}/posts/b#create-${hash.slice(0, 16)}`);

    const outbox: any = await (await local.federation.fetch(
      new Request(`${LOCAL}/ap/users/stephanhagemann.com/outbox?cursor=0`, { headers: { accept: "application/activity+json" } }),
      { contextData: local.data })).json();
    expect(outbox.orderedItems.map((i: any) => i.id)).toContain(`${LOCAL}/posts/b#create-${hash.slice(0, 16)}`);

    files[local.config.postsUrl] = [sitePost({ slug: "a" })];
    await run();
    expect(remote.received.at(-1)!.id!.href).toMatch(new RegExp(`^${LOCAL}/posts/b#delete-\\d+$`));
  });
});
