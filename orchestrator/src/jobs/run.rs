//! One PR run: copy up, tester, verdict, copy down; then the check and the PR comment. When startup
//! fails or a gap in the copy blocks the tester, the agent can fix the copy
//! once and the tester starts again; the PR gets the result of the second attempt. A failed check the
//! tester put down to the base branch (`pre_existing`) then runs on a copy of the base without the PR:
//! the mark stays only when it fails there the same way.

use std::collections::BTreeMap;
use std::fmt;
use std::time::Duration;

use anyhow::{anyhow, bail, Context as _, Result};
use futures::{stream, FutureExt, StreamExt};
use rusqlite::types::Value as Sql;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::boxes::{add_prompt_env, agent_for, agent_step, ensure_repo, ensure_sandbox, fetch_bundle, git, js_code, js_num, last_json, long, long_prepare, quarantine_teardown, recipe_check, stop_sandbox, sync_recipe, with_env, write_prompt, Sbx};
use super::decision::{add_partial, decide, Facts, Receipt, Required, Saved};
use super::repair::{is_data_gap, keep_fixed, patch_has_credential, repair, RECIPE_PATCH};
use super::setup::{confirm_teardown, setup};
use super::{cut, never, tail, Cx};
use crate::db::{now, opt_text, text, Db, Project, Run};
use crate::journal::Long;
use crate::sandbox::scripts::{q, plan_script, still_script, videos_script_with_gaps, Cut, SizeCut, GIF, INTRO_SECS, PLAN};
use crate::sandbox::LongResult;
use crate::ui::Context;
use crate::verify::{aliased_verdict, review_claims, base_measure, change_marks, chapters, clip_gaps, clip_plan, compact_notes, compare_measure, only_pictures, resolve_on_base, still_stretches, BASE, change_window, combine, flag_windows, size_file, copy_gaps, empty_progress, merge_tester, parse_progress, same_screens, parse_thumbs, screen_for, merge_settled, settle, with_flag_notes, start_stage, thumb_command, viewports_of, with_aliases, ClipPlan, Mark, Progress, Settled, Stage, Viewport, FIRST};

/// Marks the files in conflict in the output of a failed merge.
const UNMERGED: &str = "gespann-unmerged: ";

/// Checks out the base tip and merges the PR head onto it. On a failed merge the files in conflict
/// follow, one per line, and the merge is undone.
pub(crate) fn merge_script(repo: &str, tip: &str, head: &str) -> String {
    format!(
        "cd {repo} && git checkout --quiet --force --detach {tip} && git clean -fdq && {{ git -c user.name=gespann -c user.email=verify@gespann.app merge --quiet --no-edit {head} 2>&1 || {{ s=$?; git -c core.quotePath=false diff --name-only --diff-filter=U | sed 's/^/{UNMERGED}/'; git merge --abort >/dev/null 2>&1; exit $s; }}; }}"
    )
}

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
pub(super) fn gespann_ids(run: &Run) -> (String, String) {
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
/// Fails when either did not happen: the published verdict.json and its files must match the reported
/// result, so the step is not journaled and the run does not report a verdict naming missing files.
async fn keep_first(cx: &Cx<'_>, b: &Sbx, from: &str, to: &str, prefix: &str, carried: &[String], judged: &Value) -> Result<()> {
    if !copy_proof(cx, b, from, to, prefix, carried).await {
        bail!("the screenshots of another test the combined result names did not come over");
    }
    cx.sb().write_file(&b.id, &format!("{to}/verdict.json"), format!("{:#}\n", judged["verdict"]).as_bytes()).await.context("could not write the combined verdict.json")
}

/// Copies another test's proof files from `from` to `to`, renamed with `prefix`, with their cut-outs per
/// screen size. False when any did not come over.
async fn copy_proof(cx: &Cx<'_>, b: &Sbx, from: &str, to: &str, prefix: &str, carried: &[String]) -> bool {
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
    ok
}

/// Puts what the first test settled next to the second test's work: its proof files in the second's out
/// dir, renamed with `FIRST` (and their cut-outs per screen size), and the settled verdict as
/// `work/settled.json`, which finish adds to the second test's verdict. False when any of it failed.
async fn carry_settled(cx: &Cx<'_>, b: &Sbx, s: &Settled, from: &str, dir: &str) -> bool {
    let sb = cx.sb();
    if !copy_proof(cx, b, &format!("{from}/out"), &format!("{dir}/out"), FIRST, &s.files).await {
        return false;
    }
    match sb.write_file(&b.id, &format!("{dir}/work/settled.json"), format!("{:#}\n", s.verdict).as_bytes()).await {
        Ok(()) => true,
        Err(e) => {
            cx.log(&format!("✗ could not hand the first test's result to the second: {e:#}"));
            false
        }
    }
}

/// The first test's videos of the change, when the second test made none of its own: a second test of
/// only the checks the copy blocked often runs none of the focus checks, and the run page and the PR
/// comment lead with the video of the change. They are already cut and branded. Fails when one that
/// should come over did not.
fn first_videos_command(from: &str, to: &str) -> String {
    format!(
        "f={}; t={}; fail=0; if [ ! -e \"$t/{CLIP}\" ]; then for v in \"$f\"/change.mp4 \"$f\"/change.size-*.mp4; do [ -f \"$v\" ] && [ ! -L \"$v\" ] || continue; cp -f \"$v\" \"$t/\" 2>&1 || fail=1; done; fi; for v in \"$f\"/change-flag-*.mp4; do [ -f \"$v\" ] && [ ! -L \"$v\" ] && [ ! -e \"$t/${{v##*/}}\" ] || continue; cp -f \"$v\" \"$t/\" 2>&1 || fail=1; done; exit $fail",
        q(from),
        q(to)
    )
}

/// Makes the second test's out dir show the result that counts: the merged verdict as its verdict.json,
/// which the run page and the PR link, and the first test's videos of the change when it made none.
/// Fails when either did not happen, so the run never reports a result its published files contradict.
async fn publish_merged(cx: &Cx<'_>, b: &Sbx, from: &str, to: &str, verdict: &Value) -> Result<()> {
    let sb = cx.sb();
    sb.write_file(&b.id, &format!("{to}/verdict.json"), format!("{verdict:#}\n").as_bytes()).await.context("could not write the combined verdict.json")?;
    let r = sb.exec(&b.id, &first_videos_command(from, to), 120).await.context("the first test's video of the change did not come over")?;
    if r.exit_code != Some(0) {
        bail!("the first test's video of the change did not come over: {}", cut(r.stdout.trim(), 300));
    }
    Ok(())
}

pub(crate) struct Attempt {
    counts: bool,
    judged: Option<Value>,
    /// The first test's videos, not made yet: the copy is fixed and a second test follows, whose videos
    /// the PR gets. Made later only when the first test's result stands, or only its clips when the second
    /// test needs them (`first_clips`).
    videos: Option<Windows>,
    outcome: String,
    /// The copy went down without teardown errors.
    clean: bool,
    /// Why the test on the base branch did not get to a verdict; that test leaves the run's error alone.
    error: Option<String>,
    /// A second test of only what the copy blocked: the first test's settled result is next to its own.
    retest: bool,
}

impl Attempt {
    fn failed(clean: bool) -> Attempt {
        Attempt { counts: false, judged: None, outcome: "FAIL".into(), clean, error: None, retest: false, videos: None }
    }
}

/// Retry only a completed test blocked by its copy, never an account error, a
/// withheld key, a rejected report, or an inconclusive comparison on the base.
fn retry_copy(judged: Option<&Value>) -> bool {
    let Some(j) = judged else { return false };
    j["outcome"] == "BLOCKED" && !j["access"].as_array().into_iter().flatten().any(|a| a["withheld"] == true)
        && j["verdict"]["checks"].as_array().into_iter().flatten().any(|c| c["result"] == "blocked")
}

/// Require both the runner's failed prepare for this run and its matching finish receipt.
/// A timeout, a transport error or a tester that never started for another reason is not enough.
fn startup_failure(cx: &Cx<'_>, gid: &str) -> Result<Option<String>> {
    let Some(prep) = cx.jr.stored::<LongResult>("a1.prepare")? else { return Ok(None) };
    let Some(line) = last_json::<Value>(&prep.tail) else { return Ok(None) };
    if prep.timed_out || line["run"] != gid || line["protocol"] != 2 || line["ok"] != false || line["startupRepair"] != true
        || !matches!(line["prepareFailure"]["stage"].as_str(), Some("setup" | "readiness"))
    {
        return Ok(None);
    }
    Ok(cx.jr.stored::<Facts>("a1.facts")?.and_then(|f| f.startup_failure().map(str::to_owned)))
}

/// The parts of a test's recording that become clips, from the run's progress while it is that test's:
/// kept with a test whose videos are made later, after the second test replaced the progress.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub(crate) struct Windows {
    change: Option<Cut>,
    #[serde(default)]
    gaps: Vec<(f64, f64)>,
    /// The checks the clip of the change shows, for its chapters.
    #[serde(default)]
    marks: Vec<Mark>,
    flags: Vec<Cut>,
}

fn windows(progress: Option<&Progress>, poll: f64) -> Windows {
    // The windows count from the untrimmed recording, which the script cuts them from.
    let change = progress.and_then(|p| change_window(p, poll)).map(|(start, length)| Cut { name: CLIP.into(), start, length });
    // With a feature flag, one clip per state, shown side by side: off as on the base, on with the change.
    let flags = progress.map(|p| flag_windows(p, poll)).unwrap_or_default().into_iter().map(|(state, start, length)| Cut { name: flag_clip(state), start, length }).collect();
    let gaps = progress.zip(change.as_ref()).map(|(p, c)| crate::verify::change_gaps(p, c.start, poll)).unwrap_or_default();
    let marks = progress.zip(change.as_ref()).map(|(p, c)| change_marks(p, c.start)).unwrap_or_default();
    Windows { change, flags, gaps, marks }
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

/// Which files of another test the merged result names, to copy next to the second test's proof.
enum RetestCopy {
    Settled,
    First(Vec<String>),
    None,
}

/// Merges a counted second test: settled merge, carried-over first failure, or the second result.
fn merge_retest(first: &Value, second: &Value, settled: Option<&Settled>) -> (Value, RetestCopy) {
    let (mut merged, copy) = if let Some(s) = settled {
        (merge_settled(&s.verdict, second), RetestCopy::Settled)
    } else if let Some((merged, files)) = combine(first, second) {
        (merged, RetestCopy::First(files))
    } else {
        (second.clone(), RetestCopy::None)
    };
    // A settled retry only answers blocked checks. Its prompt never uses a new report.
    if settled.is_some() || merged.get("pdd").is_none() {
        if let Some(pdd) = first.get("pdd").filter(|p| p.is_object()) {
            merged["pdd"] = pdd.clone();
        }
    }
    (with_flag_notes(Some(first), Some(second), merged), copy)
}

/// An in-sandbox copy an older worker journals under `key` (`a2.merged`, `a2.keep`, `base.keep`). The current worker
/// runs it under its own key and never fails on it: a failure becomes a line of the decision. `finished` journals
/// `key` itself (T-6), so a rolled-back worker never repeats the copy after the sandbox's proof is gone.
async fn keep_for_rollback(cx: &Cx<'_>, key: &str, copy: impl std::future::Future<Output = Result<()>>) -> Result<()> {
    if cx.jr.step_done(key)? {
        return Ok(());
    }
    cx.jr
        .step(&format!("{key}.current"), || async {
            if let Err(e) = copy.await {
                let note = cx.public(&format!("Could not keep all files: {e:#}"));
                cx.log(&note);
                cx.ctx.db.step_put(cx.job.id, &format!("{key}.verdict-note"), &serde_json::to_string(&note)?)?;
            }
            Ok(())
        })
        .await
}

pub(crate) async fn verify_run(cx: &Cx<'_>, p: &Project, run: &Run) -> Result<()> {
    let Err(e) = run_in_sandbox(cx, p, run).await else { return Ok(()) };
    let db = &cx.ctx.db;
    if cx.stopped() || !db.owns_job(cx.job)? {
        return Err(e);
    }
    if cx.jr.step_done("finished")? {
        return report_saved(cx, run.id).await;
    }
    // After the first reported finish no error fails the job without a saved verdict: the journaled facts are decided
    // as they are, also when the sandbox steps after them cannot run again (the sandbox may be gone).
    let note = cx.public(&format!("Could not finish the remaining run steps: {e:#}"));
    let step = |key: &str| db.step_get(cx.job.id, key);
    let journaled = Journaled {
        confirmed: p.confirmed_gate,
        settled: step("a2.settle")?.and_then(|raw| serde_json::from_str::<Option<Settled>>(&raw).ok()).flatten(),
        handed_over: step("a2.settled")?.as_deref() == Some("true"),
        checkout: step("base.checkout")?.as_deref() == Some("null"),
        collected: step("collect.result")?.and_then(|raw| serde_json::from_str(&raw).ok()),
        legacy: step("collect")?.and_then(|raw| serde_json::from_str(&raw).ok()),
    };
    let Some(input) = fallback_input(&attempt_facts(cx)?, journaled, &run.base_ref, note.clone()) else { return Err(e) };
    cx.log(&note);
    save_run(cx, run, input).await?;
    report_saved(cx, run.id).await
}

/// What a job that failed after the first reported finish left in its journal.
struct Journaled {
    confirmed: bool,
    /// `a2.settle` and `a2.settled`: the first test's settled result, handed to a second test of only what the copy blocked.
    settled: Option<Settled>,
    handed_over: bool,
    /// `base.checkout` went through.
    checkout: bool,
    /// `collect.result` of this worker, with the reason when the collection failed as a whole.
    collected: Option<(Collected, Option<String>)>,
    /// `collect` of an older worker.
    legacy: Option<Collected>,
}

/// The run as the journal gives it, with the gates of the normal path: only a second test that counts takes part in
/// the merge (M-1, M-11), claims are compared only for a counted result that did not fail (C-0, `on_base`) and excused
/// only by a counted base test, and a run without its files is never a PASS (D-10a).
fn fallback_input(attempts: &[Facts], j: Journaled, base_ref: &str, note: String) -> Option<FinalInput> {
    let first = attempts.first().filter(|a| a.n == 1 && a.acked)?;
    let (mut judged, mut counts, mut outcome) = (first.judged.clone(), first.counts(), first.outcome.clone());
    if let Some(second) = attempts.iter().find(|a| a.n == 2) {
        if first.startup_failure().is_some() {
            judged = second.judged.clone();
            counts = second.counts();
            outcome.clone_from(&second.outcome);
        } else if second.counts() {
            judged = merge_retest(&judged, &second.judged, j.settled.as_ref().filter(|_| j.handed_over)).0;
            counts = true;
            judged["outcome"].as_str().unwrap_or("FAIL").clone_into(&mut outcome);
        } else if second.acked && judged["verdict"].is_object() {
            add_partial(&mut judged["verdict"], &second.judged["verdict"]);
        }
    }
    let measure = counts && outcome != "FAIL" && base_measure(Some(&judged)).is_some();
    if counts && (j.confirmed || outcome != "FAIL") && !review_claims(Some(&judged), j.confirmed).is_empty() {
        let compared = attempts.iter().find(|a| a.n == ON_BASE && a.counts() && j.checkout).map(|a| &a.judged);
        judged = resolve_on_base(&judged, compared, base_ref, &note, j.confirmed).0;
    }
    if measure {
        let measured = attempts.iter().find(|a| a.n == ON_BASE && j.checkout).map(|a| &a.judged["measured"]).filter(|m| m.is_object());
        judged = compare_measure(&judged, measured, base_ref, &note);
    }
    let (col, uncollected, notes) = match (j.collected, j.legacy) {
        (Some((col, why)), _) => (col, why, vec![note]),
        (None, Some(col)) => (col, None, vec![note]),
        // Nothing was collected: the reason is the D-10a line, said once.
        (None, None) => (Collected::default(), Some(note), vec![]),
    };
    Some(FinalInput { judged: Some(with_aliases(&judged, &col.alias)), col, outcome: Some(first.outcome.clone()), notes, unread: None, uncollected, recipe_patch: None })
}

async fn run_in_sandbox(cx: &Cx<'_>, p: &Project, run: &Run) -> Result<()> {
    let (ctx, db) = (cx.ctx, &cx.ctx.db);
    cx.jr
        .step("started", || async move {
            let started = now();
            let progress = serde_json::to_string(&start_stage(&empty_progress(), Stage::Sandbox, &started, None))?;
            if !db.update_live_run(cx.job, &[("status", text("running")), ("started", text(started)), ("progress", text(progress))])? {
                bail!("run was cancelled or its job was taken over before it could start");
            }
            Ok(())
        })
        .await?;
    check(cx, run, "check.testing", "Testing the change", "An agent is testing this PR on a production-near copy.").await;
    // A cancelled takeover still owns its running tester. Continue to the normal teardown for that slot.
    if cx.stopped() && !db.slots(p.id)?.iter().any(|s| s.job_id == Some(cx.job.id)) {
        bail!("run cancelled before sandbox");
    }
    // For a run an older server queued, the server records the target commit while it decides; the checkout must contain it.
    let pinned = Run { access_base: run.access_base.clone().or(db.run(run.id)?.and_then(|r| r.access_base)), ..run.clone() };
    let run = &pinned;
    let mut b = ensure_sandbox(cx, p, "install").await?;
    if cx.jr.step_done("finished")? {
        let keep = db.step_get(cx.job.id, "decision.keep")?.and_then(|s| serde_json::from_str::<Option<i64>>(&s).ok()).flatten();
        return publish_finished(cx, p, run, &b, false, keep).await;
    }
    // A recovery already under way on the old job order still owns the checkout.
    if db.step_get(cx.job.id, "recover.sync")?.as_deref() == Some("false") && db.step_get(cx.job.id, "merge")?.is_none() {
        recover_recipe(cx, p, run, &mut b, false).await?;
    }
    let cancelled = || cx.stopped();
    let mut pr: Option<Context> = None;
    let mut base = run.base.clone();
    match merge_and_read(cx, p, run, &b).await {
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
    // A repository that keeps its recipe in `.gespann/verify.yml` tests each PR with the recipe as that PR
    // has it, so a PR that changes the copy tests itself on the changed copy. Copied once, before anything
    // else changes the checkout: the base test checks the base out later.
    let from_repo = if pr.is_some() && !cancelled() {
        match cx.jr.step("recipe.repo", || repo_recipe(cx, &b)).await? {
            Some(dir) => {
                let recipe = format!("{dir}/verify.yml");
                cx.jr.step("recipe.repo.validate", || async {
                    recipe_check(cx, &b, &recipe).await?;
                    if p.source.is_some() && p.setup != "ready" {
                        db.update_project(p.id, &[("setup", text("ready")), ("setup_error", Sql::Null)])?;
                    }
                    Ok(())
                }).await?;
                cx.note("recipe.repo.log", if run.is_branch_check(p) { "recipe: .gespann/verify.yml of this branch" } else { "recipe: .gespann/verify.yml of this PR" }).await;
                Some(dir)
            }
            None => recover_recipe(cx, p, run, &mut b, true).await?,
        }
    } else {
        // A takeover of a cancelled run still tears down with the recipe that started its copy.
        match cx.jr.stored::<Option<String>>("recipe.repo")?.flatten() {
            Some(dir) => Some(dir),
            None => cx.jr.stored::<Option<String>>("setup.repo")?.flatten(),
        }
    };
    let own;
    let b = match &from_repo {
        Some(dir) => {
            own = Sbx { project: dir.clone(), recipe: format!("{dir}/verify.yml"), ..b };
            &own
        }
        None => &b,
    };
    if !cancelled() {
        let base = base_id(run);
        // Housekeeping never fails or refuses the run: a run that fits in the space left passes as
        // before, and one that does not fails on its own write. The next run's prune tries again.
        if let Err(e) = cx.jr.step("prune.runs", || prune_runs(cx, b, [&first, &again, &base])).await {
            cx.log(&format!("could not reclaim old run data in the sandbox; the next run tries again: {e:#}"));
        }
    }
    let first_dir = format!("{}/runs/{first}", b.gespann);
    let mut dir = first_dir.clone();
    let mut a = Attempt::failed(true);
    // The first test's videos when they waited for the fix of the copy (`Attempt::videos`).
    let mut first_videos: Option<Windows> = None;
    // The data the repair set up for the attempt whose result stands; the base test gets it too.
    let mut data: Option<String> = None;
    // Suggested `.gespann/` patch when a repair fixed a repository recipe for this run only.
    let mut recipe_patch: Option<String> = None;
    // The repair changed the recipe for the project: checked on the base branch and kept after the result
    // is reported, when the project's recipe is still the version it started from.
    let mut keep: Option<i64> = None;
    if let Some(pr) = pr.as_ref().filter(|_| !cancelled()) {
        // The agent asked for this check: it is never skipped, and a quick check has no second attempt.
        let quick = run.is_branch_check(p);
        let skip = if quick { None } else { pre_prepare_triage(cx, p, run, b, &first_dir, pr, &cancelled).await? };
        if let Some(skip) = skip {
            if cancelled() {
                return stop(cx, b, run).await;
            }
            cx.note("pre_triage.log", &format!("skipped before build: {}", skip.summary)).await;
            let judged = json!({
                "outcome": "SKIP",
                "verdict": {
                    "verdict": "SKIP",
                    "goal": skip.goal,
                    "summary": skip.summary,
                    "changes": [],
                    "checks": [],
                    "proof": [],
                },
                "problems": [],
            });
            let files = cx.jr.step("pre_triage.files", || async { Ok(decision_files(cx, run, &judged, vec![], None)) }).await?;
            let input = FinalInput {
                judged: Some(judged),
                col: Collected { files, complete: true, ..Default::default() },
                outcome: Some("SKIP".into()),
                notes: vec![],
                unread: pr.unread.clone(),
                uncollected: None,
                recipe_patch: None,
            };
            save_run(cx, run, input).await?;
            return publish_finished(cx, p, run, b, true, None).await;
        }
        a = attempt(cx, p, run, b, &first, &dir, pr, 1, None, None, None).await?;
        first_videos = a.videos.take();
        let startup = if !a.counts && a.clean && !cancelled() { startup_failure(cx, &first)? } else { None };
        let gaps = if a.counts { copy_gaps(a.judged.as_ref()) } else { vec![] };
        let retry_only = p.confirmed_gate && a.counts && gaps.is_empty() && retry_copy(a.judged.as_ref());
        // The repository's own recipe changes through PRs only: repair runs on the run's copy and emits a suggested diff.
        if (startup.is_some() || gaps.iter().any(|g| !is_data_gap(g))) && from_repo.is_some() && !quick {
            cx.log("the recipe comes from .gespann/ in the repository; trying a run-only fix to suggest recipe-patch.diff");
        }
        if (startup.is_some() || !gaps.is_empty() || retry_only) && a.clean && !quick && !cancelled() {
            for g in &gaps {
                cx.log(&format!("blocked by the copy, not the change: {} → {}", g["expect"].as_str().unwrap_or(""), g["fix"].as_str().unwrap_or("")));
            }
            let message = if retry_only {
                "A check was blocked without a proposed fix. Retrying the copy once."
            } else if startup.is_some() {
                "The copy did not start. The agent checks whether the recipe can be fixed."
            } else {
                "The copy lacked something the test needs. The agent adds it, then the test runs again."
            };
            check(cx, run, "check.fixing", "Fixing the test environment", message).await;
            // One repair at a time per project, each on the recipe saved before it. Held for the repair only:
            // the fix is kept apart (`repair.snapshot`) and saved after the report, and only when no other
            // run saved a newer recipe meanwhile (`keep_fixed`).
            let fixed = if retry_only {
                Some(super::repair::Fixed::default())
            } else {
                let lock_wait = crate::timing::Span::start(2, "Repair lock wait");
                let _held = ctx.locks.lock("repairing", p.id).await;
                lock_wait.end("ok");
                crate::timing::boundary(2, "Repair", None);
                // A recipe from the repository is the PR's own: the project's saved one never replaces it.
                let synced = if from_repo.is_some() { Ok(false) } else { cx.jr.step("repair.sync", || sync_recipe(cx, p, b)).await };
                match synced {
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
                        repair(cx, p, run, b, &gaps, startup.as_deref(), from_repo.is_some()).await.unwrap_or_else(|e| { cx.log(&format!("could not repair the copy: {e:#}")); None })
                    }
                }
            };
            if !retry_only {
                crate::timing::boundary(2, "Repair", Some(if fixed.is_some() { "ok" } else { "error" }));
            }
            // Only the project's saved recipe is ever kept: a recipe from the repository changes through PRs.
            keep = fixed.as_ref().filter(|f| f.keep && from_repo.is_none()).map(|f| f.base);
            if fixed.is_some() {
                check(cx, run, "check.again", "Testing the change again", "The agent retries the blocked steps once.").await;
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
                // Only what the copy blocked is tested again; every check that passed or failed stands. Kept with
                // the step: after a takeover the merge works from the same first result.
                let first_judged = a.judged.as_ref();
                let settled: Option<Settled> = cx.jr.step("a2.settle", || async move { Ok(first_judged.and_then(settle)) }).await?;
                if let Some(s) = &settled {
                    let n = s.retest["checks"].as_array().map_or(0, Vec::len);
                    cx.note("a2.log.retest", &format!("the second test runs the {n} blocked {} again; the first test's other {} stand", if n == 1 { "check" } else { "checks" }, s.retest["settled"].as_array().map_or(0, Vec::len))).await;
                }
                crate::timing::boundary(2, "Retest", None);
                let second = attempt(cx, p, run, b, &again, &again_dir, pr, 2, fixed.as_ref().and_then(|f| f.data.as_deref()), None, settled.as_ref().map(|s| (s, first_dir.as_str()))).await;
                crate::timing::boundary(2, "Retest", Some(second.as_ref().map_or("error", |a| if a.counts { a.outcome.as_str() } else { "error" })));
                let second = second?;
                if startup.is_some() {
                    // There was no tester on the first attempt. Use the full retry, including
                    // its own errors and proof, and never publish an unverified startup fix.
                    if second.counts && second.clean {
                        recipe_patch = fixed.as_ref().and_then(|f| f.patch.clone());
                    } else {
                        keep = None;
                    }
                    a = second;
                    dir = again_dir;
                } else if let (true, Some(first_judged), Some(second_judged)) = (second.counts, a.judged.as_ref(), second.judged.as_ref()) {
                    // W-1, M-1, M-11: only a second test that counts takes part in the merge.
                    let (from, to) = (format!("{first_dir}/out"), format!("{again_dir}/out"));
                    let (merged, copy) = merge_retest(first_judged, second_judged, settled.as_ref().filter(|_| second.retest));
                    let outcome = merged["outcome"].as_str().unwrap_or("FAIL").to_owned();
                    match copy {
                        RetestCopy::Settled => {
                            cx.note("a2.log.merged", &format!("verdict: {outcome}, both tests together")).await;
                            if let Some(w) = &first_videos {
                                first_clips(cx, b, run, &first_dir, &to, w).await;
                            }
                            keep_for_rollback(cx, "a2.merged", publish_merged(cx, b, &from, &to, &merged["verdict"])).await?;
                        }
                        RetestCopy::First(files) => {
                            cx.log(&format!("verdict: FAIL, the second test ended {} but the first one found a fault in the change", second.outcome));
                            keep_for_rollback(cx, "a2.keep", keep_first(cx, b, &from, &to, FIRST, &files, &merged)).await?;
                        }
                        RetestCopy::None => {}
                    }
                    a = Attempt { judged: Some(merged), outcome, ..second };
                    dir = again_dir;
                    data = fixed.as_ref().and_then(|f| f.data.clone());
                    recipe_patch = fixed.as_ref().and_then(|f| f.patch.clone());
                } else {
                    // M-11: the failures a reported second test found still count; nothing else of it does.
                    let partial: Option<Facts> = db.step_get(cx.job.id, "a2.facts")?.and_then(|raw| serde_json::from_str(&raw).ok());
                    if let (Some(partial), Some(j)) = (partial.filter(|f| f.acked), a.judged.as_mut()) {
                        let files = add_partial(&mut j["verdict"], &partial.judged["verdict"]);
                        if !copy_proof(cx, b, &format!("{again_dir}/out"), &format!("{first_dir}/out"), "second-", &files).await {
                            cx.log("✗ could not keep every file of the second test's failures");
                        }
                    }
                    a.clean &= second.clean;
                    cx.log("the second test did not count; the result of the first test stands");
                    if !cancelled() {
                        db.update_run(run.id, &[("error", opt_text(before))])?;
                    }
                }
            }
        }
    }
    let first_outcome = a.outcome.clone();
    let timed = base_measure(a.judged.as_ref()).is_some();
    let first_media = async {
        if let Some(w) = first_videos.as_ref().filter(|_| dir == first_dir && !cancelled()) {
            if first_outcome == "SKIP" {
                let _ = cx.sb().exec(&b.id, &format!("rm -f {} {}", q(&format!("{first_dir}/out/recording.mp4")), q(&format!("{first_dir}/work/recording.raw.mp4"))), 30).await;
                cx.note("a1.log.stands", "skipped videos for SKIP").await;
            } else {
                let t = std::time::Instant::now();
                let keep_whole = first_outcome != "PASS";
                make_videos(cx, b, run, &first_dir, 1, Some(w), true, keep_whole, &cancelled).await;
                cx.note("a1.log.stands", &format!("the first test's result stands: its videos took {} s", t.elapsed().as_secs())).await;
            }
        }
    };
    // Only screenshots may follow a terminal verdict. A failure investigation
    // or a speed comparison must still finish before the decision.
    let claims = review_claims(a.judged.as_ref(), p.confirmed_gate);
    let pictures = a.counts && a.clean && a.outcome == "PASS" && !run.is_branch_check(p)
        && only_pictures(&claims, timed)
        && !cx.jr.step_done("base.checkout")?;
    let comparison = async {
        if pictures { return Ok(a); }
        if let Some(pr) = pr.as_ref().filter(|_| !cancelled()) {
            on_base(cx, p, run, b, &dir, pr, data.as_deref(), a).await
        } else {
            Ok(a)
        }
    };
    // A speed claim is timed on the base in this sandbox: the videos must not take its CPU meanwhile.
    let a = if timed {
        first_media.await;
        comparison.await?
    } else {
        let (compared, ()) = tokio::join!(comparison, first_media);
        compared?
    };
    if cancelled() {
        return stop(cx, b, run).await;
    }
    if !a.clean {
        keep = None;
    }
    // A run with merge conflicts tested nothing, so it has no outcome rather than a FAIL.
    let conflict = db.run(run.id)?.and_then(|r| r.conflict);
    let outcome = if conflict.is_some() { None } else { Some(a.outcome.clone()) };
    // Several screen sizes: the same page at two sizes can look alike on a small thumbnail, and each size needs its own proof.
    // A tested feature flag too: its off and on screenshots often differ in one button and are shown side by side.
    let sizes = viewports_of(&web_viewports(&db.project(p.id)?.unwrap_or_else(|| p.clone()))).len();
    let out = format!("{dir}/out");
    // Before and after too: a changed heading or label can look the same on a thumbnail.
    let dedupe = !pictures && sizes < 2 && !tests_a_flag(a.judged.as_ref()) && !has_before(a.judged.as_ref());
    let first_out = format!("{first_dir}/out");
    let (col, collection_note): (Collected, Option<String>) = cx
        .jr
        .step("collect.result", || async {
            // An upgrading worker must reuse the original collection, even if its source has gone.
            if let Some(col) = cx.jr.stored("collect")? {
                return Ok((col, None));
            }
            Ok(collect(cx, b, run, &out, &first_out, dedupe)
                .await
                .map(|col| (col, None))
                .unwrap_or_else(|e| (Collected::default(), Some(format!("Could not collect the run files: {}", cx.public(&format!("{e:#}")))))))
        })
        .await?;
    if cancelled() {
        return stop(cx, b, run).await;
    }
    // S-7: the tester's own report of the attempt whose result stands, next to the decided `verdict.json`.
    let n = if dir == first_dir { 1 } else { 2 };
    if db.step_get(cx.job.id, &format!("a{n}.tester-file"))?.as_deref() == Some("true") {
        cx.jr
            .step("tester.original", || async {
                if let Ok(raw) = cx.sb().download(&b.id, &format!("{dir}/work/tester-verdict.json")).await {
                    let filtered = match serde_json::from_slice::<Value>(&raw) {
                        Ok(mut verdict) => {
                            cx.jr.json(&mut verdict, "verdict");
                            serde_json::to_vec(&verdict).unwrap_or_else(|_| cx.public(&String::from_utf8_lossy(&raw)).into_bytes())
                        }
                        Err(_) => cx.public(&String::from_utf8_lossy(&raw)).into_bytes(),
                    };
                    let dest = std::path::Path::new(&ctx.cfg.data_dir).join("runs").join(run.id.to_string());
                    if let Err(e) = std::fs::create_dir_all(&dest).and_then(|_| std::fs::write(dest.join("tester-verdict.json"), filtered)) {
                        cx.log(&format!("could not keep tester-verdict.json: {e}"));
                    }
                }
                Ok(())
            })
            .await?;
    }
    let complete = col.complete;
    let input = FinalInput { judged: a.judged.map(|j| with_aliases(&j, &col.alias)), col, outcome, notes: vec![], unread: pr.as_ref().and_then(|c| c.unread.clone()), uncollected: collection_note, recipe_patch };
    // Kept for a takeover after `finished`, which reports and keeps the repaired recipe without running the test again.
    let _: Option<i64> = cx.jr.step("decision.keep", || async { Ok(keep) }).await?;
    if pictures {
        let _: PictureRequest = cx.jr.step("pictures.request", || async {
            Ok(PictureRequest { dir, project: b.project.clone(), recipe: b.recipe.clone(), data })
        }).await?;
    }
    save_run(cx, run, input).await?;
    publish_finished(cx, p, run, b, complete && a.clean, keep).await
}

/// The decision and its evidence are durable. GitHub can publish while the worker cleans the
/// sandbox. Both operations finish before the job releases its slot.
async fn publish_finished(cx: &Cx<'_>, p: &Project, run: &Run, b: &Sbx, mut drop_files: bool, mut keep: Option<i64>) -> Result<()> {
    if let Some(request) = cx.jr.stored::<PictureRequest>("pictures.request")? {
        report_saved(cx, run.id).await?;
        cx.note("pictures.notice", "PR verdict saved. Before pictures follow separately and cannot change it.").await;
        let b = &Sbx { project: request.project.clone(), recipe: request.recipe.clone(), ..b.clone() };
        // A takeover can find an already published run with a live base tester.
        // Supersession leaves its status at done and still requires teardown.
        let stale = || cx.stopped() || cx.ctx.db.optional_before_superseded(run);
        if stale() { return stop(cx, b, run).await; }
        let result = cx.jr.step("pictures.done", || finish_pictures(cx, p, run, b, request)).await;
        if stale() { return stop(cx, b, run).await; }
        if let Err(e) = &result {
            cx.log(&format!("Could not finish the before pictures: {e:#}"));
        }
        if !result.unwrap_or(false) {
            drop_files = false;
            keep = None;
        }
    }
    let cleanup = async {
        if drop_files {
            if let Err(e) = drop_proof(cx, b, run).await {
                cx.log(&format!("could not reclaim sandbox run data; the next run will retry: {e:#}"));
            }
        }
        if keep.is_none() {
            stop_sandbox(cx, b).await;
        }
    };
    let (reported, ()) = tokio::join!(report_saved(cx, run.id), cleanup);
    reported?;
    // The PR has its result; the fixed recipe is checked on the base branch and kept after it.
    if let Some(base) = keep {
        if !cx.stopped() {
            keep_fixed(cx, p, run, b, base).await?;
        }
        stop_sandbox(cx, b).await;
    }
    Ok(())
}

/// Enough to resume the optional work even after the verdict has been saved.
#[derive(Serialize, Deserialize)]
struct PictureRequest {
    dir: String,
    project: String,
    recipe: String,
    data: Option<String>,
}

async fn finish_pictures(cx: &Cx<'_>, p: &Project, run: &Run, b: &Sbx, request: PictureRequest) -> Result<bool> {
    let db = &cx.ctx.db;
    let Some((Some(raw), manifest)) = db.run_result(run.id)? else { return Ok(false) };
    let mut saved: Value = serde_json::from_str(&raw)?;
    if has_before(Some(&saved)) {
        // A takeover may follow the database commit but precede the file rename.
        decision_files(cx, run, &saved, serde_json::from_str(&manifest)?, None);
        return Ok(true);
    }
    if saved["outcome"] != "PASS" || cx.stopped() {
        return Ok(true);
    }
    let mut files: Vec<String> = serde_json::from_str(&manifest)?;
    let pr = context_step(cx, run).await?;
    let a = Attempt { counts: true, outcome: "PASS".into(), judged: Some(saved.clone()), ..Attempt::failed(true) };
    let compared = on_base(cx, p, run, b, &request.dir, &pr, request.data.as_deref(), a).await?;
    if cx.stopped() || db.optional_before_superseded(run) { return Ok(false); }
    let Some(judged) = compared.judged.filter(|j| has_before(Some(j))) else { return Ok(compared.clean) };
    // Only attach named images, never a second verdict or a replacement for published proof.
    let out = format!("{}/runs/{}/out", b.gespann, base_id(run));
    let sb = cx.sb();
    let listing = sb.exec(&b.id, &list_command(&out), 30).await?;
    anyhow::ensure!(listing.exit_code == Some(0), "could not list the before pictures");
    let (available, _) = by_size(&listing.stdout, MAX_FILE);
    let dest = std::path::Path::new(&cx.ctx.cfg.data_dir).join("runs").join(run.id.to_string());
    let sizes = cx.jr.stored::<Vec<Viewport>>("a3.screen")?.unwrap_or_default();
    let mut added = Vec::new();
    if let Some(checks) = saved["verdict"]["checks"].as_array_mut() {
        for (i, c) in checks.iter_mut().enumerate() {
            let mut before = judged["verdict"]["checks"][i]["before"].clone();
            let Some(proof) = before["proof"].as_array_mut() else { continue };
            for item in proof.iter_mut() {
                let Some(name) = item.as_str() else { continue };
                // A worker losing its lease must never overwrite or remove its successor's files.
                let prefix = if cx.job.restarts == 0 { BASE.to_owned() } else { format!("{BASE}retry-{}-", cx.job.restarts) };
                let Some(source_name) = name.strip_prefix(BASE) else { continue };
                let target = format!("{prefix}{source_name}");
                for file in std::iter::once(name.to_owned()).chain(sizes.iter().map(|v| size_file(name, &v.id))) {
                    let Some(source) = file.strip_prefix(BASE) else { continue };
                    let file = format!("{prefix}{source}");
                    if is_given(source) || !is_image(source) || !source.bytes().all(|x| x.is_ascii_alphanumeric() || b"._-".contains(&x))
                        || cx.jr.text(&file) != file || files.contains(&file) || !available.iter().any(|f| f == source)
                        || added.contains(&file) || files.len() + added.len() >= MAX_FILES { continue; }
                    let download = sb.download(&b.id, &format!("{out}/{source}")).await;
                    match download.and_then(|bytes| Ok(std::fs::write(dest.join(&file), bytes)?)) {
                        Ok(()) => added.push(file),
                        Err(e) => cx.log(&format!("Could not copy before picture {file}: {e:#}")),
                    }
                }
                *item = Value::String(target);
            }
            proof.retain(|f| f.as_str().is_some_and(|name| added.iter().any(|f| f == name)));
            if !proof.is_empty() { c["before"] = before; }
        }
    }
    files.extend(added.iter().cloned());
    let attached = if has_before(Some(&saved)) {
        db.attach_pictures(cx.job, &raw, &manifest, &saved.to_string(), &serde_json::to_string(&files)?)
    } else {
        Ok(false)
    };
    if matches!(attached, Ok(true)) {
        decision_files(cx, run, &saved, files, None);
    } else {
        for file in added { let _ = std::fs::remove_file(dest.join(file)); }
        attached?;
    }
    Ok(compared.clean)
}

struct FinalInput {
    judged: Option<Value>,
    col: Collected,
    outcome: Option<String>,
    notes: Vec<String>,
    unread: Option<String>,
    /// Why the run's files could not be collected at all (D-10a).
    uncollected: Option<String>,
    /// Suggested `.gespann/` unified diff when a repair fixed a repository recipe for this run only.
    recipe_patch: Option<String>,
}

/// The journaled facts of every attempt that reached `finish` (`a{n}.facts`), in attempt order.
fn attempt_facts(cx: &Cx<'_>) -> Result<Vec<Facts>> {
    (1..=3).filter_map(|n| cx.jr.stored::<Facts>(&format!("a{n}.facts")).transpose()).collect()
}

/// Reports the run as `finished` saved it. An older server publishes the verdict and files it is sent, not the stored ones.
pub(super) async fn report_saved(cx: &Cx<'_>, id: i64) -> Result<()> {
    cx.jr
        .step("report", || async {
            let (verdict, files) = cx.ctx.db.run_result(id)?.unwrap_or_default();
            let judged = verdict.and_then(|v| serde_json::from_str::<Value>(&v).ok());
            let files: Vec<String> = serde_json::from_str(&files).unwrap_or_default();
            if let Err(e) = cx.ctx.ui.report(id, cx.job.id, judged.as_ref(), &files).await {
                cx.log(&format!("could not report the result: {e:#}"));
            }
            Ok(())
        })
        .await
}

/// Only a completed test can establish a product defect. Partial reports still appear
/// in the review, but cannot be used to enforce a hold on their own.
fn classify_for_gate(j: &mut Value, attempts: &[Facts]) {
    if j["decision"]["row"] == "D-5" && attempts.iter().any(|a| a.tester_cause.contains("out of credits or over its usage limit")) {
        j["decision"]["headline"] = "Warning: tester credits or usage limit exhausted".into();
    }
    if j["decision"]["row"] != "D-1" {
        return;
    }
    let counted: Vec<_> = attempts.iter().filter(|a| a.n <= 2 && a.counts()).collect();
    if counted.is_empty() { return; }
    let mut confirmed = false;
    if let Some(checks) = j["verdict"]["checks"].as_array_mut() {
        for check in checks.iter_mut().filter(|c| c["result"] == "fail" && c["pre_existing"].is_null()) {
            if let Some(cause) = check["change_failure"].as_str().filter(|_| counted.iter().any(|a|
                a.judged["verdict"]["checks"].as_array().into_iter().flatten().any(|c| c["expect"] == check["expect"] && c["change_failure"] == check["change_failure"])
            )) {
                check["observed"] = format!("{} Reproduced in the changed feature: {cause}", check["observed"].as_str().unwrap_or("")).into();
                confirmed = true;
            }
            confirmed |= check["base_passed"] == true;
        }
    }
    confirmed |= ["goals", "references"].iter().any(|k| j["verdict"][*k].as_array().into_iter().flatten()
        .any(|g| g["result"] == "missed" && (*k == "goals" || g["target"] == true) && counted.iter().any(|a|
            a.judged["verdict"][*k].as_array().into_iter().flatten().any(|item| item["result"] == "missed" && item["observed"] == g["observed"])
        )));
    j["decision"]["confirmed"] = confirmed.into();
}

/// The decision's own words for a quick check: it has no pull request, and its agent asks for it again instead of
/// a Rerun button. What the tester wrote stays as it is.
fn say_branch(j: &mut Value) {
    let said = |text: &str| {
        let mut text = text.to_owned();
        for (from, to) in [
            ("Use Rerun on the run page", "Ask for the check again"),
            ("use Rerun on the run page", "ask for the check again"),
            ("Use Rerun", "Ask for the check again"),
            ("use Rerun", "ask for the check again"),
            ("this PR", "this branch"),
            ("the PR", "the branch"),
        ] {
            text = text.replace(from, to);
        }
        text
    };
    let d = &mut j["decision"];
    for key in ["headline", "fix"] {
        if let Some(text) = d[key].as_str().map(said) {
            d[key] = text.into();
        }
    }
    for line in d["lines"].as_array_mut().into_iter().flatten() {
        if let Some(text) = line.as_str().map(said) {
            *line = text.into();
        }
    }
}

/// Decides once (`decision`), writes the run's `verdict.json` from it (S-7) and saves the run in one step under the job's
/// lease (`finished`), together with the old journal keys a rolled-back worker reads (T-6). Without facts (no attempt
/// reached `finish`, or merge conflicts) the run is saved as before.
async fn save_run(cx: &Cx<'_>, run: &Run, input: FinalInput) -> Result<()> {
    let db = &cx.ctx.db;
    let FinalInput { mut judged, col, mut outcome, mut notes, unread, uncollected, recipe_patch } = input;
    let collected = serde_json::to_string(&col)?;
    let mut files = col.files;
    let mut cause = None;
    let attempts = attempt_facts(cx)?;
    for key in db.step_keys(cx.job.id, ".verdict-note")? {
        notes.extend(cx.jr.stored::<String>(&key)?);
    }
    if !attempts.is_empty() && outcome.is_some() {
        let saved: Saved = cx
            .jr
            .step("decision", || async {
                let mut saved = decide(&attempts, judged.take().unwrap_or_default(), &run.base_ref, &notes, uncollected.as_deref());
                let project = db.project(run.project_id)?;
                if project.as_ref().is_some_and(|p| p.confirmed_gate) {
                    classify_for_gate(&mut saved.judged, &attempts);
                }
                if project.is_some_and(|p| run.is_branch_check(&p)) {
                    say_branch(&mut saved.judged);
                }
                Ok(saved)
            })
            .await?;
        outcome = saved.judged["outcome"].as_str().map(String::from);
        cause = saved.error;
        let patch_ref = recipe_patch.as_deref();
        files = cx.jr.step("decision.files", || async { Ok(decision_files(cx, run, &saved.judged, files, patch_ref)) }).await?;
        judged = Some(saved.judged);
    }
    let (judged, files) = (&judged, &files);
    cx.jr
        .step("finished", || async move {
            let before = db.run(run.id)?.and_then(|r| r.error).filter(|e| !e.is_empty());
            let mut error = cause.or(before);
            if let Some(unread) = unread.as_ref().filter(|_| has_verdict(judged.as_ref())) {
                error = Some(error.map_or_else(|| unread.clone(), |e| format!("{e}\n{unread}")));
            }
            let status = if attempts.is_empty() && error.is_some() && !has_verdict(judged.as_ref()) { "failed" } else { "done" };
            let saved = db.update_run_and_steps(
                cx.job,
                &[
                    ("status", text(status)),
                    ("error", opt_text(error)),
                    ("outcome", opt_text(outcome)),
                    ("verdict", opt_text(judged.as_ref().map(Value::to_string))),
                    ("files", text(serde_json::to_string(files)?)),
                    ("finished", text(now())),
                ],
                &[("collect",&collected),("a2.merged","null"),("a2.keep","null"),("base.keep","null"),("finished","null")],
            )?;
            // The verdict may already be durable when a restart interrupts the journal write.
            if saved || (db.owns_job(cx.job)? && db.run(run.id)?.is_some_and(|r| r.status == status)) {
                Ok(())
            } else {
                bail!("run was cancelled or its job was taken over before its verdict could be saved");
            }
        })
        .await?;
    Ok(())
}

/// Publish S-7 from precisely the document and decision that finished will save.
fn decision_files(cx: &Cx<'_>, run: &Run, judged: &Value, mut files: Vec<String>, recipe_patch: Option<&str>) -> Vec<String> {
    let dest = std::path::Path::new(&cx.ctx.cfg.data_dir).join("runs").join(run.id.to_string());
    let _ = std::fs::create_dir_all(&dest);
    if dest.join("tester-verdict.json").is_file() {
        files.push("tester-verdict.json".into());
    }
    if let Some(patch) = recipe_patch {
        if patch_has_credential(cx, patch) {
            cx.log(&format!("omitted {RECIPE_PATCH}: the recipe diff contained a credential"));
        } else {
            let pending = dest.join(".recipe-patch.tmp");
            let write = std::fs::write(&pending, patch).and_then(|_| std::fs::rename(&pending, dest.join(RECIPE_PATCH)));
            files.retain(|f| f != RECIPE_PATCH);
            match write {
                Ok(()) => files.push(RECIPE_PATCH.into()),
                Err(e) => cx.log(&format!("could not store {RECIPE_PATCH}: {e}")),
            }
        }
    } else if dest.join(RECIPE_PATCH).is_file() && !files.iter().any(|f| f == RECIPE_PATCH) {
        files.push(RECIPE_PATCH.into());
    }
    let mut document = judged["verdict"].clone();
    if document.is_null() {
        document = json!({"checks":[],"proof":[]});
    }
    document["verdict"] = judged["outcome"].clone();
    document["decision"] = judged["decision"].clone();
    let pending = dest.join(".decision.tmp");
    let write = std::fs::write(&pending, format!("{document:#}\n")).and_then(|_| std::fs::rename(pending, dest.join("verdict.json")));
    files.retain(|f| f != "verdict.json");
    match write {
        Ok(()) => files.push("verdict.json".into()),
        Err(e) => cx.log(&format!("could not store verdict.json: {e}")),
    }
    files
}

/// A failed check the tester put down to the base branch (`pre_existing`) is believed only after it ran
/// there: the base without the PR comes up as a copy, a tester runs just those checks, and a mark stays
/// only when its check failed the same way (`resolve_on_base`). The same copy and tester take the before
/// picture of the checks marked `compare`, so this stage runs for them too. Skipped when the run fails anyway.
#[allow(clippy::too_many_arguments)]
async fn on_base(cx: &Cx<'_>, p: &Project, run: &Run, b: &Sbx, dir: &str, pr: &Context, data: Option<&str>, a: Attempt) -> Result<Attempt> {
    // A required alongside check can fail the run while the verdict itself passed: it fails anyway.
    let claims = if !a.counts || (!p.confirmed_gate && a.outcome == "FAIL") { vec![] } else { review_claims(a.judged.as_ref(), p.confirmed_gate) };
    // A speed claim the PR's tester measured is timed on the base too, in this sandbox (`compare_measure`).
    let measure = if !a.counts || a.outcome == "FAIL" { None } else { base_measure(a.judged.as_ref()) };
    let Some(judged) = a.judged.as_ref().filter(|_| !claims.is_empty() || measure.is_some()) else { return Ok(a) };
    if run.is_branch_check(p) {
        // Nothing runs on the base: a failure the tester put down to it stays a failure.
        let (judged, _) = resolve_on_base(judged, None, &run.base_ref, "a quick check of a branch does not test the base", p.confirmed_gate);
        let outcome = judged["outcome"].as_str().unwrap_or("FAIL").to_owned();
        return Ok(Attempt { judged: Some(judged), outcome, ..a });
    }
    let measured = measure.is_some();
    let sb = cx.sb();
    crate::timing::boundary(ON_BASE, "Base comparison", None);
    let on = format!("{} at {}", run.base_ref, cut(&run.base, 12));
    let on = &on;
    let (gid, bdir) = (base_id(run), format!("{}/runs/{}", b.gespann, base_id(run)));
    let compared = async {
        let unavailable = if a.clean {
            if claims.is_empty() {
                cx.note("base.log", &format!("the PR claims a speed change: timing the same request on {on}, without this PR")).await;
                check(cx, run, "check.base", "Measuring on the base branch", &format!("The PR claims a speed change. The agent times the same request on {}, without this PR, to compare.", run.base_ref)).await;
            } else {
                let compares = claims.iter().filter(|c| c["compare"] == true).count();
                let failures = claims.len() - compares;
                let mut said = vec![];
                if failures > 0 {
                    said.push(format!("{failures} failed {} to investigate", if failures == 1 { "check" } else { "checks" }));
                }
                if compares > 0 {
                    said.push(format!("{compares} {} a before picture", if compares == 1 { "check asks for" } else { "checks ask for" }));
                }
                cx.note("base.log", &format!("{}: running {} on {on}, without this PR", said.join(", "), if claims.len() == 1 { "it" } else { "them" })).await;
                let why = if failures > 0 {
                    format!("The agent repeats the failed steps on {} without this PR to find out what changed.", run.base_ref)
                } else {
                    format!("The agent takes the same steps on {}, without this PR, so the comment shows before and after.", run.base_ref)
                };
                if !cx.jr.step_done("finished")? {
                    check(cx, run, "check.base", "Testing on the base branch", &why).await;
                }
            }
            // The checkout holds the PR merged onto the base: back to the base alone. Once: after a takeover it holds the base copy's build.
            cx.jr
                .step("base.checkout", || async move {
                    let span = crate::timing::Span::start(ON_BASE, "Base checkout");
                    let r = sb.exec(&b.id, &format!("cd {} && git checkout --quiet --force --detach {} 2>&1 && git clean -fdq 2>&1", b.repo, q(&run.base)), 120).await;
                    span.end(if r.as_ref().is_ok_and(|r| r.exit_code == Some(0)) { "ok" } else { "error" });
                    let r = r?;
                    Ok(if r.exit_code == Some(0) { None } else { Some(format!("the checkout of {on} failed: {}", tail(&r.stdout, 300))) })
                })
                .await?
        } else {
            Some("a clean teardown was not confirmed".into())
        };
        // prepare and finish see the base as head too: nothing in the copy is the PR's.
        let base_run = Run { head: run.base.clone(), ..run.clone() };
        let tested = match &unavailable {
            None => Some(attempt(cx, p, &base_run, b, &gid, &bdir, pr, ON_BASE, data, Some((&claims, measure.as_ref(), dir)), None).await?),
            Some(_) => None,
        };
        Ok::<_, anyhow::Error>((unavailable, tested))
    }.await;
    let (unavailable, tested) = compared.unwrap_or_else(|e| (Some(cx.public(&format!("the base comparison did not finish: {e:#}"))),None));
    if cx.stopped() {
        crate::timing::boundary(ON_BASE, "Base comparison", Some("cancelled"));
        return Ok(a);
    }
    let base = tested.as_ref().filter(|t|t.counts).and_then(|t| t.judged.as_ref()).filter(|j| has_verdict(Some(j)));
    crate::timing::boundary(ON_BASE, "Base comparison", Some(if base.is_some() { "ok" } else { "error" }));
    let why = unavailable.or_else(|| tested.as_ref().and_then(|t| t.error.clone())).unwrap_or_else(|| "the test there wrote no verdict".into());
    let (judged, carried) = if claims.is_empty() { (judged.clone(), vec![]) } else { resolve_on_base(judged, base, on, &why, p.confirmed_gate) };
    // The base's numbers count also when its verdict does not: gespann measure wrote them, not the tester.
    let judged = if measured {
        let numbers = tested.as_ref().and_then(|t| t.judged.as_ref()).map(|j| &j["measured"]).filter(|m| m.is_object());
        compare_measure(&judged, numbers, &run.base_ref, &why)
    } else {
        judged
    };
    let outcome = judged["outcome"].as_str().unwrap_or("FAIL").to_string();
    let failures = claims.iter().any(|c| c["compare"] != true);
    let pictures = judged["verdict"]["checks"].as_array().map_or(0, |c| c.iter().filter(|c| c.get("before").is_some()).count());
    let message = if measured && claims.is_empty() {
        format!("{}; the verdict is {outcome}", judged["measure"]["line"].as_str().unwrap_or("the speed claim was compared"))
    } else if !failures {
        let lost = if pictures == 0 { format!(" ({})", no_picture(tested.as_ref(), &why)) } else { String::new() };
        format!("before pictures from {on}: {pictures} of {}{lost}; the verdict stays {outcome}", claims.len())
    } else if p.confirmed_gate {
        format!("comparison with {on}: {}", judged["verdict"]["summary"].as_str().unwrap_or(&outcome))
    } else if !a.clean {
        format!("verdict: FAIL, {why}, so failed checks put down to {on} count against this PR")
    } else if outcome == "FAIL" {
        format!("verdict: FAIL, a failed check did not fail the same way on {on}")
    } else {
        format!("every failed check put down to {on} failed the same way there; the verdict stays {outcome}")
    };
    cx.note("base.verdict", &message).await;
    let (from, to, files, verdict) = (&format!("{bdir}/out"), &format!("{dir}/out"), &carried, &judged);
    keep_for_rollback(cx,"base.keep",keep_first(cx,b,from,to,BASE,files,verdict)).await?;
    Ok(Attempt { judged: Some(judged), outcome, clean: a.clean && tested.as_ref().is_none_or(|t| t.clean), ..a })
}

/// Why no before picture was kept: what stopped the base test (`why`), else the first rule its report broke.
fn no_picture(tested: Option<&Attempt>, why: &str) -> String {
    let reason = match tested.filter(|t| t.error.is_none()) {
        None => why.to_string(),
        Some(t) => match t.judged.as_ref().and_then(|j| j["problems"][0].as_str()) {
            Some(problem) => format!("its report was rejected: {problem}"),
            None if t.counts => "the test there gave no picture to use".into(),
            None => "the test there did not finish".into(),
        },
    };
    cut(&reason.replace('\n', " "), 300)
}

/// The journal also saves a timed-out result when cancellation prevented launch.
/// In that case there is no process handle and no copy for finish to tear down.
fn prepare_started(cx: &Cx<'_>, n: u32) -> Result<bool> {
    Ok(cx.ctx.db.proc_get(cx.job.id, &format!("a{n}.prepare"))?.is_some())
}

/// Prepare atomically saves its initial teardown state before launching recipe commands.
/// If a push arrives during CLI startup, give that write a bounded chance to finish.
/// A missing or corrupt state still goes through the normal teardown and quarantine checks.
async fn wait_for_base_state(cx: &Cx<'_>, b: &Sbx, dir: &str) {
    let state = q(&format!("{dir}/work/state.json"));
    let probe = format!("i=0; until test -s {state} || [ $i -ge 40 ]; do sleep 0.1; i=$((i+1)); done");
    let _ = tokio::time::timeout(crate::sandbox::CLEANUP_TIMEOUT, cx.sb().exec(&b.id, &probe, 5)).await;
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
        // A status that does not answer in time counts as running: a cancelled run must not hold its lane.
        let status = tokio::time::timeout(crate::sandbox::CLEANUP_TIMEOUT, sb.status(&p.sandbox_id, p.pid, 0)).await;
        if !matches!(status, Ok(Ok(ref s)) if s.state != crate::sandbox::ProcState::Running) && !matches!(status, Ok(Err(_))) {
            if key == format!("a{ON_BASE}.prepare") {
                wait_for_base_state(cx, b, &format!("{}/runs/{}", b.gespann, base_id(run))).await;
            }
            let _ = tokio::time::timeout(crate::sandbox::CLEANUP_TIMEOUT, sb.kill(&p.sandbox_id, p.pid)).await;
        }
    }
    if let Err(e) = crate::codex::give_back(cx.ctx, &cx.jr, cx.sb(), &b.id).await {
        cx.log(&format!("✗ {e:#}"));
    }
    let (first, again) = gespann_ids(run);
    for (n, id) in [(1, first), (2, again), (ON_BASE, base_id(run))] {
        // The base test's copy runs the base alone.
        let head = if n == ON_BASE { &run.base } else { &run.head };
        if !prepare_started(cx, n)? || cx.jr.step_done(&format!("a{n}.finish"))? || cx.jr.step_done(&format!("a{n}.finish.without-plan"))? {
            continue;
        }
        let dir = format!("{}/runs/{id}", b.gespann);
        let command = with_env(b, &format!("cd {} && gespann verify finish --recipe {} --pr {} --head {head} --base {} --run {id} --dir {dir} --wait 0", b.repo, b.recipe, run.pr, run.base));
        let result = long(cx, b, &format!("stop.{id}"), &command, Duration::from_secs(20 * 60), &never).await.and_then(|r| confirm_teardown(&r, Some(&id)));
        if let Err(e) = result {
            quarantine_teardown(cx, b, &command, Some(&id))?;
            cx.log(&format!("✗ the copy did not go down cleanly: {e:#}"));
        }
    }
    drop_proof(cx, b, run).await?;
    stop_sandbox(cx, b).await;
    Ok(())
}

/// Fetches the run's base branch and the PR's head from the base repository. `refs/pull/<n>/head` holds the
/// head of a PR from a fork as well as of a branch of the repository; the merge then takes the run's exact commit.
fn fetch_command(repo: &str, run: &Run, tracking: &str) -> String {
    format!(
        "-C {} fetch --quiet origin {} {}",
        q(repo),
        q(&format!("+refs/heads/{}:{tracking}", run.base_ref)),
        q(&format!("+refs/pull/{}/head:refs/remotes/origin/pr/{}", run.pr, run.pr))
    )
}

/// A quick check has no pull request: only its branch is fetched.
fn branch_fetch_command(repo: &str, run: &Run) -> String {
    let branch = run.branch.as_deref().unwrap_or_default();
    format!("-C {} fetch --quiet origin {}", q(repo), q(&format!("+refs/heads/{branch}:refs/remotes/origin/{branch}")))
}

/// The run log line for a run whose keys follow the pull request's own recipe, as before the approved key policy.
fn legacy_line(why: &str) -> String {
    format!("key rules from the pull request still apply in this run: {why}, so the approved key policy is not in force and this run's own recipe decides which stored keys it uses and where they go. Upgrade every part of gespann to the same release (docs/self-host.md#upgrading).")
}

/// The project's keys for prepare, by variable, and the services whose stored key does not open: those
/// the grant names, or every stored key when `grant` is None (the old protocol). A PR from a fork never
/// gets here: its code runs as the sandbox's user and could read them (docs/access.md).
fn run_keys(grant: Option<&[String]>, stored: Vec<(String, String)>, open: impl Fn(&str) -> Result<String>) -> (serde_json::Map<String, Value>, Vec<String>) {
    let (mut keys, mut unopened) = (serde_json::Map::new(), vec![]);
    for (name, sealed) in stored {
        if grant.is_some_and(|g| !g.contains(&name)) {
            continue;
        }
        match open(&sealed) {
            Ok(key) => {
                keys.insert(name, Value::String(key));
            }
            Err(_) => unopened.push(name),
        }
    }
    (keys, unopened)
}

/// The policy as the worker hands it to the runner: its grant only names services of its own access list,
/// so a runner given it cannot be led to use a key for a service the approved list does not describe. The
/// keys the worker writes are the grant's and nothing else (`run_keys`).
fn granted_only(policy: &Value) -> Value {
    let listed: Vec<&str> = policy["access"].as_array().map(|a| a.iter().filter_map(|e| e["name"].as_str()).collect()).unwrap_or_default();
    let mut policy = policy.clone();
    let grant: Vec<Value> = policy["grant"].as_array().map(|g| g.iter().filter(|n| n.as_str().is_some_and(|n| listed.contains(&n))).cloned().collect()).unwrap_or_default();
    if policy.is_object() {
        policy["grant"] = Value::Array(grant);
    }
    policy
}

/// Use the saved recipe only when the merged checkout has none. One run at a time recovers a
/// missing saved recipe; a fork may use a saved recipe but may never create one.
async fn recover_recipe(cx: &Cx<'_>, p: &Project, run: &Run, b: &mut Sbx, after_merge: bool) -> Result<Option<String>> {
    if cx.jr.step("recipe.sync", || sync_recipe(cx, p, b)).await? {
        return Ok(None);
    }
    let _held = cx.ctx.locks.lock("recovering", p.id).await;
    if cx.jr.step("recover.sync", || sync_recipe(cx, p, b)).await? {
        return Ok(None);
    }
    if run.fork {
        bail!("the project has no saved recipe yet; a PR from a fork is tested once a branch of the repository or the setup saved one");
    }
    // Older jobs recovered the recipe before their merge. On takeover their checkout may already
    // have a running copy, so only restore the merge if this job started recovery after it.
    let restore: Option<String> = cx.jr.step("recover.merged_head", || async {
        if !after_merge || cx.ctx.db.step_get(cx.job.id, "recover.install")?.is_some() {
            return Ok(None);
        }
        let r = cx.sb().exec(&b.id, &format!("git -C {} rev-parse HEAD", b.repo), 30).await?;
        if r.exit_code != Some(0) {
            bail!("could not save the merged checkout before setup: {}", tail(&r.stdout, 300));
        }
        Ok(Some(r.stdout.trim().to_string()))
    }).await?;
    cx.note("recover.log", "the sandbox has no recipe yet: preparing the environment again before the test").await;
    let current = cx.ctx.db.project(p.id)?.unwrap_or_else(|| p.clone());
    let from_default = setup(cx, &current, "setup.", true).await?;
    let latest = cx.ctx.db.project(p.id)?.unwrap_or(current);
    *b = ensure_sandbox(cx, &latest, "recover.install").await?;
    if from_default.is_none() {
        // `save_bundle` leaves `slot.bundle = 0` so the sanitized archive replaces any raw files on disk.
        cx.jr.step("recover.resync", || sync_recipe(cx, &latest, b)).await?;
    }
    if let Some(head) = restore {
        cx.jr.step("recover.restore", || async {
            let co = cx.sb().exec(&b.id, &format!("cd {} && git checkout --quiet --force --detach {} && git clean -fdq", b.repo, q(&head)), 120).await?;
            if co.exit_code != Some(0) {
                bail!("could not restore the merged checkout after setup: {}", tail(&co.stdout, 500));
            }
            Ok(())
        }).await?;
    }
    Ok(from_default)
}

/// The repository's own recipe (`.gespann/` with `verify.yml`), copied from the checkout next to the runs
/// (each attempt empties its own run dir); None when the repository has none and the project's saved
/// recipe applies. One sandbox runs one job at a time, so one copy per sandbox is enough.
pub(crate) async fn repo_recipe(cx: &Cx<'_>, b: &Sbx) -> Result<Option<String>> {
    let dir = format!("{}/repo-recipe", b.gespann);
    let r = cx.sb().exec(&b.id, &repo_recipe_script(&b.repo, &dir), 120).await?;
    match r.exit_code {
        Some(0) => Ok(Some(dir)),
        Some(3) => Ok(None),
        _ => bail!("could not copy the repository's recipe: {}", tail(&r.stdout, 300)),
    }
}

/// Exits 3 when HEAD has no `.gespann/verify.yml`, else copies `.gespann/` to `dir`.
pub(crate) fn repo_recipe_script(repo: &str, dir: &str) -> String {
    format!("cd {} && {{ git cat-file -e HEAD:.gespann/verify.yml 2>/dev/null || exit 3; }} && rm -rf {d} && mkdir -p {d} && cp -a .gespann/. {d}/ 2>&1", q(repo), d = q(dir))
}

/// The PR merged onto its base in the checkout, and its text and issues in parallel. Both once:
/// after a takeover the checkout holds the running copy's build, and the tester was given this text.
async fn merge_and_read(cx: &Cx<'_>, p: &Project, run: &Run, b: &Sbx) -> Result<(Context, String)> {
    let sb = cx.sb();
    let merge_fut = cx.jr.step("merge", || async move {
        if run.is_branch_check(p) {
            return checkout_branch(cx, p, run, b).await;
        }
        // The PR is tested on its base branch as it is now. GitHub's base commit of a PR stays where it was
        // at the last push, so a rerun after newer merges would otherwise test the PR without them.
        let tracking = format!("refs/remotes/origin/{}", run.base_ref);
        if p.source.is_some() {
            // The run's head is its branch's tip when it was queued: still in the bundle unless the branch
            // was rewritten since, and then still in the checkout when an earlier run fetched it.
            fetch_bundle(cx, b, p).await?;
            let found = sb.exec(&b.id, &format!("git -C {} cat-file -e {}", b.repo, q(&format!("{}^{{commit}}", run.head))), 30).await?;
            if found.exit_code != Some(0) {
                bail!("commit {} is no longer in the repository: the branch was rewritten after the test was queued; verify the branch again", cut(&run.head, 12));
            }
        } else {
            ensure_repo(cx, b, p).await?;
            git(cx, b, p, &fetch_command(&b.repo, run, &tracking), 600).await?;
            // The PR ref moved on since the run was queued (a newer push supersedes this run anyway): the run's own commit by its id.
            let has_head = sb.exec(&b.id, &format!("cd {} && git cat-file -e {}", b.repo, q(&format!("{}^{{commit}}", run.head))), 30).await?;
            if has_head.exit_code != Some(0) {
                git(cx, b, p, &format!("-C {} fetch --quiet origin {}", q(&b.repo), q(&run.head)), 600).await?;
            }
        }
        let read = sb.exec(&b.id, &format!("cd {} && git rev-parse --verify --quiet {}", b.repo, q(&format!("{tracking}^{{commit}}"))), 30).await?;
        let tip = read.stdout.trim().to_string();
        if read.exit_code != Some(0) || tip.len() != 40 || !tip.chars().all(|c| c.is_ascii_hexdigit()) {
            bail!("could not read {} after fetching it: {}", run.base_ref, tail(&read.stdout, 300));
        }
        // The server decides the run's keys from the files changed since the target commit it recorded when it
        // queued the run, never from the commit read here, which the sandbox reports. The checkout must contain
        // that commit, so the code tested is the code the keys were decided for: a newer target tip does; one
        // without it (the target branch was rewritten, or the checkout does not answer truthfully) does not, and
        // the PR is merged onto the recorded commit instead.
        let tip = match run.access_base.as_deref().filter(|pin| *pin != tip) {
            Some(pin) => {
                let contains = sb.exec(&b.id, &format!("cd {} && git merge-base --is-ancestor {} {}", b.repo, q(pin), q(&tip)), 30).await?;
                if contains.exit_code == Some(0) {
                    tip
                } else {
                    let found = sb.exec(&b.id, &format!("git -C {} cat-file -e {}", b.repo, q(&format!("{pin}^{{commit}}"))), 30).await?;
                    if found.exit_code != Some(0) && p.source.is_none() {
                        git(cx, b, p, &format!("-C {} fetch --quiet origin {}", q(&b.repo), q(pin)), 600).await?;
                    }
                    cx.log(&format!("{} at {} does not contain {}, the target gespann recorded for this run: testing on {}", run.base_ref, cut(&tip, 12), cut(pin, 12), cut(pin, 12)));
                    pin.to_string()
                }
            }
            None => tip,
        };
        if tip != run.base {
            cx.log(&format!("testing on {} at {}, newer than {} from GitHub", run.base_ref, &tip[..12], cut(&run.base, 12)));
            cx.ctx.db.update_run(run.id, &[("base", text(tip.clone()))])?;
        }
        let merge = sb.exec(&b.id, &merge_script(&b.repo, &tip, &run.head), 120).await?;
        if merge.exit_code != Some(0) {
            let files: Vec<String> = merge.stdout.split('\n').filter_map(|l| l.strip_prefix(UNMERGED)).map(String::from).collect();
            if !files.is_empty() {
                return Err(MergeConflict(files).into());
            }
            bail!("PR head does not merge onto {}: {}", run.base_ref, tail(&merge.stdout, 500));
        }
        Ok(tip)
    });
    let (base, c): (Result<String>, Result<Context>) = tokio::join!(merge_fut, context_step(cx, run));
    let base = base?;
    Ok((c?, base))
}

/// A quick check tests its branch as it was pushed, without the base's newer commits: the checkout is the
/// run's own commit, and its base the commit the branch left the base at, which the server recorded.
async fn checkout_branch(cx: &Cx<'_>, p: &Project, run: &Run, b: &Sbx) -> Result<String> {
    let sb = cx.sb();
    ensure_repo(cx, b, p).await?;
    git(cx, b, p, &branch_fetch_command(&b.repo, run), 600).await?;
    // The branch may have moved on or been rewritten since: the recorded commits by their ids.
    for commit in [&run.head, &run.base] {
        let found = sb.exec(&b.id, &format!("git -C {} cat-file -e {}", b.repo, q(&format!("{commit}^{{commit}}"))), 30).await?;
        if found.exit_code != Some(0) {
            git(cx, b, p, &format!("-C {} fetch --quiet origin {}", q(&b.repo), q(commit)), 600).await?;
        }
    }
    let checkout = sb.exec(&b.id, &branch_checkout_script(&b.repo, &run.head), 120).await?;
    if checkout.exit_code != Some(0) || checkout.stdout.trim().lines().last() != Some(run.head.as_str()) {
        bail!("could not check {} out at {}: {}", run.branch.as_deref().unwrap_or_default(), cut(&run.head, 12), tail(&checkout.stdout, 500));
    }
    Ok(run.base.clone())
}

/// Ends with the commit that is checked out, so a check never judges another version.
fn branch_checkout_script(repo: &str, head: &str) -> String {
    format!("cd {repo} && git checkout --quiet --force --detach {} 2>&1 && git clean -fdq 2>&1 && git rev-parse HEAD", q(head))
}

/// The context read to identify a previous server is reused during checkout.
async fn context_step(cx: &Cx<'_>, run: &Run) -> Result<Context> {
    cx.jr.step("context", || async move {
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
    })
    .await
}

/// How a run hands the project's keys to the sandbox (`key_plan`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
enum KeyPlan {
    /// A keyless project or a legacy fork. The sandbox gets no stored values.
    Empty,
    /// As before the approved key policy, because a part of this installation is older.
    Legacy { why: String },
    /// The approved key policy as the server answered it: the plans for the PR and for the base.
    Policy { policy: Value },
    Blocked { reason: String },
}

async fn key_plan(cx: &Cx<'_>, p: &Project, run: &Run) -> Result<KeyPlan> {
    cx.jr.step("keys.plan", || async {
        if run.fork { cx.log("The PR comes from a fork. Its outside services run as fakes."); }
        if cx.ctx.db.access_keys(p.id)?.is_empty() {
            cx.log("This project has no stored keys.");
            return Ok(KeyPlan::Empty);
        }
        let decide = async {
            let policy = cx.ctx.ui.access_policy(run.id).await?;
            let format = if policy.is_some() { crate::ui::ACCESS_FORMAT_NUMBER } else { context_step(cx, run).await?.access_format };
            if policy.is_none() && format >= crate::ui::ACCESS_FORMAT_NUMBER {
                bail!("missing policy on a server that implements it");
            }
            let installed = super::boxes::runner_of(cx, "install").await?;
            if let Some(why) = installed.unknown.as_deref().filter(|_| format >= crate::ui::ACCESS_FORMAT_NUMBER) {
                cx.log(&format!("could not establish which runner {} installs ({why}): this run gets the approved key policy, and a runner older than this worker uses no project key", installed.describe()));
            }
            match crate::runner::key_mode(format, &installed) {
                crate::runner::KeyMode::Legacy(why) => {
                    cx.log(&legacy_line(&why));
                    Ok(if run.fork { KeyPlan::Empty } else { KeyPlan::Legacy { why } })
                }
                crate::runner::KeyMode::Policy => Ok(KeyPlan::Policy { policy: policy.ok_or_else(|| anyhow!("policy unavailable. Rerun the pull request."))? }),
            }
        };
        let stop = || cx.stopped();
        let decision: Result<KeyPlan> = tokio::select! {
            biased;
            () = crate::sandbox::until_cancelled(&stop) => bail!("run cancelled during the key decision"),
            result = tokio::time::timeout(Duration::from_secs(10), decide) =>
                result.unwrap_or_else(|_| Err(crate::ui::PolicyError("timeout. Rerun the pull request.").into())),
        };
        match decision {
            Ok(plan) => Ok(plan),
            Err(e) if e.is::<crate::ui::MissingTarget>() || stop() => Err(e),
            Err(e) => {
                let detail = e.downcast_ref::<crate::ui::PolicyError>().map_or("server unavailable. Rerun the pull request.", |reason| reason.0);
                Ok(KeyPlan::Blocked { reason: format!("gespann could not read which keys this pull request may use: {detail}") })
            }
        }
    }).await
}

/// False when the policy failure ended this run. The server's durable publication queue
/// reports its saved result, even if the server was unreachable throughout the decision.
pub(super) async fn key_preflight(cx: &Cx<'_>, p: &Project, run: &Run, started: bool) -> Result<bool> {
    // A test an older worker started has its keys already, handed out the old way, and no journaled plan.
    // Deciding now could end a running test for a policy that never applied to it: keep the old way, also
    // for a repair attempt.
    if started && cx.ctx.db.step_get(cx.job.id, "keys.plan")?.is_none() {
        let why = "the test was started by an older worker".to_string();
        let plan = if run.fork || cx.ctx.db.access_keys(p.id)?.is_empty() { KeyPlan::Empty } else { KeyPlan::Legacy { why: why.clone() } };
        if matches!(plan, KeyPlan::Legacy { .. }) {
            cx.log(&legacy_line(&why));
        }
        cx.ctx.db.step_put(cx.job.id, "keys.plan", &serde_json::to_string(&plan)?)?;
        return Ok(true);
    }
    let KeyPlan::Blocked { reason } = key_plan(cx, p, run).await? else { return Ok(true); };
    let verdict = json!({"verdict":"BLOCKED", "summary":reason, "checks":[{"expect":"Read project key policy", "result":"blocked", "observed":reason}], "proof":[]});
    let judged = json!({"outcome":"BLOCKED", "problems":[], "verdict":verdict});
    let dir = std::path::Path::new(&cx.ctx.cfg.data_dir).join("runs").join(run.id.to_string());
    std::fs::create_dir_all(&dir)?;
    std::fs::write(dir.join("verdict.json"), serde_json::to_vec_pretty(&verdict)?)?;
    cx.ctx.db.block_for_policy(cx.job, run.id, &judged.to_string(), p.source.is_none())?;
    cx.log(&reason);
    Ok(false)
}

#[derive(Debug, Deserialize)]
struct Prepared {
    ok: bool,
    #[serde(rename = "accessNotice")]
    access_notice: Option<String>,
    url: Option<String>,
    mirror: Option<String>,
    error: Option<String>,
}

/// Keep the check fields used to reconcile a verdict. Ignore partial writes and progress notes.
fn plan_snapshot(progress: &Value, original: &Value) -> Option<Value> {
    let mut checks = progress.get("checks")?.as_array()?.clone();
    if checks.is_empty() {
        return None;
    }
    for (index, check) in checks.iter_mut().enumerate() {
        if let Some(row) = check.as_object_mut() {
            row.retain(|key, _| ["id", "expect", "flag", "state", "result", "focus"].contains(&key.as_str()));
            // The same tester must reconcile its original IDs, even if two share a redaction marker.
            if let Some(id) = original["checks"][index]["id"].as_str() {
                row.insert("id".into(), Value::String(id.to_owned()));
            }
        }
    }
    Some(json!({ "checks": checks }))
}

/// Older workers replay the JSON array verbatim. Only the IDs that needed redaction
/// live separately, sealed and indexed by snapshot and check (both append-only).
fn observed_plans(cx: &Cx<'_>, key: &str) -> Result<Option<Vec<Value>>> {
    let Some(stored) = cx.ctx.db.step_get(cx.jr.job_id, key)? else { return Ok(None) };
    let mut plans: Vec<Value> = serde_json::from_str(&stored)?;
    if let Some(sealed) = cx.ctx.db.step_get(cx.jr.job_id, &format!("{key}.ids"))? {
        let ids: Vec<(usize, usize, String)> = serde_json::from_str(&cx.ctx.cfg.open_stored_secret(&sealed)?)?;
        for (plan, check, id) in ids {
            let field = plans.get_mut(plan).and_then(|p| p.get_mut("checks")?.get_mut(check)?.get_mut("id"))
                .context("missing observed check ID")?;
            *field = Value::String(id);
        }
    }
    Ok(Some(plans))
}

/// An older worker compares the journal to unfiltered final IDs. Give private IDs
/// stable, job-specific aliases that the tester cannot anticipate in its final plan.
fn mask_plan_ids(plans: &mut [Value], secret: &str, job: i64, filter: impl Fn(&str) -> String) -> Vec<(usize, usize, String)> {
    use aws_lc_rs::hmac;
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    let mut ids = Vec::new();
    for (i, plan) in plans.iter_mut().enumerate() {
        let Some(checks) = plan.get_mut("checks").and_then(Value::as_array_mut) else { continue };
        for (j, check) in checks.iter_mut().enumerate() {
            let Some(Value::String(id)) = check.get_mut("id") else { continue };
            if filter(id) != *id {
                let tag = hmac::sign(&key, format!("gespann-plan-id-v1:{job}:{}", id.trim()).as_bytes());
                let alias = format!("[private check {}]", hex::encode(&tag.as_ref()[..16]));
                ids.push((i, j, std::mem::replace(id, alias)));
            }
        }
    }
    ids
}

fn save_plans(cx: &Cx<'_>, key: &str, mut plans: Vec<Value>) -> Result<()> {
    let ids = mask_plan_ids(&mut plans, &cx.ctx.cfg.session_secret, cx.jr.job_id, |id| cx.jr.text(id));
    let json = serde_json::to_string(&plans)?;
    if ids.is_empty() {
        return cx.ctx.db.step_put(cx.jr.job_id, key, &json);
    }
    let sealed = crate::codex::seal(&cx.ctx.cfg.session_secret, &serde_json::to_string(&ids)?);
    cx.ctx.db.save_observed_plans(cx.jr.job_id, key, &json, &sealed)
}

/// Keep observed plans in the job journal so a takeover or a missing final file cannot erase them.
async fn read_tester(cx: &Cx<'_>, b: &Sbx, live_run: Option<i64>, file: &str, key: &str, attempt: u32) -> Result<()> {
    let (raw, plan) = cx.sb().read_file(&b.id, file).await.ok().flatten().and_then(|raw| {
        let original: Value = serde_json::from_str(&raw).ok()?;
        let mut progress = original.clone();
        cx.jr.json(&mut progress, "progress");
        Some((Some(progress.to_string()), plan_snapshot(&progress, &original)))
    }).unwrap_or_default();
    if let Some(plan) = plan {
        let mut observed = observed_plans(cx, key)?.unwrap_or_default();
        if observed.last() != Some(&plan) {
            observed.push(plan);
            save_plans(cx, key, observed)?;
            crate::timing::checks(attempt, raw.as_deref());
        }
    }
    if let Some(run_id) = live_run {
        set_progress(&cx.ctx.db, run_id, |x| merge_tester(&x, raw.as_deref(), &now()));
    }
    Ok(())
}

async fn finish_protocol(cx: &Cx<'_>, n: u32) -> Result<u8> {
    let db = &cx.ctx.db;
    let k = |s: &str| format!("a{n}.{s}");
    cx.jr
        .step(&k("finish.protocol"), || async {
            for other in 1..=3 {
                if cx.jr.step_done(&format!("a{other}.finish.protocol"))? {
                    continue;
                }
                for suffix in ["finish", "finish.without-plan"] {
                    let key = format!("a{other}.{suffix}");
                    if cx.jr.step_done(&key)? || db.proc_get(cx.job.id, &key)?.is_some() {
                        return Ok(1);
                    }
                }
            }
            if db.step_get(cx.job.id, "a1.finish.protocol")?.as_deref() == Some("1") {
                return Ok(1);
            }
            let prep = db.step_get(cx.job.id, &k("prepare"))?.and_then(|s| serde_json::from_str::<LongResult>(&s).ok());
            Ok(if prep.and_then(|p| last_json::<Value>(&p.tail)).is_some_and(|v| v["protocol"] == 2) { 2 } else { 1 })
        })
        .await
}

/// Read both files once. The legacy result can retain a measured failure even if finish never acknowledged.
#[allow(clippy::too_many_arguments)]
async fn read_facts(
    cx: &Cx<'_>,
    b: &Sbx,
    gid: &str,
    dir: &str,
    n: u32,
    protocol: u8,
    plan_saved: bool,
    fin: &LongResult,
    error: Option<&str>,
    relay_fault: bool,
) -> Result<Facts> {
    let db = &cx.ctx.db;
    let sb = cx.sb();
    let k = |s: &str| format!("a{n}.{s}");
    let read = |file| async move { sb.read_file(&b.id, &format!("{dir}/work/{file}")).await.ok().flatten() };
    let result = read("result.json").await.and_then(|s| serde_json::from_str::<Value>(&s).ok()).filter(Value::is_object);
    let mut receipt = if protocol == 2 { read("facts.json").await.and_then(|s| serde_json::from_str::<Receipt>(&s).ok()).filter(|r| r.matches(gid)) } else { None };
    let completed = !fin.timed_out && matches!(fin.exit_code, Some(0 | 1));
    let acked = completed && if protocol == 2 { receipt.is_some() } else { result.is_some() };
    let finish_cause =
        format!("finish did not report a result ({})", if fin.timed_out { "timed out".into() } else { format!("exit {}", js_code(fin.exit_code)) });
    let cleanup = if acked && receipt.is_some() {
        receipt.as_ref().filter(|r| !r.teardown_errors.is_empty()).map(|r| format!("the copy did not go down cleanly: {}", r.teardown_errors.join("; ")))
    } else {
        confirm_teardown(fin, Some(gid)).err().map(|e| cx.public(&format!("{e:#}")))
    };
    let tester = db.step_get(cx.job.id, &k("tester"))?.and_then(|s| serde_json::from_str::<LongResult>(&s).ok());
    let (tester, mut cause) = match tester {
        Some(t) if t.timed_out => {
            let minutes = db.step_get(cx.job.id, &k("prompt"))?.and_then(|m| m.parse::<f64>().ok());
            ("abnormal", format!("ran out of time ({} min)", minutes.map_or_else(|| "?".into(), js_num)))
        }
        // The model relay failed under the tester: what it got to is no verdict on the PR, whatever it exited with.
        Some(_) if relay_fault => ("abnormal", "its model calls failed".into()),
        Some(t) if t.exit_code == Some(0) => ("ok", String::new()),
        Some(t) => ("abnormal", cx.public(&tester_exit_cause(t.exit_code, &t.tail))),
        None => ("none", "the tester never started".into()),
    };
    if let Some(e) = error {
        cause.push_str(&format!(": {e}"));
    }
    let result = result.unwrap_or_default();
    let timing = &result["timing"];
    if let Some(raw) = timing["events"].as_str() {
        crate::timing::sandbox_events(raw, n, cx.jr.clone());
    }
    if timing["complete"] != true {
        crate::timing::incomplete();
    }
    // The base judge's own result for this run; with protocol 2 `facts.json` comes from the same judgement.
    let from_result = result["judged"].is_object();
    let mut judged = if from_result { result["judged"].clone() } else { json!({"verdict":null,"problems":[]}) };
    let required: Vec<Required> = receipt.as_ref().map(|r| r.required.clone()).unwrap_or_else(|| {
        result["alongside"].as_array().into_iter().flatten().filter(|a| a["required"] == true).filter_map(|a| serde_json::from_value(a.clone()).ok()).collect()
    });
    let mut rule: Vec<String> = serde_json::from_value(judged["problems"].clone()).unwrap_or_default();
    // Old runners appended exactly one problem per unsuccessful required check, in recipe
    // order. Their structured exits give the boundary without inspecting the wording.
    rule.truncate(rule.len().saturating_sub(required.iter().filter(|r| r.exit != Some(0)).count()));
    let prepare_failure = receipt
        .as_ref()
        .and_then(|r| r.prepare_failure.clone())
        .or_else(|| result["prepareFailure"].is_object().then(|| rule.first().cloned().unwrap_or_else(|| "The copy did not start.".into())));
    if prepare_failure.is_some() {
        rule.clear();
    }
    let doc = if let Some(r) = &receipt {
        // `result.json` did not parse although `facts.json` did: the judge's outcome as `judge` in verdict.ts derives it.
        if !from_result {
            judged["verdict"] = r.verdict.clone();
            if !r.access.is_empty() {
                judged["access"] = json!(r.access);
            }
            let kind = r.kind.as_deref().unwrap_or("FAIL");
            judged["outcome"] = if !r.rule.is_empty() {
                "FAIL"
            } else if kind != "FAIL" && r.verdict["untestedFlags"].as_array().is_some_and(|f| !f.is_empty()) {
                "BLOCKED"
            } else {
                kind
            }
            .into();
        }
        rule.clone_from(&r.rule);
        r.doc.clone()
    } else if !acked && !from_result {
        // `finish` did not report and nothing it wrote was read: what the tester left is not known.
        "unknown".into()
    } else if !rule.is_empty() || (protocol == 1 && !judged["verdict"].is_object()) {
        "rejected".into()
    } else if judged["verdict"].is_object() {
        "valid".into()
    } else {
        "none".into()
    };
    // Stored and shown: the run's credentials are filtered out, as from every other evidence (output.rs).
    let rule: Vec<String> = rule.iter().map(|r| cx.jr.text(r)).collect();
    judged["problems"] = json!(rule);
    cx.jr.json(&mut judged, "judged");
    if let Some(r) = &mut receipt {
        cx.jr.json(&mut r.verdict, "verdict");
        r.rule.clone_from(&rule);
    }
    let cleanup = cleanup.map(|c| cx.jr.text(&c));
    let prepare_failure = prepare_failure.map(|f| cx.jr.text(&f));
    let outcome = result["outcome"].as_str().or(judged["outcome"].as_str()).unwrap_or("FAIL").into();
    Ok(Facts {
        n,
        protocol,
        tester: tester.into(),
        tester_cause: cut(&cause, 300),
        plan_saved,
        acked,
        finish_cause,
        doc,
        rule,
        required,
        prepare_failure,
        cleanup,
        judged,
        outcome,
        receipt,
    })
}

/// Outcome of the lightweight pre-prepare triage when a non-UI diff needs no live copy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct PreTriageSkip {
    goal: String,
    summary: String,
}

/// True when any changed file obviously affects UI, templates, styles, static assets, or the recipe.
/// Such PRs bypass pre-prepare triage at zero cost and go straight to building the copy.
fn has_obvious_ui_or_recipe_file(files: &[String]) -> bool {
    const UI_EXTS: &[&str] = &[
        ".tsx", ".jsx", ".css", ".scss", ".sass", ".less", ".html", ".htm", ".vue", ".svelte",
        ".astro", ".swift", ".storyboard", ".xib", ".svg", ".ejs", ".hbs", ".pug", ".twig", ".erb",
    ];
    const UI_SEGMENTS: &[&str] = &[
        "public/", "views/", "templates/", "components/", "pages/", "frontend/", "web/src/",
    ];
    files.iter().any(|raw| {
        let f = raw.trim().trim_start_matches('/').to_ascii_lowercase();
        if f.is_empty() {
            return false;
        }
        if f == ".gespann" || f.starts_with(".gespann/") {
            return true;
        }
        if UI_EXTS.iter().any(|ext| f.ends_with(ext)) {
            return true;
        }
        UI_SEGMENTS.iter().any(|seg| f.starts_with(seg) || f.contains(&format!("/{seg}")))
    })
}

/// Parses a pre-prepare triage reply. Fail-open: only an explicit `{"decision":"skip","summary":"..."}`
/// with a non-empty summary triggers a pre-build skip; anything else proceeds to `prepare`.
fn parse_triage_decision(raw: &str) -> Option<PreTriageSkip> {
    let parse_obj = |s: &str| -> Option<PreTriageSkip> {
        let v: Value = serde_json::from_str(s.trim()).ok()?;
        let decision = v.get("decision")?.as_str()?.trim();
        if !decision.eq_ignore_ascii_case("skip") {
            return None;
        }
        let summary = v.get("summary")?.as_str()?.trim();
        if summary.is_empty() {
            return None;
        }
        let goal = v.get("goal").and_then(Value::as_str).map(str::trim).unwrap_or("");
        Some(PreTriageSkip { goal: cut(goal, 300), summary: cut(summary, 600) })
    };
    let trimmed = raw.trim();
    let unfenced = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .and_then(|s| s.strip_suffix("```"))
        .unwrap_or(trimmed);
    if let Some(skip) = parse_obj(unfenced) {
        return Some(skip);
    }
    for line in trimmed.lines().rev() {
        if let Some(skip) = parse_obj(line) {
            return Some(skip);
        }
    }
    let start = trimmed.rfind('{')?;
    let end = trimmed[start..].rfind('}')?;
    parse_obj(&trimmed[start..=start + end])
}

/// Fast low-effort check before `prepare` on non-UI diffs so internal/ops/backend/script/deps PRs
/// skip in ~15 seconds instead of running a 10–25 minute Docker build first. Always fail-open.
async fn pre_prepare_triage(
    cx: &Cx<'_>,
    p: &Project,
    run: &Run,
    b: &Sbx,
    first_dir: &str,
    pr: &Context,
    cancelled: &(dyn Fn() -> bool + Send + Sync),
) -> Result<Option<PreTriageSkip>> {
    if !cx.ctx.cfg.pre_triage || !pr.references.is_empty() || cancelled() {
        return Ok(None);
    }
    cx.jr
        .step("pre_triage.result", || async move {
            let sb = cx.sb();
            let names = sb
                .exec(
                    &b.id,
                    &format!(
                        "cd {} && git -c core.quotePath=false diff --name-only {}...{}",
                        b.repo,
                        q(&run.base),
                        q(&run.head)
                    ),
                    30,
                )
                .await;
            let Ok(names) = names else { return Ok(None) };
            if names.exit_code != Some(0) {
                return Ok(None);
            }
            let files: Vec<String> = names.stdout.lines().map(str::trim).filter(|s| !s.is_empty()).map(String::from).collect();
            if files.is_empty() || has_obvious_ui_or_recipe_file(&files) {
                return Ok(None);
            }
            let diff = sb
                .exec(
                    &b.id,
                    &format!(
                        "cd {} && git diff --stat {}...{} && echo '---DIFF---' && git diff {}...{} | head -c 40000",
                        b.repo,
                        q(&run.base),
                        q(&run.head),
                        q(&run.base),
                        q(&run.head)
                    ),
                    30,
                )
                .await;
            let Ok(diff) = diff else { return Ok(None) };
            if diff.exit_code != Some(0) || cancelled() {
                return Ok(None);
            }
            let work = format!("{first_dir}/work");
            let prompt_file = format!("{work}/triage-prompt.txt");
            let last_file = format!("{work}/triage-last.txt");
            let log_file = format!("{work}/triage.jsonl");
            if sb.exec(&b.id, &format!("mkdir -p {}", q(&work)), 30).await.is_err() {
                return Ok(None);
            }
            let prompt = format!(
                "You are performing a fast pre-build triage for {repo} PR #{pr_num}.\n\
Decide whether this PR can be SKIPPED before building and booting the test copy.\n\n\
Rule:\n\
- Answer SKIP ONLY when the diff changes purely internal backend, worker, CLI, ops, scripts, benchmarks, golden-run/eval harnesses, tests, CI, tooling, docs, or dependency/advisory housekeeping with NO user-observable UI change and NO user-facing API behaviour change (and CI covers it).\n\
- Whenever there is ANY user-observable UI change, ANY user-facing API behaviour change, or ANY doubt, answer TEST.\n\
- Do NOT run shell commands, do NOT open browsers, do NOT edit files. Reply with ONLY one raw JSON object on a single line:\n\
  {{\"decision\":\"skip\",\"goal\":\"<one sentence>\",\"summary\":\"<1-2 sentences explaining why no UI or user-facing API behaviour changed>\"}}\n\
  or\n\
  {{\"decision\":\"test\",\"goal\":\"<one sentence>\"}}\n\n\
## PR description\n{pr_text}\n\n\
{issues_section}\
## Changed files ({count})\n{file_list}\n\n\
## Diff\n{diff_body}\n",
                repo = p.repo,
                pr_num = run.pr,
                pr_text = cut(&pr.pr_text, 6000),
                issues_section = if pr.issues_md.trim().is_empty() {
                    String::new()
                } else {
                    format!("## Linked issues\n{}\n\n", cut(&pr.issues_md, 3000))
                },
                count = files.len(),
                file_list = files.iter().take(100).cloned().collect::<Vec<_>>().join("\n"),
                diff_body = diff.stdout,
            );
            if sb.write_file(&b.id, &prompt_file, prompt.as_bytes()).await.is_err() {
                return Ok(None);
            }
            let Ok(agent) = agent_for(cx, p).await else { return Ok(None) };
            let span = crate::timing::Span::start(0, "Pre-prepare triage");
            let res = agent_step(
                cx,
                b,
                p.owner_id,
                &agent,
                "pre_triage.signin",
                "pre_triage.agent",
                [&prompt_file, &last_file, &log_file],
                "low",
                Long { timeout: Duration::from_secs(90), cancelled, on_tick: None, done: None },
            )
            .await;
            let Ok(res) = res else {
                span.end("error");
                return Ok(None);
            };
            if res.timed_out || cancelled() {
                span.end("timeout");
                return Ok(None);
            }
            let reply = sb.read_file(&b.id, &last_file).await.ok().flatten().unwrap_or(res.tail);
            let decision = parse_triage_decision(&reply);
            span.end(if decision.is_some() { "skip" } else { "test" });
            Ok(decision)
        })
        .await
}

/// Copy up, tester, then always finish: verdict and teardown, even when the copy or the tester failed.
/// `data`: the data script the repair wrote for this run, set up on the copy before the tester starts.
/// `claims`: the test on the base branch, of these checks only (`on_base`), with the PR attempt dir for batch-plan reuse; leaves the run's progress alone.
/// `settled`: what the first test settled and its dir, for a second test that runs only what the copy blocked (`settle`).
#[allow(clippy::too_many_arguments)]
async fn attempt(cx: &Cx<'_>, p: &Project, run: &Run, b: &Sbx, gid: &str, dir: &str, pr: &Context, n: u32, data: Option<&str>, claims: Option<(&[Value], Option<&Value>, &str)>, settled: Option<(&Settled, &str)>) -> Result<Attempt> {
    let sb = cx.sb();
    let k = |s: &str| format!("a{n}.{s}");
    let (mut recording, mut retest) = (false, false);
    let mut error = None;
    let mut relay_fault = false;
    let optional = n == ON_BASE && cx.jr.step_done("finished")?;
    let cancelled = || cx.stopped() || (optional && cx.ctx.db.optional_before_superseded(run));
    // Keep the large tester future off the worker stack, especially on a resumed base comparison.
    let tester = Box::pin(attempt_tester(cx, p, run, b, gid, dir, pr, n, data, claims, settled, &mut recording, &mut retest, &cancelled));
    if let Err(e) = tester.await {
        cx.log(&format!("✗ {e:#}"));
        relay_fault = crate::model_relay::is_fault(&e);
        let e = cut(&cx.public(&format!("{e:#}")), 4000);
        // The test on the base branch only says why it could not confirm a mark; the run's error stays the PR's.
        if claims.is_none() && !cx.stopped() { cx.ctx.db.update_run(run.id, &[("error", text(e.clone()))])?; }
        error = Some(e);
    }

    if optional && cancelled() && !prepare_started(cx, n)? {
        return Ok(Attempt::failed(true));
    }
    if claims.is_none() {
        stage(cx, run.id, n, Stage::Verdict).await;
    }
    let plan_saved: bool = cx
        .jr
        .step(&k("plan.saved"), || async {
            if cx.jr.step_done(&k("finish.without-plan"))? {
                return Ok(false);
            }
            let result = cx
                .jr
                .step(&k("finish.plan"), || async {
                    if let Some(plans) = observed_plans(cx, &k("tester.plans"))? {
                        sb.write_file(&b.id, &format!("{dir}/work/progress-observed.json"), &serde_json::to_vec(&plans)?).await?;
                    }
                    Ok(())
                })
                .await;
            Ok(result.is_ok())
        })
        .await?;
    let finish_key = k(if plan_saved { "finish" } else { "finish.without-plan" });
    // T-2: a job already partly finished by an older worker keeps the legacy path, including
    // a process started before takeover. Record the selection before launching our own finish.
    let protocol = finish_protocol(cx, n).await?;
    let switch = if protocol == 2 { " --facts" } else { "" };
    // Decided here, from what this worker asked for; an older runner ignores the flag and stays strict.
    let pictures = if claims.is_some_and(|(claims, measure, _)| only_pictures(claims, measure.is_some())) { " --pictures" } else { "" };
    let wait = if cancelled() { 0 } else { 600 };
    let command = with_env(
        b,
        &format!(
            "cd {} && gespann verify finish{switch}{pictures} --recipe {} --pr {} --head {} --base {} --run {gid} --dir {dir} --wait {wait}",
            b.repo, b.recipe, run.pr, run.head, run.base
        ),
    );
    let first = n == 1 && claims.is_none();
    let finish = async {
        let t = std::time::Instant::now();
        let fin = long(cx, b, &finish_key, &command, Duration::from_secs(30 * 60), &never)
            .await
            .unwrap_or_else(|e| LongResult { tail: format!("{e:#}"), ..Default::default() });
        let facts: Facts = cx.jr.step(&k("facts"), || async { read_facts(cx, b, gid, dir, n, protocol, plan_saved, &fin, error.as_deref(), relay_fault).await }).await?;
        Ok::<_, anyhow::Error>((facts, t.elapsed().as_secs()))
    };
    let (finished, ()) = tokio::join!(finish, async {
        if !first && recording && !cancelled() {
            make_videos(cx, b, run, dir, n, None, true, true, &cancelled).await;
        }
    });
    let (facts, verdict_secs) = finished?;
    let clean = facts.cleanup.is_none();
    if let Some(note) = &facts.cleanup {
        let retry = command.strip_suffix(" --wait 600").map(|base| format!("{base} --wait 0"));
        quarantine_teardown(cx, b, retry.as_deref().unwrap_or(&command), Some(gid))?;
        cx.log(note);
    }
    if cancelled() {
        return Ok(Attempt::failed(clean));
    }
    let counts = facts.counts();
    let judged = Some(facts.judged);
    crate::timing::verdict_checks(n, judged.as_ref());
    if n <= 2 {
        // Preserve the bytes before a repair or base comparison overwrites the sandbox document.
        let _: bool = cx
            .jr
            .step(&k("tester-file"), || async {
                let file = q(&format!("{dir}/out/verdict.json"));
                let original = q(&format!("{dir}/work/tester-verdict.json"));
                let command = format!(r#"test -f {file} && test ! -L {file} && test "$(wc -c < {file})" -le {MAX_FILE} && cp -f {file} {original}"#);
                Ok(sb.exec(&b.id, &command, 30).await.is_ok_and(|r| r.exit_code == Some(0)))
            })
            .await?;
    }
    let mut videos = None;
    // A job taken over from an orchestrator that still made them alongside finish: made already.
    if first && recording && !cx.jr.step_done(&k("record.videos"))? {
        // Save the windows before another attempt or the base comparison replaces progress.
        let db = &cx.ctx.db;
        let poll = sb.min_poll().max(Duration::from_secs(2)).as_secs_f64();
        let w: Windows = cx.jr.step(&k("record.windows"), || async move { Ok(windows(db.run(run.id)?.and_then(|r| parse_progress(r.progress.as_deref())).as_ref(), poll)) }).await?;
        cx.note(&k("log.videos"), &format!("verdict judged and copy down after {verdict_secs} s")).await;
        videos = Some(w);
    }
    let outcome = facts.outcome;
    cx.note(&k("log.verdict"), &format!("verdict: {outcome}")).await;
    Ok(Attempt { counts, judged, outcome, clean, error, retest, videos })
}

/// Every video of attempt `n` from its recording, once: the clip of the change, one per feature-flag
/// state, each screen size of the mirror and the recording itself, each encoded once with the gespann
/// intro and outro (`videos_script`). Branding and encoding share one deadline, `MEDIA_BUDGET`.
/// A cancelled run stops it. `kept`: the windows kept with a test whose videos waited
/// (`Attempt::videos`); otherwise they come from the run's progress. Without `whole`, only the clips
/// (`videos_script`), under their own step.
/// The verdict is published after its videos, so this bounds how long they may hold it up. It covers
/// the longest recorded encodes (464 s for six 4K videos): a shorter budget would drop the videos
/// users watch on the run page and in the PR comment.
const MEDIA_BUDGET: Duration = Duration::from_secs(20 * 60);
/// After `MEDIA_BUDGET`, how long the sandbox may take to confirm the video process stopped.
const MEDIA_STOP_GRACE: Duration = Duration::from_secs(5);

#[allow(clippy::too_many_arguments)]
async fn make_videos(cx: &Cx<'_>, b: &Sbx, run: &Run, dir: &str, n: u32, kept: Option<&Windows>, whole: bool, keep_whole_if_clipped: bool, cancelled: &(dyn Fn() -> bool + Send + Sync)) {
    let (db, sb) = (&cx.ctx.db, cx.sb());
    let key = if whole { format!("a{n}.record.videos") } else { format!("a{n}.record.clips") };
    let key = &key;
    let deadline = tokio::time::Instant::now() + MEDIA_BUDGET;
    let work = cx.jr.step(key, || async move {
            let poll = sb.min_poll().max(Duration::from_secs(2)).as_secs_f64();
            let Windows { change, flags, gaps, marks } = match kept {
                Some(w) => w.clone(),
                None => windows(db.run(run.id)?.and_then(|r| parse_progress(r.progress.as_deref())).as_ref(), poll),
            };
            // With the mirror, each screen size cut out on its own, for the run page and PR comment.
            let viewports: Vec<Viewport> = db.step_get(cx.job.id, &format!("a{n}.screen"))?
                .map(|stored| serde_json::from_str(&stored)).transpose()?.unwrap_or_default();
            let sizes: Vec<SizeCut> = if viewports.len() > 1 {
                viewports.into_iter().map(|v| {
                    cx.log(&format!("size video {} expected", v.id));
                    SizeCut {
                        change: size_file(CLIP, &v.id), whole: size_file("recording.mp4", &v.id),
                        w: v.width & !1, h: v.height & !1, id: v.id,
                    }
                }).collect()
            } else {
                vec![]
            };
            // The gespann intro and outro, since the videos are linked from public PRs. Without them the
            // videos are still made, plain.
            let (intro, outro) = (format!("{dir}/work/replay-intro.png"), format!("{dir}/work/replay-outro.png"));
            let put = async { sb.write_file(&b.id, &intro, REPLAY_INTRO).await?; sb.write_file(&b.id, &outro, REPLAY_OUTRO).await };
            match tokio::time::timeout_at(deadline, put).await {
                Ok(Ok(())) => {}
                Ok(Err(e)) => cx.log(&format!("✗ the videos have no gespann intro and outro: {e:#}")),
                Err(_) => {
                    cx.log("✗ skipped video encoding: preparing the videos took longer than 20 minutes");
                    return Ok(());
                }
            }
            let plan = plan_clips(cx, b, key, dir, change.as_ref(), &flags, whole, deadline, cancelled).await;
            let planned = plan.as_ref().is_some_and(|p| p.clips.iter().any(|(name, _)| name == CLIP));
            let gaps = match &change {
                Some(c) if !planned => cut_still(cx, b, key, dir, c, &gaps, &marks, deadline, cancelled).await,
                _ => gaps,
            };
            // A plan this job did not hear of would move the clip away from its chapters.
            let drop_plan = if plan.is_none() { { let p = q(&format!("{dir}/work/{PLAN}")); format!("rm -f {p} {p}.*.view; ") } } else { String::new() };
            let script = with_env(b, &format!("{drop_plan}{}", videos_script_with_gaps(&format!("{dir}/out"), &format!("{dir}/work"), &intro, &outro, change.as_ref(), &flags, &sizes, whole, keep_whole_if_clipped, &gaps)));
            match long(cx, b, &format!("{key}.run"), &script, deadline.saturating_duration_since(tokio::time::Instant::now()), cancelled).await {
                Ok(r) => {
                    // The clip on the run page is this one from now on, so its chapters replace any before them.
                    if change.is_some() && !r.timed_out && r.exit_code == Some(0) {
                        let lead = if r.tail.lines().any(|l| l == format!("branded {CLIP}")) { INTRO_SECS } else { 0.0 };
                        let chapters = match &plan {
                            Some(p) if planned => p.chapters(lead),
                            _ => chapters(&marks, &gaps, lead),
                        };
                        set_progress(db, run.id, |p| Progress { chapters, ..p });
                    }
                    let branded = r.tail.lines().filter(|l| l.starts_with("branded ")).count();
                    if branded > 0 {
                        cx.log(&format!("{branded} videos open and end with the gespann intro and outro"));
                    }
                    for line in r.tail.lines().filter(|l| l.starts_with("size video ")) {
                        cx.log(line);
                    }
                    for line in r.tail.lines().filter(|l| l.starts_with("not branded")) {
                        cx.log(&format!("✗ {}", cut(line, 300)));
                    }
                    // The PR comment's GIF of the tester's path. Without one the comment stays as it was.
                    if let Some(line) = r.tail.lines().find(|l| l.starts_with("gif ")) {
                        if let [_, from, speed, width, bytes] = line.split(' ').collect::<Vec<_>>()[..] {
                            let kb = bytes.parse::<f64>().unwrap_or(0.0) / 1024.0;
                            cx.log(&format!("the PR comment shows {from} as a GIF: {speed}x speed, {width} px wide, {} KB", js_num(kb.round())));
                        }
                    }
                    for why in r.tail.lines().filter_map(|l| l.strip_prefix("no gif: ")) {
                        cx.log(&format!("✗ the PR comment has no GIF: {}", cut(why, 300)));
                    }
                    if r.timed_out {
                        cx.log(if cancelled() { "the videos were stopped with the run" } else { "✗ making the videos took longer than 20 minutes" });
                    } else if r.exit_code != Some(0) {
                        let why = r.tail.lines().filter(|l| !["branded ", "not branded", "gif ", "no gif: "].iter().any(|p| l.starts_with(p))).collect::<Vec<_>>().join("\n");
                        cx.log(&format!("✗ making the videos stopped (exit {}): {}", js_code(r.exit_code), cut(why.trim(), 300)));
                    }
                }
                Err(e) => cx.log(&format!("✗ the videos were not made: {e:#}")),
            }
            Ok(())
        });
    if tokio::time::timeout_at(deadline + MEDIA_STOP_GRACE, work).await.is_err() {
        cx.log("✗ the sandbox did not confirm video processing ended; continuing with the available proof");
    }
}

/// `gespann clip-plan` stops itself after 90 s of reading; the rest is for a slow start.
const PLAN_BUDGET: Duration = Duration::from_secs(2 * 60);

/// What each clip shows, planned from the recording itself (`plan_script`). None when there is no plan to go by:
/// the clips then keep the windows of their check times.
#[allow(clippy::too_many_arguments)]
async fn plan_clips(cx: &Cx<'_>, b: &Sbx, key: &str, dir: &str, change: Option<&Cut>, flags: &[Cut], whole: bool, deadline: tokio::time::Instant, cancelled: &(dyn Fn() -> bool + Send + Sync)) -> Option<ClipPlan> {
    let left = deadline.saturating_duration_since(tokio::time::Instant::now()).min(PLAN_BUDGET);
    let script = with_env(b, &plan_script(&format!("{dir}/out"), &format!("{dir}/work"), change, flags, whole));
    let without = |why: &str| cx.log(&format!("✗ the clips are cut by the times of their checks alone: {}", cut(why, 300)));
    match long(cx, b, &format!("{key}.plan"), &script, left, cancelled).await {
        Ok(r) if !r.timed_out => {
            for why in r.tail.lines().filter_map(|l| l.strip_prefix("no clip plan: ")) {
                without(why);
            }
            let plan = clip_plan(&r.tail);
            for (c, secs) in change.into_iter().chain(flags).filter_map(|c| plan.clips.iter().find(|(name, _)| *name == c.name).map(|(_, secs)| (c, secs))) {
                cx.log(&format!("{} shows {} s of the {} s around its checks", c.name, js_num(secs.round()), js_num(c.length.round())));
            }
            Some(plan)
        }
        Ok(_) => {
            if !cancelled() {
                without("reading the recording took too long");
            }
            None
        }
        Err(e) => {
            without(&format!("{e:#}"));
            None
        }
    }
}

/// How long looking for still stretches may hold up the videos: without them the clip only keeps its waits.
const STILL_BUDGET: Duration = Duration::from_secs(3 * 60);

/// What the clip of the change leaves out: the waits between checks (`gaps`) and the stretches in which nothing
/// on the screen moved, except a moment of each. A clip runs a minute and a half of which a person watches one;
/// a check that waits for an answer is most of the rest. Any failure leaves `gaps` as they are. Only for a clip
/// `plan_clips` has no plan for.
#[allow(clippy::too_many_arguments)]
async fn cut_still(cx: &Cx<'_>, b: &Sbx, key: &str, dir: &str, c: &Cut, gaps: &[(f64, f64)], marks: &[Mark], deadline: tokio::time::Instant, cancelled: &(dyn Fn() -> bool + Send + Sync)) -> Vec<(f64, f64)> {
    let left = deadline.saturating_duration_since(tokio::time::Instant::now()).min(STILL_BUDGET);
    let script = with_env(b, &still_script(&format!("{dir}/out"), &format!("{dir}/work"), c.start, c.length));
    match long(cx, b, &format!("{key}.still"), &script, left, cancelled).await {
        Ok(r) if !r.timed_out => {
            let all = clip_gaps(gaps, &still_stretches(&r.tail), marks);
            let cut = |g: &[(f64, f64)]| g.iter().map(|(a, b)| b - a).sum::<f64>();
            let secs = (cut(&all) - cut(gaps)).round();
            if secs > 0.0 {
                cx.log(&format!("the video of the change leaves out {} s in which nothing on the screen moved", js_num(secs)));
            }
            all
        }
        Ok(_) => {
            cx.log("the video of the change keeps its waits: looking for them took too long");
            gaps.to_vec()
        }
        Err(e) => {
            cx.log(&format!("the video of the change keeps its waits: {e:#}"));
            gaps.to_vec()
        }
    }
}

/// The first test's clips the second test needs (`first_videos_command` copies them over): the change and
/// its sizes when the second test made no clip of the change, each flag state it made none of. Its GIF and
/// whole recording are never made: the PR gets the second test's.
async fn first_clips(cx: &Cx<'_>, b: &Sbx, run: &Run, first_dir: &str, to: &str, w: &Windows) {
    let sb = cx.sb();
    let has = |f: String| async move {
        match sb.exec(&b.id, &format!("test -e {}", q(&format!("{to}/{f}"))), 30).await {
            Ok(r) => r.exit_code == Some(0),
            Err(e) => {
                cx.log(&format!("could not tell whether the second test made {f}; making it from the first test: {e:#}"));
                false
            }
        }
    };
    let Some(clips) = clips_to_make(w, has).await else {
        return;
    };
    let t = std::time::Instant::now();
    make_videos(cx, b, run, first_dir, 1, Some(&clips), false, false, &|| cx.stopped()).await;
    cx.note("a1.log.clips", &format!("the first test's clips the second test lacks took {} s", t.elapsed().as_secs())).await;
}

/// The clips of `w` the second test lacks, checked side by side; None when it has them all. A check
/// that fails counts as missing: the clip is made again rather than dropped.
async fn clips_to_make<F: std::future::Future<Output = bool>>(w: &Windows, has: impl Fn(String) -> F) -> Option<Windows> {
    let change = async {
        match &w.change {
            Some(c) if !has(c.name.clone()).await => Some(c.clone()),
            _ => None,
        }
    };
    let flags = futures::future::join_all(w.flags.iter().map(|f| async { (!has(f.name.clone()).await).then(|| f.clone()) }));
    let (change, flags) = tokio::join!(change, flags);
    let flags: Vec<_> = flags.into_iter().flatten().collect();
    (change.is_some() || !flags.is_empty()).then_some(Windows { change, flags, gaps: w.gaps.clone(), marks: w.marks.clone() })
}

async fn recipe_addendum(sb: &dyn crate::sandbox::Sandboxes, b: &Sbx, file: &str) -> Result<Option<String>> {
    if let Some(t) = sb.read_file(&b.id, &format!("{}/{file}", b.project)).await? {
        return Ok(Some(t));
    }
    sb.read_file(&b.id, &format!("{}/{file}", b.repo)).await
}

/// The part of an attempt that may fail: the copy up, the prompt, the tester and its recording.
#[allow(clippy::too_many_arguments)]
async fn attempt_tester(cx: &Cx<'_>, p: &Project, run: &Run, b: &Sbx, gid: &str, dir: &str, pr: &Context, n: u32, data: Option<&str>, claims: Option<(&[Value], Option<&Value>, &str)>, settled: Option<(&Settled, &str)>, recording_out: &mut bool, retest_out: &mut bool, cancelled: &(dyn Fn() -> bool + Send + Sync)) -> Result<()> {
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
                let read = || {
                    if r.file.starts_with("private-") {
                        match std::fs::read(format!("{local}/.tracker-inputs/{}", r.file)) {
                            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {} // Before the private directory existed.
                            other => return other,
                        }
                    }
                    std::fs::read(format!("{local}/{}", r.file))
                };
                let bytes = read().map_err(|e| anyhow!("could not hand {} to the tester: {e}", r.file))?;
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
    // A second test of only what the copy blocked: the first test's settled proof comes over, renamed, and
    // finish adds its settled checks to the new verdict. Once: after a takeover the tester may be running.
    // False when the proof could not come over: the second test then runs in full.
    let retest: bool = match settled {
        None => false,
        Some((s, from)) => cx.jr.step(&k("settled"), || async move { Ok(carry_settled(cx, b, s, from, dir).await) }).await?,
    };
    *retest_out = retest;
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
            super::boxes::ensure_running(cx, &b.id).await?;
            Ok(viewports)
        })
        .await?;
    cx.note(&k("log.copy"), if claims.is_some() { "bringing a copy of the base branch up" } else { "bringing the copy up" }).await;
    if claims.is_none() {
        stage(cx, run.id, n, Stage::Copy).await;
    }
    // Two sizes or more: prepare also starts the mirror, which shows the copy at every size at once.
    let sizes = if viewports.len() > 1 { format!(" --sizes {}", viewports.iter().map(|v| v.id.as_str()).collect::<Vec<_>>().join(",")) } else { String::new() };
    // The project's keys for its outside services (docs/access.md), for prepare alone: it reads and
    // deletes the file at once and hands a key only to PRs that change that service's code. Written
    // once: a takeover attaches to the running prepare, which has taken the file already.
    let keys_file = format!("{dir}/keys.json");
    let keys_file = &keys_file;
    // Always pass --keys so prepare never takes credentials from the sandbox environment.
    // A fork can receive missing-coverage information, but never a stored key.
    cx.jr
        .step(&k("keys"), || async move {
            let open = |sealed: &str| cx.ctx.cfg.open_stored_secret(sealed);
            // Decided before the run took its sandbox (`key_plan`); journaled, so this reads it back.
            let (payload, unopened) = match key_plan(cx, p, run).await? {
                KeyPlan::Empty if run.fork => (json!({}), vec![]),
                KeyPlan::Empty => (json!({ "noStoredKeys": true }), vec![]),
                KeyPlan::Legacy { .. } => {
                    let (keys, unopened) = run_keys(None, db.access_keys(p.id)?, open);
                    cx.jr.remember_output(keys.values().filter_map(Value::as_str))?;
                    (Value::Object(keys), unopened)
                }
                KeyPlan::Policy { policy } => {
                    let policy = granted_only(&policy[if claims.is_some() { "base" } else { "pr" }]);
                    let grant: Vec<String> = serde_json::from_value(policy["grant"].clone()).unwrap_or_default();
                    let stored = if run.fork || grant.is_empty() { vec![] } else { db.access_keys(p.id)? };
                    let (keys, unopened) = run_keys(Some(&grant), stored, open);
                    cx.jr.remember_output(keys.values().filter_map(Value::as_str))?;
                    let payload = if run.fork && policy["withheld"].as_array().is_none_or(Vec::is_empty) { json!({}) } else { json!({ "policy": policy, "keys": keys }) };
                    (payload, unopened)
                }
                KeyPlan::Blocked { reason } => bail!("{reason}"),
            };
            for name in unopened {
                cx.log(&format!("✗ the key for {name} cannot be opened; that service runs as a fake. Store it again on the Setup page."));
            }
            // A run cancelled or superseded meanwhile gets no key.
            if cancelled() {
                bail!("the run was cancelled before its keys were handed over");
            }
            let path = q(keys_file);
            let created = sb.exec(&b.id, &format!("rm -f {path} && (umask 077 && set -C && : > {path})"), 30).await?;
            if created.exit_code != Some(0) {
                bail!("could not create the private project access file; check sandbox storage and rerun");
            }
            if cancelled() {
                bail!("the run was cancelled before its keys were handed over");
            }
            sb.write_file(&b.id, keys_file, payload.to_string().as_bytes()).await?;
            Ok(())
        })
        .await?;
    let fork = if run.fork { " --fork" } else { "" };
    let data = data.map(|d| format!(" --data {}", q(d))).unwrap_or_default();
    let previous = if n == 2 {
        format!(" --previous-attempt {}", q(&format!("{}/runs/{}", b.gespann, gespann_ids(run).0)))
    } else {
        String::new()
    };
    let prepare = with_env(b, &format!("cd {} && GESPANN_STREAM_TIMINGS=1 gespann verify prepare --recipe {} --pr {} --head {} --base {} --run {gid} --dir {dir}{sizes}{fork}{data}{previous} --keys {}", b.repo, b.recipe, run.pr, run.head, run.base, q(keys_file)));
    // Pre-read recipe metadata and NOTES.md while the copy builds so prompt assembly adds no serial RPC wait.
    // Skip on journal replay after prompt is done, and cancel immediately if prepare returns first (e.g. failure/cancel).
    let notes_path = format!("{}/NOTES.md", b.project);
    let prompt_key = k("prompt");
    let prepare_key = k("prepare");
    let prepare_copy = async {
        if n != ON_BASE || !cx.jr.step_done("finished")? {
            return long_prepare(cx, b, &prepare_key, &prepare, gid, cancelled).await;
        }
        use std::sync::atomic::{AtomicBool, Ordering};
        let stop = AtomicBool::new(false);
        let can_stop = || stop.load(Ordering::Relaxed)
            || (cancelled() && matches!(db.proc_get(cx.job.id, &prepare_key), Ok(None)));
        let mut copy = std::pin::pin!(long_prepare(cx, b, &prepare_key, &prepare, gid, &can_stop));
        // Continue polling the launch while waiting for the state, including when the
        // provider has received the command but has yet to acknowledge it.
        let safe_to_cancel = async {
            crate::sandbox::until_cancelled(cancelled).await;
            if db.proc_get(cx.job.id, &prepare_key)?.is_some() {
                wait_for_base_state(cx, b, dir).await;
            }
            Ok::<_, anyhow::Error>(())
        };
        tokio::select! {
            result = &mut copy => result,
            ready = safe_to_cancel => {
                ready?;
                stop.store(true, Ordering::Relaxed);
                copy.await
            }
        }
    };
    let need_prompt = !cx.jr.step_done(&prompt_key).unwrap_or(false);
    let (prep, pre_recipe, pre_notes, pre_addendum) = if need_prompt {
        let pre_read = async {
            let (recipe, notes) = tokio::join!(
                recipe_check(cx, b, &b.recipe),
                sb.read_file(&b.id, &notes_path),
            );
            let recipe = recipe.ok();
            let prompt_addendum = match recipe.as_ref().and_then(|r| r.prompt.as_deref()) {
                Some(file) => recipe_addendum(sb, b, file).await.ok().flatten(),
                None => None,
            };
            (recipe, notes.ok().flatten(), prompt_addendum)
        };
        let mut prep_fut = std::pin::pin!(prepare_copy);
        let mut read_fut = std::pin::pin!(pre_read);
        let mut pre = (None, None, None);
        let prep = tokio::select! {
            p = &mut prep_fut => p,
            r = &mut read_fut => {
                pre = r;
                prep_fut.await
            }
        };
        (prep, pre.0, pre.1, pre.2)
    } else {
        (prepare_copy.await, None, None, None)
    };
    // prepare deleted it when it started; this covers a prepare that never ran.
    let _ = sb.exec(&b.id, &format!("rm -f {}", q(keys_file)), 30).await;
    let prep = prep?;
    if n == ON_BASE && cancelled() {
        bail!("the base comparison was superseded");
    }
    let prepared = last_json::<Prepared>(&prep.tail);
    if let Some(notice) = prepared.as_ref().and_then(|p| p.access_notice.as_ref()) {
        cx.log(notice);
    }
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
    let (url, viewports, mirror, notes_path) = (&url, &viewports, &mirror, &notes_path);
    let minutes: f64 = cx
        .jr
        .step(&prompt_key, || async move {
            let current = db.project(p.id)?.unwrap_or_else(|| p.clone());
            let recipe = match pre_recipe {
                Some(r) => r,
                None => recipe_check(cx, b, &b.recipe).await?,
            };
            let addendum = match pre_addendum {
                Some(t) => t,
                None => match &recipe.prompt {
                    Some(file) => recipe_addendum(sb, b, file).await?.unwrap_or_default(),
                    None => String::new(),
                },
            };
            let raw_notes = match pre_notes {
                Some(t) => t,
                None => sb.read_file(&b.id, notes_path).await?.unwrap_or_default(),
            };
            let notes = compact_notes(&raw_notes, notes_path);
            // Every further screen size takes longer: a quarter of the recipe's time more for each when the
            // mirror shows them all at once, half when the tester repeats the checks size by size.
            let extra = if mirror.is_some() { 0.25 } else { 0.5 };
            // The screen sizes' extra time counts towards the instance's maximum too.
            let minutes = (recipe.timeout * (1.0 + viewports.len().saturating_sub(1) as f64 * extra)).min(cx.ctx.cfg.recipe_max_minutes());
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
                "confirmedGate": p.confirmed_gate,
                "recipeFile": b.recipe,
                // The PR merged onto its base: the prompt reads the feature flags its diff touches from there.
                "repoDir": b.repo,
                "addendum": addendum,
                "issues": issues,
                "viewports": viewports,
            });
            if run.is_branch_check(p) {
                input["branch"] = json!(run.branch);
            }
            if let Some(m) = mirror {
                input["mirror"] = json!(m);
            }
            add_prompt_env(cx, p, &mut input);
            if let Some((claims, measure, pr_dir)) = claims {
                input["claims"] = json!(claims);
                input["prBatchPlan"] = json!(format!("{pr_dir}/work/batch-plan.json"));
                if let Some(m) = measure {
                    input["measure"] = m.clone();
                }
            }
            if let Some((s, _)) = settled.filter(|_| retest) {
                input["retest"] = s.retest.clone();
            }
            write_prompt(cx, b, if claims.is_some() { "base" } else { "tester" }, &input, &format!("{dir}/work/prompt.txt")).await?;
            Ok(minutes)
        })
        .await?;
    // Every run should come with a video of the tester's screen; when there is none, the log says why.
    // Started once: a second recording would end the first. Overlapped with transcript reset after prompt succeeds.
    let rec = format!("{dir}/out/recording.mp4");
    let rec = &rec;
    let transcript = format!("{dir}/work/codex.jsonl");
    let record_key = k("record");
    let record_fut = cx.jr.step(&record_key, || async move {
        // The base test proves with screenshots; its video would only take the place of the PR's.
        // A quick check reports to an agent, which reads screenshots.
        if claims.is_some() || run.is_branch_check(p) {
            return Ok(false);
        }
        sb.mark_recording_time(&b.id, &format!("{dir}/work/recording.before")).await;
        let at = now();
        match sb.start_recording(&b.id, rec).await {
            Ok(()) => {
                // The clip of the change counts its window from here.
                set_progress(db, run.id, |x| Progress { recording_at: Some(at), ..x });
                Ok(true)
            }
            Err(e) => {
                cx.log(&format!("✗ no recording of this run: {e:#}"));
                if viewports.len() > 1 {
                    for v in viewports {
                        cx.log(&format!("size video {} no-recording", v.id));
                    }
                }
                Ok(false)
            }
        }
    });
    let sink_fut = async { sb.exec(&b.id, &format!("rm -f {}", q(&transcript)), 30).await };
    let (recording, sinks) = tokio::join!(record_fut, sink_fut);
    let recording: bool = recording?;
    *recording_out = recording;
    let sinks = sinks?;
    if sinks.exit_code != Some(0) {
        bail!("could not prepare the tester's transcript file: {}", sinks.stderr.trim());
    }
    cx.note(&k("log.tester"), if claims.is_some() { "the tester runs those checks on the base branch" } else { "the tester is working" }).await;
    let progress_file = format!("{dir}/work/progress.json");
    let progress_file = &progress_file;
    let plan_key = k("tester.plans");
    let plan_key = &plan_key;
    let live_run = claims.is_none().then_some(run.id);
    let tick = |_tail: String| async move {
        if let Err(e) = read_tester(cx, b, live_run, progress_file, plan_key, n).await {
            cx.log(&format!("✗ could not record the tester's plan: {e:#}"));
        }
    }.boxed();
    let agent = agent_for(cx, p).await?;
    // Discard the last message, which has no consumer. Pass /dev/null directly:
    // `codex exec -o` opens its output with O_NOFOLLOW and fails with ELOOP on a symlink.
    // The transcript is a fresh file under work/: the step reads its token count from it, `gespann agent`
    // places its MCP config in dirname(logFile), and the run's clean-up removes it with work/.
    let last_file = "/dev/null";
    if claims.is_none() { crate::timing::planning(n); }
    let tester_time = cx.within_job(&k("tester"), Duration::from_secs_f64(minutes * 60.0)).await?;
    // Base comparisons replay already-specified steps mechanically, and small clean PRs (<=4 KB diff,
    // no linked issues, no reference targets, no feature flags, not a retest) need only low reasoning
    // effort; larger or higher-complexity PRs keep medium effort to preserve bug-finding depth.
    let effort = if claims.is_some() || run.is_branch_check(p) {
        "low"
    } else if !retest && pr.issues.is_empty() && pr.references.is_empty() {
        let diff_path = format!("{dir}/work/diff.patch");
        let flags_path = format!("{dir}/work/flag-changes.json");
        let (diff, flags) = tokio::join!(sb.read_file(&b.id, &diff_path), sb.read_file(&b.id, &flags_path));
        let diff_bytes = diff.ok().flatten().map(|s| s.len());
        let has_flags = flags
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .is_none_or(|v| !matches!(v, Value::Array(ref a) if a.is_empty()));
        tester_effort(diff_bytes, has_flags)
    } else {
        "medium"
    };
    let tester = agent_step(
        cx,
        b,
        p.owner_id,
        &agent,
        &k("signin"),
        &k("tester"),
        [&format!("{dir}/work/prompt.txt"), last_file, &transcript],
        effort,
        Long { timeout: tester_time, cancelled, on_tick: Some(&tick), done: None },
    )
    .await;
    tick(String::new()).await;
    if recording {
        cx.jr
            .step(&k("record.stop"), || async move {
                if let Err(e) = sb.stop_recording(&b.id).await {
                    cx.log(&format!("could not stop the recording: {e:#}"));
                } else {
                    sb.mark_recording_time(&b.id, &format!("{dir}/work/recording.after")).await;
                }
                Ok(())
            })
            .await?;
    }
    let tester = tester?;
    cx.note(&k("log.done"), &if cancelled() {
        "the tester was stopped".to_string()
    } else if tester.timed_out {
        format!("the tester ran out of time ({} min)", js_num((tester_time.as_secs_f64() / 60.0).round()))
    } else if tester.exit_code != Some(0) {
        let raw_detail = if !tester.tail.trim().is_empty() {
            tester.tail.clone()
        } else {
            sb.read_file(&b.id, &transcript).await.ok().flatten().unwrap_or_default()
        };
        let detail = cx.jr.text(tail(&raw_detail, 400).trim());
        if detail.is_empty() {
            format!("the tester finished (exit {})", js_code(tester.exit_code))
        } else {
            format!("the tester finished (exit {}): {}", js_code(tester.exit_code), cut(&detail.replace('\n', " "), 360))
        }
    } else {
        format!("the tester finished (exit {})", js_code(tester.exit_code))
    })
    .await;
    Ok(())
}

/// Why the tester exited nonzero, from the tail of its output (`agent_command`): the agent's own error (Codex's
/// `error` or `turn.failed` event, else the last line it printed), led by what it means when it is the account's
/// usage limit or its sign-in. Without it the run said only "exit 1" (13 to 15 Dec 2026: two dozen runs, while the
/// tester's ChatGPT workspace was out of credits).
fn tester_exit_cause(code: Option<i32>, tail: &str) -> String {
    let exit = format!("exit {}", js_code(code));
    let lines: Vec<&str> = tail.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let event = lines.iter().rev().find_map(|l| {
        let v = serde_json::from_str::<Value>(l).ok()?;
        match v["type"].as_str()? {
            "error" => v["message"].as_str(),
            "turn.failed" => v["error"]["message"].as_str(),
            _ => None,
        }
        .map(str::to_string)
    });
    let Some(said) = event.or_else(|| lines.iter().rev().find(|l| !l.starts_with('{')).map(|l| l.to_string())) else { return exit };
    let said = cut(&said, 240);
    let e = said.to_lowercase();
    let has = |pattern: &str| regex::Regex::new(pattern).is_ok_and(|r| r.is_match(&e));
    if has(r"credits?\b|usage.?limit|rate.?limit|quota|\b(402|429)\b|payment required|too many requests|hit your [a-z0-9 -]{0,20}limit") {
        format!("{exit}: the tester's account is out of credits or over its usage limit ({said})")
    } else if has(r"\b401\b|unauthori[sz]ed|refresh.?token|invalid_grant|not (logged|signed) in|log ?in again|sign ?in again|token[^\n]{0,30}(expired|revoked|invalid)|authenticat") {
        format!("{exit}: the tester's account sign-in was rejected or has expired ({said})")
    } else {
        format!("{exit}: {said}")
    }
}

/// Picks Codex reasoning effort for a small, self-contained PR (`<= 4 KiB` diff with no
/// feature flags) as `"low"`, and `"medium"` otherwise to preserve bug-finding depth.
fn tester_effort(diff_bytes: Option<usize>, has_flags: bool) -> &'static str {
    if !has_flags && diff_bytes.is_some_and(|n| n <= 4096) { "low" } else { "medium" }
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

fn has_before(judged: Option<&Value>) -> bool {
    judged.and_then(|j| j["verdict"]["checks"].as_array()).is_some_and(|c| c.iter().any(|e| e.get("before").is_some()))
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
async fn collect(cx: &Cx<'_>, b: &Sbx, run: &Run, out: &str, first_out: &str, dedupe: bool) -> Result<Collected> {
    const PROXY_EVENTS: &str = "proxy-events.jsonl";
    const FIRST_PROXY_EVENTS: &str = "first-proxy-events.jsonl";
    let sb = cx.sb();
    // Names and sizes with POSIX tools only: a Mac's BSD find has no -printf.
    let ls = sb.exec(&b.id, &list_command(out), 30).await?;
    // D-10a: a folder that cannot be listed is a collection that failed as a whole, not a run without files.
    if ls.exit_code != Some(0) {
        bail!("the folder {out} could not be listed (exit {})", js_code(ls.exit_code));
    }
    let (small, big) = by_size(&ls.stdout, MAX_FILE);
    for (name, size) in big {
        let mb = size as f64 / 1024f64.powi(2);
        cx.log(&format!("✗ {name} is too large to keep ({} MB, limit 100 MB)", js_num(mb.round())));
    }
    let valid = |f: &str| !f.is_empty() && f.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c));
    // A tester's file must not replace an image of the PR or its issues on the server.
    let all: Vec<String> = small.into_iter().filter(|f| valid(f) && !is_given(f) && (is_image(f) || is_video(f) || f == "verdict.json" || f == PROXY_EVENTS) ).collect();
    // The GIF of the tester's path is no screenshot: it never stands in for one.
    let images: Vec<String> = all.iter().filter(|f| is_image(f) && *f != GIF).cloned().collect();
    let thumbs = if dedupe && !images.is_empty() { sb.exec(&b.id, &format!("cd {} && {{ {}; }}", q(out), thumb_command(&images)), 120).await.ok() } else { None };
    let duplicate = same_screens(&parse_thumbs(thumbs.as_ref().map_or("", |t| t.stdout.as_str())));
    if !duplicate.is_empty() {
        cx.log(&format!("{} of {} screenshots show the same screen as another one; kept one of each", duplicate.len(), images.len()));
    }
    // The recording first, then its GIF: the run's main proof must not fall behind a long list of screenshots.
    let mut names: Vec<String> = all.iter().filter(|f| !duplicate.contains_key(*f)).cloned().collect();
    // The repaired verdict may still report checks from the first attempt.
    if out != first_out {
        let first_events = format!("{first_out}/{PROXY_EVENTS}");
        let file = q(&first_events);
        let cmd = format!(r#"if [ -f {file} ] && [ ! -L {file} ]; then wc -c < {file}; fi"#);
        let ls = sb.exec(&b.id, &cmd, 30).await?;
        if ls.stdout.trim().parse::<u64>().is_ok_and(|size| size <= MAX_FILE) {
            names.push(FIRST_PROXY_EVENTS.to_string());
        }
    }
    names.sort_by_key(|f| (!is_video(f), f != GIF));
    let dir = format!("{}/runs/{}", cx.ctx.cfg.data_dir, run.id);
    std::fs::create_dir_all(&dir)?;
    // Derive a collision-resistant public name before persisting an alias or a manifest.
    let public_name = |name: &str| {
        let filtered = cx.jr.text(name);
        if filtered == name { return name.to_owned(); }
        use sha2::{Digest, Sha256};
        let suffix = name.rsplit('.').next().unwrap_or("bin");
        let digest = Sha256::digest(format!("{}:{}:{name}", cx.ctx.cfg.session_secret, run.id).as_bytes());
        format!("proof-{}.{}", hex::encode(&digest[..12]), suffix)
    };
    let mut alias = BTreeMap::new();
    for name in &all {
        let kept = public_name(duplicate.get(name).unwrap_or(name));
        let from = cx.jr.text(name);
        if from != kept { alias.insert(from, kept); }
    }
    // Write each result as it arrives in manifest order so at most four file buffers are retained.
    let mut downloads = stream::iter(names.iter().take(MAX_FILES).cloned())
        .map(|f| async move {
            let path = if f == FIRST_PROXY_EVENTS { format!("{first_out}/{PROXY_EVENTS}") } else { format!("{out}/{f}") };
            let data = sb.download(&b.id, &path).await;
            (f, data)
        })
        .buffered(4);
    let mut saved = vec![];
    let mut first_error = None;
    let tried = names.len().min(MAX_FILES);
    while let Some((f, res)) = downloads.next().await {
        // The downloadable verdict.json names the kept screenshots, as the reported verdict does.
        let res = res.and_then(|bytes| match f.as_str() {
            "verdict.json" => {
                let mut verdict: Value = serde_json::from_slice(&bytes)?;
                cx.jr.json(&mut verdict, "verdict");
                let filtered = serde_json::to_vec(&verdict)?;
                Ok(aliased_verdict(&filtered, &alias).unwrap_or(filtered))
            }
            PROXY_EVENTS | FIRST_PROXY_EVENTS => Ok(cx.jr.text(std::str::from_utf8(&bytes)?).into_bytes()),
            _ => Ok(bytes),
        });
        let filename = public_name(&f);
        match res.and_then(|bytes| Ok(std::fs::write(format!("{dir}/{filename}"), bytes)?)) {
            Ok(()) => saved.push(filename),
            Err(e) => {
                cx.log(&format!("could not copy {f}: {e:#}"));
                first_error.get_or_insert(format!("{f}: {e:#}"));
            }
        }
    }
    // D-10a: files were listed and none arrived, so the collection failed as a whole. Some lost is slice B.
    if saved.is_empty() {
        if let Some(e) = first_error {
            bail!("none of the {tried} files could be copied: {e}");
        }
    }
    let complete = saved.len() == names.len();
    // The images the tester compared the copy with are kept with the run, so the run page and the comment show both.
    let mut refs: Vec<String> = std::fs::read_dir(&dir)?.filter_map(|e| e.ok()?.file_name().into_string().ok()).filter(|f| is_reference(f)).collect();
    refs.sort_by_key(|f| f.trim_start_matches("reference-").split('.').next().and_then(|n| n.parse::<u32>().ok()).unwrap_or(u32::MAX));
    saved.extend(refs);
    Ok(Collected { complete, files: saved, alias })
}

/// Before using the slot for a new run, reclaim old, torn-down run directories. The
/// current attempt directories stay intact even when recovering after a worker restart.
async fn prune_runs(cx: &Cx<'_>, b: &Sbx, active: [&str; 3]) -> Result<()> {
    let [first, again, base] = active.map(q);
    let command = format!("node -e {} {} {first} {again} {base}", q(include_str!("prune-runs.cjs")), q(&b.gespann));
    let r = cx.sb().exec(&b.id, &with_env(b, &command), 30).await?;
    match r.exit_code {
        Some(0) => Ok(()),
        Some(3) => {
            cx.log(LOW_DISK);
            Ok(())
        }
        _ => bail!("the cleanup script failed: {}", tail(&format!("{}{}", r.stdout, r.stderr), 400)),
    }
}

/// The sandbox disk stays almost full after old run data went: a warning, the run goes on.
const LOW_DISK: &str = "warning: the sandbox disk has less than 128 MiB free, even after old run data was removed. The run goes on; if it fails for lack of space, the sandbox disk needs more space: on a self-hosted instance, check the sandbox's disk; on app.gespann.app, contact support.";

/// The server now has the proof: the sandbox's copy of it goes, of both attempts, with the bulky data (the
/// tester's transcript, logs, a raw recording) and every other private run file. Only state.json stays in
/// each work folder: it says what may still be up and what a worker that takes over needs. Symlinked run
/// folders are skipped. Also run when the job's slots are released, where a failure retires the sandbox.
pub(super) async fn drop_proof(cx: &Cx<'_>, b: &Sbx, run: &Run) -> Result<()> {
    cx.jr
        // One step per sandbox: a job that holds several cleans each of them.
        .step(&format!("drop.{}", b.id), || async move {
            let (first, again) = gespann_ids(run);
            let root = q(&format!("{}/runs", b.gespann));
            let dirs = [first, again, base_id(run)].iter().map(|id| q(id)).collect::<Vec<_>>().join(" ");
            let command = format!(r#"set -e
if [ -L {root} ] || [ ! -d {root} ]; then exit 0; fi
cd {root}
for d in {dirs}; do
    if [ -L "$d" ] || [ -L "$d/work" ] || [ ! -d "$d" ]; then continue; fi
    rm -rf -- "$d/out"
    [ ! -d "$d/work" ] || find "$d/work" -mindepth 1 -maxdepth 1 ! -name state.json -exec rm -rf {{}} +
done"#);
            let r = cx.sb().exec(&b.id, &command, 120).await?;
            if r.exit_code != Some(0) {
                bail!("could not clean private run files");
            }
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
    fn rollback_distinguishes_private_check_ids_even_when_the_filter_returns_the_same_marker() {
        let snapshot = |id: &str, result: &str| json!({"checks":[{"id":id,"expect":"saved","result":result}]});
        let mut plans = vec![
            snapshot("first", "fail"), snapshot("second", "pass"), snapshot(" second ", "pass"),
            snapshot("[private check 1]", "pass"), snapshot("public", "pass"),
        ];
        let filter = |id: &str| match id.trim() {
            "first" | "second" => "[redacted]".to_owned(),
            _ => id.to_owned(),
        };
        let mut other = plans.clone();
        let ids = mask_plan_ids(&mut plans, "fixture", 1, filter);
        mask_plan_ids(&mut other, "fixture", 2, filter);
        assert_eq!(ids.len(), 3);
        let id = |n: usize| &plans[n]["checks"][0]["id"];
        assert_ne!(id(0), id(1));
        assert_eq!(id(1), id(2));
        assert_ne!(id(0), &other[0]["checks"][0]["id"]);
        assert_ne!(id(0), "[private check 1]");
        assert_eq!(id(3), "[private check 1]");
        assert_eq!(id(4), "public");
    }

    #[test]
    fn settled_retest_keeps_the_report_that_prompted_the_check() {
        let report = json!({"state": "used", "file": "timer.md", "origin": "ci", "usable": 1, "ignored": 0});
        let first = json!({"outcome": "BLOCKED", "pdd": report, "verdict": {"verdict": "BLOCKED", "checks": [
            {"expect": "Regular check", "result": "pass"},
            {"expect": "History after expiry", "result": "blocked", "fix": "seed", "pdd": true}
        ]}});
        let second = json!({"outcome": "PASS", "pdd": {"state": "missing"}, "verdict": {"verdict": "PASS", "checks": [
            {"expect": "History after expiry", "result": "pass"}
        ]}});
        let (merged, _) = merge_retest(&first, &second, Some(&settle(&first).unwrap()));
        assert_eq!(merged["pdd"], report);
        assert_eq!(merged["verdict"]["checks"][1]["pdd"], true);
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_existence_check_still_makes_the_first_tests_clips() {
        let cut = |name: &str| Cut { name: name.into(), start: 1.0, length: 2.0 };
        let w = Windows { gaps: vec![], marks: vec![], change: Some(cut(CLIP)), flags: vec![cut("flag-on.mp4")] };
        let slow = |_: String| async {
            tokio::time::sleep(Duration::from_secs(20)).await;
            false
        };
        let made = clips_to_make(&w, slow).await.expect("the clips the second test lacks are made");
        assert_eq!(made.change.map(|c| c.name), Some(CLIP.to_string()));
        assert_eq!(made.flags.len(), 1);
        assert!(clips_to_make(&w, |_: String| async { true }).await.is_none(), "nothing to make when the second test has them");
    }

    /// The merged result: the first test's clips alone (`first_clips`), then carried over to the second
    /// test's out dir (`first_videos_command`). Its raw recording does not stay in `work` (when ffmpeg is installed).
    #[test]
    fn the_first_tests_clips_come_over_and_its_raw_recording_goes() {
        let sh = |script: &str| std::process::Command::new("bash").arg("-c").arg(script).output().expect("bash");
        if !sh("command -v ffmpeg").status.success() {
            eprintln!("ffmpeg is not installed: skipped");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path().to_str().unwrap();
        let (first_out, first_work, again_out) = (format!("{d}/first/out"), format!("{d}/first/work"), format!("{d}/again/out"));
        for p in [&first_out, &first_work, &again_out] {
            std::fs::create_dir_all(p).unwrap();
        }
        assert!(sh(&format!("ffmpeg -nostdin -loglevel error -y -f lavfi -i testsrc=size=320x240:rate=10:d=12 -pix_fmt yuv420p {}", q(&format!("{first_out}/recording.mp4")))).status.success());
        let change = Cut { name: CLIP.into(), start: 2.0, length: 5.0 };
        let script = crate::sandbox::scripts::videos_script_with_gaps(&first_out, &first_work, "/no/intro.png", "/no/outro.png", Some(&change), &[], &[], false, false, &[]);
        assert!(sh(&script).status.success());
        assert!(!std::path::Path::new(&format!("{first_work}/recording.raw.mp4")).exists(), "the raw recording is gone from work");
        assert!(sh(&first_videos_command(&first_out, &again_out)).status.success());
        assert!(std::fs::metadata(format!("{again_out}/{CLIP}")).unwrap().len() > 0, "the first test's clip of the change came over");
    }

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
    fn a_quick_checks_decision_speaks_of_the_branch_and_of_no_rerun_button() {
        let mut j = json!({"verdict":{"summary":"the PR text"},"decision":{"headline":"Failed: the PR does not match the target image","fix":"If this PR changes the build, check that first, then use Rerun on the run page.","lines":["Use Rerun."]}});
        say_branch(&mut j);
        assert_eq!(j["decision"], json!({"headline":"Failed: the branch does not match the target image","fix":"If this branch changes the build, check that first, then ask for the check again.","lines":["Ask for the check again."]}));
        assert_eq!(j["verdict"]["summary"], "the PR text", "the tester's words stay");
        let mut none = json!({"decision":{"headline":"Passed: 1 check","fix":null,"lines":[]}});
        say_branch(&mut none);
        assert_eq!(none["decision"]["fix"], Value::Null);
    }

    #[test]
    fn the_conflict_title_names_five_files_and_counts_the_rest() {
        let files: Vec<String> = (1..=7).map(|i| format!("f{i}")).collect();
        assert_eq!(conflict_title("main", &files[..2]), "Not tested: the PR has merge conflicts with main in `f1`, `f2`");
        assert_eq!(conflict_title("main", &files), "Not tested: the PR has merge conflicts with main in `f1`, `f2`, `f3`, `f4`, `f5` and 2 more");
    }

    #[test]
    fn the_policy_handed_to_the_runner_grants_only_services_it_lists() {
        let policy = json!({ "access": [{ "name": "SHOP_KEY", "proxy": { "upstream": "https://api.openai.com/v1" } }], "grant": ["SHOP_KEY", "OTHER_KEY"], "uses": [] });
        let given = granted_only(&policy);
        assert_eq!(given["grant"], json!(["SHOP_KEY"]));
        assert_eq!(given["access"], policy["access"], "the hosts come from the approved list unchanged");
        assert_eq!(granted_only(&json!({ "access": [], "grant": ["X"] }))["grant"], json!([]));
        assert_eq!(granted_only(&json!({}))["grant"], json!([]));
    }

    #[test]
    fn only_granted_keys_are_opened() {
        let stored = || vec![("MAC_PROVIDER_TOKEN".to_string(), "sealed-mac".to_string()), ("BROKEN".to_string(), "bad".to_string())];
        let open = |s: &str| if s == "bad" { bail!("does not open") } else { Ok(format!("key-of-{s}")) };
        let (keys, unopened) = run_keys(Some(&["MAC_PROVIDER_TOKEN".into(), "BROKEN".into()]), stored(), open);
        assert_eq!(Value::Object(keys), json!({ "MAC_PROVIDER_TOKEN": "key-of-sealed-mac" }));
        assert_eq!(unopened, ["BROKEN"]);
        let (keys, unopened) = run_keys(Some(&[]), stored(), |_| panic!("an empty grant opens no key"));
        assert!(keys.is_empty() && unopened.is_empty());
        // The old protocol: every stored key, as a worker before the approved key policy handed them out.
        let (keys, unopened) = run_keys(None, stored(), open);
        assert_eq!(Value::Object(keys), json!({ "MAC_PROVIDER_TOKEN": "key-of-sealed-mac" }));
        assert_eq!(unopened, ["BROKEN"]);
    }

    #[test]
    fn the_head_is_fetched_from_the_pr_ref_so_fork_commits_arrive_too() {
        let run = Run { pr: 12, base_ref: "main".into(), head: "a".repeat(40), ..Default::default() };
        assert_eq!(fetch_command("/r", &run, "refs/remotes/origin/main"), "-C '/r' fetch --quiet origin '+refs/heads/main:refs/remotes/origin/main' '+refs/pull/12/head:refs/remotes/origin/pr/12'");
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

#[cfg(test)]
mod repo_recipe_tests {
    use super::repo_recipe_script;
    use std::path::Path;
    use std::process::Command;

    fn commit(repo: &Path) {
        for args in [
            &["init", "--quiet"][..],
            &["add", "."],
            &["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "Fixture"],
        ] {
            assert!(Command::new("git").args(args).current_dir(repo).status().unwrap().success());
        }
    }

    fn run(repo: &std::path::Path, dir: &std::path::Path) -> i32 {
        Command::new("sh").arg("-c").arg(repo_recipe_script(repo.to_str().unwrap(), dir.to_str().unwrap())).status().unwrap().code().unwrap()
    }

    #[test]
    fn a_repository_without_a_recipe_keeps_the_saved_one() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(repo.join(".gespann")).unwrap();
        std::fs::write(repo.join(".gespann/config.json"), "{}").unwrap();
        commit(&repo);
        std::fs::write(repo.join(".gespann/verify.yml"), "version: 1\n").unwrap();
        assert_eq!(run(&repo, &tmp.path().join("repo-recipe")), 3);
        assert!(!tmp.path().join("repo-recipe").exists());
    }

    #[test]
    fn the_repository_recipe_and_its_scripts_replace_an_older_copy() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(repo.join(".gespann/sub")).unwrap();
        std::fs::write(repo.join(".gespann/verify.yml"), "version: 1\n").unwrap();
        std::fs::write(repo.join(".gespann/sub/up.sh"), "echo up\n").unwrap();
        commit(&repo);
        let dir = tmp.path().join("repo-recipe");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("stale.sh"), "old").unwrap();
        assert_eq!(run(&repo, &dir), 0);
        assert_eq!(std::fs::read_to_string(dir.join("verify.yml")).unwrap(), "version: 1\n");
        assert_eq!(std::fs::read_to_string(dir.join("sub/up.sh")).unwrap(), "echo up\n");
        assert!(!dir.join("stale.sh").exists(), "nothing of an earlier copy stays");
    }
}

#[cfg(test)]
mod fallback_tests {
    use super::{decide, fallback_input, Collected, Facts, Journaled};
    use serde_json::{json, Value};

    /// A reported attempt `n` whose tester exited 0 and wrote `verdict`.
    fn attempt(n: u32, verdict: Value) -> Facts {
        let outcome = verdict["verdict"].clone();
        serde_json::from_value(json!({
            "n": n, "protocol": 2, "tester": "ok", "tester_cause": "", "plan_saved": true, "acked": true,
            "finish_cause": "finish did not report a result (exit 23)", "doc": "valid", "rule": [], "required": [],
            "prepare_failure": null, "cleanup": null, "judged": {"verdict": verdict, "outcome": outcome, "problems": []},
            "outcome": outcome, "receipt": null,
        }))
        .unwrap()
    }
    fn check(expect: &str, result: &str) -> Value {
        json!({"expect": expect, "observed": "seen", "result": result, "proof": ["cart.png"]})
    }
    fn journal(collected: Option<(Collected, Option<String>)>, legacy: Option<Collected>) -> Journaled {
        Journaled { confirmed: false, settled: None, handed_over: false, checkout: true, collected, legacy }
    }
    fn files(names: &[&str]) -> Collected {
        Collected { files: names.iter().map(|s| (*s).to_owned()).collect(), ..Default::default() }
    }
    fn decided(attempts: &[Facts], j: Journaled) -> Value {
        let input = fallback_input(attempts, j, "main", "Could not finish the remaining run steps: gone".into()).unwrap();
        decide(attempts, input.judged.unwrap(), "main", &input.notes, input.uncollected.as_deref()).judged
    }
    fn pass() -> Facts {
        attempt(1, json!({"verdict": "PASS", "summary": "", "checks": [check("cart", "pass")], "proof": ["cart.png"]}))
    }

    #[test]
    fn confirmed_gate_investigates_export_and_preserves_evidence_after_takeover() {
        let mut export = check("export", "fail");
        export["focus"] = true.into();
        let first = attempt(1, json!({"verdict":"FAIL", "checks":[export], "proof":["cart.png"]}));
        assert_eq!(super::review_claims(Some(&first.judged), true).len(), 1);
        assert!(super::review_claims(Some(&first.judged), false).is_empty());
        for (result, same, expected) in [("pass", false, "FAIL"), ("fail", true, "BLOCKED"), ("fail", false, "BLOCKED"), ("blocked", false, "BLOCKED")] {
            let mut answer = check("export", result);
            answer["same"] = same.into();
            let second = attempt(3, json!({"verdict":"FAIL","checks":[answer],"proof":["cart.png"]}));
            let runs = [first.clone(), second];
            let mut journal = journal(Some((files(&["cart.png"]), None)), None);
            journal.confirmed = true;
            let mut j = decided(&runs, journal);
            super::classify_for_gate(&mut j, &runs);
            assert_eq!(j["outcome"], expected, "{j}");
            assert_eq!(j["decision"]["confirmed"] == true, result == "pass");
            assert_eq!(j["verdict"]["checks"][0]["pre_existing"].is_string(), same);
        }
        let mut journal = journal(Some((files(&["cart.png"]), None)), None);
        journal.confirmed = true;
        let j = decided(&[first], journal);
        assert_eq!(j["outcome"], "BLOCKED");
        assert!(j["verdict"]["checks"][0]["observed"].as_str().unwrap().contains("inconclusive"));
    }

    #[test]
    fn confirmed_gate_keeps_a_reproduced_new_feature_failure_and_does_not_retry_credits() {
        let mut direct = check("checkout", "fail");
        direct["change_failure"] = "the changed total is off by one".into();
        let first = attempt(1, json!({"verdict":"FAIL", "checks":[direct], "proof":["cart.png"]}));
        assert!(super::review_claims(Some(&first.judged), true).is_empty());
        let mut j = decided(std::slice::from_ref(&first), journal(Some((files(&["cart.png"]), None)), None));
        super::classify_for_gate(&mut j, &[first]);
        assert_eq!(j["decision"]["confirmed"], true);
        let mut blocked = json!({"outcome":"BLOCKED","verdict":{"checks":[check("load","blocked")]}});
        assert!(super::retry_copy(Some(&blocked)));
        blocked["access"] = json!([{"withheld":true}]);
        assert!(!super::retry_copy(Some(&blocked)));
        assert!(!super::retry_copy(None));
        let mut stopped = pass();
        stopped.tester = "abnormal".into();
        stopped.tester_cause = "exit 1: the tester's account is out of credits or over its usage limit".into();
        let mut j = json!({"decision":{"row":"D-5"}});
        super::classify_for_gate(&mut j, &[stopped]);
        assert!(j["decision"]["headline"].as_str().unwrap().contains("credits"));
    }

    #[test]
    fn files_of_this_worker_and_of_an_older_one() {
        let j = fallback_input(&[pass()], journal(Some((files(&["cart.png"]), None)), None), "main", "note".into()).unwrap();
        assert_eq!((j.col.files.as_slice(), j.uncollected, j.notes.as_slice()), (&["cart.png".to_owned()][..], None, &["note".to_owned()][..]));
        let j = fallback_input(&[pass()], journal(None, Some(files(&["old.png"]))), "main", "note".into()).unwrap();
        assert_eq!(j.col.files, ["old.png"]);
        let j = fallback_input(&[pass()], journal(None, None), "main", "note".into()).unwrap();
        assert_eq!((j.uncollected.as_deref(), j.notes.len()), (Some("note"), 0), "D-10a: the reason is said once");
        let mut unreported = pass();
        unreported.acked = false;
        assert!(fallback_input(&[unreported], journal(None, None), "main", "note".into()).is_none(), "no reported finish: the job fails");
    }

    #[test]
    fn single_test() {
        let j = decided(&[pass()], journal(Some((files(&["cart.png"]), None)), None));
        assert_eq!((j["outcome"].as_str(), j["decision"]["row"].as_str()), (Some("PASS"), Some("D-14")));
        let j = decided(&[pass()], journal(None, None));
        assert_eq!((j["outcome"].as_str(), j["decision"]["row"].as_str()), (Some("BLOCKED"), Some("D-10a")));
        assert_eq!(j["decision"]["lines"], json!(["Could not finish the remaining run steps: gone"]));
    }

    #[test]
    fn c_0_claim_of_a_test_that_does_not_count_is_not_compared() {
        let mut claim = check("footer", "fail");
        claim["pre_existing"] = "same on main".into();
        let mut first = attempt(1, json!({"verdict": "PASS", "summary": "", "checks": [check("cart", "pass"), claim], "proof": ["cart.png"]}));
        first.tester = "abnormal".into();
        first.tester_cause = "exit 17".into();
        let j = decided(&[first], journal(Some((files(&["cart.png"]), None)), None));
        assert_eq!((j["outcome"].as_str(), j["decision"]["row"].as_str()), (Some("BLOCKED"), Some("D-5")), "{j:#}");
        assert_eq!(j["verdict"]["checks"][1]["pre_existing"], "same on main", "the claim stays as the tester wrote it");
    }

    #[test]
    fn counted_retest_is_merged() {
        let mut gap = check("cart", "blocked");
        gap["fix"] = "seed the cart".into();
        let first = attempt(1, json!({"verdict": "BLOCKED", "summary": "", "checks": [gap], "proof": []}));
        let second = attempt(2, json!({"verdict": "PASS", "summary": "", "checks": [check("cart", "pass")], "proof": ["cart.png"]}));
        let j = decided(&[first, second], journal(Some((files(&["cart.png"]), None)), None));
        assert_eq!((j["outcome"].as_str(), j["decision"]["row"].as_str()), (Some("PASS"), Some("D-14")), "{j:#}");
    }

    #[test]
    fn uncounted_retest_adds_only_its_failures() {
        let mut gap = check("cart", "blocked");
        gap["fix"] = "seed the cart".into();
        let first = attempt(1, json!({"verdict": "BLOCKED", "summary": "", "checks": [gap], "proof": []}));
        let mut second = attempt(2, json!({"verdict": "FAIL", "summary": "", "checks": [check("total", "fail"), check("cart", "pass")], "proof": ["cart.png"]}));
        second.tester = "abnormal".into();
        second.tester_cause = "exit 5".into();
        let j = decided(&[first, second], journal(Some((files(&["cart.png"]), None)), None));
        assert_eq!((j["outcome"].as_str(), j["decision"]["row"].as_str()), (Some("FAIL"), Some("D-1")), "{j:#}");
        assert_eq!(j["verdict"]["checks"].as_array().unwrap().len(), 2, "the first test's row and the second test's failure");
    }

    #[test]
    fn tester_exit_cause_names_the_accounts_limit_or_sign_in() {
        use super::tester_exit_cause;
        let usage = r#"{"type":"turn.completed","usage":{"input_tokens":1}}"#;
        let credits = format!("{{\"type\":\"thread.started\"}}\n{{\"type\":\"turn.failed\",\"error\":{{\"message\":\"Your workspace is out of credits.\"}}}}\n{usage}");
        assert_eq!(tester_exit_cause(Some(1), &credits), "exit 1: the tester's account is out of credits or over its usage limit (Your workspace is out of credits.)");
        let expired = r#"{"type":"error","message":"unexpected status 401 Unauthorized: refresh token expired"}"#;
        assert_eq!(tester_exit_cause(Some(1), expired), "exit 1: the tester's account sign-in was rejected or has expired (unexpected status 401 Unauthorized: refresh token expired)");
        assert_eq!(tester_exit_cause(Some(2), "Error: cannot find module x"), "exit 2: Error: cannot find module x");
        assert_eq!(tester_exit_cause(Some(1), &format!("{usage}\n")), "exit 1");
        assert_eq!(tester_exit_cause(None, ""), "exit null");
    }

    #[test]
    fn tester_effort_uses_low_for_small_clean_prs_only() {
        use super::tester_effort;
        assert_eq!(tester_effort(Some(600), false), "low");
        assert_eq!(tester_effort(Some(4096), false), "low");
        assert_eq!(tester_effort(Some(4097), false), "medium");
        assert_eq!(tester_effort(None, false), "medium");
        assert_eq!(tester_effort(Some(600), true), "medium");
    }

    #[test]
    fn pre_triage_bypasses_ui_and_recipe_files_and_parses_fail_open() {
        use super::{has_obvious_ui_or_recipe_file, parse_triage_decision, PreTriageSkip};

        assert!(has_obvious_ui_or_recipe_file(&["web/src/App.tsx".into()]));
        assert!(has_obvious_ui_or_recipe_file(&["styles/main.css".into()]));
        assert!(has_obvious_ui_or_recipe_file(&["public/logo.png".into()]));
        assert!(has_obvious_ui_or_recipe_file(&[".gespann/verify.yml".into()]));
        assert!(has_obvious_ui_or_recipe_file(&["Bitkit/Views/Home.swift".into()]));
        assert!(!has_obvious_ui_or_recipe_file(&[
            "ops/restart-dev-db.sh".into(),
            "core/src/worker.rs".into(),
            "scripts/bench/ports.ts".into(),
        ]));

        assert_eq!(
            parse_triage_decision(r#"{"decision":"skip","goal":"Restart dev DB","summary":"Ops script only; CI covers it."}"#),
            Some(PreTriageSkip { goal: "Restart dev DB".into(), summary: "Ops script only; CI covers it.".into() })
        );
        assert_eq!(
            parse_triage_decision("```json\n{\"decision\":\"skip\",\"goal\":\"Bump deps\",\"summary\":\"Internal lockfile update.\"}\n```"),
            Some(PreTriageSkip { goal: "Bump deps".into(), summary: "Internal lockfile update.".into() })
        );
        assert_eq!(parse_triage_decision(r#"{"decision":"test","goal":"Changes checkout API"}"#), None);
        assert_eq!(parse_triage_decision(r#"{"decision":"skip","goal":"Empty summary","summary":"   "}"#), None);
        assert_eq!(parse_triage_decision("not json at all"), None);
    }
}
