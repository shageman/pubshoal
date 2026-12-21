# Future work: bounding the webmentions service further

The webmentions service bounds what anonymous senders can make it do with a
global submission rate and a cap on waiting verification jobs (see
[Limits](../webmentions/README.md#limits)). Two further improvements are
planned but not implemented. Both must keep PubShoal's rule: **legitimate
interactions are kept for good.** Nothing here deletes verified interactions,
historical communications or removal records, by age or otherwise.

## 1. Optional cleanup of rejected submissions

### Why

A submission that never verifies (its source doesn't link to the target,
answers `404`, or stays unreachable until the worker gives up) leaves a row in
`mentions` with `status` `failed` or `deleted`: two URLs of up to 2 KB each
and an error. These rows are not interactions anyone made with the site, but
they are kept forever. Within the rate limit, a flood of junk submissions adds
up to roughly one row per submission the worker finishes (at most about 240 a
minute), which is the one remaining way strangers grow the database without
bound.

### What

- Setting `WEBMENTION_REJECTED_RETENTION_DAYS`, a whole number of days.
  Proposed default `30`; `0` disables the cleanup. Validated at startup like
  the other limits.
- Delete **only** rows that were terminally rejected **and were never
  verified**, and whose rejection is older than the retention period.
- **Never** delete: anything that was ever verified (including a mention later
  deleted by its sender, whose row and HTML stay as the record of the
  removal), imported mentions, interactions from the ActivityPub service,
  `interaction_tombstones`, rows with `queued = 1` (pending work and scheduled
  retries), or the `outgoing` ledger.

### How

The current schema cannot tell "rejected and never verified" apart from
"verified, then deleted by its sender": both can end as `status = 'deleted'`.
Add explicit history instead of inferring it:

1. Migration (in `Store::open`, guarded by `PRAGMA user_version` or a check of
   `pragma_table_info('mentions')`; `ALTER TABLE ... ADD COLUMN` only, so an
   older binary can still open the file):
   - `ever_verified INTEGER` (nullable): `1` once a row has been verified;
     `0` for a row created by `POST /webmention` after the migration;
     `NULL` for every row that existed before it (**uncertain provenance**).
   - `rejected_at TEXT` (nullable): when the row last ended as `failed` or
     `deleted` without being verified.
2. Back-fill on migration: set `ever_verified = 1` where `status = 'verified'`,
   where `html` or `entry` is not null, or where the row came from
   `import` / `upsert_interaction` (an `entry` is set). Leave every other
   existing row `NULL`. **The cleanup never touches `NULL` rows**, so nothing
   whose history is unknown is ever removed.
3. Writes: `enqueue_within` inserts new rows with `ever_verified = 0`;
   `mark_verified`, `import` and `upsert_interaction` set `ever_verified = 1`
   and `rejected_at = NULL`; `mark_failed`, `mark_deleted` and `give_up`
   set `rejected_at = now` only when the row ends not verified (`give_up` on a
   verified row keeps it verified, and so sets nothing).
4. Cleanup task, alongside the worker: every hour, delete in batches of, say,
   500 rows, each batch its own short transaction so the public routes never
   wait long on the connection lock:

   ```sql
   DELETE FROM mentions WHERE id IN (
     SELECT id FROM mentions
     WHERE ever_verified = 0 AND queued = 0
       AND status IN ('failed', 'deleted')
       AND rejected_at IS NOT NULL AND rejected_at < ?cutoff
     LIMIT 500)
   ```

   Stop when a batch deletes fewer than 500. A partial index on
   `(rejected_at) WHERE ever_verified = 0 AND queued = 0` keeps the scan cheap.
   Log one line per run with the count.
5. A row re-submitted after its cleanup is simply new again; a pair being
   re-queued is `queued = 1` and so never selected.
6. Tests: each protected category survives a cleanup at any age; `NULL`
   provenance rows survive; a rejected row younger than the cutoff survives;
   batches stop; `0` disables; migration on a copy of a pre-migration
   database; an older binary can still open the migrated file.

## 2. Pagination and bounded responses

### Why

`GET /webmentions` and `GET /webmentions?format=jf2` return every verified
mention in one response, each with its stored HTML (up to 1 MiB) or entry.
Building that response reads the whole history into memory; the jf2 form also
parses every page (cached for a minute). As the permanent history grows, so do
memory use, response time and response size, without bound. The private app
(`activitypub/src/webmentions.ts`, `fetchWebmentions`) loads the full list for
the Activity tab, engagement counts and notifications.

**Existing responses must not be silently truncated.** A consumer that reads
the whole list today must either keep getting all of it or be told clearly
that there is more.

### Plan

1. **Cursor pagination** in `src/store.rs` / `src/mentions.rs`: order by
   `received_at DESC, id DESC` (the current order). The cursor is an opaque,
   URL-safe encoding of the last row's `(received_at, id)`; the next page is
   `WHERE (received_at, id) < (?, ?)` with SQLite row values. Add an index
   `mentions_listed ON mentions (status, received_at DESC, id DESC)`, and for
   target filtering `mentions_target ON mentions (target, status, received_at
   DESC, id DESC)`.
2. **Parameters** on `GET /webmentions` (`src/receive.rs`): `limit` (default
   100, maximum 500; larger values are refused with `400`, not clamped
   silently), `cursor`, and optional `target` (exact URL, for site generators
   that build one post at a time). Both raw and `format=jf2` take them.
3. **Response size cap** of 8 MiB serialized: a page ends early (before the
   row that would cross the cap) and still carries a continuation link, so a
   page of large HTML pages is shorter rather than truncated. A single row
   larger than the cap is still sent on its own.
4. **Continuation in a `Link` header** (`<...?cursor=...&limit=...>;
   rel="next"`), so the JSON bodies keep their exact shapes: the raw form
   stays a JSON array, jf2 stays `{"children": [...]}`. Optionally also add
   `"next"` inside the jf2 object, which webmention.io-style consumers ignore.
5. **Compatibility for existing consumers.** A request with none of the new
   parameters must keep its current meaning. Steps:
   - Release A: add the parameters; requests without them still return
     everything, plus `Link: rel="next"` pointing at page two of a paginated
     read, and a `Deprecation`-style header documenting the change. Document
     it in the README and the contract.
   - Update the private app (below) and the site generator integrations.
   - Release B (announced, at least one release later): requests without
     `limit` get the default page size, with the `Link` header. Consumers
     that ignore `Link` then see only the newest 100, which is why release A
     comes first and the change is announced in the release notes.
6. **The private app** (`activitypub/src/webmentions.ts`): `fetchWebmentions`
   follows `Link: rel="next"` until there is none, with an overall timeout and
   a page cap well above the expected history, keeping the
   `SwrCache` stale-while-revalidate behaviour (a failed page fails the whole
   refresh, leaving the previous good snapshot). Activity history, engagement
   counts, historical views and notifications must see exactly the same
   entries as now; test with a fake service that paginates at small sizes,
   including entries with equal `received_at`.
7. **Later: aggregate and range queries**, so the app need not load the full
   history: counts by type and target (`GET /webmentions/counts`), and
   `since` / `until` on `received_at` for the Activity tab's recent window and
   notifications. With those, the app loads only what it shows, and the full
   paginated walk is needed only for exports.
8. Tests: page boundaries with equal timestamps, cursor tampering (`400`),
   limit bounds, the size cap, target filtering, both formats, the jf2 cache
   per page/filter, unchanged behaviour without parameters in release A, and
   the app's full walk.
