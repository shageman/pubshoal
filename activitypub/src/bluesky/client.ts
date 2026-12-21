import { AppBskyFeedDefs, AtpAgent, XRPCError } from "@atproto/api";

export interface StrongRef { uri: string; cid: string }
export interface ReplyRef { root: StrongRef; parent: StrongRef }
export type BlueskyRecord = Record<string, unknown>;
export interface RepoRecord { uri: string; cid: string; value: BlueskyRecord }
export interface PostView { uri: string; cid: string; record: BlueskyRecord }
export interface Author { did: string; handle: string; displayName?: string; avatar?: string; labels?: string[] }
export interface BlueskyNotification { uri: string; cid: string; author: Author; reason: string; record: BlueskyRecord; indexedAt: string }

/** What the adapter needs from its PDS (and the AppView behind it). Faked in tests. */
/** One entry of the account's home timeline. */
export interface FeedItem {
  /** `labels` are the label values on the post (moderation labels and the author's self-labels). */
  post: { uri: string; author: Author; record: BlueskyRecord; embed: unknown; indexedAt: string; labels: string[] };
  replyTo: { uri: string; author: Author } | null;
  repost: { by: Author; uri: string | null; indexedAt: string } | null;
}

export interface BlueskyClient {
  readonly did: string;
  putRecord(collection: string, rkey: string, record: BlueskyRecord): Promise<StrongRef>;
  deleteRecord(collection: string, rkey: string): Promise<void>;
  listRecords(collection: string): Promise<RepoRecord[]>;
  uploadBlob(bytes: Uint8Array, mimeType: string): Promise<unknown>;
  getPosts(uris: string[]): Promise<PostView[]>;
  likedBy(uri: string): Promise<Set<string>>;
  repostedBy(uri: string): Promise<Set<string>>;
  listNotifications(cursor?: string): Promise<{ notifications: BlueskyNotification[]; cursor?: string }>;
  getTimeline(cursor?: string): Promise<{ feed: FeedItem[]; cursor?: string }>;
  resolveHandle(handle: string): Promise<string | null>;
  /** One page of the accounts following this one, newest first. */
  getFollowers(cursor?: string): Promise<{ followers: Author[]; cursor?: string }>;
}

/** Logs in with an app password; the agent refreshes its session by itself. */
export async function loginBluesky(service: string, identifier: string, password: string): Promise<BlueskyClient> {
  const agent = new AtpAgent({ service });
  await agent.login({ identifier, password });
  return new AtpClient(agent);
}

class AtpClient implements BlueskyClient {
  constructor(private readonly agent: AtpAgent) {}

  get did(): string { return this.agent.session!.did; }

  async putRecord(collection: string, rkey: string, record: BlueskyRecord): Promise<StrongRef> {
    const { data } = await this.agent.com.atproto.repo.putRecord({ repo: this.did, collection, rkey, record });
    return { uri: data.uri, cid: data.cid };
  }

  async deleteRecord(collection: string, rkey: string): Promise<void> {
    await this.agent.com.atproto.repo.deleteRecord({ repo: this.did, collection, rkey });
  }

  async listRecords(collection: string): Promise<RepoRecord[]> {
    const out: RepoRecord[] = [];
    let cursor: string | undefined;
    do {
      const { data } = await this.agent.com.atproto.repo.listRecords({ repo: this.did, collection, limit: 100, cursor });
      out.push(...data.records.map((r) => ({ uri: r.uri, cid: r.cid, value: r.value as BlueskyRecord })));
      cursor = data.records.length ? data.cursor : undefined;
    } while (cursor);
    return out;
  }

  async uploadBlob(bytes: Uint8Array, mimeType: string): Promise<unknown> {
    const { data } = await this.agent.uploadBlob(bytes, { encoding: mimeType });
    return data.blob;
  }

  async getPosts(uris: string[]): Promise<PostView[]> {
    if (!uris.length) return [];
    const { data } = await this.agent.app.bsky.feed.getPosts({ uris });
    return data.posts.map((p) => ({ uri: p.uri, cid: p.cid, record: p.record as BlueskyRecord }));
  }

  async likedBy(uri: string): Promise<Set<string>> {
    const dids = new Set<string>();
    let cursor: string | undefined;
    do {
      const { data } = await this.agent.app.bsky.feed.getLikes({ uri, limit: 100, cursor });
      for (const like of data.likes) dids.add(like.actor.did);
      cursor = data.likes.length ? data.cursor : undefined;
    } while (cursor);
    return dids;
  }

  async repostedBy(uri: string): Promise<Set<string>> {
    const dids = new Set<string>();
    let cursor: string | undefined;
    do {
      const { data } = await this.agent.app.bsky.feed.getRepostedBy({ uri, limit: 100, cursor });
      for (const actor of data.repostedBy) dids.add(actor.did);
      cursor = data.repostedBy.length ? data.cursor : undefined;
    } while (cursor);
    return dids;
  }

  async listNotifications(cursor?: string) {
    const { data } = await this.agent.app.bsky.notification.listNotifications({ limit: 50, cursor });
    return {
      cursor: data.cursor,
      notifications: data.notifications.map((n) => ({
        uri: n.uri, cid: n.cid, reason: n.reason, record: n.record as BlueskyRecord, indexedAt: n.indexedAt,
        author: { did: n.author.did, handle: n.author.handle, displayName: n.author.displayName, avatar: n.author.avatar },
      })),
    };
  }

  async getTimeline(cursor?: string) {
    const { data } = await this.agent.app.bsky.feed.getTimeline({ limit: 100, cursor });
    const author = (a: { did: string; handle: string; displayName?: string; avatar?: string; labels?: { val: string }[] }): Author =>
      ({ did: a.did, handle: a.handle, displayName: a.displayName, avatar: a.avatar, labels: a.labels?.map((l) => l.val) ?? [] });
    return {
      cursor: data.cursor,
      feed: data.feed.map((item) => {
        const parent = item.reply?.parent;
        const reason = item.reason;
        return {
          post: { uri: item.post.uri, author: author(item.post.author), record: item.post.record as BlueskyRecord,
            embed: item.post.embed ?? null, indexedAt: item.post.indexedAt, labels: item.post.labels?.map((l) => l.val) ?? [] },
          replyTo: parent && AppBskyFeedDefs.isPostView(parent) ? { uri: parent.uri, author: author(parent.author) } : null,
          repost: reason && AppBskyFeedDefs.isReasonRepost(reason)
            ? { by: author(reason.by), uri: reason.uri ?? null, indexedAt: reason.indexedAt } : null,
        };
      }),
    };
  }

  async getFollowers(cursor?: string) {
    const { data } = await this.agent.app.bsky.graph.getFollowers({ actor: this.did, limit: 100, cursor });
    return {
      cursor: data.cursor,
      followers: data.followers.map((f) => ({ did: f.did, handle: f.handle, displayName: f.displayName, avatar: f.avatar })),
    };
  }

  async resolveHandle(handle: string): Promise<string | null> {
    try {
      const { data } = await this.agent.com.atproto.identity.resolveHandle({ handle });
      return data.did;
    } catch (error) {
      if (error instanceof XRPCError && error.status === 400) return null;
      throw error;
    }
  }
}
