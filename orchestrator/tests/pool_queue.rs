//! Several sandbox providers: each user's jobs go to their provider, each provider runs its own number
//! of jobs at once, and a full one holds up nobody on another.

mod core_fake;

use std::sync::Arc;
use std::time::{Duration, Instant};

use core_fake::Fake;
use gespann_orchestrator::config::Config;
use gespann_orchestrator::db::{now, Db, SlotCleanup};
use gespann_orchestrator::sandbox::pool::{Pool, Provider};
use gespann_orchestrator::sandbox::Platform;
use gespann_orchestrator::ui::Ui;
use gespann_orchestrator::{worker, Ctx, Locks};

const SECRET: &str = "a-session-secret-of-at-least-32-characters";

/// A UI that takes every request and never answers: each job stays at its first UI call, so it keeps
/// its place on its provider for as long as the test looks.
async fn silent_ui() -> String {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((s, _)) = l.accept().await {
            held.push(s);
        }
    });
    base
}

fn provider(sb: Arc<Fake>, jobs: u32, logins: &[&str], default: bool) -> Provider {
    Provider { spec: "fake".into(), platform: Platform::Linux, sb, parallel: worker::Parallel { jobs, why: "test".into() }, logins: logins.iter().map(|s| s.to_string()).collect(), default }
}

/// A user with `projects` projects, each with a queued setup (one setup per project runs at a time).
fn user_with_setups(db: &Db, id: i64, login: &str, projects: i64) {
    db.with(|c| {
        c.execute("insert into users (id, github_id, login, created) values (?, ?, ?, ?)", rusqlite::params![id, id, login, now()])?;
        for n in 0..projects {
            c.execute(
                "insert into projects (owner_id, installation_id, repo, repo_id, default_branch, created) values (?, 9, ?, ?, 'main', ?)",
                rusqlite::params![id, format!("{login}/r{n}"), id * 100 + n, now()],
            )?;
            let p = c.last_insert_rowid();
            c.execute("insert into jobs (project_id, kind, status, created) values (?, 'setup', 'queued', ?)", rusqlite::params![p, now()])?;
        }
        Ok(())
    })
    .unwrap();
}

fn running_of(db: &Db, owner: i64) -> i64 {
    db.with(|c| c.query_row("select count(*) from jobs j join projects p on p.id = j.project_id where j.status = 'running' and p.owner_id = ?", [owner], |r| r.get(0))).unwrap()
}

async fn settle(db: &Db, want: &[(i64, i64)]) {
    let start = Instant::now();
    loop {
        let got: Vec<(i64, i64)> = want.iter().map(|(o, _)| (*o, running_of(db, *o))).collect();
        if got == want || start.elapsed() > Duration::from_secs(8) {
            assert_eq!(got, want, "running jobs per owner");
            // And it stays there: nothing more starts.
            tokio::time::sleep(Duration::from_secs(3)).await;
            let after: Vec<(i64, i64)> = want.iter().map(|(o, _)| (*o, running_of(db, *o))).collect();
            assert_eq!(after, want, "running jobs per owner, a few passes later");
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[tokio::test]
async fn each_provider_runs_its_own_number_and_a_full_one_holds_up_no_one_else() {
    let ui = silent_ui().await;
    let db = Db::memory().unwrap();
    // tobi is on the CI server (room for 1), everyone else on the sandbox service (room for 3).
    user_with_setups(&db, 1, "Tobi", 3);
    user_with_setups(&db, 2, "acme", 2);
    user_with_setups(&db, 3, "globex", 2);
    let (ci, service) = (Arc::new(Fake::default()), Arc::new(Fake::default()));
    let pool = Pool::new(vec![provider(ci, 1, &["tobi"], false), provider(service, 3, &[], true)]);
    let cfg = Config { session_secret: SECRET.into(), ..Default::default() };
    let ctx = Arc::new(Ctx { db: db.clone(), pool, ui: Ui::new(&ui, SECRET), cfg, locks: Locks::default(), refresh_backoff: Default::default() });
    let stop = tokio_util::sync::CancellationToken::new();
    let task = tokio::spawn(worker::run(ctx.clone(), "me".into(), stop.clone()));

    // tobi's provider is full after one; acme and globex share the service's 3, oldest jobs first.
    settle(&db, &[(1, 1), (2, 2), (3, 1)]).await;

    let state: serde_json::Value = serde_json::from_str(&db.setting("orchestrator").unwrap().unwrap()).unwrap();
    assert_eq!(state["parallel"].as_u64(), Some(3), "the default provider's number at the top, as Settings read it before");
    let providers = state["providers"].as_array().unwrap();
    assert_eq!(providers.len(), 2);
    assert_eq!((providers[0]["parallel"].as_u64(), providers[0]["logins"][0].as_str(), providers[0]["default"].as_bool()), (Some(1), Some("tobi"), Some(false)));
    assert_eq!((providers[1]["parallel"].as_u64(), providers[1]["default"].as_bool()), (Some(3), Some(true)));

    stop.cancel();
    tokio::time::timeout(Duration::from_secs(5), task).await.expect("drains").unwrap().unwrap();
}

#[tokio::test]
async fn without_a_default_provider_only_named_users_get_sandboxes() {
    let ui = silent_ui().await;
    let db = Db::memory().unwrap();
    user_with_setups(&db, 1, "tobi", 2);
    user_with_setups(&db, 2, "acme", 2);
    let pool = Pool::new(vec![provider(Arc::new(Fake::default()), 5, &["tobi"], false)]);
    let cfg = Config { session_secret: SECRET.into(), ..Default::default() };
    let ctx = Arc::new(Ctx { db: db.clone(), pool, ui: Ui::new(&ui, SECRET), cfg, locks: Locks::default(), refresh_backoff: Default::default() });
    let stop = tokio_util::sync::CancellationToken::new();
    let task = tokio::spawn(worker::run(ctx.clone(), "me".into(), stop.clone()));

    settle(&db, &[(1, 2), (2, 0)]).await;

    stop.cancel();
    tokio::time::timeout(Duration::from_secs(5), task).await.expect("drains").unwrap().unwrap();
}

#[tokio::test]
async fn a_long_queue_for_a_full_provider_hides_no_job_of_another() {
    let ui = silent_ui().await;
    let db = Db::memory().unwrap();
    // More waiting jobs for the full CI server than the worker reads in one page, then one customer job.
    user_with_setups(&db, 1, "tobi", 600);
    user_with_setups(&db, 2, "acme", 1);
    let pool = Pool::new(vec![provider(Arc::new(Fake::default()), 1, &["tobi"], false), provider(Arc::new(Fake::default()), 3, &[], true)]);
    let cfg = Config { session_secret: SECRET.into(), ..Default::default() };
    let ctx = Arc::new(Ctx { db: db.clone(), pool, ui: Ui::new(&ui, SECRET), cfg, locks: Locks::default(), refresh_backoff: Default::default() });
    let stop = tokio_util::sync::CancellationToken::new();
    let task = tokio::spawn(worker::run(ctx.clone(), "me".into(), stop.clone()));

    settle(&db, &[(1, 1), (2, 1)]).await;

    stop.cancel();
    tokio::time::timeout(Duration::from_secs(5), task).await.expect("drains").unwrap().unwrap();
}

#[tokio::test]
async fn a_second_worker_cannot_take_over_while_the_first_still_holds_the_queue() {
    let ui = silent_ui().await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("db.sqlite");
    let db = file_db(&path);
    user_with_setups(&db, 1, "owner", 2);
    db.claim_job(1, "paused").unwrap();
    db.with(|c| c.execute("update jobs set heartbeat = '2000-01-01T00:00:00.000Z' where id = 1", [])).unwrap();
    // Model a paused process: its heartbeat is stale, but the OS still holds its lock.
    let first = std::fs::File::create(dir.path().join("db.sqlite.orchestrator.lock")).unwrap();
    first.try_lock().unwrap();

    let pool = Pool::single(Arc::new(Fake::default()), worker::Parallel { jobs: 1, why: "test".into() });
    let cfg = Config { session_secret: SECRET.into(), ..Default::default() };
    let ctx = Arc::new(Ctx { db: db.clone(), pool, ui: Ui::new(&ui, SECRET), cfg, locks: Locks::default(), refresh_backoff: Default::default() });
    let stop = tokio_util::sync::CancellationToken::new();
    let task = tokio::spawn(worker::run(ctx, "replacement".into(), stop.clone()));

    tokio::time::sleep(Duration::from_millis(200)).await;
    let during_pause = db.job(1).unwrap().unwrap().owner;
    drop(first);
    tokio::time::timeout(Duration::from_secs(5), async {
        while db.job(1).unwrap().unwrap().owner.as_deref() != Some("replacement") {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }).await.expect("takes over when the original worker exits");
    stop.cancel();
    task.await.unwrap().unwrap();
    assert_eq!(during_pause.as_deref(), Some("paused"));
    assert_eq!(db.job(2).unwrap().unwrap().status, "queued");
}

#[tokio::test]
async fn recovering_jobs_obey_the_provider_cap() {
    let ui = silent_ui().await;
    let db = Db::memory().unwrap();
    user_with_setups(&db, 1, "owner", 3);
    db.claim_job(1, "old").unwrap();
    db.claim_job(2, "old").unwrap();
    db.release_leases("old").unwrap();
    let pool = Pool::single(Arc::new(Fake::default()), worker::Parallel { jobs: 1, why: "test".into() });
    let cfg = Config { session_secret: SECRET.into(), ..Default::default() };
    let ctx = Arc::new(Ctx { db: db.clone(), pool, ui: Ui::new(&ui, SECRET), cfg, locks: Locks::default(), refresh_backoff: Default::default() });
    let stop = tokio_util::sync::CancellationToken::new();
    let task = tokio::spawn(worker::run(ctx, "me".into(), stop.clone()));
    tokio::time::timeout(Duration::from_secs(5), async {
        while db.job(1).unwrap().unwrap().owner.as_deref() != Some("me") {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }).await.expect("the first job resumes");
    let second = db.job(2).unwrap().unwrap();
    stop.cancel();
    task.await.unwrap().unwrap();
    assert_eq!((second.owner, second.restarts), (None, 0));
    assert_eq!(db.job(3).unwrap().unwrap().status, "queued");
}

#[tokio::test]
async fn a_recent_orphan_reserves_only_one_provider_slot() {
    let ui = silent_ui().await;
    let db = Db::memory().unwrap();
    user_with_setups(&db, 1, "previous", 1);
    user_with_setups(&db, 2, "waiting", 3);
    db.claim_job(1, "old").unwrap();
    let pool = Pool::single(Arc::new(Fake::default()), worker::Parallel { jobs: 3, why: "test".into() });
    let cfg = Config { session_secret: SECRET.into(), ..Default::default() };
    let ctx = Arc::new(Ctx { db: db.clone(), pool, ui: Ui::new(&ui, SECRET), cfg, locks: Locks::default(), refresh_backoff: Default::default() });
    let stop = tokio_util::sync::CancellationToken::new();
    let task = tokio::spawn(worker::run(ctx, "replacement".into(), stop.clone()));

    // Before the old lease expires, both free slots fill and the third new job waits.
    settle(&db, &[(1, 1), (2, 2)]).await;
    assert_eq!(db.job(1).unwrap().unwrap().owner.as_deref(), Some("old"));

    stop.cancel();
    task.await.unwrap().unwrap();
}

fn running_on(db: &Db, platform: &str) -> i64 {
    db.with(|c| c.query_row("select count(*) from jobs j join projects p on p.id = j.project_id where j.status = 'running' and p.platform = ?", [platform], |r| r.get(0))).unwrap()
}

#[tokio::test]
async fn macos_projects_go_to_the_macos_provider_and_wait_without_one() {
    let ui = silent_ui().await;
    let db = Db::memory().unwrap();
    // acme has two web projects and three iOS apps; the Mac pool has room for one.
    user_with_setups(&db, 1, "acme", 5);
    db.with(|c| c.execute("update projects set platform = 'macos' where id > 2", [])).unwrap();
    let mac = Provider { platform: Platform::Macos, ..provider(Arc::new(Fake::default()), 1, &[], true) };
    let pool = Pool::new(vec![provider(Arc::new(Fake::default()), 5, &[], true), mac]);
    let cfg = Config { session_secret: SECRET.into(), ..Default::default() };
    let ctx = Arc::new(Ctx { db: db.clone(), pool, ui: Ui::new(&ui, SECRET), cfg, locks: Locks::default(), refresh_backoff: Default::default() });
    let stop = tokio_util::sync::CancellationToken::new();
    let task = tokio::spawn(worker::run(ctx.clone(), "me".into(), stop.clone()));

    // Both web projects on Linux, one iOS app on the Mac; the other two wait for it, not for Linux's room.
    settle(&db, &[(1, 3)]).await;
    assert_eq!((running_on(&db, "linux"), running_on(&db, "macos")), (2, 1));
    let state: serde_json::Value = serde_json::from_str(&db.setting("orchestrator").unwrap().unwrap()).unwrap();
    assert_eq!(state["parallel"].as_u64(), Some(5), "the top number stays Linux's");
    assert_eq!(state["providers"][1]["platform"].as_str(), Some("macos"));
    stop.cancel();
    tokio::time::timeout(Duration::from_secs(5), task).await.expect("drains").unwrap().unwrap();

    // An instance without Mac sandboxes runs the web projects and leaves the iOS apps queued.
    let db = Db::memory().unwrap();
    user_with_setups(&db, 1, "acme", 5);
    db.with(|c| c.execute("update projects set platform = 'macos' where id > 2", [])).unwrap();
    let pool = Pool::new(vec![provider(Arc::new(Fake::default()), 5, &[], true)]);
    let cfg = Config { session_secret: SECRET.into(), ..Default::default() };
    let ctx = Arc::new(Ctx { db: db.clone(), pool, ui: Ui::new(&ui, SECRET), cfg, locks: Locks::default(), refresh_backoff: Default::default() });
    let stop = tokio_util::sync::CancellationToken::new();
    let task = tokio::spawn(worker::run(ctx.clone(), "me".into(), stop.clone()));
    settle(&db, &[(1, 2)]).await;
    assert_eq!(running_on(&db, "macos"), 0);
    stop.cancel();
    tokio::time::timeout(Duration::from_secs(5), task).await.expect("drains").unwrap().unwrap();
}

#[tokio::test]
async fn an_offline_provider_does_not_hold_the_healthy_queue_and_can_recover() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn remote(ready: Arc<AtomicBool>) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let ready = ready.clone();
                tokio::spawn(async move {
                    let mut buf = [0; 4096];
                    if socket.read(&mut buf).await.is_err() {
                        return;
                    }
                    if !ready.load(Ordering::Relaxed) {
                        let _ = socket.write_all(b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                        return;
                    }
                    let body = r#"{"kind":"fixture","home":"/home/fixture","maxJobs":1}"#;
                    let response = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });
        url
    }

    let mac_ready = Arc::new(AtomicBool::new(false));
    let mac = remote(mac_ready.clone()).await;
    let linux = remote(Arc::new(AtomicBool::new(true))).await;
    let dir = tempfile::tempdir().unwrap();
    let cfg = Config::from(|key| {
        Some(match key {
            "SANDBOX_PROVIDER" | "SANDBOX_PROVIDER_MACOS" => "remote".into(),
            "SANDBOX_REMOTE_URL" => linux.clone(),
            "MACOS_SANDBOX_REMOTE_URL" => mac.clone(),
            "SANDBOX_REMOTE_TOKEN" | "MACOS_SANDBOX_REMOTE_TOKEN" => "m".repeat(32),
            "DATA_DIR" => dir.path().display().to_string(),
            _ => return None,
        })
    }).unwrap();

    let pool = Pool::from_config(&cfg);
    let db = Db::memory().unwrap();
    user_with_setups(&db, 1, "owner", 2);
    db.with(|c| c.execute("update projects set platform = 'macos' where id = 2", [])).unwrap();
    let ui = silent_ui().await;
    let ctx = Arc::new(Ctx { db: db.clone(), pool, ui: Ui::new(&ui, SECRET), cfg, locks: Locks::default(), refresh_backoff: Default::default() });
    let stop = tokio_util::sync::CancellationToken::new();
    let task = tokio::spawn(worker::run(ctx, "me".into(), stop.clone()));
    tokio::time::timeout(Duration::from_secs(5), async {
        while running_on(&db, "linux") == 0 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }).await.expect("Linux starts before the Mac provider answers");
    assert_eq!(running_on(&db, "macos"), 0);
    mac_ready.store(true, Ordering::Relaxed);
    tokio::time::timeout(Duration::from_secs(20), async {
        while running_on(&db, "macos") == 0 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }).await.expect("macOS starts after reconnecting, without a restart");
    stop.cancel();
    task.await.unwrap().unwrap();
}


fn file_db(path: &std::path::Path) -> Db {
    let seed = Db::memory().unwrap();
    let schema: Vec<String> = seed.with(|c| {
        c.prepare("select sql from sqlite_master where type = 'table' and sql is not null and name not like 'sqlite_%'")?
            .query_map([], |r| r.get(0))?.collect()
    }).unwrap();
    let connection = rusqlite::Connection::open(path).unwrap();
    for sql in schema {
        connection.execute_batch(&sql).unwrap();
    }
    drop(connection);
    Db::open(path.to_str().unwrap()).unwrap()
}

async fn start_with_stub(
    dir: &tempfile::TempDir,
    provider: &str,
    script: &str,
) -> (Db, tokio::process::Child) {
    use std::os::unix::fs::PermissionsExt;
    let bin_dir = dir.path().join("bin");
    std::fs::create_dir(&bin_dir).unwrap();
    let bin = bin_dir.join(provider);
    std::fs::write(&bin, format!("#!/bin/sh\n{script}")).unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700)).unwrap();
    let db = file_db(&dir.path().join("gespann.sqlite"));
    user_with_setups(&db, 1, "owner", 4);
    let log = std::fs::File::create(dir.path().join("orchestrator.log")).unwrap();
    let child = tokio::process::Command::new(env!("CARGO_BIN_EXE_gespann-orchestrator"))
        .current_dir(dir.path())
        .env_clear()
        .env("PATH", format!("{}:/usr/bin:/bin", bin_dir.display()))
        .env("DATA_DIR", dir.path())
        .env("HEALTH_PORT", "0")
        .env("UI_URL", silent_ui().await)
        .env("SANDBOX_PROVIDER", provider)
        .env("SANDBOX_IMAGE", "fixture")
        .env("SSH_HOST", "fixture")
        .env("SANDBOX_TRUSTED_OWNER", "owner")
        .stdout(log)
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    (db, child)
}

async fn wait_for_running(db: &Db, jobs: i64, deadline: Duration) {
    tokio::time::timeout(deadline, async {
        while running_of(db, 1) != jobs {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }).await.unwrap_or_else(|_| panic!("expected {jobs} running jobs, got {}", running_of(db, 1)));
}

#[tokio::test]
async fn slow_small_docker_host_stays_at_one_job() {
    slow_docker_host("4 8589934592", 1).await;
}

#[tokio::test]
async fn slow_large_docker_host_grows_after_the_size_is_known() {
    slow_docker_host("16 34359738368", 4).await;
}

async fn slow_docker_host(reported_size: &str, measured_jobs: i64) {
    let dir = tempfile::tempdir().unwrap();
    let (db, mut child) = start_with_stub(&dir, "docker", &format!(r#"
case "$1" in
    version) echo 27 ;;
    info)
        while [ ! -f release-info ]; do sleep 0.1; done
        echo '{reported_size}'
        ;;
    *) exit 1 ;;
esac
"#)).await;
    let initial = tokio::time::timeout(Duration::from_secs(13), async {
        while running_of(&db, 1) == 0 {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        running_of(&db, 1)
    }).await;
    // Allow another scheduler tick with the capacity query still blocked.
    tokio::time::sleep(Duration::from_secs(2)).await;
    let before_release = running_of(&db, 1);
    // Release even on failure so the test stub can finish.
    std::fs::write(dir.path().join("release-info"), "").unwrap();
    initial.expect("starts while docker info is still blocked");
    assert_eq!(before_release, 1, "only one job can start before the size is known");
    wait_for_running(&db, measured_jobs, Duration::from_secs(6)).await;
    if measured_jobs == 1 {
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert_eq!(running_of(&db, 1), 1);
    }
    child.kill().await.unwrap();
}

#[tokio::test]
async fn a_reachable_ssh_host_with_a_failed_capacity_script_runs_two_jobs() {
    let dir = tempfile::tempdir().unwrap();
    let (db, mut child) = start_with_stub(&dir, "ssh", r#"
for arg in "$@"; do
    case "$arg" in ControlPath=*/%C) control=${arg#ControlPath=}; rmdir "${control%/%C}" 2>/dev/null ;; esac
    last="$arg"
done
case "$last" in
    "bash -c 'true'") exit 0 ;;
    *) echo "could not read memory size" >&2; exit 1 ;;
esac
"#).await;
    wait_for_running(&db, 2, Duration::from_secs(8)).await;
    child.kill().await.unwrap();
}

#[tokio::test]
async fn an_unavailable_provider_backs_off_after_the_first_retry() {
    let dir = tempfile::tempdir().unwrap();
    let (db, mut child) = start_with_stub(&dir, "docker", r#"
echo probe >> attempts
echo 'engine unavailable' >&2
exit 1
"#).await;
    let attempts = || std::fs::read_to_string(dir.path().join("attempts")).unwrap_or_default().lines().count();
    tokio::time::timeout(Duration::from_secs(15), async {
        while attempts() < 2 {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }).await.expect("retries the unreachable provider");
    tokio::time::sleep(Duration::from_secs(6)).await;
    child.kill().await.unwrap();
    assert_eq!(attempts(), 2, "the second retry waits longer than five seconds");
    assert_eq!(running_of(&db, 1), 0);
    let log = std::fs::read_to_string(dir.path().join("orchestrator.log")).unwrap();
    assert_eq!(log.matches("engine unavailable").count(), 1, "{log}");
}

#[tokio::test]
async fn a_reassigned_login_does_not_inherit_a_shared_sandbox() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = Config::from(|key| Some(match key {
        "DATA_DIR" => dir.path().to_str().unwrap(),
        "SANDBOX_PROVIDER" => "ssh",
        "SSH_HOST" => "ci@example.test",
        "SANDBOX_TRUSTED_OWNER" => "alice",
        "MAX_PARALLEL_JOBS" => "1",
        _ => return None,
    }.into())).unwrap();
    let db = Db::memory().unwrap();
    user_with_setups(&db, 1, "alice", 1);
    let pool = Pool::from_config(&cfg);
    let ctx = Ctx { db, pool, ui: Ui::new("http://127.0.0.1", SECRET), cfg, locks: Locks::default(), refresh_backoff: Default::default() };
    assert!(ctx.pool.index_for_owner(&ctx.cfg, &ctx.db, 1, Platform::Linux).unwrap().is_some());
    ctx.db.with(|c| c.execute("update users set login = 'renamed' where id = 1", [])).unwrap();
    user_with_setups(&ctx.db, 2, "alice", 0);
    assert!(ctx.pool.index_for_owner(&ctx.cfg, &ctx.db, 2, Platform::Linux).unwrap().is_none());
    assert!(ctx.sign_in_sandboxes(2).is_err());
}

async fn cleanup_remote(healthy: bool, info_delay: Duration) -> (String, Arc<std::sync::Mutex<Vec<String>>>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let stops = Arc::new(std::sync::Mutex::new(Vec::new()));
    let recorded = stops.clone();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let stops = recorded.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                let head_end = loop {
                    let n = socket.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break i + 4;
                    }
                };
                let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
                let len = head
                    .lines()
                    .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
                    .unwrap_or(0);
                while buf.len() < head_end + len {
                    let n = socket.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                }
                let first = head.lines().next().unwrap_or("");
                let mut parts = first.split(' ');
                let method = parts.next().unwrap_or("");
                let path = parts.next().unwrap_or("");
                let (status, body) = if method == "GET" && path == "/info" {
                    if !info_delay.is_zero() {
                        tokio::time::sleep(info_delay).await;
                    }
                    if healthy {
                        ("200 OK", r#"{"kind":"fixture","home":"/home/fixture","maxJobs":1}"#)
                    } else {
                        ("500 Internal Server Error", "")
                    }
                } else if method == "POST" {
                    if let Some(id) = path.strip_prefix("/sandboxes/").and_then(|rest| rest.strip_suffix("/stop")) {
                        stops.lock().unwrap().push(id.to_string());
                        ("200 OK", "{}")
                    } else {
                        ("404 Not Found", r#"{"error":"not found"}"#)
                    }
                } else {
                    ("404 Not Found", r#"{"error":"not found"}"#)
                };
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(response.as_bytes()).await;
            });
        }
    });
    (url, stops)
}

fn seed_quarantined_slot(db: &Db, project_id: i64, platform: &str, sandbox_id: &str, provider: &str) {
    db.with(|c| {
        c.execute(
            "insert or ignore into users (id, github_id, login, created) values (1, 1, 'owner', ?)",
            [now()],
        )?;
        c.execute(
            "insert into projects (id, owner_id, installation_id, repo, repo_id, default_branch, platform, created)
             values (?, 1, 9, ?, ?, 'main', ?, ?)",
            rusqlite::params![project_id, format!("owner/r{project_id}"), 100 + project_id, platform, now()],
        )?;
        Ok(())
    })
    .unwrap();
    let done = db.enqueue(project_id, "suggest", None).unwrap();
    db.end_job(done, "done", None).unwrap();
    let slot = db.add_slot(project_id, sandbox_id, done).unwrap();
    db.quarantine_slot(&SlotCleanup {
        scope: None,
        slot_id: slot.id,
        sandbox_id: slot.sandbox_id,
        provider: provider.into(),
        remove: false,
        teardown: None,
    })
    .unwrap();
}

#[tokio::test]
async fn sandbox_cleanup_runs_when_delayed_provider_connects() {
    let (linux, stops) = cleanup_remote(true, Duration::from_millis(200)).await;
    let dir = tempfile::tempdir().unwrap();
    let cfg = Config::from(|key| {
        Some(match key {
            "SANDBOX_PROVIDER" => "remote".into(),
            "SANDBOX_REMOTE_URL" => linux.clone(),
            "SANDBOX_REMOTE_TOKEN" => "r".repeat(32),
            "DATA_DIR" => dir.path().display().to_string(),
            _ => return None,
        })
    })
    .unwrap();
    let db = Db::memory().unwrap();
    seed_quarantined_slot(&db, 1, "linux", "sbx-held", "linux:remote");
    let ui = silent_ui().await;
    let ctx = Arc::new(Ctx {
        db: db.clone(),
        pool: Pool::from_config(&cfg),
        ui: Ui::new(&ui, SECRET),
        cfg,
        locks: Locks::default(),
        refresh_backoff: Default::default(),
    });
    let stop = tokio_util::sync::CancellationToken::new();
    let task = tokio::spawn(worker::run(ctx, "me".into(), stop.clone()));

    let result = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let remaining: i64 = db.with(|c| c.query_row("select count(*) from slot_cleanup", [], |r| r.get(0))).unwrap();
            if remaining == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;

    stop.cancel();
    task.await.unwrap().unwrap();
    result.expect("queued slot_cleanup finishes right after the delayed provider connects, well under 60s");
    assert_eq!(*stops.lock().unwrap(), vec!["sbx-held"]);
    assert_eq!(db.slots(1).unwrap()[0].job_id, None);
}

#[tokio::test]
async fn sandbox_cleanup_for_healthy_provider_does_not_wait_for_unreachable_provider() {
    let (linux, linux_stops) = cleanup_remote(true, Duration::from_millis(200)).await;
    let (macos, macos_stops) = cleanup_remote(false, Duration::ZERO).await;
    let dir = tempfile::tempdir().unwrap();
    let cfg = Config::from(|key| {
        Some(match key {
            "SANDBOX_PROVIDER" | "SANDBOX_PROVIDER_MACOS" => "remote".into(),
            "SANDBOX_REMOTE_URL" => linux.clone(),
            "MACOS_SANDBOX_REMOTE_URL" => macos.clone(),
            "SANDBOX_REMOTE_TOKEN" | "MACOS_SANDBOX_REMOTE_TOKEN" => "r".repeat(32),
            "DATA_DIR" => dir.path().display().to_string(),
            _ => return None,
        })
    })
    .unwrap();
    let db = Db::memory().unwrap();
    seed_quarantined_slot(&db, 1, "linux", "sbx-linux", "linux:remote");
    seed_quarantined_slot(&db, 2, "macos", "sbx-macos", "macos:remote");
    let ui = silent_ui().await;
    let ctx = Arc::new(Ctx {
        db: db.clone(),
        pool: Pool::from_config(&cfg),
        ui: Ui::new(&ui, SECRET),
        cfg,
        locks: Locks::default(),
        refresh_backoff: Default::default(),
    });
    let stop = tokio_util::sync::CancellationToken::new();
    let task = tokio::spawn(worker::run(ctx, "me".into(), stop.clone()));

    let result = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let remaining: i64 = db
                .with(|c| c.query_row("select count(*) from slot_cleanup where sandbox_id = 'sbx-linux'", [], |r| r.get(0)))
                .unwrap();
            if remaining == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;

    stop.cancel();
    task.await.unwrap().unwrap();
    result.expect("healthy provider cleanup finishes without waiting on the unreachable provider");
    assert_eq!(*linux_stops.lock().unwrap(), vec!["sbx-linux"]);
    assert!(macos_stops.lock().unwrap().is_empty());
    assert_eq!(db.slots(1).unwrap()[0].job_id, None);
    let macos_attempts: i64 = db
        .with(|c| c.query_row("select attempts from slot_cleanup where sandbox_id = 'sbx-macos'", [], |r| r.get(0)))
        .unwrap();
    assert_eq!(macos_attempts, 0, "unreachable provider stays deferred without burning retries");
}
