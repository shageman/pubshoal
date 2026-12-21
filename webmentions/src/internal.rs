use axum::{
    body::Bytes,
    extract::{Path, Request, State},
    http::{header, HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{post, put},
    Json,
    Router,
};
use std::sync::Arc;
use url::Url;

use crate::avatars;
use crate::fetch::Fetcher;
use crate::interactions::{web_url, Interaction};
use crate::mentions::timestamp;
use crate::store::{Store, Subscription};
use serde::Deserialize;
use subtle::ConstantTimeEq;

/// Only for the ActivityPub service on the Docker network: never routed by
/// Caddy, and every request must carry the shared token.
#[derive(Clone)]
pub struct InternalState {
    pub store: Arc<Store>,
    pub fetcher: Fetcher,
    pub token: String,
    pub public_url: String,
    pub site_hosts: Vec<String>,
}

pub fn router(state: InternalState) -> Router {
    Router::new()
        .route("/interactions/:key", put(upsert).delete(remove))
        .route("/subscribe", post(subscribe))
        .route("/unsubscribe", post(unsubscribe))
        .layer(middleware::from_fn_with_state(state.clone(), require_token))
        .with_state(state)
}

fn authorized(headers: &HeaderMap, token: &str) -> bool {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        // Constant time, so response timing does not reveal how much of a guess matched.
        .is_some_and(|t| bool::from(t.as_bytes().ct_eq(token.as_bytes())))
}

/// Runs before any path or body extraction, so callers without the token
/// always get 401 whatever they send.
async fn require_token(State(s): State<InternalState>, req: Request, next: Next) -> Response {
    if !authorized(req.headers(), &s.token) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    next.run(req).await
}

async fn upsert(State(s): State<InternalState>, Path(key): Path<String>, body: Bytes) -> Response {
    // Parsed here rather than by the Json extractor so every bad body is a 400.
    let i: Interaction = match serde_json::from_slice(&body) {
        Ok(i) => i,
        Err(e) => return (StatusCode::BAD_REQUEST, format!("invalid body: {e}")).into_response(),
    };
    let prop = match i.validate(&s.site_hosts) {
        Ok(p) => p,
        Err(why) => return (StatusCode::BAD_REQUEST, why).into_response(),
    };
    let now = timestamp(chrono::Utc::now());
    let (id, received, old_avatar) = match s.store.upsert_interaction(&key, &i.target, &now) {
        Ok(Some(row)) => row,
        // Its removal arrived first: keep it removed.
        Ok(None) => {
            tracing::info!("interaction {} {key}: removed before it arrived, ignored", i.kind);
            return StatusCode::NO_CONTENT.into_response();
        }
        Err(e) => {
            tracing::error!("interaction {key}: {e:#}");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let new_avatar = match web_url(i.author.photo.as_deref()).and_then(|u| Url::parse(&u).ok()) {
        Some(url) => avatars::ensure(&s.store, &s.fetcher, &url, &now).await,
        None => None,
    };
    let avatar = new_avatar.or(old_avatar);
    let photo = avatar.as_deref().map(|h| avatars::public_url(&s.public_url, h));
    let entry = i.entry(prop, id, &key, &received, photo).to_string();
    if let Err(e) = s.store.set_interaction_entry(id, &entry, avatar.as_deref()) {
        tracing::error!("interaction {key}: {e:#}");
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    tracing::info!("interaction {} {} -> {}", i.kind, key, i.target);
    StatusCode::NO_CONTENT.into_response()
}

async fn remove(State(s): State<InternalState>, Path(key): Path<String>) -> Response {
    let now = timestamp(chrono::Utc::now());
    match s.store.delete_interaction(&key, &now) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

#[derive(Deserialize)]
struct Keys {
    p256dh: String,
    auth: String,
}

#[derive(Deserialize)]
struct SubscribeBody {
    endpoint: String,
    keys: Keys,
}

#[derive(Deserialize)]
struct UnsubscribeBody {
    endpoint: String,
}

async fn subscribe(
    State(s): State<InternalState>,
    Json(b): Json<SubscribeBody>,
) -> impl IntoResponse {
    if !crate::push::valid_endpoint(&b.endpoint) || b.keys.auth.is_empty()
        || b.keys.p256dh.is_empty() || b.keys.auth.len() > 128 || b.keys.p256dh.len() > 256
    {
        return StatusCode::BAD_REQUEST;
    }
    let sub = Subscription {
        endpoint: b.endpoint,
        p256dh: b.keys.p256dh,
        auth: b.keys.auth,
    };
    match s.store.upsert_subscription(&sub) {
        Ok(true) => StatusCode::NO_CONTENT,
        Ok(false) => StatusCode::CONFLICT,
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

async fn unsubscribe(
    State(s): State<InternalState>,
    Json(b): Json<UnsubscribeBody>,
) -> impl IntoResponse {
    match s.store.delete_subscription(&b.endpoint) {
        Ok(_) => StatusCode::NO_CONTENT,
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR,
    }
}
