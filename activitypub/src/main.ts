import "urlpattern-polyfill";
import { serve } from "@hono/node-server";
import { SqliteKvStore, SqliteMessageQueue } from "@fedify/sqlite";
import { buildApp } from "./app.ts";
import { loginBluesky } from "./bluesky/client.ts";
import { BlueskySync } from "./bluesky/cycle.ts";
import { loadImage } from "./bluesky/media.ts";
import { loadConfig } from "./config.ts";
import { openDb } from "./db.ts";
import { buildFederation, type AppData } from "./federation.ts";
import { WebmentionsClient } from "./handover.ts";
import { followingOnce } from "./following/cycle.ts";
import { loadJson } from "./site.ts";
import { syncOnce } from "./sync.ts";

const config = loadConfig();
const db = openDb(config.dbPath);
const federation = buildFederation({
  kv: new SqliteKvStore(db),
  queue: new SqliteMessageQueue(db),
  origin: config.siteUrl,
  postPath: config.postPath,
  manuallyStartQueue: true,
});
const data: AppData = { db, config, webmentions: new WebmentionsClient(config.webmentionsInternalUrl, config.internalToken) };
const bluesky = new BlueskySync(data, {
  login: loginBluesky, loadImage: (url, max) => loadImage(url, max), fetchJson: (source) => loadJson(source, config.siteFilesToken), now: () => new Date(),
});

federation.startQueue(data).catch((e) => {
  console.error("queue stopped:", e);
  process.exit(1);
});
serve({ fetch: buildApp(federation, data).fetch, port: config.port });
console.log(`activitypub listening on ${config.port}`);

for (;;) {
  try {
    const result = await syncOnce(federation, data);
    console.log("sync", JSON.stringify(result));
  } catch (error) {
    console.error("sync failed:", error);
  }
  try {
    console.log("following", JSON.stringify(await followingOnce(federation, data)));
  } catch (error) {
    console.error("following failed:", error);
  }
  if (config.bluesky) {
    try {
      console.log("bluesky", JSON.stringify(await bluesky.runOnce()));
    } catch (error) {
      console.error("bluesky failed:", error);
    }
  }
  await new Promise((r) => setTimeout(r, config.syncIntervalSecs * 1000));
}
