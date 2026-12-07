//! Short-lived request proofs. The shared database decides whether a job still owns its lease.
use std::future::Future;
use aws_lc_rs::hmac;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

tokio::task_local! { static ASSIGNMENT: Value; }

pub async fn job<T>(job: &crate::db::Job, work: impl Future<Output = T>) -> T {
    ASSIGNMENT.scope(json!(["job", job.id, job.owner, job.restarts]), work).await
}

pub async fn delivery<T>(id: i64, work: impl Future<Output = T>) -> T {
    ASSIGNMENT.scope(json!(["outbox", id]), work).await
}

/// The `x-gespann-assignment` header of one request: an HMAC over the base64url JSON payload
/// `[assignment, until, method, target, body]`, where `body` is the lowercase hex SHA-256 of the exact bytes
/// sent as the request body (of no bytes for a request without one). A receiver that predates the fifth
/// element accepts it; one that checks it refuses the proof for any other body.
pub fn proof(secret: &str, audience: &str, method: &str, target: &str, body: &[u8]) -> String {
    let assignment = ASSIGNMENT.try_with(Clone::clone).unwrap_or_else(|_| json!(["maintenance"]));
    let body = hex::encode(Sha256::digest(body));
    let payload = URL_SAFE_NO_PAD.encode(json!([assignment, chrono::Utc::now().timestamp() + 30, method, target, body]).to_string());
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    let tag = hmac::sign(&key, format!("gespann-request-v1:{audience}:{payload}").as_bytes());
    format!("{payload}.{}", hex::encode(tag.as_ref()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn payload(header: &str) -> Value {
        let (payload, tag) = header.split_once('.').expect("payload.tag");
        assert_eq!(tag.len(), 64);
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).unwrap()).unwrap()
    }

    #[test]
    fn a_proof_binds_the_exact_body_bytes() {
        let empty = payload(&proof("secret", "token", "GET", "/sandboxes/a", b""));
        assert_eq!(empty[0], json!(["maintenance"]));
        assert_eq!(empty[2], "GET");
        assert_eq!(empty[3], "/sandboxes/a");
        assert_eq!(empty[4], "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", "SHA-256 of no bytes");
        let body = br#"{"command":"true","timeoutSeconds":30}"#;
        let sent = payload(&proof("secret", "token", "POST", "/sandboxes/a/exec", body));
        assert_eq!(sent[4], hex::encode(Sha256::digest(body)));
        assert_eq!(sent.as_array().unwrap().len(), 5);
    }

    #[test]
    fn the_tag_signs_the_payload_with_the_audience() {
        let header = proof("secret", "token", "POST", "/x", b"{}");
        let (payload, tag) = header.split_once('.').unwrap();
        let key = hmac::Key::new(hmac::HMAC_SHA256, b"secret");
        hmac::verify(&key, format!("gespann-request-v1:token:{payload}").as_bytes(), &hex::decode(tag).unwrap()).expect("valid tag");
        assert!(hmac::verify(&key, format!("gespann-request-v1:other:{payload}").as_bytes(), &hex::decode(tag).unwrap()).is_err());
    }
}
