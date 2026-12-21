use axum::body::Body;
use axum::http::{Request, StatusCode};
use tower::ServiceExt; // oneshot
use std::sync::Arc;

use webmentions::http::{app, AppState};
use webmentions::store::Store;

fn test_app() -> axum::Router {
    let store = Arc::new(Store::open(":memory:").unwrap());
    app(AppState {
        store,
        vapid_public_key: "TESTPUBKEY".into(),
        allowed_origin: "https://stephanhagemann.com".into(),
        public_url: "https://webmentions.example".into(),
        site_hosts: vec!["stephanhagemann.com".into(), "www.stephanhagemann.com".into()],
        limits: Default::default(),
    }).unwrap()
}

#[tokio::test]
async fn vapid_public_key_is_served() {
    let res = test_app().oneshot(
        Request::get("/vapid-public-key").body(Body::empty()).unwrap()
    ).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(res.into_body(), 1024).await.unwrap();
    assert_eq!(&bytes[..], b"TESTPUBKEY");
}

#[tokio::test]
async fn subscribe_then_unsubscribe() {
    let store = Arc::new(Store::open(":memory:").unwrap());
    let app = webmentions::internal::router(webmentions::internal::InternalState {
        store: store.clone(),
        fetcher: webmentions::fetch::Fetcher::new(false),
        token: "test".into(),
        public_url: "https://webmentions.example".into(),
        site_hosts: vec!["example.org".into()],
    });
    for path in ["/subscribe", "/unsubscribe"] {
        let request = || Request::post(path).body(Body::empty()).unwrap();
        assert_eq!(test_app().oneshot(request()).await.unwrap().status(), StatusCode::NOT_FOUND);
        assert_eq!(app.clone().oneshot(request()).await.unwrap().status(), StatusCode::UNAUTHORIZED);
    }
    for endpoint in ["https://localhost/path", "http://fcm.googleapis.com/path",
                     "https://fcm.googleapis.com.example.org/path", "https://127.0.0.1/path"] {
        assert!(!webmentions::push::valid_endpoint(endpoint));
    }
    let body = r#"{"endpoint":"https://fcm.googleapis.com/abc","keys":{"p256dh":"p","auth":"a"}}"#;
    let res = app.clone().oneshot(
        Request::post("/subscribe")
            .header("authorization", "Bearer test")
            .header("content-type", "application/json")
            .body(Body::from(body)).unwrap()
    ).await.unwrap();
    assert_eq!(res.status(), StatusCode::NO_CONTENT);

    assert_eq!(store.all_subscriptions().unwrap().len(), 1);
    let res = app.oneshot(
        Request::post("/unsubscribe")
            .header("authorization", "Bearer test")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"endpoint":"https://fcm.googleapis.com/abc"}"#)).unwrap()
    ).await.unwrap();
    assert_eq!(res.status(), StatusCode::NO_CONTENT);
    assert!(store.all_subscriptions().unwrap().is_empty());
}

#[tokio::test]
async fn cors_allows_configured_origin_only() {
    // Matching origin → response carries access-control-allow-origin.
    let res = test_app().oneshot(
        Request::get("/vapid-public-key")
            .header("origin", "https://stephanhagemann.com")
            .body(Body::empty()).unwrap()
    ).await.unwrap();
    assert_eq!(res.headers().get("access-control-allow-origin").unwrap(), "https://stephanhagemann.com");

    // Non-matching origin → no access-control-allow-origin header.
    let res = test_app().oneshot(
        Request::get("/vapid-public-key")
            .header("origin", "https://evil.example")
            .body(Body::empty()).unwrap()
    ).await.unwrap();
    assert!(res.headers().get("access-control-allow-origin").is_none());
}
