//! A job's journal: what lets another orchestrator pick a job up where it was.
//!
//! A job's code runs again from the top after a takeover. `step` returns a finished step's stored result
//! instead of running it again; `long` attaches to the background process an earlier orchestrator
//! started under the same key instead of starting it again. Keys must be the same on every run of the
//! code (e.g. `"a1.tester"` for attempt 1's tester).

use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::Result;
use serde::{de::DeserializeOwned, Serialize};

use crate::db::{Db, Proc};
use crate::output::Output;

pub(crate) const OUTPUT_CREDENTIALS: &str = "output.credentials";
use crate::sandbox::{wait_long, Done, LongResult, ProcState, Sandboxes, Tick, WaitOpts};

#[derive(Clone)]
pub struct Journal {
    db: Db,
    pub job_id: i64,
    /// The job tests a PR from a fork, as read once with the job (`jobs::process`): its sandbox never
    /// hands a sign-in back (codex.rs, agent_auth.rs).
    pub fork: bool,
    /// How often `long` looks at its process; 2 s.
    poll: Duration,
    output: Arc<Mutex<Output>>,
    output_key: Option<String>,
}

pub struct Long<'a> {
    pub timeout: Duration,
    pub cancelled: &'a (dyn Fn() -> bool + Send + Sync),
    pub on_tick: Option<Tick<'a>>,
    /// See `WaitOpts::done`.
    pub done: Option<Done<'a>>,
}

impl Journal {
    pub fn new(db: Db, job_id: i64) -> Journal {
        Journal { db, job_id, fork: false, poll: Duration::from_secs(2), output: Arc::default(), output_key: None }
    }

    pub(crate) fn with_output(mut self, cfg: &crate::config::Config) -> Result<Self> {
        if let Some(sealed) = self.db.step_get(self.job_id, OUTPUT_CREDENTIALS)? {
            let decoded = cfg.open_stored_secret(&sealed)?;
            self.output = Arc::new(Mutex::new(Output::new(serde_json::from_str(&decoded)?, Some(&format!("{}:{}", cfg.session_secret, self.job_id)))));
        }
        self.output_key = Some(cfg.session_secret.clone());
        Ok(self)
    }

    pub(crate) fn remember_output<'a>(&self, values: impl IntoIterator<Item = &'a str>) -> Result<()> {
        let Some(key) = &self.output_key else { return Ok(()) };
        let mut output = self.output.lock().expect("output filter");
        let mut next = output.values.clone();
        next.extend(values.into_iter().filter(|value| !value.is_empty()).map(str::to_string));
        next.sort_unstable();
        next.dedup();
        if next != output.values {
            let sealed = crate::codex::seal(key, &serde_json::to_string(&next)?);
            self.db.step_put(self.job_id, OUTPUT_CREDENTIALS, &sealed)?;
            *output = Output::new(next, Some(&format!("{key}:{}", self.job_id)));
        }
        Ok(())
    }

    pub(crate) fn text(&self, text: &str) -> String {
        self.output.lock().expect("output filter").text(text)
    }

    pub(crate) fn json(&self, value: &mut serde_json::Value, path: &str) {
        self.output.lock().expect("output filter").json(value, path)
    }

    /// The job's PR comes from a fork.
    pub fn with_fork(mut self, fork: bool) -> Journal {
        self.fork = fork;
        self
    }

    /// For tests: poll background processes this often.
    pub fn with_poll(mut self, poll: Duration) -> Journal {
        self.poll = poll;
        self
    }

    /// True when `key` has a stored result.
    pub fn step_done(&self, key: &str) -> Result<bool> {
        Ok(self.db.step_get(self.job_id, key)?.is_some())
    }

    /// The stored result of `key`, if it has one.
    pub fn stored<T: DeserializeOwned>(&self, key: &str) -> Result<Option<T>> {
        match self.db.step_get(self.job_id, key)? {
            Some(stored) => Ok(Some(serde_json::from_str(&stored).map_err(|e| anyhow::anyhow!("journal step {key} of job {}: {e}", self.job_id))?)),
            None => Ok(None),
        }
    }

    /// The stored result of `key`, or runs `f` and stores its result. An error is not stored, so the
    /// step runs again on the next takeover.
    pub async fn step<T, F, Fut>(&self, key: &str, f: F) -> Result<T>
    where
        T: Serialize + DeserializeOwned,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T>>,
    {
        if let Some(stored) = self.db.step_get(self.job_id, key)? {
            return serde_json::from_str(&stored).map_err(|e| anyhow::anyhow!("journal step {key} of job {}: {e}", self.job_id));
        }
        let value = match crate::timing::step(key) {
            Some((n, phase)) => crate::timing::measured(n, phase, f()).await?,
            None => f().await?,
        };
        self.db.step_put(self.job_id, key, &serde_json::to_string(&value)?)?;
        Ok(value)
    }

    /// Runs `command` in the background under `key`, or attaches to the process stored under `key`.
    /// The timeout counts from the process's first start. A finished result is stored like a step's.
    pub async fn long(&self, sb: &dyn Sandboxes, sandbox_id: &str, key: &str, command: &str, opts: Long<'_>) -> Result<LongResult> {
        if let Some(stored) = self.db.step_get(self.job_id, key)? {
            return serde_json::from_str(&stored).map_err(|e| anyhow::anyhow!("journal step {key} of job {}: {e}", self.job_id));
        }
        let span = crate::timing::step(key).map(|(n, phase)| crate::timing::Span::start(n, phase));
        let done = opts.done;
        let result = self.wait_process(sb, sandbox_id, key, command, opts).await;
        if result.as_ref().is_ok_and(|r| r.tail.lines().any(|line| line == "Timing incomplete")) {
            crate::timing::incomplete();
        }
        if let Some(span) = span {
            span.end(match &result {
                Ok(r) if r.timed_out => "stopped",
                Ok(r) if r.exit_code == Some(0) => "ok",
                Ok(r) if r.exit_code.is_none() && done.is_some_and(|f| f(&r.tail)) && crate::timing::successful_prepare(&r.tail) => "ok",
                _ => "error",
            });
        }
        result
    }

    async fn wait_process(&self, sb: &dyn Sandboxes, sandbox_id: &str, key: &str, command: &str, opts: Long<'_>) -> Result<LongResult> {
        let proc = match self.db.proc_get(self.job_id, key)? {
            Some(p) if p.acked => p,
            Some(p) => {
                anyhow::ensure!(sb.recoverable_process_starts(),
                    "The sandbox service cannot confirm whether this process started. A new run needs a fresh sandbox.");
                if deadline_of(&p, opts.timeout) < chrono::Utc::now() || (opts.cancelled)() {
                    // The recorded caller handle can be probed or killed, but never started here.
                    p
                } else if sb.find_process_start(&p.sandbox_id, p.pid).await? {
                    let p = Proc { acked: true, ..p };
                    self.db.proc_put(self.job_id, key, &p)?;
                    p
                } else {
                    self.start(sb, key, command, p).await?
                }
            }
            None => {
                // Cancelled while the caller prepared: the command never starts (as `runLong`).
                if (opts.cancelled)() {
                    let r = LongResult { exit_code: None, tail: String::new(), timed_out: true };
                    self.db.step_put(self.job_id, key, &serde_json::to_string(&r)?)?;
                    return Ok(r);
                }
                // Stored before the start, so a takeover never starts a second process for this key.
                let p = Proc { sandbox_id: sandbox_id.to_string(), pid: crate::sandbox::new_handle(), started: crate::db::now(), acked: false };
                self.db.proc_put(self.job_id, key, &p)?;
                self.start(sb, key, command, p).await?
            }
        };
        let deadline = deadline_of(&proc, opts.timeout);
        // A worker recovering after the deadline can still read a process that already exited.
        // Give it one bounded check before killing anything that may still be running.
        let recovered = if deadline <= chrono::Utc::now() && !(opts.cancelled)() {
            tokio::select! {
                biased;
                _ = crate::sandbox::until_cancelled(opts.cancelled) => None,
                result = tokio::time::timeout(Duration::from_secs(1), sb.status(&proc.sandbox_id, proc.pid, 16_000)) => {
                    result.ok().and_then(Result::ok).filter(|s| s.state != ProcState::Running)
                },
            }
        } else {
            None
        };
        let mut r = if let Some(s) = recovered {
            let tail = if s.stderr.is_empty() { s.stdout } else { format!("{}\n{}", s.stdout, s.stderr) };
            LongResult { exit_code: s.exit_code, tail, timed_out: false }
        } else {
            wait_long(sb, &proc.sandbox_id, proc.pid, WaitOpts { deadline, cancelled: opts.cancelled, on_tick: opts.on_tick, poll: self.poll.max(sb.min_poll()), done: opts.done }).await?
        };
        r.tail = self.text(&r.tail);
        self.db.step_put(self.job_id, key, &serde_json::to_string(&r)?)?;
        Ok(r)
    }

    async fn start(&self, sb: &dyn Sandboxes, key: &str, command: &str, p: Proc) -> Result<Proc> {
        let pid = sb.start_as(&p.sandbox_id, p.pid, command).await?;
        let p = Proc { pid, acked: true, ..p };
        self.db.proc_put(self.job_id, key, &p)?;
        Ok(p)
    }
}

/// When a process's time runs out: its timeout from its first start.
fn deadline_of(p: &Proc, timeout: Duration) -> chrono::DateTime<chrono::Utc> {
    let started = chrono::DateTime::parse_from_rfc3339(&p.started).map(|t| t.with_timezone(&chrono::Utc)).unwrap_or_else(|_| chrono::Utc::now());
    chrono::Duration::from_std(timeout).ok().and_then(|d| started.checked_add_signed(d)).unwrap_or(chrono::DateTime::<chrono::Utc>::MAX_UTC)
}
