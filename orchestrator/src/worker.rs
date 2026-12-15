//! The queue loop: claims jobs up to the parallel limit, beats for the ones it runs, takes over jobs
//! whose orchestrator stopped beating, runs pending Codex sign-ins, delivers the outbox, publishes
//! `settings.orchestrator`, and drains on shutdown.

use std::collections::{HashMap, HashSet};
use std::fs::{File, TryLockError};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::Context as _;
use futures::stream::{FuturesUnordered, StreamExt};
use tokio::task::{Id, JoinSet};

use crate::sandbox::{Platform, Sandboxes};
use crate::Ctx;

/// A running job whose orchestrator has not beaten for this long is taken over.
pub const STALE_SECS: i64 = 60;
/// A job taken over this often (a crash loop) fails instead of starting again.
pub const MAX_TAKEOVERS: i64 = 10;

/// What one job takes on the sandbox host at its peak: a Docker build of the app, the running copy, Codex and a browser.
const PER_JOB_CPUS: u32 = 4;
const PER_JOB_MEMORY_GB: f64 = 8.0;
/// Without a reading of the host.
const DEFAULT_PARALLEL: u32 = 2;

const TICK: Duration = Duration::from_secs(2);
const PUBLISH_EVERY: Duration = Duration::from_secs(10);
const OUTBOX_EVERY: Duration = Duration::from_secs(5);
const OUTBOX_TIMEOUT: Duration = Duration::from_secs(10);
const OUTBOX_PARALLEL: u32 = 8;

pub struct Parallel {
    pub jobs: u32,
    /// For the log and Settings → Sandboxes.
    pub why: String,
}

/// `jobsFor`: jobs that fit a host of this size; at least one.
pub fn jobs_for(cpus: u32, memory_gb: f64) -> u32 {
    let by_cpu = cpus / PER_JOB_CPUS;
    let by_mem = (memory_gb / PER_JOB_MEMORY_GB).floor().max(0.0) as u32;
    by_cpu.min(by_mem).max(1)
}

/// How many jobs one provider runs at once: MAX_PARALLEL_JOBS, else what a sandbox service allows,
/// else 4 CPUs and 8 GB per job of the host, else 2.
pub async fn parallel_jobs(max_parallel: Option<u32>, sb: &dyn Sandboxes) -> Parallel {
    let quota = sb.max_jobs();
    let capacity = if max_parallel.is_some() || quota.is_some() { Ok(None) } else { sb.capacity().await };
    parallel_from_capacity(max_parallel, quota, capacity)
}

pub(crate) fn parallel_from_capacity(max_parallel: Option<u32>, quota: Option<u32>, capacity: anyhow::Result<Option<(u32, f64)>>) -> Parallel {
    if let Some(max) = max_parallel {
        return Parallel { jobs: max, why: "MAX_PARALLEL_JOBS".into() };
    }
    if let Some(n) = quota {
        return Parallel { jobs: n.max(1), why: format!("the sandbox service allows {n} at once") };
    }
    match capacity {
        Ok(None) => Parallel { jobs: DEFAULT_PARALLEL, why: "default: the sandbox provider does not report its size".into() },
        Ok(Some((cpus, mem))) if cpus > 0 && mem > 0.0 => Parallel {
            jobs: jobs_for(cpus, mem),
            why: format!("{cpus} CPUs and {} GB on the sandbox host, {PER_JOB_CPUS} CPUs and {PER_JOB_MEMORY_GB} GB per job", mem.round() as i64),
        },
        Ok(Some((cpus, mem))) => default_because(&format!("it reported {cpus} CPUs and {mem} GB")),
        Err(e) => default_because(&format!("{e:#}")),
    }
}

fn default_because(why: &str) -> Parallel {
    let why: String = why.chars().take(200).collect();
    Parallel { jobs: DEFAULT_PARALLEL, why: format!("default: could not read the sandbox host's size ({why})") }
}

fn ago(secs: i64) -> String {
    (chrono::Utc::now() - chrono::Duration::seconds(secs)).format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

/// The jobs this instance runs, by task, and the provider each one holds a place on.
struct Running {
    tasks: JoinSet<()>,
    jobs: HashMap<Id, i64>,
    provider: HashMap<i64, Option<usize>>,
}

impl Running {
    fn ids(&self) -> Vec<i64> {
        self.jobs.values().copied().collect()
    }
    fn has(&self, id: i64) -> bool {
        self.jobs.values().any(|&j| j == id)
    }
    /// Jobs running on provider `i`.
    fn on(&self, i: usize) -> u32 {
        self.provider.values().filter(|p| **p == Some(i)).count() as u32
    }
    fn spawn(&mut self, ctx: &Arc<Ctx>, job: crate::db::Job, provider: Option<usize>) {
        let id = job.id;
        let handle = self.tasks.spawn(crate::jobs::process(ctx.clone(), job));
        self.jobs.insert(handle.id(), id);
        self.provider.insert(id, provider);
    }
    /// Forgets finished tasks. The next queue pass reconciles their durable state.
    fn finished(&mut self, done: Result<(Id, ()), tokio::task::JoinError>) {
        let (task, panic) = match done {
            Ok((task, ())) => (task, None),
            Err(e) => (e.id(), Some(e.to_string())),
        };
        let Some(job) = self.jobs.remove(&task) else { return };
        self.provider.remove(&job);
        if let Some(p) = panic {
            crate::log("error", &format!("job {job} crashed the orchestrator's task: {p}"));
        }
    }
}

/// SQLite and both services share one host and one database file. An OS lock lasts until the
/// scheduler has drained or exited, even when it stops heartbeating while paused.
async fn lock_queue(path: &std::path::Path, shutdown: &tokio_util::sync::CancellationToken) -> anyhow::Result<Option<File>> {
    let mut lock_path = path.canonicalize().context("resolve the orchestrator database path")?.into_os_string();
    lock_path.push(".orchestrator.lock");
    let file = File::options().read(true).write(true).create(true).truncate(false).open(lock_path).context("open the orchestrator queue lock")?;
    let mut waiting = false;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(Some(file)),
            Err(TryLockError::WouldBlock) => {
                if !waiting {
                    crate::log("info", "waiting for the previous orchestrator to release the queue");
                    waiting = true;
                }
            }
            Err(TryLockError::Error(e)) => return Err(e).context("lock orchestrator queue"),
        }
        tokio::select! {
            _ = shutdown.cancelled() => return Ok(None),
            _ = tokio::time::sleep(TICK) => {}
        }
    }
}

/// Runs until `shutdown` is cancelled, then stops claiming, aborts its job tasks (their background
/// processes keep running), releases its leases and returns.
pub async fn run(ctx: Arc<Ctx>, instance: String, shutdown: tokio_util::sync::CancellationToken) -> anyhow::Result<()> {
    run_with_readiness(ctx, instance, shutdown, Arc::new(AtomicBool::new(false))).await
}

pub async fn run_with_readiness(ctx: Arc<Ctx>, instance: String, shutdown: tokio_util::sync::CancellationToken, ready: Arc<AtomicBool>) -> anyhow::Result<()> {
    let _queue_lock = if let Some(path) = ctx.db.file_path()? {
        let Some(lock) = lock_queue(&path, &shutdown).await? else { return Ok(()) };
        Some(lock)
    } else {
        None // Isolated in-memory database in tests.
    };
    if let Err(e) = reconcile_ssh_on_startup(&ctx) {
        crate::log("error", &format!("could not reconcile SSH quarantines at startup: {e:#}"));
    }

    // Holding the queue lock means the previous worker can no longer use its sign-in sandboxes,
    // nor read the late stop replies it waited for.
    ctx.db.retire_abandoned_logins()?;
    ctx.db.forget_late_stops()?;
    let allocation_cleanup = tokio::spawn({
        let (ctx, shutdown) = (ctx.clone(), shutdown.clone());
        async move {
            let mut every = tokio::time::interval(Duration::from_secs(60));
            every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    _ = every.tick() => {}
                }
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    _ = ctx.sweep_sandbox_creates() => {}
                }
            }
        }
    });
    let probes = tokio::spawn({
        let (ctx, shutdown) = (ctx.clone(), shutdown.clone());
        async move { ctx.pool.connect(&ctx.cfg, &shutdown).await }
    });
    let mut running = Running { tasks: JoinSet::new(), jobs: HashMap::new(), provider: HashMap::new() };
    let mut logins: JoinSet<()> = JoinSet::new();
    let mut signing_in: HashMap<Id, i64> = HashMap::new();
    let mut agent_signing_in: HashMap<Id, (i64, crate::codex::Provider)> = HashMap::new();
    let mut last_publish: Option<Instant> = None;
    let mut last_available = 0;
    let outbox = tokio::spawn({
        let (ctx, shutdown) = (ctx.clone(), shutdown.clone());
        async move { deliver_outbox(&ctx, &shutdown).await }
    });
    // A slow provider delete must not delay billing or checks, and vice versa.
    let sweep = tokio::spawn({
        let (ctx, shutdown) = (ctx.clone(), shutdown.clone());
        async move {
            let mut every = tokio::time::interval(Duration::from_secs(60));
            every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    _ = every.tick() => {}
                }
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    _ = crate::codex::sweep_doomed(&ctx) => {}
                }
            }
        }
    });
    let sandbox_cleanup = tokio::spawn({
        let ctx = ctx.clone();
        let shutdown = shutdown.clone();
        async move {
            let mut every = tokio::time::interval(Duration::from_secs(60));
            every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    _ = every.tick() => crate::jobs::sweep_sandboxes(&ctx).await,
                }
            }
        }
    });
    let mut timer = tokio::time::interval(TICK);
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        let done = tokio::select! {
            _ = shutdown.cancelled() => break,
            _ = timer.tick() => None,
            done = running.tasks.join_next_with_id(), if !running.tasks.is_empty() => done,
        };
        let periodic = done.is_none();
        if let Some(done) = done {
            running.finished(done);
        }
        while let Some(done) = running.tasks.try_join_next_with_id() {
            running.finished(done);
        }
        while let Some(done) = logins.try_join_next_with_id() {
            let task = match done {
                Ok((task, ())) => task,
                Err(e) => e.id(),
            };
            signing_in.remove(&task);
            agent_signing_in.remove(&task);
        }
        let available = ctx.pool.providers().count();
        let queue_ok = match tick(&ctx, &instance, &mut running, periodic) {
            Ok(()) => true,
            Err(e) => {
                crate::log("error", &format!("queue: {e:#}"));
                false
            }
        };
        ready.store(queue_ok && available > 0, Ordering::Relaxed);
        // Codex sign-ins the UI started: one per user at a time.
        match ctx.db.pending_logins() {
            Ok(users) => {
                let busy: HashSet<i64> = signing_in.values().copied().collect();
                for user in users.into_iter().filter(|u| !busy.contains(u)) {
                    if ctx.sign_in_waiting_for_provider(user) {
                        continue;
                    }
                    let c = ctx.clone();
                    let handle = logins.spawn(async move {
                        if let Err(e) = crate::codex::run_login(&c, user).await {
                            crate::log("warn", &format!("Codex sign-in of user {user} failed: {e:#}"));
                        }
                    });
                    signing_in.insert(handle.id(), user);
                }
            }
            Err(e) => crate::log("error", &format!("pending Codex sign-ins: {e:#}")),
        }
        // Copilot and Grok sign-ins the UI started: one per user and agent at a time.
        match ctx.db.pending_agent_logins() {
            Ok(pending) => {
                let busy: HashSet<(i64, crate::codex::Provider)> = agent_signing_in.values().copied().collect();
                for (user, provider) in pending.into_iter().filter(|p| !busy.contains(p)) {
                    if ctx.sign_in_waiting_for_provider(user) {
                        continue;
                    }
                    let c = ctx.clone();
                    let handle = logins.spawn(async move {
                        if let Err(e) = crate::agent_auth::run_agent_login(&c, user, provider).await {
                            crate::log("warn", &format!("{} sign-in of user {user} failed: {e:#}", provider.agent_name()));
                        }
                    });
                    agent_signing_in.insert(handle.id(), (user, provider));
                }
            }
            Err(e) => crate::log("error", &format!("pending agent sign-ins: {e:#}")),
        }
        if available != last_available || last_publish.is_none_or(|t| t.elapsed() >= PUBLISH_EVERY) {
            last_publish = Some(Instant::now());
            last_available = available;
            let state = published(&ctx, &instance);
            if let Err(e) = ctx.db.set_setting("orchestrator", &state.to_string()) {
                crate::log("error", &format!("settings.orchestrator: {e:#}"));
            }
        }
    }
    // Drain: the tasks stop at their next await; their background processes keep running on the
    // sandbox host, and the next orchestrator attaches to them.
    ready.store(false, Ordering::Relaxed);
    let _ = probes.await;
    let n = running.jobs.len();
    running.tasks.shutdown().await;
    logins.shutdown().await;
    outbox.abort();
    sandbox_cleanup.abort();
    allocation_cleanup.abort();
    let _ = sandbox_cleanup.await;
    let _ = allocation_cleanup.await;
    let _ = outbox.await;
    let _ = sweep.await;
    match ctx.db.release_leases(&instance) {
        Ok(()) => crate::log("info", &format!("orchestrator {instance} stopped; {n} running jobs released for the next instance")),
        Err(e) => crate::log("error", &format!("could not release the leases of {instance}: {e:#}")),
    }
    Ok(())
}

/// Forget quarantines of removed SSH hosts before admitting jobs. Their directories are on
/// the old host, so drop the matching slots without issuing a delete on the replacement.
fn reconcile_ssh_on_startup(ctx: &Ctx) -> anyhow::Result<()> {
    for (work, attempts) in ctx.db.ssh_slot_cleanups()? {
        let connected = ctx.pool.providers().find(|p| p.matches_cleanup_key(&work.provider));
        if let Some(provider) = connected.filter(|p| work.scope.as_ref().is_none_or(|scope| ctx.sandbox_scope(p) == *scope)) {
            if attempts >= crate::jobs::SLOT_CLEANUP_ATTEMPTS {
                crate::log("error", &format!("SSH host {} is still degraded at startup. Sandbox {}: {}",
                    provider.cleanup_key(), work.sandbox_id, crate::jobs::SSH_CLEANUP_ACTION));
            }
        } else if connected.is_some() || ctx.pool.ssh_destination_removed(&ctx.cfg, &work.provider) {
            ctx.db.slot_cleanup_done(&work, true)?;
            crate::log("error", &format!("Dropped quarantine for sandbox {} on removed SSH provider {}. Check the old host for leftover processes, containers and ports.", work.sandbox_id, work.provider));
        } else {
            crate::log("warn", &format!("Keeping quarantine for sandbox {} on SSH provider {} until cleanup can be confirmed.", work.sandbox_id, work.provider));
        }
    }
    Ok(())
}

/// One pass: beat, take over stale jobs, claim queued ones.
fn tick(ctx: &Arc<Ctx>, instance: &str, running: &mut Running, periodic: bool) -> anyhow::Result<()> {
    let live = running.ids();
    ctx.db.beat(instance, &live)?;
    // Completed preflights can free a slot immediately. A failed terminal write still
    // waits for the next scheduled recovery, so it cannot exhaust takeovers in a loop.
    if periodic {
        ctx.db.release_untracked(instance, &live)?;
    }
    let attempts = crate::jobs::SLOT_CLEANUP_ATTEMPTS;
    for key in ctx.db.degraded_ssh_providers(attempts)? {
        let Some(provider) = ctx.pool.providers().find(|p| p.matches_cleanup_key(&key)) else { continue };
        // Identify the host by config field on GitHub. The address belongs in the operator log.
        let host = if provider.spec == "local" {
            "local sandbox host (SANDBOX_ROOT)"
        } else {
            match provider.platform {
                crate::sandbox::Platform::Linux => "Linux SSH host (SSH_HOST)",
                crate::sandbox::Platform::Macos => "macOS SSH host (MACOS_SSH_HOST)",
            }
        };
        let error = format!("Sandbox cleanup on the {host} failed after {attempts} attempts. {}", crate::jobs::SSH_CLEANUP_ACTION);
        ctx.db.fail_jobs_for_ssh_cleanup(&key, attempts, &error)?;
    }
    // By project: its owner and its platform pick the provider.
    let mut projects: HashMap<i64, Option<usize>> = HashMap::new();
    let mut provider_of = |project: i64| -> anyhow::Result<Option<usize>> {
        if let Some(p) = projects.get(&project) {
            return Ok(*p);
        }
        let p = match ctx.db.project(project)? {
            Some(p) => ctx.pool.index_for_owner(&ctx.cfg, &ctx.db, p.owner_id, crate::sandbox::Platform::parse(&p.platform))?,
            None => None,
        };
        projects.insert(project, p);
        Ok(p)
    };
    let preflight_count = |running: &Running| running.provider.values().filter(|p| p.is_none()).count();
    let mut reserved_preflight = 0;
    let before = ago(STALE_SECS);
    let mut reserved = HashMap::new();
    let mut recoverable = Vec::new();
    // Account for fresh leases before assigning slots to recoveries, regardless of job order.
    let leases = ctx.db.running_jobs(instance, &before)?;
    // A terminal task may still be reading a cancelled sandbox's original stop reply: it holds no lane.
    let active: HashSet<_> = leases.iter().map(|(job, _)| job.id).collect();
    running.provider.retain(|id, _| active.contains(id));
    for (job, stale) in leases {
        if running.has(job.id) {
            continue;
        }
        let preflight = job.is_preflight();
        let provider = provider_of(job.project_id)?;
        if stale {
            recoverable.push((job.id, provider, preflight));
        } else if preflight {
            reserved_preflight += 1;
        } else if let Some(p) = provider {
            *reserved.entry(p).or_insert(0) += 1;
        }
    }
    for (id, provider, preflight) in recoverable {
        if preflight && preflight_count(running) + reserved_preflight >= PREFLIGHT_LIMIT {
            continue;
        }
        if let Some(p) = provider {
            let Some(connected) = ctx.pool.get(p) else {
                // The provider could connect before we check for new jobs on this pass.
                *reserved.entry(p).or_insert(0) += 1;
                continue;
            };
            if !preflight && running.on(p) + reserved.get(&p).copied().unwrap_or(0) >= connected.parallel.jobs {
                continue;
            }
        }
        if preflight && provider.is_none() {
            continue;
        }
        if let Some(job) = ctx.db.adopt_job(id, instance, &before)? {
            crate::log("info", &format!("picking up running job {} where it was", job.id));
            running.spawn(ctx, job, if preflight { None } else { provider });
        }
    }
    // One at a time: each start can change which jobs may go next (a setup runs alone, owner limits).
    // Paged, so jobs waiting for a full provider never hide the jobs of another one behind them.
    'claim: loop {
        let preflight_room = preflight_count(running) + reserved_preflight < PREFLIGHT_LIMIT;
        let room = |i| ctx.pool.get(i).is_some_and(|p| running.on(i) + reserved.get(&i).copied().unwrap_or(0) < p.parallel.jobs);
        let sandbox_room = (0..ctx.pool.routes().len()).any(room);
        if !preflight_room && !sandbox_room {
            break;
        }
        let default = |platform| ctx.pool.index_for(None, platform).map(room);
        let named: HashMap<&str, bool> = ctx.pool.providers().filter(|p| p.platform == Platform::Linux)
            .flat_map(|p| &p.logins)
            .filter_map(|login| ctx.pool.index_for(Some(login), Platform::Linux).map(|i| (login.as_str(), room(i))))
            .collect();
        // NULL is an unconfigured route. A full provider can run preflight but not take sandbox work.
        let routes = serde_json::json!({ "linux": default(Platform::Linux), "macos": default(Platform::Macos), "named": named }).to_string();
        let mut skip = 0;
        loop {
            let page = ctx.db.queue_candidates(skip, CANDIDATES, preflight_room, sandbox_room, Some(&routes))?;
            if page.is_empty() {
                break 'claim;
            }
            skip += CANDIDATES;
            for (job, _owner, preflight) in page {
                if running.has(job.id) {
                    continue;
                }
                // No provider serves the owner: the job waits. A full provider holds up only its own users.
                let Some(p) = provider_of(job.project_id)? else { continue };
                let Some(provider) = ctx.pool.get(p) else { continue };
                if !preflight && running.on(p) + reserved.get(&p).copied().unwrap_or(0) >= provider.parallel.jobs {
                    continue;
                }
                let Some(job) = ctx.db.claim_eligible_job(job.id, instance, preflight)? else { continue };
                running.spawn(ctx, job, (!preflight).then_some(p));
                continue 'claim;
            }
        }
    }
    Ok(())
}

/// PR and CI reads can run alongside sandbox work, with their own bounded capacity.
const PREFLIGHT_LIMIT: usize = 8;

/// Queued jobs looked at per pass for one whose provider has room.
const CANDIDATES: u32 = 500;

/// The heartbeat is still published to `settings.orchestrator` for older servers. A database trigger
/// keeps each instance's latest value for credential placement, including writes by older workers.
fn published(ctx: &Ctx, instance: &str) -> serde_json::Value {
    let all = ctx.pool.routes();
    let linux = |p: &&crate::sandbox::pool::Route| p.platform == crate::sandbox::Platform::Linux;
    let main = all.iter().find(|p| linux(p) && p.default).or(all.iter().find(linux)).or(all.first()).and_then(|p| p.provider());
    let degraded = ctx.db.degraded_ssh_providers(crate::jobs::SLOT_CLEANUP_ATTEMPTS).unwrap_or_else(|e| {
        crate::log("error", &format!("could not read SSH cleanup health: {e:#}"));
        Vec::new()
    });
    let providers: Vec<serde_json::Value> = all.iter().map(|p| {
        let provider = p.provider();
        let mut state = serde_json::json!({
            "spec": p.spec, "platform": p.platform.as_str(), "kind": provider.map_or(p.spec.as_str(), |p| p.sb.kind()),
            "parallel": provider.map_or(0, |p| p.parallel.jobs),
            "why": provider.map_or("Waiting for the sandbox provider to respond", |p| p.parallel.why.as_str()),
            "logins": p.logins, "default": p.default, "forks": ctx.cfg.forks_on(&p.spec), "available": provider.is_some(),
            // Configuration: the API keys of its sandboxes' testers stay outside them (model_relay.rs
            // `address`). Read with `relayVersion`.
            "relay": crate::model_relay::address(&ctx.cfg, &p.spec).is_some(),
        });
        if provider.is_some_and(|p| degraded.iter().any(|key| p.matches_cleanup_key(key))) {
            state["degraded"] = "SSH cleanup is unconfirmed. Affected jobs fail until cleanup is confirmed.".into();
        }
        state
    }).collect();
    serde_json::json!({
        "kind": main.map(|p| p.sb.kind().to_string()),
        "parallel": main.map(|p| p.parallel.jobs),
        "why": main.map(|p| p.parallel.why.clone()),
        "providers": providers,
        // 1: `relay` and `endpointKey` say what this worker is configured to do, and a configured relay
        // never falls back to putting keys in (model_relay.rs). Servers treat anything else as unknown.
        "relayVersion": 1,
        // The instance's own Codex endpoint has a key (none: nothing goes into sandboxes for it).
        "endpointKey": ctx.cfg.codex_api.as_ref().is_some_and(|api| api.key.is_some()),
        "instance": instance,
        "beat": crate::db::now(),
    })
}

/// Each attempt has its own deadline. Refill slots as requests finish, including while other
/// requests remain in flight. The outbox owns retries, so HTTP sends each attempt only once.
async fn deliver_outbox(ctx: &Ctx, shutdown: &tokio_util::sync::CancellationToken) {
    let mut every = tokio::time::interval(OUTBOX_EVERY);
    every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let ui = ctx.ui.clone().with_patience(Duration::ZERO);
    let mut sends = FuturesUnordered::new();
    let mut inflight = HashSet::new();
    let mut failed_writes = HashSet::new();
    loop {
        tokio::select! {
            biased;
            _ = shutdown.cancelled() => return,
            _ = every.tick() => failed_writes.clear(),
            Some((id, result)) = sends.next() => {
                inflight.remove(&id);
                if let Err(e) = result {
                    failed_writes.insert(id);
                    crate::log("error", &format!("outbox {id}: {e:#}"));
                }
            }
        }
        let items = match ctx.db.outbox_batch(OUTBOX_PARALLEL) {
            Ok(items) => items,
            Err(e) => {
                crate::log("error", &format!("outbox: {e:#}"));
                continue;
            }
        };
        for item in items {
            if inflight.len() >= OUTBOX_PARALLEL as usize {
                break;
            }
            if !failed_writes.contains(&item.id) && inflight.insert(item.id) {
                sends.push(deliver_one(&ctx.db, &ui, item));
            }
        }
    }
}

async fn deliver_one(db: &crate::db::Db, ui: &crate::ui::Ui, item: crate::db::OutboxItem) -> (i64, anyhow::Result<()>) {
    let payload = serde_json::from_str::<serde_json::Value>(&item.payload).unwrap_or_default();
    let field = |k: &str| payload.get(k).and_then(|j| j.as_i64()).filter(|&id| id > 0);
    let attempt = async {
        match (item.kind.as_str(), field("jobId"), field("runId")) {
            ("sandbox_ready", Some(job), _) => Some(ui.sandbox_ready(job).await),
            ("ended", Some(job), _) => Some(ui.ended(job).await),
            ("report", Some(job), Some(run)) => Some(ui.report(run, job, None, &[]).await),
            _ => None,
        }
    };
    let (permanent, error) = match tokio::time::timeout(OUTBOX_TIMEOUT, crate::authority::delivery(item.id, attempt)).await {
        Ok(Some(Ok(()))) => return (item.id, db.outbox_done(item.id)),
        Ok(Some(Err(e))) => (e.is::<crate::ui::MissingTarget>(), format!("{e:#}")),
        Ok(None) => (true, "Unrecognized event kind or missing job/run ID. Check the outbox payload.".to_string()),
        Err(_) => (false, format!("The UI did not answer within {} seconds.", OUTBOX_TIMEOUT.as_secs())),
    };
    let action = if permanent { "parked" } else { "will retry" };
    crate::log("warn", &format!("outbox {} ({}), {action}: {error}", item.id, item.kind));
    let result = if permanent { db.outbox_park(item.id, &error) } else { db.outbox_failed(item.id, &error) };
    (item.id, result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pending_ci_leaves_the_only_sandbox_lane_for_ready_work() {
        for (pending, stale) in [(1, false), (10, false), (100, false), (10, true)] {
            let db = crate::db::Db::memory().unwrap();
            let project = db.with(|c| {
                c.execute("insert into users (github_id, login, created, max_jobs) values (1, 'tester', 'today', 1)", [])?;
                c.execute("insert into projects (owner_id, installation_id, repo, repo_id, default_branch, created) values (1, 9, 'tester/app', 10, 'main', 'today')", [])?;
                Ok(c.last_insert_rowid())
            }).unwrap();
            for _ in 0..pending {
                let id = db.enqueue(project, "run", None).unwrap();
                if stale {
                    assert!(db.claim_eligible_job(id, "old", true).unwrap().is_some());
                }
            }
            if stale {
                db.release_leases("old").unwrap();
            }
            db.with(|c| c.execute(
                "insert into runs (id, project_id, pr, head, base, base_ref, status, token, created) values (1, ?, 7, 'head', 'base', 'main', 'queued', 'token', 'today')",
                [project],
            )).unwrap();
            let ready = db.enqueue(project, "run", Some(1)).unwrap();
            let claim = db.claim_eligible_job(ready, "reader", true).unwrap().unwrap();
            db.preflight_ready(&claim, "head", 0, chrono::Utc::now(), None).unwrap();
            let ctx = Arc::new(Ctx {
                db,
                pool: crate::sandbox::pool::Pool::single(
                    Arc::new(crate::sandbox::docker::Docker::new(Default::default())),
                    Parallel { jobs: 1, why: "fixture".into() },
                ),
                ui: crate::ui::Ui::new("http://127.0.0.1:9", "fixture"),
                cfg: Default::default(),
                locks: Default::default(),
                refresh_backoff: Default::default(),
            });
            let mut running = Running { tasks: JoinSet::new(), jobs: HashMap::new(), provider: HashMap::new() };
            tick(&ctx, "fixture", &mut running, true).unwrap();
            assert!(running.has(ready), "{pending} pending checks held the sandbox lane");
            assert_eq!(running.on(0), 1);
            assert!(running.jobs.len() <= 9, "preflight is bounded");
        }
    }

    #[test]
    fn jobs_for_host_size() {
        assert_eq!(jobs_for(16, 64.0), 4);
        assert_eq!(jobs_for(16, 15.9), 1);
        assert_eq!(jobs_for(2, 4.0), 1, "at least one");
        assert_eq!(jobs_for(48, 128.0), 12);
    }
}
