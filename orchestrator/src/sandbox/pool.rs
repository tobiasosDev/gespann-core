//! The instance's sandbox providers and who gets which: `SANDBOX_PROVIDER` for everyone,
//! `SANDBOX_PROVIDER_BY_USER` for the GitHub logins it names. Each provider is made once and runs its
//! own number of jobs at once, so a full one never holds up the users of another. Projects whose
//! platform is macOS get `SANDBOX_PROVIDER_MACOS`, whoever owns them.

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use anyhow::{anyhow, Result};
use futures::stream::{FuturesUnordered, StreamExt};

use super::{from_spec, Platform, Sandboxes};
use crate::config::Config;
use crate::worker::{parallel_from_capacity, Parallel};

pub struct Provider {
    /// What configured it: "docker", "ssh" or "remote".
    pub spec: String,
    /// What its sandboxes run on.
    pub platform: Platform,
    pub sb: Arc<dyn Sandboxes>,
    pub parallel: Parallel,
    /// Lower-case logins `SANDBOX_PROVIDER_BY_USER` gives this provider.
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
        if self.platform == Platform::Macos {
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
}

pub(crate) struct Route {
    pub spec: String,
    pub platform: Platform,
    pub logins: Vec<String>,
    pub default: bool,
    provider: OnceLock<Provider>,
}

impl Route {
    pub fn provider(&self) -> Option<&Provider> {
        self.provider.get()
    }
}

const PROBE_TIMEOUT: Duration = Duration::from_secs(8);
const PROBE_RETRY: Duration = Duration::from_secs(5);

impl Pool {
    pub fn new(providers: Vec<Provider>) -> Pool {
        let routes = providers.into_iter().map(|p| Route {
            spec: p.spec.clone(), platform: p.platform, logins: p.logins.clone(), default: p.default, provider: OnceLock::from(p),
        }).collect();
        Pool { routes }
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
            routes.push(Route { spec: spec.to_owned(), platform: Platform::Linux, logins, default: spec == cfg.sandbox_provider, provider: OnceLock::new() });
        }
        if !cfg.macos.provider.is_empty() {
            routes.push(Route { spec: cfg.macos.provider.clone(), platform: Platform::Macos, logins: Vec::new(), default: true, provider: OnceLock::new() });
        }
        Pool { routes }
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
        loop {
            match tokio::time::timeout(PROBE_TIMEOUT, probe(route, cfg, &mut sandbox)).await {
                Ok(Ok(provider)) => {
                    crate::log("info", &format!("sandboxes: {} ({}), parallel jobs: {} ({})", provider.sb.kind(), provider.serves(self.named()), provider.parallel.jobs, provider.parallel.why));
                    let _ = route.provider.set(provider);
                    return;
                }
                Ok(Err(e)) => crate::log("warn", &format!("{} sandboxes ({}): {e:#}; retrying", route.platform.as_str(), route.spec)),
                Err(_) => crate::log("warn", &format!("{} sandboxes ({}): probe timed out; retrying", route.platform.as_str(), route.spec)),
            }
            tokio::time::sleep(PROBE_RETRY).await;
        }
    }

    pub fn providers(&self) -> impl Iterator<Item = &Provider> {
        self.routes.iter().filter_map(Route::provider)
    }

    pub(crate) fn routes(&self) -> &[Route] {
        &self.routes
    }

    /// The key (`Provider::key`) of the provider whose sandboxes `sb` is, or None.
    pub fn key_of(&self, sb: &dyn Sandboxes) -> Option<String> {
        let want = sb as *const dyn Sandboxes as *const ();
        self.providers().find(|p| Arc::as_ptr(&p.sb) as *const () == want).map(Provider::key)
    }

    pub fn is_empty(&self) -> bool {
        self.routes.is_empty()
    }

    /// True when some login has a provider of its own.
    pub fn named(&self) -> bool {
        self.routes.iter().any(|p| !p.logins.is_empty())
    }

    /// The configured route for the user on this platform, including while it is offline.
    /// macOS has one provider for everyone.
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


async fn probe(route: &Route, cfg: &Config, sandbox: &mut Option<Arc<dyn Sandboxes>>) -> Result<Provider> {
    // Reuse SSH's connection options and control directory between failed capacity probes.
    if sandbox.is_none() {
        *sandbox = from_spec(cfg, route.platform, &route.spec).await?;
    }
    let sb = sandbox.as_ref().ok_or_else(|| anyhow!("no sandbox provider {}", route.spec))?.clone();
    let max = if route.platform == Platform::Macos { cfg.macos.max_parallel } else { cfg.max_parallel };
    let capacity = sb.capacity().await?;
    let parallel = parallel_from_capacity(max, sb.max_jobs(), Ok(capacity));
    Ok(Provider { spec: route.spec.clone(), platform: route.platform, sb, parallel, logins: route.logins.clone(), default: route.default })
}
