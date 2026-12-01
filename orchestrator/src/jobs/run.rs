//! One PR run: copy up, tester, verdict, copy down; then the check and the PR comment. When the tester
//! was blocked only by gaps in the copy (a site not built, a provider not faked), Codex fixes the copy
//! once and the tester starts again; the PR gets the result of the second attempt. A failed check the
//! tester put down to the base branch (`pre_existing`) then runs on a copy of the base without the PR:
//! the mark stays only when it fails there the same way.

use std::collections::BTreeMap;
use std::fmt;
use std::time::Duration;

use anyhow::{anyhow, bail, Result};
use futures::{stream, FutureExt, StreamExt};
use rusqlite::types::Value as Sql;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::boxes::{agent_for, agent_exec, ensure_repo, ensure_sandbox, git, js_code, js_num, last_json, long, recipe_check, stop_sandbox, sync_recipe, with_env, write_prompt, Sbx};
use super::repair::repair;
use super::setup::{setup, Finished};
use super::{cut, never, tail, Cx};
use crate::codex::with_agent_for;
use crate::db::{now, opt_text, text, Db, Project, Run};
use crate::journal::Long;
use crate::sandbox::scripts::{brand_videos_script, clip_recording_script, crop_sizes_script, finish_recording_script, gif_script, q, GIF};
use crate::sandbox::LongResult;
use crate::ui::Context;
use crate::verify::{base_claims, confirm_on_base, BASE, change_window, combine, flag_windows, size_file, video_crops, MIRROR_CROPS, copy_gaps, empty_progress, merge_tester, parse_progress, same_screens, parse_thumbs, screen_for, start_stage, thumb_command, viewports_of, with_aliases, Progress, Stage, Viewport, FIRST};

/// Marks the files in conflict in the output of a failed merge.
const UNMERGED: &str = "gespann-unmerged: ";

#[derive(Debug)]
struct MergeConflict(Vec<String>);

impl fmt::Display for MergeConflict {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "PR head has merge conflicts in {}", self.0.join(", "))
    }
}

impl std::error::Error for MergeConflict {}

/// `conflictNote(baseRef, files).title` from `src/server/comment.ts`.
fn conflict_title(base_ref: &str, files: &[String]) -> String {
    let named = files.iter().take(5).map(|f| format!("`{f}`")).collect::<Vec<_>>().join(", ");
    let list = if files.len() > 5 { format!("{named} and {} more", files.len() - 5) } else { named };
    format!("Not tested: the PR has merge conflicts with {base_ref} in {list}")
}

/// gespann run ids are 12 hex characters of the run's token: the first attempt takes the first 12,
/// a second attempt the next 12.
fn gespann_ids(run: &Run) -> (String, String) {
    let part = |from: usize| run.token.chars().skip(from).take(12).collect::<String>();
    (part(0), part(12))
}

/// The gespann run id of the test on the base branch, 12 hex characters like the others: the token's
/// last 8 and `ba5e`.
fn base_id(run: &Run) -> String {
    format!("{:0<8}ba5e", run.token.chars().skip(24).take(8).collect::<String>())
}

/// The attempt number of the test on the base branch, for its journal keys (`a3.*`).
const ON_BASE: u32 = 3;

/// Copies another test's screenshots that the combined result keeps (the first test's, or the base
/// test's) next to this test's proof, renamed with `prefix`, and writes the combined verdict there.
/// False when that failed: the sandbox then keeps every attempt's proof instead of dropping it after collection.
#[allow(clippy::too_many_arguments)]
async fn keep_first(cx: &Cx<'_>, b: &Sbx, from: &str, to: &str, prefix: &str, carried: &[String], judged: &Value) -> bool {
    let sb = cx.sb();
    let safe = |f: &&String| !f.is_empty() && f.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c));
    let mut ok = carried.iter().all(|f| safe(&f));
    let copy: Vec<String> = carried
        .iter()
        .filter(safe)
        .map(|f| {
            // With the mirror, its cut-outs per screen size come along (`<stem>.size-<id>.<ext>`).
            let (stem, ext) = f.rsplit_once('.').unwrap_or((f.as_str(), ""));
            format!(
                "cp -f {} {} 2>&1 || fail=1; for s in {}.size-*.{ext}; do [ -e \"$s\" ] || continue; cp -f \"$s\" {}\"${{s##*/}}\" 2>&1 || fail=1; done",
                q(&format!("{from}/{f}")),
                q(&format!("{to}/{prefix}{f}")),
                q(&format!("{from}/{stem}")),
                q(&format!("{to}/{prefix}"))
            )
        })
        .collect();
    if !copy.is_empty() {
        match sb.exec(&b.id, &format!("fail=0; {}; exit $fail", copy.join("; ")), 120).await {
            Ok(r) if r.exit_code == Some(0) => {}
            Ok(r) => {
                cx.log(&format!("✗ some screenshots of another test were not kept: {}", cut(r.stdout.trim(), 400)));
                ok = false;
            }
            Err(e) => {
                cx.log(&format!("✗ some screenshots of another test were not kept: {e:#}"));
                ok = false;
            }
        }
    }
    if let Err(e) = sb.write_file(&b.id, &format!("{to}/verdict.json"), format!("{:#}\n", judged["verdict"]).as_bytes()).await {
        cx.log(&format!("✗ could not write the combined verdict.json: {e:#}"));
        ok = false;
    }
    ok
}

pub(crate) struct Attempt {
    judged: Option<Value>,
    outcome: String,
    /// The copy went down without teardown errors.
    clean: bool,
    /// Why the test on the base branch did not get to a verdict; that test leaves the run's error alone.
    error: Option<String>,
}

impl Attempt {
    fn failed(clean: bool) -> Attempt {
        Attempt { judged: None, outcome: "FAIL".into(), clean, error: None }
    }
}

fn has_verdict(judged: Option<&Value>) -> bool {
    judged.is_some_and(|j| j.get("verdict").is_some_and(Value::is_object))
}

/// Changes the run's live progress. Never fails: progress is for the page, the run goes on without it.
pub(crate) fn set_progress(db: &Db, run_id: i64, change: impl FnOnce(Progress) -> Progress) {
    let Ok(Some(run)) = db.run(run_id) else { return };
    let Ok(after) = serde_json::to_string(&change(parse_progress(run.progress.as_deref()).unwrap_or_else(empty_progress))) else { return };
    if Some(&after) != run.progress.as_ref() {
        let _ = db.update_run(run_id, &[("progress", text(after))]);
    }
}

/// Starts a stage of attempt `n`, once: after a takeover a stage that started must not start again,
/// that would drop the stages after it.
async fn stage(cx: &Cx<'_>, run_id: i64, n: u32, s: Stage) {
    let db = &cx.ctx.db;
    let _ = cx
        .jr
        .step(&format!("a{n}.stage.{}", s.name()), || async move {
            set_progress(db, run_id, |x| start_stage(&x, s, &now(), Some(n)));
            Ok(())
        })
        .await;
}

/// Moves the run's GitHub check to in progress with this text, once per `key`.
async fn check(cx: &Cx<'_>, run: &Run, key: &str, title: &str, summary: &str) {
    let summary = format!("{summary} Follow it at {}/runs/{}.", cx.ctx.cfg.base_url, run.id);
    let summary = &summary;
    let _ = cx
        .jr
        .step(key, || async move {
            if run.check_run_id.is_some() && !cx.stopped() {
                cx.ctx.ui.check(run.id, title, summary).await;
            }
            Ok(())
        })
        .await;
}

pub(crate) async fn verify_run(cx: &Cx<'_>, p: &Project, run: &Run) -> Result<()> {
    let (ctx, db) = (cx.ctx, &cx.ctx.db);
    cx.jr
        .step("started", || async move {
            let started = now();
            let progress = serde_json::to_string(&start_stage(&empty_progress(), Stage::Sandbox, &started, None))?;
            db.update_run(run.id, &[("status", text("running")), ("started", text(started)), ("progress", text(progress))])?;
            Ok(())
        })
        .await?;
    check(cx, run, "check.testing", "Testing the change", "An agent is testing this PR on a production-near copy.").await;
    let mut b = ensure_sandbox(cx, p, "install").await?;
    // A new sandbox, or one with an older recipe, takes over the project's current one; a replaced
    // sandbox of a project without a saved recipe needs the setup again.
    let has = match cx.jr.step("recipe.sync", || sync_recipe(cx, p, &b)).await {
        Ok(has) => has,
        Err(e) => {
            stop_sandbox(cx, &b).await;
            return Err(e);
        }
    };
    if !has {
        // One run at a time prepares it; runs waiting meanwhile take over the recipe it saved.
        let _held = ctx.locks.lock("recovering", p.id).await;
        if !cx.jr.step("recover.sync", || sync_recipe(cx, p, &b)).await? {
            // A setup saves its recipe for the project: never from a fork run's sandbox.
            if run.fork {
                bail!("the project has no saved recipe yet; a PR from a fork is tested once a branch of the repository or the setup saved one");
            }
            cx.note("recover.log", "the sandbox has no recipe yet: preparing the environment again before the test").await;
            let current = db.project(p.id)?.unwrap_or_else(|| p.clone());
            setup(cx, &current, "setup.", true).await?;
            let latest = db.project(p.id)?.unwrap_or(current);
            b = ensure_sandbox(cx, &latest, "recover.install").await?;
        }
    }
    let b = &b;
    let cancelled = || cx.stopped();
    let mut pr: Option<Context> = None;
    let mut base = run.base.clone();
    match merge_and_read(cx, p, run, b).await {
        Ok((c, tip)) => {
            pr = Some(c);
            base = tip;
        }
        Err(e) => match e.downcast_ref::<MergeConflict>() {
            Some(MergeConflict(files)) => {
                cx.log(&format!("✗ {}. Nothing was tested: the PR's agent brings the branch up to date, then gespann tests the new head.", conflict_title(&run.base_ref, files)));
                db.update_run(run.id, &[("conflict", text(serde_json::to_string(files)?))])?;
            }
            None => {
                cx.log(&format!("✗ {e:#}"));
                if !cx.stopped() {
                    db.update_run(run.id, &[("error", text(cut(&cx.public(&format!("{e:#}")), 4000)))])?;
                }
            }
        },
    }

    // The base the PR was merged onto: its branch as it is now, maybe newer than GitHub's.
    let current = Run { base, ..run.clone() };
    let run = &current;
    let (first, again) = gespann_ids(run);
    let mut dir = format!("{}/runs/{first}", b.gespann);
    let mut a = Attempt::failed(true);
    // False when the first test's proof could not be put next to the second's: then nothing is dropped.
    let mut kept = true;
    // The data the repair set up for the attempt whose result stands; the base test gets it too.
    let mut data: Option<String> = None;
    if let Some(pr) = pr.as_ref().filter(|_| !cancelled()) {
        a = attempt(cx, p, run, b, &first, &dir, pr, 1, None, None).await?;
        let gaps = copy_gaps(a.judged.as_ref());
        if !gaps.is_empty() && a.clean && !cancelled() {
            for g in &gaps {
                cx.log(&format!("blocked by the copy, not the change: {} → {}", g["expect"].as_str().unwrap_or(""), g["fix"].as_str().unwrap_or("")));
            }
            check(cx, run, "check.fixing", "Fixing the test environment", "The copy lacked something the test needs. The agent adds it, then the test runs again.").await;
            // One fix at a time per project, each on the recipe the fix before it saved, so none is lost.
            let fixed = {
                let _held = ctx.locks.lock("repairing", p.id).await;
                match cx.jr.step("repair.sync", || sync_recipe(cx, p, b)).await {
                    Err(e) => {
                        cx.log(&format!("✗ could not take over the project's current recipe before the fix: {e:#}. The result of the first test stands."));
                        None
                    }
                    Ok(_) => {
                        let _ = cx
                            .jr
                            .step("repair.stage", || async move {
                                set_progress(db, run.id, |x| start_stage(&x, Stage::Copy, &now(), Some(2)));
                                Ok(())
                            })
                            .await;
                        repair(cx, p, run, b, &gaps).await?
                    }
                }
            };
            if fixed.is_some() {
                check(cx, run, "check.again", "Testing the change again", "The copy was fixed; the agent tests this PR again.").await;
            }
            if fixed.is_some() && !cancelled() {
                let again_dir = format!("{}/runs/{again}", b.gespann);
                // Once: after a takeover in the second attempt, the error from before it is the first test's.
                let before: Option<String> = cx
                    .jr
                    .step("a2.reset", || async move {
                        let before = db.run(run.id)?.and_then(|r| r.error);
                        db.update_run(run.id, &[("error", Sql::Null)])?;
                        Ok(before)
                    })
                    .await?;
                let second = attempt(cx, p, run, b, &again, &again_dir, pr, 2, fixed.as_ref().and_then(|f| f.data.as_deref()), None).await?;
                if has_verdict(second.judged.as_ref()) {
                    // A failure the first test found stays in the result, with its screenshots.
                    let combined = a.judged.as_ref().zip(second.judged.as_ref()).and_then(|(f, s)| combine(f, s));
                    a = second;
                    if let Some((judged, carried)) = combined {
                        cx.log(&format!("verdict: FAIL, the second test ended {} but the first one found a fault in the change", a.outcome));
                        let (from, to, files, verdict) = (&format!("{dir}/out"), &format!("{again_dir}/out"), &carried, &judged);
                        // Once: after a takeover the sandbox's proof may already be gone.
                        kept = cx.jr.step("a2.keep", || async move { Ok(keep_first(cx, b, from, to, FIRST, files, verdict).await) }).await?;
                        a = Attempt { judged: Some(judged), outcome: "FAIL".into(), clean: a.clean, error: None };
                    }
                    dir = again_dir;
                    data = fixed.as_ref().and_then(|f| f.data.clone());
                } else {
                    cx.log("the second test produced no verdict; the result of the first test stands");
                    if !cancelled() {
                        db.update_run(run.id, &[("error", opt_text(before))])?;
                    }
                }
            }
        }
    }
    if let Some(pr) = pr.as_ref().filter(|_| !cancelled()) {
        let (checked, base_kept) = on_base(cx, p, run, b, &dir, pr, data.as_deref(), a).await?;
        a = checked;
        kept = kept && base_kept;
    }
    if cancelled() {
        return stop(cx, b, run).await;
    }
    // A run with merge conflicts tested nothing, so it has no outcome rather than a FAIL.
    let conflict = db.run(run.id)?.and_then(|r| r.conflict);
    let outcome = if conflict.is_some() { None } else { Some(a.outcome.clone()) };
    // Several screen sizes: the same page at two sizes can look alike on a small thumbnail, and each size needs its own proof.
    // A tested feature flag too: its off and on screenshots often differ in one button and are shown side by side.
    let sizes = viewports_of(&web_viewports(&db.project(p.id)?.unwrap_or_else(|| p.clone()))).len();
    let out = format!("{dir}/out");
    let dedupe = sizes < 2 && !tests_a_flag(a.judged.as_ref());
    let col: Collected = cx.jr.step("collect", || collect(cx, b, run, &out, dedupe)).await?;
    if cancelled() {
        return stop(cx, b, run).await;
    }
    if col.complete && kept {
        drop_proof(cx, b, run).await?;
    }
    let judged = a.judged.map(|j| with_aliases(&j, &col.alias));
    let (judged, files, unread) = (&judged, &col.files, pr.as_ref().and_then(|c| c.unread.as_ref()));
    cx.jr
        .step("finished", || async move {
            // A verdict without the issue goals says why, on the run page and over MCP.
            if let (Some(unread), true) = (unread, has_verdict(judged.as_ref())) {
                let before = db.run(run.id)?.and_then(|r| r.error).filter(|e| !e.is_empty());
                db.update_run(run.id, &[("error", text(before.map_or_else(|| unread.clone(), |b| format!("{b}\n{unread}"))))])?;
            }
            let error = db.run(run.id)?.and_then(|r| r.error).filter(|e| !e.is_empty());
            let status = if error.is_some() && !has_verdict(judged.as_ref()) { "failed" } else { "done" };
            db.update_run(
                run.id,
                &[
                    ("status", text(status)),
                    ("outcome", opt_text(outcome)),
                    ("verdict", opt_text(judged.as_ref().map(Value::to_string))),
                    ("files", text(serde_json::to_string(files)?)),
                    ("finished", text(now())),
                ],
            )?;
            Ok(())
        })
        .await?;
    stop_sandbox(cx, b).await;
    cx.jr
        .step("report", || async move {
            if let Err(e) = ctx.ui.report(run.id, cx.job.id, judged.as_ref(), files).await {
                cx.log(&format!("could not report the result: {e:#}"));
            }
            Ok(())
        })
        .await
}

/// A failed check the tester put down to the base branch (`pre_existing`) is believed only after it ran
/// there: the base without the PR comes up as a copy, a tester runs just those checks, and a mark stays
/// only when its check failed the same way (`confirm_on_base`). Skipped when the run fails anyway. The
/// second value is false when the base test's proof could not be put next to the PR's.
#[allow(clippy::too_many_arguments)]
async fn on_base(cx: &Cx<'_>, p: &Project, run: &Run, b: &Sbx, dir: &str, pr: &Context, data: Option<&str>, a: Attempt) -> Result<(Attempt, bool)> {
    // A required alongside check can fail the run while the verdict itself passed: it fails anyway.
    let claims = if a.outcome == "FAIL" { vec![] } else { base_claims(a.judged.as_ref()) };
    let Some(judged) = a.judged.as_ref().filter(|_| !claims.is_empty()) else { return Ok((a, true)) };
    let sb = cx.sb();
    let on = format!("{} at {}", run.base_ref, cut(&run.base, 12));
    let on = &on;
    cx.note(
        "base.log",
        &format!("{} failed {} put down to {on}: running {} there, without this PR", claims.len(), if claims.len() == 1 { "check is" } else { "checks are" }, if claims.len() == 1 { "it" } else { "them" }),
    )
    .await;
    check(cx, run, "check.base", "Testing on the base branch", &format!("A failed check looks like it is already on {}. The agent runs it there, without this PR, before it believes that.", run.base_ref)).await;
    // The checkout holds the PR merged onto the base: back to the base alone. Once: after a takeover it holds the base copy's build.
    let checkout: Option<String> = cx
        .jr
        .step("base.checkout", || async move {
            let r = sb.exec(&b.id, &format!("cd {} && git checkout --quiet --force --detach {} 2>&1 && git clean -fdq 2>&1", b.repo, q(&run.base)), 120).await?;
            Ok(if r.exit_code == Some(0) { None } else { Some(format!("the checkout of {on} failed: {}", tail(&r.stdout, 300))) })
        })
        .await?;
    let (gid, bdir) = (base_id(run), format!("{}/runs/{}", b.gespann, base_id(run)));
    // prepare and finish see the base as head too: nothing in the copy is the PR's.
    let base_run = Run { head: run.base.clone(), ..run.clone() };
    let tested = match &checkout {
        None => Some(attempt(cx, p, &base_run, b, &gid, &bdir, pr, ON_BASE, data, Some(&claims)).await?),
        Some(_) => None,
    };
    if cx.stopped() {
        return Ok((a, true));
    }
    let base = tested.as_ref().and_then(|t| t.judged.as_ref()).filter(|j| has_verdict(Some(j)));
    let why = checkout.or_else(|| tested.as_ref().and_then(|t| t.error.clone())).unwrap_or_else(|| "the test there wrote no verdict".into());
    let (judged, carried) = confirm_on_base(judged, base, on, &why);
    let outcome = judged["outcome"].as_str().unwrap_or("FAIL").to_string();
    cx.note(
        "base.verdict",
        &if outcome == "FAIL" { format!("verdict: FAIL, a failed check did not fail the same way on {on}") } else { format!("every failed check put down to {on} failed the same way there; the verdict stays {outcome}") },
    )
    .await;
    let (from, to, files, verdict) = (&format!("{bdir}/out"), &format!("{dir}/out"), &carried, &judged);
    let kept = cx.jr.step("base.keep", || async move { Ok(keep_first(cx, b, from, to, BASE, files, verdict).await) }).await?;
    Ok((Attempt { judged: Some(judged), outcome, clean: a.clean, error: None }, kept))
}

/// The newer push's run reports; this one only frees its sandbox. A run superseded while no
/// orchestrator watched it (it was taken over cancelled) may still have its tester running and its copy
/// up: they stop here, as the cancelled steps would have stopped them.
async fn stop(cx: &Cx<'_>, b: &Sbx, run: &Run) -> Result<()> {
    cx.log("stopped: a newer push supersedes this run");
    let sb = cx.sb();
    // Not the teardowns below: a second takeover during this stop attaches to them.
    for (key, p) in cx.ctx.db.open_procs(cx.job.id)? {
        if key.starts_with("stop.") {
            continue;
        }
        if sb.status(&p.sandbox_id, p.pid, 0).await.is_ok_and(|s| s.state == crate::sandbox::ProcState::Running) {
            let _ = sb.kill(&p.sandbox_id, p.pid).await;
        }
    }
    if let Some(owner) = cx.ctx.db.project(cx.job.project_id)?.map(|p| p.owner_id) {
        if let Err(e) = crate::codex::give_back(cx.ctx, &cx.jr, owner, cx.sb(), &b.id).await {
            cx.log(&format!("✗ {e:#}"));
        }
    }
    let (first, again) = gespann_ids(run);
    for (n, id) in [(1, first), (2, again), (ON_BASE, base_id(run))] {
        // The base test's copy runs the base alone.
        let head = if n == ON_BASE { &run.base } else { &run.head };
        let up = cx.ctx.db.step_get(cx.job.id, &format!("a{n}.prepare"))?.is_some() || cx.ctx.db.proc_get(cx.job.id, &format!("a{n}.prepare"))?.is_some();
        if !up || cx.ctx.db.step_get(cx.job.id, &format!("a{n}.finish"))?.is_some() {
            continue;
        }
        let dir = format!("{}/runs/{id}", b.gespann);
        let command = with_env(b, &format!("cd {} && gespann verify finish --recipe {} --pr {} --head {head} --base {} --run {id} --dir {dir} --wait 0", b.repo, b.recipe, run.pr, run.base));
        match long(cx, b, &format!("stop.{id}"), &command, Duration::from_secs(20 * 60), &never).await {
            Ok(r) if r.exit_code == Some(0) => {}
            Ok(r) => cx.log(&format!("✗ the copy did not go down cleanly: {}", tail(&r.tail, 800))),
            Err(e) => cx.log(&format!("could not take the copy down: {e:#}")),
        }
    }
    stop_sandbox(cx, b).await;
    Ok(())
}

/// Fetches the run's base branch and the PR's head from the base repository. `refs/pull/<n>/head` holds the
/// head of a PR from a fork as well as of a branch of the repository; the merge then takes the run's exact commit.
fn fetch_command(repo: &str, run: &Run, tracking: &str) -> String {
    format!(
        "-C {repo} fetch --quiet origin {} {}",
        q(&format!("+refs/heads/{}:{tracking}", run.base_ref)),
        q(&format!("+refs/pull/{}/head:refs/remotes/origin/pr/{}", run.pr, run.pr))
    )
}

/// The project's keys for prepare, by variable, and the services whose stored key does not open. None
/// for a PR from a fork: its code runs as the sandbox's user and could read them (docs/access.md).
fn run_keys(fork: bool, stored: Vec<(String, String)>, open: impl Fn(&str) -> Result<String>) -> (serde_json::Map<String, Value>, Vec<String>) {
    let (mut keys, mut unopened) = (serde_json::Map::new(), vec![]);
    if fork {
        return (keys, unopened);
    }
    for (name, sealed) in stored {
        match open(&sealed) {
            Ok(key) => {
                keys.insert(name, Value::String(key));
            }
            Err(_) => unopened.push(name),
        }
    }
    (keys, unopened)
}

/// The PR merged onto its base in the checkout, and its text and issues in parallel. Both once:
/// after a takeover the checkout holds the running copy's build, and the tester was given this text.
async fn merge_and_read(cx: &Cx<'_>, p: &Project, run: &Run, b: &Sbx) -> Result<(Context, String)> {
    let sb = cx.sb();
    let merge_fut = cx.jr.step("merge", || async move {
        ensure_repo(cx, b, p).await?;
        // The PR is tested on its base branch as it is now. GitHub's base commit of a PR stays where it was
        // at the last push, so a rerun after newer merges would otherwise test the PR without them.
        let tracking = format!("refs/remotes/origin/{}", run.base_ref);
        git(cx, b, p, &fetch_command(&b.repo, run, &tracking), 600).await?;
        // The PR ref moved on since the run was queued (a newer push supersedes this run anyway): the run's own commit by its id.
        let has_head = sb.exec(&b.id, &format!("cd {} && git cat-file -e {}", b.repo, q(&format!("{}^{{commit}}", run.head))), 30).await?;
        if has_head.exit_code != Some(0) {
            git(cx, b, p, &format!("-C {} fetch --quiet origin {}", b.repo, q(&run.head)), 600).await?;
        }
        let read = sb.exec(&b.id, &format!("cd {} && git rev-parse --verify --quiet {}", b.repo, q(&format!("{tracking}^{{commit}}"))), 30).await?;
        let tip = read.stdout.trim().to_string();
        if read.exit_code != Some(0) || tip.len() != 40 || !tip.chars().all(|c| c.is_ascii_hexdigit()) {
            bail!("could not read {} after fetching it: {}", run.base_ref, tail(&read.stdout, 300));
        }
        if tip != run.base {
            cx.log(&format!("testing on {} at {}, newer than {} from GitHub", run.base_ref, &tip[..12], cut(&run.base, 12)));
            cx.ctx.db.update_run(run.id, &[("base", text(tip.clone()))])?;
        }
        let merge = sb
            .exec(
                &b.id,
                // On a failed merge the files in conflict follow, one per line, and the merge is undone.
                &format!(
                    "cd {} && git checkout --quiet --force --detach {} && git clean -fdq && {{ git -c user.name=gespann -c user.email=verify@gespann.app merge --quiet --no-edit {} 2>&1 || {{ s=$?; git -c core.quotePath=false diff --name-only --diff-filter=U | sed 's/^/{UNMERGED}/'; git merge --abort >/dev/null 2>&1; exit $s; }}; }}",
                    b.repo, tip, run.head
                ),
                120,
            )
            .await?;
        if merge.exit_code != Some(0) {
            let files: Vec<String> = merge.stdout.split('\n').filter_map(|l| l.strip_prefix(UNMERGED)).map(String::from).collect();
            if !files.is_empty() {
                return Err(MergeConflict(files).into());
            }
            bail!("PR head does not merge onto {}: {}", run.base_ref, tail(&merge.stdout, 500));
        }
        Ok(tip)
    });
    let context_fut = cx.jr.step("context", || async move {
        let c = cx.ctx.ui.context(run.id).await?;
        // The issues the PR resolves set its goal. When GitHub does not list them, the tester judges from
        // diff and PR text alone, as for a PR without issues, and the run says so.
        if let Some(unread) = &c.unread {
            cx.log(&format!("✗ {unread}"));
        }
        if !c.issues.is_empty() {
            let refs = c.issues.iter().map(|i| i.reference.as_str()).collect::<Vec<_>>().join(", ");
            cx.log(&format!("linked {}: {refs}", if c.issues.len() == 1 { "issue" } else { "issues" }));
        }
        Ok(c)
    });
    let (base, c): (Result<String>, Result<Context>) = tokio::join!(merge_fut, context_fut);
    let base = base?;
    Ok((c?, base))
}

#[derive(Debug, Deserialize)]
struct Prepared {
    ok: bool,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    mirror: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

/// What the tester wrote to progress.json, read while it works and once more when it is done.
async fn read_tester(cx: &Cx<'_>, b: &Sbx, run_id: i64, file: &str) {
    let raw = cx.sb().read_file(&b.id, file).await.ok().flatten();
    set_progress(&cx.ctx.db, run_id, |x| merge_tester(&x, raw.as_deref(), &now()));
}

/// Copy up, tester, then always finish: verdict and teardown, even when the copy or the tester failed.
#[allow(clippy::too_many_arguments)]
/// `data`: the data script the repair wrote for this run, set up on the copy before the tester starts.
/// `claims`: the test on the base branch, of these checks only (`on_base`); it leaves the run's progress alone.
async fn attempt(cx: &Cx<'_>, p: &Project, run: &Run, b: &Sbx, gid: &str, dir: &str, pr: &Context, n: u32, data: Option<&str>, claims: Option<&[Value]>) -> Result<Attempt> {
    let sb = cx.sb();
    let k = |s: &str| format!("a{n}.{s}");
    let mut recording = false;
    let mut error = None;
    if let Err(e) = attempt_tester(cx, p, run, b, gid, dir, pr, n, data, claims, &mut recording).await {
        cx.log(&format!("✗ {e:#}"));
        let e = cut(&cx.public(&format!("{e:#}")), 4000);
        // The test on the base branch only says why it could not confirm a mark; the run's error stays the PR's.
        if claims.is_some() {
            error = Some(e);
        } else if !cx.stopped() {
            cx.ctx.db.update_run(run.id, &[("error", text(e))])?;
        }
    }

    if claims.is_none() {
        stage(cx, run.id, n, Stage::Verdict).await;
    }
    let wait = if cx.stopped() { 0 } else { 600 };
    let command = with_env(b, &format!("cd {} && gespann verify finish --recipe {} --pr {} --head {} --base {} --run {gid} --dir {dir} --wait {wait}", b.repo, b.recipe, run.pr, run.head, run.base));
    let rec = format!("{dir}/out/recording.mp4");
    let rec = &rec;
    // The recording is already closed; trimming leading black frames runs alongside copy teardown.
    let (fin, _) = tokio::join!(
        async { long(cx, b, &k("finish"), &command, Duration::from_secs(30 * 60), &never).await.unwrap_or_else(|e| LongResult { exit_code: None, tail: format!("{e:#}"), timed_out: false }) },
        async {
            if recording {
                // First the short video of the change, from the untrimmed recording the window counts from.
                let db = &cx.ctx.db;
                let _ = cx
                    .jr
                    .step(&k("record.clip"), || async move {
                        let progress = db.run(run.id)?.and_then(|r| parse_progress(r.progress.as_deref()));
                        let poll = sb.min_poll().max(Duration::from_secs(2)).as_secs_f64();
                        if let Some((start, length)) = progress.as_ref().and_then(|p| change_window(p, poll)) {
                            let _ = sb.exec(&b.id, &clip_recording_script(rec, &format!("{dir}/out/{CLIP}"), start, length), 300).await;
                        }
                        // With a feature flag, one clip per state, shown side by side: off as on the base, on with the change.
                        for (state, start, length) in progress.as_ref().map(|p| flag_windows(p, poll)).unwrap_or_default() {
                            let _ = sb.exec(&b.id, &clip_recording_script(rec, &format!("{dir}/out/{}", flag_clip(state)), start, length), 300).await;
                        }
                        Ok(())
                    })
                    .await;
                let _ = cx
                    .jr
                    .step(&k("record.finish"), || async move {
                        let _ = sb.exec(&b.id, &finish_recording_script(rec), 300).await;
                        Ok(())
                    })
                    .await;
                // With the mirror, each screen size cut out on its own, for the run page and PR comment: from the
                // clip of the change, which they lead with, else from the whole test.
                let _ = cx
                    .jr
                    .step(&k("record.sizes"), || async move {
                        let crops = video_crops(sb.read_file(&b.id, &format!("{dir}/work/{MIRROR_CROPS}")).await.ok().flatten().as_deref());
                        if crops.is_empty() {
                            return Ok(());
                        }
                        let clip = format!("{dir}/out/{CLIP}");
                        let has_clip = sb.exec(&b.id, &format!("test -s {}", q(&clip)), 30).await.is_ok_and(|r| r.exit_code == Some(0));
                        let (from, name) = if has_clip { (clip.as_str(), CLIP) } else { (rec.as_str(), "recording.mp4") };
                        let outs: Vec<(String, u32, u32, u32, u32)> = crops.iter().map(|c| (format!("{dir}/out/{}", size_file(name, &c.id)), c.w, c.h, c.x, c.y)).collect();
                        let _ = sb.exec(&b.id, &crop_sizes_script(from, &outs), 600).await;
                        Ok(())
                    })
                    .await;
                // The PR comment's GIF of the tester's path, from the plain clip before it gets the cards. Without one the comment stays as it was.
                let _ = cx
                    .jr
                    .step(&k("record.gif"), || async move {
                        match sb.exec(&b.id, &gif_script(&format!("{dir}/out")), 300).await {
                            Ok(r) => {
                                if let Some(line) = r.stdout.lines().find(|l| l.starts_with("gif ")) {
                                    let w: Vec<&str> = line.split(' ').collect();
                                    if let [_, from, speed, width, bytes] = w[..] {
                                        let kb = bytes.parse::<f64>().unwrap_or(0.0) / 1024.0;
                                        cx.log(&format!("the PR comment shows {from} as a GIF: {speed}x speed, {width} px wide, {} KB", js_num(kb.round())));
                                    }
                                }
                                for why in r.stdout.lines().filter_map(|l| l.strip_prefix("no gif: ")) {
                                    cx.log(&format!("✗ the PR comment has no GIF: {}", cut(why, 300)));
                                }
                            }
                            Err(e) => cx.log(&format!("✗ the PR comment has no GIF: {e:#}")),
                        }
                        Ok(())
                    })
                    .await;
                // Last, once every video is cut: the gespann intro and outro, since the videos are linked from public PRs.
                let _ = cx
                    .jr
                    .step(&k("record.brand"), || async move {
                        let (intro, outro) = (format!("{dir}/work/replay-intro.png"), format!("{dir}/work/replay-outro.png"));
                        let put = async { sb.write_file(&b.id, &intro, REPLAY_INTRO).await?; sb.write_file(&b.id, &outro, REPLAY_OUTRO).await };
                        if let Err(e) = put.await {
                            cx.log(&format!("✗ the videos have no gespann intro and outro: {e:#}"));
                            return Ok(());
                        }
                        match sb.exec(&b.id, &brand_videos_script(&format!("{dir}/out"), &intro, &outro), 900).await {
                            Ok(r) => {
                                let branded = r.stdout.lines().filter(|l| l.starts_with("branded ")).count();
                                if branded > 0 {
                                    cx.log(&format!("{branded} videos open and end with the gespann intro and outro"));
                                }
                                for line in r.stdout.lines().filter(|l| l.starts_with("not branded ")) {
                                    cx.log(&format!("✗ {}", cut(line, 300)));
                                }
                                if r.exit_code != Some(0) {
                                    cx.log(&format!("✗ adding the gespann intro and outro stopped (exit {}): {}", js_code(r.exit_code), cut(r.stderr.trim(), 300)));
                                }
                            }
                            Err(e) => cx.log(&format!("✗ the videos have no gespann intro and outro: {e:#}")),
                        }
                        Ok(())
                    })
                    .await;
            }
        }
    );
    let result = sb.read_file(&b.id, &format!("{dir}/work/result.json")).await.ok().flatten();
    let teardown = last_json::<Finished>(&fin.tail).unwrap_or_default().teardown_errors;
    if !teardown.is_empty() {
        cx.log(&format!("✗ the copy did not go down cleanly: {}", cut(&teardown.join("; "), 800)));
    }
    let clean = teardown.is_empty();
    // A stopped attempt has no verdict: what finish judged is only the cut-off tester.
    if cx.stopped() {
        return Ok(Attempt::failed(clean));
    }
    let Some(result) = result else {
        cx.log(&format!("finish did not report: {}", tail(&fin.tail, 400)));
        return Ok(Attempt { error, ..Attempt::failed(clean) });
    };
    let r: Value = serde_json::from_str(&result)?;
    let outcome = r["outcome"].as_str().unwrap_or("FAIL").to_string();
    cx.note(&k("log.verdict"), &format!("verdict: {outcome}")).await;
    Ok(Attempt { judged: Some(r["judged"].clone()).filter(|j| !j.is_null()), outcome, clean, error })
}

/// The part of an attempt that may fail: the copy up, the prompt, the tester and its recording.
#[allow(clippy::too_many_arguments)]
async fn attempt_tester(cx: &Cx<'_>, p: &Project, run: &Run, b: &Sbx, gid: &str, dir: &str, pr: &Context, n: u32, data: Option<&str>, claims: Option<&[Value]>, recording_out: &mut bool) -> Result<()> {
    let (db, sb) = (&cx.ctx.db, cx.sb());
    let k = |s: &str| format!("a{n}.{s}");
    // Fresh each time: a run that starts again must not show a lost attempt's proof. Once per attempt:
    // after a takeover the dir holds the running copy and tester.
    cx.jr
        .step(&k("dir"), || async move {
            sb.exec(&b.id, &format!("rm -rf {dir} && mkdir -p {dir}/work {dir}/out"), 30).await?;
            // The base tester gets its checks in the prompt; the PR text, issues and images are the PR's.
            if claims.is_some() {
                return Ok(());
            }
            sb.write_file(&b.id, &format!("{dir}/work/pr.md"), pr.pr_text.as_bytes()).await?;
            if !pr.issues.is_empty() {
                sb.write_file(&b.id, &format!("{dir}/work/issues.md"), pr.issues_md.as_bytes()).await?;
                // finish reads the refs to require one goal per issue.
                let refs: Vec<Value> = pr.issues.iter().map(|i| json!({ "ref": i.reference, "url": i.url })).collect();
                sb.write_file(&b.id, &format!("{dir}/work/issues.json"), format!("{}\n", Value::Array(refs)).as_bytes()).await?;
            }
            // The UI saved the images of the PR text and its issues next to the run; the tester compares the copy with them.
            let local = format!("{}/runs/{}", cx.ctx.cfg.data_dir, run.id);
            let mut given = vec![];
            for r in pr.references.iter().filter(|r| is_given(&r.file)) {
                // A target the tester never sees cannot be checked: the attempt fails instead of passing without it.
                let bytes = std::fs::read(format!("{local}/{}", r.file)).map_err(|e| anyhow!("could not hand {} to the tester: {e}", r.file))?;
                sb.write_file(&b.id, &format!("{dir}/work/references/{}", r.file), &bytes).await?;
                given.push(json!({ "file": r.file, "from": r.from, "alt": r.alt }));
            }
            if !given.is_empty() {
                // finish reads the list to require one entry per image.
                sb.write_file(&b.id, &format!("{dir}/work/references.json"), format!("{}\n", Value::Array(given)).as_bytes()).await?;
            }
            Ok(())
        })
        .await?;
    // The sizes are kept with the step: a change on the Setup page mid-run must not resize the running screen.
    let viewports: Vec<Viewport> = cx
        .jr
        .step(&k("screen"), || async move {
            let viewports = viewports_of(&web_viewports(&db.project(p.id)?.unwrap_or_else(|| p.clone())));
            // The browser window has to fit the largest size on the sandbox's screen, or screenshots cut it off.
            // Before the copy comes up: a new screen ends whatever ran on the old one.
            let file = format!("{}/.gespann-screen", sb.home(&b.id));
            match screen_for(&viewports) {
                Some(screen) => sb.write_file(&b.id, &file, format!("{screen}\n").as_bytes()).await?,
                // A sandbox kept from an earlier job may still hold that job's size; without sizes the screen goes
                // back to the sandbox's own (a hosted sandbox service sizes its screen from the file too).
                None => sb.exec(&b.id, &format!("rm -f {}", q(&file)), 30).await.map(|_| ())?,
            }
            sb.ensure_running(&b.id).await?;
            Ok(viewports)
        })
        .await?;
    cx.note(&k("log.copy"), if claims.is_some() { "bringing a copy of the base branch up" } else { "bringing the copy up" }).await;
    if claims.is_none() {
        stage(cx, run.id, n, Stage::Copy).await;
    }
    let cancelled = || cx.stopped();
    // Two sizes or more: prepare also starts the mirror, which shows the copy at every size at once.
    let sizes = if viewports.len() > 1 { format!(" --sizes {}", viewports.iter().map(|v| v.id.as_str()).collect::<Vec<_>>().join(",")) } else { String::new() };
    // The project's keys for its outside services (docs/access.md), for prepare alone: it reads and
    // deletes the file at once and hands a key only to PRs that change that service's code. Written
    // once: a takeover attaches to the running prepare, which has taken the file already.
    let keys_file = format!("{dir}/keys.json");
    let keys_file = &keys_file;
    // Always written, `{}` without keys: without `--keys` prepare would take keys from the sandbox's own environment.
    // A PR from a fork gets `{}` and `--fork`: every outside service runs as a fake.
    cx.jr
        .step(&k("keys"), || async move {
            let stored = if run.fork { vec![] } else { db.access_keys(p.id)? };
            let (keys, unopened) = run_keys(run.fork, stored, |sealed| crate::codex::open(&cx.ctx.cfg.session_secret, sealed));
            if run.fork {
                cx.log("the PR comes from a fork: it never gets the project's keys, every outside service runs as a fake");
            }
            for name in unopened {
                cx.log(&format!("✗ the key for {name} cannot be opened; that service runs as a fake. Store it again on the Setup page."));
            }
            sb.exec(&b.id, &format!("umask 077 && : > {}", q(keys_file)), 30).await?;
            sb.write_file(&b.id, keys_file, Value::Object(keys).to_string().as_bytes()).await?;
            Ok(())
        })
        .await?;
    let fork = if run.fork { " --fork" } else { "" };
    let data = data.map(|d| format!(" --data {}", q(d))).unwrap_or_default();
    let prepare = with_env(b, &format!("cd {} && gespann verify prepare --recipe {} --pr {} --head {} --base {} --run {gid} --dir {dir}{sizes}{fork}{data} --keys {}", b.repo, b.recipe, run.pr, run.head, run.base, q(keys_file)));
    let prep = long(cx, b, &k("prepare"), &prepare, Duration::from_secs(60 * 60), &cancelled).await;
    // prepare deleted it when it started; this covers a prepare that never ran.
    let _ = sb.exec(&b.id, &format!("rm -f {}", q(keys_file)), 30).await;
    let prep = prep?;
    let prepared = last_json::<Prepared>(&prep.tail);
    let (url, mirror) = match &prepared {
        Some(Prepared { ok: true, url: Some(url), mirror, .. }) => (url.clone(), mirror.clone()),
        _ => bail!("the copy did not come up: {}", prepared.and_then(|l| l.error).unwrap_or_else(|| tail(&prep.tail, 800))),
    };
    cx.note(&k("log.up"), &format!("copy is up at {url}")).await;
    // The copy is up from here on, whatever happens before the tester starts.
    if claims.is_none() {
        stage(cx, run.id, n, Stage::Read).await;
    }

    if let Some(m) = &mirror {
        cx.note(&k("log.mirror"), &format!("every screen size side by side at {m}")).await;
    } else if viewports.len() > 1 {
        cx.note(&k("log.mirror"), "the mirror did not start: the tester checks the screen sizes one after the other").await;
    }
    let (url, viewports, mirror) = (&url, &viewports, &mirror);
    let minutes: f64 = cx
        .jr
        .step(&k("prompt"), || async move {
            let current = db.project(p.id)?.unwrap_or_else(|| p.clone());
            let recipe = recipe_check(cx, b, &b.recipe).await?;
            let addendum = match &recipe.prompt {
                Some(file) => match sb.read_file(&b.id, &format!("{}/{file}", b.project)).await? {
                    Some(t) => t,
                    None => sb.read_file(&b.id, &format!("{}/{file}", b.repo)).await?.unwrap_or_default(),
                },
                None => String::new(),
            };
            let notes = sb.read_file(&b.id, &format!("{}/NOTES.md", b.project)).await?.unwrap_or_default();
            // Every further screen size takes longer: a quarter of the recipe's time more for each when the
            // mirror shows them all at once, half when the tester repeats the checks size by size.
            let extra = if mirror.is_some() { 0.25 } else { 0.5 };
            let minutes = recipe.timeout * (1.0 + viewports.len().saturating_sub(1) as f64 * extra);
            if !viewports.is_empty() {
                let sizes = viewports.iter().map(|v| format!("{} {}x{}", v.name, v.width, v.height)).collect::<Vec<_>>().join(", ");
                cx.log(&format!("screen sizes to test: {sizes}"));
            }
            let addendum = [notes, addendum].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n\n");
            let issues: Vec<String> = pr.issues.iter().map(|i| i.reference.clone()).collect();
            let mut input = json!({
                "repo": p.repo,
                "pr": run.pr,
                "head": run.head,
                "base": run.base,
                "url": url,
                "out": format!("{dir}/out"),
                "work": format!("{dir}/work"),
                "criteria": current.criteria,
                "recipeFile": b.recipe,
                // The PR merged onto its base: the prompt reads the feature flags its diff touches from there.
                "repoDir": b.repo,
                "addendum": addendum,
                "issues": issues,
                "viewports": viewports,
            });
            if let Some(m) = mirror {
                input["mirror"] = json!(m);
            }
            if crate::sandbox::Platform::parse(&p.platform) == crate::sandbox::Platform::Macos {
                input["platform"] = json!("macos");
            }
            if let Some(note) = sb.tester_note() {
                input["testerNote"] = json!(note);
            }
            if let Some(claims) = claims {
                input["claims"] = json!(claims);
            }
            write_prompt(cx, b, if claims.is_some() { "base" } else { "tester" }, &input, &format!("{dir}/work/prompt.txt")).await?;
            Ok(minutes)
        })
        .await?;
    let rec = format!("{dir}/out/recording.mp4");
    let rec = &rec;
    // Every run should come with a video of the tester's screen; when there is none, the log says why.
    // Started once: a second recording would end the first.
    let recording: bool = cx
        .jr
        .step(&k("record"), || async move {
            // The base test proves with screenshots; its video would only take the place of the PR's.
            if claims.is_some() {
                return Ok(false);
            }
            let at = now();
            match sb.start_recording(&b.id, rec).await {
                Ok(()) => {
                    // The clip of the change counts its window from here.
                    set_progress(db, run.id, |x| Progress { recording_at: Some(at), ..x });
                    Ok(true)
                }
                Err(e) => {
                    cx.log(&format!("✗ no recording of this run: {e:#}"));
                    Ok(false)
                }
            }
        })
        .await?;
    *recording_out = recording;
    cx.note(&k("log.tester"), if claims.is_some() { "the tester runs those checks on the base branch" } else { "the tester is working" }).await;
    let progress_file = format!("{dir}/work/progress.json");
    let progress_file = &progress_file;
    let tick = |_tail: String| read_tester(cx, b, run.id, progress_file).boxed();
    let agent = agent_for(cx, p).await?;
    let command = agent_exec(b, &format!("{dir}/work/prompt.txt"), &format!("{dir}/work/last.txt"), &format!("{dir}/work/codex.jsonl"), &agent, "medium");
    let tester_key = k("tester");
    // The tester's limit grows with the screen sizes: in a fork run its access-only sign-in has to outlast it.
    let tester = with_agent_for(cx.ctx, &cx.jr, &k("signin"), p.owner_id, cx.sb(), &b.id, &agent, (minutes * 60_000.0).ceil() as i64, &tester_key, || {
        cx.jr.long(sb, &b.id, &tester_key, &command, Long { timeout: Duration::from_secs_f64(minutes * 60.0), cancelled: &cancelled, on_tick: if claims.is_some() { None } else { Some(&tick) } })
    })
    .await;
    if tester.is_ok() && claims.is_none() {
        read_tester(cx, b, run.id, progress_file).await;
    }
    if recording {
        cx.jr
            .step(&k("record.stop"), || async move {
                if let Err(e) = sb.stop_recording(&b.id).await {
                    cx.log(&format!("could not stop the recording: {e:#}"));
                }
                Ok(())
            })
            .await?;
    }
    let tester = tester?;
    cx.note(&k("log.done"), &if cx.stopped() {
        "the tester was stopped".to_string()
    } else if tester.timed_out {
        format!("the tester ran out of time ({} min)", js_num(minutes))
    } else {
        format!("the tester finished (exit {})", js_code(tester.exit_code))
    })
    .await;
    Ok(())
}

const MAX_FILE: u64 = 100 * 1024 * 1024;
/// Files of a run kept at most. With the mirror, each screenshot and video comes with one cut-out per size.
const MAX_FILES: usize = 120;

/// The part of the recording that shows what the PR changes; the run page and PR comment lead with it.
const CLIP: &str = "change.mp4";

/// The gespann cards each run video opens and ends with (assets/replay, render.sh makes them).
const REPLAY_INTRO: &[u8] = include_bytes!("../../assets/replay/replay-intro.png");
const REPLAY_OUTRO: &[u8] = include_bytes!("../../assets/replay/replay-outro.png");

/// The verdict tested a feature flag off and on.
fn tests_a_flag(judged: Option<&Value>) -> bool {
    judged.and_then(|j| j["verdict"]["flags"].as_array()).is_some_and(|f| f.iter().any(|e| e["tested"] == true))
}

/// The part of the recording with the PR's feature flags in one state ("off" or "on"); the run page
/// and PR comment show both side by side.
fn flag_clip(state: &str) -> String {
    format!("change-flag-{state}.mp4")
}

fn is_image(f: &str) -> bool {
    let f = f.to_ascii_lowercase();
    [".png", ".jpg", ".jpeg", ".gif", ".webp"].iter().any(|e| f.ends_with(e))
}

/// `reference-<n>.<image type>`: an image of the PR text or an issue the UI saved in the run's directory (references.ts).
/// Kept as a run file, so the run page and the PR comment show it.
fn is_reference(f: &str) -> bool {
    f.strip_prefix("reference-").and_then(|rest| rest.split_once('.')).is_some_and(|(n, _)| !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit())) && is_image(f)
}

/// An image the tester gets: a `reference-<n>`, or a `private-reference-<n>` of a Linear or Jira issue on a
/// public repository, which never becomes a run file (anyone may open a run file's link in the PR comment).
fn is_given(f: &str) -> bool {
    is_reference(f.strip_prefix("private-").unwrap_or(f))
}

fn is_video(f: &str) -> bool {
    let f = f.to_ascii_lowercase();
    f.ends_with(".mp4") || f.ends_with(".webm")
}

/// The proof copied to the server, kept in the journal so a takeover after the sandbox's copy is
/// gone does not copy again.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Collected {
    files: Vec<String>,
    alias: BTreeMap<String, String>,
    complete: bool,
}

/// Copies the run's proof to the server. Screenshots of the same screen are copied once; `alias`
/// maps each skipped one to the screenshot that was kept.
async fn collect(cx: &Cx<'_>, b: &Sbx, run: &Run, out: &str, dedupe: bool) -> Result<Collected> {
    let sb = cx.sb();
    // Names and sizes with POSIX tools only: a Mac's BSD find has no -printf.
    let ls = sb.exec(&b.id, &list_command(out), 30).await?;
    let (small, big) = by_size(&ls.stdout, MAX_FILE);
    for (name, size) in big {
        let mb = size as f64 / 1024f64.powi(2);
        cx.log(&format!("✗ {name} is too large to keep ({} MB, limit 100 MB)", js_num(mb.round())));
    }
    let valid = |f: &str| !f.is_empty() && f.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c));
    // A tester's file must not replace an image of the PR or its issues on the server.
    let all: Vec<String> = small.into_iter().filter(|f| valid(f) && !is_given(f) && (is_image(f) || is_video(f) || f == "verdict.json")).collect();
    // The GIF of the tester's path is no screenshot: it never stands in for one.
    let images: Vec<String> = all.iter().filter(|f| is_image(f) && *f != GIF).cloned().collect();
    let thumbs = if dedupe && !images.is_empty() { sb.exec(&b.id, &format!("cd {} && {{ {}; }}", q(out), thumb_command(&images)), 120).await.ok() } else { None };
    let alias = same_screens(&parse_thumbs(thumbs.as_ref().map_or("", |t| t.stdout.as_str())));
    if !alias.is_empty() {
        cx.log(&format!("{} of {} screenshots show the same screen as another one; kept one of each", alias.len(), images.len()));
    }
    // The recording first, then its GIF: the run's main proof must not fall behind a long list of screenshots.
    let mut names: Vec<String> = all.into_iter().filter(|f| !alias.contains_key(f)).collect();
    names.sort_by_key(|f| (!is_video(f), f != GIF));
    let dir = format!("{}/runs/{}", cx.ctx.cfg.data_dir, run.id);
    std::fs::create_dir_all(&dir)?;
    let downloads: Vec<(String, Result<Vec<u8>>)> = stream::iter(names.iter().take(MAX_FILES).cloned())
        .map(|f| async move {
            let data = sb.download(&b.id, &format!("{out}/{f}")).await;
            (f, data)
        })
        .buffered(4)
        .collect()
        .await;
    let mut saved = vec![];
    for (f, res) in downloads {
        match res.and_then(|bytes| Ok(std::fs::write(format!("{dir}/{f}"), bytes)?)) {
            Ok(()) => saved.push(f),
            Err(e) => cx.log(&format!("could not copy {f}: {e:#}")),
        }
    }
    let complete = ls.exit_code == Some(0) && saved.len() == names.len();
    // The images the tester compared the copy with are kept with the run, so the run page and the comment show both.
    let mut refs: Vec<String> = std::fs::read_dir(&dir)?.filter_map(|e| e.ok()?.file_name().into_string().ok()).filter(|f| is_reference(f)).collect();
    refs.sort_by_key(|f| f.trim_start_matches("reference-").split('.').next().and_then(|n| n.parse::<u32>().ok()).unwrap_or(u32::MAX));
    saved.extend(refs);
    Ok(Collected { complete, files: saved, alias })
}

/// The server now has the proof: the sandbox's copy of it goes, of both attempts. The work folders
/// stay; their state.json says what may still be up.
async fn drop_proof(cx: &Cx<'_>, b: &Sbx, run: &Run) -> Result<()> {
    cx.jr
        .step("drop", || async move {
            let (first, again) = gespann_ids(run);
            let outs = [first, again, base_id(run)].map(|id| format!("{}/runs/{id}/out", b.gespann)).join(" ");
            let _ = cx.sb().exec(&b.id, &format!("rm -rf {outs}"), 120).await;
            Ok(())
        })
        .await
}

/// Prints `<size> <name>` for each file of the current directory, on Linux and macOS alike.
/// Symbolic links are skipped: the tester could point one at a file outside the proof directory.
const LIST_FILES: &str = r#"for f in * .[!.]*; do [ -f "$f" ] && [ ! -L "$f" ] && printf '%s %s\n' "$(wc -c < "$f" | tr -d ' ')" "$f"; done; true"#;

/// Lists `dir` with `LIST_FILES`. Grouped: a directory that cannot be entered fails the listing, so the
/// collection does not count as complete.
fn list_command(dir: &str) -> String {
    format!("cd {} 2>/dev/null && {{ {LIST_FILES}; }}", q(dir))
}

/// `LIST_FILES` output split into names up to `max` bytes and (name, size) of bigger files.
fn by_size(listing: &str, max: u64) -> (Vec<String>, Vec<(String, u64)>) {
    let (mut small, mut big) = (vec![], vec![]);
    for line in listing.lines() {
        let Some((size, name)) = line.split_once(' ') else { continue };
        let Ok(size) = size.parse::<u64>() else { continue };
        if size > max {
            big.push((name.to_string(), size));
        } else {
            small.push(name.to_string());
        }
    }
    (small, big)
}

/// The project's screen sizes; none for a macOS project: the iOS Simulator shows the device's own screen.
fn web_viewports(p: &Project) -> String {
    if crate::sandbox::Platform::parse(&p.platform) == crate::sandbox::Platform::Macos {
        String::new()
    } else {
        p.viewports.clone()
    }
}

#[cfg(test)]
mod listing_tests {
    use super::{by_size, list_command};

    #[test]
    fn files_are_listed_with_their_sizes_without_gnu_find() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.png"), b"12345").unwrap();
        std::fs::write(dir.path().join("verdict.json"), b"{}").unwrap();
        std::fs::write(dir.path().join("big.mp4"), vec![0u8; 2048]).unwrap();
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        std::os::unix::fs::symlink("/etc/hosts", dir.path().join("hosts.png")).unwrap();
        let out = std::process::Command::new("bash").arg("-c").arg(list_command(&dir.path().to_string_lossy())).output().unwrap();
        assert!(out.status.success());
        let (mut small, big) = by_size(&String::from_utf8_lossy(&out.stdout), 1024);
        small.sort();
        assert_eq!(small, ["a.png", "verdict.json"]);
        assert_eq!(big, [("big.mp4".to_string(), 2048)]);
        assert_eq!(by_size("", 10), (vec![], vec![]), "an empty directory");
        let missing = std::process::Command::new("bash").arg("-c").arg(list_command("/nonexistent-gespann-dir")).output().unwrap();
        assert!(!missing.status.success(), "a directory that is not there fails the listing");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_uis_saved_images_count_as_references() {
        for f in ["reference-1.png", "reference-12.jpg", "reference-3.webp"] {
            assert!(is_reference(f), "{f}");
        }
        for f in ["reference-.png", "reference-1.svg", "reference-a.png", "my-reference-1.png", "reference-1", "private-reference-1.png"] {
            assert!(!is_reference(f), "{f}");
        }
        assert!(is_given("private-reference-1.png") && is_given("reference-2.jpg") && !is_given("private-x.png"));
    }

    #[test]
    fn the_conflict_title_names_five_files_and_counts_the_rest() {
        let files: Vec<String> = (1..=7).map(|i| format!("f{i}")).collect();
        assert_eq!(conflict_title("main", &files[..2]), "Not tested: the PR has merge conflicts with main in `f1`, `f2`");
        assert_eq!(conflict_title("main", &files), "Not tested: the PR has merge conflicts with main in `f1`, `f2`, `f3`, `f4`, `f5` and 2 more");
    }

    #[test]
    fn a_fork_run_gets_no_keys() {
        let stored = || vec![("MAC_PROVIDER_TOKEN".to_string(), "sealed-mac".to_string()), ("BROKEN".to_string(), "bad".to_string())];
        let open = |s: &str| if s == "bad" { bail!("does not open") } else { Ok(format!("key-of-{s}")) };
        let (keys, unopened) = run_keys(false, stored(), open);
        assert_eq!(Value::Object(keys), json!({ "MAC_PROVIDER_TOKEN": "key-of-sealed-mac" }));
        assert_eq!(unopened, ["BROKEN"]);
        let (keys, unopened) = run_keys(true, stored(), |_| panic!("a fork run opens no key"));
        assert!(keys.is_empty() && unopened.is_empty());
    }

    #[test]
    fn the_head_is_fetched_from_the_pr_ref_so_fork_commits_arrive_too() {
        let run = Run { pr: 12, base_ref: "main".into(), head: "a".repeat(40), ..Default::default() };
        assert_eq!(fetch_command("/r", &run, "refs/remotes/origin/main"), "-C /r fetch --quiet origin '+refs/heads/main:refs/remotes/origin/main' '+refs/pull/12/head:refs/remotes/origin/pr/12'");
    }

    #[test]
    fn each_attempt_takes_its_own_twelve_characters_of_the_token() {
        let run = Run { token: "0123456789abcdefghijklmnopqrstuv".into(), ..Default::default() };
        assert_eq!(gespann_ids(&run), ("0123456789ab".into(), "cdefghijklmn".into()));
    }

    #[test]
    fn the_base_test_gets_twelve_hex_characters_of_its_own_as_the_cli_requires() {
        let run = Run { token: "0123456789abcdef0123456789abcdef".into(), ..Default::default() };
        let id = base_id(&run);
        assert_eq!(id, "89abcdefba5e");
        assert!(id.len() == 12 && id.chars().all(|c| c.is_ascii_hexdigit()));
        let (first, again) = gespann_ids(&run);
        assert!(id != first && id != again);
    }
}
