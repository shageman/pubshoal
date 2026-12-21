use axum::body::Body;
use axum::http::{Request, StatusCode};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tower::ServiceExt;

use webmentions::fetch::Fetcher;
use webmentions::http::{app, AppState};
use webmentions::internal::{router, InternalState};
use webmentions::limits::{Limits, RateLimiter};
use webmentions::mentions::Enqueued;
use webmentions::store::Store;

const TOKEN: &str = "s3cret";
const FAR: &str = "9999-01-01T00:00:00Z";
const T0: &str = "2026-10-02T10:00:00Z";

fn setup(limits: Limits) -> (Arc<Store>, axum::Router) {
    let store = Arc::new(Store::open(":memory:").unwrap());
    (store.clone(), public(store, limits))
}

fn public(store: Arc<Store>, limits: Limits) -> axum::Router {
    app(AppState {
        store,
        vapid_public_key: "K".into(),
        allowed_origin: "https://stephanhagemann.com".into(),
        public_url: "https://webmentions.example".into(),
        site_hosts: vec!["stephanhagemann.com".into()],
        limits: Arc::new(limits),
    })
    .unwrap()
}

/// `per_minute` sustained with a bucket of `burst`, and a queue of `queue`.
fn limits(per_minute: u32, burst: u32, queue: usize) -> Limits {
    Limits::with_rate(RateLimiter::new(per_minute, burst, Instant::now()), queue)
}

fn submit(n: impl std::fmt::Display) -> Request<Body> {
    Request::post("/webmention")
        .header("content-type", "application/x-www-form-urlencoded")
        .body(Body::from(format!(
            "source=https%3A%2F%2Fa.example%2F{n}&target=https%3A%2F%2Fstephanhagemann.com%2Fposts%2Fx"
        )))
        .unwrap()
}

fn retry_after(res: &axum::response::Response) -> u64 {
    res.headers()["retry-after"].to_str().unwrap().parse().unwrap()
}

fn get(path: &str) -> Request<Body> {
    Request::get(path).body(Body::empty()).unwrap()
}

#[tokio::test]
async fn submissions_below_and_at_the_limit_pass_and_above_it_get_429() {
    // One a minute after a burst of three: no refill during the test.
    let (store, app) = setup(limits(1, 3, 1000));
    for n in 0..3 {
        assert_eq!(app.clone().oneshot(submit(n)).await.unwrap().status(), StatusCode::ACCEPTED, "{n}");
    }
    let res = app.clone().oneshot(submit(3)).await.unwrap();
    assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
    let secs = retry_after(&res);
    assert!((59..=60).contains(&secs), "{secs}");
    assert_eq!(store.queued_count().unwrap(), 3, "nothing written for the refused one");
}

#[tokio::test]
async fn invalid_submissions_spend_tokens_too() {
    let (store, app) = setup(limits(1, 1, 1000));
    let bad = Request::post("/webmention")
        .header("content-type", "application/x-www-form-urlencoded")
        .body(Body::from("source=nope")).unwrap();
    assert_eq!(app.clone().oneshot(bad).await.unwrap().status(), StatusCode::BAD_REQUEST);
    assert_eq!(app.oneshot(submit(1)).await.unwrap().status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(store.queued_count().unwrap(), 0);
}

#[tokio::test]
async fn tokens_come_back_at_the_configured_rate() {
    // 6000 a minute is one token every 10 ms; a burst of one.
    let (_, app) = setup(limits(6000, 1, 1000));
    assert_eq!(app.clone().oneshot(submit(1)).await.unwrap().status(), StatusCode::ACCEPTED);
    let res = app.clone().oneshot(submit(2)).await.unwrap();
    assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(retry_after(&res), 1, "a short wait rounds up to one second");
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert_eq!(app.oneshot(submit(2)).await.unwrap().status(), StatusCode::ACCEPTED);
}

#[tokio::test]
async fn read_routes_are_not_limited() {
    let (store, app) = setup(limits(1, 1, 1));
    store.put_avatar("abc", "https://x/a.png", "image/png", &[137, 80], T0).unwrap();
    assert_eq!(app.clone().oneshot(submit(1)).await.unwrap().status(), StatusCode::ACCEPTED);
    assert_eq!(app.clone().oneshot(submit(2)).await.unwrap().status(), StatusCode::TOO_MANY_REQUESTS);
    for _ in 0..5 {
        for path in ["/webmentions", "/webmentions?format=jf2", "/healthz", "/vapid-public-key", "/avatars/abc"] {
            assert_eq!(app.clone().oneshot(get(path)).await.unwrap().status(), StatusCode::OK, "{path}");
        }
    }
}

#[tokio::test]
async fn a_full_queue_answers_503_until_work_finishes() {
    let (store, app) = setup(limits(1000, 1000, 2));
    for n in 0..2 {
        assert_eq!(app.clone().oneshot(submit(n)).await.unwrap().status(), StatusCode::ACCEPTED);
    }
    let res = app.clone().oneshot(submit(2)).await.unwrap();
    assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(retry_after(&res), 300);
    assert_eq!(store.queued_count().unwrap(), 2);

    // Re-sending a waiting pair at capacity is accepted and takes no room.
    for _ in 0..3 {
        assert_eq!(app.clone().oneshot(submit(0)).await.unwrap().status(), StatusCode::ACCEPTED);
    }
    assert_eq!(store.queued_count().unwrap(), 2);

    // The worker finishes one: room for one more.
    let done = store.due(FAR, 1).unwrap().remove(0);
    store.mark_verified(done.id, done.generation, "<p>", None, T0).unwrap();
    assert_eq!(app.clone().oneshot(submit(2)).await.unwrap().status(), StatusCode::ACCEPTED);
    assert_eq!(app.oneshot(submit(3)).await.unwrap().status(), StatusCode::SERVICE_UNAVAILABLE);
}

#[tokio::test]
async fn history_takes_no_room_but_a_recheck_does() {
    let (store, app) = setup(limits(1000, 1000, 1));
    // Hundreds of stored interactions, imported, verified and internal.
    for n in 0..200 {
        assert!(store.import(n + 1, &format!("https://old.example/{n}"), "https://stephanhagemann.com/p", T0, "{}", None).unwrap());
    }
    for n in 0..200 {
        store.upsert_interaction(&format!("https://ap.example/{n}"), "https://stephanhagemann.com/p", T0).unwrap();
    }
    let id = store.enqueue("https://a.example/v", "https://stephanhagemann.com/posts/x", T0).unwrap();
    let g = store.get_mention(id).unwrap().unwrap().generation;
    store.mark_verified(id, g, "<p>", None, T0).unwrap();
    assert_eq!(store.queued_count().unwrap(), 0);

    assert_eq!(app.clone().oneshot(submit("new")).await.unwrap().status(), StatusCode::ACCEPTED);
    // Re-checking the verified mention is new work: refused while full, and
    // it stays listed as it was.
    assert_eq!(app.clone().oneshot(submit("v")).await.unwrap().status(), StatusCode::SERVICE_UNAVAILABLE);
    let m = store.get_mention(id).unwrap().unwrap();
    assert_eq!((m.status.as_str(), m.generation), ("verified", g));
    assert_eq!(store.verified().unwrap().len(), 401);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_submissions_respect_the_rate() {
    let (store, app) = setup(limits(1, 20, 1000));
    let tasks: Vec<_> = (0..60).map(|n| tokio::spawn(app.clone().oneshot(submit(n)))).collect();
    let mut codes = Vec::new();
    for t in tasks {
        codes.push(t.await.unwrap().unwrap().status());
    }
    assert_eq!(codes.iter().filter(|c| **c == StatusCode::ACCEPTED).count(), 20);
    assert_eq!(codes.iter().filter(|c| **c == StatusCode::TOO_MANY_REQUESTS).count(), 40);
    assert_eq!(store.queued_count().unwrap(), 20);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_submissions_respect_the_queue_limit() {
    let (store, app) = setup(limits(10_000, 10_000, 10));
    // 40 distinct pairs and 20 re-sends of one pair, all at once.
    let tasks: Vec<_> = (0..60)
        .map(|n| tokio::spawn(app.clone().oneshot(submit(if n < 40 { n } else { 0 }))))
        .collect();
    let mut codes = Vec::new();
    for t in tasks {
        codes.push(t.await.unwrap().unwrap().status());
    }
    assert_eq!(store.queued_count().unwrap(), 10);
    let accepted = codes.iter().filter(|c| **c == StatusCode::ACCEPTED).count();
    let full = codes.iter().filter(|c| **c == StatusCode::SERVICE_UNAVAILABLE).count();
    assert_eq!(accepted + full, 60);
    // Ten distinct pairs got in; each re-send of pair 0 was accepted if pair 0
    // was already waiting when it arrived.
    assert!((30..=50).contains(&full), "{full}");
}

fn interaction() -> serde_json::Value {
    serde_json::json!({
        "type": "reply",
        "target": "https://stephanhagemann.com/posts/p",
        "url": "https://ruby.social/@a/1",
        "author": {"name": "A", "url": "https://ruby.social/@a", "photo": null},
        "content": {"html": "<p>Hi</p>", "text": "Hi"},
        "published": "2026-10-03T10:00:00+00:00"
    })
}

#[tokio::test]
async fn internal_interactions_ignore_both_limits() {
    let (store, app) = setup(limits(1, 1, 1));
    assert_eq!(app.clone().oneshot(submit(1)).await.unwrap().status(), StatusCode::ACCEPTED);
    assert_eq!(app.clone().oneshot(submit(2)).await.unwrap().status(), StatusCode::TOO_MANY_REQUESTS);
    let internal = router(InternalState {
        store: store.clone(),
        fetcher: Fetcher::new(true),
        token: TOKEN.into(),
        public_url: "https://webmentions.example".into(),
        site_hosts: vec!["stephanhagemann.com".into()],
    });
    for n in 0..5 {
        let put = Request::put(format!("/interactions/https%3A%2F%2Fruby.social%2F%40a%2F{n}"))
            .header("content-type", "application/json")
            .header("authorization", format!("Bearer {TOKEN}"))
            .body(Body::from(interaction().to_string()))
            .unwrap();
        assert_eq!(internal.clone().oneshot(put).await.unwrap().status(), StatusCode::NO_CONTENT);
    }
    let del = Request::delete("/interactions/https%3A%2F%2Fruby.social%2F%40a%2F0")
        .header("authorization", format!("Bearer {TOKEN}"))
        .body(Body::empty())
        .unwrap();
    assert_eq!(internal.oneshot(del).await.unwrap().status(), StatusCode::NO_CONTENT);
    assert_eq!(store.verified().unwrap().len(), 4);
    assert_eq!(store.queued_count().unwrap(), 1, "interactions never queue");
}

#[test]
fn an_existing_database_keeps_its_rows_and_counts_only_waiting_ones() {
    let path = std::env::temp_dir().join(format!(
        "webmentions-compat-{}-{}.db",
        std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
    ));
    // A database as the previous release left it: the same schema, history,
    // two waiting rows (one in backoff) and a tombstone.
    {
        let first = Store::open(path.to_str().unwrap()).unwrap();
        drop(first);
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute_batch(
            "INSERT INTO mentions (id, source, target, status, queued, generation, received_at, html, attempts, next_attempt_at)
             VALUES (1, 'https://a/1', 'https://t/p', 'verified', 0, 3, '2025-01-01T00:00:00Z', '<p>', 0, NULL),
                    (2, 'https://a/2', 'https://t/p', 'failed',   0, 1, '2025-01-02T00:00:00Z', NULL, 4, NULL),
                    (3, 'https://a/3', 'https://t/p', 'pending',  1, 1, '2025-01-03T00:00:00Z', NULL, 0, '2025-01-03T00:00:00Z'),
                    (4, 'https://a/4', 'https://t/p', 'verified', 1, 5, '2025-01-04T00:00:00Z', '<p>', 2, '2030-01-01T00:00:00Z');
             INSERT INTO interaction_tombstones (key, deleted_at) VALUES ('https://ap/x', '2025-01-05T00:00:00Z');",
        )
        .unwrap();
    }
    let store = Store::open(path.to_str().unwrap()).unwrap();
    assert_eq!(store.queued_count().unwrap(), 2);
    assert_eq!(store.verified().unwrap().len(), 2);
    assert_eq!(store.enqueue_within("https://a/5", "https://t/p", T0, 2).unwrap(), Enqueued::Full);
    assert_eq!(store.enqueue_within("https://a/4", "https://t/p", T0, 2).unwrap(), Enqueued::Merged(4));
    let m = store.get_mention(4).unwrap().unwrap();
    assert_eq!((m.attempts, m.generation), (2, 6), "backoff kept, generation bumped");
    assert!(matches!(store.enqueue_within("https://a/5", "https://t/p", T0, 3).unwrap(), Enqueued::Added(_)));
    drop(store);
    std::fs::remove_file(&path).unwrap();
}
