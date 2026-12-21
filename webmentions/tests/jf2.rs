use axum::body::Body;
use axum::http::{Request, StatusCode};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;
use tower::ServiceExt;

use webmentions::http::{app, AppState};
use webmentions::jf2::{to_jf2, StoredMention};
use webmentions::store::Store;

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/jf2");

/// Each fixture is a stored mention as `/webmentions` serves it
/// (`<name>.mention.json`, its HTML in `<name>.html`) and the entry the site's
/// cache holds for it (`<name>.expected.json`).
fn fixtures() -> Vec<(String, StoredMention, Value)> {
    let mut names: Vec<String> = std::fs::read_dir(FIXTURES)
        .unwrap()
        .filter_map(|e| e.unwrap().file_name().into_string().ok())
        .filter_map(|n| n.strip_suffix(".mention.json").map(str::to_string))
        .collect();
    names.sort();
    names
        .into_iter()
        .map(|name| {
            let read = |ext: &str| std::fs::read_to_string(Path::new(FIXTURES).join(format!("{name}{ext}"))).unwrap();
            let mut mention: Value = serde_json::from_str(&read(".mention.json")).unwrap();
            mention["html"] = Value::String(read(".html"));
            let mention: StoredMention = serde_json::from_value(mention).unwrap();
            let expected: Value = serde_json::from_str(&read(".expected.json")).unwrap();
            (name, mention, expected)
        })
        .collect()
}

/// The snapshots follow the site's original Ruby converter's output (the
/// `microformats` gem on Nokogiri, run with TZ=UTC). Normalise its three known
/// formatting differences with the Rust parser and compare every field.
fn known_differences(entry: &Value) -> Value {
    let mut e = entry.clone();
    strip_bare_origin_slash(&mut e);
    let srcs = img_srcs(e["content"]["html"].as_str().unwrap_or(""));
    if let Some(html) = e["content"]["html"].as_str() {
        // (i) libxml2's serializer puts a newline between block elements
        // (`</p>\n<p>`) where the source page had none.
        e["content"]["html"] = Value::String(collapse_between_tags(html));
    }
    if let Some(text) = e["content"]["text"].as_str() {
        // (i) ...and those newlines show up in the text value as well.
        let mut text = text.split_whitespace().collect::<Vec<_>>().join(" ");
        // (iii) The crate puts a space after an image's src in the text value.
        for src in &srcs {
            text = text.replace(&format!("{src} "), src);
        }
        e["content"]["text"] = Value::String(text);
    }
    e
}

/// (ii) The crate resolves URLs, so a bare origin gains a trailing slash
/// (`https://rowan.example` becomes `https://rowan.example/`).
fn strip_bare_origin_slash(v: &mut Value) {
    match v {
        Value::String(s) => {
            let rest = s.strip_prefix("https://").or_else(|| s.strip_prefix("http://"));
            if let Some(host) = rest.and_then(|r| r.strip_suffix('/')) {
                if !host.is_empty() && !host.contains(['/', '?', '#']) {
                    s.pop();
                }
            }
        }
        Value::Object(o) => o.values_mut().for_each(strip_bare_origin_slash),
        _ => {}
    }
}

fn collapse_between_tags(html: &str) -> String {
    let mut out = String::new();
    let mut rest = html;
    while let Some(i) = rest.find('>') {
        out.push_str(&rest[..=i]);
        rest = &rest[i + 1..];
        let trimmed = rest.trim_start();
        if trimmed.starts_with('<') {
            rest = trimmed;
        }
    }
    out.push_str(rest);
    out
}

fn img_srcs(html: &str) -> Vec<String> {
    html.split("<img").skip(1).filter_map(|tag| {
        let tag = &tag[..tag.find('>').unwrap_or(tag.len())];
        let start = tag.find("src=\"")? + 5;
        Some(tag[start..][..tag[start..].find('"')?].to_string())
    }).collect()
}

#[test]
fn jf2_reproduces_every_cached_entry() {
    let all = fixtures();
    assert!(all.len() >= 12, "fixtures missing: {}", all.len());
    for property in ["in-reply-to", "like-of", "repost-of", "mention-of"] {
        let n = all.iter().filter(|(_, _, e)| e["wm-property"] == property).count();
        // Real mention-of pages are few: the page that wrapped a list of likes is a like-of now
        let wanted = if property == "mention-of" { 2 } else { 3 };
        assert!(n >= wanted, "only {n} fixtures for {property}");
    }
    let mut failures = Vec::new();
    for (name, mention, expected) in &all {
        let got = known_differences(&serde_json::to_value(to_jf2(mention)).unwrap());
        let expected = &known_differences(expected);
        if &got != expected {
            failures.push(format!(
                "{name}:\n  expected {}\n  got      {}",
                serde_json::to_string(expected).unwrap(),
                serde_json::to_string(&got).unwrap()
            ));
        }
    }
    assert!(failures.is_empty(), "{} of {} differ:\n{}", failures.len(), all.len(), failures.join("\n"));
}

fn mention(html: &str) -> StoredMention {
    serde_json::from_value(json!({
        "id": 7, "source": "https://x.example/post", "target": "https://stephanhagemann.com/posts/p/",
        "received": "2026-10-02T10:00:00Z", "avatar": null, "html": html
    }))
    .unwrap()
}

fn jf2(html: &str) -> Value {
    serde_json::to_value(to_jf2(&mention(html))).unwrap()
}

#[test]
fn jf2_keeps_only_web_urls() {
    let e = jf2(r#"<div class="h-entry"><a class="u-url" href="https://x.example/a b">t</a>
        <span class="p-author h-card"><a class="p-name u-url" href="data:text/html,hi">Eve</a></span>
        <a class="u-like-of" href="https://stephanhagemann.com/posts/p/"></a></div>"#);
    assert_eq!(e["url"], "https://x.example/a%20b", "the parser resolves it to a web URL");
    assert_eq!(e["author"]["url"], Value::Null);
    assert_eq!(e["author"]["name"], "Eve");
    for (author, name, url) in [
        ("javascript:alert(1)", json!("javascript:alert(1)"), Value::Null),
        ("https://x.example/me", Value::Null, json!("https://x.example/me")),
    ] {
        let e = jf2(&format!(r#"<div class="h-entry"><span class="p-author">{author}</span></div>"#));
        assert_eq!(e["author"]["name"], name, "{author}");
        assert_eq!(e["author"]["url"], url, "{author}");
    }
}

#[test]
fn jf2_falls_back_to_a_mention_of_the_target_and_the_source_url() {
    let e = jf2("<p><a href='https://stephanhagemann.com/'>hi</a></p>");
    assert_eq!(e["wm-property"], "mention-of");
    assert_eq!(e["mention-of"], "https://stephanhagemann.com/posts/p/");
    assert_eq!(e["url"], "https://x.example/post");
    assert!(e.get("content").is_none());
    assert!(e.get("name").is_none());
}

#[test]
fn jf2_reads_the_entry_that_points_at_the_target() {
    // One outer h-entry wrapping a list of likes, as a bookmarks page does
    let e = jf2(r#"<article class="h-entry e-content"><ul>
        <li class="h-entry"><a class="u-url" href="https://x.example/list"></a>
          <span class="p-author h-card"><a class="u-url p-name" href="https://x.example/me">Eve</a></span>
          liked: <a class="u-like-of" href="https://elsewhere.example/a">A</a></li>
        <li class="h-entry"><a class="u-url" href="https://x.example/list"></a>
          <span class="p-author h-card"><a class="u-url p-name" href="https://x.example/me">Eve</a></span>
          liked: <a class="u-like-of" href="https://stephanhagemann.com/posts/p">P</a>
          <time class="dt-published" datetime="2026-12-01T09:41:57+01:00">x</time></li>
        </ul></article>"#);
    assert_eq!(e["wm-property"], "like-of");
    assert_eq!(e["like-of"], "https://stephanhagemann.com/posts/p/");
    assert_eq!(e["published"], "2026-12-01T09:41:57+01:00");
    assert_eq!(e["author"]["name"], "Eve");
}

#[test]
fn jf2_keeps_the_first_h_entrys_property_when_none_points_at_the_target() {
    let e = jf2(r#"<div class="h-entry"><a class="u-in-reply-to" href="https://elsewhere.example/a">a</a></div>
        <div class="h-entry"><a class="u-like-of" href="https://elsewhere.example/b">b</a></div>"#);
    assert_eq!(e["wm-property"], "in-reply-to");
    assert_eq!(e["in-reply-to"], "https://stephanhagemann.com/posts/p/", "the value is the target, as webmention.io had it");
}

#[test]
fn jf2_gives_a_mention_without_text_the_pages_description() {
    let page = |extra: &str| format!(r#"<html><head><meta name="description" content="  A  note
        about it "></head><body><div class="h-entry"><h1 class="p-name">Title</h1>{extra}</div></body></html>"#);
    assert_eq!(jf2(&page(""))["summary"], "A note about it");
    assert_eq!(jf2(&page(r#"<div class="e-content">Body</div>"#)).get("summary"), None, "own text wins");
    assert_eq!(jf2(&page(r#"<p class="p-summary">Mine</p>"#))["summary"], "Mine");
    let like = page(r#"<a class="u-like-of" href="https://stephanhagemann.com/posts/p/">p</a>"#);
    assert_eq!(jf2(&like).get("summary"), None, "only mentions borrow it");
}

#[test]
fn jf2_never_fetches_a_body_that_looks_like_a_url_or_a_path() {
    for body in ["http://127.0.0.1:1/", "/etc/passwd", "https://x <a href='https://stephanhagemann.com/'>x</a>"] {
        assert_eq!(jf2(body)["wm-property"], "mention-of", "{body}");
    }
}

#[test]
fn jf2_reads_published_times_with_their_offset() {
    for (datetime, published, ts) in [
        ("2025-12-29T19:08:31.216000+00:00", "2025-12-29T19:08:31+00:00", 1_767_035_311),
        ("2026-10-15T00:00:00-06:00", "2026-10-15T00:00:00-06:00", 1_792_044_000),
        ("2026-10-15T00:00:00.5-06:00", "2026-10-15T00:00:00-06:00", 1_792_044_000),
        ("2026-10-01T08:00:00Z", "2026-10-01T08:00:00+00:00", 1_790_841_600),
        ("2026-10-01 08:00:00", "2026-10-01T08:00:00+00:00", 1_790_841_600),
        ("2026-10-01", "2026-10-01T00:00:00+00:00", 1_790_812_800),
    ] {
        let e = jf2(&format!(r#"<div class="h-entry"><time class="dt-published" datetime="{datetime}">x</time></div>"#));
        assert_eq!(e["published"], published, "{datetime}");
        assert_eq!(e["published_ts"], ts, "{datetime}");
    }
    for datetime in ["yesterday", "1900-01-01T00:00:00Z"] {
        let e = jf2(&format!(r#"<div class="h-entry"><time class="dt-published" datetime="{datetime}">x</time></div>"#));
        assert_eq!(e["published"], Value::Null, "{datetime}");
        assert_eq!(e["published_ts"], Value::Null, "{datetime}");
    }
}

async fn get(app: axum::Router, uri: &str) -> (StatusCode, Value) {
    let res = app.oneshot(Request::get(uri).body(Body::empty()).unwrap()).await.unwrap();
    let status = res.status();
    let bytes = axum::body::to_bytes(res.into_body(), 1 << 20).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

#[tokio::test]
async fn webmentions_serve_jf2_on_request() {
    let store = Arc::new(Store::open(":memory:").unwrap());
    let app = app(AppState {
        store: store.clone(),
        vapid_public_key: "K".into(),
        allowed_origin: "https://stephanhagemann.com".into(),
        public_url: "https://webmentions.example".into(),
        site_hosts: vec!["stephanhagemann.com".into()],
        limits: Default::default(),
    })
    .unwrap();
    let imported = json!({"type": "entry", "wm-id": 5, "wm-property": "like-of", "author": {"url": ""}});
    store
        .import(5, "https://a/old", "https://stephanhagemann.com/p", "2026-01-01T00:00:00Z", &imported.to_string(), None)
        .unwrap();
    store.import(6, "https://a/broken", "https://stephanhagemann.com/p", "2026-01-02T00:00:00Z", "not json", None).unwrap();
    store.import(8, "https://a/odd", "https://stephanhagemann.com/p", "2026-01-03T00:00:00Z", "[1]", None).unwrap();
    let id = store.enqueue("https://a/new", "https://stephanhagemann.com/p", "2026-02-01T00:00:00Z").unwrap();
    let gen = store.get_mention(id).unwrap().unwrap().generation;
    let html = r#"<div class="h-entry"><a class="u-like-of" href="https://stephanhagemann.com/p"></a></div>"#;
    store.mark_verified(id, gen, html, Some("abc"), "2026-02-01T00:00:05Z").unwrap();
    store.enqueue("https://a/pending", "https://stephanhagemann.com/p", "2026-03-01T00:00:00Z").unwrap();

    let (status, body) = get(app.clone(), "/webmentions?format=jf2").await;
    assert_eq!(status, StatusCode::OK);
    let children = body["children"].as_array().unwrap();
    assert_eq!(children.len(), 2, "{body}");
    assert_eq!(children[0]["wm-id"], id);
    assert_eq!(children[0]["wm-property"], "like-of");
    assert_eq!(children[0]["wm-received"], "2026-02-01T00:00:00Z");
    assert_eq!(children[0]["author"]["photo"], "https://webmentions.example/avatars/abc");
    assert_eq!(children[1], imported, "stored entries pass through");

    let (status, list) = get(app.clone(), "/webmentions").await;
    assert_eq!(status, StatusCode::OK);
    assert!(list.is_array(), "without a format the list is unchanged");

    let (status, _) = get(app, "/webmentions?format=atom").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn jf2_list_is_cached_and_refreshed_when_a_mention_changes() {
    use std::sync::atomic::Ordering;
    let store = Arc::new(Store::open(":memory:").unwrap());
    let app = app(AppState {
        store: store.clone(),
        vapid_public_key: "K".into(),
        allowed_origin: "https://stephanhagemann.com".into(),
        public_url: "https://webmentions.example".into(),
        site_hosts: vec!["stephanhagemann.com".into()],
        limits: Default::default(),
    })
    .unwrap();
    let html = r#"<div class="h-entry"><a class="u-like-of" href="https://stephanhagemann.com/p"></a></div>"#;
    let verify = |source: &str| {
        let id = store.enqueue(source, "https://stephanhagemann.com/p", "2026-02-01T00:00:00Z").unwrap();
        let gen = store.get_mention(id).unwrap().unwrap().generation;
        store.mark_verified(id, gen, html, None, "2026-02-01T00:00:05Z").unwrap();
    };
    verify("https://a/one");

    let (_, first) = get(app.clone(), "/webmentions?format=jf2").await;
    let (_, second) = get(app.clone(), "/webmentions?format=jf2").await;
    assert_eq!(first, second);
    assert_eq!(first["children"].as_array().unwrap().len(), 1);
    assert_eq!(store.jf2_builds.load(Ordering::SeqCst), 1, "the second request is served from the cache");

    verify("https://a/two");
    let (_, third) = get(app, "/webmentions?format=jf2").await;
    assert_eq!(third["children"].as_array().unwrap().len(), 2, "a stored mention shows up at once");
    assert_eq!(store.jf2_builds.load(Ordering::SeqCst), 2);
}
