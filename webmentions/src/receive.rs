use axum::{
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
    Form, Router,
};
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};
use url::Url;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use std::sync::Arc;

use crate::avatars;
use crate::http::AppState;
use crate::jf2::{to_jf2, StoredMention};
use crate::limits;
use crate::mentions::{timestamp, Enqueued};

/// Longer URLs are not real webmentions; they would only fill the database.
pub const MAX_URL_LEN: usize = 2048;
const MAX_FORM_BYTES: usize = 8 * 1024;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/webmention", post(receive).layer(DefaultBodyLimit::max(MAX_FORM_BYTES)))
        .route("/webmentions", get(list))
        .route("/avatars/:hash", get(avatar))
}

#[derive(Deserialize)]
struct WebmentionForm {
    source: Option<String>,
    target: Option<String>,
}

fn validate(source: Option<&str>, target: Option<&str>, site_hosts: &[String]) -> Result<(Url, Url), String> {
    let source = source.ok_or("source is missing")?;
    let target = target.ok_or("target is missing")?;
    if source.len() > MAX_URL_LEN || target.len() > MAX_URL_LEN {
        return Err("source or target is too long".into());
    }
    let source = Url::parse(source).map_err(|_| "source is not a URL")?;
    let target = Url::parse(target).map_err(|_| "target is not a URL")?;
    for u in [&source, &target] {
        if !matches!(u.scheme(), "http" | "https") {
            return Err("source and target must be http(s) URLs".into());
        }
    }
    if source == target {
        return Err("source and target are the same".into());
    }
    let host = target.host_str().unwrap_or("").to_ascii_lowercase();
    if !site_hosts.contains(&host) {
        return Err("target is not on this site".into());
    }
    Ok((source, target))
}

fn wants_html(headers: &HeaderMap) -> bool {
    headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|a| a.contains("text/html"))
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

fn retry_later(status: StatusCode, wait: Duration, why: &str) -> Response {
    let secs = limits::retry_after_secs(wait);
    (status, [(header::RETRY_AFTER, secs.to_string())], format!("{why}; retry in {secs} seconds.\n")).into_response()
}

async fn receive(State(s): State<AppState>, headers: HeaderMap, Form(f): Form<WebmentionForm>) -> Response {
    // Every submission spends a token, valid or not, before anything is written.
    if let Err(wait) = s.limits.rate.try_acquire() {
        if let Some(n) = s.limits.rate_log.refused_at(Instant::now()) {
            tracing::warn!("webmention rate limit reached: refused {n} since the last report");
        }
        return retry_later(StatusCode::TOO_MANY_REQUESTS, wait, "Too many webmentions");
    }
    let (source, target) = match validate(f.source.as_deref(), f.target.as_deref(), &s.site_hosts) {
        Ok(pair) => pair,
        Err(why) => return (StatusCode::BAD_REQUEST, why).into_response(),
    };
    let now = timestamp(chrono::Utc::now());
    match s.store.enqueue_within(source.as_str(), target.as_str(), &now, s.limits.queue_limit) {
        Ok(Enqueued::Added(_)) => tracing::info!("queued {source} -> {target}"),
        Ok(Enqueued::Merged(_)) => tracing::info!("re-sent while queued {source} -> {target}"),
        Ok(Enqueued::Full) => {
            if let Some(n) = s.limits.queue_log.refused_at(Instant::now()) {
                tracing::warn!(
                    "webmention queue full ({} waiting): refused {n} since the last report",
                    s.limits.queue_limit
                );
            }
            return retry_later(
                StatusCode::SERVICE_UNAVAILABLE,
                limits::QUEUE_FULL_RETRY_AFTER,
                "Too many webmentions are waiting to be checked",
            );
        }
        Err(e) => {
            tracing::error!("enqueue {source}: {e:#}");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    }
    if wants_html(&headers) {
        let back = escape(target.as_str());
        let page = format!(
            "<!doctype html><meta charset=\"utf-8\"><title>Webmention received</title>\
             <p>Thanks — it will appear on the post once it has been checked.</p>\
             <p><a href=\"{back}\">Back to the post</a></p>"
        );
        return (StatusCode::ACCEPTED, Html(page)).into_response();
    }
    (StatusCode::ACCEPTED, "Accepted; it will be verified shortly.\n").into_response()
}

#[derive(Serialize)]
struct Item {
    id: i64,
    source: String,
    target: String,
    received: String,
    updated: Option<String>,
    avatar: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    html: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    entry: Option<serde_json::Value>,
}

#[derive(Deserialize)]
struct ListQuery {
    format: Option<String>,
    limit: Option<usize>,
    cursor: Option<String>,
    target: Option<String>,
}

pub(crate) struct Page {
    body: axum::body::Bytes,
    next: Option<String>,
    revision: String,
}

type Cursor = (String, i64);
const PAGE_BYTES: usize = 8 * 1024 * 1024;

async fn list(State(s): State<AppState>, Query(q): Query<ListQuery>) -> Response {
    let jf2 = match q.format.as_deref() {
        None => false,
        Some("jf2") => true,
        Some(_) => return (StatusCode::BAD_REQUEST, "format must be jf2\n").into_response(),
    };
    let limit = q.limit.unwrap_or(100);
    if !(1..=500).contains(&limit) || q.target.as_ref().is_some_and(|t| t.len() > MAX_URL_LEN) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let before = match q.cursor {
        None => None,
        Some(c) => match URL_SAFE_NO_PAD.decode(c).ok().and_then(|b| serde_json::from_slice::<Cursor>(&b).ok()) {
            Some(key) => Some(key),
            None => return StatusCode::BAD_REQUEST.into_response(),
        },
    };
    // Only cache the default first page. Bound concurrent parsing across all queries.
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let Ok(slot) = SLOTS.try_acquire() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let result = tokio::task::spawn_blocking(move || {
        let _slot = slot;
        let cache = jf2 && before.is_none() && q.target.is_none() && limit == 100;
        let build = || build_page(&s.store, &s.public_url, jf2, limit, before, q.target);
        if cache { s.store.jf2_cached(build) } else { build().map(Arc::new) }
    }).await;
    let page = match result {
        Ok(Ok(page)) => page,
        Ok(Err(e)) => {
            tracing::error!("list: {e:#}");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    let mut response = ([(header::CONTENT_TYPE, "application/json")], page.body.clone()).into_response();
    response.headers_mut().insert("x-mentions-revision", page.revision.parse().unwrap());
    if let Some(link) = &page.next {
        response.headers_mut().insert(header::LINK, link.parse().expect("URL encoded link"));
    }
    response
}

fn build_page(store: &crate::store::Store, public_url: &str, jf2: bool, limit: usize,
              mut before: Option<Cursor>, target: Option<String>) -> anyhow::Result<Page> {
    let revision = store.revision();
    let mut body = if jf2 { br#"{"children":["#.to_vec() } else { vec![b'['] };
    let mut comma = false;
    let mut next = None;
    // Count scanned rows too, so malformed entries cannot force an archive scan.
    for i in 0..=limit {
        let Some(m) = store.next_verified(before.as_ref(), target.as_deref())? else { break };
        let key = (m.received_at.clone(), m.id);
        let item = Item {
            id: m.id, source: m.source, target: m.target, received: m.received_at, updated: m.updated_at,
            avatar: m.avatar.map(|h| avatars::public_url(public_url, &h)),
            entry: if m.html.is_some() { None } else { m.entry.and_then(|e| serde_json::from_str(&e).ok()) },
            html: m.html,
        };
        if i < limit {
            let bytes = if jf2 {
                jf2_entry(item).map(|v| serde_json::to_vec(&v)).transpose()?
            } else { Some(serde_json::to_vec(&item)?) };
            if let Some(bytes) = bytes {
                if !comma || body.len() + bytes.len() + 3 <= PAGE_BYTES {
                    if comma { body.push(b','); }
                    body.extend(bytes);
                    comma = true;
                    before = Some(key);
                    continue;
                }
            } else {
                before = Some(key);
                continue;
            }
        }
        let cursor = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&before)?);
        let mut query = url::form_urlencoded::Serializer::new(String::new());
        query.append_pair("limit", &limit.to_string()).append_pair("cursor", &cursor);
        if jf2 { query.append_pair("format", "jf2"); }
        if let Some(t) = &target { query.append_pair("target", t); }
        next = Some(format!("<?{}>; rel=\"next\"", query.finish()));
        break;
    }
    body.push(b']');
    if jf2 { body.push(b'}'); }
    Ok(Page { body: body.into(), next, revision })
}

/// One mention as jf2, or None to leave it out. A page the parser cannot
/// handle (even one that makes it panic) costs that mention, not the list.
fn jf2_entry(item: Item) -> Option<serde_json::Value> {
    let Some(html) = item.html else {
        return item.entry.filter(serde_json::Value::is_object);
    };
    let stored = StoredMention {
        id: item.id,
        source: item.source,
        target: item.target,
        received: item.received,
        avatar: item.avatar,
        html,
    };
    match std::panic::catch_unwind(|| to_jf2(&stored)) {
        Ok(entry) => serde_json::to_value(entry).ok(),
        Err(_) => {
            tracing::error!("jf2: could not parse mention {}", stored.id);
            None
        }
    }
}

// Immutable, so browsers should not ask again; when they do, the ETag lets them
// get a 304 instead of the image.
async fn avatar(State(s): State<AppState>, Path(hash): Path<String>, headers: HeaderMap) -> Response {
    match s.store.get_avatar(&hash) {
        Ok(Some((content_type, bytes))) => {
            let etag = avatars::etag(&bytes);
            let cache = (header::CACHE_CONTROL, "public, max-age=31536000, immutable".to_string());
            let matches = headers
                .get(header::IF_NONE_MATCH)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v.split(',').any(|t| t.trim() == etag || t.trim() == "*"));
            if matches {
                return (StatusCode::NOT_MODIFIED, [(header::ETAG, etag), cache]).into_response();
            }
            ([(header::CONTENT_TYPE, content_type), (header::ETAG, etag), cache], bytes).into_response()
        }
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}
