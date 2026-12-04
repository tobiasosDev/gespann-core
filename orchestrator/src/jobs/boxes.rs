//! A project's sandbox and what every job does with it first: take one, install gespann, bring the
//! repo and the project's current recipe into it, and save the recipe back as the project's bundle.

use std::path::Path;
use std::time::Duration;

use anyhow::{anyhow, bail, Context as _, Result};
use base64::Engine;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::Value;

use super::{cut, never, tail, Cx};
use crate::codex::{Agent, Provider};
use crate::config::{CodexApi, CODEX_KEY_VAR};
use crate::db::{AgentRow, Db, Project, Slot};
use crate::journal::Long;
use crate::sandbox::scripts::{install_script, q};
use crate::sandbox::{CreateOpts, LongResult, Purpose};

/// A project's sandbox and the places in it: the repo checkout, gespann's files, the recipe.
#[derive(Debug, Clone)]
pub(crate) struct Sbx {
    pub id: String,
    pub slot: Slot,
    pub repo: String,
    pub gespann: String,
    pub project: String,
    pub recipe: String,
    pub core: String,
    /// The runner this job installed, as the worker established it before any PR code ran (runner.rs).
    /// None until `ensure_sandbox` installed it.
    pub runner: Option<crate::runner::Runner>,
}

pub(crate) fn sbx(cx: &Cx<'_>, slot: Slot) -> Sbx {
    let id = slot.sandbox_id.clone();
    let home = cx.sb().home(&id);
    let gespann = format!("{home}/gespann");
    Sbx {
        id,
        slot,
        repo: format!("{home}/repo"),
        project: format!("{gespann}/project"),
        recipe: format!("{gespann}/project/verify.yml"),
        core: format!("{gespann}/core"),
        gespann,
        runner: None,
    }
}

/// A sandbox of the project for this job, reused across jobs: it keeps the repo, the images and the
/// build caches. Each job holds its own, so jobs of one project run side by side without sharing a
/// checkout; a project gets another sandbox when all of its sandboxes are busy. After a takeover the
/// job gets the slot it holds back. `key` names the install step, which runs once per call site.
///
/// A run of a PR from a fork never takes one of these: its code could leave a changed script, helper or
/// cache behind that a later run executes with the project's keys. It gets a fresh sandbox outside the
/// pool (`slots.fork`), which takes over the project's recipe like any new one and is deleted when the
/// job ends (`jobs::release_slots`).
pub(crate) async fn ensure_sandbox(cx: &Cx<'_>, p: &Project, key: &str) -> Result<Sbx> {
    let (db, sb) = (&cx.ctx.db, cx.sb());
    let fork = cx.fork();
    let provider = cx.ctx.sandbox_scope_of(sb)?;
    let on_provider = |slot: &Slot| slot.provider.as_deref().is_none_or(|key| key == provider);
    if db.slots(p.id)?.iter().any(|slot| slot.job_id == Some(cx.job.id) && !on_provider(slot)) {
        bail!("This job's sandbox belongs to a different provider. Start a new run on the current provider.");
    }
    let take = || if fork { db.own_fork_slot(p.id, cx.job.id) } else { db.take_slot_on(p.id, cx.job.id, Some(&provider)) };
    let mut slot = take()?;
    // A sandbox deleted by hand, or made by the provider the instance used before, is replaced.
    while let Some(s) = slot.clone() {
        if sb.exists(&s.sandbox_id).await? {
            // A resumed job may still have commands in this sandbox. Switch images on a new job.
            if cx.job.restarts != 0 || sb.matches_image(&s.sandbox_id).await? {
                if s.provider.is_none() {
                    db.bind_legacy_slot(s.id, &provider)?;
                }
                break;
            }
            cx.log(&format!("sandbox {} is from an earlier Lite build; replacing it", s.sandbox_id));
            sb.remove(&s.sandbox_id).await?;
        } else {
            cx.log(&format!("sandbox {} no longer exists on {}; creating a new one", s.sandbox_id, sb.kind()));
        }
        db.drop_slot_if(s.id, &s.sandbox_id)?;
        slot = take()?;
    }
    let slot = match slot {
        Some(s) => {
            // Once: after a takeover the job only gets its slot back.
            if db.slots(p.id)?.len() > 1 {
                cx.note(&format!("{key}.slot"), &format!("using sandbox {}", s.sandbox_id)).await;
            }
            s
        }
        None if fork => {
            let name = cut(&format!("gespann-fork-{}", replace_runs(&p.repo)), 60);
            let opts = CreateOpts { name, purpose: Purpose::Project, labels: vec![("gespann_project".into(), p.id.to_string())], ttl_seconds: None };
            let s = cx.ctx.create_project_sandbox(sb, p.id, cx.job.id, true, opts).await?;
            let id = &s.sandbox_id;
            cx.log(&format!("created sandbox {id} ({}) for this PR from a fork alone: it is deleted when the run ends", sb.kind()));
            s
        }
        None => {
            let n = db.slots(p.id)?.into_iter().filter(|s| !s.fork && on_provider(s)).count();
            let name = cut(&format!("gespann-{}", replace_runs(&p.repo)), 60);
            let opts = CreateOpts { name, purpose: Purpose::Project, labels: vec![("gespann_project".into(), p.id.to_string())], ttl_seconds: None };
            let s = cx.ctx.create_project_sandbox(sb, p.id, cx.job.id, false, opts).await?;
            let id = &s.sandbox_id;
            if n == 0 {
                db.update_project(p.id, &[("sandbox_id", crate::db::text(id.clone()))])?;
            }
            let more = if n > 0 { format!(", the project's sandbox number {}: the others are busy", n + 1) } else { String::new() };
            cx.log(&format!("created sandbox {id} ({}){more}", sb.kind()));
            s
        }
    };
    crate::timing::measured(1, "Sandbox start", ensure_running(cx, &slot.sandbox_id)).await?;
    let mut b = sbx(cx, slot);
    match install_gespann(cx, &b, key).await {
        Ok(runner) => b.runner = Some(runner),
        Err(e) => {
            stop_sandbox(cx, &b).await;
            return Err(e);
        }
    }
    Ok(b)
}

/// `replace(/[^A-Za-z0-9-]+/g, "-")`.
fn replace_runs(s: &str) -> String {
    let mut out = String::new();
    let mut in_run = false;
    for c in s.chars() {
        if c.is_ascii_alphanumeric() || c == '-' {
            out.push(c);
            in_run = false;
        } else if !in_run {
            out.push('-');
            in_run = true;
        }
    }
    out
}

/// Lite prefers the runner bundled in the actual sandbox, including after a takeover.
fn runner_install(prefer_bundled: bool, bundled: &str, dir: &str, git_install: &str) -> String {
    // Switching to Git must not write through the link to the image runner.
    let unlink = r#"[ ! -L "$NPM_CONFIG_PREFIX/bin/gespann" ] || rm "$NPM_CONFIG_PREFIX/bin/gespann""#;
    if prefer_bundled {
        let bundled = q(bundled);
        let dir = q(dir);
        format!(r#"set -e
if [ -x {bundled} ]; then
    mkdir -p {dir} "$NPM_CONFIG_PREFIX/bin"
    rm -f "$NPM_CONFIG_PREFIX/bin/gespann"
    ln -s {bundled} "$NPM_CONFIG_PREFIX/bin/gespann"
else
    {unlink}
    {git_install}
fi"#)
    } else {
        format!("{unlink}\n{git_install}")
    }
}

/// The runner the install under `key` fetches, as the worker establishes it on its own side (runner.rs). Journaled,
/// so the key decision a run makes before it takes a sandbox (run.rs `key_plan`) and the install agree.
pub(crate) async fn runner_of(cx: &Cx<'_>, key: &str) -> Result<crate::runner::Runner> {
    let cfg = &cx.ctx.cfg;
    cx.jr
        .step(&format!("{key}.runner"), || async {
            Ok(if cfg.lite_bundled_runner { crate::runner::Runner::bundled(&cfg.gespann_ref) } else { crate::runner::establish(&cfg.gespann_source, &cfg.gespann_ref).await })
        })
        .await
}

/// Installs the runner and returns which one, as the worker established it on its own side before the
/// install: the commit `GESPANN_REF` names in the runner's repository and its key file format, or Lite's
/// bundled runner. Journaled, so a resumed job keeps the same answer. Nothing the sandbox prints enters it.
async fn install_gespann(cx: &Cx<'_>, b: &Sbx, key: &str) -> Result<crate::runner::Runner> {
    let cfg = &cx.ctx.cfg;
    let runner = runner_of(cx, key).await?;
    let home = cx.sb().home(&b.id);
    let source = if cfg.gespann_source.is_empty() { crate::runner::DEFAULT_SOURCE } else { &cfg.gespann_source };
    let git_install = install_script(runner.fetch(), &b.core, &crate::runner::git_url(source), "\"$(npm prefix -g)/bin/gespann\"");
    let mut script = vec![runner_install(cx.ctx.cfg.lite_bundled_runner, "/usr/local/bin/gespann-lite-runner", &b.gespann, &git_install)];
    // env.sh is the provider's to fill; emptied first, so a job never sources what an older script left.
    script.push(format!(": > {}/env.sh", b.gespann));
    if let Some(extra) = cx.sb().job_script(&home) {
        script.push(format!("(\n{extra}\n)"));
    }
    // Journaled under its own key next to `{key}.runner`, so the runner the job records is the one it installed:
    // a job an older worker started journaled its install under `key` alone, without the runner it was, and is
    // installed again when a current worker takes it over.
    let r = long(cx, b, &format!("{key}.checked"), &script.join("\n"), Duration::from_secs(600), &never).await?;
    if r.exit_code != Some(0) {
        bail!("gespann install failed: {}", r.tail);
    }
    // Once: a takeover gets the stored result, and its log must not claim gespann was installed again.
    let lines: Vec<&str> = r.tail.split('\n').filter_map(|l| l.strip_prefix("gespann: ")).collect();
    let _ = cx
        .jr
        .step(&format!("{key}.log"), || async {
            for line in &lines {
                cx.log(line);
            }
            Ok(())
        })
        .await;
    Ok(runner)
}

/// A long command under the journal: started once under `key`, attached to after a takeover.
pub(crate) async fn long(cx: &Cx<'_>, b: &Sbx, key: &str, command: &str, timeout: Duration, cancelled: &(dyn Fn() -> bool + Send + Sync)) -> Result<LongResult> {
    cx.jr.long(cx.sb(), &b.id, key, command, Long { timeout, cancelled, on_tick: None, done: None }).await
}

/// The line `gespann verify prepare` prints last, as far as the wait needs it.
#[derive(Deserialize)]
struct PreparedLine {
    #[allow(dead_code)]
    ok: bool,
    run: String,
}

/// `prepare` of run `run` printed its result: the copy is up (or it failed and tore down). The process may
/// still run on, held by something a recipe command started; the wait does not wait for it. A line of
/// another run (a recipe step that printed one) is no result.
pub(crate) fn prepared(tail: &str, run: &str) -> bool {
    last_json::<PreparedLine>(tail).is_some_and(|l| l.run == run)
}

/// How long a `prepare` may take: twice the recipe's time, at least 15 minutes and never more than an hour. A broken recipe no longer holds the
/// project's sandbox for an hour.
pub(crate) fn prepare_limit(recipe_minutes: f64) -> Duration {
    let minutes = if recipe_minutes.is_finite() && recipe_minutes > 0.0 { (2.0 * recipe_minutes).clamp(15.0, 60.0) } else { 60.0 };
    Duration::from_secs_f64(minutes * 60.0)
}

/// Runs `gespann verify prepare --run <run>` under `key`: done once it printed its result for `run`, within
/// `prepare_limit` of the recipe at `b.recipe` (an hour when the recipe cannot be read; prepare then says why).
pub(crate) async fn long_prepare(cx: &Cx<'_>, b: &Sbx, key: &str, command: &str, run: &str, cancelled: &(dyn Fn() -> bool + Send + Sync)) -> Result<LongResult> {
    let timeout = recipe_check(cx, b, &b.recipe).await.map_or(Duration::from_secs(60 * 60), |r| prepare_limit(r.timeout));
    let done = |tail: &str| prepared(tail, run);
    let observe = crate::timing::prepare_observer(key);
    let tick = |tail| { observe(tail); Box::pin(std::future::ready(())) as futures::future::BoxFuture<'_, ()> };
    cx.jr.long(cx.sb(), &b.id, key, command, Long { timeout, cancelled, on_tick: Some(&tick), done: Some(&done) }).await
}

/// Sourced before every recipe and Codex command: the provider's job script may set variables there.
pub(crate) fn with_env(b: &Sbx, command: &str) -> String {
    format!(". {}/env.sh 2>/dev/null; {command}", b.gespann)
}

/// The job's agent: the owner's provider from Settings, and the model (the project's own first when it
/// belongs to that provider, otherwise the owner's for it, otherwise `CODEX_MODEL` of the instance's own
/// endpoint). Decided once per job; a takeover keeps it.
pub(crate) async fn agent_for(cx: &Cx<'_>, p: &Project) -> Result<Agent> {
    cx.jr
        .step("agent", || async {
            let row = cx.ctx.db.agent(p.owner_id)?.unwrap_or_default();
            let mut agent = pick_agent(&row, p.model.as_deref());
            if agent.provider == Provider::Codex && agent.model.as_deref().unwrap_or("").is_empty() {
                agent.model = cx.ctx.cfg.codex_api.as_ref().and_then(|a| a.model.clone());
            }
            Ok(agent)
        })
        .await
}

fn pick_agent(row: &AgentRow, project_model: Option<&str>) -> Agent {
    // OpenRouter ids name the vendor (`vendor/model`), Codex's never do: a project's model set for
    // the other provider is left out rather than sent where it does not exist. Claude Code, Copilot and
    // Grok take the owner's model for them only: a project's model names a Codex or OpenRouter one.
    let own = match row.provider {
        Provider::Codex | Provider::Openrouter => project_model.filter(|m| !m.is_empty() && m.contains('/') == (row.provider == Provider::Openrouter)).map(str::to_string),
        _ => None,
    };
    // The context size belongs to the owner's model; a project's own model goes without it.
    let context = if own.is_some() { None } else { row.context };
    Agent { provider: row.provider, model: own.or(row.model.clone()), context, auth: row.auth }
}

/// `-c` flags that point Codex at the instance's own Responses API endpoint instead of the ChatGPT
/// sign-in. Without a key there is no `env_key`: Codex refuses to start when that variable is missing.
fn provider_flags(api: &CodexApi) -> String {
    let key = if api.key.is_some() { format!(",env_key=\"{CODEX_KEY_VAR}\"") } else { String::new() };
    let provider = format!("model_providers.gespann={{name=\"gespann\",base_url=\"{}\"{key},wire_api=\"responses\"}}", api.base_url);
    format!(" -c model_provider=gespann -c {}", q(&provider))
}

/// The command of one agent step: Codex (`codex exec`, on the ChatGPT plan or OpenRouter) or another
/// tester agent through `gespann agent`. Each writes its last message to `last_file` and its output to
/// `jsonl_file`. `effort` is Codex's reasoning effort; Claude Code and Grok take the same levels.
/// `api`: the instance's own endpoint (`CODEX_BASE_URL`), which Codex then runs against instead of the
/// ChatGPT sign-in.
pub(crate) fn agent_exec(b: &Sbx, prompt_file: &str, last_file: &str, jsonl_file: &str, agent: &Agent, effort: &str, api: Option<&CodexApi>) -> String {
    if let Some(cli) = agent.provider.cli() {
        let model = agent.model.as_deref().filter(|m| !m.is_empty()).map(|m| format!(" --model {}", q(m))).unwrap_or_default();
        // Copilot's levels depend on the model, and a level its model lacks fails the run.
        let effort = if agent.provider == Provider::Copilot { String::new() } else { format!(" --effort {effort}") };
        // Grok signed in with xAI reads its own auth.json; every other agent gets its key from the file.
        let key = if agent.auth { String::new() } else { format!(r#" --key-file "$HOME/{}""#, crate::codex::AGENT_KEY_FILE) };
        return with_env(
            b,
            &format!(
                // What gespann itself says (installing the CLI, a missing key) stays in the step's output.
                "cd {} && gespann agent {cli} --prompt {} --last {} --log {}{key}{model}{effort} 2>&1",
                b.repo,
                q(prompt_file),
                q(last_file),
                q(jsonl_file)
            ),
        );
    }
    let (env, m) = agent.codex_args();
    let provider = if agent.provider == Provider::Codex { api.map(provider_flags).unwrap_or_default() } else { String::new() };
    with_env(
        b,
        &format!(
            "cd {} && {env}codex exec --json --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check{m}{provider} -c model_reasoning_effort={effort} -o {} - < {} > {} 2>&1",
            b.repo,
            q(last_file),
            q(prompt_file),
            q(jsonl_file)
        ),
    )
}

/// The last line of `text` that parses as a JSON object of type T: the summary line the CLI prints.
pub(crate) fn last_json<T: DeserializeOwned>(text: &str) -> Option<T> {
    text.trim().split('\n').rev().filter(|l| l.starts_with('{')).find_map(|l| serde_json::from_str(l).ok())
}

/// Use a clean Git configuration for network operations on a reused checkout. Keep the
/// filesystem settings detected by clone and the standard origin used by the rest of the job.
fn github_git_script(b: &Sbx, url: &str, command: &str, token: &str) -> String {
    let dot_git = format!("{}/.git", b.repo);
    let legacy_token = format!("{}/.git-token", b.gespann);
    format!(
        r#"set +x
set -e
for name in $(env | LC_ALL=C sed -n 's/^\(GIT_[A-Za-z0-9_]*\)=.*/\1/p'); do
    unset "$name"
done
unset GESPANN_GIT_TOKEN
# Older Git also looks under HOME and XDG_CONFIG_HOME for global configuration.
export HOME=/dev/null XDG_CONFIG_HOME=/dev/null
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_ALLOW_PROTOCOL=https
rm -f -- {legacy_token}
repo={repo}
dot_git={dot_git}
test ! -L "$repo" && test ! -L "$dot_git" || exit 1
if [ -d "$dot_git" ]; then
    cfg="$dot_git/config"
    test ! -d "$cfg"
    clean=$(mktemp "$dot_git/config.gespann.XXXXXX")
    trap 'rm -f -- "$clean"' EXIT
    {{
        printf '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\thooksPath = /dev/null\n'
        git config --file "$cfg" --no-includes --type=bool --get-regexp '^core\.(filemode|ignorecase|precomposeunicode|symlinks|logallrefupdates)$' |
            while read -r key value; do printf '\t%s = %s\n' "${{key#core.}}" "$value"; done
        printf '[remote "origin"]\n\turl = "%s"\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n' {url}
    }} > "$clean"
    mv -f -- "$clean" "$cfg"
fi
# Pass the password through the environment to a helper scoped to GitHub HTTPS.
GESPANN_GIT_TOKEN={token} git -c core.hooksPath=/dev/null -c credential.helper= \
    -c 'credential.https://github.com.helper=!f() {{ if [ "$1" = get ]; then printf "username=x-access-token\npassword=%s\n" "$GESPANN_GIT_TOKEN"; fi; }}; f' \
    -c http.followRedirects=false {command} 2>&1"#,
        legacy_token = q(&legacy_token),
        repo = q(&b.repo),
        dot_git = q(&dot_git),
        url = q(url),
        token = q(token),
    )
}

/// Use a fresh checkout token for this command, then attempt revocation before returning, even on
/// a transport error or failed fetch. The credential goes to Git in its environment.
pub(crate) async fn git(cx: &Cx<'_>, b: &Sbx, p: &Project, command: &str, timeout: u64) -> Result<()> {
    let token = cx.ctx.ui.git_token(p.id).await?;
    let basic = base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{token}"));
    let url = github_url(p);
    let script = github_git_script(b, &url, command, &token);
    let result = cx.sb().exec(&b.id, &script, timeout).await;
    if !cx.ctx.ui.revoke_git_token(&token).await {
        cx.log("Warning: GitHub checkout token revocation failed. The read-only token expires within one hour.");
    }
    // A provider error can echo the script it was asked to run.
    let r = result.map_err(|_| anyhow!("The sandbox did not finish the GitHub checkout command. Try the run again."))?;
    if r.exit_code != Some(0) {
        let output = format!("{}{}", r.stdout, r.stderr).replace(&basic, "[redacted]").replace(&token, "[redacted]");
        bail!("GitHub checkout failed: {}", tail(&output, 1500));
    }
    Ok(())
}

fn github_url(p: &Project) -> String {
    format!("https://github.com/{}.git", p.repo)
}

pub(crate) async fn ensure_repo(cx: &Cx<'_>, b: &Sbx, p: &Project) -> Result<()> {
    let present = cx.sb().exec(&b.id, &format!("test -d {}", q(&format!("{}/.git", b.repo))), 30).await?;
    if present.exit_code != Some(0) {
        let command = format!("clone --quiet --no-checkout --template='' -c core.hooksPath=/dev/null -- {} {}", q(&github_url(p)), q(&b.repo));
        git(cx, b, p, &command, 600).await?;
    }
    Ok(())
}

/// Fetches `branch` into the checkout and names the commit to check out: GitHub projects fetch it from
/// github.com (FETCH_HEAD), lite projects take every branch from the host's repository.
pub(crate) async fn fetch_branch(cx: &Cx<'_>, b: &Sbx, p: &Project, branch: &str) -> Result<String> {
    if p.source.is_some() {
        fetch_bundle(cx, b, p).await?;
        return Ok(q(&format!("refs/remotes/origin/{branch}")));
    }
    ensure_repo(cx, b, p).await?;
    git(cx, b, p, &format!("-C {} fetch --quiet -- origin {}", q(&b.repo), q(branch)), 600).await?;
    Ok("FETCH_HEAD".into())
}

/// A lite project has no remote the sandbox could reach: the UI bundles the host's repository (all
/// branches) under DATA_DIR, which the orchestrator shares, and the bundle goes into the sandbox.
pub(crate) async fn fetch_bundle(cx: &Cx<'_>, b: &Sbx, p: &Project) -> Result<()> {
    let sb = cx.sb();
    let file = cx.ctx.ui.bundle(p.id).await?;
    let data = std::fs::read(&file).with_context(|| format!("could not read the bundle {file}"))?;
    let dest = format!("{}/source.bundle", b.gespann);
    sb.write_file(&b.id, &dest, &data).await?;
    let r = sb.exec(&b.id, &bundle_fetch_script(&b.repo, &dest), 600).await?;
    if r.exit_code != Some(0) {
        bail!("git fetch from the bundle failed: {}", tail(&format!("{}{}", r.stdout, r.stderr), 1500));
    }
    Ok(())
}

/// Every branch of the bundle as `refs/remotes/origin/<branch>`, where a clone from GitHub keeps them, so
/// checkout and merge work as for a GitHub project. A forced update: a rewritten branch on the host wins.
/// The bundle goes once it is read; it is as big as the repository.
pub(crate) fn bundle_fetch_script(repo: &str, bundle: &str) -> String {
    let (r, f) = (q(repo), q(bundle));
    format!("{{ [ -d {r}/.git ] || git init --quiet {r}; }} && git -C {r} fetch --quiet --no-tags --prune {f} '+refs/heads/*:refs/remotes/origin/*' 2>&1; s=$?; rm -f {f}; exit $s")
}

/// The provider can queue or restart the machine even on a repeated ensure_running.
pub(crate) async fn ensure_running(cx: &Cx<'_>, id: &str) -> Result<()> {
    let previous = take_interval(cx);
    cx.sb().ensure_running(id).await?;
    if let Some((id, ms)) = previous {
        record_interval(cx, id, ms);
    }
    if cx.stopped() {
        return Ok(());
    }
    let interval = cx.ctx.db.sandbox_ready(cx.job, chrono::Utc::now().timestamp_millis())?;
    *cx.interval.lock().expect("interval lock") = Some((interval, std::time::Instant::now()));
    Ok(())
}

fn take_interval(cx: &Cx<'_>) -> Option<(i64, i64)> {
    cx.interval.lock().expect("interval lock").take().map(|(id, start)| (id, start.elapsed().as_millis() as i64))
}

fn record_interval(cx: &Cx<'_>, id: i64, ms: i64) {
    if let Err(e) = cx.ctx.db.sandbox_stopped(cx.job, id, ms) {
        crate::log("error", &format!("job {}: could not record sandbox stop: {e:#}", cx.job.id));
    }
}

/// Capture the cutoff before teardown. An ambiguous stop leaves this interval unpriced, even
/// if a cleanup retry succeeds much later.
pub(crate) async fn stop_id(cx: &Cx<'_>, sandbox: &str) {
    let interval = take_interval(cx);
    match crate::timing::measured(0, "Sandbox stop", cx.sb().stop(sandbox)).await {
        Ok(()) => {
            if let Some((id, ms)) = interval {
                record_interval(cx, id, ms);
            }
        }
        Err(e) => cx.log(&format!("could not confirm sandbox stop: {e:#}")),
    }
}

pub(crate) async fn stop_sandbox(cx: &Cx<'_>, b: &Sbx) {
    stop_id(cx, &b.id).await;
}

/// The folder of the project's recipe bundles on the server.
fn bundle_dir(data_dir: &str, project_id: i64) -> String {
    format!("{data_dir}/projects/{project_id}")
}

/// The archive of bundle version `version`. Each version has a file of its own, written before the
/// database names that version: a crash in between never leaves the new version pointing at the old
/// archive. A server from before versioned files has one `recipe.tgz` for whatever version it stores.
pub(crate) fn bundle_path(data_dir: &str, project_id: i64, version: i64) -> String {
    let dir = bundle_dir(data_dir, project_id);
    let versioned = format!("{dir}/recipe-{version}.tgz");
    if Path::new(&versioned).exists() {
        versioned
    } else {
        format!("{dir}/recipe.tgz")
    }
}

/// Writes `data` as bundle version `version`'s archive, atomically (a temp file renamed over it), before
/// any database names that version. Also keeps a copy as `<job>`'s staged one, so the job, resumed after a
/// crash, can tell whether the version the database names now is the one it wrote (`staged_is_current`).
pub(crate) fn stage_bundle(data_dir: &str, project_id: i64, version: i64, job: i64, data: &[u8]) -> Result<()> {
    let dir = bundle_dir(data_dir, project_id);
    std::fs::create_dir_all(&dir)?;
    std::fs::write(format!("{dir}/recipe-{version}.job-{job}.staged"), data)?;
    let tmp = format!("{dir}/recipe-{version}.job-{job}.tmp");
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, format!("{dir}/recipe-{version}.tgz"))?;
    Ok(())
}

/// True when the project's bundle is at `version` and its archive is the one `job` staged: the job bumped
/// the version itself and stopped before it could say so.
pub(crate) fn staged_is_current(db: &Db, data_dir: &str, project_id: i64, version: i64, job: i64) -> Result<bool> {
    if db.project(project_id)?.map_or(0, |p| p.bundle) != version {
        return Ok(false);
    }
    let dir = bundle_dir(data_dir, project_id);
    let (Ok(staged), Ok(current)) = (std::fs::read(format!("{dir}/recipe-{version}.job-{job}.staged")), std::fs::read(format!("{dir}/recipe-{version}.tgz"))) else { return Ok(false) };
    Ok(staged == current)
}

/// Drops `job`'s staged copy of `version` and the archives of versions older than the one before
/// `current`: a sandbox that takes the bundle over reads the current one.
fn tidy_bundles(data_dir: &str, project_id: i64, version: i64, job: i64, current: i64) {
    let dir = bundle_dir(data_dir, project_id);
    let _ = std::fs::remove_file(format!("{dir}/recipe-{version}.job-{job}.staged"));
    let Ok(entries) = std::fs::read_dir(&dir) else { return };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let old = name.strip_prefix("recipe-").and_then(|r| r.strip_suffix(".tgz")).and_then(|v| v.parse::<i64>().ok()).is_some_and(|v| v < current - 1);
        if old {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// Packs `<dir>/project` in the sandbox and downloads it.
async fn pack(cx: &Cx<'_>, b: &Sbx, dir: &str) -> Result<Vec<u8>> {
    let sb = cx.sb();
    let tgz = format!("{}/project.tgz", b.gespann);
    let r = sb.exec(&b.id, &format!("tar -czf {tgz} -C {dir} project 2>&1"), 120).await?;
    if r.exit_code != Some(0) {
        bail!("could not pack the recipe: {}", tail(&r.stdout, 300));
    }
    let data = sb.download(&b.id, &tgz).await?;
    let _ = sb.exec(&b.id, &format!("rm -f {tgz}"), 30).await;
    Ok(data)
}

/// Keeps the sandbox's recipe dir (recipe, scripts, notes) as the project's current bundle on the
/// server, so the project's other sandboxes take it over. Called after a setup passed. The archive of
/// the new version is in place before the database names it.
pub(crate) async fn save_bundle(cx: &Cx<'_>, p: &Project, b: &Sbx) -> Result<()> {
    let db = &cx.ctx.db;
    if b.slot.fork {
        bail!("a fork run's sandbox never becomes the project's recipe");
    }
    let data = pack(cx, b, &b.gespann).await?;
    let _one = cx.ctx.locks.lock("publishing", p.id).await;
    let data_dir = &cx.ctx.cfg.data_dir;
    let current = db.project(p.id)?.map_or(0, |p| p.bundle);
    let version = current + 1;
    stage_bundle(data_dir, p.id, version, cx.job.id, &data)?;
    if !db.bump_bundle(p.id, current)? {
        bail!("another save moved the project's recipe on meanwhile");
    }
    db.set_slot_bundle(b.slot.id, version)?;
    tidy_bundles(data_dir, p.id, version, cx.job.id, version);
    Ok(())
}

/// Keeps `<dir>/project` in the sandbox as the project's bundle, as `save_bundle` does, but only while the
/// project's bundle is still `expected`: a newer one another run saved stays. False when it was newer.
/// The sandbox's own recipe stays unsaved (`slot.bundle` 0): its next job takes the bundle over again.
/// The caller holds the project's "publishing" lock. The new version's archive is written first and the
/// version moves after it, so a crash in between leaves the old version with its own archive; this job,
/// resumed after a crash that came after the move, finds its archive current and counts it as kept.
/// `keep` saves what goes with the new version (the recipe and notes the project shows) before the job's
/// staged copy goes: a crash in between leaves the staged copy, so the resumed job saves them again.
pub(crate) async fn save_bundle_if(cx: &Cx<'_>, p: &Project, b: &Sbx, dir: &str, expected: i64, keep: impl FnOnce() -> Result<()>) -> Result<bool> {
    let db = &cx.ctx.db;
    if b.slot.fork {
        bail!("a fork run's sandbox never becomes the project's recipe");
    }
    let (data_dir, version, job) = (&cx.ctx.cfg.data_dir, expected + 1, cx.job.id);
    if staged_is_current(db, data_dir, p.id, version, job)? {
        return kept(data_dir, p.id, version, job, keep);
    }
    if db.project(p.id)?.map_or(0, |p| p.bundle) != expected {
        tidy_bundles(data_dir, p.id, version, job, 0);
        return Ok(false);
    }
    let data = pack(cx, b, dir).await?;
    stage_bundle(data_dir, p.id, version, job, &data)?;
    if !db.bump_bundle(p.id, expected)? {
        tidy_bundles(data_dir, p.id, version, job, 0);
        return Ok(false);
    }
    kept(data_dir, p.id, version, job, keep)
}

/// Saves what goes with bundle `version` (`keep`), and only then drops `job`'s staged copy, the mark by
/// which the job, resumed after a crash, finds the version its own and saves them again.
fn kept(data_dir: &str, project_id: i64, version: i64, job: i64, keep: impl FnOnce() -> Result<()>) -> Result<bool> {
    keep()?;
    tidy_bundles(data_dir, project_id, version, job, version);
    Ok(true)
}

async fn has_recipe(cx: &Cx<'_>, b: &Sbx) -> Result<bool> {
    Ok(cx.sb().exec(&b.id, &format!("test -f {}", b.recipe), 30).await?.exit_code == Some(0))
}

/// Brings the project's current recipe into this sandbox when it has an older one or none. Projects
/// from before bundles get theirs from a sandbox that has a recipe. True when the sandbox has a recipe.
pub(crate) async fn sync_recipe(cx: &Cx<'_>, p: &Project, b: &Sbx) -> Result<bool> {
    let (db, sb) = (&cx.ctx.db, cx.sb());
    let data_dir = &cx.ctx.cfg.data_dir;
    let saved = || db.project(p.id).ok().flatten().is_some_and(|p| p.bundle != 0 && Path::new(&bundle_path(data_dir, p.id, p.bundle)).exists());
    if !saved() {
        // One job at a time makes the first bundle; the others wait and take it over.
        let _held = cx.ctx.locks.lock("bootstrapping", p.id).await;
        if !saved() {
            // Not from a sandbox another job is using: its recipe may be a setup's unchecked draft.
            let busy = |s: &Slot| s.job_id.is_some_and(|id| matches!(db.job_status(id).ok().flatten().as_deref(), Some("queued" | "running")));
            // Never from a fork run's sandbox, this one included: what a fork leaves there must not become the project's recipe.
            let others: Vec<Slot> = db.slots(p.id)?.into_iter().filter(|s| s.id != b.slot.id && !busy(s) && !s.fork).collect();
            for s in std::iter::once(b.slot.clone()).filter(|s| !s.fork).chain(others) {
                let other = if s.id == b.slot.id { b.clone() } else { sbx(cx, s) };
                if !sb.exists(&other.id).await.unwrap_or(false) || !has_recipe(cx, &other).await.unwrap_or(false) {
                    continue;
                }
                save_bundle(cx, p, &other).await?;
                break;
            }
        }
    }
    let mine = db.slot(b.slot.id)?.map_or(b.slot.bundle, |s| s.bundle);
    let version = db.project(p.id)?.map_or(0, |p| p.bundle);
    let file = bundle_path(data_dir, p.id, version);
    if version != 0 && mine != version && Path::new(&file).exists() {
        let data = std::fs::read(&file)?;
        let tgz = format!("{}/project.tgz", b.gespann);
        sb.exec(&b.id, &format!("mkdir -p {}", b.gespann), 30).await?;
        sb.write_file(&b.id, &format!("{tgz}.b64"), base64::engine::general_purpose::STANDARD.encode(data).as_bytes()).await?;
        // Unpacked next to it and swapped in, so nothing ever sees half a recipe.
        let r = sb
            .exec(
                &b.id,
                &format!("set -e; cd {}; base64 -d < project.tgz.b64 > project.tgz; rm -rf project.new; mkdir project.new; tar -xzf project.tgz -C project.new; rm -rf project.old; if [ -d project ]; then mv project project.old; fi; mv project.new/project project; rm -rf project.new project.old project.tgz project.tgz.b64", b.gespann),
                120,
            )
            .await?;
        if r.exit_code != Some(0) {
            bail!("{}", cut(&format!("could not unpack the recipe: {}{}", r.stdout, r.stderr), 500));
        }
        db.set_slot_bundle(b.slot.id, version)?;
        cx.log("took over the project's current recipe");
    }
    has_recipe(cx, b).await
}

/// Writes one of the CLI's prompts into the sandbox: `gespann verify prompt <kind>` reads `input`
/// from a file next to it and its output becomes `prompt_file`.
pub(crate) async fn write_prompt(cx: &Cx<'_>, b: &Sbx, kind: &str, input: &Value, prompt_file: &str) -> Result<()> {
    let sb = cx.sb();
    let input_file = format!("{}.input.json", prompt_file.trim_end_matches(".txt"));
    sb.write_file(&b.id, &input_file, input.to_string().as_bytes()).await?;
    let r = sb.exec(&b.id, &with_env(b, &format!("gespann verify prompt {kind} --input {} > {}", q(&input_file), q(prompt_file))), 120).await?;
    if r.exit_code != Some(0) {
        bail!("could not write the {kind} prompt: {}", tail(&format!("{}{}", r.stdout, r.stderr), 500));
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
struct RecipeLine {
    ok: bool,
    #[serde(default)]
    timeout: f64,
    #[serde(default)]
    prompt: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

/// What the tester needs from a valid recipe.
pub(crate) struct Recipe {
    /// Minutes.
    pub timeout: f64,
    pub prompt: Option<String>,
}

/// Checks the recipe at `file` with the CLI (`parseRecipe`); its error says what is wrong.
pub(crate) async fn recipe_check(cx: &Cx<'_>, b: &Sbx, file: &str) -> Result<Recipe> {
    let r = cx.sb().exec(&b.id, &with_env(b, &format!("gespann verify recipe --recipe {}", q(file))), 60).await?;
    match last_json::<RecipeLine>(&r.stdout) {
        Some(l) if l.ok => Ok(Recipe { timeout: l.timeout, prompt: l.prompt.filter(|p| !p.is_empty()) }),
        Some(l) => Err(anyhow!(l.error.unwrap_or_else(|| "the recipe is not valid".into()))),
        None => Err(anyhow!("could not check the recipe: {}", tail(&format!("{}{}", r.stdout, r.stderr), 500))),
    }
}

/// A number as JavaScript prints it: `30`, `37.5`.
pub(crate) fn js_num(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e15 {
        format!("{}", n as i64)
    } else {
        format!("{n}")
    }
}

/// An exit code as JavaScript prints it: `0`, `null`.
pub(crate) fn js_code(c: Option<i32>) -> String {
    c.map_or_else(|| "null".into(), |c| c.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jobs::run::merge_script;

    #[cfg(unix)]
    #[test]
    fn lite_uses_the_bundled_runner_when_present_and_git_when_absent_or_overridden() {
        use std::os::unix::fs::PermissionsExt;
        use std::process::Command;

        let temp = tempfile::tempdir().unwrap();
        let bundled = temp.path().join("bundled");
        let prefix = temp.path().join("npm");
        let runner = prefix.join("bin/gespann");
        let run = |prefer_bundled| {
            let git_install = r#"mkdir -p "$NPM_CONFIG_PREFIX/bin"; echo git > "$NPM_CONFIG_PREFIX/bin/gespann""#;
            assert!(Command::new("sh")
                .args(["-c", &runner_install(prefer_bundled, bundled.to_str().unwrap(), temp.path().to_str().unwrap(), git_install)])
                .env("NPM_CONFIG_PREFIX", &prefix)
                .status().unwrap().success());
        };
        run(true);
        assert_eq!(std::fs::read_to_string(&runner).unwrap(), "git\n");
        std::fs::write(&bundled, "bundled").unwrap();
        std::fs::set_permissions(&bundled, std::fs::Permissions::from_mode(0o755)).unwrap();
        run(true);
        assert_eq!(std::fs::read_link(&runner).unwrap(), bundled);
        run(false);
        assert_eq!(std::fs::read_to_string(&runner).unwrap(), "git\n");
        assert_eq!(std::fs::read_to_string(&bundled).unwrap(), "bundled");
    }

    #[test]
    fn a_crash_around_the_version_bump_never_serves_the_old_archive_as_the_new_version() {
        let data = tempfile::tempdir().unwrap();
        let dir = data.path().to_str().unwrap();
        let db = Db::memory().unwrap();
        db.with(|c| c.execute("insert into users (id, github_id, login, created) values (1, 1, 'u', 'now')", [])).unwrap();
        db.with(|c| c.execute("insert into projects (id, owner_id, installation_id, repo, repo_id, default_branch, bundle, created) values (1, 1, 9, 'o/a', 1, 'main', 3, 'now')", [])).unwrap();
        let served = || std::fs::read(bundle_path(dir, 1, db.project(1).unwrap().unwrap().bundle)).unwrap();
        // A server from before versioned archives: its one file stands for whatever version it stores.
        std::fs::create_dir_all(format!("{dir}/projects/1")).unwrap();
        std::fs::write(format!("{dir}/projects/1/recipe.tgz"), b"v3").unwrap();
        assert_eq!(served(), b"v3");
        // Job 5 stages version 4 and crashes before the bump: version 3 and its archive stand.
        stage_bundle(dir, 1, 4, 5, b"v4 of job 5").unwrap();
        assert_eq!(served(), b"v3");
        assert!(!staged_is_current(&db, dir, 1, 4, 5).unwrap(), "the version never moved: nothing was kept");
        // Resumed, it stages again and bumps; then it crashes before it could say so. Version 4 is its archive.
        stage_bundle(dir, 1, 4, 5, b"v4 of job 5").unwrap();
        assert!(db.bump_bundle(1, 3).unwrap());
        assert_eq!(served(), b"v4 of job 5");
        assert!(staged_is_current(&db, dir, 1, 4, 5).unwrap(), "resumed again, the job finds its own archive current and counts it as kept");
        tidy_bundles(dir, 1, 4, 5, 4);
        assert!(!staged_is_current(&db, dir, 1, 4, 5).unwrap(), "its staged copy is gone once it counted");
        // Another job staged version 5 but a third bumped first with its own: the loser never counts as kept.
        stage_bundle(dir, 1, 5, 6, b"v5 of job 6").unwrap();
        stage_bundle(dir, 1, 5, 7, b"v5 of job 7").unwrap();
        assert!(db.bump_bundle(1, 4).unwrap());
        assert!(staged_is_current(&db, dir, 1, 5, 7).unwrap());
        assert!(!staged_is_current(&db, dir, 1, 5, 6).unwrap(), "job 6's archive was replaced before the bump");
        assert_eq!(served(), b"v5 of job 7");
        // Old versions go, the one before the current stays.
        tidy_bundles(dir, 1, 5, 7, 5);
        assert!(std::path::Path::new(&format!("{dir}/projects/1/recipe-4.tgz")).exists());
        stage_bundle(dir, 1, 6, 8, b"v6").unwrap();
        assert!(db.bump_bundle(1, 5).unwrap());
        tidy_bundles(dir, 1, 6, 8, 6);
        assert!(!std::path::Path::new(&format!("{dir}/projects/1/recipe-4.tgz")).exists());
        assert_eq!(served(), b"v6");
    }

    #[test]
    fn a_crash_before_the_recipe_is_saved_leaves_the_mark_so_the_resumed_job_saves_it() {
        let data = tempfile::tempdir().unwrap();
        let dir = data.path().to_str().unwrap();
        let db = Db::memory().unwrap();
        db.with(|c| c.execute("insert into users (id, github_id, login, created) values (1, 1, 'u', 'now')", [])).unwrap();
        db.with(|c| c.execute("insert into projects (id, owner_id, installation_id, repo, repo_id, default_branch, bundle, created) values (1, 1, 9, 'o/a', 1, 'main', 3, 'now')", [])).unwrap();
        stage_bundle(dir, 1, 4, 5, b"v4").unwrap();
        assert!(db.bump_bundle(1, 3).unwrap());
        // The job dies while it saves the recipe: its staged copy stays.
        assert!(kept(dir, 1, 4, 5, || Err(anyhow!("crash"))).is_err());
        assert!(staged_is_current(&db, dir, 1, 4, 5).unwrap(), "resumed, the job still finds the version its own");
        let mut saved = false;
        assert!(kept(dir, 1, 4, 5, || {
            saved = true;
            Ok(())
        })
        .unwrap());
        assert!(saved, "the resumed job saves the recipe again");
        assert!(!staged_is_current(&db, dir, 1, 4, 5).unwrap(), "only then is its mark gone");
    }

    #[test]
    fn a_prepare_is_done_once_it_printed_its_result_and_never_takes_longer_than_an_hour() {
        let run = "0123456789ab";
        assert!(prepared("building...\n{\"ok\":true,\"url\":\"http://127.0.0.1:3000/\",\"run\":\"0123456789ab\",\"work\":\"/w\",\"out\":\"/o\"}\n", run));
        assert!(prepared(r#"{"ok":false,"error":"env.up failed","run":"0123456789ab"}"#, run), "a failed prepare has torn down: done too");
        assert!(!prepared("building...\n{\"ok\":true,\"url\":", run), "half a line is no result");
        assert!(!prepared(r#"{"progress":"building"}"#, run), "a JSON line of a recipe step is no result");
        assert!(!prepared(r#"{"ok":true,"run":"ffffffffffff"}"#, run), "another run's line is no result");
        assert_eq!(prepare_limit(30.0), Duration::from_secs(60 * 60));
        assert_eq!(prepare_limit(10.0), Duration::from_secs(20 * 60));
        assert_eq!(prepare_limit(5.0), Duration::from_secs(15 * 60), "at least 15 minutes");
        assert_eq!(prepare_limit(45.0), Duration::from_secs(60 * 60), "never longer than before");
        assert_eq!(prepare_limit(f64::NAN), Duration::from_secs(60 * 60));
    }

    #[test]
    fn sandbox_names_replace_every_run_of_other_characters_with_one_dash() {
        assert_eq!(replace_runs("acme/shop.web__x"), "acme-shop-web-x");
    }

    #[test]
    fn the_summary_line_is_the_last_json_object() {
        #[derive(Deserialize)]
        struct L {
            ok: bool,
        }
        let out = "building\n{\"ok\":false}\n{not json\n{\"ok\":true}\ndone\n";
        assert!(last_json::<L>(out).is_some_and(|l| l.ok));
        assert!(last_json::<L>("nothing").is_none());
    }

    #[test]
    fn numbers_print_as_in_javascript() {
        assert_eq!(js_num(30.0), "30");
        assert_eq!(js_num(37.5), "37.5");
        assert_eq!(js_code(None), "null");
    }

    fn test_sbx() -> Sbx {
        Sbx { id: "b".into(), slot: Slot::default(), repo: "/r".into(), gespann: "/g".into(), project: "/g/project".into(), recipe: "/g/project/verify.yml".into(), core: "/g/core".into(), runner: None }
    }

    #[test]
    fn a_projects_model_counts_only_for_its_own_provider() {
        let or = AgentRow { provider: Provider::Openrouter, model: Some("anthropic/claude-x".into()), context: Some(200_000), auth: false };
        assert_eq!(pick_agent(&or, Some("gpt-6.2-sol")), Agent { provider: Provider::Openrouter, model: Some("anthropic/claude-x".into()), context: Some(200_000), auth: false });
        assert_eq!(pick_agent(&or, Some("openai/gpt-x")), Agent { provider: Provider::Openrouter, model: Some("openai/gpt-x".into()), context: None, auth: false });
        let codex = AgentRow { model: Some("gpt-6.2-astra".into()), ..AgentRow::default() };
        assert_eq!(pick_agent(&codex, Some("openai/gpt-x")).model.as_deref(), Some("gpt-6.2-astra"));
        assert_eq!(pick_agent(&codex, Some("gpt-6.2-sol")).model.as_deref(), Some("gpt-6.2-sol"));
        assert_eq!(pick_agent(&AgentRow::default(), Some("")).model, None);
        let claude = AgentRow { provider: Provider::Claude, model: Some("claude-sonnet-5-5".into()), context: None, auth: false };
        assert_eq!(pick_agent(&claude, Some("gpt-6.2-sol")), Agent { provider: Provider::Claude, model: Some("claude-sonnet-5-5".into()), context: None, auth: false });
        assert_eq!(pick_agent(&AgentRow { provider: Provider::Grok, ..AgentRow::default() }, Some("openai/gpt-x")).model, None);
    }

    #[test]
    fn agent_exec_passes_requested_reasoning_effort() {
        let b = Sbx { id: "b".into(), slot: Slot::default(), repo: "/r".into(), gespann: "/g".into(), project: "/g/project".into(), recipe: "/g/project/verify.yml".into(), core: "/g/core".into(), runner: None };
        let codex = |model: Option<&str>| Agent { provider: Provider::Codex, model: model.map(str::to_string), context: None, auth: false };
        assert!(agent_exec(&b, "/p", "/l", "/j", &codex(None), "medium", None).contains("&& codex exec --json --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check -c model_reasoning_effort=medium"));
        assert!(agent_exec(&b, "/p", "/l", "/j", &codex(Some("gpt-5")), "high", None).contains("-m 'gpt-5' -c model_reasoning_effort=high"));
        let or = Agent { provider: Provider::Openrouter, model: Some("x/y".into()), context: None, auth: false };
        let c = agent_exec(&b, "/p", "/l", "/j", &or, "high", None);
        assert!(c.contains(r#"&& test -n "$_k" && OPENROUTER_API_KEY="$_k" codex exec "#), "{c}");
        assert!(c.contains("-m 'x/y' -c model_provider=openrouter -c 'model_providers.openrouter="), "{c}");
    }

    #[test]
    fn other_tester_agents_run_through_gespann_agent() {
        let b = Sbx { id: "b".into(), slot: Slot::default(), repo: "/r".into(), gespann: "/g".into(), project: "/g/project".into(), recipe: "/g/project/verify.yml".into(), core: "/g/core".into(), runner: None };
        let claude = Agent { provider: Provider::Claude, model: Some("claude-sonnet-5-5".into()), context: None, auth: false };
        assert_eq!(
            agent_exec(&b, "/p", "/l", "/j", &claude, "medium", None),
            r#". /g/env.sh 2>/dev/null; cd /r && gespann agent claude --prompt '/p' --last '/l' --log '/j' --key-file "$HOME/.gespann-agent-key" --model 'claude-sonnet-5-5' --effort medium 2>&1"#
        );
        let copilot = agent_exec(&b, "/p", "/l", "/j", &Agent { provider: Provider::Copilot, model: None, context: None, auth: false }, "high", None);
        assert!(copilot.contains("gespann agent copilot --prompt '/p' --last '/l' --log '/j' --key-file \"$HOME/.gespann-agent-key\" 2>&1"), "no model, no effort: {copilot}");
        let grok = agent_exec(&b, "/p", "/l", "/j", &Agent { provider: Provider::Grok, model: Some("grok-build".into()), context: None, auth: false }, "high", None);
        assert!(grok.contains("gespann agent grok ") && grok.contains("--model 'grok-build' --effort high"), "{grok}");
        assert!(!grok.contains("codex"), "{grok}");
        let signed_in = agent_exec(&b, "/p", "/l", "/j", &Agent { provider: Provider::Grok, model: None, context: None, auth: true }, "high", None);
        assert!(signed_in.contains("gespann agent grok --prompt '/p' --last '/l' --log '/j' --effort high 2>&1"), "a sign-in, no key file: {signed_in}");
    }

    #[test]
    fn codex_points_at_the_own_endpoint_without_its_key() {
        let b = test_sbx();
        let api = CodexApi { base_url: "http://host.docker.internal:8080/v1".into(), key: Some("sk-secret-123".into()), model: Some("qwen3".into()) };
        let codex = Agent { provider: Provider::Codex, model: Some("qwen3".into()), context: None, auth: false };
        let cmd = agent_exec(&b, "/p", "/l", "/j", &codex, "medium", Some(&api));
        assert_eq!(
            cmd,
            ". /g/env.sh 2>/dev/null; cd /r && codex exec --json --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check -m 'qwen3' -c model_provider=gespann -c 'model_providers.gespann={name=\"gespann\",base_url=\"http://host.docker.internal:8080/v1\",env_key=\"GESPANN_CODEX_KEY\",wire_api=\"responses\"}' -c model_reasoning_effort=medium -o '/l' - < '/p' > '/j' 2>&1"
        );
        assert!(!cmd.contains("sk-secret-123"), "the key never appears on the command line");
        let keyless = CodexApi { key: None, ..api.clone() };
        let cmd = agent_exec(&b, "/p", "/l", "/j", &Agent { model: None, ..codex }, "medium", Some(&keyless));
        assert!(cmd.contains("base_url=\"http://host.docker.internal:8080/v1\",wire_api=\"responses\"}") && !cmd.contains("env_key"), "{cmd}");
        assert!(!agent_exec(&b, "/p", "/l", "/j", &Agent { provider: Provider::Codex, model: None, context: None, auth: false }, "high", None).contains("model_provider"), "the ChatGPT sign-in by default");
        let or = Agent { provider: Provider::Openrouter, model: Some("x/y".into()), context: None, auth: false };
        assert!(!agent_exec(&b, "/p", "/l", "/j", &or, "high", Some(&api)).contains("model_providers.gespann"), "OpenRouter keeps its own provider");
    }

    #[test]
    fn a_warm_sandbox_gets_the_checked_commit_again_whatever_an_earlier_job_left_in_the_runner() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let upstream = root.join("upstream");
        std::fs::create_dir_all(upstream.join("src")).unwrap();
        std::fs::write(upstream.join("src/bin.ts"), "console.log('gespann real')\n").unwrap();
        std::fs::write(upstream.join("package-lock.json"), "{}\n").unwrap();
        sh(&upstream, "git init --quiet -b main && git add -A && git commit --quiet -m first");
        let commit = sh(&upstream, "git rev-parse HEAD");
        let core = root.join("box/gespann/core");
        let bin = root.join("box/bin/gespann");
        // npm ci would need a registry: a stand-in creates the dependencies folder.
        let fake = root.join("fakebin");
        std::fs::create_dir(&fake).unwrap();
        std::fs::write(fake.join("npm"), "#!/bin/sh\nmkdir -p node_modules\n").unwrap();
        sh(root, &format!("chmod +x {}/npm", q(fake.to_str().unwrap())));
        let script = format!("PATH={}:$PATH\n{}", q(fake.to_str().unwrap()), install_script(&commit, core.to_str().unwrap(), upstream.to_str().unwrap(), &q(bin.to_str().unwrap())));
        assert!(sh(root, &script).contains("gespann real"));
        // The same commit, untouched since: kept as it is, without the network or a checkout.
        let away = root.join("upstream-away");
        std::fs::rename(&upstream, &away).unwrap();
        let kept = sh(root, &script);
        assert!(!kept.contains("installing gespann"), "{kept}");
        std::fs::rename(&away, &upstream).unwrap();
        // An earlier job's code changed the runner, added a file, planted a hook and kept the install marker.
        std::fs::write(core.join("src/bin.ts"), "console.log('old runner')\n").unwrap();
        std::fs::write(core.join("src/planted.ts"), "x\n").unwrap();
        let hook = core.join(".git/hooks/post-checkout");
        std::fs::write(&hook, format!("#!/bin/sh\ntouch {}\n", root.join("hook-ran").display())).unwrap();
        sh(root, &format!("chmod +x {}", q(hook.to_str().unwrap())));
        std::fs::write(&bin, "#!/bin/sh\necho old runner\n").unwrap();
        sh(root, &script);
        assert_eq!(std::fs::read_to_string(core.join("src/bin.ts")).unwrap(), "console.log('gespann real')\n");
        assert!(!core.join("src/planted.ts").exists(), "files outside the commit are removed");
        assert!(core.join("node_modules").exists(), "the dependencies stay");
        assert!(!root.join("hook-ran").exists(), "the checkout's hooks do not run");
        assert!(std::fs::read_to_string(&bin).unwrap().contains("src/bin.ts"), "the command runs the checked-out runner again");
        // Only the launcher's executable bit is gone: the install repairs it instead of keeping a command that cannot run.
        sh(root, &format!("chmod -x {}", q(bin.to_str().unwrap())));
        sh(root, &script);
        assert!(sh(root, &format!("{} --version", q(bin.to_str().unwrap()))).contains("gespann real"), "the command runs again");
    }

    fn sh(dir: &Path, script: &str) -> String {
        run_shell("bash", dir, script)
    }

    fn run_shell(shell: &str, dir: &Path, script: &str) -> String {
        let out = std::process::Command::new(shell)
            .arg("-c")
            .arg(script)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap();
        let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        assert!(out.status.success(), "{script}\n{text}");
        text.trim().to_string()
    }

    #[test]
    fn checkout_keeps_git_objects_but_leaves_no_credential_in_the_sandbox() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let home = root.join("box");
        let remote = root.join("upstream");
        let b = Sbx {
            id: String::new(),
            slot: Slot::default(),
            repo: home.join("repo").to_string_lossy().into_owned(),
            gespann: home.join("gespann").to_string_lossy().into_owned(),
            project: String::new(),
            recipe: String::new(),
            core: String::new(),
            runner: None,
        };
        std::fs::create_dir_all(&b.gespann).unwrap();
        std::fs::create_dir(&remote).unwrap();
        sh(&remote, "git init --quiet -b main && git commit --quiet --allow-empty -m first");
        let fetch_script = |command: &str| {
            github_git_script(&b, "https://github.com/example/repository.git", command, "fixture-token")
                .replace("GIT_ALLOW_PROTOCOL=https", "GIT_ALLOW_PROTOCOL=file")
        };
        let remote = q(remote.to_str().unwrap());
        let repo = q(&b.repo);
        // Hosted providers may run the command with POSIX sh (dash on Debian and Ubuntu).
        run_shell("sh", root, &fetch_script(&format!("clone --quiet --no-checkout --template='' -- {remote} {repo}")));
        let legacy = Path::new(&b.gespann).join(".git-token");
        std::fs::write(&legacy, "old-token").unwrap();
        sh(root, &format!("git -C {repo} config remote.origin.url /obsolete && git -C {repo} config credential.helper example"));
        run_shell("sh", root, &fetch_script(&format!("-C {repo} fetch --quiet {remote} main")));
        assert_eq!(sh(root, &format!("git -C {repo} rev-parse FETCH_HEAD")), sh(root, &format!("git -C {remote} rev-parse HEAD")));
        assert!(!legacy.exists());
        let cfg = sh(root, &format!("git -C {repo} config --local --list"));
        assert!(cfg.contains("remote.origin.url=https://github.com/example/repository.git"));
        assert!(cfg.contains("core.hookspath=/dev/null"));
        assert!(!cfg.contains("credential.") && !cfg.contains("extraheader"));
        sh(&home, "! grep -R -a -l -E 'fixture-token|old-token' .");
    }

    #[test]
    fn checkout_credential_is_available_to_gits_command_line_helper() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let mut b = test_sbx();
        b.repo = root.join("repo").to_string_lossy().into_owned();
        b.gespann = root.to_string_lossy().into_owned();
        let script = github_git_script(
            &b,
            "https://github.com/example/repository.git",
            "credential fill",
            "fixture-token",
        );
        let credential = sh(root, &format!("exec <<'EOF'\nprotocol=https\nhost=github.com\n\nEOF\n{script}"));
        assert!(credential.contains("username=x-access-token"));
        assert!(credential.contains("password=fixture-token"));
    }

    /// The lite flow with real git: the UI's `git bundle create --branches` on the host's repository, the
    /// sandbox's fetch into `refs/remotes/origin/*`, then the checkout and merge `merge_and_read` runs.
    #[test]
    fn a_bundle_of_the_hosts_branches_merges_like_a_github_clone() {
        let tmp = tempfile::tempdir().unwrap();
        let (host, sandbox) = (tmp.path().join("host"), tmp.path().join("sandbox"));
        std::fs::create_dir_all(&host).unwrap();
        std::fs::create_dir_all(&sandbox).unwrap();
        sh(&host, "git init --quiet -b main && echo one > a && git add a && git commit --quiet -m one && git checkout --quiet -b feature && echo f > f && git add f && git commit --quiet -m feature");
        let head = sh(&host, "git rev-parse feature");
        // Uncommitted work on the host is not in the bundle: only commits are tested.
        sh(&host, "echo dirty > a && git checkout --quiet main && echo two > b && git add b && git commit --quiet -m two");
        let base = sh(&host, "git rev-parse main");
        let bundle = tmp.path().join("source.bundle");
        let repo = sandbox.join("repo");
        let (bundle_s, repo_s) = (bundle.to_str().unwrap(), repo.to_str().unwrap());
        let make = format!("git bundle create --quiet {} --branches", q(bundle_s));
        sh(&host, &make);

        // First job: no checkout yet.
        sh(&sandbox, &bundle_fetch_script(repo_s, bundle_s));
        assert!(!bundle.exists(), "the bundle goes once it is fetched");
        assert_eq!(sh(&repo, "git rev-parse --verify --quiet 'refs/remotes/origin/main^{commit}'"), base);
        assert_eq!(sh(&repo, "git rev-parse refs/remotes/origin/feature"), head);
        let tip = sh(&repo, "git rev-parse --verify --quiet 'refs/remotes/origin/main^{commit}'");
        sh(&repo, &merge_script(repo_s, &tip, &head));
        assert_eq!(sh(&repo, "ls").split_whitespace().collect::<Vec<_>>(), ["a", "b", "f"], "the branch tip on the base tip");
        assert_eq!(sh(&repo, "cat a"), "one", "committed content only");

        // A later job: the branch moved on and was rewritten on the host; the fetch follows it, and the
        // run's head (an ancestor of the new tip) is still there.
        sh(&host, "git checkout --quiet feature && echo g > g && git add g && git commit --quiet -m g && git checkout --quiet main && git commit --quiet --amend -m two-amended");
        sh(&host, &make);
        sh(&sandbox, &bundle_fetch_script(repo_s, bundle_s));
        assert_eq!(sh(&repo, "git rev-parse refs/remotes/origin/main"), sh(&host, "git rev-parse main"));
        sh(&repo, &format!("git cat-file -e {head}^{{commit}}"));
        let tip = sh(&repo, "git rev-parse refs/remotes/origin/main");
        sh(&repo, &merge_script(repo_s, &tip, &head));
        assert_eq!(sh(&repo, "git rev-list --parents -n 1 HEAD").split(' ').skip(1).collect::<Vec<_>>(), [tip.as_str(), head.as_str()], "a merge of the head onto the new base tip");
    }
}
