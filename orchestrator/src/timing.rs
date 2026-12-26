//! Best-effort run-scoped timing. A bounded FIFO writes observations on a dedicated connection.
//! A dropped future or dead worker leaves an open row. Journal cache hits do not create spans.
use crate::db::Db;
use anyhow::Result;
use rusqlite::params;
use serde::Deserialize;
use std::{future::Future, time::Instant};

type Job = Box<dyn FnOnce(&rusqlite::Connection) + Send>;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc, Mutex,
};

#[derive(Clone)]
pub(crate) struct Writer(mpsc::SyncSender<Job>);

impl Writer {
    fn start(consume: impl FnOnce(mpsc::Receiver<Job>) + Send + 'static) -> Self {
        let (tx, rx) = mpsc::sync_channel(128);
        let _ = std::thread::Builder::new().name("run-timing".into()).spawn(move || consume(rx));
        Self(tx)
    }
    pub(crate) fn file(path: String) -> Self {
        Self::start(move |rx| {
            let Ok(c) = rusqlite::Connection::open(path) else { return };
            // This connection runs on its own thread, so no run waits for it. Absorb other
            // writes without dropping timing spans, while keeping the wait bounded.
            if c.execute_batch("pragma foreign_keys=on; pragma busy_timeout=1000").is_err() {
                return;
            }
            for task in rx {
                task(&c);
            }
        })
    }
    pub(crate) fn memory(c: Arc<Mutex<rusqlite::Connection>>) -> Self {
        Self::start(move |rx| {
            for task in rx {
                task(&c.lock().expect("test database"));
            }
        })
    }
}

#[derive(Clone)]
struct RunTiming {
    writer: Writer,
    id: i64,
    incomplete: Arc<AtomicBool>,
}
tokio::task_local! { static RUN: RunTiming; }

pub async fn scope<T>(db: &Db, run: Option<i64>, work: impl Future<Output = T>) -> T {
    let Some(id) = run else { return work.await };
    let scope = RunTiming { writer: db.timings.clone(), id, incomplete: Default::default() };
    RUN.scope(scope, work).await
}

fn lost(scope: &RunTiming) {
    if !scope.incomplete.swap(true, Ordering::Relaxed) {
        crate::log("warn", &format!("run {}: timing incomplete", scope.id));
    }
}

pub fn incomplete() {
    let _ = RUN.try_with(lost);
}

/// How long a finishing job waits for the timing thread to flush earlier writes and its ack.
const FINISH_FLUSH: std::time::Duration = std::time::Duration::from_secs(2);

fn enqueue(
    f: impl FnOnce(&rusqlite::Connection, i64) -> rusqlite::Result<()> + Send + 'static,
    done: Option<tokio::sync::oneshot::Sender<()>>,
) -> bool {
    RUN.try_with(|scope| {
        let job_scope = scope.clone();
        let task = Box::new(move |c: &rusqlite::Connection| {
            if f(c, job_scope.id).is_err() {
                lost(&job_scope);
            }
            if job_scope.incomplete.load(Ordering::Relaxed) {
                let _ = c.execute(
                    "insert or ignore into run_spans(run_id,attempt,source_key,phase,outcome) values(?,0,'incomplete','Timing incomplete','incomplete')",
                    [job_scope.id],
                );
            }
            if let Some(tx) = done {
                let _ = tx.send(());
            }
        });
        if scope.writer.0.try_send(task).is_err() {
            lost(scope);
            return false;
        }
        true
    })
    .unwrap_or(false)
}

fn write(f: impl FnOnce(&rusqlite::Connection, i64) -> rusqlite::Result<()> + Send + 'static) {
    enqueue(f, None);
}

/// After a takeover the previous process cannot supply an end timestamp. Preserve its
/// open row, but distinguish that observation from work the new worker is continuing.
pub fn takeover() {
    write(|c, run| {
        c.execute(
            "update run_spans set outcome='interrupted' where run_id=? and source_key like 'worker.%' and ended is null and outcome is null",
            [run],
        )
        .map(|_| ())
    });
}

/// Acknowledges a finished worker observation only after all its earlier writes have run.
/// Waits briefly so the ack is stored before the job leaves `running`, while staying bounded
/// when the timing writer is unavailable.
pub async fn finished() {
    let rx = RUN
        .try_with(|scope| {
            let incomplete = scope.incomplete.clone();
            let (tx, rx) = tokio::sync::oneshot::channel();
            enqueue(
                move |c, run| {
                    c.execute(
                        "update run_spans set outcome=case
                        when r.status='cancelled' and r.error like '%superseded%' then 'superseded'
                        when r.status='cancelled' then 'cancelled' when r.status='failed' then 'error' else 'incomplete' end
                        from runs r where r.id=? and run_id=r.id and ended is null and run_spans.outcome is null
                        and (phase in ('Tester planning','Repair','Retest','Base comparison','Check') or source_key like 'cli.%')",
                        [run],
                    )?;
                    let outcome = if incomplete.load(Ordering::Relaxed) { "incomplete" } else { "ok" };
                    c.execute(
                        "insert into run_spans(run_id,attempt,source_key,phase,outcome) values(?,0,'worker-finished','Timing collection',?)
                        on conflict(run_id,attempt,source_key) do update set outcome=excluded.outcome",
                        params![run, outcome],
                    )
                    .map(|_| ())
                },
                Some(tx),
            )
            .then_some(rx)
        })
        .ok()
        .flatten();
    if let Some(rx) = rx {
        let _ = tokio::time::timeout(FINISH_FLUSH, rx).await;
    }
}

pub fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub struct Span {
    key: String,
    clock: Instant,
}
impl Span {
    pub fn start(attempt: u32, phase: &str) -> Self {
        let key = format!("worker.{:032x}", rand::random::<u128>());
        let source = key.clone();
        let at = now();
        let phase = phase.to_owned();
        write(move |c, run| {
            c.execute("insert into run_spans(run_id,attempt,source_key,phase,started) values(?,?,?,?,?)", params![run, attempt, source, phase, at])
                .map(|_| ())
        });
        Self { key, clock: Instant::now() }
    }
    pub fn end(self, outcome: &str) {
        let (at, ms, outcome) = (now(), self.clock.elapsed().as_millis() as i64, outcome.to_owned());
        write(move |c, run| {
            let outcome = if outcome == "stopped" { terminal_outcome(c,run,outcome,at)? } else { outcome };
            c.execute("update run_spans set ended=?,elapsed_ms=?,outcome=? where run_id=? and source_key=?", params![at, ms, outcome, run, self.key])
                .map(|_| ())
        });
    }
}

pub async fn measured<T>(attempt: u32, phase: &str, work: impl Future<Output = Result<T>>) -> Result<T> {
    let span = Span::start(attempt, phase);
    let r = work.await;
    span.end(if r.is_ok() { "ok" } else { "error" });
    r
}

pub fn successful_prepare(tail: &str) -> bool {
    tail.lines().rev().filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok()).find_map(|v| v["ok"].as_bool()).unwrap_or(false)
}

pub fn step(key: &str) -> Option<(u32, &'static str)> {
    match key {
        "merge" => Some((1, "Checkout and merge")),
        "collect" => Some((0, "Upload")),
        _ => {
            let (attempt, name) = key.strip_prefix('a')?.split_once('.')?;
            let phase = match name {
                "prepare" => "Prepare",
                "finish" => "Judge and tear down",
                "record.videos.run" | "record.clips.run" => "Video encoding",
                "tester" => "Tester",
                _ => return None,
            };
            Some((attempt.parse().ok()?, phase))
        }
    }
}

// Source clocks are milliseconds since the Unix epoch. Accept bounded, typed records only.
#[derive(Deserialize)]
struct Event {
    key: String,
    phase: String,
    detail: Option<String>,
    started: Option<i64>,
    ended: Option<i64>,
    elapsed_ms: Option<i64>,
    outcome: Option<String>,
    cache: Option<String>,
}

/// Prepare already sends a bounded stdout tail on every poll. Persist starts while the command
/// is still running, without another sandbox request. The file fills gaps after takeover.
pub fn prepare_observer(key: &str, journal: crate::journal::Journal) -> impl Fn(String) + Send + Sync {
    let attempt = step(key).map_or(1, |(n, _)| n);
    let previous = std::sync::Mutex::new(String::new());
    move |tail| {
        if tail.lines().any(|line| line == "Timing incomplete") {
            incomplete();
        }
        let events = tail.lines().filter_map(|l| l.strip_prefix("gespann-span ")).collect::<Vec<_>>().join("\n");
        let mut last = previous.lock().expect("prepare events");
        if !events.is_empty() && events != *last {
            sandbox_events(&events, attempt, journal.clone());
            *last = events;
        }
    }
}

pub fn sandbox_events(raw: &str, attempt: u32, journal: crate::journal::Journal) {
    if raw.len() > 256 * 1024 {
        incomplete();
        return;
    }
    // Finish filtering before the writer takes a database connection. Registering a newly
    // issued credential holds the filter while it updates its encrypted journal on that connection.
    let events: Vec<_> = raw.lines().take(2048).filter_map(|line| {
        let mut event = serde_json::from_str::<Event>(line).ok()?;
        event.detail = Some(journal.text(event.detail.as_deref().unwrap_or("")).chars().take(160).collect());
        Some(event)
    }).collect();
    write(move |c, run| {
        let tx = c.unchecked_transaction()?;
        for e in events {
            if !matches!(e.phase.as_str(), "Prepare step" | "Readiness" | "Screenshot" | "Teardown") || !(e.key.len() == 36 && e.key.bytes().enumerate().all(|(i, b)| if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() })) {
                continue;
            }
            let valid = |t: i64| (now() - 86_400_000..=now() + 300_000).contains(&t);
            if !e.started.is_some_and(valid) || e.ended.is_some_and(|t| !valid(t) || Some(t) < e.started) {
                continue;
            }
            let outcome = e.outcome.as_deref().filter(|x| matches!(*x, "ok" | "error"));
            let cache = e.cache.as_deref().filter(|x| matches!(*x, "hit" | "miss"));
            tx.execute("insert into run_spans(run_id,attempt,source_key,phase,detail,started,ended,elapsed_ms,outcome,cache) values(?,?,?,?,?,?,?,?,?,?)
                on conflict(run_id,attempt,source_key) do update set ended=excluded.ended,elapsed_ms=excluded.elapsed_ms,outcome=excluded.outcome,cache=excluded.cache where run_spans.ended is null and excluded.ended is not null",
                params![run,attempt,format!("cli.{}",e.key),e.phase,e.detail,e.started,e.ended,e.elapsed_ms.filter(|v| (0..=86_400_000).contains(v)),outcome,cache])?;
        }
        tx.commit()
    });
}

pub fn planning(attempt: u32) {
    let at = now();
    write(move |c, run| {
        c.execute(
            "insert or ignore into run_spans(run_id,attempt,source_key,phase,started) values(?,?,'plan','Tester planning',?)",
            params![run, attempt, at],
        )
        .map(|_| ())
    });
}

/// Prefer CLI timestamps; snapshots written directly by older testers carry observation times only.
pub fn checks(attempt: u32, raw: Option<&str>) {
    let Some(raw) = raw.filter(|s| s.len() <= 256 * 1024).map(str::to_owned) else { return };
    let at = now();
    write(move |c, run| {
        let Ok(doc) = serde_json::from_str::<serde_json::Value>(&raw) else { return Ok(()) };
        let Some(list) = doc["checks"].as_array().filter(|l| !l.is_empty()) else { return Ok(()) };
        let stamp = |v: &serde_json::Value| v.as_i64().filter(|t| (at - 86_400_000..=at + 60_000).contains(t));
        let tx = c.unchecked_transaction()?;
        tx.execute(
            "update run_spans set ended=?,outcome='ok' where run_id=? and attempt=? and source_key='plan' and ended is null",
            params![stamp(&doc["plannedMs"]).unwrap_or(at), run, attempt],
        )?;
        for check in list.iter().take(100) {
            let Some(expect) = check["expect"].as_str() else { continue };
            let expect = expect.chars().take(300).collect::<String>();
            let state = check["state"].as_str().filter(|s| matches!(*s, "off" | "on")).unwrap_or("");
            let result = check["result"].as_str().filter(|s| matches!(*s, "pass" | "fail" | "blocked"));
            let active = check["result"] == "running";
            if !active && result.is_none() {
                continue;
            }
            let start = stamp(&check["startedMs"]).or_else(|| active.then_some(at));
            let end = result.map(|_| stamp(&check["endedMs"]).unwrap_or(at));
            tx.execute("insert into run_spans(run_id,attempt,source_key,phase,detail,started,ended,outcome) values(?,?,?,'Check',?,?,?,?)
                on conflict(run_id,attempt,source_key) do update set started=coalesce(run_spans.started,excluded.started),ended=excluded.ended,outcome=excluded.outcome where run_spans.ended is null and excluded.ended is not null",
                params![run,attempt,format!("check.{state}.{expect}"),expect,start,end,result])?;
        }
        tx.commit()
    });
}

/// The tester can return a verdict without ever updating progress. Keep that check's result,
/// leaving its clocks unknown rather than inventing a duration at finish.
pub fn verdict_checks(attempt: u32, judged: Option<&serde_json::Value>) {
    let Some(checks) = judged.and_then(|j| j["verdict"]["checks"].as_array()) else {
        return;
    };
    let checks: Vec<_> = checks
        .iter()
        .take(100)
        .filter_map(|check| {
            let outcome = check["result"].as_str().filter(|s| matches!(*s, "pass" | "fail" | "blocked"))?;
            let expect = check["expect"].as_str()?.chars().take(300).collect::<String>();
            let state = check["state"].as_str().filter(|s| matches!(*s, "off" | "on")).unwrap_or("");
            Some((expect, state.to_owned(), outcome.to_owned()))
        })
        .collect();
    write(move |c, run| {
        let tx = c.unchecked_transaction()?;
        for (expect, state, outcome) in checks {
            tx.execute(
                "insert into run_spans(run_id,attempt,source_key,phase,detail,outcome) values(?,?,?,'Check',?,?)
                on conflict(run_id,attempt,source_key) do update set outcome=excluded.outcome where run_spans.outcome is null",
                params![run, attempt, format!("check.{state}.{expect}"), expect, outcome],
            )?;
        }
        tx.commit()
    });
}

/// Resolve the cancellation cause on the timing writer. A later push cannot change
/// the outcome of an operation that was already observed to finish.
fn terminal_outcome(c: &rusqlite::Connection, run: i64, outcome: String, at: i64) -> rusqlite::Result<String> {
    c.query_row("select case when status='cancelled' and (finished is null or round(unixepoch(finished,'subsec')*1000)<=?1)
        then case when error like '%superseded%' then 'superseded' else 'cancelled' end else ?2 end from runs where id=?3",
        params![at,outcome,run], |r| r.get(0))
}

/// One interval for logical work continued by another worker, including the gap in between.
pub fn boundary(n: u32, phase: &str, outcome: Option<&str>) {
    let (phase, outcome, at) = (phase.to_owned(), outcome.map(str::to_owned), now());
    write(move |c, run| {
        if let Some(result) = outcome {
            let result = terminal_outcome(c,run,result,at)?;
            c.execute(
                "update run_spans set ended=?,outcome=? where run_id=? and attempt=? and source_key=? and ended is null",
                params![at, result, run, n, phase],
            )?;
        } else {
            c.execute(
                "insert or ignore into run_spans(run_id,attempt,source_key,phase,started) values(?,?,?,?,?)",
                params![run, n, phase, phase, at],
            )?;
        }
        Ok(())
    });
}

/// Optional lifecycle detail in a remote sandbox service's response, scoped to this request.
pub fn provider_events(body: &serde_json::Value) {
    let Some(events) = body["timings"].as_array() else { return };
    for e in events.iter().take(32) {
        let (Some(phase), Some(start), Some(end), Some(outcome)) =
            (e["phase"].as_str(), e["started"].as_i64(), e["ended"].as_i64(), e["outcome"].as_str())
        else {
            continue;
        };
        if !matches!(
            phase,
            "Sandbox fork" | "Sandbox resume" | "Sandbox provision" | "Sandbox fork request" | "Sandbox provision request" | "Sandbox resume request"
        ) || !matches!(outcome, "ok" | "error")
            || end < start
        {
            continue;
        }
        let (phase, outcome) = (phase.to_owned(), outcome.to_owned());
        write(move |c, run| {
            c.execute(
                "insert into run_spans(run_id,attempt,phase,started,ended,outcome) values(?,1,?,?,?,?)",
                params![run, phase, start, end, outcome],
            )
            .map(|_| ())
        });
    }
}
