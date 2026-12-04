//! The UI client: retries while the UI is down, fails at once on a refusal.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use gespann_orchestrator::ui::{internal_token, Admission, CiDecision, Ui};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

/// Answers each request with the next of `answers` (status, body); the last one repeats.
/// Returns the base URL, the request count, and the requests' heads.
async fn server(answers: Vec<(u16, &'static str)>) -> (String, Arc<AtomicUsize>, Arc<std::sync::Mutex<Vec<String>>>) {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    let n = Arc::new(AtomicUsize::new(0));
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let (n2, seen2) = (n.clone(), seen.clone());
    tokio::spawn(async move {
        loop {
            let Ok((mut s, _)) = l.accept().await else { return };
            let i = n2.fetch_add(1, Ordering::SeqCst);
            let (status, body) = answers[i.min(answers.len() - 1)];
            let mut buf = vec![0u8; 16384];
            let mut got = Vec::new();
            // The head, then as much body as content-length says.
            loop {
                let k = s.read(&mut buf).await.unwrap_or(0);
                if k == 0 {
                    break;
                }
                got.extend_from_slice(&buf[..k]);
                let text = String::from_utf8_lossy(&got).to_string();
                if let Some(end) = text.find("\r\n\r\n") {
                    let len = text.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0))).unwrap_or(0);
                    if got.len() >= end + 4 + len {
                        break;
                    }
                }
            }
            seen2.lock().unwrap().push(String::from_utf8_lossy(&got).to_string());
            let reply = format!("HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
            let _ = s.write_all(reply.as_bytes()).await;
            let _ = s.shutdown().await;
        }
    });
    (base, n, seen)
}

#[test]
fn token_matches_typescript() {
    // node -e 'crypto.createHash("sha256").update("gespann-internal:dev-only-session-secret").digest("hex")'
    assert_eq!(internal_token("dev-only-session-secret"), "5343a6a9d48ef2cafb6ebc9fe19dd6b3ca25a7edd12732e7e70de57c64336d9e");
}

#[tokio::test]
async fn retries_while_the_ui_is_down() {
    let (base, n, seen) = server(vec![(503, "down"), (503, "down"), (200, r#"{"refused":null}"#)]).await;
    let ui = Ui::new(&base, "dev-only-session-secret").with_patience(Duration::from_secs(20));
    assert_eq!(ui.admit(5).await.unwrap(), Admission::Go);
    assert_eq!(n.load(Ordering::SeqCst), 3);
    let head = seen.lock().unwrap()[2].clone();
    assert!(head.starts_with("POST /internal/jobs/5/admit "), "{head}");
    assert!(head.to_ascii_lowercase().contains(&format!("authorization: bearer {}", internal_token("dev-only-session-secret"))));
}

#[tokio::test]
async fn a_refusal_fails_at_once() {
    let (base, n, _) = server(vec![(401, r#"{"error":"unauthorized"}"#)]).await;
    let ui = Ui::new(&base, "wrong").with_patience(Duration::from_secs(20));
    let started = std::time::Instant::now();
    let err = ui.git_token(3).await.unwrap_err().to_string();
    assert!(err.contains("401") && err.contains("unauthorized"), "{err}");
    assert_eq!(n.load(Ordering::SeqCst), 1);
    assert!(started.elapsed() < Duration::from_secs(1));
}

#[tokio::test]
async fn gives_up_when_patience_runs_out_and_reads_answers() {
    // Nobody listens: connection errors until patience runs out.
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    drop(l);
    let ui = Ui::new(&base, "s").with_patience(Duration::from_millis(1500));
    assert!(ui.ended(1).await.is_err());
    // check is best effort: no error, no panic.
    ui.check(1, "t", "s").await;

    let (base, _, seen) = server(vec![(200, r#"{"pull":{"state":"open","merged":false,"head":"abc"}}"#), (200, r##"{"prText":"# t\n\nb\n","issues":[{"ref":"#1","title":"i","url":"u","body":"b"}],"issuesMd":"m","unread":null}"##), (200, "{}")]).await;
    let ui = Ui::new(&base, "s");
    let p = ui.pull(9).await.unwrap().unwrap();
    assert_eq!((p.state.as_str(), p.merged, p.head.as_str()), ("open", false, "abc"));
    let c = ui.context(9).await.unwrap();
    assert_eq!((c.issues[0].reference.as_str(), c.issues_md.as_str(), c.unread), ("#1", "m", None));
    ui.report(9, 4, None, &["a.png".to_string()]).await.unwrap();
    let req = seen.lock().unwrap()[2].clone();
    assert!(req.contains(r#""jobId":4"#) && req.contains(r#""judged":null"#) && req.contains(r#""files":["a.png"]"#), "{req}");
}

#[tokio::test]
async fn admit_reads_wait_and_refusal() {
    let (base, _, _) = server(vec![(200, r#"{"refused":null,"later":{"waitMs":61000,"reason":"busy","priority":1}}"#), (200, r#"{"refused":"no plan"}"#)]).await;
    let ui = Ui::new(&base, "dev-only-session-secret");
    assert_eq!(ui.admit(5).await.unwrap(), Admission::Later { wait_ms: 61_000, reason: "busy".into(), priority: 1 });
    assert_eq!(ui.admit(5).await.unwrap(), Admission::Refused("no plan".into()));
}

#[tokio::test]
async fn bundle_answers_the_file_and_gives_up_on_git_errors() {
    let (base, _, seen) = server(vec![(200, r#"{"file":"/data/projects/3/source.bundle"}"#)]).await;
    let ui = Ui::new(&base, "s");
    assert_eq!(ui.bundle(3).await.unwrap(), "/data/projects/3/source.bundle");
    assert!(seen.lock().unwrap()[0].starts_with("POST /internal/projects/3/bundle "));

    // git failed on the host: a few tries, not 20 minutes of them.
    let (base, n, _) = server(vec![(502, r#"{"error":"fatal: not a git repository"}"#)]).await;
    let err = Ui::new(&base, "s").bundle(3).await.unwrap_err();
    assert!(format!("{err:#}").contains("not a git repository"), "{err:#}");
    assert_eq!(n.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn ci_falls_back_to_legacy_server_only_when_the_new_endpoint_is_missing() {
    for (step, answer) in [
        ("go", r#"{"step":"go"}"#),
        ("later", r#"{"step":"later"}"#),
        ("skipped", r#"{"step":"skipped"}"#),
    ] {
        let (base, n, seen) = server(vec![(404, "not found"), (200, answer)]).await;
        let ui = Ui::new(&base, "s");
        let decision = ui.await_checks(9, 4).await.unwrap();
        match step {
            "go" => assert!(matches!(decision, CiDecision::Go { .. })),
            "later" => assert!(matches!(decision, CiDecision::LegacyWait)),
            _ => assert!(matches!(decision, CiDecision::LegacySkip)),
        }
        assert_eq!(n.load(Ordering::SeqCst), 2);
        let seen = seen.lock().unwrap();
        assert!(seen[0].starts_with("POST /internal/runs/9/ci-decision "));
        assert!(seen[1].starts_with("POST /internal/runs/9/await-checks "));
        assert!(seen[1].contains(r#""jobId":4"#));
    }
    let (base, n, _) = server(vec![(403, "forbidden")]).await;
    assert!(Ui::new(&base, "s").await_checks(9, 4).await.is_err());
    assert_eq!(n.load(Ordering::SeqCst), 1);
}

const POLICY: &str = r#"{"pr":{"access":[],"uses":[],"grant":["SHOP_KEY"],"instruction":""},"base":{"access":[],"uses":[],"grant":[],"instruction":""}}"#;

/// Never stops waiting.
fn go_on() -> bool {
    false
}

fn deadline(d: Duration) -> std::time::Instant {
    std::time::Instant::now() + d
}

/// The server restarts (a deploy): no answer, 503s, an older server's 404 during an overlap of versions, a page
/// that is no policy. The worker keeps asking within its wait and gets the policy once the server answers.
#[tokio::test]
async fn the_key_policy_survives_a_server_restart() {
    let (base, n, seen) = server(vec![(503, "down"), (503, r#"{"error":"the approved key policy could not be read now"}"#), (404, "404 Not Found"), (200, "<html>starting</html>"), (200, POLICY)]).await;
    let ui = Ui::new(&base, "dev-only-session-secret");
    let started = std::time::Instant::now();
    let policy = ui.access_policy_until(9, deadline(Duration::from_secs(60)), None, &go_on).await.unwrap();
    assert_eq!(policy["pr"]["grant"], serde_json::json!(["SHOP_KEY"]));
    assert_eq!(n.load(Ordering::SeqCst), 5);
    assert!(seen.lock().unwrap()[4].starts_with("GET /internal/runs/9/access-policy "));
    // Backoff 1 + 2 + 4 + 8 s between the five tries.
    assert!(started.elapsed() >= Duration::from_secs(15), "{:?}", started.elapsed());
}

/// Within the wait and no answer: the caller runs without keys. The wait covers an ordinary restart.
#[tokio::test]
async fn the_key_policy_wait_is_bounded() {
    assert!(gespann_orchestrator::ui::POLICY_WAIT >= Duration::from_secs(120), "covers a restart and an overlap of versions");
    let (base, n, _) = server(vec![(503, "down")]).await;
    let ui = Ui::new(&base, "dev-only-session-secret");
    let started = std::time::Instant::now();
    let err = ui.access_policy_until(9, deadline(Duration::from_secs(4)), None, &go_on).await.unwrap_err();
    assert!(format!("{err:#}").contains("no answer after 3 tries"), "{err:#}");
    assert_eq!(n.load(Ordering::SeqCst), 3);
    assert!(started.elapsed() < Duration::from_secs(5));
    // A run the server no longer knows ends at once.
    let (base, n, _) = server(vec![(404, r#"{"error":"run not found"}"#)]).await;
    assert!(Ui::new(&base, "dev-only-session-secret").access_policy_until(9, deadline(Duration::from_secs(60)), None, &go_on).await.is_err());
    assert_eq!(n.load(Ordering::SeqCst), 1);
}

/// A server that takes its time: one deadline over requests and pauses together, not a request timeout each.
#[tokio::test]
async fn the_key_policy_deadline_covers_slow_requests() {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    tokio::spawn(async move {
        loop {
            let Ok((mut s, _)) = l.accept().await else { return };
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                let _ = s.read(&mut buf).await;
                tokio::time::sleep(Duration::from_millis(800)).await;
                let _ = s.write_all(format!("HTTP/1.1 200 X\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{POLICY}", POLICY.len()).as_bytes()).await;
            });
        }
    });
    let ui = Ui::new(&base, "dev-only-session-secret");
    let started = std::time::Instant::now();
    assert!(ui.access_policy_until(9, deadline(Duration::from_millis(100)), None, &go_on).await.is_err());
    assert!(started.elapsed() < Duration::from_millis(400), "{:?}", started.elapsed());
}

/// A run cancelled or superseded while it waits stops waiting at once, in a request and in a pause.
#[tokio::test]
async fn a_cancelled_run_stops_waiting_for_the_key_policy() {
    let (base, n, _) = server(vec![(503, "down")]).await;
    let ui = Ui::new(&base, "dev-only-session-secret");
    let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let flag = cancelled.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(1500)).await;
        flag.store(true, Ordering::SeqCst);
    });
    let stop = move || cancelled.load(Ordering::SeqCst);
    let started = std::time::Instant::now();
    let err = ui.access_policy_until(9, deadline(Duration::from_secs(180)), None, &stop).await.unwrap_err();
    assert!(format!("{err:#}").contains("cancelled"), "{err:#}");
    assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());
    assert_eq!(n.load(Ordering::SeqCst), 2, "asked at once and after one second, then stopped in the pause");
}
