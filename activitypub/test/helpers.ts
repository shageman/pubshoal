import { createFederation, generateCryptoKeyPair, MemoryKvStore, type Federation } from "@fedify/fedify";
import { Activity, Endpoints, Image, Note, Person, PUBLIC_COLLECTION } from "@fedify/vocab";
import { Temporal } from "temporal-polyfill";
import { loadConfig, type Config } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { buildFederation, type AppData, type BuildOptions } from "../src/federation.ts";
import type { Interaction, WebmentionsSink } from "../src/handover.ts";
import type { SitePost } from "../src/site.ts";

export const LOCAL = "https://stephanhagemann.com";
export const REMOTE = "https://remote.example";

/** The settings every test config starts from: this site's identity, and a token. */
export const TEST_ENV = {
  INTERNAL_TOKEN: "t",
  SITE_URL: LOCAL,
  ACTOR_ID: "stephanhagemann.com",
  USERNAME: "stephan",
  POST_PATH: "/posts/{slug}",
  ALSO_KNOWN_AS: "https://web.brid.gy/stephanhagemann.com,did:plc:6xkonga6gapmfxcvrkctashf",
  SITE_FILES: "/srv/sites/stephanhagemann.com/current/federation",
};

/**
 * A second, real Fedify instance playing https://remote.example with users alice and bob.
 * With `authorizedFetch`, it only serves its actors to signed requests, like mastodon.social.
 */
export async function buildRemote(opts: { authorizedFetch?: boolean } = {}) {
  const received: Activity[] = [];
  const keys = new Map<string, CryptoKeyPair[]>();
  const remote = createFederation<void>({ kv: new MemoryKvStore(), origin: REMOTE, allowPrivateAddress: true });
  const actors = remote
    .setActorDispatcher("/users/{identifier}", async (ctx, identifier) => {
      const k = await ctx.getActorKeyPairs(identifier);
      return new Person({
        id: ctx.getActorUri(identifier),
        preferredUsername: identifier,
        name: `${identifier[0].toUpperCase()}${identifier.slice(1)} Remote`,
        url: new URL(`${REMOTE}/@${identifier}`),
        icon: new Image({ url: new URL(`${REMOTE}/${identifier}.png`), mediaType: "image/png" }),
        inbox: ctx.getInboxUri(identifier),
        endpoints: new Endpoints({ sharedInbox: ctx.getInboxUri() }),
        publicKey: k[0].cryptographicKey,
        assertionMethods: k.map((x) => x.multikey),
      });
    })
    .setKeyPairsDispatcher(async (_ctx, identifier) => {
      if (!keys.has(identifier)) {
        keys.set(identifier, [await generateCryptoKeyPair("RSASSA-PKCS1-v1_5"), await generateCryptoKeyPair("Ed25519")]);
      }
      return keys.get(identifier)!;
    });
  if (opts.authorizedFetch) actors.authorize(async (ctx) => (await ctx.getSignedKey()) != null);
  // Notes whose id starts with "quote-" quote the local post /posts/a.
  const notes = remote.setObjectDispatcher(Note, "/notes/{id}", (ctx, { id }) =>
    new Note({
      id: ctx.getObjectUri(Note, { id }),
      attribution: ctx.getActorUri("alice"),
      content: `<p>remote note ${id}</p>`,
      published: Temporal.Instant.from("2026-01-01T00:00:00Z"),
      to: PUBLIC_COLLECTION,
      quote: id.startsWith("quote-") ? new URL(`${LOCAL}/posts/a`) : null,
    }));
  if (opts.authorizedFetch) notes.authorize(async (ctx) => (await ctx.getSignedKey()) != null);
  remote.setInboxListeners("/users/{identifier}/inbox", "/inbox").on(Activity, (_ctx, activity) => {
    received.push(activity);
  });
  const ctx = remote.createContext(new URL(REMOTE), undefined);
  return { remote, received, ctx };
}

/** Route all fetch() calls to in-process federations by host; anything else fails the test. */
export function installFetchRouter(routes: Record<string, (req: Request) => Promise<Response>>) {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const route = routes[new URL(req.url).host];
    if (!route) throw new Error(`unexpected network access: ${req.url}`);
    return route(req);
  }) as typeof fetch;
  return { restore: () => { globalThis.fetch = original; } };
}

export class FakeSink implements WebmentionsSink {
  puts: { key: string; interaction: Interaction }[] = [];
  deletes: string[] = [];
  failures = 0;
  async put(key: string, interaction: Interaction) {
    if (this.failures > 0) { this.failures--; throw new Error("webmentions unavailable"); }
    this.puts.push({ key, interaction });
  }
  async delete(key: string) { this.deletes.push(key); }
}

export function makeLocal(opts: { config?: Partial<Config>; build?: Partial<BuildOptions> } = {}) {
  const db = openDb(":memory:");
  const config = { ...loadConfig(TEST_ENV), ...opts.config };
  const sink = new FakeSink();
  const data: AppData = { db, config, webmentions: sink };
  const federation: Federation<AppData> = buildFederation({
    kv: new MemoryKvStore(), origin: LOCAL, postPath: config.postPath, allowPrivateAddress: true, ...opts.build,
  });
  return { db, config, data, sink, federation };
}

/** Wire fetch() so local and remote talk to each other in-process. */
export function connect(local: ReturnType<typeof makeLocal>, remote: Awaited<ReturnType<typeof buildRemote>>) {
  return installFetchRouter({
    "stephanhagemann.com": (req) => local.federation.fetch(req, { contextData: local.data }),
    "remote.example": (req) => remote.remote.fetch(req, { contextData: undefined }),
  });
}

export function sitePost(overrides: Partial<SitePost> = {}): SitePost {
  const slug = overrides.slug ?? "2026-10-01-10-00-00-hello";
  return {
    slug,
    url: `${LOCAL}/posts/${slug}`,
    type: "post",
    title: null,
    summary: "Hello there",
    html: "<p>Hello there</p>",
    images: [],
    tags: [],
    published: "2026-10-01T10:00:00Z",
    in_reply_to: null,
    ...overrides,
  };
}

export async function until(pred: () => boolean, ms = 10000) {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 25));
  }
}
