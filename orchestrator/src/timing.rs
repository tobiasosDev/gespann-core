//! Run-scoped timing. A start is committed before work and only the owner of that row ends it.
//! A dropped future or dead worker leaves an open row. Journal cache hits do not create spans.
use crate::db::Db;
use anyhow::Result;
use rusqlite::params;
use serde::Deserialize;
use std::{future::Future, time::Instant};

tokio::task_local! { static RUN: (Db, i64); }

pub async fn scope<T>(db: &Db, run: Option<i64>, work: impl Future<Output = T>) -> T {
    if let Some(id) = run {
        RUN.scope((db.clone(), id), work).await
    } else {
        work.await
    }
}

fn write(f: impl FnOnce(&rusqlite::Connection, i64) -> rusqlite::Result<()>) {
    let _ = RUN.try_with(|(db, run)| {
        if let Err(e) = db.with(|c| f(c, *run)) {
            crate::log("warn", &format!("run {run} timing: {e}"));
        }
    });
}

pub fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub struct Span {
    id: i64,
    clock: Instant,
}
impl Span {
    pub fn start(attempt: u32, phase: &str) -> Self {
        let mut id = 0;
        write(|c, run| {
            c.execute(
                "insert into run_spans(run_id,attempt,phase,started) values(?,?,?,?)",
                params![run, attempt, phase, now()],
            )?;
            id = c.last_insert_rowid();
            Ok(())
        });
        Self { id, clock: Instant::now() }
    }
    pub fn end(self, outcome: &str) {
        if self.id != 0 {
            write(|c, _| {
                c.execute(
                    "update run_spans set ended=?,elapsed_ms=?,outcome=? where id=?",
                    params![now(), self.clock.elapsed().as_millis() as i64, outcome, self.id],
                )
                .map(|_| ())
            });
        }
    }
}

pub async fn measured<T>(attempt: u32, phase: &str, work: impl Future<Output = Result<T>>) -> Result<T> {
    let span = Span::start(attempt, phase);
    let r = work.await;
    span.end(if r.is_ok() { "ok" } else { "error" });
    r
}

pub fn successful_prepare(tail: &str) -> bool {
    tail.lines()
        .rev()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .find_map(|v| v["ok"].as_bool())
        .unwrap_or(false)
}

pub fn step(key: &str) -> Option<(u32, &'static str)> {
    match key {
        "merge" => Some((1, "Checkout and merge")),
        "base.checkout" => Some((3, "Base checkout")),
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
pub fn prepare_observer(key: &str) -> impl Fn(String) + Send + Sync {
    let attempt = step(key).map_or(1, |(n, _)| n);
    let previous = std::sync::Mutex::new(String::new());
    move |tail| {
        let events = tail.lines().filter_map(|l| l.strip_prefix("gespann-span ")).collect::<Vec<_>>().join("\n");
        let mut last = previous.lock().expect("prepare events");
        if !events.is_empty() && events != *last {
            sandbox_events(&events, attempt);
            *last = events;
        }

    }
}

pub fn sandbox_events(raw: &str, attempt: u32) {
    if raw.len() > 256 * 1024 {
        return;
    }
    write(|c, run| {
        let tx = c.unchecked_transaction()?;
        for line in raw.lines().take(2048) {
            let Ok(e) = serde_json::from_str::<Event>(line) else { continue };
            if !matches!(e.phase.as_str(), "Prepare step" | "Readiness" | "Screenshot" | "Teardown") || e.key.len() != 36 {
                continue;
            }
            let valid = |t: i64| (now() - 86_400_000..=now() + 300_000).contains(&t);
            if !e.started.is_some_and(valid) || e.ended.is_some_and(|t| !valid(t) || Some(t) < e.started) {
                continue;
            }
            let outcome = e.outcome.as_deref().filter(|x| matches!(*x, "ok" | "error"));
            let cache = e.cache.as_deref().filter(|x| matches!(*x, "hit" | "miss"));
            let detail = e.detail.unwrap_or_default().chars().take(160).collect::<String>();
            tx.execute("insert into run_spans(run_id,attempt,source_key,phase,detail,started,ended,elapsed_ms,outcome,cache) values(?,?,?,?,?,?,?,?,?,?)
                on conflict(run_id,attempt,source_key) do update set ended=excluded.ended,elapsed_ms=excluded.elapsed_ms,outcome=excluded.outcome,cache=excluded.cache where run_spans.ended is null and excluded.ended is not null",
                params![run,attempt,format!("cli.{}",e.key),e.phase,detail,e.started,e.ended,e.elapsed_ms.filter(|v| (0..=86_400_000).contains(v)),outcome,cache])?;
        }
        tx.commit()
    });
}

pub fn planning(attempt: u32) {
    write(|c, run| {
        c.execute(
            "insert or ignore into run_spans(run_id,attempt,source_key,phase,started) values(?,?,'plan','Tester planning',?)",
            params![run, attempt, now()],
        )
        .map(|_| ())
    });
}

/// Prefer CLI timestamps; snapshots written directly by older testers carry observation times only.
pub fn checks(attempt: u32, raw: Option<&str>) {
    let Some(doc) = raw.and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok()) else {
        return;
    };
    let Some(list) = doc["checks"].as_array().filter(|l| !l.is_empty()) else {
        return;
    };
    let at = now();
    let stamp = |v: &serde_json::Value| v.as_i64().filter(|t| (at - 86_400_000..=at + 60_000).contains(t));
    write(|c, run| {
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
    write(|c, run| {
        let tx = c.unchecked_transaction()?;
        for check in checks.iter().take(100) {
            let (Some(expect), Some(outcome)) = (check["expect"].as_str(), check["result"].as_str()) else {
                continue;
            };
            if !matches!(outcome, "pass" | "fail" | "blocked") {
                continue;
            }
            let expect = expect.chars().take(300).collect::<String>();
            let state = check["state"].as_str().filter(|s| matches!(*s, "off" | "on")).unwrap_or("");
            tx.execute(
                "insert into run_spans(run_id,attempt,source_key,phase,detail,outcome) values(?,?,?,'Check',?,?)
                on conflict(run_id,attempt,source_key) do update set outcome=excluded.outcome where run_spans.outcome is null",
                params![run, attempt, format!("check.{state}.{expect}"), expect, outcome],
            )?;
        }
        tx.commit()
    });
}

/// One interval for logical work continued by another worker, including the gap in between.
pub fn boundary(n: u32, phase: &str, outcome: Option<&str>) {
    write(|c, run| {
        if let Some(result) = outcome {
            c.execute(
                "update run_spans set ended=?,outcome=? where run_id=? and attempt=? and source_key=? and ended is null",
                params![now(), result, run, n, phase],
            )?;
        } else {
            c.execute(
                "insert or ignore into run_spans(run_id,attempt,source_key,phase,started) values(?,?,?,?,?)",
                params![run, n, phase, phase, now()],
            )?;
        }
        Ok(())
    });
}

/// Optional lifecycle detail in a remote sandbox service's response, scoped to this request.
pub fn provider_events(body: &serde_json::Value) {
    let Some(events) = body["timings"].as_array() else { return };
    for e in events.iter().take(32) {
        let (Some(phase), Some(start), Some(end), Some(outcome)) = (e["phase"].as_str(), e["started"].as_i64(), e["ended"].as_i64(), e["outcome"].as_str())
        else {
            continue;
        };
        if !matches!(phase, "Sandbox fork" | "Sandbox resume" | "Sandbox provision") || !matches!(outcome, "ok" | "error") || end < start {
            continue;
        }
        write(|c, run| {
            c.execute(
                "insert into run_spans(run_id,attempt,phase,started,ended,outcome) values(?,1,?,?,?,?)",
                params![run, phase, start, end, outcome],
            )
            .map(|_| ())
        });
    }
}
