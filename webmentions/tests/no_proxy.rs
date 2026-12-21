// Its own test binary: it sets proxy variables for the whole process, which
// would leak into tests running beside it.

use axum::routing::{get, post};
use url::Url;
use webmentions::fetch::Fetcher;

/// A proxy would get the request and connect on its own, skipping the
/// fetcher's address checks and pinned addresses: the fetcher ignores the
/// proxy variables.
#[tokio::test]
async fn fetches_ignore_proxy_variables() {
    // Nothing listens on port 1: a request sent to this proxy fails.
    for var in ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"] {
        std::env::set_var(var, "http://127.0.0.1:1");
    }
    std::env::remove_var("NO_PROXY");
    std::env::remove_var("no_proxy");

    let app = axum::Router::new().route("/", get(|| async { "direct" })).route("/form", post(|| async { "posted" }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await });

    let f = Fetcher::new(true);
    let got = f.get(&Url::parse(&format!("{base}/")).unwrap(), 1000).await.expect("get went to the proxy");
    assert_eq!(got.body, b"direct");
    let (status, body) = f.post_form(&Url::parse(&format!("{base}/form")).unwrap(), &[("a", "b")], 1000).await.expect("post went to the proxy");
    assert_eq!((status, body.as_str()), (200, "posted"));
}
