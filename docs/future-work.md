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

## 2. Aggregate queries for the private app

The [public listing](../webmentions/README.md#reading-all-pages) now serves
bounded pages. The private app still walks the archive to refresh post totals
and notification counts when the revision changes. A server-side aggregate
or incremental change feed would avoid that work. Preserve author filtering,
target normalization, duplicate suppression and removal handling. A versioned
JF2 representation stored with verified HTML would also avoid repeated parsing.
