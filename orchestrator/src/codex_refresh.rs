//! Ask the official Codex client to renew its own login. Only its account API
//! runs here. No repository, model prompt, agent tool or sandbox is involved.
use std::process::Stdio;
use std::time::Duration;

use anyhow::anyhow;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

use crate::config::Config;

/// Why a login could not be renewed. Each cause has its own remedy, so each gets its own message.
#[derive(Debug)]
pub enum RenewError {
    /// The vendor no longer accepts the login (revoked, expired or replaced): only a new sign-in helps.
    Revoked,
    /// The vendor or the client did not answer, or answered with an error: retrying later may help.
    Unavailable(String),
    /// The orchestrator cannot run the client that renews the login: only its operator can fix that.
    NoClient(String),
}

impl std::fmt::Display for RenewError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RenewError::Revoked => write!(f, "the login is no longer accepted"),
            RenewError::Unavailable(why) | RenewError::NoClient(why) => write!(f, "{why}"),
        }
    }
}

impl std::error::Error for RenewError {}

/// How long one renewal may take before it counts as unanswered.
const RENEW_TIMEOUT: Duration = Duration::from_secs(45);

fn binary(cfg: &Config) -> &str {
    cfg.codex_binary.as_deref().unwrap_or("codex")
}

/// The Codex CLI that renews ChatGPT sign-ins can be started on this orchestrator.
pub fn client_available(cfg: &Config) -> bool {
    let bin = binary(cfg);
    if bin.contains('/') {
        return std::path::Path::new(bin).is_file();
    }
    std::env::var_os("PATH").is_some_and(|path| std::env::split_paths(&path).any(|dir| dir.join(bin).is_file()))
}

pub(crate) async fn renew(cfg: &Config, login: &str) -> Result<String, RenewError> {
    let io = |e: std::io::Error| RenewError::Unavailable(format!("could not prepare the renewal: {e}"));
    let dir = tempfile::tempdir().map_err(io)?;
    let file = dir.path().join("auth.json");
    std::fs::write(&file, login).map_err(io)?;
    let mut command = Command::new(binary(cfg));
    command
        .args(["app-server", "-c", "cli_auth_credentials_store=\"file\""])
        .current_dir(dir.path())
        .env("HOME", dir.path())
        .env("CODEX_HOME", dir.path())
        .env_remove("OPENAI_API_KEY")
        .env_remove("CODEX_API_KEY")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    if let Some(url) = &cfg.codex_token_url {
        command.env("CODEX_REFRESH_TOKEN_URL_OVERRIDE", url);
    }
    let mut child = command.spawn().map_err(|e| RenewError::NoClient(format!("the Codex CLI ({}) cannot be started on the orchestrator: {e}", binary(cfg))))?;
    let mut input = child.stdin.take().expect("piped stdin");
    let mut output = BufReader::new(child.stdout.take().expect("piped stdout")).lines();
    // Ok(true): Codex answered that no account is signed in, so it rejected the login.
    let exchange = async {
        for (id, method, params) in [
            (1, "initialize", json!({"clientInfo":{"name":"gespann","version":env!("CARGO_PKG_VERSION")}})),
            (2, "account/read", json!({"refreshToken":true})),
        ] {
            let msg = json!({"id":id,"method":method,"params":params});
            input.write_all(format!("{msg}\n").as_bytes()).await?;
            loop {
                let line = output.next_line().await?.ok_or_else(|| anyhow!("the Codex CLI exited before it answered"))?;
                let reply: Value = serde_json::from_str(&line)?;
                if reply["id"].as_i64() == Some(id) {
                    let Some(result) = reply.get("result") else { anyhow::bail!("Codex reported an error while renewing") };
                    if id == 2 && result.get("account").is_some_and(Value::is_null) {
                        return Ok(true);
                    }
                    break;
                }
            }
            // Codex can automatically renew on initialization.
            if std::fs::read_to_string(&file)? != login {
                break;
            }
            if id == 1 {
                input.write_all(b"{\"method\":\"initialized\"}\n").await?;
            }
        }
        Ok::<_, anyhow::Error>(false)
    };
    let result: anyhow::Result<bool> =
        tokio::time::timeout(RENEW_TIMEOUT, exchange).await.unwrap_or_else(|_| Err(anyhow!("OpenAI did not answer within {} seconds", RENEW_TIMEOUT.as_secs())));
    let _ = child.kill().await;
    let after = std::fs::read_to_string(file).map_err(io)?;
    // Rotation may have succeeded before the account metadata request failed.
    if crate::codex::refreshed_at(&after) > crate::codex::refreshed_at(login) {
        return Ok(after);
    }
    match result {
        Ok(true) => Err(RenewError::Revoked),
        Ok(false) => Err(RenewError::Unavailable("Codex did not renew the login".into())),
        Err(e) => Err(RenewError::Unavailable(format!("{e:#}"))),
    }
}
