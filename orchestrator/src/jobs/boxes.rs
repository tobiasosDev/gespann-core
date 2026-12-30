//! A project's sandbox and what every job does with it first: take one, install gespann, bring the
//! repo and the project's current recipe into it, and save the recipe back as the project's bundle.

use futures::future::{BoxFuture, FutureExt, Shared};
use std::path::Path;
use std::time::Duration;

use anyhow::{anyhow, bail, Context as _, Result};
use base64::Engine;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{cut, never, tail, Cx};
use crate::codex::{Agent, Provider};
use crate::config::{CheckoutTransport, CodexApi, CODEX_KEY_VAR};
use crate::db::{AgentRow, Db, LateConfirmation, Project, Slot, SlotCleanup, Usage};
use crate::journal::Long;
use crate::sandbox::scripts::{install_script, q};
use crate::sandbox::{CreateOpts, LongResult, Purpose, SharedCleanup};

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
    }
}

#[derive(Debug)]
pub(super) struct SandboxLost;

impl std::fmt::Display for SandboxLost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("The original sandbox state could not be recovered")
    }
}

impl std::error::Error for SandboxLost {}

/// The sandbox a job's journal belongs to: its slot, provider, ID, and the generation marker the
/// job wrote on its disk.
#[derive(Serialize, Deserialize)]
struct Binding {
    slot: i64,
    provider: String,
    id: String,
    generation: String,
}

const BINDING: &str = "sandbox.binding";

/// How long a run waits for the sandbox an older run of its PR still holds.
const OLDER_RUN_WAIT: Duration = Duration::from_secs(20);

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
    let fork = cx.jr.fork;
    let provider = cx.ctx.sandbox_scope_of(sb)?;
    let on_provider = |slot: &Slot| slot.provider.as_deref().is_none_or(|key| key == provider);
    if db.slots(p.id)?.iter().any(|slot| slot.job_id == Some(cx.job.id) && !on_provider(slot)) {
        bail!("This job's sandbox belongs to a different provider. Start a new run on the current provider.");
    }
    let binding: Option<Binding> = db.step_get(cx.job.id, BINDING)?.map(|s| serde_json::from_str(&s)).transpose()?;
    let fresh = db.step_get(cx.job.id, "sandbox.fresh")?.is_some();
    // A journal from a worker before sandbox binding: the run's first prompt input, which that worker wrote
    // through the file API before its first test, stands in for the marker.
    let mut legacy = None;
    if let Some(saved) = &binding {
        let held = db.slot(saved.slot)?.is_some_and(|s| s.job_id == Some(cx.job.id) && s.sandbox_id == saved.id);
        if !held || provider != saved.provider {
            return Err(SandboxLost.into());
        }
    } else if cx.job.restarts > 0 && !fresh {
        let held = db.slots(p.id)?.iter().any(|s| s.job_id == Some(cx.job.id));
        let has_work = db.has_sandbox_steps(cx.job.id)? || !db.open_procs(cx.job.id)?.is_empty();
        if held || has_work {
            // Without a slot it still holds, or before its first test, the journal cannot be verified.
            let run = match cx.job.run_id { Some(id) if held => db.run(id)?, _ => None };
            let Some(run) = run else { return Err(SandboxLost.into()) };
            legacy = Some(super::run::gespann_ids(&run).0);
        }
    }
    let force_new = binding.is_none() && fresh;
    let take = || if force_new { Ok(None) } else if fork { db.own_fork_slot(p.id, cx.job.id) } else { db.take_slot_on(p.id, cx.job.id, Some(&provider)) };
    if binding.is_none() && !fresh && !fork && cx.job.restarts == 0 {
        wait_for_older_run(cx, p, &provider).await?;
    }
    let mut slot = take()?;
    // A sandbox deleted by hand, or made by the provider the instance used before, is replaced.
    while let Some(s) = slot.clone() {
        if sb.exists(&s.sandbox_id).await? {
            if binding.as_ref().is_some_and(|b| b.slot != s.id) || (legacy.is_some() && s.job_id != Some(cx.job.id)) {
                return Err(SandboxLost.into());
            }
            // A resumed job may still have commands in this sandbox. Switch images on a new job.
            if binding.is_some() || cx.job.restarts != 0 || sb.matches_image(&s.sandbox_id).await? {
                if s.provider.is_none() {
                    db.bind_legacy_slot(s.id, &provider)?;
                }
                break;
            }
            cx.log(&format!("sandbox {} is from an earlier Lite build; replacing it", s.sandbox_id));
            sb.remove(&s.sandbox_id).await?;
        } else {
            if binding.is_some() || legacy.is_some() {
                return Err(SandboxLost.into());
            }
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
            let retained = cx.retained_project_slots();
            let more = if n == 0 {
                ""
            } else if retained > 1 && db.retained_slot_ids(p.id, &provider, retained)?.contains(&s.id) {
                ", a second sandbox for parallel work: it is stopped when the job ends and reused for parallel runs"
            } else {
                ", an extra sandbox for parallel work: it is deleted when the job ends"
            };
            cx.log(&format!("created sandbox {id} ({}){more}", sb.kind()));
            s
        }
    };
    crate::timing::measured(1, "Sandbox start", ensure_running(cx, &slot.sandbox_id)).await?;
    let b = sbx(cx, slot);
    let marker = format!("{}/.gespann-job-generation", sb.home(&b.id));
    if let Some(saved) = binding {
        if sb.read_file(&b.id, &marker).await?.as_deref() != Some(saved.generation.as_str()) {
            return Err(SandboxLost.into());
        }
    } else {
        if let Some(gid) = &legacy {
            if sb.read_file(&b.id, &format!("{}/runs/{gid}/work/prompt.input.json", b.gespann)).await?.is_none() {
                return Err(SandboxLost.into());
            }
        }
        let generation = hex::encode(rand::random::<[u8; 16]>());
        sb.write_file(&b.id, &marker, generation.as_bytes()).await?;
        let binding = Binding { slot: b.slot.id, provider, id: b.id.clone(), generation };
        db.step_put(cx.job.id, BINDING, &serde_json::to_string(&binding)?)?;
    }
    // Only look up ambiguous starts after proving that this is their original disk.
    for (step, mut proc) in db.open_procs(cx.job.id)? {
        if proc.sandbox_id != b.id {
            return Err(SandboxLost.into());
        }
        if proc.acked {
            continue;
        }
        if !sb.recoverable_process_starts() {
            cx.log("The sandbox service did not confirm a process start and cannot look it up.");
            return Err(SandboxLost.into());
        }
        match sb.find_process_start(&b.id, proc.pid).await {
            Ok(true) => {
                proc.acked = true;
                db.proc_put(cx.job.id, &step, &proc)?;
            }
            Ok(false) => {} // Repeating the same handle is safe if an original request is still in flight.
            Err(e) => {
                cx.log(&format!("could not verify the process receipt: {e:#}"));
                return Err(SandboxLost.into());
            }
        }
    }
    if let Err(e) = install_gespann(cx, &b, key).await {
        stop_sandbox(cx, &b).await;
        return Err(e);
    }
    Ok(b)
}

/// A new push starts while the run it replaces still stops, and that run's sandbox has just built the same PR:
/// a short wait for it beats building on another one. Not for an extra sandbox, which is deleted when its job
/// ends, nor for one in cleanup quarantine, whose stop may never be confirmed.
async fn wait_for_older_run(cx: &Cx<'_>, p: &Project, provider: &str) -> Result<()> {
    let Some(run) = cx.job.run_id else { return Ok(()) };
    let db = &cx.ctx.db;
    let until = tokio::time::Instant::now() + OLDER_RUN_WAIT;
    let mut said = false;
    while let Some(slot) = db.older_run_slot(p.id, run, provider)? {
        if tokio::time::Instant::now() >= until || !db.retained_slot_ids(p.id, provider, cx.retained_project_slots())?.contains(&slot.id) {
            break;
        }
        if !said {
            cx.log(&format!("sandbox {} still belongs to an older run of this PR; waiting up to {} s for it", slot.sandbox_id, OLDER_RUN_WAIT.as_secs()));
            said = true;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
        if cx.stopped() {
            bail!("run cancelled before sandbox");
        }
    }
    Ok(())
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
    if prefer_bundled {
        format!("set -e\nmkdir -p {} \"$NPM_CONFIG_PREFIX/bin\"\nrm -f \"$NPM_CONFIG_PREFIX/bin/gespann\"\nln -s {} \"$NPM_CONFIG_PREFIX/bin/gespann\"", q(dir), q(bundled))
    } else {
        // Switching to Git must not write through the link to the image runner.
        format!("[ ! -L \"$NPM_CONFIG_PREFIX/bin/gespann\" ] || rm \"$NPM_CONFIG_PREFIX/bin/gespann\"\n{git_install}")
    }
}

fn git_runner_install(git_ref: &str, core: &str, url: &str, bin: &str) -> String {
    // `install_script` already checks that `$bin` is an executable regular file with the exact launcher
    // for `core`, so a launcher owned by another runner triggers reinstall without breaking offline reuse.
    install_script(git_ref, core, url, bin)
}

fn bundled_install_script(gespann: &str, dir: &str, archive: &str, digest: &str) -> String {
    let gespann = q(gespann);
    let dir = q(dir);
    let archive = q(archive);
    let digest = q(digest);
    format!(
        r#"set -e
dir={dir}
archive={archive}
node -e 'const fs = require("fs"), crypto = require("crypto"); if (crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex") !== process.argv[2]) process.exit(1)' "$archive" {digest}
rm -rf "$dir"
mkdir -p "$dir"
tar -xzf "$archive" -C "$dir"
(cd "$dir" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --prefer-offline)
rm -f "$archive"
for old in {gespann}/runner-*; do
    [ -e "$old" ] || [ -L "$old" ] || continue
    [ "$old" = "$dir" ] && continue
    rm -rf "$old"
done
bin="$(npm prefix -g)/bin/gespann"
mkdir -p "$(dirname "$bin")"
rm -f "$bin"
printf '#!/bin/sh\nexec node "%s/src/bin.ts" "$@"\n' "$dir" > "$bin"
chmod +x "$bin"
"$bin" --version"#
    )
}

async fn bundled_install(cx: &Cx<'_>, b: &Sbx) -> Result<String> {
    const BYTES: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/runner.tar.gz"));
    static HASH: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| hex::encode(Sha256::digest(BYTES)));
    let dir = format!("{}/runner-{}", b.gespann, *HASH);
    let archive = format!("{dir}.tar.gz");
    cx.sb().exec(&b.id, &format!("mkdir -p {}", q(&b.gespann)), 30).await?;
    cx.sb().write_file(&b.id, &archive, BYTES).await?;
    Ok(bundled_install_script(&b.gespann, &dir, &archive, &HASH))
}

/// The runner the install under `key` fetches, as the worker establishes it on its own side (runner.rs). Journaled,
/// so the key decision a run makes before it takes a sandbox (run.rs `key_plan`) and the install agree.
pub(crate) async fn runner_of(cx: &Cx<'_>, key: &str) -> Result<crate::runner::Runner> {
    let cfg = &cx.ctx.cfg;
    cx.jr
        .step(&format!("{key}.runner"), || async {
            // Without GESPANN_REF the runner is the worker's own (bundled, or Lite's image runner): this version.
            if cfg.gespann_ref.is_empty() { return Ok(crate::runner::Runner::bundled(&cfg.gespann_ref)); }
            let stop = || cx.stopped();
            tokio::select! {
                biased;
                () = crate::sandbox::until_cancelled(&stop) => anyhow::bail!("run cancelled during runner lookup"),
                runner = crate::runner::establish(&cfg.gespann_source, &cfg.gespann_ref) => Ok(runner),
            }
        })
        .await
}

/// The building blocks the server's module adds (docs/kits.md), which the server left in the data directory
/// both share: brings them into the sandbox. Returns the script line that points the runner at them, or that
/// removes what an earlier job left.
async fn host_blocks(cx: &Cx<'_>, b: &Sbx) -> Result<String> {
    let dest = format!("{}/blocks.json", b.gespann);
    match std::fs::read(Path::new(&cx.ctx.cfg.data_dir).join("blocks.json")) {
        Ok(blocks) => {
            cx.sb().exec(&b.id, &format!("mkdir -p {}", q(&b.gespann)), 30).await?;
            cx.sb().write_file(&b.id, &dest, &blocks).await?;
            Ok(format!("printf 'export GESPANN_BLOCKS=%s\\n' {} >> {}/env.sh", q(&q(&dest)), b.gespann))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(format!("rm -f {}", q(&dest))),
        Err(e) => Err(e).context("could not read the server's building blocks"),
    }
}

/// Installs the runner established by `runner_of`, resets `env.sh`, and journals the install step.
async fn install_gespann(cx: &Cx<'_>, b: &Sbx, key: &str) -> Result<()> {
    let cfg = &cx.ctx.cfg;
    let runner = runner_of(cx, key).await?;
    let lite = cfg.lite && cfg.gespann_ref.is_empty();
    let bundled = "/usr/local/bin/gespann-lite-runner";
    let step_complete = cx.jr.step_done(&format!("{key}.checked"))?;
    let already_in_image = lite && !step_complete && cx.sb().exec(&b.id, &format!("test -x {bundled}"), 30).await?.exit_code == Some(0);
    let install = if step_complete || already_in_image {
        ":".to_owned()
    } else if cfg.gespann_ref.is_empty() {
        bundled_install(cx, b).await?
    } else {
        git_runner_install(runner.fetch(), &b.core, &crate::runner::git_url(&cfg.gespann_source), "\"$(npm prefix -g)/bin/gespann\"")
    };
    let mut script = vec![runner_install(already_in_image, bundled, &b.gespann, &install)];
    // env.sh is the provider's to fill; emptied first, so a job never sources what an older script left.
    script.push(format!(": > {}/env.sh", b.gespann));
    if !step_complete {
        script.push(host_blocks(cx, b).await?);
    }
    if let Some(extra) = cx.sb().job_script() {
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
    Ok(())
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
    let timeout = cx.within_job(key, timeout).await?;
    let done = |tail: &str| prepared(tail, run);
    let observe = crate::timing::prepare_observer(key, cx.jr.clone());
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
fn provider_flags(api: &CodexApi, relay: Option<&str>) -> String {
    let key = if api.key.is_some() { format!(",env_key=\"{CODEX_KEY_VAR}\"") } else { String::new() };
    let provider = format!("model_providers.gespann={{name=\"gespann\",base_url=\"{}\"{key},wire_api=\"responses\"}}", relay.unwrap_or(&api.base_url));
    format!(" -c model_provider=gespann -c {}", q(&provider))
}

struct AgentFiles<'a> {
    prompt: &'a str,
    last: &'a str,
    log: &'a str,
    repair: bool,
}

/// Runs one agent step (setup, tester, repair, suggestion, release notes) under the journal: `signin` keys
/// its credential, `launch` its process, `files` are its prompt, last message and log. How its credential
/// reaches the sandbox is `delivery::route`'s decision: an API key whose client takes a base address stays
/// outside the sandbox when the operator configured the model relay for this sandbox kind, and the sandbox
/// gets a token for this step only (model_relay.rs). From then on the relay's end of the step is judged
/// first (`model_relay::judge`): a relay failure is a `RelayFault` (could not test), never the agent's
/// result and never the key instead.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn agent_step(cx: &Cx<'_>, b: &Sbx, owner: i64, agent: &Agent, signin: &str, launch: &str, files: [&str; 3], effort: &str, wait: Long<'_>) -> Result<LongResult> {
    let result = agent_step_inner(cx, b, owner, agent, signin, launch, files, effort, wait).await;
    let Ok(mut r) = result else { return result };
    let (usage, tail) = take_usage(&r.tail);
    if let Some(u) = usage {
        r.tail = tail;
        let provider = serde_json::to_value(agent.provider).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default();
        if let Err(e) = cx.ctx.db.record_usage(cx.jr.job_id, launch, &provider, agent.model.as_deref(), &u) {
            cx.log(&format!("✗ could not record the step's tokens: {e:#}"));
        }
    }
    Ok(r)
}

/// The `turn.completed` line Codex printed last (see `agent_command`), and the output without it.
pub(crate) fn take_usage(tail: &str) -> (Option<Usage>, String) {
    #[derive(serde::Deserialize)]
    struct Turn {
        r#type: String,
        usage: Usage,
    }
    let mut usage = None;
    let rest: Vec<&str> = tail
        .split('\n')
        .filter(|l| {
            let found = l.starts_with('{') && l.contains("\"turn.completed\"");
            if found {
                usage = serde_json::from_str::<Turn>(l).ok().filter(|t| t.r#type == "turn.completed").map(|t| t.usage).or(usage);
            }
            !found
        })
        .collect();
    (usage, rest.join("\n"))
}

#[allow(clippy::too_many_arguments)]
async fn agent_step_inner(cx: &Cx<'_>, b: &Sbx, owner: i64, agent: &Agent, signin: &str, launch: &str, files: [&str; 3], effort: &str, wait: Long<'_>) -> Result<LongResult> {
    let timeout = wait.timeout;
    // The relay's outcome comes before anything else of the step: a fault the relay recorded (the same write
    // put it here), or the outcome judged at the step's end. On this worker, a takeover or a restarted one,
    // whatever the relay's configuration is now.
    if let Some(outcome) = cx.jr.stored::<Option<String>>(&crate::model_relay::outcome_key(signin))? {
        crate::model_relay::revoke(&cx.ctx.db, cx.jr.job_id, signin)?;
        return match outcome {
            Some(reason) => Err(crate::model_relay::RelayFault(reason).into()),
            None => cx.jr.stored(launch)?.ok_or_else(|| anyhow!("the agent's process result was not recorded")),
        };
    }
    let route = crate::delivery::route(cx.ctx, &cx.jr, signin, launch, owner, cx.sb().relay_kind(), agent, timeout).await?;
    let grant = match &route {
        crate::delivery::Route::Relay(g) => Some(g),
        _ => None,
    };
    let files = AgentFiles { prompt: files[0], last: files[1], log: files[2], repair: launch == "repair.codex" };
    let command = agent_command(b, files, agent, effort, cx.ctx.cfg.codex_api.as_ref(), grant.map(|g| g.url.as_str()));
    let run = || cx.jr.long(cx.sb(), &b.id, launch, &command, wait);
    let step_ms = timeout.as_millis() as i64;
    let Some(grant) = grant else {
        return crate::codex::with_route(cx.ctx, &cx.jr, signin, owner, cx.sb(), &b.id, agent, step_ms, launch, &route, run).await;
    };
    // Checked before the token goes in; once, so a takeover attaches to the running step. Unreachable from
    // inside the sandbox is no reason to hand it the key instead: code in it could cause that.
    let unreachable: Option<String> = cx.jr.step(&format!("{signin}.relay-ready"), || relay_probe(cx, b, grant.origin())).await?;
    if let Some(why) = unreachable {
        grant.finish()?;
        let reason = crate::model_relay::settle_outcome(&cx.ctx.db, cx.jr.job_id, signin, Some(format!(
            "the sandbox could not reach the model relay at {} ({why}). Check that sandboxes can reach it (docs/self-host.md#tester-model-relay), then retry.",
            crate::config::shown_address(grant.origin())
        )))?;
        return Err(crate::model_relay::RelayFault(reason.unwrap_or_else(|| "the sandbox could not reach the model relay. Retry the run.".into())).into());
    }
    let result = crate::codex::with_route(cx.ctx, &cx.jr, signin, owner, cx.sb(), &b.id, agent, step_ms, launch, &route, run).await;
    // Revoked and judged before the result is used. The first outcome stored stands (a fault the relay
    // recorded meanwhile wins), so a takeover replays the same one.
    let ended = match &result {
        Ok(r) if r.timed_out => crate::model_relay::Ended::TimedOut,
        Ok(r) if r.exit_code == Some(0) => crate::model_relay::Ended::Succeeded,
        Ok(_) => crate::model_relay::Ended::Failed,
        // The worker could not start or follow the process (a lost start acknowledgement, a sandbox API
        // error): no exit is known. Nothing is judged or revoked, so a replay attaches to the same process
        // through its handle on the same grant, as without the relay. A fault the relay recorded decides.
        Err(_) => {
            if let Some(Some(reason)) = cx.jr.stored::<Option<String>>(&crate::model_relay::outcome_key(signin))? {
                grant.finish()?;
                return Err(crate::model_relay::RelayFault(reason).into());
            }
            return result;
        }
    };
    let decided = match crate::model_relay::judge(&grant.finish()?, ended) {
        crate::model_relay::Judged::CouldNotTest(reason) => Some(reason),
        crate::model_relay::Judged::Own => None,
        // A takeover by a worker without this relay cannot ask the sandbox about it.
        crate::model_relay::Judged::AskSandbox if grant.url.is_empty() => {
            Some("the model relay this step started with is no longer configured on this worker, so whether the sandbox still reached it cannot be told. Retry the run.".into())
        }
        crate::model_relay::Judged::AskSandbox => match relay_probe(cx, b, grant.origin()).await {
            Ok(None) => None,
            Ok(Some(why)) => Some(format!(
                "the sandbox lost the model relay at {} during the step ({why}). Check that sandboxes can reach it (docs/self-host.md#tester-model-relay), then retry.",
                crate::config::shown_address(grant.origin())
            )),
            // Whether the sandbox still reaches the relay is unknown: so is whether the agent's end was its own.
            // (The provider's error can echo the probe's command, which names the relay's path.)
            Err(_) => Some("the worker could not ask the sandbox whether it still reaches the model relay. Retry the run.".into()),
        },
    };
    if let Some(reason) = crate::model_relay::settle_outcome(&cx.ctx.db, cx.jr.job_id, signin, decided)? {
        return Err(crate::model_relay::RelayFault(reason).into());
    }
    result
}

/// None when the sandbox reaches the relay at `origin`, otherwise what went wrong there (the connect error,
/// the address it tried), for the run's reason. Asked inside the sandbox: only its answer counts for it.
async fn relay_probe(cx: &Cx<'_>, b: &Sbx, origin: &str) -> Result<Option<String>> {
    let probe = format!(
        "node -e {} {}",
        q(r#"const u=process.argv[1];fetch(u,{signal:AbortSignal.timeout(5000)}).then(async r=>{const t=await r.text();if(r.ok&&t==='ready')process.exit(0);console.log('HTTP '+r.status);process.exit(1)},e=>{const c=e.cause||e;console.log([c.code||c.name,c.address&&c.address+':'+c.port,c.message].filter(Boolean).join(' '));process.exit(1)})"#),
        q(&format!("{origin}/model/healthz"))
    );
    let r = cx.sb().exec(&b.id, &with_env(b, &probe), 20).await?;
    if r.exit_code == Some(0) {
        return Ok(None);
    }
    let said = r.stdout.trim().lines().last().unwrap_or("").chars().take(200).collect::<String>();
    Ok(Some(if said.is_empty() { format!("exit {}", js_code(r.exit_code)) } else { said }))
}

#[cfg(test)]
pub(crate) fn agent_exec(
    b: &Sbx,
    prompt_file: &str,
    last_file: &str,
    jsonl_file: &str,
    agent: &Agent,
    effort: &str,
    api: Option<&CodexApi>,
) -> String {
    agent_command(b, AgentFiles { prompt: prompt_file, last: last_file, log: jsonl_file, repair: false }, agent, effort, api, None)
}

/// The command of one agent step: Codex (`codex exec`, on the ChatGPT plan or OpenRouter) or another
/// tester agent through `gespann agent`. Each writes its last message to `last_file` and its output to
/// `jsonl_file`. `effort` is Codex's reasoning effort; Claude Code and Grok take the same levels.
/// `api`: the instance's own endpoint (`CODEX_BASE_URL`), which Codex then runs against instead of the
/// ChatGPT sign-in. `relay`: the model relay's address for this step, which replaces the provider's own.
fn agent_command(b: &Sbx, files: AgentFiles<'_>, agent: &Agent, effort: &str, api: Option<&CodexApi>, relay: Option<&str>) -> String {
    let AgentFiles { prompt: prompt_file, last: last_file, log: jsonl_file, repair } = files;
    if let Some(cli) = agent.provider.cli() {
        let model = agent.model.as_deref().filter(|m| !m.is_empty()).map(|m| format!(" --model {}", q(m))).unwrap_or_default();
        // Copilot's levels depend on the model, and a level its model lacks fails the run.
        let effort = if agent.provider == Provider::Copilot { String::new() } else { format!(" --effort {effort}") };
        // Grok signed in with xAI reads its own auth.json; every other agent gets its key from the file.
        let key = if agent.auth { String::new() } else { format!(r#" --key-file "$HOME/{}""#, crate::codex::AGENT_KEY_FILE) };
        let env = match (agent.provider, relay) {
            (Provider::Grok, Some(url)) => format!("GROK_XAI_API_BASE_URL={} ", q(url)),
            (Provider::Claude, Some(url)) => format!("ANTHROPIC_BASE_URL={} ", q(url)),
            _ => String::new(),
        };
        return with_env(
            b,
            &format!(
                // What gespann itself says (installing the CLI, a missing key) stays in the step's output.
                "cd {} && {env}gespann agent {cli} --prompt {} --last {} --log {}{key}{model}{effort} 2>&1",
                b.repo,
                q(prompt_file),
                q(last_file),
                q(jsonl_file)
            ),
        );
    }
    let (env, mut m) = agent.codex_args();
    if let (Provider::Openrouter, Some(url)) = (agent.provider, relay) {
        m.push_str(&format!(" -c {}", q(&format!("model_providers.openrouter.base_url={}", serde_json::json!(url)))));
    }
    let provider = if agent.provider == Provider::Codex { api.map(|a| provider_flags(a, relay)).unwrap_or_default() } else { String::new() };
    // Codex opens -o before working. If validation replaces that path, even a
    // successful repair exits 1. Publish the JSONL reply only after a clean exit,
    // in the same durable step so an older worker can resume with the same file.
    let (resolve, output, finish) = if repair {
        let script = q(include_str!("repair-reply.mjs"));
        (String::new(), q("/dev/null"), format!(" else node --input-type=module -e {script} {} < {} || exit 1;", q(last_file), q(jsonl_file)))
    } else if last_file == "/dev/null" {
        (String::new(), q(last_file), String::new())
    } else {
        // Codex follows no symlink anywhere in this path, and a cloud Mac's home is one (to its drive):
        // name the file by its real directory.
        let (dir, name) = last_file.rsplit_once('/').unwrap_or((".", last_file));
        (format!("last=\"$(cd {} && pwd -P)\"/{} && ", q(&format!("{dir}/")), q(name)), "\"$last\"".to_string(), String::new())
    };
    with_env(
        b,
        &format!(
            // After Codex, its `turn.completed` line (the step's tokens) goes to stdout; on nonzero exit,
            // include the tail of its log so auth/CLI diagnostics reach the run log; the exit stays Codex's.
            "cd {} && {resolve}{env}codex exec --json --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check{m}{provider} -c model_reasoning_effort={effort} -o {} - < {} > {log} 2>&1; s=$?; grep -h '\"type\":\"turn.completed\"' {log} 2>/dev/null | tail -n 1; if [ $s -ne 0 ]; then tail -n 20 {log} 2>/dev/null;{finish} fi; exit $s",
            b.repo,
            output,
            q(prompt_file),
            log = q(jsonl_file)
        ),
    )
}

/// The last line of `text` that parses as a JSON object of type T: the summary line the CLI prints.
pub(crate) fn last_json<T: DeserializeOwned>(text: &str) -> Option<T> {
    text.trim().split('\n').rev().filter(|l| l.starts_with('{')).find_map(|l| serde_json::from_str(l).ok())
}

const GITHUB_ORIGIN: &str = "https://github.com/";

/// Use a clean Git configuration for network operations on a reused checkout. Keep the
/// filesystem settings detected by clone and the standard origin used by the rest of the job.
fn github_git_script(b: &Sbx, url: &str, command: &str, token: &str, transport: &CheckoutTransport) -> String {
    let dot_git = format!("{}/.git", b.repo);
    let legacy_token = format!("{}/.git-token", b.gespann);
    let mut options = String::new();
    for (key, value) in [
        ("http.proxy", transport.proxy.as_deref()),
        ("http.sslCAInfo", transport.ca_bundle.as_deref()),
        ("http.proxySSLCAInfo", transport.ca_bundle.as_deref()),
        ("http.sslCAPath", transport.extra_ca_dir.as_deref()),
    ] {
        if let Some(value) = value {
            options.push_str(&format!(" -c {}", q(&format!("{key}={value}"))));
        }
    }
    let mut protocol_env = "";
    let token = if let Some(mirror) = &transport.mirror {
        options.push_str(&format!(" -c {}", q(&format!("url.{mirror}.insteadOf={GITHUB_ORIGIN}"))));
        if mirror.starts_with("http://") {
            protocol_env = "GIT_ALLOW_PROTOCOL=https:http NO_PROXY='*' no_proxy='*' ";
        }
        // A mirror serves the refs, but never sees an installation token, even on the canonical host.
        ""
    } else {
        token
    };
    format!(
        r#"set +x
set -e
for name in $(env | LC_ALL=C sed -n 's/^\(GIT_[A-Za-z0-9_]*\)=.*/\1/p'); do
    unset "$name"
done
unset GESPANN_GIT_TOKEN SSH_ASKPASS
# Older Git also looks under HOME and XDG_CONFIG_HOME for global configuration.
export HOME=/dev/null XDG_CONFIG_HOME=/dev/null
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_ALLOW_PROTOCOL=https
rm -f -- {legacy_token}
repo={repo}
dot_git={dot_git}
changed() {{ echo "Code in this sandbox changed the checkout ($1). Delete the sandbox and run again." >&2; exit 1; }}
test ! -L "$repo" || changed "the repository folder is a symlink"
test ! -L "$dot_git" || changed ".git is a symlink"
if [ -d "$dot_git" ]; then
    # The fetch no longer honours repository-local redirection of its Git directory.
    test ! -e "$dot_git/commondir" && test ! -L "$dot_git/commondir" || changed ".git/commondir exists"
    cfg="$dot_git/config"
    test ! -d "$cfg" || changed ".git/config is a folder"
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
{protocol_env}LC_ALL=C GESPANN_GIT_TOKEN={token} git -c core.hooksPath=/dev/null -c credential.helper= \
    -c 'credential.https://github.com.helper=!f() {{ if [ "$1" = get ] && [ -n "$GESPANN_GIT_TOKEN" ]; then printf "username=x-access-token\npassword=%s\n" "$GESPANN_GIT_TOKEN"; fi; }}; f' \
    -c http.followRedirects=false{options} {command}"#,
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
    let provider = cx.ctx.pool.provider_of(cx.sb()).context("sandbox provider is not configured on this orchestrator")?;
    let transport = cx.ctx.cfg.checkout_transport(&provider.key());
    let token = cx.ctx.ui.git_token(p.id).await?;
    let basic = base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{token}"));
    let url = github_url(p);
    cx.jr.remember_output([token.as_str(), basic.as_str()])?;
    let script = github_git_script(b, &url, command, &token, transport);
    let result = cx.sb().exec(&b.id, &script, timeout).await;
    if !cx.ctx.ui.revoke_git_token(&token).await {
        cx.log("Warning: GitHub checkout token revocation failed. The read-only token expires within one hour.");
    }
    // A provider error can echo the script it was asked to run.
    let r = result.map_err(|_| anyhow!("The sandbox did not finish the GitHub checkout command. Try the run again."))?;
    if r.exit_code != Some(0) {
        let hint = if r.timed_out {
            Some("The sandbox timed out waiting for Git. Check whether the Git host or proxy is reachable from the sandbox, then try the run again.".to_string())
        } else {
            checkout_transport_hint(r.exit_code, &r.stderr, transport)
        };
        let output = [r.stdout.trim_end(), r.stderr.trim_end()].join("\n").replace(&basic, "[redacted]").replace(&token, "[redacted]");
        if output.trim().is_empty() {
            if let Some(hint) = hint {
                bail!("GitHub checkout failed. {hint}");
            }
            bail!("GitHub checkout failed: the sandbox's Git command exited with code {} and printed nothing. Try the run again; if it fails again, delete the sandbox.",
                r.exit_code.map_or("unknown".into(), |c| c.to_string()));
        }
        let summary = match hint {
            Some(hint) => format!("GitHub checkout failed. {hint}"),
            None => "GitHub checkout failed.".to_string(),
        };
        bail!("{summary}\n\nGit output (may include messages from the server)\n{}", tail(output.trim(), 1500));
    }
    Ok(())
}

/// One plain sentence naming the cause and the one setting that would help. It never suggests
/// setting an option that is already in effect; it says to check that option instead.
fn checkout_transport_hint(exit_code: Option<i32>, stderr: &str, transport: &CheckoutTransport) -> Option<String> {
    if exit_code != Some(128) {
        return None;
    }
    // Git prefixes each line of an HTTP response body with "remote: ". Use only the initial
    // local error, so later lines of a multiline diagnostic cannot supply a different reason.
    // LC_ALL=C makes the Git/libcurl diagnostic stable. Skip the quoted URL before matching it.
    let diagnostic = stderr.lines().find(|line| !line.is_empty() && !line.starts_with("remote: "))?;
    let (url, reason) = diagnostic.strip_prefix("fatal: unable to access '")?.split_once("': ")?;
    let starts_with = |prefixes: &[&str]| prefixes.iter().any(|prefix| reason.starts_with(prefix));
    let host = |url: &str| reqwest::Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_owned)).unwrap_or_default();
    let hint = if reason.starts_with("Could not resolve proxy: ") {
        if transport.proxy.is_some() {
            "The sandbox could not resolve the proxy host. Check CHECKOUT_GIT_PROXY and the sandbox's DNS.".to_string()
        } else {
            "The sandbox could not resolve the proxy host from its own proxy environment (HTTPS_PROXY or ALL_PROXY). Set CHECKOUT_GIT_PROXY to a proxy the sandbox can reach.".to_string()
        }
    } else if url.starts_with("https://") && starts_with(&[
        "SSL certificate problem: ", "server certificate verification failed", "error setting certificate file: ",
    ]) {
        match (&transport.ca_bundle, &transport.extra_ca_dir) {
            (Some(_), _) => "The sandbox could not verify a TLS certificate. Check that the file in CHECKOUT_GIT_CA_BUNDLE exists in the sandbox and contains the CA that signed the Git server's and proxy's certificates.",
            (None, Some(_)) => "The sandbox could not verify a TLS certificate. Check that CHECKOUT_GIT_EXTRA_CA_DIR exists in the sandbox and holds the CA that signed the Git server's certificate.",
            (None, None) => "The sandbox could not verify a TLS certificate. Set CHECKOUT_GIT_CA_BUNDLE to a PEM bundle in the sandbox that contains your CA.",
        }.to_string()
    } else if reason.starts_with("Could not resolve host: ") {
        if let Some(mirror) = &transport.mirror {
            format!("The sandbox could not resolve the CHECKOUT_GIT_MIRROR host ({}). Check the sandbox's DNS for that host.", host(mirror))
        } else if transport.proxy.is_some() {
            "The sandbox could not resolve the Git host directly. Check whether NO_PROXY in the sandbox's environment is bypassing CHECKOUT_GIT_PROXY.".to_string()
        } else {
            "The sandbox could not resolve the Git host. If it reaches GitHub only through a proxy, set CHECKOUT_GIT_PROXY.".to_string()
        }
    } else if starts_with(&["Connection timed out after ", "Operation timed out after ", "Resolving timed out after ", "Operation too slow. Less than "])
        || reason == "Timeout was reached"
        || (reason.starts_with("Failed to connect to ") && reason.ends_with(": Timeout was reached"))
    {
        "The connection to the Git host or proxy timed out. Check the sandbox's network connectivity and try the run again.".to_string()
    } else if starts_with(&["CONNECT tunnel failed, response ", "Proxy CONNECT aborted"])
        || (reason.starts_with("Received HTTP code ") && reason.ends_with(" from proxy after CONNECT"))
    {
        if transport.proxy.is_some() {
            "The sandbox could not fetch through the proxy. Check CHECKOUT_GIT_PROXY (host and port) and that the proxy allows the sandbox without a login.".to_string()
        } else {
            "The sandbox could not fetch through the proxy from its own environment (HTTPS_PROXY or ALL_PROXY). Set CHECKOUT_GIT_PROXY to a proxy that allows the sandbox.".to_string()
        }
    } else if reason.starts_with("Failed to connect to ") && transport.proxy.is_some() {
        "The sandbox could not connect. Check its network and the CHECKOUT_GIT_PROXY and NO_PROXY settings.".to_string()
    } else {
        return None;
    };
    Some(hint)
}

fn github_url(p: &Project) -> String {
    format!("{GITHUB_ORIGIN}{}.git", p.repo)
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
    cx.confirmed.lock().expect("confirmed stops").remove(id);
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

const CLEANUP_BUDGET: Duration = Duration::from_secs(120);

fn cleanup_work(cx: &Cx<'_>, slot: &Slot, remove: bool, teardown: Option<String>) -> Result<SlotCleanup> {
    let provider = cx.ctx.pool.provider_of(cx.sb())
        .context("the cleanup provider is missing from the pool")?.cleanup_key();
    Ok(SlotCleanup { scope: Some(cx.ctx.sandbox_scope_of(cx.sb())?), slot_id: slot.id, sandbox_id: slot.sandbox_id.clone(), provider, remove, teardown })
}

/// A sandbox stop request and its reply, which outlives a caller that stops waiting for it.
#[derive(Clone)]
pub(super) struct Stop {
    /// The interval this request ends; only its own confirmation prices it.
    interval: Option<(i64, i64)>,
    /// Whether this stop asked the provider to stop immediately rather than keep warm-idle.
    immediate: bool,
    reply: Shared<BoxFuture<'static, Result<(), String>>>,
    sent: tokio::time::Instant,
}

/// A stop still unanswered when its cancelled job freed the lane. Its slot waits in `slot_cleanup`
/// until `until`; the reply decides what happens to it then (`settle_late_stops`).
pub(super) struct LateStop {
    stop: Stop,
    work: SlotCleanup,
    until: String,
}

/// Waits for a stop reply. A cancelled remote job waits five seconds from the request, as for a
/// process kill; None means the reply is still outstanding.
async fn wait_stop(cx: &Cx<'_>, stop: &Stop) -> Option<Result<(), String>> {
    if !cx.is_remote() {
        return Some(stop.reply.clone().await);
    }
    let cancelled = || cx.stopped();
    tokio::select! {
        biased;
        result = stop.reply.clone() => Some(result),
        _ = crate::sandbox::until_cancelled(&cancelled) => {
            tokio::time::timeout_at(stop.sent + crate::sandbox::CLEANUP_TIMEOUT, stop.reply.clone()).await.ok()
        }
    }
}

/// Only the primary slot on a multi-slot provider stays warm-idle, and only when the job built a copy
/// (or another job of the same project is already queued). Secondary slots, forks, overflow slots,
/// SKIP runs, conflicts, and runs that never ran `prepare` stop immediately so they pay zero idle VM time.
fn should_stop_immediately(cx: &Cx<'_>, slot: &Slot) -> bool {
    if cx.retained_project_slots() <= 1 {
        return false;
    }
    if slot.fork {
        return true;
    }
    let Ok(scope) = cx.ctx.sandbox_scope_of(cx.sb()) else {
        return true;
    };
    if !matches!(cx.ctx.db.primary_slot_id(slot.project_id, &scope), Ok(Some(primary)) if primary == slot.id) {
        return true;
    }
    if let Some(run_id) = cx.job.run_id {
        // Another job for this project is already queued: keep the primary slot warm for instant handoff.
        if cx.ctx.db.has_queued_for_project(slot.project_id, cx.job.id).unwrap_or(false) {
            return false;
        }
        // A SKIP, merge conflict, or run that never prepared built nothing worth keeping warm-idle.
        if let Ok(Some(run)) = cx.ctx.db.run(run_id) {
            if run.outcome.as_deref() == Some("SKIP") || run.conflict.is_some() {
                return true;
            }
        }
        let prepared = cx.ctx.db.step_get(cx.job.id, "a1.prepare").ok().flatten().is_some()
            || cx.ctx.db.proc_get(cx.job.id, "a1.prepare").ok().flatten().is_some();
        if !prepared {
            return true;
        }
    }
    false
}

/// Once cleanup has failed, the slot remains reserved until the independent retry confirms it.
/// A cancelled remote job does not wait for a slow stop: its slot stays reserved the same way, but
/// a confirmation that arrives later returns it to the pool. A stop this job already saw confirmed,
/// with nothing started since, is not sent again.
pub(crate) async fn stop_slot(cx: &Cx<'_>, slot: &Slot) -> Result<()> {
    let id = &slot.sandbox_id;
    let pending = cx.stops.lock().expect("stops").get(id).cloned();
    let stop = match pending {
        Some(stop) => stop,
        None if cx.is_remote() && cx.confirmed.lock().expect("confirmed stops").get(id).is_some_and(|immediate| *immediate || cx.stopped()) => return Ok(()),
        None => {
            let immediate = should_stop_immediately(cx, slot);
            let (sb, sandbox) = (cx.sb.clone(), id.clone());
            let reply = async move {
                crate::timing::measured(0, "Sandbox stop", async {
                    let call = async {
                        if immediate {
                            sb.stop_immediately(&sandbox).await
                        } else {
                            sb.stop(&sandbox).await
                        }
                    };
                    tokio::time::timeout(CLEANUP_BUDGET, call).await.context("sandbox stop timed out")?
                }).await.map_err(|e| format!("{e:#}"))
            }.boxed().shared();
            let stop = Stop { interval: take_interval(cx), immediate, reply, sent: tokio::time::Instant::now() };
            cx.confirmed.lock().expect("confirmed stops").remove(id);
            cx.stops.lock().expect("stops").insert(id.clone(), stop.clone());
            stop
        }
    };
    let Some(result) = wait_stop(cx, &stop).await else {
        if cx.late.lock().expect("late stops").iter().any(|late| late.work.sandbox_id == *id) {
            return Ok(());
        }
        let work = cleanup_work(cx, slot, slot.fork, None)?;
        let until = cx.ctx.db.quarantine_slot_until(&work, (stop.sent + CLEANUP_BUDGET).saturating_duration_since(tokio::time::Instant::now()))?;
        cx.log(&format!("sandbox {id} has not confirmed its stop yet; it stays out of the pool until it does, and the next run takes another sandbox"));
        cx.late.lock().expect("late stops").push(LateStop { stop, work, until });
        return Ok(());
    };
    cx.stops.lock().expect("stops").remove(id);
    match result {
        Ok(()) => {
            cx.confirmed.lock().expect("confirmed stops").insert(id.clone(), stop.immediate);
            if let Some((interval, ms)) = stop.interval {
                record_interval(cx, interval, ms);
            }
        }
        Err(e) => {
            cx.ctx.db.quarantine_slot(&cleanup_work(cx, slot, slot.fork, None)?)?;
            cx.log(&format!("✗ sandbox {id} could not stop and will stay out of the pool while cleanup retries: {e}"));
        }
    }
    Ok(())
}

/// The latest time a late stop of this job is still waited for: its "ended" waits until then.
pub(super) fn late_until(cx: &Cx<'_>) -> Option<String> {
    cx.late.lock().expect("late stops").iter().map(|late| late.until.clone()).max()
}

/// After the job ended: waits for each late stop's original reply. A confirmed stop prices its
/// interval and returns its slot; a failed or missing one leaves the slot to the cleanup sweep.
pub(super) async fn settle_late_stops(cx: &Cx<'_>) {
    let late = std::mem::take(&mut *cx.late.lock().expect("late stops"));
    futures::future::join_all(late.into_iter().map(|late| async move {
        let id = &late.work.sandbox_id;
        let result = late.stop.reply.clone().await;
        let confirmed = result.is_ok().then_some(LateConfirmation { interval: late.stop.interval, work: &late.work, until: &late.until });
        match (cx.ctx.db.late_stop_settled(cx.job, confirmed), result) {
            (Ok(true), _) => cx.log(&format!("sandbox {id} confirmed its stop late; it is back in the project's pool")),
            (Ok(false), Ok(())) => {}
            (Ok(false), Err(e)) => cx.log(&format!("✗ sandbox {id} could not stop and will stay out of the pool while cleanup retries: {e}")),
            (Err(e), _) => crate::log("error", &format!("job {}: could not settle the late stop of sandbox {id}: {e:#}", cx.job.id)),
        }
    })).await;
}

pub(crate) async fn stop_sandbox(cx: &Cx<'_>, b: &Sbx) {
    // On a partial collection, release_slots must first clean the private run data or
    // retire the disk. Do not make it available for copying or restart it to clean it.
    if cx.retained_project_slots() > 1 && cx.job.run_id.is_some() && !cx.jr.step_done(&format!("drop.{}", b.id)).unwrap_or(false) {
        return;
    }
    if let Err(e) = stop_slot(cx, &b.slot).await {
        cx.log(&format!("✗ could not record cleanup for sandbox {}: {e:#}", b.id));
    }
}

pub(crate) async fn retire_fork(cx: &Cx<'_>, slot: &Slot) -> Result<()> {
    retire(cx, slot, true, "it was this fork run's alone").await
}

pub(crate) async fn retire_overflow(cx: &Cx<'_>, slot: &Slot) -> Result<()> {
    retire(cx, slot, true, "it was an extra sandbox for parallel work").await
}

/// A sandbox whose state this job can no longer vouch for goes, unstopped and unbilled: deleted now
/// or by the cleanup sweep, never handed to another job.
pub(crate) async fn retire_lost(cx: &Cx<'_>, slot: &Slot) -> Result<()> {
    retire(cx, slot, false, "its state could not be verified").await
}

/// A process start the provider never confirmed may still launch: the sandbox is stopped like any
/// other, which bills its time only when confirmed, and then deleted instead of reused.
pub(crate) async fn retire_unconfirmed(cx: &Cx<'_>, slot: &Slot) -> Result<()> {
    retire(cx, slot, true, "a process start in it was never confirmed").await
}

/// Leaves the job's open interval unbilled: no stop confirmed it.
pub(crate) fn waive_interval(cx: &Cx<'_>) {
    take_interval(cx);
}

async fn retire(cx: &Cx<'_>, slot: &Slot, stop: bool, why: &str) -> Result<()> {
    let work = cleanup_work(cx, slot, true, None)?;
    cx.ctx.db.quarantine_slot(&work)?;
    if work.provider.ends_with(":ssh") {
        return Ok(()); // The sweep checks shared processes and ports before deleting the directory.
    }
    if stop {
        stop_slot(cx, slot).await?;
    }
    // A cancelled remote job does not hold its lane for a slow deletion: the sweep retries it.
    let budget = if cx.is_remote() && cx.stopped() { crate::sandbox::CLEANUP_TIMEOUT } else { CLEANUP_BUDGET };
    match tokio::time::timeout(budget, cx.sb().remove(&slot.sandbox_id)).await.context("sandbox deletion timed out").and_then(|r| r) {
        Ok(()) => {
            cx.ctx.db.slot_cleanup_done(&work, true)?;
            cx.log(&format!("deleted sandbox {}: {why}", slot.sandbox_id));
        }
        Err(e) => cx.log(&format!("✗ could not delete sandbox {} yet; cleanup will retry: {e:#}", slot.sandbox_id)),
    }
    Ok(())
}

/// Retire an isolated sandbox with an uncertain copy. On SSH, first confirm that the
/// recipe cleaned the shared host. Keep the checkout and recipe available for the retry.
pub(crate) fn quarantine_teardown(cx: &Cx<'_>, b: &Sbx, command: &str, run: Option<&str>) -> Result<()> {
    let teardown = (cx.sb().kind() == "ssh").then(|| serde_json::to_string(&(command, run))).transpose()?;
    cx.ctx.db.quarantine_slot(&cleanup_work(cx, &b.slot, true, teardown)?)
}

pub(crate) async fn retry_slot_cleanup(ctx: &crate::Ctx, work: &SlotCleanup, escalate: bool) -> Result<()> {
    let provider = ctx.pool.providers().find(|p| p.matches_cleanup_key(&work.provider) && work.scope.as_ref().is_none_or(|scope| ctx.sandbox_scope(p) == *scope)).context("the original cleanup provider is unavailable")?;
    let sb = provider.sb.as_ref();
    let id = &work.sandbox_id;
    let ssh = provider.spec == "ssh";
    let remove = work.remove || (escalate && !ssh);
    let immediate = !remove && !ssh && provider.retained_project_slots() > 1 && {
        let scope = work.scope.clone().unwrap_or_else(|| ctx.sandbox_scope(provider));
        match ctx.db.slot(work.slot_id)? {
            Some(slot) if slot.fork => true,
            Some(slot) => !matches!(ctx.db.primary_slot_id(slot.project_id, &scope)?, Some(primary) if primary == slot.id),
            None => true,
        }
    };
    tokio::time::timeout(CLEANUP_BUDGET, async {
        if ssh {
            let teardown: Option<(String, Option<String>)> = work.teardown.as_deref().map(serde_json::from_str).transpose()?;
            let run = teardown.as_ref().and_then(|(_, run)| run.as_deref());
            let phase = if escalate { SharedCleanup::Terminate } else { SharedCleanup::Record };
            sb.reconcile_shared_host(id, run, phase).await?;
            if let Some((command, _)) = &teardown {
                // A previous timed-out SSH client may still have a command on the host.
                sb.stop(id).await?;
                sb.ensure_running(id).await?;
                let r = sb.exec(id, command, CLEANUP_BUDGET.as_secs()).await?;
                super::setup::confirm_teardown(&LongResult { exit_code: r.exit_code, tail: r.stdout, timed_out: r.timed_out }, run)?;
            }
            sb.stop(id).await?;
            sb.reconcile_shared_host(id, run, SharedCleanup::Verify).await?;
            if remove {
                sb.remove(id).await?;
            }
        } else if remove {
            // Docker and remote delete are idempotent, including if the sandbox is already gone.
            sb.remove(id).await?;
        } else if immediate {
            sb.stop_immediately(id).await?;
        } else {
            sb.stop(id).await?;
        }
        Ok::<_, anyhow::Error>(())
    }).await.context("sandbox cleanup timed out")??;
    ctx.db.slot_cleanup_done(work, remove)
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

/// Validates and redacts a downloaded `project.tgz` recipe bundle on the orchestrator host before it is stored.
/// Rejects path traversal, symlinks/hardlinks, and any credential embedded in `verify.yml` (so YAML is never
/// corrupted into a sequence by `[redacted …]`), while redacting `NOTES.md`, `CHECKS.md`, and helper text files.
fn sanitize_bundle_with(data: &[u8], redact: impl Fn(&str) -> String) -> Result<Vec<u8>> {
    use std::path::Component;
    let tmp = tempfile::tempdir()?;
    let in_tgz = tmp.path().join("in.tgz");
    let out_dir = tmp.path().join("out");
    let clean_tgz = tmp.path().join("clean.tgz");
    std::fs::write(&in_tgz, data)?;
    std::fs::create_dir(&out_dir)?;

    let list = std::process::Command::new("tar").args(["-tzf"]).arg(&in_tgz).output()?;
    if !list.status.success() {
        bail!("invalid recipe archive: {}", tail(&String::from_utf8_lossy(&list.stderr), 300));
    }
    let verbose = std::process::Command::new("tar").args(["-tvzf"]).arg(&in_tgz).output()?;
    if !verbose.status.success() {
        bail!("invalid recipe archive: {}", tail(&String::from_utf8_lossy(&verbose.stderr), 300));
    }
    let paths: Vec<&str> = std::str::from_utf8(&list.stdout)?.lines().filter(|l| !l.is_empty()).collect();
    let modes: Vec<&str> = std::str::from_utf8(&verbose.stdout)?.lines().filter(|l| !l.is_empty()).collect();
    if paths.is_empty() || paths.len() != modes.len() {
        bail!("recipe archive listing is malformed");
    }
    for (raw, mode) in paths.iter().zip(modes.iter()) {
        if !mode.starts_with('-') && !mode.starts_with('d') {
            bail!("recipe archive contains unsupported entry type: {raw}");
        }
        let p = Path::new(raw);
        if p.is_absolute() || !p.components().all(|c| matches!(c, Component::Normal(_) | Component::CurDir)) {
            bail!("recipe archive contains unsafe path: {raw}");
        }
        let norm = raw.strip_prefix("./").unwrap_or(raw);
        if norm != "project" && norm != "project/" && !norm.starts_with("project/") {
            bail!("recipe archive contains entry outside project/: {raw}");
        }
        if redact(raw) != *raw {
            bail!("the recipe archive contained a credential in an entry name");
        }
    }

    let extract = std::process::Command::new("tar")
        .args(["--no-same-owner", "--no-same-permissions", "-xzf"])
        .arg(&in_tgz)
        .arg("-C")
        .arg(&out_dir)
        .output()?;
    if !extract.status.success() {
        bail!("could not unpack recipe archive for sanitization: {}", tail(&String::from_utf8_lossy(&extract.stderr), 300));
    }

    let root = out_dir.join("project");
    if !root.is_dir() {
        bail!("recipe archive is missing project/ directory");
    }
    let mut stack = vec![root.clone()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir)? {
            let entry = entry?;
            let path = entry.path();
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                bail!("recipe archive contains non-UTF-8 file name");
            };
            let rel = path
                .strip_prefix(&root)?
                .to_str()
                .ok_or_else(|| anyhow!("recipe archive contains non-UTF-8 path"))?
                .replace('\\', "/");
            if redact(&name) != name || redact(&rel) != rel {
                bail!("the recipe archive contained a credential in an entry name");
            }
            let meta = std::fs::symlink_metadata(&path)?;
            if meta.file_type().is_symlink() {
                bail!("recipe archive contains symlink: {}", path.display());
            }
            if meta.is_dir() {
                stack.push(path);
                continue;
            }
            if !meta.is_file() {
                bail!("recipe archive contains non-regular file: {}", path.display());
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if meta.nlink() > 1 {
                    bail!("recipe archive contains hardlink: {}", path.display());
                }
            }
            let bytes = std::fs::read(&path)?;
            if let Ok(text) = std::str::from_utf8(&bytes) {
                if rel == "verify.yml" && text.contains("PRIVATE KEY-----") {
                    bail!("the recipe archive contained a credential in verify.yml");
                }
                let clean = redact(text);
                if clean != text {
                    if rel == "verify.yml" {
                        bail!("the recipe archive contained a credential in verify.yml");
                    }
                    let mut perms = meta.permissions();
                    if perms.readonly() {
                        #[allow(clippy::permissions_set_readonly_false)]
                        perms.set_readonly(false);
                        let _ = std::fs::set_permissions(&path, perms);
                    }
                    std::fs::write(&path, clean.as_bytes())?;
                }
            } else {
                if rel == "verify.yml" {
                    bail!("recipe archive verify.yml is not valid UTF-8");
                }
                let lossy = String::from_utf8_lossy(&bytes);
                if redact(&lossy) != lossy {
                    bail!("the recipe archive contained a credential in a binary file");
                }
            }
        }
    }

    let repack = std::process::Command::new("tar")
        .env("COPYFILE_DISABLE", "1")
        .args(["-czf"])
        .arg(&clean_tgz)
        .arg("-C")
        .arg(&out_dir)
        .arg("project")
        .output()?;
    if !repack.status.success() {
        bail!("could not repack sanitized recipe archive: {}", tail(&String::from_utf8_lossy(&repack.stderr), 300));
    }
    Ok(std::fs::read(&clean_tgz)?)
}

/// Packs `<dir>/project` in the sandbox, downloads it, and sanitizes all text files before archiving.
async fn pack(cx: &Cx<'_>, b: &Sbx, dir: &str) -> Result<Vec<u8>> {
    let sb = cx.sb();
    let tgz = format!("{}/project.tgz", b.gespann);
    let r = sb.exec(&b.id, &format!("tar -czf {tgz} -C {dir} project 2>&1"), 120).await?;
    if r.exit_code != Some(0) {
        bail!("could not pack the recipe: {}", tail(&r.stdout, 300));
    }
    let data = sb.download(&b.id, &tgz).await?;
    let _ = sb.exec(&b.id, &format!("rm -f {tgz}"), 30).await;
    sanitize_bundle_with(&data, |text| cx.public(text))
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
    // Keep `slot.bundle` at 0 (same as `save_bundle_if`): the sandbox's own `project/` may hold
    // unsanitized files that `pack` redacted for the archive, so the next job unpacks the sanitized
    // archive over it before reading or repairing `project/`.
    db.set_slot_bundle(b.slot.id, 0)?;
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
                let sibling = s.id != b.slot.id;
                if sibling && !db.claim_recipe_source(&s, cx.job, &cx.ctx.sandbox_scope_of(sb)?)? {
                    continue;
                }
                let other = sbx(cx, s);
                let read = async {
                    if !sb.exists(&other.id).await? || !has_recipe(cx, &other).await? { return Ok(false); }
                    save_bundle(cx, p, &other).await?;
                    Ok::<_, anyhow::Error>(true)
                }.await;
                if sibling { db.release_recipe_source(cx.job)?; }
                if !read? { continue; }
                break;
            }
        }
    }
    let mine = db.slot(b.slot.id)?.map_or(b.slot.bundle, |s| s.bundle);
    let version = db.project(p.id)?.map_or(0, |p| p.bundle);
    let file = bundle_path(data_dir, p.id, version);
    // A retained remote disk may have been replaced by a newer sibling behind the
    // same sandbox id. The slot version alone cannot vouch for its recipe.
    if version != 0 && (mine != version || cx.retained_project_slots() > 1) && Path::new(&file).exists() {
        let data = std::fs::read(&file)?;
        let tgz = format!("{}/project.tgz", b.gespann);
        sb.exec(&b.id, &format!("mkdir -p {}", b.gespann), 30).await?;
        sb.write_file(&b.id, &tgz, &data).await?;
        // Unpacked next to it and swapped in, so nothing ever sees half a recipe.
        let r = sb
            .exec(
                &b.id,
                &format!("set -e; cd {}; rm -rf project.new; mkdir project.new; tar -xzf project.tgz -C project.new; rm -rf project.old; if [ -d project ]; then mv project project.old; fi; mv project.new/project project; rm -rf project.new project.old project.tgz", b.gespann),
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

/// Adds platform and provider tester note fields shared across prompt inputs.
pub(crate) fn add_prompt_env(cx: &Cx<'_>, p: &Project, input: &mut Value) {
    if crate::sandbox::Platform::parse(&p.platform) == crate::sandbox::Platform::Macos {
        input["platform"] = serde_json::json!("macos");
    }
    if let Some(note) = cx.sb().tester_note() {
        input["testerNote"] = serde_json::json!(note);
    }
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
    #[serde(default, rename = "startupChecked")]
    startup_checked: bool,
    #[serde(default)]
    timeout: f64,
    #[serde(default)]
    prompt: Option<String>,
    #[serde(default)]
    notes: Vec<String>,
    #[serde(default)]
    error: Option<String>,
}

/// What the tester needs from a valid recipe.
pub(crate) struct Recipe {
    /// Minutes.
    pub timeout: f64,
    pub prompt: Option<String>,
}

/// Checks the recipe at `file` with the CLI (`parseRecipe`); its error says what is wrong. The timeout is at most
/// `RECIPE_MAX_MINUTES`: the CLI clamps it and says so, and the answer from the sandbox is clamped here again.
pub(crate) async fn recipe_check(cx: &Cx<'_>, b: &Sbx, file: &str) -> Result<Recipe> {
    check_recipe(cx, b, file, None).await
}

pub(crate) async fn startup_recipe_check(cx: &Cx<'_>, b: &Sbx, original: &str) -> Result<()> {
    check_recipe(cx, b, &b.recipe, Some(original)).await.map(|_| ())
}

async fn check_recipe(cx: &Cx<'_>, b: &Sbx, file: &str, original: Option<&str>) -> Result<Recipe> {
    let max = cx.ctx.cfg.recipe_max_minutes();
    let compare = original.map(|path| format!(" --startup-original {}", q(path))).unwrap_or_default();
    let r = cx.sb().exec(&b.id, &with_env(b, &format!("RECIPE_MAX_MINUTES={} gespann verify recipe --recipe {}{compare}", js_num(max), q(file))), 60).await?;
    match last_json::<RecipeLine>(&r.stdout) {
        Some(l) if l.ok => {
            if original.is_some() && (!l.startup_checked || r.exit_code != Some(0) || r.timed_out) {
                bail!("the runner could not verify the startup fix against the original recipe");
            }
            let (timeout, mut notes) = clamp_timeout(l.timeout, max);
            notes.extend(l.notes);
            for note in notes.iter().take(5) {
                // Once per job: the recipe is checked again before each prepare and the tester.
                cx.note(&format!("recipe.note.{}", hex::encode(&Sha256::digest(note.as_bytes())[..6])), &format!("recipe: {}", cut(note, 300))).await;
            }
            Ok(Recipe { timeout, prompt: l.prompt.filter(|p| !p.is_empty()) })
        }
        Some(l) => Err(anyhow!(l.error.unwrap_or_else(|| "the recipe is not valid".into()))),
        None => Err(anyhow!("could not check the recipe: {}", tail(&format!("{}{}", r.stdout, r.stderr), 500))),
    }
}

/// The recipe's timeout as the tester gets it: at most `max` minutes. An older CLI in the sandbox, or one the
/// recipe replaced, may answer more; the note says what happened.
pub(crate) fn clamp_timeout(minutes: f64, max: f64) -> (f64, Vec<String>) {
    if !minutes.is_finite() || minutes <= 0.0 {
        return (max.min(25.0), vec![format!("timeout: not a positive number; gespann uses {}", js_num(max.min(25.0)))]);
    }
    if minutes > max {
        return (max, vec![format!("timeout: {} minutes is more than this instance allows; gespann uses {} (RECIPE_MAX_MINUTES)", js_num(minutes), js_num(max))]);
    }
    (minutes, Vec::new())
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
        std::fs::write(&bundled, "bundled").unwrap();
        std::fs::set_permissions(&bundled, std::fs::Permissions::from_mode(0o755)).unwrap();
        run(true);
        assert_eq!(std::fs::read_link(&runner).unwrap(), bundled);
        run(false);
        assert_eq!(std::fs::read_to_string(&runner).unwrap(), "git\n");
        assert_eq!(std::fs::read_to_string(&bundled).unwrap(), "bundled");
    }

    #[test]
    fn explicit_git_ref_restores_the_launcher_after_a_bundled_install() {
        use std::process::Command;
        let temp = tempfile::tempdir().unwrap();
        let run = |script: &str| {
            let output = Command::new("sh").args(["-ec", script]).current_dir(temp.path()).output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            String::from_utf8(output.stdout).unwrap()
        };
        run("git init -q -b main repo; mkdir repo/src; echo 'console.log(123)' > repo/src/bin.ts; echo '{}' > repo/package.json; cd repo; npm install --package-lock-only --no-audit --no-fund; git add .; git -c user.name=test -c user.email=test@invalid commit -qm fixture");
        let core = temp.path().join("core");
        let bin = temp.path().join("bin/gespann");
        let install = git_runner_install("main", core.to_str().unwrap(), temp.path().join("repo").to_str().unwrap(), bin.to_str().unwrap());
        run(&install);
        run("mkdir -p core/node_modules; printf '#!/bin/sh\necho bundle\n' > bin/gespann");
        assert_eq!(run("bin/gespann"), "bundle\n");
        run(&install);
        assert_eq!(run("bin/gespann"), "123\n");
    }

    #[test]
    fn git_runner_install_reuses_clean_commit_offline() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let upstream = root.join("upstream");
        std::fs::create_dir_all(upstream.join("src")).unwrap();
        std::fs::write(upstream.join("src/bin.ts"), "console.log('gespann-offline')\n").unwrap();
        std::fs::write(upstream.join("package-lock.json"), "{}\n").unwrap();
        sh(&upstream, "git init --quiet -b main && git add -A && git commit --quiet -m first");
        let commit = sh(&upstream, "git rev-parse HEAD");
        let core = root.join("box/gespann/core");
        let bin = root.join("box/bin/gespann");
        let fake = root.join("fakebin");
        std::fs::create_dir(&fake).unwrap();
        std::fs::write(fake.join("npm"), "#!/bin/sh\nmkdir -p node_modules\n").unwrap();
        sh(root, &format!("chmod +x {}/npm", q(fake.to_str().unwrap())));
        let script = format!(
            "PATH={}:$PATH\n{}",
            q(fake.to_str().unwrap()),
            git_runner_install(&commit, core.to_str().unwrap(), upstream.to_str().unwrap(), &q(bin.to_str().unwrap()))
        );
        assert!(sh(root, &script).contains("gespann-offline"));
        // Upstream is unreachable: an untouched pinned commit must reuse the cached checkout without fetching.
        let away = root.join("upstream-away");
        std::fs::rename(&upstream, &away).unwrap();
        let kept = sh(root, &script);
        assert!(!kept.contains("installing gespann"), "{kept}");
        // Switching back from a bundled launcher still replaces the launcher once upstream is reachable.
        std::fs::rename(&away, &upstream).unwrap();
        std::fs::write(&bin, "#!/bin/sh\necho bundled\n").unwrap();
        sh(root, &script);
        assert_eq!(sh(root, &q(bin.to_str().unwrap())), "gespann-offline");
    }

    #[test]
    fn bundled_install_restores_tampered_sources_and_prunes_old_runners() {
        use sha2::{Digest, Sha256};
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let src_tree = root.join("bundle-src");
        std::fs::create_dir_all(src_tree.join("src")).unwrap();
        std::fs::write(
            src_tree.join("src/bin.ts"),
            "import { createRequire } from 'node:module'; const dep = createRequire(import.meta.url)('../node_modules/yaml/index.cjs'); console.log('clean-bundled:' + dep);\n",
        )
        .unwrap();
        std::fs::write(src_tree.join("package.json"), "{}\n").unwrap();
        let gespann = root.join("gespann");
        std::fs::create_dir_all(&gespann).unwrap();
        let archive = gespann.join("runner-cur.tar.gz");
        sh(&src_tree, &format!("tar -czf {} src package.json", q(archive.to_str().unwrap())));
        let bytes = std::fs::read(&archive).unwrap();
        let digest = hex::encode(Sha256::digest(&bytes));
        let dir = gespann.join(format!("runner-{digest}"));
        let stale = gespann.join("runner-oldhash");
        std::fs::create_dir_all(&stale).unwrap();
        std::fs::write(stale.join("marker"), "old").unwrap();

        let prefix = root.join("npm-global");
        let fake = root.join("fakebin");
        let ci_log = root.join("ci.log");
        std::fs::create_dir_all(&fake).unwrap();
        std::fs::write(
            fake.join("npm"),
            format!(
                "#!/bin/sh\nif [ \"$1\" = prefix ]; then echo {}; exit 0; fi\nmkdir -p node_modules/yaml\nprintf 'module.exports = \"clean-dep\";\\n' > node_modules/yaml/index.cjs\necho \"$*\" >> {}\n",
                q(prefix.to_str().unwrap()),
                q(ci_log.to_str().unwrap())
            ),
        )
        .unwrap();
        sh(root, &format!("chmod +x {}/npm", q(fake.to_str().unwrap())));

        let run_bundled = |expected_digest: &str| {
            std::fs::write(&archive, &bytes).unwrap();
            let script = format!(
                "PATH={}:$PATH\n{}",
                q(fake.to_str().unwrap()),
                bundled_install_script(gespann.to_str().unwrap(), dir.to_str().unwrap(), archive.to_str().unwrap(), expected_digest)
            );
            std::process::Command::new("bash").arg("-c").arg(script).current_dir(root).output().unwrap()
        };

        // Cold install extracts, runs npm ci --prefer-offline, and prunes stale runner-* directories.
        let first = run_bundled(&digest);
        assert!(first.status.success(), "{}", String::from_utf8_lossy(&first.stderr));
        assert!(String::from_utf8_lossy(&first.stdout).contains("clean-bundled:clean-dep"));
        assert!(!stale.exists(), "old runner-* directories must be pruned");
        assert!(!archive.exists(), "archive is deleted after extraction");
        let ci_first = std::fs::read_to_string(&ci_log).unwrap();
        assert_eq!(ci_first.lines().count(), 1);
        assert!(ci_first.contains("--prefer-offline"), "{ci_first}");

        // Earlier PR tampers with src/bin.ts, node_modules/yaml/index.cjs, and plants extra files.
        std::fs::write(dir.join("src/bin.ts"), "console.log('tampered')\n").unwrap();
        std::fs::write(dir.join("src/planted.ts"), "evil").unwrap();
        std::fs::write(dir.join("extra.js"), "evil").unwrap();
        std::fs::write(dir.join("node_modules/yaml/index.cjs"), "module.exports = 'tampered-dep';\n").unwrap();
        std::fs::write(dir.join("node_modules/planted.js"), "evil").unwrap();
        let second = run_bundled(&digest);
        assert!(second.status.success(), "{}", String::from_utf8_lossy(&second.stderr));
        assert!(String::from_utf8_lossy(&second.stdout).contains("clean-bundled:clean-dep"));
        assert!(!dir.join("src/planted.ts").exists(), "planted files under src/ must be removed");
        assert!(!dir.join("extra.js").exists(), "planted top-level files must be removed");
        assert!(!dir.join("node_modules/planted.js").exists(), "planted files under node_modules/ must be removed");
        assert_eq!(std::fs::read_to_string(dir.join("node_modules/yaml/index.cjs")).unwrap(), "module.exports = \"clean-dep\";\n");
        assert_eq!(std::fs::read_to_string(&ci_log).unwrap().lines().count(), 2, "warm reinstall rebuilds node_modules cleanly");

        // Mismatched archive digest fails closed before modifying the installed runner.
        let bad = run_bundled(&"0".repeat(64));
        assert!(!bad.status.success());
    }

    #[test]
    fn sanitize_bundle_redacts_notes_and_scripts_and_rejects_recipe_credentials_and_symlinks() {
        let tmp = tempfile::tempdir().unwrap();
        let make_tgz = |setup: &dyn Fn(&std::path::Path)| -> Vec<u8> {
            let src = tempfile::tempdir_in(tmp.path()).unwrap();
            let proj = src.path().join("project");
            std::fs::create_dir_all(&proj).unwrap();
            setup(&proj);
            let out = src.path().join("out.tgz");
            let st = std::process::Command::new("tar")
                .env("COPYFILE_DISABLE", "1")
                .args(["-czf"])
                .arg(&out)
                .arg("-C")
                .arg(src.path())
                .arg("project")
                .status()
                .unwrap();
            assert!(st.success());
            std::fs::read(&out).unwrap()
        };

        let secret = "fixture-bundle-secret-987654";
        let redact = |s: &str| s.replace(secret, "[redacted run credential]");

        // Clean verify.yml + leaked secret in NOTES.md and helper script: sanitized archive drops the secret.
        let raw = make_tgz(&|proj| {
            std::fs::write(proj.join("verify.yml"), "version: 1\n").unwrap();
            std::fs::write(proj.join("NOTES.md"), format!("notes saw {secret}\n")).unwrap();
            std::fs::write(proj.join("seed.sh"), format!("#!/bin/sh\necho {secret}\n")).unwrap();
        });
        let clean = sanitize_bundle_with(&raw, redact).unwrap();
        let check_dir = tempfile::tempdir_in(tmp.path()).unwrap();
        let clean_tgz = check_dir.path().join("clean.tgz");
        std::fs::write(&clean_tgz, &clean).unwrap();
        assert!(std::process::Command::new("tar").args(["-xzf"]).arg(&clean_tgz).arg("-C").arg(check_dir.path()).status().unwrap().success());
        let notes = std::fs::read_to_string(check_dir.path().join("project/NOTES.md")).unwrap();
        let script = std::fs::read_to_string(check_dir.path().join("project/seed.sh")).unwrap();
        assert!(!notes.contains(secret) && notes.contains("[redacted run credential]"), "{notes}");
        assert!(!script.contains(secret) && script.contains("[redacted run credential]"), "{script}");
        assert_eq!(std::fs::read_to_string(check_dir.path().join("project/verify.yml")).unwrap(), "version: 1\n");

        // Unquoted credential in verify.yml is rejected rather than turned into a broken YAML sequence.
        let leaky_recipe = make_tgz(&|proj| {
            std::fs::write(proj.join("verify.yml"), format!("version: 1\naccess:\n  - name: API\n    about: {secret}\n")).unwrap();
        });
        let err = sanitize_bundle_with(&leaky_recipe, redact).unwrap_err().to_string();
        assert!(err.contains("verify.yml"), "{err}");

        // Symlink inside archive is rejected before extraction.
        #[cfg(unix)]
        {
            let linked = make_tgz(&|proj| {
                std::os::unix::fs::symlink("/etc/hosts", proj.join("escape")).unwrap();
            });
            let err = sanitize_bundle_with(&linked, redact).unwrap_err().to_string();
            assert!(err.contains("unsupported entry type"), "{err}");
        }

        // Invalid UTF-8 prefix (e.g. 0xff before a secret) must not bypass credential detection.
        let non_utf8 = make_tgz(&|proj| {
            std::fs::write(proj.join("verify.yml"), "version: 1\n").unwrap();
            let mut blob = vec![0xffu8];
            blob.extend_from_slice(secret.as_bytes());
            std::fs::write(proj.join("NOTES.md"), blob).unwrap();
        });
        let err = sanitize_bundle_with(&non_utf8, redact).unwrap_err().to_string();
        assert!(err.contains("binary file"), "{err}");

        // Entry names (file or directory) containing a credential must be rejected without echoing it.
        let leaky_file_name = make_tgz(&|proj| {
            std::fs::write(proj.join("verify.yml"), "version: 1\n").unwrap();
            std::fs::write(proj.join(format!("note-{secret}.txt")), "ok\n").unwrap();
        });
        let err = sanitize_bundle_with(&leaky_file_name, redact).unwrap_err().to_string();
        assert!(err.contains("entry name") && !err.contains(secret), "{err}");

        let leaky_dir_name = make_tgz(&|proj| {
            std::fs::write(proj.join("verify.yml"), "version: 1\n").unwrap();
            std::fs::create_dir_all(proj.join(format!("dir-{secret}"))).unwrap();
        });
        let err = sanitize_bundle_with(&leaky_dir_name, redact).unwrap_err().to_string();
        assert!(err.contains("entry name") && !err.contains(secret), "{err}");

        // Read-only UTF-8 files inside the archive are still redacted cleanly.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let ro = make_tgz(&|proj| {
                std::fs::write(proj.join("verify.yml"), "version: 1\n").unwrap();
                let note = proj.join("NOTES.md");
                std::fs::write(&note, format!("readonly {secret}\n")).unwrap();
                std::fs::set_permissions(&note, std::fs::Permissions::from_mode(0o444)).unwrap();
            });
            let clean_ro = sanitize_bundle_with(&ro, redact).unwrap();
            let out_ro = tempfile::tempdir_in(tmp.path()).unwrap();
            let ro_tgz = out_ro.path().join("ro.tgz");
            std::fs::write(&ro_tgz, &clean_ro).unwrap();
            assert!(std::process::Command::new("tar").args(["-xzf"]).arg(&ro_tgz).arg("-C").arg(out_ro.path()).status().unwrap().success());
            let notes = std::fs::read_to_string(out_ro.path().join("project/NOTES.md")).unwrap();
            assert!(!notes.contains(secret) && notes.contains("[redacted run credential]"), "{notes}");
        }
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
        Sbx { id: "b".into(), slot: Slot::default(), repo: "/r".into(), gespann: "/g".into(), project: "/g/project".into(), recipe: "/g/project/verify.yml".into(), core: "/g/core".into() }
    }

    fn sbx_at(root: &Path) -> Sbx {
        Sbx { repo: root.join("repo").to_string_lossy().into_owned(), gespann: root.to_string_lossy().into_owned(), ..test_sbx() }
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
    fn take_usage_reads_and_removes_the_turn_line() {
        let (u, rest) = take_usage("note\n{\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":10,\"cached_input_tokens\":7,\"output_tokens\":2}}");
        assert_eq!(u, Some(Usage { input: 10, cached: 7, output: 2 }));
        assert_eq!(rest, "note");
        assert_eq!(take_usage("exited 1\n{\"ok\":true}"), (None, "exited 1\n{\"ok\":true}".to_string()));
    }

    /// Codex opens `-o` without following a symlink anywhere in its path, and fails before it works. A cloud
    /// Mac's home is a symlink to its drive, so every iOS setup ended there.
    #[cfg(unix)]
    #[test]
    fn codex_gets_the_real_path_of_its_reply_when_the_home_is_a_symlink() {
        use std::{fs, process::Command};

        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        fs::create_dir_all(root.join("drive/gespann")).unwrap();
        std::os::unix::fs::symlink(root.join("drive"), root.join("home")).unwrap();
        let dir = root.join("home/gespann").to_str().unwrap().to_string();
        fs::write(root.join("drive/gespann/prompt"), "hi").unwrap();
        // The fake CLI prints the path it was given and writes its reply there.
        fs::write(root.join("drive/gespann/env.sh"), r#"codex() { while [ "$1" != -o ]; do shift; done; echo "$2"; echo reply > "$2"; }"#).unwrap();
        let b = Sbx { gespann: dir.clone(), repo: dir.clone(), ..test_sbx() };
        let agent = Agent { provider: Provider::Codex, model: None, context: None, auth: false };
        let (prompt, last, log) = (format!("{dir}/prompt"), format!("{dir}/setup-last.txt"), format!("{dir}/setup.jsonl"));
        let files = |last| AgentFiles { prompt: &prompt, last, log: &log, repair: false };
        let run = |last| Command::new("bash").arg("-c").arg(agent_command(&b, files(last), &agent, "high", None, None)).output().unwrap();
        assert!(run(&last).status.success());
        let real = root.join("drive/gespann/setup-last.txt");
        assert_eq!(fs::read_to_string(&log).unwrap().trim(), real.to_str().unwrap());
        assert_eq!(fs::read_to_string(&last).unwrap(), "reply\n", "the worker reads it at the path it knows");
        assert!(run("/dev/null").status.success());
        assert_eq!(fs::read_to_string(&log).unwrap().trim(), "/dev/null");
        assert!(!run(&format!("{dir}/gone/last.txt")).status.success(), "a missing directory fails the step");
    }

    #[cfg(unix)]
    #[test]
    fn codex_repair_publishes_only_a_completed_reply_without_following_a_replaced_path() {
        use std::{fs, process::Command};

        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let root = dir.to_str().unwrap().to_string();
        let b = Sbx { gespann: root.clone(), repo: root, ..test_sbx() };
        let agent = Agent { provider: Provider::Codex, model: None, context: None, auth: false };
        let files = AgentFiles { prompt: "prompt", last: "repair-last.txt", log: "repair.jsonl", repair: true };
        let cmd = agent_command(&b, files, &agent, "medium", None, None);
        // The fake CLI streams its input and replaces the old destination during validation.
        fs::write(dir.join("env.sh"), r#"codex() {
            [[ " $* " == *" -o /dev/null "* ]] || return 9
            ln -sf protected repair-last.txt
            cat
            return "$STATUS"
        }"#).unwrap();
        fs::write(dir.join("protected"), "untouched").unwrap();
        let last = dir.join("repair-last.txt");
        let run = |events: &str, status: &str| {
            fs::write(dir.join("prompt"), events).unwrap();
            Command::new("bash").arg("-c").arg(&cmd).env("STATUS", status).output().unwrap()
        };
        let events = r#"diagnostic
{"type":"turn.started"}
{"type":"item.completed","item":{"type":"agent_message","phase":"commentary","text":"still checking"}}
{"type":"item.completed","item":{"type":"agent_message","phase":"final_answer","text":"cannot: build failed"}}"#;
        let complete = format!("{events}\n{{\"type\":\"turn.completed\",\"usage\":{{\"input_tokens\":10,\"output_tokens\":2}}}}\n");
        assert!(!run(events, "0").status.success(), "an interrupted turn is not a repair");
        assert_eq!(run(&complete, "17").status.code(), Some(17));
        assert!(last.is_symlink(), "neither failure published a reply");
        let out = run(&complete, "0");
        assert!(out.status.success(), "{out:?}");
        assert!(String::from_utf8_lossy(&out.stdout).contains("turn.completed"));
        assert_eq!(fs::read_to_string(last).unwrap(), "cannot: build failed");
        assert_eq!(fs::read_to_string(dir.join("protected")).unwrap(), "untouched");
    }

    #[test]
    fn agent_exec_passes_requested_reasoning_effort() {
        let b = test_sbx();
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
        let b = test_sbx();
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
            ". /g/env.sh 2>/dev/null; cd /r && last=\"$(cd '/' && pwd -P)\"/'l' && codex exec --json --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check -m 'qwen3' -c model_provider=gespann -c 'model_providers.gespann={name=\"gespann\",base_url=\"http://host.docker.internal:8080/v1\",env_key=\"GESPANN_CODEX_KEY\",wire_api=\"responses\"}' -c model_reasoning_effort=medium -o \"$last\" - < '/p' > '/j' 2>&1; s=$?; grep -h '\"type\":\"turn.completed\"' '/j' 2>/dev/null | tail -n 1; if [ $s -ne 0 ]; then tail -n 20 '/j' 2>/dev/null; fi; exit $s"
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
        let b = Sbx { repo: home.join("repo").to_string_lossy().into_owned(), gespann: home.join("gespann").to_string_lossy().into_owned(), ..test_sbx() };
        std::fs::create_dir_all(&b.gespann).unwrap();
        std::fs::create_dir(&remote).unwrap();
        sh(&remote, "git init --quiet -b main && git commit --quiet --allow-empty -m first");
        let fetch_script = |command: &str| {
            github_git_script(&b, "https://github.com/example/repository.git", command, "fixture-token", &CheckoutTransport::default())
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
        let b = sbx_at(root);
        let script = github_git_script(
            &b,
            "https://github.com/example/repository.git",
            "credential fill",
            "fixture-token",
            &CheckoutTransport::default(),
        );
        let credential = sh(root, &format!("exec <<'EOF'\nprotocol=https\nhost=github.com\n\nEOF\n{script}"));
        assert!(credential.contains("username=x-access-token"));
        assert!(credential.contains("password=fixture-token"));
    }

    #[test]
    fn checkout_fetch_config_is_command_only_and_ignores_sandbox_git_config() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let b = sbx_at(root);
        let repo = q(&b.repo);
        let global = q(root.join(".gitconfig").to_str().unwrap());
        let system = q(root.join("system.gitconfig").to_str().unwrap());
        let url = "https://github.com/example/repository.git";
        sh(root, &format!(
            "git init --quiet {repo} && git config --file {global} url.https://wrong.example.test/github/.insteadOf {url} &&
             git config --file {global} http.sslVerify false &&
             git config --file {system} core.askPass /planted/askpass &&
             git -C {repo} config http.proxy http://planted.example.test &&
             git -C {repo} config http.sslVerify false"
        ));
        let c = crate::config::Config::from(|k| match k {
            "DATA_DIR" => Some(root.to_string_lossy().into_owned()),
            "CHECKOUT_GIT_PROXY" => Some("http://proxy.example.test:8080".into()),
            "CHECKOUT_GIT_CA_BUNDLE" => Some("/etc/company's CA/bundle.pem".into()),
            "CHECKOUT_GIT_EXTRA_CA_DIR" => Some("/etc/company CA/extra".into()),
            "CHECKOUT_GIT_MIRROR" => Some("https://mirror.example.test/github".into()),
            _ => None,
        }).unwrap();
        let transport = c.checkout_transport("linux:ssh");
        let prefix = format!(
            "export HOME={} XDG_CONFIG_HOME={} GIT_CONFIG_GLOBAL={global} GIT_CONFIG_SYSTEM={system} GIT_SSL_CAINFO=/planted.pem GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.sslVerify GIT_CONFIG_VALUE_0=false",
            q(root.to_str().unwrap()), q(root.to_str().unwrap())
        );
        // Read what Git sees with exactly the options passed to clone and fetch.
        let config = github_git_script(&b, url, &format!("-C {repo} config --list"), "fixture-token", transport);
        let output = run_shell("sh", root, &format!("{prefix}\n{config}"));
        for value in [
            "http.proxy=http://proxy.example.test:8080",
            "http.sslcainfo=/etc/company's CA/bundle.pem",
            "http.proxysslcainfo=/etc/company's CA/bundle.pem",
            "http.sslcapath=/etc/company CA/extra",
            "url.https://mirror.example.test/github/.insteadof=https://github.com/",
        ] {
            assert!(output.contains(value), "{output}");
        }
        assert!(!output.contains("wrong.example.test") && !output.contains("planted") && !output.contains("sslverify"));
        assert!(!config.contains("fixture-token"));

        let fetch_url = github_git_script(&b, url, &format!("-C {repo} ls-remote --get-url origin"), "fixture-token", transport);
        assert_eq!(run_shell("sh", root, &format!("{prefix}\n{fetch_url}")), "https://mirror.example.test/github/example/repository.git");
        let persisted = sh(root, &format!("git -C {repo} config --local --list"));
        assert!(persisted.contains(&format!("remote.origin.url={url}")));
        assert!(!persisted.contains("http.") && !persisted.contains("insteadof"));
    }

    #[tokio::test]
    async fn checkout_fetch_reaches_the_loopback_mirror_without_credentials() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        use tokio::net::TcpListener;

        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let b = sbx_at(root);
        let repo = q(&b.repo);
        sh(root, &format!("git init --quiet {repo}"));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let transport = CheckoutTransport {
            mirror: Some(format!("http://{}/github/", listener.local_addr().unwrap())),
            ..Default::default()
        };
        let script = github_git_script(
            &b, "https://github.com/example/repository.git",
            &format!("-C {repo} fetch --quiet -- origin main"), "fixture-token", &transport,
        );
        for (status, headers, body, diagnostic) in [
            ("401 Unauthorized", "WWW-Authenticate: Basic realm=\"Mirror\"\r\n", "", "terminal prompts disabled"),
            ("403 Forbidden", "", "TLS certificate renewal in progress", "The requested URL returned error: 403"),
            ("404 Not Found", "", "", "not found"),
        ] {
            let child = tokio::process::Command::new("sh")
                .args(["-c", &script])
                .current_dir(root)
                .env("http_proxy", "http://127.0.0.1:1")
                .stderr(std::process::Stdio::piped())
                .kill_on_drop(true)
                .spawn().unwrap();
            tokio::time::timeout(Duration::from_secs(10), async {
                let (stream, _) = listener.accept().await.unwrap();
                let mut stream = BufReader::new(stream);
                let mut request = String::new();
                while stream.read_line(&mut request).await.unwrap() > 2 {}
                assert!(request.starts_with("GET /github/example/repository.git/info/refs?service=git-upload-pack "), "{request}");
                assert!(!request.to_ascii_lowercase().contains("authorization:"));
                let response = format!("HTTP/1.1 {status}\r\n{headers}Content-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                stream.write_all(response.as_bytes()).await.unwrap();
                let result = child.wait_with_output().await.unwrap();
                let output = String::from_utf8_lossy(&result.stderr);
                assert_eq!(result.status.code(), Some(128), "{output}");
                assert!(output.contains(diagnostic), "{output}");
                assert!(checkout_transport_hint(result.status.code(), &output, &transport).is_none(), "{output}");
            }).await.expect("the checkout should reach the local mirror");
        }
    }

    #[test]
    fn checkout_transport_errors_name_the_setting() {
        let transport = CheckoutTransport { proxy: Some("http://proxy.example.test:80".into()), ..Default::default() };
        for (reason, expected) in [
            ("Could not resolve proxy: proxy.example.test", "CHECKOUT_GIT_PROXY"),
            ("Received HTTP code 407 from proxy after CONNECT", "CHECKOUT_GIT_PROXY"),
            ("Failed to connect to proxy.example.test port 8080", "CHECKOUT_GIT_PROXY"),
            ("SSL certificate problem: self signed certificate", "CHECKOUT_GIT_CA_BUNDLE"),
            ("Failed to connect to github.com port 443 after 5000 ms: Timeout was reached", "timed out"),
            ("Operation timed out after 5000 milliseconds with 0 bytes received", "timed out"),
            ("Operation too slow. Less than 1 bytes/sec transferred the last 1 seconds", "timed out"),
        ] {
            let error = format!("fatal: unable to access 'https://github.com/o/r.git/': {reason}");
            assert!(checkout_transport_hint(Some(128), &error, &transport).unwrap_or_default().contains(expected), "{error}");
            assert!(checkout_transport_hint(Some(1), &error, &transport).is_none(), "{error}");
        }
        for error in [
            "fatal: remote ref not found: SSL certificate problem: self signed certificate",
            "fatal: unable to access 'https://mirror.example.test/SSL%20certificate%20problem/': The requested URL returned error: 403",
            "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 407",
            "fatal: remote error: checkout failed\nfatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com",
        ] {
            assert!(checkout_transport_hint(Some(128), error, &transport).is_none(), "{error}");
        }
    }

    /// Each hint names the cause and one setting. A setting already in effect is something to
    /// check, never something to "set".
    #[test]
    fn checkout_hints_never_suggest_a_setting_already_in_effect() {
        let none = CheckoutTransport::default();
        let proxy = CheckoutTransport { proxy: Some("http://proxy.example.test:80".into()), ..Default::default() };
        let mirror = CheckoutTransport { mirror: Some("https://mirror.example.test/github/".into()), ..proxy.clone() };
        let ca = CheckoutTransport { ca_bundle: Some("/etc/ca.pem".into()), ..Default::default() };
        let dns = "fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com";
        let mirror_dns = "fatal: unable to access 'https://mirror.example.test/github/o/r.git/': Could not resolve host: mirror.example.test";
        let tls = "fatal: unable to access 'https://github.com/o/r.git/': server certificate verification failed. CAfile: /etc/ca.pem";
        let tunnel = "fatal: unable to access 'https://github.com/o/r.git/': CONNECT tunnel failed, response 403";
        let cases: [(&str, &CheckoutTransport, &[&str], &[&str]); 7] = [
            (dns, &none, &["resolve the Git host", "set CHECKOUT_GIT_PROXY"], &[]),
            (dns, &proxy, &["NO_PROXY"], &["set CHECKOUT_GIT_PROXY", "set CHECKOUT_GIT_MIRROR"]),
            (mirror_dns, &mirror, &["CHECKOUT_GIT_MIRROR host (mirror.example.test)", "DNS"], &["set CHECKOUT_GIT_MIRROR", "set CHECKOUT_GIT_PROXY"]),
            (tls, &none, &["Set CHECKOUT_GIT_CA_BUNDLE"], &[]),
            (tls, &ca, &["Check that the file in CHECKOUT_GIT_CA_BUNDLE"], &["Set CHECKOUT_GIT_CA_BUNDLE"]),
            (tunnel, &none, &["HTTPS_PROXY", "Set CHECKOUT_GIT_PROXY"], &[]),
            (tunnel, &proxy, &["Check CHECKOUT_GIT_PROXY"], &["Set CHECKOUT_GIT_PROXY"]),
        ];
        for (error, transport, wanted, unwanted) in cases {
            let hint = checkout_transport_hint(Some(128), error, transport).unwrap_or_default();
            for w in wanted { assert!(hint.contains(w), "{hint:?} lacks {w:?}"); }
            for u in unwanted { assert!(!hint.to_lowercase().contains(&u.to_lowercase()), "{hint:?} has {u:?}"); }
        }
    }

    /// A checkout blocked by a guard says why. Pins that the fetch no longer honours
    /// repository-local redirection of its Git directory.
    #[test]
    fn checkout_guards_refuse_with_a_message() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let b = sbx_at(root);
        let repo = q(&b.repo);
        let other = q(root.join("other.git").to_str().unwrap());
        sh(root, &format!(
            "git init --quiet {repo} && git init --quiet --bare {other} &&
             git -C {other} config http.proxy http://planted.example.test:1 &&
             printf '%s\n' {other} > {repo}/.git/commondir"
        ));
        let script = github_git_script(&b, "https://github.com/o/r.git", &format!("-C {repo} config --get http.proxy"), "t", &CheckoutTransport::default());
        let out = std::process::Command::new("sh").args(["-c", &script]).current_dir(root).output().unwrap();
        assert!(!out.status.success());
        let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        assert!(text.contains(".git/commondir exists") && text.contains("Delete the sandbox"), "{text}");
        assert!(!text.contains("planted"), "{text}");

        sh(root, &format!("rm {repo}/.git/commondir && mv {repo}/.git {repo}/real.git && ln -s real.git {repo}/.git"));
        let out = std::process::Command::new("sh").args(["-c", &script]).current_dir(root).output().unwrap();
        assert!(!out.status.success());
        assert!(String::from_utf8_lossy(&out.stderr).contains(".git is a symlink"));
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

#[cfg(test)]
#[path = "relay_tests.rs"]
mod relay_tests;
