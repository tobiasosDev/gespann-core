//! Client of the UI's internal API (docs/orchestrator.md). Everything that needs GitHub or the server
//! module goes through here. Calls retry with backoff while the UI is down (a deploy), up to 20 minutes,
//! except `check`, which is best effort.

use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

/// What the server module said about a job that is about to take a sandbox.
#[derive(Debug, PartialEq)]
pub enum Admission {
    Go,
    /// Not yet: back into the queue for `wait_ms`, with the module's reason and the owner's priority it saw.
    Later { wait_ms: i64, reason: String, priority: i64 },
    Refused(String),
}

/// Tells the server this worker saves BLOCKED and the failed checks from a CI skip. Without it the
/// server answers those skips with a wait, because an older worker would save them as a plain SKIP.
pub const CI_DECISION_PROTOCOL: u32 = 2;

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CiDecision {
    Go { note: Option<String> },
    Wait { ms: i64, line: String },
    Skip { reason: String, #[serde(default)] blocked: bool, #[serde(default)] failed: Option<Vec<serde_json::Value>> },
    /// The previous UI already deferred the job and left journal cleanup to the worker.
    #[serde(skip)]
    LegacyWait,
    /// The previous UI already saved SKIP and left job completion to the worker.
    #[serde(skip)]
    LegacySkip,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Pull {
    /// "open" or "closed".
    pub state: String,
    pub merged: bool,
    pub head: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Issue {
    #[serde(rename = "ref")]
    pub reference: String,
    pub title: String,
    pub url: String,
    pub body: String,
}

/// An image of the PR text or a linked issue, saved by the UI in the run's directory under `DATA_DIR`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reference {
    pub file: String,
    pub from: String,
    #[serde(default)]
    pub alt: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Context {
    pub pr_text: String,
    pub issues: Vec<Issue>,
    pub issues_md: String,
    pub unread: Option<String>,
    /// Images that may show the intended result; the tester decides which do.
    #[serde(default)]
    pub references: Vec<Reference>,
    /// The key protocol the server speaks (`ACCESS_FORMAT`); 0 from a server older than the approved key
    /// policy, which serves no policy: the run then hands keys out as before (docs/self-host.md#upgrading).
    #[serde(default)]
    pub access_format: u32,
}

#[derive(Clone)]
pub struct Ui {
    base: String,
    token: String,
    checkout_token: Option<String>,
    signing_secret: String,
    http: reqwest::Client,
    /// How long a call keeps retrying while the UI does not answer.
    patience: std::time::Duration,
}

/// `hex(sha256("gespann-internal:" + secret))`, the same on both sides.
pub fn internal_token(session_secret: &str) -> String {
    hex::encode(Sha256::digest(format!("gespann-internal:{session_secret}").as_bytes()))
}

/// Why one attempt failed, and whether trying again can help.
enum Failure {
    Retry(anyhow::Error),
    Fatal(anyhow::Error),
    NotFound(anyhow::Error),
}

/// The internal API confirmed that the job or run for this request was deleted.
#[derive(Debug)]
pub(crate) struct MissingTarget(anyhow::Error);

impl std::fmt::Display for MissingTarget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}

impl std::error::Error for MissingTarget {}

/// A safe, actionable reason for a policy failure. Details from HTTP clients stay out of the verdict.
#[derive(Debug)]
pub(crate) struct PolicyError(pub &'static str);

impl std::fmt::Display for PolicyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str(self.0) }
}

impl std::error::Error for PolicyError {}

/// The key protocol this worker speaks (`ACCESS_FORMAT` in src/verify/access.ts): it asks the server for
/// the approved key policy and writes `{ policy, keys }` for the sandbox runner. Sent with every call, so
/// the server can tell an older worker, which hands keys out the old way, from this one.
pub const ACCESS_FORMAT_NUMBER: u32 = 2;
const ACCESS_FORMAT_HEADER: &str = "x-gespann-access-format";

const FIRST_BACKOFF: Duration = Duration::from_secs(1);
const MAX_BACKOFF: Duration = Duration::from_secs(30);
/// One request; the UI answers within this or the attempt counts as a connection error.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

impl Ui {
    pub fn new(base: &str, session_secret: &str) -> Ui {
        let http = crate::http().redirect(reqwest::redirect::Policy::none()).timeout(REQUEST_TIMEOUT).build().expect("worker HTTP client");
        Ui { base: base.trim_end_matches('/').to_string(), token: internal_token(session_secret), checkout_token: None, signing_secret: session_secret.into(), http, patience: std::time::Duration::from_secs(20 * 60) }
    }

    pub fn with_internal_tokens(mut self, tokens: Option<&(String, String)>) -> Self {
        if let Some((control, checkout)) = tokens {
            self.token.clone_from(control);
            self.checkout_token = Some(checkout.clone());
        }
        self
    }

    pub fn with_patience(mut self, patience: std::time::Duration) -> Ui {
        self.patience = patience;
        self
    }

    async fn attempt(&self, post: bool, path: &str, body: &Value) -> std::result::Result<Value, Failure> {
        let url = format!("{}{path}", self.base);
        // The proof signs these exact bytes, so the body goes as they are.
        let bytes = if post { serde_json::to_vec(body).map_err(|e| Failure::Fatal(e.into()))? } else { Vec::new() };
        let req = if post { self.http.post(&url).header(reqwest::header::CONTENT_TYPE, "application/json").body(bytes.clone()) } else { self.http.get(&url) };
        let checkout = path == "/internal/git-token/revoke"
            || (path.starts_with("/internal/projects/") && (path.ends_with("/git-token") || path.ends_with("/bundle")));
        let token = if checkout { self.checkout_token.as_ref().unwrap_or(&self.token) } else { &self.token };
        let req = if self.checkout_token.is_some() {
            req.header("x-gespann-assignment", crate::authority::proof(&self.signing_secret, token, if post { "POST" } else { "GET" }, path, &bytes))
        } else { req };
        let res = req.bearer_auth(token).header(ACCESS_FORMAT_HEADER, ACCESS_FORMAT_NUMBER).send().await.map_err(|e| Failure::Retry(anyhow!("{} {path}: {e}", if post { "POST" } else { "GET" })))?;
        let status = res.status();
        let text = res.text().await.map_err(|e| Failure::Retry(anyhow!("{path}: reading the answer: {e}")))?;
        if status.is_success() {
            if text.trim().is_empty() {
                return Ok(json!({}));
            }
            return serde_json::from_str(&text).map_err(|e| Failure::Fatal(anyhow!("{path}: the UI answered no JSON ({e}): {}", clip(&text))));
        }
        let err = anyhow!("{path}: the UI answered {}: {}", status.as_u16(), clip(&text));
        if status == reqwest::StatusCode::NOT_FOUND {
            let reply = serde_json::from_str::<Value>(&text).unwrap_or_default();
            if matches!(reply.get("error").and_then(Value::as_str), Some("job not found" | "run not found" | "job for this run not found")) {
                return Err(Failure::Fatal(MissingTarget(err).into()));
            }
            return Err(Failure::NotFound(err));
        }
        if status.is_server_error() || status.as_u16() == 429 {
            Err(Failure::Retry(err))
        } else {
            Err(Failure::Fatal(err))
        }
    }

    /// Calls the UI, retrying connection errors, 5xx and 429 with backoff (1 s doubling to 30 s) while
    /// `patience` lasts, or at most `tries` times when given.
    async fn call(&self, post: bool, path: &str, body: Value, tries: Option<u32>) -> Result<Value> {
        self.call_with_fallback(post, path, body, tries, None).await
    }

    async fn call_with_fallback(&self, post: bool, path: &str, body: Value, tries: Option<u32>, mut fallback: Option<&str>) -> Result<Value> {
        let mut path = path;
        let start = Instant::now();
        let mut wait = FIRST_BACKOFF;
        let mut n = 0u32;
        loop {
            n += 1;
            match self.attempt(post, path, &body).await {
                Ok(v) => return Ok(v),
                Err(Failure::Fatal(e)) => return Err(e),
                Err(Failure::NotFound(e)) => match fallback.take() {
                    Some(legacy) => {
                        path = legacy;
                        n = 0;
                        wait = FIRST_BACKOFF;
                    }
                    None => return Err(e),
                },
                Err(Failure::Retry(e)) => {
                    let out_of_tries = tries.is_some_and(|t| n >= t);
                    if out_of_tries || start.elapsed() + wait > self.patience {
                        return Err(e.context(format!("gave up after {n} tries in {} s", start.elapsed().as_secs())));
                    }
                    tokio::time::sleep(wait).await;
                    wait = (wait * 2).min(MAX_BACKOFF);
                }
            }
        }
    }

    async fn post(&self, path: &str, body: Value) -> Result<Value> {
        self.call(true, path, body, None).await
    }

    async fn get(&self, path: &str) -> Result<Value> {
        self.call(false, path, Value::Null, None).await
    }

    /// The server module's answer: start, wait (the UI put the job back into the queue), or refuse.
    pub async fn admit(&self, job_id: i64) -> Result<Admission> {
        let v = self.post(&format!("/internal/jobs/{job_id}/admit"), json!({})).await?;
        if let Some(reason) = v.get("refused").and_then(Value::as_str) {
            return Ok(Admission::Refused(reason.to_string()));
        }
        Ok(match v.get("later") {
            Some(l) if l.is_object() => Admission::Later {
                wait_ms: l.get("waitMs").and_then(Value::as_f64).unwrap_or(60_000.0).max(1000.0) as i64,
                reason: l.get("reason").and_then(Value::as_str).unwrap_or("").to_string(),
                priority: l.get("priority").and_then(Value::as_i64).unwrap_or(0),
            },
            _ => Admission::Go,
        })
    }
    pub async fn sandbox_ready(&self, job_id: i64) -> Result<()> {
        self.post(&format!("/internal/jobs/{job_id}/sandbox-ready"), json!({})).await.map(|_| ())
    }

    pub async fn ended(&self, job_id: i64) -> Result<()> {
        self.post(&format!("/internal/jobs/{job_id}/ended"), json!({})).await.map(|_| ())
    }
    /// The run's PR; None when GitHub did not answer.
    pub async fn pull(&self, run_id: i64) -> Result<Option<Pull>> {
        let v = self.get(&format!("/internal/runs/{run_id}/pull")).await?;
        match v.get("pull") {
            None | Some(Value::Null) => Ok(None),
            Some(p) => Ok(Some(serde_json::from_value(p.clone())?)),
        }
    }
    /// True when the UI skipped the run: the PR is still merged or closed when it asked GitHub again.
    pub async fn skip_closed(&self, run_id: i64) -> Result<bool> {
        let v = self.post(&format!("/internal/runs/{run_id}/skip-closed"), json!({})).await?;
        Ok(v.get("skipped").and_then(Value::as_bool).unwrap_or(false))
    }
    /// Best effort: errors are swallowed after a few tries.
    pub async fn check(&self, run_id: i64, title: &str, summary: &str) {
        let body = json!({ "title": title, "summary": summary });
        let _ = self.call(true, &format!("/internal/runs/{run_id}/check"), body, Some(3)).await;
    }
    /// Read the PR's other checks. Only the job owner can apply the decision.
    pub async fn await_checks(&self, run_id: i64, job_id: i64) -> Result<CiDecision> {
        let path = format!("/internal/runs/{run_id}/ci-decision");
        let legacy = format!("/internal/runs/{run_id}/await-checks");
        let body = json!({ "jobId": job_id, "protocol": CI_DECISION_PROTOCOL });
        let value = self.call_with_fallback(true, &path, body, None, Some(&legacy)).await?;
        match value.get("step").and_then(Value::as_str) {
            Some("go") => Ok(CiDecision::Go { note: None }),
            Some("later") => Ok(CiDecision::LegacyWait),
            Some("skipped") => Ok(CiDecision::LegacySkip),
            _ => Ok(serde_json::from_value(value)?),
        }
    }
    pub async fn git_token(&self, project_id: i64) -> Result<String> {
        let v = self.post(&format!("/internal/projects/{project_id}/git-token"), json!({})).await?;
        match v.get("token").and_then(Value::as_str) {
            Some(t) if !t.is_empty() => Ok(t.to_string()),
            _ => bail!("/internal/projects/{project_id}/git-token answered no token"),
        }
    }
    /// One bounded attempt, so a UI or GitHub outage does not stall the sandbox after its fetch.
    pub async fn revoke_git_token(&self, token: &str) -> bool {
        matches!(
            tokio::time::timeout(
                Duration::from_secs(8),
                self.attempt(true, "/internal/git-token/revoke", &json!({ "token": token })),
            )
            .await,
            Ok(Ok(_))
        )
    }
    /// A lite project's repository as a git bundle of all its branches, made by the UI from the host's
    /// checkout; the absolute path of the file under DATA_DIR. Three tries only: the UI answers 502 when
    /// git fails there, and waiting does not fix a broken repository.
    pub async fn bundle(&self, project_id: i64) -> Result<String> {
        let path = format!("/internal/projects/{project_id}/bundle");
        let v = self.call(true, &path, json!({}), Some(3)).await?;
        match v.get("file").and_then(Value::as_str) {
            Some(f) if f.starts_with('/') => Ok(f.to_string()),
            _ => bail!("{path} answered no file: {v}"),
        }
    }
    /// One request. Only a missing route can indicate an older server; the caller verifies its context.
    pub async fn access_policy(&self, run_id: i64) -> Result<Option<Value>> {
        let path = format!("/internal/runs/{run_id}/access-policy");
        let req = self.http.get(format!("{}{path}", self.base));
        let req = if self.checkout_token.is_some() {
            req.header("x-gespann-assignment", crate::authority::proof(&self.signing_secret, &self.token, "GET", &path, &[]))
        } else { req };
        let res = req.bearer_auth(&self.token).header(ACCESS_FORMAT_HEADER, ACCESS_FORMAT_NUMBER).send().await?;
        // A previous server's catch-all GET serves the web app (or its build notice).
        // Its authenticated context must still confirm the previous protocol.
        let html = res.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).is_some_and(|v| v.starts_with("text/html"));
        match res.status().as_u16() {
            200 if html => Ok(None),
            503 => {
                if res.text().await? == "The web app is not built. Run npm run build." { Ok(None) }
                else { Err(PolicyError("repository unavailable. Rerun the pull request.").into()) }
            }
            200 => {
                let v: Value = res.json().await?;
                for plan in [&v["pr"], &v["base"]] {
                    if !(plan["grant"].is_array() && plan["access"].is_array() && plan["uses"].is_array() && plan["instruction"].is_string()) {
                        bail!("invalid policy response");
                    }
                }
                Ok(Some(v))
            }
            404 => {
                if res.json::<Value>().await.is_ok_and(|v| v["error"] == "run not found") {
                    return Err(MissingTarget(anyhow!("run not found")).into());
                }
                Ok(None)
            }
            401 | 403 => Err(PolicyError("permission denied. Give the GitHub App Contents read access to this repository.").into()),
            408 | 504 => Err(PolicyError("timeout. Rerun the pull request.").into()),
            429 => Err(PolicyError("rate limit. Rerun the pull request.").into()),
            _ => Err(PolicyError("repository unavailable. Rerun the pull request.").into()),
        }
    }

    pub async fn context(&self, run_id: i64) -> Result<Context> {
        let v = self.get(&format!("/internal/runs/{run_id}/context")).await?;
        Ok(serde_json::from_value(v)?)
    }
    pub async fn report(&self, run_id: i64, job_id: i64, judged: Option<&Value>, files: &[String]) -> Result<()> {
        let body = json!({ "jobId": job_id, "judged": judged, "files": files });
        self.post(&format!("/internal/runs/{run_id}/report"), body).await.map(|_| ())
    }
}

fn clip(s: &str) -> String {
    let s = s.trim();
    match s.char_indices().nth(500) {
        Some((i, _)) => format!("{}…", &s[..i]),
        None => s.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use aws_lc_rs::hmac;
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn access_policy_sends_job_assignment_proof_with_split_tokens() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let body = r#"{"pr":{"grant":[],"access":[],"uses":[],"instruction":""},"base":{"grant":[],"access":[],"uses":[],"instruction":""}}"#;
        let srv = tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let mut got = Vec::new();
            loop {
                let k = s.read(&mut buf).await.unwrap_or(0);
                if k == 0 { break; }
                got.extend_from_slice(&buf[..k]);
                if got.windows(4).any(|w| w == b"\r\n\r\n") { break; }
            }
            let reply = format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
            let _ = s.write_all(reply.as_bytes()).await;
            let _ = s.shutdown().await;
            String::from_utf8_lossy(&got).into_owned()
        });
        let control = "c".repeat(40);
        let checkout = "x".repeat(40);
        let ui = Ui::new(&base, "legacy").with_internal_tokens(Some(&(control.clone(), checkout)));
        let job = crate::db::Job {
            id: 42,
            project_id: 7,
            kind: "run".into(),
            status: "running".into(),
            run_id: Some(9),
            owner: Some("worker-1".into()),
            restarts: 1,
            ..Default::default()
        };
        assert!(crate::authority::job(&job, ui.access_policy(9)).await.unwrap().is_some());
        let req = srv.await.unwrap();
        assert!(req.starts_with("GET /internal/runs/9/access-policy "), "{req}");
        assert!(req.contains(&format!("authorization: Bearer {control}")), "{req}");
        let header = req
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("x-gespann-assignment").then(|| value.trim())
            })
            .expect("x-gespann-assignment header must be sent");
        let (payload, tag) = header.split_once('.').expect("payload.tag");
        let key = hmac::Key::new(hmac::HMAC_SHA256, b"legacy");
        hmac::verify(&key, format!("gespann-request-v1:{control}:{payload}").as_bytes(), &hex::decode(tag).unwrap()).expect("valid HMAC");
        let decoded: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).unwrap()).unwrap();
        assert_eq!(decoded[0], json!(["job", 42, "worker-1", 1]));
        assert_eq!(decoded[2], "GET");
        assert_eq!(decoded[3], "/internal/runs/9/access-policy");
        assert_eq!(decoded[4], "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    }
}
