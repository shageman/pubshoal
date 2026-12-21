import type {
  Author, BlueskyClient, BlueskyNotification, FeedItem, BlueskyRecord, PostView, RepoRecord, StrongRef,
} from "../../src/bluesky/client.ts";

/** An in-memory PDS + AppView for one account. */
export class FakeBluesky implements BlueskyClient {
  did = "did:plc:me";
  /** "collection/rkey" → record */
  records = new Map<string, { cid: string; value: BlueskyRecord }>();
  blobs: { mimeType: string; size: number }[] = [];
  /** Posts the AppView knows, by at:// URI. */
  remotePosts = new Map<string, PostView>();
  likes = new Map<string, Set<string>>();
  reposts = new Map<string, Set<string>>();
  handles = new Map<string, string>();
  /** Newest first, as the AppView returns them. */
  notifications: BlueskyNotification[] = [];
  /** The home timeline, newest first, as the AppView returns it. */
  timeline: FeedItem[] = [];
  /** Accounts following this one, newest first, as the AppView returns them. */
  followers: Author[] = [];
  failPut = 0;
  failGetPosts = false;
  calls: string[] = [];
  private version = 0;

  async getTimeline(cursor?: string) {
    const start = cursor ? Number(cursor) : 0;
    const next = start + 2 < this.timeline.length ? String(start + 2) : undefined;
    return { feed: this.timeline.slice(start, start + 2), cursor: next };
  }

  uri(collection: string, rkey: string) { return `at://${this.did}/${collection}/${rkey}`; }

  async putRecord(collection: string, rkey: string, record: BlueskyRecord): Promise<StrongRef> {
    this.calls.push(`put ${collection}/${rkey}`);
    if (this.failPut > 0) { this.failPut--; throw new Error("pds down"); }
    const cid = `cid${++this.version}`;
    this.records.set(`${collection}/${rkey}`, { cid, value: record });
    return { uri: this.uri(collection, rkey), cid };
  }

  async deleteRecord(collection: string, rkey: string) {
    this.calls.push(`delete ${collection}/${rkey}`);
    this.records.delete(`${collection}/${rkey}`);
  }

  async listRecords(collection: string): Promise<RepoRecord[]> {
    return [...this.records]
      .filter(([k]) => k.startsWith(`${collection}/`))
      .map(([k, r]) => ({ uri: this.uri(collection, k.slice(collection.length + 1)), cid: r.cid, value: r.value }));
  }

  async uploadBlob(bytes: Uint8Array, mimeType: string) {
    this.blobs.push({ mimeType, size: bytes.length });
    return { $type: "blob", ref: { $link: `blob${this.blobs.length}` }, mimeType, size: bytes.length };
  }

  async getPosts(uris: string[]) {
    if (this.failGetPosts) throw new Error("appview down");
    return uris.flatMap((u) => this.remotePosts.get(u) ?? []);
  }

  async likedBy(uri: string) { return this.likes.get(uri) ?? new Set<string>(); }
  async repostedBy(uri: string) { return this.reposts.get(uri) ?? new Set<string>(); }

  async listNotifications(cursor?: string) {
    const start = cursor ? Number(cursor) : 0;
    const next = start + 2 < this.notifications.length ? String(start + 2) : undefined;
    return { notifications: this.notifications.slice(start, start + 2), cursor: next };
  }

  async resolveHandle(handle: string) { return this.handles.get(handle) ?? null; }

  async getFollowers(cursor?: string) {
    const start = cursor ? Number(cursor) : 0;
    const next = start + 2 < this.followers.length ? String(start + 2) : undefined;
    return { followers: this.followers.slice(start, start + 2), cursor: next };
  }
}
