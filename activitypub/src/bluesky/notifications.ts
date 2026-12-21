import type { DatabaseSync } from "node:sqlite";
import { AtUri } from "@atproto/api";
import { blueskyPostByUri, getState, recordInteraction, setState } from "../db.ts";
import type { Interaction, InteractionType, WebmentionsSink } from "../handover.ts";
import { postUrl } from "../objects.ts";
import type { Config } from "../config.ts";
import type { Author, BlueskyClient, BlueskyNotification } from "./client.ts";
import { richTextToHtml } from "./text.ts";

export interface NotificationContext {
  siteUrl: string;
  blocked: string[];
  /** The page URL of our live post with this at:// URI, or null. */
  postUrlFor: (uri: string) => string | null;
}

export interface Mapped { key: string; type: InteractionType; subjectUri: string; interaction: Interaction }

/** BLOCKED entries match a DID, a handle, or a domain and its subdomains. */
export const isBlockedAuthor = (author: Author, blocked: string[]): boolean =>
  blocked.some((b) => b === author.did || author.handle === b || author.handle.endsWith(`.${b}`));

/** The `uri` at the end of a path into a record, if every step is an object. */
function uriAt(value: unknown, ...path: string[]): string | null {
  for (const key of [...path, "uri"]) {
    if (!value || typeof value !== "object") return null;
    value = (value as Record<string, unknown>)[key];
  }
  return typeof value === "string" ? value : null;
}

function quotedUri(record: Record<string, unknown>): string | null {
  const embed = record.embed as { $type?: unknown } | null | undefined;
  if (!embed || typeof embed !== "object") return null;
  if (embed.$type === "app.bsky.embed.record") return uriAt(embed, "record");
  if (embed.$type === "app.bsky.embed.recordWithMedia") return uriAt(embed, "record", "record");
  return null;
}

const httpUrl = (raw: string | undefined): string | null => (raw && /^https?:\/\//i.test(raw) ? raw : null);
const profileName = (a: Author) => (a.handle === "handle.invalid" ? a.did : a.handle);

export function mapNotification(n: BlueskyNotification, ctx: NotificationContext): Mapped | null {
  if (isBlockedAuthor(n.author, ctx.blocked)) return null;
  const record = n.record ?? {};
  const profileUrl = `https://bsky.app/profile/${profileName(n.author)}`;
  const author = { name: n.author.displayName?.trim() || n.author.handle, url: profileUrl, photo: httpUrl(n.author.avatar) };
  const published = typeof record.createdAt === "string" ? record.createdAt : null;
  const asPost = (type: "reply" | "mention", target: string): Mapped => {
    const text = typeof record.text === "string" ? record.text : "";
    return {
      key: n.uri, type, subjectUri: n.uri,
      interaction: {
        type, target, url: `${profileUrl}/post/${new AtUri(n.uri).rkey}`, author,
        content: { html: richTextToHtml(text, record.facets), text }, published,
      },
    };
  };

  switch (n.reason) {
    case "reply": {
      const parent = uriAt(record, "reply", "parent");
      const target = parent ? ctx.postUrlFor(parent) : null;
      return target ? asPost("reply", target) : null;
    }
    case "quote": {
      const quoted = quotedUri(record);
      const target = quoted ? ctx.postUrlFor(quoted) : null;
      return target ? asPost("mention", target) : null;
    }
    case "mention": {
      // The AppView sends one notification per post, preferring mention over reply and quote.
      const parent = uriAt(record, "reply", "parent");
      const parentUrl = parent ? ctx.postUrlFor(parent) : null;
      if (parentUrl) return asPost("reply", parentUrl);
      const quoted = quotedUri(record);
      const quotedUrl = quoted ? ctx.postUrlFor(quoted) : null;
      if (quotedUrl) return asPost("mention", quotedUrl);
      return asPost("mention", `${ctx.siteUrl}/`);
    }
    case "like":
    case "repost": {
      const subject = uriAt(record, "subject");
      const target = subject ? ctx.postUrlFor(subject) : null;
      if (!subject || !target) return null;
      return {
        key: n.uri, type: n.reason, subjectUri: subject,
        interaction: { type: n.reason, target, url: profileUrl, author, content: null, published },
      };
    }
    default:
      return null;
  }
}

export interface PollInput {
  db: DatabaseSync;
  client: BlueskyClient;
  sink: WebmentionsSink;
  siteUrl: string;
  postPath: Config["postPath"];
  blocked: string[];
  now: () => Date;
}

interface Mark { indexedAt: string; uri: string }
const MAX_PAGES = 20;

export async function pollNotifications(input: PollInput): Promise<{ handed: number; ignored: number; stopped: boolean }> {
  const { db, client, sink } = input;
  const key = "bluesky_mark:main";
  const saved = getState(db, key);
  const result = { handed: 0, ignored: 0, stopped: false };

  if (saved === null) {
    // First run: what is already there arrived through Bridgy Fed.
    const { notifications } = await client.listNotifications();
    const newest = notifications[0];
    // With none yet, an empty mark: everything that arrives later is new.
    const mark: Mark = newest ? { indexedAt: newest.indexedAt, uri: newest.uri } : { indexedAt: "", uri: "" };
    setState(db, key, JSON.stringify(mark));
    return result;
  }

  const mark = JSON.parse(saved) as Mark;
  const fresh: BlueskyNotification[] = [];
  let cursor: string | undefined;
  let pages = 0;
  let reachedMark = false;
  do {
    const page = await client.listNotifications(cursor);
    for (const n of page.notifications) {
      if (n.uri === mark.uri || n.indexedAt < mark.indexedAt) { reachedMark = true; break; }
      fresh.push(n);
    }
    cursor = page.notifications.length ? page.cursor : undefined;
  } while (!reachedMark && cursor && ++pages < MAX_PAGES);
  if (!reachedMark && cursor) console.error(`bluesky: more than ${MAX_PAGES} pages of notifications; older ones are skipped`);

  const ctx: NotificationContext = {
    siteUrl: input.siteUrl, blocked: input.blocked,
    postUrlFor: (uri) => {
      const row = blueskyPostByUri(db, uri);
      return row ? postUrl(input, row.slug) : null;
    },
  };
  for (const n of fresh.reverse()) {
    let mapped: Mapped | null = null;
    try {
      mapped = mapNotification(n, ctx);
    } catch (error) {
      console.error(`bluesky: ignoring unmappable notification ${n.uri}:`, error);
    }
    if (mapped) {
      try {
        await sink.put(mapped.key, mapped.interaction);
      } catch (error) {
        console.error(`bluesky: handover of ${n.uri} failed; retrying next cycle:`, error);
        result.stopped = true;
        break;
      }
      recordInteraction(db, mapped.key, mapped.type, mapped.subjectUri, input.now().toISOString());
      result.handed++;
    } else {
      result.ignored++;
    }
    setState(db, key, JSON.stringify({ indexedAt: n.indexedAt, uri: n.uri } satisfies Mark));
  }
  return result;
}
