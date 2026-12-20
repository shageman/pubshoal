# webmentions

A webmention service for one site. It runs as a container behind its own
host name (for example `webmentions.example.org`) and does three jobs:

- **Receives webmentions.** `POST /webmention` (form fields `source`,
  `target`) queues a mention and answers `202`. A background worker fetches the
  source (public addresses only), checks that it links to the target, stores
  the raw HTML, and downloads the author's photo. A re-send re-checks the
  mention; a `410` or a removed link deletes it. Stored mentions are never
  re-checked otherwise. Submissions are rate limited and the verification
  queue is capped: see [Limits](#limits). A sender may get `429` or `503`
  with `Retry-After`.
- **Sends push notifications.** It polls the site's `feed.json` and sends Web
  Push notifications to subscribed browsers when new comments arrive or
  like/repost counts rise.
- **Sends the site's outgoing webmentions.** Every `OUTGOING_INTERVAL_SECS`
  (default 900) it reads the site's `posts.json`
  (from `SITE_FILES`), which lists only public posts. For each post's in-reply-to and every external link in its body, it
  discovers the target's endpoint (Link header, then `<link>`/`<a>
  rel="webmention"`) and sends one webmention, public addresses only. The
  `outgoing` table is the ledger: a sent target is never sent again, and a
  failed one is retried after 30 days.

`GET /webmentions` lists a page of verified mentions, newest first, each with its
stored source page (`html`) or, for ones imported from webmention.io or
delivered by the ActivityPub service, a finished `entry`.
`GET /webmentions?format=jf2` gives the same mentions as jf2 entries,
`{"children": [...]}`, in the shape webmention.io served (`wm-id`,
`wm-property`, `wm-target`, `wm-received`, `author{name,photo,url}`,
`content{html,text}`, `url`, `published`): stored pages are parsed as
microformats2 (`src/jf2.rs`), keeping only http(s) URLs, and finished entries
are passed through as stored. The page speaks through the first h-entry that
likes, replies to, reposts or bookmarks the target (a page that lists many
likes is read at the one about this target); a mention with no text of its own
gets the page's meta description as `summary`. Content HTML is the stranger's markup as it
was; whoever shows it must sanitise it, and should check passed-through
entries as well.
Avatars are served from `GET /avatars/<hash>`.

Everything lives in the SQLite database on the `/data` volume: back it up
(see [Storage and backups](#storage-and-backups)). `PUBLIC_URL` is the base for avatar links.

## Reading all pages

Both formats return newest first, with higher IDs first for equal receive times.
**Existing readers must now follow pagination** or they will miss older responses.
Start with `GET /webmentions?format=jf2&limit=50`, then resolve the URL in
`Link: <?limit=50&cursor=…&format=jf2>; rel="next"` against the current request
URL. Keep following it until the header is absent, even after a short or empty
page. Process one page at a time. The response bodies keep their previous shapes.

- `limit` defaults to 100. Values outside 1–500 and malformed cursors return 400.
- `target` filters by the exact URL. Percent-encode it as a query parameter.
- Pages stop at 8 MiB of serialized JSON. A single oversized record travels
  alone so the reader can always advance. The limit counts scanned rows,
  including any unparseable JF2 entries.
- Cursors are opaque. This is a live list. Newer arrivals appear on a fresh
  read of the first page. A busy service can return 503, so retry with backoff.

## Limits

`POST /webmention` is the one route that strangers can use to make the
service write to its database and fetch pages, so it has two limits. Neither
applies to the read routes (`GET /webmentions`, `/avatars/*`, `/healthz`,
`/vapid-public-key`), or to the internal API through which the ActivityPub
service delivers fediverse and Bluesky interactions and push subscriptions.

- **A global submission rate,** `WEBMENTION_RATE_PER_MINUTE` (default `300`).
  It is one token bucket for all senders together, held in memory: it
  starts full with one minute's allowance, so up to that many submissions may
  arrive at once, and it refills at the set rate. Every submission spends a
  token, valid or not, before it is validated or anything is written. An empty
  bucket answers **`429 Too Many Requests`** with `Retry-After` set to the
  seconds until the next token. A restart refills the bucket.
- **A cap on waiting verification jobs,** `WEBMENTION_QUEUE_LIMIT` (default
  `1000`). It counts the mentions that wait to be checked (`queued = 1`),
  scheduled retries included. Checking the cap and queueing are one
  transaction, so concurrent submissions cannot overfill it. When it is
  reached, a submission that would add work answers **`503 Service
  Unavailable`** with `Retry-After: 300`, and nothing is written. A re-send of
  a stored mention (to re-check it) is new work and is refused too, while the
  mention stays listed as it was.
  - A re-send of a pair that is already waiting is always accepted (`202`)
    and takes no further room. It makes the worker drop any result it is
    producing for that pair and fetch the page again, so an edit or a
    deletion is never lost; but it keeps the pair's attempts and next retry
    time, so re-sending cannot reset a backoff or keep a failing source in
    the queue forever. A waiting pair in backoff is checked at its scheduled
    retry, at most six hours later.

**The cap is on work in progress, not on history.** Verified mentions,
imported mentions, ActivityPub and Bluesky interactions, failed and deleted
mentions and removal records never count against it, however many there are,
and nothing is ever deleted to make room. A full queue empties as the worker
finishes jobs (up to 20 every 5 seconds; retries wait 1 minute, 10 minutes,
1 hour, then 6 hours, then give up).

Well-behaved senders retry on `429` and `503` after `Retry-After`. Many
senders don't retry at all: a mention refused while the service is under load
may be lost until its sender sends it again. Each refusal is logged at most
once a minute, with the count refused since the last line
(`webmention rate limit reached` / `webmention queue full`); seeing them
under normal traffic means the limits are too low for the site, or someone is
flooding it.

The values are read at startup; a value that isn't a whole number from 1 to
1,000,000 stops the service with an error naming the variable.

### Per-sender limits belong in the reverse proxy

The service's limit is global: one busy sender can use it all up and get
everyone else's webmentions refused for a while. It does not look at client
addresses, because behind a proxy it cannot know them reliably. Limiting each
address is the reverse proxy's job. Stock Caddy has no rate limiting; the
[`caddy-ratelimit`](https://github.com/mholt/caddy-ratelimit) plugin (a custom
build) adds it, and nginx has `limit_req`. Limit only `POST /webmention`, to
a fraction of the global rate (for example 30 a minute per address).

A per-address limit is only as good as the address the proxy sees. If
something else sits in front of the proxy (a CDN, a load balancer, a tunnel),
configure the proxy to trust only that hop's `X-Forwarded-For` (Caddy's
`trusted_proxies`, nginx's `set_real_ip_from`), or every request looks like it
comes from the same address. Never trust forwarded headers from anywhere
else: any sender could then pick a fresh address for every request.

## Storage and backups

PubShoal keeps every legitimate interaction for good: there is no age-based
deletion of mentions, interactions, avatars or removal records. The database
only grows, and how fast depends on the site's traffic.

- **Verified webmentions** store the source page's raw HTML, up to 1 MiB each
  (most pages are 20–200 KB). A few thousand mentions is typically a few
  hundred MB.
- **Interactions** from the fediverse and Bluesky store a small JSON entry,
  usually under 2 KB.
- **Avatars** are stored once per photo URL, shrunk to 96 pixels WebP
  (typically 2–5 KB).
- **Refused and failed submissions** (no link, `404`, unreachable) keep a row
  with the two URLs (up to 2 KB each) and the error. They are never cleaned
  up yet (see [future work](../docs/future-work.md)). The rate limit and the
  queue cap bound how fast they can be created; per-address limits in the
  proxy bound it further.

Watch the disk that holds the `/data` volume: alert when it passes about 80%
full, and keep an eye on the growth of `webmentions.db` from week to week. A
sudden jump usually means a flood of submissions; the refusal log lines above
show whether the limits are holding. SQLite needs free space roughly the size
of the database for a `VACUUM` and for a consistent backup copy.

Back up the database regularly, for example daily, and keep several copies
off the host. Take a consistent copy while the service runs with SQLite's
online backup, not a plain file copy:

```sh
sqlite3 /path/to/volume/webmentions.db ".backup '/backups/webmentions-$(date +%F).db'"
```

(The image has no `sqlite3`; run it on the host against the volume's
directory, or stop the container and copy the file.) To restore, stop the
service, put the copy in place as `webmentions.db` owned by `1000:1000`, and
start it again. Mentions sent while the service was down or after the backup
was taken are lost unless their senders re-send them; interactions from the
ActivityPub service are re-delivered only if it still retries them. Test a
restore now and then: a backup that was never restored is a guess.

## Push subscriptions

Deploy both services together and reload the app before changing notifications.
The public service exposes the VAPID public key. Only the internal listener
accepts subscription changes, with the shared bearer token. Keep it off the
public proxy. The app supports up to 64 subscriptions and checks HTTPS
endpoints for Google FCM, Mozilla, Apple Web Push and Windows notification
services at registration and before delivery.

Upgrades preserve subscriptions. Older releases allowed anonymous enrollment,
so existing rows cannot prove who registered them. For previously exposed
installations, clear the subscriptions table after upgrading and disable then
re-enable notifications on each trusted device to enroll again.

## Dependencies

Parsing microformats uses the [`microformats`](https://crates.io/crates/microformats)
crate, which is licensed **LGPL-3.0** (most of the other crates here are MIT
or Apache-2.0). LGPL-3.0 code may be combined with this project's AGPL-3.0;
whoever distributes the binary must also meet the LGPL's terms for that
crate.

## Container

The image builds in `rust:1-trixie` and runs on `debian:trixie-slim`, both
pinned by digest, as the user `webmentions` (uid and gid 1000), so its volume
is owned by `1000:1000`. Compose runs it read-only with a tmpfs `/tmp`, no
capabilities and `no-new-privileges`. The hourly `update` workflow
(`.gitea/update`) moves the base image pins and runs `cargo update`, holding
back any crate version published less than 31 hours ago; `cargo test` runs in
the pinned build image there. Majors are manual.

## Moving from webmention.io

1. Start the service. Nothing points at it yet.
2. Import webmention.io's history: export it as JSON (the shape the
   webmention.io API returns, `{"children": [...]}` or a plain list), then

   ```sh
   docker cp export.json webmentions:/tmp/import.json
   docker exec webmentions webmentions import /tmp/import.json
   ```

   It downloads each author photo and points it at `/avatars/<hash>`.
   Re-running skips ids it already has, so a later export only adds what is new.
3. Point the site at the service: advertise `PUBLIC_URL/webmention` with
   `<link rel="webmention">`, and read mentions from `GET /webmentions?format=jf2`.
   Senders discover the new endpoint from then on.
4. About two weeks later, export once more from webmention.io and re-run the
   import to pick up anything sent to the old endpoint.

## Importing the outgoing ledger

With an empty `outgoing` table, the first cycle would send a webmention for
every link in every post. If the site sent webmentions before (with another
tool), import what it already sent first. The file is JSON: each source page
maps to a list of attempts, `{"target", "attempted" (Unix time), "success",
"message"}`:

```sh
docker cp outgoing.json webmentions:/tmp/outgoing.json
docker exec webmentions webmentions import-outgoing /tmp/outgoing.json
```

Keys may be pages (`.../posts/x/index.html`); the import drops the
`/index.html`, and counts a pair as sent if any attempt succeeded. Re-running
skips pairs it already has. Keep the file: if the database is ever lost,
import it again.

## Settings

All settings are environment variables. Required ones have no default: the
service stops at startup with an error naming the missing variable.

| Variable | Required | Meaning |
| --- | --- | --- |
| `SITE_HOSTS` | yes | Comma-separated hosts of the site, for example `example.org,www.example.org`. A webmention (or internal interaction) is accepted only for a target on one of them; the same hosts are never sent webmentions. |
| `SKIP_HOSTS` | no | Comma-separated further hosts that outgoing webmentions skip (for example a license site). |
| `PUBLIC_URL` | yes | Public base URL of this service; used for avatar links and in the user agent, `webmentions (+<PUBLIC_URL>)`. |
| `ALLOWED_ORIGIN` | yes | The site's origin, the only one allowed by CORS. |
| `FEED_URL` | yes | The private app's feed (`https://<site>/app/feed.json`, served by the activitypub service), polled for new mentions. The app guards it with a login, so the poll sends `Authorization: Bearer <INTERNAL_TOKEN>`: set `INTERNAL_TOKEN` here and on the activitypub service to the same value, or the poll is redirected to the login page and no push is sent. The JSON must read as the `Feed` in `src/feed.rs`; `../contract/app-feed.example.json` is a sample both services' tests check. |
| `WEBMENTIONS_URL` | yes | The page on the site that shows webmentions (opened from push notifications). |
| `VAPID_PRIVATE_KEY`, `VAPID_PUBLIC_KEY` | yes | See below. |
| `VAPID_SUBJECT` | yes | Contact for push services, `mailto:` or `https:`. |
| `SITE_FILES` | yes | Where the site build's JSON files are read from (`posts.json` for outgoing webmentions): a directory, or an `https://` base URL. A plain `http://` value is refused. |
| `SITE_FILES_TOKEN` | for a URL | Bearer token sent as `Authorization: Bearer ...` when `SITE_FILES` is a URL; never logged. |
| `DB_PATH` | no | SQLite file, default `/data/webmentions.db`. |
| `LISTEN_ADDR` | no | Default `0.0.0.0:8080`. |
| `INTERNAL_TOKEN`, `INTERNAL_LISTEN_ADDR` | no | See Internal API; the listener defaults to `0.0.0.0:8081`. |
| `POLL_INTERVAL_SECS`, `OUTGOING_INTERVAL_SECS` | no | Default `900` each. |
| `WEBMENTION_RATE_PER_MINUTE` | no | Sustained `POST /webmention` submissions a minute, all senders together, default `300`; up to one minute's worth may arrive at once. Over it: `429` with `Retry-After`. See [Limits](#limits). |
| `WEBMENTION_QUEUE_LIMIT` | no | Most webmentions waiting for verification (retries included), default `1000`. Over it: `503` with `Retry-After`. Stored history never counts. See [Limits](#limits). |

## VAPID keys

The service needs a VAPID keypair in `VAPID_PRIVATE_KEY` and
`VAPID_PUBLIC_KEY`. They belong only in the server's compose `.env`. CI and
the site don't need them: the image reads them at
startup, and the site fetches the public key from `/vapid-public-key`.

Generating keys is a one-time manual step, on any machine with openssl:

```sh
openssl ecparam -name prime256v1 -genkey -noout -out private.pem

# VAPID_PRIVATE_KEY: the PEM, base64-encoded onto a single line
base64 < private.pem | tr -d '\n'

# VAPID_PUBLIC_KEY: the raw public key, base64url without padding
openssl ec -in private.pem -pubout -outform DER | tail -c 65 \
  | base64 | tr '/+' '_-' | tr -d '\n='

rm private.pem
```

Keep a copy of both values somewhere safe. **Replacing the keys invalidates
every existing subscription**: browsers subscribed against the old public key
must subscribe again.

## Internal API

The ActivityPub service delivers the replies, likes, reposts and mentions it
receives to a second listener on port 8081 (`INTERNAL_LISTEN_ADDR`). It is for
the Docker network only: Caddy never routes it. It is enabled by
`INTERNAL_TOKEN`, set in the server's `.env`; without the token the
routes don't exist. Every request must send `Authorization: Bearer <token>`,
otherwise it gets `401`.

- `PUT /interactions/:key` with the URL-encoded activity or note ID as `:key`
  and a JSON body `{type, target, url, author: {name, url, photo}, content:
  {html, text} | null, published, reply_to?}`. `type` is `reply`, `like`, `repost` or
  `mention`; `reply_to` is optional, the URL of the note a mention answers
  (a reply to someone else's reply), served on the entry as `wm-reply-to` so
  the site can thread it under that reply; `target` must be on one of `SITE_HOSTS` (else `400`). Creates
  or refreshes the entry and answers `204`. An update keeps the entry's id,
  received time and avatar.
- `DELETE /interactions/:key` removes the entry. Answers `204`, also for keys
  that were never stored.
