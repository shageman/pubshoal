use anyhow;
use axum::{
    extract::State, response::IntoResponse, routing::get, Router,
};
use std::sync::Arc;
use tower_http::cors::{AllowOrigin, CorsLayer};

use crate::limits::Limits;
use crate::store::Store;

#[derive(Clone)]
pub struct AppState {
    pub store: Arc<Store>,
    pub vapid_public_key: String,
    pub allowed_origin: String,
    pub public_url: String,
    pub site_hosts: Vec<String>,
    /// The rate and queue limits on `POST /webmention`.
    pub limits: Arc<Limits>,
}

pub fn app(state: AppState) -> anyhow::Result<Router> {
    // Validate that the origin is a valid header value
    let allowed_origin = state.allowed_origin.clone();
    allowed_origin.parse::<axum::http::HeaderValue>()
        .map_err(|_| anyhow::anyhow!("invalid ALLOWED_ORIGIN: {:?}", allowed_origin))?;

    let allowed_origin_clone = allowed_origin.clone();
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(move |origin, _| {
            origin.as_bytes() == allowed_origin_clone.as_bytes()
        }))
        .expose_headers([axum::http::header::LINK])
        .allow_methods([axum::http::Method::GET, axum::http::Method::POST])
        .allow_headers([axum::http::header::CONTENT_TYPE]);

    Ok(Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/vapid-public-key", get(vapid_key))
        .merge(crate::receive::routes())
        .layer(cors)
        .with_state(state))
}

async fn vapid_key(State(s): State<AppState>) -> impl IntoResponse {
    s.vapid_public_key.clone()
}
