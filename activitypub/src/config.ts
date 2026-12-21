import { BlockList, isIP } from "node:net";

export interface BlueskyAccount { handle: string; appPassword: string }

/** A path with one `{slug}`, as Fedify's object dispatcher takes it. */
export type PostPath = `/${string}{slug}${string}`;

export interface Config {
  siteUrl: string;
  /** The actor's path segment, `{siteUrl}/ap/users/{actorId}`. Followers follow this URL: never change it. */
  actorId: string;
  /** The handle's local part, `@{username}@{site host}`. */
  username: string;
  /** Identities this account continues (old actors, a DID), shown as aliases. */
  alsoKnownAs: string[];
  /** Where a post's page lives, with `{slug}`; also the post's ActivityPub id. */
  postPath: PostPath;
  /** A directory, or an https base URL, holding the site build's JSON files. */
  siteFiles: string;
  /** Bearer token for `siteFiles` when it is a URL; never log it. */
  siteFilesToken: string | null;
  postsUrl: string;
  profileUrl: string;
  followingPath: string;
  webmentionsInternalUrl: string;
  internalToken: string;
  /** Password for the private app's login (`APP_PASSWORD`, 20+ characters); null turns the app off. */
  appPassword: string | null;
  /** Where the private app is mounted (`APP_MOUNT`): starts with `/`, no trailing `/`. */
  appPath: string;
  /** The app's name, for its title and manifest (`APP_NAME`); required with `APP_PASSWORD`. */
  appName: string | null;
  /** The app's theme color (`APP_THEME_COLOR`): `#rrggbb`. */
  appThemeColor: string;
  /** Origin-style https URL of the webmentions service for push (`PUSH_URL`); null hides the push button. */
  pushUrl: string | null;
  /** Base URL of the webmentions service as the app reaches it (`WEBMENTIONS_PUBLIC_URL`), for the Activity tab; null leaves the tab unconfigured. */
  webmentionsPublicUrl: string | null;
  /** Hosts (or `host/path` profiles) besides the site's own whose people are not counted as others in the Activity tab (`ALSO_MINE`). */
  alsoMine: string[];
  /** IANA time zone (`TIMEZONE`) for every time the app shows and for the stats' day buckets; `UTC` unless set. Required with a stats provider. */
  timeZone: string;
  /** Where the Posts tab's views come from (`STATS_PROVIDER`): nowhere, the contract's `stats.json`, or Umami. */
  statsProvider: "none" | "file" | "umami";
  /** The stats file (`STATS_PATH`) for the `file` provider; defaults to `stats.json` under `siteFiles`. */
  statsPath: string;
  /** Umami's settings, set exactly when `statsProvider` is `umami`; `apiKey` must never be logged or sent anywhere but Umami. */
  umami: { url: string; websiteId: string; apiKey: string } | null;
  /** IPs and CIDRs of reverse proxies whose `X-Forwarded-For` is believed (`TRUSTED_PROXIES`); empty trusts none. */
  trustedProxies: string[];
  blocked: string[];
  syncIntervalSecs: number;
  dbPath: string;
  port: number;
  allowMassDelete: boolean;
  allowMassUnfollow: boolean;
  blueskyPdsUrl: string | null;
  /** The site's Bluesky account, or null to leave Bluesky alone. */
  bluesky: BlueskyAccount | null;
  blueskyReconcileDays: number;
}

/** An IPv4-mapped IPv6 address (`::ffff:1.2.3.4`) as plain IPv4; anything else unchanged. */
export function normalizeIp(ip: string): string {
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  return m ? m[1] : ip;
}

/** Turns IPs and CIDRs into a matcher; throws an error naming TRUSTED_PROXIES on a bad entry. */
export function trustedProxyMatcher(entries: string[]): (ip: string) => boolean {
  const list = new BlockList();
  for (const entry of entries) {
    const [addr, bits, ...rest] = entry.split("/");
    const family = isIP(addr);
    const max = family === 4 ? 32 : 128;
    const prefix = bits === undefined ? null : /^\d{1,3}$/.test(bits) ? Number(bits) : NaN;
    if (!family || rest.length || (prefix !== null && !(prefix >= 0 && prefix <= max))) {
      throw new Error(`TRUSTED_PROXIES has an entry that is not an IP address or CIDR: ${entry}`);
    }
    const type = family === 4 ? "ipv4" : "ipv6";
    const norm = normalizeIp(addr);
    if (prefix === null) list.addAddress(norm, isIP(norm) === 4 ? "ipv4" : "ipv6");
    else list.addSubnet(addr, prefix, type);
  }
  return (ip) => {
    const norm = normalizeIp(ip);
    const family = isIP(norm);
    return family !== 0 && list.check(norm, family === 4 ? "ipv4" : "ipv6");
  };
}

export type SiteFileName = "posts.json" | "profile.json" | "following.json" | "upcoming.json" | "stats.json";

/** Where one of the site's files lives: a path or a URL under `siteFiles`. */
export function siteFile(config: Pick<Config, "siteFiles">, name: SiteFileName): string {
  return `${config.siteFiles}/${name}`;
}

/** `PUSH_URL` as an https origin without a trailing slash, or null when unset; throws naming PUSH_URL. */
function parsePushUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("PUSH_URL must be an https URL"); }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error("PUSH_URL must be an https URL without credentials, query or fragment");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** `WEBMENTIONS_PUBLIC_URL` as an http(s) base URL without a trailing slash, or null when unset; throws naming it. */
function parseWebmentionsPublicUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("WEBMENTIONS_PUBLIC_URL must be an http(s) URL"); }
  if (!/^https?:$/.test(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error("WEBMENTIONS_PUBLIC_URL must be an http(s) URL without credentials, query or fragment");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * `UMAMI_URL` as a base URL without a trailing slash; throws naming it. https, or http to a
 * single-label host (a compose service such as `http://umami:3000`, or localhost), so the API key
 * never crosses a network in the clear.
 */
function parseUmamiUrl(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("UMAMI_URL must be an https URL"); }
  const internal = url.protocol === "http:" && !url.hostname.includes(".");
  if ((url.protocol !== "https:" && !internal) || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error("UMAMI_URL must be an https URL, or http to a single-label host such as a compose service, without credentials, query or fragment");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

const list = (raw: string | undefined) => (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const value = (name: string) => env[name]?.trim() || undefined;
  const missingOf = (names: string[]) => names.filter((name) => !value(name));
  const required = ["INTERNAL_TOKEN", "SITE_URL", "SITE_FILES", "ACTOR_ID", "USERNAME", "POST_PATH"];
  if (value("BLUESKY_APP_PASSWORD")) required.push("BLUESKY_PDS_URL", "BLUESKY_HANDLE");
  const missing = missingOf(required);
  if (missing.length) throw new Error(`missing required settings: ${missing.join(", ")}`);

  const siteUrl = value("SITE_URL")!.replace(/\/+$/, "");
  const actorId = value("ACTOR_ID")!;
  if (actorId.includes("/")) throw new Error("ACTOR_ID must not contain /");
  const postPath = value("POST_PATH")! as PostPath;
  if (!postPath.startsWith("/") || postPath.split("{slug}").length !== 2) {
    throw new Error("POST_PATH must start with / and contain {slug} once");
  }
  const siteFiles = value("SITE_FILES")!.replace(/\/+$/, "");
  const siteFilesToken = value("SITE_FILES_TOKEN") ?? null;
  if (!siteFiles) throw new Error("SITE_FILES must not be the filesystem root");
  if (siteFiles.startsWith("http://")) throw new Error("SITE_FILES must be a path or an https URL");
  if (siteFiles.startsWith("https://") && !siteFilesToken) throw new Error("SITE_FILES_TOKEN is required when SITE_FILES is a URL");
  const alsoKnownAs = list(env.ALSO_KNOWN_AS);
  for (const entry of alsoKnownAs) {
    try { new URL(entry); } catch { throw new Error(`ALSO_KNOWN_AS has an entry that is not a URL or DID: ${entry}`); }
  }
  const appPassword = env.APP_PASSWORD?.trim() || null;
  if (appPassword && appPassword.length < 20) throw new Error("APP_PASSWORD must be at least 20 characters");
  const appPath = env.APP_MOUNT?.trim() || "/app";
  if (!appPath.startsWith("/") || appPath.endsWith("/")) throw new Error("APP_MOUNT must start with / and not end with /");
  if (appPath === "/ap" || appPath.startsWith("/ap/") || appPath === "/.well-known" || appPath.startsWith("/.well-known/")) {
    throw new Error("APP_MOUNT must not be /ap or /.well-known, or inside them: those paths are federation routes");
  }
  const appName = env.APP_NAME?.trim() || null;
  if (appPassword && !appName) throw new Error("APP_NAME is required when APP_PASSWORD is set");
  const appThemeColor = env.APP_THEME_COLOR?.trim() || "#6c5a91";
  if (!/^#[0-9a-fA-F]{6}$/.test(appThemeColor)) throw new Error("APP_THEME_COLOR must be a color like #6c5a91");
  const pushUrl = parsePushUrl(env.PUSH_URL?.trim());
  const webmentionsPublicUrl = parseWebmentionsPublicUrl(env.WEBMENTIONS_PUBLIC_URL?.trim());
  const alsoMine = (env.ALSO_MINE ?? "").split(",").map((x) => x.trim().toLowerCase().replace(/\/+$/, "").replace(/^www\./, "")).filter(Boolean);
  for (const entry of alsoMine) {
    if (!/^[a-z0-9.-]+(\/[^\s?#]*)?$/.test(entry)) throw new Error(`ALSO_MINE has an entry that is not a host or host/path: ${entry}`);
  }
  const trustedProxies = (env.TRUSTED_PROXIES ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  trustedProxyMatcher(trustedProxies);
  const statsProvider = (env.STATS_PROVIDER?.trim() || "none").toLowerCase();
  if (statsProvider !== "none" && statsProvider !== "file" && statsProvider !== "umami") throw new Error("STATS_PROVIDER must be none, file or umami");
  const timeZoneRaw = env.TIMEZONE?.trim() || null;
  if (statsProvider !== "none" && !timeZoneRaw) throw new Error("TIMEZONE is required when STATS_PROVIDER is set");
  const timeZone = timeZoneRaw ?? "UTC";
  try { new Intl.DateTimeFormat("en-US", { timeZone }); } catch { throw new Error(`TIMEZONE must be an IANA time zone name like America/Denver: ${timeZone}`); }
  const umamiMissing = statsProvider === "umami" ? missingOf(["UMAMI_URL", "UMAMI_WEBSITE_ID", "UMAMI_API_KEY"]) : [];
  if (umamiMissing.length) throw new Error(`missing required settings: ${umamiMissing.join(", ")}`);
  const umami = statsProvider === "umami"
    ? { url: parseUmamiUrl(value("UMAMI_URL")!), websiteId: value("UMAMI_WEBSITE_ID")!, apiKey: value("UMAMI_API_KEY")! }
    : null;
  return {
    siteUrl,
    actorId,
    username: value("USERNAME")!,
    alsoKnownAs,
    postPath,
    siteFiles,
    siteFilesToken,
    postsUrl: siteFile({ siteFiles }, "posts.json"),
    profileUrl: siteFile({ siteFiles }, "profile.json"),
    followingPath: siteFile({ siteFiles }, "following.json"),
    webmentionsInternalUrl: env.WEBMENTIONS_INTERNAL_URL ?? "http://webmentions:8081",
    internalToken: value("INTERNAL_TOKEN")!,
    appPassword,
    appPath,
    appName,
    appThemeColor,
    pushUrl,
    webmentionsPublicUrl,
    alsoMine,
    timeZone,
    statsProvider,
    statsPath: env.STATS_PATH?.trim() || siteFile({ siteFiles }, "stats.json"),
    umami,
    trustedProxies,
    blocked: list(env.BLOCKED),
    syncIntervalSecs: Math.max(1, Number(env.SYNC_INTERVAL_SECS ?? 900) || 1),
    dbPath: env.DB_PATH ?? "/data/activitypub.db",
    port: Number(env.PORT ?? 8090),
    allowMassDelete: env.ALLOW_MASS_DELETE === "1",
    allowMassUnfollow: env.ALLOW_MASS_UNFOLLOW === "1",
    blueskyPdsUrl: value("BLUESKY_PDS_URL")?.replace(/\/+$/, "") ?? null,
    bluesky: value("BLUESKY_APP_PASSWORD")
      ? { handle: value("BLUESKY_HANDLE")!, appPassword: env.BLUESKY_APP_PASSWORD! }
      : null,
    blueskyReconcileDays: Math.max(1, Number(env.BLUESKY_RECONCILE_DAYS ?? 30) || 30),
  };
}
