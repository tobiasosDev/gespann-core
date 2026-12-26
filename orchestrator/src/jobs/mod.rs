//! The job steps (setup, suggest, release notes, PR run, repair) on top of the journal, so another orchestrator can pick a job up where it was.
//!
//! The code of a job runs again from the top after a takeover. Every step that changes state runs
//! under a journal key, so on the second pass it returns what it returned the first time instead of
//! running again; the long command that was running is attached to, never started again or killed.
//! Reads (result files, progress.json) run again, they change nothing.

mod boxes;
mod decision;
mod release;
mod repair;
mod run;
mod setup;
mod suggest;

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};

use crate::db::{self, Job, Project};
use crate::journal::Journal;
use crate::sandbox::Sandboxes;
use crate::ui::{Admission, CiDecision};
use crate::{worker, Ctx};

/// How long a cancelled remote run may take to stop its tester and take its copy down.
const CANCEL_GRACE: Duration = Duration::from_secs(60);

/// One job on its way: what every step needs.
pub(crate) struct Cx<'a> {
    pub ctx: &'a Ctx,
    pub jr: Journal,
    pub job: &'a Job,
    /// The sandbox provider of the project's owner.
    pub sb: Arc<dyn Sandboxes>,
    interval: Mutex<Option<(i64, Instant)>>,
    /// Sandbox stops sent and not yet answered.
    stops: Mutex<std::collections::HashMap<String, boxes::Stop>>,
    /// Sandboxes whose last stop by this job was confirmed (and whether it was an immediate stop)
    /// and which nothing started since.
    confirmed: Mutex<std::collections::HashMap<String, bool>>,
    /// Stops still unanswered when the cancelled job freed its lane.
    late: Mutex<Vec<boxes::LateStop>>,
}

impl Cx<'_> {
    /// A line for the job log, which the UI and MCP show.
    pub fn log(&self, line: &str) {
        let _ = self.ctx.db.append_log(self.job.id, &self.public(line));
    }

    /// A log line written once under `key`: after a takeover it does not claim again that a step starts.
    pub async fn note(&self, key: &str, line: &str) {
        let _ = self
            .jr
            .step(key, || async move {
                self.log(line);
                Ok(())
            })
            .await;
    }

    pub fn sb(&self) -> &dyn Sandboxes {
        &*self.sb
    }

    /// `Sandboxes::public`: an error as users may read it (job log, run error, setup error).
    pub fn public(&self, text: &str) -> String {
        self.jr.text(&self.sb.public(text))
    }

    /// The job tests a PR from a fork: it gets a fresh sandbox of its own, deleted when it ends, and
    /// nothing it changes flows back to the project (boxes.rs, repair.rs, codex.rs). Read once with the job.
    pub fn fork(&self) -> bool {
        self.jr.fork
    }

    fn is_remote(&self) -> bool {
        self.ctx.pool.provider_of(self.sb()).is_some_and(|provider| provider.spec == "remote")
    }

    pub(crate) fn retained_project_slots(&self) -> usize {
        self.ctx.pool.provider_of(self.sb()).map_or(1, crate::sandbox::pool::Provider::retained_project_slots)
    }

    /// The time `timeout` leaves the long step `key` within the job's clock (`JOB_MAX_MINUTES`). The clock starts
    /// with the job's first prepare or agent step and is journaled, so a takeover keeps it. A step that already
    /// started keeps its own start: its end is the earlier of its own timeout and the job's end. A step that has
    /// not started gets what is left, and none once the job's time is up.
    pub async fn within_job(&self, key: &str, timeout: Duration) -> Result<Duration> {
        let max = self.ctx.cfg.job_max();
        let end: String = self.jr.step(JOB_CLOCK, || async move {
            Ok((chrono::Utc::now() + chrono::Duration::from_std(max).unwrap_or(chrono::Duration::MAX)).to_rfc3339())
        }).await?;
        let end = chrono::DateTime::parse_from_rfc3339(&end).map_err(|e| anyhow::anyhow!("journal step {JOB_CLOCK}: {e}"))?.with_timezone(&chrono::Utc);
        let started = self.ctx.db.proc_get(self.job.id, key)?
            .and_then(|p| chrono::DateTime::parse_from_rfc3339(&p.started).ok())
            .map(|t| t.with_timezone(&chrono::Utc));
        let left = (end - started.unwrap_or_else(chrono::Utc::now)).to_std().unwrap_or(Duration::ZERO);
        if started.is_none() && left.is_zero() && !self.jr.step_done(key)? {
            anyhow::bail!("the job reached its time limit of {} minutes (JOB_MAX_MINUTES)", max.as_secs() / 60);
        }
        Ok(timeout.min(left))
    }

    /// The job was cancelled, or a newer push superseded its run: what it still runs stops, and it reports nothing.
    pub fn stopped(&self) -> bool {
        let db = &self.ctx.db;
        db.job(self.job.id).ok().flatten().is_some_and(|j| j.status == "cancelled")
            || self.job.run_id.is_some_and(|id| db.run(id).ok().flatten().is_some_and(|r| r.status == "cancelled"))
    }
}

/// Journal key of the job's end (`Cx::within_job`).
pub(crate) const JOB_CLOCK: &str = "job.clock";

/// The first `n` characters (`slice(0, n)`).
pub(crate) fn cut(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// The last `n` characters (`slice(-n)`).
pub(crate) fn tail(s: &str, n: usize) -> String {
    let count = s.chars().count();
    s.chars().skip(count.saturating_sub(n)).collect()
}

/// A command that never gets cancelled.
pub(crate) fn never() -> bool {
    false
}

enum Flow {
    /// The job's work is done: free its sandboxes, end it, tell the UI.
    Done,
    /// The job already ended (cancelled before it started); nothing more to do.
    Ended,
}

/// `processJob`: runs one job to its end (done, failed or cancelled) and tells the UI it ended.
/// Called for a freshly claimed job and, after a takeover, for a job another orchestrator ran.
/// Never panics on job errors: they end the job as failed, as in TypeScript.
pub async fn process(ctx: Arc<Ctx>, job: Job) {
    let journal = Journal::new(ctx.db.clone(), job.id);
    crate::authority::job(&job, process_with_journal(ctx, job.clone(), journal)).await;
}

/// Runs the same job loop with shorter process polling in sandbox tests.
#[doc(hidden)]
pub async fn process_with_poll(ctx: Arc<Ctx>, job: Job, poll: Duration) {
    let journal = Journal::new(ctx.db.clone(), job.id).with_poll(poll);
    crate::authority::job(&job, process_with_journal(ctx, job.clone(), journal)).await;
}

async fn process_with_journal(ctx: Arc<Ctx>, job: Job, journal: Journal) {
    let ctx = &*ctx;
    let p = match ctx.db.project(job.project_id) {
        Ok(Some(p)) => p,
        Ok(None) => {
            let _ = ctx.db.finish_job(&job, "failed", Some("project gone"));
            return;
        }
        // The lease runs out and another pass picks the job up again.
        Err(e) => return crate::log("error", &format!("job {}: could not read its project: {e:#}", job.id)),
    };
    let sb = match ctx.sandboxes_for_project(&p) {
        Ok(sb) => sb,
        Err(e) => {
            // The worker starts only jobs whose owner has a provider; this one was taken over after the
            // owner's provider left the config. It waits in the queue, journal kept, like every job of a
            // user without a provider, and goes on where it was once a provider serves them again.
            crate::log("warn", &format!("job {}: {e:#}; it waits in the queue", job.id));
            let _ = ctx.db.with(|c| c.execute("update jobs set status = 'queued', owner = null, heartbeat = null where id = ? and status = 'running'", [job.id]));
            return;
        }
    };
    // This worker records what it writes into the job's sandbox (credential_note.rs): said before it can
    // write anything, for this start or takeover. Without the row the run's record stays unknown.
    if let Err(e) = crate::credential_note::record_lease(&ctx.db, job.id, job.restarts) {
        crate::log("warn", &format!("job {}: could not record that this worker runs it; its run's credential record stays unknown: {e:#}", job.id));
    }
    // Takeovers also pass here, even if the scheduler's slot is already occupied.
    let _mac_job = if !job.is_preflight() && ctx.pool.key_of(sb.as_ref()).as_deref() == Some("macos:ssh") {
        Some(ctx.locks.lock("macos-ssh-job", 0).await)
    } else {
        None
    };
    // Whether the job's PR comes from a fork decides what its sandbox may hand back: read once, and a job
    // that cannot tell does not run (it counts as a fork while it fails, so nothing is trusted).
    let fork = match job.run_id.map(|id| ctx.db.run(id)) {
        None => Ok(false),
        Some(Ok(Some(run))) => Ok(run.fork),
        Some(Ok(None)) => Err(anyhow!("run gone")),
        Some(Err(e)) => Err(anyhow!("could not tell whether the run's pull request comes from a fork: {e:#}")),
    };
    let journal = match journal.with_output(&ctx.cfg) {
        Ok(journal) => journal,
        Err(_) => {
            let _ = ctx.db.finish_job(&job, "failed", Some("The worker could not read this job’s output filter. Restore the previous instance secret and rerun."));
            return;
        }
    };
    let cx = Cx {
        ctx, jr: journal.with_fork(*fork.as_ref().unwrap_or(&true)), job: &job, sb,
        interval: Mutex::default(), stops: Mutex::default(), confirmed: Mutex::default(), late: Mutex::default(),
    };
    match fork {
        Err(e) => return failed(&cx, &p, &format!("{e:#}")).await,
        Ok(true) if !ctx.pool.providers()
            .any(|provider| Arc::ptr_eq(&provider.sb, &cx.sb) && ctx.cfg.forks_on(&provider.spec)) =>
        {
            return failed(&cx, &p, "this sandbox configuration does not allow fork PRs; ask the operator for an isolated sandbox provider").await;
        }
        _ => {}
    }
    crate::timing::scope(&ctx.db, job.run_id, async {
        if job.restarts > 0 { crate::timing::takeover(); }
        // Keep the large run future out of the timing scope and its caller.
        let mut result = Box::pin(body(&cx, &p)).await;
        if result.as_ref().is_err_and(|e| e.is::<boxes::SandboxLost>()) && !cx.stopped() {
            result = match recover_lost_sandbox(&cx).await {
                Ok(true) => Box::pin(body(&cx, &p)).await,
                Ok(false) => Ok(Flow::Done),
                Err(e) => Err(e),
            };
        }
        match result {
            Ok(Flow::Ended) => return,
            Ok(Flow::Done) => {
                // Stopped while the job still owns its slots; the terminal transaction frees them.
                if !release_slots(&cx).await { return; }
                finish(&cx, if cx.stopped() { "cancelled" } else { "done" }, None).await;
            }
            Err(e) => failed(&cx, &p, &format!("{e:#}")).await,
        }
        // The job no longer holds a lane, but a late stop reply can still price its interval and
        // return its sandbox to the pool.
        boxes::settle_late_stops(&cx).await;
    }).await;
}

async fn body(cx: &Cx<'_>, p: &Project) -> Result<Flow> {
    let (ctx, job) = (cx.ctx, cx.job);
    if job.restarts > 0 { ctx.db.release_recipe_source(job)?; }
    if job.restarts > worker::MAX_TAKEOVERS {
        return Err(anyhow!("the orchestrator restarted during this job {} times; it does not start again", job.restarts));
    }
    match job.kind.as_str() {
        "login" => Err(anyhow!("Codex sign-in moved to Settings")),
        "setup" => {
            if !admit(cx).await? {
                return Ok(Flow::Ended);
            }
            setup::setup(cx, p, "", false).await?;
            Ok(Flow::Done)
        }
        "suggest" => {
            if !admit(cx).await? {
                return Ok(Flow::Ended);
            }
            suggest::suggest(cx, p).await?;
            Ok(Flow::Done)
        }
        "release" => {
            if !admit(cx).await? {
                return Ok(Flow::Ended);
            }
            release::release(cx, p).await?;
            Ok(Flow::Done)
        }
        _ => {
            let run = job.run_id.map(|id| ctx.db.run(id)).transpose()?.flatten().ok_or_else(|| anyhow!("run gone"))?;
            // A run whose test started goes on to its own stop, which ends what still runs of it.
            let started = ctx.db.step_get(job.id, "started")?.is_some();
            if run.status == "cancelled" && !started {
                ctx.db.cancel_unstarted(job)?;
                return Ok(Flow::Ended);
            }
            let preflight = job.is_preflight();
            let checks = !preflight && ctx.db.step_get(job.id, "checks")?.is_some();
            // Check the open PR in the initial preflight and when refreshing an expired decision.
            // Routine CI polls only read checks until a decision would let the job start.
            let read_pull = if preflight { job.not_before.is_none() } else { !checks };
            if read_pull && !started && skip_closed(cx, run.id).await? {
                return Ok(Flow::Ended);
            }
            // The other checks first: a run whose CI is red or still running never asks the server module or
            // takes a sandbox. "go" is kept: after a takeover the test has started.
            let revision = if preflight { ctx.db.ci_revision(p.id, &run.head)? } else { 0 };
            if !checks {
                let go = match ctx.ui.await_checks(run.id, job.id).await? {
                    CiDecision::Go { note } if preflight => {
                        let checked_at = chrono::Utc::now();
                        if !read_pull && skip_closed(cx, run.id).await? {
                            return Ok(Flow::Ended);
                        }
                        if cx.stopped() {
                            ctx.db.cancel_unstarted(job)?;
                        } else if !run::key_preflight(cx, p, &run, false).await? {
                            return Ok(Flow::Done);
                        } else {
                            ctx.db.preflight_ready(job, &run.head, revision, checked_at, note.map(|line| cx.public(&line)).as_deref())?;
                        }
                        return Ok(Flow::Ended);
                    }
                    CiDecision::Go { note } => ctx.db.ci_go(job, note.map(|line| cx.public(&line)).as_deref())?,
                    CiDecision::Wait { ms, line } => {
                        ctx.db.defer_ci(job, ms, &cx.public(&line))?;
                        false
                    }
                    CiDecision::Skip { reason, blocked, failed } => {
                        ctx.db.skip_ci(job, &cx.public(&reason), blocked, failed.as_deref())?;
                        false
                    }
                    CiDecision::LegacyWait => {
                        ctx.db.finish_legacy_ci_wait(job)?;
                        false
                    }
                    CiDecision::LegacySkip => {
                        ctx.db.finish_legacy_ci_skip(job)?;
                        false
                    }
                };
                if !go {
                    if ctx.db.run(run.id)?.is_some_and(|r| r.status == "cancelled") {
                        ctx.db.cancel_unstarted(job)?;
                    }
                    return Ok(Flow::Ended);
                }
            }
            if !ctx.db.owns_job(job)? {
                return Ok(Flow::Ended);
            }
            if run.fork {
                crate::codex::check_fork_endpoint(ctx, true)?;
            }
            // Old queue entries and takeovers may precede the current preflight.
            if !cx.stopped() && !run::key_preflight(cx, p, &run, started).await? {
                return Ok(Flow::Done);
            }
            let admitted = admit(cx).await;
            // Closed or superseded while GitHub (or the server module) answered.
            if !started && ctx.db.run(run.id)?.is_some_and(|r| r.status == "cancelled") {
                ctx.db.cancel_admitted(job)?;
                return Ok(Flow::Ended);
            }
            if !admitted? {
                return Ok(Flow::Ended);
            }
            if !cx.is_remote() {
                run::verify_run(cx, p, &run).await?;
                return Ok(Flow::Done);
            }
            // A cancelled run stops its tester and takes its copy down itself. A provider that no longer
            // answers must not hold the lane: after the grace the job stops waiting and frees its sandboxes.
            let cancelled = || cx.stopped();
            let mut verify = Box::pin(run::verify_run(cx, p, &run));
            tokio::select! {
                biased;
                result = &mut verify => result?,
                _ = crate::sandbox::until_cancelled(&cancelled) => {
                    let grace = ctx.cfg.cancel_grace.unwrap_or(CANCEL_GRACE);
                    match tokio::time::timeout(grace, &mut verify).await {
                        Ok(result) => result?,
                        Err(_) => cx.log(&format!("stopped: this run was cancelled or superseded, and the sandbox did not finish stopping the test within {} s", grace.as_secs())),
                    }
                }
            }
            Ok(Flow::Done)
        }
    }
}

/// Check again before ending the run so a stale reply cannot cancel a reopened PR.
async fn skip_closed(cx: &Cx<'_>, run_id: i64) -> Result<bool> {
    let ctx = cx.ctx;
    let pull = if cx.job.is_preflight() {
        ctx.ui.pull(run_id).await.unwrap_or(None)
    } else {
        cx.jr.step("pull", || async move { Ok(ctx.ui.pull(run_id).await.unwrap_or(None)) }).await?
    };
    let Some(pr) = pull.filter(|pr| pr.state != "open") else { return Ok(false) };
    if !ctx.ui.skip_closed(run_id).await? {
        return Ok(false);
    }
    cx.log(&format!("skipped: the PR was {} before its test started", if pr.merged { "merged" } else { "closed" }));
    ctx.db.cancel_unstarted(cx.job)?;
    Ok(true)
}

/// The end of a job that threw: it fails (or counts as cancelled when it was stopped), and a run
/// reports the failure on its PR.
async fn failed(cx: &Cx<'_>, p: &Project, message: &str) {
    let (ctx, job) = (cx.ctx, cx.job);
    // The error reaches the job log, the run page, the PR comment and MCP.
    let message = &cx.public(message);
    cx.log(&format!("✗ {message}"));
    if !ctx.db.owns_job(job).unwrap_or(false) {
        return;
    }
    if !release_slots(cx).await { return; }
    if job.kind == "run" && cx.stopped() {
        return finish(cx, "cancelled", None).await;
    }
    let error = cut(message, 4000);
    if job.kind == "setup" && ctx.db.project(p.id).ok().flatten().is_some_and(|p| p.setup == "queued") {
        let _ = ctx.db.update_project(p.id, &[("setup", db::text("failed")), ("setup_error", db::text(error.clone()))]);
    }
    // The run's failure is stored before the job ends: an orchestrator that stops in between leaves no
    // run in progress. The report follows the end, as in TypeScript, so a UI that is down adds no
    // sandbox time.
    let report = if job.kind == "run" && job.run_id.is_some_and(|id| ctx.db.run(id).ok().flatten().is_some()) {
        let fields = [("status", db::text("failed")), ("outcome", db::text("FAIL")), ("error", db::text(error.clone())), ("finished", db::text(db::now()))];
        match ctx.db.update_live_run(job, &fields) {
            Ok(true) => Some(serde_json::json!({ "runId": job.run_id, "jobId": job.id }).to_string()),
            Ok(false) if cx.stopped() => return finish(cx, "cancelled", None).await,
            Ok(false) => None,
            Err(e) => return crate::log("error", &format!("job {}: could not save its failure: {e:#}", job.id)),
        }
    } else {
        None
    };
    crate::timing::finished().await;
    if let Err(e) = ctx.db.finish_job_after(job, "failed", Some(&error), report.as_deref().map(|r| ("report", r)), boxes::late_until(cx).as_deref()) {
        crate::log("error", &format!("job {}: could not end it: {e:#}", job.id));
    }
}

/// Whether the server module lets this job start now: true to go on, false when it waits (the job goes
/// back into the queue with its journal cleared, so it starts over), an error when it refuses.
/// A yes is kept: a job that runs already is not asked again after a takeover. A "later" is not kept.
async fn admit(cx: &Cx<'_>) -> Result<bool> {
    let (ctx, id) = (cx.ctx, cx.job.id);
    if ctx.db.step_get(id, "admit")?.is_some() {
        return Ok(true);
    }
    match ctx.ui.admit(id).await {
        Ok(Admission::Go) => {
            // The server reads this admission even if a different process delivers the end.
            ctx.db.step_put(id, "admit", r#"{"sandboxIntervals":true}"#)?;
            Ok(true)
        }
        Ok(Admission::Later { wait_ms, reason, priority }) => {
            ctx.db.wait_for_module(id, cx.job.owner.as_deref(), wait_ms, &cx.public(&reason), priority)?;
            Ok(false)
        }
        Ok(Admission::Refused(refused)) => Err(anyhow!("not started: {refused}")),
        Err(e) => Err(anyhow!("could not check this job: {e:#}")),
    }
}

/// Ends the job and queues "ended" for the UI in one transaction, so the server module hears of every
/// job that held a sandbox, also when the UI is down right now or the orchestrator stops in between.
async fn finish(cx: &Cx<'_>, status: &str, error: Option<&str>) {
    crate::timing::finished().await;
    if let Err(e) = cx.ctx.db.finish_job_after(cx.job, status, error, None, boxes::late_until(cx).as_deref()) {
        crate::log("error", &format!("job {}: could not end it: {e:#}", cx.job.id));
    }
}

/// Retire any remaining sandbox before clearing its journal. If this worker stops between
/// those operations, the binding still detects the loss and the next worker resumes cleanup.
async fn recover_lost_sandbox(cx: &Cx<'_>) -> Result<bool> {
    let db = &cx.ctx.db;
    // Not stopped, so not billed: a retirement is no confirmed stop, and its retries are cleanup.
    boxes::waive_interval(cx);
    let scope = cx.ctx.sandbox_scope_of(cx.sb())?;
    for slot in db.slots(cx.job.project_id)?.into_iter().filter(|slot| slot.job_id == Some(cx.job.id)) {
        if slot.provider.as_ref().is_none_or(|provider| provider == &scope) {
            boxes::retire_lost(cx, &slot).await?;
            // A deletion left to the sweep no longer belongs to this job: the restarted job neither
            // stops it nor bills it, and the sweep may take it while the job still runs.
            db.detach_quarantined_slot(&slot)?;
        }
    }
    if let Some(id) = cx.job.run_id {
        if cx.jr.step_done("finished")? || db.run(id)?.is_some_and(|r| matches!(r.status.as_str(), "done" | "failed")) {
            if !cx.stopped() {
                if let Err(e) = run::report_saved(cx, id).await {
                    cx.log(&format!("could not report the saved result: {e:#}"));
                }
            }
            return Ok(false);
        }
        let dir = std::path::Path::new(&cx.ctx.cfg.data_dir).join("runs").join(id.to_string());
        if let Err(e) = std::fs::remove_dir_all(dir) {
            if e.kind() != std::io::ErrorKind::NotFound {
                return Err(e.into());
            }
        }
    }
    cx.log("The original sandbox state could not be recovered. Starting the job again on a fresh sandbox.");
    db.reset_sandbox_journal(cx.job)?;
    Ok(true)
}

/// Only a confirmed stop returns a slot to the pool. A fork slot must be deleted. A sandbox whose private run
/// files could not be removed is retired like a fork's (marked disposable first, so older workers exclude it
/// too). False when the job must not end yet: the slots, the run or the retirement could not be read or saved.
async fn release_slots(cx: &Cx<'_>) -> bool {
    if !cx.ctx.db.owns_job(cx.job).unwrap_or(false) {
        return false;
    }
    let db = &cx.ctx.db;
    let slots = match db.slots(cx.job.project_id) {
        Ok(slots) => slots,
        Err(e) => { cx.log(&format!("could not read slots for cleanup: {e:#}")); return false; }
    };
    let result: Result<bool> = async {
        let scope = cx.ctx.sandbox_scope_of(cx.sb())?;
        let mut mine: Vec<db::Slot> = slots.into_iter()
            .filter(|s| s.job_id == Some(cx.job.id) && s.provider.as_ref().is_none_or(|provider| provider == &scope))
            .collect();
        // Every slot's private run files go, or its sandbox is marked for retirement, before any slot is stopped:
        // a failed stop or quarantine write of one slot must not leave another's files for the next job.
        if !mine.is_empty() {
            let run = match cx.job.run_id.map(|id| db.run(id)).transpose() {
                Ok(run) => run.flatten(),
                Err(e) => { cx.log(&format!("could not read the run for cleanup: {e:#}")); return Ok(false); }
            };
            if let Some(run) = run {
                for s in &mut mine {
                    let b = boxes::sbx(cx, s.clone());
                    let drop = run::drop_proof(cx, &b, &run);
                    // A cancelled remote run does not hold its lane for a sandbox that no longer answers.
                    let dropped = if cx.is_remote() && cx.stopped() {
                        tokio::time::timeout(CANCEL_DROP_BUDGET, drop).await.unwrap_or_else(|_| Err(anyhow!("the sandbox did not answer")))
                    } else {
                        drop.await
                    };
                    if let Err(err) = dropped {
                        cx.log(&format!("could not clean private run files: {err:#}"));
                        if let Err(e) = db.mark_slot_disposable(s, cx.job.id) {
                            cx.log(&format!("could not persist sandbox retirement: {e:#}"));
                            return Ok(false);
                        }
                        s.fork = true;
                    }
                }
            }
        }
        // A start the provider never confirmed may still launch: that sandbox is retired, not reused.
        let unconfirmed_start = cx.is_remote() && db.open_procs(cx.job.id)?.iter().any(|(_, proc)| !proc.acked);
        let retained_limit = cx.retained_project_slots();
        for s in mine {
            if unconfirmed_start {
                boxes::retire_unconfirmed(cx, &s).await?;
            } else if s.fork {
                // Preserve any recorded SSH teardown prerequisite for the retry worker.
                if !db.slot_needs_teardown(s.id, &s.sandbox_id)? {
                    boxes::retire_fork(cx, &s).await?;
                }
            } else {
                let retained = db.retained_slot_ids(cx.job.project_id, &scope, retained_limit)?;
                if !retained.is_empty() && !retained.contains(&s.id) {
                    if !db.slot_needs_teardown(s.id, &s.sandbox_id)? {
                        boxes::retire_overflow(cx, &s).await?;
                    }
                } else {
                    boxes::stop_slot(cx, &s).await?;
                }
            }
        }
        Ok(true)
    }.await;
    match result {
        // Not freed: the job does not end, so a takeover cleans up again.
        Ok(false) => false,
        // The terminal transaction frees the stopped slots with the job's end.
        Ok(true) => true,
        // A stop or a deletion that failed is quarantined and retried by the sweep: the job still ends.
        Err(e) => { cx.log(&format!("✗ could not release the job's sandboxes: {e:#}")); true }
    }
}

/// How long a cancelled remote run waits to remove a sandbox's private run files before retiring it.
const CANCEL_DROP_BUDGET: Duration = Duration::from_secs(15);

pub(crate) const SLOT_CLEANUP_ATTEMPTS: u32 = 3;

pub(crate) const SSH_CLEANUP_ACTION: &str =
    "Ask the operator to clear leftover processes, containers and occupied ports, and fix any failing recipe teardown.";

/// Retry quarantined sandboxes outside the queue, even if their slot is gone.
pub async fn sweep_sandboxes(ctx: &Ctx) {
    use futures::{stream, StreamExt};
    let work = match ctx.db.claim_slot_cleanups() {
        Ok(work) => work,
        Err(e) => return crate::log("error", &format!("could not list sandboxes awaiting cleanup: {e:#}")),
    };
    stream::iter(work).for_each_concurrent(4, |(work, attempts)| async move {
        // Right after a start the provider may not have answered its first probe: no failed attempt, and the next
        // sweep (a minute later) retries it instead of the backoff's, which would land a tick later still.
        if ctx.pool.probing(&work.provider) {
            if let Err(e) = ctx.db.defer_slot_cleanup(&work) {
                crate::log("error", &format!("could not reschedule cleanup of {}: {e:#}", work.sandbox_id));
            }
            return;
        }
        if let Err(e) = boxes::retry_slot_cleanup(ctx, &work, attempts >= SLOT_CLEANUP_ATTEMPTS).await {
            if let Err(e) = ctx.db.retry_slot_cleanup_later(&work, attempts) {
                crate::log("error", &format!("could not reschedule cleanup of {}: {e:#}", work.sandbox_id));
            }
            let (level, action) = if attempts < SLOT_CLEANUP_ATTEMPTS {
                ("warn", "Sandbox remains quarantined. Cleanup will retry.")
            } else if work.provider.ends_with(":ssh") {
                ("error", "SSH host degraded. New jobs for this project fail until cleanup is confirmed. Check the sandbox for leftover processes, containers, occupied ports and failing recipe teardown.")
            } else {
                ("error", "Sandbox remains quarantined. Deletion will retry with the original provider.")
            };
            crate::log(level, &format!("sandbox {} on {}: {e:#}. {action}", work.sandbox_id, work.provider));
        }
    }).await;
}

/// The worker spawns `process` on the runtime, so its future has to be Send.
#[allow(dead_code)]
fn process_is_send(ctx: Arc<Ctx>, job: Job) {
    fn send<T: Send>(_: &T) {}
    send(&process(ctx, job));
}

#[cfg(test)]
mod clock_tests {
    use super::*;
    use crate::config::{Config, DockerConfig};
    use crate::db::{now, Db, Proc};
    use crate::sandbox::{docker::Docker, pool::Pool};
    use crate::ui::Ui;
    use crate::worker::Parallel;

    fn ctx(job_max: f64) -> Result<(Ctx, i64)> {
        let db = Db::memory()?;
        db.with(|c| c.execute("insert into users (github_id, login, created) values (1, 'tester', ?)", [now()]))?;
        db.with(|c| c.execute("insert into projects (owner_id, installation_id, repo, repo_id, default_branch, created) values (1, 1, 'test/project', 1, 'main', ?)", [now()]))?;
        let job = db.enqueue(1, "setup", None)?;
        db.claim_job(job, "worker")?;
        let sb: Arc<dyn Sandboxes> = Arc::new(Docker::new(DockerConfig { image: "node:24".into(), home: "/home/test".into(), ..Default::default() }));
        let cfg = Config { session_secret: "s".repeat(32), job_max: Some(job_max), ..Default::default() };
        Ok((Ctx { db, pool: Pool::single(sb, Parallel { jobs: 1, why: "test".into() }), cfg, ui: Ui::new("http://localhost:1", "secret"), locks: Default::default(), refresh_backoff: Default::default() }, job))
    }

    fn cx<'a>(ctx: &'a Ctx, job: &'a Job) -> Cx<'a> {
        let sb = ctx.pool.get(0).expect("one provider").sb.clone();
        Cx { ctx, jr: Journal::new(ctx.db.clone(), job.id), job, sb, interval: Default::default(), stops: Default::default(), confirmed: Default::default(), late: Default::default() }
    }

    fn at(minutes_ago: i64) -> String {
        (chrono::Utc::now() - chrono::Duration::minutes(minutes_ago)).to_rfc3339()
    }

    #[tokio::test]
    async fn every_long_step_ends_within_the_jobs_clock() -> Result<()> {
        let (ctx, id) = ctx(60.0)?;
        let job = ctx.db.job(id)?.expect("job");
        let cx = cx(&ctx, &job);
        let hour = Duration::from_secs(3600);
        // The first step starts the clock: a two-hour tester gets the job's hour, a ten-minute step its own time.
        let first = cx.within_job("a1.tester", 2 * hour).await?;
        assert!(first <= hour && first > hour - Duration::from_secs(5), "{first:?}");
        assert_eq!(cx.within_job("repair.codex", Duration::from_secs(600)).await?, Duration::from_secs(600));
        // The clock is journaled: another worker taking the job over keeps its end.
        let stored: String = ctx.db.step_get(id, JOB_CLOCK)?.map(|s| serde_json::from_str(&s)).transpose()?.expect("clock");
        ctx.db.step_put(id, JOB_CLOCK, &serde_json::to_string(&at(-20))?)?;
        assert_ne!(stored, at(-20));
        let left = cx.within_job("a2.tester", 2 * hour).await?;
        assert!(left <= Duration::from_secs(20 * 60 + 1) && left > Duration::from_secs(19 * 60), "{left:?}");
        // A step that started 30 minutes ago keeps its start: its end is the job's end, 50 minutes after it started.
        ctx.db.proc_put(id, "a2.prepare", &Proc { sandbox_id: "s".into(), pid: 1, started: at(30), acked: true })?;
        let running = cx.within_job("a2.prepare", 2 * hour).await?;
        assert!(running <= Duration::from_secs(50 * 60 + 1) && running > Duration::from_secs(49 * 60), "{running:?}");
        // Once the job's time is up, no new step starts. One that runs ends at the job's end, counted from its
        // own start (29 minutes after it, already past), so the journal stops it on its next look.
        ctx.db.step_put(id, JOB_CLOCK, &serde_json::to_string(&at(1))?)?;
        let err = cx.within_job("a3.tester", hour).await.unwrap_err().to_string();
        assert!(err.contains("time limit of 60 minutes (JOB_MAX_MINUTES)"), "{err}");
        let ending = cx.within_job("a2.prepare", hour).await?;
        assert!(ending <= Duration::from_secs(29 * 60 + 1) && ending > Duration::from_secs(28 * 60), "{ending:?}");
        Ok(())
    }

    #[test]
    fn a_recipe_timeout_above_the_maximum_is_clamped_with_a_note() {
        use super::boxes::clamp_timeout;
        assert_eq!(clamp_timeout(25.0, 120.0), (25.0, vec![]));
        assert_eq!(clamp_timeout(120.0, 120.0), (120.0, vec![]));
        let (t, notes) = clamp_timeout(10_000.0, 120.0);
        assert_eq!(t, 120.0);
        assert_eq!(notes, vec!["timeout: 10000 minutes is more than this instance allows; gespann uses 120 (RECIPE_MAX_MINUTES)".to_string()]);
        assert_eq!(clamp_timeout(f64::INFINITY, 120.0).0, 25.0);
        assert_eq!(clamp_timeout(-1.0, 10.0).0, 10.0);
    }
}
