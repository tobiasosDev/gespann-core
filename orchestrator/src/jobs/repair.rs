//! Repair: Codex adds what the copy lacked to the recipe and scripts, or sets up data only this PR's
//! test needs for this run alone (a data script the second attempt's `prepare --data` runs).

use std::time::Duration;

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::boxes::{add_prompt_env, agent_for, agent_step, js_code, recipe_check, save_bundle_if, startup_recipe_check, write_prompt, Sbx};
use super::run::gespann_ids;
use super::setup::{check_copy, tear_down};
use super::{cut, tail, Cx};
use crate::db::{opt_text, text, Project, Run};
use crate::sandbox::scripts::q;
use crate::sandbox::CommandResult;

async fn checkout(cx: &Cx<'_>, b: &Sbx, sha: &str) -> Result<CommandResult> {
    cx.sb().exec(&b.id, &format!("cd {} && git checkout --quiet --force --detach {sha} && git clean -fdq 2>&1", b.repo), 120).await
}

/// How long the agent may work on a repair.
const REPAIR_LIMIT: Duration = Duration::from_secs(20 * 60);
/// File name of the suggested unified diff when a repair fixes a repository recipe for one run.
pub(crate) const RECIPE_PATCH: &str = "recipe-patch.diff";
/// Cap suggested recipe patches so a runaway generated file cannot bloat run storage or PR comments.
const MAX_PATCH_BYTES: usize = 256 * 1024;

/// What a repair left for the second attempt.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Fixed {
    /// The data script the second attempt's `prepare --data` runs; none when only the recipe changed.
    pub data: Option<String>,
    /// The recipe changed and is to be kept for the project: `keep_fixed` checks it on the base branch
    /// and saves it once the second test is done, off the path to the PR's result.
    pub keep: bool,
    /// The project's recipe version (`bundle`) the repair started from: the fix is kept only while it is
    /// still the project's, so it never replaces a fix another run saved in the meantime.
    pub base: i64,
    /// Unified diff rooted at `.gespann/` when the repair fixed a repository recipe for this run only.
    pub patch: Option<String>,
}

/// A blocked check that needs data only this PR's test needs (`"gap": "data"`), not a recipe change.
pub(crate) fn is_data_gap(g: &Value) -> bool {
    g["gap"] == "data"
}

/// The recipe serves every later PR, so it is checked without Codex on the base branch before it is
/// kept (`keep_fixed`, after the second test: the PR's result does not wait for it). Data only this PR's
/// test needs goes into a script for this run instead, and the recipe is checked only when the repair
/// changed it too. When anything fails, the previous recipe comes back, so a bad fix never breaks later runs.
/// Leaves the checkout at the PR merge. Every step that changes the sandbox runs once: after a
/// takeover in the second attempt, none of them may touch its copy or checkout again.
pub(crate) async fn repair(cx: &Cx<'_>, p: &Project, run: &Run, b: &Sbx, gaps: &[Value], startup: Option<&str>, from_repo: bool) -> Result<Option<Fixed>> {
    let sb = cx.sb();
    let backup = format!("{}/project.before-repair", b.gespann);
    let backup = &backup;
    // Kept: after a takeover HEAD may be the base branch the fixed recipe was checked on.
    let merged: String = cx
        .jr
        .step("repair.merged", || async move {
            let r = sb.exec(&b.id, &format!("cd {} && git rev-parse HEAD", q(&b.repo)), 30).await?;
            if r.timed_out || r.exit_code != Some(0) {
                bail!("git could not read HEAD");
            }
            Ok(r.stdout.trim().to_string())
        })
        .await?;
    anyhow::ensure!(merged.len() == 40 && merged.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)), "could not read the merged checkout");
    let mut saved = false;
    let fixed = match fix(cx, p, run, b, gaps, startup, backup, from_repo, &mut saved).await {
        Ok(f) => f,
        Err(e) => {
            cx.log(&format!("✗ could not fix the copy: {e:#}. The result of the first test stands."));
            undo(cx, b, backup, saved).await?;
            return Ok(None);
        }
    };
    // Takeovers replay the recorded decision without altering a running retest's checkout.
    let restored: std::result::Result<(), String> = cx
        .jr
        .step("repair.checkout.verified", || async {
            let result = async {
                if cx.jr.step_done("a2.reset")? {
                    bail!("the retest already started without a verified checkout");
                }
                let cmd = format!("cd {} && git checkout --quiet --force --detach {merged} && git clean -fdq && git rev-parse HEAD", q(&b.repo));
                let r = sb.exec(&b.id, &cmd, 120).await.context("could not run git in the sandbox")?;
                if r.timed_out {
                    bail!("git timed out");
                }
                if r.exit_code != Some(0) {
                    bail!("git failed (exit {}): {}", js_code(r.exit_code), tail(&format!("{} {}", r.stdout, r.stderr), 300));
                }
                if r.stdout.trim() != merged {
                    bail!("HEAD did not match the tested merge");
                }
                Ok(())
            }
            .await;
            Ok(result.map_err(|e: anyhow::Error| format!("{e:#}")))
        })
        .await?;
    if let Err(reason) = restored {
        cx.log(&format!("✗ could not restore the merged checkout for the retest: {reason}. The result of the first test stands."));
        return Ok(None);
    }
    Ok(Some(fixed))
}

async fn undo(cx: &Cx<'_>, b: &Sbx, backup: &str, restore: bool) -> Result<()> {
    let _ = tear_down(cx, b, "repair.undo.teardown", None).await;
    if restore && !cx.ctx.db.slot_needs_teardown(b.slot.id, &b.id)? {
        let _ = cx
            .jr
            .step("repair.restore", || async move {
                let _ = cx.sb().exec(&b.id, &format!("rm -rf {} && cp -a {backup} {}", b.project, b.project), 120).await;
                Ok(())
            })
            .await;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn fix(cx: &Cx<'_>, p: &Project, run: &Run, b: &Sbx, gaps: &[Value], startup: Option<&str>, backup: &str, from_repo: bool, saved: &mut bool) -> Result<Fixed> {
    let (db, sb) = (&cx.ctx.db, cx.sb());
    let data_dir = data_dir(b);
    let data_dir = &data_dir;
    let wants_data = gaps.iter().any(is_data_gap);
    let wants_setup = startup.is_some() || gaps.iter().any(|g| !is_data_gap(g));
    cx.jr
        .step("repair.backup", || async move {
            let save = sb.exec(&b.id, &format!("rm -rf {backup}.tmp && cp -a {} {backup}.tmp && rm -rf {backup} && mv {backup}.tmp {backup} 2>&1", b.project), 120).await?;
            if save.exit_code != Some(0) {
                bail!("could not back up the recipe: {}", tail(&save.stdout, 300));
            }
            // A data script of an earlier run in this sandbox never reaches this one.
            let clear = sb.exec(&b.id, &format!("rm -rf {data_dir} && mkdir -p {data_dir} 2>&1"), 60).await?;
            if clear.exit_code != Some(0) {
                bail!("could not clear {data_dir}: {}", tail(&clear.stdout, 300));
            }
            Ok(())
        })
        .await?;
    *saved = true;
    // From here on the agent changes this sandbox's recipe: until a fix is kept, it is no saved one, and a
    // job that takes the sandbox over after this run was cut off takes the project's recipe over again.
    // Kept with the step: the version this repair started from.
    let base: i64 = cx
        .jr
        .step("repair.dirty", || async move {
            let base = db.slot(b.slot.id)?.map_or(b.slot.bundle, |s| s.bundle);
            db.set_slot_bundle(b.slot.id, 0)?;
            Ok(base)
        })
        .await?;
    let prompt_file = format!("{}/repair-prompt.txt", b.gespann);
    let last_file = format!("{}/repair-last.txt", b.gespann);
    let (prompt_file, last_file) = (&prompt_file, &last_file);
    cx.jr
        .step("repair.prompt", || async move {
            sb.exec(&b.id, &format!("rm -f {last_file}"), 30).await?;
            let gaps: Vec<Value> = gaps
                .iter()
                .map(|g| json!({ "expect": g["expect"].as_str().unwrap_or(""), "observed": g["observed"].as_str().unwrap_or(""), "fix": g["fix"].as_str().unwrap_or(""), "gap": if is_data_gap(g) { "data" } else { "setup" } }))
                .collect();
            let mut input = json!({ "repo": p.repo, "repoDir": b.repo, "projectDir": b.project, "gaps": gaps });
            if let Some(reason) = startup {
                // The worker supplies the path, never a path from a recipe or a failed command.
                let log = format!("{}/runs/{}/work/run.log", b.gespann, gespann_ids(run).0);
                input["startup"] = json!({ "reason": reason, "log": log });
                input["base"] = json!(run.base);
            }
            if wants_data {
                input["dataDir"] = json!(data_dir);
                input["base"] = json!(run.base);
            }
            if from_repo {
                input["fromRepo"] = json!(true);
            }
            add_prompt_env(cx, p, &mut input);
            write_prompt(cx, b, "repair", &input, prompt_file).await
        })
        .await?;
    let agent = agent_for(cx, p).await?;
    let name = agent.provider.agent_name();
    cx.note("repair.log.codex", &format!("{name} fixes the copy")).await;
    let cancelled = || cx.stopped();
    // Medium effort and 20 minutes: a repair adds one missing part and proves it with prepare and an HTTP
    // or data check; the tester then walks through the fixed copy in the same run.
    let limit = cx.within_job("repair.codex", REPAIR_LIMIT).await?;
    let r = agent_step(
        cx,
        b,
        p.owner_id,
        &agent,
        "repair.signin",
        "repair.codex",
        [prompt_file, last_file, &format!("{}/repair.jsonl", b.gespann)],
        "medium",
        crate::journal::Long { timeout: limit, cancelled: &cancelled, on_tick: None, done: None },
    )
    .await?;
    // Codex may have left its own copy up; it may also have touched the checkout.
    tear_down(cx, b, "repair.teardown", None).await?;
    if cx.stopped() {
        bail!("cancelled");
    }
    if r.timed_out || r.exit_code != Some(0) {
        bail!("{}", if r.timed_out { format!("the fix took longer than {} minutes", REPAIR_LIMIT.as_secs() / 60) } else { format!("{name} exited {}: {}", js_code(r.exit_code), tail(&r.tail, 500)) });
    }
    let last = sb.read_file(&b.id, last_file).await?.unwrap_or_default().trim().to_string();
    if !last.is_empty() {
        cx.log(&format!("{name}: {}", cut(&cx.public(&last), 2000)));
    }
    if last.get(..7).is_some_and(|s| s.eq_ignore_ascii_case("cannot:")) {
        bail!("the copy cannot provide it");
    }
    // Read once, before any checkout: whether a data script is there and whether the recipe changed.
    let found: Found = cx
        .jr
        .step("repair.found", || async move {
            let data = sb.exec(&b.id, &format!("test -s {data_dir}/data.sh && test -s {data_dir}/data.json"), 30).await?.exit_code == Some(0);
            let diff = sb.exec(&b.id, &format!("diff -rq -x NOTES.md {backup} {} >/dev/null 2>&1", b.project), 60).await?;
            if startup.is_some() && (diff.timed_out || !matches!(diff.exit_code, Some(0 | 1))) {
                bail!("could not compare the startup fix with the original recipe");
            }
            let changed = diff.exit_code != Some(0);
            Ok(Found { data, changed })
        })
        .await?;
    // A repair for data only leaves the recipe as it was: it serves every later PR. Restored whatever the
    // agent touched (contents, modes, files it added), so the second attempt runs the project's recipe.
    if !wants_setup {
        cx.jr
            .step("repair.keep_recipe", || async move {
                let back = sb.exec(&b.id, &format!("rm -rf {} && cp -a {backup} {} 2>&1", b.project, b.project), 120).await?;
                if back.exit_code != Some(0) {
                    bail!("could not put the recipe back: {}", tail(&back.stdout, 300));
                }
                Ok(())
            })
            .await?;
        if found.changed {
            cx.log(&format!("{name} changed the recipe; only data for this run was asked for, so the change is discarded"));
        }
    }
    let data = (wants_data && found.data).then(|| format!("{data_dir}/data.sh"));
    if wants_data && data.is_none() {
        if !wants_setup {
            bail!("{name} wrote no data script ({data_dir}/data.sh and data.json)");
        }
        cx.log(&format!("✗ {name} wrote no data script; the checks that needed data stay blocked unless the recipe change covers them"));
    }
    // With a setup gap the recipe is always checked and kept, also when only a file mode changed.
    if !wants_setup && data.is_some() {
        cx.log("the data for this test is set up for this run only; the recipe is unchanged; the test runs again");
        return Ok(Fixed { data, keep: false, base, patch: None });
    }
    if startup.is_some() {
        if !found.changed {
            bail!("{name} made no startup fix");
        }
        cx.jr.step("repair.startup.check", || async {
            startup_recipe_check(cx, b, &format!("{backup}/verify.yml")).await
        }).await?;
    } else {
        recipe_check(cx, b, &b.recipe).await?;
    }
    // A recipe from `.gespann/` in the repository changes through PRs only: never saved to the project DB.
    // Instead, capture the unified diff rooted at `.gespann/` as a suggested patch (`recipe-patch.diff`) and
    // run the second attempt on the repaired copy for this run only.
    if from_repo {
        let patch: Option<String> = if found.changed {
            cx.jr
                .step("repair.patch", || async move {
                    let r = sb.exec(&b.id, &format!("git diff --no-index -- {} {}", q(backup), q(&b.project)), 60).await?;
                    // `git diff --no-index` exits 1 when differences are found, 0 when identical.
                    if r.timed_out || !matches!(r.exit_code, Some(0 | 1)) {
                        return Ok(None);
                    }
                    let rewritten = rewrite_recipe_patch(&r.stdout, backup, &b.project);
                    if rewritten.trim().is_empty() || rewritten.len() > MAX_PATCH_BYTES {
                        return Ok(None);
                    }
                    if patch_has_credential(cx, &rewritten) {
                        cx.log(&format!("omitted {RECIPE_PATCH}: the recipe diff contained a credential"));
                        return Ok(None);
                    }
                    Ok(Some(rewritten))
                })
                .await?
        } else {
            None
        };
        if patch.is_some() {
            cx.note("repair.repo.patch", "the copy is fixed for this run only; the recipe comes from .gespann/ in the repository, so the diff is saved as recipe-patch.diff for a PR; the test runs again").await;
        } else {
            cx.note("repair.repo.local", "the copy is fixed for this run only; the recipe comes from .gespann/ in the repository and is not saved for the project; the test runs again").await;
        }
        return Ok(Fixed { data, keep: false, base, patch });
    }
    // A fix made while a PR from a fork ran next to it is that PR's to influence: it serves this run and
    // is deleted with the run's sandbox, never kept for the project.
    if run.fork {
        cx.note("repair.local", "the copy is fixed for this run only: a fix made while testing a PR from a fork is never kept for the project; the test runs again").await;
        return Ok(Fixed { data, keep: false, base, patch: None });
    }
    // The fix as it is now, apart from the copy the tests run on: what is checked on the base branch and
    // kept later is exactly this, whatever runs in the sandbox until then.
    let snap = candidate_dir(b);
    let snap = &snap;
    cx.jr
        .step("repair.snapshot", || async move {
            let r = sb.exec(&b.id, &format!("rm -rf {snap} && mkdir -p {snap} && cp -a {} {snap}/project 2>&1", b.project), 120).await?;
            if r.exit_code != Some(0) {
                bail!("could not keep the fixed recipe apart: {}", tail(&r.stdout, 300));
            }
            Ok(())
        })
        .await?;
    cx.log(&format!("the copy is fixed; the test runs again, then the fixed recipe is checked on {} before it is kept", run.base_ref));
    Ok(Fixed { data, keep: true, base, patch: None })
}

/// Where the repair keeps its fixed recipe (`<dir>/project`) until `keep_fixed` checks and saves it.
fn candidate_dir(b: &Sbx) -> String {
    format!("{}/project.repaired", b.gespann)
}

/// After the second test and the report: the fixed recipe (as `repair` kept it apart) has to work for
/// every PR, so it runs on the base branch without Codex before it becomes the project's. It becomes the
/// project's only while the project's recipe is still the one the repair started from (`Fixed::base`): a
/// newer one, saved by another run meanwhile, is never replaced, also not by this job resumed after a
/// takeover. When the check fails, the recipe from before the repair comes back, also in this sandbox;
/// the second test's result stands either way: it ran on this PR. No lock is held while it checks.
pub(crate) async fn keep_fixed(cx: &Cx<'_>, p: &Project, run: &Run, b: &Sbx, base: i64) -> Result<()> {
    let (db, sb) = (&cx.ctx.db, cx.sb());
    let backup = format!("{}/project.before-repair", b.gespann);
    let backup = &backup;
    let snap = candidate_dir(b);
    let snap = &snap;
    let checked = async {
        cx.jr
            .step("repair.base", || async move {
                let co = checkout(cx, b, &run.base).await?;
                if co.exit_code != Some(0) {
                    bail!("checkout of {} failed: {}", run.base_ref, tail(&co.stdout, 300));
                }
                // The check runs the fix as the repair left it.
                let back = sb.exec(&b.id, &format!("rm -rf {} && cp -a {snap}/project {} 2>&1", b.project, b.project), 120).await?;
                if back.exit_code != Some(0) {
                    bail!("could not take the fixed recipe back: {}", tail(&back.stdout, 300));
                }
                Ok(())
            })
            .await?;
        cx.log(&format!("the fixed recipe has to work for every PR: checking it on {}", run.base_ref));
        check_copy(cx, b, "repair.check", true, run.fork).await?;
        // The project's other sandboxes take the fixed recipe over before their next job.
        cx.jr
            .step("repair.save", || async move {
                let recipe = sb.read_file(&b.id, &format!("{snap}/project/verify.yml")).await?.unwrap_or_default();
                if cx.public(&recipe) != recipe || recipe.contains("PRIVATE KEY-----") {
                    bail!("the repaired recipe contained a credential and cannot be kept");
                }
                let notes = sb.read_file(&b.id, &format!("{snap}/project/NOTES.md")).await?.map(|s| cx.public(&s));
                let _one = cx.ctx.locks.lock("publishing", p.id).await;
                // The recipe and notes are saved before the staged copy goes (`save_bundle_if`).
                save_bundle_if(cx, p, b, snap, base, || db.update_project(p.id, &[("recipe", text(recipe)), ("notes", opt_text(notes))])).await
            })
            .await
    }
    .await;
    match checked {
        Ok(true) => cx.log(&format!("the fixed recipe works on {} too and is kept for the project", run.base_ref)),
        Ok(false) => cx.log("the fixed recipe is not kept: another run saved a newer recipe for the project meanwhile, and the next run takes that one. This run's result stands."),
        Err(e) => {
            cx.log(&format!("✗ the fixed recipe is not kept for the project: {e:#}. This run's result stands."));
            undo(cx, b, backup, true).await?;
        }
    }
    Ok(())
}

#[derive(Debug, Serialize, Deserialize)]
struct Found {
    data: bool,
    changed: bool,
}

/// Where the repair writes this run's data script and its list of states.
fn data_dir(b: &Sbx) -> String {
    format!("{}/run-data", b.gespann)
}

/// True when a unified recipe diff contains a credential or private-key material on either side of any hunk.
/// Diff markers (`-`, `+`, ` `) are stripped from hunk lines so deleted or modified multi-line PEM keys and
/// secrets cannot evade detection.
pub(crate) fn patch_has_credential(cx: &Cx<'_>, patch: &str) -> bool {
    patch_has_credential_with(patch, |s| cx.public(s))
}

fn patch_has_credential_with(patch: &str, redact: impl Fn(&str) -> String) -> bool {
    if redact(patch) != patch {
        return true;
    }
    let mut old_side = String::with_capacity(patch.len());
    let mut new_side = String::with_capacity(patch.len());
    let mut stripped = String::with_capacity(patch.len());
    let mut in_header = false;
    for line in patch.split_inclusive('\n') {
        if line.starts_with("diff --git ") {
            in_header = true;
            continue;
        }
        if line.starts_with("@@ ") {
            in_header = false;
            continue;
        }
        if in_header || line.starts_with("\\ No newline") {
            continue;
        }
        if let Some(rest) = line.strip_prefix('-') {
            old_side.push_str(rest);
            stripped.push_str(rest);
        } else if let Some(rest) = line.strip_prefix('+') {
            new_side.push_str(rest);
            stripped.push_str(rest);
        } else if let Some(rest) = line.strip_prefix(' ') {
            old_side.push_str(rest);
            new_side.push_str(rest);
            stripped.push_str(rest);
        } else {
            old_side.push_str(line);
            new_side.push_str(line);
            stripped.push_str(line);
        }
    }
    if redact(&old_side) != old_side || redact(&new_side) != new_side || redact(&stripped) != stripped {
        return true;
    }
    // A partial unified-diff hunk (or `@@` context header) may show only one PEM boundary.
    patch.contains("PRIVATE KEY-----") || stripped.contains("PRIVATE KEY-----")
}

/// Rewrites `git diff --no-index -- <backup> <project>` header paths so the diff applies cleanly to `.gespann/`.
pub(crate) fn rewrite_recipe_patch(raw: &str, backup: &str, project: &str) -> String {
    let old_prefix = format!("{}/", backup.trim_matches('/'));
    let new_prefix = format!("{}/", project.trim_matches('/'));
    let mut out = String::with_capacity(raw.len());
    for line in raw.split_inclusive('\n') {
        let is_header = line.starts_with("diff --git ")
            || line.starts_with("--- ")
            || line.starts_with("+++ ")
            || line.starts_with("rename from ")
            || line.starts_with("rename to ")
            || line.starts_with("copy from ")
            || line.starts_with("copy to ");
        if is_header {
            out.push_str(&line.replace(&old_prefix, ".gespann/").replace(&new_prefix, ".gespann/"));
        } else {
            out.push_str(line);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_gap_marked_data_is_a_data_gap() {
        assert!(is_data_gap(&json!({"result": "blocked", "fix": "an order placed under last year's tax rule", "gap": "data"})));
        assert!(!is_data_gap(&json!({"result": "blocked", "fix": "build apps/landing", "gap": "setup"})));
        assert!(!is_data_gap(&json!({"result": "blocked", "fix": "build apps/landing"})));
    }

    #[test]
    fn rewrites_no_index_diff_headers_to_dot_gespann() {
        let raw = "\
diff --git a/sb/gespann/project.before-repair/verify.yml b/sb/gespann/repo-recipe/verify.yml
index 1111111..2222222 100644
--- a/sb/gespann/project.before-repair/verify.yml
+++ b/sb/gespann/repo-recipe/verify.yml
@@ -1 +1,2 @@
 name: demo
+fake: /sb/gespann/repo-recipe/should-not-touch-body
diff --git a/sb/gespann/repo-recipe/fake.sh b/sb/gespann/repo-recipe/fake.sh
new file mode 100755
--- /dev/null
+++ b/sb/gespann/repo-recipe/fake.sh
@@ -0,0 +1 @@
+#!/bin/sh
";
        let got = rewrite_recipe_patch(raw, "/sb/gespann/project.before-repair", "/sb/gespann/repo-recipe");
        assert!(got.contains("diff --git a/.gespann/verify.yml b/.gespann/verify.yml\n"));
        assert!(got.contains("--- a/.gespann/verify.yml\n"));
        assert!(got.contains("+++ b/.gespann/verify.yml\n"));
        assert!(got.contains("diff --git a/.gespann/fake.sh b/.gespann/fake.sh\n"));
        assert!(got.contains("+++ b/.gespann/fake.sh\n"));
        assert!(got.contains("+fake: /sb/gespann/repo-recipe/should-not-touch-body\n"));
    }

    #[test]
    fn patch_has_credential_catches_deleted_added_and_truncated_pem_keys() {
        let out = crate::output::Output::new(vec!["line-one\nline-two-secret".into()], None);
        let redact = |s: &str| out.text(s);
        let begin = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
        let end = ["-----END", "PRIVATE KEY-----"].join(" ");
        let deleted_pem = format!(
            "diff --git a/.gespann/key.pem b/.gespann/key.pem\n--- a/.gespann/key.pem\n+++ /dev/null\n@@ -1,3 +0,0 @@\n-{begin}\n-MIIEfixtureBody0123456789\n-{end}\n"
        );
        assert!(patch_has_credential_with(&deleted_pem, redact), "deleted PEM with `-` markers must be caught");

        // Deleted SQL comment lines (`-- `) start with `--- ` in unified diffs and must never be skipped as file headers.
        let deleted_sql_comment_pem = format!(
            "diff --git a/.gespann/seed.sql b/.gespann/seed.sql\n--- a/.gespann/seed.sql\n+++ /dev/null\n@@ -1,3 +0,0 @@\n--- {begin}\n--- MIIEfixtureBody0123456789\n--- {end}\n"
        );
        assert!(patch_has_credential_with(&deleted_sql_comment_pem, redact), "deleted SQL-commented PEM (`--- `) must be caught");

        let truncated_pem = format!(
            "diff --git a/.gespann/verify.yml b/.gespann/verify.yml\n--- a/.gespann/verify.yml\n+++ b/.gespann/verify.yml\n@@ -1,3 +1,3 @@\n {begin}\n-MIIEold0123\n+MIIEnew4567\n"
        );
        assert!(patch_has_credential_with(&truncated_pem, redact), "partial PEM hunk without END marker must be caught");

        let deleted_multiline = "\
diff --git a/.gespann/seed.sh b/.gespann/seed.sh
--- a/.gespann/seed.sh
+++ b/.gespann/seed.sh
@@ -1,2 +0,0 @@
-line-one
-line-two-secret
";
        assert!(patch_has_credential_with(deleted_multiline, redact), "deleted multi-line secret must be caught");

        let clean = "\
diff --git a/.gespann/verify.yml b/.gespann/verify.yml
--- a/.gespann/verify.yml
+++ b/.gespann/verify.yml
@@ -1 +1,2 @@
 version: 1
+fake: true
";
        assert!(!patch_has_credential_with(clean, redact), "clean recipe diff must pass");
    }
}
