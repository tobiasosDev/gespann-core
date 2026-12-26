//! A sandbox host for tests: background commands run until `finished` is set, files live in a map.

#![allow(dead_code)]

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use anyhow::Result;
use async_trait::async_trait;
use gespann_orchestrator::sandbox::{CommandResult, CreateOpts, ProcState, ProcessStatus, Sandboxes};

#[derive(Default)]
pub struct Fake {
    pub starts: AtomicU64,
    pub recoverable_starts: AtomicBool,
    pub finished: AtomicBool,
    /// What a background command prints (stdout).
    pub output: Mutex<String>,
    /// What `exec` prints (stdout).
    pub exec_output: Mutex<String>,
    pub polled: Mutex<Vec<u64>>,
    pub killed: Mutex<Vec<u64>>,
    pub execs: Mutex<Vec<String>>,
    pub started: Mutex<Vec<String>>,
    pub writes: Mutex<Vec<String>>,
    pub removed: Mutex<Vec<String>>,
    pub files: Mutex<HashMap<String, String>>,
    /// Every path `read_file` was asked for.
    pub reads: Mutex<Vec<String>>,
    /// `remove` fails while this is set.
    pub fail_remove: AtomicBool,
    /// Optional scripted `status` replies; when non-empty, each poll pops from the front and repeats the last.
    pub answers: Mutex<VecDeque<Result<ProcessStatus, String>>>,
    pub hang_status: bool,
    pub min_poll: Duration,
}

impl Fake {
    pub fn with_answers(answers: Vec<Result<ProcessStatus, String>>) -> Self {
        Self { answers: Mutex::new(answers.into()), ..Default::default() }
    }
    pub fn file(&self, path: &str) -> Option<String> {
        self.files.lock().unwrap().get(path).cloned()
    }
    pub fn set_file(&self, path: &str, text: &str) {
        self.files.lock().unwrap().insert(path.to_string(), text.to_string());
    }
}

/// Starts an axum test router on an ephemeral loopback port and returns its base URL.
pub async fn serve(app: axum::Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    url
}

#[async_trait]
impl Sandboxes for Fake {
    fn kind(&self) -> &str {
        "fake"
    }
    async fn create(&self, opts: CreateOpts) -> Result<String> {
        Ok(format!("{}-x1", opts.name))
    }
    async fn exists(&self, _: &str) -> Result<bool> {
        Ok(true)
    }
    fn home(&self, _: &str) -> String {
        "/home/user".into()
    }
    async fn ensure_running(&self, _: &str) -> Result<()> {
        Ok(())
    }
    async fn keep_alive(&self, _: &str) -> Result<()> {
        Ok(())
    }
    async fn stop(&self, _: &str) -> Result<()> {
        Ok(())
    }
    async fn remove(&self, id: &str) -> Result<()> {
        if self.fail_remove.load(Ordering::SeqCst) {
            anyhow::bail!("the provider did not answer");
        }
        self.removed.lock().unwrap().push(id.to_string());
        Ok(())
    }
    async fn exec(&self, _: &str, command: &str, _: u64) -> Result<CommandResult> {
        self.execs.lock().unwrap().push(command.to_string());
        if command.starts_with("rm -f ~/.codex/auth.json") {
            self.files.lock().unwrap().remove("/home/user/.codex/auth.json");
        }
        if command.contains("~/.gespann-openrouter-key") {
            self.files.lock().unwrap().remove("/home/user/.gespann-openrouter-key");
        }
        if command.contains("~/.gespann-agent-key") {
            self.files.lock().unwrap().remove("/home/user/.gespann-agent-key");
        }
        if command.contains("~/.grok/auth.json") {
            self.files.lock().unwrap().remove("/home/user/.grok/auth.json");
        }
        if let Some(path) = command.strip_prefix("rm -f '").and_then(|p| p.strip_suffix('\'')) {
            self.files.lock().unwrap().remove(path);
        }
        Ok(CommandResult { exit_code: Some(0), stdout: self.exec_output.lock().unwrap().clone(), ..Default::default() })
    }
    fn recoverable_process_starts(&self) -> bool {
        self.recoverable_starts.load(Ordering::SeqCst)
    }
    async fn start(&self, _: &str, command: &str) -> Result<u64> {
        self.started.lock().unwrap().push(command.to_string());
        Ok(100 + self.starts.fetch_add(1, Ordering::SeqCst))
    }
    async fn status(&self, _: &str, pid: u64, _: usize) -> Result<ProcessStatus> {
        self.polled.lock().unwrap().push(pid);
        if self.hang_status {
            std::future::pending::<()>().await;
        }
        let next = {
            let mut a = self.answers.lock().unwrap();
            if a.len() > 1 { a.pop_front() } else { a.front().cloned() }
        };
        if let Some(next) = next {
            return next.map_err(|e| anyhow::anyhow!(e));
        }
        let done = self.finished.load(Ordering::SeqCst) || self.killed.lock().unwrap().contains(&pid);
        let out = self.output.lock().unwrap().clone();
        Ok(ProcessStatus {
            state: if done { ProcState::Exited } else { ProcState::Running },
            exit_code: if done { Some(0) } else { None },
            stdout: if out.is_empty() { format!("out of {pid}") } else { out },
            stderr: String::new(),
        })
    }
    async fn kill(&self, _: &str, pid: u64) -> Result<()> {
        self.killed.lock().unwrap().push(pid);
        Ok(())
    }
    async fn read_file(&self, _: &str, path: &str) -> Result<Option<String>> {
        self.reads.lock().unwrap().push(path.to_string());
        Ok(self.file(path))
    }
    async fn write_file(&self, _: &str, path: &str, content: &[u8]) -> Result<()> {
        self.writes.lock().unwrap().push(path.to_string());
        self.set_file(path, &String::from_utf8_lossy(content));
        Ok(())
    }
    async fn download(&self, _: &str, _: &str) -> Result<Vec<u8>> {
        Ok(vec![])
    }
    async fn capacity(&self) -> Result<Option<(u32, f64)>> {
        Ok(None)
    }
    async fn start_recording(&self, _: &str, _: &str) -> Result<()> {
        Ok(())
    }
    async fn stop_recording(&self, _: &str) -> Result<()> {
        Ok(())
    }
    fn min_poll(&self) -> Duration {
        self.min_poll
    }
}
