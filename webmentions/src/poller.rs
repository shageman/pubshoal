use crate::diff::diff;
use crate::feed;
use crate::push::{SendOutcome, Sender};
use crate::store::Store;

pub async fn run_once(
    store: &Store,
    client: &reqwest::Client,
    feed_url: &str,
    feed_token: Option<&str>,
    webmentions_url: &str,
    sender: Option<&Sender>,
) -> anyhow::Result<usize> {
    let feed = feed::fetch(client, feed_url, feed_token).await?;
    let prev = store.get_state()?;
    let (next, notes) = diff(prev.as_ref(), &feed, webmentions_url);

    if let Some(sender) = sender {
        for note in &notes {
            for sub in store.all_subscriptions()? {
                match sender.send(&sub, note).await {
                    SendOutcome::Gone => { let _ = store.delete_subscription(&sub.endpoint); }
                    SendOutcome::Ok | SendOutcome::Failed => {}
                }
            }
        }
    }

    // Persist AFTER sending so a crash mid-send doesn't advance the baseline
    // past un-sent notifications.
    store.set_state(&next)?;
    Ok(notes.len())
}

pub async fn run_forever(
    store: std::sync::Arc<Store>,
    client: reqwest::Client,
    feed_url: String,
    feed_token: Option<String>,
    webmentions_url: String,
    sender: std::sync::Arc<Sender>,
    interval_secs: u64,
) {
    loop {
        match run_once(&store, &client, &feed_url, feed_token.as_deref(), &webmentions_url, Some(&sender)).await {
            Ok(n) => tracing::info!("poll cycle ok: {n} notification(s)"),
            Err(e) => tracing::warn!("poll cycle failed: {e:#}"),
        }
        tokio::time::sleep(std::time::Duration::from_secs(interval_secs)).await;
    }
}
