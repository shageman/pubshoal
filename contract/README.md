# Site files contract

A site talks to PubShoal's services only through JSON files in one place, the `SITE_FILES`
directory or base URL (a URL is read with a bearer token). Any site can produce them with any tool.
The files are private data for the services; they are not published to visitors.

| File | Producer | Required | Contents |
|---|---|---|---|
| `posts.json` | site build | yes | Published posts |
| `profile.json` | site build | yes | Name, bio, photo, banner, url, links |
| `following.json` | site build | no | Accounts to follow, and past follows |
| `upcoming.json` | site build | no | Scheduled posts: `{slug, title, scheduled, preview_url, url, in_reply_to?}[]` |
| `stats.json` | anything | no | Views: `{days: "YYYY-MM-DD"[], posts: {slug: {total, daily[]}}}` |

Each file has a JSON Schema (`<name>.schema.json`, draft 2020-12) and a valid example under
`examples/`; the activitypub test suite checks every example against its schema. The schemas
describe what the readers accept: unknown fields are ignored, and a file that is required but missing
or malformed is not read at all. All URLs are absolute, all times UTC ISO 8601.

## `posts.json`

Required. Only published posts: never a draft, a hidden post or a scheduled one. `html` must use absolute links and image URLs, because remote servers render it. A post whose body changes is sent as an update; a post that disappears from the list is deleted.

Schema: [`posts.schema.json`](posts.schema.json)

```json
[
  {
    "slug": "2026-10-01-10-00-00-hello",
    "url": "https://example.org/posts/2026-10-01-10-00-00-hello",
    "type": "post",
    "title": null,
    "summary": "Hello there",
    "html": "<p>Hello <a href=\"https://example.org/about\">there</a></p>",
    "images": [
      {
        "url": "https://example.org/images/hello.jpg",
        "alt": "A wave"
      }
    ],
    "tags": [
      {
        "name": "intro",
        "url": "https://example.org/tags/intro"
      }
    ],
    "published": "2026-10-01T10:00:00Z",
    "in_reply_to": null
  }
]
```

## `profile.json`

Required. The account's display name, bio, avatar (`photo`), header (`banner`), home page and links.

Schema: [`profile.schema.json`](profile.schema.json)

```json
{
  "name": "Ada Example",
  "bio": "Writes about things.",
  "photo": "https://example.org/me.jpg",
  "banner": null,
  "url": "https://example.org/",
  "links": [
    {
      "name": "GitHub",
      "url": "https://github.com/example"
    }
  ]
}
```

## `following.json`

Optional. The accounts to follow. A fediverse account is `@user@host`, a Bluesky account a bare handle such as `name.bsky.social`. Each entry may also carry `following` (boolean, default `true`), `followed` and `unfollowed` (a date such as `2026-10-09`, or an ISO date-time). An entry with `following: false` is a past follow kept as history: it counts as absent, so the account is not followed, and one that is currently followed is unfollowed (subject to the mass-unfollow guard). The dates are informational; the private app's Following tab shows them. If the file is missing or anything in it is invalid (a bad handle, a non-boolean `following`, a malformed date), nothing changes.

Schema: [`following.schema.json`](following.schema.json)

```json
[
  {
    "handle": "@alice@social.example",
    "network": "fediverse",
    "following": true,
    "followed": "2026-10-09"
  },
  {
    "handle": "bob.bsky.social",
    "network": "bluesky"
  },
  {
    "handle": "carol.bsky.social",
    "network": "bluesky",
    "following": false,
    "followed": "2026-08-01",
    "unfollowed": "2026-09-10"
  }
]
```

## `upcoming.json`

Optional. Posts scheduled but not yet published, soonest first, for previews. `preview_url` is an unlisted page; `url` is where the post will live; `in_reply_to` (optional, a URL or null) marks a reply. The federation services never publish these.

Schema: [`upcoming.schema.json`](upcoming.schema.json)

```json
[
  {
    "slug": "2026-12-10-17-00-00-soon",
    "title": "Coming soon",
    "scheduled": "2026-12-10T17:00:00Z",
    "preview_url": "https://example.org/preview/2026-12-10-17-00-00-soon",
    "url": "https://example.org/posts/2026-12-10-17-00-00-soon",
    "in_reply_to": null
  }
]
```

## `stats.json`

Optional, and may come from any source. `days` lists the covered calendar days oldest first; each post's `daily` has one integer per day, in that order. Posts whose `daily` has a different length are ignored.

Schema: [`stats.schema.json`](stats.schema.json)

```json
{
  "days": [
    "2026-12-06",
    "2026-12-07",
    "2026-12-08"
  ],
  "posts": {
    "2026-10-01-10-00-00-hello": {
      "total": 42,
      "daily": [
        3,
        5,
        1
      ]
    }
  }
}
```
