use anyhow::Result;
use std::sync::Arc;
use webmentions::{avatars, config, fetch, http, import, internal, limits, outgoing, poller, push, store, worker};

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("import") => run_import(args.get(2).ok_or_else(|| anyhow::anyhow!("usage: webmentions import <file>"))?),
        Some("import-outgoing") => run_import_outgoing(
            args.get(2).ok_or_else(|| anyhow::anyhow!("usage: webmentions import-outgoing <file>"))?),
        _ => run_server(),
    }
}

fn run_import(path: &str) -> Result<()> {
    tracing_subscriber::fmt::init();
    let db = std::env::var("DB_PATH").unwrap_or_else(|_| "/data/webmentions.db".into());
    let public = std::env::var("PUBLIC_URL").map_err(|_| anyhow::anyhow!("missing required env var PUBLIC_URL"))?;
    let json = std::fs::read_to_string(path)?;
    let store = store::Store::open(&db)?;
    let report = tokio::runtime::Runtime::new()?
        .block_on(import::import_json(&store, &fetch::Fetcher::new(false).with_user_agent(config::user_agent(&public)), &json, &public))?;
    println!("imported {}, skipped {}, avatars missing {}", report.imported, report.skipped, report.avatars_missing);
    Ok(())
}

fn run_import_outgoing(path: &str) -> Result<()> {
    let db = std::env::var("DB_PATH").unwrap_or_else(|_| "/data/webmentions.db".into());
    let store = store::Store::open(&db)?;
    let report = outgoing::import_ledger(&store, &std::fs::read_to_string(path)?)?;
    println!("imported {}, skipped {}", report.imported, report.skipped);
    Ok(())
}

fn run_server() -> Result<()> {
    let rt = tokio::runtime::Runtime::new()?;
    rt.block_on(async {
        tracing_subscriber::fmt::init();
        let cfg = config::Config::from_env()?;
        let store = Arc::new(store::Store::open(&cfg.db_path)?);
        let shrinking = store.clone();
        tokio::task::spawn_blocking(move || {
            let n = avatars::shrink_stored(&shrinking);
            if n > 0 {
                tracing::info!("shrank {n} stored avatars");
            }
        });
        let fetcher = fetch::Fetcher::new(false).with_user_agent(config::user_agent(&cfg.public_url));
        let client = reqwest::Client::new();
        let sender = Arc::new(push::Sender::new(
            cfg.vapid_private_key.clone(), cfg.vapid_subject.clone())?);

        tokio::spawn(poller::run_forever(
            store.clone(), client, cfg.feed_url.clone(), cfg.internal_token.clone(), cfg.webmentions_url.clone(),
            sender, cfg.poll_interval_secs));
        tokio::spawn(worker::run_forever(store.clone(), fetcher.clone()));
        tokio::spawn(outgoing::run_forever(
            store.clone(), fetcher.clone(), cfg.clone()));

        let app = http::app(http::AppState {
            store: store.clone(),
            vapid_public_key: cfg.vapid_public_key.clone(),
            allowed_origin: cfg.allowed_origin.clone(),
            public_url: cfg.public_url.clone(),
            site_hosts: cfg.site_hosts.clone(),
            limits: Arc::new(limits::Limits::new(cfg.webmention_rate_per_minute, cfg.webmention_queue_limit)),
        })?;
        tracing::info!(
            "webmention limits: {} a minute, {} waiting for verification",
            cfg.webmention_rate_per_minute, cfg.webmention_queue_limit
        );
        let listener = tokio::net::TcpListener::bind(&cfg.listen_addr).await?;
        tracing::info!("listening on {}", cfg.listen_addr);
        if let Some(token) = cfg.internal_token.clone() {
            let internal = internal::router(internal::InternalState {
                store: store.clone(),
                fetcher: fetcher.clone(),
                token,
                public_url: cfg.public_url.clone(),
                site_hosts: cfg.site_hosts.clone(),
            });
            let internal_listener = tokio::net::TcpListener::bind(&cfg.internal_listen_addr).await?;
            tracing::info!("internal API on {}", cfg.internal_listen_addr);
            tokio::spawn(async move { axum::serve(internal_listener, internal).await });
        }
        axum::serve(listener, app).await?;
        Ok(())
    })
}
