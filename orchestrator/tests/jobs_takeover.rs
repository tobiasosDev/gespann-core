//! A job picked up again by another orchestrator resumes where it was: with a fake sandbox provider
//! that records every call and a stub of the UI's internal API.

mod core_fake;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::Result;
use async_trait::async_trait;
use axum::body::Bytes;
use axum::http::{StatusCode, Uri};
use axum::routing::any;
use axum::Router;
use gespann_orchestrator::config::{CodexApi, Config};
use gespann_orchestrator::db::{now, Db, Job};
use gespann_orchestrator::sandbox::{CommandResult, CreateOpts, ProcState, ProcessStatus, Sandboxes, SharedCleanup};
use gespann_orchestrator::ui::Ui;
use gespann_orchestrator::{codex, jobs, Ctx, Locks};
use tokio::net::TcpListener;

const SECRET: &str = "test-session-secret-of-some-length-0123";
const TOKEN: &str = "0123456789abcdef01234567";
const SB: &str = "/sb/1";
const RECIPE_ERROR: &str = "invalid recipe:\n  - version: must be 1";

#[derive(Default)]
struct State {
    next_pid: u64,
    /// Every background command: (pid, command).
    starts: Vec<(u64, String)>,
    kills: Vec<u64>,
    stops: usize,
    stop_replies: std::collections::VecDeque<(Duration, bool)>,
    execs: Vec<String>,
    recordings: usize,
    files: HashMap<String, Vec<u8>>,
    /// The fake tester runs until this is set.
    tester_done: bool,
    /// Status polls of the tester's process.
    tester_polls: usize,
    /// The video process runs this long after it started.
    videos_take: Option<(Duration, Instant)>,
    hold_tester_launch: bool,
    hold_tester_status: bool,
    /// The teardown (`verify finish`) never answers its status.
    hold_finish_status: bool,
    /// A stop takes this long before the provider confirms it.
    stop_delay: Option<Duration>,
    /// Stops the provider confirmed.
    stops_done: usize,
    /// When the provider said the sandbox runs, and when each stop request reached it.
    running_at: Vec<Instant>,
    stop_at: Vec<Instant>,
    /// Sandboxes made, and removed.
    creates: usize,
    removes: Vec<String>,
    /// Drop the create reply after the provider allocated the sandbox.
    hold_create_reply: bool,
    create_key: Option<String>,

    /// The sandbox of each `exec`, in order.
    exec_ids: Vec<String>,
    /// The first test is blocked by a gap in the copy, so the run repairs it.
    gap: bool,
    checkout_fault: Option<&'static str>,
    finish_without_summary: bool,
    /// With `gap`: the first test also passed one check and failed another.
    mixed: bool,
    /// The repository keeps its own recipe in `.gespann/verify.yml`.
    repo_recipe: bool,
    default_recipe_only: bool,
    invalid_repo_recipe: bool,
    missing_saved_recipe: bool,
    /// How the run-data cleanup answers: "error" (its script fails), "transport" (no answer) or "full".
    prune_fault: Option<&'static str>,
    /// The provider fails to delete sandboxes.
    fail_remove: bool,
    fail_start: bool,
    fail_stop: bool,
    quota_one: bool,
    occupied: bool,
    /// A port the old run's service still holds: cleanup verification probes it for real
    /// until the test releases it, then reports it free without probing the OS again.
    service_port: Option<std::net::SocketAddr>,
    /// The test puts a failed check down to the base branch; on the base it fails the same way (true) or passes (false).
    claim: Option<bool>,
    /// The second test's tester runs until this is unset.
    hold_second: bool,
    /// The base comparison tester (`00000000ba5e`) runs until this is unset.
    hold_base: bool,
    cancel_at_key_file: bool,
    supersede_base_at: Option<&'static str>,
    base_state_ready: bool,
    missing_base_state: bool,
    broken_second_json: bool,
    fail_base_checkout: bool,
    cancel_base: bool,
    /// What the first test's result is (`judged`), instead of the one `gap` and `mixed` give.
    first: Option<serde_json::Value>,
    /// Files listed in the first attempt's out directory (`0123456789ab/out`).
    first_files: Vec<String>,
    /// Override the tester's exit code and stdout tail (e.g. to verify non-zero exit diagnostics).
    tester_exit: Option<(i32, String)>,
    timing_detail: Option<String>,
    /// What the second test's result is (`judged`), instead of a PASS.
    second: Option<serde_json::Value>,
    /// What the base test's result is (`judged`), for `00000000ba5e/work/result.json`.
    base_result: Option<serde_json::Value>,
    /// Files listed in the base attempt's out directory (`00000000ba5e/out`).
    base_files: Vec<String>,
    /// The checkout of a quick check ends on another commit than the one asked for.
    stale_branch: bool,
    /// The second test's finish writes no result.
    no_second: bool,
    /// The database, to see what the job wrote while a command starts.
    db: Option<Db>,
    /// The bundle of each of the project's sandboxes when the repair agent started.
    agent_bundles: Vec<i64>,
    /// The fetched target branch does not contain the target commit the server recorded for the run.
    target_rewritten: bool,
    /// When set, `diff -rq` reports recipe changes and `git diff --no-index` returns this unified diff.
    repair_diff: Option<String>,
}

#[derive(Default)]
struct FakeSandboxes {
    s: Mutex<State>,
    seen: Arc<Mutex<Vec<String>>>,
    ssh_target: Option<String>,
}

impl FakeSandboxes {
    fn state<T>(&self, f: impl FnOnce(&mut State) -> T) -> T {
        f(&mut self.s.lock().unwrap())
    }
    fn push_during_base(&self, point: &str) {
        let Some(db) = self.state(|s| s.db.clone().filter(|_| s.supersede_base_at == Some(point))) else { return };
        db.with(|c| c.execute(
            "insert into runs (id, project_id, pr, head, base, base_ref, status, token, created) values (2, 1, 4, ?1, ?2, 'main', 'queued', ?3, ?4)",
            [&"e".repeat(40), &"b".repeat(40), &"f".repeat(24), &now()],
        )).unwrap();
    }
    fn started(&self, needle: &str) -> usize {
        self.state(|s| s.starts.iter().filter(|(_, c)| c.contains(needle)).count())
    }
    fn executed(&self, needle: &str) -> usize {
        self.state(|s| s.execs.iter().filter(|c| c.contains(needle)).count())
    }
    /// The simulated cleanup freed the old service's port. Probing the dropped address again
    /// would race with any other socket the OS hands that ephemeral port to, so the fake
    /// records the release instead; `ssh.rs` keeps the real socket check for the provider.
    fn release_service_port(&self, service: TcpListener) {
        drop(service);
        self.state(|s| s.service_port = None);
    }
}

fn is_tester(command: &str) -> bool {
    command.contains("codex exec") && command.contains("/work/prompt.txt")
}

fn ok(stdout: &str) -> CommandResult {
    CommandResult { exit_code: Some(0), stdout: stdout.into(), stderr: String::new(), timed_out: false }
}

#[async_trait]
impl Sandboxes for FakeSandboxes {
    fn ssh_target(&self) -> Option<String> {
        self.ssh_target.clone()
    }
    fn public(&self, text: &str) -> String {
        match &self.ssh_target {
            Some(host) => gespann_orchestrator::sandbox::ssh::public_text(host, text),
            None => text.to_owned(),
        }
    }
    fn kind(&self) -> &str {
        if self.ssh_target.is_some() { "ssh" } else { "remote" }
    }
    async fn create(&self, _opts: CreateOpts) -> Result<String> {
        let hold = self.state::<Result<bool>>(|s| {
            anyhow::ensure!(!s.quota_one || !s.occupied, "sandbox provider is at quota");
            s.occupied = true;
            s.creates += 1;
            Ok(s.hold_create_reply)
        })?;
        if hold {
            std::future::pending::<()>().await;
        }
        Ok(SB.into())
    }
    fn recoverable_creates(&self) -> bool {
        true
    }
    async fn create_as(&self, key: &str, opts: CreateOpts) -> Result<String> {
        let existing = self.state(|s| s.create_key.replace(key.to_owned()).as_deref() == Some(key));
        if existing {
            return Ok(SB.to_owned());
        }
        self.create(opts).await
    }
    async fn exists(&self, _id: &str) -> Result<bool> {
        Ok(true)
    }
    fn home(&self, id: &str) -> String {
        id.into()
    }
    async fn ensure_running(&self, _id: &str) -> Result<()> {
        anyhow::ensure!(!self.state(|s| s.fail_start), "capacity unavailable");
        self.state(|s| s.running_at.push(Instant::now()));
        Ok(())
    }
    async fn keep_alive(&self, _id: &str) -> Result<()> {
        Ok(())
    }
    async fn stop(&self, _id: &str) -> Result<()> {
        let (delay, failed) = self.state(|s| {
            s.stops += 1;
            s.stop_at.push(Instant::now());
            s.stop_replies.pop_front().unwrap_or((s.stop_delay.unwrap_or_default(), s.fail_stop))
        });
        tokio::time::sleep(delay).await;
        anyhow::ensure!(!failed, "no stop confirmation");
        self.state(|s| s.stops_done += 1);
        Ok(())
    }
    async fn remove(&self, id: &str) -> Result<()> {
        self.state(|s| {
            anyhow::ensure!(!s.fail_remove, "the provider did not answer");
            s.removes.push(id.into());
            s.occupied = false;
            Ok(())
        })
    }
    async fn reconcile_shared_host(&self, _id: &str, _run: Option<&str>, phase: SharedCleanup) -> Result<()> {
        if matches!(phase, SharedCleanup::Verify) {
            if let Some(address) = self.state(|s| s.service_port) {
                std::net::TcpListener::bind(address)?;
            }
        }
        Ok(())
    }
    async fn exec(&self, id: &str, command: &str, _timeout: u64) -> Result<CommandResult> {
        if command.contains("00000000ba5e/out") && command.contains("wc -c") {
            let listing = self.state(|s| s.base_files.iter().map(|f| format!("123 {f}\n")).collect::<String>());
            return Ok(ok(&listing));
        }
        if command.contains("2>&1 && git clean -fdq 2>&1") {
            self.seen.lock().unwrap().push("base checkout".into());
        }
        if command.contains("fetch --quiet origin") {
            self.seen.lock().unwrap().push("fetch".into());
        } else if command.contains("merge --quiet") {
            self.seen.lock().unwrap().push("merge".into());
        }
        self.state(|s| {
            s.execs.push(command.into());
            s.exec_ids.push(id.into());
        });
        if let Some(rest) = command.strip_prefix("tar -czf ") {
            let parts: Vec<&str> = rest.split_whitespace().collect();
            if parts.len() >= 4 && parts[1] == "-C" && parts[3] == "project" {
                let tgz_path = parts[0];
                let base_dir = parts[2];
                let prefix = format!("{base_dir}/project/");
                let tmp = tempfile::tempdir()?;
                let proj_dir = tmp.path().join("project");
                std::fs::create_dir_all(&proj_dir)?;
                let files: Vec<(String, Vec<u8>)> = self.state(|s| {
                    s.files
                        .iter()
                        .filter_map(|(k, v)| k.strip_prefix(&prefix).map(|rel| (rel.to_string(), v.clone())))
                        .collect()
                });
                for (rel, bytes) in files {
                    let dest = proj_dir.join(&rel);
                    if let Some(parent) = dest.parent() { std::fs::create_dir_all(parent)?; }
                    std::fs::write(&dest, &bytes)?;
                }
                let out = tmp.path().join("project.tgz");
                let st = std::process::Command::new("tar")
                    .env("COPYFILE_DISABLE", "1")
                    .args(["-czf"])
                    .arg(&out)
                    .arg("-C")
                    .arg(tmp.path())
                    .arg("project")
                    .status()?;
                if !st.success() {
                    return Ok(CommandResult { exit_code: Some(1), ..ok("tar failed") });
                }
                let data = std::fs::read(&out)?;
                self.state(|s| { s.files.insert(tgz_path.into(), data); });
                return Ok(ok(""));
            }
        }
        if command.contains("tar -xzf project.tgz -C project.new") {
            if let Some(gespann) = command.split("cd ").nth(1).and_then(|r| r.split(';').next()).map(str::trim) {
                let tgz_path = format!("{gespann}/project.tgz");
                let bytes = self.state(|s| s.files.get(&tgz_path).cloned());
                if let Some(data) = bytes.filter(|b| b.starts_with(&[0x1f, 0x8b])) {
                    let tmp = tempfile::tempdir()?;
                    let in_tgz = tmp.path().join("project.tgz");
                    std::fs::write(&in_tgz, &data)?;
                    let st = std::process::Command::new("tar").args(["-xzf"]).arg(&in_tgz).arg("-C").arg(tmp.path()).status()?;
                    if !st.success() {
                        return Ok(CommandResult { exit_code: Some(1), ..ok("tar extract failed") });
                    }
                    let proj = tmp.path().join("project");
                    let mut extracted = Vec::new();
                    let mut stack = vec![proj.clone()];
                    while let Some(dir) = stack.pop() {
                        for entry in std::fs::read_dir(&dir)? {
                            let entry = entry?;
                            let p = entry.path();
                            if p.is_dir() { stack.push(p); }
                            else if p.is_file() {
                                let rel = p.strip_prefix(&proj)?.to_string_lossy().replace('\\', "/");
                                extracted.push((format!("{gespann}/project/{rel}"), std::fs::read(&p)?));
                            }
                        }
                    }
                    let prefix = format!("{gespann}/project/");
                    self.state(|s| {
                        s.files.retain(|k, _| !k.starts_with(&prefix));
                        for (k, v) in extracted { s.files.insert(k, v); }
                        s.files.remove(&tgz_path);
                    });
                }
            }
        }
        if let Some(cp_idx) = command.find("cp -a ") {
            let args: Vec<&str> = command[cp_idx + 6..].split_whitespace().collect();
            if args.len() >= 2 && args[1].contains("project.repaired/project") {
                let src_prefix = format!("{}/", args[0].trim_end_matches('/'));
                let dst_prefix = format!("{}/", args[1].trim_end_matches('/'));
                self.state(|s| {
                    let copied: Vec<(String, Vec<u8>)> = s.files.iter()
                        .filter_map(|(k, v)| k.strip_prefix(&src_prefix).map(|rel| (format!("{dst_prefix}{rel}"), v.clone())))
                        .collect();
                    s.files.retain(|k, _| !k.starts_with(&dst_prefix));
                    for (k, v) in copied { s.files.insert(k, v); }
                });
            }
        }
        if command.contains("00000000ba5e") && command.contains("umask 077") {
            self.push_during_base("keys");
        }
        if command.contains("00000000ba5e/work/state.json") && command.contains("test -s") {
            self.state(|s| s.base_state_ready = !s.missing_base_state);
        }
        if command.contains("umask 077") && self.state(|s| s.cancel_at_key_file) {
            self.state(|s| s.db.clone().unwrap()).with(|c| c.execute("update runs set status='cancelled' where id=1", []))?;
        }
        if command.contains("tornDown") {
            match self.state(|s| s.prune_fault) {
                Some("transport") => anyhow::bail!("sandbox service POST /exec: connection reset"),
                Some("error") => return Ok(CommandResult { exit_code: Some(1), stdout: String::new(), stderr: "EACCES: permission denied".into(), timed_out: false }),
                Some("full") => return Ok(CommandResult { exit_code: Some(3), stdout: String::new(), stderr: "less than 128 MiB free".into(), timed_out: false }),
                _ => {}
            }
        }
        if command.contains("2>&1 && git clean -fdq 2>&1") && self.state(|s| s.fail_base_checkout) {
            if let Some(db) = self.state(|s| if s.cancel_base { s.db.clone() } else { None }) {
                db.with(|c| c.execute("update runs set status='cancelled',error='superseded by a newer push' where id=1", []))?;
            }
            return Ok(CommandResult { exit_code:Some(1), ..ok("checkout failed") });
        }
        if command.contains(&format!("checkout --quiet --force --detach {}", "c".repeat(40))) {
            match self.state(|s| s.checkout_fault) {
                Some("transport") => anyhow::bail!("provider connection lost"),
                Some("exit") => return Ok(CommandResult { exit_code: Some(128), ..ok("index.lock exists") }),
                Some("head") => return Ok(ok(&"b".repeat(40))),
                _ => {}
            }
        }
        Ok(if command == "broken teardown" {
            CommandResult { exit_code: Some(1), ..ok("env.down failed") }
        } else if command.contains("gespann verify recipe") {
            if command.contains("/repo-recipe/verify.yml") && self.state(|s| s.invalid_repo_recipe) {
                CommandResult { exit_code: Some(1), ..ok(&serde_json::json!({ "ok": false, "error": RECIPE_ERROR }).to_string()) }
            } else {
                ok("{\"ok\":true,\"timeout\":30,\"prompt\":null}\n")
            }
        } else if command.contains("gespann verify access-format") {
            // The sandbox runner reads the worker's `{ policy, keys }` file.
            ok("2\n")
        } else if command.contains("curl -s -o /dev/null") {
            ok("200")
        } else if command.contains("git cat-file -e HEAD:.gespann/verify.yml") {
            // Exit 3: the repository keeps no recipe of its own, so the project's saved one applies.
            if self.state(|s| s.repo_recipe && (!s.default_recipe_only || s.execs.iter().any(|c| c.contains("--detach FETCH_HEAD")))) {
                ok("")
            } else {
                CommandResult { exit_code: Some(3), ..ok("") }
            }
        } else if (command.contains("test -f") && (command.contains("state.json") || (command.contains("/project/verify.yml") && self.state(|s| s.missing_saved_recipe))))
            || (command.contains("merge-base --is-ancestor") && self.state(|s| s.target_rewritten))
            || (command.contains("diff -rq -x NOTES.md") && self.state(|s| s.repair_diff.is_some()))
        {
            CommandResult { exit_code: Some(1), ..ok("") }
        } else if command.contains("git diff --no-index") {
            match self.state(|s| s.repair_diff.clone()) {
                Some(diff) => CommandResult { exit_code: Some(1), ..ok(&diff) },
                None => ok(""),
            }
        } else if command.contains("rev-parse --verify") {
            // main moved on since GitHub's base commit of the PR.
            ok(&format!("{}\n", "d".repeat(40)))
        } else if command.contains("rev-parse HEAD") && command.contains(&"a".repeat(40)) && !self.state(|s| s.stale_branch) {
            ok(&format!("{}\n", "a".repeat(40)))
        } else if command.contains("rev-parse HEAD") {
            ok(&format!("{}\n", "c".repeat(40)))
        } else if command.contains("0123456789ab/out") && command.contains("wc -c") {
            let listing = self.state(|s| s.first_files.iter().map(|f| format!("123 {f}\n")).collect::<String>());
            ok(&listing)
        } else {
            ok("")
        })
    }
    async fn start(&self, _id: &str, command: &str) -> Result<u64> {
        if command.contains("verify prepare") {
            self.seen.lock().unwrap().push("prepare".into());
            if command.contains("00000000ba5e") { self.push_during_base("launch"); }
        }
        let (pid, hold) = self.state(|s| {
            if command.contains("gespann-replay") {
                if let Some((take, _)) = s.videos_take {
                    s.videos_take = Some((take, Instant::now()));
                }
            }
            if command.contains("repair-prompt.txt") {
                if let Some(db) = &s.db {
                    s.agent_bundles = db.slots(1).unwrap().iter().map(|x| x.bundle).collect();
                }
            }
            s.next_pid += 1;
            s.starts.push((s.next_pid, command.into()));
            (s.next_pid, s.hold_tester_launch && is_tester(command))
        });
        if hold {
            std::future::pending::<()>().await;
        }
        Ok(pid)
    }
    async fn status(&self, _id: &str, pid: u64, _tail: usize) -> Result<ProcessStatus> {
        let stuck = self.state(|s| s.starts.iter().any(|(p, c)| *p == pid
            && ((s.hold_tester_status && is_tester(c)) || (s.hold_finish_status && c.contains("verify finish")))));
        if stuck {
            self.state(|s| s.tester_polls += 1);
            std::future::pending::<()>().await;
        }
        self.state(|s| {
            let exited = |stdout: &str| ProcessStatus { state: ProcState::Exited, exit_code: Some(0), stdout: stdout.into(), stderr: String::new() };
            let command = s.starts.iter().find(|(p, _)| *p == pid).map(|(_, c)| c.clone()).unwrap_or_default();
            let run = command.split_whitespace().skip_while(|word| *word != "--run").nth(1).map(|r| r.trim_matches('\'')).unwrap_or("abcdef012345");
            let encoding = s.videos_take.is_some_and(|(take, at)| at.elapsed() < take);
            Ok(if command.contains("gespann-replay") && encoding {
                ProcessStatus { state: ProcState::Running, exit_code: None, stdout: String::new(), stderr: String::new() }
            } else if is_tester(&command) {
                s.tester_polls += 1;
                if s.tester_done
                    && !(s.hold_second && command.contains("cdef01234567"))
                    && !(s.hold_base && command.contains("00000000ba5e"))
                {
                    if let Some((code, ref out)) = s.tester_exit {
                        ProcessStatus { state: ProcState::Exited, exit_code: Some(code), stdout: out.clone(), stderr: String::new() }
                    } else {
                        // What Codex's step prints after it: its `turn.completed` line (boxes::agent_command).
                        exited(if command.contains("codex exec") { r#"{"type":"turn.completed","usage":{"input_tokens":1200,"cached_input_tokens":1000,"output_tokens":30}}"# } else { "" })
                    }
                } else {
                    ProcessStatus { state: ProcState::Running, exit_code: None, stdout: String::new(), stderr: String::new() }
                }
            } else if command.contains("verify prepare") && command.contains("00000000ba5e") && s.supersede_base_at == Some("launch") {
                ProcessStatus { state: ProcState::Running, exit_code: None, stdout: String::new(), stderr: String::new() }
            } else if command.contains("verify prepare") {
                let start = serde_json::json!({"key":"12345678-1234-1234-1234-123456789abc","phase":"Prepare step","detail":s.timing_detail.as_deref().unwrap_or("Build"),"started":chrono::Utc::now().timestamp_millis()});
                let mut end = start.clone();
                end["ended"] = start["started"].clone();
                end["outcome"] = "ok".into();
                end["cache"] = "hit".into();
                exited(&format!("gespann-span {start}\ngespann-span {end}\n{{\"ok\":true,\"url\":\"http://127.0.0.1:4000/\",\"run\":\"{run}\"}}\n"))
            } else if command.contains("verify finish") {
                if run == "00000000ba5e" && s.supersede_base_at.is_some() && !s.base_state_ready {
                    let summary = r#"{"outcome":"FAIL","run":"00000000ba5e","teardownErrors":["cleanup status unknown: run state is missing or invalid"]}"#;
                    return Ok(ProcessStatus { exit_code: Some(1), ..exited(summary) });
                }
                let missing = s.finish_without_summary && (command.contains("--wait 5") || run == "0123456789ab");
                let summary = format!("{{\"outcome\":\"FAIL\",\"teardownErrors\":[],\"run\":\"{run}\"}}\n");
                ProcessStatus { exit_code: Some(1), ..exited(if missing { "" } else { &summary }) }
            } else if command.contains("npm prefix -g") {
                exited("gespann: installing gespann main in the sandbox\n")
            } else {
                exited("")
            })
        })
    }
    async fn kill(&self, _id: &str, pid: u64) -> Result<()> {
        self.state(|s| s.kills.push(pid));
        Ok(())
    }
    async fn read_file(&self, _id: &str, path: &str) -> Result<Option<String>> {
        if path.ends_with("cdef01234567/work/result.json") && self.state(|s| s.broken_second_json) { return Ok(Some("{".into())); }
        if path.ends_with("cdef01234567/work/result.json") && self.state(|s| s.no_second) {
            return Ok(None);
        }
        let given = if path.ends_with("0123456789ab/work/result.json") {
            self.state(|s| s.first.clone())
        } else if path.ends_with("cdef01234567/work/result.json") {
            self.state(|s| s.second.clone())
        } else if path.ends_with("00000000ba5e/work/result.json") {
            self.state(|s| s.base_result.clone())
        } else {
            None
        };
        if let Some(judged) = given {
            let outcome = judged["outcome"].clone();
            return Ok(Some(serde_json::json!({ "judged": judged, "outcome": outcome }).to_string()));
        }
        if path.ends_with("0123456789ab/work/result.json") && self.state(|s| s.gap && s.mixed) {
            let judged = serde_json::json!({
                "verdict": {"verdict": "FAIL", "summary": "the cart breaks", "checks": [
                    {"expect": "sign in", "observed": "ok", "result": "pass", "proof": ["login.png"]},
                    {"expect": "the cart opens", "observed": "error 500", "result": "fail", "proof": ["cart.png"]},
                    {"expect": "a mail is sent", "observed": "no mail service", "result": "blocked", "fix": "fake the mail service"}
                ], "proof": ["login.png", "cart.png"]},
                "outcome": "FAIL", "problems": []
            });
            return Ok(Some(serde_json::json!({ "judged": judged, "outcome": "FAIL" }).to_string()));
        }
        if path.ends_with("0123456789ab/work/result.json") && self.state(|s| s.gap) {
            let judged = serde_json::json!({
                "verdict": {"verdict": "BLOCKED", "summary": "no mail fake", "checks": [{"expect": "a mail is sent", "observed": "no mail service", "result": "blocked", "fix": "fake the mail service"}], "proof": []},
                "outcome": "BLOCKED", "problems": []
            });
            return Ok(Some(serde_json::json!({ "judged": judged, "outcome": "BLOCKED" }).to_string()));
        }
        if let (true, Some(same)) = (path.ends_with("/work/result.json"), self.state(|s| s.claim)) {
            let judged = if path.contains("/runs/00000000ba5e/") {
                let (result, observed) = if same { ("fail", "the total is off by one here too") } else { ("pass", "the total is right") };
                serde_json::json!({
                    "verdict": {"verdict": "FAIL", "summary": "on main", "checks": [{"expect": "the total is right", "observed": observed, "result": result, "same": same, "proof": ["total.png"]}], "proof": ["total.png"]},
                    "outcome": "FAIL", "problems": []
                })
            } else {
                serde_json::json!({
                    "verdict": {"verdict": "PASS", "summary": "works", "checks": [
                        {"expect": "e", "observed": "o", "result": "pass", "proof": ["a.png"]},
                        {"expect": "the total is right", "observed": "off by one", "result": "fail", "pre_existing": "Total.tsx is unchanged", "proof": ["b.png"]}
                    ], "proof": ["a.png", "b.png"]},
                    "outcome": "PASS", "problems": []
                })
            };
            let outcome = judged["outcome"].clone();
            return Ok(Some(serde_json::json!({ "judged": judged, "outcome": outcome }).to_string()));
        }
        if path.ends_with("/work/result.json") {
            let judged = serde_json::json!({
                "verdict": {"verdict": "PASS", "summary": "works", "checks": [{"expect": "e", "observed": "o", "result": "pass", "proof": ["a.png"]}], "proof": ["a.png"]},
                "outcome": "PASS", "problems": []
            });
            return Ok(Some(serde_json::json!({ "judged": judged, "outcome": "PASS", "timing": { "events": "", "complete": true } }).to_string()));
        }
        Ok(self.state(|s| s.files.get(path).map(|b| String::from_utf8_lossy(b).into_owned())))
    }
    async fn write_file(&self, _id: &str, path: &str, content: &[u8]) -> Result<()> {
        self.state(|s| s.files.insert(path.into(), content.to_vec()));
        Ok(())
    }
    async fn download(&self, _id: &str, path: &str) -> Result<Vec<u8>> {
        Ok(self.state(|s| s.files.get(path).cloned()).unwrap_or_else(|| b"tgz".to_vec()))
    }
    async fn capacity(&self) -> Result<Option<(u32, f64)>> {
        Ok(None)
    }
    async fn start_recording(&self, _id: &str, _file: &str) -> Result<()> {
        self.state(|s| s.recordings += 1);
        Ok(())
    }
    async fn stop_recording(&self, _id: &str) -> Result<()> {
        Ok(())
    }
}

/// The UI's internal API with canned answers; records each path it was asked.
async fn ui_stub(refuse: Option<&'static str>, bundle: String, slow_ci: bool) -> (String, Arc<Mutex<Vec<String>>>) {
    let seen = Arc::new(Mutex::new(vec![]));
    let log = seen.clone();
    let app = Router::new().fallback(any(move |uri: Uri, bytes: Bytes| {
        let log = log.clone();
        let bundle = bundle.clone();
        async move {
            let path = uri.to_string();
            log.lock().unwrap().push(path.clone());
            if path == "/internal/git-token/revoke" {
                let request: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                assert_eq!(request["token"], "ghs_test");
                tokio::time::sleep(Duration::from_millis(20)).await;
                log.lock().unwrap().push("revoked".into());
                return (StatusCode::NO_CONTENT, [("content-type", "application/json")], String::new());
            }
            let body = if path.ends_with("/admit") {
                serde_json::json!({ "refused": refuse }).to_string()
            } else if path.ends_with("/pull") {
                r#"{"pull":{"state":"open","merged":false,"head":"h"}}"#.to_string()
            } else if slow_ci && path == "/internal/runs/1/ci-decision" {
                tokio::time::sleep(Duration::from_millis(2200)).await;
                r#"{"kind":"wait","ms":30000,"line":"waiting for upstream CI"}"#.to_string()
            } else if path.ends_with("/await-checks") {
                r#"{"step":"go"}"#.to_string()
            } else if path.ends_with("/git-token") {
                r#"{"token":"ghs_test"}"#.to_string()
            } else if path.ends_with("/bundle") {
                serde_json::json!({ "file": bundle }).to_string()
            } else if path.contains("/access-policy") {
                let policy = serde_json::json!({"access": [], "grant": [], "uses": [], "instruction": "review access"});
                serde_json::json!({"pr": policy, "base": policy}).to_string()
            } else if path.ends_with("/context") {
                r##"{"prText":"# Title\n\nBody\n","issues":[],"issuesMd":"","unread":null,"accessFormat":2}"##.to_string()
            } else {
                "{}".to_string()
            };
            let status = if path.ends_with("/ci-decision") && !(slow_ci && path == "/internal/runs/1/ci-decision") { StatusCode::NOT_FOUND } else { StatusCode::OK };
            (status, [("content-type", "application/json")], body)
        }
    }));
    (core_fake::serve(app).await, seen)
}

struct World {
    ctx: Arc<Ctx>,
    sb: Arc<FakeSandboxes>,
    seen: Arc<Mutex<Vec<String>>>,
    _data: tempfile::TempDir,
}

async fn world(kind: &str, refuse: Option<&'static str>) -> World {
    world_with_ci(kind, refuse, false).await
}

async fn world_with_ci(kind: &str, refuse: Option<&'static str>, slow_ci: bool) -> World {
    world_on_with_ci(kind, refuse, None, slow_ci).await
}

async fn world_on(kind: &str, refuse: Option<&'static str>, provider: &str) -> World {
    world_on_with_ci(kind, refuse, (provider == "ssh").then_some("new-host.test"), false).await
}

async fn world_on_with_ci(kind: &str, refuse: Option<&'static str>, ssh_target: Option<&str>, slow_ci: bool) -> World {
    let provider = if ssh_target.is_some() { "ssh" } else { "remote" };
    let db = Db::memory().unwrap();
    let data = tempfile::tempdir().unwrap();
    let bundle = data.path().join("source.bundle");
    std::fs::write(&bundle, b"bundle").unwrap();
    let (url, seen) = ui_stub(refuse, bundle.to_string_lossy().into_owned(), slow_ci).await;
    // Fresh, with an access token valid for days: a fork run needs no refresh first.
    let access = {
        use base64::Engine;
        let exp = (chrono::Utc::now() + chrono::Duration::days(5)).timestamp();
        format!("e30.{}.sig", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(serde_json::json!({ "exp": exp }).to_string()))
    };
    let auth = serde_json::json!({ "last_refresh": chrono::Utc::now().to_rfc3339(), "tokens": { "access_token": access, "refresh_token": "r0", "id_token": "i", "account_id": "a" } }).to_string();
    let sealed = codex::seal(SECRET, &auth);
    let t = now();
    db.with(|c| {
        c.execute("insert into users (id, github_id, login, created, codex_state, codex_auth) values (1, 1, 'tobi', ?1, 'connected', ?2)", [&t, &sealed])?;
        c.execute("insert into projects (id, owner_id, installation_id, repo, repo_id, default_branch, setup, recipe, created) values (1, 1, 9, 'acme/shop', 11, 'main', 'ready', 'version: 1', ?1)", [&t])?;
        c.execute(
            "insert into runs (id, project_id, pr, head, base, base_ref, status, token, check_run_id, created) values (1, 1, 4, ?1, ?2, 'main', 'queued', ?3, 77, ?4)",
            [&"a".repeat(40), &"b".repeat(40), &TOKEN.to_string(), &t],
        )?;
        c.execute("insert into jobs (id, project_id, kind, status, run_id, created, started) values (1, 1, ?1, 'running', 1, ?2, ?2)", [kind, &t])?;
        Ok(())
    })
    .unwrap();
    let sb = Arc::new(FakeSandboxes {
        seen: seen.clone(),
        ssh_target: ssh_target.map(str::to_owned),
        ..Default::default()
    });
    let cfg = Config { base_url: "https://gespann.test".into(), ui_url: url.clone(), data_dir: data.path().to_string_lossy().into(), session_secret: SECRET.into(), gespann_ref: "main".into(), gespann_source: "http://127.0.0.1:9/core".into(), ..Default::default() };
    let pool = gespann_orchestrator::sandbox::pool::Pool::new(vec![gespann_orchestrator::sandbox::pool::Provider {
        spec: provider.into(),
        platform: gespann_orchestrator::sandbox::Platform::Linux,
        sb: sb.clone(),
        parallel: gespann_orchestrator::worker::Parallel { jobs: if provider == "ssh" { 2 } else { 1 }, why: "test".into() },
        logins: Vec::new(),
        default: true,
    }]);
    let ctx = Arc::new(Ctx { db, pool, ui: Ui::new(&url, SECRET).with_patience(Duration::from_secs(5)), cfg, locks: Locks::default(), refresh_backoff: Default::default() });
    World { ctx, sb, seen, _data: data }
}

async fn process(ctx: Arc<Ctx>, job: Job) {
    jobs::process_with_poll(ctx, job, Duration::from_millis(5)).await;
}

#[tokio::test]
async fn a_recovered_job_waits_for_the_shared_mac() {
    use gespann_orchestrator::sandbox::pool::{Pool, Provider};
    use gespann_orchestrator::sandbox::Platform;
    use gespann_orchestrator::worker::Parallel;

    let mut w = world("setup", Some("refused")).await;
    let ctx = Arc::get_mut(&mut w.ctx).unwrap();
    ctx.db.with(|c| c.execute("update projects set platform = 'macos' where id = 1", [])).unwrap();
    ctx.pool = Pool::new(vec![Provider {
        spec: "ssh".into(),
        platform: Platform::Macos,
        sb: w.sb.clone(),
        parallel: Parallel { jobs: 1, why: "shared Mac".into() },
        logins: vec![],
        default: true,
    }]);
    let busy = ctx.locks.lock("macos-ssh-job", 0).await;
    let job = ctx.db.job(1).unwrap().unwrap();
    let mut recovery = tokio::spawn(jobs::process(w.ctx.clone(), job));
    assert!(tokio::time::timeout(Duration::from_millis(100), &mut recovery).await.is_err());
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "running");
    drop(busy);
    tokio::time::timeout(Duration::from_secs(1), recovery).await.unwrap().unwrap();
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "failed");
}

async fn until(what: &str, secs: u64, mut f: impl FnMut() -> bool) {
    // A deadline, not a pace: a loaded CI machine can need several times what a laptop does.
    tokio::time::timeout(Duration::from_secs(secs.max(30)), async {
        while !f() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.unwrap_or_else(|_| panic!("timed out waiting until {what}"));
}

fn outbox_ended(w: &World) -> usize {
    w.ctx.db.outbox_due().unwrap().iter().filter(|o| o.kind == "ended" && o.payload.contains("\"jobId\":1")).count()
}

#[tokio::test]
async fn takeover_recovers_the_sandbox_when_the_create_reply_is_lost() {
    let w = world("run", None).await;
    w.sb.state(|s| s.hold_create_reply = true);
    let task = tokio::spawn(jobs::process(w.ctx.clone(), w.ctx.db.job(1).unwrap().unwrap()));
    until("the sandbox was created", 10, || w.sb.state(|s| s.creates == 1)).await;
    assert!(w.ctx.db.slots(1).unwrap().is_empty());
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    w.sb.state(|s| {
        s.hold_create_reply = false;
        s.tester_done = true;
    });
    jobs::process(w.ctx.clone(), w.ctx.db.job(1).unwrap().unwrap()).await;
    assert_eq!(w.sb.state(|s| s.creates), 1, "takeover attaches to the existing sandbox");
    assert_eq!(w.ctx.db.slots(1).unwrap()[0].sandbox_id, SB);
}

#[tokio::test]
async fn the_servers_building_blocks_reach_the_sandbox_and_a_later_job_without_them_removes_them() {
    let w = world("run", None).await;
    w.sb.state(|s| s.tester_done = true);
    std::fs::write(format!("{}/blocks.json", w.ctx.cfg.data_dir), r#"[{"name":"parcels"}]"#).unwrap();
    process(w.ctx.clone(), w.ctx.db.job(1).unwrap().unwrap()).await;
    let file = w.sb.state(|s| s.files.iter().find(|(path, _)| path.ends_with("/gespann/blocks.json")).map(|(_, b)| b.clone()));
    assert_eq!(file.as_deref(), Some(br#"[{"name":"parcels"}]"#.as_slice()));
    assert_eq!(w.sb.started("export GESPANN_BLOCKS="), 1);

    let w = world("run", None).await;
    w.sb.state(|s| s.tester_done = true);
    process(w.ctx.clone(), w.ctx.db.job(1).unwrap().unwrap()).await;
    assert!(w.sb.state(|s| s.files.keys().all(|path| !path.ends_with("/blocks.json"))));
    assert_eq!(w.sb.started("GESPANN_BLOCKS"), 0);
    assert_eq!(w.sb.started("/gespann/blocks.json"), 1, "what an earlier job left is removed");
}

#[tokio::test]
async fn ready_work_starts_before_a_slow_ci_preflight_returns() {
    let w = world_with_ci("run", None, true).await;
    w.ctx.db.with(|c| {
        c.execute("update jobs set status = 'queued', started = null where id = 1", [])?;
        c.execute("insert into runs (id, project_id, pr, head, base, base_ref, status, token, created) select 2, project_id, 5, head, base, base_ref, status, 'ready-token', created from runs where id = 1", [])?;
        Ok(())
    }).unwrap();
    let ready = w.ctx.db.enqueue(1, "run", Some(2)).unwrap();
    let decision = serde_json::json!(["a".repeat(40), 0, "2999-01-01T00:00:00.000Z"]);
    w.ctx.db.step_put(ready, "ci.ready", &decision.to_string()).unwrap();
    let stop = tokio_util::sync::CancellationToken::new();
    let worker = tokio::spawn(gespann_orchestrator::worker::run(w.ctx.clone(), "test-worker".into(), stop.clone()));
    until("the ready job starts its sandbox", 8, || w.sb.state(|s| s.creates) != 0).await;
    let waiting_job = w.ctx.db.job(1).unwrap().unwrap();
    stop.cancel();
    worker.await.unwrap().unwrap();
    assert_eq!(waiting_job.status, "running", "the pending CI should still be in its fake preflight");
    assert!(waiting_job.started.is_none(), "it has no sandbox time");
}

#[tokio::test]
async fn ci_that_turns_pending_is_rechecked_while_the_only_sandbox_lane_is_busy() {
    let w = world_with_ci("run", None, true).await;
    w.ctx.db.with(|c| {
        c.execute("update jobs set status = 'queued', started = null where id = 1", [])?;
        c.execute("insert into runs (id, project_id, pr, head, base, base_ref, status, token, created)
                   select 2, project_id, 5, base, base, base_ref, status, '0123456789abcdef01234568', created from runs where id = 1", [])?;
        c.execute("insert into jobs (id, project_id, kind, status, run_id, created, started)
                   select 2, project_id, 'run', 'running', 2, created, created from jobs where id = 1", [])?;
        Ok(())
    }).unwrap();
    let decision = serde_json::json!(["a".repeat(40), 0, "2999-01-01T00:00:00.000Z"]);
    w.ctx.db.step_put(1, "ci.ready", &decision.to_string()).unwrap();
    w.ctx.db.step_put(2, "checks", r#""go""#).unwrap();
    // The pending webhook arrived after the first run passed CI, but before admission.
    w.ctx.db.with(|c| c.execute(
        "insert into ci_check_changes values (11, ?, 1)",
        ["a".repeat(40)],
    )).unwrap();

    let stop = tokio_util::sync::CancellationToken::new();
    let worker = tokio::spawn(gespann_orchestrator::worker::run(w.ctx.clone(), "test-worker".into(), stop.clone()));
    until("the invalidated run waits for CI again", 8, || w.ctx.db.job(1).unwrap().unwrap().not_before.is_some()).await;
    let waiting = w.ctx.db.job(1).unwrap().unwrap();
    assert_eq!(waiting.status, "queued");
    assert_eq!(waiting.started, None);
    assert_eq!(w.ctx.db.job(2).unwrap().unwrap().status, "running", "the other run still holds the only lane");
    assert!(!w.seen.lock().unwrap().iter().any(|p| p == "/internal/jobs/1/admit"));
    stop.cancel();
    worker.await.unwrap().unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_run_taken_over_mid_test_attaches_to_its_tester_and_repeats_nothing() {
    let w = world("run", None).await;
    let dir = format!("{SB}/gespann/runs/0123456789ab");
    let progress_file = format!("{dir}/work/progress.json");
    let check_id = format!("ghp_{}", "A".repeat(36));
    let planned = serde_json::json!({"id":check_id,"expect":"Save invoice","result":"fail","flag":"new-cart","state":"off","focus":true});
    let observed = serde_json::json!({"checks":[planned],"now":"Saving the invoice"});
    w.ctx.db.with(|c| c.execute_batch("
        create table timing_writes (attempt integer);
        create trigger count_observed_timing before insert on run_spans
        when new.phase = 'Check' and new.detail = 'Save invoice'
        begin insert into timing_writes values (new.attempt); end;
    ")).unwrap();
    w.sb.state(|s| s.files.insert(progress_file.clone(), observed.to_string().into_bytes()));
    let job = w.ctx.db.job(1).unwrap().unwrap();
    let first = tokio::spawn(process(w.ctx.clone(), job));
    // The first poll happens after the orchestrator has recorded the process for takeover.
    until("the tester is recorded and polled", 60, || w.sb.state(|s| s.tester_polls) > 0).await;
    until("the tester reports the planned check", 60, || {
        w.ctx.db.run(1).unwrap().unwrap().progress.is_some_and(|p| p.contains("Save invoice"))
    }).await;
    let cache: String = w.ctx.db.with(|c| c.query_row("select cache from run_spans where run_id=1 and phase='Prepare step' and detail='Build'", [], |r| r.get(0))).unwrap();
    assert_eq!(cache, "hit", "the prepare span is in SQLite before the tester or worker exits");
    let journal = w.ctx.db.step_get(1, "a1.tester.plans").unwrap().unwrap();
    assert!(!journal.contains(&check_id), "the journal must not expose the ID");
    let rollback: Vec<serde_json::Value> = serde_json::from_str(&journal).unwrap();
    assert_eq!(rollback[0]["checks"][0]["result"], "fail", "an older worker must still see the failure");
    let sealed_ids = w.ctx.db.step_get(1, "a1.tester.plans.ids").unwrap().unwrap();
    assert!(!sealed_ids.contains(&check_id));
    assert!(!w.ctx.db.run(1).unwrap().unwrap().progress.unwrap().contains(&check_id));
    until("the first worker records check timing", 60, || {
        w.ctx.db.with(|c| c.query_row("select count(*) from timing_writes", [], |r| r.get::<_, i64>(0))).unwrap() >= 1
    }).await;
    first.abort();
    let _ = first.await;
    assert_eq!(w.sb.state(|s| s.stops), 0, "the sandbox keeps running while its tester works");

    // The next orchestrator takes the job over.
    w.ctx.db.with(|c| c.execute("update jobs set restarts = 1 where id = 1", [])).unwrap();
    let job = w.ctx.db.job(1).unwrap().unwrap();
    assert_eq!(job.status, "running");
    let polls = w.sb.state(|s| s.tester_polls);
    let second = tokio::spawn(process(w.ctx.clone(), job));
    until("the new orchestrator watches the tester", 60, || w.sb.state(|s| s.tester_polls) > polls + 1).await;
    // The next worker sees the same plan before the tester loses its final file.
    w.sb.state(|s| s.files.remove(&progress_file));
    assert_eq!(w.sb.state(|s| s.stops), 0, "the takeover does not stop the sandbox under the tester");
    w.sb.state(|s| s.tester_done = true);
    tokio::time::timeout(Duration::from_secs(60), second).await.expect("the job ends once the tester exited").unwrap();

    until("timing writer finishes", 5, || w.ctx.db.with(|c| c.query_row(
        "select count(*) from run_spans where run_id=1 and source_key='worker-finished'", [], |r| r.get::<_, i64>(0)
    )).unwrap() == 1).await;
    let observations = w.ctx.db.with(|c| c.query_row("select count(*) from timing_writes", [], |r| r.get::<_, i64>(0))).unwrap();
    assert_eq!(observations, 1, "an unchanged plan is not submitted to the timing writer on takeover");
    let snapshots = w.sb.state(|s| s.files.get(&format!("{dir}/work/progress-observed.json")).cloned()).unwrap();
    let snapshots: serde_json::Value = serde_json::from_slice(&snapshots).unwrap();
    assert_eq!(snapshots, serde_json::json!([{"checks":[planned]}]));
    assert!(w.ctx.db.step_get(1, "a1.tester.plans.ids").unwrap().is_none());
    let (observations, open): (i64,i64) = w.ctx.db.with(|c| c.query_row(
        "select count(*),sum(ended is null) from run_spans where run_id=1 and attempt=1 and phase='Tester'", [], |r| Ok((r.get(0)?, r.get(1)?)))).unwrap();
    assert_eq!((observations,open), (2,1), "the first worker never ended its span; takeover kept both observations");
    let abandoned: String = w.ctx.db.with(|c| c.query_row("select outcome from run_spans where phase='Tester' and ended is null",[],|r|r.get(0))).unwrap();
    assert_eq!(abandoned, "interrupted");
    assert_eq!(w.sb.started("codex exec"), 1, "the tester started once");
    assert_eq!(w.sb.state(|s| s.kills.clone()), Vec::<u64>::new(), "nothing was killed");
    assert_eq!(w.sb.started("verify prepare"), 1, "the copy came up once");
    assert_eq!(w.sb.started("verify finish"), 1, "finish ran once");
    assert_eq!(w.sb.started("npm prefix -g"), 1, "gespann was installed once");
    assert_eq!(w.sb.executed(&format!("rm -rf {dir} && mkdir")), 1, "the attempt's dir was made once");
    assert_eq!(w.sb.executed("merge --quiet"), 1, "the PR was merged into the checkout once");
    let events = w.seen.lock().unwrap();
    let checkout: Vec<_> = events.iter().map(String::as_str)
        .filter(|event| matches!(*event, "fetch" | "revoked" | "merge" | "prepare")).collect();
    assert_eq!(checkout, ["fetch", "revoked", "merge", "prepare"]);
    drop(events);
    // No screen sizes: a size an earlier run left in the reused sandbox goes, so its screen is its own again.
    assert_eq!(w.sb.executed(&format!("rm -f '{SB}/.gespann-screen'")), 1, "the screen size was reset once");
    assert_eq!(w.sb.executed("gespann verify prompt tester"), 1, "the prompt was written once");
    assert_eq!(w.sb.state(|s| s.recordings), 1, "one recording");
    // One process makes every video, each encoded once with the intro and outro: a hosted sandbox ends a
    // single command after 10 minutes.
    assert_eq!(w.sb.started("gespann-replay"), 1, "the videos got the gespann intro and outro once");
    assert_eq!(w.sb.started("blackdetect"), 1, "trimmed in the same process");
    assert_eq!(w.sb.executed("gespann-replay") + w.sb.executed("blackdetect"), 0, "no second pass over the videos");
    let card = w.sb.state(|s| s.files.get(&format!("{dir}/work/replay-intro.png")).map(|f| f.starts_with(b"\x89PNG")));
    assert_eq!(card, Some(true), "the intro card was put in the sandbox");
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert_eq!(log.matches("installing gespann").count(), 1, "the log does not claim a second install: {log}");
    assert_eq!(log.matches("the tester finished").count(), 1);
    assert_eq!(log.matches("testing on main at dddddddddddd, newer than bbbbbbbbbbbb from GitHub").count(), 1, "{log}");
    assert_eq!(w.ctx.db.run(1).unwrap().unwrap().base, "d".repeat(40), "the run records the base it was tested on");
    assert_eq!(w.sb.started(&format!("--base {}", "d".repeat(40))), 2, "the copy and the verdict use main as it is now");

    let job = w.ctx.db.job(1).unwrap().unwrap();
    assert_eq!(job.status, "done");
    let run = w.ctx.db.run(1).unwrap().unwrap();
    assert_eq!(run.status, "done");
    assert_eq!(run.outcome.as_deref(), Some("PASS"));
    let reports = w.seen.lock().unwrap().iter().filter(|p| p.ends_with("/report")).count();
    assert_eq!(reports, 1, "the PR got one report");
    let admits = w.seen.lock().unwrap().iter().filter(|p| p.ends_with("/admit")).count();
    assert_eq!(admits, 1, "the server module was asked once");
    let checks = w.seen.lock().unwrap().iter().filter(|p| p.ends_with("/await-checks")).count();
    assert_eq!(checks, 1, "the PR's other checks were asked once: after the takeover the test had started");
    assert_eq!(outbox_ended(&w), 1, "the UI hears once that the job ended");
    let progress: serde_json::Value = serde_json::from_str(run.progress.as_deref().unwrap()).unwrap();
    for stage in ["sandbox", "copy", "read", "verdict"] {
        assert!(progress["at"][stage].is_string(), "progress has the {stage} stage: {progress}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_superseded_remote_job_ends_promptly_and_keeps_its_sandbox_even_when_status_never_answers() {
    for status_hangs in [true, false] {
        let w = world("run", None).await;
        w.sb.state(|s| s.hold_tester_status = status_hangs);
        abandoned_mid_test(&w).await;
        // A newer push supersedes the run while the orchestrator is down.
        w.ctx.db.with(|c| c.execute("update runs set status = 'cancelled' where id = 1", [])).unwrap();
        let tester = w.sb.state(|s| s.starts.iter().find(|(_, c)| c.contains("codex exec")).map(|(p, _)| *p)).unwrap();
        take_over(&w).await;
        assert_eq!(w.sb.state(|s| s.kills.clone()), vec![tester], "the tester that still ran is stopped");
        assert_eq!(w.sb.started("--wait 0"), 1, "its copy is taken down");
        assert!(w.sb.executed("rm -f ~/.codex/auth.json") >= 1, "the cut-off tester's sign-in leaves the sandbox");
        assert!(w.ctx.db.step_get(1, "a1.signin.done").unwrap().is_some());
        assert_kept(&w);
        assert_eq!(w.sb.started("codex exec"), 1, "no second tester");
        assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "cancelled");
        assert_eq!(outbox_ended(&w), 1, "its sandbox time still counts");
        assert_eq!(w.seen.lock().unwrap().iter().filter(|p| p.ends_with("/report")).count(), 0, "the newer push's run reports");
    }
}

/// The project's sandbox was stopped, not deleted, and is free for the project's next run.
fn assert_kept(w: &World) {
    assert!(w.sb.state(|s| s.removes.is_empty()), "the project's warm sandbox is not deleted");
    assert!(w.sb.state(|s| s.stops) >= 1, "it is stopped");
    let slots = w.ctx.db.slots(1).unwrap();
    assert_eq!(slots.len(), 1, "it stays the project's sandbox");
    assert_eq!(slots[0].sandbox_id, SB);
    assert_eq!(slots[0].job_id, None, "and is free for the next job");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_cancelled_remote_run_whose_teardown_never_answers_frees_its_lane_and_keeps_its_sandbox() {
    let mut w = world("run", None).await;
    Arc::get_mut(&mut w.ctx).unwrap().cfg.cancel_grace = Some(Duration::from_secs(1));
    w.sb.state(|s| s.hold_finish_status = true);
    let job = w.ctx.db.job(1).unwrap().unwrap();
    let running = tokio::spawn(process(w.ctx.clone(), job));
    until("the tester runs", 60, || w.sb.state(|s| s.tester_polls) > 0).await;
    w.ctx.db.with(|c| c.execute("update runs set status = 'cancelled' where id = 1", [])).unwrap();
    tokio::time::timeout(Duration::from_secs(30), running).await.expect("the lane is free within seconds").unwrap();
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "cancelled");
    assert_eq!(w.sb.started("--wait 0"), 1, "the teardown was tried");
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert!(log.contains("did not finish stopping the test within 1 s"), "{log}");
    let ms = billed(&w);
    assert!(!ms.is_empty() && ms.iter().all(Option::is_some), "{ms:?}");
    assert_kept(&w);
}

// Sandbox billing. Hosted bills only confirmed sandbox intervals: from provider-ready to the stop
// request (or the next start request). A failed stop and an interval a worker restart interrupted are
// waived. Each test below is one case of that policy and asserts what main reports for it.

/// Each sandbox interval's billed milliseconds, oldest first; None is not billed.
fn billed(w: &World) -> Vec<Option<i64>> {
    w.ctx.db.with(|c| {
        let mut rows = c.prepare("select elapsed_ms from sandbox_intervals order by id")?;
        let billed = rows.query_map([], |r| r.get::<_, Option<i64>>(0))?.collect::<rusqlite::Result<Vec<_>>>();
        billed
    }).unwrap()
}

/// The last interval is billed from provider-ready to the first stop request after it, as on main:
/// not the time the provider took to answer the stop.
fn assert_billed_to_the_stop_request(w: &World) {
    let (ready, stop) = w.sb.state(|s| {
        let ready = *s.running_at.last().expect("the sandbox ran");
        (ready, *s.stop_at.iter().find(|t| **t >= ready).expect("a stop was requested"))
    });
    let request = stop.duration_since(ready).as_millis() as i64;
    let last = billed(w).last().copied().flatten().expect("the last interval is billed");
    assert!(last <= request && last + 250 >= request, "billed {last} ms; main bills the {request} ms up to the stop request");
}

async fn run_job(w: &World) {
    let job = w.ctx.db.job(1).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(120), process(w.ctx.clone(), job)).await.expect("the job ends");
}

async fn abandoned_mid_test(w: &World) {
    let job = w.ctx.db.job(1).unwrap().unwrap();
    let worker = tokio::spawn(process(w.ctx.clone(), job));
    until("the old tester is running", 60, || w.sb.state(|s| s.tester_polls > 0)).await;
    worker.abort();
    let _ = worker.await;
}

async fn take_over(w: &World) {
    w.ctx.db.with(|c| c.execute("update jobs set restarts = 1 where id = 1", [])).unwrap();
    run_job(w).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn billing_as_on_main_a_run_cancelled_while_it_tests_bills_up_to_its_confirmed_stop_request() {
    let w = world("run", None).await;
    w.sb.state(|s| s.stop_delay = Some(Duration::from_millis(1500)));
    let job = w.ctx.db.job(1).unwrap().unwrap();
    let running = tokio::spawn(process(w.ctx.clone(), job));
    until("the tester runs", 60, || w.sb.state(|s| s.tester_polls) > 0).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    w.ctx.db.with(|c| c.execute("update runs set status = 'cancelled', error = 'cancelled' where id = 1", [])).unwrap();
    tokio::time::timeout(Duration::from_secs(60), running).await.expect("the job ends").unwrap();
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "cancelled");
    assert!(billed(&w).iter().all(Option::is_some), "a confirmed stop bills the interval: {:?}", billed(&w));
    assert_billed_to_the_stop_request(&w);
    assert_kept(&w);
    assert_eq!(outbox_ended(&w), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn billing_as_on_main_a_stop_slower_than_five_seconds_is_billed_once_it_is_confirmed() {
    let w = world("run", None).await;
    w.sb.state(|s| {
        s.tester_done = true;
        s.stop_delay = Some(Duration::from_millis(6500));
    });
    run_job(&w).await;
    assert_eq!(w.ctx.db.run(1).unwrap().unwrap().outcome.as_deref(), Some("PASS"));
    assert_eq!(w.sb.state(|s| (s.stops, s.stops_done)), (2, 2), "the job ends only after the provider answered its stops");
    assert!(billed(&w).iter().all(Option::is_some), "{:?}", billed(&w));
    assert_billed_to_the_stop_request(&w);
    assert_kept(&w);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn billing_as_on_main_a_failed_stop_is_not_billed_whether_it_fails_at_once_or_later() {
    for delay in [None, Some(Duration::from_secs(6))] {
        let w = world("run", None).await;
        w.sb.state(|s| {
            s.tester_done = true;
            s.fail_stop = true;
            s.stop_delay = delay;
        });
        run_job(&w).await;
        assert_eq!(w.ctx.db.run(1).unwrap().unwrap().outcome.as_deref(), Some("PASS"), "the verdict still publishes");
        assert_eq!(billed(&w).last(), Some(&None), "a stop the provider did not confirm is waived ({delay:?})");
        assert_eq!(outbox_ended(&w), 1);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn billing_as_on_main_a_worker_that_dies_mid_test_leaves_its_interval_unbilled_and_the_next_one_billed() {
    let w = world("run", None).await;
    abandoned_mid_test(&w).await;
    let interrupted = billed(&w).len();
    w.sb.state(|s| s.tester_done = true);
    take_over(&w).await;
    assert_eq!(w.ctx.db.run(1).unwrap().unwrap().outcome.as_deref(), Some("PASS"));
    let billed = billed(&w);
    assert_eq!(billed[interrupted - 1], None, "the interrupted interval is waived: {billed:?}");
    assert!(billed.len() > interrupted && billed[interrupted..].iter().all(Option::is_some), "the replacement worker's interval counts: {billed:?}");
    assert_billed_to_the_stop_request(&w);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn billing_as_on_main_a_worker_that_dies_while_its_stop_is_pending_leaves_that_interval_unbilled() {
    let w = world("run", None).await;
    w.sb.state(|s| {
        s.tester_done = true;
        s.stop_delay = Some(Duration::from_secs(30));
    });
    let job = w.ctx.db.job(1).unwrap().unwrap();
    let first = tokio::spawn(process(w.ctx.clone(), job));
    until("the stop is requested", 60, || w.sb.state(|s| s.stops) > 0).await;
    tokio::time::sleep(Duration::from_secs(6)).await;
    first.abort();
    let _ = first.await;
    let interrupted = billed(&w).len();
    w.ctx.db.with(|c| c.execute("update jobs set restarts = 1 where id = 1 and status = 'running'", [])).unwrap();
    w.sb.state(|s| s.stop_delay = None);
    run_job(&w).await;
    assert_eq!(billed(&w)[interrupted - 1], None, "a stop the worker never saw confirmed is waived: {:?}", billed(&w));
    assert_eq!(w.ctx.db.run(1).unwrap().unwrap().outcome.as_deref(), Some("PASS"));
}

async fn cancelled_with_opposite_stop_replies(first_fails: bool) {
    let mut w = world("run", None).await;
    Arc::get_mut(&mut w.ctx).unwrap().cfg.cancel_grace = Some(Duration::from_secs(1));
    let job = w.ctx.db.job(1).unwrap().unwrap();
    let running = tokio::spawn(process(w.ctx.clone(), job));
    until("the tester runs", 60, || w.sb.state(|s| s.tester_polls) > 0).await;
    w.sb.state(|s| s.stop_replies.extend([(Duration::from_secs(3), first_fails), (Duration::ZERO, !first_fails)]));
    w.ctx.db.with(|c| c.execute("update runs set status = 'cancelled' where id = 1", [])).unwrap();
    tokio::time::timeout(Duration::from_secs(15), running).await.unwrap().unwrap();
    if first_fails {
        assert_eq!(billed(&w).last(), Some(&None));
    } else {
        assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "cancelled");
        assert!(billed(&w).iter().all(Option::is_some), "the confirmed stop bills the interval: {:?}", billed(&w));
        assert_billed_to_the_stop_request(&w);
        assert_kept(&w);
    }
    assert_eq!(outbox_ended(&w), 1);
}

#[tokio::test]
async fn billing_as_on_main_cleanup_success_cannot_price_a_failed_original_stop() {
    cancelled_with_opposite_stop_replies(true).await;
}

#[tokio::test]
async fn billing_as_on_main_cleanup_failure_cannot_waive_a_confirmed_original_stop() {
    cancelled_with_opposite_stop_replies(false).await;
}

#[tokio::test]
async fn takeover_during_final_stop_leaves_the_successors_disk_lease_and_job_intact() {
    let mut w = world("run", None).await;
    Arc::get_mut(&mut w.ctx).unwrap().cfg.cancel_grace = Some(Duration::from_secs(1));
    w.sb.state(|s| s.hold_finish_status = true);
    let running = tokio::spawn(process(w.ctx.clone(), w.ctx.db.job(1).unwrap().unwrap()));
    until("tester running", 60, || w.sb.state(|s| s.tester_polls) > 0).await;
    w.sb.state(|s| s.stop_replies.push_back((Duration::from_millis(300), true)));
    let stops = w.sb.state(|s| s.stops);
    w.ctx.db.with(|c| c.execute("update runs set status = 'cancelled' where id = 1", [])).unwrap();
    until("final stop was sent", 10, || w.sb.state(|s| s.stops) > stops).await;
    w.ctx.db.with(|c| c.execute("update jobs set owner='new-worker', restarts=restarts+1 where id=1", [])).unwrap();
    running.await.unwrap();
    assert!(w.sb.state(|s| s.removes.is_empty()));
    assert_eq!(w.ctx.db.slots(1).unwrap()[0].job_id, Some(1));
    let successor = w.ctx.db.job(1).unwrap().unwrap();
    assert_eq!((successor.status.as_str(), successor.owner.as_deref()), ("running", Some("new-worker")));
    assert_eq!(outbox_ended(&w), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_cancelled_run_whose_teardown_and_stop_both_fail_does_not_hand_its_sandbox_to_the_next_job() {
    let mut w = world("run", None).await;
    Arc::get_mut(&mut w.ctx).unwrap().cfg.cancel_grace = Some(Duration::from_secs(1));
    w.sb.state(|s| {
        s.hold_finish_status = true;
        s.fail_stop = true;
    });
    let job = w.ctx.db.job(1).unwrap().unwrap();
    let running = tokio::spawn(process(w.ctx.clone(), job));
    until("the tester runs", 60, || w.sb.state(|s| s.tester_polls) > 0).await;
    w.ctx.db.with(|c| c.execute("update runs set status = 'cancelled' where id = 1", [])).unwrap();
    tokio::time::timeout(Duration::from_secs(30), running).await.expect("the lane is free within seconds").unwrap();
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "cancelled");
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert!(log.contains("could not stop and will stay out of the pool while cleanup retries"), "{log}");
    let quarantined: i64 = w.ctx.db.with(|c| c.query_row("select count(*) from slot_cleanup where sandbox_id = ?", [SB], |r| r.get(0))).unwrap();
    assert_eq!(quarantined, 1, "the sandbox waits for the cleanup sweep");
    assert!(w.ctx.db.take_slot(1, 99).unwrap().is_none(), "no other job gets it");
    assert_eq!(billed(&w).last(), Some(&None), "an unconfirmed stop is waived");
}

/// A cancelled run whose stop answers after `delay`: the job ends after the five-second stop
/// budget, its sandbox waits in `slot_cleanup`, and its "ended" waits for the reply.
async fn cancelled_with_a_late_stop(delay: Duration, fails: bool) -> World {
    let w = world("run", None).await;
    w.sb.state(|s| s.stop_replies.push_back((delay, fails)));
    let job = w.ctx.db.job(1).unwrap().unwrap();
    let running = tokio::spawn(process(w.ctx.clone(), job));
    until("the tester runs", 60, || w.sb.state(|s| s.tester_polls) > 0).await;
    w.ctx.db.with(|c| c.execute("update runs set status = 'cancelled' where id = 1", [])).unwrap();
    let cancelled = Instant::now();
    until("the job ends", 30, || w.ctx.db.job(1).unwrap().unwrap().status == "cancelled").await;
    assert!(cancelled.elapsed() < delay, "the lane is free before the stop answers ({:?})", cancelled.elapsed());
    assert_eq!(w.sb.state(|s| s.stops_done), 0, "the stop is still pending");
    let quarantined: i64 = w.ctx.db.with(|c| c.query_row("select count(*) from slot_cleanup where sandbox_id = ?", [SB], |r| r.get(0))).unwrap();
    assert_eq!(quarantined, 1, "held out of the pool while its stop is pending");
    assert!(w.ctx.db.take_slot(1, 99).unwrap().is_none(), "no other job gets it before the stop is confirmed");
    assert_eq!(outbox_ended(&w), 0, "the usage callback waits for the original reply");
    tokio::time::timeout(Duration::from_secs(60), running).await.expect("the late reply settles").unwrap();
    assert_eq!(w.sb.state(|s| s.stops), 1, "no second stop is sent");
    assert_eq!(outbox_ended(&w), 1, "then it goes out");
    w
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_cancelled_runs_late_confirmed_stop_returns_its_warm_sandbox_and_bills_up_to_the_stop_request() {
    let w = cancelled_with_a_late_stop(Duration::from_secs(8), false).await;
    let quarantined: i64 = w.ctx.db.with(|c| c.query_row("select count(*) from slot_cleanup", [], |r| r.get(0))).unwrap();
    assert_eq!(quarantined, 0, "the quarantine is lifted");
    assert_kept(&w);
    assert!(billed(&w).iter().all(Option::is_some), "the confirmed stop prices its interval: {:?}", billed(&w));
    assert_billed_to_the_stop_request(&w);
    assert_eq!(w.ctx.db.take_slot(1, 99).unwrap().map(|s| s.sandbox_id).as_deref(), Some(SB), "the next run gets the warm sandbox");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_cancelled_runs_late_failed_stop_leaves_its_sandbox_to_the_cleanup_sweep_unbilled() {
    let w = cancelled_with_a_late_stop(Duration::from_secs(7), true).await;
    let quarantined: i64 = w.ctx.db.with(|c| c.query_row("select count(*) from slot_cleanup where sandbox_id = ?", [SB], |r| r.get(0))).unwrap();
    assert_eq!(quarantined, 1, "the sweep retries it");
    assert!(w.ctx.db.take_slot(1, 99).unwrap().is_none(), "no other job gets it");
    assert_eq!(billed(&w).last(), Some(&None), "an unconfirmed stop is waived");
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert!(log.contains("could not stop and will stay out of the pool while cleanup retries"), "{log}");
}

async fn check_setup_teardown(missing: bool) {
    let w = world("setup", None).await;
    w.sb.state(|s| {
        s.finish_without_summary = missing;
        s.files.insert(format!("{SB}/gespann/project/verify.yml"), b"version: 1".to_vec());
    });
    let job = w.ctx.db.job(1).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(60), jobs::process(w.ctx.clone(), job)).await.expect("setup ends");
    let p = w.ctx.db.project(1).unwrap().unwrap();
    assert_eq!(w.sb.started("--validate-copy"), 1, "prepare validated the copy");
    if missing {
        assert_eq!(p.setup, "failed");
        assert!(p.setup_error.unwrap_or_default().contains("did not confirm teardown"));
        assert!(w.ctx.db.step_get(1, "bundle").unwrap().is_none());
    } else {
        assert_eq!(p.setup, "ready", "finish exit 1 is expected without a test verdict");
        assert!(w.ctx.db.step_get(1, "bundle").unwrap().is_some());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn setup_requires_a_teardown_summary_even_when_the_copy_answers() {
    tokio::join!(check_setup_teardown(true), check_setup_teardown(false));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn setup_redacts_notes_and_checks_before_job_end_deletes_output_credentials() {
    let w = world("setup", None).await;
    let raw_auth: String = w.ctx.db.with(|c| c.query_row("select codex_auth from users where id = 1", [], |r| r.get(0))).unwrap();
    let auth: serde_json::Value = serde_json::from_str(&codex::open(SECRET, &raw_auth).unwrap()).unwrap();
    let access = auth["tokens"]["access_token"].as_str().unwrap().to_string();
    w.sb.state(|s| {
        s.files.insert(format!("{SB}/gespann/project/verify.yml"), b"version: 1\n".to_vec());
        s.files.insert(format!("{SB}/gespann/project/NOTES.md"), format!("notes saw {access}").into_bytes());
        s.files.insert(format!("{SB}/gespann/project/CHECKS.md"), format!("check saw {access}").into_bytes());
    });
    let job = w.ctx.db.job(1).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(60), jobs::process(w.ctx.clone(), job)).await.expect("setup ends");
    assert!(w.ctx.db.step_get(1, "output.credentials").unwrap().is_none(), "finish_job deletes output.credentials");
    let p = w.ctx.db.project(1).unwrap().unwrap();
    let (notes, recipe): (String, String) = w.ctx.db.with(|c| {
        c.query_row("select coalesce(notes, ''), coalesce(recipe, '') from projects where id = 1", [], |r| Ok((r.get(0)?, r.get(1)?)))
    }).unwrap();
    let saved_recipe = w.ctx.db.step_get(1, "saved-recipe").unwrap().expect("saved-recipe must exist");
    assert!(!notes.contains(&access), "projects.notes leaked setup credential: {notes}");
    assert!(notes.contains("[redacted run credential"), "projects.notes missing redaction marker: {notes}");
    assert_eq!(recipe, "version: 1\n");
    assert!(saved_recipe.contains("version: 1") && !saved_recipe.contains(&access), "saved-recipe unexpected: {saved_recipe}");
    assert!(!p.criteria.contains(&access), "projects.criteria leaked setup credential: {}", p.criteria);
    assert!(p.criteria.contains("[redacted run credential"), "projects.criteria missing redaction marker: {}", p.criteria);

    // The archived recipe-1.tgz bundle on disk must have NOTES.md and CHECKS.md redacted,
    // and setup immediately resyncs the sanitized archive back into the warm slot.
    assert_eq!(w.ctx.db.slots(1).unwrap().iter().map(|s| s.bundle).collect::<Vec<_>>(), [1]);
    let slot_notes = w.sb.state(|s| String::from_utf8_lossy(s.files.get(&format!("{SB}/gespann/project/NOTES.md")).unwrap()).into_owned());
    assert!(!slot_notes.contains(&access) && slot_notes.contains("[redacted run credential"), "setup did not resync sanitized NOTES.md onto warm slot: {slot_notes}");
    let bundle_tgz = format!("{}/projects/1/recipe-1.tgz", w.ctx.cfg.data_dir);
    let unpack = tempfile::tempdir().unwrap();
    assert!(std::process::Command::new("tar").args(["-xzf", &bundle_tgz, "-C"]).arg(unpack.path()).status().unwrap().success());
    let bundled_notes = std::fs::read_to_string(unpack.path().join("project/NOTES.md")).unwrap();
    let bundled_checks = std::fs::read_to_string(unpack.path().join("project/CHECKS.md")).unwrap();
    assert!(!bundled_notes.contains(&access) && bundled_notes.contains("[redacted run credential"), "{bundled_notes}");
    assert!(!bundled_checks.contains(&access) && bundled_checks.contains("[redacted run credential"), "{bundled_checks}");

    // Rotate the user's Codex access token so job 2 no longer knows `access`, then run a second
    // SETUP directly (no `run` job in between) even if an earlier crash left raw NOTES.md on disk
    // with `slot.bundle = 0`: setup must sync the sanitized archive before reading/bundling `project/`.
    let rotated_access = {
        use base64::Engine;
        let exp = (chrono::Utc::now() + chrono::Duration::days(5)).timestamp();
        format!("e30.{}.rotatedsig", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(serde_json::json!({ "exp": exp }).to_string()))
    };
    let rotated = codex::seal(SECRET, &serde_json::json!({
        "last_refresh": chrono::Utc::now().to_rfc3339(),
        "tokens": { "access_token": rotated_access, "refresh_token": "r2", "id_token": "i2", "account_id": "a" }
    }).to_string());
    w.sb.state(|s| {
        s.files.insert(format!("{SB}/gespann/project/NOTES.md"), format!("stale raw {access}").into_bytes());
    });
    w.ctx.db.with(|c| {
        c.execute("update slots set bundle = 0 where project_id = 1", [])?;
        c.execute("update users set codex_auth = ? where id = 1", [&rotated])?;
        c.execute("insert into jobs (id, kind, project_id, run_id, status, created, started) values (2, 'setup', 1, 1, 'running', 'now', 'now')", [])
    }).unwrap();
    let job2 = w.ctx.db.job(2).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(60), jobs::process(w.ctx.clone(), job2)).await.expect("re-setup ends");
    assert_eq!(w.ctx.db.project(1).unwrap().unwrap().bundle, 2);
    let notes2: String = w.ctx.db.with(|c| c.query_row("select coalesce(notes, '') from projects where id = 1", [], |r| r.get(0))).unwrap();
    assert!(!notes2.contains(&access) && notes2.contains("[redacted run credential"), "re-setup leaked rotated credential into projects.notes: {notes2}");
    let bundle2 = format!("{}/projects/1/recipe-2.tgz", w.ctx.cfg.data_dir);
    let unpack2 = tempfile::tempdir().unwrap();
    assert!(std::process::Command::new("tar").args(["-xzf", &bundle2, "-C"]).arg(unpack2.path()).status().unwrap().success());
    let bundled_notes2 = std::fs::read_to_string(unpack2.path().join("project/NOTES.md")).unwrap();
    assert!(!bundled_notes2.contains(&access) && bundled_notes2.contains("[redacted run credential"), "re-setup leaked rotated credential into recipe-2.tgz: {bundled_notes2}");

    // Also run a repair job (job 3) on the same warm slot after a second token rotation: neither
    // projects.notes nor recipe-3.tgz may contain the old credential.
    w.ctx.db.with(|c| {
        c.execute("insert into jobs (id, kind, project_id, run_id, status, created, started) values (3, 'run', 1, 1, 'running', 'now', 'now')", [])
    }).unwrap();
    w.sb.state(|s| {
        s.tester_done = true;
        s.gap = true;
        s.mixed = true;
    });
    let job3 = w.ctx.db.job(3).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(60), jobs::process(w.ctx.clone(), job3)).await.expect("run+repair ends");
    assert_eq!(w.ctx.db.project(1).unwrap().unwrap().bundle, 3);
    let notes3: String = w.ctx.db.with(|c| c.query_row("select coalesce(notes, '') from projects where id = 1", [], |r| r.get(0))).unwrap();
    assert!(!notes3.contains(&access) && notes3.contains("[redacted run credential"), "warm slot repair leaked or dropped projects.notes: {notes3}");
    let bundle3 = format!("{}/projects/1/recipe-3.tgz", w.ctx.cfg.data_dir);
    let unpack3 = tempfile::tempdir().unwrap();
    assert!(std::process::Command::new("tar").args(["-xzf", &bundle3, "-C"]).arg(unpack3.path()).status().unwrap().success());
    let bundled_notes3 = std::fs::read_to_string(unpack3.path().join("project/NOTES.md")).unwrap();
    assert!(!bundled_notes3.contains(&access) && bundled_notes3.contains("[redacted run credential"), "warm slot repair leaked or dropped recipe-3.tgz NOTES.md: {bundled_notes3}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn setup_rejects_committed_repo_recipe_containing_a_recognized_token() {
    let w = world("setup", None).await;
    w.ctx.db.with(|c| c.execute("update projects set recipe = null where id = 1", [])).unwrap();
    let gh_token = format!("ghp_{}", "A".repeat(36));
    w.sb.state(|s| {
        s.repo_recipe = true;
        s.files.insert(format!("{SB}/gespann/repo-recipe/verify.yml"), format!("version: 1\naccess:\n  - name: GH\n    about: {gh_token}\n").into_bytes());
    });
    let job = w.ctx.db.job(1).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(60), jobs::process(w.ctx.clone(), job)).await.expect("setup ends");
    let p = w.ctx.db.project(1).unwrap().unwrap();
    assert_eq!(p.setup, "failed");
    assert!(p.setup_error.unwrap_or_default().contains("contained a credential"));
    let stored: Option<String> = w.ctx.db.with(|c| c.query_row("select recipe from projects where id = 1", [], |r| r.get(0))).unwrap();
    assert!(stored.is_none(), "committed recipe with token must not be stored: {stored:?}");
    assert!(w.ctx.db.step_get(1, "saved-recipe").unwrap().is_none(), "saved-recipe must not store a token");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn repo_recipe_repair_omits_patch_when_diff_contains_a_credential() {
    let gh_token = format!("ghp_{}", "B".repeat(36));
    let (w, log) = repo_recipe_run(serde_json::json!([setup_check()]), Some(recipe_diff(&format!("+    about: {gh_token}")))).await;
    assert!(log.contains("omitted recipe-patch.diff: the recipe diff contained a credential"), "{log}");
    assert_eq!(w.ctx.db.step_get(1, "repair.patch").unwrap().as_deref(), Some("null"), "unfiltered patch must not be stored in job_steps");
    let patch_path = std::path::Path::new(&w.ctx.cfg.data_dir).join("runs").join("1").join("recipe-patch.diff");
    assert!(!patch_path.exists(), "recipe-patch.diff must not be written when it contains a credential");
    let run_files: Vec<String> = serde_json::from_str(&w.ctx.db.run_result(1).unwrap().unwrap().1).unwrap();
    assert!(!run_files.iter().any(|f| f == "recipe-patch.diff"), "{run_files:?}");

    // A deleted PEM private key (prefixed with `-` on every hunk line, including SQL comments `-- ` -> `--- `)
    // must also be omitted from journal and artifact.
    let begin = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
    let end = ["-----END", "PRIVATE KEY-----"].join(" ");
    for pem_diff in [
        recipe_diff(&format!("-{begin}\n-MIIEfixtureSecretBody0123456789\n-{end}")),
        recipe_diff(&format!("--- {begin}\n--- MIIEfixtureSecretBody0123456789\n--- {end}")),
    ] {
        let (w2, log2) = repo_recipe_run(serde_json::json!([setup_check()]), Some(pem_diff)).await;
        assert!(log2.contains("omitted recipe-patch.diff: the recipe diff contained a credential"), "{log2}");
        assert_eq!(w2.ctx.db.step_get(1, "repair.patch").unwrap().as_deref(), Some("null"));
        assert!(!std::path::Path::new(&w2.ctx.cfg.data_dir).join("runs").join("1").join("recipe-patch.diff").exists());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tester_verdict_artifact_redacts_token_object_keys() {
    let w = world("run", None).await;
    let raw_auth: String = w.ctx.db.with(|c| c.query_row("select codex_auth from users where id = 1", [], |r| r.get(0))).unwrap();
    let auth: serde_json::Value = serde_json::from_str(&codex::open(SECRET, &raw_auth).unwrap()).unwrap();
    let access = auth["tokens"]["access_token"].as_str().unwrap().to_string();
    let gh_token = format!("ghp_{}", "C".repeat(36));
    let raw_verdict = serde_json::json!({
        "verdict": "PASS",
        "summary": "ok",
        "untestedFlags": [],
        "checks": [{ "id": access.clone(), "expect": "loads", "observed": "ok", "result": "pass" }],
        "proof": [],
        gh_token.clone(): "top",
        "metadata": { gh_token.clone(): "nested" }
    });
    w.sb.state(|s| {
        s.tester_done = true;
        s.files.insert(format!("{SB}/gespann/runs/0123456789ab/work/tester-verdict.json"), raw_verdict.to_string().into_bytes());
    });
    run_job(&w).await;
    let path = std::path::Path::new(&w.ctx.cfg.data_dir).join("runs").join("1").join("tester-verdict.json");
    let stored = std::fs::read_to_string(&path).expect("tester-verdict.json written");
    assert!(!stored.contains(&gh_token), "tester-verdict.json leaked token object key: {stored}");
    assert!(!stored.contains(&access), "tester-verdict.json leaked job credential in checks[].id: {stored}");
    assert!(stored.contains("[redacted GitHub token]"), "{stored}");
    assert!(stored.contains("[redacted run credential"), "{stored}");
    let parsed: serde_json::Value = serde_json::from_str(&stored).unwrap();
    assert_eq!(parsed["verdict"], "PASS");
    assert_eq!(parsed["untestedFlags"], serde_json::json!([]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn setup_keeps_a_loopback_provider_url_when_ssh_uses_the_same_address() {
    let w = world_on_with_ci("setup", None, Some("node@127.0.0.1"), false).await;
    let recipe = "version: 1\nenv:\n  url: http://127.0.0.1:38593/v1\n";
    let file = format!("{SB}/gespann/project/verify.yml");
    w.sb.state(|s| s.files.insert(file.clone(), recipe.as_bytes().to_vec()));
    let job = w.ctx.db.job(1).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(60), jobs::process(w.ctx.clone(), job)).await.expect("setup ends");
    let p = w.ctx.db.project(1).unwrap().unwrap();
    assert_eq!(p.setup, "ready", "{:?}", p.setup_error);
    assert_eq!(p.recipe.as_deref(), Some(recipe));
    w.sb.state(|s| assert_eq!(s.files[&file], recipe.as_bytes()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn setup_rejects_generated_recipe_containing_a_credential() {
    let w = world_on_with_ci("setup", None, Some("node@127.0.0.1"), false).await;
    let raw_auth: String = w.ctx.db.with(|c| c.query_row("select codex_auth from users where id = 1", [], |r| r.get(0))).unwrap();
    let auth: serde_json::Value = serde_json::from_str(&codex::open(SECRET, &raw_auth).unwrap()).unwrap();
    let access = auth["tokens"]["access_token"].as_str().unwrap().to_string();
    w.sb.state(|s| {
        let recipe = format!("version: 1\nenv:\n  url: http://127.0.0.1:38593/v1\naccess:\n  - name: API\n    about: {access}\n");
        s.files.insert(format!("{SB}/gespann/project/verify.yml"), recipe.into_bytes());
    });
    let job = w.ctx.db.job(1).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(60), jobs::process(w.ctx.clone(), job)).await.expect("setup ends");
    let p = w.ctx.db.project(1).unwrap().unwrap();
    assert_eq!(p.setup, "failed");
    let err = p.setup_error.unwrap_or_default();
    assert!(err.contains("contained a credential"), "{err}");
    assert!(!err.contains(&access), "setup_error leaked credential: {err}");
    assert!(w.ctx.db.step_get(1, "saved-recipe").unwrap().is_none(), "credential-bearing recipe must not be saved");
    assert!(w.ctx.db.step_get(1, "bundle").unwrap().is_none(), "credential-bearing recipe must not be bundled");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_run_with_unconfirmed_teardown_does_not_start_a_repair() {
    let w = repaired_world().await;
    w.sb.state(|s| s.finish_without_summary = true);
    let job = w.ctx.db.job(1).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(60), jobs::process(w.ctx.clone(), job)).await.expect("the job ends");
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert_eq!(w.sb.started("repair-prompt.txt"), 0, "{log}");
    assert!(log.contains("did not confirm teardown"), "{log}");
    assert_eq!(result_of(&w).0.as_deref(), Some("FAIL"), "{log}");
    assert!(w.ctx.db.take_slot(1, 99).unwrap().is_none(), "a dirty copy never hands its slot out");
    jobs::sweep_sandboxes(&w.ctx).await;
    assert_eq!(w.sb.state(|s| s.removes.clone()), [SB], "a dirty isolated sandbox is retired");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_job_the_server_module_refuses_fails_without_a_sandbox() {
    let w = world("setup", Some("the plan allows 2 jobs at once")).await;
    run_job(&w).await;
    let error: Option<String> = w.ctx.db.with(|c| c.query_row("select error from jobs where id = 1", [], |r| r.get(0))).unwrap();
    assert_eq!(error.as_deref(), Some("not started: the plan allows 2 jobs at once"));
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "failed");
    assert!(w.sb.state(|s| s.starts.is_empty() && s.execs.is_empty()), "no sandbox work");
    assert_eq!(outbox_ended(&w), 1);
}

#[tokio::test]
async fn an_unavailable_start_and_an_ambiguous_stop_leave_no_metered_time() {
    for fail_start in [true, false] {
        let w = world("suggest", None).await;
        w.sb.state(|s| {
            s.fail_start = fail_start;
            s.fail_stop = !fail_start;
        });
        let job = w.ctx.db.job(1).unwrap().unwrap();
        jobs::process(w.ctx.clone(), job).await;
        if fail_start {
            assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "failed");
        }
        let counts = w.ctx.db.with(|c| c.query_row("select count(*), count(elapsed_ms) from sandbox_intervals", [], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))).unwrap();
        assert_eq!(w.ctx.db.step_get(1, "admit").unwrap().as_deref(), Some(r#"{"sandboxIntervals":true}"#));
        assert_eq!(counts, (i64::from(!fail_start), 0));
        assert_eq!(outbox_ended(&w), 1);
        assert_eq!(w.ctx.db.outbox_due().unwrap().iter().filter(|o| o.kind == "sandbox_ready").count(), usize::from(!fail_start));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_fork_run_with_a_keyed_codex_endpoint_is_refused_before_admission() {
    let mut w = world("run", Some("unexpected admission")).await;
    Arc::get_mut(&mut w.ctx).unwrap().cfg.codex_api = Some(CodexApi { base_url: "https://llm.example.com/v1".into(), key: Some("test-key".into()), model: None });
    w.ctx.db.with(|c| c.execute("update runs set fork = 1 where id = 1", [])).unwrap();
    let job = w.ctx.db.job(1).unwrap().unwrap();
    jobs::process(w.ctx.clone(), job).await;
    let error: String = w.ctx.db.with(|c| c.query_row("select error from jobs where id = 1", [], |r| r.get(0))).unwrap();
    assert!(error.contains("Codex endpoint key"), "{error}");
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "failed");
    assert!(w.sb.state(|s| s.starts.is_empty() && s.execs.is_empty() && s.creates == 0));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_fork_run_gets_a_fresh_sandbox_of_its_own_keeps_its_repair_local_and_deletes_the_sandbox() {
    let w = world("run", None).await;
    w.sb.state(|s| {
        s.tester_done = true;
        s.gap = true;
    });
    // The project has a saved recipe and a free sandbox of its pool, which a branch run would take.
    let bundle = format!("{}/projects/1/recipe.tgz", w.ctx.cfg.data_dir);
    std::fs::create_dir_all(std::path::Path::new(&bundle).parent().unwrap()).unwrap();
    std::fs::write(&bundle, b"tgz").unwrap();
    w.ctx
        .db
        .with(|c| {
            c.execute("update runs set fork = 1 where id = 1", [])?;
            c.execute("update projects set bundle = 1, sandbox_id = '/sb/pool' where id = 1", [])?;
            c.execute("insert into project_access (project_id, name, sealed, hint, updated) values (1, 'MAIL_KEY', 'sealed', 'abcd', 'now')", [])?;
            c.execute("insert into slots (project_id, sandbox_id, bundle) values (1, '/sb/pool', 1)", [])
        })
        .unwrap();
    run_job(&w).await;

    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "done", "{log}");
    assert_eq!(w.sb.state(|s| s.creates), 1, "a new sandbox, not the free one of the pool: {log}");
    assert!(w.sb.state(|s| s.exec_ids.iter().all(|id| id == SB)), "nothing ran in the pool's sandbox");
    assert!(log.contains("for this PR from a fork alone"), "{log}");
    assert!(w.sb.executed("tar -xzf project.tgz -C project.new") >= 1, "the project's recipe was copied in");
    // The repair ran and stayed in the run's sandbox.
    assert_eq!(w.sb.started("repair-prompt.txt"), 1, "the copy was repaired: {log}");
    assert!(log.contains("the copy is fixed for this run only"), "{log}");
    // The fix is never kept for the project, so it is not checked on the base branch either.
    assert_eq!(w.sb.started("--pr 0 --head HEAD --base HEAD"), 0, "no recipe check for a fix that is never kept");
    // Every Codex sign-in written into the fork run's sandbox lacked the refresh token.
    let codex: Vec<String> = w.sb.state(|s| s.files.iter().filter(|(k, _)| k.ends_with(".codex/auth.json")).map(|(_, v)| String::from_utf8_lossy(v).into_owned()).collect());
    assert!(codex.iter().all(|a| !a.contains(r#""refresh_token":"r0""#) && a.contains(r#""refresh_token":"""#)), "{codex:?}");
    assert!(w.sb.executed("rm -f ~/.codex/auth.json") >= 1);
    assert_eq!(w.sb.executed("tar -czf"), 0, "no recipe was packed for the project");
    let (recipe, version): (String, i64) = w.ctx.db.with(|c| c.query_row("select recipe, bundle from projects where id = 1", [], |r| Ok((r.get(0)?, r.get(1)?)))).unwrap();
    assert_eq!((recipe.as_str(), version), ("version: 1", 1), "the project's recipe and bundle are unchanged");
    assert_eq!(std::fs::read(&bundle).unwrap(), b"tgz");
    // No key, and prepare knows it is a fork.
    w.sb.state(|s| {
        let prepares: Vec<_> = s.starts.iter().filter(|(_, command)| command.contains("gespann verify prepare ")).collect();
        assert_eq!(prepares.len(), 2, "both attempts");
        for (_, command) in &prepares {
            assert!(command.split_whitespace().any(|arg| arg == "--fork"), "{command}");
            assert!(command.split_whitespace().any(|arg| arg == "--keys"), "{command}");
        }
        assert!(!prepares[0].1.split_whitespace().any(|arg| arg == "--previous-attempt"), "{}", prepares[0].1);
        assert!(prepares[1].1.split_whitespace().any(|arg| arg == "--previous-attempt"), "{}", prepares[1].1);
    });
    let keys: Vec<Vec<u8>> = w.sb.state(|s| s.files.iter().filter(|(k, _)| k.ends_with("/keys.json")).map(|(_, v)| v.clone()).collect());
    assert!(!keys.is_empty() && keys.iter().all(|k| k == b"{}"), "every keys file is empty");
    // Deleted at the end, and gone from the slots; the pool's sandbox is untouched and free.
    assert_eq!(w.sb.state(|s| s.removes.clone()), vec![SB.to_string()]);
    let slots: Vec<(String, Option<i64>)> = w.ctx.db.with(|c| c.prepare("select sandbox_id, job_id from slots")?.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect()).unwrap();
    assert_eq!(slots, vec![("/sb/pool".to_string(), None)]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_cancelled_fork_run_still_deletes_its_sandbox_and_a_left_over_one_is_never_reused() {
    let w = world("run", None).await;
    w.ctx
        .db
        .with(|c| {
            c.execute("update runs set fork = 1 where id = 1", [])?;
            // A fork sandbox an earlier job left behind: it stopped before deleting it.
            c.execute("insert into jobs (id, project_id, kind, status, run_id, created) values (2, 1, 'run', 'cancelled', 1, 'x')", [])?;
            c.execute("insert into slots (project_id, sandbox_id, job_id, fork) values (1, '/sb/left', 2, 1)", [])
        })
        .unwrap();
    assert!(w.ctx.db.take_slot(1, 9).unwrap().is_none(), "a fork sandbox is never handed to another job");
    // The run is superseded while it tests: the job ends cancelled.
    let job = w.ctx.db.job(1).unwrap().unwrap();
    let running = tokio::spawn(process(w.ctx.clone(), job));
    until("the tester runs", 60, || w.sb.started("codex exec") == 1).await;
    w.ctx.db.with(|c| c.execute("update runs set status = 'cancelled' where id = 1", [])).unwrap();
    tokio::time::timeout(Duration::from_secs(60), running).await.expect("the job ends").unwrap();
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "cancelled");
    assert_eq!(w.sb.state(|s| s.removes.clone()), vec![SB.to_string()], "the job deletes its own sandbox");
    let left: i64 = w.ctx.db.with(|c| c.query_row("select count(*) from slots", [], |r| r.get(0))).unwrap();
    assert_eq!(left, 1, "the earlier fork remains for the sweep");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_fork_sandbox_the_provider_fails_to_delete_stays_marked_until_cleanup_retries() {
    let w = world("run", None).await;
    w.sb.state(|s| {
        s.tester_done = true;
        s.fail_remove = true;
    });
    w.ctx.db.with(|c| c.execute("update runs set fork = 1 where id = 1", [])).unwrap();
    run_job(&w).await;
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert!(log.contains("could not delete sandbox /sb/1 yet"), "{log}");
    let fork_slots = || w.ctx.db.with(|c| c.query_row("select count(*) from slots where fork = 1", [], |r| r.get::<_, i64>(0))).unwrap();
    assert_eq!(fork_slots(), 1, "kept, so the delete is tried again");
    assert!(w.ctx.db.take_slot(1, 99).unwrap().is_none(), "and never handed to another job");
    assert!(!w.ctx.db.drop_slot_if(1, "/sb/other").unwrap(), "a record is only forgotten for the sandbox it names");

    // The next branch run can proceed while the previous fork still awaits the sweep.
    w.sb.state(|s| s.fail_remove = false);
    w.ctx
        .db
        .with(|c| {
            c.execute("insert into runs (id, project_id, pr, head, base, base_ref, status, token, created) values (2, 1, 5, ?1, ?2, 'main', 'queued', 'abcdefabcdefabcdefabcdef', 'x')", [&"a".repeat(40), &"b".repeat(40)])?;
            c.execute("insert into jobs (id, project_id, kind, status, run_id, created, started) values (2, 1, 'run', 'running', 2, 'x', 'x')", [])
        })
        .unwrap();
    let job = w.ctx.db.job(2).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(60), process(w.ctx.clone(), job)).await.expect("the next job ends");
    assert!(w.sb.state(|s| s.removes.is_empty()), "job startup does not race the cleanup sweep");
    assert_eq!(fork_slots(), 1);
    // Retry independently, even when no other job ever queues for the project.
    jobs::sweep_sandboxes(&w.ctx).await;
    assert_eq!(w.sb.state(|s| s.removes.first().cloned()), Some(SB.to_string()), "the left-over fork sandbox is deleted");
    assert_eq!(fork_slots(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_run_job_that_cannot_tell_whether_its_pr_comes_from_a_fork_fails_without_a_sandbox() {
    let w = world("run", None).await;
    // The run cannot be read: the job must not run as if it came from a branch.
    w.ctx.db.with(|c| c.execute_batch("alter table runs rename to runs_gone")).unwrap();
    run_job(&w).await;
    let error: Option<String> = w.ctx.db.with(|c| c.query_row("select error from jobs where id = 1", [], |r| r.get(0))).unwrap();
    assert!(error.as_deref().unwrap_or("").contains("could not tell whether the run's pull request comes from a fork"), "{error:?}");
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "failed");
    assert!(w.sb.state(|s| s.starts.is_empty() && s.execs.is_empty() && s.creates == 0), "no sandbox work");
}

fn verdict_of(w: &World) -> serde_json::Value {
    let raw: String = w.ctx.db.with(|c| c.query_row("select verdict from runs where id = 1", [], |r| r.get(0))).unwrap();
    serde_json::from_str(&raw).unwrap()
}

/// The server decides the run's keys from the files changed since the target commit it recorded when it queued
/// the run. The worker tests on a newer tip of the target only when that tip contains the recorded commit.
async fn recorded_target_run(rewritten: bool) -> World {
    let w = world("run", None).await;
    w.ctx.db.with(|c| c.execute_batch(&format!("alter table runs add column access_base text; update runs set access_base = '{}' where id = 1", "e".repeat(40)))).unwrap();
    w.sb.state(|s| {
        s.target_rewritten = rewritten;
        s.tester_done = true;
    });
    run_job(&w).await;
    w
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_newer_target_that_contains_the_recorded_commit_is_tested_as_it_is_now() {
    let w = recorded_target_run(false).await;
    let (recorded, tip) = ("e".repeat(40), "d".repeat(40));
    assert_eq!(w.sb.executed(&format!("git merge-base --is-ancestor '{recorded}' '{tip}'")), 1, "the worker checked the fetched target");
    assert_eq!(w.sb.executed(&format!("git checkout --quiet --force --detach {tip} && git clean -fdq && {{ git -c user.name=gespann")), 1, "merged onto the newer tip");
    assert_eq!(w.ctx.db.run(1).unwrap().unwrap().base, tip);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_target_without_the_commit_the_server_recorded_is_never_what_the_pr_is_merged_onto() {
    let w = recorded_target_run(true).await;
    let (recorded, tip) = ("e".repeat(40), "d".repeat(40));
    assert_eq!(w.sb.executed(&format!("git checkout --quiet --force --detach {tip} && git clean -fdq && {{ git -c user.name=gespann")), 0, "not merged onto the tip the sandbox reported");
    assert_eq!(w.sb.executed(&format!("git checkout --quiet --force --detach {recorded} && git clean -fdq && {{ git -c user.name=gespann")), 1, "merged onto the recorded target");
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert!(log.contains("main at dddddddddddd does not contain eeeeeeeeeeee, the target gespann recorded for this run: testing on eeeeeeeeeeee"), "{log}");
    assert_eq!(w.ctx.db.run(1).unwrap().unwrap().base, recorded, "the run records the target it was tested on");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn before_pictures_follow_the_pass_and_never_reopen_the_check() {
    for unavailable in [false, true] {
        let w = world("run", None).await;
        w.ctx.db.with(|c| c.execute("alter table run_publications add column evidence_only integer not null default 0", [])).unwrap();
        w.sb.state(|s| {
            s.first = Some(serde_json::json!({
                "verdict": {"verdict":"PASS", "summary":"works", "checks":[
                    {"expect":"e","result":"pass","observed":"new","focus":true,"compare":true,"proof":["new.png"]}
                ],"proof":["new.png"]}, "outcome":"PASS","problems":[]
            }));
            s.base_files = vec!["a.png".into(), "ignored.png".into()];
            s.fail_base_checkout = unavailable;
            s.tester_done = true;
        });
        run_job(&w).await;
        let (outcome, judged) = result_of(&w);
        let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
        assert_eq!(outcome.as_deref(), Some("PASS"), "{log}");
        let seen = w.seen.lock().unwrap();
        let report = seen.iter().position(|p| p.ends_with("/report")).unwrap();
        let base = seen.iter().position(|p| p == "base checkout").unwrap();
        assert!(report < base, "{seen:?}");
        assert!(!seen[report..].iter().any(|p| p.ends_with("/check")));
        let before = &judged["verdict"]["checks"][0]["before"];
        if unavailable {
            assert!(before.is_null());
        } else {
            assert_eq!(before["proof"][0], "base-a.png", "{log}");
            let dir = w._data.path().join("runs/1");
            assert!(dir.join("base-a.png").is_file());
            assert!(!dir.join("base-ignored.png").exists());
            let saved: serde_json::Value = serde_json::from_slice(&std::fs::read(dir.join("verdict.json")).unwrap()).unwrap();
            assert_eq!(&saved["checks"][0]["before"], before);
            assert!(w.ctx.db.with(|db| db.query_row("select exists(select 1 from run_publications where run_id=1)", [], |r| r.get::<_,bool>(0))).unwrap());
        }
    }
}

/// A failed check the tester put down to main runs on a copy of main without the PR; `same`: it fails there the same way.
async fn claimed_run(same: bool) -> World {
    let w = world("run", None).await;
    w.sb.state(|s| {
        s.claim = Some(same);
        s.tester_done = true;
    });
    run_job(&w).await;
    let main = "d".repeat(40);
    assert_eq!(w.sb.executed(&format!("git checkout --quiet --force --detach '{main}' 2>&1 && git clean -fdq")), 1, "the checkout went back to main alone");
    assert_eq!(w.sb.executed("gespann verify prompt base"), 1, "the base tester got its prompt once");
    assert_eq!(w.sb.started("codex exec"), 2, "the PR's tester, then the base's");
    assert_eq!(w.sb.started(&format!("verify prepare --recipe /sb/1/gespann/project/verify.yml --pr 4 --head {main} --base {main} --run 00000000ba5e ")), 1, "a copy of main came up");
    assert_eq!(w.sb.state(|s| s.recordings), 1, "the base test is not recorded");
    let prompt = w.sb.state(|s| s.files.iter().find(|(k, _)| k.contains("/runs/00000000ba5e/work/prompt.input.json")).map(|(_, v)| String::from_utf8_lossy(v).into_owned())).expect("the base prompt's input");
    let input: serde_json::Value = serde_json::from_str(&prompt).unwrap();
    assert_eq!(input["claims"], serde_json::json!([{"expect": "the total is right", "observed": "off by one", "pre_existing": "Total.tsx is unchanged"}]));
    assert!(w.sb.executed("cp -f '/sb/1/gespann/runs/00000000ba5e/out/total.png' '/sb/1/gespann/runs/0123456789ab/out/base-total.png'") == 1, "the base screenshot sits next to the PR's");
    let run = w.ctx.db.run(1).unwrap().unwrap();
    assert_eq!(run.status, "done");
    assert_eq!(run.error, None, "the base test leaves the run's error alone");
    w
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_check_put_down_to_main_stays_excused_only_when_it_fails_the_same_way_there() {
    let w = claimed_run(true).await;
    let run = w.ctx.db.run(1).unwrap().unwrap();
    assert_eq!(run.outcome.as_deref(), Some("PASS"));
    let verdict = verdict_of(&w);
    let c = &verdict["verdict"]["checks"][1];
    assert_eq!(c["pre_existing"], "Ran on main at dddddddddddd without this PR and failed the same way: the total is off by one here too");
    assert_eq!(c["proof"], serde_json::json!(["b.png", "base-total.png"]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_check_put_down_to_main_that_passes_there_fails_the_run() {
    let w = claimed_run(false).await;
    let run = w.ctx.db.run(1).unwrap().unwrap();
    assert_eq!(run.outcome.as_deref(), Some("FAIL"));
    let verdict = verdict_of(&w);
    let c = &verdict["verdict"]["checks"][1];
    assert!(c.get("pre_existing").is_none(), "{c}");
    assert_eq!(c["observed"], "off by one Not confirmed on main at dddddddddddd without this PR: it passed there: the total is right");
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert_eq!(log.matches("verdict: FAIL, a failed check did not fail the same way on main at dddddddddddd").count(), 1, "{log}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unconfirmed_teardown_leaves_base_claims_as_failures() {
    let w = world("run", None).await;
    w.sb.state(|s| {
        s.claim = Some(false);
        s.tester_done = true;
        s.finish_without_summary = true;
    });
    let job = w.ctx.db.job(1).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(60), jobs::process(w.ctx.clone(), job)).await.expect("the job ends");
    let (outcome, judged) = result_of(&w);
    assert_eq!(outcome.as_deref(), Some("FAIL"));
    assert_eq!(judged["verdict"]["verdict"], "FAIL");
    let check = &judged["verdict"]["checks"][1];
    assert!(check.get("pre_existing").is_none(), "{check}");
    assert!(check["observed"].as_str().unwrap().contains("teardown was not confirmed"), "{check}");
    assert_eq!(w.sb.started("codex exec"), 1, "the base tester does not run over an unconfirmed copy");
    let published = w.sb.read_file(SB, &format!("{SB}/gespann/runs/0123456789ab/out/verdict.json")).await.unwrap().unwrap();
    assert_eq!(serde_json::from_str::<serde_json::Value>(&published).unwrap(), judged["verdict"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn after_a_repair_the_second_test_runs_only_the_blocked_check_and_the_fixed_recipe_is_kept_after_the_report() {
    let w = world("run", None).await;
    w.sb.state(|s| {
        s.tester_done = true;
        s.gap = true;
        s.mixed = true;
    });
    run_job(&w).await;
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "done", "{log}");
    assert_eq!(w.sb.started("repair-prompt.txt"), 1, "the copy was repaired: {log}");
    assert_eq!(w.sb.started("model_reasoning_effort=medium -o '/dev/null' - < '/sb/1/gespann/repair-prompt.txt'"), 1, "the repair uses medium effort without holding a mutable output path open");
    assert_eq!(w.sb.started("'/sb/1/gespann/repair-last.txt' < '/sb/1/gespann/repair.jsonl'"), 1);
    assert!(log.contains("the second test runs the 1 blocked check again; the first test's other 2 stand"), "{log}");
    // The second tester gets only the blocked check; the first test's pass and failure stand, with their proof.
    let again = format!("{SB}/gespann/runs/cdef01234567");
    let input = w.sb.state(|s| s.files.get(&format!("{again}/work/prompt.input.json")).map(|b| String::from_utf8_lossy(b).into_owned())).expect("the second prompt's input");
    let input: serde_json::Value = serde_json::from_str(&input).unwrap();
    assert_eq!(input["retest"]["checks"][0]["expect"], "a mail is sent");
    assert_eq!(input["retest"]["settled"], serde_json::json!([{"expect": "sign in", "result": "pass"}, {"expect": "the cart opens", "result": "fail"}]));
    let settled = w.sb.state(|s| s.files.get(&format!("{again}/work/settled.json")).map(|b| String::from_utf8_lossy(b).into_owned())).expect("settled.json");
    let settled: serde_json::Value = serde_json::from_str(&settled).unwrap();
    assert_eq!(settled["checks"][1]["result"], "fail", "the first test's failure is never dropped");
    assert_eq!(settled["checks"][1]["proof"], serde_json::json!(["first-cart.png"]));
    assert_eq!(w.sb.executed(&format!("'{SB}/gespann/runs/0123456789ab/out/cart.png' '{again}/out/first-cart.png'")), 1, "its screenshot came along");
    // The first test's videos are never made: its copy was fixed and the PR gets the second test's.
    assert_eq!(w.sb.started("gespann-replay"), 1, "{log}");
    assert_eq!(w.sb.started(&format!("cd '{again}/out' 2>/dev/null || exit 0\nraw=")), 1, "the second test's videos");
    assert_eq!(w.sb.started("gespann clip-plan "), 1, "planned once, for the test whose videos are made");
    // The fixed recipe is checked on the base branch after the second test, then kept.
    let pos = |needle: &str| w.sb.state(|s| s.starts.iter().position(|(_, c)| c.contains(needle))).unwrap_or_else(|| panic!("no {needle}"));
    assert!(pos("--pr 0 --head HEAD --base HEAD") > pos(&format!("--run cdef01234567 --dir {again} --wait")), "the recipe check waits for the second test's finish");
    assert_eq!(w.sb.executed("-C /sb/1/gespann/project.repaired project"), 1, "the fix as the repair left it is saved for the project: {log}");
    assert!(log.contains("is kept for the project"), "{log}");
    assert_eq!(w.ctx.db.project(1).unwrap().unwrap().bundle, 2, "one version on from the one the repair started from");
    assert_eq!(w.seen.lock().unwrap().iter().filter(|p| p.ends_with("/report")).count(), 1);
    // The second tester tested something else and never the blocked check: it stays blocked, the failure stands.
    let (outcome, verdict) = result_of(&w);
    assert_eq!(outcome.as_deref(), Some("FAIL"));
    let results: Vec<(&str, &str)> = verdict["verdict"]["checks"].as_array().unwrap().iter().map(|c| (c["expect"].as_str().unwrap(), c["result"].as_str().unwrap())).collect();
    assert_eq!(results, [("sign in", "pass"), ("the cart opens", "fail"), ("a mail is sent", "blocked"), ("e", "pass")]);
    // The published verdict.json is the one that counts.
    let published = w.sb.state(|s| s.files.get(&format!("{again}/out/verdict.json")).map(|b| String::from_utf8_lossy(b).into_owned())).expect("verdict.json");
    assert_eq!(serde_json::from_str::<serde_json::Value>(&published).unwrap(), verdict["verdict"]);
}

fn recipe_diff(added: &str) -> String {
    format!(
        "diff --git a{SB}/gespann/project.before-repair/verify.yml b{SB}/gespann/repo-recipe/verify.yml\n\
         --- a{SB}/gespann/project.before-repair/verify.yml\n\
         +++ b{SB}/gespann/repo-recipe/verify.yml\n\
         @@ -1 +1,2 @@\n\
          name: demo\n\
         {added}\n"
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_repository_recipe_is_used_as_the_pr_has_it_and_the_repair_leaves_it_alone() {
    let w = world("run", None).await;
    w.sb.state(|s| {
        s.tester_done = true;
        s.gap = true;
        s.mixed = true;
        s.repo_recipe = true;
        s.repair_diff = Some(recipe_diff("+fake: true"));
    });
    run_job(&w).await;
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "done", "{log}");
    let dir = format!("{SB}/gespann/repo-recipe");
    assert_eq!(w.sb.executed(&format!("cp -a .gespann/. '{dir}'/")), 1, "the PR's .gespann/ was copied once");
    assert_eq!(w.sb.started(&format!("verify prepare --recipe {dir}/verify.yml ")), 2, "the copy came up with the PR's recipe and retested after run-only repair: {log}");
    assert_eq!(w.sb.started("verify prepare --recipe /sb/1/gespann/project/verify.yml"), 0, "never with the saved one");
    // Nothing the run empties later holds the copied recipe (each attempt empties its run dir).
    let wiped: Vec<String> = w.sb.state(|s| s.execs.iter().filter_map(|c| c.strip_prefix("rm -rf ").map(|r| r.split_whitespace().next().unwrap_or("").trim_matches('\'').to_string())).collect());
    assert!(!wiped.is_empty(), "the attempts empty their dirs");
    assert!(wiped.iter().all(|w| !dir.starts_with(w.as_str())), "{wiped:?} would delete {dir}");
    assert_eq!(w.sb.started("repair-prompt.txt"), 1, "setup gap on repo recipe tries a run-only repair: {log}");
    assert!(log.contains("recipe: .gespann/verify.yml of this PR"), "{log}");
    assert!(log.contains("trying a run-only fix to suggest recipe-patch.diff"), "{log}");
    assert_eq!(w.sb.executed("project.repaired"), 0, "never snapshots or keeps a repository recipe: {log}");
    assert_eq!(w.ctx.db.project(1).unwrap().unwrap().bundle, 0, "the run does not save the PR recipe for the project");
    let patch_path = std::path::Path::new(&w.ctx.cfg.data_dir).join("runs").join("1").join("recipe-patch.diff");
    let patch = std::fs::read_to_string(&patch_path).expect("recipe-patch.diff written");
    assert!(patch.contains("diff --git a/.gespann/verify.yml b/.gespann/verify.yml"), "{patch}");
    let run_files: Vec<String> = serde_json::from_str(&w.ctx.db.run_result(1).unwrap().unwrap().1).unwrap();
    assert!(run_files.iter().any(|f| f == "recipe-patch.diff"), "{run_files:?}");
    let (outcome, verdict) = result_of(&w);
    assert_eq!(outcome.as_deref(), Some("FAIL"), "first attempt failure still stands after retest");
    let results: Vec<&str> = verdict["verdict"]["checks"].as_array().unwrap().iter().map(|c| c["result"].as_str().unwrap()).collect();
    assert_eq!(results, ["pass", "fail", "blocked", "pass"]);
}

/// A run with the repository's own recipe whose first test was blocked on the given checks.
async fn repo_recipe_run(checks: serde_json::Value, diff: Option<String>) -> (World, String) {
    let w = world("run", None).await;
    w.sb.state(|s| {
        s.tester_done = true;
        s.repo_recipe = true;
        s.repair_diff = diff;
        s.first = Some(serde_json::json!({
            "verdict": {"verdict": "BLOCKED", "summary": "the copy lacked something", "checks": checks, "proof": []},
            "outcome": "BLOCKED", "problems": []
        }));
    });
    run_job(&w).await;
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "done", "{log}");
    (w, log)
}

const DATA_GAP: &str = "an order placed under last year's tax rule";

fn data_check() -> serde_json::Value {
    serde_json::json!({"expect": "the old order shows its old tax", "observed": "no such order in the copy", "result": "blocked", "fix": DATA_GAP, "gap": "data"})
}

fn setup_check() -> serde_json::Value {
    serde_json::json!({"expect": "a mail is sent", "observed": "no mail service", "result": "blocked", "fix": "fake the mail service", "gap": "setup"})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_repository_recipe_still_gets_data_for_this_run_and_its_recipe_is_never_changed_or_kept() {
    let (w, log) = repo_recipe_run(serde_json::json!([data_check()]), None).await;
    let dir = format!("{SB}/gespann/repo-recipe");
    assert_eq!(w.sb.started("repair-prompt.txt"), 1, "data for this run is repaired with a repository recipe too: {log}");
    let input = w.sb.state(|s| s.files.get(&format!("{SB}/gespann/repair-prompt.input.json")).map(|b| String::from_utf8_lossy(b).into_owned())).expect("the repair prompt's input");
    let input: serde_json::Value = serde_json::from_str(&input).unwrap();
    assert_eq!(input["projectDir"], dir.as_str());
    assert_eq!(input["gaps"].as_array().unwrap().iter().map(|g| (g["fix"].as_str().unwrap(), g["gap"].as_str().unwrap())).collect::<Vec<_>>(), [(DATA_GAP, "data")]);
    assert!(input["dataDir"].is_string(), "{input}");
    // Whatever the agent touched in the copied recipe is put back; nothing is saved for the project.
    assert_eq!(w.sb.executed(&format!("rm -rf {dir} && cp -a {SB}/gespann/project.before-repair {dir} 2>&1")), 1, "{log}");
    assert!(log.contains("the data for this test is set up for this run only; the recipe is unchanged"), "{log}");
    assert_eq!(w.sb.executed("project.repaired"), 0, "no fixed recipe is kept apart: {log}");
    assert!(!log.contains("the fixed recipe"), "keep_fixed never runs: {log}");
    assert_eq!(w.ctx.db.project(1).unwrap().unwrap().bundle, 0, "the run does not save a recipe for the project");
    // The second test runs on the PR's recipe with the data script.
    assert_eq!(w.sb.started(&format!("verify prepare --recipe {dir}/verify.yml ")), 2, "{log}");
    assert_eq!(w.sb.started(&format!("--data '{SB}/gespann/run-data/data.sh'")), 1, "{log}");
    assert_eq!(result_of(&w).0.as_deref(), Some("PASS"), "the second test's result stands: {log}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_repository_recipe_repairs_setup_gaps_for_the_run_only_and_emits_recipe_patch() {
    let (w, log) = repo_recipe_run(serde_json::json!([data_check(), setup_check()]), Some(recipe_diff("+mail_fake: true"))).await;
    assert!(log.contains("trying a run-only fix to suggest recipe-patch.diff"), "{log}");
    let input = w.sb.state(|s| s.files.get(&format!("{SB}/gespann/repair-prompt.input.json")).map(|b| String::from_utf8_lossy(b).into_owned())).expect("the repair prompt's input");
    let input: serde_json::Value = serde_json::from_str(&input).unwrap();
    assert_eq!(input["fromRepo"], true, "{input}");
    assert_eq!(input["gaps"].as_array().unwrap().len(), 2, "both data and setup gaps reach the run-only repair");
    let patch_path = std::path::Path::new(&w.ctx.cfg.data_dir).join("runs").join("1").join("recipe-patch.diff");
    let patch = std::fs::read_to_string(&patch_path).expect("recipe-patch.diff written");
    assert!(patch.contains("+++ b/.gespann/verify.yml"), "{patch}");
    assert!(patch.contains("+mail_fake: true"), "{patch}");
    assert_eq!(result_of(&w).0.as_deref(), Some("PASS"), "{log}");
}

async fn assert_repair_checkout_failure(fault: &'static str, reason: &str) {
    let w = repaired_world().await;
    w.sb.state(|s| s.checkout_fault = Some(fault));
    let job = w.ctx.db.job(1).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(60), jobs::process(w.ctx.clone(), job)).await.expect("the job ends");
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert_eq!(w.sb.started("repair-prompt.txt"), 1, "{log}");
    assert!(w.ctx.db.step_get(1, "a2.reset").unwrap().is_none(), "no second attempt: {log}");
    assert!(log.contains(reason) && log.contains("The result of the first test stands."), "{log}");
    assert_eq!(result_of(&w).0.as_deref(), Some("FAIL"), "{log}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_repaired_retest_requires_a_verified_checkout() {
    tokio::join!(
        assert_repair_checkout_failure("transport", "provider connection lost"),
        assert_repair_checkout_failure("exit", "index.lock exists"),
        assert_repair_checkout_failure("head", "HEAD did not match")
    );
}

async fn cold_world(kind: &str, lite: bool, fork: bool) -> World {
    let w = world(kind, None).await;
    w.ctx.db.with(|c| {
        c.execute("update projects set setup = 'none', recipe = null, source = ?1 where id = 1", [lite.then_some("/repo")])?;
        c.execute("update runs set fork = ?1 where id = 1", [fork])?;
        Ok(())
    }).unwrap();
    w.sb.state(|s| {
        s.missing_saved_recipe = true;
        s.repo_recipe = true;
        s.tester_done = true;
    });
    w
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_cold_run_uses_its_committed_recipe_without_agent_setup() {
    for (lite, fork) in [(false, false), (true, false), (false, true)] {
        let w = cold_world("run", lite, fork).await;
        let job = w.ctx.db.job(1).unwrap().unwrap();
        tokio::time::timeout(Duration::from_secs(20), jobs::process(w.ctx.clone(), job)).await.unwrap();
        let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
        assert_eq!(w.sb.started("setup-prompt.txt"), 0, "{log}");
        assert_eq!(w.ctx.db.run(1).unwrap().unwrap().outcome.as_deref(), Some("PASS"), "{log}");
        assert_eq!(w.sb.started("verify prepare --recipe /sb/1/gespann/repo-recipe/verify.yml "), 1);
        assert_eq!(w.ctx.db.project(1).unwrap().unwrap().bundle, 0);
        assert_eq!(w.seen.lock().unwrap().iter().filter(|p| p.ends_with("/access-policy")).count(), 0, "keyless run requested the policy");
        if lite {
            assert_eq!(w.ctx.db.project(1).unwrap().unwrap().setup, "ready");
        }
        if fork {
            assert_eq!(w.sb.started("--fork --keys"), 1);
            assert_eq!(w.sb.state(|s| s.removes.clone()), vec![SB.to_string()]);
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_invalid_committed_recipe_fails_the_run_and_queues_the_pr_report() {
    let w = cold_world("run", false, false).await;
    w.sb.state(|s| s.invalid_repo_recipe = true);
    let job = w.ctx.db.job(1).unwrap().unwrap();
    jobs::process(w.ctx.clone(), job).await;
    let run = w.ctx.db.run(1).unwrap().unwrap();
    assert_eq!(run.status, "failed");
    assert_eq!(run.error.as_deref(), Some(RECIPE_ERROR));
    assert_eq!(w.sb.started("setup-prompt.txt"), 0);
    assert_eq!(w.sb.started("verify prepare"), 0);
    assert!(w.ctx.db.outbox_due().unwrap().iter().any(|item| item.kind == "report"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn setup_accepts_the_default_branch_recipe_without_running_an_agent() {
    let w = cold_world("setup", false, false).await;
    w.sb.state(|s| s.files.insert(format!("{SB}/gespann/repo-recipe/verify.yml"), b"version: 1".to_vec()));
    let job = w.ctx.db.job(1).unwrap().unwrap();
    jobs::process(w.ctx.clone(), job).await;
    let p = w.ctx.db.project(1).unwrap().unwrap();
    assert_eq!(p.setup, "ready");
    assert_eq!(p.recipe.as_deref(), Some("version: 1"));
    assert_eq!(w.sb.started("setup-prompt.txt"), 0);
    assert_eq!(w.sb.started("verify prepare"), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn recovery_restores_the_merge_after_reading_the_default_branch_recipe() {
    let w = cold_world("run", false, false).await;
    w.sb.state(|s| {
        s.default_recipe_only = true;
        s.files.insert(format!("{SB}/gespann/repo-recipe/verify.yml"), b"version: 1".to_vec());
    });
    let job = w.ctx.db.job(1).unwrap().unwrap();
    jobs::process(w.ctx.clone(), job).await;
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert_eq!(w.ctx.db.run(1).unwrap().unwrap().outcome.as_deref(), Some("PASS"), "{log}");
    assert_eq!(w.sb.executed(&format!("--detach '{}'", "c".repeat(40))), 1);
    assert_eq!(w.sb.started("setup-prompt.txt"), 0);
    assert_eq!(w.ctx.db.project(1).unwrap().unwrap().bundle, 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_first_tests_videos_are_made_after_all_when_its_result_stands() {
    let w = repaired_world().await;
    w.sb.state(|s| s.no_second = true);
    run_job(&w).await;
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert!(log.contains("the second test did not count; the result of the first test stands"), "{log}");
    assert!(log.contains("the first test's result stands: its videos took"), "{log}");
    // Both tests' videos: the second's alongside its finish, then the first's, which the PR gets.
    assert_eq!(w.sb.started(&format!("cd '{SB}/gespann/runs/0123456789ab/out' 2>/dev/null || exit 0\nraw=")), 1, "{log}");
    assert_eq!(w.sb.started("gespann clip-plan "), 2, "each test's clips are planned from its own recording: {log}");
    assert_eq!(w.sb.started("gespann-replay"), 2, "{log}");
    let (outcome, _) = result_of(&w);
    assert_eq!(outcome.as_deref(), Some("FAIL"), "the first test's result");
}

/// The run's outcome and judged verdict as the job stored them.
fn result_of(w: &World) -> (Option<String>, serde_json::Value) {
    let (outcome, verdict): (Option<String>, Option<String>) = w.ctx.db.with(|c| c.query_row("select outcome, verdict from runs where id = 1", [], |r| Ok((r.get(0)?, r.get(1)?)))).unwrap();
    (outcome, serde_json::from_str(verdict.as_deref().unwrap_or("null")).unwrap())
}

/// A first test with a passed and a blocked check whose fix is kept.
async fn repaired_world() -> World {
    let w = world("run", None).await;
    let db = w.ctx.db.clone();
    w.sb.state(|s| {
        s.tester_done = true;
        s.gap = true;
        s.mixed = true;
        s.db = Some(db);
    });
    w
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_repair_marks_its_sandbox_unsaved_first_holds_no_lock_while_testing_and_never_replaces_a_newer_recipe() {
    let w = repaired_world().await;
    w.sb.state(|s| s.hold_second = true);
    let job = w.ctx.db.job(1).unwrap().unwrap();
    let task = tokio::spawn(process(w.ctx.clone(), job));
    let started_second = || w.sb.state(|s| s.starts.iter().any(|(_, c)| is_tester(c) && c.contains("cdef01234567")));
    until("the second tester runs", 30, started_second).await;
    assert_eq!(w.sb.state(|s| s.agent_bundles.clone()), [0], "the sandbox was marked unsaved before the agent changed it");
    // While the second test runs, another run can repair the project, and saves a newer recipe.
    let other = tokio::time::timeout(Duration::from_secs(2), w.ctx.locks.lock("repairing", 1)).await.expect("no lock is held across the second test");
    w.ctx.db.update_project(1, &[("bundle", rusqlite::types::Value::Integer(7))]).unwrap();
    drop(other);
    w.sb.state(|s| s.hold_second = false);
    tokio::time::timeout(Duration::from_secs(60), task).await.expect("the job ends").unwrap();
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "done", "{log}");
    assert!(log.contains("another run saved a newer recipe for the project meanwhile"), "{log}");
    assert_eq!(w.ctx.db.project(1).unwrap().unwrap().bundle, 7, "the newer recipe stays the project's");
    assert_eq!(w.sb.executed("-C /sb/1/gespann/project.repaired project"), 0, "nothing was packed over it");
    assert_eq!(w.ctx.db.slots(1).unwrap().iter().map(|s| s.bundle).collect::<Vec<_>>(), [0], "this sandbox takes the newer recipe over in its next job");
}

#[tokio::test]
async fn a_fork_job_is_refused_when_the_current_docker_configuration_is_shared() {
    use gespann_orchestrator::sandbox::pool::{Pool, Provider};
    use gespann_orchestrator::sandbox::Platform;
    use gespann_orchestrator::worker::Parallel;

    let mut w = world("run", None).await;
    let ctx = Arc::get_mut(&mut w.ctx).unwrap();
    ctx.cfg.docker.args.push("--privileged".into());
    ctx.pool = Pool::new(vec![Provider {
        spec: "docker".into(),
        platform: Platform::Linux,
        sb: w.sb.clone(),
        parallel: Parallel { jobs: 1, why: "test".into() },
        logins: vec!["tobi".into()],
        default: false,
    }]);
    ctx.db.with(|c| c.execute("update runs set fork = 1 where id = 1", [])).unwrap();
    let job = ctx.db.job(1).unwrap().unwrap();
    jobs::process(w.ctx.clone(), job).await;
    let job = w.ctx.db.job(1).unwrap().unwrap();
    assert_eq!(job.status, "failed");
    assert!(w.ctx.db.run(1).unwrap().unwrap().error.unwrap().contains("does not allow fork PRs"));
    assert_eq!(w.sb.state(|s| s.creates), 0);
    assert!(w.seen.lock().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_retest_closes_its_retest_span_as_error() {
    let w = repaired_world().await;
    w.sb.state(|s| s.broken_second_json = true);
    let job = w.ctx.db.job(1).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(60), jobs::process(w.ctx.clone(), job)).await.expect("the job ends");
    until("failed retest timing", 2, || w.ctx.db.with(|c| c.query_row("select count(*) from run_spans where phase='Retest' and ended is not null and outcome='error'", [], |r| r.get::<_,i64>(0))).unwrap() == 1).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_failed_base_checkout_and_a_superseded_comparison_have_distinct_outcomes() {
    for cancel in [false, true] {
        let w = world("run", None).await;
        w.sb.state(|s| {
            s.claim = Some(true);
            s.tester_done = true;
            s.fail_base_checkout = true;
            s.cancel_base = cancel;
            s.db = Some(w.ctx.db.clone());
        });
        let job = w.ctx.db.job(1).unwrap().unwrap();
        jobs::process(w.ctx.clone(), job).await;
        for (phase,outcome) in [("Base checkout", "error"), ("Base comparison", if cancel { "superseded" } else { "error" })] {
            until(phase,2,|| w.ctx.db.with(|c| c.query_row("select count(*) from run_spans where phase=? and outcome=? and ended is not null", [phase,outcome], |r| r.get::<_,i64>(0))).unwrap()==1).await;
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sandbox_that_cannot_stop_does_not_go_back_to_the_pool() {
    let w = world("run", None).await;
    w.sb.state(|s| {
        s.tester_done = true;
        s.fail_stop = true;
    });
    let job = w.ctx.db.job(1).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(60), jobs::process(w.ctx.clone(), job)).await.expect("the job ends");
    assert!(w.ctx.db.take_slot(1, 99).unwrap().is_none(), "the next job cannot take a sandbox that still might be running");
    w.sb.state(|s| s.fail_stop = false);
    jobs::sweep_sandboxes(&w.ctx).await;
    let recovered = w.ctx.db.take_slot(1, 99).unwrap().unwrap();
    assert_eq!(recovered.sandbox_id, SB, "only the confirmed stop makes the slot reusable");
}


#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn every_sandbox_of_a_job_loses_its_private_run_files_even_when_another_cannot_be_quarantined() {
    let w = world("run", None).await;
    w.sb.state(|s| s.fail_stop = true);
    let job = w.ctx.db.job(1).unwrap().unwrap();
    let task = tokio::spawn(process(w.ctx.clone(), job));
    until("the tester is polled", 60, || w.sb.state(|s| s.tester_polls) > 0).await;
    // The job holds a second sandbox, and recording the failed stop of the first fails.
    w.ctx.db.add_slot(1, "/sb/extra", 1).unwrap();
    w.ctx.db.with(|c| c.execute_batch("create trigger no_quarantine before insert on slot_cleanup begin select raise(abort, 'disk I/O error'); end;")).unwrap();
    w.sb.state(|s| s.tester_done = true);
    tokio::time::timeout(Duration::from_secs(60), task).await.expect("the job ends").unwrap();
    let cleaned = |id: &str| w.sb.state(|s| s.execs.iter().zip(&s.exec_ids).any(|(c, at)| at == id && c.contains("! -name state.json")));
    assert!(cleaned(SB), "the run's own sandbox is cleaned");
    assert!(cleaned("/sb/extra"), "so is every other sandbox the job holds");
}

async fn retry_cleanup(w: &World) {
    w.ctx.db.with(|c| c.execute("update slot_cleanup set next_try = ?", [now()])).unwrap();
    jobs::sweep_sandboxes(&w.ctx).await;
}

#[tokio::test]
async fn failed_cleanup_does_not_permanently_consume_the_providers_only_allocation() {
    use gespann_orchestrator::db::SlotCleanup;

    let w = world_on("run", None, "remote").await;
    w.ctx.db.end_job(1, "failed", None).unwrap();
    w.sb.state(|s| s.quota_one = true);
    let opts = CreateOpts { name: "test".into(), purpose: gespann_orchestrator::sandbox::Purpose::Project, labels: vec![], ttl_seconds: None };

    for cycle in 0..3 {
        let id = w.sb.create(opts.clone()).await.expect("the previous sandbox returned its allocation");
        let slot = w.ctx.db.add_slot(1, &id, 1).unwrap();
        w.ctx.db.quarantine_slot(&SlotCleanup {
            scope: None,
            slot_id: slot.id,
            sandbox_id: id,
            provider: w.ctx.pool.get(0).unwrap().key(),
            remove: false,
            teardown: None,
        }).unwrap();
        w.sb.state(|s| {
            s.fail_stop = true;
            s.fail_remove = true;
        });
        for _ in 0..5 {
            retry_cleanup(&w).await;
            assert!(w.ctx.db.take_slot(1, 99).unwrap().is_none(), "the dirty sandbox cannot be reused");
        }
        assert!(w.sb.create(opts.clone()).await.is_err(), "the provider still owns the quarantined allocation");
        if cycle == 1 {
            w.ctx.db.drop_slot_if(slot.id, &slot.sandbox_id).unwrap();
        }
        w.sb.state(|s| s.fail_remove = false);
        retry_cleanup(&w).await;
        assert!(w.ctx.db.slot(slot.id).unwrap().is_none());
    }
    assert!(w.sb.create(opts).await.is_ok(), "the provider still has its one allocation");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ssh_waits_for_the_old_port_then_fails_jobs_without_running_them() {
    use gespann_orchestrator::worker;

    let w = world_on("run", None, "ssh").await;
    let service = TcpListener::bind("127.0.0.1:0").await.unwrap();
    w.sb.state(|s| s.service_port = Some(service.local_addr().unwrap()));
    let dirty = quarantine_ssh(&w, "linux:new-host.test:ssh", None);
    for _ in 0..2 {
        retry_cleanup(&w).await;
    }
    let waiting = w.ctx.db.enqueue(1, "run", Some(1)).unwrap();
    assert!(w.ctx.db.next_job().unwrap().is_none(), "the project waits through the retry budget");
    assert!(w.ctx.db.claim_eligible_job(waiting, "stale-queue-reader", true).unwrap().is_none());
    retry_cleanup(&w).await;

    w.ctx.db.with(|c| c.execute(
        "insert into projects (id, owner_id, installation_id, repo, repo_id, default_branch, setup, created)
         values (2, 1, 9, 'acme/other', 12, 'main', 'ready', ?)",
        [now()],
    )).unwrap();
    let other = w.ctx.db.enqueue(2, "suggest", None).unwrap();
    let shutdown = tokio_util::sync::CancellationToken::new();
    let worker = tokio::spawn(worker::run(w.ctx.clone(), "test".into(), shutdown.clone()));
    until("the job fails and its PR report is sent", 10, || {
        w.ctx.db.job(waiting).unwrap().unwrap().status == "failed"
            && w.seen.lock().unwrap().iter().any(|path| path.ends_with("/report"))
            && w.ctx.db.job(other).unwrap().unwrap().started.is_some()
    }).await;
    let job = w.ctx.db.job(waiting).unwrap().unwrap();
    assert!(job.started.is_none(), "a failed admission never takes a sandbox");
    let error = w.ctx.db.with(|c| c.query_row("select error from jobs where id = ?", [waiting], |r| r.get::<_, String>(0))).unwrap();
    assert!(error.contains("Linux SSH host (SSH_HOST)"), "{error}");
    assert!(error.contains("processes, containers and occupied ports"), "{error}");
    let run = w.ctx.db.run(1).unwrap().unwrap();
    assert_eq!(run.status, "failed");
    assert_eq!(run.error.as_deref(), Some(error.as_str()));

    // The worker's own sweeper must not hold the cleanup lease while the test re-arms it.
    shutdown.cancel();
    worker.await.unwrap().unwrap();
    w.sb.release_service_port(service);
    retry_cleanup(&w).await;
    assert!(w.ctx.db.slot(dirty).unwrap().is_none());
    let replacement = w.ctx.db.enqueue(1, "run", Some(1)).unwrap();
    assert!(w.ctx.db.claim_eligible_job(replacement, "test", true).unwrap().is_some(), "a new run can start after cleanup");
}

fn quarantine_ssh(w: &World, provider: &str, teardown: Option<String>) -> i64 {
    use gespann_orchestrator::db::SlotCleanup;
    w.ctx.db.end_job(1, "failed", None).unwrap();
    let slot = w.ctx.db.add_slot(1, "dirty", 1).unwrap();
    w.ctx.db.quarantine_slot(&SlotCleanup {
        scope: None,
        slot_id: slot.id,
        sandbox_id: slot.sandbox_id,
        provider: provider.into(),
        remove: true,
        teardown,
    }).unwrap();
    slot.id
}

#[tokio::test]
async fn permanently_failing_ssh_teardown_fails_current_and_future_jobs() {
    use gespann_orchestrator::worker;

    let w = world_on("run", None, "ssh").await;
    let dirty = quarantine_ssh(&w, "linux:new-host.test:ssh", Some(r#"["broken teardown",null]"#.into()));
    let first = w.ctx.db.enqueue(1, "suggest", None).unwrap();
    for _ in 0..3 {
        retry_cleanup(&w).await;
    }
    assert_eq!(w.sb.executed("broken teardown"), 3);

    let shutdown = tokio_util::sync::CancellationToken::new();
    let worker = tokio::spawn(worker::run(w.ctx.clone(), "test".into(), shutdown.clone()));
    until("the existing job fails", 5, || w.ctx.db.job(first).unwrap().unwrap().status == "failed").await;
    let next = w.ctx.db.enqueue(1, "setup", None).unwrap();
    until("a later setup job fails too", 5, || w.ctx.db.job(next).unwrap().unwrap().status == "failed").await;
    shutdown.cancel();
    worker.await.unwrap().unwrap();

    assert!(w.ctx.db.slot(dirty).unwrap().is_some(), "cleanup is still unconfirmed");
    assert!(w.ctx.db.job(next).unwrap().unwrap().started.is_none());
    assert!(w.seen.lock().unwrap().iter().all(|path| !path.ends_with("/admit")));
}

#[tokio::test]
async fn replacing_the_ssh_host_drops_old_quarantine_even_when_its_retry_is_not_due() {
    use gespann_orchestrator::worker;

    let w = world_on("run", None, "ssh").await;
    quarantine_ssh(&w, "linux:old-host.test:ssh", None);
    w.ctx.db.with(|c| c.execute("update slot_cleanup set attempts = 3, next_try = '2999-01-01T00:00:00.000Z'", [])).unwrap();
    let job = w.ctx.db.enqueue(1, "suggest", None).unwrap();
    let shutdown = tokio_util::sync::CancellationToken::new();
    let worker = tokio::spawn(worker::run(w.ctx.clone(), "test".into(), shutdown.clone()));
    until("the job starts on the new host", 5, || w.ctx.db.job(job).unwrap().unwrap().started.is_some()).await;
    shutdown.cancel();
    worker.await.unwrap().unwrap();
    assert!(w.ctx.db.slots(1).unwrap().iter().all(|slot| slot.sandbox_id != "dirty"));
    assert!(w.sb.state(|s| s.removes.iter().all(|id| id != "dirty")));
    assert!(w.ctx.db.degraded_ssh_providers(3).unwrap().is_empty());
}

#[tokio::test]
async fn offline_configured_ssh_routes_keep_their_cleanup_fences() {
    use gespann_orchestrator::sandbox::pool::Pool;
    use gespann_orchestrator::worker;

    for (platform, provider, keep) in [
        ("linux", "linux:127.0.0.1 (port 1):ssh", true),
        ("macos", "macos:127.0.0.1 (port 1):ssh", true),
        ("linux", "linux:127.0.0.1:ssh", false),
    ] {
        let mut w = world("run", None).await;
        let dirty = quarantine_ssh(&w, provider, None);
        let ctx = Arc::get_mut(&mut w.ctx).unwrap();
        let ssh = gespann_orchestrator::config::SshConfig { host: "127.0.0.1".into(), port: "1".into(), ..Default::default() };
        if platform == "linux" {
            ctx.cfg.sandbox_provider_by_user = vec![("tobi".into(), "ssh".into())];
            ctx.cfg.ssh = ssh;
        } else {
            ctx.cfg.macos.provider = "ssh".into();
            ctx.cfg.macos.ssh = ssh;
        }
        ctx.pool = Pool::from_config(&ctx.cfg);
        assert!(ctx.pool.providers().next().is_none());
        let shutdown = tokio_util::sync::CancellationToken::new();
        shutdown.cancel();
        worker::run(w.ctx.clone(), "restart".into(), shutdown).await.unwrap();
        assert_eq!(w.ctx.db.slot(dirty).unwrap().is_some(), keep, "{provider}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rerouted_ssh_slot_is_kept_until_shared_host_verifies_cleanup() {
    use gespann_orchestrator::sandbox::{pool::{Pool, Provider}, Platform};
    use gespann_orchestrator::worker::{self, Parallel};

    let mut w = world_on("run", None, "ssh").await;
    w.sb.state(|s| s.tester_done = true);
    run_job(&w).await;
    let slot = w.ctx.db.slots(1).unwrap().pop().expect("the old SSH slot");
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "done");

    let service = TcpListener::bind("127.0.0.1:0").await.unwrap();
    w.sb.state(|s| s.service_port = Some(service.local_addr().unwrap()));
    let ctx = Arc::get_mut(&mut w.ctx).unwrap();
    ctx.pool = Pool::new(vec![
        Provider { spec: "remote".into(), platform: Platform::Linux, sb: Arc::new(FakeSandboxes::default()), parallel: Parallel { jobs: 1, why: "test".into() }, logins: vec![], default: true },
        Provider { spec: "ssh".into(), platform: Platform::Linux, sb: w.sb.clone(), parallel: Parallel { jobs: 1, why: "test".into() }, logins: vec![], default: false },
    ]);
    let shutdown = tokio_util::sync::CancellationToken::new();
    let task = tokio::spawn(worker::run(w.ctx.clone(), "reroute".into(), shutdown.clone()));
    until("the sweep fences the old SSH slot", 5, || {
        w.ctx.db.with(|c| c.query_row("select exists(select 1 from slot_cleanup where slot_id = ?)", [slot.id], |r| r.get(0))).unwrap()
    }).await;
    shutdown.cancel();
    task.await.unwrap().unwrap();

    retry_cleanup(&w).await;
    assert!(w.ctx.db.slot(slot.id).unwrap().is_some());
    assert!(w.ctx.db.take_slot(1, 99).unwrap().is_none());
    assert!(w.sb.state(|s| s.removes.is_empty()));

    w.sb.release_service_port(service);
    retry_cleanup(&w).await;
    assert!(w.ctx.db.slot(slot.id).unwrap().is_none());
    assert_eq!(w.sb.state(|s| s.removes.clone()), [slot.sandbox_id]);
}

#[tokio::test]
async fn run_evidence_and_checkout_credentials_are_filtered_before_the_verdict_is_stored() {
    let w = world("run", None).await;
    let token = format!("ghp_{}", "A".repeat(36));
    w.sb.state(|s| {
        s.tester_done = true;
        s.timing_detail = Some("Build ghs_test".into());
        s.first = Some(serde_json::json!({
            "outcome": "PASS", "problems": [], "verdict": {
                "verdict": "PASS", "summary": "checkout says ghs_test",
                "checks": [{ "expect": "normal output", "observed": token, "result": "pass", "proof": ["a.png"] }],
                "proof": ["a.png"]
            }
        }));
    });
    process(w.ctx.clone(), w.ctx.db.job(1).unwrap().unwrap()).await;
    let (outcome, result) = result_of(&w);
    assert_eq!(outcome.as_deref(), Some("PASS"));
    assert!(regex::Regex::new(r"^checkout says \[redacted run credential [0-9a-f]{12}\]$").unwrap().is_match(result["verdict"]["summary"].as_str().unwrap()));
    assert_eq!(result["verdict"]["checks"][0]["observed"], "[redacted GitHub token]");
    until("filtered sandbox span", 10, || w.ctx.db.with(|c| c.query_row(
        "select count(*) from run_spans where phase='Prepare step' and detail like 'Build [redacted run credential %'",
        [], |r| r.get::<_, i64>(0))).unwrap() > 0).await;
}

#[tokio::test]
async fn a_completed_test_reclaims_its_bulky_work_after_collecting_proof() {
    let w = world("run", None).await;
    w.sb.state(|s| s.tester_done = true);
    run_job(&w).await;
    assert_eq!(result_of(&w).0.as_deref(), Some("PASS"));
    let commands = w.sb.state(|s| s.execs.clone());
    let cleanup = commands.iter().find(|cmd| cmd.contains("rm -rf") && cmd.contains("! -name state.json")).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let run_dir = dir.path().join("gespann/runs/0123456789ab");
    std::fs::create_dir_all(run_dir.join("out")).unwrap();
    std::fs::create_dir_all(run_dir.join("work")).unwrap();
    for (rel, body) in [
        ("out/shot.png", "png"),
        ("work/codex.jsonl", "transcript"),
        ("work/recording.raw.mp4", "raw"),
        ("work/app.log", "log"),
        ("work/state.json", r#"{"pid":1}"#),
    ] {
        std::fs::write(run_dir.join(rel), body).unwrap();
    }
    let script = cleanup.replace(SB, dir.path().to_str().unwrap());
    let out = std::process::Command::new("bash").args(["-c", &script]).output().unwrap();
    assert!(out.status.success(), "{script}\n{}", String::from_utf8_lossy(&out.stderr));
    assert!(!run_dir.join("out").exists(), "out dir is removed");
    assert!(!run_dir.join("work/codex.jsonl").exists() && !run_dir.join("work/recording.raw.mp4").exists() && !run_dir.join("work/app.log").exists(), "bulky work files are removed");
    assert_eq!(std::fs::read_to_string(run_dir.join("work/state.json")).unwrap(), r#"{"pid":1}"#, "state is needed after a worker takeover");
}

#[tokio::test]
async fn a_failed_run_data_cleanup_does_not_fail_the_run() {
    for fault in ["error", "transport"] {
        let w = world("run", None).await;
        w.sb.state(|s| {
            s.tester_done = true;
            s.prune_fault = Some(fault);
        });
        run_job(&w).await;
        assert_eq!(result_of(&w).0.as_deref(), Some("PASS"), "{fault}");
        assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "done", "{fault}");
        let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
        assert!(log.contains("could not reclaim old run data in the sandbox; the next run tries again"), "{fault}: {log}");
    }
}

#[tokio::test]
async fn a_run_that_fits_in_a_low_sandbox_disk_passes_and_the_job_log_warns() {
    let w = world("run", None).await;
    w.sb.state(|s| {
        s.tester_done = true;
        s.prune_fault = Some("full");
    });
    run_job(&w).await;
    assert_eq!(result_of(&w).0.as_deref(), Some("PASS"), "a run main completes is not refused");
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "done");
    assert_eq!(w.sb.started("codex exec"), 1);
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert!(log.contains("less than 128 MiB free") && log.contains("The run goes on"), "{log}");
}

#[tokio::test]
async fn cancellation_during_key_file_creation_stops_the_write() {
    let w = cold_world("run", false, false).await;
    w.sb.state(|s| { s.cancel_at_key_file = true; s.db = Some(w.ctx.db.clone()); });
    jobs::process(w.ctx.clone(), w.ctx.db.job(1).unwrap().unwrap()).await;
    assert!(w.sb.executed("umask 077") > 0);
    assert!(!w.sb.state(|s| s.files.keys().any(|name| name.ends_with("/keys.json"))));
}

#[tokio::test]
async fn the_tester_records_the_tokens_codex_reported() {
    let w = world("run", None).await;
    w.sb.state(|s| s.tester_done = true);
    process(w.ctx.clone(), w.ctx.db.job(1).unwrap().unwrap()).await;
    assert_eq!(result_of(&w).0.as_deref(), Some("PASS"));
    let rows = w.ctx.db.with(|c| c.query_row("select count(*), sum(input), sum(cached), sum(output), min(provider) from agent_usage where job_id = 1",
        [], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?, r.get::<_, String>(4)?)))).unwrap();
    assert_eq!(rows, (1, 1200, 1000, 30, "codex".to_string()));
}

#[tokio::test]
async fn nonzero_tester_exit_logs_redacted_diagnostic() {
    let w = world("run", None).await;
    let secret = format!("sk-ant-api03-{}", "A".repeat(40));
    w.sb.state(|s| {
        s.tester_done = true;
        s.tester_exit = Some((23, format!("Error: auth failed with token {secret}")));
    });
    process(w.ctx.clone(), w.ctx.db.job(1).unwrap().unwrap()).await;
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert!(log.contains("the tester finished (exit 23): Error: auth failed with token [redacted provider API key]"), "{log}");
    assert!(!log.contains(&secret), "{log}");
}

#[tokio::test]
async fn the_tester_passes_dev_null_directly_for_last_message_instead_of_a_symlink() {
    let w = world("run", None).await;
    w.sb.state(|s| s.tester_done = true);
    run_job(&w).await;
    assert_eq!(result_of(&w).0.as_deref(), Some("PASS"));
    assert_eq!(w.sb.started("codex exec"), w.sb.started("-o '/dev/null'"), "codex exec -o opens with O_NOFOLLOW and fails on a symlink to /dev/null");
    let commands = w.sb.state(|s| s.execs.clone());
    assert!(commands.iter().any(|c| c.starts_with("rm -f ") && c.contains("work/codex.jsonl")), "codex.jsonl starts empty under work/");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_encode_longer_than_twenty_seconds_still_publishes_its_videos_before_the_report() {
    let w = world("run", None).await;
    w.sb.state(|s| {
        s.tester_done = true;
        s.videos_take = Some((Duration::from_secs(22), Instant::now()));
    });
    run_job(&w).await;
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert!(!log.contains("took longer than"), "{log}");
    let videos = w.sb.state(|s| s.starts.iter().find(|(_, c)| c.contains("gespann-replay")).map(|(p, _)| *p)).unwrap();
    assert!(!w.sb.state(|s| s.kills.contains(&videos)), "the encode is not cut off");
    assert_eq!(result_of(&w).0.as_deref(), Some("PASS"));
    assert_eq!(w.seen.lock().unwrap().iter().filter(|p| p.ends_with("/report")).count(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn takeover_restarts_when_the_provider_kept_the_id_but_lost_the_disk() {
    let w = world("run", None).await;
    abandoned_mid_test(&w).await;

    w.sb.state(|s| {
        s.files.clear();
        s.tester_done = true;
    });
    take_over(&w).await;
    assert_eq!(w.sb.state(|s| s.creates), 2, "start fresh after losing the original disk");
    assert_eq!(w.sb.started("verify prepare"), 2, "prepare the replacement sandbox");
    assert_eq!(w.sb.started("codex exec"), 2, "test again on the replacement sandbox");
    assert_eq!(result_of(&w).0.as_deref(), Some("PASS"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn takeover_restarts_when_the_previous_worker_freed_the_slot() {
    let w = world("run", None).await;
    abandoned_mid_test(&w).await;

    // The worker stopped before finalizing the job on an older worker that
    // released its slot separately. The free slot must not be used for replay.
    w.ctx.db.with(|c| c.execute("update slots set job_id = null where job_id = 1", [])).unwrap();
    w.sb.state(|s| s.tester_done = true);
    take_over(&w).await;
    assert_eq!(w.sb.state(|s| s.creates), 2, "start fresh after losing slot ownership");
    assert_eq!(w.sb.started("verify prepare"), 2, "prepare the replacement sandbox");
    assert_eq!(w.sb.started("codex exec"), 2, "test again on the replacement sandbox");
    assert_eq!(result_of(&w).0.as_deref(), Some("PASS"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn takeover_never_replays_an_unconfirmed_legacy_remote_start_on_the_same_disk() {
    let w = world("run", None).await;
    w.sb.state(|s| s.hold_tester_launch = true);
    let job = w.ctx.db.job(1).unwrap().unwrap();
    let worker = tokio::spawn(process(w.ctx.clone(), job));
    until("the tester started but its reply was lost", 10, || w.sb.started("codex exec") == 1).await;
    worker.abort();
    let _ = worker.await;
    assert!(!w.ctx.db.proc_get(1, "a1.tester").unwrap().unwrap().acked);
    w.sb.state(|s| {
        s.hold_tester_launch = false;
        s.tester_done = true;
    });
    take_over(&w).await;
    assert_eq!(w.sb.state(|s| s.creates), 2, "a legacy adapter cannot prove whether the command launched");
    assert_eq!(w.sb.state(|s| s.removes.clone()), [SB], "retire the disk with the uncertain tester first");
    assert_eq!(w.sb.started("verify prepare"), 2);
    assert_eq!(w.sb.started("codex exec"), 2);
    assert_eq!(result_of(&w).0.as_deref(), Some("PASS"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sandbox_retired_after_a_takeover_is_not_billed_even_when_its_deletion_fails() {
    let w = world("run", None).await;
    abandoned_mid_test(&w).await;
    let interrupted = billed(&w).len() - 1;

    w.sb.state(|s| {
        s.files.clear();
        s.tester_done = true;
        s.fail_remove = true;
    });
    take_over(&w).await;
    assert_eq!(result_of(&w).0.as_deref(), Some("PASS"));
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert!(log.contains("could not delete sandbox /sb/1 yet"), "{log}");
    let old = w.ctx.db.slots(1).unwrap().into_iter().find(|s| s.sandbox_id == SB).expect("kept for the sweep");
    assert_eq!(old.job_id, None, "the sweep owns the retired sandbox, not the restarted job");
    let billed = billed(&w);
    assert_eq!(billed[interrupted..interrupted + 2], [None, None],
        "the crashed worker's interval and the retired sandbox's are not billed: {billed:?}");
    assert!(billed.len() > interrupted + 2 && billed[interrupted + 2..].iter().all(Option::is_some),
        "the replacement sandbox's confirmed intervals count: {billed:?}");
    assert_billed_to_the_stop_request(&w);
}

/// A job taken over from a worker before sandbox binding: its journal has no binding and its disk no marker.
fn as_legacy_journal(w: &World) {
    w.ctx.db.with(|c| c.execute("delete from job_steps where job_id = 1 and key = 'sandbox.binding'", [])).unwrap();
    w.sb.state(|s| s.files.retain(|k, _| !k.ends_with("/.gespann-job-generation")));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_legacy_takeover_resumes_on_the_held_sandbox_that_has_the_runs_prompt() {
    let w = world("run", None).await;
    abandoned_mid_test(&w).await;

    as_legacy_journal(&w);
    w.sb.state(|s| s.tester_done = true);
    take_over(&w).await;
    assert_eq!(w.sb.state(|s| s.creates), 1, "the held sandbox still has the run's files");
    assert_eq!(w.sb.started("codex exec"), 1, "the old tester's result is kept");
    assert!(w.sb.state(|s| s.files.keys().any(|k| k.ends_with("/.gespann-job-generation"))), "bound for the next takeover");
    assert_eq!(result_of(&w).0.as_deref(), Some("PASS"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_legacy_takeover_restarts_when_the_held_sandbox_lost_the_runs_prompt() {
    let w = world("run", None).await;
    abandoned_mid_test(&w).await;

    as_legacy_journal(&w);
    w.sb.state(|s| {
        s.files.clear();
        s.tester_done = true;
    });
    take_over(&w).await;
    assert_eq!(w.sb.state(|s| s.creates), 2, "start fresh: the old journal cannot be verified");
    assert_eq!(w.sb.started("codex exec"), 2, "test again on the replacement sandbox");
    assert_eq!(result_of(&w).0.as_deref(), Some("PASS"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sandbox_retired_over_an_unconfirmed_start_is_billed_only_by_a_confirmed_stop() {
    for stop_confirmed in [false, true] {
        let mut w = world("run", None).await;
        Arc::get_mut(&mut w.ctx).unwrap().cfg.cancel_grace = Some(Duration::from_secs(1));
        w.sb.state(|s| {
            s.hold_tester_launch = true;
            s.fail_stop = !stop_confirmed;
            s.fail_remove = true;
        });
        let job = w.ctx.db.job(1).unwrap().unwrap();
        let running = tokio::spawn(process(w.ctx.clone(), job));
        until("the tester start is sent and never confirmed", 10, || w.sb.started("codex exec") == 1).await;
        w.ctx.db.with(|c| c.execute("update runs set status = 'cancelled' where id = 1", [])).unwrap();
        tokio::time::timeout(Duration::from_secs(30), running).await.expect("the job ends").unwrap();
        assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "cancelled");
        let retired: i64 = w.ctx.db.with(|c| c.query_row("select count(*) from slot_cleanup where sandbox_id = ? and remove = 1", [SB], |r| r.get(0))).unwrap();
        assert_eq!(retired, 1, "the sandbox with the uncertain start is retired");
        assert!(w.ctx.db.take_slot(1, 99).unwrap().is_none(), "and never handed to another job");
        let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
        assert!(log.contains("could not delete sandbox /sb/1 yet"), "{log}");
        if stop_confirmed {
            assert!(billed(&w).iter().all(Option::is_some), "{:?}", billed(&w));
            assert_billed_to_the_stop_request(&w);
        } else {
            assert_eq!(billed(&w).last(), Some(&None), "no confirmed stop, no billed time, deletion retries or not");
        }
        assert!(w.sb.state(|s| s.stops) >= 1, "it is stopped first, as every sandbox is");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_extra_slot_created_for_parallel_work_is_deleted_when_its_job_ends() {
    let w = world("run", None).await;
    // Another running job holds the project's primary slot.
    let busy = w.ctx.db.enqueue(1, "run", None).unwrap();
    w.ctx.db.claim_job(busy, "other").unwrap();
    w.ctx.db.add_slot(1, "/sb/primary", busy).unwrap();
    w.sb.state(|s| s.tester_done = true);
    run_job(&w).await;
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "done");
    assert_eq!(w.sb.state(|s| s.removes.clone()), vec![SB], "the extra sandbox is deleted when the job ends");
    let slots = w.ctx.db.slots(1).unwrap();
    assert_eq!(slots.len(), 1, "only the primary slot stays in the project's pool");
    assert_eq!(slots[0].sandbox_id, "/sb/primary");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn confirmed_gate_compares_unmarked_failures_and_records_the_decision() {
    for same in [true, false] {
        let w = world("run", None).await;
        w.ctx.db.with(|c| c.execute("update projects set gate = 2 where id = 1", [])).unwrap();
        w.sb.state(|s| {
            s.tester_done = true;
            s.claim = Some(same);
            s.first = Some(serde_json::json!({
                "verdict": {"verdict": "FAIL", "summary": "wrong total", "checks": [
                    {"expect": "the total is right", "observed": "off by one", "result": "fail", "focus": true, "proof": ["b.png"]}
                ], "proof": ["b.png"]}, "outcome": "FAIL", "problems": []
            }));
        });
        run_job(&w).await;
        let (outcome, judged) = result_of(&w);
        assert_eq!(w.sb.executed("gespann verify prompt base"), 1);
        assert_eq!(outcome.as_deref(), Some(if same { "BLOCKED" } else { "FAIL" }), "{judged}");
        assert_eq!(judged["decision"]["confirmed"] == true, !same);
        assert_eq!(judged["verdict"]["checks"][0]["pre_existing"].is_string(), same);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn confirmed_gate_retries_an_environment_gap_without_a_fix_only_once() {
    let w = world("run", None).await;
    w.ctx.db.with(|c| c.execute("update projects set gate = 2 where id = 1", [])).unwrap();
    w.sb.state(|s| {
        s.tester_done = true;
        s.first = Some(serde_json::json!({
            "verdict": {"verdict":"BLOCKED","summary":"service unavailable","checks":[
                {"expect":"mail arrives","observed":"mailer unavailable","result":"blocked"}
            ],"proof":[]}, "outcome":"BLOCKED","problems":[]
        }));
        s.second.clone_from(&s.first);
    });
    run_job(&w).await;
    let (outcome, judged) = result_of(&w);
    assert_eq!(w.sb.started("codex exec"), 2, "{judged}");
    assert_eq!(w.sb.started("repair-prompt.txt"), 0);
    assert_eq!(outcome.as_deref(), Some("BLOCKED"));
    assert_ne!(judged["decision"]["confirmed"], true);
}

fn compare_only_pr_verdict() -> serde_json::Value {
    serde_json::json!({
        "verdict": {
            "verdict": "PASS",
            "summary": "New heading looks right",
            "checks": [{
                "expect": "The home page shows the new heading",
                "observed": "It reads New Title",
                "result": "pass",
                "focus": true,
                "compare": true,
                "proof": ["after.png"]
            }],
            "proof": ["after.png"]
        },
        "outcome": "PASS",
        "problems": []
    })
}

fn compare_only_base_verdict() -> serde_json::Value {
    serde_json::json!({
        "verdict": {
            "verdict": "PASS",
            "summary": "Base heading",
            "checks": [{
                "expect": "The home page shows the new heading",
                "observed": "It reads Old Title",
                "result": "pass",
                "proof": ["before.png"]
            }],
            "proof": ["before.png"]
        },
        "outcome": "PASS",
        "problems": []
    })
}

async fn held_compare_world() -> (World, tokio::task::JoinHandle<()>) {
    let w = world("run", None).await;
    w.sb.state(|s| {
        s.tester_done = true;
        s.hold_base = true;
        s.first = Some(compare_only_pr_verdict());
        s.first_files = vec!["after.png".into()];
        s.base_result = Some(compare_only_base_verdict());
        s.base_files = vec!["before.png".into()];
    });
    let job = w.ctx.db.job(1).unwrap().unwrap();
    let worker = tokio::spawn(process(w.ctx.clone(), job));
    until("optional base tester starts while held", 15, || {
        w.sb.started("00000000ba5e/work/prompt.txt") == 1 && w.sb.state(|s| s.tester_polls >= 2)
    })
    .await;
    (w, worker)
}

async fn run_mandatory_base(w: &World, label: &str) {
    let job = w.ctx.db.job(1).unwrap().unwrap();
    let worker = tokio::spawn(process(w.ctx.clone(), job));
    until(label, 15, || {
        w.sb.started("00000000ba5e/work/prompt.txt") == 1 && w.sb.state(|s| s.tester_polls >= 2)
    })
    .await;
    let run_while_held = w.ctx.db.run(1).unwrap().unwrap();
    assert_eq!(run_while_held.status, "running", "must NOT publish early during {label}");
    assert_eq!(run_while_held.outcome, None);
    assert_eq!(w.seen.lock().unwrap().iter().filter(|p| p.ends_with("/report")).count(), 0);
    w.sb.state(|s| s.hold_base = false);
    tokio::time::timeout(Duration::from_secs(15), worker).await.unwrap().unwrap();
    assert_eq!(finishes(w), [("0123456789ab", false), ("00000000ba5e", false)], "{label} keeps the strict rules");
    assert_eq!(w.seen.lock().unwrap().iter().filter(|p| p.ends_with("/report")).count(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn optional_before_pictures_publish_verdict_before_delayed_comparison_and_attach_evidence_after() {
    let (w, worker) = held_compare_world().await;

    let run_while_held = w.ctx.db.run(1).unwrap().unwrap();
    assert_eq!(run_while_held.status, "done", "run is already done before before pictures finish");
    assert_eq!(run_while_held.outcome.as_deref(), Some("PASS"));
    assert_eq!(w.seen.lock().unwrap().iter().filter(|p| p.ends_with("/report")).count(), 1, "initial report published before waiting for before pictures");
    assert_eq!(w.seen.lock().unwrap().iter().filter(|p| p.ends_with("/check")).count(), 1, "only initial in-progress check; no check.base after publish");
    let early_verdict_file = std::fs::read_to_string(w._data.path().join("runs/1/verdict.json")).unwrap();
    let early_doc: serde_json::Value = serde_json::from_str(&early_verdict_file).unwrap();
    assert_eq!(early_doc["verdict"], "PASS");
    assert!(early_doc["checks"][0].get("before").is_none(), "before picture is not yet attached while base is held");

    // Simulate the web server's publication queue after it processed the initial verdict.
    w.ctx.db.with(|c| c.execute(
        "alter table run_publications add column evidence_only integer not null default 0", [],
    )).unwrap();
    w.sb.state(|s| s.hold_base = false);
    tokio::time::timeout(Duration::from_secs(15), worker).await.expect("job completes").unwrap();

    let (outcome, judged) = result_of(&w);
    assert_eq!(outcome.as_deref(), Some("PASS"));
    assert_eq!(judged["verdict"]["checks"][0]["before"]["observed"], "It reads Old Title");
    assert_eq!(judged["verdict"]["checks"][0]["before"]["proof"], serde_json::json!(["base-before.png"]));
    let files: Vec<String> = serde_json::from_str(&w.ctx.db.run_result(1).unwrap().unwrap().1).unwrap();
    assert!(files.contains(&"after.png".into()), "{files:?}");
    assert!(files.contains(&"base-before.png".into()), "{files:?}");
    assert!(w._data.path().join("runs/1/base-before.png").is_file(), "before picture copied to run dir");
    let updated_verdict_file = std::fs::read_to_string(w._data.path().join("runs/1/verdict.json")).unwrap();
    let updated_doc: serde_json::Value = serde_json::from_str(&updated_verdict_file).unwrap();
    assert_eq!(updated_doc["checks"][0]["before"]["proof"], serde_json::json!(["base-before.png"]));
    let queued = w.ctx.db.with(|c| c.query_row(
        "select revision, evidence_only from run_publications where run_id = 1", [], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, bool>(1)?)),
    )).unwrap();
    assert_eq!(queued, (1, true), "a late picture queues a comment refresh only");
    assert_eq!(w.seen.lock().unwrap().iter().filter(|p| p.ends_with("/report")).count(), 1, "no second verdict report");
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "done");
    assert_eq!(finishes(&w), [("0123456789ab", false), ("00000000ba5e", true)], "only the base test is judged as pictures");
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert!(log.contains("before pictures from main at dddddddddddd: 1 of 1; the verdict stays PASS"), "{log}");
}

/// The first `verify finish` of each test of the run, and whether it has `--pictures`.
fn finishes(w: &World) -> Vec<(&'static str, bool)> {
    w.sb.state(|s| ["0123456789ab", "00000000ba5e"].into_iter().filter_map(|run| {
        let (_, command) = s.starts.iter().find(|(_, c)| c.contains("gespann verify finish") && c.contains(&format!("--run {run}")))?;
        Some((run, command.contains(" --pictures ")))
    }).collect())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_base_report_without_a_kept_picture_says_why_in_the_job_log() {
    let mut rejected = compare_only_base_verdict();
    rejected["outcome"] = "FAIL".into();
    rejected["problems"] = serde_json::json!(["proof file before.png is missing", "a second problem"]);
    let mut blocked = compare_only_base_verdict();
    blocked["verdict"]["verdict"] = "BLOCKED".into();
    blocked["verdict"]["checks"][0]["result"] = "blocked".into();
    blocked["outcome"] = "BLOCKED".into();
    for (base, why) in [(rejected, "its report was rejected: proof file before.png is missing"), (blocked, "the test there gave no picture to use")] {
        let w = world("run", None).await;
        w.sb.state(|s| {
            s.tester_done = true;
            s.first = Some(compare_only_pr_verdict());
            s.first_files = vec!["after.png".into()];
            s.base_result = Some(base);
            s.base_files = vec!["before.png".into()];
        });
        run_job(&w).await;
        let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
        assert!(log.contains(&format!("before pictures from main at dddddddddddd: 0 of 1 ({why}); the verdict stays PASS")), "{log}");
        let (outcome, judged) = result_of(&w);
        assert_eq!(outcome.as_deref(), Some("PASS"));
        assert!(judged["verdict"]["checks"][0].get("before").is_none(), "no picture is attached");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mandatory_base_comparisons_wait_before_publishing_verdict() {
    // 1) Mixed pre_existing claim + compare check: must wait for base confirmation before publishing.
    {
        let w = world("run", None).await;
        w.sb.state(|s| {
            s.tester_done = true;
            s.hold_base = true;
            s.first_files = vec!["after.png".into(), "b.png".into()];
            s.first = Some(serde_json::json!({
                "verdict": {
                    "verdict": "PASS",
                    "summary": "works",
                    "checks": [
                        {"expect": "new heading", "observed": "new", "result": "pass", "focus": true, "compare": true, "proof": ["after.png"]},
                        {"expect": "the total is right", "observed": "off by one", "result": "fail", "pre_existing": "same on main", "proof": ["b.png"]}
                    ],
                    "proof": ["after.png", "b.png"]
                },
                "outcome": "PASS",
                "problems": []
            }));
            s.base_result = Some(serde_json::json!({
                "verdict": {
                    "verdict": "PASS",
                    "summary": "passed on main",
                    "checks": [
                        {"expect": "the total is right", "observed": "total is right", "result": "pass", "same": false, "proof": ["total.png"]}
                    ],
                    "proof": ["total.png"]
                },
                "outcome": "PASS",
                "problems": []
            }));
        });
        run_mandatory_base(&w, "mandatory pre_existing base tester running").await;
        assert_eq!(result_of(&w).0.as_deref(), Some("FAIL"), "unconfirmed pre_existing claim fails the run");
    }

    // 2) Speed comparison + compare check: must wait for base timing before publishing.
    {
        let w = world("run", None).await;
        w.sb.state(|s| {
            s.tester_done = true;
            s.hold_base = true;
            s.first_files = vec!["after.png".into()];
            let mut first = compare_only_pr_verdict();
            first["measured"] = serde_json::json!({"method": "GET", "path": "/api", "requests": 5, "concurrency": 1, "expect": "faster", "p50": 200.0, "p99": 250.0, "ok": 5, "total": 5});
            s.first = Some(first);
            let mut base = compare_only_base_verdict();
            base["measured"] = serde_json::json!({"method": "GET", "path": "/api", "requests": 5, "concurrency": 1, "expect": "faster", "p50": 100.0, "p99": 120.0, "ok": 5, "total": 5});
            s.base_result = Some(base);
        });
        run_mandatory_base(&w, "mandatory speed base tester running").await;
        assert_eq!(result_of(&w).0.as_deref(), Some("FAIL"), "slower measured p50 fails the run");
    }

    // 3) Confirmed gate unexplained failure: must wait for base investigation before publishing.
    {
        let w = world("run", None).await;
        w.ctx.db.with(|c| c.execute("update projects set gate = 2 where id = 1", [])).unwrap();
        w.sb.state(|s| {
            s.tester_done = true;
            s.hold_base = true;
            s.claim = Some(false);
            s.first = Some(serde_json::json!({
                "verdict": {"verdict": "FAIL", "summary": "wrong total", "checks": [
                    {"expect": "the total is right", "observed": "off by one", "result": "fail", "focus": true, "proof": ["b.png"]}
                ], "proof": ["b.png"]}, "outcome": "FAIL", "problems": []
            }));
        });
        run_mandatory_base(&w, "mandatory confirmed-gate base tester running").await;
        let (outcome, judged) = result_of(&w);
        assert_eq!(outcome.as_deref(), Some("FAIL"));
        assert_eq!(judged["decision"]["confirmed"], true);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn superseded_run_stops_delayed_optional_before_pictures_without_clobbering_published_verdict() {
    supersede_while_collecting(false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn takeover_after_supersession_terminates_the_orphaned_base_tester() {
    supersede_while_collecting(true).await;
}

async fn supersede_while_collecting(crash: bool) {
    let (w, worker) = held_compare_world().await;
    until("initial verdict published", 15, || w.ctx.db.run(1).unwrap().unwrap().status == "done").await;

    let tester = w.sb.state(|s| s.starts.iter().find(|(_, c)| is_tester(c) && c.contains("00000000ba5e")).unwrap().0);
    if crash {
        worker.abort();
        w.ctx.db.with(|c| c.execute("update jobs set restarts = 1 where id = 1", [])).unwrap();
    }
    // A newer push queues run 2 on the same PR while run 1's optional before pictures are still running.
    let t = now();
    w.ctx.db.with(|c| {
        c.execute(
            "insert into runs (id, project_id, pr, head, base, base_ref, status, token, created) values (2, 1, 4, ?1, ?2, 'main', 'queued', ?3, ?4)",
            [&"e".repeat(40), &"b".repeat(40), &"f".repeat(24), &t],
        )
    }).unwrap();

    let worker = if crash {
        let _ = worker.await;
        tokio::spawn(process(w.ctx.clone(), w.ctx.db.job(1).unwrap().unwrap()))
    } else {
        worker
    };
    tokio::time::timeout(Duration::from_secs(15), worker).await.expect("superseded optional base stops promptly").unwrap();
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "done");
    assert!(w.sb.state(|s| s.kills.contains(&tester)), "base tester was killed");
    assert_eq!(w.sb.started("verify finish"), 2, "both copies are torn down");
    let run1 = w.ctx.db.run(1).unwrap().unwrap();
    assert_eq!(run1.status, "done", "published run stays done");
    assert_eq!(run1.outcome.as_deref(), Some("PASS"), "published PASS verdict is preserved");
    let (_, judged) = result_of(&w);
    assert!(judged["verdict"]["checks"][0].get("before").is_none());
    assert!(!w._data.path().join("runs/1/base-before.png").exists(), "no leaked before picture on disk");
    assert_eq!(w.seen.lock().unwrap().iter().filter(|p| p.ends_with("/report")).count(), 1, "no second report after supersession");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn takeover_during_deferred_optional_before_pictures_resumes_and_attaches_evidence() {
    let (w, worker) = held_compare_world().await;
    until("initial verdict published", 15, || w.ctx.db.run(1).unwrap().unwrap().status == "done").await;
    // A server from before comment-only updates must not reissue the finished check.
    worker.abort();
    let _ = worker.await;

    w.sb.state(|s| s.hold_base = false);
    take_over(&w).await;

    assert_eq!(w.sb.started("0123456789ab/work/prompt.txt"), 1, "PR tester is never re-run");
    assert_eq!(w.sb.started("00000000ba5e/work/prompt.txt"), 1, "base tester attaches instead of restarting");
    let (outcome, judged) = result_of(&w);
    assert_eq!(outcome.as_deref(), Some("PASS"));
    assert_eq!(judged["verdict"]["checks"][0]["before"]["proof"], serde_json::json!(["base-retry-1-before.png"]));
    assert!(w._data.path().join("runs/1/base-retry-1-before.png").is_file());
    assert_eq!(w.ctx.db.with(|c| c.query_row("select count(*) from run_publications", [], |r| r.get::<_, i64>(0))).unwrap(), 0);
    assert_eq!(w.seen.lock().unwrap().iter().filter(|p| p.ends_with("/report")).count(), 1);
}

#[tokio::test]
async fn superseded_before_base_prepare_never_finishes_an_unstarted_copy() {
    supersede_during_base_start("keys", false).await;
}

#[tokio::test]
async fn superseded_during_base_prepare_waits_for_the_cleanup_state() {
    supersede_during_base_start("launch", false).await;
}

#[tokio::test]
async fn superseded_during_base_prepare_still_quarantines_a_missing_state() {
    supersede_during_base_start("launch", true).await;
}

async fn supersede_during_base_start(point: &'static str, missing: bool) {
    let w = world_on("run", None, "ssh").await;
    w.sb.state(|s| {
        s.tester_done = true;
        s.first = Some(compare_only_pr_verdict());
        s.first_files = vec!["after.png".into()];
        s.db = Some(w.ctx.db.clone());
        s.supersede_base_at = Some(point);
        s.missing_base_state = missing;
    });
    tokio::time::timeout(Duration::from_secs(15), process(w.ctx.clone(), w.ctx.db.job(1).unwrap().unwrap())).await.unwrap();
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert!(w.ctx.db.run(2).unwrap().is_some(), "{log}");
    assert_eq!(result_of(&w).0.as_deref(), Some("PASS"));
    assert_eq!(w.sb.started("00000000ba5e/work/prompt.txt"), 0);
    assert_eq!(w.sb.started("verify prepare"), if point == "keys" { 1 } else { 2 });
    assert_eq!(w.sb.started("verify finish"), w.sb.started("verify prepare"), "{log}");
    let next = w.ctx.db.enqueue(1, "run", Some(2)).unwrap();
    if missing {
        assert!(log.contains("cleanup status unknown"), "{log}");
        assert!(w.ctx.db.next_job().unwrap().is_none(), "an uncertain copy stays quarantined");
        return;
    }
    assert!(!log.contains("cleanup status unknown"), "{log}");
    assert_kept(&w);
    assert_eq!(w.ctx.db.next_job().unwrap().unwrap().id, next, "the new head can start immediately");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn timing_collection_ack_is_stored_before_the_job_leaves_running() {
    let w = world("run", None).await;
    w.sb.state(|s| s.tester_done = true);
    let db = w.ctx.db.clone();
    let observed = tokio::spawn(async move {
        loop {
            if db.job(1).unwrap().unwrap().status != "running" {
                let ack: Option<String> = db
                    .with(|c| {
                        Ok(c.query_row(
                            "select outcome from run_spans where run_id=1 and source_key='worker-finished'",
                            [],
                            |r| r.get(0),
                        )
                        .ok())
                    })
                    .unwrap();
                let open: i64 = db
                    .with(|c| {
                        c.query_row(
                            "select count(*) from run_spans where run_id=1 and ended is null and outcome is null",
                            [],
                            |r| r.get(0),
                        )
                    })
                    .unwrap();
                return (ack, open);
            }
            tokio::task::yield_now().await;
        }
    });
    tokio::time::timeout(Duration::from_secs(30), process(w.ctx.clone(), w.ctx.db.job(1).unwrap().unwrap()))
        .await
        .expect("run finishes");
    let (ack, open) = tokio::time::timeout(Duration::from_secs(20), observed).await.unwrap().unwrap();
    assert_eq!(ack.as_deref(), Some("ok"), "Timing collection ack must be committed before jobs.status leaves running");
    assert_eq!(open, 0, "all spans must be closed before jobs.status leaves running");
}

/// A quick check of a branch (docs/branch-check.md): the run has a branch in a GitHub project.
async fn branch_check(set: impl FnOnce(&mut State)) -> World {
    let w = world("run", None).await;
    w.ctx.db.with(|c| c.execute("update runs set branch='feat/pay', pr=1000000001, check_run_id=null where id=1", [])).unwrap();
    w.sb.state(|s| {
        s.tester_done = true;
        set(s);
    });
    run_job(&w).await;
    w
}

/// One short test of the branch itself: nothing is merged, repaired, filmed or run on the base.
fn assert_tested_once_alone(w: &World) {
    assert_eq!(w.sb.executed("merge --quiet"), 0, "nothing is merged");
    assert_eq!(w.sb.executed("refs/pull/"), 0, "there is no pull request to fetch");
    assert_eq!(w.sb.executed("+refs/heads/feat/pay:refs/remotes/origin/feat/pay"), 1);
    assert_eq!(w.sb.started("verify prepare"), 1, "one copy, and none of the base");
    assert_eq!(w.sb.started("codex exec"), 1, "one tester, no triage and no repair");
    assert_eq!(w.sb.state(|s| s.recordings), 0, "no video");
    assert_eq!(w.ctx.db.run(1).unwrap().unwrap().base, "b".repeat(40), "judged against the commit the branch left the base at");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_quick_check_tests_the_pushed_commit_alone_and_once() {
    let w = branch_check(|s| s.first = Some(compare_only_pr_verdict())).await;
    assert_tested_once_alone(&w);
    let run = w.ctx.db.run(1).unwrap().unwrap();
    assert_eq!((run.status.as_str(), run.outcome.as_deref()), ("done", Some("PASS")), "{:?}", run.error);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_quick_check_reports_a_gap_of_the_copy_instead_of_repairing_it() {
    let w = branch_check(|s| s.gap = true).await;
    assert_tested_once_alone(&w);
    assert_eq!(w.ctx.db.run(1).unwrap().unwrap().outcome.as_deref(), Some("BLOCKED"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_quick_check_excuses_no_failure_it_did_not_see_on_the_base() {
    let w = branch_check(|s| s.claim = Some(true)).await;
    assert_tested_once_alone(&w);
    assert_eq!(w.ctx.db.run(1).unwrap().unwrap().outcome.as_deref(), Some("FAIL"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_quick_check_never_judges_another_commit() {
    let w = branch_check(|s| s.stale_branch = true).await;
    assert_eq!(w.sb.started("codex exec"), 0);
    let run = w.ctx.db.run(1).unwrap().unwrap();
    assert_ne!(run.outcome.as_deref(), Some("PASS"));
    assert!(run.error.unwrap_or_default().contains("could not check feat/pay out"), "the run says why");
}
