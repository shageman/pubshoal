import type { BlueskyAccount } from "../config.ts";
import type { AppData } from "../federation.ts";
import { collectBlueskyTimeline, reconcileBluesky } from "../following/bluesky.ts";
import { syncBlueskyFollowers } from "../following/followers.ts";
import { parseFollowing } from "../following/list.ts";
import { parsePosts, parseProfile } from "../site.ts";
import type { BlueskyClient } from "./client.ts";
import type { ImageLoader } from "./media.ts";
import { pollNotifications } from "./notifications.ts";
import { publishAccount } from "./publish.ts";
import { reconcileIfDue } from "./reconcile.ts";

export interface BlueskyDeps {
  login: (service: string, handle: string, password: string) => Promise<BlueskyClient>;
  loadImage: ImageLoader;
  fetchJson: (url: string) => Promise<unknown | null>;
  now: () => Date;
}

/** One Bluesky cycle for the site's account: publish, poll notifications, reconcile when due, following. */
export class BlueskySync {
  private client: BlueskyClient | null = null;

  constructor(private readonly data: AppData, private readonly deps: BlueskyDeps) {}

  /** The cycle's report, or the error's message; null when no account is configured. */
  async runOnce(): Promise<unknown> {
    const account = this.data.config.bluesky;
    if (!account) return null;
    try {
      return await this.run(account);
    } catch (error) {
      this.client = null; // log in again next cycle
      console.error("bluesky: cycle failed:", error);
      return error instanceof Error ? error.message : String(error);
    }
  }

  private async run(acct: BlueskyAccount) {
    const { db, config, webmentions } = this.data;
    // loadConfig requires BLUESKY_PDS_URL whenever a Bluesky account is configured.
    this.client ??= await this.deps.login(config.blueskyPdsUrl!, acct.handle, acct.appPassword);
    const client = this.client;
    const posts = parsePosts(await this.deps.fetchJson(config.postsUrl));
    const profile = parseProfile(await this.deps.fetchJson(config.profileUrl));
    const publish = await publishAccount({
      db, client, posts, profile, allowMassDelete: config.allowMassDelete, loadImage: this.deps.loadImage,
    });
    const notifications = await pollNotifications({
      db, client, sink: webmentions, siteUrl: config.siteUrl, postPath: config.postPath, blocked: config.blocked, now: this.deps.now,
    });
    const reconcile = await reconcileIfDue({
      db, client, sink: webmentions, days: config.blueskyReconcileDays, now: this.deps.now(),
    });
    let following: unknown = null;
    let timeline: unknown = null;
    let followers: unknown = null;
    let followingError: string | null = null;
    // Following is extra: when it fails, keep the results above and the session.
    try {
      const list = parseFollowing(await this.deps.fetchJson(config.followingPath));
      following = list
        ? await reconcileBluesky(db, client, list.filter((e) => e.network === "bluesky"), this.deps.now(), config.allowMassUnfollow)
        : "unreadable";
      timeline = await collectBlueskyTimeline(db, client, this.deps.now(), config.blocked);
      followers = await syncBlueskyFollowers(db, client, this.deps.now());
    } catch (error) {
      console.error("bluesky: following failed:", error);
      followingError = error instanceof Error ? error.message : String(error);
    }
    return { publish, notifications, reconcile, following, timeline, followers, followingError };
  }
}
