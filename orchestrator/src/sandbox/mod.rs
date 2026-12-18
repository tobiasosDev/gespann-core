//! Where PR code runs: one directory (SSH) or container (Docker) per project sandbox, kept between jobs.
//! The shell scripts stay byte-compatible with the former TypeScript worker's, so sandboxes it made keep working.

use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use async_trait::async_trait;
use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};

use crate::config::Config;

pub mod docker;
pub mod pool;
pub mod remote;
pub mod scripts;
pub mod shell;
pub mod ssh;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CommandResult {
    /// None when the command timed out.
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProcState {
    Running,
    Exited,
    /// No exit file and no live pid: the process died without finishing (a reboot).
    Lost,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessStatus {
    pub state: ProcState,
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Purpose {
    /// Builds and runs the app.
    Project,
    /// Only runs `codex login`.
    Login,
}

/// What a project's sandboxes run on: Linux (web apps, servers) or macOS (iOS apps, which
/// only build with Xcode). Each has its own providers (`SANDBOX_PROVIDER`, `SANDBOX_PROVIDER_MACOS`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum Platform {
    #[default]
    Linux,
    Macos,
}

impl Platform {
    /// The project's stored `platform`; anything else (an older database without it) is Linux.
    pub fn parse(s: &str) -> Platform {
        if s.trim().eq_ignore_ascii_case("macos") {
            Platform::Macos
        } else {
            Platform::Linux
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Platform::Linux => "linux",
            Platform::Macos => "macos",
        }
    }
    /// For users: "Linux", "macOS".
    pub fn name(self) -> &'static str {
        match self {
            Platform::Linux => "Linux",
            Platform::Macos => "macOS",
        }
    }
}

#[derive(Debug, Clone)]
pub struct CreateOpts {
    pub name: String,
    pub purpose: Purpose,
    pub labels: Vec<(String, String)>,
    pub ttl_seconds: Option<u64>,
}

/// Where sandboxes reach the worker's model relay: `host` in their address, `bind` the worker's listener.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayRoute {
    pub host: String,
    pub bind: std::net::IpAddr,
}

/// A sandbox provider: Docker, SSH, or a sandbox service over HTTP (`remote`).
/// Recovery of a quarantined directory on a shared host.
#[derive(Clone, Copy)]
pub enum SharedCleanup {
    Record,
    Terminate,
    Verify,
}

#[async_trait]
pub trait Sandboxes: Send + Sync {
    /// "ssh", "docker" or the sandbox service's own name, for logs.
    fn kind(&self) -> &str;
    /// What the model relay's configuration is decided for (`model_relay::address`): the provider's type as
    /// the operator configured it ("docker", "ssh", "remote"), never a name the provider reports itself. A
    /// sandbox service that calls itself "docker" is not this worker's Docker engine.
    fn relay_kind(&self) -> &str {
        self.kind()
    }
    /// The new sandbox's id (SSH: its absolute directory; Docker: the container name).
    async fn create(&self, opts: CreateOpts) -> Result<String>;
    /// Whether this provider can recover an allocation after a create reply is lost.
    fn recoverable_creates(&self) -> bool {
        false
    }
    /// Creates or retrieves the sandbox with this caller-selected allocation key when supported.
    async fn create_as(&self, _key: &str, opts: CreateOpts) -> Result<String> {
        self.create(opts).await
    }
    /// Looks up an allocation without starting or creating a sandbox.
    async fn find_create(&self, _key: &str) -> Result<Option<String>> {
        Ok(None)
    }
    /// False only when the sandbox is gone for good. Other failures are errors.
    async fn exists(&self, id: &str) -> Result<bool>;
    /// Lite pins an image ID. A new job only reuses a container with that image.
    async fn matches_image(&self, _id: &str) -> Result<bool> {
        Ok(true)
    }
    fn home(&self, id: &str) -> String;
    /// Starts or resumes the sandbox (SSH: its own Xvfb screen) and waits until it runs commands.
    async fn ensure_running(&self, id: &str) -> Result<()>;
    async fn keep_alive(&self, id: &str) -> Result<()>;
    async fn stop(&self, id: &str) -> Result<()>;
    /// Stops the sandbox immediately rather than keeping it warm-idle, when the provider supports
    /// warm-idle stops. Providers without warm-idle stops just call `stop`.
    async fn stop_immediately(&self, id: &str) -> Result<()> {
        self.stop(id).await
    }
    async fn remove(&self, id: &str) -> Result<()>;
    async fn reconcile_shared_host(&self, _id: &str, _run: Option<&str>, _phase: SharedCleanup) -> Result<()> {
        anyhow::bail!("the provider cannot verify cleanup on a shared host")
    }
    async fn exec(&self, id: &str, command: &str, timeout_secs: u64) -> Result<CommandResult>;
    /// Starts a command in the background (nohup + setsid, survives the orchestrator) and returns its handle.
    async fn start(&self, id: &str, command: &str) -> Result<u64>;
    /// True when repeating a caller-selected handle cannot launch another process.
    fn recoverable_process_starts(&self) -> bool {
        false
    }
    /// A durable receipt confirms that the provider accepted the start. Local providers
    /// can omit the lookup because their start_as implementation checks the handle itself.
    async fn find_process_start(&self, _id: &str, _handle: u64) -> Result<bool> {
        Ok(false)
    }
    /// Starts `command` under a handle the caller chose and stored first, and does nothing when that
    /// handle already started: a takeover after the orchestrator stopped while the provider answered
    /// must not start a second tester. Returns the handle. Providers that pick their own handles start
    /// a new process.
    async fn start_as(&self, id: &str, handle: u64, command: &str) -> Result<u64> {
        let _ = handle;
        self.start(id, command).await
    }
    async fn status(&self, id: &str, pid: u64, tail_bytes: usize) -> Result<ProcessStatus>;
    async fn kill(&self, id: &str, pid: u64) -> Result<()>;
    /// The file's text, or None when it does not exist.
    async fn read_file(&self, id: &str, path: &str) -> Result<Option<String>>;
    async fn write_file(&self, id: &str, path: &str, content: &[u8]) -> Result<()>;
    async fn download(&self, id: &str, path: &str) -> Result<Vec<u8>>;
    /// Checks reachability without asking for the machine's size.
    /// Remote providers have already checked their connection when reading /info.
    async fn check_connection(&self) -> Result<()> {
        Ok(())
    }
    /// How this provider's sandboxes reach a relay on the worker's own machine, found at start; None: they
    /// cannot, and only `MODEL_RELAY_URL` relays them.
    async fn relay_route(&self) -> Result<Option<RelayRoute>> {
        Ok(None)
    }
    /// CPUs and memory in GB of the machine sandboxes run on, when the provider can tell.
    async fn capacity(&self) -> Result<Option<(u32, f64)>>;
    /// Records the sandbox's screen to an mp4 at `file`; an error says why there is no recording.
    async fn start_recording(&self, id: &str, file: &str) -> Result<()>;
    async fn stop_recording(&self, id: &str) -> Result<()>;
    /// Remote providers may lack a first-frame timestamp. Sample their clock around recording.
    async fn mark_recording_time(&self, _id: &str, _path: &str) {}
    /// A provider's script that runs before every job, after gespann is installed.
    fn job_script(&self, _home: &str) -> Option<String> {
        None
    }
    /// How to drive this sandbox's browser, for the prompts.
    fn tester_note(&self) -> Option<String> {
        None
    }
    /// The configured SSH destination, for cleanup identity and operator logs only.
    fn ssh_target(&self) -> Option<String> {
        None
    }
    /// `text` as users may read it in a job log, a run's error or Settings: without the provider's
    /// internals (an SSH host's address, its directories). The orchestrator's own log keeps them.
    fn public(&self, text: &str) -> String {
        text.to_string()
    }
    /// How many jobs the provider itself allows at once (a sandbox service's quota), when it says.
    fn max_jobs(&self) -> Option<u32> {
        None
    }
    /// How many pooled non-fork project sandboxes this provider may retain between jobs.
    /// Defaults to 1 (the primary slot only).
    fn retained_project_slots(&self) -> usize {
        1
    }
    /// Background processes are polled no more often than this; a sandbox service with many jobs
    /// asks for fewer calls.
    fn min_poll(&self) -> Duration {
        Duration::ZERO
    }
}

/// Generated by the orchestrator, never an arbitrary name from repository content.
pub(crate) fn check_create_key(key: &str) -> Result<()> {
    anyhow::ensure!(key.strip_prefix("gsp-").is_some_and(|key| key.len() == 32 && key.bytes().all(|b| b.is_ascii_hexdigit())), "invalid sandbox create key");
    Ok(())
}

/// A fresh handle for a background command, as the TypeScript `start` makes them (`Date.now() * 100 + n`).
pub fn new_handle() -> u64 {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let now = chrono::Utc::now().timestamp_millis() as u64;
    now * 100 + SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed) % 100
}

/// The provider one spec names (`docker`, `ssh` or `remote`) for this platform; None for "" (none).
/// Linux providers read the plain variables, the macOS one the `MACOS_` ones (`Config::macos`).
pub async fn from_spec(cfg: &Config, platform: Platform, spec: &str) -> Result<Option<Arc<dyn Sandboxes>>> {
    let (ssh, remote, dir) = match platform {
        Platform::Linux => (&cfg.ssh, &cfg.remote, "ssh"),
        Platform::Macos => (&cfg.macos.ssh, &cfg.macos.remote, "ssh-macos"),
    };
    match spec {
        "docker" if platform == Platform::Linux => {
            let docker = docker::Docker::new(cfg.docker.clone()).with_lite_checks(cfg.lite);
            Ok(Some(Arc::new(if cfg.docker_isolated() { docker } else { docker.trusted_code() })))
        }
        "ssh" => Ok(Some(Arc::new(ssh::Ssh::new(ssh_options(&cfg.data_dir, dir, ssh)?)))),
        "remote" => Ok(Some(Arc::new(remote::Remote::connect(&remote.url, &remote.token).await?.with_signing_secret(&cfg.session_secret)))),
        _ => Ok(None),
    }
}

/// Writes the key and known_hosts under DATA_DIR/`dir`.
fn ssh_options(data_dir: &str, dir: &str, s: &crate::config::SshConfig) -> Result<ssh::SshOptions> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    let dir = std::path::Path::new(data_dir).join(dir);
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&dir).with_context(|| format!("could not create {}", dir.display()))?;
    let with_newline = |t: &str| if t.ends_with('\n') { t.to_string() } else { format!("{t}\n") };
    let write = |path: &std::path::Path, text: &str| -> Result<()> {
        std::fs::write(path, with_newline(text)).with_context(|| format!("could not write {}", path.display()))?;
        // ssh refuses a key others can read, also when the file was there before with looser rights.
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
        Ok(())
    };
    let mut key_file = s.key_file.clone();
    if !s.key.is_empty() {
        let path = dir.join("id");
        write(&path, &s.key)?;
        key_file = path.to_string_lossy().into_owned();
    }
    // With SSH_KNOWN_HOSTS the host key is checked strictly; otherwise the first key seen is pinned here.
    let known_hosts = dir.join(if s.known_hosts.is_empty() { "known_hosts" } else { "known_hosts.pinned" });
    if !s.known_hosts.is_empty() {
        write(&known_hosts, &s.known_hosts)?;
    }
    Ok(ssh::SshOptions {
        host: s.host.clone(),
        port: s.port.clone(),
        key_file,
        known_hosts_file: known_hosts.to_string_lossy().into_owned(),
        strict_host_keys: !s.known_hosts.is_empty(),
        root: s.root.clone(),
        control_dir: control_dir()?,
    })
}

/// A fresh directory for ssh's connection sockets, as `mkdtemp("/tmp/gsp-")`. Unix socket paths are
/// limited to about 104 bytes (macOS's temp dir alone takes half), so /tmp.
fn control_dir() -> Result<String> {
    use rand::Rng;
    use std::os::unix::fs::DirBuilderExt;
    for _ in 0..100 {
        let tag: String = rand::thread_rng().sample_iter(&rand::distributions::Alphanumeric).take(6).map(char::from).collect();
        let path = format!("/tmp/gsp-{tag}");
        match std::fs::DirBuilder::new().mode(0o700).create(&path) {
            Ok(()) => return Ok(path),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e).with_context(|| format!("could not create {path}")),
        }
    }
    anyhow::bail!("could not create a directory for ssh's connection sockets under /tmp")
}

/// What a long background command ended with.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LongResult {
    pub exit_code: Option<i32>,
    /// stdout, then stderr after a newline when there is any (as `runLong` in TypeScript).
    pub tail: String,
    pub timed_out: bool,
}

pub type Tick<'a> = &'a (dyn Fn(String) -> BoxFuture<'a, ()> + Send + Sync);

pub struct WaitOpts<'a> {
    /// Kill the process and answer timed_out once this passes.
    pub deadline: chrono::DateTime<chrono::Utc>,
    /// Checked every poll; true kills the process and answers timed_out.
    pub cancelled: &'a (dyn Fn() -> bool + Send + Sync),
    /// Called with the output tail after every poll.
    pub on_tick: Option<Tick<'a>>,
    /// Default 2 s.
    pub poll: Duration,
    /// True for an output tail that already holds the command's result: the wait ends there although the
    /// process still runs (it is left alone, never killed: what it started may be the copy itself).
    pub done: Option<Done<'a>>,
}

/// See `WaitOpts::done`.
pub type Done<'a> = &'a (dyn Fn(&str) -> bool + Send + Sync);

/// Waits for a background command started earlier (possibly by an orchestrator before a restart), as
/// the loop of `runLong` does: poll, tick, keep the sandbox alive every 10 minutes, kill on deadline
/// or cancel. A `Lost` process ends like an exited one with no exit code.
pub async fn wait_long(sb: &dyn Sandboxes, id: &str, pid: u64, opts: WaitOpts<'_>) -> Result<LongResult> {
    let remaining = (opts.deadline - chrono::Utc::now()).to_std().unwrap_or_default();
    let mut tail = String::new();
    tokio::select! {
        biased;
        _ = until_cancelled(opts.cancelled) => {},
        _ = tokio::time::sleep(remaining) => {},
        result = poll_long(sb, id, pid, &opts, &mut tail) => return result,
    }
    // A process stop has its own budget, independent of its expired deadline.
    tokio::time::timeout(CLEANUP_TIMEOUT, sb.kill(id, pid)).await
        .context("Could not confirm the process stopped within 5 seconds")??;
    Ok(LongResult { exit_code: None, tail, timed_out: true })
}

/// How long a cancelled job waits for a process kill or a sandbox stop to be confirmed.
pub(crate) const CLEANUP_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) async fn until_cancelled(cancelled: &(dyn Fn() -> bool + Send + Sync)) {
    while !cancelled() {
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

async fn poll_long(sb: &dyn Sandboxes, id: &str, pid: u64, opts: &WaitOpts<'_>, tail: &mut String) -> Result<LongResult> {
    let mut last_alive = Instant::now();
    let mut failing_since: Option<Instant> = None;
    // A short command may have finished by the time its start is acknowledged.
    // Read at the provider's minimum, then back off up to the configured interval.
    let mut wait = sb.min_poll();
    let poll = if opts.poll.is_zero() { Duration::from_secs(2) } else { opts.poll }.max(wait);
    loop {
        if !wait.is_zero() {
            tokio::time::sleep(wait).await;
        }
        wait = wait.saturating_mul(2).max(FIRST_RETRY).min(poll);
        let status_budget = failing_since.map_or(STATUS_GRACE, |since| STATUS_GRACE.saturating_sub(since.elapsed()));
        let status = tokio::time::timeout(status_budget.min(Duration::from_secs(30)), sb.status(id, pid, 16_000)).await
            .context("The sandbox did not answer the process status request").and_then(|result| result);
        match status {
            Ok(s) => {
                failing_since = None;
                *tail = if s.stderr.is_empty() { s.stdout } else { format!("{}\n{}", s.stdout, s.stderr) };
                if let Some(tick) = opts.on_tick {
                    tick(tail.clone()).await;
                }
                if s.state != ProcState::Running {
                    return Ok(LongResult { exit_code: s.exit_code, tail: tail.clone(), timed_out: false });
                }
                if opts.done.is_some_and(|done| done(tail)) {
                    return Ok(LongResult { exit_code: None, tail: tail.clone(), timed_out: false });
                }
            }
            // An ssh hiccup must not end a test that runs on: the process keeps going on the machine.
            Err(e) => {
                if e.is::<remote::PermanentStatus>() {
                    return Err(e);
                }
                let since = *failing_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= STATUS_GRACE {
                    return Err(e);
                }
            }
        }
        if last_alive.elapsed() > KEEP_ALIVE {
            sb.keep_alive(id).await?;
            last_alive = Instant::now();
        }
    }
}

/// The first delay after an immediate status check.
const FIRST_RETRY: Duration = Duration::from_millis(25);

/// How long `status` may keep failing before `wait_long` gives up.
const STATUS_GRACE: Duration = Duration::from_secs(5 * 60);
const KEEP_ALIVE: Duration = Duration::from_secs(10 * 60);

/// Starts `command` and waits for it (`runLong`), for steps that need no journal.
pub async fn run_long(sb: &dyn Sandboxes, id: &str, command: &str, opts: WaitOpts<'_>) -> Result<LongResult> {
    if (opts.cancelled)() {
        return Ok(LongResult { exit_code: None, tail: String::new(), timed_out: true });
    }
    let pid = sb.start(id, command).await?;
    wait_long(sb, id, pid, opts).await
}
