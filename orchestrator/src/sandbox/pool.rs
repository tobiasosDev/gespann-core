//! The instance's sandbox providers and who gets which: `SANDBOX_PROVIDER` for everyone,
//! `SANDBOX_PROVIDER_BY_USER` for the GitHub logins it names. Each provider is made once and runs its
//! own number of jobs at once, so a full one never holds up the users of another. Projects whose
//! platform is macOS get `SANDBOX_PROVIDER_MACOS` subject to its owner restriction.

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use anyhow::{anyhow, Result};
use futures::stream::{FuturesUnordered, StreamExt};
use rusqlite::OptionalExtension;

use super::{from_spec, Platform, Sandboxes};
use crate::config::Config;
use crate::db::Db;
use crate::worker::{parallel_from_capacity, Parallel};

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

    /// Unlike a provider spec, this identifies the configured SSH host across restarts.
    pub(crate) fn cleanup_key(&self) -> String {
        match self.sb.ssh_target() {
            Some(target) => format!("{}:{target}:ssh", self.platform.as_str()),
            None => self.key(),
        }
    }

    pub(crate) fn matches_cleanup_key(&self, key: &str) -> bool {
        // Older quarantines stored the platform and spec only. Keep them fenced if SSH
        // is still configured for that platform, as there is no recorded host to compare.
        self.key() == key || self.cleanup_key() == key
    }

    /// How many pooled non-fork project sandboxes this provider may retain between jobs.
    /// Only hosted Linux remote providers may retain a bounded second slot (1..=2); Macs and
    /// local/SSH providers stay at 1.
    pub(crate) fn retained_project_slots(&self) -> usize {
        if self.platform == Platform::Linux && (self.spec == "remote" || self.sb.relay_kind() == "remote") {
            self.sb.retained_project_slots().clamp(1, 2)
        } else {
            1
        }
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
    routes: Vec<Route>,
    connected: tokio::sync::Notify,
}

pub(crate) struct Route {
    pub spec: String,
    pub platform: Platform,
    pub logins: Vec<String>,
    pub default: bool,
    provider: OnceLock<Provider>,
    provisional: OnceLock<Provider>,
}

impl Route {
    pub fn provider(&self) -> Option<&Provider> {
        self.provider.get().or_else(|| self.provisional.get())
    }
}

const FIRST_PROBE_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_PROBE_TIMEOUT: Duration = Duration::from_secs(60);
const FIRST_PROBE_RETRY: Duration = Duration::from_secs(5);
const MAX_PROBE_RETRY: Duration = Duration::from_secs(180);
const CAPACITY_WAIT: Duration = Duration::from_secs(8);

impl Pool {
    pub fn new(providers: Vec<Provider>) -> Pool {
        let routes = providers.into_iter().map(|p| Route {
            spec: p.spec.clone(), platform: p.platform, logins: p.logins.clone(), default: p.default, provider: OnceLock::from(p), provisional: OnceLock::new(),
        }).collect();
        Pool { routes, connected: tokio::sync::Notify::new() }
    }

    /// One provider for everyone (tests, and instances with a single provider).
    pub fn single(sb: Arc<dyn Sandboxes>, parallel: Parallel) -> Pool {
        Self::new(vec![Provider { spec: sb.kind().to_string(), platform: Platform::Linux, sb, parallel, logins: Vec::new(), default: true }])
    }

    /// Records the configured routes before any provider I/O. An unavailable named route must
    /// keep its own jobs queued, including while the default provider starts serving other users.
    pub fn from_config(cfg: &Config) -> Pool {
        let mut specs: Vec<&str> = Vec::new();
        for spec in std::iter::once(cfg.sandbox_provider.as_str()).chain(cfg.sandbox_provider_by_user.iter().map(|(_, s)| s.as_str())) {
            if !spec.is_empty() && !specs.contains(&spec) {
                specs.push(spec);
            }
        }
        let mut routes = Vec::new();
        for spec in specs {
            let logins = cfg.sandbox_provider_by_user.iter().filter(|(_, s)| s == spec).map(|(l, _)| l.clone()).collect();
            routes.push(Route { spec: spec.to_owned(), platform: Platform::Linux, logins, default: spec == cfg.sandbox_provider, provider: OnceLock::new(), provisional: OnceLock::new() });
        }
        if !cfg.macos.provider.is_empty() {
            routes.push(Route { spec: cfg.macos.provider.clone(), platform: Platform::Macos, logins: Vec::new(), default: true, provider: OnceLock::new(), provisional: OnceLock::new() });
        }
        // Keep the same routing for the queue, job takeovers, Settings sign-ins and the UI's fork gate.
        for provider in &mut routes {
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
                format_args!("{}:{}", provider.platform.as_str(), provider.spec), cfg.isolation(&provider.spec),
                override_name.map_or(String::new(), |name| format!(" (UNSAFE OVERRIDE {name})")),
            ));
        }
        Pool { routes, connected: tokio::sync::Notify::new() }
    }

    /// Probes all configured providers independently until they connect or shutdown cancels.
    pub(crate) async fn connect(&self, cfg: &Config, shutdown: &tokio_util::sync::CancellationToken) {
        let mut tasks: FuturesUnordered<_> = self.routes.iter().filter(|route| route.provider().is_none())
            .map(|route| self.connect_route(route, cfg)).collect();
        tokio::select! {
            _ = shutdown.cancelled() => {}
            _ = async { while tasks.next().await.is_some() {} } => {}
        }
    }

    async fn connect_route(&self, route: &Route, cfg: &Config) {
        let mut sandbox = None;
        let mut deadline = FIRST_PROBE_TIMEOUT;
        let mut retry = FIRST_PROBE_RETRY;
        let sb = loop {
            let probe = probe(route, cfg, &mut sandbox);
            let result = if route.spec == "remote" {
                // The remote handshake has its own startup deadline.
                probe.await
            } else {
                tokio::time::timeout(deadline, probe).await
                    .unwrap_or_else(|_| Err(anyhow!("connection probe timed out")))
            };
            let error = match result {
                Ok(sb) => break sb,
                Err(error) => error,
            };
            if retry == FIRST_PROBE_RETRY {
                crate::log("warn", &format!("{} sandboxes ({}): {error:#}; retrying with backoff", route.platform.as_str(), route.spec));
            }
            tokio::time::sleep(retry).await;
            retry = (retry * 2).min(MAX_PROBE_RETRY);
            deadline = (deadline * 2).min(MAX_PROBE_TIMEOUT);
        };

        let max = if route.platform == Platform::Macos { cfg.macos.max_parallel } else { cfg.max_parallel };
        let quota = sb.max_jobs();
        let publish = |slot: &OnceLock<Provider>, parallel: Parallel| {
            let provider = Provider {
                spec: route.spec.clone(),
                platform: route.platform,
                sb: sb.clone(),
                parallel,
                logins: route.logins.clone(),
                default: route.default,
            };
            crate::log("info", &format!("sandboxes: {} ({}), parallel jobs: {} ({})", provider.sb.kind(), provider.serves(self.named()), provider.parallel.jobs, provider.parallel.why));
            let _ = slot.set(provider);
            self.connected.notify_one();
        };
        if let Some(parallel) = fixed_parallel(route, max, quota) {
            publish(&route.provider, parallel);
            return;
        }
        // Keep measuring while the queue runs at a limit that fits even a small host.
        let mut capacity = sb.capacity();
        let result = match tokio::time::timeout(CAPACITY_WAIT, &mut capacity).await {
            Ok(result) => result,
            Err(_) => {
                publish(&route.provisional, Parallel { jobs: 1, why: "waiting for the sandbox host's size".into() });
                capacity.await
            }
        };
        let result = result.map_err(|error| anyhow!("{}", sb.public(&format!("{error:#}"))));
        publish(&route.provider, parallel_from_capacity(None, None, result));
    }

    pub fn providers(&self) -> impl Iterator<Item = &Provider> {
        self.routes.iter().filter_map(Route::provider)
    }

    pub(crate) fn routes(&self) -> &[Route] {
        &self.routes
    }

    /// Completes once a provider publishes its connection (or immediately if one already did since the last check).
    pub(crate) fn provider_connected(&self) -> tokio::sync::futures::Notified<'_> {
        self.connected.notified()
    }

    /// True while the configured route that owns `cleanup_key` still waits for its first probe answer.
    pub(crate) fn probing(&self, cleanup_key: &str) -> bool {
        self.routes.iter().filter(|route| route.provider().is_none()).any(|route| {
            let platform = route.platform.as_str();
            cleanup_key == format!("{platform}:{}", route.spec)
                || (route.spec == "ssh"
                    && cleanup_key.strip_prefix(platform).and_then(|key| key.strip_prefix(':')).is_some_and(|key| key.ends_with(":ssh")))
        })
    }

    /// Compare the saved destination with configured routes, even before any probe succeeds.
    pub(crate) fn ssh_destination_removed(&self, cfg: &Config, key: &str) -> bool {
        let Some((platform, destination)) = key.split_once(':') else { return false };
        let ssh = match platform {
            "linux" => &cfg.ssh,
            "macos" => &cfg.macos.ssh,
            _ => return false,
        };
        let Some(route) = self.routes.iter().find(|r| r.platform.as_str() == platform && r.spec == "ssh") else { return true };
        if destination == "ssh" {
            return false; // Legacy fence: the previous destination was not recorded.
        }
        let configured = route.provider().and_then(|p| p.sb.ssh_target())
            .or_else(|| (!ssh.host.is_empty()).then(|| super::ssh::ssh_target(&ssh.host, &ssh.port)));
        destination.strip_suffix(":ssh").zip(configured.as_deref())
            .is_some_and(|(saved, configured)| !saved.is_empty() && saved != configured)
    }

    /// The key (`Provider::key`) of the provider whose sandboxes `sb` is, or None.
    pub fn key_of(&self, sb: &dyn Sandboxes) -> Option<String> {
        self.provider_of(sb).map(Provider::key)
    }

    pub(crate) fn provider_of(&self, sb: &dyn Sandboxes) -> Option<&Provider> {
        self.providers().find(|p| std::ptr::addr_eq(p.sb.as_ref(), sb))
    }

    pub fn is_empty(&self) -> bool {
        self.routes.is_empty()
    }

    /// True when some login has a provider of its own.
    pub fn named(&self) -> bool {
        self.routes.iter().any(|p| !p.logins.is_empty())
    }

    /// The configured route for the user on this platform, including while it is offline.
    pub fn index_for(&self, login: Option<&str>, platform: Platform) -> Option<usize> {
        let on = |p: &Route| p.platform == platform;
        let login = login.map(str::to_lowercase);
        if let Some(l) = &login {
            if let Some(i) = self.routes.iter().position(|p| on(p) && p.logins.contains(l)) {
                return Some(i);
            }
        }
        self.routes.iter().position(|p| on(p) && p.default)
    }

    /// The queue, job dispatch and sign-ins all recheck the shared provider's account binding.
    pub fn index_for_owner(&self, cfg: &Config, db: &Db, user_id: i64, platform: Platform) -> Result<Option<usize>> {
        let login = db.user_login(user_id)?;
        let Some(index) = self.index_for(login.as_deref(), platform) else { return Ok(None) };
        let Some(owner) = cfg.shared_owner(&self.routes[index].spec) else { return Ok(Some(index)) };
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

    pub fn get(&self, i: usize) -> Option<&Provider> {
        self.routes.get(i)?.provider()
    }

    pub fn for_login(&self, login: Option<&str>, platform: Platform) -> Option<&Provider> {
        self.index_for(login, platform).and_then(|i| self.get(i))
    }

    /// True when the instance is configured to serve this platform.
    pub fn serves(&self, platform: Platform) -> bool {
        self.routes.iter().any(|p| p.platform == platform)
    }
}


fn fixed_parallel(route: &Route, max: Option<u32>, quota: Option<u32>) -> Option<Parallel> {
    if route.platform == Platform::Macos && route.spec == "ssh" {
        return Some(Parallel { jobs: 1, why: "the SSH Mac shares its iOS Simulator between jobs".into() });
    }
    (max.is_some() || quota.is_some()).then(|| parallel_from_capacity(max, quota, Ok(None)))
}

async fn probe(route: &Route, cfg: &Config, sandbox: &mut Option<Arc<dyn Sandboxes>>) -> Result<Arc<dyn Sandboxes>> {
    // Reuse SSH's connection options and control directory between failed connection probes.
    if sandbox.is_none() {
        *sandbox = from_spec(cfg, route.platform, &route.spec).await?;
    }
    let sb = sandbox.as_ref().ok_or_else(|| anyhow!("no sandbox provider {}", route.spec))?;
    sb.check_connection().await?;
    Ok(sb.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn remote_handshake_can_finish_after_a_minute() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cfg = Config::from(|key| {
            Some(match key {
                "SANDBOX_PROVIDER" => "remote".into(),
                "SANDBOX_REMOTE_URL" => format!("http://{}", listener.local_addr().unwrap()),
                "SANDBOX_REMOTE_TOKEN" => "r".repeat(32),
                _ => return None,
            })
        }).unwrap();
        let pool = Arc::new(Pool::from_config(&cfg));
        let stop = tokio_util::sync::CancellationToken::new();
        let connect = tokio::spawn({
            let pool = pool.clone();
            let stop = stop.clone();
            async move { pool.connect(&cfg, &stop).await }
        });

        let (mut socket, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept()).await.unwrap().unwrap();
        let mut request = [0; 4096];
        assert!(socket.read(&mut request).await.unwrap() > 0);
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(61)).await;
        tokio::task::yield_now().await;
        tokio::time::resume();

        let body = r#"{"kind":"fixture","home":"/home/fixture","maxJobs":1}"#;
        let response = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
        socket.write_all(response.as_bytes()).await.unwrap();
        tokio::time::timeout(Duration::from_secs(3), connect).await.expect("the original remote handshake completes").unwrap();
        assert_eq!(pool.get(0).unwrap().parallel.jobs, 1);
    }

    #[test]
    fn a_shared_ssh_mac_only_offers_one_job_slot() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = Config::from(|key| Some(match key {
            "DATA_DIR" => dir.path().to_str().unwrap(),
            "SANDBOX_TRUSTED_OWNER" => "alice",
            "SANDBOX_PROVIDER_MACOS" => "ssh",
            "MACOS_SSH_HOST" => "ci@example.test",
            "MACOS_MAX_PARALLEL_JOBS" => "8",
            _ => return None,
        }.into())).unwrap();
        let pool = Pool::from_config(&cfg);
        let route = &pool.routes()[pool.index_for(Some("alice"), Platform::Macos).unwrap()];
        let mac = fixed_parallel(route, cfg.macos.max_parallel, None).unwrap();
        assert_eq!(mac.jobs, 1);
        assert!(mac.why.contains("Simulator"));
    }
}
