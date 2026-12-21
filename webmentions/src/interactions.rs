use serde::Deserialize;
use serde_json::{json, Value};
use url::Url;


#[derive(Debug, Deserialize)]
pub struct Author {
    pub name: Option<String>,
    pub url: Option<String>,
    pub photo: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct Content {
    pub html: String,
    pub text: String,
}

/// An interaction the ActivityPub service received: a reply, like, repost or
/// mention of one of the site's pages.
#[derive(Debug, Deserialize)]
pub struct Interaction {
    #[serde(rename = "type")]
    pub kind: String,
    pub target: String,
    pub url: Option<String>,
    pub author: Author,
    pub content: Option<Content>,
    pub published: Option<String>,
    /// The note this one answers when it is a reply to someone else's reply,
    /// so the site can thread it under that reply.
    #[serde(default)]
    pub reply_to: Option<String>,
}

pub fn property(kind: &str) -> Option<&'static str> {
    match kind {
        "reply" => Some("in-reply-to"),
        "like" => Some("like-of"),
        "repost" => Some("repost-of"),
        "mention" => Some("mention-of"),
        _ => None,
    }
}

pub fn web_url(raw: Option<&str>) -> Option<String> {
    raw.and_then(|s| Url::parse(s).ok())
        .filter(|u| matches!(u.scheme(), "http" | "https"))
        .map(|u| u.to_string())
}

impl Interaction {
    pub fn validate(&self, site_hosts: &[String]) -> Result<&'static str, String> {
        let prop = property(&self.kind).ok_or_else(|| format!("unknown type {}", self.kind))?;
        let target = Url::parse(&self.target).map_err(|_| "target is not a URL".to_string())?;
        let host = target.host_str().unwrap_or("").to_ascii_lowercase();
        if !site_hosts.contains(&host) {
            return Err("target is not on this site".into());
        }
        Ok(prop)
    }

    /// The finished jf2 entry the site reads, as for imported webmention.io
    /// entries. `photo` is the local avatar URL, if any.
    pub fn entry(&self, prop: &str, id: i64, key: &str, received: &str, photo: Option<String>) -> Value {
        let published_ts = self
            .published
            .as_deref()
            .and_then(|p| chrono::DateTime::parse_from_rfc3339(p).ok())
            .map(|t| t.timestamp());
        let mut e = json!({
            "type": "entry",
            "author": {
                "type": "card",
                "name": self.author.name,
                "url": web_url(self.author.url.as_deref()),
                "photo": photo,
            },
            "url": web_url(self.url.as_deref()),
            "published": self.published,
            "published_ts": published_ts,
            "wm-received": received,
            "wm-id": id,
            "wm-source": key,
            "wm-target": self.target,
            "wm-protocol": "activitypub",
            "wm-property": prop,
            "wm-private": false,
        });
        e[prop] = json!(self.target);
        if let Some(parent) = web_url(self.reply_to.as_deref()) {
            e["wm-reply-to"] = json!(parent);
        }
        if let Some(c) = &self.content {
            e["content"] = json!({ "html": c.html, "text": c.text });
        }
        e
    }
}
