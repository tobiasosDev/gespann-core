//! The instance's sandbox providers and who gets which: `SANDBOX_PROVIDER` for everyone,
//! `SANDBOX_PROVIDER_BY_USER` for the GitHub logins it names. Each provider is made once and runs its
//! own number of jobs at once, so a full one never holds up the users of another. Projects whose
//! platform is macOS get `SANDBOX_PROVIDER_MACOS` subject to its owner restriction.

use std::sync::Arc;

use anyhow::{anyhow, Result};
use rusqlite::OptionalExtension;

use super::{from_spec, Platform, Sandboxes};
use crate::config::Config;
use crate::db::Db;
use crate::worker::{parallel_jobs, Parallel};

pub struct Provider {
    /// What configured it: "docker", "ssh" or "remote".
    pub spec: String,
    /// What its sandboxes run on.
    pub platform: Platform,
    pub sb: Arc<dyn Sandboxes>,
    pub parallel: Parallel,
    /// Lower-case logins eligible by name, including the trusted owner of a shared provider.
    pub logins: Vec<String>,
    /// `SANDBOX_PROVIDER`: everyone not named gets it.
    pub default: bool,
}

impl Provider {
    /// Stable across restarts while the config stays: each spec is made once per platform.
    pub fn key(&self) -> String {
        format!("{}:{}", self.platform.as_str(), self.spec)
    }

    /// For the log: whom it serves, e.g. "tobi, ops" or "everyone else".
    pub fn serves(&self, named: bool) -> String {
        if self.platform == Platform::Macos && self.default {
            return "macOS projects".into();
        }
        let mut who = self.logins.clone();
        if self.default {
            who.push(if named { "everyone else" } else { "everyone" }.into());
        }
        who.join(", ")
    }
}

pub struct Pool {
    providers: Vec<Provider>,
}

impl Pool {
    pub fn new(providers: Vec<Provider>) -> Pool {
        Pool { providers }
    }

    /// One provider for everyone (tests, and instances with a single provider).
    pub fn single(sb: Arc<dyn Sandboxes>, parallel: Parallel) -> Pool {
        Pool { providers: vec![Provider { spec: sb.kind().to_string(), platform: Platform::Linux, sb, parallel, logins: Vec::new(), default: true }] }
    }

    /// Makes every provider the config names, once however many users share it, and reads its size.
    pub async fn from_config(cfg: &Config) -> Result<Pool> {
        let mut specs: Vec<&str> = Vec::new();
        for spec in std::iter::once(cfg.sandbox_provider.as_str()).chain(cfg.sandbox_provider_by_user.iter().map(|(_, s)| s.as_str())) {
            if !spec.is_empty() && !specs.contains(&spec) {
                specs.push(spec);
            }
        }
        let mut providers = Vec::new();
        for spec in specs {
            let sb = from_spec(cfg, Platform::Linux, spec).await?.ok_or_else(|| anyhow!("no sandbox provider {spec}"))?;
            let parallel = parallel_jobs(cfg.max_parallel, sb.as_ref()).await;
            let logins = cfg.sandbox_provider_by_user.iter().filter(|(_, s)| s == spec).map(|(l, _)| l.clone()).collect();
            providers.push(Provider { spec: spec.to_string(), platform: Platform::Linux, sb, parallel, logins, default: spec == cfg.sandbox_provider });
        }
        let spec = cfg.macos.provider.as_str();
        if !spec.is_empty() {
            // Macs are an extra: when their provider cannot be reached at startup (a service not deployed
            // yet, a vendor outage), web projects still run and macOS projects wait until the next start.
            match from_spec(cfg, Platform::Macos, spec).await {
                Ok(Some(sb)) => {
                    let parallel = if spec == "ssh" {
                        Parallel { jobs: 1, why: "the SSH Mac shares its iOS Simulator between jobs".into() }
                    } else {
                        parallel_jobs(cfg.macos.max_parallel, sb.as_ref()).await
                    };
                    providers.push(Provider { spec: spec.to_string(), platform: Platform::Macos, sb, parallel, logins: Vec::new(), default: true });
                }
                Ok(None) => return Err(anyhow!("no macOS sandbox provider {spec}")),
                Err(e) if !providers.is_empty() => crate::log("error", &format!("macOS sandboxes ({spec}) are unavailable, macOS projects wait until the orchestrator starts again: {e:#}")),
                Err(e) => return Err(e),
            }
        }
        // Keep the same routing for the queue, job takeovers, Settings sign-ins and the UI's fork gate.
        for provider in &mut providers {
            if let Some(owner) = cfg.shared_owner(&provider.spec) {
                if provider.default && (provider.platform == Platform::Macos
                    || !cfg.sandbox_provider_by_user.iter().any(|(login, _)| login == owner))
                {
                    provider.logins.push(owner.into());
                }
                provider.default = false;
            }
            let fork = if cfg.forks_on(&provider.spec) { "allowed" } else { "blocked" };
            let shared = provider.spec == "ssh" || provider.spec == "docker" && !cfg.docker_isolated();
            let override_name = if shared && cfg.sandbox_allow_unsafe_sharing {
                Some("SANDBOX_ALLOW_UNSAFE_SHARING=1")
            } else if provider.spec == "ssh" && cfg.ssh_allow_forks {
                Some("SSH_ALLOW_FORKS=1")
            } else {
                None
            };
            crate::log(if shared { "warn" } else { "info" }, &format!(
                "{} sandbox isolation: {}; fork PRs {fork}{}",
                provider.key(), cfg.isolation(&provider.spec),
                override_name.map_or(String::new(), |name| format!(" (UNSAFE OVERRIDE {name})")),
            ));
        }
        Ok(Pool { providers })
    }

    pub fn providers(&self) -> &[Provider] {
        &self.providers
    }

    /// The key (`Provider::key`) of the provider whose sandboxes `sb` is, or None.
    pub fn key_of(&self, sb: &dyn Sandboxes) -> Option<String> {
        let want = sb as *const dyn Sandboxes as *const ();
        self.providers.iter().find(|p| Arc::as_ptr(&p.sb) as *const () == want).map(Provider::key)
    }

    pub fn is_empty(&self) -> bool {
        self.providers.is_empty()
    }

    /// True when some login has a provider of its own.
    pub fn named(&self) -> bool {
        self.providers.iter().any(|p| !p.logins.is_empty())
    }

    /// The provider (by index) for the sandboxes of this user's projects on `platform`, or None when
    /// they have none: those jobs stay queued.
    pub fn index_for(&self, login: Option<&str>, platform: Platform) -> Option<usize> {
        let on = |p: &&Provider| p.platform == platform;
        let login = login.map(str::to_lowercase);
        if let Some(l) = &login {
            if let Some(i) = self.providers.iter().position(|p| on(&p) && p.logins.contains(l)) {
                return Some(i);
            }
        }
        self.providers.iter().position(|p| on(&p) && p.default)
    }

    /// The queue, job dispatch and sign-ins all recheck the shared provider's account binding.
    pub fn index_for_owner(&self, cfg: &Config, db: &Db, user_id: i64, platform: Platform) -> Result<Option<usize>> {
        let login = db.user_login(user_id)?;
        let Some(index) = self.index_for(login.as_deref(), platform) else { return Ok(None) };
        let Some(owner) = cfg.shared_owner(&self.get(index).spec) else { return Ok(Some(index)) };
        let allowed = db.with(|c| {
            let account: Option<i64> = c.query_row(
                "select github_id from users where id = ? and lower(login) = ?",
                rusqlite::params![user_id, owner], |row| row.get(0),
            ).optional()?;
            let Some(account) = account else { return Ok(false) };
            if cfg.lite {
                return Ok(account == 0);
            }
            let key = format!("sandbox_trusted_account:{owner}");
            let binding = || c.query_row("select value from settings where key = ?", [&key], |row| row.get::<_, String>(0)).optional();
            let account = account.to_string();
            if let Some(saved) = binding()? {
                return Ok(saved == account);
            }
            // Bind once, only while the login identifies one account. Another process cannot overwrite it.
            c.execute(
                "insert into settings (key, value)
                 select ?1, cast(github_id as text) from users where id = ?2 and lower(login) = ?3
                 and (select count(*) from users where lower(login) = ?3) = 1 on conflict(key) do nothing",
                rusqlite::params![key, user_id, owner],
            )?;
            Ok(binding()?.as_deref() == Some(account.as_str()))
        })?;
        Ok(allowed.then_some(index))
    }

    pub fn get(&self, i: usize) -> &Provider {
        &self.providers[i]
    }

    pub fn for_login(&self, login: Option<&str>, platform: Platform) -> Option<&Provider> {
        self.index_for(login, platform).map(|i| self.get(i))
    }

    /// True when the instance has sandboxes for this platform at all.
    pub fn serves(&self, platform: Platform) -> bool {
        self.providers.iter().any(|p| p.platform == platform)
    }
}
