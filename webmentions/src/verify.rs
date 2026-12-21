use scraper::{ElementRef, Html, Selector};
use url::Url;

/// Compare URLs the way people mean them: no `www.`, no trailing slash, no
/// fragment, case-insensitive scheme and host.
pub fn normalize(url: &Url) -> String {
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    let host = host.strip_prefix("www.").unwrap_or(&host).to_string();
    let path = url.path().trim_end_matches('/');
    let query = url.query().map(|q| format!("?{q}")).unwrap_or_default();
    let port = url.port().map(|p| format!(":{p}")).unwrap_or_default();
    format!("{}://{host}{port}{path}{query}", url.scheme())
}

const LINKS: [(&str, &str); 5] = [
    ("a[href]", "href"),
    ("link[href]", "href"),
    ("img[src]", "src"),
    ("video[src]", "src"),
    ("audio[src]", "src"),
];

/// Whether the page has a link element pointing at `target`. A URL that only
/// appears in text does not count.
pub fn links_to(html: &str, base: &Url, target: &Url) -> bool {
    let doc = Html::parse_document(html);
    let wanted = normalize(target);
    LINKS.iter().any(|(css, attr)| {
        let sel = Selector::parse(css).unwrap();
        doc.select(&sel).any(|el| {
            el.value()
                .attr(attr)
                .and_then(|v| base.join(v.trim()).ok())
                .is_some_and(|u| normalize(&u) == wanted)
        })
    })
}

fn photo_url(el: ElementRef, base: &Url) -> Option<Url> {
    let v = el.value();
    let raw = match v.name() {
        "img" | "audio" | "video" | "source" | "iframe" => v.attr("src"),
        "a" | "area" | "link" => v.attr("href"),
        "object" => v.attr("data"),
        _ => v.attr("value").or_else(|| v.attr("src")).or_else(|| v.attr("href")),
    }?;
    base.join(raw.trim()).ok().filter(|u| matches!(u.scheme(), "http" | "https"))
}

fn first_photo(card: ElementRef, base: &Url) -> Option<Url> {
    let sel = Selector::parse(".u-photo").unwrap();
    card.select(&sel).find_map(|el| photo_url(el, base))
}

/// The author's photo: from the first h-entry's author card, else from the
/// first h-card on the page. Everything else about the page is parsed by the
/// site build.
pub fn author_photo(html: &str, base: &Url) -> Option<Url> {
    let doc = Html::parse_document(html);
    let entry = Selector::parse(".h-entry").unwrap();
    let author = Selector::parse(".p-author.h-card, .u-author.h-card").unwrap();
    let card = Selector::parse(".h-card").unwrap();
    doc.select(&entry)
        .next()
        .and_then(|e| e.select(&author).next())
        .and_then(|a| first_photo(a, base))
        .or_else(|| doc.select(&card).next().and_then(|c| first_photo(c, base)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Url { Url::parse(s).unwrap() }
    const AP: &str = include_str!("../tests/fixtures/ap-reply.html");
    const BSKY: &str = include_str!("../tests/fixtures/bsky-reply.html");

    #[test]
    fn normalize_ignores_www_trailing_slash_fragment_and_case() {
        assert_eq!(normalize(&u("https://WWW.StephanHagemann.com/posts/x/#c")),
                   normalize(&u("https://stephanhagemann.com/posts/x")));
        assert_ne!(normalize(&u("https://stephanhagemann.com/posts/x")),
                   normalize(&u("https://stephanhagemann.com/posts/y")));
    }

    #[test]
    fn bridged_pages_link_to_their_targets() {
        let ap_base = u("https://ap.bridge.example/convert/web/x");
        let bsky_base = u("https://at.bridge.example/convert/web/x");
        assert!(links_to(AP, &ap_base, &u("https://garden.example/posts/field-notes")));
        assert!(links_to(AP, &ap_base, &u("https://garden.example/")));
        assert!(links_to(BSKY, &bsky_base, &u("https://garden.example/")));
        assert!(!links_to(AP, &ap_base, &u("https://garden.example/posts/other")));
    }

    #[test]
    fn relative_links_count_and_text_does_not() {
        let base = u("https://stephanhagemann.com/notes/1");
        assert!(links_to(r#"<a href="/posts/x/">x</a>"#, &base, &u("https://stephanhagemann.com/posts/x")));
        assert!(links_to(r#"<img src="https://www.stephanhagemann.com/posts/x">"#, &base,
                         &u("https://stephanhagemann.com/posts/x")));
        assert!(!links_to("<p>https://stephanhagemann.com/posts/x</p>", &base,
                          &u("https://stephanhagemann.com/posts/x")));
    }

    #[test]
    fn author_photo_from_entry_author() {
        let base = u("https://ap.brid.gy/convert/web/x");
        assert_eq!(author_photo(AP, &base).unwrap().as_str(),
            "https://cdn.ruby.example/accounts/avatars/109/000/000/000/000/005/original/3333333333333333.jpg");
        assert!(author_photo(BSKY, &base).unwrap().as_str()
            .starts_with("https://pds.example/xrpc/com.atproto.sync.getBlob?"));
    }

    #[test]
    fn author_photo_falls_back_to_page_card_and_resolves_relative() {
        let base = u("https://blog.example/post");
        let html = r#"<div class="h-card"><img class="u-photo" src="/me.png"></div>
                      <div class="h-entry"><p class="e-content">hi</p></div>"#;
        assert_eq!(author_photo(html, &base).unwrap().as_str(), "https://blog.example/me.png");
        assert!(author_photo("<p>no cards</p>", &base).is_none());
    }
}
