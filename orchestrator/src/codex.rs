//! The model behind Codex, per user: their ChatGPT plan or OpenRouter with their own API key.
//!
//! ChatGPT: one Codex sign-in per user, made in a short-lived login sandbox, kept sealed in the
//! database, written into a project sandbox only for the length of a Codex step and read back
//! afterwards, because Codex refreshes it in place.
//!
//! OpenRouter: the same Codex CLI with OpenRouter as its model provider (Responses API). The sealed key
//! is written into the sandbox just before a Codex step; the step's shell reads it into
//! `OPENROUTER_API_KEY` and deletes the file before Codex starts, and `shell_environment_policy.exclude`
//! keeps the variable out of the commands Codex runs (Codex passes its whole environment to them
//! otherwise). Like the Codex sign-in, the key is still within reach of code running as the sandbox's
//! user while Codex runs (its process environment), which is why a PR from a fork is tested only when
//! its author has access to the repository or a maintainer approved its head (docs/access.md).

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use anyhow::{anyhow, bail, Result};
use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig, STANDARD};
use base64::engine::DecodePaddingMode;
use base64::Engine;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use rusqlite::types::Value;

use crate::config::CODEX_KEY_VAR;
use crate::credential_note::Note;
use crate::delivery::{decide, Decision, Delivery, Route, Secret};
use crate::db::text;
use crate::journal::Journal;
use crate::sandbox::scripts::q;
use crate::sandbox::{CreateOpts, Purpose, Sandboxes};
use crate::Ctx;

/// Who runs the model for a job's Codex steps.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    /// The owner's ChatGPT plan (`codex login`).
    #[default]
    Codex,
    /// OpenRouter with the owner's own API key.
    Openrouter,
    /// Claude Code with the owner's Anthropic API key or Claude subscription token (`claude setup-token`).
    Claude,
    /// GitHub Copilot CLI with the owner's GitHub token that may use Copilot.
    Copilot,
    /// Grok CLI with the owner's xAI API key.
    Grok,
}

impl Provider {
    /// The provider as Settings stores it in `users.agent`; anything unknown is Codex.
    pub fn parse(s: Option<&str>) -> Provider {
        match s {
            Some("openrouter") => Provider::Openrouter,
            Some("claude") => Provider::Claude,
            Some("copilot") => Provider::Copilot,
            Some("grok") => Provider::Grok,
            _ => Provider::Codex,
        }
    }

    /// The name of the tester agent in job logs.
    pub fn agent_name(self) -> &'static str {
        match self {
            Provider::Codex | Provider::Openrouter => "Codex",
            Provider::Claude => "Claude Code",
            Provider::Copilot => "Copilot",
            Provider::Grok => "Grok",
        }
    }

    /// Its own CLI, run through `gespann agent <cli>`; None: Codex runs it.
    pub fn cli(self) -> Option<&'static str> {
        match self {
            Provider::Claude => Some("claude"),
            Provider::Copilot => Some("copilot"),
            Provider::Grok => Some("grok"),
            Provider::Codex | Provider::Openrouter => None,
        }
    }

    /// Where the owner's key lies in the sandbox's home while a step runs; None for the Codex sign-in.
    pub fn key_file(self) -> Option<&'static str> {
        match self {
            Provider::Codex => None,
            Provider::Openrouter => Some(OPENROUTER_KEY_FILE),
            Provider::Claude | Provider::Copilot | Provider::Grok => Some(AGENT_KEY_FILE),
        }
    }

    /// What the owner's key `key` for this provider is called in a run's credential note.
    pub(crate) fn key_name(self, key: &str) -> &'static str {
        match self {
            Provider::Codex => "Codex endpoint key",
            Provider::Openrouter => "OpenRouter API key",
            Provider::Claude if crate::delivery::is_claude_subscription(key) => "Claude subscription token",
            Provider::Claude => "Anthropic API key",
            Provider::Copilot => "GitHub token for Copilot",
            Provider::Grok => "xAI API key",
        }
    }

    /// What Settings asks for when the key is missing.
    pub(crate) fn missing_key(self) -> &'static str {
        match self {
            Provider::Openrouter => "Add your OpenRouter key in Settings first: the agent runs on your OpenRouter key.",
            Provider::Claude => "Add your Anthropic API key or Claude token in Settings first: the tester runs in Claude Code on it.",
            Provider::Copilot => "Add your GitHub token for Copilot in Settings first: the tester runs in the Copilot CLI on it.",
            Provider::Grok => "Add your xAI API key in Settings first: the tester runs in the Grok CLI on it.",
            Provider::Codex => "Connect Codex in Settings first: the tester runs on your ChatGPT plan.",
        }
    }
}

/// The agent of a job, decided once when the job first needs it (the journal keeps it for a takeover).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Agent {
    pub provider: Provider,
    /// None: Codex's default (OpenRouter has none; a job without a model does not start Codex).
    pub model: Option<String>,
    /// The OpenRouter model's context size, when OpenRouter named it: Codex knows only OpenAI's models.
    #[serde(default)]
    pub context: Option<i64>,
    /// Grok signed in with xAI (its auth.json) instead of an API key.
    #[serde(default)]
    pub auth: bool,
}

/// Where the OpenRouter key lies in the sandbox's home while a Codex step runs.
pub const OPENROUTER_KEY_FILE: &str = ".gespann-openrouter-key";
/// Where the key of Claude Code, Copilot or Grok lies while their step starts; `gespann agent` deletes it
/// before the agent runs.
pub const AGENT_KEY_FILE: &str = ".gespann-agent-key";
const OPENROUTER_BASE_URL: &str = "https://openrouter.ai/api/v1";

impl Agent {
    /// What goes before `codex` (its environment) and the arguments of `codex exec` for this agent's model.
    pub fn codex_args(&self) -> (String, String) {
        let mut args = self.model.as_deref().filter(|m| !m.is_empty()).map(|m| format!(" -m {}", q(m))).unwrap_or_default();
        if self.provider == Provider::Codex {
            return (String::new(), args);
        }
        let provider = format!(
            r#"model_providers.openrouter={{name="OpenRouter",base_url="{OPENROUTER_BASE_URL}",env_key="OPENROUTER_API_KEY",wire_api="responses",http_headers={{"HTTP-Referer"="https://gespann.app","X-Title"="gespann"}}}}"#
        );
        args.push_str(&format!(" -c model_provider=openrouter -c {} -c {}", q(&provider), q(r#"shell_environment_policy.exclude=["OPENROUTER_API_KEY"]"#)));
        if let Some(n) = self.context.filter(|n| *n > 0) {
            args.push_str(&format!(" -c model_context_window={n} -c model_auto_compact_token_limit={}", n * 8 / 10));
        }
        // The key file goes as soon as the shell has read it, before Codex or any PR code runs; without
        // a key read and its file gone, Codex does not start.
        let f = format!(r#""$HOME/{OPENROUTER_KEY_FILE}""#);
        (format!(r#"_k="$(cat {f})" && rm -f {f} && test -n "$_k" && OPENROUTER_API_KEY="$_k" "#), args)
    }
}

/// Runs `f` (a Codex step) with what the job's agent needs in the sandbox: the owner's Codex sign-in
/// (`with_codex`) or their OpenRouter key. `sb` is the provider of the project's sandbox.
#[allow(clippy::too_many_arguments)]
pub async fn with_agent<T, F, Fut>(ctx: &Ctx, j: &Journal, key: &str, owner_id: i64, sb: &dyn Sandboxes, sandbox_id: &str, agent: &Agent, f: F) -> Result<T>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<T>>,
{
    with_agent_for(ctx, j, key, owner_id, sb, sandbox_id, agent, DEFAULT_STEP_MS, "", f).await
}

/// `with_agent` for a step whose time limit is `step_ms` and whose background process the journal keeps
/// under `launch`: in a fork run the access-only sign-in has to outlast the step from its (re)start, or
/// is refreshed first, or the step does not start; a process still running after a takeover keeps its copy.
/// How the credential goes in is `delivery::route`'s decision; a step the relay carries runs only as an
/// agent step (`jobs::boxes::agent_step`), which gives its command the relay's address.
#[allow(clippy::too_many_arguments)]
pub async fn with_agent_for<T, F, Fut>(ctx: &Ctx, j: &Journal, key: &str, owner_id: i64, sb: &dyn Sandboxes, sandbox_id: &str, agent: &Agent, step_ms: i64, launch: &str, f: F) -> Result<T>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<T>>,
{
    let route = crate::delivery::route(ctx, j, key, launch, owner_id, sb.relay_kind(), agent, Duration::from_millis(step_ms.max(0) as u64)).await?;
    if let Route::Relay(grant) = &route {
        grant.finish()?;
        return Err(crate::model_relay::RelayFault("this step's credential goes through the model relay, and the step was not started on it. Retry the run.".into()).into());
    }
    with_route(ctx, j, key, owner_id, sb, sandbox_id, agent, step_ms, launch, &route, f).await
}

/// Runs `f` with the step's credential in the sandbox the way `route` says: a sign-in through its own step,
/// the credential `route` read or the step's relay token through `delivery::deliver`, nothing more when it
/// went in before.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn with_route<T, F, Fut>(ctx: &Ctx, j: &Journal, key: &str, owner_id: i64, sb: &dyn Sandboxes, sandbox_id: &str, agent: &Agent, step_ms: i64, launch: &str, route: &Route, f: F) -> Result<T>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<T>>,
{
    let put = match route {
        Route::SignIn if agent.auth => return crate::agent_auth::with_grok_auth(ctx, j, key, owner_id, sb, sandbox_id, step_ms, launch, f).await,
        Route::SignIn => return with_codex_signin(ctx, j, key, owner_id, sb, sandbox_id, step_ms, launch, f).await,
        Route::Relay(grant) => Some(Delivery::Token { grant, provider: agent.provider }),
        Route::Direct(d) => Some(Delivery::Direct(d)),
        Route::Written | Route::Nothing => None,
    };
    match agent.provider.key_file() {
        Some(key_file) => with_key(ctx, j, key, sb, sandbox_id, key_file, put, f).await,
        None => with_api_key(ctx, j, key, sb, sandbox_id, put, f).await,
    }
}

/// The owner's key (OpenRouter, Anthropic, GitHub or xAI), or the step's model relay token in its place,
/// in the sandbox for the start of the step: `put`, None when it went in before (a takeover).
#[allow(clippy::too_many_arguments)]
async fn with_key<T, F, Fut>(ctx: &Ctx, j: &Journal, key: &str, sb: &dyn Sandboxes, sandbox_id: &str, key_file: &str, put: Option<Delivery<'_>>, f: F) -> Result<T>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<T>>,
{
    // A step that finished (a takeover replays it) needs no key: its result is stored.
    let done = format!("{key}.done");
    if j.step_done(&done)? {
        return f().await;
    }
    let file = format!("{}/{key_file}", sb.home(sandbox_id));
    // Written once per step under the journal: the step's command deletes it when it starts, and a
    // takeover attaches to that command instead of writing the key again.
    let outcome = async {
        let step = format!("{key}.key");
        j.step(&step, || async {
            let put = put.ok_or_else(|| anyhow!("the step's key was not written, and nothing was decided to write"))?;
            crate::delivery::deliver(&ctx.cfg, sb, sandbox_id, put, Some(&Note { db: &ctx.db, job: j.job_id, key: &step })).await?;
            Ok(true)
        })
        .await?;
        f().await
    }
    .await;
    let _ = sb.exec(sandbox_id, &format!("rm -f {}", q(&file)), 30).await;
    if outcome.is_ok() {
        j.step(&done, || async { Ok(true) }).await?;
    }
    outcome
}

/// Codex refreshes its sign-in once it is this old; each refresh token works once.
pub const REFRESH_AFTER_MS: i64 = 8 * 86_400_000;
/// A sign-in this close to its refresh is due.
pub const DUE_MARGIN_MS: i64 = 3 * 3_600_000;
/// How often a job's sandbox is checked for a sign-in Codex refreshed.
pub const WATCH_SECS: u64 = 15;

/// Node's `Buffer.from(s, "base64")` accepts missing padding; so does this.
const LENIENT: GeneralPurpose = GeneralPurpose::new(&base64::alphabet::STANDARD, GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent));

fn cipher(secret: &str) -> Aes256Gcm {
    let key = Sha256::digest(format!("gespann-codex-auth:{secret}").as_bytes());
    Aes256Gcm::new_from_slice(&key).expect("32-byte key")
}

/// AES-256-GCM, key `sha256("gespann-codex-auth:" + secret)`, `base64(iv).base64(tag).base64(body)`:
/// readable by `open` in TypeScript and the other way round.
pub fn seal(secret: &str, plain: &str) -> String {
    let mut iv = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut iv);
    let mut out = cipher(secret).encrypt(Nonce::from_slice(&iv), plain.as_bytes()).expect("aes-gcm encrypt");
    // aes-gcm appends the 16-byte tag; TypeScript keeps it apart.
    let tag = out.split_off(out.len() - 16);
    [STANDARD.encode(iv), STANDARD.encode(tag), STANDARD.encode(out)].join(".")
}

pub fn open(secret: &str, sealed: &str) -> Result<String> {
    let parts: Vec<&str> = sealed.split('.').collect();
    let [iv, tag, body] = parts.as_slice() else { bail!("not a sealed Codex sign-in") };
    let iv = LENIENT.decode(iv)?;
    let mut data = LENIENT.decode(body)?;
    data.extend(LENIENT.decode(tag)?);
    if iv.len() != 12 {
        bail!("not a sealed Codex sign-in (iv of {} bytes)", iv.len());
    }
    let plain = cipher(secret).decrypt(Nonce::from_slice(&iv), data.as_slice()).map_err(|_| anyhow!("the Codex sign-in cannot be opened with this SESSION_SECRET"))?;
    Ok(String::from_utf8(plain)?)
}

/// `refreshedAt`: auth.json's `last_refresh` in ms since the epoch; 0 when unknown.
pub fn refreshed_at(auth: &str) -> i64 {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(auth) else { return 0 };
    let Some(s) = v.get("last_refresh").and_then(|s| s.as_str()) else { return 0 };
    if let Ok(t) = chrono::DateTime::parse_from_rfc3339(s) {
        return t.timestamp_millis();
    }
    // Without an offset, as Date.parse reads a bare date-time (here: UTC).
    chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S%.f").map(|t| t.and_utc().timestamp_millis()).unwrap_or(0)
}

pub fn refresh_due(auth: &str, now_ms: i64) -> bool {
    now_ms - refreshed_at(auth) > REFRESH_AFTER_MS - DUE_MARGIN_MS
}

fn account(auth: &str) -> String {
    serde_json::from_str::<serde_json::Value>(auth)
        .ok()
        .and_then(|v| v.pointer("/tokens/account_id").and_then(|a| a.as_str()).map(str::to_string))
        .unwrap_or_default()
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub(crate) const AUTH_FILE: &str = ".codex/auth.json";

fn auth_file(sb: &dyn Sandboxes, id: &str) -> String {
    format!("{}/{AUTH_FILE}", sb.home(id))
}

/// `keep`: stores a sign-in a job's Codex refreshed, unless another job of the owner already stored a
/// newer one (or the owner disconnected or switched accounts). True when it was stored.
pub fn keep(ctx: &Ctx, owner_id: i64, auth: &str) -> Result<bool> {
    if !auth.trim().starts_with('{') {
        return Ok(false);
    }
    let Some(sealed) = ctx.db.codex_auth(owner_id)? else { return Ok(false) };
    let stored = open(&ctx.cfg.session_secret, &sealed)?;
    let (a, b) = (account(auth), account(&stored));
    if !a.is_empty() && !b.is_empty() && a != b {
        return Ok(false);
    }
    if auth == stored || refreshed_at(auth) < refreshed_at(&stored) {
        return Ok(false);
    }
    ctx.db.update_user_if(owner_id, &[("codex_auth", text(seal(&ctx.cfg.session_secret, auth)))], "codex_auth", Some(&sealed))
}

fn keep_logged(ctx: &Ctx, owner_id: i64, auth: &str) -> bool {
    keep(ctx, owner_id, auth).unwrap_or_else(|e| {
        crate::log("warn", &format!("could not keep the refreshed Codex sign-in of user {owner_id}: {e:#}"));
        false
    })
}

/// A fork run's sandbox gets an access-only copy of the sign-in (`access_only`): no refresh token, so
/// the PR's code can neither keep a durable credential nor spend the owner's one-time refresh token.
/// That copy has to last the step, outside of which only it is refreshed. Codex refreshes a sign-in
/// after 8 days (it could not without a refresh token); a day of margin covers the longest run.
pub const FORK_REFRESH_AFTER_MS: i64 = 7 * 86_400_000;
/// The access token has to stay valid for the step's own time limit plus this, from the step's start.
pub const FORK_MARGIN_MS: i64 = 2 * 3_600_000;
/// The time limit of an agent step that does not name one (the setup's, the longest of them).
pub const DEFAULT_STEP_MS: i64 = 2 * 3_600_000;

const JWT: GeneralPurpose = GeneralPurpose::new(&base64::alphabet::URL_SAFE, GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent));

/// When the sign-in's access token runs out (its JWT `exp`), in ms since the epoch; None when unreadable.
pub fn access_expires_at(auth: &str) -> Option<i64> {
    let v: serde_json::Value = serde_json::from_str(auth).ok()?;
    let token = v.pointer("/tokens/access_token")?.as_str()?;
    let claims: serde_json::Value = serde_json::from_slice(&JWT.decode(token.split('.').nth(1)?).ok()?).ok()?;
    claims.get("exp")?.as_i64().map(|s| s * 1000)
}

/// The sign-in may go into a fork run's sandbox for a step of up to `step_ms`: refreshed recently enough
/// that Codex does not try to refresh, with an access token that outlasts the step by `FORK_MARGIN_MS`.
pub fn fork_ready(auth: &str, now_ms: i64, step_ms: i64) -> bool {
    now_ms - refreshed_at(auth) <= FORK_REFRESH_AFTER_MS && access_expires_at(auth).is_some_and(|exp| exp - now_ms >= step_ms + FORK_MARGIN_MS)
}

/// The copy of a sign-in a fork run's sandbox gets, built from an allowlist: `auth_mode`,
/// `tokens.{id_token, access_token, account_id}`, `last_refresh`, `OPENAI_API_KEY` null, and
/// `tokens.refresh_token` as the empty string (Codex 0.172.0 rejects the file as invalid credential
/// JSON without the key, and loads it with ""). Nothing else of the stored file reaches the sandbox: no
/// refresh token, no API key, no field added later.
pub fn access_only(auth: &str) -> Result<String> {
    let v: serde_json::Value = serde_json::from_str(auth)?;
    let tokens = v.get("tokens").and_then(|t| t.as_object()).ok_or_else(|| anyhow!("the stored sign-in has no tokens"))?;
    let mut kept = serde_json::Map::new();
    for f in ["id_token", "access_token", "account_id"] {
        if let Some(t) = tokens.get(f) {
            kept.insert(f.into(), t.clone());
        }
    }
    kept.insert("refresh_token".into(), json!(""));
    let mut out = serde_json::Map::new();
    if let Some(mode) = v.get("auth_mode") {
        out.insert("auth_mode".into(), mode.clone());
    }
    out.insert("OPENAI_API_KEY".into(), serde_json::Value::Null);
    out.insert("tokens".into(), serde_json::Value::Object(kept));
    if let Some(at) = v.get("last_refresh") {
        out.insert("last_refresh".into(), at.clone());
    }
    Ok(serde_json::Value::Object(out).to_string())
}

/// Codex refreshes a sign-in whose `last_refresh` is old enough; this copy says it is.
fn backdated(auth: &str) -> Result<String> {
    let mut v: serde_json::Value = serde_json::from_str(auth)?;
    let o = v.as_object_mut().ok_or_else(|| anyhow!("the stored sign-in is not a JSON object"))?;
    o.insert("last_refresh".into(), json!("2000-01-01T00:00:00Z"));
    Ok(v.to_string())
}

/// How long a refresh sandbox is its refresh's alone (`refresh_sandboxes.lease_until`) from each
/// heartbeat. While the lease runs the sweep leaves it alone, so it does not delete a sandbox whose
/// rotated sign-in is not stored yet.
pub const REFRESH_LEASE_MS: i64 = 15 * 60_000;
/// How often a running refresh renews its lease: far more often than the lease lasts, so even a provider
/// call that waits half an hour (a remote file read) never lets it lapse.
pub const REFRESH_HEARTBEAT: Duration = Duration::from_secs(60);

fn lease_until(from_ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(from_ms + REFRESH_LEASE_MS).unwrap_or_default().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

/// Renews the lease of a refresh sandbox every `every` for as long as it is polled (alongside the refresh).
pub async fn refresh_heartbeat(ctx: &Ctx, provider: &str, sandbox_id: &str, every: Duration) {
    loop {
        tokio::time::sleep(every).await;
        if let Err(e) = ctx.db.renew_doom_lease(provider, sandbox_id, &lease_until(now_ms())) {
            crate::log("warn", &format!("could not renew the lease of the refresh sandbox {sandbox_id}: {e:#}"));
        }
    }
}

/// Deletes refresh sandboxes whose delete failed before (`refresh_sandboxes`), whose refresh has ended or
/// whose lease ran out, with the provider that made them (matched by `Provider::key`). One whose provider
/// is gone or still fails stays listed for the next try, also across restarts.
pub async fn sweep_doomed(ctx: &Ctx) {
    let Ok(doomed) = ctx.db.doomed_sandboxes(&crate::db::now()) else { return };
    for (provider, id) in doomed {
        let Some(p) = ctx.pool.providers().find(|p| p.key() == provider) else { continue };
        match p.sb.remove(&id).await {
            Ok(()) => {
                let _ = ctx.db.undoom_sandbox(&provider, &id);
            }
            Err(e) => crate::log("warn", &format!("could not delete the refresh sandbox {id} yet: {e:#}")),
        }
    }
}

/// How long `refresh_ahead` backs off for an owner after a failed attempt on the same sign-in, so
/// repeated Codex steps do not keep spawning throwaway refresh sandboxes when Codex does not refresh.
pub const REFRESH_AHEAD_COOLDOWN_MS: i64 = 60 * 60_000;

/// Remembers a failed `refresh_ahead` per owner and sign-in `last_refresh` timestamp.
#[derive(Default)]
pub struct RefreshBackoff {
    /// owner_id -> (refreshed_at_ms, retry_after_ms)
    map: Mutex<HashMap<i64, (i64, i64)>>,
}

impl RefreshBackoff {
    pub fn active(&self, owner_id: i64, auth_refreshed_at: i64, now_ms: i64) -> bool {
        let map = self.map.lock().expect("refresh backoff");
        map.get(&owner_id).is_some_and(|&(at, until)| at == auth_refreshed_at && now_ms < until)
    }

    pub fn record(&self, owner_id: i64, auth_refreshed_at: i64, now_ms: i64) {
        self.map.lock().expect("refresh backoff").insert(owner_id, (auth_refreshed_at, now_ms + REFRESH_AHEAD_COOLDOWN_MS));
    }

    pub fn clear(&self, owner_id: i64) {
        self.map.lock().expect("refresh backoff").remove(&owner_id);
    }
}

/// Before a fork run's Codex step of up to `step_ms`: refreshes the owner's sign-in unless it is
/// `fork_ready`, in a fresh sandbox that never sees PR code (like the sign-in sandbox). There Codex runs
/// one tiny prompt on a full copy marked as due, its refreshed sign-in is kept, and the sandbox is
/// deleted; it is listed until the delete worked (`sweep_doomed`). An error means the fork run must not
/// start Codex.
pub async fn refresh_before_fork(ctx: &Ctx, owner_id: i64, sb: &dyn Sandboxes, step_ms: i64) -> Result<()> {
    refresh_in_own_sandbox(ctx, owner_id, sb, |auth| fork_ready(auth, now_ms(), step_ms), &format!("its access token does not last this step ({} hours with margin), or its expiry cannot be read", (step_ms + FORK_MARGIN_MS) / 3_600_000), false)
        .await
        .map_err(|e: anyhow::Error| anyhow!("the Codex sign-in is due for a refresh, which gespann does outside a fork PR's sandbox, and that failed: {e:#}. Run the test again, or sign in to Codex again in Settings."))
}

/// Before a branch run's Codex step, while the owner's sign-in is due (`refresh_due`): refreshes it the way
/// a fork run does (`refresh_before_fork`), in a sandbox of its own, in about a minute. Otherwise the first
/// Codex step of the owner held the refresh for as long as it ran, often without Codex refreshing (it does
/// at 8 days, gespann counts a sign-in due 3 hours before), and every other run of the owner waited for
/// that step to end: a tester waited 8 minutes for another run's repair. An error leaves the old way and
/// backs off for an hour on the same sign-in so later steps do not keep spawning refresh sandboxes.
pub async fn refresh_ahead(ctx: &Ctx, owner_id: i64, sb: &dyn Sandboxes) -> Result<()> {
    refresh_in_own_sandbox(ctx, owner_id, sb, |auth| !refresh_due(auth, now_ms()), "it is still due after the refresh", true).await
}

/// Refreshes the owner's sign-in unless it is `fresh`, in a fresh sandbox that never sees PR code (like the
/// sign-in sandbox): Codex runs one tiny prompt on a full copy marked as due, its refreshed sign-in is kept,
/// and the sandbox is deleted; it is listed until the delete worked (`sweep_doomed`). `stale` says why a
/// stored refresh is still not `fresh`.
async fn refresh_in_own_sandbox(ctx: &Ctx, owner_id: i64, sb: &dyn Sandboxes, fresh: impl Fn(&str) -> bool, stale: &str, backoff: bool) -> Result<()> {
    let current = || -> Result<String> {
        let sealed = ctx.db.codex_auth(owner_id)?.ok_or_else(|| anyhow!("Connect Codex in Settings first: the tester runs on your ChatGPT plan."))?;
        open(&ctx.cfg.session_secret, &sealed)
    };
    let initial = current()?;
    if fresh(&initial) {
        ctx.refresh_backoff.clear(owner_id);
        return Ok(());
    }
    if backoff && ctx.refresh_backoff.active(owner_id, refreshed_at(&initial), now_ms()) {
        return Ok(());
    }
    // The provider as the sweep finds it again: a sandbox it cannot attribute is not made.
    let provider = ctx.pool.key_of(sb).ok_or_else(|| anyhow!("the sandbox provider of this job is not one of the instance's"))?;
    // One refresh per owner at a time, also against branch runs that refresh in their own sandboxes.
    let _guard = ctx.locks.lock("codex-refresh", owner_id).await;
    let before = current()?;
    if fresh(&before) {
        ctx.refresh_backoff.clear(owner_id);
        return Ok(());
    }
    let before_at = refreshed_at(&before);
    if backoff && ctx.refresh_backoff.active(owner_id, before_at, now_ms()) {
        return Ok(());
    }
    let id = sb.create(CreateOpts { name: format!("gespann-refresh-{owner_id}"), purpose: Purpose::Login, labels: vec![("gespann_login".into(), owner_id.to_string())], ttl_seconds: Some(900) }).await?;
    // Listed before anything secret goes in, leased to this refresh: forgotten only once it is deleted.
    ctx.db.doom_sandbox(&provider, &id, &format!("codex refresh of user {owner_id}"), &lease_until(now_ms()))?;
    let work = async {
        sb.ensure_running(&id).await?;
        let file = auth_file(sb, &id);
        // A sandbox of its own that never sees PR code; still the one way a credential goes into a sandbox.
        let Decision::Direct(signin) = decide(&ctx.cfg, sb.relay_kind(), Secret::CodexSignin { auth: backdated(&before)?, access_only: false }) else {
            bail!("a ChatGPT sign-in cannot go through the model relay");
        };
        crate::delivery::deliver(&ctx.cfg, sb, &id, Delivery::Direct(&signin), None).await?;
        let r = sb.exec(&id, "codex exec --json --skip-git-repo-check -c model_reasoning_effort=low 'Reply with OK.' < /dev/null > /dev/null 2>&1", 300).await?;
        let after = sb.read_file(&id, &file).await?.unwrap_or_default();
        if refreshed_at(&after) <= before_at {
            bail!("Codex did not refresh it (exit {})", r.exit_code.map_or_else(|| "none".into(), |c| c.to_string()));
        }
        // Another job may have stored a newer one meanwhile; then that one is fresh.
        if !keep(ctx, owner_id, &after)? && !fresh(&current()?) {
            bail!("the refreshed sign-in could not be stored");
        }
        if !fresh(&current()?) {
            bail!("{stale}");
        }
        Ok(())
    };
    // The lease is renewed for as long as the refresh runs, however long one provider call waits.
    let refreshed: Result<()> = tokio::select! {
        r = work => r,
        _ = refresh_heartbeat(ctx, &provider, &id, REFRESH_HEARTBEAT) => unreachable!("the heartbeat never ends"),
    };
    // The refresh is over: from here the sweep may delete the sandbox if this delete fails.
    let _ = ctx.db.end_doom_lease(&provider, &id);
    match sb.remove(&id).await {
        Ok(()) => {
            let _ = ctx.db.undoom_sandbox(&provider, &id);
        }
        Err(e) => crate::log("warn", &format!("could not delete the refresh sandbox {id} yet; it is tried again: {e:#}")),
    }
    if refreshed.is_ok() {
        ctx.refresh_backoff.clear(owner_id);
    } else if backoff {
        ctx.refresh_backoff.record(owner_id, before_at, now_ms());
    }
    refreshed
}

/// A shared endpoint key is reserved for runs on branches of the repository.
pub(crate) fn check_fork_endpoint(ctx: &Ctx, fork: bool) -> Result<()> {
    if fork && ctx.cfg.codex_api.as_ref().is_some_and(|api| api.key.is_some()) {
        bail!("not started: this instance uses a shared Codex endpoint key. Ask the operator to use a configuration without a shared key to test pull requests from forks.");
    }
    Ok(())
}

/// `with_codex_for` for a step of the default length.
pub async fn with_codex<T, F, Fut>(ctx: &Ctx, j: &Journal, key: &str, owner_id: i64, sb: &dyn Sandboxes, sandbox_id: &str, f: F) -> Result<T>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<T>>,
{
    with_codex_for(ctx, j, key, owner_id, sb, sandbox_id, DEFAULT_STEP_MS, "", f).await
}

/// `withCodex`: the owner's sign-in in the sandbox while `f` runs, refreshed copies shared at once, or the
/// instance's own endpoint key (`with_api_key`). `with_agent_for` for Codex.
#[allow(clippy::too_many_arguments)]
pub async fn with_codex_for<T, F, Fut>(ctx: &Ctx, j: &Journal, key: &str, owner_id: i64, sb: &dyn Sandboxes, sandbox_id: &str, step_ms: i64, launch: &str, f: F) -> Result<T>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<T>>,
{
    let codex = Agent { provider: Provider::Codex, model: None, context: None, auth: false };
    with_agent_for(ctx, j, key, owner_id, sb, sandbox_id, &codex, step_ms, launch, f).await
}

/// The owner's ChatGPT sign-in in the sandbox while `f` runs. Under the journal key `key`: on a takeover
/// the sign-in is not written again (Codex may have refreshed the copy in the sandbox meanwhile), only
/// watched and read back. In a fork run (`j.fork`) the sandbox gets an access-only copy (`access_only`),
/// refreshed beforehand unless it outlasts the step's limit `step_ms` (`refresh_before_fork`), and nothing
/// is read back: the file is deleted, never kept. `launch` is the journal key of the background process `f`
/// starts ("" when none).
#[allow(clippy::too_many_arguments)]
async fn with_codex_signin<T, F, Fut>(ctx: &Ctx, j: &Journal, key: &str, owner_id: i64, sb: &dyn Sandboxes, sandbox_id: &str, step_ms: i64, launch: &str, f: F) -> Result<T>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<T>>,
{
    // A Codex step that finished and gave its sign-in back (a takeover replays it): the sandbox's
    // auth.json may belong to the Codex step running now, so it is not touched.
    let done = format!("{key}.done");
    if j.step_done(&done)? {
        return f().await;
    }
    // A fork step's sign-in has to outlast the step from when its process starts. After a takeover the
    // process may still run (confirmed in the journal under `launch`): it keeps the copy it started with.
    // Otherwise it starts afresh, perhaps hours after the copy was written: checked (and refreshed) again
    // and written again.
    let auth_done = j.step_done(&format!("{key}.auth"))?;
    let attached = !launch.is_empty() && ctx.db.proc_get(j.job_id, launch)?.is_some_and(|p| p.acked);
    let rewrite = j.fork && auth_done && !attached;
    if j.fork && !attached {
        refresh_before_fork(ctx, owner_id, sb, step_ms).await?;
    }
    let current = || -> Result<String> {
        let sealed = ctx.db.codex_auth(owner_id)?.ok_or_else(|| anyhow!("Connect Codex in Settings first: the tester runs on your ChatGPT plan."))?;
        open(&ctx.cfg.session_secret, &sealed)
    };
    let mut before = current()?;
    // Due: refreshed ahead in a sandbox of its own, so no step holds the refresh for as long as it runs.
    // Never once the sign-in is written (a takeover): the refresh token is one-use, so refreshing now
    // would leave the sandbox's copy, which is not written again, with a dead one.
    if !j.fork && !auth_done && refresh_due(&before, now_ms()) {
        if let Err(e) = refresh_ahead(ctx, owner_id, sb).await {
            crate::log("warn", &format!("could not refresh the Codex sign-in of user {owner_id} ahead of the step; its Codex refreshes it: {e:#}"));
        }
        before = current()?;
    }
    // While a refresh is still due, one job of the owner at a time starts Codex; the others wait until its
    // Codex refreshed (or it ended), then start with the new sign-in. A fork run refreshed it first.
    let refreshing = Mutex::new(None);
    if !j.fork && refresh_due(&before, now_ms()) {
        let guard = ctx.locks.lock("codex-refresh", owner_id).await;
        before = current()?;
        if refresh_due(&before, now_ms()) {
            *refreshing.lock().expect("refresh guard") = Some(guard);
        }
    }
    let release = || drop(refreshing.lock().expect("refresh guard").take());
    let file = auth_file(sb, sandbox_id);
    let before = before;
    // A fork run's sandbox never sees the refresh token.
    let written = if j.fork { access_only(&before)? } else { before.clone() };
    let Decision::Direct(direct) = decide(&ctx.cfg, sb.relay_kind(), Secret::CodexSignin { auth: written, access_only: j.fork }) else {
        bail!("a ChatGPT sign-in cannot go through the model relay");
    };
    let step = format!("{key}.auth");
    let note = Note { db: &ctx.db, job: j.job_id, key: &step };
    let write = || async {
        crate::delivery::deliver(&ctx.cfg, sb, sandbox_id, Delivery::Direct(&direct), Some(&note)).await?;
        Ok(true)
    };
    let outcome = async {
        j.step(&format!("{key}.auth"), write).await?;
        // A fork step that starts afresh after a takeover: the copy checked just now replaces the old one.
        if rewrite {
            write().await?;
        }
        if j.fork {
            return f().await;
        }
        // Shares a refresh while the job still runs, so jobs starting meanwhile get the new sign-in.
        let watcher = async {
            loop {
                tokio::time::sleep(Duration::from_secs(WATCH_SECS)).await;
                if let Ok(Some(now)) = sb.read_file(sandbox_id, &file).await {
                    if now != before && keep_logged(ctx, owner_id, &now) {
                        release();
                    }
                }
            }
        };
        tokio::select! {
            r = f() => r,
            _ = watcher => unreachable!("the watcher never ends"),
        }
    }
    .await;
    // A fork run's sandbox file is not even read (its size is the PR's to choose): only deleted.
    if !j.fork {
        if let Ok(Some(after)) = sb.read_file(sandbox_id, &file).await {
            if after != before {
                keep_logged(ctx, owner_id, &after);
            }
        }
    }
    release();
    let _ = sb.exec(sandbox_id, "rm -f ~/.codex/auth.json", 30).await;
    if outcome.is_ok() {
        j.step(&done, || async { Ok(true) }).await?;
    }
    outcome
}

/// env.sh without the endpoint's key, and with it when `key` is given. Other lines (a provider's job
/// script) stay.
pub fn env_with_key(env: &str, key: Option<&str>) -> String {
    let prefix = format!("export {}=", CODEX_KEY_VAR);
    let mut lines: Vec<String> = env.lines().filter(|l| !l.starts_with(&prefix)).map(str::to_string).collect();
    if let Some(k) = key {
        lines.push(format!("{prefix}{}", q(k)));
    }
    lines.iter().map(|l| format!("{l}\n")).collect()
}

/// The instance's own endpoint (`CODEX_BASE_URL`): no ChatGPT sign-in, no auth.json; its key, or the step's
/// relay token in its place (`put`, None when there is none or it went in before), is in env.sh while `f`
/// runs, as a sign-in would be.
async fn with_api_key<T, F, Fut>(ctx: &Ctx, j: &Journal, key: &str, sb: &dyn Sandboxes, sandbox_id: &str, put: Option<Delivery<'_>>, f: F) -> Result<T>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<T>>,
{
    if j.step_done(&format!("{key}.done"))? {
        return f().await;
    }
    let step = format!("{key}.auth");
    let note = Note { db: &ctx.db, job: j.job_id, key: &step };
    j.step(&step, || async {
        match put {
            Some(put) => crate::delivery::deliver(&ctx.cfg, sb, sandbox_id, put, Some(&note)).await?,
            None => {
                crate::delivery::remove_endpoint_key(sb, sandbox_id).await?;
                note.nothing()?;
            }
        }
        Ok(true)
    })
    .await?;
    let outcome = f().await;
    if let Err(e) = crate::delivery::remove_endpoint_key(sb, sandbox_id).await {
        crate::log("warn", &format!("could not remove the Codex endpoint's key from sandbox {sandbox_id}: {e:#}"));
    }
    if outcome.is_ok() {
        j.step(&format!("{key}.done"), || async { Ok(true) }).await?;
    }
    outcome
}

/// Gives back the sign-in of Codex steps that never finished (a cancelled run taken over mid-test): a
/// copy Codex refreshed is kept, and auth.json leaves the sandbox, as `with_codex` would have done. No
/// Codex step of the job runs any more, so whatever auth.json the sandbox has is the job's, also one
/// written just before an orchestrator stopped. Scopes count as given back only once that worked.
/// A fork run keeps nothing: its sign-ins only leave the sandbox.
pub async fn give_back(ctx: &Ctx, j: &Journal, owner_id: i64, sb: &dyn Sandboxes, sandbox_id: &str) -> Result<()> {
    if ctx.cfg.codex_api.is_some() {
        crate::delivery::remove_endpoint_key(sb, sandbox_id).await?;
    }
    if !j.fork {
        if let Some(now) = sb.read_file(sandbox_id, &auth_file(sb, sandbox_id)).await? {
            keep_logged(ctx, owner_id, &now);
        }
        // Grok may have refreshed its sign-in too; xAI may hand out each refresh token once.
        if let Some(now) = sb.read_file(sandbox_id, &format!("{}/{}", sb.home(sandbox_id), crate::agent_auth::GROK_AUTH_FILE)).await? {
            if let Err(e) = crate::agent_auth::keep_grok(ctx, owner_id, &now) {
                crate::log("warn", &format!("could not keep the refreshed Grok sign-in of user {owner_id}: {e:#}"));
            }
        }
    }
    let rm = sb.exec(sandbox_id, &format!("rm -f ~/.codex/auth.json ~/{OPENROUTER_KEY_FILE} ~/{AGENT_KEY_FILE} ~/{}", crate::agent_auth::GROK_AUTH_FILE), 30).await?;
    if rm.exit_code != Some(0) {
        anyhow::bail!("could not remove the agent's sign-in from the sandbox: {}", rm.stderr.trim());
    }
    for auth in ctx.db.step_keys(j.job_id, ".auth")? {
        let done = format!("{}.done", auth.trim_end_matches(".auth"));
        j.step(&done, || async { Ok(true) }).await?;
    }
    Ok(())
}

/// What `codex login --device-auth` printed so far: `{url, code, lines}` for the UI.
pub fn login_progress(tail: &str) -> serde_json::Value {
    static RE: OnceLock<(regex::Regex, regex::Regex, regex::Regex)> = OnceLock::new();
    let (ansi, url, code) = RE.get_or_init(|| {
        (
            regex::Regex::new(r"\x1b\[[0-9;]*m").expect("regex"),
            regex::Regex::new(r"https://\S*(?:auth\.openai\.com|chatgpt\.com|github\.com/login/device|accounts\.x\.ai)\S*").expect("regex"),
            regex::Regex::new(r"(?-u:\b)([A-Z0-9]{4,5}-[A-Z0-9]{4,6})(?-u:\b)").expect("regex"),
        )
    });
    let clean = ansi.replace_all(tail, "").to_string();
    let lines: Vec<&str> = clean.split('\n').collect();
    json!({
        "url": url.find(&clean).map(|m| m.as_str()),
        "code": code.captures(&clean).and_then(|c| c.get(1)).map(|m| m.as_str()),
        "lines": lines[lines.len().saturating_sub(12)..].join("\n"),
    })
}

/// The device-code sign-in for a user whose Codex sign-in is pending.
pub async fn run_login(ctx: &Ctx, user_id: i64) -> Result<()> {
    crate::agent_auth::run_agent_login(ctx, user_id, Provider::Codex).await
}

/// Reads the credential and label after a successful Codex login.
pub(crate) async fn login_result(ctx: &Ctx, sb: &dyn Sandboxes, id: &str) -> Result<[(&'static str, Value); 2]> {
    let auth = sb.read_file(id, &auth_file(sb, id)).await?.filter(|a| !a.is_empty()).ok_or_else(|| anyhow!("Codex login did not save a sign-in. Try connecting again in Settings."))?;
    let status = sb.exec(id, "codex login status 2>&1", 60).await?;
    let account: String = status.stdout.trim().chars().take(200).collect();
    let account = if account.is_empty() { "ChatGPT".to_string() } else { account };
    Ok([("codex_auth", text(seal(&ctx.cfg.session_secret, &auth))), ("codex_account", text(account))])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seal_round_trip_and_wrong_secret() {
        let s = seal("k", "{\"a\":1}");
        assert_eq!(s.split('.').count(), 3);
        assert_eq!(open("k", &s).unwrap(), "{\"a\":1}");
        assert!(open("other", &s).is_err());
        assert!(open("k", "nope").is_err());
    }

    #[test]
    fn refresh_due_follows_last_refresh() {
        let now = chrono::DateTime::parse_from_rfc3339("2026-11-26T12:00:00Z").unwrap().timestamp_millis();
        let at = |days: i64, hours: i64| {
            let t = chrono::DateTime::from_timestamp_millis(now - days * 86_400_000 - hours * 3_600_000).unwrap();
            json!({ "last_refresh": t.format("%Y-%m-%dT%H:%M:%S%.6fZ").to_string() }).to_string()
        };
        assert!(!refresh_due(&at(1, 0), now));
        assert!(!refresh_due(&at(7, 20), now), "8 days minus 4 hours: not yet");
        assert!(refresh_due(&at(7, 22), now), "within 3 hours of the refresh");
        assert!(refresh_due("{}", now), "unknown: due");
        assert!(refresh_due("not json", now));
        assert_eq!(refreshed_at(r#"{"last_refresh":"2026-11-26T12:00:00.123456789Z"}"#), now + 123);
    }

    #[test]
    fn codex_args_per_provider() {
        let codex = Agent { provider: Provider::Codex, model: Some("gpt-6.2-sol".into()), context: None, auth: false };
        assert_eq!(codex.codex_args(), (String::new(), " -m 'gpt-6.2-sol'".to_string()));
        assert_eq!(Agent { provider: Provider::Codex, model: None, context: None, auth: false }.codex_args().1, "");
        let or = Agent { provider: Provider::Openrouter, model: Some("anthropic/claude-x".into()), context: Some(200_000), auth: false };
        let (env, args) = or.codex_args();
        assert_eq!(
            env,
            r#"_k="$(cat "$HOME/.gespann-openrouter-key")" && rm -f "$HOME/.gespann-openrouter-key" && test -n "$_k" && OPENROUTER_API_KEY="$_k" "#,
            "the key never appears on a command line, and its file goes before Codex starts"
        );
        assert!(args.starts_with(r#" -m 'anthropic/claude-x' -c model_provider=openrouter -c 'model_providers.openrouter={name="OpenRouter""#), "{args}");
        assert!(args.contains(r#"env_key="OPENROUTER_API_KEY",wire_api="responses""#), "{args}");
        assert!(args.contains(r#" -c 'shell_environment_policy.exclude=["OPENROUTER_API_KEY"]'"#), "the commands Codex runs never see the key: {args}");
        assert!(args.ends_with(" -c model_context_window=200000 -c model_auto_compact_token_limit=160000"), "{args}");
        let round: Agent = serde_json::from_str(&serde_json::to_string(&or).unwrap()).unwrap();
        assert_eq!(round, or);
        let old: Agent = serde_json::from_str(r#"{"provider":"codex","model":null}"#).unwrap();
        assert_eq!(old.provider, Provider::Codex);
    }

    #[test]
    fn the_endpoint_key_goes_into_env_sh_quoted_and_out_again() {
        let provider = "export PATH=/opt/x:$PATH\n";
        let with = env_with_key(provider, Some("sk-it's"));
        assert_eq!(with, "export PATH=/opt/x:$PATH\nexport GESPANN_CODEX_KEY='sk-it'\\''s'\n");
        assert_eq!(env_with_key(&with, Some("sk-new")), "export PATH=/opt/x:$PATH\nexport GESPANN_CODEX_KEY='sk-new'\n", "replaced, not added twice");
        assert_eq!(env_with_key(&with, None), provider);
        assert_eq!(env_with_key("", None), "");
    }

    #[test]
    fn login_progress_reads_url_and_code() {
        let tail = "Welcome\n\x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\nEnter this code: \x1b[1mAB12-CD345\x1b[0m\n";
        let p = login_progress(tail);
        assert_eq!(p["url"], "https://auth.openai.com/codex/device");
        assert_eq!(p["code"], "AB12-CD345");
        assert!(p["lines"].as_str().unwrap().contains("Enter this code: AB12-CD345"));
        let p = login_progress("starting");
        assert!(p["url"].is_null() && p["code"].is_null());
    }
}
