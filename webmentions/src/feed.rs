use serde::Deserialize;

fn deserialize_id_as_string<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let v: serde_json::Value = serde::Deserialize::deserialize(deserializer)?;
    match v {
        serde_json::Value::Number(n) => Ok(n.to_string()),
        serde_json::Value::String(s) => Ok(s),
        other => Err(serde::de::Error::custom(format!(
            "expected string or number for id, got {:?}",
            other
        ))),
    }
}

/// A null string field (a mention without an author) reads as empty.
fn null_as_empty<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<String>::deserialize(deserializer)?.unwrap_or_default())
}

#[allow(dead_code)]
#[derive(Debug, Deserialize, Clone)]
pub struct Counts {
    #[serde(default)]
    pub total: i64,
    #[serde(default)]
    pub replies: i64,
    #[serde(default)]
    pub likes: i64,
    #[serde(default)]
    pub reposts: i64,
    #[serde(default)]
    pub mentions: i64,
}

#[allow(dead_code)]
#[derive(Debug, Deserialize, Clone)]
pub struct Comment {
    #[serde(deserialize_with = "deserialize_id_as_string")]
    pub id: String,
    #[serde(default, deserialize_with = "null_as_empty")]
    pub author: String,
    #[serde(default)]
    pub received: Option<String>,
    #[serde(default, deserialize_with = "null_as_empty")]
    pub post: String,
    #[serde(default, deserialize_with = "null_as_empty")]
    pub url: String,
}

#[derive(Debug, Deserialize, Clone)]
pub struct Feed {
    #[serde(rename = "latestComment", default)]
    pub latest_comment: Option<String>,
    pub counts: Counts,
    #[serde(default)]
    pub comments: Vec<Comment>,
}

/// The app's feed is behind its login; the service reads it with `INTERNAL_TOKEN` as a bearer token when it has one.
pub async fn fetch(client: &reqwest::Client, url: &str, token: Option<&str>) -> anyhow::Result<Feed> {
    let mut request = client.get(url);
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    let feed = request.send().await?.error_for_status()?.json::<Feed>().await?;
    Ok(feed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numeric_id_deserializes_as_string() {
        let json = r#"{
            "latestComment": null,
            "counts": {"total": 1, "replies": 1, "likes": 5, "reposts": 2, "mentions": 0},
            "comments": [{"id": 1940377, "received": "2026-06-01T00:00:00Z", "post": "My Post", "url": "https://x/c"}]
        }"#;
        let feed: Feed = serde_json::from_str(json).expect("deserialization failed");
        assert_eq!(feed.comments[0].id, "1940377");
        assert_eq!(feed.counts.likes, 5);
        assert_eq!(feed.counts.reposts, 2);
    }

    #[test]
    fn the_activitypub_feed_example_deserializes() {
        let json = include_str!("../../contract/app-feed.example.json");
        let feed: Feed = serde_json::from_str(json).expect("the app's feed must read as a Feed");
        assert_eq!(feed.counts.total, 3);
        assert_eq!(feed.latest_comment.as_deref(), Some("2026-12-01T09:05:00Z"));
        assert_eq!(feed.comments[0].id, "1");
        assert_eq!(feed.comments[0].post, "Post A");
    }

    #[test]
    fn string_id_also_deserializes() {
        let json = r#"{
            "counts": {},
            "comments": [{"id": "abc-123"}]
        }"#;
        let feed: Feed = serde_json::from_str(json).expect("deserialization failed");
        assert_eq!(feed.comments[0].id, "abc-123");
    }

    #[test]
    fn null_author_reads_as_empty() {
        let json = r#"{"counts": {}, "comments": [{"id": 1, "author": null, "post": "Home"}]}"#;
        let feed: Feed = serde_json::from_str(json).expect("deserialization failed");
        assert_eq!(feed.comments[0].author, "");
        assert_eq!(feed.comments[0].post, "Home");
    }
}
