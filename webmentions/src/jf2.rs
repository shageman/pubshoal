//! Stored source pages as jf2 entries: the shape webmention.io gave its
//! clients, which sites and apps showing these webmentions read.
//!
//! The page is parsed as microformats2 the way webmention.io did, except for
//! which h-entry speaks: the first one (in document order, breadth first) whose
//! `in-reply-to`, `like-of`, `repost-of` or `bookmark-of` points at the target,
//! so a page that lists many likes, or wraps its entries in one outer h-entry,
//! is read at the entry that is about this target. Without such an entry, the
//! first h-entry decides, by the first of those properties it has at all,
//! whatever that points at. A page with none is a `mention-of`. A `mention-of`
//! with neither text nor summary borrows the page's own description. Every URL in an entry is an http(s) URL with a host, or it
//! is left out: anything else (javascript:, data:) would run wherever a link
//! to it is shown.

use std::collections::BTreeMap;

use chrono::{Datelike, DateTime, FixedOffset, NaiveDate, NaiveDateTime, TimeZone, Timelike};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

/// A verified webmention as `/webmentions` lists it: its stored source page
/// and the public URL of the author's avatar the service keeps.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct StoredMention {
    pub id: i64,
    pub source: String,
    pub target: String,
    pub received: String,
    pub avatar: Option<String>,
    pub html: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Card {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub name: Option<String>,
    pub url: Option<String>,
    pub photo: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Content {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Jf2Entry {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub author: Card,
    pub url: String,
    pub published: Option<String>,
    pub published_ts: Option<i64>,
    #[serde(rename = "wm-received")]
    pub received: String,
    #[serde(rename = "wm-id")]
    pub id: i64,
    #[serde(rename = "wm-source")]
    pub source: String,
    #[serde(rename = "wm-target")]
    pub target: String,
    #[serde(rename = "wm-protocol")]
    pub protocol: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<Content>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    /// The entry's property name pointing at the target, e.g. `"like-of": target`.
    #[serde(flatten)]
    pub property_value: BTreeMap<String, String>,
    #[serde(rename = "wm-property")]
    pub property: String,
    #[serde(rename = "wm-private")]
    pub private: bool,
}

pub const ENTRY_PROPERTIES: [&str; 4] = ["in-reply-to", "like-of", "repost-of", "bookmark-of"];
const MAX_URL: usize = 2048;

pub fn to_jf2(stored: &StoredMention) -> Jf2Entry {
    let doc = Url::parse(&stored.source)
        .ok()
        .and_then(|base| microformats::from_html(&stored.html, &base).ok())
        .and_then(|doc| serde_json::to_value(doc).ok())
        .unwrap_or(Value::Null);
    let empty = serde_json::Map::new();
    let entries = h_entries(&doc);
    let about_target = entries.iter().find_map(|e| Some((*e, pointing_at(props_of(e)?, &stored.target)?)));
    let (entry, pointing) = match about_target {
        Some((e, p)) => (Some(e), Some(p)),
        None => (entries.first().copied(), None),
    };
    let props = entry.and_then(props_of).unwrap_or(&empty);
    let first = |key: &str| props.get(key).and_then(|v| v.as_array()).and_then(|a| a.first());

    let property = pointing
        .or_else(|| ENTRY_PROPERTIES.iter().find(|p| props.contains_key(**p)).copied())
        .unwrap_or("mention-of")
        .to_string();
    let published = first("published").and_then(Value::as_str).and_then(parse_time);
    let content = first("content").and_then(content);
    let name = first("name").and_then(text_value).and_then(|n| title(n, content.as_ref()));

    let mut summary = first("summary").and_then(text_value).map(str::to_string);
    if property == "mention-of" && content.is_none() && summary.is_none() {
        summary = page_description(&stored.html);
    }

    Jf2Entry {
        kind: "entry",
        author: author(first("author"), stored.avatar.as_deref()),
        url: first("url").and_then(url_value).and_then(web_url).unwrap_or_else(|| stored.source.clone()),
        published: published.map(|t| t.format("%Y-%m-%dT%H:%M:%S%:z").to_string()),
        published_ts: published.map(|t| t.timestamp()),
        received: stored.received.clone(),
        id: stored.id,
        source: stored.source.clone(),
        target: stored.target.clone(),
        protocol: "webmention",
        content,
        name,
        summary,
        property_value: BTreeMap::from([(property.clone(), stored.target.clone())]),
        property,
        private: false,
    }
}

/// Every h-entry of the page, in document order, breadth first.
fn h_entries(doc: &Value) -> Vec<&Value> {
    let mut queue: std::collections::VecDeque<&Value> =
        doc.get("items").and_then(Value::as_array).into_iter().flatten().collect();
    let mut found = Vec::new();
    while let Some(node) = queue.pop_front() {
        let types = node.get("type").and_then(Value::as_array);
        if types.is_some_and(|t| t.iter().any(|t| t == "h-entry")) {
            found.push(node);
        }
        queue.extend(node.get("children").and_then(Value::as_array).into_iter().flatten());
    }
    found
}

fn props_of(entry: &Value) -> Option<&serde_json::Map<String, Value>> {
    entry.get("properties").and_then(Value::as_object)
}

/// The first of the entry's response properties that points at the target.
fn pointing_at(props: &serde_json::Map<String, Value>, target: &str) -> Option<&'static str> {
    let wanted = same_page(target);
    ENTRY_PROPERTIES.iter().copied().find(|p| {
        props.get(*p).and_then(Value::as_array).is_some_and(|values| {
            values.iter().filter_map(url_value).any(|v| same_page(v) == wanted)
        })
    })
}

/// "/posts/x", "/posts/x/", "/posts/x/index.html" and "/posts/x#y" are one page.
fn same_page(url: &str) -> String {
    let url = url.split('#').next().unwrap_or(url).trim();
    let url = url.strip_suffix("/index.html").unwrap_or(url);
    url.trim_end_matches('/').to_string()
}

const MAX_DESCRIPTION: usize = 500;

/// What the page says about itself, for a mention that has no text of its own:
/// its meta (or Open Graph) description.
fn page_description(html: &str) -> Option<String> {
    let doc = scraper::Html::parse_document(html);
    let meta = scraper::Selector::parse(r#"meta[name="description"], meta[property="og:description"]"#).ok()?;
    doc.select(&meta)
        .filter_map(|m| m.value().attr("content"))
        .map(|c| c.split_whitespace().collect::<Vec<_>>().join(" "))
        .find(|c| !c.is_empty())
        .map(|c| c.chars().take(MAX_DESCRIPTION).collect())
}

fn text_value(v: &Value) -> Option<&str> {
    match v {
        Value::Object(o) => o.get("value").and_then(Value::as_str),
        v => v.as_str(),
    }
}

fn url_value(v: &Value) -> Option<&str> {
    match v {
        Value::Object(o) => o.get("value").and_then(Value::as_str).or_else(|| {
            o.get("properties")?.get("url")?.as_array()?.first()?.as_str()
        }),
        v => v.as_str(),
    }
}

/// An http(s) URL with a host, short enough and without characters that
/// could break out of an HTML attribute; anything else is None.
pub fn web_url(s: &str) -> Option<String> {
    let lower = s.get(..8).unwrap_or(s).to_ascii_lowercase();
    let rest = if lower.starts_with("https://") {
        &s[8..]
    } else if lower.starts_with("http://") {
        &s[7..]
    } else {
        return None;
    };
    let host_ok = rest.chars().next().is_some_and(|c| !matches!(c, '/' | '?' | '#') && !c.is_whitespace());
    let clean = !s.chars().any(|c| c.is_whitespace() || matches!(c, '<' | '>' | '"'));
    (host_ok && clean && s.len() <= MAX_URL).then(|| s.to_string())
}

fn author(v: Option<&Value>, avatar: Option<&str>) -> Card {
    let mut card = Card { kind: "card", name: None, url: None, photo: avatar.map(str::to_string) };
    match v {
        Some(Value::Object(o)) => {
            let first = |key: &str| {
                o.get("properties")
                    .and_then(|p| p.get(key))
                    .and_then(Value::as_array)
                    .and_then(|a| a.first())
            };
            card.name = first("name")
                .and_then(text_value)
                .or_else(|| o.get("value").and_then(Value::as_str))
                .map(str::to_string);
            card.url = first("url").and_then(url_value).and_then(web_url);
        }
        Some(Value::String(s)) => match web_url(s) {
            Some(url) => card.url = Some(url),
            None => card.name = Some(s.clone()),
        },
        _ => {}
    }
    card
}

fn content(v: &Value) -> Option<Content> {
    match v {
        Value::Object(o) => {
            let get = |k: &str| o.get(k).and_then(Value::as_str).map(str::to_string);
            Some(Content { html: get("html"), text: get("value") })
        }
        Value::String(s) => Some(Content { html: None, text: Some(s.clone()) }),
        _ => None,
    }
}

/// An implied name just repeats the content; webmention.io left it out.
fn title(name: &str, body: Option<&Content>) -> Option<String> {
    let squish = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
    let text = squish(body.and_then(|b| b.text.as_deref()).unwrap_or(""));
    (!text.starts_with(&squish(name))).then(|| name.to_string())
}

/// A published time with its offset; one without an offset is UTC.
/// Fractional seconds are dropped. Years outside 1990..=2200 are not trusted.
fn parse_time(s: &str) -> Option<DateTime<FixedOffset>> {
    let s = s.trim();
    let utc = FixedOffset::east_opt(0)?;
    let t = DateTime::parse_from_rfc3339(s)
        .ok()
        .or_else(|| {
            ["%Y-%m-%dT%H:%M:%S%.f%#z", "%Y-%m-%d %H:%M:%S%.f%#z", "%Y-%m-%d %H:%M:%S%.f %#z", "%Y-%m-%dT%H:%M%#z", "%Y-%m-%d %H:%M%#z"]
                .iter()
                .find_map(|f| DateTime::parse_from_str(s, f).ok())
        })
        .or_else(|| {
            let s = s.strip_suffix('Z').or_else(|| s.strip_suffix('z')).unwrap_or(s);
            ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M"]
                .iter()
                .find_map(|f| NaiveDateTime::parse_from_str(s, f).ok())
                .or_else(|| NaiveDate::parse_from_str(s, "%Y-%m-%d").ok().and_then(|d| d.and_hms_opt(0, 0, 0)))
                .map(|n| utc.from_utc_datetime(&n))
        })?;
    let t = t.with_nanosecond(0)?;
    (1990..=2200).contains(&t.year()).then_some(t)
}
