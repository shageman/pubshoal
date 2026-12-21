use crate::feed::Feed;
use crate::store::State;

#[derive(Debug, Clone, PartialEq)]
pub struct Notification {
    pub title: String,
    pub body: String,
    pub url: String,
    pub tag: String,
}

/// Pure diff: given the previous baseline (None on first run) and the current
/// feed, return the new baseline and the notifications to send. Each
/// notification links to `url`.
pub fn diff(prev: Option<&State>, feed: &Feed, url: &str) -> (State, Vec<Notification>) {
    // Build the next baseline regardless of notify decisions.
    let all_ids: Vec<String> = feed.comments.iter().map(|c| c.id.clone()).collect();
    let latest = feed.latest_comment.clone().unwrap_or_default();
    let next = State {
        last_comment_ts: latest.clone(),
        notified_ids: all_ids.clone(),
        last_like_count: feed.counts.likes,
        last_repost_count: feed.counts.reposts,
    };

    // First run ever: silent baseline.
    let prev = match prev {
        None => return (next, vec![]),
        Some(p) => p,
    };

    let mut notes = Vec::new();

    // New comments: received after last_comment_ts AND id not already notified.
    let fresh: Vec<&crate::feed::Comment> = feed
        .comments
        .iter()
        .filter(|c| {
            let recv = c.received.clone().unwrap_or_default();
            recv.as_str() > prev.last_comment_ts.as_str()
                && !prev.notified_ids.contains(&c.id)
        })
        .collect();

    if fresh.len() == 1 {
        let c = fresh[0];
        notes.push(Notification {
            title: "New comment".to_string(),
            body: format!("{} on \u{201c}{}\u{201d}", c.author, c.post),
            url: url.to_string(),
            tag: "wm-new".to_string(),
        });
    } else if fresh.len() > 1 {
        let preview: Vec<String> = fresh
            .iter()
            .take(3)
            .map(|c| format!("{} on \u{201c}{}\u{201d}", c.author, c.post))
            .collect();
        notes.push(Notification {
            title: format!("{} new comments", fresh.len()),
            body: preview.join("\n"),
            url: url.to_string(),
            tag: "wm-new".to_string(),
        });
    }

    // Reaction summary: counts that rose since the baseline.
    let new_likes = (feed.counts.likes - prev.last_like_count).max(0);
    let new_reposts = (feed.counts.reposts - prev.last_repost_count).max(0);
    if new_likes > 0 || new_reposts > 0 {
        let mut parts = Vec::new();
        if new_likes > 0 {
            parts.push(format!("{} new like{}", new_likes, if new_likes == 1 { "" } else { "s" }));
        }
        if new_reposts > 0 {
            parts.push(format!(
                "{} new repost{}",
                new_reposts,
                if new_reposts == 1 { "" } else { "s" }
            ));
        }
        notes.push(Notification {
            title: "New reactions".to_string(),
            body: parts.join(", "),
            url: url.to_string(),
            tag: "wm-reactions".to_string(),
        });
    }

    (next, notes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::feed::{Comment, Counts, Feed};
    use crate::store::State;

    const URL: &str = "https://example.com/webmentions/";

    fn feed(latest: &str, comments: Vec<Comment>, likes: i64, reposts: i64) -> Feed {
        Feed {
            latest_comment: Some(latest.to_string()),
            counts: Counts { total: 0, replies: 0, likes, reposts, mentions: 0 },
            comments,
        }
    }
    fn comment(id: &str, received: &str) -> Comment {
        Comment {
            id: id.into(),
            author: "Alice".into(),
            received: Some(received.into()),
            post: "My Post".into(),
            url: "https://x/c".into(),
        }
    }

    #[test]
    fn first_run_is_silent_baseline() {
        let f = feed("2026-06-26T10:00:00Z", vec![comment("1", "2026-06-26T10:00:00Z")], 5, 2);
        let (state, notes) = diff(None, &f, URL);
        assert!(notes.is_empty(), "first run must send nothing");
        assert_eq!(state.last_comment_ts, "2026-06-26T10:00:00Z");
        assert_eq!(state.last_like_count, 5);
        assert_eq!(state.last_repost_count, 2);
        assert!(state.notified_ids.contains(&"1".to_string()));
    }

    #[test]
    fn new_comment_produces_one_notification() {
        let prev = State {
            last_comment_ts: "2026-06-26T10:00:00Z".into(),
            notified_ids: vec!["1".into()],
            last_like_count: 5,
            last_repost_count: 2,
        };
        let f = feed(
            "2026-06-26T11:00:00Z",
            vec![comment("2", "2026-06-26T11:00:00Z"), comment("1", "2026-06-26T10:00:00Z")],
            5,
            2,
        );
        let (state, notes) = diff(Some(&prev), &f, URL);
        assert_eq!(notes.len(), 1);
        assert!(notes[0].body.contains("Alice"));
        assert_eq!(notes[0].url, URL);
        assert!(state.notified_ids.contains(&"2".to_string()));
    }

    #[test]
    fn multiple_new_comments_batch_into_one_notification() {
        let prev = State {
            last_comment_ts: "2026-06-26T10:00:00Z".into(),
            notified_ids: vec!["1".into()],
            last_like_count: 0,
            last_repost_count: 0,
        };
        let f = feed(
            "2026-06-26T12:00:00Z",
            vec![comment("3", "2026-06-26T12:00:00Z"), comment("2", "2026-06-26T11:00:00Z")],
            0,
            0,
        );
        let (_s, notes) = diff(Some(&prev), &f, URL);
        assert_eq!(notes.len(), 1);
        assert!(notes[0].title.contains("2"));
    }

    #[test]
    fn rising_reaction_counts_produce_summary() {
        let prev = State {
            last_comment_ts: "2026-06-26T10:00:00Z".into(),
            notified_ids: vec!["1".into()],
            last_like_count: 5,
            last_repost_count: 2,
        };
        let f =
            feed("2026-06-26T10:00:00Z", vec![comment("1", "2026-06-26T10:00:00Z")], 8, 3);
        let (state, notes) = diff(Some(&prev), &f, URL);
        assert_eq!(notes.len(), 1);
        assert!(notes[0].body.contains("3 new likes"));
        assert!(notes[0].body.contains("1 new repost"));
        assert_eq!(state.last_like_count, 8);
        assert_eq!(state.last_repost_count, 3);
    }

    #[test]
    fn no_change_produces_nothing() {
        let prev = State {
            last_comment_ts: "2026-06-26T10:00:00Z".into(),
            notified_ids: vec!["1".into()],
            last_like_count: 5,
            last_repost_count: 2,
        };
        let f =
            feed("2026-06-26T10:00:00Z", vec![comment("1", "2026-06-26T10:00:00Z")], 5, 2);
        let (_s, notes) = diff(Some(&prev), &f, URL);
        assert!(notes.is_empty());
    }

    #[test]
    fn already_notified_id_is_not_renotified() {
        let prev = State {
            last_comment_ts: "2026-06-26T09:00:00Z".into(),
            notified_ids: vec!["1".into(), "2".into()],
            last_like_count: 0,
            last_repost_count: 0,
        };
        // "2" has a ts after last_comment_ts but is already in notified_ids.
        let f = feed("2026-06-26T11:00:00Z", vec![comment("2", "2026-06-26T10:00:00Z")], 0, 0);
        let (_s, notes) = diff(Some(&prev), &f, URL);
        assert!(notes.is_empty());
    }
}
