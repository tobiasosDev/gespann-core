//! The job steps (setup, suggest, release notes, PR run, repair) on top of the journal, so another orchestrator can pick a job up where it was.
//!
//! The code of a job runs again from the top after a takeover. Every step that changes state runs
//! under a journal key, so on the second pass it returns what it returned the first time instead of
//! running again; the long command that was running is attached to, never started again or killed.
//! Reads (result files, progress.json) run again, they change nothing.

mod boxes;
mod release;
mod repair;
mod run;
mod setup;
mod suggest;

use std::sync::Arc;

use anyhow::{anyhow, Result};

use crate::db::{self, Job, Project};
use crate::journal::Journal;
use crate::sandbox::Sandboxes;
use crate::ui::Admission;
use crate::{worker, Ctx};

/// One job on its way: what every step needs.
pub(crate) struct Cx<'a> {
    pub ctx: &'a Ctx,
    pub jr: Journal,
    pub job: &'a Job,
    /// The sandbox provider of the project's owner.
    pub sb: Arc<dyn Sandboxes>,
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
        self.sb.public(text)
    }

    /// The job tests a PR from a fork: it gets a fresh sandbox of its own, deleted when it ends, and
    /// nothing it changes flows back to the project (boxes.rs, repair.rs, codex.rs). Read once with the job.
    pub fn fork(&self) -> bool {
        self.jr.fork
    }

    /// The job was cancelled, or a newer push superseded its run: what it still runs stops, and it reports nothing.
    pub fn stopped(&self) -> bool {
        let db = &self.ctx.db;
        db.job(self.job.id).ok().flatten().is_some_and(|j| j.status == "cancelled")
            || self.job.run_id.is_some_and(|id| db.run(id).ok().flatten().is_some_and(|r| r.status == "cancelled"))
    }
}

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
    let ctx = &*ctx;
    let p = match ctx.db.project(job.project_id) {
        Ok(Some(p)) => p,
        Ok(None) => {
            let _ = ctx.db.end_job(job.id, "failed", Some("project gone"));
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
    // Whether the job's PR comes from a fork decides what its sandbox may hand back: read once, and a job
    // that cannot tell does not run (it counts as a fork while it fails, so nothing is trusted).
    let fork = match job.run_id.map(|id| ctx.db.run(id)) {
        None => Ok(false),
        Some(Ok(Some(run))) => Ok(run.fork),
        Some(Ok(None)) => Err(anyhow!("run gone")),
        Some(Err(e)) => Err(anyhow!("could not tell whether the run's pull request comes from a fork: {e:#}")),
    };
    let cx = Cx { ctx, jr: Journal::new(ctx.db.clone(), job.id).with_fork(*fork.as_ref().unwrap_or(&true)), job: &job, sb };
    if let Err(e) = fork {
        return failed(&cx, &p, &format!("{e:#}")).await;
    }
    match body(&cx, &p).await {
        Ok(Flow::Ended) => {}
        Ok(Flow::Done) => {
            // Stopped and freed while the job still counts as running, so no other job takes a sandbox mid-stop.
            release_slots(&cx).await;
            finish(&cx, if cx.stopped() { "cancelled" } else { "done" }, None);
        }
        Err(e) => failed(&cx, &p, &format!("{e:#}")).await,
    }
}

async fn body(cx: &Cx<'_>, p: &Project) -> Result<Flow> {
    let (ctx, job) = (cx.ctx, cx.job);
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
                ctx.db.end_job(job.id, "cancelled", None)?;
                return Ok(Flow::Ended);
            }
            // A PR merged or closed while its run waited (also before gespann heard of it) is not tested.
            // When GitHub does not answer, the run goes ahead as before. Asked once: after a takeover the test has started.
            let run_id = run.id;
            let pull = cx.jr.step("pull", || async move { Ok(ctx.ui.pull(run_id).await.unwrap_or(None)) }).await?;
            // Only this run: an answer that is already stale must not cancel a run queued after a reopen.
            // Reopened (or GitHub silent) when the UI asked again: the run goes ahead.
            if let Some(pr) = pull.filter(|pr| pr.state != "open" && !started) {
                if ctx.ui.skip_closed(run.id).await? {
                    cx.log(&format!("skipped: the PR was {} before its test started", if pr.merged { "merged" } else { "closed" }));
                    ctx.db.end_job(job.id, "cancelled", None)?;
                    return Ok(Flow::Ended);
                }
            }
            // The other checks first: a run whose CI is red or still running never asks the server module or
            // takes a sandbox. "go" is kept: after a takeover the test has started.
            let step = match ctx.db.step_get(job.id, "checks")? {
                Some(_) => "go".to_string(),
                None => ctx.ui.await_checks(run.id, job.id).await?,
            };
            match step.as_str() {
                "go" => {
                    ctx.db.step_put(job.id, "checks", "\"go\"")?;
                    // Passed its CI checks: no longer shown as waiting for them, also after a restart.
                    ctx.db.with(|c| c.execute("update jobs set not_before = null where id = ?", [job.id]))?;
                }
                "later" => {
                    ctx.db.forget_deferred(job.id)?;
                    return Ok(Flow::Ended);
                }
                _ => {
                    ctx.db.end_unstarted(job.id)?;
                    return Ok(Flow::Ended);
                }
            }
            // The UI starts no fork run on a host that does not keep projects apart; this holds when the
            // operator changed the host or SSH_ALLOW_FORKS since.
            if run.fork {
                let spec = ctx.provider_for(p.owner_id, crate::sandbox::Platform::parse(&p.platform))?.map(|x| x.spec.clone()).unwrap_or_default();
                if !ctx.cfg.forks_on(&spec) {
                    return Err(anyhow!("not started: this instance does not test pull requests from forks on its {spec} sandbox host, which does not keep projects apart (SSH_ALLOW_FORKS)"));
                }
            }
            let admitted = admit(cx).await;
            // Closed or superseded while GitHub (or the server module) answered.
            if !started && ctx.db.run(run.id)?.is_some_and(|r| r.status == "cancelled") {
                ctx.db.end_job(job.id, "cancelled", None)?;
                return Ok(Flow::Ended);
            }
            if !admitted? {
                return Ok(Flow::Ended);
            }
            run::verify_run(cx, p, &run).await?;
            Ok(Flow::Done)
        }
    }
}

/// The end of a job that threw: it fails (or counts as cancelled when it was stopped), and a run
/// reports the failure on its PR.
async fn failed(cx: &Cx<'_>, p: &Project, message: &str) {
    let (ctx, job) = (cx.ctx, cx.job);
    // The error reaches the job log, the run page, the PR comment and MCP.
    let message = &cx.public(message);
    cx.log(&format!("✗ {message}"));
    release_slots(cx).await;
    if job.kind == "run" && cx.stopped() {
        return finish(cx, "cancelled", None);
    }
    let error = cut(message, 4000);
    if job.kind == "setup" && ctx.db.project(p.id).ok().flatten().is_some_and(|p| p.setup == "queued") {
        let _ = ctx.db.update_project(p.id, &[("setup", db::text("failed")), ("setup_error", db::text(error.clone()))]);
    }
    // The run's failure is stored before the job ends: an orchestrator that stops in between leaves no
    // run in progress. The report follows the end, as in TypeScript, so a UI that is down adds no
    // sandbox time.
    let failed_run = match (job.kind == "run", job.run_id) {
        (true, Some(run_id)) => ctx.db.run(run_id).ok().flatten().filter(|r| r.status != "done"),
        _ => None,
    };
    if let Some(run) = &failed_run {
        let _ = ctx.db.update_run(run.id, &[("status", db::text("failed")), ("outcome", db::text("FAIL")), ("error", db::text(error.clone())), ("finished", db::text(db::now()))]);
    }
    // The report goes into the outbox with the job's end, so an orchestrator that stops right after
    // still reports it, and a UI that is down adds no sandbox time.
    let report = failed_run.map(|run| serde_json::json!({ "runId": run.id, "jobId": job.id }).to_string());
    if let Err(e) = ctx.db.finish_job_and(job.id, "failed", Some(&error), report.as_deref().map(|r| ("report", r))) {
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
            ctx.db.step_put(id, "admit", "null")?;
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
fn finish(cx: &Cx<'_>, status: &str, error: Option<&str>) {
    if let Err(e) = cx.ctx.db.finish_job(cx.job.id, status, error) {
        crate::log("error", &format!("job {}: could not end it: {e:#}", cx.job.id));
    }
}

/// Only a confirmed stop returns a slot to the pool. A fork slot must be deleted.
async fn release_slots(cx: &Cx<'_>) {
    let result = async {
        let db = &cx.ctx.db;
        for s in db.slots(cx.job.project_id)?.into_iter().filter(|s| s.job_id == Some(cx.job.id)) {
            if s.fork {
                // Preserve any recorded SSH teardown prerequisite for the retry worker.
                if !db.slot_needs_teardown(s.id, &s.sandbox_id)? {
                    boxes::retire_fork(cx, &s).await?;
                }
            } else {
                boxes::stop_slot(cx, &s).await?;
            }
        }
        db.release_slots(cx.job.id)
    }.await;
    if let Err(e) = result {
        cx.log(&format!("✗ could not release the job's sandboxes: {e:#}"));
    }
}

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
