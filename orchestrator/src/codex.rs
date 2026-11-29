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

use std::future::Future;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use anyhow::{anyhow, bail, Result};
use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig, STANDARD};
use base64::engine::DecodePaddingMode;
use base64::Engine;
use futures::future::BoxFuture;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use rusqlite::types::Value;

use crate::db::{opt_text, text};
use crate::journal::Journal;
use crate::sandbox::scripts::q;
use crate::sandbox::{run_long, CreateOpts, Purpose, Sandboxes, WaitOpts};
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

    /// What Settings asks for when the key is missing.
    fn missing_key(self) -> &'static str {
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
    if agent.auth {
        return crate::agent_auth::with_grok_auth(ctx, j, key, owner_id, sb, sandbox_id, f).await;
    }
    match agent.provider.key_file() {
        None => with_codex(ctx, j, key, owner_id, sb, sandbox_id, f).await,
        Some(key_file) => with_key(ctx, j, key, owner_id, sb, sandbox_id, agent, key_file, f).await,
    }
}

/// The owner's key (OpenRouter, Anthropic, GitHub or xAI) in the sandbox for the start of the step.
#[allow(clippy::too_many_arguments)]
async fn with_key<T, F, Fut>(ctx: &Ctx, j: &Journal, key: &str, owner_id: i64, sb: &dyn Sandboxes, sandbox_id: &str, agent: &Agent, key_file: &str, f: F) -> Result<T>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<T>>,
{
    // A step that finished (a takeover replays it) needs no key: its result is stored.
    let done = format!("{key}.done");
    if j.step_done(&done)? {
        return f().await;
    }
    if agent.provider == Provider::Openrouter && agent.model.as_deref().unwrap_or("").is_empty() {
        bail!("Choose an OpenRouter model in Settings first: the agent runs on your OpenRouter key.");
    }
    let file = format!("{}/{key_file}", sb.home(sandbox_id));
    // Written once per step under the journal: the step's command deletes it when it starts, and a
    // takeover attaches to that command instead of writing the key again.
    let outcome = async {
        j.step(&format!("{key}.key"), || async {
            // The key of the provider this job decided on, even when the owner switched since. Read only
            // here: a takeover attaches to the running step even after the owner removed the key.
            let sealed = ctx.db.agent_key(owner_id, agent.provider)?.ok_or_else(|| anyhow!("{}", agent.provider.missing_key()))?;
            let api_key = open(&ctx.cfg.session_secret, &sealed)?;
            sb.exec(sandbox_id, &format!("umask 077 && : > {}", q(&file)), 30).await?;
            sb.write_file(sandbox_id, &file, api_key.as_bytes()).await?;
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

const AUTH_FILE: &str = ".codex/auth.json";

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
    ctx.db.set_codex(owner_id, &[("codex_auth", text(seal(&ctx.cfg.session_secret, auth)))])?;
    Ok(true)
}

/// The job tests a PR from a fork: whatever its sandbox hands back may have been written by the PR's code.
pub fn fork_job(ctx: &Ctx, job_id: i64) -> bool {
    ctx.db.job(job_id).ok().flatten().and_then(|j| j.run_id).and_then(|id| ctx.db.run(id).ok().flatten()).is_some_and(|r| r.fork)
}

const JWT: GeneralPurpose = GeneralPurpose::new(&base64::alphabet::URL_SAFE, GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent));

/// The ChatGPT account a token's OpenAI claims name (`https://api.openai.com/auth`.`chatgpt_account_id`).
/// Read without checking the signature: a real token of another account still names that account.
fn jwt_account(token: &str) -> Option<String> {
    let payload = JWT.decode(token.split('.').nth(1)?).ok()?;
    let v: serde_json::Value = serde_json::from_slice(&payload).ok()?;
    v.pointer("/https:~1~1api.openai.com~1auth/chatgpt_account_id").and_then(|a| a.as_str()).filter(|a| !a.is_empty()).map(str::to_string)
}

/// Why a Codex sign-in read back from a fork run's sandbox must not replace the stored one, or None
/// when it may. The PR's code could have written that file: it is kept only when it is well-formed,
/// names the stored account in `tokens.account_id` and in its tokens' own claims, and is not older.
/// Codex may genuinely refresh during the run, and OpenAI takes each refresh token once, so a real
/// refresh has to be kept rather than dropped.
pub fn fork_refusal(stored: &str, returned: &str) -> Option<String> {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(returned) else { return Some("it is not a well-formed sign-in (no JSON)".into()) };
    let Some(tokens) = v.get("tokens").and_then(|t| t.as_object()) else { return Some("it is not a well-formed sign-in (no tokens)".into()) };
    let field = |f: &str| tokens.get(f).and_then(|t| t.as_str()).filter(|t| !t.is_empty());
    for f in ["id_token", "access_token", "refresh_token", "account_id"] {
        if field(f).is_none() {
            return Some(format!("it is not a well-formed sign-in (no {f})"));
        }
    }
    if refreshed_at(returned) == 0 {
        return Some("it is not a well-formed sign-in (no readable last_refresh)".into());
    }
    let account_id = field("account_id").unwrap_or_default();
    match jwt_account(field("id_token").unwrap_or_default()) {
        None => return Some("its id token names no ChatGPT account".into()),
        Some(a) if a != account_id => return Some("its id token names another account than its account_id".into()),
        Some(_) => {}
    }
    if jwt_account(field("access_token").unwrap_or_default()).is_some_and(|a| a != account_id) {
        return Some("its access token names another account than its account_id".into());
    }
    let mine = account(stored);
    if mine.is_empty() {
        return Some("the stored sign-in names no account to compare it with".into());
    }
    if account_id != mine {
        return Some("it belongs to another ChatGPT account".into());
    }
    if refreshed_at(returned) < refreshed_at(stored) {
        return Some("it is older than the stored sign-in".into());
    }
    None
}

/// Keeps a sign-in the job's sandbox handed back (`keep`); from a fork run only past `fork_refusal`,
/// otherwise the stored one stays and the job log says why. True when it was stored.
fn keep_logged(ctx: &Ctx, j: &Journal, owner_id: i64, auth: &str) -> bool {
    if fork_job(ctx, j.job_id) {
        let stored = ctx.db.codex_auth(owner_id).ok().flatten().and_then(|s| open(&ctx.cfg.session_secret, &s).ok());
        let refused = match &stored {
            Some(s) if s == auth => return false,
            Some(s) => fork_refusal(s, auth),
            None => Some("there is no stored sign-in to compare it with".into()),
        };
        if let Some(why) = refused {
            let _ = ctx.db.append_log(j.job_id, &format!("✗ kept the stored Codex sign-in: the one read back from this fork run's sandbox was not taken, {why}"));
            crate::log("warn", &format!("job {}: a Codex sign-in read back from a fork run was refused: {why}", j.job_id));
            return false;
        }
    }
    keep(ctx, owner_id, auth).unwrap_or_else(|e| {
        crate::log("warn", &format!("could not keep the refreshed Codex sign-in of user {owner_id}: {e:#}"));
        false
    })
}

/// `withCodex`: the owner's sign-in in the sandbox while `f` runs, refreshed copies shared at once.
/// Under the journal key `key`: on a takeover the sign-in is not written again (Codex may have
/// refreshed the copy in the sandbox meanwhile), only watched and read back.
pub async fn with_codex<T, F, Fut>(ctx: &Ctx, j: &Journal, key: &str, owner_id: i64, sb: &dyn Sandboxes, sandbox_id: &str, f: F) -> Result<T>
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
    let current = || -> Result<String> {
        let sealed = ctx.db.codex_auth(owner_id)?.ok_or_else(|| anyhow!("Connect Codex in Settings first: the tester runs on your ChatGPT plan."))?;
        open(&ctx.cfg.session_secret, &sealed)
    };
    let mut before = current()?;
    // While a refresh is due, one job of the owner at a time starts Codex; the others wait until its
    // Codex refreshed (or it ended), then start with the new sign-in.
    let refreshing = Mutex::new(None);
    if refresh_due(&before, now_ms()) {
        let guard = ctx.locks.lock("codex-refresh", owner_id).await;
        before = current()?;
        if refresh_due(&before, now_ms()) {
            *refreshing.lock().expect("refresh guard") = Some(guard);
        }
    }
    let release = || drop(refreshing.lock().expect("refresh guard").take());
    let file = auth_file(sb, sandbox_id);
    let before = before;
    // The last copy looked at: the one written, then each one read back.
    let seen = Mutex::new(before.clone());
    let outcome = async {
        j.step(&format!("{key}.auth"), || async {
            sb.exec(sandbox_id, "mkdir -p ~/.codex && umask 077 && : > ~/.codex/auth.json", 30).await?;
            sb.write_file(sandbox_id, &file, before.as_bytes()).await?;
            Ok(true)
        })
        .await?;
        // Shares a refresh while the job still runs, so jobs starting meanwhile get the new sign-in.
        // Each copy is looked at once: a refused one is not refused (and logged) again every few seconds.
        let watcher = async {
            loop {
                tokio::time::sleep(Duration::from_secs(WATCH_SECS)).await;
                if let Ok(Some(now)) = sb.read_file(sandbox_id, &file).await {
                    let new = { std::mem::replace(&mut *seen.lock().expect("seen"), now.clone()) != now };
                    if new && keep_logged(ctx, j, owner_id, &now) {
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
    if let Ok(Some(after)) = sb.read_file(sandbox_id, &file).await {
        if after != *seen.lock().expect("seen") {
            keep_logged(ctx, j, owner_id, &after);
        }
    }
    release();
    let _ = sb.exec(sandbox_id, "rm -f ~/.codex/auth.json", 30).await;
    if outcome.is_ok() {
        j.step(&done, || async { Ok(true) }).await?;
    }
    outcome
}

/// Gives back the sign-in of Codex steps that never finished (a cancelled run taken over mid-test): a
/// copy Codex refreshed is kept, and auth.json leaves the sandbox, as `with_codex` would have done. No
/// Codex step of the job runs any more, so whatever auth.json the sandbox has is the job's, also one
/// written just before an orchestrator stopped. Scopes count as given back only once that worked.
pub async fn give_back(ctx: &Ctx, j: &Journal, owner_id: i64, sb: &dyn Sandboxes, sandbox_id: &str) -> Result<()> {
    if let Some(now) = sb.read_file(sandbox_id, &auth_file(sb, sandbox_id)).await? {
        keep_logged(ctx, j, owner_id, &now);
    }
    // Grok may have refreshed its sign-in too; xAI may hand out each refresh token once.
    if let Some(now) = sb.read_file(sandbox_id, &format!("{}/{}", sb.home(sandbox_id), crate::agent_auth::GROK_AUTH_FILE)).await? {
        if let Err(e) = crate::agent_auth::keep_grok_for(ctx, j, owner_id, &now) {
            crate::log("warn", &format!("could not keep the refreshed Grok sign-in of user {owner_id}: {e:#}"));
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

/// `startLogin` without the UI: the device-code sign-in for a user whose `codex_state` is pending.
pub async fn run_login(ctx: &Ctx, user_id: i64) -> Result<()> {
    let sandboxes = match ctx.sign_in_sandboxes(user_id) {
        Ok(sb) => sb,
        Err(e) => {
            let lines = format!("{e:#}");
            ctx.db.set_codex(user_id, &[("codex_state", text("failed")), ("codex_login", text(json!({ "url": null, "code": null, "lines": lines }).to_string()))])?;
            return Err(e);
        }
    };
    let sb = sandboxes.as_ref();
    let mut id: Option<String> = None;
    let result = login(ctx, sb, user_id, &mut id).await;
    if let Err(e) = &result {
        // Settings shows it to the user.
        let lines = sb.public(&format!("{e:#}"));
        ctx.db.set_codex(user_id, &[("codex_state", text("failed")), ("codex_login", text(json!({ "url": null, "code": null, "lines": lines }).to_string()))])?;
    }
    // The sign-in sandbox never outlives the sign-in.
    if let Some(id) = id {
        let _ = sb.remove(&id).await;
    }
    result
}

async fn login(ctx: &Ctx, sb: &dyn Sandboxes, user_id: i64, id_out: &mut Option<String>) -> Result<()> {
    let id = sb
        .create(CreateOpts { name: format!("gespann-login-{user_id}"), purpose: Purpose::Login, labels: vec![("gespann_login".into(), user_id.to_string())], ttl_seconds: Some(1800) })
        .await?;
    *id_out = Some(id.clone());
    sb.ensure_running(&id).await?;
    let db = ctx.db.clone();
    let tick = move |tail: String| -> BoxFuture<'_, ()> {
        let db = db.clone();
        Box::pin(async move {
            let _ = db.set_codex(user_id, &[("codex_login", text(login_progress(&tail).to_string()))]);
        })
    };
    let never = || false;
    let opts = WaitOpts { deadline: chrono::Utc::now() + chrono::Duration::minutes(15), cancelled: &never, on_tick: Some(&tick), poll: Duration::from_secs(2) };
    let result = run_long(sb, &id, "codex login --device-auth 2>&1", opts).await?;
    let auth = if result.exit_code == Some(0) { sb.read_file(&id, &auth_file(sb, &id)).await? } else { None };
    let Some(auth) = auth.filter(|a| !a.is_empty()) else {
        if result.timed_out {
            bail!("The code was not confirmed within 15 minutes.");
        }
        let tail = &result.tail;
        let start = tail.char_indices().rev().nth(599).map(|(i, _)| i).unwrap_or(0);
        bail!("codex login ended without a sign-in: {}", &tail[start..]);
    };
    let status = sb.exec(&id, "codex login status 2>&1", 60).await?;
    let account: String = status.stdout.trim().chars().take(200).collect();
    let account = if account.is_empty() { "ChatGPT".to_string() } else { account };
    let fields: [(&str, Value); 4] = [
        ("codex_state", text("connected")),
        ("codex_login", opt_text(None::<String>)),
        ("codex_auth", text(seal(&ctx.cfg.session_secret, &auth))),
        ("codex_account", text(account)),
    ];
    ctx.db.set_codex(user_id, &fields)?;
    ctx.db.auto_setup(user_id)?;
    Ok(())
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
