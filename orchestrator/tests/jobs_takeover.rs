//! A job picked up again by another orchestrator resumes where it was: with a fake sandbox provider
//! that records every call and a stub of the UI's internal API.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::Result;
use async_trait::async_trait;
use gespann_orchestrator::config::Config;
use gespann_orchestrator::db::{now, Db};
use gespann_orchestrator::sandbox::{CommandResult, CreateOpts, ProcState, ProcessStatus, Sandboxes};
use gespann_orchestrator::ui::Ui;
use gespann_orchestrator::{codex, jobs, Ctx, Locks};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const SECRET: &str = "test-session-secret-of-some-length-0123";
const TOKEN: &str = "0123456789abcdef01234567";
const SB: &str = "/sb/1";

#[derive(Default)]
struct State {
    next_pid: u64,
    /// Every background command: (pid, command).
    starts: Vec<(u64, String)>,
    kills: Vec<u64>,
    stops: usize,
    execs: Vec<String>,
    recordings: usize,
    files: HashMap<String, Vec<u8>>,
    /// The fake tester runs until this is set.
    tester_done: bool,
    /// Status polls of the tester's process.
    tester_polls: usize,
    /// Sandboxes made, and removed.
    creates: usize,
    removes: Vec<String>,
    /// The sandbox of each `exec`, in order.
    exec_ids: Vec<String>,
    /// The first test is blocked by a gap in the copy, so the run repairs it.
    gap: bool,
    /// The provider fails to delete sandboxes.
    fail_remove: bool,
    /// The test puts a failed check down to the base branch; on the base it fails the same way (true) or passes (false).
    claim: Option<bool>,
}

#[derive(Default)]
struct FakeSandboxes {
    s: Mutex<State>,
}

impl FakeSandboxes {
    fn state<T>(&self, f: impl FnOnce(&mut State) -> T) -> T {
        f(&mut self.s.lock().unwrap())
    }
    fn started(&self, needle: &str) -> usize {
        self.state(|s| s.starts.iter().filter(|(_, c)| c.contains(needle)).count())
    }
    fn executed(&self, needle: &str) -> usize {
        self.state(|s| s.execs.iter().filter(|c| c.contains(needle)).count())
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
    fn kind(&self) -> &str {
        "fake"
    }
    async fn create(&self, _opts: CreateOpts) -> Result<String> {
        self.state(|s| s.creates += 1);
        Ok(SB.into())
    }
    async fn exists(&self, _id: &str) -> Result<bool> {
        Ok(true)
    }
    fn home(&self, id: &str) -> String {
        id.into()
    }
    async fn ensure_running(&self, _id: &str) -> Result<()> {
        Ok(())
    }
    async fn keep_alive(&self, _id: &str) -> Result<()> {
        Ok(())
    }
    async fn stop(&self, _id: &str) -> Result<()> {
        self.state(|s| s.stops += 1);
        Ok(())
    }
    async fn remove(&self, id: &str) -> Result<()> {
        if self.state(|s| s.fail_remove) {
            anyhow::bail!("the provider did not answer");
        }
        self.state(|s| s.removes.push(id.into()));
        Ok(())
    }
    async fn exec(&self, id: &str, command: &str, _timeout: u64) -> Result<CommandResult> {
        self.state(|s| {
            s.execs.push(command.into());
            s.exec_ids.push(id.into());
        });
        Ok(if command.contains("gespann verify recipe") {
            ok("{\"ok\":true,\"timeout\":30,\"prompt\":null}\n")
        } else if command.contains("curl -s -o /dev/null") {
            ok("200")
        } else if command.contains("test -f") && command.contains("state.json") {
            CommandResult { exit_code: Some(1), ..ok("") }
        } else if command.contains("rev-parse --verify") {
            // main moved on since GitHub's base commit of the PR.
            ok(&format!("{}\n", "d".repeat(40)))
        } else if command.contains("rev-parse HEAD") {
            ok(&format!("{}\n", "c".repeat(40)))
        } else {
            ok("")
        })
    }
    async fn start(&self, _id: &str, command: &str) -> Result<u64> {
        Ok(self.state(|s| {
            s.next_pid += 1;
            s.starts.push((s.next_pid, command.into()));
            s.next_pid
        }))
    }
    async fn status(&self, _id: &str, pid: u64, _tail: usize) -> Result<ProcessStatus> {
        self.state(|s| {
            let exited = |stdout: &str| ProcessStatus { state: ProcState::Exited, exit_code: Some(0), stdout: stdout.into(), stderr: String::new() };
            let command = s.starts.iter().find(|(p, _)| *p == pid).map(|(_, c)| c.clone()).unwrap_or_default();
            Ok(if is_tester(&command) {
                s.tester_polls += 1;
                if s.tester_done {
                    exited("")
                } else {
                    ProcessStatus { state: ProcState::Running, exit_code: None, stdout: String::new(), stderr: String::new() }
                }
            } else if command.contains("verify prepare") {
                exited("copy coming up\n{\"ok\":true,\"url\":\"http://127.0.0.1:4000/\",\"run\":\"r\"}\n")
            } else if command.contains("verify finish") {
                exited("{\"outcome\":\"PASS\",\"teardownErrors\":[]}\n")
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
            return Ok(Some(serde_json::json!({ "judged": judged, "outcome": "PASS" }).to_string()));
        }
        Ok(self.state(|s| s.files.get(path).map(|b| String::from_utf8_lossy(b).into_owned())))
    }
    async fn write_file(&self, _id: &str, path: &str, content: &[u8]) -> Result<()> {
        self.state(|s| s.files.insert(path.into(), content.to_vec()));
        Ok(())
    }
    async fn download(&self, _id: &str, _path: &str) -> Result<Vec<u8>> {
        Ok(b"tgz".to_vec())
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
async fn ui_stub(refuse: Option<&'static str>) -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(vec![]));
    let log = seen.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else { return };
            let log = log.clone();
            tokio::spawn(async move {
                let mut buf = vec![];
                let mut chunk = [0u8; 4096];
                let head_end = loop {
                    let n = sock.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break i + 4;
                    }
                };
                let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
                let length = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0))).unwrap_or(0);
                while buf.len() < head_end + length {
                    let n = sock.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                }
                let path = head.split(' ').nth(1).unwrap_or("").to_string();
                log.lock().unwrap().push(path.clone());
                let body = if path.ends_with("/admit") {
                    serde_json::json!({ "refused": refuse }).to_string()
                } else if path.ends_with("/pull") {
                    r#"{"pull":{"state":"open","merged":false,"head":"h"}}"#.to_string()
                } else if path.ends_with("/await-checks") {
                    r#"{"step":"go"}"#.to_string()
                } else if path.ends_with("/git-token") {
                    r#"{"token":"ghs_test"}"#.to_string()
                } else if path.ends_with("/context") {
                    r##"{"prText":"# Title\n\nBody\n","issues":[],"issuesMd":"","unread":null}"##.to_string()
                } else {
                    "{}".to_string()
                };
                let res = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                let _ = sock.write_all(res.as_bytes()).await;
                let _ = sock.shutdown().await;
            });
        }
    });
    (url, seen)
}

struct World {
    ctx: Arc<Ctx>,
    sb: Arc<FakeSandboxes>,
    seen: Arc<Mutex<Vec<String>>>,
    _data: tempfile::TempDir,
}

async fn world(kind: &str, refuse: Option<&'static str>) -> World {
    let (url, seen) = ui_stub(refuse).await;
    let db = Db::memory().unwrap();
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
    let data = tempfile::tempdir().unwrap();
    let sb = Arc::new(FakeSandboxes::default());
    let cfg = Config { base_url: "https://gespann.test".into(), ui_url: url.clone(), data_dir: data.path().to_string_lossy().into(), session_secret: SECRET.into(), gespann_ref: "main".into(), ..Default::default() };
    let pool = gespann_orchestrator::sandbox::pool::Pool::single(sb.clone(), gespann_orchestrator::worker::Parallel { jobs: 1, why: "test".into() });
    let ctx = Arc::new(Ctx { db, pool, ui: Ui::new(&url, SECRET).with_patience(Duration::from_secs(5)), cfg, locks: Locks::default() });
    World { ctx, sb, seen, _data: data }
}

async fn until(what: &str, secs: u64, mut f: impl FnMut() -> bool) {
    let start = Instant::now();
    while !f() {
        assert!(start.elapsed() < Duration::from_secs(secs), "timed out waiting until {what}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn outbox_ended(w: &World) -> usize {
    w.ctx.db.outbox_due().unwrap().iter().filter(|o| o.kind == "ended" && o.payload.contains("\"jobId\":1")).count()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_run_taken_over_mid_test_attaches_to_its_tester_and_repeats_nothing() {
    let w = world("run", None).await;
    let job = w.ctx.db.job(1).unwrap().unwrap();
    let first = tokio::spawn(jobs::process(w.ctx.clone(), job));
    until("the tester runs", 60, || w.sb.started("codex exec") == 1).await;
    // The orchestrator stores the process right after it started; then it dies.
    tokio::time::sleep(Duration::from_millis(500)).await;
    first.abort();
    let _ = first.await;
    assert_eq!(w.sb.state(|s| s.stops), 0, "the sandbox keeps running while its tester works");

    // The next orchestrator takes the job over.
    w.ctx.db.with(|c| c.execute("update jobs set restarts = 1 where id = 1", [])).unwrap();
    let job = w.ctx.db.job(1).unwrap().unwrap();
    assert_eq!(job.status, "running");
    let polls = w.sb.state(|s| s.tester_polls);
    let second = tokio::spawn(jobs::process(w.ctx.clone(), job));
    until("the new orchestrator watches the tester", 60, || w.sb.state(|s| s.tester_polls) > polls).await;
    assert_eq!(w.sb.state(|s| s.stops), 0, "the takeover does not stop the sandbox under the tester");
    w.sb.state(|s| s.tester_done = true);
    tokio::time::timeout(Duration::from_secs(60), second).await.expect("the job ends once the tester exited").unwrap();

    let dir = format!("{SB}/gespann/runs/0123456789ab");
    assert_eq!(w.sb.started("codex exec"), 1, "the tester started once");
    assert_eq!(w.sb.state(|s| s.kills.clone()), Vec::<u64>::new(), "nothing was killed");
    assert_eq!(w.sb.started("verify prepare"), 1, "the copy came up once");
    assert_eq!(w.sb.started("verify finish"), 1, "finish ran once");
    assert_eq!(w.sb.started("npm prefix -g"), 1, "gespann was installed once");
    assert_eq!(w.sb.executed(&format!("rm -rf {dir} && mkdir")), 1, "the attempt's dir was made once");
    assert_eq!(w.sb.executed("merge --quiet"), 1, "the PR was merged into the checkout once");
    // No screen sizes: a size an earlier run left in the reused sandbox goes, so its screen is its own again.
    assert_eq!(w.sb.executed(&format!("rm -f '{SB}/.gespann-screen'")), 1, "the screen size was reset once");
    assert_eq!(w.sb.executed("gespann verify prompt tester"), 1, "the prompt was written once");
    assert_eq!(w.sb.state(|s| s.recordings), 1, "one recording");
    assert_eq!(w.sb.executed("gespann-replay"), 1, "the videos got the gespann intro and outro once");
    let order = |needle: &str| w.sb.state(|s| s.execs.iter().position(|c| c.contains(needle))).unwrap_or_else(|| panic!("no {needle}"));
    assert!(order("blackdetect") < order("gespann-replay"), "after the recording is finished, not before");
    let card = w.sb.state(|s| s.files.get(&format!("{dir}/work/replay-intro.png")).map(|f| f.starts_with(b"\x89PNG")));
    assert_eq!(card, Some(true), "the intro card was put in the sandbox");
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert_eq!(log.matches("installing gespann").count(), 1, "the log does not claim a second install: {log}");
    assert_eq!(log.matches("the tester finished").count(), 1);
    assert_eq!(log.matches("testing on main at dddddddddddd, newer than bbbbbbbbbbbb from GitHub").count(), 1, "{log}");
    assert_eq!(w.ctx.db.run(1).unwrap().unwrap().base, "d".repeat(40), "the run records the base it was tested on");
    assert_eq!(w.sb.started(&format!("--base {}", "d".repeat(40))), 2, "the copy and the verdict use main as it is now");
    assert_eq!(log.matches("picks the job up where it was").count(), 0, "this test takes over by hand, not through adopt_stale");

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
async fn a_run_superseded_while_no_orchestrator_watched_stops_its_tester_and_copy_on_takeover() {
    let w = world("run", None).await;
    let job = w.ctx.db.job(1).unwrap().unwrap();
    let first = tokio::spawn(jobs::process(w.ctx.clone(), job));
    until("the tester runs", 60, || w.sb.started("codex exec") == 1).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    first.abort();
    let _ = first.await;
    // A newer push supersedes the run while the orchestrator is down.
    w.ctx.db.with(|c| c.execute("update runs set status = 'cancelled' where id = 1", [])).unwrap();
    w.ctx.db.with(|c| c.execute("update jobs set restarts = 1 where id = 1", [])).unwrap();
    let tester = w.sb.state(|s| s.starts.iter().find(|(_, c)| c.contains("codex exec")).map(|(p, _)| *p)).unwrap();
    let job = w.ctx.db.job(1).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(60), jobs::process(w.ctx.clone(), job)).await.expect("ends");
    assert_eq!(w.sb.state(|s| s.kills.clone()), vec![tester], "the tester that still ran is stopped");
    assert_eq!(w.sb.started("--wait 0"), 1, "its copy is taken down");
    assert_eq!(w.sb.started("codex exec"), 1, "no second tester");
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "cancelled");
    assert_eq!(outbox_ended(&w), 1, "its sandbox time still counts");
    assert_eq!(w.seen.lock().unwrap().iter().filter(|p| p.ends_with("/report")).count(), 0, "the newer push's run reports");
    assert!(w.sb.executed("rm -f ~/.codex/auth.json") >= 1, "the cut-off tester's sign-in leaves the sandbox");
    assert!(w.ctx.db.step_get(1, "a1.signin.done").unwrap().is_some());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_job_the_server_module_refuses_fails_without_a_sandbox() {
    let w = world("setup", Some("the plan allows 2 jobs at once")).await;
    let job = w.ctx.db.job(1).unwrap().unwrap();
    jobs::process(w.ctx.clone(), job).await;
    let error: Option<String> = w.ctx.db.with(|c| c.query_row("select error from jobs where id = 1", [], |r| r.get(0))).unwrap();
    assert_eq!(error.as_deref(), Some("not started: the plan allows 2 jobs at once"));
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "failed");
    assert!(w.sb.state(|s| s.starts.is_empty() && s.execs.is_empty()), "no sandbox work");
    assert_eq!(outbox_ended(&w), 1);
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
    let job = w.ctx.db.job(1).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(60), jobs::process(w.ctx.clone(), job)).await.expect("the job ends");

    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "done", "{log}");
    assert_eq!(w.sb.state(|s| s.creates), 1, "a new sandbox, not the free one of the pool: {log}");
    assert!(w.sb.state(|s| s.exec_ids.iter().all(|id| id == SB)), "nothing ran in the pool's sandbox");
    assert!(log.contains("for this PR from a fork alone"), "{log}");
    assert!(w.sb.executed("base64 -d < project.tgz.b64") >= 1, "the project's recipe was copied in");
    // The repair ran and stayed in the run's sandbox.
    assert_eq!(w.sb.started("repair-prompt.txt"), 1, "the copy was repaired: {log}");
    assert!(log.contains("the copy is fixed for this run only"), "{log}");
    assert_eq!(w.sb.started("--pr 0 --head HEAD --base HEAD --fork"), 1, "the repair's recipe check hands out no key either");
    // Every Codex sign-in written into the fork run's sandbox lacked the refresh token.
    let codex: Vec<String> = w.sb.state(|s| s.files.iter().filter(|(k, _)| k.ends_with(".codex/auth.json")).map(|(_, v)| String::from_utf8_lossy(v).into_owned()).collect());
    assert!(codex.iter().all(|a| !a.contains(r#""refresh_token":"r0""#) && a.contains(r#""refresh_token":"""#)), "{codex:?}");
    assert!(w.sb.executed("rm -f ~/.codex/auth.json") >= 1);
    assert_eq!(w.sb.executed("tar -czf"), 0, "no recipe was packed for the project");
    let (recipe, version): (String, i64) = w.ctx.db.with(|c| c.query_row("select recipe, bundle from projects where id = 1", [], |r| Ok((r.get(0)?, r.get(1)?)))).unwrap();
    assert_eq!((recipe.as_str(), version), ("version: 1", 1), "the project's recipe and bundle are unchanged");
    assert_eq!(std::fs::read(&bundle).unwrap(), b"tgz");
    // No key, and prepare knows it is a fork.
    assert_eq!(w.sb.started("--fork --keys"), 2, "both attempts");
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
    let running = tokio::spawn(jobs::process(w.ctx.clone(), job));
    until("the tester runs", 60, || w.sb.started("codex exec") == 1).await;
    w.ctx.db.with(|c| c.execute("update runs set status = 'cancelled' where id = 1", [])).unwrap();
    tokio::time::timeout(Duration::from_secs(60), running).await.expect("the job ends").unwrap();
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "cancelled");
    assert_eq!(w.sb.state(|s| s.removes.clone()), vec!["/sb/left".to_string(), SB.to_string()], "the left-over one first, then this run's own");
    let left: i64 = w.ctx.db.with(|c| c.query_row("select count(*) from slots", [], |r| r.get(0))).unwrap();
    assert_eq!(left, 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_fork_sandbox_the_provider_fails_to_delete_stays_marked_and_is_deleted_by_the_next_job() {
    let w = world("run", None).await;
    w.sb.state(|s| {
        s.tester_done = true;
        s.fail_remove = true;
    });
    w.ctx.db.with(|c| c.execute("update runs set fork = 1 where id = 1", [])).unwrap();
    let job = w.ctx.db.job(1).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(60), jobs::process(w.ctx.clone(), job)).await.expect("the job ends");
    let log = w.ctx.db.job_log(1).unwrap().unwrap_or_default();
    assert!(log.contains("could not delete sandbox /sb/1 of this fork run yet"), "{log}");
    let fork_slots = || w.ctx.db.with(|c| c.query_row("select count(*) from slots where fork = 1", [], |r| r.get::<_, i64>(0))).unwrap();
    assert_eq!(fork_slots(), 1, "kept, so the delete is tried again");
    assert!(w.ctx.db.take_slot(1, 99).unwrap().is_none(), "and never handed to another job");
    assert!(!w.ctx.db.drop_slot_if(1, "/sb/other").unwrap(), "a record is only forgotten for the sandbox it names");

    // The project's next job (a branch run) deletes it first.
    w.sb.state(|s| s.fail_remove = false);
    w.ctx
        .db
        .with(|c| {
            c.execute("insert into runs (id, project_id, pr, head, base, base_ref, status, token, created) values (2, 1, 5, ?1, ?2, 'main', 'queued', 'abcdefabcdefabcdefabcdef', 'x')", [&"a".repeat(40), &"b".repeat(40)])?;
            c.execute("insert into jobs (id, project_id, kind, status, run_id, created, started) values (2, 1, 'run', 'running', 2, 'x', 'x')", [])
        })
        .unwrap();
    let job = w.ctx.db.job(2).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(60), jobs::process(w.ctx.clone(), job)).await.expect("the next job ends");
    assert_eq!(w.sb.state(|s| s.removes.first().cloned()), Some(SB.to_string()), "the left-over fork sandbox is deleted");
    assert_eq!(fork_slots(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_run_job_that_cannot_tell_whether_its_pr_comes_from_a_fork_fails_without_a_sandbox() {
    let w = world("run", None).await;
    // The run cannot be read: the job must not run as if it came from a branch.
    w.ctx.db.with(|c| c.execute_batch("alter table runs rename to runs_gone")).unwrap();
    let job = w.ctx.db.job(1).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(60), jobs::process(w.ctx.clone(), job)).await.expect("the job ends");
    let error: Option<String> = w.ctx.db.with(|c| c.query_row("select error from jobs where id = 1", [], |r| r.get(0))).unwrap();
    assert!(error.as_deref().unwrap_or("").contains("could not tell whether the run's pull request comes from a fork"), "{error:?}");
    assert_eq!(w.ctx.db.job(1).unwrap().unwrap().status, "failed");
    assert!(w.sb.state(|s| s.starts.is_empty() && s.execs.is_empty() && s.creates == 0), "no sandbox work");
}

fn verdict_of(w: &World) -> serde_json::Value {
    let raw: String = w.ctx.db.with(|c| c.query_row("select verdict from runs where id = 1", [], |r| r.get(0))).unwrap();
    serde_json::from_str(&raw).unwrap()
}

/// A failed check the tester put down to main runs on a copy of main without the PR; `same`: it fails there the same way.
async fn claimed_run(same: bool) -> World {
    let w = world("run", None).await;
    w.sb.state(|s| {
        s.claim = Some(same);
        s.tester_done = true;
    });
    let job = w.ctx.db.job(1).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(60), jobs::process(w.ctx.clone(), job)).await.expect("the job ends");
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
