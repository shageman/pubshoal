import { describe, expect, it } from "vitest";
import { loadConfig, siteFile } from "../src/config.ts";
import { TEST_ENV } from "./helpers.ts";

const ENV = TEST_ENV;

describe("loadConfig", () => {
  it("has defaults for everything but the identity", () => {
    const c = loadConfig(ENV);
    expect(c).toEqual({
      siteUrl: "https://stephanhagemann.com",
      actorId: "stephanhagemann.com",
      username: "stephan",
      alsoKnownAs: ["https://web.brid.gy/stephanhagemann.com", "did:plc:6xkonga6gapmfxcvrkctashf"],
      postPath: "/posts/{slug}",
      siteFiles: "/srv/sites/stephanhagemann.com/current/federation",
      siteFilesToken: null,
      postsUrl: "/srv/sites/stephanhagemann.com/current/federation/posts.json",
      profileUrl: "/srv/sites/stephanhagemann.com/current/federation/profile.json",
      followingPath: "/srv/sites/stephanhagemann.com/current/federation/following.json",
      webmentionsInternalUrl: "http://webmentions:8081",
      internalToken: "t",
      appPassword: null,
      appPath: "/app",
      appName: null,
      appThemeColor: "#6c5a91",
      pushUrl: null,
      webmentionsPublicUrl: null,
      alsoMine: [],
      timeZone: "UTC",
      statsProvider: "none",
      statsPath: "/srv/sites/stephanhagemann.com/current/federation/stats.json",
      umami: null,
      trustedProxies: [],
      blocked: [],
      syncIntervalSecs: 900,
      dbPath: "/data/activitypub.db",
      port: 8090,
      allowMassDelete: false,
      allowMassUnfollow: false,
      blueskyPdsUrl: null,
      bluesky: null,
      blueskyReconcileDays: 30,
    });
  });

  it("requires the token and reads the rest", () => {
    expect(() => loadConfig({})).toThrow(/INTERNAL_TOKEN/);
    const c = loadConfig({
      ...ENV, SITE_URL: "https://example.com/", BLOCKED: " spam.example , https://x.example/u/1 ,",
      SYNC_INTERVAL_SECS: "0", PORT: "9000",
    });
    expect(c.siteUrl).toBe("https://example.com");
    expect(c.postsUrl).toBe("/srv/sites/stephanhagemann.com/current/federation/posts.json");
    expect(c.blocked).toEqual(["spam.example", "https://x.example/u/1"]);
    expect(c.syncIntervalSecs).toBe(1);
    expect(c.port).toBe(9000);
    expect(loadConfig({ ...ENV, ALLOW_MASS_DELETE: "1" }).allowMassDelete).toBe(true);
    const files = loadConfig({ ...ENV, SITE_FILES: "/tmp/site/", ALLOW_MASS_UNFOLLOW: "1" });
    expect([files.postsUrl, files.profileUrl, files.followingPath]).toEqual([
      "/tmp/site/posts.json", "/tmp/site/profile.json", "/tmp/site/following.json",
    ]);
    expect(files.allowMassUnfollow).toBe(true);
  });

  it("enables a Bluesky account only when its app password is set", () => {
    const off = loadConfig(ENV);
    expect(off.bluesky).toBeNull();
    expect(off.blueskyPdsUrl).toBeNull();
    expect(off.blueskyReconcileDays).toBe(30);
    const on = loadConfig({
      ...ENV, BLUESKY_APP_PASSWORD: "a",
      BLUESKY_PDS_URL: "http://pds:3000/", BLUESKY_HANDLE: "stephanhagemann.com", BLUESKY_RECONCILE_DAYS: "7",
    });
    expect(on.bluesky).toEqual({ handle: "stephanhagemann.com", appPassword: "a" });
    expect(on.blueskyPdsUrl).toBe("http://pds:3000");
    expect(on.blueskyReconcileDays).toBe(7);
  });

  it("requires every identity setting, naming the one that is missing", () => {
    expect(() => loadConfig({ INTERNAL_TOKEN: "t" })).toThrow(/SITE_URL/);
    let env: Record<string, string> = { INTERNAL_TOKEN: "t", SITE_URL: "https://example.org" };
    expect(() => loadConfig(env)).toThrow(/ACTOR_ID/);
    env = { ...env, ACTOR_ID: "example.org" };
    expect(() => loadConfig(env)).toThrow(/USERNAME/);
    env = { ...env, USERNAME: "alice" };
    expect(() => loadConfig(env)).toThrow(/POST_PATH/);
    env = { ...env, POST_PATH: "/notes/{slug}" };
    expect(() => loadConfig(env)).toThrow(/SITE_FILES/);
    env = { ...env, SITE_FILES: "/f" };
    expect(loadConfig(env).alsoKnownAs).toEqual([]);
    expect(loadConfig({ ...env, ALSO_KNOWN_AS: "https://a.example, did:plc:b," }).alsoKnownAs).toEqual(["https://a.example", "did:plc:b"]);
    expect(loadConfig({ ...ENV, ALSO_KNOWN_AS: "" }).alsoKnownAs).toEqual([]);
    for (const name of Object.keys(ENV).filter((n) => n !== "ALSO_KNOWN_AS")) {
      const { [name]: _gone, ...rest } = ENV as Record<string, string>;
      expect(() => loadConfig(rest)).toThrow(new RegExp(name));
    }
  });

  it("takes the site files from a path or an https URL with a token", () => {
    expect(() => loadConfig({ ...ENV, SITE_FILES: "https://example.org/federation" })).toThrow(/SITE_FILES_TOKEN/);
    expect(() => loadConfig({ ...ENV, SITE_FILES: "http://example.org/federation", SITE_FILES_TOKEN: "t" }))
      .toThrow("SITE_FILES must be a path or an https URL");
    expect(() => loadConfig({ ...ENV, SITE_FILES: "/" })).toThrow(/SITE_FILES/);
    expect(() => loadConfig({ ...ENV, SITE_FILES: "  " })).toThrow("missing required settings: SITE_FILES");
    expect(() => loadConfig({ ...ENV, SITE_FILES: "" })).toThrow("missing required settings: SITE_FILES");
    const c = loadConfig({ ...ENV, SITE_FILES: "https://example.org/federation/", SITE_FILES_TOKEN: " tok " });
    expect(c).toMatchObject({ siteFiles: "https://example.org/federation", siteFilesToken: "tok" });
    expect([c.postsUrl, c.profileUrl, c.followingPath]).toEqual([
      "https://example.org/federation/posts.json", "https://example.org/federation/profile.json",
      "https://example.org/federation/following.json",
    ]);
    expect(siteFile(c, "upcoming.json")).toBe("https://example.org/federation/upcoming.json");
    expect(siteFile(loadConfig(ENV), "stats.json")).toBe("/srv/sites/stephanhagemann.com/current/federation/stats.json");
  });

  it("validates ALSO_KNOWN_AS entries when loading", () => {
    expect(() => loadConfig({ ...ENV, ALSO_KNOWN_AS: "https://ok.example, not a url" })).toThrow(/ALSO_KNOWN_AS.*not a url/);
    expect(loadConfig({ ...ENV, ALSO_KNOWN_AS: "did:plc:abc" }).alsoKnownAs).toEqual(["did:plc:abc"]);
  });

  it("names every missing setting at once", () => {
    expect(() => loadConfig({})).toThrow("missing required settings: INTERNAL_TOKEN, SITE_URL, SITE_FILES, ACTOR_ID, USERNAME, POST_PATH");
    expect(() => loadConfig({ ...ENV, BLUESKY_APP_PASSWORD: "a" })).toThrow("missing required settings: BLUESKY_PDS_URL, BLUESKY_HANDLE");
  });

  it("refuses an actor id with a slash", () => {
    expect(() => loadConfig({ ...ENV, ACTOR_ID: "a/b" })).toThrow("ACTOR_ID must not contain /");
  });

  it("requires a post path with the slug in it", () => {
    expect(() => loadConfig({ ...ENV, POST_PATH: "/posts/" })).toThrow("POST_PATH must start with / and contain {slug}");
    expect(() => loadConfig({ ...ENV, POST_PATH: "posts/{slug}" })).toThrow(/POST_PATH/);
    expect(() => loadConfig({ ...ENV, POST_PATH: "/{slug}/{slug}" })).toThrow("POST_PATH must start with / and contain {slug} once");
  });

  it("requires the Bluesky server and handle once the main account is enabled", () => {
    expect(() => loadConfig({ ...ENV, BLUESKY_APP_PASSWORD: "a" })).toThrow(/BLUESKY_PDS_URL/);
    expect(() => loadConfig({ ...ENV, BLUESKY_APP_PASSWORD: "a", BLUESKY_PDS_URL: "http://pds" })).toThrow(/BLUESKY_HANDLE/);
  });

  it("requires APP_NAME once the app is on, and reads its look and push settings", () => {
    const on = { ...ENV, APP_PASSWORD: "x".repeat(20) };
    expect(() => loadConfig(on)).toThrow("APP_NAME is required when APP_PASSWORD is set");
    expect(() => loadConfig({ ...on, APP_NAME: "  " })).toThrow(/APP_NAME/);
    expect(loadConfig({ ...on, APP_NAME: " Inbox " })).toMatchObject({ appName: "Inbox", appThemeColor: "#6c5a91", pushUrl: null });
    expect(loadConfig({ ...ENV, APP_NAME: "Inbox" }).appName).toBe("Inbox");
  });

  it("validates APP_THEME_COLOR and PUSH_URL, naming the variable", () => {
    expect(loadConfig({ ...ENV, APP_THEME_COLOR: "#00AaFf" }).appThemeColor).toBe("#00AaFf");
    for (const bad of ["red", "#fff", "#12345g", "#6c5a91; x"]) expect(() => loadConfig({ ...ENV, APP_THEME_COLOR: bad })).toThrow(/APP_THEME_COLOR/);
    expect(loadConfig({ ...ENV, PUSH_URL: "https://push.example/" }).pushUrl).toBe("https://push.example");
    expect(loadConfig({ ...ENV, WEBMENTIONS_PUBLIC_URL: "https://wm.example/" }).webmentionsPublicUrl).toBe("https://wm.example");
    expect(() => loadConfig({ ...ENV, WEBMENTIONS_PUBLIC_URL: "ftp://wm.example" })).toThrow(/WEBMENTIONS_PUBLIC_URL/);
    expect(loadConfig({ ...ENV, ALSO_MINE: " WWW.CBRA.info, twitter.com/me/ ," }).alsoMine).toEqual(["cbra.info", "twitter.com/me"]);
    expect(() => loadConfig({ ...ENV, ALSO_MINE: "https://cbra.info" })).toThrow(/ALSO_MINE/);
    expect(loadConfig({ ...ENV, PUSH_URL: "  " }).pushUrl).toBeNull();
    for (const bad of ["http://push.example", "push.example", "https://", "ftp://x.example", "https://u:p@push.example", "https://push.example/a?b"]) {
      expect(() => loadConfig({ ...ENV, PUSH_URL: bad })).toThrow(/PUSH_URL/);
    }
  });
});

describe("TIMEZONE and the stats providers", () => {
  const base = { INTERNAL_TOKEN: "t", SITE_URL: "https://example.com", ACTOR_ID: "a", USERNAME: "u", POST_PATH: "/posts/{slug}", SITE_FILES: "/srv/files" };
  it("defaults to UTC without a provider and takes any valid IANA name", () => {
    const c = loadConfig(base);
    expect(c).toMatchObject({ timeZone: "UTC", statsProvider: "none", statsPath: "/srv/files/stats.json", umami: null });
    expect(loadConfig({ ...base, TIMEZONE: "America/Denver" }).timeZone).toBe("America/Denver");
    expect(() => loadConfig({ ...base, TIMEZONE: "Mars/Base" })).toThrow(/TIMEZONE/);
  });
  it("requires TIMEZONE with a provider, and rejects an unknown provider", () => {
    expect(() => loadConfig({ ...base, STATS_PROVIDER: "file" })).toThrow(/TIMEZONE/);
    expect(loadConfig({ ...base, STATS_PROVIDER: "file", TIMEZONE: "UTC", STATS_PATH: "/x/s.json" })).toMatchObject({ statsProvider: "file", statsPath: "/x/s.json" });
    expect(() => loadConfig({ ...base, STATS_PROVIDER: "matomo", TIMEZONE: "UTC" })).toThrow(/STATS_PROVIDER/);
  });
  it("needs all three UMAMI settings, an https URL, for umami", () => {
    const umami = { ...base, STATS_PROVIDER: "umami", TIMEZONE: "UTC" };
    expect(() => loadConfig(umami)).toThrow(/UMAMI_URL/);
    expect(() => loadConfig({ ...umami, UMAMI_URL: "https://u.example" })).toThrow(/UMAMI_WEBSITE_ID/);
    expect(() => loadConfig({ ...umami, UMAMI_URL: "https://u.example", UMAMI_WEBSITE_ID: "w" })).toThrow(/UMAMI_API_KEY/);
    expect(() => loadConfig({ ...umami, UMAMI_URL: "http://u.example", UMAMI_WEBSITE_ID: "w", UMAMI_API_KEY: "k" })).toThrow(/UMAMI_URL/);
    expect(() => loadConfig({ ...umami, UMAMI_URL: "http://10.0.0.5:3000", UMAMI_WEBSITE_ID: "w", UMAMI_API_KEY: "k" })).toThrow(/UMAMI_URL/);
    expect(loadConfig({ ...umami, UMAMI_URL: "http://umami:3000/", UMAMI_WEBSITE_ID: "w", UMAMI_API_KEY: "k" }).umami?.url).toBe("http://umami:3000");
    expect(() => loadConfig({ ...umami, UMAMI_URL: "https://user:pw@u.example", UMAMI_WEBSITE_ID: "w", UMAMI_API_KEY: "k" })).toThrow(/UMAMI_URL/);
    expect(loadConfig({ ...umami, UMAMI_URL: "https://u.example/", UMAMI_WEBSITE_ID: "w", UMAMI_API_KEY: "k" }).umami)
      .toEqual({ url: "https://u.example", websiteId: "w", apiKey: "k" });
  });
});
