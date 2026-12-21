import { describe, expect, it } from "vitest";
import { parseBlueskyPostUrl, resolveReplyRef } from "../../src/bluesky/replies.ts";
import { FakeBluesky } from "./fake.ts";

describe("parseBlueskyPostUrl", () => {
  it("accepts bsky.app post URLs and at:// post URIs only", () => {
    expect(parseBlueskyPostUrl("https://bsky.app/profile/alice.test/post/3abc")).toEqual({ actor: "alice.test", rkey: "3abc" });
    expect(parseBlueskyPostUrl("https://bsky.app/profile/did:plc:a/post/3abc/")).toEqual({ actor: "did:plc:a", rkey: "3abc" });
    expect(parseBlueskyPostUrl("at://did:plc:a/app.bsky.feed.post/3abc")).toEqual({ actor: "did:plc:a", rkey: "3abc" });
    expect(parseBlueskyPostUrl("https://ruby.example/@rosa/115100000000000001")).toBeNull();
    expect(parseBlueskyPostUrl("at://did:plc:a/app.bsky.feed.like/3abc")).toBeNull();
    expect(parseBlueskyPostUrl("not a url")).toBeNull();
    expect(parseBlueskyPostUrl("https://bsky.app/profile/%E0%A4%A/post/3a")).toBeNull();
  });
});

describe("resolveReplyRef", () => {
  const parentUri = "at://did:plc:alice/app.bsky.feed.post/3p";
  const rootRef = { uri: "at://did:plc:carol/app.bsky.feed.post/3r", cid: "croot" };

  it("threads under the parent and its root", async () => {
    const bsky = new FakeBluesky();
    bsky.handles.set("alice.test", "did:plc:alice");
    bsky.remotePosts.set(parentUri, { uri: parentUri, cid: "cp", record: { reply: { root: rootRef, parent: rootRef } } });
    expect(await resolveReplyRef(bsky, "https://bsky.app/profile/alice.test/post/3p"))
      .toEqual({ ref: { root: rootRef, parent: { uri: parentUri, cid: "cp" } } });
  });

  it("uses the parent as root when the parent is not itself a reply", async () => {
    const bsky = new FakeBluesky();
    bsky.remotePosts.set(parentUri, { uri: parentUri, cid: "cp", record: {} });
    const parent = { uri: parentUri, cid: "cp" };
    expect(await resolveReplyRef(bsky, parentUri)).toEqual({ ref: { root: parent, parent } });
  });

  it("skips non-Bluesky targets, unknown handles and deleted parents", async () => {
    const bsky = new FakeBluesky();
    expect(await resolveReplyRef(bsky, "https://mastodon.social/@x/1")).toEqual({ skip: "not-bluesky" });
    expect(await resolveReplyRef(bsky, "https://bsky.app/profile/gone.test/post/3p")).toEqual({ skip: "missing" });
    expect(await resolveReplyRef(bsky, parentUri)).toEqual({ skip: "missing" });
  });

  it("lets lookup errors through so the post is retried", async () => {
    const bsky = new FakeBluesky();
    bsky.failGetPosts = true;
    await expect(resolveReplyRef(bsky, parentUri)).rejects.toThrow("appview down");
  });
});
