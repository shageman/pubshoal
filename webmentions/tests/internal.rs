use axum::body::Body;
use axum::http::{Request, StatusCode};
use std::sync::Arc;
use tower::ServiceExt;

use webmentions::fetch::Fetcher;
use webmentions::internal::{router, InternalState};
use webmentions::store::Store;

const TOKEN: &str = "s3cret";

fn setup() -> (Arc<Store>, axum::Router) {
    let store = Arc::new(Store::open(":memory:").unwrap());
    let app = router(InternalState {
        store: store.clone(),
        fetcher: Fetcher::new(true),
        token: TOKEN.into(),
        public_url: "https://w.example".into(),
        site_hosts: vec!["stephanhagemann.com".into(), "www.stephanhagemann.com".into()],
    });
    (store, app)
}

fn put(key: &str, body: serde_json::Value, token: Option<&str>) -> Request<Body> {
    let mut b = Request::put(format!("/interactions/{}", urlencode(key)))
        .header("content-type", "application/json");
    if let Some(t) = token {
        b = b.header("authorization", format!("Bearer {t}"));
    }
    b.body(Body::from(body.to_string())).unwrap()
}

fn urlencode(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>().replace('+', "%20")
}

fn reply(photo: Option<String>) -> serde_json::Value {
    serde_json::json!({
        "type": "reply",
        "target": "https://stephanhagemann.com/posts/p",
        "url": "https://ruby.social/@a/1",
        "author": {"name": "A", "url": "https://ruby.social/@a", "photo": photo},
        "content": {"html": "<p>Hi</p>", "text": "Hi"},
        "published": "2026-10-03T10:00:00+00:00"
    })
}

async fn serve_png() -> String {
    let app = axum::Router::new()
        .route("/a.png", axum::routing::get(|| async { ([("content-type", "image/png")], vec![137u8, 80]) }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    format!("http://{addr}/a.png")
}

#[tokio::test]
async fn requires_the_token() {
    let (_, app) = setup();
    let res = app.clone().oneshot(put("k", reply(None), None)).await.unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    let res = app.oneshot(put("k", reply(None), Some("wrong"))).await.unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn stores_a_reply_as_a_verified_entry() {
    let (store, app) = setup();
    let key = "https://ruby.social/users/a/statuses/1#x?y";
    let res = app.oneshot(put(key, reply(None), Some(TOKEN))).await.unwrap();
    assert_eq!(res.status(), StatusCode::NO_CONTENT);
    let all = store.verified().unwrap();
    assert_eq!(all.len(), 1);
    assert_eq!(all[0].source, key, "keys with / # ? round-trip");
    let e: serde_json::Value = serde_json::from_str(all[0].entry.as_ref().unwrap()).unwrap();
    assert_eq!(e["type"], "entry");
    assert_eq!(e["wm-property"], "in-reply-to");
    assert_eq!(e["in-reply-to"], "https://stephanhagemann.com/posts/p");
    assert_eq!(e["wm-target"], "https://stephanhagemann.com/posts/p");
    assert_eq!(e["wm-source"], key);
    assert_eq!(e["wm-id"], all[0].id);
    assert_eq!(e["wm-received"], all[0].received_at);
    assert_eq!(e["wm-protocol"], "activitypub");
    assert_eq!(e["wm-private"], false);
    assert_eq!(e["url"], "https://ruby.social/@a/1");
    assert_eq!(e["author"]["name"], "A");
    assert_eq!(e["content"]["text"], "Hi");
    assert_eq!(e["published"], "2026-10-03T10:00:00+00:00");
    assert_eq!(e["published_ts"], 1_791_021_600);
}

#[tokio::test]
async fn a_reply_to_a_reply_keeps_its_parent() {
    let (store, app) = setup();
    let mut body = reply(None);
    body["type"] = "mention".into();
    body["reply_to"] = "https://ruby.social/@b/7".into();
    let res = app.oneshot(put("k", body, Some(TOKEN))).await.unwrap();
    assert_eq!(res.status(), StatusCode::NO_CONTENT);
    let all = store.verified().unwrap();
    let e: serde_json::Value = serde_json::from_str(all[0].entry.as_ref().unwrap()).unwrap();
    assert_eq!(e["wm-reply-to"], "https://ruby.social/@b/7");
}

#[tokio::test]
async fn maps_each_type_to_its_property() {
    for (kind, prop) in [("like", "like-of"), ("repost", "repost-of"), ("mention", "mention-of")] {
        let (store, app) = setup();
        let mut body = reply(None);
        body["type"] = kind.into();
        body["content"] = serde_json::Value::Null;
        app.oneshot(put("k", body, Some(TOKEN))).await.unwrap();
        let e: serde_json::Value = serde_json::from_str(store.verified().unwrap()[0].entry.as_ref().unwrap()).unwrap();
        assert_eq!(e["wm-property"], prop);
        assert_eq!(e[prop], "https://stephanhagemann.com/posts/p");
        assert!(e.get("content").is_none() || e["content"].is_null());
    }
}

#[tokio::test]
async fn an_update_keeps_id_received_and_avatar() {
    let (store, app) = setup();
    let png = serve_png().await;
    app.clone().oneshot(put("k", reply(Some(png)), Some(TOKEN))).await.unwrap();
    let first = store.verified().unwrap().remove(0);
    let hash = first.avatar.clone().expect("avatar stored");

    let mut edited = reply(Some("http://127.0.0.1:1/gone.png".into()));
    edited["content"] = serde_json::json!({"html": "<p>Edited</p>", "text": "Edited"});
    let res = app.oneshot(put("k", edited, Some(TOKEN))).await.unwrap();
    assert_eq!(res.status(), StatusCode::NO_CONTENT);
    let again = store.verified().unwrap().remove(0);
    assert_eq!((again.id, again.received_at.clone()), (first.id, first.received_at.clone()));
    assert_eq!(again.avatar.as_deref(), Some(hash.as_str()));
    let e: serde_json::Value = serde_json::from_str(again.entry.as_ref().unwrap()).unwrap();
    assert_eq!(e["content"]["text"], "Edited");
    assert_eq!(e["author"]["photo"], format!("https://w.example/avatars/{hash}"));
}

#[tokio::test]
async fn delete_removes_and_unknown_delete_is_fine() {
    let (store, app) = setup();
    app.clone().oneshot(put("k", reply(None), Some(TOKEN))).await.unwrap();
    for key in ["k", "never-stored"] {
        let res = app.clone().oneshot(
            Request::delete(format!("/interactions/{key}"))
                .header("authorization", format!("Bearer {TOKEN}"))
                .body(Body::empty()).unwrap()
        ).await.unwrap();
        assert_eq!(res.status(), StatusCode::NO_CONTENT);
    }
    assert!(store.verified().unwrap().is_empty());
}

#[tokio::test]
async fn rejects_bad_bodies() {
    let mut bad_type = reply(None);
    bad_type["type"] = "emoji".into();
    let mut off_site = reply(None);
    off_site["target"] = "https://evil.example/p".into();
    let mut js_author = reply(None);
    js_author["author"]["url"] = "javascript:alert(1)".into();
    for body in [bad_type, off_site] {
        let (store, app) = setup();
        let res = app.oneshot(put("k", body, Some(TOKEN))).await.unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        assert!(store.verified().unwrap().is_empty());
    }
    let (store, app) = setup();
    app.oneshot(put("k", js_author, Some(TOKEN))).await.unwrap();
    let e: serde_json::Value = serde_json::from_str(store.verified().unwrap()[0].entry.as_ref().unwrap()).unwrap();
    assert!(e["author"]["url"].is_null(), "non-http URLs are dropped");
}

#[tokio::test]
async fn the_public_app_has_no_interactions_route() {
    let store = Arc::new(Store::open(":memory:").unwrap());
    let public = webmentions::http::app(webmentions::http::AppState {
        store, vapid_public_key: "K".into(), allowed_origin: "https://stephanhagemann.com".into(),
        public_url: "https://w.example".into(),
        site_hosts: vec!["stephanhagemann.com".into(), "www.stephanhagemann.com".into()],
        limits: Default::default(),
    }).unwrap();
    let res = public.oneshot(put("k", reply(None), Some(TOKEN))).await.unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
}

fn put_raw(body: &str, content_type: Option<&str>, token: Option<&str>) -> Request<Body> {
    let mut b = Request::put("/interactions/k");
    if let Some(c) = content_type {
        b = b.header("content-type", c);
    }
    if let Some(t) = token {
        b = b.header("authorization", format!("Bearer {t}"));
    }
    b.body(Body::from(body.to_string())).unwrap()
}

#[tokio::test]
async fn auth_comes_before_body_handling() {
    let (_, app) = setup();
    for req in [
        put_raw("garbage", None, None),
        put_raw("garbage", Some("application/json"), None),
        put_raw("{}", Some("text/plain"), Some("wrong")),
        put("k", reply(None), Some("wrong")),
    ] {
        assert_eq!(app.clone().oneshot(req).await.unwrap().status(), StatusCode::UNAUTHORIZED);
    }
    let res = app.oneshot(Request::delete("/interactions/k").body(Body::empty()).unwrap()).await.unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn every_malformed_body_is_a_400() {
    let mut no_target = reply(None);
    no_target.as_object_mut().unwrap().remove("target");
    let mut no_author = reply(None);
    no_author.as_object_mut().unwrap().remove("author");
    let (store, app) = setup();
    for req in [
        put("k", no_target, Some(TOKEN)),
        put("k", no_author, Some(TOKEN)),
        put_raw("{not json", Some("application/json"), Some(TOKEN)),
        put_raw("{not json", Some("text/plain"), Some(TOKEN)),
        put_raw("{not json", None, Some(TOKEN)),
    ] {
        assert_eq!(app.clone().oneshot(req).await.unwrap().status(), StatusCode::BAD_REQUEST);
    }
    assert!(store.verified().unwrap().is_empty());
}

fn delete(key: &str) -> Request<Body> {
    Request::delete(format!("/interactions/{}", urlencode(key)))
        .header("authorization", format!("Bearer {TOKEN}"))
        .body(Body::empty()).unwrap()
}

fn public_app(store: Arc<Store>) -> axum::Router {
    webmentions::http::app(webmentions::http::AppState {
        store, vapid_public_key: "K".into(), allowed_origin: "https://stephanhagemann.com".into(),
        public_url: "https://w.example".into(),
        site_hosts: vec!["stephanhagemann.com".into(), "www.stephanhagemann.com".into()],
        limits: Default::default(),
    }).unwrap()
}

async fn public_list(store: Arc<Store>) -> Vec<serde_json::Value> {
    let res = public_app(store).oneshot(Request::get("/webmentions").body(Body::empty()).unwrap()).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(res.into_body(), 1 << 20).await.unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn a_delete_that_arrives_first_blocks_the_late_put() {
    let (store, app) = setup();
    let res = app.clone().oneshot(delete("undone")).await.unwrap();
    assert_eq!(res.status(), StatusCode::NO_CONTENT);
    let res = app.clone().oneshot(put("undone", reply(None), Some(TOKEN))).await.unwrap();
    assert_eq!(res.status(), StatusCode::NO_CONTENT);
    assert!(store.verified().unwrap().is_empty());
    assert!(public_list(store.clone()).await.is_empty());
    // Other keys are unaffected.
    app.oneshot(put("other", reply(None), Some(TOKEN))).await.unwrap();
    assert_eq!(public_list(store).await.len(), 1);
}

#[tokio::test]
async fn a_stored_then_deleted_key_can_be_stored_again() {
    // Edit to private deletes; edit back to public may put it again.
    let (store, app) = setup();
    app.clone().oneshot(put("k", reply(None), Some(TOKEN))).await.unwrap();
    let first = store.verified().unwrap().remove(0);
    app.clone().oneshot(delete("k")).await.unwrap();
    assert!(store.verified().unwrap().is_empty());
    let res = app.clone().oneshot(put("k", reply(None), Some(TOKEN))).await.unwrap();
    assert_eq!(res.status(), StatusCode::NO_CONTENT);
    let again = store.verified().unwrap();
    assert_eq!(again.len(), 1);
    assert_eq!(again[0].id, first.id);
    // A repeated delete stays a plain delete and does not block a later put.
    app.clone().oneshot(delete("k")).await.unwrap();
    app.clone().oneshot(delete("k")).await.unwrap();
    app.oneshot(put("k", reply(None), Some(TOKEN))).await.unwrap();
    assert_eq!(store.verified().unwrap().len(), 1);
}

#[tokio::test]
async fn tombstones_never_appear_publicly() {
    let (store, app) = setup();
    app.clone().oneshot(delete("ghost")).await.unwrap();
    assert!(public_list(store.clone()).await.is_empty());
    assert!(store.verified().unwrap().is_empty());
    assert!(store.due("9999-01-01T00:00:00Z", 100).unwrap().is_empty());
    assert!(store.get_mention(1).unwrap().is_none(), "a tombstone is not a mentions row");
}
