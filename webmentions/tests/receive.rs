use axum::body::Body;
use axum::http::{Request, StatusCode};
use std::sync::Arc;
use tower::ServiceExt;

use webmentions::http::{app, AppState};
use webmentions::store::Store;

fn setup() -> (Arc<Store>, axum::Router) {
    let store = Arc::new(Store::open(":memory:").unwrap());
    let router = app(AppState {
        store: store.clone(),
        vapid_public_key: "K".into(),
        allowed_origin: "https://stephanhagemann.com".into(),
        public_url: "https://webmentions.example".into(),
        site_hosts: vec!["stephanhagemann.com".into(), "www.stephanhagemann.com".into()],
        limits: Default::default(),
    })
    .unwrap();
    (store, router)
}

fn form(body: &str, accept: &str) -> Request<Body> {
    Request::post("/webmention")
        .header("content-type", "application/x-www-form-urlencoded")
        .header("accept", accept)
        .body(Body::from(body.to_string()))
        .unwrap()
}

async fn text(res: axum::response::Response) -> String {
    String::from_utf8(axum::body::to_bytes(res.into_body(), 1 << 20).await.unwrap().to_vec()).unwrap()
}

#[tokio::test]
async fn accepts_valid_webmention_and_queues_it() {
    let (store, app) = setup();
    let res = app
        .oneshot(form("source=https%3A%2F%2Fa.example%2F1&target=https%3A%2F%2Fwww.stephanhagemann.com%2Fposts%2Fx", "*/*"))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::ACCEPTED);
    let due = store.due("9999-01-01T00:00:00Z", 10).unwrap();
    assert_eq!(due.len(), 1);
    assert_eq!(due[0].source, "https://a.example/1");
}

#[tokio::test]
async fn rejects_bad_requests() {
    for body in [
        "source=ftp%3A%2F%2Fa%2F1&target=https%3A%2F%2Fstephanhagemann.com%2F",
        "source=https%3A%2F%2Fa.example%2F1&target=https%3A%2F%2Fother.example%2F",
        "source=https%3A%2F%2Fstephanhagemann.com%2F&target=https%3A%2F%2Fstephanhagemann.com%2F",
        "target=https%3A%2F%2Fstephanhagemann.com%2F",
        "source=not%20a%20url&target=https%3A%2F%2Fstephanhagemann.com%2F",
    ] {
        let (store, app) = setup();
        let res = app.oneshot(form(body, "*/*")).await.unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST, "{body}");
        assert!(store.due("9999-01-01T00:00:00Z", 10).unwrap().is_empty());
    }
}

#[tokio::test]
async fn browser_form_gets_a_page_linking_back() {
    let (_, app) = setup();
    let res = app
        // The post page's Rails form also sends authenticity_token and commit.
        .oneshot(form("authenticity_token=abc&source=https%3A%2F%2Fa.example%2F1\
                       &target=https%3A%2F%2Fwww.stephanhagemann.com%2Fposts%2Fx&commit=Send+Webmention",
                      "text/html,application/xhtml+xml"))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::ACCEPTED);
    assert!(res.headers()["content-type"].to_str().unwrap().starts_with("text/html"));
    let body = text(res).await;
    assert!(body.contains(r#"href="https://www.stephanhagemann.com/posts/x""#), "{body}");
}

#[tokio::test]
async fn lists_only_verified_with_html_or_entry_and_avatar_url() {
    let (store, app) = setup();
    store.import(5, "https://a/old", "https://stephanhagemann.com/p", "2026-01-01T00:00:00Z",
                 r#"{"type":"entry"}"#, Some("abc")).unwrap();
    let id = store.enqueue("https://a/new", "https://stephanhagemann.com/p", "2026-02-01T00:00:00Z").unwrap();
    let gen = store.get_mention(id).unwrap().unwrap().generation;
    store.mark_verified(id, gen, "<p>hi</p>", None, "2026-02-01T00:00:05Z").unwrap();
    store.enqueue("https://a/pending", "https://stephanhagemann.com/p", "2026-03-01T00:00:00Z").unwrap();

    let res = app.oneshot(Request::get("/webmentions").body(Body::empty()).unwrap()).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let json: serde_json::Value = serde_json::from_str(&text(res).await).unwrap();
    let items = json.as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["id"], id);
    assert_eq!(items[0]["html"], "<p>hi</p>");
    assert!(items[0].get("entry").is_none());
    assert!(items[0]["avatar"].is_null());
    assert_eq!(items[0]["updated"], "2026-02-01T00:00:05Z");
    assert_eq!(items[1]["entry"]["type"], "entry");
    assert!(items[1].get("html").is_none());
    assert_eq!(items[1]["avatar"], "https://webmentions.example/avatars/abc");
    assert_eq!(items[1]["received"], "2026-01-01T00:00:00Z");
}

#[tokio::test]
async fn serves_stored_avatars_with_long_cache() {
    let (store, app) = setup();
    store.put_avatar("abc", "https://x/a.png", "image/png", &[137, 80], "2026-01-01T00:00:00Z").unwrap();
    let res = app.clone().oneshot(Request::get("/avatars/abc").body(Body::empty()).unwrap()).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers()["content-type"], "image/png");
    assert_eq!(res.headers()["cache-control"], "public, max-age=31536000, immutable");
    let etag = res.headers()["etag"].to_str().unwrap().to_string();
    assert!(etag.starts_with('"') && etag.ends_with('"'));
    let again = Request::get("/avatars/abc").header("if-none-match", &etag).body(Body::empty()).unwrap();
    let res = app.clone().oneshot(again).await.unwrap();
    assert_eq!(res.status(), StatusCode::NOT_MODIFIED);
    assert_eq!(res.headers()["etag"], etag.as_str());
    let stale = Request::get("/avatars/abc").header("if-none-match", "\"other\"").body(Body::empty()).unwrap();
    assert_eq!(app.clone().oneshot(stale).await.unwrap().status(), StatusCode::OK);
    let res = app.oneshot(Request::get("/avatars/nope").body(Body::empty()).unwrap()).await.unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn rejects_overlong_urls_and_bodies() {
    let (store, app) = setup();
    let long = format!("source=https%3A%2F%2Fa.example%2F{}&target=https%3A%2F%2Fstephanhagemann.com%2F", "a".repeat(3000));
    let res = app.clone().oneshot(form(&long, "*/*")).await.unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);

    let huge = format!("source=https%3A%2F%2Fa.example%2F1&target=https%3A%2F%2Fstephanhagemann.com%2F&pad={}", "x".repeat(20_000));
    let res = app.oneshot(form(&huge, "*/*")).await.unwrap();
    assert_eq!(res.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert!(store.due("9999-01-01T00:00:00Z", 10).unwrap().is_empty());
}

#[tokio::test]
async fn site_hosts_decide_which_targets_are_accepted() {
    let store = Arc::new(Store::open(":memory:").unwrap());
    let app = app(AppState {
        store,
        vapid_public_key: "K".into(),
        allowed_origin: "https://example.org".into(),
        public_url: "https://webmentions.example".into(),
        site_hosts: vec!["example.org".into(), "www.example.org".into()],
        limits: Default::default(),
    })
    .unwrap();
    let res = app.clone()
        .oneshot(form("source=https%3A%2F%2Fa.example%2F1&target=https%3A%2F%2Fwww.example.org%2Fposts%2Fx", "*/*"))
        .await.unwrap();
    assert_eq!(res.status(), StatusCode::ACCEPTED);
    for target in ["https%3A%2F%2Fexample.org.evil.test%2F", "https%3A%2F%2Fstephanhagemann.com%2F"] {
        let res = app.clone()
            .oneshot(form(&format!("source=https%3A%2F%2Fa.example%2F1&target={target}"), "*/*"))
            .await.unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST, "{target}");
        assert_eq!(text(res).await, "target is not on this site");
    }
}

#[tokio::test]
async fn cursor_preserves_ties_filters_and_shape() {
    let (store, app) = setup();
    for id in 1..=103 {
        let target = if id % 2 == 0 { "https://site/even?a&b" } else { "https://site/odd" };
        store.import(id, &format!("https://source/{id}"), target, "2026-01-01T00:00:00Z",
            &format!(r#"{{"wm-id":{id}}}"#), None).unwrap();
    }
    let get = |path: &str| app.clone().oneshot(Request::get(path).body(Body::empty()).unwrap());
    let first = get("/webmentions").await.unwrap();
    let link = first.headers()["link"].to_str().unwrap().to_owned();
    let rows: Vec<serde_json::Value> = serde_json::from_str(&text(first).await).unwrap();
    assert_eq!(rows.len(), 100);
    assert_eq!(rows[99]["id"], 4);
    store.import(104, "https://source/new", "https://site/odd", "2026-01-02T00:00:00Z", "{}", None).unwrap();
    let last = get(&format!("/webmentions{}", link[1..].split('>').next().unwrap())).await.unwrap();
    assert!(last.headers().get("link").is_none());
    let rows: Vec<serde_json::Value> = serde_json::from_str(&text(last).await).unwrap();
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0]["id"], 3);

    let page = get("/webmentions?target=https%3A%2F%2Fsite%2Feven%3Fa%26b&format=jf2&limit=1").await.unwrap();
    let link = page.headers()["link"].to_str().unwrap();
    let second = get(&format!("/webmentions{}", link[1..].split('>').next().unwrap())).await.unwrap();
    let json: serde_json::Value = serde_json::from_str(&text(second).await).unwrap();
    assert_eq!(json, serde_json::json!({"children":[{"wm-id":100}]}));
    for query in ["limit=0", "limit=501", "cursor=bad"] {
        assert_eq!(get(&format!("/webmentions?{query}")).await.unwrap().status(), StatusCode::BAD_REQUEST);
    }
}

#[tokio::test]
async fn large_pages_stop_before_the_byte_budget_and_resume() {
    let (store, app) = setup();
    let now = "2026-01-01T00:00:00Z";
    for i in 0..9 {
        let id = store.enqueue(&format!("https://a/{i}"), "https://site/p", now).unwrap();
        let generation = store.get_mention(id).unwrap().unwrap().generation;
        store.mark_verified(id, generation, &"x".repeat(1 << 20), None, now).unwrap();
    }
    let get = |path: &str| app.clone().oneshot(Request::get(path).body(Body::empty()).unwrap());
    let first = get("/webmentions").await.unwrap();
    let link = first.headers()["link"].to_str().unwrap().to_owned();
    let data = axum::body::to_bytes(first.into_body(), 8 << 20).await.unwrap();
    assert_eq!(serde_json::from_slice::<Vec<serde_json::Value>>(&data).unwrap().len(), 7);
    let last = get(&format!("/webmentions{}", link[1..].split('>').next().unwrap())).await.unwrap();
    assert!(last.headers().get("link").is_none());
    let data = axum::body::to_bytes(last.into_body(), 8 << 20).await.unwrap();
    assert_eq!(serde_json::from_slice::<Vec<serde_json::Value>>(&data).unwrap().len(), 2);
}
