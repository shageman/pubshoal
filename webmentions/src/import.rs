use anyhow::{anyhow, Result};
use serde_json::Value;
use url::Url;

use crate::avatars;
use crate::fetch::Fetcher;
use crate::mentions::timestamp;
use crate::store::Store;

#[derive(Debug, Default)]
pub struct ImportReport {
    pub imported: usize,
    pub skipped: usize,
    pub avatars_missing: usize,
}

/// Load webmention.io's jf2 history (the site's incoming_webmentions.json).
/// Re-running skips ids already stored, so a later export adds only new ones.
pub async fn import_json(store: &Store, fetcher: &Fetcher, json: &str, public_base: &str) -> Result<ImportReport> {
    let doc: Value = serde_json::from_str(json)?;
    let children = doc.get("children").unwrap_or(&doc).as_array()
        .ok_or_else(|| anyhow!("expected an array or an object with children"))?;
    let now = timestamp(chrono::Utc::now());
    let mut report = ImportReport::default();
    for child in children {
        let mut entry = child.clone();
        let id = entry["wm-id"].as_i64().ok_or_else(|| anyhow!("entry without wm-id"))?;
        let source = entry["wm-source"].as_str().unwrap_or_default().to_string();
        let target = entry["wm-target"].as_str().unwrap_or_default().to_string();
        let received = entry["wm-received"].as_str().unwrap_or_default().to_string();
        if store.get_mention(id)?.is_some() {
            report.skipped += 1;
            continue;
        }
        let photo = entry["author"]["photo"].as_str().unwrap_or_default().to_string();
        let mut avatar = None;
        if !photo.is_empty() {
            avatar = match Url::parse(&photo) {
                Ok(url) => avatars::ensure(store, fetcher, &url, &now).await,
                Err(_) => None,
            };
            if avatar.is_none() {
                report.avatars_missing += 1;
            }
        }
        if entry["author"].is_object() {
            entry["author"]["photo"] = Value::String(
                avatar.as_deref().map(|h| avatars::public_url(public_base, h)).unwrap_or_default(),
            );
        }
        if store.import(id, &source, &target, &received, &entry.to_string(), avatar.as_deref())? {
            report.imported += 1;
        } else {
            report.skipped += 1;
        }
    }
    Ok(report)
}
