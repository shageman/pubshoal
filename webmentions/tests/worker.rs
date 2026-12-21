use axum::{http::StatusCode, routing::get, Router};
use chrono::{Duration, TimeZone, Utc};
use std::sync::{Arc, Mutex};
use webmentions::{fetch::Fetcher, mentions::timestamp, store::Store, worker};

const TARGET: &str = "https://stephanhagemann.com/posts/x/";

/// A source server whose response for /page can be changed between runs.
async fn source_server(resp: Arc<Mutex<(u16, String)>>) -> String {
    let app = Router::new()
        .route("/page", get(move || {
            let r = resp.clone();
            async move {
                let (code, body) = r.lock().unwrap().clone();
                (StatusCode::from_u16(code).unwrap(), [("content-type", "text/html")], body)
            }
        }))
        .route("/me.png", get(|| async { ([("content-type", "image/png")], vec![137u8, 80, 78, 71]) }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    format!("http://{addr}")
}

fn reply(base: &str) -> String {
    format!(r#"<div class="h-entry"><span class="p-author h-card"><img class="u-photo" src="{base}/me.png"></span>
               <p class="e-content">Nice</p><a class="u-in-reply-to" href="{TARGET}"></a></div>"#)
}

fn t0() -> chrono::DateTime<Utc> { Utc.with_ymd_and_hms(2026, 10, 2, 10, 0, 0).unwrap() }

#[tokio::test]
async fn verifies_stores_html_and_avatar() {
    let resp = Arc::new(Mutex::new((200, String::new())));
    let base = source_server(resp.clone()).await;
    *resp.lock().unwrap() = (200, reply(&base));
    let store = Store::open(":memory:").unwrap();
    let id = store.enqueue(&format!("{base}/page"), TARGET, &timestamp(t0())).unwrap();

    assert_eq!(worker::run_once(&store, &Fetcher::new(true), t0()).await.unwrap(), 1);
    let m = store.get_mention(id).unwrap().unwrap();
    assert_eq!(m.status, "verified");
    assert!(m.html.unwrap().contains("Nice"));
    let hash = m.avatar.expect("avatar stored");
    assert!(store.get_avatar(&hash).unwrap().is_some());
}

#[tokio::test]
async fn missing_link_and_410_delete() {
    let resp = Arc::new(Mutex::new((200, "<p>no link</p>".to_string())));
    let base = source_server(resp.clone()).await;
    let store = Store::open(":memory:").unwrap();
    let f = Fetcher::new(true);
    let id = store.enqueue(&format!("{base}/page"), TARGET, &timestamp(t0())).unwrap();
    worker::run_once(&store, &f, t0()).await.unwrap();
    assert_eq!(store.get_mention(id).unwrap().unwrap().status, "deleted");

    // A verified mention re-sent after its page is gone is deleted too.
    *resp.lock().unwrap() = (200, reply(&base));
    store.enqueue(&format!("{base}/page"), TARGET, &timestamp(t0())).unwrap();
    worker::run_once(&store, &f, t0()).await.unwrap();
    assert_eq!(store.get_mention(id).unwrap().unwrap().status, "verified");
    *resp.lock().unwrap() = (410, String::new());
    store.enqueue(&format!("{base}/page"), TARGET, &timestamp(t0())).unwrap();
    worker::run_once(&store, &f, t0()).await.unwrap();
    assert_eq!(store.get_mention(id).unwrap().unwrap().status, "deleted");
    assert!(store.verified().unwrap().is_empty());
}

#[tokio::test]
async fn resend_updates_html_but_keeps_id_and_received() {
    let resp = Arc::new(Mutex::new((200, String::new())));
    let base = source_server(resp.clone()).await;
    *resp.lock().unwrap() = (200, reply(&base));
    let store = Store::open(":memory:").unwrap();
    let f = Fetcher::new(true);
    let id = store.enqueue(&format!("{base}/page"), TARGET, &timestamp(t0())).unwrap();
    worker::run_once(&store, &f, t0()).await.unwrap();

    *resp.lock().unwrap() = (200, reply(&base).replace("Nice", "Edited"));
    let later = t0() + Duration::hours(1);
    assert_eq!(store.enqueue(&format!("{base}/page"), TARGET, &timestamp(later)).unwrap(), id);
    worker::run_once(&store, &f, later).await.unwrap();
    let m = store.get_mention(id).unwrap().unwrap();
    assert!(m.html.unwrap().contains("Edited"));
    assert_eq!(m.received_at, timestamp(t0()));
}

#[tokio::test]
async fn temporary_errors_retry_with_backoff_then_give_up() {
    let resp = Arc::new(Mutex::new((503, String::new())));
    let base = source_server(resp.clone()).await;
    let store = Store::open(":memory:").unwrap();
    let f = Fetcher::new(true);
    let id = store.enqueue(&format!("{base}/page"), TARGET, &timestamp(t0())).unwrap();

    let mut now = t0();
    for (n, wait) in worker::BACKOFF_SECS.iter().enumerate() {
        assert_eq!(worker::run_once(&store, &f, now).await.unwrap(), 1, "attempt {n}");
        let m = store.get_mention(id).unwrap().unwrap();
        assert_eq!(m.status, "pending");
        assert_eq!(m.attempts, n as i64 + 1);
        // Not due a second before the backoff ends.
        assert_eq!(worker::run_once(&store, &f, now + Duration::seconds(wait - 1)).await.unwrap(), 0);
        now = now + Duration::seconds(*wait);
    }
    worker::run_once(&store, &f, now).await.unwrap();
    assert_eq!(store.get_mention(id).unwrap().unwrap().status, "failed");
}

#[tokio::test]
async fn temporary_error_on_resend_keeps_verified_mention_listed() {
    let resp = Arc::new(Mutex::new((200, String::new())));
    let base = source_server(resp.clone()).await;
    *resp.lock().unwrap() = (200, reply(&base));
    let store = Store::open(":memory:").unwrap();
    let f = Fetcher::new(true);
    let id = store.enqueue(&format!("{base}/page"), TARGET, &timestamp(t0())).unwrap();
    worker::run_once(&store, &f, t0()).await.unwrap();

    *resp.lock().unwrap() = (503, String::new());
    store.enqueue(&format!("{base}/page"), TARGET, &timestamp(t0())).unwrap();
    let mut now = t0();
    for wait in worker::BACKOFF_SECS.iter().chain([0].iter()) {
        worker::run_once(&store, &f, now).await.unwrap();
        assert_eq!(store.verified().unwrap().len(), 1, "listed throughout");
        now = now + Duration::seconds(*wait);
    }
    let m = store.get_mention(id).unwrap().unwrap();
    assert_eq!(m.status, "verified");
    assert!(m.html.unwrap().contains("Nice"));
}

#[tokio::test]
async fn other_4xx_fails_and_blocked_source_fails() {
    let resp = Arc::new(Mutex::new((404, String::new())));
    let base = source_server(resp.clone()).await;
    let store = Store::open(":memory:").unwrap();
    let a = store.enqueue(&format!("{base}/page"), TARGET, &timestamp(t0())).unwrap();
    worker::run_once(&store, &Fetcher::new(true), t0()).await.unwrap();
    assert_eq!(store.get_mention(a).unwrap().unwrap().status, "failed");

    // A refused address is retried like any temporary failure, then fails.
    let b = store.enqueue(&format!("{base}/other"), TARGET, &timestamp(t0())).unwrap();
    let mut now = t0();
    for wait in worker::BACKOFF_SECS.iter().chain([0].iter()) {
        worker::run_once(&store, &Fetcher::new(false), now).await.unwrap();
        now = now + Duration::seconds(*wait);
    }
    assert_eq!(store.get_mention(b).unwrap().unwrap().status, "failed");
}

#[tokio::test]
async fn an_oversized_or_blocked_recheck_keeps_the_verified_mention() {
    let resp = Arc::new(Mutex::new((200, String::new())));
    let base = source_server(resp.clone()).await;
    *resp.lock().unwrap() = (200, reply(&base));
    let store = Store::open(":memory:").unwrap();
    let source = format!("{base}/page");
    let id = store.enqueue(&source, TARGET, &timestamp(t0())).unwrap();
    worker::run_once(&store, &Fetcher::new(true), t0()).await.unwrap();

    for (fetcher, body) in [
        (Fetcher::new(true), "x".repeat(worker::MAX_SOURCE_BYTES + 1)), // grown past 1 MB
        (Fetcher::new(false), reply(&base)),                            // address refused
    ] {
        *resp.lock().unwrap() = (200, body);
        store.enqueue(&source, TARGET, &timestamp(t0())).unwrap();
        let mut now = t0();
        for wait in worker::BACKOFF_SECS.iter().chain([0].iter()) {
            worker::run_once(&store, &fetcher, now).await.unwrap();
            now = now + Duration::seconds(*wait);
        }
        let m = store.get_mention(id).unwrap().unwrap();
        assert_eq!(m.status, "verified");
        assert!(m.html.unwrap().contains("Nice"));
        assert!(m.avatar.is_some());
    }
}

#[tokio::test]
async fn a_new_mention_that_stays_oversized_fails_after_retries() {
    let resp = Arc::new(Mutex::new((200, "x".repeat(worker::MAX_SOURCE_BYTES + 1))));
    let base = source_server(resp).await;
    let store = Store::open(":memory:").unwrap();
    let id = store.enqueue(&format!("{base}/page"), TARGET, &timestamp(t0())).unwrap();
    let f = Fetcher::new(true);
    worker::run_once(&store, &f, t0()).await.unwrap();
    assert_eq!(store.get_mention(id).unwrap().unwrap().status, "pending", "retried, not failed at once");
    let mut now = t0();
    for wait in worker::BACKOFF_SECS.iter() {
        now = now + Duration::seconds(*wait);
        worker::run_once(&store, &f, now).await.unwrap();
    }
    assert_eq!(store.get_mention(id).unwrap().unwrap().status, "failed");
}
