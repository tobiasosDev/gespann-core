//! The orchestrator's settings, from the same environment variables as `gespann serve`
//! (`src/server/config.ts`), plus the health and sandbox settings.

use std::collections::HashMap;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::Path;

use anyhow::{bail, Context, Result};
use rand::{rngs::OsRng, RngCore};

use crate::sandbox::docker::has_isolated_args;
use crate::sandbox::scripts::{safe_path, words};

#[derive(Debug, Clone, Default)]
pub struct DockerConfig {
    pub image: String,
    pub args: Vec<String>,
    pub command: Vec<String>,
    pub user: String,
    pub home: String,
}

#[derive(Debug, Clone, Default)]
pub struct SshConfig {
    pub host: String,
    pub port: String,
    pub key_file: String,
    /// The private key itself (`SSH_PRIVATE_KEY`), written to a file under DATA_DIR/ssh at startup.
    pub key: String,
    pub known_hosts: String,
    pub root: String,
}

/// A sandbox service the orchestrator reaches over HTTP (`SANDBOX_PROVIDER=remote`, docs/remote-sandboxes.md).
#[derive(Debug, Clone, Default)]
pub struct RemoteConfig {
    pub url: String,
    pub token: String,
}

/// The macOS sandboxes of projects whose platform is macOS (`SANDBOX_PROVIDER_MACOS`): `ssh` to a Mac,
/// or `remote`, a sandbox service. Their settings are the Linux ones' names with `MACOS_` in front.
#[derive(Debug, Clone, Default)]
pub struct MacosConfig {
    /// "ssh", "remote" or "" for none: macOS projects' jobs then stay queued.
    pub provider: String,
    pub ssh: SshConfig,
    pub remote: RemoteConfig,
    /// `MACOS_MAX_PARALLEL_JOBS`.
    pub max_parallel: Option<u32>,
}

/// An address as logs and errors show it: scheme, host and port only. A user name, password, path or query
/// can hold a secret and never appears.
pub fn shown_address(raw: &str) -> String {
    match reqwest::Url::parse(raw) {
        Ok(url) if url.has_host() => format!("{}://{}{}", url.scheme(), url.host_str().unwrap_or_default(), url.port().map(|p| format!(":{p}")).unwrap_or_default()),
        _ => "(not shown: not a URL with a host)".into(),
    }
}

/// The variable Codex reads the endpoint's key from; `with_codex` exports it in the sandbox's env.sh, so
/// the key itself never appears on a command line (`ps`, the job log, the journal).
pub const CODEX_KEY_VAR: &str = "GESPANN_CODEX_KEY";

/// An OpenAI Responses API endpoint Codex runs against instead of the owner's ChatGPT sign-in
/// (`CODEX_BASE_URL`, optional `CODEX_API_KEY` and `CODEX_MODEL`).
#[derive(Clone, Default)]
pub struct CodexApi {
    pub base_url: String,
    pub key: Option<String>,
    pub model: Option<String>,
}

/// Never prints the key: configs end up in logs and test failures.
impl std::fmt::Debug for CodexApi {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CodexApi").field("base_url", &self.base_url).field("key", &self.key.as_ref().map(|_| "…")).field("model", &self.model).finish()
    }
}

/// Transport settings for GitHub clones and fetches, resolved once from the operator's environment.
#[derive(Debug, Clone, Default)]
pub struct CheckoutTransport {
    pub proxy: Option<String>,
    pub ca_bundle: Option<String>,
    pub extra_ca_dir: Option<String>,
    pub mirror: Option<String>,
}

impl CheckoutTransport {
    fn from(env: &impl Fn(&str) -> Option<String>, prefix: &str) -> Result<Self> {
        let setting = |name| format!("{prefix}CHECKOUT_GIT_{name}");
        let get = |name| env(&setting(name)).or_else(|| env(&format!("CHECKOUT_GIT_{name}")))
            .filter(|v| !v.is_empty());
        let path = |name| -> Result<Option<String>> {
            let value = get(name);
            if value.as_ref().is_some_and(|p| !Path::new(p).is_absolute() || p.chars().any(char::is_control)) {
                bail!("{} must be an absolute path inside the sandbox", setting(name));
            }
            Ok(value)
        };
        let proxy = get("PROXY").map(|raw| {
            let url = checkout_url(&raw).filter(|u| matches!(u.scheme(), "http" | "https") && u.path() == "/")
                .with_context(|| format!("{} must be an HTTP(S) proxy URL without credentials", setting("PROXY")))?;
            // Keep the port explicit: Git hands a port-less proxy to libcurl, which then uses its own
            // default proxy port (1080) instead of the scheme's, so `http://proxy:80` must stay `:80`.
            let port = url.port_or_known_default().context("unreachable: http(s) has a default port")?;
            Ok::<_, anyhow::Error>(format!("{}://{}:{port}", url.scheme(), url.host().context("checked above")?))
        }).transpose()?;
        let loopback = get("ALLOW_HTTP_LOOPBACK").as_deref() == Some("1");
        let mirror = get("MIRROR").map(|raw| {
            let url = checkout_url(&raw)
                .filter(|u| u.scheme() == "https" || (loopback && u.scheme() == "http" && loopback_url(u.as_str())))
                .filter(|u| !u.as_str().contains('='))
                .with_context(|| format!("{} must be an HTTPS base URL without credentials, query, fragment or '=' (HTTP loopback requires {}=1)", setting("MIRROR"), setting("ALLOW_HTTP_LOOPBACK")))?;
            Ok::<_, anyhow::Error>(format!("{}/", url.as_str().trim_end_matches('/')))
        }).transpose()?;
        Ok(Self { proxy, ca_bundle: path("CA_BUNDLE")?, extra_ca_dir: path("EXTRA_CA_DIR")?, mirror })
    }
}

/// Use the parsed, normalized URL in Git, so validation and transport see the same authority.
fn checkout_url(raw: &str) -> Option<reqwest::Url> {
    if raw.chars().any(|c| c.is_control() || c.is_whitespace() || c == '\\') {
        return None;
    }
    let url = reqwest::Url::parse(raw).ok()?;
    (url.host_str().is_some() && url.username().is_empty() && url.password().is_none()
        && url.query().is_none() && url.fragment().is_none()).then_some(url)
}

#[derive(Debug, Clone, Default)]
pub struct Config {
    pub base_url: String,
    /// Where the UI's internal API answers; default `base_url`.
    pub ui_url: String,
    pub data_dir: String,
    pub db_path: String,
    pub session_secret: String,
    pub previous_session_secret: Option<String>,
    pub internal_tokens: Option<(String, String)>,
    /// "docker", "ssh", "remote", "local" or "" for none: everyone's provider, unless `sandbox_provider_by_user` names them.
    pub sandbox_provider: String,
    /// `SANDBOX_PROVIDER_BY_USER`: lower-case GitHub login → provider spec.
    pub sandbox_provider_by_user: Vec<(String, String)>,
    pub docker: DockerConfig,
    pub ssh: SshConfig,
    /// `SANDBOX_ROOT` for the `local` sandbox provider (directories on the orchestrator's own machine).
    pub local_root: String,
    pub remote: RemoteConfig,
    pub macos: MacosConfig,
    pub checkout_git: CheckoutTransport,
    pub checkout_git_by_provider: HashMap<&'static str, CheckoutTransport>,
    pub max_parallel: Option<u32>,
    pub gespann_ref: String,
    /// `GESPANN_SOURCE_URL`: the repository sandboxes install the runner from, and where the worker reads which
    /// runner `gespann_ref` is (runner.rs). Default gespann-core on GitHub; another value is for test copies.
    pub gespann_source: String,
    /// Lite normally uses the runner baked into its sandbox image.
    pub lite_bundled_runner: bool,
    /// Codex's own endpoint; None: every owner's ChatGPT sign-in.
    pub codex_api: Option<CodexApi>,
    pub health_port: u16,
    /// `MODEL_RELAY_URL`: the HTTPS address under which sandboxes reach the model relay (every sandbox kind).
    pub model_relay_url: Option<String>,
    /// The relay's port on this worker (`MODEL_RELAY_PORT`); 0: no relay. Only the operator turns the relay
    /// on (`MODEL_RELAY_URL` or `MODEL_RELAY_PORT`) or off. Once on, the API key stays out of the sandbox
    /// even when the relay fails.
    pub model_relay_port: u16,
    /// `MODEL_RELAY_BIND`: the address the relay listens on; None: chosen at start (model_relay.rs `bind_for`).
    pub model_relay_bind: Option<std::net::IpAddr>,
    /// Where Docker sandboxes on this machine's engine reach the relay (`http://<this>:<port>`), found at
    /// start when the relay serves them without `MODEL_RELAY_URL`; None: Docker sandboxes are not relayed.
    pub model_relay_docker_host: Option<String>,
    /// The orchestrator itself runs in a container.
    pub containerized: bool,
    pub production: bool,
    /// Shared providers are restricted to this GitHub login unless sharing was explicitly enabled.
    pub sandbox_trusted_owner: Option<String>,
    pub sandbox_allow_unsafe_sharing: bool,
    pub lite: bool,
    /// `SSH_ALLOW_FORKS=1`: the operator lets `ssh` providers run pull requests from forks anyway.
    pub ssh_allow_forks: bool,
    /// `XAI_TOKEN_URL`: where Grok sign-ins are refreshed; empty means xAI's own endpoint. For test copies.
    pub xai_token_url: String,
    /// Operator override for offline acceptance fixtures.
    pub codex_token_url: Option<String>,
    /// Test installations may supply their own CLI executable.
    pub codex_binary: Option<String>,
    /// How long a cancelled or superseded run on a remote provider may take to stop its tester and
    /// take its copy down before the job stops waiting for the sandbox. None: one minute. For tests.
    pub cancel_grace: Option<std::time::Duration>,
    /// `RECIPE_MAX_MINUTES`: the longest tester time a recipe's `timeout` can ask for. None: `DEFAULT_RECIPE_MAX_MINUTES`.
    pub recipe_max: Option<f64>,
    /// `JOB_MAX_MINUTES`: the most a job's prepare and agent steps take together. None: `DEFAULT_JOB_MAX_MINUTES`.
    pub job_max: Option<f64>,
}

/// The longest `timeout` a recipe may set, in minutes, unless `RECIPE_MAX_MINUTES` says otherwise.
pub const DEFAULT_RECIPE_MAX_MINUTES: f64 = 120.0;
/// How long one job's prepare and agent steps may take together, in minutes, unless `JOB_MAX_MINUTES` says otherwise.
pub const DEFAULT_JOB_MAX_MINUTES: f64 = 360.0;

/// A number of minutes from the environment: unset or empty is None, anything but a positive number an error.
fn minutes(raw: &str, name: &str) -> Result<Option<f64>> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(None);
    }
    match raw.parse::<f64>() {
        Ok(n) if n.is_finite() && n > 0.0 => Ok(Some(n)),
        _ => bail!("{name} {raw} is not a positive number of minutes"),
    }
}

impl Config {
    /// Minutes: the longest a tester may run, whatever the recipe's `timeout` asks for.
    pub fn recipe_max_minutes(&self) -> f64 {
        self.recipe_max.unwrap_or(DEFAULT_RECIPE_MAX_MINUTES)
    }

    /// How long one job's prepare and agent steps may take together, from the first of them.
    pub fn job_max(&self) -> std::time::Duration {
        std::time::Duration::from_secs_f64(self.job_max.unwrap_or(DEFAULT_JOB_MAX_MINUTES) * 60.0)
    }

    pub fn open_stored_secret(&self, sealed: &str) -> Result<String> {
        crate::codex::open(&self.session_secret, sealed).or_else(|error| {
            let Some(previous) = &self.previous_session_secret else { return Err(error) };
            crate::codex::open(previous, sealed)
        })
    }

    pub fn from_env() -> Result<Config> {
        Self::from(|k| std::env::var(k).ok())
    }

    pub fn from(env: impl Fn(&str) -> Option<String>) -> Result<Config> {
        let get = |k: &str| env(k).unwrap_or_default();
        let production = get("NODE_ENV") == "production";
        let data_dir = env("DATA_DIR").unwrap_or_else(|| if production { "/data".into() } else { ".data".into() });
        let base_url = env("BASE_URL").unwrap_or_else(|| "http://localhost:3000".into()).trim_end_matches('/').to_string();
        let ui_url = env("UI_URL").filter(|s| !s.trim().is_empty()).map(|u| u.trim_end_matches('/').to_string()).unwrap_or_else(|| base_url.clone());
        let explicit_secret = get("SESSION_SECRET");
        let secret = explicit_secret.trim();
        let public_instance = !loopback_url(&base_url) || !loopback_url(&ui_url);
        if secret == "dev-only-session-secret" || ((production || public_instance) && secret.chars().count() < 32) {
            bail!("Set SESSION_SECRET to the UI's unique secret of at least 32 characters before running outside loopback or in production.");
        }
        if production && get("LITE") != "1" && !base_url.starts_with("https://") {
            bail!("Set BASE_URL to the public HTTPS URL in production.");
        }
        let sandbox_provider = get("SANDBOX_PROVIDER").trim().to_string();
        if !["docker", "ssh", "remote", "local", ""].contains(&sandbox_provider.as_str()) {
            bail!("SANDBOX_PROVIDER {sandbox_provider} is not docker, ssh, remote or local");
        }
        let sandbox_provider_by_user = by_user(&get("SANDBOX_PROVIDER_BY_USER"))?;
        let uses = |spec: &str| sandbox_provider == spec || sandbox_provider_by_user.iter().any(|(_, s)| s == spec);
        let docker = DockerConfig {
            image: get("SANDBOX_IMAGE"),
            args: words(&get("SANDBOX_DOCKER_ARGS"))?,
            command: words(&get("SANDBOX_COMMAND"))?,
            user: get("SANDBOX_USER"),
            home: env("SANDBOX_HOME").unwrap_or_else(|| "/home/user".into()),
        };
        let ssh = ssh_config(&get);
        let local_root = get("SANDBOX_ROOT").trim().to_string();
        let remote = remote_config(&get);
        if uses("docker") && docker.image.is_empty() {
            bail!("the docker sandbox provider needs SANDBOX_IMAGE");
        }
        if uses("docker") && !safe_path(&docker.home) {
            bail!("SANDBOX_HOME has to be an absolute path of letters, digits, . _ - and /");
        }
        if uses("ssh") {
            check_ssh(&ssh, "")?;
        }
        if uses("local") && local_root.is_empty() {
            bail!("the local sandbox provider needs SANDBOX_ROOT");
        }
        if uses("remote") {
            check_remote(&remote, "")?;
        }
        let max_parallel = max_jobs(&get("MAX_PARALLEL_JOBS"), "MAX_PARALLEL_JOBS")?;
        let mac = |k: &str| get(&format!("MACOS_{k}"));
        let macos = MacosConfig {
            provider: get("SANDBOX_PROVIDER_MACOS").trim().to_string(),
            ssh: ssh_config(&mac),
            remote: remote_config(&mac),
            max_parallel: max_jobs(&mac("MAX_PARALLEL_JOBS"), "MACOS_MAX_PARALLEL_JOBS")?,
        };
        match macos.provider.as_str() {
            "ssh" => check_ssh(&macos.ssh, "MACOS_")?,
            "remote" => check_remote(&macos.remote, "MACOS_")?,
            "" => {}
            other => bail!("SANDBOX_PROVIDER_MACOS {other} is not ssh or remote"),
        }
        let local_origin = get("GESPANN_SAME_HOST_HTTP_ORIGIN");
        check_transport(&ui_url, &local_origin)?;
        if uses("remote") { check_transport(&remote.url, &local_origin)?; }
        if macos.provider == "remote" { check_transport(&macos.remote.url, &local_origin)?; }
        let sandbox_allow_unsafe_sharing = get("SANDBOX_ALLOW_UNSAFE_SHARING") == "1";
        let lite = get("LITE") == "1";
        let mut shared = Vec::new();
        if uses("ssh") || macos.provider == "ssh" {
            shared.push("ssh");
        }
        if uses("local") {
            shared.push("local");
        }
        if uses("docker") && (lite || !has_isolated_args(&docker.args)) {
            shared.push("docker");
        }
        if uses("docker") && docker.image.starts_with('-') {
            bail!("SANDBOX_IMAGE must be a Docker image name");
        }
        let assigned: Vec<_> = sandbox_provider_by_user.iter()
            .filter(|(_, spec)| shared.contains(&spec.as_str()))
            .map(|(login, _)| login)
            .collect();
        let owner = get("SANDBOX_TRUSTED_OWNER").trim().to_ascii_lowercase();
        if !owner.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            bail!("SANDBOX_TRUSTED_OWNER must be a GitHub login");
        }
        let sandbox_trusted_owner = if lite {
            Some("local".into())
        } else if !owner.is_empty() {
            Some(owner)
        } else if assigned.len() == 1 && !shared.contains(&sandbox_provider.as_str()) && macos.provider != "ssh" {
            Some(assigned[0].clone())
        } else {
            None
        };
        if !shared.is_empty() && !sandbox_allow_unsafe_sharing {
            let Some(owner) = sandbox_trusted_owner.as_ref() else {
                bail!("shared {} sandbox configuration needs SANDBOX_TRUSTED_OWNER set to one GitHub login; use isolated sandboxes for multiple owners (SANDBOX_ALLOW_UNSAFE_SHARING=1 bypasses this protection)", shared.join(" and "));
            };
            if assigned.iter().any(|login| *login != owner) {
                bail!("SANDBOX_PROVIDER_BY_USER assigns a shared sandbox to someone other than SANDBOX_TRUSTED_OWNER; route that user to an isolated provider");
            }
        }
        let nonempty = |k: &str| env(k).map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
        // Lite only: a hosted instance keeps every run on its owner's sign-in (fork runs never see a shared key).
        let codex_api = match nonempty("CODEX_BASE_URL").filter(|_| lite) {
            None => None,
            // It ends up in a TOML string on Codex's command line; anything but a plain URL is a mistake.
            Some(url) if !(url.starts_with("http://") || url.starts_with("https://")) || url.chars().any(|c| c.is_control() || c.is_whitespace() || c == '"' || c == '\\') => {
                bail!("CODEX_BASE_URL {} is not an http(s) URL", shown_address(&url))
            }
            // A user name or password in the address is a credential that would go into every sandbox's command
            // line (without the relay) or past the relay's key handling: the key belongs in CODEX_API_KEY.
            Some(url) if reqwest::Url::parse(&url).map_or(true, |u| !u.username().is_empty() || u.password().is_some()) => {
                bail!("CODEX_BASE_URL {} carries a user name or password, which would reach every sandbox. Remove it and set CODEX_API_KEY to the key instead", shown_address(&url))
            }
            Some(url) => Some(CodexApi { base_url: url.trim_end_matches('/').to_string(), key: nonempty("CODEX_API_KEY"), model: nonempty("CODEX_MODEL") }),
        };
        let health_port = match env("HEALTH_PORT") {
            Some(p) => p.parse().map_err(|_| anyhow::anyhow!("HEALTH_PORT {p} is not a port"))?,
            None => 3001,
        };
        let model_relay_url = match nonempty("MODEL_RELAY_URL") {
            Some(raw) => {
                let url = reqwest::Url::parse(&raw).map_err(|e| anyhow::anyhow!("MODEL_RELAY_URL {} is not an address: {e}", shown_address(&raw)))?;
                anyhow::ensure!(
                    url.scheme() == "https" && url.has_host() && url.username().is_empty() && url.password().is_none() && url.query().is_none() && url.fragment().is_none(),
                    "MODEL_RELAY_URL must be an HTTPS address without credentials, a query or a fragment"
                );
                Some(url.as_str().trim_end_matches('/').to_owned())
            }
            None => None,
        };
        let containerized = Path::new("/.dockerenv").exists() || Path::new("/run/.containerenv").exists();
        // Off unless the operator turns it on: an installation that never set it runs exactly as before.
        let model_relay_port = match nonempty("MODEL_RELAY_PORT") {
            Some(p) => p.parse().map_err(|_| anyhow::anyhow!("MODEL_RELAY_PORT {p} is not a port"))?,
            None if model_relay_url.is_some() => 3741,
            None => 0,
        };
        anyhow::ensure!(model_relay_port != 0 || model_relay_url.is_none(), "MODEL_RELAY_URL needs the relay's port: remove MODEL_RELAY_PORT=0, or MODEL_RELAY_URL to turn the relay off");
        let model_relay_bind = match nonempty("MODEL_RELAY_BIND") {
            Some(a) => Some(a.parse().map_err(|_| anyhow::anyhow!("MODEL_RELAY_BIND {a} is not an IP address"))?),
            None => None,
        };
        let db_path = env("DATABASE_PATH").unwrap_or_else(|| format!("{data_dir}/gespann.sqlite"));
        let checkout_git = CheckoutTransport::from(&env, "")?;
        let checkout_git_by_provider = [
            ("linux:docker", "DOCKER_"), ("linux:ssh", "SSH_"), ("linux:local", "LOCAL_"), ("linux:remote", "REMOTE_"),
            ("macos:ssh", "MACOS_SSH_"), ("macos:remote", "MACOS_REMOTE_"),
        ].into_iter().map(|(key, prefix)| Ok((key, CheckoutTransport::from(&env, prefix)?)))
            .collect::<Result<_>>()?;
        let session_secret = if secret.is_empty() { local_session_secret(Path::new(&db_path))? } else { explicit_secret };
        let control = get("GESPANN_CONTROL_TOKEN").trim().to_string();
        let checkout = get("GESPANN_CHECKOUT_TOKEN").trim().to_string();
        let internal_tokens = if control.is_empty() && checkout.is_empty() {
            None
        } else {
            if control.chars().count() < 32 || checkout.chars().count() < 32 || control == checkout {
                bail!("Set GESPANN_CONTROL_TOKEN and GESPANN_CHECKOUT_TOKEN to distinct random values of at least 32 characters.");
            }
            Some((control, checkout))
        };
        Ok(Config {
            ui_url,
            db_path,
            base_url,
            data_dir,
            session_secret,
            previous_session_secret: env("SESSION_SECRET_PREVIOUS").filter(|s| !s.is_empty()),
            internal_tokens,
            sandbox_provider,
            sandbox_provider_by_user,
            docker,
            ssh,
            local_root,
            remote,
            macos,
            checkout_git,
            checkout_git_by_provider,
            max_parallel,
            gespann_ref: nonempty("GESPANN_REF").unwrap_or_default(),
            gespann_source: nonempty("GESPANN_SOURCE_URL").unwrap_or_else(|| crate::runner::DEFAULT_SOURCE.into()),
            lite_bundled_runner: lite && nonempty("GESPANN_REF").is_none(),
            codex_api,
            health_port,
            model_relay_url,
            model_relay_port,
            model_relay_bind,
            model_relay_docker_host: None,
            containerized,
            production,
            sandbox_trusted_owner,
            sandbox_allow_unsafe_sharing,
            lite,
            ssh_allow_forks: matches!(get("SSH_ALLOW_FORKS").trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"),
            codex_binary: None,
            codex_token_url: nonempty("CODEX_REFRESH_TOKEN_URL_OVERRIDE"),
            xai_token_url: get("XAI_TOKEN_URL").trim().to_string(),
            cancel_grace: None,
            recipe_max: minutes(&get("RECIPE_MAX_MINUTES"), "RECIPE_MAX_MINUTES")?,
            job_max: minutes(&get("JOB_MAX_MINUTES"), "JOB_MAX_MINUTES")?,
        })
    }

    pub(crate) fn checkout_transport(&self, provider_key: &str) -> &CheckoutTransport {
        self.checkout_git_by_provider.get(provider_key).unwrap_or(&self.checkout_git)
    }

    pub fn docker_isolated(&self) -> bool {
        !self.lite && has_isolated_args(&self.docker.args)
    }

    /// Shared configuration can serve one owner, including Settings sign-ins, on all platforms.
    pub fn shared_owner(&self, spec: &str) -> Option<&str> {
        if self.sandbox_allow_unsafe_sharing || !(spec == "ssh" || spec == "local" || spec == "docker" && !self.docker_isolated()) {
            return None;
        }
        self.sandbox_trusted_owner.as_deref()
    }

    pub fn forks_on(&self, spec: &str) -> bool {
        match spec {
            "ssh" => self.ssh_allow_forks || self.sandbox_allow_unsafe_sharing,
            "docker" => self.docker_isolated() || self.sandbox_allow_unsafe_sharing,
            "remote" => true,
            "local" => false,
            _ => false,
        }
    }

    pub fn isolation(&self, spec: &str) -> &'static str {
        match spec {
            "ssh" => "separate working directories only; OS account, processes, network and devices are shared",
            "local" => "separate working directories on the orchestrator machine; OS account, processes, network and devices are shared",
            "docker" if self.docker_isolated() =>
                "separate containers, writable filesystems and bridges; shared engine and kernel; outbound and host access depend on engine and firewall policy",
            "docker" => "trusted-code Docker; custom settings may share host files, devices, namespaces, network or engine access",
            "remote" => "the remote service is responsible for filesystem, process, network and device isolation",
            _ => "unknown isolation",
        }
    }

}

/// Same file and format as the UI. Either process can start first.
fn local_session_secret(db_path: &Path) -> Result<String> {
    let dir = db_path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or_else(|| Path::new("."));
    let path = dir.join(".session-secret");
    let read_or_create = || -> Result<String> {
        let secret = match fs::read_to_string(&path) {
            Ok(secret) => secret,
            Err(e) if e.kind() == ErrorKind::NotFound => {
                fs::create_dir_all(dir)?;
                let mut bytes = [0u8; 32];
                OsRng.try_fill_bytes(&mut bytes).map_err(|_| anyhow::anyhow!("Could not generate a random session secret"))?;
                let mut file = tempfile::Builder::new().prefix(".session-secret-").tempfile_in(dir)?;
                file.write_all(hex::encode(bytes).as_bytes())?;
                // Publish the complete file without overwriting another process's secret.
                if let Err(e) = file.persist_noclobber(&path) {
                    if e.error.kind() != ErrorKind::AlreadyExists {
                        return Err(e.error.into());
                    }
                }
                fs::read_to_string(&path)?
            }
            Err(e) => return Err(e.into()),
        };
        if secret.len() != 64 || !secret.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            bail!("Expected 32 bytes encoded as lowercase hex.");
        }
        Ok(secret)
    };
    read_or_create().with_context(|| format!("Could not load a local session secret from {}. Check the file and directory or set SESSION_SECRET for both processes.", path.display()))
}

fn check_transport(value: &str, local_origin: &str) -> Result<()> {
    let url = reqwest::Url::parse(value)?;
    let origin = url.origin().ascii_serialization();
    if url.username().is_empty() && url.password().is_none() && (url.scheme() == "https" ||
        (url.scheme() == "http" && (loopback_url(value) || origin == local_origin.trim_end_matches('/')))) {
        return Ok(());
    }
    bail!("Worker endpoints need verified HTTPS. For containers on the same host set GESPANN_SAME_HOST_HTTP_ORIGIN to their private HTTP origin.");
}

fn loopback_url(value: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(value) else { return false };
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    let host = url.host_str().unwrap_or("");
    host == "localhost" || host.trim_start_matches('[').trim_end_matches(']')
        .parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

fn ssh_config(get: &dyn Fn(&str) -> String) -> SshConfig {
    let root = get("SANDBOX_ROOT");
    SshConfig {
        host: get("SSH_HOST"),
        port: get("SSH_PORT"),
        key_file: get("SSH_KEY_FILE"),
        key: get("SSH_PRIVATE_KEY").replace("\\n", "\n"),
        known_hosts: get("SSH_KNOWN_HOSTS").replace("\\n", "\n"),
        root: if root.is_empty() { "~/gespann-sandboxes".into() } else { root },
    }
}

fn remote_config(get: &dyn Fn(&str) -> String) -> RemoteConfig {
    RemoteConfig { url: get("SANDBOX_REMOTE_URL").trim().trim_end_matches('/').to_string(), token: get("SANDBOX_REMOTE_TOKEN").trim().to_string() }
}

/// `prefix`: "" for Linux, "MACOS_" for macOS, as the variables are named.
fn check_ssh(ssh: &SshConfig, prefix: &str) -> Result<()> {
    if ssh.host.is_empty() {
        bail!("the ssh sandbox provider needs {prefix}SSH_HOST");
    }
    Ok(())
}

fn check_remote(remote: &RemoteConfig, prefix: &str) -> Result<()> {
    if !(remote.url.starts_with("https://") || remote.url.starts_with("http://")) {
        bail!("the remote sandbox provider needs {prefix}SANDBOX_REMOTE_URL (http or https)");
    }
    if remote.token.len() < 32 {
        bail!("the remote sandbox provider needs {prefix}SANDBOX_REMOTE_TOKEN of at least 32 characters");
    }
    Ok(())
}

fn max_jobs(raw: &str, name: &str) -> Result<Option<u32>> {
    let max = raw.trim();
    if max.is_empty() {
        return Ok(None);
    }
    match max.parse::<u32>() {
        Ok(n) if (1..=999).contains(&n) => Ok(Some(n)),
        _ => bail!("{name} {max} is not a whole number from 1 to 999"),
    }
}

/// `SANDBOX_PROVIDER_BY_USER`: `login=spec` pairs, comma-separated, e.g. `tobi=ssh,ops=docker`.
/// Logins match in any case.
fn by_user(raw: &str) -> Result<Vec<(String, String)>> {
    let mut out: Vec<(String, String)> = Vec::new();
    for pair in raw.split(',').map(str::trim).filter(|p| !p.is_empty()) {
        let Some((login, spec)) = pair.split_once('=') else { bail!("SANDBOX_PROVIDER_BY_USER: {pair} is not login=provider") };
        let (login, spec) = (login.trim().to_lowercase(), spec.trim().to_string());
        if login.is_empty() || !login.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            bail!("SANDBOX_PROVIDER_BY_USER: {login:?} is not a GitHub login");
        }
        if !["docker", "ssh", "remote", "local"].contains(&spec.as_str()) {
            bail!("SANDBOX_PROVIDER_BY_USER: {spec} for {login} is not docker, ssh, remote or local");
        }
        if out.iter().any(|(l, _)| *l == login) {
            bail!("SANDBOX_PROVIDER_BY_USER names {login} twice");
        }
        out.push((login, spec));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(vars: &[(&str, &str)]) -> Result<Config> {
        let dir = tempfile::tempdir()?;
        Config::from(|k| vars.iter().find(|(n, _)| *n == k).map(|(_, v)| v.to_string())
            .or_else(|| (k == "DATA_DIR").then(|| dir.path().display().to_string())))
    }

    #[test]
    fn recipe_and_job_time_limits_have_defaults_and_refuse_nonsense() {
        let plain = cfg(&[]).unwrap();
        assert_eq!(plain.recipe_max_minutes(), 120.0);
        assert_eq!(plain.job_max(), std::time::Duration::from_secs(360 * 60));
        let set = cfg(&[("RECIPE_MAX_MINUTES", "45"), ("JOB_MAX_MINUTES", "90.5")]).unwrap();
        assert_eq!(set.recipe_max_minutes(), 45.0);
        assert_eq!(set.job_max(), std::time::Duration::from_secs(5430));
        for bad in ["0", "-1", "soon", "inf", "NaN"] {
            let err = cfg(&[("RECIPE_MAX_MINUTES", bad)]).unwrap_err().to_string();
            assert!(err.contains("RECIPE_MAX_MINUTES"), "{bad}: {err}");
            let err = cfg(&[("JOB_MAX_MINUTES", bad)]).unwrap_err().to_string();
            assert!(err.contains("JOB_MAX_MINUTES"), "{bad}: {err}");
        }
        assert_eq!(Config::default().recipe_max_minutes(), 120.0, "tests that build a Config keep the defaults");
    }

    #[test]
    fn during_rotation_the_worker_reads_both_secrets() {
        let cfg = Config {
            session_secret: "active".into(),
            previous_session_secret: Some("previous".into()),
            ..Default::default()
        };
        assert_eq!(cfg.open_stored_secret(&crate::codex::seal("active", "new data")).unwrap(), "new data");
        assert_eq!(cfg.open_stored_secret(&crate::codex::seal("previous", "old data")).unwrap(), "old data");
        assert!(cfg.open_stored_secret(&crate::codex::seal("other", "unreadable")).is_err());
    }

    #[test]
    fn local_start_persists_a_private_secret_next_to_the_database() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("db/gespann.sqlite");
        let vars = [("DATABASE_PATH", db.to_str().unwrap())];
        let first = cfg(&vars).unwrap();
        assert_eq!(first.session_secret.len(), 64);
        let persisted = std::fs::read_to_string(db.with_file_name(".session-secret")).unwrap();
        assert!(first.session_secret == persisted);
        assert!(cfg(&vars).unwrap().session_secret == persisted);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(db.with_file_name(".session-secret")).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn remote_ui_or_base_url_requires_a_secret() {
        assert!(cfg(&[("SESSION_SECRET", "dev-only-session-secret")]).is_err());
        assert!(cfg(&[("BASE_URL", "http://127.0.0.1:3000"), ("UI_URL", "http://[::1]:3000")]).is_ok());
        for name in ["BASE_URL", "UI_URL"] {
            let endpoint = (name, "https://gespann.example.com");
            assert!(cfg(&[endpoint]).unwrap_err().to_string().contains("SESSION_SECRET"));
            assert!(cfg(&[endpoint, ("SESSION_SECRET", "short")]).is_err());
            assert!(cfg(&[endpoint, ("SESSION_SECRET", &"x".repeat(40))]).is_ok());
        }
    }

    #[test]
    fn checkout_transport_defaults_and_provider_overrides() {
        let c = cfg(&[
            ("CHECKOUT_GIT_PROXY", "http://proxy.example.test:8080"),
            ("CHECKOUT_GIT_CA_BUNDLE", "/etc/certs/company.pem"),
            ("CHECKOUT_GIT_MIRROR", "https://mirror.example.test/github"),
            ("SSH_CHECKOUT_GIT_PROXY", ""),
            ("SSH_CHECKOUT_GIT_EXTRA_CA_DIR", "/etc/certs/extra"),
            ("MACOS_SSH_CHECKOUT_GIT_PROXY", "https://mac-proxy.example.test"),
        ]).unwrap();
        let docker = c.checkout_transport("linux:docker");
        let ssh = c.checkout_transport("linux:ssh");
        let mac = c.checkout_transport("macos:ssh");
        assert_eq!(docker.proxy.as_deref(), Some("http://proxy.example.test:8080"));
        assert_eq!(ssh.proxy, None);
        assert_eq!(ssh.mirror.as_deref(), Some("https://mirror.example.test/github/"));
        assert_eq!(ssh.extra_ca_dir.as_deref(), Some("/etc/certs/extra"));
        assert_eq!(mac.proxy.as_deref(), Some("https://mac-proxy.example.test:443"));
        assert_eq!(mac.ca_bundle, docker.ca_bundle);
        assert_eq!(mac.extra_ca_dir, None);
    }

    #[test]
    fn checkout_proxy_keeps_the_port_the_operator_wrote() {
        for (raw, stored) in [
            ("http://proxy.example.test:80", "http://proxy.example.test:80"),
            ("http://proxy.example.test:80/", "http://proxy.example.test:80"),
            ("http://proxy.example.test", "http://proxy.example.test:80"),
            ("http://proxy.example.test/", "http://proxy.example.test:80"),
            ("http://proxy.example.test:8080", "http://proxy.example.test:8080"),
            ("https://proxy.example.test:443", "https://proxy.example.test:443"),
            ("https://proxy.example.test", "https://proxy.example.test:443"),
            ("https://proxy.example.test:8443/", "https://proxy.example.test:8443"),
            ("HTTP://Proxy.Example.Test:3128", "http://proxy.example.test:3128"),
            ("http://10.0.0.5:80", "http://10.0.0.5:80"),
            ("http://[::1]:80", "http://[::1]:80"),
            ("http://[2001:db8::1]", "http://[2001:db8::1]:80"),
            ("https://[2001:db8::1]:3129/", "https://[2001:db8::1]:3129"),
        ] {
            let c = cfg(&[("CHECKOUT_GIT_PROXY", raw)]).unwrap();
            assert_eq!(c.checkout_transport("linux:docker").proxy.as_deref(), Some(stored), "{raw}");
        }
        for bad in ["http://user:secret@proxy.example.test:80", "http://user@proxy.example.test/", "socks5://proxy.example.test:1080", "http://proxy.example.test:80/path"] {
            let e = cfg(&[("CHECKOUT_GIT_PROXY", bad)]).unwrap_err().to_string();
            assert!(e.contains("CHECKOUT_GIT_PROXY") && !e.contains("secret"), "{e}");
        }
    }

    #[test]
    fn checkout_mirrors_require_https_or_explicit_loopback_http() {
        for bad in [
            "file:///tmp/mirror", "ssh://mirror.example.test/git", "ext::mirror",
            "http://mirror.example.test/git", "http://127.0.0.1.example.test",
            "https://user:secret@mirror.example.test", "https://mirror.example.test/?q=1",
            "https://mirror.example.test/#fragment", "https://mirror.example.test/a=b",
            "https://",
        ] {
            let e = cfg(&[("REMOTE_CHECKOUT_GIT_MIRROR", bad), ("CHECKOUT_GIT_ALLOW_HTTP_LOOPBACK", "1")]).unwrap_err();
            assert!(e.to_string().contains("REMOTE_CHECKOUT_GIT_MIRROR"));
            assert!(!e.to_string().contains(bad));
        }
        for url in ["http://127.0.0.1:8080/git", "http://localhost/git", "http://[::1]/git"] {
            assert!(cfg(&[("CHECKOUT_GIT_MIRROR", url)]).is_err());
            assert!(cfg(&[("CHECKOUT_GIT_MIRROR", url), ("CHECKOUT_GIT_ALLOW_HTTP_LOOPBACK", "1")]).is_ok());
        }
        assert!(cfg(&[("CHECKOUT_GIT_PROXY", "https://user:secret@proxy.example.test")]).is_err());
        assert!(cfg(&[("CHECKOUT_GIT_CA_BUNDLE", "./checkout/certs.pem")]).is_err());
        assert!(cfg(&[("CHECKOUT_GIT_EXTRA_CA_DIR", "./checkout/certs")]).is_err());
    }

    #[test]
    fn plaintext_is_limited_to_loopback_or_the_named_same_host_origin() {
        assert!(check_transport("http://remote.example/jobs", "").is_err());
        assert!(check_transport("http://remote.example/jobs", "http://private:3000").is_err());
        assert!(check_transport("http://private:3000/jobs", "http://private:3000").is_ok());
        assert!(check_transport("https://remote.example/jobs", "").is_ok());
    }

    #[test]
    fn providers_by_user() {
        let token = "t".repeat(32);
        let c = cfg(&[("SANDBOX_PROVIDER", "remote"), ("GESPANN_SAME_HOST_HTTP_ORIGIN", "http://app:3000"), ("SANDBOX_REMOTE_URL", "http://app:3000/sandboxes/"), ("SANDBOX_REMOTE_TOKEN", &token), ("SANDBOX_PROVIDER_BY_USER", " TobiasosDev=ssh , ops=ssh"), ("SANDBOX_ALLOW_UNSAFE_SHARING", "1"), ("SSH_HOST", "ci@ci")]).unwrap();
        assert_eq!(c.sandbox_provider, "remote");
        assert_eq!(c.sandbox_provider_by_user, vec![("tobiasosdev".to_string(), "ssh".to_string()), ("ops".to_string(), "ssh".to_string())]);
        assert_eq!(c.remote.url, "http://app:3000/sandboxes");
    }

    #[test]
    fn each_used_provider_needs_its_settings() {
        let e = cfg(&[("SANDBOX_PROVIDER", "remote"), ("SANDBOX_REMOTE_URL", "http://x"), ("SANDBOX_REMOTE_TOKEN", &"t".repeat(32)), ("SANDBOX_PROVIDER_BY_USER", "tobi=ssh")]).unwrap_err();
        assert!(e.to_string().contains("SSH_HOST"), "{e}");
        let e = cfg(&[("SANDBOX_PROVIDER", "ssh"), ("SSH_HOST", "ci@ci"), ("SANDBOX_PROVIDER_BY_USER", "ops=remote")]).unwrap_err();
        assert!(e.to_string().contains("SANDBOX_REMOTE_URL"), "{e}");
        let e = cfg(&[("SANDBOX_PROVIDER", "remote"), ("SANDBOX_REMOTE_URL", "http://x"), ("SANDBOX_REMOTE_TOKEN", "short")]).unwrap_err();
        assert!(e.to_string().contains("SANDBOX_REMOTE_TOKEN"), "{e}");
        assert!(cfg(&[("SANDBOX_PROVIDER_BY_USER", "tobi=boat")]).is_err());
        assert!(cfg(&[("SANDBOX_PROVIDER_BY_USER", "tobi=ssh,TOBI=ssh"), ("SSH_HOST", "h")]).is_err());
        assert!(cfg(&[("SANDBOX_PROVIDER_BY_USER", "tobi")]).is_err());
    }

    #[test]
    fn macos_sandboxes_read_their_own_variables() {
        let token = "m".repeat(32);
        let c = cfg(&[("SANDBOX_PROVIDER", "ssh"), ("SSH_HOST", "ci@linux"), ("SANDBOX_TRUSTED_OWNER", "ops"), ("SANDBOX_PROVIDER_MACOS", "remote"), ("GESPANN_SAME_HOST_HTTP_ORIGIN", "http://app:3000"), ("MACOS_SANDBOX_REMOTE_URL", "http://app:3000/macs/"), ("MACOS_SANDBOX_REMOTE_TOKEN", &token), ("MACOS_MAX_PARALLEL_JOBS", "3")]).unwrap();
        assert_eq!(c.ssh.host, "ci@linux");
        assert_eq!(c.macos.provider, "remote");
        assert_eq!(c.macos.remote.url, "http://app:3000/macs");
        assert_eq!(c.macos.max_parallel, Some(3));
        assert!(c.remote.url.is_empty(), "Linux keeps its own settings");
        let c = cfg(&[("SANDBOX_PROVIDER_MACOS", "ssh"), ("MACOS_SSH_HOST", "me@mac-mini"), ("SANDBOX_TRUSTED_OWNER", "ops")]).unwrap();
        assert_eq!((c.macos.ssh.host.as_str(), c.macos.ssh.root.as_str()), ("me@mac-mini", "~/gespann-sandboxes"));
        assert_eq!(c.sandbox_provider, "", "a macOS provider alone is fine");
    }

    #[test]
    fn a_macos_provider_needs_its_settings() {
        let e = cfg(&[("SANDBOX_PROVIDER_MACOS", "ssh"), ("SSH_HOST", "ci@linux")]).unwrap_err();
        assert!(e.to_string().contains("MACOS_SSH_HOST"), "{e}");
        let e = cfg(&[("SANDBOX_PROVIDER_MACOS", "remote"), ("MACOS_SANDBOX_REMOTE_URL", "http://x"), ("MACOS_SANDBOX_REMOTE_TOKEN", "short")]).unwrap_err();
        assert!(e.to_string().contains("MACOS_SANDBOX_REMOTE_TOKEN"), "{e}");
        let e = cfg(&[("SANDBOX_PROVIDER_MACOS", "docker")]).unwrap_err();
        assert!(e.to_string().contains("not ssh or remote"), "{e}");
        assert!(cfg(&[("SANDBOX_PROVIDER_MACOS", "ssh"), ("MACOS_SSH_HOST", "h"), ("MACOS_MAX_PARALLEL_JOBS", "0")]).is_err());
    }

    #[test]
    fn fork_prs_run_only_where_projects_are_kept_apart_unless_the_operator_allows_ssh() {
        let c = cfg(&[("SANDBOX_PROVIDER", "ssh"), ("SSH_HOST", "ci@ci"), ("SANDBOX_TRUSTED_OWNER", "ops")]).unwrap();
        assert!(!c.forks_on("ssh"), "one shared user for every project");
        assert!(c.forks_on("docker") && c.forks_on("remote"));
        let c = cfg(&[("SANDBOX_PROVIDER", "ssh"), ("SSH_HOST", "ci@ci"), ("SANDBOX_TRUSTED_OWNER", "ops"), ("SSH_ALLOW_FORKS", "1")]).unwrap();
        assert!(c.forks_on("ssh"));
        assert!(!cfg(&[("SSH_ALLOW_FORKS", "no")]).unwrap().forks_on("ssh"));
    }

    #[test]
    fn shared_ssh_requires_a_single_trusted_owner() {
        assert!(cfg(&[("SANDBOX_PROVIDER", "ssh"), ("SSH_HOST", "ci@example.test")]).is_err());
        assert!(cfg(&[("SANDBOX_PROVIDER_MACOS", "ssh"), ("MACOS_SSH_HOST", "ci@example.test")]).is_err());
    }

    #[test]
    fn privileged_docker_requires_a_trust_boundary() {
        let vars = [("SANDBOX_PROVIDER", "docker"), ("SANDBOX_IMAGE", "sandbox"), ("SANDBOX_DOCKER_ARGS", "--privileged")];
        assert!(cfg(&vars).is_err());
        let mut lite = vars.to_vec();
        lite.push(("LITE", "1"));
        assert!(!cfg(&lite).unwrap().forks_on("docker"));
    }

    #[test]
    fn custom_docker_options_require_a_trusted_owner_and_disable_forks() {
        for args in ["--privileged=true", "--pid=host", "--network host", "--future-option", "--mount type=tmpfs,destination=/cache", "-v named:/cache"] {
            let vars = [("SANDBOX_PROVIDER", "docker"), ("SANDBOX_IMAGE", "sandbox"), ("SANDBOX_DOCKER_ARGS", args)];
            assert!(cfg(&vars).is_err(), "{args}");
            let mut trusted = vars.to_vec();
            trusted.push(("SANDBOX_TRUSTED_OWNER", "Alice"));
            let c = cfg(&trusted).unwrap();
            assert_eq!(c.shared_owner("docker"), Some("alice"), "{args}");
            assert!(!c.forks_on("docker"), "{args}");
            trusted.push(("SANDBOX_ALLOW_UNSAFE_SHARING", "1"));
            let c = cfg(&trusted).unwrap();
            assert!(c.forks_on("docker") && c.shared_owner("docker").is_none(), "{args}");
        }
        let c = cfg(&[("SANDBOX_DOCKER_ARGS", "--cpus 4 --memory=8g -e 'DISPLAY=:99'")]).unwrap();
        assert!(c.forks_on("docker"));
        assert_eq!(c.shared_owner("docker"), None);
    }

    #[test]
    fn one_ssh_account_cannot_be_routed_to_two_named_owners() {
        let vars = [("SSH_HOST", "ci@example.test"), ("SANDBOX_PROVIDER_BY_USER", "alice=ssh,bob=ssh"), ("SSH_ALLOW_FORKS", "1")];
        assert!(cfg(&vars).is_err(), "the SSH fork override does not also allow a second owner");
        let c = cfg(&[("SSH_HOST", "ci@example.test"), ("SANDBOX_PROVIDER_BY_USER", "alice=ssh")]).unwrap();
        assert_eq!(c.shared_owner("ssh"), Some("alice"));
    }

    #[test]
    fn codex_endpoint_from_env() {
        assert!(cfg(&[]).unwrap().codex_api.is_none(), "the ChatGPT sign-in by default");
        assert!(cfg(&[("CODEX_BASE_URL", "https://llm.example.com/v1")]).unwrap().codex_api.is_none(), "lite only");
        let api = cfg(&[("LITE", "1"), ("CODEX_BASE_URL", "http://host.docker.internal:11434/v1/"), ("CODEX_API_KEY", "sk-1"), ("CODEX_MODEL", " ")]).unwrap().codex_api.unwrap();
        assert_eq!((api.base_url.as_str(), api.key.as_deref(), api.model.as_deref()), ("http://host.docker.internal:11434/v1", Some("sk-1"), None));
        assert!(!format!("{api:?}").contains("sk-1"), "the key stays out of logs");
        for bad in ["llm.local/v1", "http://a\"b", "https://a b"] {
            assert!(cfg(&[("LITE", "1"), ("CODEX_BASE_URL", bad)]).is_err(), "{bad}");
        }
    }

    #[test]
    fn lite_requires_the_operator_to_enable_the_model_relay() {
        let vars = [("LITE", "1"), ("CODEX_BASE_URL", "http://127.0.0.1:8080/v1"), ("CODEX_API_KEY", "GESPANN_FIXTURE_ENDPOINT")];
        let off = cfg(&vars).unwrap();
        assert_eq!(off.model_relay_port, 0);
        assert!(crate::model_relay::address(&off, "docker").is_none());
        assert_eq!(off.codex_api.unwrap().key.as_deref(), Some("GESPANN_FIXTURE_ENDPOINT"));
        let port = cfg(&[vars.as_slice(), &[("MODEL_RELAY_PORT", "4741")]].concat()).unwrap();
        assert_eq!(port.model_relay_port, 4741);
        let url = cfg(&[vars.as_slice(), &[("MODEL_RELAY_URL", "https://relay.example")]].concat()).unwrap();
        assert_eq!(url.model_relay_port, 3741);
        assert_eq!(crate::model_relay::address(&url, "docker").as_deref(), Some("https://relay.example"));
    }

    #[test]
    fn addresses_show_only_scheme_host_and_port() {
        assert_eq!(shown_address("http://user:hunter2@llm.example.com:8080/v1/secret-path?key=abc#x"), "http://llm.example.com:8080");
        assert_eq!(shown_address("https://llm.example.com/v1"), "https://llm.example.com");
        let bad = cfg(&[("LITE", "1"), ("CODEX_BASE_URL", "https://user:hunter2@llm.example.com/v1?key=a b")]).expect_err("refused");
        assert!(!format!("{bad:#}").contains("hunter2") && !format!("{bad:#}").contains("key="), "{bad:#}");
        // Credentials in the endpoint's address would go into the sandbox with the address.
        for bad in ["https://user:hunter2@llm.example.com/v1", "https://hunter2@llm.example.com/v1", "http://:hunter2@127.0.0.1:8080"] {
            let err = cfg(&[("LITE", "1"), ("CODEX_BASE_URL", bad)]).expect_err("refused");
            assert!(!format!("{err:#}").contains("hunter2") && format!("{err:#}").contains("CODEX_API_KEY"), "{err:#}");
        }
        assert!(cfg(&[("LITE", "1"), ("CODEX_BASE_URL", "http://127.0.0.1:8080/v1")]).is_ok(), "a plain address stays fine");
        let bad = cfg(&[("MODEL_RELAY_URL", "not a url hunter2")]).expect_err("refused");
        assert!(!format!("{bad:#}").contains("hunter2"), "{bad:#}");
    }

    #[test]
    fn local_provider_requires_sandbox_root_is_shared_and_never_tests_forks() {
        let e = cfg(&[("SANDBOX_PROVIDER", "local"), ("LITE", "1")]).unwrap_err();
        assert!(e.to_string().contains("SANDBOX_ROOT"), "{e}");
        assert!(cfg(&[("SANDBOX_PROVIDER", "local"), ("SANDBOX_ROOT", "/tmp/sbx")]).is_err(), "needs trusted owner outside lite");
        assert!(cfg(&[("SANDBOX_PROVIDER_MACOS", "local"), ("SANDBOX_ROOT", "/tmp/sbx"), ("SANDBOX_TRUSTED_OWNER", "ops")]).is_err(), "Linux only");

        let lite = cfg(&[("SANDBOX_PROVIDER", "local"), ("SANDBOX_ROOT", "/tmp/sbx"), ("LITE", "1")]).unwrap();
        assert_eq!(lite.local_root, "/tmp/sbx");
        assert_eq!(lite.shared_owner("local"), Some("local"));
        assert!(!lite.forks_on("local"));

        let unsafe_cfg = cfg(&[
            ("SANDBOX_PROVIDER", "local"),
            ("SANDBOX_ROOT", "/tmp/sbx"),
            ("SANDBOX_ALLOW_UNSAFE_SHARING", "1"),
            ("SSH_ALLOW_FORKS", "1"),
        ]).unwrap();
        assert!(!unsafe_cfg.forks_on("local"), "local never tests forks");
    }
}
