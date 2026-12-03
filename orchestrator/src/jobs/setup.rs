//! Setup: Codex explores the repo once and writes the recipe and scripts for a fast production-near
//! copy; and the check, without Codex, that a recipe brings the copy up and down.

use std::time::Duration;

use anyhow::{anyhow, bail, Result};
use serde::Deserialize;
use serde_json::json;

use super::boxes::{agent_for, agent_exec, ensure_sandbox, fetch_branch, last_json, long, long_prepare, recipe_check, save_bundle, stop_sandbox, with_env, write_prompt, Sbx};
use super::run::repo_recipe;
use super::{cut, tail, Cx};
use crate::codex::with_agent;
use crate::db::{opt_text, text, Project};
use rusqlite::types::Value;
use crate::sandbox::scripts::q;
use crate::sandbox::LongResult;

/// Uses the default branch's committed recipe when it has one, otherwise an agent writes one.
/// `pre` keeps the journal keys apart when a PR run prepares the environment again (`again`).
/// Returns the path of the committed copy, which stays separate from the generated bundle.
pub(crate) async fn setup(cx: &Cx<'_>, p: &Project, pre: &str, again: bool) -> Result<Option<String>> {
    let db = &cx.ctx.db;
    if !again {
        cx.jr.step(&format!("{pre}started"), || async {
            db.update_project(p.id, &[("setup", text("running")), ("setup_error", Value::Null)])?;
            Ok(())
        }).await?;
    }
    let mut b: Option<Sbx> = None;
    let res = run_setup(cx, p, pre, &mut b).await;
    if let Err(e) = &res {
        if !again {
            let _ = db.update_project(p.id, &[("setup", text("failed")), ("setup_error", text(cut(&cx.public(&format!("{e:#}")), 4000)))]);
        } else if let Some(b) = &b {
            // A recipe that failed its check must not count as set up: the next PR tries again.
            let _ = cx.sb().exec(&b.id, &format!("rm -f {}", b.recipe), 30).await;
        }
    }
    if let Some(b) = &b {
        // Once: after a takeover in the PR run that follows, the sandbox runs that run's copy.
        let _ = cx
            .jr
            .step(&format!("{pre}stop"), || async move {
                stop_sandbox(cx, b).await;
                Ok(())
            })
            .await;
    }
    res
}

async fn run_setup(cx: &Cx<'_>, p: &Project, pre: &str, slot: &mut Option<Sbx>) -> Result<Option<String>> {
    let (db, sb) = (&cx.ctx.db, cx.sb());
    let k = |s: &str| format!("{pre}{s}");
    let b = &*slot.insert(ensure_sandbox(cx, p, &k("install")).await?);
    cx.jr
        .step(&k("checkout"), || async move {
            let rev = fetch_branch(cx, b, p, &p.default_branch).await?;
            let co = sb.exec(&b.id, &format!("cd {} && git checkout --quiet --force --detach {rev} && git clean -fdq && mkdir -p {} 2>&1", b.repo, b.project), 120).await?;
            if co.exit_code != Some(0) {
                bail!("checkout of {} failed: {}", p.default_branch, tail(&co.stdout, 800));
            }
            Ok(())
        })
        .await?;
    let committed = cx.jr.step(&k("repo"), || async {
        if db.step_get(cx.job.id, &k("prompt"))?.is_some() {
            return Ok(None); // An older setup already chose the agent path.
        }
        let Some(dir) = repo_recipe(cx, b).await? else { return Ok(None) };
        let path = format!("{dir}/verify.yml");
        recipe_check(cx, b, &path).await?;
        let recipe = sb.read_file(&b.id, &path).await?.ok_or_else(|| anyhow!("could not read .gespann/verify.yml"))?;
        db.update_project(p.id, &[("setup", text("ready")), ("recipe", text(recipe)), ("setup_error", Value::Null)])?;
        cx.log(&format!("recipe: .gespann/verify.yml of {}", p.default_branch));
        Ok(Some(dir))
    }).await?;
    if committed.is_some() {
        return Ok(committed);
    }
    let prompt_file = format!("{}/setup-prompt.txt", b.gespann);
    cx.jr
        .step(&k("prompt"), || async {
            let mut input = json!({ "repo": p.repo, "repoDir": b.repo, "projectDir": b.project, "criteria": p.criteria });
            if crate::sandbox::Platform::parse(&p.platform) == crate::sandbox::Platform::Macos {
                input["platform"] = json!("macos");
            }
            if let Some(note) = sb.tester_note() {
                input["testerNote"] = json!(note);
            }
            if let Ok(kits @ serde_json::Value::Object(_)) = serde_json::from_str::<serde_json::Value>(&p.kits) {
                input["kits"] = kits;
            }
            write_prompt(cx, b, "setup", &input, &prompt_file).await
        })
        .await?;
    let agent = agent_for(cx, p).await?;
    let name = agent.provider.agent_name();
    cx.note(&k("log.codex"), &format!("{name} prepares the environment (this can take a while on the first build)")).await;
    let cancelled = || cx.stopped();
    let command = agent_exec(b, &prompt_file, &format!("{}/setup-last.txt", b.gespann), &format!("{}/setup.jsonl", b.gespann), &agent, "high", cx.ctx.cfg.codex_api.as_ref());
    let codex_key = k("codex");
    let r = with_agent(cx.ctx, &cx.jr, &k("signin"), p.owner_id, cx.sb(), &b.id, &agent, || long(cx, b, &codex_key, &command, Duration::from_secs(120 * 60), &cancelled)).await?;
    let last = sb.read_file(&b.id, &format!("{}/setup-last.txt", b.gespann)).await?.unwrap_or_default();
    if !last.is_empty() {
        cx.log(&format!("{name}: {}", cut(&last, 4000)));
    }
    if r.exit_code != Some(0) {
        bail!("{}", if r.timed_out { "setup took longer than 2 hours".to_string() } else { format!("{name} exited {}: {}", super::boxes::js_code(r.exit_code), tail(&r.tail, 800)) });
    }
    let recipe = sb.read_file(&b.id, &b.recipe).await?.filter(|r| !r.is_empty()).ok_or_else(|| anyhow!("{name} wrote no {}", b.recipe))?;
    recipe_check(cx, b, &b.recipe).await?;
    let notes = sb.read_file(&b.id, &format!("{}/NOTES.md", b.project)).await?;
    let checks = sb.read_file(&b.id, &format!("{}/CHECKS.md", b.project)).await?.unwrap_or_default().trim().to_string();
    let proof_dir = format!("{}/projects/{}", cx.ctx.cfg.data_dir, p.id);
    std::fs::create_dir_all(&proof_dir)?;
    let proof = async { anyhow::Ok(std::fs::write(format!("{proof_dir}/setup-proof.png"), sb.download(&b.id, &format!("{}/setup-proof.png", b.project)).await?)?) };
    if proof.await.is_err() {
        cx.log("no setup-proof.png");
    }
    check_copy(cx, b, &k("check"), true, false).await?;
    cx.jr.step(&k("bundle"), || save_bundle(cx, p, b)).await?;
    // Codex's concrete checks become the project's checks unless the team wrote their own.
    let own = db.project(p.id)?.map(|p| p.criteria.trim().to_string()).unwrap_or_default();
    let mut fields = vec![("setup", text("ready")), ("recipe", text(recipe)), ("notes", opt_text(notes)), ("setup_error", Value::Null)];
    if own.is_empty() && !checks.is_empty() {
        fields.push(("criteria", text(cut(&checks, 8000))));
    }
    db.update_project(p.id, &fields)?;
    Ok(None)
}

#[derive(Debug, Deserialize)]
struct Prepared {
    ok: bool,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

/// Independent check that the copy comes up from the recipe without Codex, answers, and goes down
/// without teardown errors. Runs on whatever the checkout has at HEAD. `pre` keys its steps.
/// `fork`: the check runs in a fork run's sandbox, so `prepare` gets `--fork` and hands no recipe
/// command a key, also not one from the sandbox's environment.
pub(crate) async fn check_copy(cx: &Cx<'_>, b: &Sbx, pre: &str, cancellable: bool, fork: bool) -> Result<()> {
    let k = |s: &str| format!("{pre}.{s}");
    cx.note(&k("log"), "checking the recipe without Codex: prepare, check that the copy answers, tear down").await;
    let cancelled = || cancellable && cx.stopped();
    let id = check_id(cx.job.id, pre);
    let prep = long_prepare(cx, b, &k("prepare"), &with_env(b, &copy_check_command(b, fork, &id)), &id, &cancelled).await?;
    let line = last_json::<Prepared>(&prep.tail);
    let up = async {
        if prep.timed_out {
            bail!("{}", if cancelled() { "cancelled" } else { "the copy did not come up within twice the recipe's time" });
        }
        let url = match &line {
            Some(Prepared { ok: true, url: Some(url), .. }) => url,
            _ => bail!("the recipe did not bring the copy up: {}", not_up(line.as_ref(), &prep)),
        };
        // Once: after a takeover past the teardown, the copy is down and would answer nothing.
        let http: String = cx
            .jr
            .step(&k("http"), || async move { Ok(cx.sb().exec(&b.id, &probe_command(url), 60).await?.stdout.trim().to_string()) })
            .await?;
        Ok((url.clone(), http))
    }
    .await;
    // As `finally` in TypeScript: a failed teardown is the error, else the error from before it.
    tear_down(cx, b, &k("finish"), Some(&id)).await?;
    let (url, http) = up?;
    if let Some(bundle) = url.strip_prefix(SIMULATOR) {
        if http != "running" {
            bail!("the app {bundle} was not running in the booted iOS Simulator after prepare");
        }
        cx.log(&format!("the app {bundle} came up in the iOS Simulator and went down cleanly"));
        return Ok(());
    }
    let answered = http.len() == 3 && matches!(http.as_bytes()[0], b'2' | b'3') && http.bytes().all(|c| c.is_ascii_digit());
    if !answered {
        bail!("the copy answered HTTP {} at {url}", if http.is_empty() { "nothing" } else { &http });
    }
    cx.log(&format!("the copy came up at {url} (HTTP {http}) and went down cleanly"));
    Ok(())
}

/// Why `prepare` did not bring the copy up, never empty: its error, else the end of its output, else
/// how its process ended (a process that printed nothing and has no exit code was lost with its sandbox).
fn not_up(line: Option<&Prepared>, prep: &LongResult) -> String {
    if let Some(e) = line.and_then(|l| l.error.as_deref()).map(str::trim).filter(|e| !e.is_empty()) {
        return e.to_string();
    }
    let out = tail(prep.tail.trim(), 800);
    if !out.is_empty() {
        return out;
    }
    match prep.exit_code {
        Some(code) => format!("prepare printed nothing and exited with code {code}"),
        None => "prepare printed nothing and its process was lost (the sandbox stopped or the process was killed)".to_string(),
    }
}

/// The `prepare` of the recipe check, on the checkout as it is.
fn copy_check_command(b: &Sbx, fork: bool, run: &str) -> String {
    format!("cd {} && gespann verify prepare --recipe {} --pr 0 --head HEAD --base HEAD{} --run {run}", b.repo, b.recipe, if fork { " --fork" } else { "" })
}

/// The run id of a recipe check (12 hex characters, as `--run` takes them): the same for the same job and
/// step after a takeover, so the wait knows the check's own result line.
fn check_id(job_id: i64, pre: &str) -> String {
    // FNV-1a: stable across builds, unlike the standard hasher.
    let h = format!("{job_id}/{pre}").bytes().fold(0xcbf2_9ce4_8422_2325u64, |h, c| (h ^ u64::from(c)).wrapping_mul(0x0100_0000_01b3));
    format!("{:012x}", h & 0xffff_ffff_ffff)
}

/// An iOS app's copy: `env.url` names its bundle id on the booted simulator.
const SIMULATOR: &str = "ios-simulator://";

/// How the check sees that the copy answers: the URL's HTTP status, or for an iOS app "running" when
/// the booted simulator runs it.
fn probe_command(url: &str) -> String {
    match url.strip_prefix(SIMULATOR) {
        Some(bundle) => format!("xcrun simctl spawn booted launchctl list 2>/dev/null | grep -qF {} && echo running || echo stopped", q(&format!("UIKitApplication:{bundle}["))),
        None => format!("curl -s -o /dev/null -w '%{{http_code}}' --max-time 30 {}", q(url)),
    }
}

#[cfg(test)]
mod probe_tests {
    use super::{not_up, probe_command, Prepared};
    use crate::sandbox::LongResult;

    fn prep(tail: &str, exit_code: Option<i32>) -> LongResult {
        LongResult { exit_code, tail: tail.to_string(), timed_out: false }
    }

    #[test]
    fn a_copy_that_did_not_come_up_always_says_why() {
        let failed = Prepared { ok: false, url: None, error: Some("env.up failed".into()) };
        assert_eq!(not_up(Some(&failed), &prep("noise", Some(1))), "env.up failed");
        let blank = Prepared { ok: false, url: None, error: Some("  ".into()) };
        assert_eq!(not_up(Some(&blank), &prep("  boom\n", Some(1))), "boom");
        assert_eq!(not_up(None, &prep("", Some(137))), "prepare printed nothing and exited with code 137");
        assert!(not_up(None, &prep("\n", None)).contains("process was lost"));
    }

    #[test]
    fn finish_must_confirm_the_expected_run_and_report_teardown_errors() {
        use super::confirm_teardown;
        let id = "0123456789ab";
        let valid = r#"{"run":"0123456789ab","outcome":"FAIL","teardownErrors":[]}"#;
        assert!(confirm_teardown(&prep(valid, Some(1)), Some(id)).is_ok());
        assert!(confirm_teardown(&prep(valid, Some(1)), Some("abcdef012345")).is_err());
        assert!(confirm_teardown(&prep(valid, None), Some(id)).is_err());
        assert!(confirm_teardown(&prep(valid, Some(137)), Some(id)).is_err());
        assert!(confirm_teardown(&LongResult { timed_out: true, ..prep(valid, Some(1)) }, Some(id)).is_err());
        assert!(confirm_teardown(&prep(r#"{"run":"0123456789ab","outcome":"FAIL"}"#, Some(1)), Some(id)).is_err());
        let dirty = valid.replace("[]", r#"["env.down failed"]"#);
        assert!(confirm_teardown(&prep(&dirty, Some(1)), Some(id)).unwrap_err().to_string().contains("env.down failed"));
    }

    #[test]
    fn finish_exit_one_preserves_teardown_errors_for_non_failing_verdicts() {
        use super::confirm_teardown;
        let id = "0123456789ab";
        for outcome in ["PASS", "BLOCKED", "SKIP"] {
            let summary = serde_json::json!({"run": id, "outcome": outcome, "teardownErrors": ["env.down failed"]});
            let error = confirm_teardown(&prep(&summary.to_string(), Some(1)), Some(id)).unwrap_err();
            assert_eq!(error.to_string(), "the copy did not go down cleanly: env.down failed", "{outcome}");

            let clean = serde_json::json!({"run": id, "outcome": outcome, "teardownErrors": []});
            assert!(confirm_teardown(&prep(&clean.to_string(), Some(1)), Some(id)).unwrap_err().to_string().contains("did not confirm teardown"), "{outcome}");
        }
    }

    #[test]
    fn an_ios_app_is_checked_in_the_simulator_a_web_copy_over_http() {
        assert_eq!(probe_command("ios-simulator://com.acme.shop"), "xcrun simctl spawn booted launchctl list 2>/dev/null | grep -qF 'UIKitApplication:com.acme.shop[' && echo running || echo stopped");
        assert_eq!(probe_command("http://127.0.0.1:3000"), "curl -s -o /dev/null -w '%{http_code}' --max-time 30 'http://127.0.0.1:3000'");
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Finished {
    run: String,
    outcome: String,
    teardown_errors: Vec<String>,
}

/// Finish exits 1 for a FAIL verdict, including a recipe check with no tester, or for teardown
/// errors. The exit and the matching CLI summary together distinguish these from a lost process.
pub(crate) fn confirm_teardown(fin: &LongResult, expected: Option<&str>) -> Result<()> {
    if fin.timed_out {
        bail!("finish timed out and did not confirm teardown");
    }
    let summary = last_json::<Finished>(&fin.tail).filter(|s| {
        s.run.len() == 12
            && s.run.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
            && expected.is_none_or(|run| s.run == run)
            && match (s.outcome.as_str(), fin.exit_code) {
                ("FAIL", Some(1)) | ("PASS" | "BLOCKED" | "SKIP", Some(0)) => true,
                ("PASS" | "BLOCKED" | "SKIP", Some(1)) => !s.teardown_errors.is_empty(),
                _ => false,
            }
    });
    let Some(out) = summary else {
        bail!("finish did not confirm teardown (exit {}): {}", super::boxes::js_code(fin.exit_code), tail(&fin.tail, 400));
    };
    if !out.teardown_errors.is_empty() {
        bail!("the copy did not go down cleanly: {}", cut(&out.teardown_errors.join("; "), 800));
    }
    Ok(())
}

/// Tears a copy down (the newest one without `run`) and requires its teardown acknowledgment.
pub(crate) async fn tear_down(cx: &Cx<'_>, b: &Sbx, key: &str, run: Option<&str>) -> Result<()> {
    let arg = run.map(|r| format!(" --run {}", q(r))).unwrap_or_default();
    let fin = long(cx, b, key, &with_env(b, &format!("cd {} && gespann verify finish --recipe {}{arg} --wait 5", b.repo, b.recipe)), Duration::from_secs(20 * 60), &super::never).await?;
    confirm_teardown(&fin, run)
}
