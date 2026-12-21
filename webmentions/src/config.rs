use anyhow::{anyhow, Result};

use crate::limits;

#[derive(Clone, Debug)]
pub struct Config {
    pub vapid_private_key: String,
    pub vapid_public_key: String,
    pub vapid_subject: String,
    pub feed_url: String,
    pub webmentions_url: String,
    pub poll_interval_secs: u64,
    pub allowed_origin: String,
    pub db_path: String,
    pub listen_addr: String,
    pub public_url: String,
    pub internal_token: Option<String>,
    pub internal_listen_addr: String,
    /// A directory, or an https base URL, holding the site build's JSON files.
    pub site_files: String,
    /// Bearer token for `site_files` when it is a URL. Never logged.
    pub site_files_token: Option<String>,
    pub outgoing_interval_secs: u64,
    /// Hosts that are this site; webmention targets must be on one of them.
    pub site_hosts: Vec<String>,
    /// Further hosts that are never webmentioned (the site's own are always skipped).
    pub skip_hosts: Vec<String>,
    /// Sustained `POST /webmention` submissions a minute, across all senders.
    pub webmention_rate_per_minute: u32,
    /// Most webmentions that may wait for verification at once.
    pub webmention_queue_limit: usize,
}

/// The user agent for outgoing requests.
pub fn user_agent(public_url: &str) -> String {
    format!("webmentions (+{public_url})")
}

fn list(raw: &str) -> Vec<String> {
    raw.split(',').map(|h| h.trim().to_ascii_lowercase()).filter(|h| !h.is_empty()).collect()
}

fn req(key: &str) -> Result<String> {
    std::env::var(key).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
        .ok_or_else(|| anyhow!("missing required env var {key}"))
}
fn opt(key: &str, default: &str) -> String {
    std::env::var(key).unwrap_or_else(|_| default.to_string())
}

/// An optional whole number in `1..=max`; unset or blank gives `default`,
/// anything else outside the range stops the service at startup.
fn bounded<T>(key: &str, default: T, max: T) -> Result<T>
where
    T: std::str::FromStr + PartialOrd + From<u8> + std::fmt::Display + Copy,
{
    let Some(raw) = std::env::var(key).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) else {
        return Ok(default);
    };
    match raw.parse::<T>() {
        Ok(n) if n >= T::from(1) && n <= max => Ok(n),
        _ => Err(anyhow!("{key} must be a whole number from 1 to {max}, not {raw:?}")),
    }
}

impl Config {
    /// Hosts whose links are not webmentioned: `skip_hosts` plus `site_hosts`.
    pub fn all_skip_hosts(&self) -> Vec<String> {
        self.skip_hosts.iter().chain(&self.site_hosts).cloned().collect()
    }

    pub fn from_env() -> Result<Config> {
        let site_hosts = list(&req("SITE_HOSTS")?);
        if site_hosts.is_empty() {
            return Err(anyhow!("SITE_HOSTS must list at least one host"));
        }
        let site_files = req("SITE_FILES")?.trim().trim_end_matches('/').to_string();
        let site_files_token = std::env::var("SITE_FILES_TOKEN").ok().map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
        if site_files.is_empty() {
            return Err(anyhow!("SITE_FILES must not be the filesystem root"));
        }
        if site_files.starts_with("http://") {
            return Err(anyhow!("SITE_FILES must be a path or an https URL"));
        }
        if site_files.starts_with("https://") && site_files_token.is_none() {
            return Err(anyhow!("SITE_FILES_TOKEN is required when SITE_FILES is a URL"));
        }
        Ok(Config {
            vapid_private_key: req("VAPID_PRIVATE_KEY")?,
            vapid_public_key: req("VAPID_PUBLIC_KEY")?,
            vapid_subject: req("VAPID_SUBJECT")?,
            feed_url: req("FEED_URL")?,
            webmentions_url: req("WEBMENTIONS_URL")?,
            poll_interval_secs: opt("POLL_INTERVAL_SECS", "900").parse().unwrap_or(900).max(1),
            allowed_origin: req("ALLOWED_ORIGIN")?,
            db_path: opt("DB_PATH", "/data/webmentions.db"),
            listen_addr: opt("LISTEN_ADDR", "0.0.0.0:8080"),
            public_url: req("PUBLIC_URL")?,
            internal_token: std::env::var("INTERNAL_TOKEN").ok().map(|t| t.trim().to_string()).filter(|t| !t.is_empty()),
            internal_listen_addr: opt("INTERNAL_LISTEN_ADDR", "0.0.0.0:8081"),
            site_files,
            site_files_token,
            outgoing_interval_secs: opt("OUTGOING_INTERVAL_SECS", "900").parse().unwrap_or(900).max(1),
            site_hosts,
            skip_hosts: list(&opt("SKIP_HOSTS", "")),
            webmention_rate_per_minute: bounded(
                "WEBMENTION_RATE_PER_MINUTE", limits::DEFAULT_RATE_PER_MINUTE, limits::MAX_RATE_PER_MINUTE)?,
            webmention_queue_limit: bounded(
                "WEBMENTION_QUEUE_LIMIT", limits::DEFAULT_QUEUE_LIMIT, limits::MAX_QUEUE_LIMIT)?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clear() {
        for k in ["VAPID_PRIVATE_KEY","VAPID_PUBLIC_KEY","VAPID_SUBJECT","FEED_URL",
                  "WEBMENTIONS_URL","POLL_INTERVAL_SECS","ALLOWED_ORIGIN","DB_PATH","LISTEN_ADDR","PUBLIC_URL",
                  "INTERNAL_TOKEN","INTERNAL_LISTEN_ADDR","SITE_FILES","SITE_FILES_TOKEN","OUTGOING_INTERVAL_SECS","SITE_HOSTS","SKIP_HOSTS",
                  "WEBMENTION_RATE_PER_MINUTE","WEBMENTION_QUEUE_LIMIT"] {
            std::env::remove_var(k);
        }
    }

    const REQUIRED: [(&str, &str); 8] = [
        ("VAPID_PRIVATE_KEY", "priv"),
        ("VAPID_PUBLIC_KEY", "pub"),
        ("VAPID_SUBJECT", "mailto:me@example.org"),
        ("FEED_URL", "https://example.org/feed.json"),
        ("WEBMENTIONS_URL", "https://example.org/webmentions/"),
        ("ALLOWED_ORIGIN", "https://example.org"),
        ("PUBLIC_URL", "https://wm.example.org"),
        ("SITE_FILES", "/srv/federation"),
    ];

    fn set_required() {
        for (k, v) in REQUIRED {
            std::env::set_var(k, v);
        }
        std::env::set_var("SITE_HOSTS", "example.org, www.example.org");
    }

    #[test]
    fn user_agent_is_built_from_the_public_url() {
        assert_eq!(user_agent("https://wm.example.org"), "webmentions (+https://wm.example.org)");
    }

    #[test]
    fn config_env_behaviour() {
        // --- case 1: every required var is reported by name when missing ---
        for missing in REQUIRED.iter().map(|(k, _)| *k).chain(["SITE_HOSTS"]) {
            clear();
            set_required();
            std::env::remove_var(missing);
            let err = Config::from_env().unwrap_err().to_string();
            assert!(err.contains(missing), "{missing}: {err}");
        }

        // --- case 2: defaults apply when optional vars are missing ---
        clear();
        set_required();
        let c = Config::from_env().unwrap();
        assert_eq!(c.poll_interval_secs, 900);
        assert_eq!(c.listen_addr, "0.0.0.0:8080");
        assert_eq!(c.db_path, "/data/webmentions.db");
        assert_eq!(c.internal_token, None);
        assert_eq!(c.internal_listen_addr, "0.0.0.0:8081");
        assert_eq!(c.outgoing_interval_secs, 900);
        assert_eq!(c.site_hosts, vec!["example.org", "www.example.org"]);
        assert!(c.skip_hosts.is_empty());
        assert_eq!(c.vapid_subject, "mailto:me@example.org");
        assert_eq!(c.site_files, "/srv/federation");
        assert_eq!(c.site_files_token, None);
        assert_eq!(c.webmention_rate_per_minute, 300);
        assert_eq!(c.webmention_queue_limit, 1000);

        // --- case 2a: INTERNAL_TOKEN is trimmed; blank counts as unset ---
        std::env::set_var("INTERNAL_TOKEN", "  secret\n");
        assert_eq!(Config::from_env().unwrap().internal_token.as_deref(), Some("secret"));
        std::env::set_var("INTERNAL_TOKEN", " \n");
        assert_eq!(Config::from_env().unwrap().internal_token, None);
        std::env::remove_var("INTERNAL_TOKEN");

        // --- case 3: empty SITE_HOSTS is an error; SKIP_HOSTS is parsed and site hosts are always skipped ---
        std::env::set_var("SITE_HOSTS", " , ");
        assert!(Config::from_env().unwrap_err().to_string().contains("SITE_HOSTS"));
        set_required();
        std::env::set_var("SKIP_HOSTS", "Creativecommons.org, ,other.example");
        let c = Config::from_env().unwrap();
        assert_eq!(c.skip_hosts, vec!["creativecommons.org", "other.example"]);
        assert_eq!(c.all_skip_hosts(), vec!["creativecommons.org", "other.example", "example.org", "www.example.org"]);

        // --- case 3a: an empty value counts as missing; a bare root is refused ---
        for key in ["SITE_FILES", "VAPID_SUBJECT"] {
            set_required();
            std::env::set_var(key, "  ");
            let err = Config::from_env().unwrap_err().to_string();
            assert!(err.contains(&format!("missing required env var {key}")), "{key}: {err}");
        }
        set_required();
        std::env::set_var("SITE_FILES", "/");
        assert!(Config::from_env().unwrap_err().to_string().contains("SITE_FILES"));
        set_required();

        // --- case 3b: SITE_FILES is a path or an https URL, with a token for the URL ---
        std::env::set_var("SITE_FILES", "/srv/federation/");
        assert_eq!(Config::from_env().unwrap().site_files, "/srv/federation");
        std::env::set_var("SITE_FILES", "http://example.org/federation");
        assert!(Config::from_env().unwrap_err().to_string().contains("SITE_FILES must be a path or an https URL"));
        std::env::set_var("SITE_FILES", "https://example.org/federation/");
        assert!(Config::from_env().unwrap_err().to_string().contains("SITE_FILES_TOKEN"));
        std::env::set_var("SITE_FILES_TOKEN", "tok");
        let c = Config::from_env().unwrap();
        assert_eq!((c.site_files.as_str(), c.site_files_token.as_deref()), ("https://example.org/federation", Some("tok")));
        std::env::remove_var("SITE_FILES_TOKEN");
        set_required();

        // --- case 4: poll_interval_secs is clamped to at least 1 ---
        std::env::set_var("POLL_INTERVAL_SECS", "0");
        assert_eq!(Config::from_env().unwrap().poll_interval_secs, 1);
        std::env::remove_var("POLL_INTERVAL_SECS");

        // --- case 5: the webmention limits are whole numbers in range; blank is the default ---
        for key in ["WEBMENTION_RATE_PER_MINUTE", "WEBMENTION_QUEUE_LIMIT"] {
            for bad in ["0", "-1", "1.5", "abc", "1000001", "99999999999999999999"] {
                std::env::set_var(key, bad);
                let err = Config::from_env().unwrap_err().to_string();
                assert!(err.contains(key) && err.contains("from 1 to 1000000"), "{key}={bad}: {err}");
            }
            std::env::set_var(key, " ");
            assert!(Config::from_env().is_ok(), "{key} blank");
            std::env::remove_var(key);
        }
        std::env::set_var("WEBMENTION_RATE_PER_MINUTE", " 60 ");
        std::env::set_var("WEBMENTION_QUEUE_LIMIT", "1");
        let c = Config::from_env().unwrap();
        assert_eq!((c.webmention_rate_per_minute, c.webmention_queue_limit), (60, 1));
        std::env::set_var("WEBMENTION_RATE_PER_MINUTE", "1000000");
        std::env::set_var("WEBMENTION_QUEUE_LIMIT", "1000000");
        let c = Config::from_env().unwrap();
        assert_eq!((c.webmention_rate_per_minute, c.webmention_queue_limit), (1_000_000, 1_000_000));
    }
}
