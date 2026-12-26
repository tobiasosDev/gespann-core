//! End-to-end regression tests for bounded second project slot retention on hosted Linux remote
//! providers, immediate secondary stop, concurrent overflow cleanup, and safety invariants.

mod core_fake;

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Bytes;
use axum::http::{Method, StatusCode, Uri};
use axum::routing::any;
use axum::Router;
use gespann_orchestrator::config::Config;
use gespann_orchestrator::db::{now, Db, Job, SlotCleanup};
use gespann_orchestrator::jobs;
use gespann_orchestrator::sandbox::pool::{Pool, Provider};
use gespann_orchestrator::sandbox::remote::Remote;
use gespann_orchestrator::sandbox::Platform;
use gespann_orchestrator::ui::Ui;
use gespann_orchestrator::worker::Parallel;
use gespann_orchestrator::{Ctx, Locks};
use serde_json::{json, Value};

const SECRET: &str = "test-session-secret-of-some-length-0123";
const TOKEN: &str = "a-remote-token-of-at-least-32-characters";

#[derive(Default)]
struct RemoteState {
    retained_project_slots: Option<u32>,
    next_id: usize,
    next_pid: u64,
    live: HashSet<String>,
    created: Vec<(String, String)>,
    /// (sandbox_id, request_body) for every `POST /sandboxes/:id/stop`.
    stops: Vec<(String, Value)>,
    removed: Vec<String>,
    files: HashMap<(String, String), Vec<u8>>,
    /// Sandbox IDs whose run-file cleanup (`drop_proof` / `rm -rf`) fails.
    fail_drop_proof: HashSet<String>,
    /// Sandbox IDs whose first `POST /processes` for `suggest` drops the reply after recording.
    fail_unconfirmed_start: HashSet<String>,
    /// Optional barrier to hold jobs inside `suggest` so multiple extras finish concurrently.
    hold_agent: Option<Arc<tokio::sync::Barrier>>,
}

async fn start_remote(retained_project_slots: Option<u32>) -> (String, Arc<Mutex<RemoteState>>) {
    let state = Arc::new(Mutex::new(RemoteState { retained_project_slots, ..Default::default() }));
    let st = state.clone();
    let app = Router::new().fallback(any(move |method: Method, uri: Uri, bytes: Bytes| {
        let st = st.clone();
        async move {
            let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
            let hold = if method == Method::POST && uri.path().ends_with("/processes") && body["command"].as_str().unwrap_or("").contains("codex exec") {
                st.lock().unwrap().hold_agent.clone()
            } else {
                None
            };
            if let Some(barrier) = hold {
                barrier.wait().await;
            }
            let file_path = reqwest::Url::parse(&format!("http://x{uri}")).ok()
                .and_then(|u| u.query_pairs().find(|(k, _)| k == "path").map(|(_, v)| v.into_owned()))
                .unwrap_or_default();
            let (code, reply) = handle_remote(&st, method.as_str(), uri.path(), &file_path, &body);
            (StatusCode::from_u16(code).unwrap(), [("content-type", "application/json")], reply)
        }
    }));
    (core_fake::serve(app).await, state)
}

fn handle_remote(state: &Arc<Mutex<RemoteState>>, method: &str, path: &str, file_path: &str, body: &Value) -> (u16, Vec<u8>) {
    let mut st = state.lock().unwrap();
    let j = |v: Value| (200u16, v.to_string().into_bytes());
    if method == "GET" && path == "/info" {
        let mut info = json!({
            "kind": "cloud",
            "home": "/home/user",
            "maxJobs": 16,
            "pollSeconds": 0,
        });
        if let Some(n) = st.retained_project_slots {
            info["retainedProjectSlots"] = json!(n);
        }
        return j(info);
    }
    if method == "POST" && path == "/sandboxes" {
        st.next_id += 1;
        let name = body["name"].as_str().unwrap_or("gespann").to_string();
        let id = if name.starts_with("gespann-fork-") {
            format!("sbx-fork-{}", st.next_id)
        } else {
            format!("sbx-{}", st.next_id)
        };
        st.live.insert(id.clone());
        st.created.push((id.clone(), name));
        return j(json!({ "id": id }));
    }
    let Some(rest) = path.strip_prefix("/sandboxes/") else {
        return (404, br#"{"error":"not found"}"#.to_vec());
    };
    let (id, sub) = rest.split_once('/').map(|(a, b)| (a, Some(b))).unwrap_or((rest, None));
    match (method, sub) {
        ("GET", None) => {
            if st.live.contains(id) {
                j(json!({ "state": "running" }))
            } else {
                (404, br#"{"error":"not found"}"#.to_vec())
            }
        }
        ("DELETE", None) => {
            st.live.remove(id);
            st.removed.push(id.to_string());
            j(json!({}))
        }
        ("POST", Some("running" | "keep-alive" | "recording")) | ("DELETE", Some("recording")) => j(json!({})),
        ("POST", Some("stop")) => {
            st.stops.push((id.to_string(), body.clone()));
            j(json!({}))
        }
        ("PUT", Some("file")) => {
            use base64::Engine;
            let file = body["path"].as_str().unwrap_or("").to_string();
            let bytes = base64::engine::general_purpose::STANDARD.decode(body["base64"].as_str().unwrap_or("")).unwrap_or_default();
            st.files.insert((id.to_string(), file), bytes);
            j(json!({}))
        }
        ("GET", Some("file")) => {
            let file = file_path.to_string();
            if file.ends_with("suggested-checks.md") {
                return j(json!({ "content": "- Check the home page\n" }));
            }
            if file.ends_with("/work/result.json") || file.ends_with("result.json") {
                let judged = json!({
                    "verdict": { "verdict": "PASS", "summary": "ok", "checks": [], "proof": [] },
                    "outcome": "PASS",
                    "problems": []
                });
                return j(json!({ "content": json!({ "judged": judged, "outcome": "PASS" }).to_string() }));
            }
            match st.files.get(&(id.to_string(), file)) {
                Some(bytes) => j(json!({ "content": String::from_utf8_lossy(bytes) })),
                None => (404, br#"{"error":"no file"}"#.to_vec()),
            }
        }
        ("POST", Some("exec")) => {
            let cmd = body["command"].as_str().unwrap_or("");
            if st.fail_drop_proof.contains(id) && cmd.contains("rm -rf -- \"$d/out\"") {
                return j(json!({ "exitCode": 1, "stdout": "", "stderr": "permission denied", "timedOut": false }));
            }
            if cmd.contains("gespann verify recipe") {
                return j(json!({ "exitCode": 0, "stdout": "{\"ok\":true,\"timeout\":25,\"notes\":[]}\n", "stderr": "", "timedOut": false }));
            }
            if cmd.contains("rev-parse") {
                return j(json!({ "exitCode": 0, "stdout": "abc1234\n", "stderr": "", "timedOut": false }));
            }
            j(json!({ "exitCode": 0, "stdout": "", "stderr": "", "timedOut": false }))
        }
        ("POST", Some("processes")) => {
            let cmd = body["command"].as_str().unwrap_or("");
            if st.fail_unconfirmed_start.contains(id) && cmd.contains("codex exec") {
                return (502, br#"{"error":"ambiguous upstream failure"}"#.to_vec());
            }
            st.next_pid += 1;
            let pid = st.next_pid;
            j(json!({ "pid": pid }))
        }
        ("GET", Some(p)) if p.starts_with("processes/") => {
            j(json!({ "state": "exited", "exitCode": 0, "stdout": "{\"ok\":true,\"url\":\"http://127.0.0.1:3000/\",\"run\":\"000000000000\"}\n", "stderr": "" }))
        }
        ("DELETE", Some(p)) if p.starts_with("processes/") => j(json!({})),
        _ => (404, br#"{"error":"unknown"}"#.to_vec()),
    }
}

async fn ui_stub() -> String {
    let app = Router::new().fallback(any(|uri: Uri| async move {
        let path = uri.path();
        if path == "/internal/git-token/revoke" {
            return (StatusCode::NO_CONTENT, [("content-type", "application/json")], "");
        }
        let (status, body) = if path.ends_with("/admit") {
            (StatusCode::OK, r#"{"refused":null}"#)
        } else if path.ends_with("/pull") {
            (StatusCode::OK, r#"{"pull":{"state":"open","merged":false,"head":"h"}}"#)
        } else if path.ends_with("/await-checks") {
            (StatusCode::OK, r#"{"step":"go"}"#)
        } else if path.ends_with("/ci-decision") {
            (StatusCode::NOT_FOUND, "{}")
        } else if path.ends_with("/git-token") {
            (StatusCode::OK, r#"{"token":"ghs_test"}"#)
        } else if path.contains("/access-policy") {
            (StatusCode::OK, r#"{"pr":{"access":[],"grant":[],"uses":[],"instruction":""},"base":{"access":[],"grant":[],"uses":[],"instruction":""}}"#)
        } else if path.ends_with("/context") {
            (StatusCode::OK, r#"{"prText":"Title","issues":[],"issuesMd":"","unread":null,"accessFormat":2}"#)
        } else {
            (StatusCode::OK, "{}")
        };
        (status, [("content-type", "application/json")], body)
    }));
    core_fake::serve(app).await
}

struct Harness {
    ctx: Arc<Ctx>,
    remote: Arc<Mutex<RemoteState>>,
    _dir: tempfile::TempDir,
}

async fn setup_harness(platform: Platform, retained_project_slots: Option<u32>) -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let (remote_url, remote_state) = start_remote(retained_project_slots).await;
    let ui_url = ui_stub().await;
    let db = Db::memory().unwrap();
    let access = {
        use base64::Engine;
        let exp = (chrono::Utc::now() + chrono::Duration::days(5)).timestamp();
        format!("e30.{}.sig", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(json!({ "exp": exp }).to_string()))
    };
    let auth = json!({
        "last_refresh": chrono::Utc::now().to_rfc3339(),
        "tokens": { "access_token": access, "refresh_token": "r0", "id_token": "i", "account_id": "a" }
    })
    .to_string();
    let sealed_auth = gespann_orchestrator::codex::seal(SECRET, &auth);
    let plat = platform.as_str();
    db.with(|c| {
        c.execute(
            "insert into users (id, github_id, login, codex_state, codex_auth, created) values (1, 10, 'tobi', 'connected', ?, ?)",
            rusqlite::params![sealed_auth, now()],
        )?;
        c.execute(
            "insert into projects (id, owner_id, installation_id, repo, repo_id, default_branch, setup, recipe, bundle, platform, created)
             values (1, 1, 9, 'acme/app', 42, 'main', 'ready', 'version: 1\n', 1, ?, ?)",
            rusqlite::params![plat, now()],
        )?;
        Ok(())
    })
    .unwrap();
    std::fs::create_dir_all(dir.path().join("projects/1")).unwrap();
    std::fs::write(dir.path().join("projects/1/recipe-1.tgz"), b"tgz").unwrap();

    let sb = Arc::new(Remote::connect(&remote_url, TOKEN).await.unwrap().with_patience(Duration::from_secs(2)));
    let pool = Pool::new(vec![Provider {
        spec: "remote".into(),
        platform,
        sb,
        parallel: Parallel { jobs: 8, why: "test".into() },
        logins: vec![],
        default: true,
    }]);
    let mut cfg = Config {
        data_dir: dir.path().to_string_lossy().into_owned(),
        session_secret: SECRET.into(),
        sandbox_provider: "remote".into(),
        ..Default::default()
    };
    if platform == Platform::Macos {
        cfg.macos.provider = "remote".into();
        cfg.macos.remote.url = remote_url;
        cfg.macos.remote.token = TOKEN.into();
    } else {
        cfg.remote.url = remote_url;
        cfg.remote.token = TOKEN.into();
    }
    let ctx = Arc::new(Ctx {
        db,
        pool,
        ui: Ui::new(&ui_url, SECRET),
        cfg,
        locks: Locks::default(),
        refresh_backoff: Default::default(),
    });
    Harness { ctx, remote: remote_state, _dir: dir }
}

fn enqueue_claimed(db: &Db, kind: &str, run_id: Option<i64>) -> gespann_orchestrator::db::Job {
    let id = db.enqueue(1, kind, run_id).unwrap();
    assert!(db.claim_job(id, "worker").unwrap());
    db.job(id).unwrap().unwrap()
}

fn enqueue_claimed_run(db: &Db, pr: i64, fork: bool) -> gespann_orchestrator::db::Job {
    let run_id = db
        .with(|c| {
            c.execute(
                "insert into runs (project_id, pr, head, base, base_ref, status, token, created, fork)
                 values (1, ?, 'headsha', 'basesha', 'main', 'queued', 'tok', ?, ?)",
                rusqlite::params![pr, now(), fork as i64],
            )?;
            Ok(c.last_insert_rowid())
        })
        .unwrap();
    enqueue_claimed(db, "run", Some(run_id))
}

async fn run_job(h: &Harness, job: gespann_orchestrator::db::Job) {
    tokio::time::timeout(Duration::from_secs(15), jobs::process_with_poll(h.ctx.clone(), job, Duration::from_millis(5)))
        .await
        .expect("job finishes in time");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn parallel_burst_keeps_primary_warm_retains_stopped_secondary_reuses_it_and_deletes_third() {
    let h = setup_harness(Platform::Linux, Some(2)).await;

    // Job 1 creates primary sbx-1 and finishes: primary stays warm (empty stop body {}).
    let j1 = enqueue_claimed(&h.ctx.db, "suggest", None);
    run_job(&h, j1.clone()).await;
    assert_eq!(h.ctx.db.job(j1.id).unwrap().unwrap().status, "done");
    {
        let st = h.remote.lock().unwrap();
        assert!(st.removed.is_empty(), "primary stays");
        assert!(st.stops.iter().any(|(id, body)| id == "sbx-1" && *body == json!({})), "primary stop stays warm: {:?}", st.stops);
        assert!(!st.stops.iter().any(|(id, body)| id == "sbx-1" && body["immediate"] == true));
    }

    // Hold sbx-1 with a busy job, then run Job 2 -> creates sbx-2 (retained secondary).
    let holder1 = enqueue_claimed(&h.ctx.db, "suggest", None);
    assert_eq!(h.ctx.db.take_slot(1, holder1.id).unwrap().unwrap().sandbox_id, "sbx-1");

    let j2 = enqueue_claimed(&h.ctx.db, "suggest", None);
    run_job(&h, j2.clone()).await;
    assert_eq!(h.ctx.db.job(j2.id).unwrap().unwrap().status, "done");
    {
        let st = h.remote.lock().unwrap();
        assert!(st.removed.is_empty(), "secondary slot is retained, not deleted: {:?}", st.removed);
        let sbx2_stops: Vec<&Value> = st.stops.iter().filter(|(id, _)| id == "sbx-2").map(|(_, b)| b).collect();
        assert_eq!(sbx2_stops.len(), 1, "secondary slot was stopped exactly once");
        assert!(sbx2_stops.iter().all(|b| **b == json!({ "immediate": true })), "secondary slot stops immediately: {sbx2_stops:?}");
    }
    let log2 = h.ctx.db.job_log(j2.id).unwrap().unwrap();
    assert!(log2.contains("reused for parallel runs") && !log2.contains("deleted when the job ends"), "{log2}");
    let slots: Vec<String> = h.ctx.db.slots(1).unwrap().into_iter().map(|s| s.sandbox_id).collect();
    assert_eq!(slots, ["sbx-1", "sbx-2"]);

    // While sbx-1 is still busy, Job 3 arrives -> reuses sbx-2 without creating a 3rd sandbox!
    let creates_before = h.remote.lock().unwrap().created.len();
    let j3 = enqueue_claimed(&h.ctx.db, "suggest", None);
    run_job(&h, j3.clone()).await;
    assert_eq!(h.ctx.db.job(j3.id).unwrap().unwrap().status, "done");
    assert_eq!(h.remote.lock().unwrap().created.len(), creates_before, "reused retained secondary slot sbx-2");
    assert!(h.remote.lock().unwrap().removed.is_empty(), "secondary slot stays retained after reuse");

    // Hold sbx-2 as well, then Job 4 arrives -> creates 3rd slot sbx-3 (overflow) and deletes it when done.
    let holder2 = enqueue_claimed(&h.ctx.db, "suggest", None);
    assert_eq!(h.ctx.db.take_slot(1, holder2.id).unwrap().unwrap().sandbox_id, "sbx-2");
    let j4 = enqueue_claimed(&h.ctx.db, "suggest", None);
    run_job(&h, j4.clone()).await;
    assert_eq!(h.ctx.db.job(j4.id).unwrap().unwrap().status, "done");
    {
        let st = h.remote.lock().unwrap();
        assert_eq!(st.removed, vec!["sbx-3"], "3rd concurrent slot is deleted at job end");
        let sbx3_stops: Vec<&Value> = st.stops.iter().filter(|(id, _)| id == "sbx-3").map(|(_, b)| b).collect();
        assert!(sbx3_stops.iter().all(|b| **b == json!({ "immediate": true })), "overflow stops immediately: {sbx3_stops:?}");
    }
    let slots: Vec<String> = h.ctx.db.slots(1).unwrap().into_iter().map(|s| s.sandbox_id).collect();
    assert_eq!(slots, ["sbx-1", "sbx-2"], "project stays bounded at 2 pooled slots");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn several_concurrently_finishing_extras_retain_at_most_one_extra() {
    let h = setup_harness(Platform::Linux, Some(2)).await;

    // Seed and occupy primary sbx-1.
    let j1 = enqueue_claimed(&h.ctx.db, "suggest", None);
    run_job(&h, j1).await;
    let holder = enqueue_claimed(&h.ctx.db, "suggest", None);
    assert_eq!(h.ctx.db.take_slot(1, holder.id).unwrap().unwrap().sandbox_id, "sbx-1");

    // Three parallel extras start and release together at the same barrier.
    h.remote.lock().unwrap().hold_agent = Some(Arc::new(tokio::sync::Barrier::new(3)));
    let (j2, j3, j4) = (
        enqueue_claimed(&h.ctx.db, "suggest", None),
        enqueue_claimed(&h.ctx.db, "suggest", None),
        enqueue_claimed(&h.ctx.db, "suggest", None),
    );
    tokio::join!(run_job(&h, j2.clone()), run_job(&h, j3.clone()), run_job(&h, j4.clone()));
    for id in [j2.id, j3.id, j4.id] {
        assert_eq!(h.ctx.db.job(id).unwrap().unwrap().status, "done");
    }

    let kept: Vec<String> = h.ctx.db.slots(1).unwrap().into_iter().map(|s| s.sandbox_id).collect();
    assert_eq!(kept.len(), 2, "at most 2 pooled slots remain: {kept:?}");
    assert_eq!(kept[0], "sbx-1");
    let st = h.remote.lock().unwrap();
    assert_eq!(st.removed.len(), 2, "both overflow extras were deleted: {:?}", st.removed);
    assert!(!st.removed.contains(&kept[1]));
    let kept_extra_stops: Vec<&Value> = st.stops.iter().filter(|(id, _)| id == &kept[1]).map(|(_, b)| b).collect();
    assert!(kept_extra_stops.iter().all(|b| **b == json!({ "immediate": true })), "retained extra stopped immediately");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrently_finishing_extras_never_retain_a_dirty_secondary_or_exceed_two_slots() {
    let h = setup_harness(Platform::Linux, Some(2)).await;

    // Seed and occupy primary sbx-1.
    let j1 = enqueue_claimed(&h.ctx.db, "suggest", None);
    run_job(&h, j1).await;
    let holder = enqueue_claimed(&h.ctx.db, "suggest", None);
    assert_eq!(h.ctx.db.take_slot(1, holder.id).unwrap().unwrap().sandbox_id, "sbx-1");

    // Three concurrent PR runs finish together; sbx-2 fails private run-file cleanup (drop_proof).
    {
        let mut st = h.remote.lock().unwrap();
        st.fail_drop_proof.insert("sbx-2".into());
        st.hold_agent = Some(Arc::new(tokio::sync::Barrier::new(3)));
    }
    let (r2, r3, r4) = (
        enqueue_claimed_run(&h.ctx.db, 201, false),
        enqueue_claimed_run(&h.ctx.db, 202, false),
        enqueue_claimed_run(&h.ctx.db, 203, false),
    );
    tokio::join!(run_job(&h, r2), run_job(&h, r3), run_job(&h, r4));

    let kept: Vec<String> = h.ctx.db.slots(1).unwrap().into_iter().map(|s| s.sandbox_id).collect();
    assert!(kept.len() <= 2 && kept[0] == "sbx-1", "at most one clean extra stays: {kept:?}");
    assert!(!kept.contains(&"sbx-2".to_string()), "dirty sbx-2 is never retained: {kept:?}");
    let st = h.remote.lock().unwrap();
    assert!(st.removed.contains(&"sbx-2".to_string()), "dirty sbx-2 is deleted: {:?}", st.removed);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn safety_invariants_retire_forks_unconfirmed_starts_dirty_secondaries_and_never_change_macos() {
    // 1. Fork PR never reuses retained primary/secondary and is deleted when done.
    let h = setup_harness(Platform::Linux, Some(2)).await;
    let j1 = enqueue_claimed(&h.ctx.db, "suggest", None);
    run_job(&h, j1).await;
    let holder = enqueue_claimed(&h.ctx.db, "suggest", None);
    assert_eq!(h.ctx.db.take_slot(1, holder.id).unwrap().unwrap().sandbox_id, "sbx-1");
    let j2 = enqueue_claimed(&h.ctx.db, "suggest", None);
    run_job(&h, j2).await;
    // Both sbx-1 (busy) and sbx-2 (free) exist; fork PR must NOT take sbx-2!
    let fork_job = enqueue_claimed_run(&h.ctx.db, 99, true);
    run_job(&h, fork_job.clone()).await;
    {
        let st = h.remote.lock().unwrap();
        assert!(st.created.iter().any(|(id, name)| id.starts_with("sbx-fork-") && name.starts_with("gespann-fork-")), "{:?}", st.created);
        assert!(st.removed.iter().any(|id| id.starts_with("sbx-fork-")), "fork sandbox is deleted: {:?}", st.removed);
        assert!(!st.removed.contains(&"sbx-2".to_string()));
    }
    let slots: Vec<String> = h.ctx.db.slots(1).unwrap().into_iter().map(|s| s.sandbox_id).collect();
    assert_eq!(slots, ["sbx-1", "sbx-2"]);

    // 2. Unconfirmed start on secondary slot retires & deletes sbx-2.
    h.remote.lock().unwrap().fail_unconfirmed_start.insert("sbx-2".into());
    let bad_start = enqueue_claimed(&h.ctx.db, "suggest", None);
    run_job(&h, bad_start.clone()).await;
    assert_eq!(h.ctx.db.job(bad_start.id).unwrap().unwrap().status, "failed");
    assert!(h.remote.lock().unwrap().removed.contains(&"sbx-2".to_string()), "unconfirmed start retires secondary");
    assert_eq!(h.ctx.db.slots(1).unwrap().iter().map(|s| s.sandbox_id.as_str()).collect::<Vec<_>>(), ["sbx-1"]);

    // 3. Dirty private run files (`drop_proof` failure) on a new secondary slot retires & deletes it.
    let next_id = format!("sbx-{}", h.remote.lock().unwrap().next_id + 1);
    h.remote.lock().unwrap().fail_drop_proof.insert(next_id.clone());
    let dirty_run = enqueue_claimed_run(&h.ctx.db, 100, false);
    run_job(&h, dirty_run.clone()).await;
    assert!(h.remote.lock().unwrap().removed.contains(&next_id), "dirty secondary {next_id} is deleted: {:?}", h.remote.lock().unwrap().removed);
    assert_eq!(h.ctx.db.slots(1).unwrap().iter().map(|s| s.sandbox_id.as_str()).collect::<Vec<_>>(), ["sbx-1"]);

    // 4. macOS remote advertising retainedProjectSlots: 2 STILL deletes the 2nd slot.
    let mac = setup_harness(Platform::Macos, Some(2)).await;
    let mj1 = enqueue_claimed(&mac.ctx.db, "suggest", None);
    run_job(&mac, mj1).await;
    let mhold = enqueue_claimed(&mac.ctx.db, "suggest", None);
    assert_eq!(mac.ctx.db.take_slot(1, mhold.id).unwrap().unwrap().sandbox_id, "sbx-1");
    let mj2 = enqueue_claimed(&mac.ctx.db, "suggest", None);
    run_job(&mac, mj2).await;
    assert_eq!(mac.remote.lock().unwrap().removed, vec!["sbx-2"], "macOS never retains a 2nd slot");
    assert_eq!(mac.ctx.db.slots(1).unwrap().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sweep_retry_stops_secondary_immediately_and_primary_warm() {
    let h = setup_harness(Platform::Linux, Some(2)).await;
    let done = h.ctx.db.enqueue(1, "suggest", None).unwrap();
    h.ctx.db.end_job(done, "done", None).unwrap();
    let s1 = h.ctx.db.add_slot(1, "sbx-1", done).unwrap();
    let s2 = h.ctx.db.add_slot(1, "sbx-2", done).unwrap();
    // Quarantine stop-only retries for both slots under the provider's cleanup key.
    let provider_key = h.ctx.pool.get(0).unwrap().key();
    for s in [&s1, &s2] {
        h.ctx.db.quarantine_slot(&SlotCleanup {
            scope: None,
            slot_id: s.id,
            sandbox_id: s.sandbox_id.clone(),
            provider: provider_key.clone(),
            remove: false,
            teardown: None,
        }).unwrap();
    }

    jobs::sweep_sandboxes(&h.ctx).await;

    let st = h.remote.lock().unwrap();
    assert!(st.stops.contains(&("sbx-1".into(), json!({}))), "primary stop retry stays warm: {:?}", st.stops);
    assert!(st.stops.contains(&("sbx-2".into(), json!({ "immediate": true }))), "secondary stop retry is immediate: {:?}", st.stops);
}

const WAITS: &str = "waiting up to 20 s for it";

/// A job of an older run of PR 5 still holds the project's warm sandbox, sbx-1.
async fn older_run_holds_primary(retained_project_slots: Option<u32>, run_status: &str) -> (Harness, Job) {
    let h = setup_harness(Platform::Linux, retained_project_slots).await;
    let seed = enqueue_claimed(&h.ctx.db, "suggest", None);
    run_job(&h, seed).await;
    let old = enqueue_claimed_run(&h.ctx.db, 5, false);
    assert_eq!(h.ctx.db.take_slot(1, old.id).unwrap().unwrap().sandbox_id, "sbx-1");
    h.ctx.db.with(|c| c.execute("update runs set status = ? where id = ?", rusqlite::params![run_status, old.run_id])).unwrap();
    (h, old)
}

/// Runs `job` to its end and calls `meanwhile` once its log says that it waits. Returns the job's status and log and
/// every sandbox created so far.
async fn run_replacing(h: &Harness, job: &Job, meanwhile: impl FnOnce(&Db)) -> (String, String, Vec<String>) {
    let db = &h.ctx.db;
    let running = tokio::spawn(jobs::process_with_poll(h.ctx.clone(), job.clone(), Duration::from_millis(5)));
    while !running.is_finished() && !db.job_log(job.id).unwrap().unwrap().contains(WAITS) {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    meanwhile(db);
    tokio::time::timeout(Duration::from_secs(60), running).await.expect("job finishes in time").unwrap();
    let created = h.remote.lock().unwrap().created.iter().map(|(id, _)| id.clone()).collect();
    (db.job(job.id).unwrap().unwrap().status, db.job_log(job.id).unwrap().unwrap(), created)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_push_reuses_the_sandbox_of_the_run_it_replaces() {
    let (h, old) = older_run_holds_primary(Some(2), "cancelled").await;
    let new = enqueue_claimed_run(&h.ctx.db, 5, false);
    let (status, log, created) = run_replacing(&h, &new, |db| db.finish_job(&old, "cancelled", None).unwrap()).await;
    assert_eq!(created, ["sbx-1"], "{log}");
    assert_eq!(status, "done", "{log}");
    assert_eq!(log.matches(WAITS).count(), 1, "one line explains the gap: {log}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_push_waits_for_a_reported_run_that_still_takes_before_pictures() {
    let (h, old) = older_run_holds_primary(Some(2), "done").await;
    let new = enqueue_claimed_run(&h.ctx.db, 5, false);
    let (status, log, created) = run_replacing(&h, &new, |db| db.finish_job(&old, "done", None).unwrap()).await;
    assert_eq!(created, ["sbx-1"], "{log}");
    assert_eq!(status, "done", "{log}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_push_takes_another_sandbox_when_the_replaced_run_does_not_free_its_own() {
    let (h, _old) = older_run_holds_primary(Some(2), "cancelled").await;
    let new = enqueue_claimed_run(&h.ctx.db, 5, false);
    let (status, log, created) = run_replacing(&h, &new, |_| {}).await;
    assert!(log.contains(WAITS), "{log}");
    assert_eq!(created, ["sbx-1", "sbx-2"], "{log}");
    assert_eq!(status, "done", "{log}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_push_cancelled_while_it_waits_takes_no_sandbox() {
    let (h, old) = older_run_holds_primary(Some(2), "cancelled").await;
    let new = enqueue_claimed_run(&h.ctx.db, 5, false);
    let (status, log, created) = run_replacing(&h, &new, |db| {
        db.with(|c| c.execute("update runs set status = 'cancelled' where id = ?", [new.run_id])).unwrap();
    }).await;
    assert_eq!(created, ["sbx-1"], "{log}");
    assert_eq!(status, "cancelled", "{log}");
    assert_eq!(h.ctx.db.slots(1).unwrap()[0].job_id, Some(old.id), "the older run keeps its sandbox");
}

/// Runs `job`, which must not wait, and compares every sandbox created so far.
async fn assert_does_not_wait(h: &Harness, job: &Job, created: [&str; 2]) {
    let (status, log, all) = run_replacing(h, job, |_| {}).await;
    assert!(!log.contains(WAITS), "{log}");
    assert_eq!(all, created, "{log}");
    assert_eq!(status, "done", "{log}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_run_of_another_pr_does_not_wait() {
    let (h, _old) = older_run_holds_primary(Some(2), "cancelled").await;
    let new = enqueue_claimed_run(&h.ctx.db, 6, false);
    assert_does_not_wait(&h, &new, ["sbx-1", "sbx-2"]).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_run_of_a_fork_pr_does_not_wait() {
    let (h, _old) = older_run_holds_primary(Some(2), "cancelled").await;
    let new = enqueue_claimed_run(&h.ctx.db, 5, true);
    assert_does_not_wait(&h, &new, ["sbx-1", "sbx-fork-2"]).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_push_does_not_wait_for_a_quarantined_sandbox() {
    let (h, _old) = older_run_holds_primary(Some(2), "cancelled").await;
    let slot = h.ctx.db.slots(1).unwrap().remove(0);
    let provider = h.ctx.pool.get(0).unwrap().key();
    h.ctx.db.quarantine_slot(&SlotCleanup { scope: None, slot_id: slot.id, sandbox_id: slot.sandbox_id, provider, remove: false, teardown: None }).unwrap();
    let new = enqueue_claimed_run(&h.ctx.db, 5, false);
    assert_does_not_wait(&h, &new, ["sbx-1", "sbx-2"]).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_push_does_not_wait_for_an_extra_sandbox_that_is_deleted_when_its_job_ends() {
    // This provider keeps one sandbox per project, and a run of another PR holds it.
    let (h, _other) = older_run_holds_primary(None, "running").await;
    let old = enqueue_claimed_run(&h.ctx.db, 7, false);
    h.ctx.db.add_slot(1, "sbx-extra", old.id).unwrap();
    let new = enqueue_claimed_run(&h.ctx.db, 7, false);
    assert_does_not_wait(&h, &new, ["sbx-1", "sbx-2"]).await;
}
