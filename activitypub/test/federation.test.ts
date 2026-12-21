import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Follow, Undo, Accept, Reject } from "@fedify/vocab";
import { addFollower, savePost, markDeleted, countFollowers, followerProfiles } from "../src/db.ts";
import { postHash } from "../src/site.ts";
import { loadConfig } from "../src/config.ts";
import { buildRemote, connect, installFetchRouter, TEST_ENV, LOCAL, makeLocal, REMOTE, sitePost, until } from "./helpers.ts";
import { postUrl } from "../src/objects.ts";

const AP = { accept: "application/activity+json" };

describe("federation", () => {
  let local: ReturnType<typeof makeLocal>;
  let remote: Awaited<ReturnType<typeof buildRemote>>;
  let router: { restore: () => void };
  const get = (path: string, headers: Record<string, string> = AP) =>
    local.federation.fetch(new Request(LOCAL + path, { headers }), { contextData: local.data });
  const save = (slug: string, published: string, type = "post") => {
    const post = sitePost({ slug, published, type, title: type === "article" ? "T" : null });
    savePost(local.db, { slug, hash: postHash(post), data: JSON.stringify(post), reply_target: null,
      reply_author: null, reply_author_name: null, published });
  };

  beforeEach(async () => {
    local = makeLocal();
    remote = await buildRemote();
    router = connect(local, remote);
    save("a", "2026-09-01T00:00:00Z");
    save("b", "2026-09-02T00:00:00Z", "article");
    save("gone", "2026-08-01T00:00:00Z");
    markDeleted(local.db, "gone", "2026-09-10T00:00:00Z");
  });
  afterEach(() => router.restore());

  it("answers WebFinger for the site, by its short and its old long handle, only", async () => {
    for (const [name, id] of [["stephan", "stephanhagemann.com"], ["stephanhagemann.com", "stephanhagemann.com"]]) {
      const jrd: any = await (await get(`/.well-known/webfinger?resource=acct:${name}@stephanhagemann.com`, {})).json();
      expect(jrd.links.find((l: any) => l.rel === "self").href).toBe(`${LOCAL}/ap/users/${id}`);
    }
    expect((await get("/.well-known/webfinger?resource=acct:nobody@stephanhagemann.com", {})).status).toBe(404);
  });

  it("serves the actor with keys, profile link and old identities", async () => {
    const json: any = await (await get("/ap/users/stephanhagemann.com")).json();
    expect(json.type).toBe("Person");
    // The handle is @stephan@stephanhagemann.com; the actor URL (what followers follow) is unchanged.
    expect(json.preferredUsername).toBe("stephan");
    expect(json.inbox).toBe(`${LOCAL}/ap/users/stephanhagemann.com/inbox`);
    expect(json.endpoints.sharedInbox).toBe(`${LOCAL}/ap/inbox`);
    expect(json.publicKey.id).toBe(`${LOCAL}/ap/users/stephanhagemann.com#main-key`);
    expect(json.alsoKnownAs).toContain("https://web.brid.gy/stephanhagemann.com");
    expect((await get("/ap/users/nobody")).status).toBe(404);
  });

  it("serves posts at their page URLs, with or without slash, and 410 for deleted ones", async () => {
    for (const path of ["/posts/a", "/posts/a/"]) {
      const res = await get(path);
      expect(res.status).toBe(200);
      const json: any = await res.json();
      expect(json.type).toBe("Note");
      expect(json.id).toBe(`${LOCAL}/posts/a`);
    }
    expect(((await (await get("/posts/b")).json()) as any).type).toBe("Article");
    expect((await get("/posts/gone")).status).toBe(410);
    expect((await get("/posts/nope")).status).toBe(404);
    expect((await get("/ap/test-posts/a")).status).toBe(404);
  });

  it("lets anyone quote posts, in the form Mastodon reads (FEP-044f interactionPolicy.canQuote)", async () => {
    const PUBLIC = ["https://www.w3.org/ns/activitystreams#Public", "as:Public", "Public"]; // what Mastodon's StatusParser accepts
    const root: any = await (await get("/ap/users/stephanhagemann.com/outbox")).json();
    const page: any = await (await get(new URL(root.first).pathname + new URL(root.first).search)).json();
    const served = await Promise.all(["/posts/a", "/posts/b"].map(async (p) => (await get(p)).json()));
    for (const json of [...served, ...page.orderedItems.map((c: any) => c.object)] as any[]) {
      const auto = [json.interactionPolicy?.canQuote?.automaticApproval].flat();
      expect(auto, JSON.stringify(json)).toHaveLength(1);
      expect(PUBLIC).toContain(auto[0]);
    }
    expect(JSON.stringify(served[0]["@context"])).toContain("https://gotosocial.org/ns"); // defines interactionPolicy, canQuote, automaticApproval
  });

  it("has an outbox of live posts newest first", async () => {
    const root: any = await (await get("/ap/users/stephanhagemann.com/outbox")).json();
    expect(root.totalItems).toBe(2);
    const page: any = await (await get(new URL(root.first).pathname + new URL(root.first).search)).json();
    expect(page.orderedItems.map((c: any) => c.object.id ?? c.object)).toEqual([`${LOCAL}/posts/b`, `${LOCAL}/posts/a`]);
  });

  it("accepts follows, counts followers and handles unfollows", async () => {
    const alice = remote.ctx.getActorUri("alice");
    const me = { id: new URL(`${LOCAL}/ap/users/stephanhagemann.com`), inboxId: new URL(`${LOCAL}/ap/inbox`) };
    const follow = new Follow({ id: new URL(`${REMOTE}/follows/1`), actor: alice, object: me.id });
    await remote.ctx.sendActivity({ identifier: "alice" }, me, follow);
    await until(() => remote.received.some((a) => a instanceof Accept));
    expect(countFollowers(local.db, "stephanhagemann.com")).toBe(1);
    expect(followerProfiles(local.db, "stephanhagemann.com")[0]).toMatchObject({
      handle: "@alice@remote.example", name: "Alice Remote", url: `${REMOTE}/@alice` });
    const followers: any = await (await get("/ap/users/stephanhagemann.com/followers")).json();
    expect(followers.totalItems).toBe(1);

    await remote.ctx.sendActivity({ identifier: "alice" }, me, new Undo({ id: new URL(`${REMOTE}/undo/1`), actor: alice, object: follow }));
    await until(() => countFollowers(local.db, "stephanhagemann.com") === 0);
  });

  it("publishes only the follower count over HTTP but still fans out to followers internally", async () => {
    addFollower(local.db, "stephanhagemann.com", `${REMOTE}/users/alice`, `${REMOTE}/users/alice/inbox`, `${REMOTE}/inbox`);
    const res = await get("/ap/users/stephanhagemann.com/followers");
    const text = await res.text();
    expect(JSON.parse(text).totalItems).toBe(1);
    expect(text).not.toContain("alice");
    expect(JSON.parse(text).orderedItems ?? []).toEqual([]);
    expect((await get("/ap/users/nobody/followers")).status).toBe(404);

    const ctx: any = local.federation.createContext(new URL(LOCAL), local.data); // getFollowers is what sendActivity(..., "followers") enumerates
    const recipients: URL[] = [];
    for await (const r of ctx.getFollowers("stephanhagemann.com")) recipients.push(r.id!);
    expect(recipients.map((u) => u.href)).toEqual([`${REMOTE}/users/alice`]);
  });

  it("refuses follows from blocked servers", async () => {
    local.data.config.blocked = ["remote.example"];
    const me = { id: new URL(`${LOCAL}/ap/users/stephanhagemann.com`), inboxId: new URL(`${LOCAL}/ap/inbox`) };
    await remote.ctx.sendActivity({ identifier: "bob" }, me,
      new Follow({ id: new URL(`${REMOTE}/follows/2`), actor: remote.ctx.getActorUri("bob"), object: me.id }));
    await until(() => remote.received.some((a) => a instanceof Reject));
    expect(countFollowers(local.db, "stephanhagemann.com")).toBe(0);
  });

  it("ignores follows for accounts that are not served", async () => {
    const shared = { id: new URL(`${LOCAL}/ap/users/test`), inboxId: new URL(`${LOCAL}/ap/inbox`) };
    await remote.ctx.sendActivity({ identifier: "alice" }, shared,
      new Follow({ id: new URL(`${REMOTE}/follows/3`), actor: remote.ctx.getActorUri("alice"), object: shared.id }));
    // A later valid follow proves the first was processed (and ignored) before we assert.
    const me = { id: new URL(`${LOCAL}/ap/users/stephanhagemann.com`), inboxId: new URL(`${LOCAL}/ap/inbox`) };
    await remote.ctx.sendActivity({ identifier: "bob" }, me,
      new Follow({ id: new URL(`${REMOTE}/follows/4`), actor: remote.ctx.getActorUri("bob"), object: me.id }));
    await until(() => remote.received.some((a) => a instanceof Accept));
    expect(remote.received.filter((a) => a instanceof Accept)).toHaveLength(1);
    expect(countFollowers(local.db, "test")).toBe(0);
  });
});

describe("identity from config", () => {
  // Followers follow these URLs: a config change must never move them.
  const cases = [
    { env: TEST_ENV, origin: LOCAL, handle: "stephan@stephanhagemann.com",
      actor: `${LOCAL}/ap/users/stephanhagemann.com`, post: `${LOCAL}/posts/x`, alias: "did:plc:6xkonga6gapmfxcvrkctashf" },
    { env: { INTERNAL_TOKEN: "t", SITE_URL: "https://example.org", SITE_FILES: "/srv/site", ACTOR_ID: "alice-actor",
        USERNAME: "alice", POST_PATH: "/notes/{slug}", ALSO_KNOWN_AS: "https://old.example/alice" },
      origin: "https://example.org", handle: "alice@example.org",
      actor: "https://example.org/ap/users/alice-actor", post: "https://example.org/notes/x", alias: "https://old.example/alice" },
  ];
  for (const c of cases) {
    it(`keeps the actor, inbox, handle and post URLs for ${c.origin}`, async () => {
      const config = loadConfig(c.env);
      const local = makeLocal({ config, build: { origin: c.origin, postPath: config.postPath } });
      const post = sitePost({ slug: "x", url: c.post });
      savePost(local.db, { slug: "x", hash: postHash(post), data: JSON.stringify(post), reply_target: null,
        reply_author: null, reply_author_name: null, published: post.published });
      const get = (path: string, headers: Record<string, string> = AP) =>
        local.federation.fetch(new Request(c.origin + path, { headers }), { contextData: local.data });

      const actor: any = await (await get(new URL(c.actor).pathname)).json();
      expect(actor.id).toBe(c.actor);
      expect(actor.inbox).toBe(`${c.actor}/inbox`);
      expect(actor.outbox).toBe(`${c.actor}/outbox`);
      expect(actor.followers).toBe(`${c.actor}/followers`);
      expect(actor.preferredUsername).toBe(config.username);
      expect(actor.alsoKnownAs).toContain(c.alias);
      const jrd: any = await (await get(`/.well-known/webfinger?resource=acct:${c.handle}`, {})).json();
      expect(jrd.links.find((l: any) => l.rel === "self").href).toBe(c.actor);
      expect(postUrl(config, "x")).toBe(c.post);
      const note: any = await (await get(new URL(c.post).pathname)).json();
      expect(note.id).toBe(c.post);
      expect(note.attributedTo).toBe(c.actor);
    });
  }
});

describe("user agent", () => {
  it("never tells other servers which software or version runs here", async () => {
    const local = makeLocal();
    const remote = await buildRemote({ authorizedFetch: true });
    const agents: string[] = [];
    const router = installFetchRouter({
      "stephanhagemann.com": (req) => local.federation.fetch(req, { contextData: local.data }),
      "remote.example": (req) => {
        agents.push(req.headers.get("user-agent") ?? "");
        return remote.remote.fetch(req, { contextData: undefined });
      },
    });
    try {
      const ctx = local.federation.createContext(new URL(LOCAL), local.data);
      await ctx.lookupObject(`${REMOTE}/users/alice`);
      await ctx.lookupObject(`${REMOTE}/notes/1`, { documentLoader: await ctx.getDocumentLoader({ identifier: "stephanhagemann.com" }) });
      await ctx.sendActivity({ identifier: "stephanhagemann.com" },
        { id: new URL(`${REMOTE}/users/alice`), inboxId: new URL(`${REMOTE}/users/alice/inbox`) },
        new Follow({ id: new URL(`${LOCAL}/ap/users/stephanhagemann.com#follow-ua`), actor: ctx.getActorUri("stephanhagemann.com"), object: new URL(`${REMOTE}/users/alice`) }));
      expect(agents.length).toBeGreaterThan(2);
      // Lookups name the site; Fedify sends deliveries without a user agent (Node's fetch adds a bare
      // default). Neither reveals the software or its version.
      expect(agents.filter((a) => a !== "")).not.toHaveLength(0);
      expect(agents.every((a) => a === "stephanhagemann.com" || a === "")).toBe(true);
    } finally {
      router.restore();
    }
  });
});
