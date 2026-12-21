use crate::diff::Notification;
use crate::store::Subscription;
use web_push::{ContentEncoding, IsahcWebPushClient, SubscriptionInfo, VapidSignatureBuilder, WebPushClient, WebPushError, WebPushMessageBuilder};

#[derive(Debug, PartialEq, Eq)]
pub enum SendOutcome {
    Ok,
    Gone,
    Failed,
}

/// Decides what a send attempt means for the subscription. The push client
/// reports HTTP statuses as errors: 410 is `EndpointNotValid` and 404 is
/// `EndpointNotFound`, both meaning the subscription no longer exists.
pub fn classify(result: Result<(), WebPushError>) -> SendOutcome {
    match result {
        Ok(()) => SendOutcome::Ok,
        Err(WebPushError::EndpointNotValid) | Err(WebPushError::EndpointNotFound) => {
            SendOutcome::Gone
        }
        Err(_) => SendOutcome::Failed,
    }
}

/// Check stored endpoints too, since older releases accepted anonymous registrations.
pub fn valid_endpoint(endpoint: &str) -> bool {
    let Ok(url) = url::Url::parse(endpoint) else { return false };
    let Some(host) = url.domain() else { return false };
    endpoint.len() <= 4096 && endpoint == url.as_str() && url.scheme() == "https"
        && url.username().is_empty() && url.password().is_none() && url.port().is_none()
        && url.fragment().is_none() && url.path() != "/"
        && (matches!(host, "fcm.googleapis.com" | "updates.push.services.mozilla.com" | "web.push.apple.com")
            || host.ends_with(".notify.windows.com"))
}

pub struct Sender {
    private_pem: String,
    subject: String,
    client: IsahcWebPushClient,
}

impl Sender {
    pub fn new(vapid_private_key: String, subject: String) -> anyhow::Result<Sender> {
        let private_pem = decode_vapid_private_key(&vapid_private_key)?;
        let client = IsahcWebPushClient::new()
            .map_err(|e| anyhow::anyhow!("failed to create web push client: {e}"))?;
        Ok(Sender { private_pem, subject, client })
    }

    pub async fn send(&self, sub: &Subscription, note: &Notification) -> SendOutcome {
        if !valid_endpoint(&sub.endpoint) {
            return SendOutcome::Failed;
        }
        let info = SubscriptionInfo::new(&sub.endpoint, &sub.p256dh, &sub.auth);
        let payload = serde_json::json!({
            "title": note.title,
            "body": note.body,
            "url": note.url,
            "tag": note.tag
        })
        .to_string();

        let mut sig_builder =
            match VapidSignatureBuilder::from_pem(self.private_pem.as_bytes(), &info) {
                Ok(b) => b,
                Err(_) => return SendOutcome::Failed,
            };
        // VAPID requires a `sub` claim identifying the push sender.
        sig_builder.add_claim("sub", self.subject.as_str());
        let sig = match sig_builder.build() {
            Ok(s) => s,
            Err(_) => return SendOutcome::Failed,
        };

        let mut builder = WebPushMessageBuilder::new(&info);
        builder.set_payload(ContentEncoding::Aes128Gcm, payload.as_bytes());
        builder.set_vapid_signature(sig);
        let msg = match builder.build() {
            Ok(m) => m,
            Err(_) => return SendOutcome::Failed,
        };

        classify(self.client.send(msg).await)
    }
}

/// `VAPID_PRIVATE_KEY` is supplied as base64-encoded PEM so the multi-line PEM
/// fits on a single line in a Docker Compose `.env`. A raw PEM is also accepted
/// (convenient for local runs). Returns the PEM text for `from_pem`.
fn decode_vapid_private_key(value: &str) -> anyhow::Result<String> {
    let trimmed = value.trim();
    if trimmed.contains("-----BEGIN") {
        return Ok(trimmed.to_string());
    }
    // Tolerate wrapped base64 (embedded newlines) by stripping all whitespace.
    let cleaned: String = trimmed.chars().filter(|c| !c.is_whitespace()).collect();
    use base64::Engine;
    let pem_bytes = base64::engine::general_purpose::STANDARD
        .decode(cleaned)
        .map_err(|e| anyhow::anyhow!("VAPID_PRIVATE_KEY must be base64-encoded PEM (or raw PEM): {e}"))?;
    String::from_utf8(pem_bytes)
        .map_err(|e| anyhow::anyhow!("decoded VAPID_PRIVATE_KEY is not valid UTF-8 PEM: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_endpoint_maps_to_gone() {
        assert_eq!(classify(Err(WebPushError::EndpointNotValid)), SendOutcome::Gone);
        assert_eq!(classify(Err(WebPushError::EndpointNotFound)), SendOutcome::Gone);
    }
    #[test]
    fn success_maps_to_ok() {
        assert_eq!(classify(Ok(())), SendOutcome::Ok);
    }
    #[test]
    fn other_errors_map_to_failed() {
        assert_eq!(classify(Err(WebPushError::Unauthorized)), SendOutcome::Failed);
        assert_eq!(classify(Err(WebPushError::PayloadTooLarge)), SendOutcome::Failed);
    }

    #[test]
    fn vapid_key_accepts_base64_pem_and_raw_pem() {
        use base64::Engine;
        let pem = "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIExample\n-----END EC PRIVATE KEY-----\n";

        // Raw PEM passes through (trimmed).
        assert_eq!(decode_vapid_private_key(pem).unwrap(), pem.trim());

        // Base64-of-PEM (single line) decodes back to the PEM.
        let b64 = base64::engine::general_purpose::STANDARD.encode(pem);
        assert_eq!(decode_vapid_private_key(&b64).unwrap(), pem);

        // Wrapped base64 (with newlines) still decodes.
        let wrapped = b64
            .as_bytes()
            .chunks(16)
            .map(|c| std::str::from_utf8(c).unwrap())
            .collect::<Vec<_>>()
            .join("\n");
        assert_eq!(decode_vapid_private_key(&wrapped).unwrap(), pem);

        // Garbage that is neither PEM nor valid base64 errors.
        assert!(decode_vapid_private_key("!!!not base64!!!").is_err());
    }
}
