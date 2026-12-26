//! `wait_long` against a fake provider whose `status` answers come from a script.

mod core_fake;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use core_fake::Fake;
use futures::future::BoxFuture;
use futures::FutureExt;
use gespann_orchestrator::sandbox::*;

/// One `status` answer: Err for a failing call; the last one repeats.
type Answer = Result<ProcessStatus, String>;

fn fake(answers: Vec<Answer>) -> Fake {
    Fake::with_answers(answers)
}

fn killed(f: &Fake) -> Vec<u64> {
    f.killed.lock().unwrap().clone()
}

fn calls(f: &Fake) -> usize {
    f.polled.lock().unwrap().len()
}

fn st(state: ProcState, exit_code: Option<i32>, stdout: &str, stderr: &str) -> Answer {
    Ok(ProcessStatus { state, exit_code, stdout: stdout.into(), stderr: stderr.into() })
}

fn never() -> bool {
    false
}

fn opts(cancelled: &(dyn Fn() -> bool + Send + Sync), secs: i64) -> WaitOpts<'_> {
    WaitOpts { deadline: chrono::Utc::now() + chrono::Duration::seconds(secs), cancelled, on_tick: None, poll: Duration::from_millis(5), done: None }
}

#[tokio::test]
async fn finishes_with_exit_code_and_tail() {
    let f = fake(vec![st(ProcState::Running, None, "half", ""), st(ProcState::Exited, Some(3), "out", "err")]);
    let ticks = Mutex::new(Vec::<String>::new());
    let tick = |t: String| -> BoxFuture<'_, ()> {
        ticks.lock().unwrap().push(t);
        async {}.boxed()
    };
    let mut o = opts(&never, 60);
    o.on_tick = Some(&tick);
    let r = wait_long(&f, "box", 7, o).await.unwrap();
    assert_eq!(r, LongResult { exit_code: Some(3), tail: "out\nerr".into(), timed_out: false });
    assert_eq!(*ticks.lock().unwrap(), vec!["half".to_string(), "out\nerr".to_string()]);
    assert!(killed(&f).is_empty());
}

#[tokio::test]
async fn kills_on_deadline() {
    let f = fake(vec![st(ProcState::Running, None, "still", "")]);
    let mut o = opts(&never, 0);
    o.deadline = chrono::Utc::now() + chrono::Duration::milliseconds(50);
    let r = wait_long(&f, "box", 7, o).await.unwrap();
    assert_eq!(r, LongResult { exit_code: None, tail: "still".into(), timed_out: true });
    assert_eq!(killed(&f), vec![7]);
}

#[tokio::test(start_paused = true)]
async fn kills_on_cancel() {
    let f = fake(vec![st(ProcState::Running, None, "", "")]);
    let flag = AtomicUsize::new(0);
    let cancelled = || flag.fetch_add(1, Ordering::SeqCst) > 0;
    let r = wait_long(&f, "box", 7, opts(&cancelled, 60)).await.unwrap();
    assert!(r.timed_out && r.exit_code.is_none());
    assert_eq!(killed(&f), vec![7]);
    assert!(calls(&f) > 0);
}

#[tokio::test]
async fn lost_ends_without_exit_code() {
    let f = fake(vec![st(ProcState::Lost, None, "partial", "")]);
    let r = wait_long(&f, "box", 7, opts(&never, 60)).await.unwrap();
    assert_eq!(r, LongResult { exit_code: None, tail: "partial".into(), timed_out: false });
    assert!(killed(&f).is_empty());
}

#[tokio::test]
async fn survives_failing_status_calls() {
    let f = fake(vec![
        st(ProcState::Running, None, "a", ""),
        Err("ssh host: Connection reset".into()),
        Err("ssh host: Connection reset".into()),
        Err("ssh host: Connection reset".into()),
        st(ProcState::Exited, Some(0), "done", ""),
    ]);
    let r = wait_long(&f, "box", 7, opts(&never, 60)).await.unwrap();
    assert_eq!(r, LongResult { exit_code: Some(0), tail: "done".into(), timed_out: false });
}

#[tokio::test]
async fn run_long_does_not_start_when_cancelled() {
    let f = fake(vec![st(ProcState::Exited, Some(0), "", "")]);
    let yes = || true;
    let r = run_long(&f, "box", "true", opts(&yes, 60)).await.unwrap();
    assert!(r.timed_out);
    assert!(f.started.lock().unwrap().is_empty());
    assert_eq!(calls(&f), 0);
}

#[tokio::test]
async fn a_result_in_the_output_ends_the_wait_without_killing_what_still_runs() {
    // prepare printed its line, but a daemon an env.up started keeps the process alive.
    let f = fake(vec![st(ProcState::Running, None, "building", ""), st(ProcState::Running, None, "building\n{\"ok\":true,\"run\":\"r\"}", "")]);
    let done = |t: &str| t.contains("\"ok\"");
    let mut o = opts(&never, 60);
    o.done = Some(&done);
    let r = wait_long(&f, "box", 7, o).await.unwrap();
    assert_eq!(r, LongResult { exit_code: None, tail: "building\n{\"ok\":true,\"run\":\"r\"}".into(), timed_out: false });
    assert_eq!(calls(&f), 2);
    assert!(killed(&f).is_empty(), "the copy it started stays up");
}

#[tokio::test]
async fn deadline_interrupts_a_status_request_that_never_answers() {
    let mut f = fake(vec![]);
    f.hang_status = true;
    let r = tokio::time::timeout(Duration::from_secs(2), wait_long(&f, "box", 7, opts(&never, 1)))
        .await.expect("a stuck status request overran the deadline").unwrap();
    assert!(r.timed_out);
    assert_eq!(killed(&f), vec![7]);
}

#[tokio::test(start_paused = true)]
async fn cancellation_interrupts_a_progress_callback_that_never_answers() {
    let f = fake(vec![st(ProcState::Running, None, "running", "")]);
    let start = tokio::time::Instant::now();
    let cancelled = || start.elapsed() >= Duration::from_secs(1);
    let tick = |_| std::future::pending().boxed();
    let mut o = opts(&cancelled, 60);
    o.on_tick = Some(&tick);
    let r = tokio::time::timeout(Duration::from_secs(2), wait_long(&f, "box", 7, o))
        .await.expect("a stuck progress callback blocked cancellation").unwrap();
    assert!(r.timed_out);
    assert_eq!(killed(&f), vec![7]);
}

#[tokio::test(start_paused = true)]
async fn a_finished_process_waits_only_for_the_providers_minimum() {
    for minimum in [Duration::ZERO, Duration::from_millis(5), Duration::from_secs(3)] {
        let mut f = fake(vec![st(ProcState::Exited, Some(0), "done", "")]);
        f.min_poll = minimum;
        let mut o = opts(&never, 60);
        o.poll = Duration::from_secs(5);
        let start = tokio::time::Instant::now();
        let r = wait_long(&f, "box", 7, o).await.unwrap();
        assert_eq!(r.exit_code, Some(0));
        assert_eq!(start.elapsed(), minimum);
        assert_eq!(calls(&f), 1);
    }
}

/// Polls double from 25 ms up to the interval and stay there.
#[tokio::test(start_paused = true)]
async fn polls_double_up_to_the_interval() {
    let mut answers = vec![st(ProcState::Running, None, "", ""); 9];
    answers.push(st(ProcState::Exited, Some(0), "", ""));
    let f = fake(answers);
    let mut o = opts(&never, 60);
    o.poll = Duration::from_secs(2);
    let started = tokio::time::Instant::now();
    wait_long(&f, "box", 7, o).await.unwrap();
    // 0 + 25 + 50 + 100 + 200 + 400 + 800 + 1600 + 2000 + 2000 ms
    assert_eq!(started.elapsed(), Duration::from_millis(7175));
    assert_eq!(calls(&f), 10);
}

/// A provider's minimum interval (the hosted service asks for 3 s) holds from the first poll on.
#[tokio::test(start_paused = true)]
async fn a_providers_minimum_interval_holds_from_the_first_poll() {
    let mut f = fake(vec![st(ProcState::Running, None, "", ""), st(ProcState::Exited, Some(0), "", "")]);
    f.min_poll = Duration::from_secs(3);
    let mut o = opts(&never, 60);
    o.poll = Duration::from_secs(2);
    let started = tokio::time::Instant::now();
    wait_long(&f, "box", 7, o).await.unwrap();
    assert_eq!(started.elapsed(), Duration::from_secs(6));
    assert_eq!(calls(&f), 2);
}
