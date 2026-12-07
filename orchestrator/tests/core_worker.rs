//! The queue loop's parts that need no job steps: host size, takeover of a stale job, Codex sign-in,
//! outbox, `settings.orchestrator`, and the drain on shutdown. Also `with_codex` and `with_agent` around a Codex step.

mod core_fake;

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use core_fake::Fake;
use gespann_orchestrator::agent_auth::grok_access_only;
use gespann_orchestrator::codex::{give_back, open, seal, with_agent, with_codex, with_codex_for, Agent, Provider};
use gespann_orchestrator::config::{CodexApi, Config};
use gespann_orchestrator::db::{now, text, Db};
use gespann_orchestrator::journal::Journal;
use gespann_orchestrator::sandbox::pool::Pool;
use gespann_orchestrator::ui::Ui;
use gespann_orchestrator::{worker, Ctx, Locks};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const SECRET: &str = "a-session-secret-of-at-least-32-characters";

fn ctx(sb: Arc<Fake>, ui: &str, max_parallel: Option<u32>) -> Arc<Ctx> {
    let cfg = Config { session_secret: SECRET.into(), max_parallel, ..Default::default() };
    let pool = Pool::single(sb, worker::Parallel { jobs: max_parallel.unwrap_or(0), why: "test".into() });
    Arc::new(Ctx { db: Db::memory().unwrap(), pool, ui: Ui::new(ui, SECRET), cfg, locks: Locks::default(), refresh_backoff: Default::default() })
}

fn user(db: &Db) -> (i64, i64) {
    db.with(|c| {
        c.execute("insert into users (github_id, login, created) values (1, 't', ?)", [now()])?;
        let u = c.last_insert_rowid();
        c.execute("insert into projects (owner_id, installation_id, repo, repo_id, default_branch, created) values (?, 9, 'o/a', 1, 'main', ?)", rusqlite::params![u, now()])?;
        Ok((u, c.last_insert_rowid()))
    })
    .unwrap()
}

/// A UI that answers every request with `{}` and remembers the request lines.
async fn ui_server() -> (String, Arc<Mutex<Vec<String>>>) {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let seen2 = seen.clone();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            let mut buf = vec![0u8; 8192];
            let n = s.read(&mut buf).await.unwrap_or(0);
            let head = String::from_utf8_lossy(&buf[..n]).lines().next().unwrap_or("").to_string();
            seen2.lock().unwrap().push(head);
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}").await;
        }
    });
    (base, seen)
}

#[tokio::test]
async fn parallel_jobs_from_config_or_host() {
    let sb = Arc::new(Fake::default());
    let p = worker::parallel_jobs(Some(3), sb.as_ref()).await;
    assert_eq!((p.jobs, p.why.as_str()), (3, "MAX_PARALLEL_JOBS"));
    let p = worker::parallel_jobs(None, sb.as_ref()).await;
    assert_eq!((p.jobs, p.why.as_str()), (2, "default: the sandbox provider does not report its size"));
    *sb.capacity.lock().unwrap() = Some((16, 62.7));
    let p = worker::parallel_jobs(None, sb.as_ref()).await;
    assert_eq!((p.jobs, p.why.as_str()), (4, "16 CPUs and 63 GB on the sandbox host, 4 CPUs and 8 GB per job"));
    *sb.capacity.lock().unwrap() = Some((0, 8.0));
    let p = worker::parallel_jobs(None, sb.as_ref()).await;
    assert_eq!((p.jobs, p.why.as_str()), (2, "default: could not read the sandbox host's size (it reported 0 CPUs and 8 GB)"));
}

#[tokio::test]
async fn a_stale_job_of_another_instance_is_adopted() {
    let c = ctx(Arc::new(Fake::default()), "http://127.0.0.1:1", None);
    let (_, p) = user(&c.db);
    let j = c.db.enqueue(p, "run", None).unwrap();
    assert!(c.db.claim_job(j, "old-instance").unwrap());
    let before = |secs: i64| (chrono::Utc::now() - chrono::Duration::seconds(secs)).format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string();
    assert!(c.db.adopt_stale("new-instance", &before(worker::STALE_SECS)).unwrap().is_empty(), "the old one still beats");
    // The old instance died 61 s ago.
    c.db.with(|x| x.execute("update jobs set heartbeat = ? where id = ?", rusqlite::params![before(61), j])).unwrap();
    let got = c.db.adopt_stale("new-instance", &before(worker::STALE_SECS)).unwrap();
    assert_eq!(got.len(), 1);
    assert_eq!((got[0].id, got[0].owner.as_deref(), got[0].restarts), (j, Some("new-instance"), 1));
}

#[tokio::test]
async fn an_old_device_login_cannot_complete_after_disconnect_or_reconnect() {
    for (provider, state, progress, credential, path, auth, reconnect, finished) in [
        (Provider::Codex, "codex_state", "codex_login", "codex_auth", ".codex/auth.json", r#"{"tokens":{"account_id":"old"}}"#, false, true),
        (Provider::Copilot, "copilot_login_state", "copilot_login", "copilot_key", ".copilot/config.json", r#"{"authTokens":{"github.com":{"token":"old-token"}}}"#, true, true),
        (Provider::Grok, "grok_login_state", "grok_login", "grok_auth", ".grok/auth.json", "", true, false),
    ] {
        let sb = Arc::new(Fake::default());
        let c = ctx(sb.clone(), "http://127.0.0.1:1", None);
        let (u, _) = user(&c.db);
        let request = format!("{progress}_request");
        c.db.set_codex(u, &[(state, text("pending")), (&request, text("old-request"))]).unwrap();
        sb.set_file(&format!("/home/user/{path}"), auth);
        let db = c.db.clone();
        let task = tokio::spawn(async move {
            if provider == Provider::Codex {
                gespann_orchestrator::codex::run_login(&c, u).await
            } else {
                gespann_orchestrator::agent_auth::run_agent_login(&c, u, provider).await
            }
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            while sb.starts.load(Ordering::SeqCst) == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the old login command starts");
        // Disconnect, possibly followed immediately by a new login. The old command may already
        // have exited successfully by the time the next poll sees the change.
        use rusqlite::types::Value::Null;
        db.set_codex(u, &[(state, text("none")), (progress, Null), (&request, Null)]).unwrap();
        if reconnect {
            db.set_codex(u, &[(state, text("pending")), (&request, text("new-request"))]).unwrap();
        }
        sb.finished.store(finished, Ordering::SeqCst);
        tokio::time::timeout(Duration::from_secs(5), task).await.expect("the old sign-in stopped").unwrap().unwrap();
        let row: (String, bool, bool, Option<String>) = db.with(|conn| {
            conn.query_row(&format!("select {state}, {progress} is null, {credential} is null, {request} from users where id = ?"), [u], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        }).unwrap();
        let expected = if reconnect { ("pending", Some("new-request")) } else { ("none", None) };
        assert_eq!(row, (expected.0.into(), true, true, expected.1.map(str::to_string)), "{} left a stale sign-in result", provider.agent_name());
        assert_eq!(sb.removed.lock().unwrap().len(), 1);
        if !finished {
            assert_eq!(sb.killed.lock().unwrap().as_slice(), [100]);
        }
    }
}

#[tokio::test]
async fn the_worker_recovers_its_job_after_finish_rolls_back() {
    let (base, _) = ui_server().await;
    let c = ctx(Arc::new(Fake::default()), &base, Some(2));
    let (_, project) = user(&c.db);
    // This legacy job fails without touching a sandbox. Fail after its status update, so the
    // transaction rolls back and leaves a running lease even though the task returned.
    let job = c.db.enqueue(project, "login", None).unwrap();
    c.db.claim_job(job, "old").unwrap();
    c.db.release_leases("old").unwrap();
    c.db.with(|x| x.execute_batch(
        "create trigger fail_finish before insert on outbox begin select raise(abort, 'temporary write failure'); end;",
    )).unwrap();

    let stop = tokio_util::sync::CancellationToken::new();
    let task = tokio::spawn(worker::run(c.clone(), "me".into(), stop.clone()));
    tokio::time::timeout(Duration::from_secs(5), async {
        while !c.db.job_log(job).unwrap().unwrap().contains("Codex sign-in moved to Settings") {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }).await.expect("the job reached its failure path");
    assert_eq!(c.db.job(job).unwrap().unwrap().status, "running");
    c.db.with(|x| x.execute_batch("drop trigger fail_finish")).unwrap();
    let recovered = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let state = c.db.job(job).unwrap().unwrap();
            if state.status == "failed" {
                return state;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }).await;
    stop.cancel();
    task.await.unwrap().unwrap();
    let recovered = recovered.expect("the same worker should resume its stranded job");
    assert_eq!(recovered.owner, None);
    assert_eq!(recovered.restarts, 2);
}

#[tokio::test]
async fn the_loop_signs_in_delivers_the_outbox_and_publishes() {
    let sb = Arc::new(Fake::default());
    let (base, seen) = ui_server().await;
    let c = ctx(sb.clone(), &base, Some(2));
    let (u, _) = user(&c.db);
    // A Codex sign-in the UI started, and a job end the UI has not heard of yet.
    c.db.set_codex(u, &[("codex_state", text("pending")), ("codex_login_request", text("request-1"))]).unwrap();
    c.db.outbox_add("ended", r#"{"jobId":42}"#).unwrap();
    let auth = r#"{"tokens":{"account_id":"acc"},"last_refresh":"2026-11-26T08:00:00Z"}"#;
    sb.set_file("/home/user/.codex/auth.json", auth);
    *sb.output.lock().unwrap() = "Open https://auth.openai.com/codex/device and enter AB12-CD345".into();
    *sb.exec_output.lock().unwrap() = "Logged in using ChatGPT\n".into();
    sb.finished.store(true, Ordering::SeqCst);

    let stop = tokio_util::sync::CancellationToken::new();
    let task = tokio::spawn(worker::run(c.clone(), "me".into(), stop.clone()));
    let mut connected = false;
    for _ in 0..100 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        connected = c.db.codex_state(u).unwrap().as_deref() == Some("connected");
        if connected && c.db.outbox_due().unwrap().is_empty() {
            break;
        }
    }
    assert!(connected, "signed in");
    assert_eq!(open(SECRET, &c.db.codex_auth(u).unwrap().unwrap()).unwrap(), auth);
    assert_eq!(sb.started.lock().unwrap().as_slice(), ["codex login --device-auth 2>&1"]);
    assert_eq!(sb.removed.lock().unwrap().as_slice(), ["gespann-login-1-x1"], "the login sandbox is removed");
    assert!(seen.lock().unwrap().iter().any(|l| l.starts_with("POST /internal/jobs/42/ended ")));
    assert!(c.db.outbox_due().unwrap().is_empty());
    let state: serde_json::Value = serde_json::from_str(&c.db.setting("orchestrator").unwrap().unwrap()).unwrap();
    assert_eq!((state["kind"].as_str(), state["parallel"].as_u64(), state["instance"].as_str()), (Some("fake"), Some(2), Some("me")));
    // A setup was queued for the project that never had one.
    let setups: i64 = c.db.with(|x| x.query_row("select count(*) from jobs where kind = 'setup' and status = 'queued'", [], |r| r.get(0))).unwrap();
    assert_eq!(setups, 1);

    stop.cancel();
    tokio::time::timeout(Duration::from_secs(5), task).await.expect("drains").unwrap().unwrap();
}

#[tokio::test]
async fn with_codex_writes_once_and_ignores_the_sandbox_copy() {
    let sb = Arc::new(Fake::default());
    let c = ctx(sb.clone(), "http://127.0.0.1:1", None);
    let (u, _) = user(&c.db);
    let t = chrono::Utc::now();
    let first = codex_auth(t, t + chrono::Duration::days(5), "original");
    c.db.set_codex(u, &[("codex_state", text("connected")), ("codex_auth", text(seal(SECRET, &first)))]).unwrap();
    let j = Journal::new(c.db.clone(), 9);
    // Job tasks are spawned: `with_codex` has to be usable inside them.
    fn assert_send<T: Send>(_: T) {}
    assert_send(with_codex(&c, &j, "send", u, sb.as_ref(), "box", || async { Ok(()) }));
    let file = "/home/user/.codex/auth.json";
    let refreshed = codex_auth(t + chrono::Duration::seconds(5), t + chrono::Duration::days(6), "replacement");
    let got = with_codex(&c, &j, "a1.tester", u, sb.as_ref(), "box", || async {
        assert_eq!(sb.file(file).as_deref(), Some(gespann_orchestrator::codex::access_only(&first).unwrap().as_str()), "the sign-in is in the sandbox while the step runs");
        // Codex refreshed it in place.
        sb.set_file(file, &refreshed);
        Ok(7)
    })
    .await
    .unwrap();
    assert_eq!(got, 7);
    assert_eq!(open(SECRET, &c.db.codex_auth(u).unwrap().unwrap()).unwrap(), first, "kept the original");
    assert_eq!(sb.file(file), None, "removed after the step");
    assert_eq!(sb.writes.lock().unwrap().len(), 1);
    // A takeover runs the same code again: the sign-in is not written again.
    sb.set_file(file, &refreshed);
    with_codex(&c, &j, "a1.tester", u, sb.as_ref(), "box", || async { Ok(()) }).await.unwrap();
    assert_eq!(sb.writes.lock().unwrap().len(), 1);
    assert_eq!(sb.file(file).as_deref(), Some(refreshed.as_str()), "a finished step leaves the sign-in of the step running now alone");
    // Without a sign-in.
    c.db.set_codex(u, &[("codex_auth", rusqlite::types::Value::Null)]).unwrap();
    let err = with_codex(&c, &Journal::new(c.db.clone(), 10), "x", u, sb.as_ref(), "box", || async { Ok(()) }).await.unwrap_err();
    assert!(err.to_string().starts_with("Connect Codex in Settings first"));
}

#[tokio::test]
async fn with_agent_on_openrouter_puts_the_key_in_the_sandbox_only_while_the_step_runs() {
    let sb = Arc::new(Fake::default());
    let c = ctx(sb.clone(), "http://127.0.0.1:1", None);
    let (u, _) = user(&c.db);
    let agent = Agent { provider: Provider::Openrouter, model: Some("anthropic/claude-x".into()), context: None, auth: false };
    let j = Journal::new(c.db.clone(), 9);
    let err = with_agent(&c, &j, "a1.tester", u, sb.as_ref(), "box", &agent, || async { Ok(()) }).await.unwrap_err();
    assert!(err.to_string().starts_with("Add your OpenRouter key in Settings first"), "{err}");
    let none = Agent { model: None, ..agent.clone() };
    let err = with_agent(&c, &j, "a1.tester", u, sb.as_ref(), "box", &none, || async { Ok(()) }).await.unwrap_err();
    assert!(err.to_string().starts_with("Choose an OpenRouter model in Settings first"), "{err}");
    c.db.set_codex(u, &[("agent", text("openrouter")), ("openrouter_key", text(seal(SECRET, "sk-or-v1-secret")))]).unwrap();
    let file = "/home/user/.gespann-openrouter-key";
    let got = with_agent(&c, &j, "a1.tester", u, sb.as_ref(), "box", &agent, || async {
        assert_eq!(sb.file(file).as_deref(), Some("sk-or-v1-secret"), "the key is in the sandbox while the step runs");
        assert_eq!(sb.file("/home/user/.codex/auth.json"), None, "no Codex sign-in");
        Ok(7)
    })
    .await
    .unwrap();
    assert_eq!(got, 7);
    assert_eq!(sb.file(file), None, "removed after the step");
    assert!(sb.execs.lock().unwrap().iter().all(|e| !e.contains("sk-or-v1-secret")), "the key never appears in a command");
    // A takeover after the step finished replays it without writing the key again.
    let writes = sb.writes.lock().unwrap().len();
    with_agent(&c, &j, "a1.tester", u, sb.as_ref(), "box", &agent, || async { Ok(()) }).await.unwrap();
    assert_eq!(sb.writes.lock().unwrap().len(), writes);
    // A takeover while Codex still runs: its command deleted the key file at its start, and the key
    // is not written again for the process the takeover attaches to.
    let jt = Journal::new(c.db.clone(), 11);
    let _ = with_agent(&c, &jt, "a1.tester", u, sb.as_ref(), "box", &agent, || async { anyhow::bail!("orchestrator stopped") as anyhow::Result<()> }).await;
    let writes = sb.writes.lock().unwrap().len();
    with_agent(&c, &jt, "a1.tester", u, sb.as_ref(), "box", &agent, || async {
        assert_eq!(sb.file(file), None, "no key file while the attached Codex runs");
        Ok(())
    })
    .await
    .unwrap();
    assert_eq!(sb.writes.lock().unwrap().len(), writes, "not written again on a takeover");
    // A failed step removes the key too.
    let err = with_agent(&c, &Journal::new(c.db.clone(), 10), "x", u, sb.as_ref(), "box", &agent, || async { anyhow::bail!("codex failed") as anyhow::Result<()> }).await.unwrap_err();
    assert_eq!(err.to_string(), "codex failed");
    assert_eq!(sb.file(file), None);
}

#[tokio::test]
async fn with_agent_on_claude_copilot_or_grok_puts_that_key_in_the_sandbox_only_while_the_step_runs() {
    for (provider, agent, col, key, missing) in [
        (Provider::Claude, "claude", "claude_key", "sk-ant-oat01-secret", "Add your Anthropic API key or Claude token in Settings first"),
        (Provider::Copilot, "copilot", "copilot_key", "github_pat_secret", "Add your GitHub token for Copilot in Settings first"),
        (Provider::Grok, "grok", "grok_key", "xai-secret", "Add your xAI API key in Settings first"),
    ] {
        let sb = Arc::new(Fake::default());
        let c = ctx(sb.clone(), "http://127.0.0.1:1", None);
        let (u, _) = user(&c.db);
        // No model: the CLI's default model, which needs no choice in Settings.
        let a = Agent { provider, model: None, context: None, auth: false };
        let j = Journal::new(c.db.clone(), 9);
        // An OpenRouter key is not this agent's key.
        c.db.set_codex(u, &[("agent", text(agent)), ("openrouter_key", text(seal(SECRET, "sk-or-v1-other")))]).unwrap();
        let err = with_agent(&c, &j, "a1.tester", u, sb.as_ref(), "box", &a, || async { Ok(()) }).await.unwrap_err();
        assert!(err.to_string().starts_with(missing), "{agent}: {err}");
        c.db.set_codex(u, &[(col, text(seal(SECRET, key)))]).unwrap();
        let file = "/home/user/.gespann-agent-key";
        with_agent(&c, &j, "a1.tester", u, sb.as_ref(), "box", &a, || async {
            assert_eq!(sb.file(file).as_deref(), Some(key), "{agent}: the key is in the sandbox while the step starts");
            assert_eq!(sb.file("/home/user/.gespann-openrouter-key"), None);
            assert_eq!(sb.file("/home/user/.codex/auth.json"), None, "no Codex sign-in");
            Ok(())
        })
        .await
        .unwrap();
        assert_eq!(sb.file(file), None, "{agent}: removed after the step");
        assert!(sb.execs.lock().unwrap().iter().all(|e| !e.contains(key)), "{agent}: the key never appears in a command");
        // give_back (a cancelled run taken over mid-test) removes it too.
        sb.files.lock().unwrap().insert(file.to_string(), key.to_string());
        give_back(&c, &Journal::new(c.db.clone(), 12), sb.as_ref(), "box").await.unwrap();
        assert_eq!(sb.file(file), None, "{agent}: give_back removes the key");
    }
}

#[tokio::test]
async fn grok_signed_in_with_xai_gets_its_auth_json_only_while_the_step_runs() {
    let sb = Arc::new(Fake::default());
    let c = ctx(sb.clone(), "http://127.0.0.1:1", None);
    let (u, _) = user(&c.db);
    // Valid for 5 more hours: longer than any step, so no refresh at xAI.
    let at = |ms: i64| chrono::DateTime::from_timestamp_millis(ms).unwrap().to_rfc3339();
    let now = chrono::Utc::now().timestamp_millis();
    let auth = |created: i64, key: &str| serde_json::json!({ "https://auth.x.ai::c": { "key": key, "create_time": at(created), "expires_at": at(created + 5 * 3_600_000 + 60_000), "refresh_token": "r1", "email": "t@example.com", "user_id": "u-1", "oidc_client_id": "c" } }).to_string();
    let stored = auth(now, "a1");
    c.db.set_codex(u, &[("agent", text("grok")), ("grok_auth", text(seal(SECRET, &stored)))]).unwrap();
    let row = c.db.agent(u).unwrap().unwrap();
    assert!(row.auth, "signed in, no key: the sign-in runs Grok");
    let a = Agent { provider: Provider::Grok, model: None, context: None, auth: true };
    let file = "/home/user/.grok/auth.json";
    let refreshed = auth(now + 1000, "a2");
    with_agent(&c, &Journal::new(c.db.clone(), 9), "a1.tester", u, sb.as_ref(), "box", &a, || async {
        assert_eq!(sb.file(file).as_deref(), Some(grok_access_only(&stored).unwrap().as_str()), "the sign-in is in the sandbox while the step runs");
        assert_eq!(sb.file("/home/user/.gespann-agent-key"), None, "no key file");
        // Grok refreshed its sign-in during the step.
        sb.files.lock().unwrap().insert(file.to_string(), refreshed.clone());
        Ok(())
    })
    .await
    .unwrap();
    assert_eq!(sb.file(file), None, "removed after the step");
    assert_eq!(open(SECRET, &c.db.grok_auth(u).unwrap().unwrap()).unwrap(), stored, "the original is kept");
    assert!(sb.execs.lock().unwrap().iter().all(|e| !e.contains("a1") && !e.contains("r1")), "the sign-in never appears in a command");
    sb.set_file(file, &refreshed);
    give_back(&c, &Journal::new(c.db.clone(), 12), sb.as_ref(), "box").await.unwrap();
    assert_eq!(open(SECRET, &c.db.grok_auth(u).unwrap().unwrap()).unwrap(), stored);
    assert_eq!(sb.file(file), None);
    // An API key wins over the sign-in.
    c.db.set_codex(u, &[("grok_key", text(seal(SECRET, "xai-k")))]).unwrap();
    assert!(!c.db.agent(u).unwrap().unwrap().auth);
}

/// A JWT whose `exp` is `exp` (unsigned: gespann reads the claim, it does not verify).
fn jwt_exp(exp: chrono::DateTime<chrono::Utc>) -> String {
    use base64::Engine;
    format!("e30.{}.sig", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(serde_json::json!({ "exp": exp.timestamp(), "email":"fixture@example.invalid", "https://api.openai.com/auth":{"chatgpt_account_id":"acc-owner","chatgpt_plan_type":"plus"} }).to_string()))
}

/// A Codex sign-in refreshed at `at`, whose access token runs out at `exp`, with refresh token `refresh`.
fn codex_auth(at: chrono::DateTime<chrono::Utc>, exp: chrono::DateTime<chrono::Utc>, refresh: &str) -> String {
    serde_json::json!({ "OPENAI_API_KEY": null, "tokens": { "id_token": jwt_exp(exp), "access_token": jwt_exp(exp), "refresh_token": refresh, "account_id": "acc-owner" }, "last_refresh": at.to_rfc3339() }).to_string()
}

#[tokio::test]
async fn a_fork_run_gets_an_access_only_codex_sign_in_and_its_sandbox_file_is_never_read_back() {
    let sb = Arc::new(Fake::default());
    let c = ctx(sb.clone(), "http://127.0.0.1:1", None);
    let (u, _) = user(&c.db);
    let t0 = chrono::Utc::now();
    let stored = codex_auth(t0, t0 + chrono::Duration::days(3), "r0");
    c.db.set_codex(u, &[("codex_state", text("connected")), ("codex_auth", text(seal(SECRET, &stored)))]).unwrap();
    let file = "/home/user/.codex/auth.json";
    let handed_back = codex_auth(t0 + chrono::Duration::seconds(5), t0 + chrono::Duration::days(4), "r-swapped");
    with_codex(&c, &Journal::new(c.db.clone(), 9).with_fork(true), "a1.tester", u, sb.as_ref(), "box", || async {
        let inside: serde_json::Value = serde_json::from_str(&sb.file(file).unwrap()).unwrap();
        assert_eq!(inside["tokens"]["refresh_token"], "", "the refresh token is the empty string in a fork run's sandbox: {inside}");
        assert_eq!(inside["tokens"]["access_token"], serde_json::from_str::<serde_json::Value>(&stored).unwrap()["tokens"]["access_token"], "the access token lasts the run: no refresh first");
        assert_eq!(inside["tokens"]["account_id"], "acc-owner");
        sb.set_file(file, &handed_back);
        Ok(())
    })
    .await
    .unwrap();
    assert_eq!(open(SECRET, &c.db.codex_auth(u).unwrap().unwrap()).unwrap(), stored, "not kept");
    assert_eq!(sb.file(file), None, "deleted from the sandbox");
    assert!(!sb.reads.lock().unwrap().iter().any(|p| p == file), "a fork run's auth file is never read");
    assert!(sb.removed.lock().unwrap().is_empty(), "no refresh sandbox was needed");
    // give_back after a cancelled fork run reads nothing either.
    sb.set_file(file, &handed_back);
    give_back(&c, &Journal::new(c.db.clone(), 10).with_fork(true), sb.as_ref(), "box").await.unwrap();
    assert_eq!(open(SECRET, &c.db.codex_auth(u).unwrap().unwrap()).unwrap(), stored);
    assert!(!sb.reads.lock().unwrap().iter().any(|p| p == file));
    assert_eq!(sb.file(file), None);
    // A branch run has the same boundary.
    with_codex(&c, &Journal::new(c.db.clone(), 11), "a1.tester", u, sb.as_ref(), "box", || async {
        assert_eq!(sb.file(file).unwrap(), gespann_orchestrator::codex::access_only(&stored).unwrap());
        sb.set_file(file, &handed_back);
        Ok(())
    })
    .await
    .unwrap();
    assert_eq!(open(SECRET, &c.db.codex_auth(u).unwrap().unwrap()).unwrap(), stored);
}

/// Fixture for Codex's two app-server account messages. The real CLI is used by the Docker test below.
fn fixture_cli(access: &str) -> tempfile::TempDir {
    fixture_cli_mode(access, "ok")
}

/// The fixture CLI answering `mode`: "ok" renews, "revoked" answers that no account is signed in (as
/// Codex 0.172.0 does when OpenAI rejects the refresh token), "down" answers with an error (OpenAI
/// unreachable). Each renewal appends the refresh token it was given to `presented` in its folder.
fn fixture_cli_mode(access: &str, mode: &str) -> tempfile::TempDir {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("codex");
    let script = r#"#!/usr/bin/env python3
import json, os, sys, datetime, time
LOG = os.path.join(os.path.dirname(os.path.abspath(__file__)), "presented")
for line in sys.stdin:
    request = json.loads(line)
    if request["method"] == "initialize":
        print('{"id":1,"result":{}}', flush=True)
    if request["method"] == "account/read":
        assert request["params"]["refreshToken"]
        path = os.path.join(os.environ["CODEX_HOME"], "auth.json")
        with open(path) as f: auth = json.load(f)
        with open(LOG, "a") as f: f.write(auth["tokens"]["refresh_token"] + "\n")
        time.sleep(0.3)
        if "MODE_FIXTURE" == "revoked":
            print('{"id":2,"result":{"account":null,"requiresOpenaiAuth":true}}', flush=True)
            continue
        if "MODE_FIXTURE" == "down":
            print('{"id":2,"error":{"code":-32603,"message":"token endpoint answered 503"}}', flush=True)
            continue
        assert auth["tokens"]["refresh_token"] == "r0"
        auth["tokens"].update(access_token="ACCESS_FIXTURE", refresh_token="rotated")
        auth["last_refresh"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
        with open(path,"w") as f: json.dump(auth,f)
        print('{"id":2,"result":{}}', flush=True)
"#;
    std::fs::write(&path, script.replace("ACCESS_FIXTURE", access).replace("MODE_FIXTURE", mode)).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
    dir
}

/// The refresh tokens the fixture CLI in `cli` was given, in order.
fn presented(cli: &tempfile::TempDir) -> Vec<String> {
    std::fs::read_to_string(cli.path().join("presented")).unwrap_or_default().lines().map(str::to_string).collect()
}

#[tokio::test]
async fn refresh_is_outside_the_project_and_the_access_token_must_outlast_the_step() {
    for fork in [true, false] {
        for hours in [3, 100] {
            let sb = Arc::new(Fake::default());
            let mut c = ctx(sb.clone(), "http://127.0.0.1:1", None);
            let (u, _) = user(&c.db);
            let now = chrono::Utc::now();
            let old = codex_auth(now, now + chrono::Duration::minutes(20), "r0");
            c.db.set_codex(u, &[("codex_auth", text(seal(SECRET, &old)))]).unwrap();
            let access = jwt_exp(now + chrono::Duration::hours(hours));
            let cli = fixture_cli(&access);
            Arc::get_mut(&mut c).unwrap().cfg.codex_binary = Some(cli.path().join("codex").to_string_lossy().into_owned());
            let result = with_codex_for(&c, &Journal::new(c.db.clone(), 9).with_fork(fork), "tester", u, sb.as_ref(), "box", 80 * 3_600_000, "", || async {
                assert_eq!(hours, 100);
                let auth: serde_json::Value = serde_json::from_str(&sb.file("/home/user/.codex/auth.json").unwrap()).unwrap();
                assert_eq!(auth["tokens"]["access_token"], access);
                assert_eq!(auth["tokens"]["refresh_token"], "");
                Ok(())
            })
            .await;

            let stored = open(SECRET, &c.db.codex_auth(u).unwrap().unwrap()).unwrap();
            assert!(stored.contains("rotated"), "persist rotation even for a step too long to start");
            if hours == 100 {
                result.unwrap();
            } else {
                assert!(result.unwrap_err().to_string().contains("does not last this step"));
            }
        }
    }
}

#[tokio::test]
async fn nothing_outside_the_allowlist_of_a_sign_in_reaches_a_fork_sandbox() {
    let sb = Arc::new(Fake::default());
    let c = ctx(sb.clone(), "http://127.0.0.1:1", None);
    let (u, _) = user(&c.db);
    let now = chrono::Utc::now();
    // A sign-in that also carries an API key, an unknown field and an unknown token.
    let stored = serde_json::json!({ "auth_mode": "chatgpt", "OPENAI_API_KEY": "sk-proj-durable-secret", "x_future": "secret-1", "tokens": { "id_token": "i", "access_token": jwt_exp(now + chrono::Duration::days(3)), "refresh_token": "r-secret", "account_id": "acc", "x_token": "secret-2" }, "last_refresh": now.to_rfc3339() }).to_string();
    c.db.set_codex(u, &[("codex_state", text("connected")), ("codex_auth", text(seal(SECRET, &stored)))]).unwrap();
    let file = "/home/user/.codex/auth.json";
    with_codex(&c, &Journal::new(c.db.clone(), 9).with_fork(true), "a1.tester", u, sb.as_ref(), "box", || async {
        let inside: serde_json::Value = serde_json::from_str(&sb.file(file).unwrap()).unwrap();
        let mut keys: Vec<&String> = inside.as_object().unwrap().keys().collect();
        keys.sort();
        assert_eq!(keys, ["OPENAI_API_KEY", "auth_mode", "last_refresh", "tokens"]);
        assert!(inside["OPENAI_API_KEY"].is_null());
        let mut tokens: Vec<&String> = inside["tokens"].as_object().unwrap().keys().collect();
        tokens.sort();
        assert_eq!(tokens, ["access_token", "account_id", "id_token", "refresh_token"]);
        assert_eq!(inside["tokens"]["refresh_token"], "", "Codex 0.172.0 needs the key, as the empty string");
        let text = sb.file(file).unwrap();
        for secret in ["sk-proj-durable-secret", "secret-1", "secret-2", "r-secret"] {
            assert!(!text.contains(secret), "{secret} reached the sandbox: {text}");
        }
        Ok(())
    })
    .await
    .unwrap();
    // Grok: only the selected account's entry, only its access-token fields.
    let at = |ms: i64| chrono::DateTime::from_timestamp_millis(ms).unwrap().to_rfc3339();
    let ms = now.timestamp_millis();
    let grok = serde_json::json!({
        "https://auth.x.ai::c": { "key": "access-1", "auth_mode": "oidc", "create_time": at(ms), "expires_at": at(ms + 5 * 3_600_000 + 60_000), "refresh_token": "r-grok-secret", "email": "t@example.com", "user_id": "u-1", "oidc_client_id": "c", "x_extra": "secret-3", "team_id": "secret-5" },
        "https://auth.x.ai::other": { "key": "access-other-secret", "refresh_token": "r-other-secret", "user_id": "u-2" },
        "settings": { "token": "secret-4" }
    })
    .to_string();
    let copy = gespann_orchestrator::agent_auth::grok_access_only(&grok).unwrap();
    let v: serde_json::Value = serde_json::from_str(&copy).unwrap();
    assert_eq!(v.as_object().unwrap().keys().collect::<Vec<_>>(), ["https://auth.x.ai::c"]);
    let mut fields: Vec<&String> = v["https://auth.x.ai::c"].as_object().unwrap().keys().collect();
    fields.sort();
    assert_eq!(fields, ["auth_mode", "create_time", "email", "expires_at", "key", "oidc_client_id", "user_id"], "the access token and what Grok CLI 1.0.100 needs to read the file");
    for secret in ["r-grok-secret", "access-other-secret", "r-other-secret", "secret-3", "secret-4", "secret-5"] {
        assert!(!copy.contains(secret), "{secret} reached the sandbox: {copy}");
    }
}

#[tokio::test]
async fn a_refresh_sandbox_is_deleted_only_after_its_lease_with_the_provider_that_made_it() {
    let sb = Arc::new(Fake::default());
    let c = ctx(sb.clone(), "http://127.0.0.1:1", None);
    let now = chrono::Utc::now();
    let all = "9999-01-01T00:00:00.000Z";
    let refresh_box = "previous-version-refresh".to_string();
    c.db.doom_sandbox("linux:fake", &refresh_box, "old worker", "2000-01-01T00:00:00Z").unwrap();
    sb.fail_remove.store(true, Ordering::SeqCst);
    assert_eq!(c.db.doomed_sandboxes(all).unwrap(), vec![("linux:fake".to_string(), refresh_box.clone())], "listed with its provider, also across restarts (it is in the database)");
    gespann_orchestrator::codex::sweep_doomed(&c).await;
    assert_eq!(c.db.doomed_sandboxes(all).unwrap().len(), 1, "still failing: still listed");
    sb.fail_remove.store(false, Ordering::SeqCst);
    gespann_orchestrator::codex::sweep_doomed(&c).await;
    assert!(c.db.doomed_sandboxes(all).unwrap().is_empty(), "the refresh ended: the sweep deleted it");
    assert_eq!(sb.removed.lock().unwrap().clone(), vec![refresh_box]);

    // A refresh still running holds its sandbox: the sweep leaves it alone until the lease ends.
    let later = (now + chrono::Duration::minutes(15)).format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string();
    c.db.doom_sandbox("linux:fake", "busy-box", "codex refresh of user 1", &later).unwrap();
    gespann_orchestrator::codex::sweep_doomed(&c).await;
    assert!(!sb.removed.lock().unwrap().contains(&"busy-box".to_string()), "a leased sandbox is not deleted");
    c.db.end_doom_lease("linux:fake", "busy-box").unwrap();
    gespann_orchestrator::codex::sweep_doomed(&c).await;
    assert!(sb.removed.lock().unwrap().contains(&"busy-box".to_string()), "deleted once its refresh ended");
    // A provider the instance no longer has: not deleted by another one, and kept for later.
    c.db.doom_sandbox("linux:ssh", "elsewhere", "codex refresh of user 1", "2000-01-01T00:00:00.000Z").unwrap();
    gespann_orchestrator::codex::sweep_doomed(&c).await;
    assert!(!sb.removed.lock().unwrap().contains(&"elsewhere".to_string()));
    assert_eq!(c.db.doomed_sandboxes(all).unwrap(), vec![("linux:ssh".to_string(), "elsewhere".to_string())]);
}

#[tokio::test]
async fn after_a_takeover_a_fork_step_that_starts_afresh_gets_its_sign_in_checked_again_and_a_running_one_keeps_its_copy() {
    let sb = Arc::new(Fake::default());
    let mut c = ctx(sb.clone(), "http://127.0.0.1:1", None);
    let (u, _) = user(&c.db);
    let now = chrono::Utc::now();
    let file = "/home/user/.codex/auth.json";
    let first = codex_auth(now, now + chrono::Duration::days(3), "r0");
    c.db.set_codex(u, &[("codex_state", text("connected")), ("codex_auth", text(seal(SECRET, &first)))]).unwrap();
    let token = jwt_exp(now + chrono::Duration::days(10));
    let cli = fixture_cli(&token);
    Arc::get_mut(&mut c).unwrap().cfg.codex_binary = Some(cli.path().join("codex").to_string_lossy().into_owned());
    let stopped = || async { anyhow::bail!("the orchestrator stopped") as anyhow::Result<()> };
    let later = |exp_in: chrono::Duration| codex_auth(now, now + exp_in, "r0");

    // The sign-in was written, then the orchestrator stopped before the tester started.
    let j = Journal::new(c.db.clone(), 30).with_fork(true);
    let _ = with_codex_for(&c, &j, "a1.signin", u, sb.as_ref(), "box", 3_600_000, "a1.tester", stopped).await;
    // Hours later its access token has 2 hours left: too little for a fresh 1 h tester plus margin.
    c.db.set_codex(u, &[("codex_auth", text(seal(SECRET, &later(chrono::Duration::hours(2)))))]).unwrap();
    with_codex_for(&c, &j, "a1.signin", u, sb.as_ref(), "box", 3_600_000, "a1.tester", || async {
        assert!(sb.file(file).unwrap().contains(&token));
        Ok(())
    })
    .await
    .unwrap();


    // The tester was running when the orchestrator stopped: the takeover attaches and keeps its copy.
    c.db.set_codex(u, &[("codex_auth", text(seal(SECRET, &first)))]).unwrap();
    let j = Journal::new(c.db.clone(), 31).with_fork(true);
    let _ = with_codex_for(&c, &j, "a1.signin", u, sb.as_ref(), "box", 3_600_000, "a1.tester", stopped).await;
    // A real stop runs no cleanup: the copy the tester started with is still in the sandbox.
    let started_with = gespann_orchestrator::codex::access_only(&first).unwrap();
    sb.set_file(file, &started_with);
    c.db.proc_put(31, "a1.tester", &gespann_orchestrator::db::Proc { sandbox_id: "box".into(), pid: 7, started: now.to_rfc3339(), acked: true }).unwrap();
    c.db.set_codex(u, &[("codex_auth", text(seal(SECRET, &later(chrono::Duration::hours(2)))))]).unwrap();
    with_codex_for(&c, &j, "a1.signin", u, sb.as_ref(), "box", 3_600_000, "a1.tester", || async {
        assert_eq!(sb.file(file).unwrap(), started_with, "the running tester's copy is left as it is");
        Ok(())
    })
    .await
    .unwrap();
    assert!(sb.removed.lock().unwrap().is_empty());
}

#[test]
fn a_database_with_the_earlier_refresh_table_gets_the_current_one() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("g.sqlite");
    let path = path.to_str().unwrap();
    {
        let conn = rusqlite::Connection::open(path).unwrap();
        // The UI's tables, and doomed_sandboxes as an earlier head of the PR made it.
        let db = Db::memory().unwrap();
        let schema: Vec<String> = db.with(|c| c.prepare("select sql from sqlite_master where type = 'table' and name not in ('job_steps', 'job_procs', 'outbox', 'refresh_sandboxes') and name not like 'sqlite_%' and sql is not null")?.query_map([], |r| r.get(0))?.collect()).unwrap();
        for s in schema {
            conn.execute_batch(&s).unwrap();
        }
        conn.execute_batch("create table doomed_sandboxes (kind text not null, sandbox_id text not null, created text not null, primary key (kind, sandbox_id)); insert into doomed_sandboxes values ('fake', 'old', 'x');").unwrap();
    }
    let db = Db::open(path).unwrap();
    let old: i64 = db.with(|c| c.query_row("select count(*) from sqlite_master where name = 'doomed_sandboxes'", [], |r| r.get(0))).unwrap();
    assert_eq!(old, 0, "the earlier table is dropped");
    db.doom_sandbox("linux:fake", "new", "codex refresh of user 1", "2000-01-01T00:00:00.000Z").unwrap();
    assert_eq!(db.doomed_sandboxes("9999").unwrap(), vec![("linux:fake".to_string(), "new".to_string())]);
}

#[tokio::test]
async fn a_fork_run_gets_a_grok_sign_in_without_its_refresh_token_and_never_reads_it_back() {
    assert_eq!(gespann_orchestrator::agent_auth::grok_refresh_within(0), 5 * 3_600_000);
    assert_eq!(gespann_orchestrator::agent_auth::grok_refresh_within(3_600_000), 5 * 3_600_000, "a fork step starts with at least 5 of the token's 6 hours");
    let sb = Arc::new(Fake::default());
    let c = ctx(sb.clone(), "http://127.0.0.1:1", None);
    let (u, _) = user(&c.db);
    let at = |ms: i64| chrono::DateTime::from_timestamp_millis(ms).unwrap().to_rfc3339();
    let now = chrono::Utc::now().timestamp_millis();
    let auth = |created: i64, key: &str| serde_json::json!({ "https://auth.x.ai::c": { "key": key, "create_time": at(created), "expires_at": at(created + 5 * 3_600_000 + 60_000), "refresh_token": format!("r-{key}"), "email": "t@example.com", "user_id": "u-1", "oidc_client_id": "c" } }).to_string();
    let stored = auth(now, "a1");
    c.db.set_codex(u, &[("agent", text("grok")), ("grok_auth", text(seal(SECRET, &stored)))]).unwrap();
    let a = Agent { provider: Provider::Grok, model: None, context: None, auth: true };
    let file = "/home/user/.grok/auth.json";
    let handed_back = auth(now + 1000, "a2");
    with_agent(&c, &Journal::new(c.db.clone(), 9).with_fork(true), "a1.tester", u, sb.as_ref(), "box", &a, || async {
        let inside: serde_json::Value = serde_json::from_str(&sb.file(file).unwrap()).unwrap();
        assert!(inside["https://auth.x.ai::c"].get("refresh_token").is_none(), "no refresh token in a fork run's sandbox: {inside}");
        assert_eq!(inside["https://auth.x.ai::c"]["key"], "a1", "the access token");
        sb.files.lock().unwrap().insert(file.to_string(), handed_back.clone());
        Ok(())
    })
    .await
    .unwrap();
    assert_eq!(open(SECRET, &c.db.grok_auth(u).unwrap().unwrap()).unwrap(), stored, "not kept");
    assert_eq!(sb.file(file), None);
    assert!(!sb.reads.lock().unwrap().iter().any(|p| p == file), "never read");
    sb.files.lock().unwrap().insert(file.to_string(), handed_back.clone());
    give_back(&c, &Journal::new(c.db.clone(), 10).with_fork(true), sb.as_ref(), "box").await.unwrap();
    assert_eq!(open(SECRET, &c.db.grok_auth(u).unwrap().unwrap()).unwrap(), stored, "give_back keeps nothing either");
    assert!(!sb.reads.lock().unwrap().iter().any(|p| p == file));
}

#[test]
fn copilot_and_grok_sign_ins_wait_for_the_orchestrator() {
    let db = Db::memory().unwrap();
    let (u, _) = user(&db);
    assert!(db.pending_agent_logins().unwrap().is_empty());
    // Only one of them started: the other's state is still null.
    db.set_codex(u, &[("grok_login_state", text("pending"))]).unwrap();
    assert_eq!(db.pending_agent_logins().unwrap(), vec![(u, Provider::Grok)]);
    db.set_codex(u, &[("copilot_login_state", text("pending")), ("grok_login_state", text("pending"))]).unwrap();
    assert_eq!(db.pending_agent_logins().unwrap(), vec![(u, Provider::Copilot), (u, Provider::Grok)]);
    db.set_codex(u, &[("copilot_login_state", text("connected"))]).unwrap();
    assert_eq!(db.pending_agent_logins().unwrap(), vec![(u, Provider::Grok)]);
}


#[tokio::test]
async fn with_codex_on_the_own_endpoint_needs_no_sign_in_and_keeps_the_key_off_command_lines() {
    let sb = Arc::new(Fake::default());
    let api = CodexApi { base_url: "http://llm.local/v1".into(), key: Some("sk-local-1".into()), model: None };
    let cfg = Config { session_secret: SECRET.into(), codex_api: Some(api), ..Default::default() };
    let pool = Pool::single(sb.clone(), worker::Parallel { jobs: 0, why: "test".into() });
    let c = Arc::new(Ctx { db: Db::memory().unwrap(), pool, ui: Ui::new("http://127.0.0.1:1", SECRET), cfg, locks: Locks::default(), refresh_backoff: Default::default() });
    let (u, _) = user(&c.db);
    let env = "/home/user/gespann/env.sh";
    sb.set_file(env, "export FROM_PROVIDER=1\n");
    let j = Journal::new(c.db.clone(), 9);
    // No sign-in in the database: the endpoint replaces it.
    with_codex(&c, &j, "a1.tester", u, sb.as_ref(), "box", || async {
        assert_eq!(sb.file(env).as_deref(), Some("export FROM_PROVIDER=1\nexport GESPANN_CODEX_KEY='sk-local-1'\n"), "the key is in env.sh while Codex runs");
        assert_eq!(sb.file("/home/user/.codex/auth.json"), None, "no ChatGPT sign-in");
        Ok(())
    })
    .await
    .unwrap();
    assert_eq!(sb.file(env).as_deref(), Some("export FROM_PROVIDER=1\n"), "the key leaves with the step");
    let execs = sb.execs.lock().unwrap().join("\n");
    assert!(execs.contains("chmod 600") && !execs.contains("sk-local-1"), "{execs}");
}


#[tokio::test]
async fn a_stalled_outbox_post_does_not_hold_up_other_deliveries() {
    use rusqlite::OptionalExtension;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let (seen, mut deliveries) = tokio::sync::mpsc::unbounded_channel();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let seen = seen.clone();
            tokio::spawn(async move {
                let mut buf = [0; 4096];
                let n = socket.read(&mut buf).await.unwrap();
                let request = String::from_utf8_lossy(&buf[..n]);
                let path = request.split_whitespace().nth(1).unwrap_or("").to_string();
                seen.send(path.clone()).unwrap();
                let mut answer = "{}";
                let status = match path.as_str() {
                    "/internal/jobs/1/ended" => {
                        // Wait until the client drops a request that has received no response.
                        let mut drain = Vec::new();
                        let _ = socket.read_to_end(&mut drain).await;
                        return;
                    }
                    "/internal/runs/4/report" => {
                        answer = r#"{"error":"run not found"}"#;
                        "404 Not Found"
                    }
                    _ => "200 OK",
                };
                socket.write_all(format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}", answer.len()).as_bytes()).await.unwrap();
            });
        }
    });
    let c = ctx(Arc::new(Fake::default()), &base, None);
    c.db.outbox_add("ended", r#"{"jobId":1}"#).unwrap();
    c.db.outbox_add("ended", r#"{"jobId":1}"#).unwrap();
    c.db.outbox_add("ended", r#"{"jobId":2}"#).unwrap();
    c.db.outbox_add("report", r#"{"jobId":3,"runId":4}"#).unwrap();
    let stop = tokio_util::sync::CancellationToken::new();
    let task = tokio::spawn(worker::run(c.clone(), "me".into(), stop.clone()));

    let result = tokio::time::timeout(Duration::from_secs(2), async {
        let mut paths = Vec::new();
        for _ in 0..3 {
            paths.push(deliveries.recv().await.unwrap());
        }
        paths.sort();
        loop {
            let parked: Option<String> = c.db.with(|db| db.query_row(
                "select last_error from outbox where kind = 'report' and parked is not null", [], |row| row.get(0)
            ).optional()).unwrap();
            if parked.is_some_and(|error| error.contains("run not found")) {
                break paths;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }).await;
    stop.cancel();
    task.await.unwrap().unwrap();
    assert_eq!(result.expect("unrelated entries are delivered and permanent failures are parked"),
        ["/internal/jobs/1/ended", "/internal/jobs/2/ended", "/internal/runs/4/report"]);
}

async fn issuer(access: String) -> (String, tokio::task::JoinHandle<()>) {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/token", l.local_addr().unwrap());
    let task = tokio::spawn(async move {
        loop {
            let (mut stream, _) = l.accept().await.unwrap();
            let mut bytes = vec![];
            let mut buf = [0u8; 4096];
            while !bytes.ends_with(b"}") {
                let n = stream.read(&mut buf).await.unwrap();
                assert!(n > 0);
                bytes.extend_from_slice(&buf[..n]);
            }
            let request = String::from_utf8(bytes).unwrap();
            assert!(request.starts_with("POST /token "));
            let answer = serde_json::json!({"access_token":access,"id_token":access,"refresh_token":"rotated"}).to_string();
            let _ = stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}",answer.len()).as_bytes()).await;
        }
    });
    (url,task)
}

#[tokio::test]
#[ignore = "needs local Docker and debian:bookworm-slim"]
async fn docker_agent_step_gets_only_the_access_login() -> anyhow::Result<()> {
    use gespann_orchestrator::config::DockerConfig;
    use gespann_orchestrator::sandbox::{docker::Docker, CreateOpts, Purpose, Sandboxes};
    let sb = Arc::new(Docker::new(DockerConfig {
        image: "debian:bookworm-slim".into(),
        command: vec!["sleep".into(), "infinity".into()],
        home: "/home/test".into(),
        ..Default::default()
    }));
    let cfg = Config { session_secret: SECRET.into(), ..Default::default() };
    let mut c = Ctx {
        db: Db::memory()?,
        pool: Pool::single(sb.clone(), worker::Parallel { jobs: 1, why: "test".into() }),
        ui: Ui::new("http://127.0.0.1:1", SECRET),
        cfg,
        locks: Default::default(),
        refresh_backoff: Default::default(),
    };
    let (u, _) = user(&c.db);
    let id = sb
        .create(CreateOpts {
            name: format!("gespann-credential-test-{:016x}", rand::random::<u64>()),
            purpose: Purpose::Project,
            labels: vec![],
            ttl_seconds: Some(120),
        })
        .await?;
    let result = async {
        for (n, provider, renew) in [(1, Provider::Codex, false), (2, Provider::Codex, true), (3, Provider::Grok, false)] {
            let t = chrono::Utc::now();
            let expires = t + chrono::Duration::hours(if renew { 1 } else { 6 });
            let (column, file, auth) = if provider == Provider::Codex {
                ("codex_auth", ".codex/auth.json", codex_auth(t, expires, "r0"))
            } else {
                (
                    "grok_auth",
                    ".grok/auth.json",
                    serde_json::json!({"https://auth.x.ai::c":{"key":"access","expires_at":expires.to_rfc3339(),"refresh_token":"r0"}}).to_string(),
                )
            };
            let mut expected = if provider == Provider::Codex { gespann_orchestrator::codex::access_only(&auth)? } else { grok_access_only(&auth)? };
            let server = if renew {
                let (url, server) = issuer(jwt_exp(t + chrono::Duration::days(8))).await;
                c.cfg.codex_token_url = Some(url);
                Some(server)
            } else {
                None
            };
            c.db.set_codex(u, &[(column, text(seal(SECRET, &auth)))])?;
            let agent = Agent { provider, model: None, context: None, auth: provider == Provider::Grok };
            let start = std::time::Instant::now();
            with_agent(&c, &Journal::new(c.db.clone(), n), "tester", u, sb.as_ref(), &id, &agent, || async {
                println!("{provider:?} renew={renew} step preparation {:?}", start.elapsed());
                if renew {
                    expected = gespann_orchestrator::codex::access_only(&open(SECRET, &c.db.codex_auth(u)?.unwrap())?)?;
                }
                let got = sb.exec(&id, &format!("cat ~/{file} && echo '{{}}' > ~/{file}"), 10).await?;
                anyhow::ensure!(got.exit_code == Some(0) && got.stdout.trim() == expected, "unexpected project login");
                Ok(())
            })
            .await?;
            if let Some(s) = server {
                s.abort();
            }
            let saved = if provider == Provider::Grok { c.db.grok_auth(u)? } else { c.db.codex_auth(u)? };
            anyhow::ensure!(open(SECRET, &saved.unwrap())?.contains(if renew { "rotated" } else { "r0" }), "stored login changed");
        }
        Ok(())
    }
    .await;
    sb.remove(&id).await?;
    result
}

/// A Codex sign-in that is due (last renewed 7.5 days ago) and whose access token runs out in `exp_in`.
fn due_codex(exp_in: chrono::Duration) -> String {
    let now = chrono::Utc::now();
    codex_auth(now - chrono::Duration::hours(180), now + exp_in, "r0")
}

fn with_cli(mut c: Arc<Ctx>, cli: &str) -> Arc<Ctx> {
    Arc::get_mut(&mut c).unwrap().cfg.codex_binary = Some(cli.to_string());
    c
}

const TESTER_MS: i64 = 25 * 60_000;

/// A Codex step of the tester's length; Ok(the access token it got) or the step's error.
async fn codex_step(c: &Ctx, job: i64, u: i64) -> anyhow::Result<String> {
    let sb = Arc::new(Fake::default());
    with_codex_for(c, &Journal::new(c.db.clone(), job), "a1.tester", u, sb.as_ref(), "box", TESTER_MS, "", || async {
        let inside: serde_json::Value = serde_json::from_str(&sb.file("/home/user/.codex/auth.json").unwrap()).unwrap();
        assert_eq!(inside["tokens"]["refresh_token"], "", "never a refresh token in the sandbox");
        Ok(inside["tokens"]["access_token"].as_str().unwrap().to_string())
    })
    .await
}

fn access_of(auth: &str) -> String {
    serde_json::from_str::<serde_json::Value>(auth).unwrap()["tokens"]["access_token"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn two_jobs_of_one_owner_renewing_at_once_present_the_refresh_token_once_and_keep_the_rotated_one() {
    let c = ctx(Arc::new(Fake::default()), "http://127.0.0.1:1", None);
    let (u, _) = user(&c.db);
    c.db.set_codex(u, &[("codex_state", text("connected")), ("codex_auth", text(seal(SECRET, &due_codex(chrono::Duration::days(3)))))]).unwrap();
    let access = jwt_exp(chrono::Utc::now() + chrono::Duration::days(10));
    let cli = fixture_cli(&access);
    let c = with_cli(c, &cli.path().join("codex").to_string_lossy());
    let (a, b) = tokio::join!(codex_step(&c, 1, u), codex_step(&c, 2, u));
    assert_eq!((a.unwrap(), b.unwrap()), (access.clone(), access.clone()), "both jobs run on the renewed access token");
    assert_eq!(presented(&cli), ["r0"], "the refresh token went to OpenAI once: the second job used the first one's renewal");
    let stored = open(SECRET, &c.db.codex_auth(u).unwrap().unwrap()).unwrap();
    assert!(stored.contains("rotated") && !stored.contains("\"r0\""), "the rotated refresh token is stored, not the used one");
    assert_eq!(c.db.codex_state(u).unwrap().as_deref(), Some("connected"), "nobody is signed out");
}

#[tokio::test]
async fn openai_not_answering_lets_a_still_valid_codex_sign_in_run_and_backs_off() {
    let c = ctx(Arc::new(Fake::default()), "http://127.0.0.1:1", None);
    let (u, _) = user(&c.db);
    let stored = due_codex(chrono::Duration::days(3));
    c.db.set_codex(u, &[("codex_state", text("connected")), ("codex_auth", text(seal(SECRET, &stored)))]).unwrap();
    let cli = fixture_cli_mode("unused", "down");
    let c = with_cli(c, &cli.path().join("codex").to_string_lossy());
    assert_eq!(codex_step(&c, 1, u).await.unwrap(), access_of(&stored), "the access token lasts days more: the step runs on it");
    assert_eq!(codex_step(&c, 2, u).await.unwrap(), access_of(&stored));
    assert_eq!(presented(&cli), ["r0"], "the next job does not ask OpenAI again within the back-off");
    assert_eq!(open(SECRET, &c.db.codex_auth(u).unwrap().unwrap()).unwrap(), stored);
    assert_eq!(c.db.codex_state(u).unwrap().as_deref(), Some("connected"), "an outage does not sign anyone out");

    // The stored access token runs out within the step: the step cannot start, and says why.
    let short = due_codex(chrono::Duration::hours(1));
    c.db.set_codex(u, &[("codex_auth", text(seal(SECRET, &short)))]).unwrap();
    let e = codex_step(&c, 3, u).await.unwrap_err().to_string();
    assert!(e.starts_with("Could not test: the Codex sign-in had to be renewed for this step, and OpenAI did not renew it (Codex reported an error while renewing). Retry the run later."), "{e}");
    assert!(!e.contains("Reconnect") && !e.contains("Settings"), "reconnecting does not help with an outage: {e}");
    assert_eq!(c.db.codex_state(u).unwrap().as_deref(), Some("connected"));
}

#[tokio::test]
async fn a_codex_sign_in_openai_rejects_asks_to_reconnect_once() {
    let c = ctx(Arc::new(Fake::default()), "http://127.0.0.1:1", None);
    let (u, _) = user(&c.db);
    let stored = due_codex(chrono::Duration::days(3));
    c.db.set_codex(u, &[("codex_state", text("connected")), ("codex_auth", text(seal(SECRET, &stored)))]).unwrap();
    let cli = fixture_cli_mode("unused", "revoked");
    let c = with_cli(c, &cli.path().join("codex").to_string_lossy());
    let e = codex_step(&c, 1, u).await.unwrap_err().to_string();
    assert_eq!(e, gespann_orchestrator::codex::CODEX_REVOKED);
    assert_eq!(c.db.codex_state(u).unwrap().as_deref(), Some("failed"), "Settings shows the sign-in as failed");
    let lines: String = c.db.with(|c| c.query_row("select codex_login from users where id = ?", [u], |r| r.get(0))).unwrap();
    assert!(lines.contains("OpenAI no longer accepts this sign-in"), "{lines}");
    assert_eq!(codex_step(&c, 2, u).await.unwrap_err().to_string(), gespann_orchestrator::codex::CODEX_REVOKED);
    assert_eq!(presented(&cli), ["r0"], "a rejected sign-in is not sent to OpenAI again");
    // A new sign-in is used at once.
    let fresh = codex_auth(chrono::Utc::now(), chrono::Utc::now() + chrono::Duration::days(9), "r-new");
    c.db.set_codex(u, &[("codex_state", text("connected")), ("codex_auth", text(seal(SECRET, &fresh)))]).unwrap();
    assert_eq!(codex_step(&c, 3, u).await.unwrap(), access_of(&fresh));
}

#[tokio::test]
async fn without_the_codex_cli_on_the_orchestrator_the_operator_is_told_and_valid_sign_ins_still_run() {
    let c = ctx(Arc::new(Fake::default()), "http://127.0.0.1:1", None);
    let (u, _) = user(&c.db);
    let c = with_cli(c, "/nonexistent/gespann-test/codex");
    assert!(!gespann_orchestrator::codex_refresh::client_available(&c.cfg));
    let stored = due_codex(chrono::Duration::days(3));
    c.db.set_codex(u, &[("codex_state", text("connected")), ("codex_auth", text(seal(SECRET, &stored)))]).unwrap();
    assert_eq!(codex_step(&c, 1, u).await.unwrap(), access_of(&stored));
    c.db.set_codex(u, &[("codex_auth", text(seal(SECRET, &due_codex(chrono::Duration::hours(1)))))]).unwrap();
    let e = codex_step(&c, 2, u).await.unwrap_err().to_string();
    assert!(e.starts_with("Could not test: this gespann instance cannot renew Codex sign-ins: the Codex CLI (/nonexistent/gespann-test/codex) cannot be started on the orchestrator"), "{e}");
    assert!(e.contains("Its operator has to install the Codex CLI on the orchestrator") && !e.contains("Reconnect"), "{e}");
    assert_eq!(c.db.codex_state(u).unwrap().as_deref(), Some("connected"));
}

#[tokio::test]
async fn a_renewal_lease_left_by_a_crashed_worker_is_reclaimed() {
    let db = Db::memory().unwrap();
    let (u, _) = user(&db);
    db.with(|c| c.execute("insert into login_renewals values (?1, 'codex', 'crashed-worker', unixepoch() - 1)", [u])).unwrap();
    let start = std::time::Instant::now();
    let lease = db.renewal_lease(u, "codex").await.unwrap();
    assert!(start.elapsed() < Duration::from_secs(1), "an expired lease is taken over at once");
    // A live lease is not: the other job waits for it.
    let waiting = tokio::time::timeout(Duration::from_millis(500), db.renewal_lease(u, "codex")).await;
    assert!(waiting.is_err(), "a live lease is respected");
    drop(lease);
    tokio::time::timeout(Duration::from_secs(1), db.renewal_lease(u, "codex")).await.unwrap().unwrap();
}

/// A fake xAI token endpoint answering `status` with `body` after 300 ms; the refresh tokens it was sent.
async fn xai(status: &'static str, body: &'static str) -> (String, Arc<Mutex<Vec<String>>>) {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/token", l.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let seen2 = seen.clone();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            let seen = seen2.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                while !String::from_utf8_lossy(&buf).contains("client_id=") {
                    let n = s.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                }
                let request = String::from_utf8_lossy(&buf).into_owned();
                let token = request.split("&refresh_token=").nth(1).and_then(|t| t.split('&').next()).unwrap_or("").to_string();
                seen.lock().unwrap().push(token);
                tokio::time::sleep(Duration::from_millis(300)).await;
                let _ = s.write_all(format!("HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
            });
        }
    });
    (url, seen)
}

/// A Grok sign-in whose access token runs out in `exp_in`, with refresh token `r-<key>`.
fn grok_login(key: &str, exp_in: chrono::Duration) -> String {
    let now = chrono::Utc::now();
    serde_json::json!({ "https://auth.x.ai::c": { "key": key, "auth_mode": "oidc", "create_time": (now - chrono::Duration::hours(1)).to_rfc3339(), "expires_at": (now + exp_in).to_rfc3339(), "refresh_token": format!("r-{key}"), "email": "t@example.com", "user_id": "u-1", "oidc_issuer": "https://auth.x.ai", "oidc_client_id": "c" } }).to_string()
}

async fn grok_ctx(status: &'static str, body: &'static str, stored: &str) -> (Arc<Ctx>, i64, Arc<Mutex<Vec<String>>>) {
    let mut c = ctx(Arc::new(Fake::default()), "http://127.0.0.1:1", None);
    let (url, seen) = xai(status, body).await;
    Arc::get_mut(&mut c).unwrap().cfg.xai_token_url = url;
    let (u, _) = user(&c.db);
    c.db.set_codex(u, &[("agent", text("grok")), ("grok_login_state", text("connected")), ("grok_auth", text(seal(SECRET, stored)))]).unwrap();
    (c, u, seen)
}

/// A Grok step of the tester's length; Ok(the access token it got) or the step's error.
async fn grok_step(c: &Ctx, job: i64, u: i64) -> anyhow::Result<String> {
    let sb = Arc::new(Fake::default());
    let a = Agent { provider: Provider::Grok, model: None, context: None, auth: true };
    gespann_orchestrator::codex::with_agent_for(c, &Journal::new(c.db.clone(), job), "a1.tester", u, sb.as_ref(), "box", &a, TESTER_MS, "", || async {
        let inside: serde_json::Value = serde_json::from_str(&sb.file("/home/user/.grok/auth.json").unwrap()).unwrap();
        let e = &inside["https://auth.x.ai::c"];
        assert!(e.get("refresh_token").is_none(), "never a refresh token in the sandbox: {inside}");
        for f in ["auth_mode", "user_id", "email", "oidc_issuer", "oidc_client_id"] {
            assert!(e.get(f).is_some(), "Grok CLI 1.0.100 does not read the file without {f}");
        }
        Ok(e["key"].as_str().unwrap().to_string())
    })
    .await
}

fn grok_state(c: &Ctx, u: i64) -> Option<String> {
    c.db.with(|c| c.query_row("select grok_login_state from users where id = ?", [u], |r| r.get(0))).unwrap()
}

#[tokio::test]
async fn two_grok_jobs_renewing_at_once_present_the_refresh_token_once() {
    let (c, u, seen) = grok_ctx("200 OK", r#"{"access_token":"a-new","refresh_token":"r-rotated","expires_in":21600}"#, &grok_login("a1", chrono::Duration::hours(3))).await;
    let (a, b) = tokio::join!(grok_step(&c, 1, u), grok_step(&c, 2, u));
    assert_eq!((a.unwrap(), b.unwrap()), ("a-new".to_string(), "a-new".to_string()));
    assert_eq!(*seen.lock().unwrap(), ["r-a1"], "xAI got the refresh token once");
    let stored = open(SECRET, &c.db.grok_auth(u).unwrap().unwrap()).unwrap();
    assert!(stored.contains("r-rotated"), "the rotated refresh token is stored");
}

#[tokio::test]
async fn xai_not_answering_lets_a_still_valid_grok_sign_in_run_and_backs_off() {
    let stored = grok_login("a1", chrono::Duration::hours(3));
    let (c, u, seen) = grok_ctx("503 Service Unavailable", "{}", &stored).await;
    assert_eq!(grok_step(&c, 1, u).await.unwrap(), "a1", "3 hours left cover a 25-minute step with margin");
    assert_eq!(grok_step(&c, 2, u).await.unwrap(), "a1");
    assert_eq!(seen.lock().unwrap().len(), 1, "the next job does not ask xAI again within the back-off");
    assert_eq!(open(SECRET, &c.db.grok_auth(u).unwrap().unwrap()).unwrap(), stored);
    // Too short for the step: it does not start, and says why.
    c.db.set_codex(u, &[("grok_auth", text(seal(SECRET, &grok_login("a2", chrono::Duration::hours(1)))))]).unwrap();
    let e = grok_step(&c, 3, u).await.unwrap_err().to_string();
    assert_eq!(e, "Could not test: the Grok sign-in had to be renewed for this step, and xAI did not renew it (xAI answered 503 Service Unavailable). Retry the run later.");
    assert_eq!(grok_state(&c, u).as_deref(), Some("connected"));
}

#[tokio::test]
async fn a_grok_sign_in_xai_rejects_asks_to_sign_in_again_once() {
    let (c, u, seen) = grok_ctx("400 Bad Request", r#"{"error":"invalid_grant"}"#, &grok_login("a1", chrono::Duration::hours(1))).await;
    assert_eq!(grok_step(&c, 1, u).await.unwrap_err().to_string(), gespann_orchestrator::agent_auth::GROK_REVOKED);
    assert_eq!(grok_state(&c, u).as_deref(), Some("failed"), "Settings shows the sign-in as failed");
    assert_eq!(grok_step(&c, 2, u).await.unwrap_err().to_string(), gespann_orchestrator::agent_auth::GROK_REVOKED);
    assert_eq!(seen.lock().unwrap().len(), 1, "a rejected sign-in is not sent to xAI again");
}
