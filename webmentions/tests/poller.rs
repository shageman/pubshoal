use std::sync::Arc;
use webmentions::{poller, store::Store};

async fn spawn_feed(json: &'static str) -> String {
    let app = axum::Router::new().route("/feed.json",
        axum::routing::get(move || async move { ([("content-type","application/json")], json) }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    format!("http://{}/feed.json", addr)
}

#[tokio::test]
async fn first_cycle_is_silent_and_sets_baseline() {
    let json = r#"{"latestComment":"2026-06-26T10:00:00Z",
        "counts":{"total":1,"replies":1,"likes":4,"reposts":1,"mentions":0},
        "comments":[{"id":"1","author":"Alice","received":"2026-06-26T10:00:00Z",
                     "post":"P","url":"https://x/1"}]}"#;
    let url = spawn_feed(json).await;
    let store = Arc::new(Store::open(":memory:").unwrap());
    let client = reqwest::Client::new();
    let n = poller::run_once(&store, &client, &url, None, "https://x/webmentions/", None).await.unwrap();
    assert_eq!(n, 0, "first cycle must notify nothing");
    let st = store.get_state().unwrap().unwrap();
    assert_eq!(st.last_like_count, 4);
}

#[tokio::test]
async fn the_feed_request_carries_the_internal_token() {
    use std::sync::Mutex;
    let seen: Arc<Mutex<Vec<Option<String>>>> = Arc::new(Mutex::new(vec![]));
    let log = seen.clone();
    let app = axum::Router::new().route("/feed.json", axum::routing::get(move |headers: axum::http::HeaderMap| {
        let log = log.clone();
        async move {
            log.lock().unwrap().push(headers.get("authorization").and_then(|v| v.to_str().ok()).map(String::from));
            ([("content-type", "application/json")], r#"{"counts":{},"comments":[]}"#)
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/feed.json", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    let store = Arc::new(Store::open(":memory:").unwrap());
    let client = reqwest::Client::new();
    poller::run_once(&store, &client, &url, Some("s3cret"), "https://x/webmentions/", None).await.unwrap();
    poller::run_once(&store, &client, &url, None, "https://x/webmentions/", None).await.unwrap();
    assert_eq!(*seen.lock().unwrap(), vec![Some("Bearer s3cret".to_string()), None]);
}
