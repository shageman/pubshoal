use axum::{routing::get, Router};
use webmentions::{fetch::Fetcher, import, store::Store};

async fn avatar_server() -> String {
    let app = Router::new()
        .route("/ok.jpg", get(|| async { ([("content-type", "image/jpeg")], vec![255u8, 216]) }))
        .route("/gone.jpg", get(|| async { axum::http::StatusCode::NOT_FOUND }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
    format!("http://{addr}")
}

fn cache(base: &str) -> String {
    serde_json::json!({
        "lastFetched": "2026-09-28T16:30:27.911Z",
        "children": [
            {"type": "entry", "wm-id": 2004263, "wm-source": "https://ap.brid.gy/a",
             "wm-target": "https://stephanhagemann.com/posts/p/", "wm-received": "2026-06-23T04:27:05Z",
             "wm-property": "like-of", "author": {"type": "card", "name": "James", "photo": format!("{base}/ok.jpg")}},
            {"type": "entry", "wm-id": 1940376, "wm-source": "https://ap.brid.gy/b",
             "wm-target": "https://stephanhagemann.com/", "wm-received": "2025-09-17T03:32:34Z",
             "wm-property": "in-reply-to", "author": {"type": "card", "name": "Damian", "photo": format!("{base}/gone.jpg")}},
            {"type": "entry", "wm-id": 1, "wm-source": "https://x/c",
             "wm-target": "https://stephanhagemann.com/", "wm-received": "2021-01-01T00:00:00Z",
             "wm-property": "mention-of", "author": {"type": "card", "name": "", "photo": ""}}
        ]
    }).to_string()
}

#[tokio::test]
async fn imports_entries_and_rewrites_avatars() {
    let base = avatar_server().await;
    let store = Store::open(":memory:").unwrap();
    let f = Fetcher::new(true);
    let report = import::import_json(&store, &f, &cache(&base), "https://w.example").await.unwrap();
    assert_eq!((report.imported, report.skipped, report.avatars_missing), (3, 0, 1));

    let all = store.verified().unwrap();
    assert_eq!(all.iter().map(|m| m.id).collect::<Vec<_>>(), vec![2004263, 1940376, 1]);
    let like: serde_json::Value = serde_json::from_str(all[0].entry.as_ref().unwrap()).unwrap();
    let hash = all[0].avatar.clone().unwrap();
    assert_eq!(like["author"]["photo"], format!("https://w.example/avatars/{hash}"));
    assert_eq!(all[0].received_at, "2026-06-23T04:27:05Z");

    // A failed download must not keep pointing at the old avatar host.
    let reply: serde_json::Value = serde_json::from_str(all[1].entry.as_ref().unwrap()).unwrap();
    assert_eq!(reply["author"]["photo"], "");
    assert!(all[1].avatar.is_none());

    let again = import::import_json(&store, &f, &cache(&base), "https://w.example").await.unwrap();
    assert_eq!((again.imported, again.skipped), (0, 3));
}
