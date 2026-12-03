//! Ask the official Codex client to renew its own login. Only its account API
//! runs here. No repository, model prompt, agent tool or sandbox is involved.
use std::process::Stdio;
use std::time::Duration;

use anyhow::{anyhow, ensure, Context, Result};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

use crate::config::Config;

pub(crate) async fn renew(cfg: &Config, login: &str) -> Result<String> {
    let dir = tempfile::tempdir()?;
    let file = dir.path().join("auth.json");
    std::fs::write(&file, login)?;
    let mut command = Command::new(cfg.codex_binary.as_deref().unwrap_or("codex"));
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
    let mut child = command.spawn().context("install the official Codex CLI on the orchestrator to renew this login")?;
    let mut input = child.stdin.take().expect("piped stdin");
    let mut output = BufReader::new(child.stdout.take().expect("piped stdout")).lines();
    let exchange = async {
        for (id, method, params) in [
            (1, "initialize", json!({"clientInfo":{"name":"gespann","version":env!("CARGO_PKG_VERSION")}})),
            (2, "account/read", json!({"refreshToken":true})),
        ] {
            let msg = json!({"id":id,"method":method,"params":params});
            input.write_all(format!("{msg}\n").as_bytes()).await?;
            loop {
                let line = output.next_line().await?.ok_or_else(|| anyhow!("Codex closed the account connection"))?;
                let reply: Value = serde_json::from_str(&line)?;
                if reply["id"].as_i64() == Some(id) {
                    ensure!(reply.get("result").is_some(), "Codex could not renew the login. Reconnect in Settings.");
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
        Ok(())
    };
    let result: Result<()> =
        tokio::time::timeout(Duration::from_secs(45), exchange).await.unwrap_or_else(|_| Err(anyhow!("Codex took too long to renew the login")));
    let _ = child.kill().await;
    let after = std::fs::read_to_string(file)?;
    // Rotation may have succeeded before the account metadata request failed.
    if crate::codex::refreshed_at(&after) <= crate::codex::refreshed_at(login) {
        result?;
        anyhow::bail!("Codex did not renew the login. Reconnect in Settings.");
    }
    Ok(after)
}
