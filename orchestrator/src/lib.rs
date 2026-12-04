//! gespann's orchestrator: the job queue, sandboxes and every job step, apart from the UI.
//! See docs/orchestrator.md.

mod authority;
pub mod agent_auth;
pub mod codex;
pub mod codex_refresh;
pub mod config;
pub mod credential_note;
pub mod db;
pub mod delivery;
pub mod jobs;
mod output;
pub mod journal;
pub mod model_relay;
pub mod runner;
pub mod sandbox;
mod sandbox_creates;
mod timing;
pub mod ui;
pub mod verify;
pub mod worker;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use tokio::sync::OwnedMutexGuard;

/// Everything a job needs.
pub struct Ctx {
    pub db: db::Db,
    /// The sandbox providers; each user's jobs use one of them (`provider_for`).
    pub pool: sandbox::pool::Pool,
    pub ui: ui::Ui,
    pub cfg: config::Config,
    pub locks: Locks,
    pub refresh_backoff: codex::RefreshBackoff,
}

impl Ctx {
    /// The sandboxes of this user's projects on `platform`; None when no provider serves them.
    pub fn provider_for(&self, user_id: i64, platform: sandbox::Platform) -> anyhow::Result<Option<&sandbox::pool::Provider>> {
        Ok(self.pool.index_for_owner(&self.cfg, &self.db, user_id, platform)?.and_then(|index| self.pool.get(index)))
    }

    /// The sandboxes of this project (its owner's provider for its platform), as an error when none serves it.
    pub fn sandboxes_for_project(&self, p: &db::Project) -> anyhow::Result<Arc<dyn sandbox::Sandboxes>> {
        let platform = sandbox::Platform::parse(&p.platform);
        self.provider_for(p.owner_id, platform)?.map(|p| p.sb.clone()).ok_or_else(|| match platform {
            sandbox::Platform::Linux => anyhow::anyhow!("no sandbox provider serves this user on this instance (SANDBOX_PROVIDER, SANDBOX_PROVIDER_BY_USER)"),
            sandbox::Platform::Macos => anyhow::anyhow!("this instance has no macOS sandboxes (SANDBOX_PROVIDER_MACOS)"),
        })
    }

    fn sign_in_route(&self, user_id: i64) -> anyhow::Result<Option<usize>> {
        match self.pool.index_for_owner(&self.cfg, &self.db, user_id, sandbox::Platform::Linux)? {
            Some(index) => Ok(Some(index)),
            None => self.pool.index_for_owner(&self.cfg, &self.db, user_id, sandbox::Platform::Macos),
        }
    }

    // A temporarily unavailable provider keeps pending sign-ins queued. A missing route still
    // follows the regular sign-in error path.
    pub(crate) fn sign_in_waiting_for_provider(&self, user_id: i64) -> bool {
        self.sign_in_route(user_id).map_or(true, |route| route.is_some_and(|i| self.pool.get(i).is_none()))
    }

    /// Where a Codex, Copilot or Grok sign-in runs, using the same provider as the user's projects.
    pub fn sign_in_sandboxes(&self, user_id: i64) -> anyhow::Result<Arc<dyn sandbox::Sandboxes>> {
        self.sign_in_route(user_id)?
            .and_then(|i| self.pool.get(i))
            .map(|p| p.sb.clone())
            .ok_or_else(|| anyhow::anyhow!("no sandbox provider serves this user on this instance (SANDBOX_PROVIDER, SANDBOX_PROVIDER_BY_USER)"))
    }
}

/// In-process locks by name and id (a project's first recipe, a recovery, a repair, a Codex refresh).
/// One orchestrator runs at a time.
#[derive(Default)]
pub struct Locks {
    map: Mutex<HashMap<(String, i64), LockCell>>,
}

type LockCell = Arc<tokio::sync::Mutex<()>>;

impl Locks {
    /// Waits for earlier holders of `(name, key)`, then holds it until the guard drops.
    pub async fn lock(&self, name: &str, key: i64) -> OwnedMutexGuard<()> {
        let m = {
            let mut map = self.map.lock().expect("locks");
            map.entry((name.to_string(), key)).or_default().clone()
        };
        m.lock_owned().await
    }

    /// True while someone holds `(name, key)`.
    pub fn held(&self, name: &str, key: i64) -> bool {
        let map = self.map.lock().expect("locks");
        map.get(&(name.to_string(), key)).is_some_and(|m| m.try_lock().is_err())
    }
}

/// One JSON log line to stdout, as the TypeScript server logs.
pub fn log(level: &str, message: &str) {
    println!("{}", serde_json::json!({ "level": level, "message": message }));
}

/// Every HTTP client starts here. TLS runs on rustls with aws-lc-rs, which offers the hybrid
/// post-quantum key exchange X25519MLKEM768 first; ring, reqwest's default, has only classical key
/// exchange, so a recording of today's traffic (agent refresh tokens, PR code) could be decrypted
/// once quantum computers can break it. Classical key exchange stays available for servers without ML-KEM.
pub fn http() -> reqwest::ClientBuilder {
    static PROVIDER: std::sync::Once = std::sync::Once::new();
    PROVIDER.call_once(|| {
        // Err only when a provider is already installed: keep that one.
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    });
    reqwest::Client::builder()
}

#[cfg(test)]
mod tests {
    #[test]
    fn tls_offers_the_post_quantum_key_exchange_first() {
        super::http().build().expect("client");
        let provider = rustls::crypto::CryptoProvider::get_default().expect("installed by http()");
        assert_eq!(provider.kx_groups[0].name(), rustls::NamedGroup::X25519MLKEM768);
    }

    /// Network: `cargo test -- --ignored tls_negotiates`. Cloudflare's trace names the key exchange used.
    #[tokio::test]
    #[ignore]
    async fn tls_negotiates_ml_kem_with_a_server_that_offers_it() {
        let trace = super::http().build().unwrap().get("https://pq.cloudflareresearch.com/cdn-cgi/trace").send().await.unwrap().text().await.unwrap();
        assert!(trace.lines().any(|l| l == "kex=X25519MLKEM768"), "{trace}");
    }
}
