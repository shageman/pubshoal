# ActivityPub service

A small [Fedify](https://fedify.dev) service (TypeScript, Node 24, Hono, SQLite)
that makes a website a fediverse account. The site stays the
source of truth: the service periodically reads the site's JSON feeds, turns
posts into ActivityPub objects, and delivers new, changed and removed posts and
profile changes to followers. Replies, likes, boosts and deletions that arrive
in the inbox are handed to the webmentions service. It also publishes the posts
to the site's own Bluesky PDS and hands Bluesky replies, likes, reposts, quotes
and mentions to the webmentions service.

Anyone may quote the posts: every post advertises FEP-044f
`interactionPolicy.canQuote.automaticApproval` = public (Mastodon 4.5+ only
offers quoting then), and `QuoteRequest`s are accepted automatically.

## Endpoints

- `GET /healthz` returns `ok`.
- `/ap/users/{identifier}` is the actor (Person); `/outbox`, `/followers` and
  `/inbox` hang off it, and `/ap/inbox` is the shared inbox.
- `/posts/{slug}` serves a post's ActivityPub object. It shares its URL with the
  HTML page, so every response carries `Vary: Accept`.
- `/ap/quote-authorizations/{id}` serves the `QuoteAuthorization` stamps that
  servers fetch to verify a quote of a post.
- `GET` and `POST $APP_MOUNT/api/stars` with `{"id", "starred"}`: the app's star button; both answer `{"ids": [...]}`, the starred entry ids. A star is kept when pruning or unfollowing removes its entry. `GET` and `POST $APP_MOUNT/api/read`: what the app has marked read, the same on every device: `{"timeline", "webmentions", "followers"}` (each the time up to which everything is read) and `{"following"}` (handle to status when last marked read); a POST sends any of them and both answer the whole state. A time only moves forward, so a stale page can't mark things unread; the Following snapshot is replaced. Both need the login session (401 JSON without one). The app keeps a copy in IndexedDB for offline use and the badge.
- `GET $APP_MOUNT/` (with the login session): the private app, five tabs. Social (the 30-day timeline of followed accounts, starring, unread tracking), Following (`following.json` joined with each follow's status; entries may carry `following: false`, `followed` and `unfollowed` for past follows, see the contract; an invalid file shows an error line instead of rows, as sync then changes nothing either) and Followers are served by this service; Activity and Posts are filled from the webmentions service and the site files (Posts shows scheduled posts first, then published ones with engagement and, with a stats provider, 30-day views as sparklines; a stats failure only drops the views). Older weeks are at `$APP_MOUNT/week/{ISO week}`. Times show in `TIMEZONE` (UTC by default). The app, its script and its styles are under `$APP_MOUNT`; only the manifest (`$APP_MOUNT/manifest.webmanifest`) and its icons (`$APP_MOUNT/static/icons/*`) answer without a session, because browsers fetch them without cookies. Every response under `$APP_MOUNT` carries a strict Content-Security-Policy (same-origin scripts and styles only, no framing; `connect-src` adds `PUSH_URL`'s origin). The service worker is `$APP_MOUNT/sw.js` with scope `$APP_MOUNT/`. It caches only the app's static files (code, style, icons, manifest), never a page, the API or the feed, so nothing private stays on a device after the session ends; offline, a page load shows an offline notice. The Sign out button at the bottom of every page ends the session, clears that cache and turns off the device's push notifications (the browser drops its subscription and the webmentions service is told to forget it); they stay on, though, when a session merely expires or its cookie is cleared. Entries of followed accounts are strangers' HTML: only a few formatting tags and http(s) links survive, links carry `rel="nofollow noopener noreferrer"`.
- WebFinger and the other well-known endpoints are provided by Fedify.

## Settings

Environment variables (see `src/config.ts`). A missing required one stops startup with an error that names it.

An example identity: `SITE_URL=https://example.org`, `ACTOR_ID=example.org`, `USERNAME=me`, `POST_PATH=/posts/{slug}`, `SITE_FILES=/srv/example.org/federation`, `BLUESKY_HANDLE=example.org`. That account is `@me@example.org` (and `@example.org@example.org`), with the actor at `https://example.org/ap/users/example.org`. `../deploy/compose.example.yml` sets them all.

| Variable | Default | Meaning |
| --- | --- | --- |
| `INTERNAL_TOKEN` | required | Shared secret for calls to the webmentions service. The same value, sent as `Authorization: Bearer`, lets the webmentions service's poller read `GET {APP_MOUNT}/feed.json` for push notifications (its `FEED_URL`), the only app route that takes it; set it on both services |
| `SITE_URL` | required | Origin used in all ids, e.g. `https://example.org` |
| `ACTOR_ID` | required | The actor's path segment: the actor is `$SITE_URL/ap/users/$ACTOR_ID`. Followers follow that URL, so it never changes |
| `USERNAME` | required | The handle's local part: `@$USERNAME@` the site's host. The actor ID also resolves as a handle |
| `POST_PATH` | required | Where a post's page lives, with `{slug}` once, e.g. `/posts/{slug}`. The page URL is also the post's ActivityPub id |
| `ALSO_KNOWN_AS` | empty | Comma-separated identities this account continues (an old actor URL, a DID), shown as aliases |
| `SITE_FILES` | required | Where the site build's JSON files (`posts.json`, `profile.json`, `following.json`) are read from: a directory, or an `https://` base URL. They are private, so Caddy does not serve them. A plain `http://` value is refused |
| `SITE_FILES_TOKEN` | required for a URL | Bearer token sent as `Authorization: Bearer ...` when `SITE_FILES` is a URL; never logged |
| `APP_PASSWORD` | none | Password for the private app's login (surrounding whitespace is trimmed), at least 20 characters (shorter refuses startup); unset turns every `APP_MOUNT` route into a 404. Changing it signs everyone out |
| `TRUSTED_PROXIES` | empty | Comma-separated IPs and CIDRs (IPv4 or IPv6) of reverse proxies in front of the service. Empty: the login rate limit buckets by socket address and ignores `X-Forwarded-For`. When the socket peer is listed, the client is the right-most `X-Forwarded-For` entry that is not itself listed. Behind a Docker-published port the peer is the bridge gateway, e.g. `TRUSTED_PROXIES=172.18.0.1` (see `docker network inspect`) or the bridge subnet `172.18.0.0/16`; without it every visitor shares one bucket. A bad entry refuses startup |
| `APP_MOUNT` | `/app` | Where the private app lives; must start with `/`, not end with `/`, and not be `/ap`, `/.well-known` or inside them |
| `APP_NAME` | required with `APP_PASSWORD` | The private app's name: its page title, home-screen name and manifest description |
| `APP_THEME_COLOR` | `#6c5a91` | The app's theme color (`#rrggbb`), used for the browser bar and the manifest; anything else refuses startup |
| `PUSH_URL` | unset | `https://` URL of the webmentions service that sends push notifications (the browser fetches `/vapid-public-key` here). Subscription changes require a logged-in session at `$APP_MOUNT/api/subscribe` or `$APP_MOUNT/api/unsubscribe` and go through `WEBMENTIONS_INTERNAL_URL` with `INTERNAL_TOKEN`. Unset hides the notification button; the app may then talk to no other origin. Credentials, a query or a fragment in it refuse startup |
| `WEBMENTIONS_PUBLIC_URL` | unset | Base URL of the webmentions service as this one can reach it (it serves `GET /webmentions?format=jf2`, unauthenticated). Fills the app's Activity tab and `{APP_MOUNT}/feed.json`, cached for 60 s; unset shows "Not configured". Not `WEBMENTIONS_INTERNAL_URL`'s job: that one is for hand-over |
| `ALSO_MINE` | empty | Comma-separated hosts (or `host/path` profiles such as `twitter.com/me`) that count as the site's own, besides `SITE_URL`'s host: their authors' replies, mentions, likes and reposts are left out of the Activity tab. Matched by host and path, never by prefix |
| `TIMEZONE` | `UTC`; required with a stats provider | IANA zone name (e.g. `America/Denver`, validated at startup) for every time the app shows and for the stats' day buckets |
| `STATS_PROVIDER` | `none` | `none`, `file` (the contract's `stats.json`) or `umami`; failures show the Posts tab without views |
| `STATS_PATH` | `$SITE_FILES/stats.json` | The stats file for `file` |
| `UMAMI_URL` | required for `umami` | Base URL of Umami (no credentials, query or fragment): https, or http to a single-label host such as a compose service (`http://umami:3000`), so the key never crosses a network in the clear |
| `UMAMI_WEBSITE_ID` | required for `umami` | The website's id |
| `UMAMI_API_KEY` | required for `umami` | Sent as `Authorization: Bearer`; never logged. Results are cached 15 minutes (31 requests per refresh) |
| `ALLOW_MASS_DELETE` | off | `1` lets one cycle delete (from the fediverse and Bluesky) more than 3 posts and more than a tenth of the live ones, as after a bulk removal from the site; otherwise the cycle refuses and logs it |
| `ALLOW_MASS_UNFOLLOW` | off | `1` lets one cycle remove 2+ and more than half of a network's follows |
| `WEBMENTIONS_INTERNAL_URL` | `http://webmentions:8081` | Where interactions are handed over |
| `BLOCKED` | empty | Comma-separated blocked server hosts or domains (subdomains are blocked too), and Bluesky DIDs and handles |
| `SYNC_INTERVAL_SECS` | `900` | Pause between syncs |
| `DB_PATH` | `/data/activitypub.db` | SQLite database (also holds queue and keys) |
| `PORT` | `8090` | Listen port |
| `BLUESKY_PDS_URL` | required with `BLUESKY_APP_PASSWORD` | The PDS, e.g. `http://pds:3000` on the compose network |
| `BLUESKY_HANDLE` | required with `BLUESKY_APP_PASSWORD` | The site's Bluesky account |
| `BLUESKY_APP_PASSWORD` | unset | Its app password; unset leaves Bluesky alone |
| `BLUESKY_RECONCILE_DAYS` | `30` | How far back unlikes and deleted replies are found |

## Keys

The account's signing keys are generated on first start and live in the SQLite
database. **Losing the `/data` volume loses the account**: followers would have
to re-follow a new identity. Back the volume up before touching it.

## Bluesky

Each cycle, when `BLUESKY_APP_PASSWORD` is set, the service publishes
new, changed and removed posts to the PDS (text, link cards and images the
way Bridgy Fed wrote them), reads the account's notifications, and once a day
checks the last 30 days of interactions for deletions. The daily check skips a
lookup that finds nothing for 5 or more interactions (treated as an AppView
hiccup). The first run sends no posts: it adopts records migrated from Bridgy Fed (matched by
their `bridgyOriginalUrl`), marks all other posts as backlog (never published,
even when edited) and ignores existing notifications. It also writes the
profile once on the first run.

After login the client follows the PDS endpoint in the account's DID
document, so calls after login go to the PDS's public URL (through the
reverse proxy), not only to `BLUESKY_PDS_URL`.

Replies go to Bluesky only when they answer a Bluesky post
(`https://bsky.app/profile/…/post/…`), as with Bridgy Fed.

### Setting up the PDS (once, on the server)

The site's Bluesky account lives on its own [PDS](https://github.com/bluesky-social/pds),
the official image, unchanged (the `pds` service in `../deploy/compose.example.yml`).
Put secrets into the compose `.env` before the compose change that uses them.

1. DNS: an `A` (and `AAAA`) record for the PDS host, e.g. `pds.example.org`,
   pointing at the server. No wildcard is needed.
2. Secrets, appended to `.env` without printing them:

   ```sh
   sh -c 'umask 077; {
     echo "PDS_JWT_SECRET=$(openssl rand -hex 16)"
     echo "PDS_ADMIN_PASSWORD=$(openssl rand -hex 16)"
     echo "PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX=$(openssl ecparam -name secp256k1 -genkey -noout -outform DER | tail -c +8 | head -c 32 | od -An -v -tx1 | tr -d " \n")"
   } >> .env'
   ```

   The rotation key must be 64 hex characters. Keep all three in a password
   manager: the rotation key controls the accounts' identities.
3. The `pds` compose service (see the example: `PDS_HOSTNAME`, the AppView,
   the moderation service and the crawlers, and the three secrets) and a
   reverse proxy entry for the PDS host. On `activitypub`, set
   `BLUESKY_PDS_URL: http://pds:3000`.
   Start it, then `curl https://pds.example.org/xrpc/_health` returns a
   version.
4. Create the account on the PDS (or migrate an existing one to it), then
   create an app password for it and set `BLUESKY_HANDLE` and
   `BLUESKY_APP_PASSWORD`.

The daily removal check can be run early by deleting its timestamp:

```sh
docker exec activitypub node -e "const {DatabaseSync}=require('node:sqlite');new DatabaseSync('/data/activitypub.db').prepare(\"DELETE FROM state WHERE key='bluesky_reconciled_at:main'\").run()"
```

Bluesky answers lookups of a deleted post's likes and reposts with an error,
which the check otherwise treats as "can't tell"; for posts the adapter deleted
itself it removes their likes and reposts without asking.

**Losing the `pds-data` volume and the rotation key loses the accounts.** Back
the volume up; keep the key in `.env` and a password manager.

## Following

The site publishes `following.json` (see the contract), past follows included (they carry
`following: false` and their dates, and count as absent for sync); the service reads it from
`$SITE_FILES/following.json` each cycle and follows exactly the entries that are not `following: false`
as the site's account:
`@user@host` on the fediverse (`Follow`/`Undo`, status from the remote's `Accept`/`Reject`),
anything else on Bluesky (follow records in the PDS repo; an existing record is adopted).
Posts, replies and boosts from followed accounts go into the `timeline` table: fediverse ones
when they arrive in the inbox (public and unlisted only), Bluesky ones from the home timeline
each cycle. Bluesky posts from before a follow took effect are skipped (no backfill).
Entries older than 90 days are pruned. A missing or unreadable list changes
nothing; removing 2+ and more than half of a network's follows at once is refused unless
`ALLOW_MASS_UNFOLLOW=1`. Statuses: `unresolved` (retried with backoff up to daily),
`pending` (Follow resent after 7 days), `following`, `rejected`, `gone`, `moved`.

## Tests

```sh
cd activitypub
NODE_OPTIONS=--disable-warning=ExperimentalWarning npm test
npx tsc
```

Run locally (a first sync that cannot reach the site is only logged):

```sh
INTERNAL_TOKEN=x SITE_URL=http://localhost:8090 SITE_FILES=/tmp/site ACTOR_ID=me USERNAME=me POST_PATH=/posts/{slug} \
  DB_PATH=/tmp/ap.db NODE_OPTIONS=--disable-warning=ExperimentalWarning npx tsx src/main.ts
```

## Image

`docker build activitypub` builds it. The image compiles `src/` with
`npm run build` and runs `node dist/main.js` (no tsx in production) as the
image's `node` user, uid 1000, so the data volume must be owned by
`1000:1000`. Run it read-only with a tmpfs `/tmp`, no capabilities and
`no-new-privileges` (as in `../deploy/compose.example.yml`), so it can write
only that volume. Its base image (`node:24-slim`) is pinned by digest; the
hourly `update` workflow (`../.gitea/update`) moves that pin and runs
`npm update` within the ranges, adopting nothing published less than 31 hours
ago. Majors are manual.

Before the first start, generate a token with `openssl rand -hex 32` and set it
as `INTERNAL_TOKEN` on both this service and webmentions.

The service can start before the reverse proxy routes to it: nobody reaches it
then, and its first sync only records posts.

## App login

`GET $APP_MOUNT/login` shows a password form; `POST $APP_MOUNT/login` (field `password`) answers 303 to `$APP_MOUNT/` and sets `app_session` (`HttpOnly; Secure; SameSite=Strict`, 90 days, scoped to `$APP_MOUNT`). The cookie is `{issued}.{HMAC}` signed with a key derived from `APP_PASSWORD`; nothing is stored server-side. `POST $APP_MOUNT/logout` clears it (a POST, so another site cannot trigger it). `SameSite=Strict` is the CSRF protection. Every path under `$APP_MOUNT` needs the session except the login form, the login POST and logout (redirect to the login page, or 401 JSON under `/api/`). Five failed logins per minute per client IP answer 429; the client IP follows `TRUSTED_PROXIES`. The counter lives in memory.

## Activity history

The Activity tab requests 50 interactions at a time. Scroll near the bottom
or use **Load more** to continue beyond the initial page. A failed page can
be retried. A button at the top reveals new activity on demand. Switching
tabs preserves the reading position. Distant pages are fetched again when
you scroll back. Reaction groups can split at a page boundary.

The authenticated `GET {APP_MOUNT}/api/activity?cursor=…` route renders the
next page. Post totals and push counts span the archive. On a changed service
revision, the app walks the pages separately, using temporary SQLite storage
for deduplication. A slow first scan can leave post totals pending until a
refresh. A failed scan keeps the last complete summary. The unread feed covers
up to 1,000 recent interactions within 30 days and the notification feed
includes up to 100 comments.
