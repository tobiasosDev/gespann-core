//! A sandbox service over HTTP (`SANDBOX_PROVIDER=remote`): every `Sandboxes` call is one request to
//! `SANDBOX_REMOTE_URL`, so a hosted service can bring sandboxes of any vendor through an adapter of its
//! own. The protocol: docs/remote-sandboxes.md.

use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use async_trait::async_trait;
use base64::Engine;
use reqwest::{Method, StatusCode};
use serde::Deserialize;
use serde_json::{json, Value};

use super::scripts::q;
use super::{CommandResult, CreateOpts, ProcState, ProcessStatus, Purpose, Sandboxes};

/// What `GET /info` answers once at startup.
#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    /// For logs and the job log users read (e.g. "cloud").
    pub kind: String,
    /// The sandboxes' home directory; the same for every sandbox.
    pub home: String,
    /// Supported proof download protocols, read once on connect.
    #[serde(default)]
    pub downloads: Vec<String>,
    /// How many jobs the service allows at once.
    #[serde(default)]
    pub max_jobs: Option<u32>,
    /// Supports caller-keyed allocation and the matching lookup endpoint.
    #[serde(default)]
    pub recoverable_creates: bool,
    /// Poll background processes no more often than this.
    #[serde(default)]
    pub poll_seconds: Option<u64>,
    /// Runs before every job, after gespann is installed (`Sandboxes::job_script`).
    #[serde(default)]
    pub job_script: Option<String>,
    /// How to drive the sandbox's browser, for the prompts.
    #[serde(default)]
    pub tester_note: Option<String>,
}

#[derive(Clone)]
pub struct Remote {
    base: String,
    token: String,
    http: reqwest::Client,
    info: Info,
    /// How long a call keeps trying while the service does not answer (a deploy).
    patience: Duration,
}

/// The service's error answer: `{ "error": "…" }`.
#[derive(Deserialize)]
struct ErrorBody {
    error: Option<String>,
}

const STARTUP_TIMEOUT: Duration = Duration::from_secs(10 * 60);

impl Remote {
    /// Reads `/info`, waiting up to 10 minutes for the service to answer (it may deploy right now).
    pub async fn connect(url: &str, token: &str) -> Result<Remote> {
        let mut r = Remote { base: url.trim_end_matches('/').to_string(), token: token.to_string(), http: client()?, info: Info::default(), patience: STARTUP_TIMEOUT };
        let response = tokio::time::timeout(STARTUP_TIMEOUT, r.call(Method::GET, "/info", None)).await
            .context("sandbox service: /info timed out after 10 minutes")?
            .context("sandbox service")?;
        let info: Info = serde_json::from_value(response).context("sandbox service: /info")?;
        if info.home.is_empty() || !info.home.starts_with('/') {
            bail!("sandbox service: /info has no absolute home");
        }
        r.info = info;
        Ok(r)
    }

    /// For tests: a service that answers at once, or not at all.
    pub fn with_patience(mut self, patience: Duration) -> Remote {
        self.patience = patience;
        self
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base)
    }

    /// Reads can recover from a deploy that cuts an in-flight response, including its body.
    /// Ambiguous transport failures are never replayed for mutations.
    async fn send(&self, method: Method, path: &str, body: Option<&Value>) -> Result<(StatusCode, Vec<u8>)> {
        let started = Instant::now();
        let mut wait = Duration::from_millis(500);
        let read = method == Method::GET;
        let retry_status = read || method == Method::DELETE;
        loop {
            let mut req = self.http.request(method.clone(), self.url(path)).bearer_auth(&self.token);
            if let Some(b) = body {
                req = req.json(b);
            }
            if read {
                let attempt_limit = if path.contains("/download?") { 240 } else { 90 };
                req = req.timeout(self.patience.saturating_sub(started.elapsed()).min(Duration::from_secs(attempt_limit)));
            }
            let retry_why = match req.send().await {
                Ok(res) => {
                    let status = res.status();
                    if status == StatusCode::SERVICE_UNAVAILABLE
                        || (retry_status && matches!(status, StatusCode::TOO_MANY_REQUESTS | StatusCode::BAD_GATEWAY | StatusCode::GATEWAY_TIMEOUT))
                    {
                        status.to_string()
                    } else {
                        match res.bytes().await {
                            Ok(bytes) => return Ok((status, bytes.to_vec())),
                            Err(e) if read => format!("{e}"),
                            Err(e) => return Err(anyhow!("sandbox service {method} {path}: {e}")),
                        }
                    }
                }
                Err(e) if e.is_connect() || (read && (e.is_request() || e.is_timeout())) => format!("{e}"),
                Err(e) => return Err(anyhow!("sandbox service {method} {path}: {e}")),
            };
            if started.elapsed() + wait > self.patience {
                bail!("sandbox service {method} {path}: no answer for {} s ({retry_why})", started.elapsed().as_secs());
            }
            tokio::time::sleep(wait).await;
            wait = (wait * 2).min(Duration::from_secs(15));
        }
    }

    /// A JSON call; a non-2xx answer is an error with the service's message.
    async fn call(&self, method: Method, path: &str, body: Option<Value>) -> Result<Value> {
        let (status, bytes) = self.send(method.clone(), path, body.as_ref()).await?;
        let text = String::from_utf8_lossy(&bytes);
        let reports_timing = method == Method::POST && (path == "/sandboxes" || path.ends_with("/running"));
        if let Some(body) = reports_timing.then(|| serde_json::from_str(&text).ok()).flatten() {
            crate::timing::provider_events(&body);
        }
        if !status.is_success() {
            bail!("sandbox service {method} {path}: {status} {}", error_text(&text));
        }
        if text.trim().is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_str(&text).with_context(|| format!("sandbox service {method} {path}: not JSON"))
    }

    /// `call`, but a 404 is None.
    async fn call_opt(&self, method: Method, path: &str, body: Option<Value>) -> Result<Option<Value>> {
        let (status, bytes) = self.send(method.clone(), path, body.as_ref()).await?;
        if status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !status.is_success() {
            bail!("sandbox service {method} {path}: {status} {}", error_text(&String::from_utf8_lossy(&bytes)));
        }
        Ok(Some(serde_json::from_slice(&bytes).unwrap_or(Value::Null)))
    }

    async fn create_sandbox(&self, key: Option<&str>, opts: CreateOpts) -> Result<String> {
        let labels: serde_json::Map<String, Value> = opts.labels.into_iter().map(|(k, v)| (k, Value::String(v))).collect();
        let purpose = match opts.purpose {
            Purpose::Project => "project",
            Purpose::Login => "login",
        };
        let mut body = json!({ "name": opts.name, "purpose": purpose, "labels": labels, "ttlSeconds": opts.ttl_seconds });
        if let Some(key) = key {
            super::check_create_key(key)?;
            body["createKey"] = json!(key);
        }
        let r = self.call(Method::POST, "/sandboxes", Some(body)).await?;
        let id = str_of(&r, "id");
        if id.is_empty() {
            bail!("sandbox service: POST /sandboxes answered no id");
        }
        Ok(id)
    }

    /// Retry a streaming GET until the headers arrive. The caller owns the body and its deadline.
    async fn open(&self, path: &str) -> Result<reqwest::Response> {
        let started = Instant::now();
        let mut wait = Duration::from_millis(500);
        loop {
            let req = self.http.get(self.url(path)).bearer_auth(&self.token);
            let attempt = self.patience.saturating_sub(started.elapsed()).min(Duration::from_secs(90));
            let retry_why = match tokio::time::timeout(attempt, req.send()).await {
                Ok(Ok(res)) if matches!(
                    res.status(),
                    StatusCode::SERVICE_UNAVAILABLE | StatusCode::TOO_MANY_REQUESTS
                        | StatusCode::BAD_GATEWAY | StatusCode::GATEWAY_TIMEOUT
                ) => res.status().to_string(),
                Ok(Ok(res)) => return Ok(res),
                Ok(Err(e)) if e.is_connect() || e.is_request() || e.is_timeout() => e.to_string(),
                Ok(Err(e)) => return Err(anyhow!("sandbox service GET {path}: {e}")),
                Err(_) => "timed out waiting for response headers".to_string(),
            };
            if started.elapsed() + wait > self.patience {
                bail!("sandbox service GET {path}: no answer for {} s ({retry_why})", started.elapsed().as_secs());
            }
            tokio::time::sleep(wait).await;
            wait = (wait * 2).min(Duration::from_secs(15));
        }
    }

    async fn stream_proof(&self, p: &str, dest: &mut super::ProofSink<'_>, limit: u64) -> Result<u64> {
        let mut res = self.open(p).await?;
        let status = res.status();
        if !status.is_success() {
            const ERROR_BYTES: usize = 4096;
            let mut detail = Vec::new();
            while detail.len() < ERROR_BYTES {
                let Ok(Some(chunk)) = res.chunk().await else { break };
                detail.extend_from_slice(&chunk[..chunk.len().min(ERROR_BYTES - detail.len())]);
            }
            bail!("sandbox service GET {p}: {status} {}", error_text(&String::from_utf8_lossy(&detail)));
        }
        if res.content_length().is_some_and(|n| n > limit) {
            bail!("proof exceeds the listed size of {limit} bytes");
        }
        let mut bytes = 0;
        while let Some(chunk) = res.chunk().await? {
            bytes += chunk.len() as u64;
            if bytes > limit {
                bail!("proof exceeds the listed size of {limit} bytes");
            }
            dest.write(&chunk).await?;
        }
        Ok(bytes)
    }

    fn sandbox(id: &str) -> String {
        format!("/sandboxes/{}", enc(id))
    }
}

fn client() -> Result<reqwest::Client> {
    // Generous: `running` may wait for a stopped sandbox to resume, `exec` for a command's timeout.
    Ok(crate::http().connect_timeout(Duration::from_secs(10)).timeout(Duration::from_secs(30 * 60)).build()?)
}

fn error_text(text: &str) -> String {
    let msg = serde_json::from_str::<ErrorBody>(text).ok().and_then(|b| b.error).unwrap_or_else(|| text.to_string());
    msg.chars().take(500).collect()
}

/// Percent-encodes everything but unreserved characters, for a path segment or a query value.
fn enc(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn str_of(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).unwrap_or_default().to_string()
}

#[async_trait]
impl Sandboxes for Remote {
    fn kind(&self) -> &str {
        if self.info.kind.is_empty() {
            "remote"
        } else {
            &self.info.kind
        }
    }

    async fn create(&self, opts: CreateOpts) -> Result<String> {
        self.create_sandbox(None, opts).await
    }

    fn recoverable_creates(&self) -> bool {
        self.info.recoverable_creates
    }

    async fn create_as(&self, key: &str, opts: CreateOpts) -> Result<String> {
        self.create_sandbox(self.recoverable_creates().then_some(key), opts).await
    }

    async fn find_create(&self, key: &str) -> Result<Option<String>> {
        if !self.recoverable_creates() {
            return Ok(None);
        }
        super::check_create_key(key)?;
        let Some(r) = self.call_opt(Method::GET, &format!("/sandbox-creates/{}", enc(key)), None).await? else { return Ok(None) };
        let id = str_of(&r, "id");
        if id.is_empty() {
            bail!("sandbox service: create lookup answered no id");
        }
        Ok(Some(id))
    }

    async fn exists(&self, id: &str) -> Result<bool> {
        Ok(self.call_opt(Method::GET, &Self::sandbox(id), None).await?.is_some())
    }

    fn home(&self, _id: &str) -> String {
        self.info.home.clone()
    }

    async fn ensure_running(&self, id: &str) -> Result<()> {
        self.call(Method::POST, &format!("{}/running", Self::sandbox(id)), Some(json!({}))).await.map(|_| ())
    }

    async fn keep_alive(&self, id: &str) -> Result<()> {
        self.call(Method::POST, &format!("{}/keep-alive", Self::sandbox(id)), Some(json!({}))).await.map(|_| ())
    }

    async fn stop(&self, id: &str) -> Result<()> {
        self.call(Method::POST, &format!("{}/stop", Self::sandbox(id)), Some(json!({}))).await.map(|_| ())
    }

    async fn remove(&self, id: &str) -> Result<()> {
        self.call_opt(Method::DELETE, &Self::sandbox(id), None).await.map(|_| ())
    }

    async fn exec(&self, id: &str, command: &str, timeout_secs: u64) -> Result<CommandResult> {
        let r = self.call(Method::POST, &format!("{}/exec", Self::sandbox(id)), Some(json!({ "command": command, "timeoutSeconds": timeout_secs }))).await?;
        let timed_out = r.get("timedOut").and_then(Value::as_bool).unwrap_or(false);
        Ok(CommandResult {
            exit_code: if timed_out { None } else { r.get("exitCode").and_then(Value::as_i64).map(|c| c as i32) },
            stdout: str_of(&r, "stdout"),
            stderr: str_of(&r, "stderr"),
            timed_out,
        })
    }

    async fn start(&self, id: &str, command: &str) -> Result<u64> {
        let r = self.call(Method::POST, &format!("{}/processes", Self::sandbox(id)), Some(json!({ "command": command }))).await?;
        r.get("pid").and_then(Value::as_u64).ok_or_else(|| anyhow!("sandbox service: POST processes answered no pid"))
    }

    async fn status(&self, id: &str, pid: u64, tail_bytes: usize) -> Result<ProcessStatus> {
        let r = self.call(Method::GET, &format!("{}/processes/{pid}?tailBytes={tail_bytes}", Self::sandbox(id)), None).await?;
        let state = match r.get("state").and_then(Value::as_str) {
            Some("running") => ProcState::Running,
            Some("exited") => ProcState::Exited,
            Some("lost") => ProcState::Lost,
            other => bail!("sandbox service: process state {other:?}"),
        };
        Ok(ProcessStatus { state, exit_code: r.get("exitCode").and_then(Value::as_i64).map(|c| c as i32), stdout: str_of(&r, "stdout"), stderr: str_of(&r, "stderr") })
    }

    async fn kill(&self, id: &str, pid: u64) -> Result<()> {
        self.call_opt(Method::DELETE, &format!("{}/processes/{pid}", Self::sandbox(id)), None).await.map(|_| ())
    }

    async fn read_file(&self, id: &str, path: &str) -> Result<Option<String>> {
        let r = self.call_opt(Method::GET, &format!("{}/file?path={}", Self::sandbox(id), enc(path)), None).await?;
        Ok(r.map(|v| str_of(&v, "content")))
    }

    async fn write_file(&self, id: &str, path: &str, content: &[u8]) -> Result<()> {
        let b64 = base64::engine::general_purpose::STANDARD.encode(content);
        self.call(Method::PUT, &format!("{}/file", Self::sandbox(id)), Some(json!({ "path": path, "base64": b64 }))).await.map(|_| ())
    }

    async fn download(&self, id: &str, path: &str) -> Result<Vec<u8>> {
        let p = format!("{}/download?path={}", Self::sandbox(id), enc(path));
        let (status, bytes) = self.send(Method::GET, &p, None).await?;
        if !status.is_success() {
            bail!("sandbox service GET {p}: {status} {}", error_text(&String::from_utf8_lossy(&bytes)));
        }
        Ok(bytes)
    }

    async fn download_to(&self, id: &str, root: &str, path: &str, dest: &mut super::ProofSink<'_>, limit: u64) -> Result<u64> {
        if self.info.downloads.iter().any(|cap| cap == "rooted") {
            let p = format!("{}/download?root={}&relative={}", Self::sandbox(id), enc(root), enc(path));
            return self.stream_proof(&p, dest, limit).await;
        }

        // Older services only download by absolute path. Stage from the checked handle
        // inside the sandbox, and release the snapshot even if collection is cancelled.
        let snapshot = format!("/tmp/gespann-proof-{:032x}", rand::random::<u128>());
        let script = super::scripts::proof_command(&self.info.home, root, path);
        let command = format!("{script} {} {limit}", q(&snapshot));
        let legacy = format!("{}/download?path={}", Self::sandbox(id), enc(&snapshot));
        let remote = self.clone();
        let sandbox = id.to_owned();
        let (ready, staged) = tokio::sync::oneshot::channel();
        let (release, released) = tokio::sync::oneshot::channel::<()>();
        let cleanup = tokio::spawn(async move {
            let result = remote.exec(&sandbox, &command, 120).await.and_then(|r| {
                if r.exit_code == Some(0) { Ok(()) } else { bail!("could not stage the requested proof file") }
            });
            if ready.send(result).is_ok() { let _ = released.await; }
            let _ = remote.exec(&sandbox, &format!("rm -f {}", q(&snapshot)), 15).await;
        });
        let result = match staged.await? {
            Ok(()) => self.stream_proof(&legacy, dest, limit).await,
            Err(error) => Err(error),
        };
        drop(release);
        cleanup.await?;
        result
    }

    async fn capacity(&self) -> Result<Option<(u32, f64)>> {
        Ok(None)
    }

    async fn start_recording(&self, id: &str, file: &str) -> Result<()> {
        self.call(Method::POST, &format!("{}/recording", Self::sandbox(id)), Some(json!({ "file": file }))).await.map(|_| ())
    }

    async fn stop_recording(&self, id: &str) -> Result<()> {
        self.call_opt(Method::DELETE, &format!("{}/recording", Self::sandbox(id)), None).await.map(|_| ())
    }

    async fn mark_recording_time(&self, id: &str, path: &str) {
        // This is best-effort and uses the mirror's clock inside the sandbox.
        let _ = self.exec(id, &format!("date +%s.%N > {}", q(path)), 10).await;
    }

    fn job_script(&self, _home: &str) -> Option<String> {
        self.info.job_script.clone().filter(|s| !s.trim().is_empty())
    }

    fn tester_note(&self) -> Option<String> {
        self.info.tester_note.clone().filter(|s| !s.trim().is_empty())
    }

    fn max_jobs(&self) -> Option<u32> {
        self.info.max_jobs
    }

    fn min_poll(&self) -> Duration {
        Duration::from_secs(self.info.poll_seconds.unwrap_or(0).min(60))
    }
}
