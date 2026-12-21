import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Accept, Delete, Follow, Move, Reject } from "@fedify/vocab";
import { followFor } from "../../src/following/fediverse.ts";
import { getFollowing, saveFollowing, saveTimelineEntry, timelineEntries } from "../../src/following/store.ts";
import { buildRemote, connect, LOCAL, makeLocal, REMOTE, until } from "../helpers.ts";
import { entry } from "./fixtures.ts";

const ME = new URL(`${LOCAL}/ap/users/stephanhagemann.com`);
const INBOX = { id: ME, inboxId: new URL(`${LOCAL}/ap/inbox`) };
const HANDLE = "@alice@remote.example";

describe("answers to our follows", () => {
  let local: ReturnType<typeof makeLocal>;
  let remote: Awaited<ReturnType<typeof buildRemote>>;
  let router: { restore: () => void };
  let alice: URL;
  let follow: Follow;
  const send = (activity: any, as = "alice") => remote.ctx.sendActivity({ identifier: as }, INBOX, activity);
  const status = () => getFollowing(local.db, HANDLE)?.status;

  beforeEach(async () => {
    remote = await buildRemote();
    alice = remote.ctx.getActorUri("alice");
    local = makeLocal();
    router = connect(local, remote);
    follow = followFor(ME, alice);
    saveFollowing(local.db, {
      handle: HANDLE, network: "fediverse", target_id: alice.href, inbox_id: `${alice.href}/inbox`, follow_id: follow.id!.href,
      status: "pending", moved_to: null, last_error: null, attempts: 0, next_attempt_at: null, updated_at: "2026-10-09T00:00:00Z",
    });
  });
  afterEach(() => router.restore());

  it("marks a follow as following on Accept of our Follow", async () => {
    await send(new Accept({ id: new URL(`${REMOTE}/accepts/1`), actor: alice, object: follow }));
    await until(() => status() === "following");
    expect(getFollowing(local.db, HANDLE)?.next_attempt_at).toBeNull();
  });

  it("marks it rejected on Reject, also after it was accepted", async () => {
    await send(new Accept({ id: new URL(`${REMOTE}/accepts/1`), actor: alice, object: follow }));
    await until(() => status() === "following");
    await send(new Reject({ id: new URL(`${REMOTE}/rejects/1`), actor: alice, object: follow }));
    await until(() => status() === "rejected");
  });

  it("ignores an Accept about something else, or from someone we do not follow", async () => {
    const other = new Follow({ id: new URL(`${LOCAL}/ap/users/stephanhagemann.com#follows/other`), actor: ME, object: alice });
    await send(new Accept({ id: new URL(`${REMOTE}/accepts/2`), actor: alice, object: other }));
    const bob = remote.ctx.getActorUri("bob");
    await send(new Accept({ id: new URL(`${REMOTE}/accepts/3`), actor: bob, object: followFor(ME, bob) }), "bob");
    await new Promise((r) => setTimeout(r, 200));
    expect(status()).toBe("pending");
  });

  it("records a Move without following the new account", async () => {
    const target = new URL(`${REMOTE}/users/alice2`);
    await send(new Move({ id: new URL(`${REMOTE}/moves/1`), actor: alice, object: alice, target }));
    await until(() => status() === "moved");
    expect(getFollowing(local.db, HANDLE)?.moved_to).toBe(target.href);
  });

  it("marks a followed account gone when it is deleted, and drops its timeline", async () => {
    saveTimelineEntry(local.db, entry());
    await send(new Delete({ id: new URL(`${REMOTE}/deletes/1`), actor: alice, object: alice }));
    await until(() => status() === "gone");
    expect(timelineEntries(local.db)).toEqual([]);
    expect(local.sink.deletes).toEqual([alice.href]);
  });
});
