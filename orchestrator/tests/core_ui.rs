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
        assert!(seen[0].contains(r#""protocol":2"#), "the server needs the protocol to send BLOCKED and failed checks");
        assert!(seen[1].starts_with("POST /internal/runs/9/await-checks "));
        assert!(seen[1].contains(r#""jobId":4"#));
    }
    let (base, n, _) = server(vec![(403, "forbidden")]).await;
    assert!(Ui::new(&base, "s").await_checks(9, 4).await.is_err());
    assert_eq!(n.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn the_worker_sends_checkout_credentials_only_to_checkout_routes() {
    let (base, _, seen) = server(vec![
        (200, r#"{"refused":null}"#),
        (200, r#"{"token":"fixture"}"#),
        (204, ""),
        (200, r#"{"file":"/source.bundle"}"#),
    ]).await;
    let control = "c".repeat(40);
    let checkout = "x".repeat(40);
    let ui = Ui::new(&base, "legacy").with_internal_tokens(Some(&(control.clone(), checkout.clone())));
    assert_eq!(ui.admit(5).await.unwrap(), Admission::Go);
    assert_eq!(ui.git_token(5).await.unwrap(), "fixture");
    assert!(ui.revoke_git_token("fixture").await);
    assert_eq!(ui.bundle(5).await.unwrap(), "/source.bundle");
    let seen = seen.lock().unwrap();
    assert!(seen[0].contains(&format!("authorization: Bearer {control}")));
    assert!(seen[1..].iter().all(|request| request.contains(&format!("authorization: Bearer {checkout}"))));
}

#[tokio::test]
async fn access_policy_sends_assignment_proof_with_split_tokens() {
    use aws_lc_rs::hmac;
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    let body = r#"{"pr":{"grant":[],"access":[],"uses":[],"instruction":""},"base":{"grant":[],"access":[],"uses":[],"instruction":""}}"#;
    let (base, _, seen) = server(vec![(200, body)]).await;
    let control = "c".repeat(40);
    let checkout = "x".repeat(40);
    let ui = Ui::new(&base, "legacy").with_internal_tokens(Some(&(control.clone(), checkout)));
    assert!(ui.access_policy(9).await.unwrap().is_some());
    let req = seen.lock().unwrap()[0].clone();
    assert!(req.starts_with("GET /internal/runs/9/access-policy "), "{req}");
    assert!(req.contains(&format!("authorization: Bearer {control}")), "{req}");
    let header = req
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("x-gespann-assignment").then(|| value.trim())
        })
        .expect("x-gespann-assignment header must be sent");
    let (payload, tag) = header.split_once('.').expect("payload.tag");
    let key = hmac::Key::new(hmac::HMAC_SHA256, b"legacy");
    hmac::verify(&key, format!("gespann-request-v1:{control}:{payload}").as_bytes(), &hex::decode(tag).unwrap()).expect("valid HMAC");
    let decoded: serde_json::Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).unwrap()).unwrap();
    assert_eq!(decoded[2], "GET");
    assert_eq!(decoded[3], "/internal/runs/9/access-policy");
    assert_eq!(decoded[4], "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
}
