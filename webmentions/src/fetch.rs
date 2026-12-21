use std::net::{IpAddr, SocketAddr};
use std::time::Duration;
use url::Url;

const DEFAULT_USER_AGENT: &str = "webmentions";
const MAX_REDIRECTS: usize = 5;
const TIMEOUT: Duration = Duration::from_secs(10);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);

/// Whether an address is on the public internet. The fetcher refuses all
/// others, so a crafted source cannot make the server probe itself, its LAN or
/// Tailscale (100.64.0.0/10).
pub fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            !(v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.is_multicast()
                || v4.is_documentation()
                || (o[0] == 100 && (o[1] & 0xc0) == 64)
                || o[0] == 0)
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_public(IpAddr::V4(v4));
            }
            let s = v6.segments();
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (s[0] & 0xfe00) == 0xfc00 // unique local fc00::/7
                || (s[0] & 0xffc0) == 0xfe80 // link-local fe80::/10
                || (s[0] & 0xffc0) == 0xfec0 // site-local fec0::/10 (deprecated)
                // Ranges that embed an IPv4 address a gateway may forward to,
                // which could be a private one: refused whole.
                || s[..6] == [0; 6] // IPv4-compatible ::/96 (deprecated)
                || (s[0] == 0x64 && s[1] == 0xff9b) // NAT64 64:ff9b::/96 and 64:ff9b:1::/48
                || s[0] == 0x2002 // 6to4 2002::/16
                || (s[0] == 0x2001 && s[1] == 0) // Teredo 2001::/32
                // Documentation 2001:db8::/32 and 3fff::/20.
                || (s[0] == 0x2001 && s[1] == 0x0db8)
                || (s[0] == 0x3fff && s[1] < 0x1000))
        }
    }
}

/// An error with its causes, e.g. "error sending request: connection refused".
fn chain(e: &dyn std::error::Error) -> String {
    let mut out = e.to_string();
    let mut cause = e.source();
    while let Some(c) = cause {
        out.push_str(": ");
        out.push_str(&c.to_string());
        cause = c.source();
    }
    out
}

#[derive(Debug)]
pub enum FetchError {
    Blocked(String),
    TooLarge,
    Transport(String),
}

impl std::fmt::Display for FetchError {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            FetchError::Blocked(why) => write!(f, "blocked: {why}"),
            FetchError::TooLarge => write!(f, "response too large"),
            FetchError::Transport(why) => write!(f, "transport: {why}"),
        }
    }
}

#[derive(Debug)]
pub struct Fetched {
    pub status: u16,
    pub url: Url,
    pub content_type: Option<String>,
    /// Every `Link` header value, for webmention endpoint discovery.
    pub links: Vec<String>,
    pub body: Vec<u8>,
}

/// Which non-public addresses a fetcher may reach. Production allows none;
/// tests talk to servers on 127.0.0.1.
#[derive(Clone)]
pub(crate) enum Private {
    Deny,
    Allow,
    #[cfg_attr(not(test), allow(dead_code))]
    Only(Vec<SocketAddr>),
}

#[derive(Clone)]
pub struct Fetcher {
    pub(crate) private: Private,
    /// For a whole fetch, all redirect hops together.
    pub(crate) deadline: Duration,
    user_agent: String,
}

impl Fetcher {
    pub fn new(allow_private: bool) -> Fetcher {
        let private = if allow_private { Private::Allow } else { Private::Deny };
        Fetcher { private, deadline: TIMEOUT, user_agent: DEFAULT_USER_AGENT.into() }
    }

    /// The same fetcher, identifying itself with this user agent.
    pub fn with_user_agent(mut self, user_agent: String) -> Fetcher {
        self.user_agent = user_agent;
        self
    }

    /// A fetcher that reaches only these non-public addresses.
    #[cfg(test)]
    pub(crate) fn only(addrs: Vec<SocketAddr>) -> Fetcher {
        Fetcher { private: Private::Only(addrs), deadline: TIMEOUT, user_agent: DEFAULT_USER_AGENT.into() }
    }

    fn allowed(&self, addr: &SocketAddr) -> bool {
        is_public(addr.ip())
            || match &self.private {
                Private::Deny => false,
                Private::Allow => true,
                Private::Only(list) => list.contains(addr),
            }
    }

    /// Resolve a URL's host and refuse it unless every address is public.
    /// Returns the addresses to connect to, IPv4 first (containers often have
    /// no IPv6 route), so the request cannot be re-resolved to other ones.
    pub(crate) async fn check(&self, url: &Url) -> Result<Vec<SocketAddr>, FetchError> {
        if !matches!(url.scheme(), "http" | "https") {
            return Err(FetchError::Blocked(format!("scheme {}", url.scheme())));
        }
        let host = url.host_str().ok_or_else(|| FetchError::Blocked("no host".into()))?;
        let port = url.port_or_known_default().unwrap_or(80);
        let mut addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.trim_matches(['[', ']']), port))
            .await
            .map_err(|e| FetchError::Transport(format!("resolve {host}: {e}")))?
            .collect();
        if addrs.is_empty() {
            return Err(FetchError::Transport(format!("no address for {host}")));
        }
        if let Some(bad) = addrs.iter().find(|a| !self.allowed(a)) {
            return Err(FetchError::Blocked(format!("{host} resolves to {}", bad.ip())));
        }
        addrs.sort_by_key(|a| a.is_ipv6());
        Ok(addrs)
    }

    pub async fn get(&self, url: &Url, max_bytes: usize) -> Result<Fetched, FetchError> {
        tokio::time::timeout(self.deadline, self.get_hops(url, max_bytes))
            .await
            .unwrap_or_else(|_| Err(FetchError::Transport(format!("no answer within {:?}", self.deadline))))
    }

    async fn get_hops(&self, url: &Url, max_bytes: usize) -> Result<Fetched, FetchError> {
        let mut current = url.clone();
        for _ in 0..=MAX_REDIRECTS {
            let addrs = self.check(&current).await?;
            let host = current.host_str().unwrap_or_default().to_string();
            let client = reqwest::Client::builder()
                // No proxy from the environment: it would connect on its own,
                // past the address check and the pinned addresses.
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(TIMEOUT)
                .connect_timeout(CONNECT_TIMEOUT)
                .user_agent(self.user_agent.as_str())
                .resolve_to_addrs(&host, &addrs)
                .build()
                .map_err(|e| FetchError::Transport(chain(&e)))?;
            let mut res = client
                .get(current.clone())
                .header("accept", "text/html, image/*;q=0.9, */*;q=0.1")
                .send()
                .await
                .map_err(|e| FetchError::Transport(chain(&e)))?;
            let status = res.status().as_u16();
            if res.status().is_redirection() {
                let location = res
                    .headers()
                    .get("location")
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(|| FetchError::Transport(format!("{status} without location")))?;
                current = current
                    .join(location)
                    .map_err(|e| FetchError::Transport(format!("bad location: {e}")))?;
                continue;
            }
            let content_type = res
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .map(|s| s.to_string());
            let links = res
                .headers()
                .get_all("link")
                .iter()
                .filter_map(|v| v.to_str().ok().map(String::from))
                .collect();
            if res.content_length().is_some_and(|n| n as usize > max_bytes) {
                return Err(FetchError::TooLarge);
            }
            let mut body = Vec::new();
            while let Some(chunk) = res.chunk().await.map_err(|e| FetchError::Transport(chain(&e)))? {
                if body.len() + chunk.len() > max_bytes {
                    return Err(FetchError::TooLarge);
                }
                body.extend_from_slice(&chunk);
            }
            return Ok(Fetched { status, url: current, content_type, links, body });
        }
        Err(FetchError::Transport(format!("more than {MAX_REDIRECTS} redirects")))
    }

    /// POST a form to a URL, under the same address rules as `get`. Redirects
    /// are not followed. Returns the status and up to `max_bytes` of the body.
    pub async fn post_form(&self, url: &Url, form: &[(&str, &str)], max_bytes: usize) -> Result<(u16, String), FetchError> {
        tokio::time::timeout(self.deadline, async {
            let addrs = self.check(url).await?;
            let host = url.host_str().unwrap_or_default().to_string();
            let client = reqwest::Client::builder()
                // No proxy from the environment: it would connect on its own,
                // past the address check and the pinned addresses.
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(TIMEOUT)
                .connect_timeout(CONNECT_TIMEOUT)
                .user_agent(self.user_agent.as_str())
                .resolve_to_addrs(&host, &addrs)
                .build()
                .map_err(|e| FetchError::Transport(chain(&e)))?;
            let mut res = client
                .post(url.clone())
                .form(form)
                .send()
                .await
                .map_err(|e| FetchError::Transport(chain(&e)))?;
            let status = res.status().as_u16();
            let mut body = Vec::new();
            while let Some(chunk) = res.chunk().await.map_err(|e| FetchError::Transport(chain(&e)))? {
                let room = max_bytes.saturating_sub(body.len());
                body.extend_from_slice(&chunk[..chunk.len().min(room)]);
                if body.len() >= max_bytes {
                    break;
                }
            }
            Ok((status, String::from_utf8_lossy(&body).into_owned()))
        })
        .await
        .unwrap_or_else(|_| Err(FetchError::Transport(format!("no answer within {:?}", self.deadline))))
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use std::net::IpAddr;

    fn ip(s: &str) -> IpAddr { s.parse().unwrap() }

    #[test]
    fn public_and_non_public_addresses() {
        for s in ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.20", "169.254.1.1",
                  "100.64.0.1", "0.0.0.0", "255.255.255.255", "224.0.0.1", "192.0.2.1",
                  "::1", "::", "fc00::1", "fd12::1", "fe80::1", "::ffff:127.0.0.1",
                  // Addresses that carry an IPv4 address a gateway may forward to:
                  // NAT64 (well-known and local-use), 6to4, Teredo, IPv4-compatible.
                  "64:ff9b::7f00:1", "64:ff9b:1::a00:1", "2002:7f00:1::1", "2001:0:4136:e378::1", "::127.0.0.1",
                  // Documentation and the deprecated site-local range.
                  "2001:db8::1", "3fff::1", "fec0::1"] {
            assert!(!is_public(ip(s)), "{s} must not be public");
        }
        for s in ["157.180.36.56", "1.1.1.1", "2606:4700:4700::1111"] {
            assert!(is_public(ip(s)), "{s} must be public");
        }
    }

    async fn serve(app: axum::Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn refuses_private_address_by_default() {
        let base = serve(axum::Router::new().route("/", axum::routing::get(|| async { "hi" }))).await;
        let err = Fetcher::new(false).get(&Url::parse(&base).unwrap(), 1000).await.unwrap_err();
        assert!(matches!(err, FetchError::Blocked(_)));
    }

    #[tokio::test]
    async fn follows_redirects_and_caps_size() {
        use axum::response::Redirect;
        let app = axum::Router::new()
            .route("/a", axum::routing::get(|| async { Redirect::temporary("/b") }))
            .route("/b", axum::routing::get(|| async { "x".repeat(50) }));
        let base = serve(app).await;
        let f = Fetcher::new(true);
        let got = f.get(&Url::parse(&format!("{base}/a")).unwrap(), 1000).await.unwrap();
        assert_eq!(got.status, 200);
        assert!(got.url.as_str().ends_with("/b"));
        assert_eq!(got.body.len(), 50);
        let err = f.get(&Url::parse(&format!("{base}/a")).unwrap(), 10).await.unwrap_err();
        assert!(matches!(err, FetchError::TooLarge));
    }

    #[tokio::test]
    async fn too_many_redirects_is_a_transport_error() {
        use axum::response::Redirect;
        let app = axum::Router::new()
            .route("/loop", axum::routing::get(|| async { Redirect::temporary("/loop") }));
        let base = serve(app).await;
        let err = Fetcher::new(true).get(&Url::parse(&format!("{base}/loop")).unwrap(), 1000).await.unwrap_err();
        assert!(matches!(err, FetchError::Transport(_)));
    }

    #[tokio::test]
    async fn redirect_into_a_private_address_is_refused() {
        // Only the first server is let through, as a public page would be;
        // the private address it redirects to must be refused on that hop.
        use axum::response::Redirect;
        let inner = serve(axum::Router::new().route("/", axum::routing::get(|| async { "secret" }))).await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let outer = listener.local_addr().unwrap();
        let app = axum::Router::new()
            .route("/r", axum::routing::get(move || { let to = inner.clone(); async move { Redirect::temporary(&to) } }));
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
        let f = Fetcher::only(vec![outer]);
        let err = f.get(&Url::parse(&format!("http://{outer}/r")).unwrap(), 1000).await.unwrap_err();
        assert!(matches!(err, FetchError::Blocked(_)), "{err}");
    }

    #[tokio::test]
    async fn falls_back_to_another_address_when_the_first_does_not_answer() {
        // localhost resolves to ::1 and 127.0.0.1; the server only listens on
        // IPv4, like an IPv6 address a container cannot reach.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = axum::Router::new().route("/", axum::routing::get(|| async { "hi" }));
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
        let got = Fetcher::new(true)
            .get(&Url::parse(&format!("http://localhost:{port}/")).unwrap(), 100)
            .await
            .unwrap();
        assert_eq!(got.body, b"hi");
    }

    #[tokio::test]
    async fn the_deadline_covers_all_redirect_hops_together() {
        use axum::response::Redirect;
        // Each hop answers within the per-request timeout; together they don't.
        async fn slow_hop() -> Redirect {
            tokio::time::sleep(Duration::from_millis(150)).await;
            Redirect::temporary("/hop")
        }
        let app = axum::Router::new().route("/hop", axum::routing::get(slow_hop));
        let base = serve(app).await;
        let f = Fetcher { deadline: Duration::from_millis(400), ..Fetcher::new(true) };
        let started = std::time::Instant::now();
        let err = f.get(&Url::parse(&format!("{base}/hop")).unwrap(), 1000).await.unwrap_err();
        assert!(matches!(err, FetchError::Transport(_)));
        assert!(started.elapsed() < Duration::from_millis(700), "{:?}", started.elapsed());
    }

    #[tokio::test]
    async fn non_http_schemes_are_refused() {
        let err = Fetcher::new(true).get(&Url::parse("file:///etc/passwd").unwrap(), 10).await.unwrap_err();
        assert!(matches!(err, FetchError::Blocked(_)));
    }
}
