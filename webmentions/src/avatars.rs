use image::imageops::FilterType;
use image::{ImageReader, Limits};
use sha2::{Digest, Sha256};
use std::io::Cursor;
use url::Url;

use crate::fetch::Fetcher;
use crate::store::Store;

pub const MAX_AVATAR_BYTES: usize = 1024 * 1024;
const IMAGE_TYPES: [&str; 4] = ["image/jpeg", "image/png", "image/gif", "image/webp"];
/// Avatars show at 24 and 40 pixels; 96 stays sharp on screens with three pixels per point.
pub const AVATAR_SIZE: u32 = 96;
const WEBP_QUALITY: f32 = 80.0;

pub fn hash_url(url: &str) -> String {
    Sha256::digest(url.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

pub fn public_url(base: &str, hash: &str) -> String {
    format!("{}/avatars/{hash}", base.trim_end_matches('/'))
}

/// Make sure the avatar at `url` is stored; download it only the first time.
/// Returns its hash, or None when it cannot be downloaded or is not an image.
pub async fn ensure(store: &Store, fetcher: &Fetcher, url: &Url, now: &str) -> Option<String> {
    let hash = hash_url(url.as_str());
    if store.has_avatar(&hash).ok()? {
        return Some(hash);
    }
    let got = match fetcher.get(url, MAX_AVATAR_BYTES).await {
        Ok(got) => got,
        Err(e) => {
            tracing::warn!("avatar {url}: {e}");
            return None;
        }
    };
    let content_type = got
        .content_type
        .as_deref()
        .and_then(|ct| ct.split(';').next())
        .map(|ct| ct.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if !(200..300).contains(&got.status) || !IMAGE_TYPES.contains(&content_type.as_str()) {
        tracing::warn!("avatar {url}: status {} type {content_type:?}", got.status);
        return None;
    }
    let body = got.body;
    let (content_type, body) = match tokio::task::spawn_blocking({
        let body = body.clone();
        move || shrink(&body)
    })
    .await
    .ok()
    .flatten()
    {
        Some(small) => ("image/webp".to_string(), small),
        None => (content_type, body),
    };
    store.put_avatar(&hash, url.as_str(), &content_type, &body, now).ok()?;
    Some(hash)
}

/// The image cropped to an AVATAR_SIZE square and encoded as WebP. None when it
/// cannot be decoded, is no bigger than that already, or would not get smaller:
/// then the original is kept, so shrinking twice changes nothing.
pub fn shrink(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format().ok()?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    let img = reader.decode().ok()?;
    if img.width() <= AVATAR_SIZE && img.height() <= AVATAR_SIZE {
        return None;
    }
    let small = img.resize_to_fill(AVATAR_SIZE, AVATAR_SIZE, FilterType::Lanczos3).to_rgba8();
    let webp = webp::Encoder::from_rgba(&small, AVATAR_SIZE, AVATAR_SIZE).encode(WEBP_QUALITY).to_vec();
    (webp.len() < bytes.len()).then_some(webp)
}

/// Shrink the avatars stored before shrinking existed. Returns how many changed.
pub fn shrink_stored(store: &Store) -> usize {
    let mut changed = 0;
    for hash in store.avatar_hashes().unwrap_or_default() {
        let Ok(Some((_, bytes))) = store.get_avatar(&hash) else { continue };
        if let Some(small) = shrink(&bytes) {
            if store.replace_avatar_image(&hash, "image/webp", &small).is_ok() {
                changed += 1;
            }
        }
    }
    changed
}

/// A strong validator for the stored bytes, which shrink_stored may replace under the same hash.
pub fn etag(bytes: &[u8]) -> String {
    let digest: String = Sha256::digest(bytes).iter().take(8).map(|b| format!("{b:02x}")).collect();
    format!("\"{digest}\"")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fetch::Fetcher;
    use crate::store::Store;

    async fn serve(ct: &'static str, body: Vec<u8>) -> String {
        let app = axum::Router::new().route("/a",
            axum::routing::get(move || { let b = body.clone(); async move { ([("content-type", ct)], b) } }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
        format!("http://{addr}/a")
    }

    #[test]
    fn hash_is_sha256_hex_of_the_url() {
        assert_eq!(hash_url("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assert_eq!(public_url("https://w.example", "h"), "https://w.example/avatars/h");
    }

    #[tokio::test]
    async fn downloads_images_once() {
        let s = Store::open(":memory:").unwrap();
        let url = Url::parse(&serve("image/png", vec![1, 2]).await).unwrap();
        let f = Fetcher::new(true);
        let h = ensure(&s, &f, &url, "t").await.unwrap();
        assert_eq!(h, hash_url(url.as_str()));
        assert_eq!(s.get_avatar(&h).unwrap().unwrap(), ("image/png".to_string(), vec![1, 2]));
        assert_eq!(ensure(&s, &f, &url, "t").await, Some(h));
    }

    fn png(w: u32, h: u32) -> Vec<u8> {
        let img = image::RgbaImage::from_fn(w, h, |x, y| image::Rgba([(x % 256) as u8, (y % 256) as u8, 128, 255]));
        let mut out = Cursor::new(Vec::new());
        img.write_to(&mut out, image::ImageFormat::Png).unwrap();
        out.into_inner()
    }

    #[tokio::test]
    async fn stores_large_images_as_small_webp() {
        let s = Store::open(":memory:").unwrap();
        let big = png(400, 300);
        let url = Url::parse(&serve("image/png", big.clone()).await).unwrap();
        let h = ensure(&s, &Fetcher::new(true), &url, "t").await.unwrap();
        let (ct, bytes) = s.get_avatar(&h).unwrap().unwrap();
        assert_eq!(ct, "image/webp");
        assert!(bytes.len() < big.len());
        let img = image::load_from_memory(&bytes).unwrap();
        assert_eq!((img.width(), img.height()), (AVATAR_SIZE, AVATAR_SIZE));
    }

    #[test]
    fn keeps_small_and_undecodable_images() {
        assert!(shrink(&png(64, 64)).is_none());
        assert!(shrink(&[1, 2, 3]).is_none());
    }

    #[test]
    fn shrinks_stored_avatars_once() {
        let s = Store::open(":memory:").unwrap();
        s.put_avatar("big", "https://x/a.png", "image/png", &png(300, 300), "t").unwrap();
        s.put_avatar("small", "https://x/b.png", "image/png", &png(48, 48), "t").unwrap();
        assert_eq!(shrink_stored(&s), 1);
        assert_eq!(s.get_avatar("big").unwrap().unwrap().0, "image/webp");
        assert_eq!(s.get_avatar("small").unwrap().unwrap().0, "image/png");
        assert_eq!(shrink_stored(&s), 0);
    }

    #[tokio::test]
    async fn rejects_non_images_and_oversize() {
        let s = Store::open(":memory:").unwrap();
        let f = Fetcher::new(true);
        let html = Url::parse(&serve("text/html", b"<p>".to_vec()).await).unwrap();
        assert!(ensure(&s, &f, &html, "t").await.is_none());
        let big = Url::parse(&serve("image/png", vec![0; MAX_AVATAR_BYTES + 1]).await).unwrap();
        assert!(ensure(&s, &f, &big, "t").await.is_none());
    }
}
