//! The model relay: an agent step's model calls leave the sandbox through the orchestrator, which adds the
//! owner's (or the instance's) API key and forwards them to that provider's API host. The sandbox gets only
//! the relay's address and a token for one agent step: bound to the job, the step, the provider and its
//! upstream host, refused once the step ends or after a hard limit, and useless at the vendor itself.
//!
//! The relay forwards only the provider's model routes, never follows a redirect, passes the stream
//! through untouched, bounds request size, rate and idle time, and never logs a body or the key.
//! A relay failure during a step is a `RelayFault`: the run could not test, which is never a verdict.
//! See docs/self-host.md#tester-model-relay.
use std::collections::HashMap;
use std::fmt;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{ensure, Result};
use axum::body::{Body, Bytes};
use axum::extract::{Path, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::Router;
use futures::{Stream, StreamExt, TryStreamExt};
use rand::RngCore;
use rusqlite::{params, OptionalExtension};
use sha2::{Digest, Sha256};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::codex::{open, seal, Agent, Provider};
use crate::db::Db;
use crate::journal::Journal;
use crate::sandbox::Sandboxes;
use crate::Ctx;

/// No grant outlives this, whatever the step's own limit.
const MAX_SECONDS: i64 = 12 * 3600;
/// One request body. Codex resends the whole conversation, screenshots included, with every turn.
const MAX_BODY: u64 = 64 * 1024 * 1024;
/// An error answer from the provider is read whole (to take a key it might echo out of it), up to this.
const MAX_ERROR_BODY: usize = 64 * 1024;
/// Requests of one grant at once, and per minute. A tester makes one model call at a time, a few per minute.
const GRANT_CONCURRENT: usize = 16;
const GRANT_PER_MINUTE: u32 = 600;
/// Requests of all grants at once.
const MAX_IN_FLIGHT: usize = 256;
/// Until the provider answers with its headers (its streams start at once; a long think comes as events).
const ANSWER_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// Silence on a request or response stream before the relay ends it.
const IDLE_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// How often a forwarded call checks that its step still runs.
const REVOKE_POLL: Duration = Duration::from_secs(1);
const TOKEN_PREFIX: &str = "gsp-run-";
const TOKEN_LEN: usize = 72;

/// Why the relay could not carry a step's model calls. The step could not test: never a verdict on the PR.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayFault(pub String);

impl fmt::Display for RelayFault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Could not test: {}", self.0)
    }
}

impl std::error::Error for RelayFault {}

/// True when `e` (or what caused it) is a relay failure.
pub fn is_fault(e: &anyhow::Error) -> bool {
    e.chain().any(|c| c.downcast_ref::<RelayFault>().is_some())
}

/// The provider names in relay addresses, and where each one's calls go.
fn upstream(provider: &str) -> Option<&'static str> {
    match provider {
        "openrouter" => Some("https://openrouter.ai/api/v1"),
        "claude" => Some("https://api.anthropic.com"),
        "grok" => Some("https://api.x.ai/v1"),
        _ => None,
    }
}

/// The calls each client makes for a model turn (checked against Codex 0.172, Claude Code 2.1.332 and Grok
/// 1.0.100). Everything else is refused.
fn allowed(provider: &str, method: &Method, path: &str) -> bool {
    matches!(
        (provider, method, path),
        ("openrouter" | "endpoint" | "grok", &Method::POST, "responses" | "responses/compact")
            | ("grok", &Method::POST, "chat/completions")
            | ("grok", &Method::GET, "models" | "api-key")
            | ("claude", &Method::POST, "v1/messages" | "v1/messages/count_tokens")
            | ("claude", &Method::GET, "v1/models")
    )
}

/// Request headers the provider needs; the caller's own credentials and everything else stay behind.
const REQUEST_HEADERS: [&str; 7] = ["accept", "content-type", "anthropic-version", "anthropic-beta", "http-referer", "x-title", "user-agent"];
const RESPONSE_HEADERS: [&str; 6] = ["content-type", "content-encoding", "cache-control", "retry-after", "request-id", "x-request-id"];

fn digest(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

/// The relay's routes: `/model/healthz` and `/model/{job}/{provider}/{step}/{path}`.
pub fn router(db: Db, secret: String) -> Result<Router> {
    let client = crate::http().redirect(reqwest::redirect::Policy::none()).connect_timeout(Duration::from_secs(10)).build()?;
    let relay = Relay { db, secret, client, grants: Mutex::default(), in_flight: Arc::new(Semaphore::new(MAX_IN_FLIGHT)) };
    Ok(Router::new()
        .route("/model/healthz", get(|| async { "ready" }))
        .route("/model/{job}/{provider}/{step}/{*path}", any(forward))
        .with_state(Arc::new(relay)))
}

struct Relay {
    db: Db,
    secret: String,
    client: reqwest::Client,
    /// Per token hash: requests running now, and the current minute's count.
    grants: Mutex<HashMap<String, Use>>,
    in_flight: Arc<Semaphore>,
}

#[derive(Default)]
struct Use {
    running: usize,
    minute: Option<Instant>,
    count: u32,
}

/// Holds one request's places; frees them when the response (or its stream) is dropped.
struct Slot {
    relay: Arc<Relay>,
    hash: String,
    _permit: OwnedSemaphorePermit,
}

impl Drop for Slot {
    fn drop(&mut self) {
        let mut grants = self.relay.grants.lock().expect("relay grants");
        if let Some(u) = grants.get_mut(&self.hash) {
            u.running = u.running.saturating_sub(1);
            if u.running == 0 && u.minute.is_none_or(|m| m.elapsed() >= Duration::from_secs(60)) {
                grants.remove(&self.hash);
            }
        }
    }
}

/// The grant a token stands for, while its step runs.
const ACTIVE: &str = "from model_grants g join jobs j on j.id = g.job
    where g.job = ?1 and g.step = ?2 and g.provider = ?3 and g.token_hash = ?4 and g.expires > unixepoch()
    and j.status = 'running' and j.owner is not null
    and not exists (select 1 from runs r where r.id = j.run_id and r.status = 'cancelled')
    and not exists (select 1 from job_steps s where s.job_id = g.job and s.key in (g.launch, g.step || '.done'))";

struct Call {
    job: i64,
    step: String,
    provider: String,
    hash: String,
}

impl Relay {
    /// A place for one more request of this grant; None: too many.
    fn take(self: &Arc<Self>, hash: &str) -> Option<Slot> {
        let permit = self.in_flight.clone().try_acquire_owned().ok()?;
        let mut grants = self.grants.lock().expect("relay grants");
        let u = grants.entry(hash.to_owned()).or_default();
        if u.minute.is_none_or(|m| m.elapsed() >= Duration::from_secs(60)) {
            u.minute = Some(Instant::now());
            u.count = 0;
        }
        if u.running >= GRANT_CONCURRENT || u.count >= GRANT_PER_MINUTE {
            return None;
        }
        u.running += 1;
        u.count += 1;
        Some(Slot { relay: self.clone(), hash: hash.to_owned(), _permit: permit })
    }

    fn active(&self, c: &Call) -> bool {
        matches!(self.db.with(|db| db.query_row(&format!("select exists(select 1 {ACTIVE})"), params![c.job, c.step, c.provider, c.hash], |r| r.get::<_, bool>(0))), Ok(true))
    }

    /// Ends when the call's step ended or its grant ran out.
    async fn revoked(self: Arc<Self>, c: Arc<Call>) {
        loop {
            tokio::time::sleep(REVOKE_POLL).await;
            if !self.active(&c) {
                return;
            }
        }
    }

    fn fault(&self, c: &Call, reason: &str) {
        crate::log("warn", &format!("model relay: job {} step {}: {reason}", c.job, c.step));
        let _ = self.db.with(|db| db.execute("update model_grants set fault = ?1 where job = ?2 and step = ?3 and token_hash = ?4", params![reason, c.job, c.step, c.hash]));
    }

    fn fault_response(&self, c: &Call, reason: &str) -> Response {
        self.fault(c, reason);
        (StatusCode::BAD_GATEWAY, format!("gespann model relay: {reason}")).into_response()
    }
}

fn busy() -> Response {
    (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "1")], "gespann model relay: too many requests for this step").into_response()
}

/// The run token a client sent: Claude Code's `x-api-key`, everyone else's bearer token.
fn token_of(headers: &HeaderMap) -> Option<&str> {
    let bearer = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|s| s.strip_prefix("Bearer "));
    let key = headers.get("x-api-key").and_then(|v| v.to_str().ok());
    [key, bearer].into_iter().flatten().find(|t| t.len() == TOKEN_LEN && t.starts_with(TOKEN_PREFIX))
}

type ByteStream = Pin<Box<dyn Stream<Item = Result<Bytes, std::io::Error>> + Send>>;

/// `s`, ended with an error after `IDLE_TIMEOUT` of silence or once more than `max` bytes went through
/// (then `over` is set).
fn guarded<S, E>(s: S, max: Option<u64>, over: Arc<AtomicBool>) -> ByteStream
where
    S: Stream<Item = Result<Bytes, E>> + Send + 'static,
    E: fmt::Display,
{
    Box::pin(futures::stream::unfold((Some(Box::pin(s)), 0u64), move |(s, n)| {
        let over = over.clone();
        async move {
            let mut s = s?;
            let item = match tokio::time::timeout(IDLE_TIMEOUT, s.next()).await {
                Err(_) => return Some((Err(std::io::Error::other("idle")), (None, n))),
                Ok(None) => return None,
                Ok(Some(item)) => item,
            };
            match item {
                Err(e) => Some((Err(std::io::Error::other(e.to_string())), (None, n))),
                Ok(b) => {
                    let n = n + b.len() as u64;
                    if max.is_some_and(|m| n > m) {
                        over.store(true, Ordering::Relaxed);
                        return Some((Err(std::io::Error::other("too large")), (None, n)));
                    }
                    Some((Ok(b), (Some(s), n)))
                }
            }
        }
    }))
}

async fn forward(State(relay): State<Arc<Relay>>, Path((job, provider, step, path)): Path<(i64, String, String, String)>, request: Request) -> Response {
    let query = request.uri().query();
    if !allowed(&provider, request.method(), &path) || !matches!(query, None | Some("beta=true")) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Some(token) = token_of(request.headers()) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let call = Arc::new(Call { job, step, provider, hash: digest(token) });
    let length = request.headers().get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<u64>().ok());
    if length.is_some_and(|n| n > MAX_BODY) {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    let grant = relay.db.with(|db| {
        db.query_row(&format!("select g.upstream, g.credential {ACTIVE}"), params![call.job, call.step, call.provider, call.hash], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .optional()
    });
    let (base, credential) = match grant {
        Ok(Some(g)) => g,
        Ok(None) => return StatusCode::UNAUTHORIZED.into_response(),
        Err(_) => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
    };
    let Some(slot) = relay.take(&call.hash) else { return busy() };
    let Ok(key) = open(&relay.secret, &credential) else {
        return relay.fault_response(&call, "the relay could not open the model credential. Check that every worker uses the same SESSION_SECRET.");
    };
    let model_call = matches!(path.as_str(), "responses" | "chat/completions" | "v1/messages");
    let url = format!("{}/{path}{}", base.trim_end_matches('/'), if query.is_some() { "?beta=true" } else { "" });
    let host = reqwest::Url::parse(&url).ok().and_then(|u| u.host_str().map(str::to_owned)).unwrap_or_default();
    let (method, headers) = (request.method().clone(), request.headers().clone());
    let mut up = relay.client.request(method, url);
    for name in REQUEST_HEADERS {
        if let Some(value) = headers.get(name) {
            up = up.header(name, value);
        }
    }
    up = if call.provider == "claude" { up.header("x-api-key", key.as_str()) } else { up.bearer_auth(&key) };
    let over = Arc::new(AtomicBool::new(false));
    let body = guarded(request.into_body().into_data_stream(), Some(MAX_BODY), over.clone());
    let sent = tokio::select! {
        r = tokio::time::timeout(ANSWER_TIMEOUT, up.body(reqwest::Body::wrap_stream(body)).send()) => r,
        _ = relay.clone().revoked(call.clone()) => return StatusCode::UNAUTHORIZED.into_response(),
    };
    let upstream = match sent {
        Ok(Ok(r)) => r,
        _ if over.load(Ordering::Relaxed) => return StatusCode::PAYLOAD_TOO_LARGE.into_response(),
        Err(_) => return relay.fault_response(&call, &format!("the model API at {host} did not answer within {} minutes.", ANSWER_TIMEOUT.as_secs() / 60)),
        Ok(Err(e)) if e.is_connect() => return relay.fault_response(&call, &format!("the relay could not connect to the model API at {host}.")),
        Ok(Err(_)) => return relay.fault_response(&call, &format!("the connection to the model API at {host} failed.")),
    };
    let status = upstream.status();
    if status.is_redirection() {
        return relay.fault_response(&call, &format!("the model API at {host} answered with a redirect (HTTP {}), which the relay does not follow.", status.as_u16()));
    }
    let mut reply = Response::builder().status(status);
    for (name, value) in upstream.headers() {
        let n = name.as_str();
        if RESPONSE_HEADERS.contains(&n) || n.starts_with("x-ratelimit-") || n.starts_with("anthropic-ratelimit-") {
            reply = reply.header(name, value);
        }
    }
    if !status.is_success() {
        // The provider's own answer (a quota, a refused key, an outage): the client reports it as it would
        // without the relay. Read whole, so a key the provider might echo is taken out.
        let mut body = Vec::new();
        let mut chunks = upstream.bytes_stream();
        while body.len() < MAX_ERROR_BODY {
            match tokio::time::timeout(IDLE_TIMEOUT, chunks.next()).await {
                Ok(Some(Ok(b))) => body.extend_from_slice(&b),
                _ => break,
            }
        }
        body.truncate(MAX_ERROR_BODY);
        let text = String::from_utf8_lossy(&body).replace(key.as_str(), "[redacted]");
        return reply.header(header::CONTENT_LENGTH, HeaderValue::from(text.len())).body(Body::from(text)).unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
    }
    if call.provider == "grok" && path == "api-key" {
        // The CLI checks only that the key works; the key's name and owner stay with the relay.
        let Ok(metadata) = upstream.json::<serde_json::Value>().await else {
            return relay.fault_response(&call, "the model API returned unreadable key information.");
        };
        let status = serde_json::json!({
            "name": "gespann tester",
            "api_key_blocked": metadata["api_key_blocked"].as_bool().unwrap_or(false),
            "api_key_disabled": metadata["api_key_disabled"].as_bool().unwrap_or(false),
        });
        return ([(header::CONTENT_TYPE, "application/json")], status.to_string()).into_response();
    }
    if model_call {
        let _ = relay.db.with(|db| db.execute("update model_grants set reached = 1, fault = null where job = ?1 and step = ?2 and token_hash = ?3", params![call.job, call.step, call.hash]));
    }
    let watcher = relay.clone();
    let failed = call.clone();
    let stream = guarded(upstream.bytes_stream(), None, Arc::new(AtomicBool::new(false)))
        .inspect_err(move |_| watcher.fault(&failed, "the model response stopped before it was complete."))
        .take_until(relay.clone().revoked(call.clone()))
        // The places stay taken while the stream runs.
        .map(move |item| {
            let _ = &slot;
            item
        });
    reply.body(Body::from_stream(stream)).unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
}

/// A step's way to its model through the relay: the address its client calls and its run token.
pub struct Grant {
    pub url: String,
    pub token: String,
    job: i64,
    step: String,
    db: Db,
}

impl Grant {
    /// Revokes the token and forgets the credential, before the step's result is used. A fault the relay
    /// met during the step, unless a later call went through, comes back as the step's outcome.
    pub fn finish(self) -> Result<Option<RelayFault>> {
        let fault: Option<String> = self.db.with(|c| {
            c.query_row(
                "update model_grants set expires = 0, credential = '', sealed_token = '' where job = ?1 and step = ?2 and token_hash = ?3 returning fault",
                params![self.job, self.step, digest(&self.token)],
                |r| r.get(0),
            )
            .optional()
        })?.flatten();
        Ok(fault.map(RelayFault))
    }
}

/// The relay address the sandbox reaches; None: no relay for this sandbox, the credential goes in as before.
/// Decided outside the sandbox only, so code in it cannot turn the relay off.
async fn address(ctx: &Ctx, sb: &dyn Sandboxes, sandbox_id: &str) -> Option<String> {
    if let Some(url) = &ctx.cfg.model_relay_url {
        let url = url.trim_end_matches('/').to_owned();
        let probe = async { crate::http().timeout(Duration::from_secs(3)).build()?.get(format!("{url}/model/healthz")).send().await?.text().await };
        return match probe.await {
            Ok(body) if body == "ready" => Some(url),
            Ok(_) => {
                crate::log("warn", &format!("model relay at {url} answered its health check with something else; credentials go into the sandbox"));
                None
            }
            Err(e) => {
                crate::log("warn", &format!("model relay at {url} is unreachable ({e}); credentials go into the sandbox"));
                None
            }
        };
    }
    if ctx.cfg.model_relay_port == 0 {
        return None;
    }
    match sb.relay_host(sandbox_id).await {
        Ok(host) => host.map(|h| format!("http://{h}:{}", ctx.cfg.model_relay_port)),
        Err(e) => {
            crate::log("warn", &format!("could not find how sandbox {sandbox_id} reaches the model relay ({e:#}); credentials go into the sandbox"));
            None
        }
    }
}

/// The relay name of the job's provider, when its credential can stay outside the sandbox: an API key
/// whose client takes a base address. A ChatGPT or xAI sign-in, a Copilot token and a Claude subscription
/// token cannot.
fn relayed(ctx: &Ctx, agent: &Agent) -> Option<&'static str> {
    if agent.auth {
        return None;
    }
    match agent.provider {
        Provider::Codex if ctx.cfg.codex_api.as_ref().is_some_and(|a| a.key.is_some()) => Some("endpoint"),
        Provider::Openrouter => Some("openrouter"),
        Provider::Claude => Some("claude"),
        Provider::Grok => Some("grok"),
        Provider::Codex | Provider::Copilot => None,
    }
}

/// A grant for the agent step `step` (its sign-in journal key) whose process runs under `launch` for at
/// most `limit`; None when the step's credential goes into the sandbox as before. On a takeover the step
/// keeps the grant (or the direct credential) it started with.
#[allow(clippy::too_many_arguments)]
pub async fn grant(ctx: &Ctx, j: &Journal, step: &str, launch: &str, owner: i64, sb: &dyn Sandboxes, sandbox_id: &str, agent: &Agent, limit: Duration) -> Result<Option<Grant>> {
    if j.step_done(&format!("{step}.done"))? {
        let fault: Option<String> = ctx.db.with(|c| c.query_row("select fault from model_grants where job = ?1 and step = ?2", params![j.job_id, step], |r| r.get(0)).optional())?.flatten();
        if let Some(reason) = fault {
            return Err(RelayFault(reason).into());
        }
        return Ok(None);
    }
    let Some(provider) = relayed(ctx, agent) else { return Ok(None) };
    let existing = ctx.db.with(|c| {
        c.query_row("select sealed_token, expires > unixepoch() from model_grants where job = ?1 and step = ?2 and provider = ?3", params![j.job_id, step, provider], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?))
        })
        .optional()
    })?;
    // A step a previous worker version started with the credential itself keeps it.
    if existing.is_none() && (j.step_done(&format!("{step}.key"))? || j.step_done(&format!("{step}.auth"))?) {
        return Ok(None);
    }
    let Some(base) = address(ctx, sb, sandbox_id).await else {
        if existing.is_some() {
            return Err(RelayFault("the model relay this step started with is no longer reachable. Retry the run.".into()).into());
        }
        return Ok(None);
    };
    let url = format!("{base}/model/{}/{provider}/{step}", j.job_id);
    let token = if let Some((sealed, active)) = existing {
        if !active {
            return Err(RelayFault("the step's model relay token expired. Retry the run.".into()).into());
        }
        open(&ctx.cfg.session_secret, &sealed)?
    } else {
        let (upstream, credential) = if provider == "endpoint" {
            let api = ctx.cfg.codex_api.as_ref().expect("relayed endpoint");
            (api.base_url.clone(), seal(&ctx.cfg.session_secret, api.key.as_deref().expect("relayed endpoint key")))
        } else {
            // The key of the provider this job decided on; a missing key is reported by the direct path.
            let Some(credential) = ctx.db.agent_key(owner, agent.provider)? else { return Ok(None) };
            if provider == "claude" && open(&ctx.cfg.session_secret, &credential)?.starts_with("sk-ant-oat") {
                return Ok(None);
            }
            (upstream(provider).expect("relayed provider").to_owned(), credential)
        };
        ensure!(limit.as_secs() <= MAX_SECONDS as u64, "an agent step may run at most 12 hours");
        let mut raw = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut raw);
        let token = format!("{TOKEN_PREFIX}{}", hex::encode(raw));
        let expires = (limit.as_secs() as i64 + 60).min(MAX_SECONDS);
        ctx.db.with(|c| {
            // Grants of steps long over are of no use to anyone.
            c.execute("delete from model_grants where expires < unixepoch() - 86400", [])?;
            c.execute(
                "insert into model_grants (job, step, launch, provider, upstream, credential, token_hash, sealed_token, expires) values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, unixepoch() + ?9)",
                params![j.job_id, step, launch, provider, upstream, credential, digest(&token), seal(&ctx.cfg.session_secret, &token), expires],
            )
        })?;
        token
    };
    Ok(Some(Grant { url, token, job: j.job_id, step: step.into(), db: ctx.db.clone() }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_model_routes_of_the_grants_provider_pass() {
        assert!(allowed("endpoint", &Method::POST, "responses"));
        assert!(allowed("claude", &Method::POST, "v1/messages"));
        assert!(allowed("grok", &Method::GET, "api-key"));
        for (provider, method, path) in [
            ("endpoint", Method::GET, "responses"),
            ("endpoint", Method::POST, "chat/completions"),
            ("openrouter", Method::POST, "../responses"),
            ("openrouter", Method::POST, "keys"),
            ("claude", Method::POST, "v1/files"),
            ("claude", Method::POST, "responses"),
            ("grok", Method::DELETE, "api-key"),
            ("copilot", Method::POST, "responses"),
        ] {
            assert!(!allowed(provider, &method, path), "{provider} {method} {path}");
        }
    }

    #[test]
    fn a_grant_gets_a_bounded_number_of_requests() {
        let relay = Arc::new(Relay { db: Db::memory().unwrap(), secret: String::new(), client: crate::http().build().unwrap(), grants: Mutex::default(), in_flight: Arc::new(Semaphore::new(MAX_IN_FLIGHT)) });
        let mut running: Vec<Slot> = (0..GRANT_CONCURRENT).map(|_| relay.take("a").expect("a place")).collect();
        assert!(relay.take("a").is_none(), "one more than may run at once");
        assert!(relay.take("b").is_some(), "another grant has its own places");
        running.pop();
        assert!(relay.take("a").is_some(), "a finished request frees its place");
        drop(running);
        for _ in GRANT_CONCURRENT + 1..GRANT_PER_MINUTE as usize {
            assert!(relay.take("a").is_some());
        }
        assert!(relay.take("a").is_none(), "the minute's requests are used up");
    }

    #[test]
    fn a_run_token_comes_from_the_api_key_header_first() {
        let token = format!("{TOKEN_PREFIX}{}", "a".repeat(64));
        let mut h = HeaderMap::new();
        h.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer sk-ant-oat01-someone-elses"));
        h.insert("x-api-key", HeaderValue::from_str(&token).unwrap());
        assert_eq!(token_of(&h), Some(token.as_str()));
        let mut h = HeaderMap::new();
        h.insert(header::AUTHORIZATION, HeaderValue::from_str(&format!("Bearer {token}")).unwrap());
        assert_eq!(token_of(&h), Some(token.as_str()));
        h.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer sk-or-v1-0000"));
        assert_eq!(token_of(&h), None);
    }
}
