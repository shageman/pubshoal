import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Follow, Undo } from "@fedify/vocab";
import { reconcileFediverse } from "../../src/following/fediverse.ts";
import { getFollowing, saveFollowing, saveTimelineEntry, timelineEntries } from "../../src/following/store.ts";
import { buildRemote, connect, LOCAL, makeLocal, REMOTE } from "../helpers.ts";
import { entry } from "./fixtures.ts";

const NOW = new Date("2026-10-09T12:00:00Z");
const ALICE = { handle: "@alice@remote.example", network: "fediverse" as const };

describe("reconcileFediverse", () => {
  let local: ReturnType<typeof makeLocal>;
  let remote: Awaited<ReturnType<typeof buildRemote>>;
  let router: { restore: () => void };
  const run = (entries = [ALICE], now = NOW) => reconcileFediverse(local.federation, local.data, entries, now);

  beforeEach(async () => {
    local = makeLocal();
    remote = await buildRemote({ authorizedFetch: true });
    router = connect(local, remote);
  });
  afterEach(() => router.restore());

  it("resolves a new handle and sends a Follow, then waits for the answer", async () => {
    expect(await run()).toMatchObject({ added: 1, followed: 1 });
    const follow = remote.received.find((a) => a instanceof Follow) as Follow;
    expect(follow.actorId?.href).toBe(`${LOCAL}/ap/users/stephanhagemann.com`);
    expect(follow.objectId?.href).toBe(`${REMOTE}/users/alice`);
    expect(getFollowing(local.db, ALICE.handle)).toMatchObject({
      status: "pending", target_id: `${REMOTE}/users/alice`, inbox_id: `${REMOTE}/users/alice/inbox`,
      follow_id: follow.id!.href, next_attempt_at: "2026-10-16T12:00:00.000Z",
    });
    await run();
    expect(remote.received.filter((a) => a instanceof Follow)).toHaveLength(1);
  });

  it("resends the same Follow once a pending follow is a week old", async () => {
    // The fake remote drops an activity id it has already seen, so count what we deliver instead.
    const posts: string[] = [];
    const routed = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (req.method === "POST" && req.url === `${REMOTE}/users/alice/inbox`) {
        posts.push(((await req.clone().json()) as { id: string }).id);
      }
      return routed(input, init);
    }) as typeof fetch;
    await run();
    await run([ALICE], new Date("2026-10-16T12:00:01Z"));
    globalThis.fetch = routed;
    expect(posts).toHaveLength(2);
    expect(posts[1]).toBe(posts[0]);
  });

  it("keeps a handle that does not resolve as unresolved and backs off", async () => {
    const r = await run([{ handle: "@nobody@unknown.example", network: "fediverse" }]);
    expect(r.failed).toBe(1);
    expect(getFollowing(local.db, "@nobody@unknown.example")).toMatchObject({
      status: "unresolved", attempts: 1, next_attempt_at: "2026-10-09T12:15:00.000Z",
    });
    expect(getFollowing(local.db, "@nobody@unknown.example")?.last_error).toBeTruthy();
    await run([{ handle: "@nobody@unknown.example", network: "fediverse" }]);
    expect(getFollowing(local.db, "@nobody@unknown.example")?.attempts).toBe(1);
  });

  it("sends Undo and forgets the follow and its timeline when a handle leaves the list", async () => {
    await run();
    saveTimelineEntry(local.db, entry());
    expect((await run([])).removed).toBe(1);
    const undo = remote.received.find((a) => a instanceof Undo) as Undo;
    expect(undo.actorId?.href).toBe(`${LOCAL}/ap/users/stephanhagemann.com`);
    expect(getFollowing(local.db, ALICE.handle)).toBeUndefined();
    expect(timelineEntries(local.db)).toEqual([]);
  });

  it("does not send Undo while another listed handle still follows the same actor", async () => {
    const row = (handle: string) => ({
      handle, network: "fediverse" as const, target_id: `${REMOTE}/users/alice`, inbox_id: `${REMOTE}/users/alice/inbox`,
      follow_id: `${LOCAL}/ap/users/stephanhagemann.com#follows/x`, status: "following" as const, moved_to: null, last_error: null,
      attempts: 0, next_attempt_at: null, updated_at: NOW.toISOString(),
    });
    saveFollowing(local.db, row(ALICE.handle));
    saveFollowing(local.db, row("@alice@alias.example"));
    expect((await run([ALICE])).removed).toBe(1);
    await new Promise((r) => setTimeout(r, 200));
    expect(remote.received.filter((a) => a instanceof Undo)).toEqual([]);
    expect(getFollowing(local.db, ALICE.handle)?.status).toBe("following");
    expect(getFollowing(local.db, "@alice@alias.example")).toBeUndefined();
  });

  it("refuses to unfollow most of the list at once unless allowed", async () => {
    const bob = { handle: "@bob@remote.example", network: "fediverse" as const };
    await run([ALICE, bob]);
    const r = await run([]);
    expect(r).toMatchObject({ refused: true, removed: 0 });
    expect(getFollowing(local.db, ALICE.handle)).toBeDefined();
    local.data.config.allowMassUnfollow = true;
    expect((await run([])).removed).toBe(2);
  });

  it("removes a follow that never resolved without sending anything", async () => {
    saveFollowing(local.db, {
      handle: "@ghost@remote.example", network: "fediverse", target_id: null, inbox_id: null, follow_id: null,
      status: "unresolved", moved_to: null, last_error: "x", attempts: 3, next_attempt_at: null, updated_at: NOW.toISOString(),
    });
    expect((await run([])).removed).toBe(1);
    expect(remote.received).toEqual([]);
  });
});
