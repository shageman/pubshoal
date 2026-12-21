import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createExponentialBackoffPolicy, InProcessMessageQueue } from "@fedify/fedify";
import { Accept, Announce, Create, Delete, Like, Mention, Note, PUBLIC_COLLECTION, QuoteRequest, Reject, Tombstone, Undo, Update } from "@fedify/vocab";
import { markDeleted, savePost } from "../src/db.ts";
import { htmlToText } from "../src/inbox.ts";
import { postHash } from "../src/site.ts";
import { buildRemote, connect, LOCAL, makeLocal, REMOTE, sitePost, until } from "./helpers.ts";

const POST = `${LOCAL}/posts/a`;
const ME = new URL(`${LOCAL}/ap/users/stephanhagemann.com`);
const INBOX = { id: ME, inboxId: new URL(`${LOCAL}/ap/inbox`) };

describe("inbox", () => {
  let local: ReturnType<typeof makeLocal>;
  let remote: Awaited<ReturnType<typeof buildRemote>>;
  let router: { restore: () => void };
  let alice: URL;
  const send = (activity: any) => remote.ctx.sendActivity({ identifier: "alice" }, INBOX, activity);
  const note = (id: string, extra: Record<string, unknown> = {}) =>
    new Note({ id: new URL(`${REMOTE}/notes/${id}`), attribution: alice, content: "<p>Nice <b>post</b></p>",
      url: new URL(`${REMOTE}/@alice/${id}`), to: PUBLIC_COLLECTION, ...extra });
  const create = (n: Note) => new Create({ id: new URL(`${n.id!.href}/activity`), actor: alice, object: n, to: PUBLIC_COLLECTION });

  function setup(build = {}) {
    local = makeLocal({ build });
    router = connect(local, remote);
    const post = sitePost({ slug: "a" });
    savePost(local.db, { slug: "a", hash: postHash(post), data: JSON.stringify(post), reply_target: null,
      reply_author: null, reply_author_name: null, published: post.published });
  }
  beforeEach(async () => {
    remote = await buildRemote();
    alice = remote.ctx.getActorUri("alice");
  });
  afterEach(() => router.restore());

  it("fetches the author from servers that only answer signed requests (authorized fetch)", async () => {
    remote = await buildRemote({ authorizedFetch: true });
    alice = remote.ctx.getActorUri("alice");
    setup();
    await send(create(note("40", { replyTarget: new URL(POST) })));
    await send(new Announce({ id: new URL(`${REMOTE}/announces/41`), actor: alice, object: new URL(POST), to: PUBLIC_COLLECTION }));
    await until(() => local.sink.puts.length === 2);
    expect(local.sink.puts.map((p) => [p.interaction.type, p.interaction.author.name])).toEqual([
      ["reply", "Alice Remote"], ["repost", "Alice Remote"],
    ]);
  });

  it("turns a reply to a post into a reply interaction", async () => {
    setup();
    await send(create(note("1", { replyTarget: new URL(`${LOCAL}/posts/a/`) })));
    await until(() => local.sink.puts.length === 1);
    const { key, interaction } = local.sink.puts[0];
    expect(key).toBe(`${REMOTE}/notes/1`);
    expect(interaction).toEqual({
      type: "reply", target: POST, url: `${REMOTE}/@alice/1`,
      author: { name: "Alice Remote", url: `${REMOTE}/@alice`, photo: `${REMOTE}/alice.png` },
      content: { html: "<p>Nice <b>post</b></p>", text: "Nice post" }, published: null,
    });
  });

  it("turns a mention that is not a reply into a mention of the homepage", async () => {
    setup();
    await send(create(note("2", { tags: [new Mention({ href: ME, name: "@stephanhagemann.com@stephanhagemann.com" })] })));
    await until(() => local.sink.puts.length === 1);
    expect(local.sink.puts[0].interaction.type).toBe("mention");
    expect(local.sink.puts[0].interaction.target).toBe(`${LOCAL}/`);
  });

  it("keeps what a mentioning reply to someone else's reply answers", async () => {
    setup();
    const parent = `${REMOTE}/@bob/7`;
    await send(create(note("5", { replyTarget: new URL(parent), tags: [new Mention({ href: ME, name: "@stephanhagemann.com@stephanhagemann.com" })] })));
    await until(() => local.sink.puts.length === 1);
    expect(local.sink.puts[0].interaction).toMatchObject({ type: "mention", target: `${LOCAL}/`, reply_to: parent });
  });

  it("ignores notes that neither reply to a post nor mention the site", async () => {
    setup();
    await send(create(note("3", { replyTarget: new URL(`${REMOTE}/notes/99`) })));
    await send(create(note("4")));
    await new Promise((r) => setTimeout(r, 200));
    expect(local.sink.puts).toEqual([]);
  });

  it("ignores direct messages and followers-only notes, and drops a public reply edited to private", async () => {
    setup();
    const followers = new URL(`${REMOTE}/users/alice/followers`);
    await send(create(note("20", { to: ME, tags: [new Mention({ href: ME, name: "@stephanhagemann.com" })] })));
    await send(create(note("21", { replyTarget: new URL(POST), to: followers })));
    await new Promise((r) => setTimeout(r, 300));
    expect(local.sink.puts).toEqual([]);

    await send(create(note("22", { replyTarget: new URL(POST) })));
    await until(() => local.sink.puts.length === 1);
    await send(new Update({ id: new URL(`${REMOTE}/notes/22#update`), actor: alice, object: note("22", { replyTarget: new URL(POST), to: followers }) }));
    await until(() => local.sink.deletes.length === 1);
    expect(local.sink.deletes).toEqual([`${REMOTE}/notes/22`]);
    expect(local.sink.puts).toHaveLength(1);
  });

  it("accepts unlisted notes (public only in cc)", async () => {
    setup();
    await send(create(note("23", { replyTarget: new URL(POST), to: new URL(`${REMOTE}/users/alice/followers`), cc: PUBLIC_COLLECTION })));
    await until(() => local.sink.puts.length === 1);
  });

  it("records likes and boosts of posts, ignores boosts of other posts, and undoes them", async () => {
    setup();
    const like = new Like({ id: new URL(`${REMOTE}/likes/1`), actor: alice, object: new URL(POST) });
    const boost = new Announce({ id: new URL(`${REMOTE}/boosts/1`), actor: alice, object: new URL(POST), to: PUBLIC_COLLECTION });
    const other = new Announce({ id: new URL(`${REMOTE}/boosts/2`), actor: alice, object: new URL(`${REMOTE}/notes/5`), to: PUBLIC_COLLECTION });
    await send(like);
    await send(boost);
    await send(other);
    await until(() => local.sink.puts.length === 2);
    expect(local.sink.puts.map((p) => [p.key, p.interaction.type, p.interaction.url])).toEqual([
      [`${REMOTE}/likes/1`, "like", `${REMOTE}/@alice`],
      [`${REMOTE}/boosts/1`, "repost", `${REMOTE}/@alice`],
    ]);
    await send(new Undo({ id: new URL(`${REMOTE}/undo/2`), actor: alice, object: like }));
    await until(() => local.sink.deletes.includes(`${REMOTE}/likes/1`));
  });

  it("updates and deletes stored notes; account deletions do nothing harmful", async () => {
    setup();
    const n = note("6", { replyTarget: new URL(POST) });
    await send(create(n));
    await send(new Update({ id: new URL(`${REMOTE}/notes/6#update`), actor: alice, object: note("6", { replyTarget: new URL(POST), content: "<p>Edited</p>" }) }));
    await until(() => local.sink.puts.length === 2);
    expect(local.sink.puts[1].interaction.content?.text).toBe("Edited");
    await send(new Delete({ id: new URL(`${REMOTE}/notes/6#delete`), actor: alice, object: new Tombstone({ id: n.id }) }));
    await send(new Delete({ id: new URL(`${REMOTE}/users/alice#delete`), actor: alice, object: alice }));
    await until(() => local.sink.deletes.length === 2);
    expect(local.sink.deletes).toEqual([`${REMOTE}/notes/6`, `${REMOTE}/users/alice`]);
    expect(local.sink.puts).toHaveLength(2);
  });

  it("ignores everything from blocked servers", async () => {
    setup();
    local.data.config.blocked = ["remote.example"];
    await send(create(note("7", { replyTarget: new URL(POST) })));
    await send(new Like({ id: new URL(`${REMOTE}/likes/9`), actor: alice, object: new URL(POST) }));
    await send(new Delete({ id: new URL(`${REMOTE}/notes/7#delete`), actor: alice, object: new Tombstone({ id: new URL(`${REMOTE}/notes/7`) }) }));
    await send(new Undo({ id: new URL(`${REMOTE}/undo/9`), actor: alice, object: new Like({ id: new URL(`${REMOTE}/likes/9`), actor: alice, object: new URL(POST) }) }));
    await new Promise((r) => setTimeout(r, 300));
    expect(local.sink.puts).toEqual([]);
    expect(local.sink.deletes).toEqual([]);
  });

  it("ignores deletes, updates, likes and undos that touch someone else's interactions", async () => {
    setup();
    const bob = remote.ctx.getActorUri("bob");
    const sendBob = (activity: any) => remote.ctx.sendActivity({ identifier: "bob" }, INBOX, activity);
    const n = note("10", { replyTarget: new URL(POST) });
    const like = new Like({ id: new URL(`${REMOTE}/likes/10`), actor: alice, object: new URL(POST) });
    await send(create(n));
    await send(like);
    await until(() => local.sink.puts.length === 2);
    await sendBob(new Update({ id: new URL(`${REMOTE}/notes/10#bob-update`), actor: bob, object: note("10", { replyTarget: new URL(POST), content: "<p>Hijacked</p>" }) }));
    await sendBob(new Undo({ id: new URL(`${REMOTE}/undo/bob`), actor: bob, object: like }));
    // An activity whose id is on another origin than its actor: Fedify 2.4.6
    // and later refuse it with a 401, earlier ones hand it to the listener.
    // Either way nothing may be stored or deleted.
    const crossOrigin = (sending: Promise<unknown>) => sending.catch((err) => expect(String(err)).toMatch(/same origin/));
    await crossOrigin(sendBob(new Delete({ id: new URL("https://elsewhere.example/d/1"), actor: bob, object: new Tombstone({ id: new URL(`https://elsewhere.example/notes/10`) }) })));
    await crossOrigin(sendBob(new Like({ id: new URL("https://elsewhere.example/likes/1"), actor: bob, object: new URL(POST) })));
    await crossOrigin(send(new Like({ id: new URL("https://elsewhere.example/likes/2"), actor: alice, object: new URL(POST) })));
    await sendBob(new Create({ id: new URL(`${REMOTE}/notes/11/activity`), actor: bob, object: note("11", { replyTarget: new URL(POST) }) }));
    await new Promise((r) => setTimeout(r, 300));
    expect(local.sink.puts).toHaveLength(2);
    expect(local.sink.deletes).toEqual([]);
  });

  it("retries an interaction when the webmentions service is down", async () => {
    setup({ queue: new InProcessMessageQueue(), inboxRetryPolicy: createExponentialBackoffPolicy({ initialDelay: { milliseconds: 50 }, maxAttempts: 5, jitter: false }), manuallyStartQueue: true });
    local.sink.failures = 2;
    void local.federation.startQueue(local.data);
    await send(create(note("8", { replyTarget: new URL(POST) })));
    await until(() => local.sink.puts.length === 1);
  });

  it("turns a quote of a post into a mention of that post (FEP-044f quote)", async () => {
    setup();
    await send(create(note("30", { quote: new URL(`${LOCAL}/posts/a/`) })));
    await until(() => local.sink.puts.length === 1);
    expect(local.sink.puts[0].key).toBe(`${REMOTE}/notes/30`);
    expect(local.sink.puts[0].interaction).toMatchObject({ type: "mention", target: POST, url: `${REMOTE}/@alice/30` });
  });

  it("drops Mastodon's RE: fallback line from a quote's content", async () => {
    setup();
    const content = `<p class="quote-inline">RE: <a href="${POST}"><span class="invisible">https://</span>stephanhagemann.com/posts/a</a></p><p>ha</p>`;
    await send(create(note("33", { quote: new URL(POST), content })));
    await until(() => local.sink.puts.length === 1);
    expect(local.sink.puts[0].interaction.content).toEqual({ html: "<p>ha</p>", text: "ha" });
  });

  it("turns a quoteUrl / _misskey_quote quote of a post into a mention of that post", async () => {
    setup();
    await send(create(note("31", { quoteUrl: new URL(POST) })));
    await until(() => local.sink.puts.length === 1);
    expect(local.sink.puts[0].interaction).toMatchObject({ type: "mention", target: POST });
  });

  it("ignores quotes of other pages unless they mention the site", async () => {
    setup();
    await send(create(note("32", { quoteUrl: new URL(`${REMOTE}/notes/99`) })));
    await new Promise((r) => setTimeout(r, 200));
    expect(local.sink.puts).toEqual([]);
  });

  describe("quote requests (FEP-044f)", () => {
    const quoteRequest = (id: string, object: string, instrument: URL | Note = new URL(`${REMOTE}/notes/${id}`), actor = alice) =>
      new QuoteRequest({ id: new URL(`${REMOTE}/notes/${id}/quote`), actor, object: new URL(object), instrument });
    const accepts = () => remote.received.filter((a) => a instanceof Accept) as Accept[];
    const fetchLocal = (url: URL) =>
      local.federation.fetch(new Request(url, { headers: { accept: "application/activity+json" } }), { contextData: local.data });

    it("accepts automatically and serves the QuoteAuthorization that Mastodon verifies", async () => {
      remote = await buildRemote({ authorizedFetch: true }); // the instrument is fetched signed
      alice = remote.ctx.getActorUri("alice");
      setup();
      await send(quoteRequest("quote-1", POST));
      await until(() => accepts().length === 1);
      const accept = accepts()[0];
      expect(accept.actorId?.href).toBe(ME.href);
      expect(accept.objectId?.href).toBe(`${REMOTE}/notes/quote-1/quote`);
      const result = accept.resultId!;
      expect(result.origin).toBe(LOCAL);

      const res = await fetchLocal(result);
      expect(res.status).toBe(200);
      const json: any = await res.json();
      expect(json).toMatchObject({
        id: result.href, type: "QuoteAuthorization", attributedTo: ME.href,
        interactingObject: `${REMOTE}/notes/quote-1`, interactionTarget: POST,
      });
      expect([json["@context"]].flat()).toContain("https://www.w3.org/ns/activitystreams");

      // The quote itself is handed over like a quote arriving in a Create.
      await until(() => local.sink.puts.length === 1);
      expect(local.sink.puts[0]).toMatchObject({ key: `${REMOTE}/notes/quote-1`, interaction: { type: "mention", target: POST } });
    });

    it("accepts an inlined quote post and answers a repeated request with the same authorization", async () => {
      setup();
      const inline = note("quote-2", { quote: new URL(POST) });
      await send(quoteRequest("quote-2", POST, inline));
      await send(quoteRequest("quote-2-again", POST, inline)); // Fedify drops a second activity with the same id
      await until(() => accepts().length === 2);
      expect(accepts()[0].resultId?.href).toBe(accepts()[1].resultId?.href);
    });

    it("rejects requests from blocked actors", async () => {
      setup();
      local.data.config.blocked = ["remote.example"];
      await send(quoteRequest("quote-3", POST));
      await until(() => remote.received.some((a) => a instanceof Reject));
      const reject = remote.received.find((a) => a instanceof Reject)!;
      expect(reject.objectId?.href).toBe(`${REMOTE}/notes/quote-3/quote`);
      expect(accepts()).toEqual([]);
    });

    it("ignores requests for unknown posts and for quote posts that do not quote the post", async () => {
      setup();
      await send(quoteRequest("quote-4", `${LOCAL}/posts/nope`));
      await send(quoteRequest("5", POST)); // the remote note does not quote anything
      await send(quoteRequest("quote-6", POST, note("quote-6", { quote: new URL(POST), attribution: remote.ctx.getActorUri("bob") })));
      await send(quoteRequest("quote-7", POST)); // a valid one, processed after the others
      await until(() => accepts().length === 1);
      await new Promise((r) => setTimeout(r, 200));
      expect(accepts().map((a) => a.objectId?.href)).toEqual([`${REMOTE}/notes/quote-7/quote`]);
      expect(remote.received.some((a) => a instanceof Reject)).toBe(false);
    });

    it("stops serving the authorization once the post is deleted or the quoter is blocked", async () => {
      setup();
      await send(quoteRequest("quote-8", POST));
      await until(() => accepts().length === 1);
      const result = accepts()[0].resultId!;
      local.data.config.blocked = ["remote.example"];
      expect((await fetchLocal(result)).status).toBe(404);
      local.data.config.blocked = [];
      markDeleted(local.db, "a", "2026-10-05T00:00:00Z");
      expect((await fetchLocal(result)).status).toBe(404);
      expect((await fetchLocal(new URL(`${LOCAL}/ap/quote-authorizations/nope`))).status).toBe(404);
    });
  });

  it("strips HTML to text", () => {
    expect(htmlToText("<p>A &amp; B</p><p>C<br>D</p>")).toBe("A & B\n\nC\nD");
  });
});
