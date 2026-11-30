//! Repair: Codex adds what the copy lacked to the recipe and scripts, or sets up data only this PR's
//! test needs for this run alone (a data script the second attempt's `prepare --data` runs).

use std::time::Duration;

use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::boxes::{agent_for, agent_exec, js_code, long, recipe_check, save_bundle, write_prompt, Sbx};
use super::setup::{check_copy, tear_down};
use super::{cut, tail, Cx};
use crate::codex::with_agent_for;
use crate::db::{opt_text, text, Project, Run};
use crate::sandbox::CommandResult;

async fn checkout(cx: &Cx<'_>, b: &Sbx, sha: &str) -> Result<CommandResult> {
    cx.sb().exec(&b.id, &format!("cd {} && git checkout --quiet --force --detach {sha} && git clean -fdq 2>&1", b.repo), 120).await
}

/// What a repair left for the second attempt.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Fixed {
    /// The data script the second attempt's `prepare --data` runs; none when only the recipe changed.
    pub data: Option<String>,
}

/// A blocked check that needs data only this PR's test needs (`"gap": "data"`), not a recipe change.
pub(crate) fn is_data_gap(g: &Value) -> bool {
    g["gap"] == "data"
}

/// The recipe serves every later PR, so it is checked without Codex on the base branch before it is
/// kept. Data only this PR's test needs goes into a script for this run instead, and the recipe is
/// checked only when the repair changed it too. When anything fails, the previous recipe comes back, so a bad fix never breaks later runs.
/// Leaves the checkout at the PR merge. Every step that changes the sandbox runs once: after a
/// takeover in the second attempt, none of them may touch its copy or checkout again.
pub(crate) async fn repair(cx: &Cx<'_>, p: &Project, run: &Run, b: &Sbx, gaps: &[Value]) -> Result<Option<Fixed>> {
    let sb = cx.sb();
    let backup = format!("{}/project.before-repair", b.gespann);
    let backup = &backup;
    // Kept: after a takeover HEAD may be the base branch the fixed recipe was checked on.
    let merged: String = cx.jr.step("repair.merged", || async move { Ok(sb.exec(&b.id, &format!("cd {} && git rev-parse HEAD", b.repo), 30).await?.stdout.trim().to_string()) }).await?;
    if merged.len() != 40 || !merged.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) {
        cx.log("✗ could not read the merged checkout; the result of the first test stands");
        return Ok(None);
    }
    let mut saved = false;
    let fixed = fix(cx, p, run, b, gaps, backup, &mut saved).await;
    let ok = match fixed {
        Ok(f) => Some(f),
        Err(e) => {
            cx.log(&format!("✗ could not fix the copy: {e:#}. The result of the first test stands."));
            let _ = tear_down(cx, b, "repair.undo.teardown", None).await;
            if saved {
                let _ = cx
                    .jr
                    .step("repair.restore", || async move {
                        let _ = sb.exec(&b.id, &format!("rm -rf {} && cp -a {backup} {}", b.project, b.project), 120).await;
                        Ok(())
                    })
                    .await;
            }
            None
        }
    };
    // The tester runs on the PR exactly as merged.
    let merged = &merged;
    let _ = cx
        .jr
        .step("repair.checkout", || async move {
            let _ = checkout(cx, b, merged).await;
            Ok(())
        })
        .await;
    Ok(ok)
}

async fn fix(cx: &Cx<'_>, p: &Project, run: &Run, b: &Sbx, gaps: &[Value], backup: &str, saved: &mut bool) -> Result<Fixed> {
    let (db, sb) = (&cx.ctx.db, cx.sb());
    let data_dir = data_dir(b);
    let data_dir = &data_dir;
    let wants_data = gaps.iter().any(is_data_gap);
    let wants_setup = gaps.iter().any(|g| !is_data_gap(g));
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
            if wants_data {
                input["dataDir"] = json!(data_dir);
                input["base"] = json!(run.base);
            }
            if crate::sandbox::Platform::parse(&p.platform) == crate::sandbox::Platform::Macos {
                input["platform"] = json!("macos");
            }
            if let Some(note) = sb.tester_note() {
                input["testerNote"] = json!(note);
            }
            write_prompt(cx, b, "repair", &input, prompt_file).await
        })
        .await?;
    let agent = agent_for(cx, p).await?;
    let name = agent.provider.agent_name();
    cx.note("repair.log.codex", &format!("{name} fixes the copy")).await;
    let cancelled = || cx.stopped();
    let command = agent_exec(b, prompt_file, last_file, &format!("{}/repair.jsonl", b.gespann), &agent, "high");
    let limit = Duration::from_secs(60 * 60);
    let r = with_agent_for(cx.ctx, &cx.jr, "repair.signin", p.owner_id, cx.sb(), &b.id, &agent, limit.as_millis() as i64, "repair.codex", || long(cx, b, "repair.codex", &command, limit, &cancelled)).await?;
    // Codex may have left its own copy up; it may also have touched the checkout.
    tear_down(cx, b, "repair.teardown", None).await?;
    let last = sb.read_file(&b.id, last_file).await?.unwrap_or_default().trim().to_string();
    if !last.is_empty() {
        cx.log(&format!("{name}: {}", cut(&last, 2000)));
    }
    if cx.stopped() {
        bail!("cancelled");
    }
    if last.get(..7).is_some_and(|s| s.eq_ignore_ascii_case("cannot:")) {
        bail!("the copy cannot provide it");
    }
    if r.exit_code != Some(0) {
        bail!("{}", if r.timed_out { "the fix took longer than an hour".to_string() } else { format!("{name} exited {}: {}", js_code(r.exit_code), tail(&r.tail, 500)) });
    }
    // Read once, before any checkout: whether a data script is there and whether the recipe changed.
    let found: Found = cx
        .jr
        .step("repair.found", || async move {
            let data = sb.exec(&b.id, &format!("test -s {data_dir}/data.sh && test -s {data_dir}/data.json"), 30).await?.exit_code == Some(0);
            let changed = sb.exec(&b.id, &format!("diff -rq -x NOTES.md {backup} {} >/dev/null 2>&1", b.project), 60).await?.exit_code != Some(0);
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
        return Ok(Fixed { data });
    }
    let recipe = sb.read_file(&b.id, &b.recipe).await?.unwrap_or_default();
    recipe_check(cx, b, &b.recipe).await?;
    cx.jr
        .step("repair.base", || async move {
            let co = checkout(cx, b, &run.base).await?;
            if co.exit_code != Some(0) {
                bail!("checkout of {} failed: {}", run.base_ref, tail(&co.stdout, 300));
            }
            Ok(())
        })
        .await?;
    cx.log(&format!("the fixed recipe has to work for every PR: checking it on {}", run.base_ref));
    check_copy(cx, b, "repair.check", true, run.fork).await?;
    // A fix made while a PR from a fork ran next to it is that PR's to influence: it serves this run and
    // is deleted with the run's sandbox, never kept for the project.
    if !publishes(run) {
        cx.note("repair.local", "the copy is fixed for this run only: a fix made while testing a PR from a fork is never kept for the project; the test runs again").await;
        return Ok(Fixed { data });
    }
    // The project's other sandboxes take the fixed recipe over before their next job.
    let recipe = &recipe;
    cx.jr
        .step("repair.save", || async move {
            save_bundle(cx, p, b).await?;
            let notes = sb.read_file(&b.id, &format!("{}/NOTES.md", b.project)).await?;
            db.update_project(p.id, &[("recipe", text(recipe.clone())), ("notes", opt_text(notes))])?;
            Ok(())
        })
        .await?;
    cx.log("the copy is fixed; the test runs again");
    Ok(Fixed { data })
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

/// A repair becomes the project's recipe only from a run of a branch of the repository itself.
fn publishes(run: &Run) -> bool {
    !run.fork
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
    fn a_repair_in_a_fork_run_is_never_published() {
        assert!(publishes(&Run::default()));
        assert!(!publishes(&Run { fork: true, ..Default::default() }));
    }
}
