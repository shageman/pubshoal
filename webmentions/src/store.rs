use anyhow::Result;
use rusqlite::Connection;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Clone, Debug)]
pub struct Subscription {
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
}

#[derive(Clone, Debug)]
pub struct State {
    pub last_comment_ts: String,
    pub notified_ids: Vec<String>,
    pub last_like_count: i64,
    pub last_repost_count: i64,
}

/// How long the public jf2 list is served from memory.
pub const JF2_TTL: Duration = Duration::from_secs(60);

pub struct Store {
    pub(crate) conn: Mutex<Connection>,
    /// The built jf2 children, the mention generation they were built at, and when.
    jf2_cache: Mutex<Option<(Instant, u64, Arc<crate::receive::Page>)>>,
    /// Bumped by every write that can change the list.
    mentions_generation: AtomicU64,
    /// How many times the list was built (not served from the cache).
    pub jf2_builds: AtomicU64,
}

pub(crate) struct ChangeGuard<'a>(&'a Store);

impl Drop for ChangeGuard<'_> {
    fn drop(&mut self) {
        self.0.mentions_changed();
    }
}

impl Store {
    /// Held across a write to the mentions table: when it drops, after the
    /// write, the cached jf2 list is invalidated.
    pub(crate) fn change_guard(&self) -> ChangeGuard<'_> {
        ChangeGuard(self)
    }

    pub(crate) fn revision(&self) -> String {
        static START: std::sync::OnceLock<u128> = std::sync::OnceLock::new();
        let start = START.get_or_init(|| std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos());
        format!("{start}-{}", self.mentions_generation.load(Ordering::SeqCst))
    }

    /// A mention was stored, changed or removed: drop the cached jf2 list.
    pub(crate) fn mentions_changed(&self) {
        self.mentions_generation.fetch_add(1, Ordering::SeqCst);
        *self.jf2_cache.lock().unwrap() = None;
    }

    /// The jf2 children, from the cache while it is under `JF2_TTL` old and
    /// no mention changed since, else from `build`.
    pub(crate) fn jf2_cached<E>(
        &self,
        build: impl FnOnce() -> Result<crate::receive::Page, E>,
    ) -> Result<Arc<crate::receive::Page>, E> {
        if let Some((at, _, children)) = self.jf2_cache.lock().unwrap().as_ref() {
            if at.elapsed() < JF2_TTL {
                return Ok(children.clone());
            }
        }
        let generation = self.mentions_generation.load(Ordering::SeqCst);
        self.jf2_builds.fetch_add(1, Ordering::SeqCst);
        let children = Arc::new(build()?);
        // A write during the build makes this result stale: don't keep it.
        if self.mentions_generation.load(Ordering::SeqCst) == generation {
            *self.jf2_cache.lock().unwrap() = Some((Instant::now(), generation, children.clone()));
        }
        Ok(children)
    }

    pub fn open(path: &str) -> Result<Store> {
        let conn = Connection::open(path)?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS subscriptions (
                endpoint TEXT PRIMARY KEY,
                p256dh   TEXT NOT NULL,
                auth     TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
             );
             CREATE TABLE IF NOT EXISTS state (
                key   TEXT PRIMARY KEY,
                value TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS mentions (
                id              INTEGER PRIMARY KEY,
                source          TEXT NOT NULL,
                target          TEXT NOT NULL,
                status          TEXT NOT NULL,
                queued          INTEGER NOT NULL DEFAULT 0,
                generation      INTEGER NOT NULL DEFAULT 0,
                received_at     TEXT NOT NULL,
                updated_at      TEXT,
                html            TEXT,
                entry           TEXT,
                avatar          TEXT,
                attempts        INTEGER NOT NULL DEFAULT 0,
                next_attempt_at TEXT,
                last_error      TEXT,
                UNIQUE (source, target)
             );
             CREATE INDEX IF NOT EXISTS mentions_listed ON mentions(status, received_at DESC, id DESC);
             CREATE INDEX IF NOT EXISTS mentions_target ON mentions(target, status, received_at DESC, id DESC);
             CREATE INDEX IF NOT EXISTS mentions_due ON mentions (queued, next_attempt_at);
             CREATE TABLE IF NOT EXISTS avatars (
                hash         TEXT PRIMARY KEY,
                url          TEXT NOT NULL,
                content_type TEXT NOT NULL,
                bytes        BLOB NOT NULL,
                fetched_at   TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS interaction_tombstones (
                key        TEXT PRIMARY KEY,
                deleted_at TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS outgoing (
                source       TEXT NOT NULL,
                target       TEXT NOT NULL,
                sent         INTEGER NOT NULL,
                attempted_at INTEGER NOT NULL,
                message      TEXT NOT NULL,
                PRIMARY KEY (source, target)
             );",
        )?;
        Ok(Store {
            conn: Mutex::new(conn),
            jf2_cache: Mutex::new(None),
            mentions_generation: AtomicU64::new(0),
            jf2_builds: AtomicU64::new(0),
        })
    }

    pub fn upsert_subscription(&self, s: &Subscription) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        // Allow key refreshes even when the device limit has been reached.
        let changed = conn.execute(
            "INSERT INTO subscriptions (endpoint, p256dh, auth)
             SELECT ?1, ?2, ?3 WHERE (SELECT COUNT(*) FROM subscriptions) < 64
                OR EXISTS (SELECT 1 FROM subscriptions WHERE endpoint = ?1)
             ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth",
            (&s.endpoint, &s.p256dh, &s.auth),
        )?;
        Ok(changed > 0)
    }

    pub fn delete_subscription(&self, endpoint: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM subscriptions WHERE endpoint = ?1", [endpoint])?;
        Ok(())
    }

    pub fn all_subscriptions(&self) -> Result<Vec<Subscription>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT endpoint, p256dh, auth FROM subscriptions")?;
        let rows = stmt
            .query_map([], |r| {
                Ok(Subscription { endpoint: r.get(0)?, p256dh: r.get(1)?, auth: r.get(2)? })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn get_state(&self) -> Result<Option<State>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT value FROM state WHERE key = 'baseline'")?;
        let mut rows = stmt.query([])?;
        if let Some(row) = rows.next()? {
            let v: String = row.get(0)?;
            let json: serde_json::Value = serde_json::from_str(&v)?;
            Ok(Some(State {
                last_comment_ts: json["last_comment_ts"].as_str().unwrap_or("").to_string(),
                notified_ids: json["notified_ids"]
                    .as_array()
                    .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                    .unwrap_or_default(),
                last_like_count: json["last_like_count"].as_i64().unwrap_or(0),
                last_repost_count: json["last_repost_count"].as_i64().unwrap_or(0),
            }))
        } else {
            Ok(None)
        }
    }

    pub fn set_state(&self, s: &State) -> Result<()> {
        let v = serde_json::json!({
            "last_comment_ts": s.last_comment_ts,
            "notified_ids": s.notified_ids,
            "last_like_count": s.last_like_count,
            "last_repost_count": s.last_repost_count,
        })
        .to_string();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO state (key, value) VALUES ('baseline', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [v],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sub(e: &str) -> Subscription {
        Subscription { endpoint: e.into(), p256dh: "p".into(), auth: "a".into() }
    }

    #[test]
    fn upsert_is_idempotent_on_endpoint() {
        let s = Store::open(":memory:").unwrap();
        s.upsert_subscription(&sub("https://x/1")).unwrap();
        s.upsert_subscription(&sub("https://x/1")).unwrap();
        assert_eq!(s.all_subscriptions().unwrap().len(), 1);
    }

    #[test]
    fn delete_removes_subscription() {
        let s = Store::open(":memory:").unwrap();
        s.upsert_subscription(&sub("https://x/1")).unwrap();
        s.delete_subscription("https://x/1").unwrap();
        assert_eq!(s.all_subscriptions().unwrap().len(), 0);
    }

    #[test]
    fn state_round_trips() {
        let s = Store::open(":memory:").unwrap();
        assert!(s.get_state().unwrap().is_none());
        let st = State {
            last_comment_ts: "2026-06-26T00:00:00Z".into(),
            notified_ids: vec!["a".into(), "b".into()],
            last_like_count: 3,
            last_repost_count: 1,
        };
        s.set_state(&st).unwrap();
        let got = s.get_state().unwrap().unwrap();
        assert_eq!(got.last_comment_ts, st.last_comment_ts);
        assert_eq!(got.notified_ids, st.notified_ids);
        assert_eq!(got.last_like_count, 3);
        assert_eq!(got.last_repost_count, 1);
    }
}
