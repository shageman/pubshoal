<p align="center"><img src="docs/logo.png" alt="PubShoal" width="480"></p>

# PubShoal

PubShoal makes your own website a first-class account on the open social web.
Your posts stay on your site. PubShoal makes the site an ActivityPub account on
the fediverse, publishes the posts to Bluesky from the site's own PDS, and
receives and sends webmentions. Replies, likes and reposts from all three come
back to one place, where the site can show them under each post. A private app
on the site lists the posts and responses, shows a timeline of the accounts the
site follows, and gets push notifications.

It runs as three containers:

- [`activitypub/`](activitypub/README.md): a [Fedify](https://fedify.dev)
  service (TypeScript) for the fediverse account, the Bluesky publishing, and
  the private app.
- [`webmentions/`](webmentions/README.md): a Rust service that receives and
  sends webmentions and push notifications. Every response from every network
  is stored here.
- A Bluesky [PDS](https://github.com/bluesky-social/pds): Bluesky's official
  image, unchanged, which holds the site's Bluesky account. It's optional:
  without it, PubShoal leaves Bluesky out.

## What it needs from a site

- **Any generator or framework, static or not.** PubShoal sees only a few JSON
  files, HTTP, and the HTML it fetches.
- **JSON files, written whenever the site publishes:** `posts.json`,
  `profile.json`, and optionally `following.json`, `upcoming.json` and
  `stats.json`. The services read them from `SITE_FILES`: a directory, or an
  `https://` base URL fetched with `Authorization: Bearer $SITE_FILES_TOKEN`.
  The site must not serve them to anyone else. The [contract](contract/README.md)
  describes each file, with a JSON Schema and an example.
- **Its own domain behind a reverse proxy** that sends `/.well-known/webfinger`,
  `/.well-known/host-meta`, `/.well-known/nodeinfo`, `/nodeinfo/*`, `/ap/*` and
  `/app/*` to activitypub, and post URLs (`POST_PATH`) to activitypub when the
  `Accept` header asks for `application/activity+json` or
  `application/ld+json`. [`deploy/Caddyfile.example`](deploy/Caddyfile.example)
  does this.
- **A webmention endpoint on its pages:** `<link rel="webmention"
  href="https://webmentions.example.org/webmention">`.
- **Showing responses is the site's job.** It reads them from the webmentions
  service (`GET /webmentions?format=jf2`), at build time or per request.
  **Upgrade note** — this endpoint now returns one page. Follow the
  [continuation links](webmentions/README.md#reading-all-pages) to read the
  full archive. Upgrade the private app and any site integrations together.

The site doesn't need to be in the same repo or on the same host.

## Running it

[`deploy/compose.example.yml`](deploy/compose.example.yml) runs both services
and a Bluesky PDS for `example.org`; replace the example values with your own.
Each service's README has the full list of settings: [activitypub](activitypub/README.md#settings),
[webmentions](webmentions/README.md#settings). A missing required setting stops
the service at startup, with an error that names it.

Choose the identity settings carefully. `SITE_URL` and `ACTOR_ID` make the
actor URL that followers follow, so they must never change. The activitypub
volume holds the account's keys: losing it loses the account.

To run without Bluesky, leave out the `pds` service and the `BLUESKY_*`
settings. To set Bluesky up, see the [PDS setup](activitypub/README.md#setting-up-the-pds-once-on-the-server).

## Operating it

PubShoal is a permanent log of the site's interactions: it never deletes
replies, likes, reposts or mentions by age, nor the records of ones that were
removed. Its volumes only grow, so:

- **Watch disk space** on the volumes (alert at about 80% full) and the
  growth of the webmentions database. Verified webmentions keep the source
  page's HTML (up to 1 MiB each); avatars are small. See
  [Storage and backups](webmentions/README.md#storage-and-backups).
- **Back up** the webmentions and activitypub volumes regularly, off the
  host, and test a restore. The activitypub volume holds the account's keys.
- **Limits on webmentions.** `POST /webmention` is open to anyone, so the
  service caps it: `WEBMENTION_RATE_PER_MINUTE` (default 300, all senders
  together; over it, `429`) and `WEBMENTION_QUEUE_LIMIT` (default 1000
  mentions waiting to be checked; over it, `503`), both with `Retry-After`.
  The queue cap counts only work in progress, never stored history. Limits
  per client address are left to the reverse proxy, which must see the real
  client address: see [Limits](webmentions/README.md#limits).

## Tests

```sh
cd activitypub && npm ci && npm run typecheck && npm test
cd webmentions && cargo test
```

`.gitea/update --check` runs the same checks inside the images the Dockerfiles
pin, and builds both images (needs Docker). CI runs it on pushes to `main`.

## Updates

The hourly `update` workflow (`.gitea/update`) moves the base image pins and
updates npm and cargo dependencies within their ranges. It adopts nothing
published less than 31 hours ago, and pushes only after the checks pass. Majors
are updated by hand. The npm and cargo steps run in helper containers on the
runner's Docker; each run removes those that a cancelled or timed-out run
left behind more than an hour earlier.

## History

PubShoal grew inside one personal site's repository and was published as a
single initial commit. The Webmention fixtures use fictional interactions to
exercise markup patterns seen in real feeds.

## License

[AGPL-3.0-or-later](LICENSE). The webmentions service uses the LGPL-3.0 `microformats`
crate; see its [README](webmentions/README.md#dependencies).
