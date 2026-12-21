import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Announce, Create, Delete, Image, Like, Mention, Note, PUBLIC_COLLECTION, Undo, Update } from "@fedify/vocab";
import { Temporal } from "temporal-polyfill";
import { savePost } from "../../src/db.ts";
import { saveFollowing, saveTimelineEntry, timelineEntries } from "../../src/following/store.ts";
import { postHash } from "../../src/site.ts";
import { entry } from "./fixtures.ts";
import { buildRemote, connect, LOCAL, makeLocal, REMOTE, sitePost, until } from "../helpers.ts";

const ME = new URL(`${LOCAL}/ap/users/stephanhagemann.com`);
const INBOX = { id: ME, inboxId: new URL(`${LOCAL}/ap/inbox`) };

describe("timeline capture", () => {
  let local: ReturnType<typeof makeLocal>;
  let remote: Awaited<ReturnType<typeof buildRemote>>;
  let router: { restore: () => void };
  let alice: URL;
  const send = (activity: any, as = "alice") => remote.ctx.sendActivity({ identifier: as }, INBOX, activity);
  const note = (id: string, extra: Record<string, unknown> = {}) =>
    new Note({ id: new URL(`${REMOTE}/notes/${id}`), attribution: alice, content: "<p>Hello <b>world</b></p>",
      url: new URL(`${REMOTE}/@alice/${id}`), to: PUBLIC_COLLECTION, ...extra });
  const create = (n: Note) => new Create({ id: new URL(`${n.id!.href}/activity`), actor: alice, object: n, to: PUBLIC_COLLECTION });
  const ids = () => timelineEntries(local.db).map((e) => e.id);
  const quiet = () => new Promise((r) => setTimeout(r, 200));

  beforeEach(async () => {
    remote = await buildRemote();
    alice = remote.ctx.getActorUri("alice");
    local = makeLocal();
    router = connect(local, remote);
    saveFollowing(local.db, {
      handle: "@alice@remote.example", network: "fediverse", target_id: alice.href, inbox_id: `${alice.href}/inbox`,
      follow_id: `${ME.href}#follows/x`, status: "following", moved_to: null, last_error: null, attempts: 0,
      next_attempt_at: null, updated_at: "2026-10-09T00:00:00Z",
    });
    const post = sitePost({ slug: "a" });
    savePost(local.db, { slug: "a", hash: postHash(post), data: JSON.stringify(post), reply_target: null,
      reply_author: null, reply_author_name: null, published: post.published });
  });
  afterEach(() => router.restore());

  it("stores a public post from someone we follow with author, text and images", async () => {
    await send(create(note("1", {
      published: Temporal.Instant.from("2026-10-09T10:00:00Z"),
      attachments: [new Image({ url: new URL(`${REMOTE}/cat.png`), name: "a cat", mediaType: "image/png" })],
    })));
    await until(() => ids().length === 1);
    expect(timelineEntries(local.db)[0]).toMatchObject({
      id: `${REMOTE}/notes/1`, network: "fediverse", kind: "post", handle: "@alice@remote.example",
      url: `${REMOTE}/@alice/1`, booster: null,
      author: { name: "Alice Remote", handle: "@alice@remote.example", url: `${REMOTE}/@alice`, photo: `${REMOTE}/alice.png` },
      content_html: "<p>Hello <b>world</b></p>", content_text: "Hello world",
      images: [{ url: `${REMOTE}/cat.png`, alt: "a cat" }], published: "2026-10-09T10:00:00Z",
      content_warning: null, sensitive: false,
    });
  });

  it("keeps a content warning and marks sensitive media", async () => {
    await send(create(note("cw1", { summary: "<p>spoilers &amp; more</p>" })));
    await send(create(note("cw2", { sensitive: true })));
    await until(() => ids().length === 2);
    const byId = Object.fromEntries(timelineEntries(local.db).map((e) => [e.id, e]));
    expect(byId[`${REMOTE}/notes/cw1`]).toMatchObject({ content_warning: "spoilers & more", sensitive: true });
    expect(byId[`${REMOTE}/notes/cw2`]).toMatchObject({ content_warning: null, sensitive: true });
  });

  it("stores replies with who they answer", async () => {
    await send(create(note("2", {
      replyTarget: new URL(`${REMOTE}/notes/99`),
      tags: [new Mention({ href: new URL(`${REMOTE}/users/bob`), name: "@bob@remote.example" })],
    })));
    await until(() => ids().length === 1);
    expect(timelineEntries(local.db)[0]).toMatchObject({
      kind: "reply", in_reply_to: `${REMOTE}/notes/99`, in_reply_to_author: "@bob@remote.example",
    });
  });

  it("stores a reply to our own post in the timeline and as a webmention", async () => {
    await send(create(note("3", { replyTarget: new URL(`${LOCAL}/posts/a`) })));
    await until(() => ids().length === 1 && local.sink.puts.length === 1);
    expect(local.sink.puts[0].interaction.type).toBe("reply");
  });

  it("never stores followers-only or direct posts, and drops a post edited to followers-only", async () => {
    const followers = new URL(`${REMOTE}/users/alice/followers`);
    await send(create(note("4", { to: followers })));
    await send(create(note("5", { to: ME })));
    await quiet();
    expect(ids()).toEqual([]);
    await send(create(note("6")));
    await until(() => ids().length === 1);
    await send(new Update({ id: new URL(`${REMOTE}/notes/6/edit`), actor: alice, object: note("6", { to: followers }) }));
    await until(() => ids().length === 0);
  });

  it("ignores posts from people we do not follow", async () => {
    const bob = remote.ctx.getActorUri("bob");
    await send(new Create({ id: new URL(`${REMOTE}/notes/7/activity`), actor: bob, to: PUBLIC_COLLECTION,
      object: new Note({ id: new URL(`${REMOTE}/notes/7`), attribution: bob, content: "<p>x</p>", to: PUBLIC_COLLECTION }) }), "bob");
    await quiet();
    expect(ids()).toEqual([]);
  });

  it("refreshes an edited post and removes a deleted one", async () => {
    await send(create(note("8")));
    await until(() => ids().length === 1);
    await send(new Update({ id: new URL(`${REMOTE}/notes/8/edit`), actor: alice, object: note("8", { content: "<p>edited</p>" }) }));
    await until(() => timelineEntries(local.db)[0].content_text === "edited");
    await send(new Delete({ id: new URL(`${REMOTE}/notes/8/delete`), actor: alice, object: new URL(`${REMOTE}/notes/8`) }));
    await until(() => ids().length === 0);
  });

  it("stores a boost with the original author, and removes it on Undo", async () => {
    const announce = new Announce({ id: new URL(`${REMOTE}/announces/1`), actor: alice, object: new URL(`${REMOTE}/notes/50`), to: PUBLIC_COLLECTION });
    await send(announce);
    await until(() => ids().length === 1);
    expect(timelineEntries(local.db)[0]).toMatchObject({
      id: `${REMOTE}/announces/1`, kind: "boost", url: `${REMOTE}/notes/50`, content_text: "remote note 50",
      booster: { name: "Alice Remote", handle: "@alice@remote.example" },
      author: { name: "Alice Remote" },
    });
    await send(new Undo({ id: new URL(`${REMOTE}/announces/1/undo`), actor: alice, object: announce }));
    await until(() => ids().length === 0);
  });

  it("keeps a boost whose original cannot be fetched as a bare link", async () => {
    await send(new Announce({ id: new URL(`${REMOTE}/announces/2`), actor: alice, object: new URL("https://gone.example/notes/1"), to: PUBLIC_COLLECTION }));
    await until(() => ids().length === 1);
    expect(timelineEntries(local.db)[0]).toMatchObject({
      kind: "boost", url: "https://gone.example/notes/1", content_html: null, content_text: null,
      author: { name: null, handle: null, url: null, photo: null },
    });
  });

  it("stores nothing for a boost of something that is not a post", async () => {
    // A Group actor announces activities; only a failed fetch falls back to a bare link.
    await send(new Announce({ id: new URL(`${REMOTE}/announces/7`), actor: alice, to: PUBLIC_COLLECTION,
      object: create(note("54")) }));
    await send(new Announce({ id: new URL(`${REMOTE}/announces/8`), actor: alice, to: PUBLIC_COLLECTION,
      object: new Like({ id: new URL(`${REMOTE}/likes/1`), actor: alice, object: new URL(`${REMOTE}/notes/55`) }) }));
    await quiet();
    expect(ids()).toEqual([]);
  });

  it("keeps only http(s) links from a post", async () => {
    await send(create(note("9", {
      url: new URL("javascript:alert(1)"),
      replyTarget: new URL("javascript:alert(2)"),
      attachments: [
        new Image({ url: new URL("data:image/png;base64,AAAA"), mediaType: "image/png" }),
        new Image({ url: new URL("javascript:alert(3)"), mediaType: "image/png" }),
        new Image({ url: new URL(`${REMOTE}/ok.png`), mediaType: "image/png" }),
      ],
    })));
    await until(() => ids().length === 1);
    expect(timelineEntries(local.db)[0]).toMatchObject({
      url: `${REMOTE}/notes/9`, kind: "post", in_reply_to: null, images: [{ url: `${REMOTE}/ok.png`, alt: null }],
    });
  });

  it("never stores a followers-only boost, nor a boost of a followers-only original", async () => {
    const followers = new URL(`${REMOTE}/users/alice/followers`);
    await send(new Announce({ id: new URL(`${REMOTE}/announces/3`), actor: alice, object: new URL(`${REMOTE}/notes/51`), to: followers }));
    // The original is embedded, as the fake remote only serves public notes.
    await send(new Announce({ id: new URL(`${REMOTE}/announces/4`), actor: alice, object: note("52", { to: followers }), to: PUBLIC_COLLECTION }));
    await quiet();
    expect(ids()).toEqual([]);
  });

  it("does not let an Undo delete an entry on another origin", async () => {
    saveTimelineEntry(local.db, entry({ id: "https://other.example/notes/1" }));
    const fake = new Announce({ id: new URL("https://other.example/notes/1"), actor: alice, object: new URL(`${REMOTE}/notes/50`) });
    // Fedify cannot fetch the cross-origin inner activity, so the inbox may answer 500; the entry must survive either way.
    await send(new Undo({ id: new URL(`${REMOTE}/undo/9`), actor: alice, object: fake })).catch(() => {});
    await quiet();
    expect(ids()).toEqual(["https://other.example/notes/1"]);
  });

  it("removes a boost when the boosted original is deleted", async () => {
    await send(new Announce({ id: new URL(`${REMOTE}/announces/5`), actor: alice, object: new URL(`${REMOTE}/notes/60`), to: PUBLIC_COLLECTION }));
    await until(() => ids().length === 1);
    expect(timelineEntries(local.db)[0].boost_of).toBe(`${REMOTE}/notes/60`);
    await send(new Delete({ id: new URL(`${REMOTE}/notes/60/delete`), actor: alice, object: new URL(`${REMOTE}/notes/60`) }));
    await until(() => ids().length === 0);
  });

  it("skips boosts of blocked authors", async () => {
    local.config.blocked.push(`${REMOTE}/users/bob`);
    await send(new Announce({ id: new URL(`${REMOTE}/announces/6`), actor: alice, object: note("53", { attribution: new URL(`${REMOTE}/users/bob`) }), to: PUBLIC_COLLECTION }));
    await quiet();
    expect(ids()).toEqual([]);
  });
});
