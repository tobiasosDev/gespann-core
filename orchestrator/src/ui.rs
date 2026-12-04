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

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CiDecision {
    Go { note: Option<String> },
    Wait { ms: i64, line: String },
    Skip { reason: String },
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

/// The key protocol this worker speaks (`ACCESS_FORMAT` in src/verify/access.ts): it asks the server for
/// the approved key policy and writes `{ policy, keys }` for the sandbox runner. Sent with every call, so
/// the server can tell an older worker, which hands keys out the old way, from this one.
pub const ACCESS_FORMAT: &str = "2";
/// `ACCESS_FORMAT` as a number, to compare with what the server and the sandbox runner announce.
pub const ACCESS_FORMAT_NUMBER: u32 = 2;
const ACCESS_FORMAT_HEADER: &str = "x-gespann-access-format";

/// How long a run waits for the approved key policy, in all, before it goes on without keys (`Ui::access_policy_until`).
/// A server may restart, and compatible server versions may answer side by side for a while during an upgrade, the
/// older one without a policy route. Three minutes cover an ordinary restart and such an overlap.
pub const POLICY_WAIT: Duration = Duration::from_secs(180);

/// Whether the caller stopped waiting (a cancelled or superseded run).
pub type Stop<'a> = dyn Fn() -> bool + Send + Sync + 'a;

/// Resolves once `stop` says so; checked four times a second.
async fn stopped(stop: &Stop<'_>) {
    while !stop() {
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}
const FIRST_BACKOFF: Duration = Duration::from_secs(1);
const MAX_BACKOFF: Duration = Duration::from_secs(30);
/// One request; the UI answers within this or the attempt counts as a connection error.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

impl Ui {
    pub fn new(base: &str, session_secret: &str) -> Ui {
        let http = crate::http().timeout(REQUEST_TIMEOUT).build().unwrap_or_default();
        Ui { base: base.trim_end_matches('/').to_string(), token: internal_token(session_secret), http, patience: std::time::Duration::from_secs(20 * 60) }
    }

    /// For tests: give up sooner.
    pub fn with_patience(mut self, patience: std::time::Duration) -> Ui {
        self.patience = patience;
        self
    }

    async fn attempt(&self, post: bool, path: &str, body: &Value) -> std::result::Result<Value, Failure> {
        let url = format!("{}{path}", self.base);
        let req = if post { self.http.post(&url).json(body) } else { self.http.get(&url) };
        let res = req.bearer_auth(&self.token).header(ACCESS_FORMAT_HEADER, ACCESS_FORMAT).send().await.map_err(|e| Failure::Retry(anyhow!("{} {path}: {e}", if post { "POST" } else { "GET" })))?;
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
        let value = self.call_with_fallback(true, &path, json!({ "jobId": job_id }), None, Some(&legacy)).await?;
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
    /// The run's approved key policy, asked until `deadline` (`within`): the server restarting (no connection,
    /// 5xx), a server of the previous release answering next to the current one (404, no route), the policy's own sources
    /// not answering (503), or anything that is not a policy. A run the server no longer knows ends at once.
    pub async fn access_policy_until(&self, run_id: i64, deadline: Instant, tries: Option<u32>, stop: &Stop<'_>) -> Result<Value> {
        let policy = |v: &Value| v.get("pr").is_some_and(Value::is_object) && v.get("base").is_some_and(Value::is_object);
        self.within(&format!("/internal/runs/{run_id}/access-policy"), deadline, tries, stop, &policy).await
    }

    /// The run's context, asked until `deadline` (`within`): what announces the server's key protocol.
    pub async fn context_until(&self, run_id: i64, deadline: Instant, stop: &Stop<'_>) -> Result<Context> {
        let v = self.within(&format!("/internal/runs/{run_id}/context"), deadline, None, stop, &|v| v.is_object()).await?;
        Ok(serde_json::from_value(v)?)
    }

    /// A GET asked again with backoff (1 s doubling to 30 s) until an answer `accept` takes, at most `tries`
    /// times, and never past `deadline`: each request gets only the time left, and so does each pause. `stop`
    /// is checked during both, so a cancelled or superseded run stops waiting at once. A run or job the server
    /// no longer knows ends at once too.
    async fn within(&self, path: &str, deadline: Instant, tries: Option<u32>, stop: &Stop<'_>, accept: &(dyn Fn(&Value) -> bool + Sync)) -> Result<Value> {
        let start = Instant::now();
        let mut wait = FIRST_BACKOFF;
        let mut n = 0u32;
        loop {
            if stop() {
                bail!("{path}: the run was cancelled while it waited");
            }
            n += 1;
            let left = deadline.saturating_duration_since(Instant::now());
            let err = tokio::select! {
                answer = tokio::time::timeout(left, self.attempt(false, path, &Value::Null)) => match answer {
                    Ok(Ok(v)) if accept(&v) => return Ok(v),
                    Ok(Ok(v)) => anyhow!("{path}: unexpected answer: {}", clip(&v.to_string())),
                    Ok(Err(Failure::Fatal(e))) if e.is::<MissingTarget>() => return Err(e),
                    Ok(Err(Failure::Fatal(e) | Failure::NotFound(e) | Failure::Retry(e))) => e,
                    Err(_) => anyhow!("{path}: no answer within the {} s left", left.as_secs()),
                },
                () = stopped(stop) => bail!("{path}: the run was cancelled while it waited"),
            };
            if tries.is_some_and(|t| n >= t) || Instant::now() + wait > deadline {
                return Err(err.context(format!("no answer after {n} tries in {} s", start.elapsed().as_secs())));
            }
            tokio::select! {
                () = tokio::time::sleep(wait) => {}
                () = stopped(stop) => bail!("{path}: the run was cancelled while it waited"),
            }
            wait = (wait * 2).min(MAX_BACKOFF);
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
