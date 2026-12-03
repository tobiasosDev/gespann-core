//! Short-lived request proofs. The shared database decides whether a job still owns its lease.
use std::future::Future;
use aws_lc_rs::hmac;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Value};

tokio::task_local! { static ASSIGNMENT: Value; }

pub async fn job<T>(job: &crate::db::Job, work: impl Future<Output = T>) -> T {
    ASSIGNMENT.scope(json!(["job", job.id, job.owner, job.restarts]), work).await
}

pub async fn delivery<T>(id: i64, work: impl Future<Output = T>) -> T {
    ASSIGNMENT.scope(json!(["outbox", id]), work).await
}

pub fn proof(secret: &str, audience: &str, method: &str, target: &str) -> String {
    let assignment = ASSIGNMENT.try_with(Clone::clone).unwrap_or_else(|_| json!(["maintenance"]));
    let payload = URL_SAFE_NO_PAD.encode(json!([assignment, chrono::Utc::now().timestamp() + 30, method, target]).to_string());
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    let tag = hmac::sign(&key, format!("gespann-request-v1:{audience}:{payload}").as_bytes());
    format!("{payload}.{}", hex::encode(tag.as_ref()))
}
