use axum::{extract::State, routing::{get, post}, Form, Router};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use webmentions::{fetch::Fetcher, outgoing, store::Store};

const SOURCE: &str = "https://stephanhagemann.com/posts/p";
const DAY: i64 = 24 * 60 * 60;

type Received = Arc<Mutex<Vec<HashMap<String, String>>>>;

/// /header advertises its endpoint in a Link header, /html in the page,
/// /none has none. The endpoint records every form it receives.
async fn target_server() -> (String, Received) {
    let received: Received = Arc::new(Mutex::new(Vec::new()));
    let app = Router::new()
        .route("/header", get(|| async { ([("link", "</endpoint>; rel=\"webmention\"")], "<p>hi</p>") }))
        .route("/html", get(|| async {
            ([("content-type", "text/html")], r#"<html><head><link rel="webmention" href="/endpoint"></head></html>"#)
        }))
        .route("/none", get(|| async { ([("content-type", "text/html")], "<p>no endpoint</p>") }))
        .route("/endpoint", post(|State(r): State<Received>, Form(f): Form<HashMap<String, String>>| async move {
            r.lock().unwrap().push(f);
            axum::http::StatusCode::ACCEPTED
        }))
        .with_state(received.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    (format!("http://{addr}"), received)
}

fn skip() -> Vec<String> {
    vec!["stephanhagemann.com".into(), "www.stephanhagemann.com".into()]
}

fn posts(base: &str) -> String {
    serde_json::json!([{
        "url": SOURCE,
        "html": format!(r#"<p><a href="{base}/header">a</a> <a href="{base}/none">c</a></p>"#),
        "in_reply_to": format!("{base}/html")
    }]).to_string()
}

/// A ledger with one unrelated entry, as after the import.
fn store() -> Store {
    let store = Store::open(":memory:").unwrap();
    store.import_outgoing("https://stephanhagemann.com/posts/old", "https://x.example/", true, 0, "ok").unwrap();
    store
}

#[tokio::test]
async fn sends_each_target_once_and_retries_failures_after_the_cooldown() {
    let (base, received) = target_server().await;
    let store = store();
    let f = Fetcher::new(true);
    let now = 1_800_000_000;

    let r = outgoing::run_once(&store, &f, &posts(&base), now, &skip()).await.unwrap();
    assert_eq!((r.sent, r.failed, r.settled), (2, 1, 0));
    let mut got: Vec<_> = received.lock().unwrap().iter().map(|m| (m["source"].clone(), m["target"].clone())).collect();
    got.sort();
    assert_eq!(got, vec![(SOURCE.to_string(), format!("{base}/header")), (SOURCE.to_string(), format!("{base}/html"))]);
    assert_eq!(store.outgoing(SOURCE, &format!("{base}/none")).unwrap(), Some((false, now)));

    // Nothing is sent again, and the failure waits out its cooldown.
    let r = outgoing::run_once(&store, &f, &posts(&base), now + DAY, &skip()).await.unwrap();
    assert_eq!((r.sent, r.failed, r.settled), (0, 0, 3));
    let r = outgoing::run_once(&store, &f, &posts(&base), now + 31 * DAY, &skip()).await.unwrap();
    assert_eq!((r.sent, r.failed, r.settled), (0, 1, 2));
    assert_eq!(received.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn imported_targets_are_not_sent_again() {
    let (base, received) = target_server().await;
    let store = store();
    let ledger = serde_json::json!({
        format!("{SOURCE}/index.html"): [
            {"attempted": 1, "target": format!("{base}/header"), "success": true, "message": "ok"},
            {"attempted": 1, "target": format!("{base}/html"), "success": true, "message": "ok"},
            {"attempted": 1_800_000_000 - DAY, "target": format!("{base}/none"), "success": false, "message": "none"}
        ]
    }).to_string();
    outgoing::import_ledger(&store, &ledger).unwrap();
    let r = outgoing::run_once(&store, &Fetcher::new(true), &posts(&base), 1_800_000_000, &skip()).await.unwrap();
    assert_eq!((r.sent, r.failed, r.settled), (0, 0, 3));
    assert!(received.lock().unwrap().is_empty());
}

#[tokio::test]
async fn sends_nothing_without_a_ledger() {
    let (base, received) = target_server().await;
    let store = Store::open(":memory:").unwrap();
    let err = outgoing::run_once(&store, &Fetcher::new(true), &posts(&base), 1_800_000_000, &skip()).await.unwrap_err();
    assert!(err.to_string().contains("ledger is empty"), "{err}");
    assert!(received.lock().unwrap().is_empty());
}

#[tokio::test]
async fn production_fetcher_never_sends_to_private_addresses() {
    let (base, received) = target_server().await;
    let r = outgoing::run_once(&store(), &Fetcher::new(false), &posts(&base), 1_800_000_000, &skip()).await.unwrap();
    assert_eq!((r.sent, r.failed), (0, 3));
    assert!(received.lock().unwrap().is_empty());
}

#[tokio::test]
async fn links_to_skip_hosts_are_not_sent() {
    let (base, received) = target_server().await;
    let posts = serde_json::json!([{
        "url": SOURCE,
        "html": format!(r#"<p><a href="{base}/header">a</a> <a href="http://127.0.0.1:1/skipped">s</a></p>"#),
    }]).to_string();
    let mut hosts = skip();
    hosts.push("127.0.0.1".into());
    let r = outgoing::run_once(&store(), &Fetcher::new(true), &posts, 1_800_000_000, &hosts).await.unwrap();
    // 127.0.0.1 is skipped for both links (same host as the test server).
    assert_eq!((r.sent, r.failed), (0, 0));
    assert!(received.lock().unwrap().is_empty());
    let r = outgoing::run_once(&store(), &Fetcher::new(true), &posts, 1_800_000_000, &skip()).await.unwrap();
    assert_eq!(r.sent, 1);
}


use axum::{http::{HeaderMap, StatusCode}, response::IntoResponse};
use webmentions::config::Config;

fn site_config(site_files: &str, token: Option<&str>) -> Config {
    Config {
        vapid_private_key: String::new(), vapid_public_key: String::new(), vapid_subject: String::new(),
        feed_url: String::new(), webmentions_url: String::new(), poll_interval_secs: 900,
        allowed_origin: String::new(), db_path: String::new(), listen_addr: String::new(),
        public_url: String::new(), internal_token: None, internal_listen_addr: String::new(),
        site_files: site_files.to_string(), site_files_token: token.map(String::from),
        outgoing_interval_secs: 900, site_hosts: vec![], skip_hosts: vec![],
        webmention_rate_per_minute: 300, webmention_queue_limit: 1000,
    }
}

#[tokio::test]
async fn load_site_file_sends_the_bearer_token_and_errors_on_401() {
    let app = Router::new().route("/federation/posts.json", get(|headers: HeaderMap| async move {
        if headers.get("authorization").and_then(|v| v.to_str().ok()) == Some("Bearer s3cret") {
            ("[]").into_response()
        } else {
            StatusCode::UNAUTHORIZED.into_response()
        }
    })).route("/federation/big.json", get(|| async { "x".repeat(21 * 1024 * 1024) }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    let base = format!("http://{addr}/federation");
    let client = outgoing::site_files_client();

    let ok = outgoing::load_site_file(&site_config(&base, Some("s3cret")), &client, "posts.json").await.unwrap();
    assert_eq!(ok, "[]");
    assert!(outgoing::load_site_file(&site_config(&base, Some("wrong")), &client, "posts.json").await.is_err());
    assert!(outgoing::load_site_file(&site_config(&base, None), &client, "posts.json").await.is_err());
    assert!(outgoing::load_site_file(&site_config(&base, Some("s3cret")), &client, "big.json").await.is_err());
}

#[tokio::test]
async fn load_site_file_reads_from_a_directory() {
    let dir = std::env::temp_dir().join(format!("site-files-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("posts.json"), "[1]").unwrap();
    let client = outgoing::site_files_client();
    let got = outgoing::load_site_file(&site_config(dir.to_str().unwrap(), None), &client, "posts.json").await.unwrap();
    assert_eq!(got, "[1]");
    assert!(outgoing::load_site_file(&site_config(dir.to_str().unwrap(), None), &client, "nope.json").await.is_err());
}

#[tokio::test]
async fn load_site_file_does_not_follow_redirects() {
    let hits = Arc::new(Mutex::new(0u32));
    let h = hits.clone();
    let target = Router::new().route("/stolen", get(move || { let h = h.clone(); async move { *h.lock().unwrap() += 1; "[]" } }));
    let tl = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let taddr = tl.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(tl, target).await.unwrap(); });
    let location = format!("http://{taddr}/stolen");
    let app = Router::new().route("/federation/posts.json", get(move || {
        let location = location.clone();
        async move { (StatusCode::FOUND, [("location", location)]).into_response() }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    let client = outgoing::site_files_client();
    let cfg = site_config(&format!("http://{addr}/federation"), Some("s3cret"));
    assert!(outgoing::load_site_file(&cfg, &client, "posts.json").await.is_err());
    assert_eq!(*hits.lock().unwrap(), 0);
}

#[tokio::test]
async fn load_site_file_names_the_path_it_cannot_read() {
    let cfg = site_config("/nonexistent-site-files", None);
    let err = format!("{:#}", outgoing::load_site_file(&cfg, &outgoing::site_files_client(), "posts.json").await.unwrap_err());
    assert!(err.contains("/nonexistent-site-files/posts.json"), "{err}");
}
