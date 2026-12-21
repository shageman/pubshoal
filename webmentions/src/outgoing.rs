//! Sends the site's outgoing webmentions. The posts come from the deployed
//! site's `federation/posts.json`, which lists only public posts, so the
//! private app and scheduled previews never send anything, and a post sends
//! only once its page is live. The ledger in the `outgoing` table remembers
//! every target: a sent one is never sent again, a failed one is retried after
//! `FAILURE_COOLDOWN_SECS`.

use anyhow::{anyhow, Context, Result};
use rusqlite::{params, OptionalExtension};
use scraper::{Html, Selector};
use serde_json::Value;
use std::collections::BTreeMap;
use url::Url;

use crate::fetch::{Fetched, Fetcher};
use crate::store::Store;

/// Most targets that fail (no webmention endpoint) still fail a week later.
pub const FAILURE_COOLDOWN_SECS: i64 = 30 * 24 * 60 * 60;
/// Target pages are read for their endpoint; big pages (GitHub) are common.
pub const MAX_TARGET_BYTES: usize = 4 * 1024 * 1024;

impl Store {
    pub fn outgoing_count(&self) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.query_row("SELECT COUNT(*) FROM outgoing", [], |r| r.get(0))?)
    }

    /// Whether `target` was sent from `source`, and when it was last tried.
    pub fn outgoing(&self, source: &str, target: &str) -> Result<Option<(bool, i64)>> {
        let conn = self.conn.lock().unwrap();
        Ok(conn
            .query_row(
                "SELECT sent, attempted_at FROM outgoing WHERE source = ?1 AND target = ?2",
                params![source, target],
                |r| Ok((r.get::<_, i64>(0)? != 0, r.get(1)?)),
            )
            .optional()?)
    }

    pub fn record_outgoing(&self, source: &str, target: &str, sent: bool, at: i64, message: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO outgoing (source, target, sent, attempted_at, message) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(source, target) DO UPDATE SET
               sent = excluded.sent, attempted_at = excluded.attempted_at, message = excluded.message",
            params![source, target, sent as i64, at, message],
        )?;
        Ok(())
    }

    /// Adds a ledger entry unless the pair is already known. Returns whether it was added.
    pub fn import_outgoing(&self, source: &str, target: &str, sent: bool, at: i64, message: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "INSERT OR IGNORE INTO outgoing (source, target, sent, attempted_at, message) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![source, target, sent as i64, at, message],
        )?;
        Ok(n > 0)
    }
}

/// The targets of a post: its in-reply-to and every absolute http(s) link in
/// its HTML, except to `skip_hosts` (this site and any others configured). Targets are kept
/// as written, which is how the ledger knows them.
pub fn targets(html: &str, in_reply_to: Option<&str>, skip_hosts: &[String]) -> Vec<String> {
    let doc = Html::parse_fragment(html);
    let links = Selector::parse("a[href]").unwrap();
    let hrefs = in_reply_to
        .into_iter()
        .map(String::from)
        .chain(doc.select(&links).filter_map(|a| a.value().attr("href").map(|h| h.trim().to_string())));
    let mut out: Vec<String> = Vec::new();
    for href in hrefs {
        let Ok(url) = Url::parse(&href) else { continue };
        let host = url.host_str().unwrap_or("").to_ascii_lowercase();
        if !matches!(url.scheme(), "http" | "https") || skip_hosts.contains(&host) || out.contains(&href) {
            continue;
        }
        out.push(href);
    }
    out
}

/// Splits a Link header into its links, at commas outside `<...>` and quotes.
fn split_links(value: &str) -> Vec<&str> {
    let (mut parts, mut start, mut angle, mut quote) = (Vec::new(), 0, false, false);
    for (i, c) in value.char_indices() {
        match c {
            '<' if !quote => angle = true,
            '>' if !quote => angle = false,
            '"' if !angle => quote = !quote,
            ',' if !angle && !quote => {
                parts.push(&value[start..i]);
                start = i + 1;
            }
            _ => {}
        }
    }
    parts.push(&value[start..]);
    parts
}

fn is_webmention_rel(rel: &str) -> bool {
    rel.split_ascii_whitespace().any(|r| r.eq_ignore_ascii_case("webmention"))
}

/// The first `rel="webmention"` URL in Link headers, resolved against `base`.
pub fn endpoint_from_links(values: &[String], base: &Url) -> Option<Url> {
    values.iter().flat_map(|v| split_links(v)).find_map(|link| {
        let rest = link.trim().strip_prefix('<')?;
        let (uri, params) = rest.split_once('>')?;
        let webmention = params.split(';').any(|p| {
            p.split_once('=').is_some_and(|(k, v)| {
                k.trim().eq_ignore_ascii_case("rel") && is_webmention_rel(v.trim().trim_matches('"'))
            })
        });
        if webmention { base.join(uri.trim()).ok() } else { None }
    })
}

/// The first `<link>` or `<a>` with `rel="webmention"` and an href, in
/// document order. An empty href means the page itself.
pub fn endpoint_from_html(html: &str, base: &Url) -> Option<Url> {
    let doc = Html::parse_document(html);
    let sel = Selector::parse("link[rel][href], a[rel][href]").unwrap();
    doc.select(&sel)
        .find(|el| el.value().attr("rel").is_some_and(is_webmention_rel))
        .and_then(|el| base.join(el.value().attr("href").unwrap_or("").trim()).ok())
}

/// The endpoint of a fetched target: Link headers first, then the HTML. Both
/// resolve against the URL the fetch ended at, after redirects.
pub fn discover(got: &Fetched) -> Option<Url> {
    let endpoint = endpoint_from_links(&got.links, &got.url).or_else(|| {
        let html = got.content_type.as_deref().map_or(true, |t| t.contains("html"));
        if html { endpoint_from_html(&String::from_utf8_lossy(&got.body), &got.url) } else { None }
    });
    endpoint.filter(|u| matches!(u.scheme(), "http" | "https"))
}

/// Sends one webmention. Returns whether the endpoint accepted it, and why not.
pub async fn send(fetcher: &Fetcher, source: &str, target: &str) -> (bool, String) {
    let Ok(url) = Url::parse(target) else { return (false, "unparseable target".into()) };
    let got = match fetcher.get(&url, MAX_TARGET_BYTES).await {
        Ok(got) => got,
        Err(e) => return (false, format!("fetching the target: {e}")),
    };
    if !(200..300).contains(&got.status) {
        return (false, format!("the target answered HTTP {}", got.status));
    }
    let Some(endpoint) = discover(&got) else { return (false, "no webmention endpoint".into()) };
    match fetcher.post_form(&endpoint, &[("source", source), ("target", target)], 500).await {
        Ok((code, _)) if (200..300).contains(&code) => (true, format!("HTTP {code} from {endpoint}")),
        Ok((code, body)) => (false, format!("HTTP {code} from {endpoint}: {}", body.trim())),
        Err(e) => (false, format!("sending to {endpoint}: {e}")),
    }
}

#[derive(Debug, Default, PartialEq)]
pub struct Report {
    pub posts: usize,
    pub sent: usize,
    pub failed: usize,
    pub settled: usize,
}

/// Sends every target of every post that isn't settled (sent, or failed
/// within the cooldown). Without a ledger it sends nothing: every link of
/// every post would go out again.
pub async fn run_once(store: &Store, fetcher: &Fetcher, posts_json: &str, now: i64, skip_hosts: &[String]) -> Result<Report> {
    if store.outgoing_count()? == 0 {
        return Err(anyhow!("the outgoing ledger is empty; import it first (webmentions import-outgoing)"));
    }
    let posts: Value = serde_json::from_str(posts_json)?;
    let posts = posts.as_array().ok_or_else(|| anyhow!("posts.json is not a list"))?;
    let mut report = Report { posts: posts.len(), ..Report::default() };
    for post in posts {
        let Some(source) = post["url"].as_str() else { continue };
        for target in targets(post["html"].as_str().unwrap_or_default(), post["in_reply_to"].as_str(), skip_hosts) {
            match store.outgoing(source, &target)? {
                Some((true, _)) => {
                    report.settled += 1;
                    continue;
                }
                Some((false, at)) if now - at < FAILURE_COOLDOWN_SECS => {
                    report.settled += 1;
                    continue;
                }
                _ => {}
            }
            let (ok, message) = send(fetcher, source, &target).await;
            tracing::info!("outgoing {source} -> {target}: {}: {message}", if ok { "sent" } else { "failed" });
            store.record_outgoing(source, &target, ok, now, &message)?;
            if ok { report.sent += 1 } else { report.failed += 1 }
        }
    }
    Ok(report)
}

const SITE_FILE_MAX_BYTES: usize = 20 * 1024 * 1024;

/// The client for site files: 10 s timeout, and redirects are never followed.
pub fn site_files_client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("site files client")
}

/// One of the site build's JSON files, from `cfg.site_files`: a directory, or an https base URL
/// fetched with the bearer token. This is trusted configuration, so it bypasses the SSRF guard.
pub async fn load_site_file(cfg: &crate::config::Config, client: &reqwest::Client, name: &str) -> anyhow::Result<String> {
    let source = format!("{}/{}", cfg.site_files, name);
    if !(source.starts_with("http://") || source.starts_with("https://")) {
        return std::fs::read_to_string(&source).with_context(|| format!("cannot read {source}"));
    }
    let mut req = client.get(&source).timeout(std::time::Duration::from_secs(10));
    if let Some(token) = &cfg.site_files_token {
        req = req.bearer_auth(token);
    }
    let mut res = req.send().await.map_err(|e| anyhow::anyhow!("cannot fetch {source}: {}", e.without_url()))?;
    if !res.status().is_success() { // redirects are not followed, so a 3xx lands here
        anyhow::bail!("cannot fetch {source}: HTTP {}", res.status());
    }
    let mut body: Vec<u8> = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|e| anyhow::anyhow!("cannot read {source}: {}", e.without_url()))? {
        if body.len() + chunk.len() > SITE_FILE_MAX_BYTES {
            anyhow::bail!("{source} is larger than {SITE_FILE_MAX_BYTES} bytes");
        }
        body.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8(body)?)
}

pub async fn run_forever(store: std::sync::Arc<Store>, fetcher: Fetcher, cfg: crate::config::Config) {
    let client = site_files_client();
    let (interval_secs, skip_hosts) = (cfg.outgoing_interval_secs, cfg.all_skip_hosts());
    loop {
        match load_site_file(&cfg, &client, "posts.json").await {
            Err(e) => tracing::warn!("outgoing: {e:#}"),
            Ok(json) => match run_once(&store, &fetcher, &json, chrono::Utc::now().timestamp(), &skip_hosts).await {
                Ok(r) => tracing::info!(
                    "outgoing cycle ok: {} posts, {} sent, {} failed, {} settled",
                    r.posts, r.sent, r.failed, r.settled
                ),
                Err(e) => tracing::warn!("outgoing cycle failed: {e:#}"),
            },
        }
        tokio::time::sleep(std::time::Duration::from_secs(interval_secs)).await;
    }
}

#[derive(Debug, Default, PartialEq)]
pub struct ImportReport {
    pub imported: usize,
    pub skipped: usize,
}

/// Loads the site build's ledger file (written by the site build):
/// `{ "<page>/index.html": [{ "target", "success", "attempted", "message" }, ...] }`,
/// every attempt in order. A pair counts as sent if any attempt succeeded.
/// Sources lose the `/index.html` the build sent them without. Pairs already
/// in the ledger are skipped, so re-running adds only new ones.
pub fn import_ledger(store: &Store, json: &str) -> Result<ImportReport> {
    let doc: Value = serde_json::from_str(json)?;
    let pages = doc.as_object().ok_or_else(|| anyhow!("expected an object of pages"))?;
    // (source, target) -> (sent, attempted, message), the latest attempt of the deciding kind.
    let mut pairs: BTreeMap<(String, String), (bool, i64, String)> = BTreeMap::new();
    for (page, attempts) in pages {
        let source = page.strip_suffix("/index.html").unwrap_or(page).to_string();
        for a in attempts.as_array().into_iter().flatten() {
            let Some(target) = a["target"].as_str() else { continue };
            let sent = a["success"].as_bool().unwrap_or(false);
            let at = a["attempted"].as_i64().unwrap_or(0);
            let message = a["message"].as_str().unwrap_or_default().to_string();
            let entry = pairs.entry((source.clone(), target.to_string())).or_insert((sent, at, message.clone()));
            if (sent, at) > (entry.0, entry.1) {
                *entry = (sent, at, message);
            }
        }
    }
    let mut report = ImportReport::default();
    for ((source, target), (sent, at, message)) in pairs {
        if store.import_outgoing(&source, &target, sent, at, &message)? {
            report.imported += 1;
        } else {
            report.skipped += 1;
        }
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Url { Url::parse(s).unwrap() }

    #[test]
    fn targets_are_external_absolute_links_and_the_reply() {
        let skip: Vec<String> = ["stephanhagemann.com", "www.stephanhagemann.com", "creativecommons.org"].map(String::from).to_vec();
        let html = r##"<p><a href="https://example.com/a">a</a> <a href="https://stephanhagemann.com/posts/x">self</a>
            <a href="http://creativecommons.org/licenses/by/4.0/">cc</a> <a href="#fn1">fn</a>
            <a href="mailto:x@y.z">mail</a> <a href=" https://example.com/a ">again</a> <a href="https://b.example">b</a></p>"##;
        assert_eq!(targets(html, Some("https://masto.example/@x/1"), &skip),
                   vec!["https://masto.example/@x/1", "https://example.com/a", "https://b.example"]);
        assert!(targets("<p>no links</p>", None, &skip).is_empty());
    }

    #[test]
    fn link_header_endpoints() {
        let base = u("https://t.example/post");
        let links = vec![r#"<https://t.example/other>; rel="other", </wm?x=1>; rel="webmention""#.to_string()];
        assert_eq!(endpoint_from_links(&links, &base).unwrap().as_str(), "https://t.example/wm?x=1");
        let links = vec!["<https://e.example/wm>; rel=\"http://webmention.org/ webmention\"".to_string()];
        assert_eq!(endpoint_from_links(&links, &base).unwrap().as_str(), "https://e.example/wm");
        let links = vec![r#"<https://e.example/a,b>; title="x, y"; rel=WebMention"#.to_string()];
        assert_eq!(endpoint_from_links(&links, &base).unwrap().as_str(), "https://e.example/a,b");
        assert!(endpoint_from_links(&["<https://e.example/x>; rel=\"me\"".to_string()], &base).is_none());
    }

    #[test]
    fn html_endpoints_in_document_order() {
        let base = u("https://t.example/dir/post");
        let html = r#"<html><head><link rel="stylesheet" href="/s.css"></head><body>
            <a rel="webmention" href="wm">first</a><link rel="webmention" href="https://other/wm"></body></html>"#;
        assert_eq!(endpoint_from_html(html, &base).unwrap().as_str(), "https://t.example/dir/wm");
        assert_eq!(endpoint_from_html(r#"<link rel="webmention" href="">"#, &base).unwrap().as_str(),
                   "https://t.example/dir/post");
        assert!(endpoint_from_html(r#"<a rel="webmention">no href</a>"#, &base).is_none());
    }

    #[test]
    fn import_merges_attempts_and_strips_index_html() {
        let store = Store::open(":memory:").unwrap();
        let json = serde_json::json!({
            "https://stephanhagemann.com/posts/p/index.html": [
                {"attempted": 10, "target": "https://a.example/", "success": false, "message": "no endpoint"},
                {"attempted": 20, "target": "https://a.example/", "success": true, "message": "ok"},
                {"attempted": 30, "target": "https://a.example/", "success": false, "message": "later fail"},
                {"attempted": 15, "target": "https://b.example/", "success": false, "message": "x"},
                {"attempted": 25, "target": "https://b.example/", "success": false, "message": "y"}
            ],
            "https://stephanhagemann.com/index.html": []
        }).to_string();
        assert_eq!(import_ledger(&store, &json).unwrap(), ImportReport { imported: 2, skipped: 0 });
        let src = "https://stephanhagemann.com/posts/p";
        assert_eq!(store.outgoing(src, "https://a.example/").unwrap(), Some((true, 20)));
        assert_eq!(store.outgoing(src, "https://b.example/").unwrap(), Some((false, 25)));
        assert_eq!(import_ledger(&store, &json).unwrap(), ImportReport { imported: 0, skipped: 2 });
    }
}
