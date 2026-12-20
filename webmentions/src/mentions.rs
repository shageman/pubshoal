use anyhow::Result;
use chrono::{DateTime, Utc};
use rusqlite::{params, OptionalExtension, Row, TransactionBehavior};

use crate::store::Store;

/// The one timestamp format the service stores: UTC, sortable as text.
pub fn timestamp(t: DateTime<Utc>) -> String {
    t.format("%Y-%m-%dT%H:%M:%SZ").to_string()
}

#[derive(Clone, Debug, PartialEq)]
pub struct Mention {
    pub id: i64,
    pub source: String,
    pub target: String,
    pub status: String,
    pub received_at: String,
    pub updated_at: Option<String>,
    pub html: Option<String>,
    pub entry: Option<String>,
    pub avatar: Option<String>,
    pub attempts: i64,
    /// Bumped by every enqueue; outcomes only apply to the generation read.
    pub generation: i64,
}

const COLUMNS: &str =
    "id, source, target, status, received_at, updated_at, html, entry, avatar, attempts, generation";

fn from_row(r: &Row) -> rusqlite::Result<Mention> {
    Ok(Mention {
        id: r.get(0)?,
        source: r.get(1)?,
        target: r.get(2)?,
        status: r.get(3)?,
        received_at: r.get(4)?,
        updated_at: r.get(5)?,
        html: r.get(6)?,
        entry: r.get(7)?,
        avatar: r.get(8)?,
        attempts: r.get(9)?,
        generation: r.get(10)?,
    })
}

/// What `enqueue_within` did with a pair.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Enqueued {
    /// The pair now waits for verification: new, or a stored mention
    /// (verified, failed, deleted) queued again for a re-check.
    Added(i64),
    /// The pair was already waiting; the re-send is folded into that job.
    Merged(i64),
    /// The queue is full and the pair was not waiting: nothing was written.
    Full,
}

impl Store {
    /// Queue a pair for verification with no cap on the queue; see
    /// `enqueue_within`. Returns the mention's id.
    pub fn enqueue(&self, source: &str, target: &str, now: &str) -> Result<i64> {
        match self.enqueue_within(source, target, now, usize::MAX)? {
            Enqueued::Added(id) | Enqueued::Merged(id) => Ok(id),
            Enqueued::Full => unreachable!("an unlimited queue is never full"),
        }
    }

    /// Queue a pair for verification unless `limit` rows (`queued = 1`,
    /// scheduled retries included) already wait. A new pair starts as
    /// `pending`; a known pair keeps its id, received_at and status, so a
    /// verified mention stays listed while it is re-checked.
    ///
    /// A pair that is already waiting takes no further room. Its generation
    /// is bumped, so an outcome the worker is producing right now is dropped
    /// and the newer state of the page (an edit, a deletion) is fetched
    /// again; but its attempts and next attempt stay, so re-sending cannot
    /// reset a retry backoff or keep a failing source retried forever.
    ///
    /// The check and the write are one transaction under the connection's
    /// lock, so concurrent callers can never overfill the queue.
    pub fn enqueue_within(&self, source: &str, target: &str, now: &str, limit: usize) -> Result<Enqueued> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing: Option<(i64, bool)> = tx
            .query_row(
                "SELECT id, queued FROM mentions WHERE source = ?1 AND target = ?2",
                params![source, target],
                |r| Ok((r.get(0)?, r.get::<_, i64>(1)? != 0)),
            )
            .optional()?;
        if let Some((id, true)) = existing {
            tx.execute("UPDATE mentions SET generation = generation + 1 WHERE id = ?1", [id])?;
            tx.commit()?;
            return Ok(Enqueued::Merged(id));
        }
        let waiting: i64 = tx.query_row("SELECT COUNT(*) FROM mentions WHERE queued = 1", [], |r| r.get(0))?;
        if usize::try_from(waiting).unwrap_or(usize::MAX) >= limit {
            return Ok(Enqueued::Full);
        }
        tx.execute(
            "INSERT INTO mentions (source, target, status, queued, received_at, next_attempt_at)
             VALUES (?1, ?2, 'pending', 1, ?3, ?3)
             ON CONFLICT(source, target) DO UPDATE
               SET queued = 1, attempts = 0, next_attempt_at = ?3, last_error = NULL,
                   generation = generation + 1",
            params![source, target, now],
        )?;
        let id = tx.query_row(
            "SELECT id FROM mentions WHERE source = ?1 AND target = ?2",
            params![source, target],
            |r| r.get(0),
        )?;
        tx.commit()?;
        Ok(Enqueued::Added(id))
    }

    /// How many rows wait for verification, scheduled retries included.
    pub fn queued_count(&self) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.query_row("SELECT COUNT(*) FROM mentions WHERE queued = 1", [], |r| r.get(0))?)
    }

    pub fn due(&self, now: &str, limit: i64) -> Result<Vec<Mention>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(&format!(
            "SELECT {COLUMNS} FROM mentions
             WHERE queued = 1 AND next_attempt_at <= ?1
             ORDER BY next_attempt_at LIMIT ?2"
        ))?;
        let rows = stmt.query_map(params![now, limit], from_row)?.collect::<Result<_, _>>()?;
        Ok(rows)
    }

    pub fn get_mention(&self, id: i64) -> Result<Option<Mention>> {
        let conn = self.conn.lock().unwrap();
        Ok(conn
            .query_row(&format!("SELECT {COLUMNS} FROM mentions WHERE id = ?1"), [id], from_row)
            .optional()?)
    }

    // Outcomes carry the generation the worker read. If the mention was
    // re-sent meanwhile, the write is dropped and the row stays queued, so the
    // newer signal (an edit, a deletion) is fetched again rather than lost.

    /// A re-check without a newly downloaded avatar keeps the stored one.
    pub fn mark_verified(&self, id: i64, generation: i64, html: &str, avatar: Option<&str>, now: &str) -> Result<()> {
        let _changed = self.change_guard();
        self.conn.lock().unwrap().execute(
            "UPDATE mentions SET status = 'verified', queued = 0, html = ?3, entry = NULL,
               avatar = COALESCE(?4, avatar), updated_at = ?5, last_error = NULL, next_attempt_at = NULL
             WHERE id = ?1 AND generation = ?2",
            params![id, generation, html, avatar, now],
        )?;
        Ok(())
    }

    pub fn mark_deleted(&self, id: i64, generation: i64, reason: &str) -> Result<()> {
        self.finish(id, generation, "'deleted'", reason)
    }

    pub fn mark_failed(&self, id: i64, generation: i64, reason: &str) -> Result<()> {
        self.finish(id, generation, "'failed'", reason)
    }

    /// Stop retrying after temporary errors. Only a definite answer removes a
    /// verified mention, so it keeps its last verified content.
    pub fn give_up(&self, id: i64, generation: i64, reason: &str) -> Result<()> {
        self.finish(id, generation, "CASE status WHEN 'verified' THEN 'verified' ELSE 'failed' END", reason)
    }

    fn finish(&self, id: i64, generation: i64, status_sql: &str, reason: &str) -> Result<()> {
        let _changed = self.change_guard();
        self.conn.lock().unwrap().execute(
            &format!(
                "UPDATE mentions SET status = {status_sql}, queued = 0, last_error = ?3,
                   next_attempt_at = NULL WHERE id = ?1 AND generation = ?2"
            ),
            params![id, generation, reason],
        )?;
        Ok(())
    }

    pub fn schedule_retry(&self, id: i64, generation: i64, attempts: i64, next_at: &str, reason: &str) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE mentions SET attempts = ?3, next_attempt_at = ?4, last_error = ?5
             WHERE id = ?1 AND generation = ?2",
            params![id, generation, attempts, next_at, reason],
        )?;
        Ok(())
    }

    // Release the shared connection before parsing or serializing a page's next row.
    pub(crate) fn next_verified(&self, before: Option<&(String, i64)>, target: Option<&str>) -> Result<Option<Mention>> {
        let conn = self.conn.lock().unwrap();
        let mut sql = format!("SELECT {COLUMNS} FROM mentions WHERE status='verified'");
        let mut args: Vec<&dyn rusqlite::ToSql> = Vec::new();
        if let Some((date, id)) = before {
            sql.push_str(" AND (received_at,id) < (?,?)");
            args.extend([date as &dyn rusqlite::ToSql, id]);
        }
        if let Some(ref url) = target {
            sql.push_str(" AND target = ?");
            args.push(url);
        }
        sql.push_str(" ORDER BY received_at DESC,id DESC LIMIT 1");
        let mut stmt = conn.prepare_cached(&sql)?;
        Ok(stmt.query_row(args.as_slice(), from_row).optional()?)
    }

    pub fn verified(&self) -> Result<Vec<Mention>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(&format!(
            "SELECT {COLUMNS} FROM mentions WHERE status = 'verified'
             ORDER BY received_at DESC, id DESC"
        ))?;
        let rows = stmt.query_map([], from_row)?.collect::<Result<_, _>>()?;
        Ok(rows)
    }

    /// Insert a mention imported from webmention.io. False when its id or its
    /// (source, target) pair is already stored.
    pub fn import(
        &self,
        id: i64,
        source: &str,
        target: &str,
        received_at: &str,
        entry: &str,
        avatar: Option<&str>,
    ) -> Result<bool> {
        let _changed = self.change_guard();
        let n = self.conn.lock().unwrap().execute(
            "INSERT OR IGNORE INTO mentions (id, source, target, status, received_at, entry, avatar)
             VALUES (?1, ?2, ?3, 'verified', ?4, ?5, ?6)",
            params![id, source, target, received_at, entry, avatar],
        )?;
        Ok(n == 1)
    }

    pub fn put_avatar(&self, hash: &str, url: &str, content_type: &str, bytes: &[u8], now: &str) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "INSERT OR REPLACE INTO avatars (hash, url, content_type, bytes, fetched_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![hash, url, content_type, bytes, now],
        )?;
        Ok(())
    }

    pub fn get_avatar(&self, hash: &str) -> Result<Option<(String, Vec<u8>)>> {
        let conn = self.conn.lock().unwrap();
        Ok(conn
            .query_row(
                "SELECT content_type, bytes FROM avatars WHERE hash = ?1",
                [hash],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?)
    }

    pub fn avatar_hashes(&self) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT hash FROM avatars")?;
        let hashes = stmt.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        Ok(hashes)
    }

    pub fn replace_avatar_image(&self, hash: &str, content_type: &str, bytes: &[u8]) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE avatars SET content_type = ?2, bytes = ?3 WHERE hash = ?1",
            params![hash, content_type, bytes],
        )?;
        Ok(())
    }

    pub fn has_avatar(&self, hash: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        Ok(conn
            .query_row("SELECT 1 FROM avatars WHERE hash = ?1", [hash], |_| Ok(()))
            .optional()?
            .is_some())
    }

    /// Create or refresh an interaction delivered by the ActivityPub service,
    /// keyed by its activity or note ID. Returns (id, received_at, avatar); an
    /// update keeps the id, received time and avatar. None when the key's
    /// removal was recorded before it was ever stored: nothing is changed.
    pub fn upsert_interaction(
        &self,
        key: &str,
        target: &str,
        now: &str,
    ) -> Result<Option<(i64, String, Option<String>)>> {
        let _changed = self.change_guard();
        let conn = self.conn.lock().unwrap();
        let removed = conn
            .query_row("SELECT 1 FROM interaction_tombstones WHERE key = ?1", [key], |_| Ok(()))
            .optional()?
            .is_some();
        if removed {
            return Ok(None);
        }
        conn.execute(
            "INSERT INTO mentions (source, target, status, received_at, updated_at)
             VALUES (?1, ?2, 'verified', ?3, ?3)
             ON CONFLICT(source, target) DO UPDATE SET status = 'verified', updated_at = ?3",
            params![key, target, now],
        )?;
        Ok(Some(conn.query_row(
            "SELECT id, received_at, avatar FROM mentions WHERE source = ?1 AND target = ?2",
            params![key, target],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?))
    }

    pub fn set_interaction_entry(&self, id: i64, entry: &str, avatar: Option<&str>) -> Result<()> {
        let _changed = self.change_guard();
        self.conn.lock().unwrap().execute(
            "UPDATE mentions SET entry = ?2, html = NULL, avatar = ?3 WHERE id = ?1",
            params![id, entry, avatar],
        )?;
        Ok(())
    }

    /// Remove every interaction stored under this key. A key the store has
    /// never seen gets a tombstone instead, so a retried delivery that arrives
    /// after its own removal cannot bring it back. Keys that were stored and
    /// then deleted get no tombstone and may be stored again.
    pub fn delete_interaction(&self, key: &str, now: &str) -> Result<()> {
        let _changed = self.change_guard();
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "UPDATE mentions SET status = 'deleted', queued = 0 WHERE source = ?1",
            [key],
        )?;
        if n == 0 {
            conn.execute(
                "INSERT OR IGNORE INTO interaction_tombstones (key, deleted_at) VALUES (?1, ?2)",
                params![key, now],
            )?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use crate::store::Store;

    const T0: &str = "2026-10-02T10:00:00Z";
    const T1: &str = "2026-10-02T11:00:00Z";

    #[test]
    fn enqueue_new_pair_is_pending_and_due() {
        let s = Store::open(":memory:").unwrap();
        let id = s.enqueue("https://a/1", "https://stephanhagemann.com/p", T0).unwrap();
        let due = s.due(T0, 10).unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].id, id);
        assert_eq!(due[0].status, "pending");
        assert!(s.due("2026-10-02T09:59:59Z", 10).unwrap().is_empty());
    }

    #[test]
    fn re_enqueue_keeps_id_received_and_status() {
        let s = Store::open(":memory:").unwrap();
        let id = s.enqueue("https://a/1", "https://t/p", T0).unwrap();
        s.mark_verified(id, s.get_mention(id).unwrap().unwrap().generation, "<html>", None, T0).unwrap();
        let again = s.enqueue("https://a/1", "https://t/p", T1).unwrap();
        assert_eq!(again, id);
        let m = s.get_mention(id).unwrap().unwrap();
        assert_eq!(m.received_at, T0);
        assert_eq!(m.status, "verified");
        assert_eq!(s.verified().unwrap().len(), 1, "stays listed while queued");
        assert_eq!(s.due(T1, 10).unwrap().len(), 1);
    }

    #[test]
    fn outcomes_set_status_and_dequeue() {
        let s = Store::open(":memory:").unwrap();
        let a = s.enqueue("https://a/1", "https://t/p", T0).unwrap();
        let b = s.enqueue("https://a/2", "https://t/p", T0).unwrap();
        let c = s.enqueue("https://a/3", "https://t/p", T0).unwrap();
        s.mark_verified(a, s.get_mention(a).unwrap().unwrap().generation, "<p>hi</p>", Some("abc"), T1).unwrap();
        s.mark_deleted(b, s.get_mention(b).unwrap().unwrap().generation, "410").unwrap();
        s.mark_failed(c, s.get_mention(c).unwrap().unwrap().generation, "404").unwrap();
        assert!(s.due(T1, 10).unwrap().is_empty());
        let v = s.verified().unwrap();
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].html.as_deref(), Some("<p>hi</p>"));
        assert_eq!(v[0].avatar.as_deref(), Some("abc"));
        assert_eq!(v[0].updated_at.as_deref(), Some(T1));
        assert_eq!(s.get_mention(b).unwrap().unwrap().status, "deleted");
        assert_eq!(s.get_mention(c).unwrap().unwrap().status, "failed");
    }

    #[test]
    fn give_up_keeps_verified_but_fails_pending() {
        let s = Store::open(":memory:").unwrap();
        let a = s.enqueue("https://a/1", "https://t/p", T0).unwrap();
        s.mark_verified(a, s.get_mention(a).unwrap().unwrap().generation, "<html>", None, T0).unwrap();
        s.enqueue("https://a/1", "https://t/p", T1).unwrap();
        let b = s.enqueue("https://a/2", "https://t/p", T0).unwrap();
        s.give_up(a, s.get_mention(a).unwrap().unwrap().generation, "timeout").unwrap();
        s.give_up(b, s.get_mention(b).unwrap().unwrap().generation, "timeout").unwrap();
        assert_eq!(s.get_mention(a).unwrap().unwrap().status, "verified");
        assert_eq!(s.get_mention(b).unwrap().unwrap().status, "failed");
        assert!(s.due(T1, 10).unwrap().is_empty());
    }

    #[test]
    fn an_outcome_for_an_older_generation_leaves_a_resent_row_queued() {
        // The worker read the row, then the sender re-sent (an edit or a
        // deletion) while the fetch was running.
        let s = Store::open(":memory:").unwrap();
        s.enqueue("https://a/1", "https://t/p", T0).unwrap();
        let read = s.due(T0, 10).unwrap().remove(0);
        s.enqueue("https://a/1", "https://t/p", T1).unwrap();
        s.mark_verified(read.id, read.generation, "<old>", None, T1).unwrap();
        s.mark_deleted(read.id, read.generation, "410").unwrap();
        s.schedule_retry(read.id, read.generation, 1, "2026-10-03T00:00:00Z", "x").unwrap();
        let due = s.due(T1, 10).unwrap();
        assert_eq!(due.len(), 1, "the re-send is still waiting");
        assert_eq!(due[0].status, "pending");
        assert_eq!(due[0].attempts, 0);
    }

    #[test]
    fn a_recheck_without_a_new_avatar_keeps_the_old_one() {
        let s = Store::open(":memory:").unwrap();
        let id = s.enqueue("https://a/1", "https://t/p", T0).unwrap();
        let gen = s.get_mention(id).unwrap().unwrap().generation;
        s.mark_verified(id, gen, "<old>", Some("old-hash"), T0).unwrap();
        s.enqueue("https://a/1", "https://t/p", T1).unwrap();
        let gen = s.get_mention(id).unwrap().unwrap().generation;
        s.mark_verified(id, gen, "<new>", None, T1).unwrap();
        let m = s.get_mention(id).unwrap().unwrap();
        assert_eq!(m.avatar.as_deref(), Some("old-hash"));
        assert_eq!(m.html.as_deref(), Some("<new>"));
    }

    #[test]
    fn schedule_retry_moves_next_attempt() {
        let s = Store::open(":memory:").unwrap();
        let a = s.enqueue("https://a/1", "https://t/p", T0).unwrap();
        s.schedule_retry(a, s.get_mention(a).unwrap().unwrap().generation, 1, T1, "timeout").unwrap();
        assert!(s.due(T0, 10).unwrap().is_empty());
        let due = s.due(T1, 10).unwrap();
        assert_eq!(due[0].attempts, 1);
    }

    #[test]
    fn verifying_an_imported_row_replaces_entry_with_html() {
        let s = Store::open(":memory:").unwrap();
        assert!(s.import(2000, "https://a/1", "https://t/p", T0, "{}", Some("h")).unwrap());
        let id = s.enqueue("https://a/1", "https://t/p", T1).unwrap();
        assert_eq!(id, 2000);
        s.mark_verified(id, s.get_mention(id).unwrap().unwrap().generation, "<html>", None, T1).unwrap();
        let m = s.get_mention(2000).unwrap().unwrap();
        assert_eq!(m.entry, None);
        assert_eq!(m.html.as_deref(), Some("<html>"));
        assert_eq!(m.received_at, T0);
    }

    #[test]
    fn import_skips_existing_and_new_ids_count_up() {
        let s = Store::open(":memory:").unwrap();
        assert!(s.import(2000, "https://a/1", "https://t/p", T0, "{}", None).unwrap());
        assert!(!s.import(2000, "https://a/9", "https://t/p", T0, "{}", None).unwrap());
        assert!(!s.import(3000, "https://a/1", "https://t/p", T0, "{}", None).unwrap());
        let id = s.enqueue("https://a/2", "https://t/p", T1).unwrap();
        assert!(id > 2000);
    }

    #[test]
    fn verified_is_newest_first() {
        let s = Store::open(":memory:").unwrap();
        s.import(1, "https://a/1", "https://t/p", T0, "{}", None).unwrap();
        s.import(2, "https://a/2", "https://t/p", T1, "{}", None).unwrap();
        let ids: Vec<i64> = s.verified().unwrap().iter().map(|m| m.id).collect();
        assert_eq!(ids, vec![2, 1]);
    }

    use super::Enqueued;

    fn gen(s: &Store, id: i64) -> i64 {
        s.get_mention(id).unwrap().unwrap().generation
    }

    #[test]
    fn only_waiting_rows_count_against_the_queue_limit() {
        let s = Store::open(":memory:").unwrap();
        // History of every kind: imported, verified, failed, deleted, internal
        // interactions and a removal record.
        s.import(1, "https://a/imported", "https://t/p", T0, "{}", None).unwrap();
        for (i, outcome) in ["verified", "failed", "deleted", "gave-up"].iter().enumerate() {
            let id = s.enqueue(&format!("https://a/{i}"), "https://t/p", T0).unwrap();
            let g = gen(&s, id);
            match *outcome {
                "verified" => s.mark_verified(id, g, "<p>", None, T0).unwrap(),
                "failed" => s.mark_failed(id, g, "404").unwrap(),
                "deleted" => s.mark_deleted(id, g, "410").unwrap(),
                _ => s.give_up(id, g, "timeout").unwrap(),
            }
        }
        s.upsert_interaction("https://ap/1", "https://t/p", T0).unwrap();
        s.delete_interaction("https://ap/never-stored", T0).unwrap();
        assert_eq!(s.queued_count().unwrap(), 0);

        assert!(matches!(s.enqueue_within("https://a/new", "https://t/p", T1, 1).unwrap(), Enqueued::Added(_)));
        assert_eq!(s.queued_count().unwrap(), 1);
        // A scheduled retry still waits, so it still counts.
        let id = s.due(T1, 10).unwrap()[0].id;
        s.schedule_retry(id, gen(&s, id), 1, "2026-10-03T00:00:00Z", "timeout").unwrap();
        assert_eq!(s.enqueue_within("https://a/other", "https://t/p", T1, 1).unwrap(), Enqueued::Full);
    }

    #[test]
    fn a_full_queue_refuses_new_pairs_and_rechecks_but_writes_nothing() {
        let s = Store::open(":memory:").unwrap();
        let verified = s.enqueue("https://a/v", "https://t/p", T0).unwrap();
        s.mark_verified(verified, gen(&s, verified), "<p>", None, T0).unwrap();
        let before = s.get_mention(verified).unwrap().unwrap();
        s.enqueue("https://a/1", "https://t/p", T0).unwrap();

        assert_eq!(s.enqueue_within("https://a/2", "https://t/p", T1, 1).unwrap(), Enqueued::Full);
        assert!(s.get_mention(verified + 2).unwrap().is_none(), "no row for the refused pair");
        // Re-verifying a stored mention is new work: refused too, and the
        // mention stays exactly as it was, still listed.
        assert_eq!(s.enqueue_within("https://a/v", "https://t/p", T1, 1).unwrap(), Enqueued::Full);
        assert_eq!(s.get_mention(verified).unwrap().unwrap(), before);
        assert_eq!(s.verified().unwrap().len(), 1);
        assert_eq!(s.queued_count().unwrap(), 1);
    }

    #[test]
    fn a_resend_of_a_waiting_pair_takes_no_room_and_keeps_its_backoff() {
        let s = Store::open(":memory:").unwrap();
        let id = s.enqueue("https://a/1", "https://t/p", T0).unwrap();
        s.schedule_retry(id, gen(&s, id), 2, "2026-10-02T12:00:00Z", "timeout").unwrap();
        let before = s.get_mention(id).unwrap().unwrap();

        for _ in 0..3 {
            assert_eq!(s.enqueue_within("https://a/1", "https://t/p", T1, 1).unwrap(), Enqueued::Merged(id));
        }
        let m = s.get_mention(id).unwrap().unwrap();
        assert_eq!(m.generation, before.generation + 3, "outcomes in flight are superseded");
        assert_eq!(m.attempts, 2, "the backoff is not reset");
        assert!(s.due(T1, 10).unwrap().is_empty(), "still waits for its retry");
        assert_eq!(s.due("2026-10-02T12:00:00Z", 10).unwrap().len(), 1);
        assert_eq!(s.queued_count().unwrap(), 1);
    }

    #[test]
    fn a_finished_job_frees_its_room() {
        let s = Store::open(":memory:").unwrap();
        let a = s.enqueue_within("https://a/1", "https://t/p", T0, 1).unwrap();
        let Enqueued::Added(a) = a else { panic!("{a:?}") };
        assert_eq!(s.enqueue_within("https://a/2", "https://t/p", T0, 1).unwrap(), Enqueued::Full);
        s.mark_verified(a, gen(&s, a), "<p>", None, T1).unwrap();
        assert!(matches!(s.enqueue_within("https://a/2", "https://t/p", T1, 1).unwrap(), Enqueued::Added(_)));
        // An outcome for a superseded generation leaves the row waiting, so
        // its room stays taken until the newer state has been checked.
        let b = s.due(T1, 10).unwrap().remove(0);
        s.enqueue_within("https://a/2", "https://t/p", T1, 1).unwrap();
        s.mark_failed(b.id, b.generation, "404").unwrap();
        assert_eq!(s.queued_count().unwrap(), 1);
        s.mark_failed(b.id, gen(&s, b.id), "404").unwrap();
        assert_eq!(s.queued_count().unwrap(), 0);
    }

    #[test]
    fn concurrent_enqueues_never_overfill_the_queue() {
        let s = std::sync::Arc::new(Store::open(":memory:").unwrap());
        let handles: Vec<_> = (0..8)
            .map(|t| {
                let s = s.clone();
                std::thread::spawn(move || {
                    (0..25)
                        .filter(|i| {
                            let source = format!("https://a/{t}/{i}");
                            matches!(s.enqueue_within(&source, "https://t/p", T0, 30).unwrap(), Enqueued::Added(_))
                        })
                        .count()
                })
            })
            .collect();
        let added: usize = handles.into_iter().map(|h| h.join().unwrap()).sum();
        assert_eq!(added, 30);
        assert_eq!(s.queued_count().unwrap(), 30);
    }

    #[test]
    fn avatars_round_trip() {
        let s = Store::open(":memory:").unwrap();
        assert!(!s.has_avatar("h").unwrap());
        s.put_avatar("h", "https://x/a.png", "image/png", &[1, 2, 3], T0).unwrap();
        assert!(s.has_avatar("h").unwrap());
        let (ct, bytes) = s.get_avatar("h").unwrap().unwrap();
        assert_eq!(ct, "image/png");
        assert_eq!(bytes, vec![1, 2, 3]);
        assert!(s.get_avatar("nope").unwrap().is_none());
    }
}
