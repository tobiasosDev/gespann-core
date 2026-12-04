//! Device-code sign-ins for Codex, GitHub Copilot and Grok, in a short-lived login sandbox.
//!
//! Copilot: `copilot login --device-code` stores a GitHub OAuth token (plaintext, as asked in its
//! settings.json); gespann keeps that token as the user's Copilot key, so a job uses it like a pasted one.
//!
//! Grok: `grok login --device-auth` writes `~/.grok/auth.json`, an OIDC access token that lasts 6 hours
//! and a refresh token. gespann keeps the file sealed, refreshes it itself (one refresh per owner at a
//! time) when it would run out within a step, and writes an access-only copy (`grok_access_only`) into
//! the sandbox only while a step runs.

use std::future::Future;
use std::time::Duration;

use anyhow::{anyhow, bail, Result};
use futures::future::BoxFuture;
use rusqlite::{types::Value, OptionalExtension};
use serde_json::{json, Value as Json};

use crate::codex::{login_progress, seal, Backoff, Provider, ACCESS_MARGIN_MS};
use crate::codex_refresh::RenewError;
use crate::db::{opt_text, text, Db, Fields};
use crate::credential_note::Note;
use crate::delivery::{decide, Decision, Delivery, Secret};
use crate::journal::Journal;
use crate::sandbox::scripts::q;
use crate::sandbox::{run_long, CreateOpts, Purpose, Sandboxes, WaitOpts};
use crate::Ctx;

/// Grok's sign-in in the sandbox's home while a step runs.
pub const GROK_AUTH_FILE: &str = ".grok/auth.json";
/// Leave room for CLI renewal and for the entire agent step.
pub fn grok_refresh_within(step_ms: i64) -> i64 {
    (5 * 3_600_000).max(step_ms + crate::codex::ACCESS_MARGIN_MS)
}
const XAI_TOKEN_ENDPOINT: &str = "https://auth.x.ai/oauth2/token";

/// The shell command of the sign-in: installs the CLI in the login sandbox if needed, then waits for the code.
fn login_command(provider: Provider) -> String {
    if matches!(provider, Provider::Codex) { return "codex login --device-auth 2>&1".into(); }
    let (name, lock, setup, flags) = if matches!(provider, Provider::Copilot) {
        ("copilot", include_str!("../../src/verify/toolchain/copilot/package-lock.json"),
         r#"mkdir -p ~/.copilot && printf '{"storeTokenPlaintext": true}\n' > ~/.copilot/settings.json"#, "--device-code")
    } else {
        ("grok", include_str!("../../src/verify/toolchain/grok.json"), r#"export PATH="$HOME/.grok/bin:$PATH""#, "--device-auth")
    };
    let installer = format!("{}\ninstallTool('{}', {}, process.env);", include_str!("../../src/verify/install-tool.mjs"), name, lock);
    format!("{setup} && {{ command -v {name} >/dev/null 2>&1 || node --input-type=module -e {}; }} && {name} login {flags} 2>&1", q(&installer))
}

/// The GitHub token and login in Copilot's `~/.copilot/config.json` (JSON with `//` comment lines).
pub fn copilot_token(config: &str) -> Option<(String, String)> {
    let body: String = config.lines().filter(|l| !l.trim_start().starts_with("//")).collect::<Vec<_>>().join("\n");
    let v: Json = serde_json::from_str(&body).ok()?;
    let token = v.get("authTokens")?.as_object()?.values().find_map(|t| t.get("token")?.as_str().filter(|s| !s.is_empty()))?.to_string();
    let login = v.pointer("/lastLoggedInUser/login").and_then(|l| l.as_str()).unwrap_or("").to_string();
    Some((token, login))
}

/// The one account entry of Grok's auth.json (`{"<issuer>::<client>": {key, refresh_token, …}}`).
fn grok_entry(auth: &str) -> Option<(String, serde_json::Map<String, Json>)> {
    let v: Json = serde_json::from_str(auth).ok()?;
    let (k, e) = v.as_object()?.iter().find(|(_, e)| e.get("refresh_token").and_then(|r| r.as_str()).is_some_and(|r| !r.is_empty()))?;
    Some((k.clone(), e.as_object()?.clone()))
}

fn rfc3339_ms(e: &serde_json::Map<String, Json>, field: &str) -> i64 {
    e.get(field).and_then(|s| s.as_str()).and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok()).map_or(0, |t| t.timestamp_millis())
}

/// When the Grok sign-in's access token runs out, in ms since the epoch; 0 when unknown.
pub fn grok_expires_at(auth: &str) -> i64 {
    grok_entry(auth).map_or(0, |(_, e)| rfc3339_ms(&e, "expires_at"))
}

/// When the Grok sign-in was made or last refreshed; a copy refreshed later is newer.
pub fn grok_created_at(auth: &str) -> i64 {
    grok_entry(auth).map_or(0, |(_, e)| rfc3339_ms(&e, "create_time"))
}

/// The account of a Grok sign-in, for Settings: its email, or its user id.
pub fn grok_account(auth: &str) -> Option<String> {
    let (_, e) = grok_entry(auth)?;
    ["email", "user_id"].iter().find_map(|f| e.get(*f).and_then(|s| s.as_str()).filter(|s| !s.is_empty()).map(str::to_string))
}

/// The auth.json after a refresh: the new access token, its expiry and the refresh token xAI returned.
pub fn grok_refreshed(auth: &str, answer: &Json, now_ms: i64) -> Result<String> {
    let mut v: Json = serde_json::from_str(auth)?;
    let (k, _) = grok_entry(auth).ok_or_else(|| anyhow!("not a Grok sign-in"))?;
    let access = answer.get("access_token").and_then(|t| t.as_str()).filter(|t| !t.is_empty()).ok_or_else(|| anyhow!("xAI returned no access token"))?;
    let expires_in = answer.get("expires_in").and_then(|n| n.as_i64()).unwrap_or(6 * 3600);
    let at = |ms: i64| chrono::DateTime::from_timestamp_millis(ms).unwrap_or_default().to_rfc3339_opts(chrono::SecondsFormat::Micros, true);
    let e = v.get_mut(&k).and_then(|e| e.as_object_mut()).ok_or_else(|| anyhow!("not a Grok sign-in"))?;
    e.insert("key".into(), json!(access));
    e.insert("create_time".into(), json!(at(now_ms)));
    e.insert("expires_at".into(), json!(at(now_ms + expires_in * 1000)));
    if let Some(r) = answer.get("refresh_token").and_then(|t| t.as_str()).filter(|t| !t.is_empty()) {
        e.insert("refresh_token".into(), json!(r));
    }
    Ok(serde_json::to_string(&v)?)
}

/// Exchanges the sign-in's refresh token at xAI's token endpoint (a public OIDC client, as Grok's CLI does).
pub async fn refresh_grok(endpoint: &str, auth: &str, now_ms: i64) -> Result<String, RenewError> {
    let (_, e) = grok_entry(auth).ok_or(RenewError::Revoked)?;
    let refresh = e.get("refresh_token").and_then(|t| t.as_str()).unwrap_or("");
    let client = e.get("oidc_client_id").and_then(|t| t.as_str()).unwrap_or("");
    let res = crate::http()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| RenewError::Unavailable(format!("{e}")))?
        .post(endpoint)
        .form(&[("grant_type", "refresh_token"), ("refresh_token", refresh), ("client_id", client)])
        .send()
        .await
        .map_err(|e| RenewError::Unavailable(if e.is_timeout() { "xAI did not answer within 30 seconds".into() } else { "xAI could not be reached".into() }))?;
    let status = res.status();
    let answer: Json = res.json().await.unwrap_or(Json::Null);
    // OAuth: an unknown, used or revoked refresh token is `invalid_grant` (RFC 6749 5.2).
    if status == reqwest::StatusCode::UNAUTHORIZED || (status == reqwest::StatusCode::BAD_REQUEST && answer.get("error").and_then(|e| e.as_str()) == Some("invalid_grant")) {
        return Err(RenewError::Revoked);
    }
    if !status.is_success() {
        return Err(RenewError::Unavailable(format!("xAI answered {status}")));
    }
    grok_refreshed(auth, &answer, now_ms).map_err(|e| RenewError::Unavailable(format!("{e}")))
}

/// The job message when xAI rejects the stored Grok sign-in.
pub const GROK_REVOKED: &str = "Could not test: xAI no longer accepts the Grok sign-in (it expired or was revoked). Sign in with xAI again in Settings.";

/// The stored Grok sign-in, as it is, can serve a step of up to `step_ms` that starts now.
pub fn grok_step_covered(auth: &str, now_ms: i64, step_ms: i64) -> bool {
    grok_expires_at(auth).saturating_sub(now_ms) >= step_ms.saturating_add(ACCESS_MARGIN_MS)
}

/// The owner's Grok sign-in for a step of up to `step_ms`, refreshed first when it would run out within
/// `grok_refresh_within(step_ms)`. One refresh per owner at a time: xAI may hand out each refresh token
/// once. When the refresh fails, a stored sign-in that still covers the step is used; one that does not
/// fails the step with the cause.
pub async fn fresh_grok_auth(ctx: &Ctx, owner_id: i64, step_ms: i64) -> Result<String> {
    const GROK: &str = "grok";
    let current = || -> Result<(String, String)> {
        let sealed = ctx.db.grok_auth(owner_id)?.ok_or_else(|| anyhow!("Sign in with xAI or add an xAI API key in Settings first: the tester runs in the Grok CLI on it."))?;
        let auth = ctx.cfg.open_stored_secret(&sealed)?;
        Ok((sealed, auth))
    };
    let now = || chrono::Utc::now().timestamp_millis();
    let fresh = |auth: &str| grok_expires_at(auth) - now() > grok_refresh_within(step_ms);
    let covered = |auth: &str| grok_step_covered(auth, now(), step_ms);
    let backed_off = |auth: &str| -> Option<Result<String>> {
        match ctx.refresh_backoff.get(owner_id, GROK, grok_created_at(auth), now())? {
            Backoff::Revoked => Some(Err(anyhow!(GROK_REVOKED))),
            Backoff::Failed => covered(auth).then(|| Ok(auth.to_string())),
        }
    };
    let (_, auth) = current()?;
    if fresh(&auth) {
        return Ok(auth);
    }
    if let Some(r) = backed_off(&auth) {
        return r;
    }
    let lease = ctx.db.renewal_lease(owner_id, GROK).await;
    // Another job of the owner may have refreshed it meanwhile.
    let (sealed, auth) = current()?;
    if fresh(&auth) {
        return Ok(auth);
    }
    let _guard = match lease {
        Ok(guard) => guard,
        Err(_) if covered(&auth) => return Ok(auth),
        Err(e) => return Err(e),
    };
    if let Some(r) = backed_off(&auth) {
        return r;
    }
    let endpoint = if ctx.cfg.xai_token_url.is_empty() { XAI_TOKEN_ENDPOINT } else { &ctx.cfg.xai_token_url };
    match refresh_grok(endpoint, &auth, now()).await {
        Ok(fresh) => {
            ctx.refresh_backoff.clear(owner_id, GROK);
            // Stored only over the sign-in it came from: a sign-out or a new sign-in meanwhile wins.
            if ctx.db.update_user_if(owner_id, &[("grok_auth", text(seal(&ctx.cfg.session_secret, &fresh)))], "grok_auth", Some(&sealed))? {
                return Ok(fresh);
            }
            Ok(current()?.1)
        }
        Err(e) => {
            // A worker of another version may have refreshed it meanwhile.
            let (_, latest) = current()?;
            if latest != auth && covered(&latest) {
                return Ok(latest);
            }
            let revoked = matches!(e, RenewError::Revoked);
            ctx.refresh_backoff.record(owner_id, GROK, grok_created_at(&auth), revoked, now());
            if revoked {
                ctx.db.login_rejected(owner_id, Provider::Grok, &sealed, "xAI no longer accepts this sign-in (it expired or was revoked). Sign in with xAI again.")?;
                bail!(GROK_REVOKED);
            }
            crate::log("warn", &format!("could not renew the Grok sign-in of user {owner_id}: {e}"));
            if covered(&auth) {
                return Ok(auth);
            }
            bail!("Could not test: the Grok sign-in had to be renewed for this step, and xAI did not renew it ({e}). Retry the run later.")
        }
    }
}

fn auth_file(sb: &dyn Sandboxes, id: &str) -> String {
    format!("{}/{GROK_AUTH_FILE}", sb.home(id))
}

/// What of a Grok sign-in entry a project sandbox gets: the access token and when it was made and runs
/// out, and the non-secret fields Grok CLI 1.0.100 needs to read the file (without `auth_mode` or
/// `user_id` it reports "Not signed in"; with these it loads it, also without a refresh token).
pub const GROK_ACCESS_FIELDS: [&str; 8] = ["key", "create_time", "expires_at", "auth_mode", "user_id", "email", "oidc_issuer", "oidc_client_id"];

/// The copy of a Grok sign-in a project sandbox gets, built from an allowlist: the selected
/// account's entry alone, with only `GROK_ACCESS_FIELDS`. No refresh token, no other account's
/// entry, no other field.
pub fn grok_access_only(auth: &str) -> Result<String> {
    let (k, e) = grok_entry(auth).ok_or_else(|| anyhow!("not a Grok sign-in"))?;
    let kept: serde_json::Map<String, Json> = GROK_ACCESS_FIELDS.iter().filter_map(|f| e.get(*f).map(|v| (f.to_string(), v.clone()))).collect();
    Ok(json!({ k: kept }).to_string())
}

/// Runs `f` (a Grok step whose limit is `step_ms`) with the owner's Grok sign-in in the sandbox. Under
/// the journal key `key`: written once per step, so a takeover attaches to the running step without
/// writing it again. Each step gets `grok_access_only`, refreshed at xAI first to outlast the step,
/// and does not start when it cannot. After a takeover, a step whose process (`launch` in the
/// journal) is not confirmed running starts afresh: its copy is checked, refreshed and written again;
/// one still running keeps the copy it started with.
#[allow(clippy::too_many_arguments)]
pub async fn with_grok_auth<T, F, Fut>(ctx: &Ctx, j: &Journal, key: &str, owner_id: i64, sb: &dyn Sandboxes, sandbox_id: &str, step_ms: i64, launch: &str, f: F) -> Result<T>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<T>>,
{
    let done = format!("{key}.done");
    if j.step_done(&done)? {
        return f().await;
    }
    let file = auth_file(sb, sandbox_id);
    let attached = !launch.is_empty() && ctx.db.proc_get(j.job_id, launch)?.is_some_and(|p| p.acked);
    let rewrite = !attached && j.step_done(&format!("{key}.grok"))?;
    let step = format!("{key}.grok");
    let write = || async {
        let auth = fresh_grok_auth(ctx, owner_id, step_ms).await?;
        if !grok_step_covered(&auth, chrono::Utc::now().timestamp_millis(), step_ms) {
            bail!("Could not test: the Grok sign-in's access token does not last this step ({} hours with margin). Shorten the step's timeout or choose another agent in Settings.", (step_ms + ACCESS_MARGIN_MS) / 3_600_000);
        }
        let auth = grok_access_only(&auth)?;
        j.remember_output(crate::output::auth_values(&auth).iter().map(String::as_str))?;
        let Decision::Direct(signin) = decide(&ctx.cfg, sb.relay_kind(), Secret::GrokSignin { auth, access_only: true }) else {
            bail!("an xAI sign-in cannot go through the model relay");
        };
        crate::delivery::deliver(&ctx.cfg, sb, sandbox_id, Delivery::Direct(&signin), Some(&Note { db: &ctx.db, job: j.job_id, key: &step })).await?;
        Ok(true)
    };
    let outcome = async {
        j.step(&step, write).await?;
        if rewrite {
            write().await?;
        }
        f().await
    }
    .await;
    let _ = sb.exec(sandbox_id, &format!("rm -f {}", q(&file)), 30).await;
    if outcome.is_ok() {
        j.step(&done, || async { Ok(true) }).await?;
    }
    outcome
}

/// One request from Settings. A replacement request always has a different ID.
struct DeviceLogin<'a> {
    db: &'a Db,
    user: i64,
    state: &'static str,
    progress: &'static str,
    request: &'static str,
    id: String,
}

impl<'a> DeviceLogin<'a> {
    fn pending(db: &'a Db, user: i64, provider: Provider) -> Result<Option<Self>> {
        let (state, progress, request) = match provider {
            Provider::Codex => ("codex_state", "codex_login", "codex_login_request"),
            Provider::Copilot => ("copilot_login_state", "copilot_login", "copilot_login_request"),
            Provider::Grok => ("grok_login_state", "grok_login", "grok_login_request"),
            _ => bail!("{} does not use a device sign-in", provider.agent_name()),
        };
        let id = db.with(|c| {
            c.query_row(&format!("select {request} from users where id = ? and {state} = 'pending' and {request} is not null"), [user], |r| r.get(0)).optional()
        })?;
        Ok(id.map(|id| Self { db, user, state, progress, request, id }))
    }

    fn active(&self) -> Result<bool> {
        self.db.with(|c| {
            c.query_row(&format!("select exists(select 1 from users where id = ? and {request} = ?)", request = self.request), rusqlite::params![self.user, self.id], |r| r.get(0))
        })
    }

    fn update(&self, fields: Fields<'_>) -> Result<bool> {
        self.db.update_user_if(self.user, fields, self.request, Some(&self.id))
    }

    fn finish(&self, state: &str, progress: Value, mut fields: Vec<(&'static str, Value)>) -> Result<bool> {
        fields.extend([(self.state, text(state)), (self.progress, progress), (self.request, Value::Null)]);
        self.update(&fields)
    }
}

/// Runs the provider's current device-code sign-in if one is pending.
pub async fn run_agent_login(ctx: &Ctx, user_id: i64, provider: Provider) -> Result<()> {
    let Some(request) = DeviceLogin::pending(&ctx.db, user_id, provider)? else { return Ok(()) };
    let failed = |e: anyhow::Error, lines: String| -> Result<bool> {
        let progress = text(json!({ "url": null, "code": null, "lines": lines }).to_string());
        if request.finish("failed", progress, vec![])? {
            return Err(e);
        }
        Ok(false)
    };
    let sandboxes = match ctx.sign_in_sandboxes(user_id) {
        Ok(sb) => sb,
        Err(e) => {
            let lines = format!("{e:#}");
            return failed(e, lines).map(|_| ());
        }
    };
    let sb = sandboxes.as_ref();
    let mut id = None;
    let result = login(ctx, sb, &request, provider, &mut id).await.or_else(|e| {
        let lines = sb.public(&format!("{e:#}"));
        failed(e, lines)
    });
    if let Some(id) = id {
        let _ = ctx.remove_login_sandbox(sb, &id).await;
    }
    if result? {
        ctx.db.auto_setup(user_id)?;
    }
    Ok(())
}

async fn login(ctx: &Ctx, sb: &dyn Sandboxes, request: &DeviceLogin<'_>, provider: Provider, id_out: &mut Option<String>) -> Result<bool> {
    let name = match provider.cli() {
        Some(cli) => format!("gespann-login-{cli}-{}", request.user),
        None => format!("gespann-login-{}", request.user),
    };
    let id = ctx.create_login_sandbox(sb, CreateOpts { name, purpose: Purpose::Login, labels: vec![("gespann_login".into(), request.user.to_string())], ttl_seconds: Some(1800) }).await?;
    *id_out = Some(id.clone());
    sb.ensure_running(&id).await?;
    let tick = |tail: String| -> BoxFuture<'_, ()> {
        Box::pin(async move {
            let _ = request.update(&[(request.progress, text(login_progress(&tail).to_string()))]);
        })
    };
    let cancelled = || !request.active().unwrap_or(true);
    let opts = WaitOpts { deadline: chrono::Utc::now() + chrono::Duration::minutes(15), cancelled: &cancelled, on_tick: Some(&tick), poll: Duration::from_secs(2), done: None };
    let result = run_long(sb, &id, &login_command(provider), opts).await?;
    // The command can finish in the same poll that sees a disconnect. The final write also checks
    // the request in case it is replaced while the worker reads or seals the credential.
    if !request.active()? {
        return Ok(false);
    }
    if result.exit_code != Some(0) {
        if result.timed_out {
            bail!("The code was not confirmed within 15 minutes.");
        }
        let tail = crate::jobs::tail(&result.tail, 600);
        bail!("{} login ended without a sign-in: {tail}", provider.agent_name());
    }
    let fields = login_result(ctx, sb, &id, provider).await?;
    request.finish("connected", Value::Null, fields)
}

async fn login_result(ctx: &Ctx, sb: &dyn Sandboxes, id: &str, provider: Provider) -> Result<Vec<(&'static str, Value)>> {
    let home = sb.home(id);
    let secret = &ctx.cfg.session_secret;
    match provider {
        Provider::Codex => Ok(crate::codex::login_result(ctx, sb, id).await?.into()),
        Provider::Copilot => {
            let config = sb.read_file(id, &format!("{home}/.copilot/config.json")).await?.unwrap_or_default();
            let (token, login) = copilot_token(&config).ok_or_else(|| anyhow!("Copilot login did not save a token. Try connecting again in Settings."))?;
            let label = if login.is_empty() { "GitHub (signed in)".to_string() } else { format!("GitHub @{login} (signed in)") };
            Ok(vec![("copilot_key", text(seal(secret, &token))), ("copilot_label", text(label))])
        }
        Provider::Grok => {
            let auth = sb.read_file(id, &format!("{home}/{GROK_AUTH_FILE}")).await?.unwrap_or_default();
            let account = grok_account(&auth).ok_or_else(|| anyhow!("Grok login did not save a sign-in. Try connecting again in Settings."))?;
            Ok(vec![("grok_auth", text(seal(secret, &auth))), ("grok_key", opt_text(None::<String>)), ("grok_label", text(format!("xAI account {account}")))])
        }
        _ => unreachable!("only device sign-in providers reach login_result"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GROK: &str = r#"{"https://auth.x.ai::client-1":{"key":"old-access","auth_mode":"oidc","create_time":"2026-11-27T07:21:22.239295Z","user_id":"u-1","email":"t@example.com","refresh_token":"refresh-1","expires_at":"2026-11-27T13:21:22.239295Z","oidc_issuer":"https://auth.x.ai","oidc_client_id":"client-1"}}"#;

    #[test]
    fn copilot_token_from_its_config() {
        // The file `copilot login` writes with storeTokenPlaintext (1.0.116), token shortened.
        let config = "// User settings belong in settings.json.\n// This file is managed automatically.\n{\n  \"authTokens\": {\n    \"https://github.com:tobi:github\": { \"token\": \"gho_abc\" },\n    \"https://github.com:tobi\": { \"token\": \"gho_abc\" }\n  },\n  \"lastLoggedInUser\": { \"host\": \"https://github.com\", \"login\": \"tobi\" }\n}\n";
        assert_eq!(copilot_token(config), Some(("gho_abc".into(), "tobi".into())));
        assert_eq!(copilot_token("{}"), None);
        assert_eq!(copilot_token("not json"), None);
    }

    #[test]
    fn grok_sign_in_times_and_refresh() {
        assert_eq!(grok_expires_at(GROK), chrono::DateTime::parse_from_rfc3339("2026-11-27T13:21:22.239295Z").unwrap().timestamp_millis());
        assert_eq!(grok_account(GROK).as_deref(), Some("t@example.com"));
        assert_eq!(grok_expires_at("{}"), 0, "unknown: refreshed");
        let now = chrono::DateTime::parse_from_rfc3339("2026-11-27T12:00:00Z").unwrap().timestamp_millis();
        let fresh = grok_refreshed(GROK, &json!({ "access_token": "new-access", "expires_in": 21600, "refresh_token": "refresh-2" }), now).unwrap();
        let (_, e) = grok_entry(&fresh).unwrap();
        assert_eq!((e["key"].as_str(), e["refresh_token"].as_str(), e["email"].as_str()), (Some("new-access"), Some("refresh-2"), Some("t@example.com")));
        assert_eq!(grok_expires_at(&fresh), now + 21_600_000);
        assert!(grok_created_at(&fresh) > grok_created_at(GROK), "the refreshed copy is newer");
        // xAI may keep the refresh token: the old one stays.
        let kept = grok_refreshed(GROK, &json!({ "access_token": "a2" }), now).unwrap();
        assert_eq!(grok_entry(&kept).unwrap().1["refresh_token"].as_str(), Some("refresh-1"));
        assert!(grok_refreshed(GROK, &json!({}), now).is_err());
    }

    #[test]
    fn a_login_replaced_while_reading_credentials_cannot_write_its_result() {
        let db = Db::memory().unwrap();
        db.with(|c| c.execute("insert into users (id, github_id, login, created, codex_state, codex_login_request) values (1, 1, 'test', 'now', 'pending', 'first')", [])).unwrap();
        let login = DeviceLogin::pending(&db, 1, Provider::Codex).unwrap().unwrap();
        assert!(login.active().unwrap());
        db.set_codex(1, &[("codex_login_request", text("replacement"))]).unwrap();
        assert!(!login.update(&[("codex_login", text("stale code"))]).unwrap());
        assert!(!login.finish("connected", Value::Null, vec![("codex_auth", text("stale credential"))]).unwrap());
        assert!(!login.finish("failed", text("stale error"), vec![]).unwrap());
        assert_eq!(db.codex_state(1).unwrap().as_deref(), Some("pending"));
        assert!(db.codex_auth(1).unwrap().is_none());
        assert_eq!(DeviceLogin::pending(&db, 1, Provider::Codex).unwrap().unwrap().id, "replacement");
    }

    #[test]
    fn login_progress_reads_github_and_xai_codes() {
        let gh = login_progress("To authenticate, visit https://github.com/login/device and enter code 3E79-76B6\nWaiting for authorization...\n");
        assert_eq!((gh["url"].as_str(), gh["code"].as_str()), (Some("https://github.com/login/device"), Some("3E79-76B6")));
        let x = login_progress("To sign in, open this URL in your browser:\n\n  https://accounts.x.ai/oauth2/device?user_code=MVHA-KJGG\n\nConfirm this code in your browser:\n\n  MVHA-KJGG\n");
        assert_eq!((x["url"].as_str(), x["code"].as_str()), (Some("https://accounts.x.ai/oauth2/device?user_code=MVHA-KJGG"), Some("MVHA-KJGG")));
    }

    /// The refresh goes out through `crate::http()` to the endpoint it is given (`XAI_TOKEN_URL` in test copies).
    #[tokio::test]
    async fn refresh_grok_posts_to_the_given_endpoint() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            // Read until the whole form body is in: headers and body may arrive in separate reads.
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            while !String::from_utf8_lossy(&buf).contains("client_id=") {
                let n = s.read(&mut chunk).await.unwrap();
                assert!(n > 0, "connection closed before the body");
                buf.extend_from_slice(&chunk[..n]);
            }
            let body = r#"{"access_token":"new-access","refresh_token":"new-refresh","expires_in":21600}"#;
            s.write_all(format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
            String::from_utf8_lossy(&buf).into_owned()
        });
        let auth = r#"{"https://auth.x.ai::c":{"key":"old","refresh_token":"old-refresh","oidc_client_id":"c","expires_at":"2026-01-01T00:00:00Z"}}"#;
        let fresh = refresh_grok(&format!("http://{addr}/token"), auth, 0).await.unwrap();
        let request = server.await.unwrap();
        assert!(request.starts_with("POST /token "), "{request}");
        assert!(request.contains("refresh_token=old-refresh"), "{request}");
        assert_eq!(grok_entry(&fresh).unwrap().1["key"], "new-access");
    }

    /// Refreshes a real Grok sign-in: `GROK_AUTH_FILE=/path/to/auth.json cargo test -- --ignored`.
    /// Writes the refreshed sign-in back to that file, so a CLI using it keeps working.
    #[tokio::test]
    #[ignore]
    async fn refresh_a_real_grok_sign_in() {
        let path = std::env::var("GROK_AUTH_FILE").expect("GROK_AUTH_FILE");
        let auth = std::fs::read_to_string(&path).unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        let fresh = refresh_grok(XAI_TOKEN_ENDPOINT, &auth, now).await.unwrap();
        assert!(grok_expires_at(&fresh) > now + 3_600_000, "a new access token for hours");
        assert_ne!(grok_entry(&fresh).unwrap().1["key"], grok_entry(&auth).unwrap().1["key"]);
        std::fs::write(&path, &fresh).unwrap();
        println!("refreshed: expires {}", grok_entry(&fresh).unwrap().1["expires_at"]);
    }
}
