//! The model behind Codex, per user: their ChatGPT plan or OpenRouter with their own API key.
//!
//! ChatGPT: one Codex sign-in per user, made in a short-lived login sandbox, kept sealed in the
//! database and renewed at the token endpoint by the orchestrator. Project sandboxes only get access tokens.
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

use crate::codex_refresh::RenewError;
use crate::config::CODEX_KEY_VAR;
use crate::credential_note::Note;
use crate::delivery::{decide, Decision, Delivery, Route, Secret};
use crate::db::text;
use crate::journal::Journal;
use crate::sandbox::scripts::q;
use crate::sandbox::Sandboxes;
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
/// under `launch`: the access-only sign-in has to outlast the step from its (re)start, or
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

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub(crate) const AUTH_FILE: &str = ".codex/auth.json";

fn auth_file(sb: &dyn Sandboxes, id: &str) -> String {
    format!("{}/{AUTH_FILE}", sb.home(id))
}

/// A project sandbox gets an access-only copy of the sign-in (`access_only`): no refresh token, so
/// the PR's code can neither keep a durable credential nor spend the owner's one-time refresh token.
/// That copy has to last the step, outside of which only it is refreshed. Codex refreshes a sign-in
/// after 8 days (it could not without a refresh token); a day of margin covers the longest run.
pub const ACCESS_REFRESH_AFTER_MS: i64 = 7 * 86_400_000;
/// The access token has to stay valid for the step's own time limit plus this, from the step's start.
pub const ACCESS_MARGIN_MS: i64 = 2 * 3_600_000;
/// The time limit of an agent step that does not name one (the setup's, the longest of them).
pub const DEFAULT_STEP_MS: i64 = 2 * 3_600_000;

const JWT: GeneralPurpose = GeneralPurpose::new(&base64::alphabet::URL_SAFE, GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent));

/// When the sign-in's access token runs out (its JWT `exp`), in ms since the epoch; None when unreadable.
pub fn access_expires_at(auth: &str) -> Option<i64> {
    let v: serde_json::Value = serde_json::from_str(auth).ok()?;
    let token = v.pointer("/tokens/access_token")?.as_str()?;
    let claims: serde_json::Value = serde_json::from_slice(&JWT.decode(token.split('.').nth(1)?).ok()?).ok()?;
    claims.get("exp")?.as_i64().and_then(|s| s.checked_mul(1000))
}

/// The sign-in may go into a project sandbox for a step of up to `step_ms`: refreshed recently enough
/// that Codex does not try to refresh, with an access token that outlasts the step by `ACCESS_MARGIN_MS`.
pub fn step_ready(auth: &str, now_ms: i64, step_ms: i64) -> bool {
    now_ms - refreshed_at(auth) <= ACCESS_REFRESH_AFTER_MS && access_expires_at(auth).is_some_and(|exp| exp.saturating_sub(now_ms) >= step_ms.saturating_add(ACCESS_MARGIN_MS))
}

/// The copy of a sign-in a project sandbox gets, built from an allowlist: `auth_mode`,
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

/// How long the orchestrator stops trying to renew an owner's login after a renewal failed for a
/// reason that may pass (the vendor did not answer, the client is missing), while the stored login
/// still covers the steps that come: they run on it instead of waiting for the vendor again.
pub const RENEWAL_BACKOFF_MS: i64 = 60 * 60_000;

/// A failed renewal, remembered per owner, provider and login version (`last_refresh` for Codex,
/// `create_time` for Grok): a renewed or new login is tried at once.
#[derive(Default)]
pub struct RefreshBackoff {
    map: Mutex<HashMap<BackoffKey, BackoffEntry>>,
}

/// (owner_id, provider)
type BackoffKey = (i64, &'static str);
/// (version, retry_after_ms, revoked)
type BackoffEntry = (i64, i64, bool);

/// What the back-off remembers about a login version.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Backoff {
    /// The vendor no longer accepts it: only a new sign-in helps.
    Revoked,
    /// Renewing it failed less than `RENEWAL_BACKOFF_MS` ago for a reason that may pass.
    Failed,
}

impl RefreshBackoff {
    pub fn get(&self, owner_id: i64, provider: &'static str, version: i64, now_ms: i64) -> Option<Backoff> {
        let map = self.map.lock().expect("refresh backoff");
        match map.get(&(owner_id, provider)) {
            Some(&(v, _, true)) if v == version => Some(Backoff::Revoked),
            Some(&(v, until, false)) if v == version && now_ms < until => Some(Backoff::Failed),
            _ => None,
        }
    }

    pub fn record(&self, owner_id: i64, provider: &'static str, version: i64, revoked: bool, now_ms: i64) {
        self.map.lock().expect("refresh backoff").insert((owner_id, provider), (version, now_ms + RENEWAL_BACKOFF_MS, revoked));
    }

    pub fn clear(&self, owner_id: i64, provider: &'static str) {
        self.map.lock().expect("refresh backoff").remove(&(owner_id, provider));
    }
}

/// Codex renews a sign-in itself 8 days after its `last_refresh`; an access-only copy cannot, so it
/// must not reach that age during a step.
pub const CODEX_RENEWS_AFTER_MS: i64 = 8 * 86_400_000;

/// The stored sign-in, as it is, can serve a step of up to `step_ms` that starts now: its access
/// token outlasts the step by `ACCESS_MARGIN_MS`, and Codex does not try to renew it before then.
pub fn step_covered(auth: &str, now_ms: i64, step_ms: i64) -> bool {
    let need = step_ms.saturating_add(ACCESS_MARGIN_MS);
    access_expires_at(auth).is_some_and(|exp| exp.saturating_sub(now_ms) >= need) && refreshed_at(auth).saturating_add(CODEX_RENEWS_AFTER_MS).saturating_sub(now_ms) >= need
}

/// The job message when OpenAI rejects the stored Codex sign-in.
pub const CODEX_REVOKED: &str = "Could not test: OpenAI no longer accepts the Codex sign-in (it expired or was revoked). Reconnect Codex in Settings.";

/// The job message when a Codex sign-in cannot be renewed for `e`, and the stored one does not last the step.
fn codex_renew_failed(e: &RenewError, step_ms: i64) -> anyhow::Error {
    match e {
        RenewError::Revoked => anyhow!(CODEX_REVOKED),
        RenewError::Unavailable(why) => anyhow!("Could not test: the Codex sign-in had to be renewed for this step, and OpenAI did not renew it ({why}). Retry the run later."),
        RenewError::NoClient(why) => anyhow!(
            "Could not test: this gespann instance cannot renew Codex sign-ins: {why}. Its operator has to install the Codex CLI on the orchestrator (docs/self-host.md). The stored sign-in does not last this step ({} hours with margin).",
            step_ms.saturating_add(ACCESS_MARGIN_MS) / 3_600_000
        ),
    }
}

/// Return the access-only sign-in for a new step. A sign-in that is due is renewed first, once per
/// owner at a time; when that fails, a stored sign-in that still covers the step is used.
async fn step_sign_in(ctx: &Ctx, owner_id: i64, step_ms: i64) -> Result<String> {
    const CODEX: &str = "codex";
    let current = || -> Result<(String, String)> {
        let sealed = ctx.db.codex_auth(owner_id)?.ok_or_else(|| anyhow!("Connect Codex in Settings first: the tester runs on your ChatGPT plan."))?;
        let auth = ctx.cfg.open_stored_secret(&sealed)?;
        Ok((sealed, auth))
    };
    let ready = |auth: &str| step_ready(auth, now_ms(), step_ms);
    let covered = |auth: &str| step_covered(auth, now_ms(), step_ms);
    let backed_off = |auth: &str| -> Option<Result<String>> {
        match ctx.refresh_backoff.get(owner_id, CODEX, refreshed_at(auth), now_ms())? {
            Backoff::Revoked => Some(Err(anyhow!(CODEX_REVOKED))),
            Backoff::Failed => covered(auth).then(|| access_only(auth)),
        }
    };
    let (_, initial) = current()?;
    if ready(&initial) {
        return access_only(&initial);
    }
    if let Some(r) = backed_off(&initial) {
        return r;
    }
    let lease = ctx.db.renewal_lease(owner_id, CODEX).await;
    let (sealed, before) = current()?;
    if ready(&before) {
        return access_only(&before);
    }
    let _guard = match lease {
        Ok(guard) => guard,
        // Another job is still renewing: the stored sign-in serves this step when it can.
        Err(_) if covered(&before) => return access_only(&before),
        Err(e) => return Err(e),
    };
    if let Some(r) = backed_off(&before) {
        return r;
    }
    match crate::codex_refresh::renew(&ctx.cfg, &before).await {
        Ok(after) => {
            ctx.refresh_backoff.clear(owner_id, CODEX);
            // A disconnect or a different sign-in while Codex was renewing takes precedence.
            let latest = if ctx.db.update_user_if(owner_id, &[("codex_auth", text(seal(&ctx.cfg.session_secret, &after)))], "codex_auth", Some(&sealed))? {
                after
            } else {
                current()?.1
            };
            if !covered(&latest) {
                bail!("Could not test: the Codex sign-in's access token does not last this step ({} hours with margin), or its expiry cannot be read. Shorten the step's timeout or choose another agent in Settings.", step_ms.saturating_add(ACCESS_MARGIN_MS) / 3_600_000);
            }
            access_only(&latest)
        }
        Err(e) => {
            // A worker of another version may have renewed it meanwhile.
            let (_, latest) = current()?;
            if latest != before && covered(&latest) {
                return access_only(&latest);
            }
            let revoked = matches!(e, RenewError::Revoked);
            ctx.refresh_backoff.record(owner_id, CODEX, refreshed_at(&before), revoked, now_ms());
            if revoked {
                ctx.db.login_rejected(owner_id, Provider::Codex, &sealed, "OpenAI no longer accepts this sign-in (it expired or was revoked). Connect your ChatGPT plan again.")?;
                bail!(CODEX_REVOKED);
            }
            crate::log("warn", &format!("could not renew the Codex sign-in of user {owner_id}: {e}"));
            if covered(&before) {
                return access_only(&before);
            }
            Err(codex_renew_failed(&e, step_ms))
        }
    }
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

/// Attach to an acknowledged step or prepare an access-only login valid for a fresh start.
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
    let installed = format!("{key}.auth");
    let note = Note { db: &ctx.db, job: j.job_id, key: &installed };
    let write = || async {
        let auth = step_sign_in(ctx, owner_id, step_ms).await?;
        j.remember_output(crate::output::auth_values(&auth).iter().map(String::as_str))?;
        let Decision::Direct(direct) = decide(&ctx.cfg, sb.relay_kind(), Secret::CodexSignin { auth, access_only: true }) else {
            bail!("a ChatGPT sign-in cannot go through the model relay");
        };
        crate::delivery::deliver(&ctx.cfg, sb, sandbox_id, Delivery::Direct(&direct), Some(&note)).await?;
        Ok(true)
    };
    let outcome = async {
        if !j.step_done(&installed)? {
            j.step(&installed, write).await?;
        } else if launch.is_empty() || !ctx.db.proc_get(j.job_id, launch)?.is_some_and(|p| p.acked) {
            write().await?;
        }
        f().await
    }
    .await;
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

/// Delete credentials when a cancelled job is taken over.
pub async fn give_back(ctx: &Ctx, j: &Journal, sb: &dyn Sandboxes, sandbox_id: &str) -> Result<()> {
    if ctx.cfg.codex_api.is_some() {
        crate::delivery::remove_endpoint_key(sb, sandbox_id).await?;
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
