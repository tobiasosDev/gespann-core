//! The model relay: an agent step's model calls leave the sandbox through the orchestrator, which adds the
//! owner's (or the instance's) API key and forwards them to that provider's API host. The sandbox gets only
//! the relay's address and a token for one agent step: bound to the job, the step, the provider and its
//! upstream host, refused once the step ends or after a hard limit, and useless at the vendor itself.
//!
//! Whether a step uses the relay is the operator's configuration alone (`address`): relay configured for
//! this installation and the sandbox's kind, yes or no. Once it is, nothing at run time hands the sandbox
//! the key instead. Relay integrity failures are always "could not test". A provider connection or stream
//! failure is "could not test" when the agent did not succeed.
//!
//! The relay forwards only the provider's model routes, never follows a redirect, passes only typed
//! response headers, takes the key out of every answer it passes on, bounds request size, rate, idle
//! time and every read, and never logs a body or the key. The provider endpoint is trusted: it holds the
//! key anyway, and literal replacement cannot hide the key from a provider that means to leak it.
//! See docs/self-host.md#tester-model-relay.
use std::collections::HashMap;
use std::fmt;
use std::net::{IpAddr, Ipv4Addr};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{anyhow, ensure, Result};
use axum::body::{Body, Bytes};
use axum::extract::{Path, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::Router;
use futures::{Stream, StreamExt};
use rand::RngCore;
use rusqlite::{params, OptionalExtension};
use sha2::{Digest, Sha256};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::codex::{seal, Agent};
use crate::config::Config;
use crate::db::Db;
use crate::journal::Journal;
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
/// Requests of all of one owner's grants on this worker, at once and per minute.
const OWNER_CONCURRENT: usize = 32;
const OWNER_PER_MINUTE: u32 = 1200;
/// Requests of all grants at once. Taken before the token is looked up, so unauthenticated traffic
/// cannot queue on the database.
const MAX_IN_FLIGHT: usize = 256;
/// Until the provider answers with its headers (its streams start at once; a long think comes as events).
const ANSWER_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// Silence on a request or response stream before the relay ends it.
const IDLE_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// A whole answer the relay reads itself (an error, Grok's key information).
const READ_DEADLINE: Duration = Duration::from_secs(60);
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
pub(crate) fn upstream(provider: &str) -> Option<&'static str> {
    match provider {
        "openrouter" => Some("https://openrouter.ai/api/v1"),
        "claude" => Some("https://api.anthropic.com"),
        "grok" => Some("https://api.x.ai/v1"),
        _ => None,
    }
}

/// What a call the relay forwards is to the step.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CallKind {
    /// Model work the agent needs to go on (a turn, a compaction): counted, settled and completed per grant,
    /// so a call cut off under the agent is known (`Grant::finish`).
    Model,
    /// Information about the key or the models, which a client can do without.
    Meta,
}

/// The calls each client makes (checked against Codex 0.172, Claude Code 2.1.332 and Grok 1.0.100), and
/// what each one is. Everything else is refused. The one place that decides both whether a call passes and
/// whether it is counted as model work.
fn classify(provider: &str, method: &Method, path: &str) -> Option<CallKind> {
    match (provider, method, path) {
        ("openrouter" | "endpoint" | "grok", &Method::POST, "responses" | "responses/compact") | ("grok", &Method::POST, "chat/completions") | ("claude", &Method::POST, "v1/messages") => {
            Some(CallKind::Model)
        }
        ("grok", &Method::GET, "models" | "api-key") | ("claude", &Method::POST, "v1/messages/count_tokens") | ("claude", &Method::GET, "v1/models") => Some(CallKind::Meta),
        _ => None,
    }
}

#[cfg(test)]
fn allowed(provider: &str, method: &Method, path: &str) -> bool {
    classify(provider, method, path).is_some()
}

/// The journal key of an agent step's relay outcome (`signin` is the step's sign-in key): `Some(reason)`
/// could not test, `None` the agent's own result. Written once; the first decision stands.
pub fn outcome_key(step: &str) -> String {
    format!("{step}.relay-outcome")
}

/// The journal key that says the step `step` got a grant: written with the grant, in one transaction, so a
/// grant row that is gone later is known to be gone.
fn granted_key(step: &str) -> String {
    format!("{step}.relay")
}

#[derive(Clone, Copy)]
enum FaultKind {
    Integrity,
    Transport,
}

/// An integrity fault also journals "could not test" in the same transaction. A transport fault stays
/// in the grant until the worker judges the step's exit, including after a takeover.
fn record_fault(db: &Db, job: i64, step: &str, kind: FaultKind, reason: &str) -> Result<()> {
    if matches!(kind, FaultKind::Transport) {
        db.with(|c| c.execute("update model_grants set transport_fault = coalesce(transport_fault, ?1) where job = ?2 and step = ?3", params![reason, job, step]))?;
        return Ok(());
    }
    let outcome = serde_json::to_string(&Some(reason))?;
    db.with(|c| {
        let tx = c.unchecked_transaction()?;
        tx.execute("update model_grants set fault = coalesce(fault, ?1) where job = ?2 and step = ?3", params![reason, job, step])?;
        tx.execute("insert or ignore into job_steps (job_id, key, result) values (?1, ?2, ?3)", params![job, outcome_key(step), outcome])?;
        tx.commit()
    })
}

/// Stores the step's relay outcome unless one is stored already, and returns the one that stands.
pub(crate) fn settle_outcome(db: &Db, job: i64, step: &str, decided: Option<String>) -> Result<Option<String>> {
    let key = outcome_key(step);
    let stored = db.with(|c| {
        c.execute("insert or ignore into job_steps (job_id, key, result) values (?1, ?2, ?3)", params![job, key, serde_json::to_string(&decided).unwrap_or_default()])?;
        c.query_row("select result from job_steps where job_id = ?1 and key = ?2", params![job, key], |r| r.get::<_, String>(0))
    })?;
    Ok(serde_json::from_str(&stored)?)
}

/// Revokes the step's grant (if it has one) and forgets its credential.
pub(crate) fn revoke(db: &Db, job: i64, step: &str) -> Result<()> {
    db.with(|c| c.execute("update model_grants set expires = min(expires, unixepoch()), credential = '', sealed_token = '' where job = ?1 and step = ?2", params![job, step]))?;
    Ok(())
}

/// Request headers the provider needs; the caller's own credentials and everything else stay behind.
const REQUEST_HEADERS: [&str; 7] = ["accept", "content-type", "anthropic-version", "anthropic-beta", "http-referer", "x-title", "user-agent"];

/// True when `text` holds the key or a stretch of it long enough to matter (16 characters).
fn leaks(text: &str, key: &str) -> bool {
    const PIECE: usize = 16;
    if key.len() < PIECE {
        return !key.is_empty() && text.contains(key);
    }
    key.as_bytes().windows(PIECE).any(|w| text.as_bytes().windows(PIECE).any(|t| t == w))
}

/// Whether a provider's response header reaches the client: only the ones a client uses, and only with a
/// value of the shape that header has. Anything else (a header that could carry text, a value with the
/// key in it) stays with the relay.
fn safe_header(name: &str, value: &HeaderValue, key: &str) -> bool {
    let Ok(v) = value.to_str() else { return false };
    if v.is_empty() || v.len() > 128 || leaks(v, key) {
        return false;
    }
    let made_of = |extra: &[u8]| v.bytes().all(|b| b.is_ascii_alphanumeric() || extra.contains(&b));
    match name {
        // `text/event-stream`, `application/json; charset=utf-8`
        "content-type" => made_of(b"/+-.;= ") && v.split(';').next().is_some_and(|t| t.contains('/')),
        "cache-control" => made_of(b"-=, "),
        // Seconds, or an HTTP date.
        "retry-after" => made_of(b" ,:"),
        "request-id" | "x-request-id" => made_of(b"-_"),
        // Numbers, durations (`6m0s`) and times (`2026-12-03T10:00:00Z`).
        n if n.starts_with("x-ratelimit-") || n.starts_with("anthropic-ratelimit-") => made_of(b".:-+"),
        _ => false,
    }
}

/// Replaces the key in a stream of bytes, also where it is split between two chunks. Holds back only an
/// end of a chunk that could begin the key, so a stream's events reach the client as they come.
struct Redactor {
    key: Vec<u8>,
    held: Vec<u8>,
}

const REDACTED: &[u8] = b"[redacted]";

impl Redactor {
    fn new(key: &str) -> Redactor {
        Redactor { key: key.as_bytes().to_vec(), held: Vec::new() }
    }

    fn push(&mut self, chunk: &[u8]) -> Vec<u8> {
        let mut buf = std::mem::take(&mut self.held);
        buf.extend_from_slice(chunk);
        let k = self.key.len();
        if k == 0 {
            return buf;
        }
        let mut out = Vec::with_capacity(buf.len());
        let mut i = 0;
        while i < buf.len() {
            if buf[i..].starts_with(&self.key) {
                out.extend_from_slice(REDACTED);
                i += k;
            } else if buf.len() - i < k && self.key.starts_with(&buf[i..]) {
                // Could be the start of the key; decided with the next chunk.
                self.held = buf[i..].to_vec();
                break;
            } else {
                out.push(buf[i]);
                i += 1;
            }
        }
        out
    }

    fn finish(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.held)
    }
}

fn digest(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

/// The relay's routes: `/model/healthz` and `/model/{job}/{provider}/{step}/{path}`. A grant's credential
/// opens with the worker's active or previous instance key, as every stored secret does during a rotation.
pub fn router(db: Db, cfg: &Config) -> Result<Router> {
    let client = crate::http().redirect(reqwest::redirect::Policy::none()).connect_timeout(Duration::from_secs(10)).build()?;
    let keys = Config { session_secret: cfg.session_secret.clone(), previous_session_secret: cfg.previous_session_secret.clone(), ..Default::default() };
    let relay = Relay { db, keys, client, places: Mutex::default(), in_flight: Arc::new(Semaphore::new(MAX_IN_FLIGHT)) };
    Ok(Router::new()
        .route("/model/healthz", get(|| async { "ready" }))
        .route("/model/{job}/{provider}/{step}/{*path}", any(forward))
        .with_state(Arc::new(relay)))
}

struct Relay {
    db: Db,
    /// Only the instance keys of the worker's configuration.
    keys: Config,
    client: reqwest::Client,
    /// Per grant (`g:` token hash) and per owner (`o:` id): requests running now, and the current minute's count.
    places: Mutex<HashMap<String, Use>>,
    in_flight: Arc<Semaphore>,
}

enum ReadError {
    Transport(&'static str),
    Revoked,
}

impl ReadError {
    fn reason(&self) -> &'static str {
        match self {
            Self::Transport(why) => why,
            Self::Revoked => "outlived its step",
        }
    }
}

#[derive(Default)]
struct Use {
    running: usize,
    minute: Option<Instant>,
    count: u32,
}

impl Use {
    fn fresh(&self) -> bool {
        self.minute.is_some_and(|m| m.elapsed() < Duration::from_secs(60))
    }
}

/// A model call the relay admitted: counted in its grant (`calls`) when it starts and settled when the relay
/// is done with it, however it ended; `completed` too when the client got the whole answer. A call never
/// settled was cut off by the relay's own end (a stopped listener, a worker that died); one settled but not
/// completed broke off on the way. `Grant::finish` reports both.
struct Settle {
    db: Db,
    job: i64,
    step: String,
    hash: String,
    completed: bool,
}

impl Drop for Settle {
    fn drop(&mut self) {
        let _ = self.db.with(|c| {
            c.execute(
                "update model_grants set settled = settled + 1, completed = completed + ?4 where job = ?1 and step = ?2 and token_hash = ?3",
                params![self.job, self.step, self.hash, self.completed],
            )
        });
    }
}

/// Holds one request's places; frees them when the response (or its stream) is dropped.
struct Slot {
    relay: Arc<Relay>,
    keys: Vec<String>,
    settle: Option<Settle>,
    _permit: OwnedSemaphorePermit,
}

impl Slot {
    /// The client got the whole answer of this call.
    fn completed(&mut self) {
        if let Some(s) = self.settle.as_mut() {
            s.completed = true;
        }
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        let mut places = self.relay.places.lock().expect("relay places");
        for k in &self.keys {
            if let Some(u) = places.get_mut(k) {
                u.running = u.running.saturating_sub(1);
                if u.running == 0 && !u.fresh() {
                    places.remove(k);
                }
            }
        }
    }
}

/// The grant a token stands for, while its step runs.
const ACTIVE: &str = "from model_grants g join jobs j on j.id = g.job join projects p on p.id = j.project_id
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
    /// The places of one more request of this grant and its owner; None: too many.
    fn take(self: &Arc<Self>, permit: OwnedSemaphorePermit, hash: &str, owner: i64) -> Option<Slot> {
        let mut places = self.places.lock().expect("relay places");
        // Counters of grants and owners that went quiet go, whoever calls next.
        places.retain(|_, u| u.running > 0 || u.fresh());
        let limits = [(format!("g:{hash}"), GRANT_CONCURRENT, GRANT_PER_MINUTE), (format!("o:{owner}"), OWNER_CONCURRENT, OWNER_PER_MINUTE)];
        for (key, concurrent, per_minute) in &limits {
            let u = places.entry(key.clone()).or_default();
            if !u.fresh() {
                u.minute = Some(Instant::now());
                u.count = 0;
            }
            if u.running >= *concurrent || u.count >= *per_minute {
                return None;
            }
        }
        for (key, _, _) in &limits {
            let u = places.get_mut(key).expect("just added");
            u.running += 1;
            u.count += 1;
        }
        Some(Slot { relay: self.clone(), keys: limits.into_iter().map(|(k, _, _)| k).collect(), settle: None, _permit: permit })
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

    fn fault(&self, c: &Call, kind: FaultKind, reason: &str) {
        crate::log("warn", &format!("model relay: job {} step {}: {reason}", c.job, c.step));
        if let Err(e) = record_fault(&self.db, c.job, &c.step, kind, reason) {
            crate::log("error", &format!("model relay: job {} step {}: could not record the fault: {e:#}", c.job, c.step));
        }
    }

    fn fault_response(&self, c: &Call, kind: FaultKind, reason: &str) -> Response {
        self.fault(c, kind, reason);
        bad_gateway(reason)
    }

    /// Up to `max` bytes of an answer the relay reads itself, within `READ_DEADLINE` and while the step
    /// runs; the bool: there was more.
    async fn read(self: &Arc<Self>, c: &Arc<Call>, answer: reqwest::Response, max: usize) -> Result<(Vec<u8>, bool), ReadError> {
        let read = async move {
            let mut body = Vec::new();
            let mut chunks = answer.bytes_stream();
            loop {
                match tokio::time::timeout(IDLE_TIMEOUT, chunks.next()).await {
                    Ok(Some(Ok(b))) => {
                        body.extend_from_slice(&b);
                        if body.len() > max {
                            body.truncate(max);
                            return Ok((body, true));
                        }
                    }
                    Ok(None) => return Ok((body, false)),
                    Ok(Some(Err(_))) => return Err(ReadError::Transport("broke off")),
                    Err(_) => return Err(ReadError::Transport("went silent")),
                }
            }
        };
        tokio::select! {
            r = tokio::time::timeout(READ_DEADLINE, read) => r.unwrap_or(Err(ReadError::Transport("took too long"))),
            _ = self.clone().revoked(c.clone()) => Err(ReadError::Revoked),
        }
    }
}

fn bad_gateway(reason: &str) -> Response {
    (StatusCode::BAD_GATEWAY, format!("gespann model relay: {reason}")).into_response()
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

/// The provider's answer stream as the client gets it: the key replaced, a break recorded as the step's
/// fault, ended when the step ends; holds the request's places until it is dropped.
fn answer_stream(relay: Arc<Relay>, call: Arc<Call>, upstream: ByteStream, key: String, slot: Slot) -> ByteStream {
    struct State {
        relay: Arc<Relay>,
        call: Arc<Call>,
        upstream: Option<ByteStream>,
        redactor: Redactor,
        slot: Slot,
    }
    let revoked = relay.clone().revoked(call.clone());
    let state = State { relay, call, upstream: Some(upstream), redactor: Redactor::new(&key), slot };
    let stream = futures::stream::unfold(state, |mut st| async move {
        let up = st.upstream.as_mut()?;
        loop {
            match up.next().await {
                Some(Ok(b)) => {
                    let out = st.redactor.push(&b);
                    if !out.is_empty() {
                        return Some((Ok(Bytes::from(out)), st));
                    }
                }
                Some(Err(e)) => {
                    st.relay.fault(&st.call, FaultKind::Transport, "the model response stopped before it was complete.");
                    st.upstream = None;
                    return Some((Err(e), st));
                }
                None => {
                    st.upstream = None;
                    st.slot.completed();
                    let rest = st.redactor.finish();
                    if rest.is_empty() {
                        return None;
                    }
                    return Some((Ok(Bytes::from(rest)), st));
                }
            }
        }
    });
    Box::pin(stream.take_until(revoked))
}

async fn forward(State(relay): State<Arc<Relay>>, Path((job, provider, step, path)): Path<(i64, String, String, String)>, request: Request) -> Response {
    use FaultKind::{Integrity, Transport};
    let query = request.uri().query();
    let Some(kind) = classify(&provider, request.method(), &path).filter(|_| matches!(query, None | Some("beta=true"))) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(token) = token_of(request.headers()) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let length = request.headers().get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<u64>().ok());
    if length.is_some_and(|n| n > MAX_BODY) {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    // A place first, the database second: a flood of requests waits for neither.
    let Ok(permit) = relay.in_flight.clone().try_acquire_owned() else { return busy() };
    let call = Arc::new(Call { job, step, provider, hash: digest(token) });
    let grant = relay.db.with(|db| {
        db.query_row(&format!("select g.upstream, g.credential, p.owner_id {ACTIVE}"), params![call.job, call.step, call.provider, call.hash], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?))
        })
        .optional()
    });
    let (base, credential, owner) = match grant {
        Ok(Some(g)) => g,
        Ok(None) => return StatusCode::UNAUTHORIZED.into_response(),
        Err(_) => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
    };
    let Some(mut slot) = relay.take(permit, &call.hash, owner) else { return busy() };
    let Ok(key) = relay.keys.open_stored_secret(&credential) else {
        return relay.fault_response(&call, Integrity, "the relay could not open the model credential. Check that every worker uses the same SESSION_SECRET.");
    };
    let model_call = kind == CallKind::Model;
    if model_call {
        let counted = relay.db.with(|c| c.execute("update model_grants set calls = calls + 1 where job = ?1 and step = ?2 and token_hash = ?3", params![call.job, call.step, call.hash]));
        if counted.is_err() {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
        slot.settle = Some(Settle { db: relay.db.clone(), job: call.job, step: call.step.clone(), hash: call.hash.clone(), completed: false });
    }
    let url = format!("{}/{path}{}", base.trim_end_matches('/'), if query.is_some() { "?beta=true" } else { "" });
    let host = reqwest::Url::parse(&url).ok().and_then(|u| u.host_str().map(str::to_owned)).unwrap_or_default();
    let (method, headers) = (request.method().clone(), request.headers().clone());
    let mut up = relay.client.request(method, url);
    for name in REQUEST_HEADERS {
        if let Some(value) = headers.get(name) {
            up = up.header(name, value);
        }
    }
    // Plain answers only: the relay reads what it passes on.
    up = up.header(header::ACCEPT_ENCODING, "identity");
    up = if call.provider == "claude" { up.header("x-api-key", key.as_str()) } else { up.bearer_auth(&key) };
    let over = Arc::new(AtomicBool::new(false));
    let body = guarded(request.into_body().into_data_stream(), Some(MAX_BODY), over.clone());
    let sent = tokio::select! {
        r = tokio::time::timeout(ANSWER_TIMEOUT, up.body(reqwest::Body::wrap_stream(body)).send()) => r,
        _ = relay.clone().revoked(call.clone()) => return StatusCode::UNAUTHORIZED.into_response(),
    };
    let upstream = match sent {
        Ok(Ok(r)) => r,
        // The caller's own oversized request: answered in full, no relay fault.
        _ if over.load(Ordering::Relaxed) => {
            slot.completed();
            return StatusCode::PAYLOAD_TOO_LARGE.into_response();
        }
        Err(_) => return relay.fault_response(&call, Transport, &format!("the model API at {host} did not answer within {} minutes.", ANSWER_TIMEOUT.as_secs() / 60)),
        Ok(Err(e)) if e.is_connect() => return relay.fault_response(&call, Transport, &format!("the relay could not connect to the model API at {host}.")),
        Ok(Err(_)) => return relay.fault_response(&call, Transport, &format!("the connection to the model API at {host} failed.")),
    };
    let status = upstream.status();
    if status.is_redirection() {
        return relay.fault_response(&call, Integrity, &format!("the model API at {host} answered with a redirect (HTTP {}), which the relay does not follow.", status.as_u16()));
    }
    let encoded = upstream.headers().get(header::CONTENT_ENCODING).is_some_and(|v| !v.as_bytes().eq_ignore_ascii_case(b"identity"));
    let mut reply = Response::builder().status(status);
    for (name, value) in upstream.headers() {
        if safe_header(name.as_str(), value, &key) {
            reply = reply.header(name, value);
        }
    }
    if !status.is_success() {
        // The provider's own answer (a quota, a refused key, an outage): the client reports it as it would
        // without the relay. Read whole, so a key the provider might echo is taken out.
        let text = if encoded {
            slot.completed();
            format!("gespann model relay: the model API at {host} answered HTTP {} in a compressed form the relay does not pass on.", status.as_u16())
        } else {
            match relay.read(&call, upstream, MAX_ERROR_BODY + key.len()).await {
                Ok((body, _)) => {
                    slot.completed();
                    let mut r = Redactor::new(&key);
                    let mut clean = r.push(&body);
                    clean.extend(r.finish());
                    clean.truncate(MAX_ERROR_BODY);
                    String::from_utf8_lossy(&clean).into_owned()
                }
                Err(error) => {
                    let reason = format!("the model API at {host} answered HTTP {}, and its answer {}.", status.as_u16(), error.reason());
                    if matches!(error, ReadError::Transport(_)) {
                        relay.fault(&call, Transport, &reason);
                    }
                    format!("gespann model relay: {reason}")
                }
            }
        };
        return reply.header(header::CONTENT_LENGTH, HeaderValue::from(text.len())).body(Body::from(text)).unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
    }
    if encoded {
        return relay.fault_response(&call, Integrity, &format!("the model API at {host} sent a compressed answer, which the relay does not pass on."));
    }
    if call.provider == "grok" && path == "api-key" {
        // The CLI checks only that the key works; the key's name and owner stay with the relay.
        let unreadable = "the model API returned unreadable key information.";
        let metadata = match relay.read(&call, upstream, MAX_ERROR_BODY).await {
            Ok((body, false)) => serde_json::from_slice::<serde_json::Value>(&body).ok(),
            Ok((_, true)) => None,
            Err(ReadError::Transport(why)) => return relay.fault_response(&call, Transport, &format!("the model API's key information {why}.")),
            Err(ReadError::Revoked) => return bad_gateway(unreadable),
        };
        let Some(metadata) = metadata else {
            return relay.fault_response(&call, Transport, unreadable);
        };
        let status = serde_json::json!({
            "name": "gespann tester",
            "api_key_blocked": metadata["api_key_blocked"].as_bool().unwrap_or(false),
            "api_key_disabled": metadata["api_key_disabled"].as_bool().unwrap_or(false),
        });
        return ([(header::CONTENT_TYPE, "application/json")], status.to_string()).into_response();
    }
    if model_call {
        let _ = relay.db.with(|db| db.execute("update model_grants set reached = 1 where job = ?1 and step = ?2 and token_hash = ?3", params![call.job, call.step, call.hash]));
    }
    let stream = answer_stream(relay.clone(), call, guarded(upstream.bytes_stream(), None, Arc::new(AtomicBool::new(false))), key, slot);
    reply.body(Body::from_stream(stream)).unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
}

/// How a step's grant ended (`Grant::finish`).
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Finished {
    /// The first integrity fault the relay met during the step.
    pub fault: Option<RelayFault>,
    /// The first provider transport fault, including on a call for metadata.
    pub transport_fault: Option<String>,
    /// A model call the relay started was never settled: the relay itself stopped under it.
    pub interrupted: bool,
    /// A model call ended before the client had its whole answer.
    pub unfinished: bool,
}

/// How an agent step's process ended, for `judge`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ended {
    Succeeded,
    /// It exited with an error.
    Failed,
    TimedOut,
}

/// What the end of a step on the relay means (`judge`).
#[derive(Debug, PartialEq, Eq)]
pub enum Judged {
    /// Could not test, for this reason: never a verdict on the PR.
    CouldNotTest(String),
    /// The agent's own result, as without the relay.
    Own,
    /// The relay saw nothing wrong, but the agent did not succeed: a sandbox that no longer reaches the relay
    /// could not test; one that still reaches it gets the agent's own result.
    AskSandbox,
}

/// The one decision on a relayed step's end, made before anything reads the agent's result:
/// - Integrity faults and a relay interrupted during a call always mean "could not test".
/// - A successful agent keeps its result after a failed or unfinished provider call.
/// - A failed or timed-out agent keeps its recorded checks when its grant is clean and its sandbox
///   still reaches the relay.
pub fn judge(finished: &Finished, ended: Ended) -> Judged {
    if let Some(fault) = &finished.fault {
        return Judged::CouldNotTest(fault.0.clone());
    }
    if finished.interrupted {
        return Judged::CouldNotTest("the model relay stopped while a model call of the step was under way. Retry the run.".into());
    }
    if let Some(reason) = finished.transport_fault.as_ref().filter(|_| ended != Ended::Succeeded) {
        return Judged::CouldNotTest(reason.clone());
    }
    match ended {
        Ended::Succeeded => Judged::Own,
        Ended::Failed if finished.unfinished => Judged::CouldNotTest("a model call of the step broke off before its answer was complete, and the agent failed. Retry the run.".into()),
        Ended::TimedOut if finished.unfinished => Judged::CouldNotTest("a model call of the step broke off before its answer was complete, and the agent ran out of time. Retry the run.".into()),
        Ended::Failed | Ended::TimedOut => Judged::AskSandbox,
    }
}

/// A step's way to its model through the relay: the address its client calls and its run token.
pub struct Grant {
    pub url: String,
    pub token: String,
    /// The relay's name for the credential it carries: "endpoint", "openrouter", "claude" or "grok".
    pub provider: String,
    job: i64,
    step: String,
    db: Db,
}

impl Grant {
    /// Revokes the token and forgets the credential, before the step's result is used. The row stays at least a
    /// day, and until the step's outcome is in its journal (`issue` sweeps older ones).
    pub fn finish(&self) -> Result<Finished> {
        self.db.with(|c| {
            c.query_row(
                "update model_grants set expires = min(expires, unixepoch()), credential = '', sealed_token = '' where job = ?1 and step = ?2 returning fault, transport_fault, calls > settled, calls > completed",
                params![self.job, self.step],
                |r| Ok(Finished { fault: r.get::<_, Option<String>>(0)?.map(RelayFault), transport_fault: r.get(1)?, interrupted: r.get(2)?, unfinished: r.get(3)? }),
            )
            .optional()
        }).map(|row| row.unwrap_or_default())
    }

    /// The relay's own address, without the step's path.
    pub fn origin(&self) -> &str {
        self.url.rsplit_once("/model/").map_or(self.url.as_str(), |(a, _)| a)
    }
}

/// The relay address sandboxes of this kind reach; None: no relay configured for them, and their testers'
/// credentials go in as before. From the configuration alone: nothing at run time, inside the sandbox or
/// out, changes the answer.
pub fn address(cfg: &Config, kind: &str) -> Option<String> {
    if cfg.model_relay_port == 0 {
        return None;
    }
    if let Some(url) = &cfg.model_relay_url {
        return Some(url.trim_end_matches('/').to_owned());
    }
    match (kind, &cfg.model_relay_docker_host) {
        ("docker", Some(host)) => Some(format!("http://{host}:{}", cfg.model_relay_port)),
        ("local", _) => Some(format!("http://127.0.0.1:{}", cfg.model_relay_port)),
        _ => None,
    }
}

/// The address the relay listens on: `MODEL_RELAY_BIND`, or the one its sandboxes reach and no wider. When
/// only local sandboxes use it (no `MODEL_RELAY_URL` and no Docker route), it always binds loopback, never
/// `0.0.0.0`. In a non-lite container with `MODEL_RELAY_URL` or Docker, that is the container's own network
/// (only a published port leads in); behind `MODEL_RELAY_URL` on the host, loopback; for local Docker
/// sandboxes, what the engine's route says (`Sandboxes::relay_route`).
pub fn bind_for(cfg: &Config, docker: Option<IpAddr>) -> IpAddr {
    match (cfg.model_relay_bind, docker) {
        (Some(ip), _) => ip,
        (None, None) if cfg.model_relay_url.is_none() => IpAddr::V4(Ipv4Addr::LOCALHOST),
        _ if cfg.containerized && !cfg.lite => IpAddr::V4(Ipv4Addr::UNSPECIFIED),
        (None, Some(ip)) => ip,
        (None, None) => IpAddr::V4(Ipv4Addr::LOCALHOST),
    }
}

/// Starts the relay the operator configured, or says why it cannot run: a configured relay that cannot
/// serve its sandboxes stops the worker at start rather than hand them keys. Returns the listener's task,
/// which ends only when the listener fails.
pub async fn start(cfg: &mut Config, db: Db) -> Result<tokio::task::JoinHandle<std::io::Result<()>>> {
    let port = cfg.model_relay_port;
    let docker = cfg.sandbox_provider == "docker" || cfg.sandbox_provider_by_user.iter().any(|(_, p)| p == "docker");
    let local = cfg.sandbox_provider == "local" || cfg.sandbox_provider_by_user.iter().any(|(_, p)| p == "local");
    let mut docker_bind = None;
    if cfg.model_relay_url.is_none() {
        ensure!(
            docker || local,
            "MODEL_RELAY_PORT relays only Docker and local sandboxes on this machine, and neither provider is configured. Set MODEL_RELAY_URL to an HTTPS address your sandboxes reach, or MODEL_RELAY_PORT=0 to keep API keys in sandboxes"
        );
        if docker {
            let sb = crate::sandbox::from_spec(cfg, crate::sandbox::Platform::Linux, "docker").await?.ok_or_else(|| anyhow!("no Docker provider"))?;
            let route = sb.relay_route().await?.ok_or_else(|| anyhow!("Docker sandboxes cannot reach a relay on this machine; set MODEL_RELAY_URL"))?;
            cfg.model_relay_docker_host = Some(route.host);
            docker_bind = Some(route.bind);
        }
    }
    if let Some(api) = cfg.codex_api.as_ref().filter(|a| a.key.is_some()) {
        check_endpoint(&api.base_url).await;
    }
    let bind = bind_for(cfg, docker_bind);
    let listener = tokio::net::TcpListener::bind((bind, port)).await.map_err(|e| {
        anyhow!("could not listen on {bind}:{port} ({e}). Free the port, or set MODEL_RELAY_PORT (another port), MODEL_RELAY_BIND (another address) or MODEL_RELAY_PORT=0 (keep API keys in sandboxes)")
    })?;
    let router = router(db, cfg)?;
    crate::log("info", &listening(cfg, bind, port));
    Ok(tokio::spawn(async move { axum::serve(listener, router).await }))
}

/// The start message: where the relay listens and the address sandboxes reach it at, without its path (a
/// configured `MODEL_RELAY_URL` path can be a secret of the operator's proxy).
fn listening(cfg: &Config, bind: IpAddr, port: u16) -> String {
    let reach = cfg.model_relay_url.clone().or_else(|| address(cfg, "docker")).or_else(|| address(cfg, "local")).unwrap_or_default();
    format!("model relay listens on {bind}:{port}; sandboxes reach it at {}", crate::config::shown_address(&reach))
}

/// The relay calls the instance's own endpoint from the worker, not from the sandbox: says at start when
/// the worker cannot reach it, or when its key would cross a network in plain HTTP. Without a model call.
async fn check_endpoint(base: &str) {
    let Ok(url) = reqwest::Url::parse(base) else { return };
    let host = url.host_str().unwrap_or_default().to_owned();
    let local = host == "localhost" || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback());
    if url.scheme() == "http" && !local {
        crate::log("warn", &format!("CODEX_BASE_URL {} is plain HTTP: the relay sends its key to {host} unencrypted. Use HTTPS unless that link is yours alone", crate::config::shown_address(base)));
    }
    let port = url.port_or_known_default().unwrap_or(443);
    let reached = tokio::time::timeout(Duration::from_secs(5), tokio::net::TcpStream::connect((host.as_str(), port))).await;
    if !matches!(reached, Ok(Ok(_))) {
        crate::log(
            "error",
            &format!("the model relay cannot reach CODEX_BASE_URL ({host}:{port}) from this worker. The relay calls it from here, not from the sandbox: make it reachable from the worker, or runs could not test"),
        );
    }
}

/// The grant of the agent step `step` (its sign-in journal key) when the step started on the relay: a
/// takeover or retry keeps it, also once the step finished, whatever the relay's configuration is now (its
/// outcome is judged next, from the grant's record). None: the step has no grant. An unfinished step whose
/// relay is no longer configured for `kind`, or a grant whose record is gone, is a `RelayFault`, never a
/// reason to hand the sandbox the key instead.
pub fn resume(ctx: &Ctx, j: &Journal, step: &str, kind: &str) -> Result<Option<Grant>> {
    let existing = ctx.db.with(|c| {
        c.query_row("select sealed_token, provider, expires > unixepoch(), launch from model_grants where job = ?1 and step = ?2", params![j.job_id, step], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, bool>(2)?, r.get::<_, String>(3)?))
        })
        .optional()
    })?;
    let Some((sealed, provider, active, launch)) = existing else {
        if j.step_done(&granted_key(step))? {
            return Err(RelayFault("the record of this step's model relay is gone, so whether the relay carried its model calls cannot be told. Retry the run.".into()).into());
        }
        return Ok(None);
    };
    // The step is over, or its process is: an exit in the journal is the agent's whatever happens to the
    // worker after it (the credential's cleanup still runs on replay, and needs no token).
    let finished = j.step_done(&format!("{step}.done"))? || j.step_done(&launch)?;
    let base = address(&ctx.cfg, kind);
    if finished {
        // Only judged from here on: no token goes anywhere, and the address is only for messages.
        let url = base.map(|b| format!("{b}/model/{}/{provider}/{step}", j.job_id)).unwrap_or_default();
        return Ok(Some(Grant { url, token: String::new(), provider, job: j.job_id, step: step.into(), db: ctx.db.clone() }));
    }
    let Some(base) = base else {
        return Err(RelayFault("the model relay this step started with is no longer configured on this worker. Retry the run.".into()).into());
    };
    let url = format!("{base}/model/{}/{provider}/{step}", j.job_id);
    if sealed.is_empty() {
        return Err(RelayFault("the step's model relay token was already revoked. Retry the run.".into()).into());
    }
    if !active {
        return Err(RelayFault("the step's model relay token expired. Retry the run.".into()).into());
    }
    let token = ctx.cfg.open_stored_secret(&sealed)?;
    Ok(Some(Grant { url, token, provider, job: j.job_id, step: step.into(), db: ctx.db.clone() }))
}

/// A new grant for the agent step `step` in a sandbox of `kind`, whose process runs under `launch` for at
/// most `limit`: the relay calls `upstream` for it with `credential`, the one `delivery::decide` kept out
/// of the sandbox, as it was read for that decision.
#[allow(clippy::too_many_arguments)]
pub(crate) fn issue(ctx: &Ctx, j: &Journal, step: &str, launch: &str, kind: &str, provider: &str, upstream: &str, credential: &str, limit: Duration) -> Result<Grant> {
    let base = address(&ctx.cfg, kind).ok_or_else(|| anyhow!("no model relay is configured for {kind} sandboxes"))?;
    ensure!(limit.as_secs() <= MAX_SECONDS as u64, "an agent step may run at most 12 hours");
    let mut raw = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut raw);
    let token = format!("{TOKEN_PREFIX}{}", hex::encode(raw));
    let expires = (limit.as_secs() as i64 + 60).min(MAX_SECONDS);
    ctx.db.with(|c| {
        let tx = c.unchecked_transaction()?;
        // Grants of steps long over are of no use to anyone. One stays while its job may still read it: until
        // the step's outcome is in the journal, or the job ended.
        tx.execute(
            "delete from model_grants where expires < unixepoch() - 86400 and (
                exists (select 1 from job_steps s where s.job_id = model_grants.job and s.key = model_grants.step || '.relay-outcome')
                or not exists (select 1 from jobs j where j.id = model_grants.job and j.status in ('queued', 'running')))",
            [],
        )?;
        tx.execute(
            "insert into model_grants (job, step, launch, provider, upstream, credential, token_hash, sealed_token, expires) values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, unixepoch() + ?9)",
            params![j.job_id, step, launch, provider, upstream, seal(&ctx.cfg.session_secret, credential), digest(&token), seal(&ctx.cfg.session_secret, &token), expires],
        )?;
        tx.execute("insert or replace into job_steps (job_id, key, result) values (?1, ?2, ?3)", params![j.job_id, granted_key(step), serde_json::to_string(provider).unwrap_or_default()])?;
        tx.commit()
    })?;
    Ok(Grant { url: format!("{base}/model/{}/{provider}/{step}", j.job_id), token, provider: provider.to_owned(), job: j.job_id, step: step.into(), db: ctx.db.clone() })
}

/// The grant `delivery::route` gives the step, or None when its credential goes in directly (or went in).
#[allow(clippy::too_many_arguments)]
pub async fn grant(ctx: &Ctx, j: &Journal, step: &str, launch: &str, owner: i64, kind: &str, agent: &Agent, limit: Duration) -> Result<Option<Grant>> {
    Ok(match crate::delivery::route(ctx, j, step, launch, owner, kind, agent, limit).await? {
        crate::delivery::Route::Relay(g) => Some(g),
        _ => None,
    })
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
        let relay = Arc::new(Relay { db: Db::memory().unwrap(), keys: Config::default(), client: crate::http().build().unwrap(), places: Mutex::default(), in_flight: Arc::new(Semaphore::new(MAX_IN_FLIGHT)) });
        let take = |hash: &str, owner: i64| relay.take(relay.in_flight.clone().try_acquire_owned().expect("a place in the worker"), hash, owner);
        let mut running: Vec<Slot> = (0..GRANT_CONCURRENT).map(|_| take("a", 1).expect("a place")).collect();
        assert!(take("a", 1).is_none(), "one more than may run at once");
        assert!(take("b", 2).is_some(), "another grant has its own places");
        running.pop();
        assert!(take("a", 1).is_some(), "a finished request frees its place");
        drop(running);
        for _ in GRANT_CONCURRENT + 1..GRANT_PER_MINUTE as usize {
            assert!(take("a", 1).is_some());
        }
        assert!(take("a", 1).is_none(), "the minute's requests are used up");
    }

    #[test]
    fn an_owner_gets_a_bounded_share_of_the_worker() {
        let relay = Arc::new(Relay { db: Db::memory().unwrap(), keys: Config::default(), client: crate::http().build().unwrap(), places: Mutex::default(), in_flight: Arc::new(Semaphore::new(MAX_IN_FLIGHT)) });
        let take = |hash: &str, owner: i64| relay.take(relay.in_flight.clone().try_acquire_owned().expect("a place in the worker"), hash, owner);
        // Many grants of one owner (one per step) together stop at the owner's limit; another owner still gets in.
        let held: Vec<Slot> = (0..OWNER_CONCURRENT).map(|n| take(&format!("g{n}"), 7).expect("a place")).collect();
        assert!(take("one-more", 7).is_none(), "the owner's places are all taken");
        assert!(take("other", 8).is_some(), "another owner is not held up");
        drop(held);
        assert!(take("one-more", 7).is_some());
        // Counters of grants that went quiet are dropped without another request of theirs.
        relay.places.lock().unwrap().get_mut("g:g0").unwrap().minute = Some(Instant::now() - Duration::from_secs(61));
        let _ = take("x", 9);
        assert!(!relay.places.lock().unwrap().contains_key("g:g0"), "an idle grant's counter is swept");
    }

    #[test]
    fn the_key_is_taken_out_of_answers_also_across_chunks() {
        let key = &format!("sk-or-v1-{:032x}", rand::random::<u128>());
        let mut r = Redactor::new(key);
        let (a, b) = key.split_at(11);
        let mut out = r.push(format!("data: {{\"error\":\"{a}").as_bytes());
        out.extend(r.push(format!("{b} was refused\"}}\n\n").as_bytes()));
        out.extend(r.finish());
        let out = String::from_utf8(out).unwrap();
        assert_eq!(out, "data: {\"error\":\"[redacted] was refused\"}\n\n");
        // A stream's event goes out at once when its end cannot begin the key.
        let mut r = Redactor::new(key);
        assert_eq!(r.push(b"data: [DONE]\n\n"), b"data: [DONE]\n\n");
        assert_eq!(r.push(b"partial s"), b"partial ", "only a possible start of the key waits");
        assert_eq!(r.push(b"ure"), b"sure");
    }

    #[test]
    fn only_typed_headers_without_the_key_pass() {
        let key = &format!("sk-ant-api03-{:032x}", rand::random::<u128>());
        let ok = |n: &str, v: &str| safe_header(n, &HeaderValue::from_str(v).unwrap(), key);
        assert!(ok("content-type", "text/event-stream"));
        assert!(ok("content-type", "application/json; charset=utf-8"));
        assert!(ok("retry-after", "12"));
        assert!(ok("x-ratelimit-reset-requests", "6m0s"));
        assert!(ok("anthropic-ratelimit-requests-reset", "2026-12-03T10:00:00Z"));
        assert!(ok("request-id", "req_011CXYZ"));
        assert!(!ok("content-type", &format!("text/plain; key={key}")), "the key in an allowed header");
        assert!(!ok("x-request-id", &key[4..30]), "a long stretch of the key");
        assert!(!ok("request-id", "has \"quotes\" and words"), "text in a header that carries an id");
        assert!(!ok("www-authenticate", "Bearer"), "a header no client needs");
        assert!(!ok("content-encoding", "gzip"), "encoding is decided by the relay");
    }

    #[test]
    fn the_start_message_shows_no_path_of_the_relays_address() {
        let cfg = Config { model_relay_url: Some("https://relay.example:8443/PATH-MARKER".into()), model_relay_port: 3741, ..Default::default() };
        let said = listening(&cfg, IpAddr::V4(Ipv4Addr::LOCALHOST), 3741);
        assert!(said.contains("https://relay.example:8443") && !said.contains("PATH-MARKER"), "{said}");
    }

    #[test]
    fn model_work_is_counted_whichever_route_carries_it() {
        // Compaction is model work like a turn: a call cut off under it is the step's to know about.
        for (provider, path) in [("openrouter", "responses"), ("endpoint", "responses/compact"), ("grok", "responses/compact"), ("grok", "chat/completions"), ("claude", "v1/messages")] {
            assert_eq!(classify(provider, &Method::POST, path), Some(CallKind::Model), "{provider} {path}");
        }
        assert_eq!(classify("claude", &Method::POST, "v1/messages/count_tokens"), Some(CallKind::Meta));
        assert_eq!(classify("grok", &Method::GET, "api-key"), Some(CallKind::Meta));
    }

    #[test]
    fn a_relayed_steps_end_is_judged_before_its_result() {
        let fault = Finished { fault: Some(RelayFault("x".into())), ..Default::default() };
        let interrupted = Finished { interrupted: true, ..Default::default() };
        let unfinished = Finished { unfinished: true, ..Default::default() };
        let clean = Finished::default();
        for ended in [Ended::Succeeded, Ended::Failed, Ended::TimedOut] {
            assert!(matches!(judge(&fault, ended), Judged::CouldNotTest(_)), "{ended:?}");
            assert!(matches!(judge(&interrupted, ended), Judged::CouldNotTest(_)), "{ended:?}");
        }
        // A call that broke off: unknown unless the agent still got what it needed.
        assert_eq!(judge(&unfinished, Ended::Succeeded), Judged::Own, "a call the agent retried successfully");
        assert!(matches!(judge(&unfinished, Ended::Failed), Judged::CouldNotTest(_)));
        assert!(matches!(judge(&unfinished, Ended::TimedOut), Judged::CouldNotTest(_)), "a timeout after a disconnect");
        // All calls complete: a clean failure or timeout still asks whether the sandbox can reach the relay.
        assert_eq!(judge(&clean, Ended::Succeeded), Judged::Own);
        assert_eq!(judge(&clean, Ended::Failed), Judged::AskSandbox);
        assert_eq!(judge(&clean, Ended::TimedOut), Judged::AskSandbox);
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

    #[test]
    fn local_sandbox_model_relay_uses_loopback() {
        let off = Config { model_relay_port: 0, sandbox_provider: "local".into(), ..Default::default() };
        assert_eq!(address(&off, "local"), None);

        let on = Config { model_relay_port: 3741, sandbox_provider: "local".into(), containerized: true, lite: true, ..Default::default() };
        assert_eq!(address(&on, "local").as_deref(), Some("http://127.0.0.1:3741"));
        assert_eq!(bind_for(&on, None), IpAddr::V4(Ipv4Addr::LOCALHOST));

        let containerized_non_lite = Config { model_relay_port: 3741, sandbox_provider: "local".into(), containerized: true, lite: false, ..Default::default() };
        assert_eq!(bind_for(&containerized_non_lite, None), IpAddr::V4(Ipv4Addr::LOCALHOST));

        let with_url = Config { model_relay_port: 3741, model_relay_url: Some("https://relay.example/".into()), sandbox_provider: "local".into(), ..Default::default() };
        assert_eq!(address(&with_url, "local").as_deref(), Some("https://relay.example"));
    }

    #[tokio::test]
    async fn local_sandbox_model_relay_starts_on_loopback() {
        // Below every ephemeral range: a port 0 hands out could go to another test's listener before the
        // relay binds it, since the test binaries run side by side.
        let seed = std::process::id() as u64 ^ std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().subsec_nanos() as u64;
        let port = (0..12_000u64)
            .map(|i| 20_000 + ((seed + i * 7_919) % 12_000) as u16)
            .find(|p| std::net::TcpListener::bind(("127.0.0.1", *p)).is_ok())
            .unwrap();
        let mut cfg = Config { model_relay_port: port, sandbox_provider: "local".into(), containerized: true, lite: true, ..Default::default() };
        let handle = start(&mut cfg, Db::memory().unwrap()).await.unwrap();
        let res = reqwest::get(format!("http://127.0.0.1:{port}/model/healthz")).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        handle.abort();
    }
}
