use chrono::{DateTime, Duration, Utc};
use std::sync::Arc;
use url::Url;

use crate::avatars;
use crate::fetch::Fetcher;
use crate::mentions::{timestamp, Mention};
use crate::store::Store;
use crate::verify;

pub const BACKOFF_SECS: [i64; 4] = [60, 600, 3600, 21600];
pub const MAX_SOURCE_BYTES: usize = 1024 * 1024;
const BATCH: i64 = 20;

enum Outcome {
    Verified { html: String, avatar: Option<String> },
    Deleted(String),
    Failed(String),
    Temporary(String),
}

async fn check(store: &Store, fetcher: &Fetcher, m: &Mention, now: &str) -> Outcome {
    let (source, target) = match (Url::parse(&m.source), Url::parse(&m.target)) {
        (Ok(s), Ok(t)) => (s, t),
        _ => return Outcome::Failed("unparseable URL".into()),
    };
    let got = match fetcher.get(&source, MAX_SOURCE_BYTES).await {
        Ok(got) => got,
        // Not a definite answer about the mention: retry, and if it never
        // succeeds, a verified mention keeps what it had.
        Err(e) => return Outcome::Temporary(e.to_string()),
    };
    match got.status {
        410 => Outcome::Deleted("410 Gone".into()),
        200..=299 => {
            let html = String::from_utf8_lossy(&got.body).into_owned();
            if !verify::links_to(&html, &got.url, &target) {
                return Outcome::Deleted("no link to target".into());
            }
            let avatar = match verify::author_photo(&html, &got.url) {
                Some(photo) => avatars::ensure(store, fetcher, &photo, now).await,
                None => None,
            };
            Outcome::Verified { html, avatar }
        }
        429 | 500..=599 => Outcome::Temporary(format!("HTTP {}", got.status)),
        code => Outcome::Failed(format!("HTTP {code}")),
    }
}

/// Process every queued mention that is due. Returns how many were processed.
pub async fn run_once(store: &Store, fetcher: &Fetcher, now: DateTime<Utc>) -> anyhow::Result<usize> {
    let stamp = timestamp(now);
    let due = store.due(&stamp, BATCH)?;
    for m in &due {
        match check(store, fetcher, m, &stamp).await {
            Outcome::Verified { html, avatar } => {
                tracing::info!("verified {} -> {}", m.source, m.target);
                store.mark_verified(m.id, m.generation, &html, avatar.as_deref(), &stamp)?;
            }
            Outcome::Deleted(why) => {
                tracing::info!("deleted {} -> {}: {why}", m.source, m.target);
                store.mark_deleted(m.id, m.generation, &why)?;
            }
            Outcome::Failed(why) => {
                tracing::info!("failed {} -> {}: {why}", m.source, m.target);
                store.mark_failed(m.id, m.generation, &why)?;
            }
            Outcome::Temporary(why) => {
                let attempts = m.attempts + 1;
                match BACKOFF_SECS.get(m.attempts as usize) {
                    Some(wait) => {
                        let next = timestamp(now + Duration::seconds(*wait));
                        tracing::info!("retry {} at {next}: {why}", m.source);
                        store.schedule_retry(m.id, m.generation, attempts, &next, &why)?;
                    }
                    None => {
                        tracing::info!("giving up on {}: {why}", m.source);
                        store.give_up(m.id, m.generation, &why)?;
                    }
                }
            }
        }
    }
    Ok(due.len())
}

pub async fn run_forever(store: Arc<Store>, fetcher: Fetcher) {
    loop {
        if let Err(e) = run_once(&store, &fetcher, Utc::now()).await {
            tracing::warn!("worker cycle failed: {e:#}");
        }
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
    }
}
