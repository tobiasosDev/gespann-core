//! The shared SQLite database. The UI (`src/server/db.ts`) owns the schema of its tables; the
//! orchestrator adds its own (`job_steps`, `job_procs`, `outbox`) and the `jobs.owner` column.
//! WAL and a busy timeout, as the UI opens it, so both processes write side by side.

use std::sync::{Arc, Mutex};

use anyhow::Result;
use rusqlite::types::Value;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};

use crate::codex::Provider;

/// `new Date().toISOString()`: `2026-11-26T09:39:51.049Z`.
pub fn now() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Project {
    pub id: i64,
    pub owner_id: i64,
    pub installation_id: i64,
    pub repo: String,
    pub default_branch: String,
    pub criteria: String,
    pub confirmed_gate: bool,
    pub model: Option<String>,
    pub sandbox_id: Option<String>,
    pub bundle: i64,
    pub setup: String,
    pub setup_error: Option<String>,
    pub recipe: Option<String>,
    pub notes: Option<String>,
    pub viewports: String,
    /// "linux" or "macos" (`sandbox::Platform`); empty in a database from before platforms.
    pub platform: String,
    /// Lite projects: the absolute path of the git repository on the host, which the UI bundles for the
    /// sandbox (`POST /internal/projects/:id/bundle`). None: a GitHub project.
    pub source: Option<String>,
    /// Building blocks the team chose on the Setup page, JSON `{"postgres":"use"}`; empty: the setup decides.
    pub kits: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Run {
    pub id: i64,
    pub project_id: i64,
    pub pr: i64,
    pub head: String,
    pub base: String,
    pub base_ref: String,
    pub status: String,
    pub outcome: Option<String>,
    pub check_run_id: Option<i64>,
    pub token: String,
    pub error: Option<String>,
    pub progress: Option<String>,
    pub conflict: Option<String>,
    /// The PR comes from a fork: the run never gets the project's keys for outside services (docs/access.md).
    pub fork: bool,
    /// The target commit the server recorded when it queued the run: the server decides the run's keys from
    /// the files changed since it. None from a server older than the approved key policy.
    pub access_base: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Job {
    pub id: i64,
    pub project_id: i64,
    /// "setup", "suggest", "run" or the retired "login".
    pub kind: String,
    pub status: String,
    pub run_id: Option<i64>,
    pub started: Option<String>,
    pub finished: Option<String>,
    pub not_before: Option<String>,
    pub restarts: i64,
    pub owner: Option<String>,
}

impl Job {
    pub(crate) fn is_preflight(&self) -> bool {
        self.kind == "run" && self.started.is_none()
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Slot {
    pub id: i64,
    pub project_id: i64,
    pub sandbox_id: String,
    pub job_id: Option<i64>,
    pub bundle: i64,
    /// Made for one run of a PR from a fork: never handed to another job, deleted when its job ends.
    pub fork: bool,
    pub provider: Option<String>,
}

#[derive(Debug)]
pub(crate) struct SandboxCreate {
    pub key: String,
    pub provider: String,
    pub sandbox_id: Option<String>,
    pub created: String,
    cleanup_tries: i64,
}

/// Work a provider must confirm before a slot can return to the pool.
#[derive(Debug)]
pub struct SlotCleanup {
    pub scope: Option<String>,
    pub slot_id: i64,
    pub sandbox_id: String,
    pub provider: String,
    pub remove: bool,
    /// An SSH copy's finish command and expected run, when teardown was unconfirmed.
    pub teardown: Option<String>,
}

/// A background command a job started under a journal key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Proc {
    pub sandbox_id: String,
    pub pid: u64,
    /// When it started (`now()` format); its timeout counts from here, across restarts.
    pub started: String,
    /// The provider durably accepted the start. A worker recovering an unconfirmed start uses the
    /// same handle with a provider that can deduplicate it, or retires the sandbox.
    pub acked: bool,
}

#[derive(Debug, Clone)]
pub struct OutboxItem {
    pub id: i64,
    /// "ended": `POST /internal/jobs/<payload.jobId>/ended`.
    pub kind: String,
    pub payload: String,
}

/// Columns to change: `(name, value)`. Names are fixed strings from the code, never input.
pub type Fields<'a> = &'a [(&'a str, Value)];

pub fn text(s: impl Into<String>) -> Value {
    Value::Text(s.into())
}
pub fn opt_text(s: Option<impl Into<String>>) -> Value {
    s.map(|s| Value::Text(s.into())).unwrap_or(Value::Null)
}
pub fn int(n: i64) -> Value {
    Value::Integer(n)
}

/// SQL over `users`: the owner's agent can run on the provider they chose (`AGENT_READY` in src/server/db.ts).
pub const AGENT_READY: &str = "(case agent when 'openrouter' then openrouter_key is not null and openrouter_model is not null when 'claude' then claude_key is not null when 'copilot' then copilot_key is not null when 'grok' then grok_key is not null or grok_auth is not null else codex_state = 'connected' end)";

/// The users columns of Claude Code, Copilot and Grok: sealed key, its label, the chosen model.
/// Plus the device-code sign-ins of Copilot and Grok (state and progress for the UI) and Grok's sealed auth.json.
pub const AGENT_COLUMNS: [&str; 14] = [
    "claude_key text",
    "claude_label text",
    "claude_model text",
    "copilot_key text",
    "copilot_label text",
    "copilot_model text",
    "grok_key text",
    "grok_label text",
    "grok_model text",
    "copilot_login_state text",
    "copilot_login text",
    "grok_login_state text",
    "grok_login text",
    "grok_auth text",
];

/// Tokens one agent step used, as Codex reports them in its `turn.completed` line. `input` includes `cached`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
pub struct Usage {
    #[serde(rename = "input_tokens", default)]
    pub input: i64,
    #[serde(rename = "cached_input_tokens", default)]
    pub cached: i64,
    #[serde(rename = "output_tokens", default)]
    pub output: i64,
}

/// The owner's agent provider from Settings, with that provider's model (Codex: the Codex model) and,
/// for OpenRouter, the model's context size. Keys stay in the database (`Db::agent_key`).
#[derive(Debug, Clone, Default)]
pub struct AgentRow {
    pub provider: Provider,
    pub model: Option<String>,
    pub context: Option<i64>,
    /// Grok signed in with xAI and has no API key: its steps use the sealed auth.json.
    pub auth: bool,
}

/// The UI's tables as `src/server/db.ts` makes them (SCHEMA plus the columns added later), for tests.
const UI_SCHEMA: &str = "
create table if not exists settings (key text primary key, value text not null);
create table if not exists users (
  id integer primary key, github_id integer unique not null, login text not null,
  name text, avatar text, created text not null,
  codex_state text not null default 'none', codex_login text, codex_auth text, codex_account text, codex_model text,
  repos_synced text, max_jobs integer, job_cap integer, job_priority integer,
  agent text not null default 'codex', openrouter_key text, openrouter_label text, openrouter_model text, openrouter_context integer,
  claude_key text, claude_label text, claude_model text, copilot_key text, copilot_label text, copilot_model text, grok_key text, grok_label text, grok_model text,
  copilot_login_state text, copilot_login text, grok_login_state text, grok_login text, grok_auth text);
create table if not exists projects (
  id integer primary key, owner_id integer not null references users(id), installation_id integer not null,
  repo text not null unique, repo_id integer not null, default_branch text not null,
  criteria text not null default '', model text, sandbox_id text,
  codex text not null default 'none', codex_login text,
  setup text not null default 'none', setup_error text, recipe text, notes text,
  active integer not null default 0, created text not null,
  suggestion text, bundle integer not null default 0, viewports text not null default '', gate integer not null default 0,
  platform text not null default 'linux', target_images integer not null default 1,
  branches text, source text, kits text not null default '');
create table if not exists runs (
  id integer primary key, project_id integer not null references projects(id), pr integer not null, title text,
  head text not null, base text not null, base_ref text not null,
  status text not null, outcome text, verdict text, check_run_id integer, comment_id integer,
  token text not null, files text not null default '[]',
  created text not null, started text, finished text, error text, conflict text,
  progress text, media_cleared text, fork integer not null default 0, branch text, obsolete integer not null default 0);
create table if not exists run_publications (
  run_id integer primary key references runs(id) on delete cascade,
  tries integer not null default 0, due text not null default '', error text, revision integer not null default 0);
create index if not exists runs_project on runs(project_id, id);
create table if not exists jobs (
  id integer primary key, project_id integer not null references projects(id), kind text not null,
  status text not null, run_id integer references runs(id),
  created text not null, started text, finished text, error text, log text not null default '',
  restarts integer not null default 0, heartbeat text, procs text not null default '[]', ended_noted text, not_before text, waiting text, waiting_priority integer);
create index if not exists jobs_status on jobs(status, id);
create table if not exists slots (
  id integer primary key, project_id integer not null references projects(id), sandbox_id text not null,
  job_id integer, bundle integer not null default 0, fork integer not null default 0);
create table if not exists project_access (
  project_id integer not null references projects(id), name text not null,
  sealed text not null, hint text not null, updated text not null, primary key (project_id, name));
create table if not exists releases (
  id integer primary key autoincrement, project_id integer not null references projects(id), token text not null unique,
  start_day text not null, end_day text not null, instructions text not null default '', content text not null,
  job_id integer, published text, created text not null, updated text not null);
";

/// The orchestrator's own tables.
const OWN_SCHEMA: &str = "
create table if not exists run_spans (
  id integer primary key, run_id integer not null references runs(id) on delete cascade,
  attempt integer not null, phase text not null, detail text, source_key text,
  started integer, ended integer, elapsed_ms integer, outcome text, cache text,
  unique(run_id,attempt,source_key));
create index if not exists spans_run on run_spans(run_id,started);

create table if not exists sandbox_intervals (
  id integer primary key, job_id integer not null references jobs(id) on delete cascade,
  ready_ms integer not null, elapsed_ms integer
);
create index if not exists sandbox_intervals_job on sandbox_intervals(job_id);
create table if not exists ci_check_changes (
  repo_id integer not null, head text not null, revision integer not null, primary key (repo_id, head));
-- The tokens one Codex step used (its `turn.completed` line), keyed by the step so a takeover records it once.
-- `input` includes `cached`. Steps of other agents (Claude Code, Copilot, Grok) record nothing.
create table if not exists agent_usage (
  job_id integer not null references jobs(id) on delete cascade, step text not null,
  provider text not null, model text, input integer not null, cached integer not null, output integer not null,
  created text not null, primary key (job_id, step));
create table if not exists job_steps (job_id integer not null, key text not null, result text not null, primary key (job_id, key));
create table if not exists job_procs (job_id integer not null, key text not null, sandbox_id text not null, pid integer not null, started text not null, acked integer not null default 1, primary key (job_id, key));
create table if not exists outbox (id integer primary key, kind text not null, payload text not null, created text not null, tries integer not null default 0, next_try text, done text);
create trigger if not exists sandbox_first_ready after insert on sandbox_intervals
when not exists(select 1 from sandbox_intervals where job_id = new.job_id and id < new.id)
begin
  insert into outbox(kind, payload, created, next_try) values
    ('sandbox_ready', json_object('jobId',new.job_id), strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'));
end;
create index if not exists outbox_due on outbox(done, next_try);
-- doomed_sandboxes had other shapes on unmerged heads of the fork PR: never read, dropped.
drop table if exists doomed_sandboxes;
create table if not exists sandbox_creates (
    key text primary key, provider text not null, job_id integer, sandbox_id text, created text not null, retired integer not null default 0
);
create unique index if not exists sandbox_create_job on sandbox_creates (provider, job_id) where job_id is not null;
create table if not exists slot_cleanup (
  slot_id integer not null, sandbox_id text not null, provider text not null, remove integer not null,
  teardown text, next_try text not null, attempts integer not null default 0, project_id integer,
  primary key (slot_id, sandbox_id));
create index if not exists slot_cleanup_due on slot_cleanup(next_try);
create table if not exists model_grants (
    job integer not null references jobs(id) on delete cascade, step text not null, launch text not null, provider text not null,
    upstream text not null, credential text not null, token_hash text not null, sealed_token text not null,
    expires integer not null, fault text, transport_fault text, reached integer not null default 0,
    calls integer not null default 0, settled integer not null default 0, completed integer not null default 0, primary key (job, step)
);
create table if not exists credential_writes (
    id integer primary key autoincrement, job integer not null references jobs(id) on delete cascade, key text not null, what text not null,
    class text not null, state text not null
);
create index if not exists credential_writes_job on credential_writes (job, key);
create table if not exists credential_leases (job integer not null references jobs(id) on delete cascade, restarts integer not null, primary key (job, restarts));
create table if not exists login_renewals (user_id integer not null, provider text not null, holder text not null, expires integer not null, primary key (user_id, provider));
create table if not exists refresh_sandboxes (provider text not null, sandbox_id text not null, owner text not null, lease_until text not null, created text not null, primary key (provider, sandbox_id));
";

/// `HH:MM:SS line\n`, as `appendLog` writes it.
fn log_line(line: &str) -> String {
    format!("{} {line}\n", &now()[11..19])
}

/// When an outbox item that failed `tries` times is tried again: 5 s doubling, at most 10 minutes.
fn outbox_backoff(tries: i64) -> chrono::Duration {
    let secs = 5i64.saturating_mul(1i64 << tries.clamp(0, 20)).min(600);
    chrono::Duration::seconds(secs)
}

fn ts(t: chrono::DateTime<chrono::Utc>) -> String {
    t.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

fn project_row(r: &rusqlite::Row) -> rusqlite::Result<Project> {
    Ok(Project {
        id: r.get("id")?,
        owner_id: r.get("owner_id")?,
        installation_id: r.get("installation_id")?,
        repo: r.get("repo")?,
        default_branch: r.get("default_branch")?,
        criteria: r.get("criteria")?,
        confirmed_gate: r.get::<_, i64>("gate").unwrap_or_default() == 2,
        model: r.get("model")?,
        sandbox_id: r.get("sandbox_id")?,
        bundle: r.get("bundle")?,
        setup: r.get("setup")?,
        setup_error: r.get("setup_error")?,
        recipe: r.get("recipe")?,
        notes: r.get("notes")?,
        viewports: r.get("viewports")?,
        // The UI adds the column; an orchestrator that runs before it reads every project as Linux.
        platform: r.get("platform").unwrap_or_default(),
        source: r.get("source")?,
        // The UI adds the column; before it, no project has chosen a block.
        kits: r.get("kits").unwrap_or_default(),
    })
}

fn run_row(r: &rusqlite::Row) -> rusqlite::Result<Run> {
    Ok(Run {
        id: r.get("id")?,
        project_id: r.get("project_id")?,
        pr: r.get("pr")?,
        head: r.get("head")?,
        base: r.get("base")?,
        base_ref: r.get("base_ref")?,
        status: r.get("status")?,
        outcome: r.get("outcome")?,
        check_run_id: r.get("check_run_id")?,
        token: r.get("token")?,
        error: r.get("error")?,
        progress: r.get("progress")?,
        conflict: r.get("conflict")?,
        // The UI adds the column; before it, no run came from a fork (the UI refused them).
        fork: r.get::<_, Option<i64>>("fork").ok().flatten().unwrap_or(0) != 0,
        // The server adds the column with the approved key policy.
        access_base: r.get::<_, Option<String>>("access_base").ok().flatten(),
    })
}

fn queue_outbox(conn: &rusqlite::Connection, kind: &str, payload: serde_json::Value, at: &str) -> rusqlite::Result<()> {
    conn.execute("insert into outbox (kind, payload, created, next_try) values (?, ?, ?, ?)", rusqlite::params![kind, payload.to_string(), at, at])?;
    Ok(())
}

fn job_row(r: &rusqlite::Row) -> rusqlite::Result<Job> {
    Ok(Job {
        id: r.get("id")?,
        project_id: r.get("project_id")?,
        kind: r.get("kind")?,
        status: r.get("status")?,
        run_id: r.get("run_id")?,
        started: r.get("started")?,
        finished: r.get("finished")?,
        not_before: r.get("not_before")?,
        restarts: r.get("restarts")?,
        owner: r.get("owner")?,
    })
}

fn create_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<SandboxCreate> {
    Ok(SandboxCreate { key: r.get(0)?, provider: r.get(1)?, sandbox_id: r.get(2)?, created: r.get(3)?, cleanup_tries: r.get(4)? })
}

fn slot_cleanup_row(r: &rusqlite::Row) -> rusqlite::Result<SlotCleanup> {
    Ok(SlotCleanup {
        slot_id: r.get(0)?,
        sandbox_id: r.get(1)?,
        provider: r.get(2)?,
        remove: r.get(3)?,
        teardown: r.get(4)?,
        scope: r.get(6)?,
    })
}

fn slot_row(r: &rusqlite::Row) -> rusqlite::Result<Slot> {
    Ok(Slot { id: r.get("id")?, project_id: r.get("project_id")?, sandbox_id: r.get("sandbox_id")?, job_id: r.get("job_id")?, bundle: r.get("bundle")?, fork: r.get::<_, i64>("fork")? != 0, provider: r.get("provider")? })
}

/// `update <table> set a = ?, b = ? where id = ?`.
fn update(conn: &rusqlite::Connection, table: &str, id: i64, fields: Fields) -> rusqlite::Result<()> {
    if fields.is_empty() {
        return Ok(());
    }
    let set = fields.iter().map(|(k, _)| format!("{k} = ?")).collect::<Vec<_>>().join(", ");
    let mut params: Vec<&dyn rusqlite::ToSql> = fields.iter().map(|(_, v)| v as &dyn rusqlite::ToSql).collect();
    params.push(&id);
    conn.execute(&format!("update {table} set {set} where id = ?"), params.as_slice())?;
    Ok(())
}

fn has_column(conn: &rusqlite::Connection, table: &str, col: &str) -> rusqlite::Result<bool> {
    conn.query_row("select exists(select 1 from pragma_table_info(?1) where name = ?2)", rusqlite::params![table, col], |r| r.get(0))
}

fn run_can_attach_evidence(conn: &rusqlite::Connection, run: &Run) -> rusqlite::Result<bool> {
    let obsolete_clause = if has_column(conn, "runs", "obsolete")? { " and obsolete = 0" } else { "" };
    let sql = format!(
        "select exists(select 1 from runs where id = ?1 and status = 'done' and media_cleared is null{obsolete_clause} \
         and not exists(select 1 from runs newer where newer.project_id = ?2 and newer.pr = ?3 and newer.id > ?1))"
    );
    conn.query_row(&sql, rusqlite::params![run.id, run.project_id, run.pr], |r| r.get::<_, bool>(0))
}

fn owns_job(conn: &rusqlite::Connection, job: &Job) -> rusqlite::Result<bool> {
    conn.query_row(
        "select exists(select 1 from jobs where id = ? and status = 'running' and owner is ? and restarts = ? and started is ?)",
        rusqlite::params![job.id, job.owner, job.restarts, job.started],
        |r| r.get(0),
    )
}

fn table_exists(conn: &rusqlite::Connection, name: &str) -> rusqlite::Result<bool> {
    conn.query_row("select count(*) from sqlite_master where type = 'table' and name = ?", [name], |r| r.get::<_, i64>(0)).map(|n| n > 0)
}

/// Adds only columns missing from the schema inspected under the migration write lock.
fn add_columns<'a>(
    conn: &rusqlite::Connection,
    table: &str,
    columns: impl IntoIterator<Item = &'a str>,
) -> rusqlite::Result<()> {
    let mut st = conn.prepare(&format!("pragma table_info({table})"))?;
    let names = st
        .query_map([], |r| r.get::<_, String>("name"))?
        .collect::<rusqlite::Result<std::collections::HashSet<_>>>()?;
    for column in columns {
        let name = column.split_ascii_whitespace().next().expect("column name");
        if !names.contains(name) {
            conn.execute_batch(&format!("alter table {table} add column {column}"))?;
        }
    }
    if let Err(e) = conn.execute_batch("alter table slots add column provider text") {
        if !e.to_string().contains("duplicate column") {
            return Err(e);
        }
    }
    for column in ["cleanup_tries integer not null default 0", "cleanup_after text"] {
        if let Err(e) = conn.execute_batch(&format!("alter table sandbox_creates add column {column}")) {
            if !e.to_string().contains("duplicate column") {
                return Err(e);
            }
        }
    }
    Ok(())
}

/// Also installed by the server, so either deploy order captures old and new workers' writes.
const ORCHESTRATOR_BEATS_SCHEMA: &str = "
create table if not exists orchestrator_beats (
    instance text primary key, value text not null, stamp text not null default (lower(hex(randomblob(16))))
);
create trigger if not exists orchestrator_beat_insert after insert on settings when new.key = 'orchestrator'
begin
    insert into orchestrator_beats (instance, value)
    values (coalesce(json_extract(case when json_valid(new.value) then new.value end, '$.instance'), 'legacy'), new.value)
    on conflict(instance) do update set value = excluded.value, stamp = excluded.stamp;
end;
create trigger if not exists orchestrator_beat_update after update of value on settings when new.key = 'orchestrator'
begin
    insert into orchestrator_beats (instance, value)
    values (coalesce(json_extract(case when json_valid(new.value) then new.value end, '$.instance'), 'legacy'), new.value)
    on conflict(instance) do update set value = excluded.value, stamp = excluded.stamp;
end;
insert or ignore into orchestrator_beats (instance, value)
select coalesce(json_extract(case when json_valid(value) then value end, '$.instance'), 'legacy'), value
from settings where key = 'orchestrator';
";

/// The orchestrator's tables and the worker columns an older UI may lack.
fn ensure_own(conn: &mut rusqlite::Connection) -> rusqlite::Result<()> {
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    // An unreleased build kept one credential_writes row per step (a retry overwrote it). Its rows move
    // aside; the jobs they belong to have no lease rows either, so their runs stay unknown.
    let one_row_per_step: i64 = tx.query_row("select count(*) from pragma_table_info('credential_writes') where name = 'key' and not exists (select 1 from pragma_table_info('credential_writes') where name = 'id')", [], |r| r.get(0))?;
    if one_row_per_step > 0 {
        tx.execute_batch("drop table if exists credential_writes_unreleased; alter table credential_writes rename to credential_writes_unreleased;")?;
    }
    tx.execute_batch(OWN_SCHEMA)?;
    tx.execute_batch(ORCHESTRATOR_BEATS_SCHEMA)?;
    add_columns(&tx, "jobs", ["owner text"])?;
    add_columns(
        &tx,
        "users",
        ["job_cap integer", "job_priority integer", "codex_model text", "agent text not null default 'codex'", "openrouter_key text", "openrouter_label text", "openrouter_model text", "openrouter_context integer"]
            .into_iter()
            .chain(AGENT_COLUMNS),
    )?;
    add_columns(&tx, "outbox", ["parked text", "last_error text"])?;
    // A sentence when a tester credential was written into the run's sandbox; 1 when the run's worker
    // records that (credential_note.rs).
    add_columns(&tx, "runs", ["credential_note text", "credential_record integer"])?;
    add_columns(&tx, "users", ["codex_login_request text", "copilot_login_request text", "grok_login_request text"])?;
    for (state, progress, request) in [
        ("codex_state", "codex_login", "codex_login_request"),
        ("copilot_login_state", "copilot_login", "copilot_login_request"),
        ("grok_login_state", "grok_login", "grok_login_request"),
    ] {
        // An upgrade restarts pending sign-ins with new codes and assigns each its own request.
        tx.execute(&format!("update users set {request} = lower(hex(randomblob(16))), {progress} = null where {state} = 'pending' and {request} is null"), [])?;
    }
    add_columns(&tx, "slots", ["fork integer not null default 0"])?;
    add_columns(&tx, "projects", ["source text"])?;
    add_columns(&tx, "runs", ["ci_failed text"])?;
    // Jobs from before `acked` already confirmed every process they recorded.
    add_columns(&tx, "job_procs", ["acked integer not null default 1"])?;
    add_columns(&tx, "slot_cleanup", ["attempts integer not null default 0", "project_id integer", "scope text"])?;
    tx.execute_batch(
        "update slot_cleanup set project_id = (
           select s.project_id from slots s where s.id = slot_cleanup.slot_id and s.sandbox_id = slot_cleanup.sandbox_id
         ) where project_id is null;
         create index if not exists slot_cleanup_project on slot_cleanup(project_id);",
    )?;
    // Model calls whose whole answer reached the client (model_relay.rs), on a table an earlier build made.
    add_columns(&tx, "model_grants", ["completed integer not null default 0", "transport_fault text"])?;
    tx.commit()
}

fn pragmas(conn: &rusqlite::Connection) -> rusqlite::Result<()> {
    conn.execute_batch("pragma foreign_keys = on; pragma busy_timeout = 5000;")?;
    conn.query_row("pragma journal_mode = wal", [], |r| r.get::<_, String>(0))?;
    Ok(())
}

/// A late stop reply that confirmed the stop: the interval it prices and the quarantine, with the
/// retry time it was given, that it lifts.
pub(crate) struct LateConfirmation<'a> {
    pub interval: Option<(i64, i64)>,
    pub work: &'a SlotCleanup,
    pub until: &'a str,
}

#[derive(Clone)]
pub struct Db {
    conn: Arc<Mutex<rusqlite::Connection>>,
    pub(crate) timings: crate::timing::Writer,
}

/// A rotating login can be renewed by only one worker at a time. If the worker
/// exits, the lease outlasts the HTTP request timeout and can then be reclaimed.
pub struct RenewalLease {
    db: Db,
    holder: String,
}

impl Drop for RenewalLease {
    fn drop(&mut self) {
        let _ = self.db.with(|c| c.execute("delete from login_renewals where holder=?", [&self.holder]));
    }
}

// A queued run that has never started needs preflight until its head has a fresh CI decision from the
// current webhook revision. Use SQLite's clock so a claim waiting on a writer still checks expiry.
const NEEDS_PREFLIGHT: &str = "j.kind = 'run' and j.started is null and not exists (
    select 1 from job_steps s join runs r on r.id = j.run_id
    left join ci_check_changes ci on ci.repo_id = p.repo_id and ci.head = r.head
    where s.job_id = j.id and s.key = 'ci.ready' and r.status = 'queued'
      and json_extract(s.result, '$[0]') = r.head
      and json_extract(s.result, '$[1]') = coalesce(ci.revision, 0)
      and json_extract(s.result, '$[2]') > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
)";
const QUEUE_ELIGIBLE: &str = "j.status = 'queued'
    and not exists (select 1 from slot_cleanup q where q.project_id = j.project_id and q.provider like '%:ssh')
    and (j.not_before is null or j.not_before <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    and not exists (select 1 from jobs r where r.project_id = j.project_id and r.status = 'running' and (r.kind = 'setup' or j.kind = 'setup'))
    and not exists (select 1 from jobs s where s.project_id = j.project_id and s.kind = 'setup' and s.status = 'queued' and s.id < j.id)";
const STALE_LEASE: &str = "(owner is null or heartbeat is null or heartbeat < ?1) and (owner is null or owner != ?2)";

impl Db {
    /// Opens the database the UI made (it must exist, with its schema) and adds the orchestrator's tables.
    pub fn open(path: &str) -> Result<Db> {
        let mut conn = rusqlite::Connection::open(path)?;
        pragmas(&conn)?;
        if !table_exists(&conn, "jobs")? || !table_exists(&conn, "users")? {
            anyhow::bail!("no gespann tables yet: start the UI (gespann serve) first, it creates them");
        }
        ensure_own(&mut conn)?;
        Ok(Db { conn: Arc::new(Mutex::new(conn)), timings: crate::timing::Writer::file(path.to_owned()) })
    }

    /// For tests: a fresh database with the UI's tables as `src/server/db.ts` makes them (the columns the orchestrator uses).
    pub fn memory() -> Result<Db> {
        let mut conn = rusqlite::Connection::open_in_memory()?;
        pragmas(&conn)?;
        conn.execute_batch(UI_SCHEMA)?;
        ensure_own(&mut conn)?;
        let conn = Arc::new(Mutex::new(conn));
        Ok(Db { timings: crate::timing::Writer::memory(conn.clone()), conn })
    }

    /// Runs `f` with the connection (tests and one-off queries).
    pub fn with<T>(&self, f: impl FnOnce(&rusqlite::Connection) -> rusqlite::Result<T>) -> Result<T> {
        let conn = self.conn.lock().expect("db lock");
        Ok(f(&conn)?)
    }

    // ---- projects, runs, users

    pub fn project(&self, id: i64) -> Result<Option<Project>> {
        self.with(|c| c.query_row("select * from projects where id = ?", [id], project_row).optional())
    }
    pub fn update_project(&self, id: i64, fields: Fields) -> Result<()> {
        self.with(|c| update(c, "projects", id, fields))
    }
    /// A setup's result: the project's fields with its recipe, and the recipe once more under the job
    /// (journal step `saved-recipe`), in one transaction. The server reads the job's own copy to approve a first
    /// setup's list, whatever wrote the project's recipe since (db.ts `settleFirstSetup`).
    pub fn save_setup_recipe(&self, project_id: i64, job_id: i64, recipe: &str, fields: Fields) -> Result<()> {
        let mut conn = self.conn.lock().expect("db lock");
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        // Lite prepares the project inside its first run. Only this save knows the recipe's origin.
        // A worker may share the previous server's schema, where the approval columns do not exist.
        let current: bool = tx.query_row("select exists(select 1 from pragma_table_info('projects') where name = 'access_recipe')", [], |r| r.get(0))?;
        if current {
            tx.execute(
                "update projects set access_recipe = ?1, access_origin = 'first-setup', access_by = owner_id, access_at = ?2
                 where id = ?3 and source is not null and recipe is null and access_recipe is null and access_origin is null
                 and setup_request_by = owner_id",
                rusqlite::params![recipe, now(), project_id],
            )?;
        }
        update(&tx, "projects", project_id, fields)?;
        tx.execute("insert or replace into job_steps (job_id, key, result) values (?, 'saved-recipe', ?)", rusqlite::params![job_id, serde_json::Value::String(recipe.into()).to_string()])?;
        tx.commit()?;
        Ok(())
    }
    pub fn run(&self, id: i64) -> Result<Option<Run>> {
        self.with(|c| c.query_row("select * from runs where id = ?", [id], run_row).optional())
    }
    /// The saved verdict and files of a run, as `finished` stored them.
    pub fn run_result(&self, id: i64) -> Result<Option<(Option<String>, String)>> {
        self.with(|c| c.query_row("select verdict, files from runs where id = ?", [id], |r| Ok((r.get(0)?, r.get(1)?))).optional())
    }
    pub fn update_run(&self, id: i64, fields: Fields) -> Result<()> {
        self.with(|c| update(c, "runs", id, fields))
    }
    /// Writes a run transition only while the same job claim owns an active run.
    pub fn update_live_run(&self, job: &Job, fields: Fields) -> Result<bool> {
        self.update_run_and_steps(job, fields, &[])
    }

    /// Save the outcome and its rollback barriers under the same lease and SQLite commit.
    /// An old worker either finds its inputs intact or finds every completed step.
    pub(crate) fn update_run_and_steps(&self, job: &Job, fields: Fields, steps: &[(&str, &str)]) -> Result<bool> {
        let Some(id) = job.run_id else { return Ok(false) };
        Ok(self.with_job_lease(job, |tx| {
            let live = tx.query_row("select exists(select 1 from runs where id = ? and status in ('queued', 'running'))", [id], |r| r.get::<_, bool>(0))?;
            if live {
                update(tx, "runs", id, fields)?;
                for (key, value) in steps {
                    tx.execute("insert or ignore into job_steps(job_id, key, result) values (?, ?, ?)", rusqlite::params![job.id, key, value])?;
                }
            }
            Ok(live)
        })?.unwrap_or(false))
    }

    /// True once an already-published run should stop collecting optional before pictures (e.g. a newer
    /// run exists for the same PR, the run became obsolete, its media was cleared, or it is no longer done).
    pub(crate) fn optional_before_superseded(&self, run: &Run) -> bool {
        self.with(|c| Ok(!run_can_attach_evidence(c, run)?)).unwrap_or(false)
    }

    /// Append evidence without reopening the run, changing its clock or announcing it again.
    pub(crate) fn attach_pictures(&self, job: &Job, old: &str, manifest: &str, verdict: &str, files: &str) -> Result<bool> {
        let Some(id) = job.run_id else { return Ok(false) };
        Ok(self.with_job_lease(job, |tx| {
            let updated = tx.execute(
                "update runs set verdict=?, files=? where id=? and status='done' and outcome='PASS'
                    and obsolete=0 and media_cleared is null and verdict=? and files=?
                    and not exists (select 1 from runs newer where newer.project_id=runs.project_id
                                    and newer.pr=runs.pr and newer.id > runs.id)",
                rusqlite::params![verdict, files, id, old, manifest],
            )?;
            // Older servers cannot update just the comment. Leave their finished checks alone.
            // An existing full publication keeps its intent, reading the new evidence on retry.
            if updated == 1 && has_column(tx, "run_publications", "evidence_only")? {
                tx.execute("insert into run_publications (run_id, revision, evidence_only)
                    select id, 1, 1 from runs where id=? and branch is null
                    on conflict(run_id) do update set revision=revision+1", [id])?;
            }
            Ok(updated == 1)
        })?.unwrap_or(false))
    }

    /// Serialize rotation across workers sharing this database.
    pub async fn renewal_lease(&self, user: i64, provider: &str) -> Result<RenewalLease> {
        let holder = hex::encode(rand::random::<[u8; 16]>());
        let until = std::time::Instant::now() + std::time::Duration::from_secs(65);
        loop {
            let claimed = self.with(|c| c.execute(
                "insert into login_renewals values (?1,?2,?3,unixepoch()+60)
                 on conflict(user_id,provider) do update set holder=excluded.holder,expires=excluded.expires
                 where login_renewals.expires<=unixepoch()",
                rusqlite::params![user, provider, holder],
            ))?;
            if claimed == 1 {
                return Ok(RenewalLease { db: self.clone(), holder });
            }
            anyhow::ensure!(std::time::Instant::now() < until, "Could not test: another worker is still renewing the {provider} login. Retry the run.");
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    }

    /// The vendor rejected the owner's stored sign-in `sealed` (Codex or Grok): Settings shows it as
    /// failed with `lines`, once. A sign-in started or stored since is left alone. True when marked now.
    pub fn login_rejected(&self, owner_id: i64, provider: Provider, sealed: &str, lines: &str) -> Result<bool> {
        let (state, progress, auth) = match provider {
            Provider::Codex => ("codex_state", "codex_login", "codex_auth"),
            Provider::Grok => ("grok_login_state", "grok_login", "grok_auth"),
            _ => anyhow::bail!("{} has no stored sign-in", provider.agent_name()),
        };
        let progress_json = serde_json::json!({ "url": null, "code": null, "lines": lines }).to_string();
        let n = self.with(|c| {
            c.execute(
                &format!("update users set {state} = 'failed', {progress} = ?1 where id = ?2 and {auth} = ?3 and coalesce({state}, '') not in ('failed', 'pending')"),
                rusqlite::params![progress_json, owner_id, sealed],
            )
        })?;
        Ok(n == 1)
    }

    /// The owner's sealed Codex sign-in.
    pub fn codex_auth(&self, user_id: i64) -> Result<Option<String>> {
        Ok(self.with(|c| c.query_row("select codex_auth from users where id = ?", [user_id], |r| r.get::<_, Option<String>>(0)).optional())?.flatten())
    }
    /// The owner's chosen Codex model from Settings; None means Codex's default.
    pub fn codex_model(&self, user_id: i64) -> Result<Option<String>> {
        Ok(self
            .with(|c| c.query_row("select codex_model from users where id = ?", [user_id], |r| r.get::<_, Option<String>>(0)).optional())?
            .flatten()
            .filter(|m| !m.is_empty()))
    }
    /// The provider the owner chose for their agent, with what it needs (`AGENT_READY` decides the same).
    pub fn agent(&self, user_id: i64) -> Result<Option<AgentRow>> {
        self.with(|c| {
            c.query_row("select agent, codex_model, openrouter_model, openrouter_context, claude_model, copilot_model, grok_model, grok_key is null and grok_auth is not null from users where id = ?", [user_id], |r| {
                let provider = Provider::parse(r.get::<_, Option<String>>(0)?.as_deref());
                let col = match provider {
                    Provider::Codex => 1,
                    Provider::Openrouter => 2,
                    Provider::Claude => 4,
                    Provider::Copilot => 5,
                    Provider::Grok => 6,
                };
                let context = if provider == Provider::Openrouter { r.get(3)? } else { None };
                let auth = provider == Provider::Grok && r.get::<_, bool>(7)?;
                Ok(AgentRow { provider, model: r.get::<_, Option<String>>(col)?.filter(|m| !m.is_empty()), context, auth })
            })
            .optional()
        })
    }
    /// The project's sealed keys for its outside services (docs/access.md), by variable name. Empty
    /// while the UI has not made the table yet.
    pub fn access_keys(&self, project_id: i64) -> Result<Vec<(String, String)>> {
        self.with(|c| {
            let mut st = match c.prepare("select name, sealed from project_access where project_id = ? order by name") {
                Ok(st) => st,
                Err(e) if e.to_string().contains("no such table") => return Ok(vec![]),
                Err(e) => return Err(e),
            };
            let rows = st.query_map([project_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            rows.collect()
        })
    }
    /// The owner's sealed key for `provider`; None for Codex, whose sign-in is `codex_auth`.
    pub fn agent_key(&self, user_id: i64, provider: Provider) -> Result<Option<String>> {
        let col = match provider {
            Provider::Codex => return Ok(None),
            Provider::Openrouter => "openrouter_key",
            Provider::Claude => "claude_key",
            Provider::Copilot => "copilot_key",
            Provider::Grok => "grok_key",
        };
        Ok(self.with(|c| c.query_row(&format!("select {col} from users where id = ?"), [user_id], |r| r.get::<_, Option<String>>(0)).optional())?.flatten())
    }
    /// Sets `codex_state`, `codex_login`, `codex_auth`, `codex_account` as given.
    pub fn set_codex(&self, user_id: i64, fields: Fields) -> Result<()> {
        self.with(|c| update(c, "users", user_id, fields))
    }
    /// The user's `codex_state` ("none", "pending", "connected", "failed").
    pub fn codex_state(&self, user_id: i64) -> Result<Option<String>> {
        self.with(|c| c.query_row("select codex_state from users where id = ?", [user_id], |r| r.get(0)).optional())
    }
    /// `enqueue`: a queued job; its id.
    pub fn enqueue(&self, project_id: i64, kind: &str, run_id: Option<i64>) -> Result<i64> {
        self.with(|c| {
            c.execute("insert into jobs (project_id, kind, status, run_id, created) values (?, ?, 'queued', ?, ?)", rusqlite::params![project_id, kind, run_id, now()])?;
            Ok(c.last_insert_rowid())
        })
    }
    /// `autoSetup`: queues the setup of the owner's projects that never had one, once their agent can run.
    /// Lite projects (`source` set) are left out: their first run prepares the environment itself.
    pub fn auto_setup(&self, owner_id: i64) -> Result<()> {
        self.with(|c| {
            let ready: Option<bool> = c.query_row(&format!("select {AGENT_READY} from users where id = ?"), [owner_id], |r| r.get(0)).optional()?;
            if ready != Some(true) {
                return Ok(());
            }
            let ids = {
                let mut st = c.prepare("select id from projects where owner_id = ? and setup = 'none' and source is null order by id")?;
                let ids = st.query_map([owner_id], |r| r.get::<_, i64>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
                ids
            };
            for id in ids {
                c.execute("update projects set setup = 'queued', setup_error = null where id = ?", [id])?;
                c.execute("insert into jobs (project_id, kind, status, run_id, created) values (?, 'setup', 'queued', null, ?)", rusqlite::params![id, now()])?;
            }
            Ok(())
        })
    }
    /// Sets `fields` on the user only while `column` still holds `expected` (null: None). True when it did:
    /// a sign-out, a new key or another job in between wins.
    pub fn update_user_if(&self, user_id: i64, fields: Fields, column: &str, expected: Option<&str>) -> Result<bool> {
        self.with(|c| {
            let set = fields.iter().map(|(k, _)| format!("{k} = ?")).collect::<Vec<_>>().join(", ");
            let mut params: Vec<&dyn rusqlite::ToSql> = fields.iter().map(|(_, v)| v as &dyn rusqlite::ToSql).collect();
            params.push(&user_id);
            params.push(&expected);
            Ok(c.execute(&format!("update users set {set} where id = ? and {column} is ?"), params.as_slice())? == 1)
        })
    }
    /// The owner's sealed Grok sign-in (auth.json).
    pub fn grok_auth(&self, user_id: i64) -> Result<Option<String>> {
        Ok(self.with(|c| c.query_row("select grok_auth from users where id = ?", [user_id], |r| r.get::<_, Option<String>>(0)).optional())?.flatten())
    }
    /// Copilot and Grok sign-ins waiting for the orchestrator.
    pub fn pending_agent_logins(&self) -> Result<Vec<(i64, Provider)>> {
        self.with(|c| {
            let mut st = c.prepare("select id, coalesce(copilot_login_state, '') = 'pending', coalesce(grok_login_state, '') = 'pending' from users where copilot_login_state = 'pending' or grok_login_state = 'pending' order by id")?;
            let rows = st.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, bool>(1)?, r.get::<_, bool>(2)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows.into_iter().flat_map(|(u, copilot, grok)| [(copilot, Provider::Copilot), (grok, Provider::Grok)].into_iter().filter(|(on, _)| *on).map(move |(_, p)| (u, p))).collect())
        })
    }
    /// Users whose Codex sign-in waits for the orchestrator (`codex_state = 'pending'`).
    pub fn pending_logins(&self) -> Result<Vec<i64>> {
        self.with(|c| {
            let mut st = c.prepare("select id from users where codex_state = 'pending' order by id")?;
            let ids = st.query_map([], |r| r.get::<_, i64>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(ids)
        })
    }
    pub fn user_login(&self, user_id: i64) -> Result<Option<String>> {
        self.with(|c| c.query_row("select login from users where id = ?", [user_id], |r| r.get(0)).optional())
    }
    pub fn set_setting(&self, key: &str, value: &str) -> Result<()> {
        self.with(|c| c.execute("insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value", [key, value]).map(|_| ()))
    }
    pub fn setting(&self, key: &str) -> Result<Option<String>> {
        self.with(|c| c.query_row("select value from settings where key = ?", [key], |r| r.get(0)).optional())
    }

    // ---- jobs and leases

    pub fn job(&self, id: i64) -> Result<Option<Job>> {
        self.with(|c| c.query_row("select * from jobs where id = ?", [id], job_row).optional())
    }
    /// The job's log as the UI shows it.
    pub fn job_log(&self, id: i64) -> Result<Option<String>> {
        self.with(|c| c.query_row("select log from jobs where id = ?", [id], |r| r.get(0)).optional())
    }
    /// `appendLog`: `HH:MM:SS line\n`, the log kept to its last 200,000 characters.
    /// The tokens one agent step of the job used. A replayed step overwrites its own row.
    pub fn record_usage(&self, job_id: i64, step: &str, provider: &str, model: Option<&str>, u: &Usage) -> Result<()> {
        self.with(|c| c.execute(
            "insert into agent_usage (job_id, step, provider, model, input, cached, output, created) values (?, ?, ?, ?, ?, ?, ?, ?)
             on conflict(job_id, step) do update set input = excluded.input, cached = excluded.cached, output = excluded.output",
            rusqlite::params![job_id, step, provider, model, u.input, u.cached, u.output, now()],
        ).map(|_| ()))
    }
    pub fn append_log(&self, id: i64, line: &str) -> Result<()> {
        self.with(|c| c.execute("update jobs set log = substr(log || ?, -200000) where id = ?", rusqlite::params![log_line(line), id]).map(|_| ()))
    }
    /// A ready interval belongs to this lease. After takeover an unfinished interval stays unknown.
    pub fn sandbox_ready(&self, job: &Job, at_ms: i64) -> Result<i64> {
        self.with(|c| c.query_row(
            "insert into sandbox_intervals (job_id, ready_ms) select id, ? from jobs
             where id = ? and restarts = ? and owner is ? and status = 'running'
             and not exists (select 1 from runs where id = jobs.run_id and status = 'cancelled') returning id",
            rusqlite::params![at_ms, job.id, job.restarts, job.owner], |r| r.get(0)))
    }

    pub fn sandbox_stopped(&self, job: &Job, interval: i64, elapsed_ms: i64) -> Result<()> {
        self.with(|c| c.execute(
            "update sandbox_intervals set elapsed_ms = ? where id = ? and elapsed_ms is null
             and job_id in (select id from jobs where id = ? and restarts = ? and owner is ?)",
            rusqlite::params![elapsed_ms, interval, job.id, job.restarts, job.owner]).map(|_| ()))
    }

    /// `endJob`: status, finished now, error; also clears the lease.
    pub fn end_job(&self, id: i64, status: &str, error: Option<&str>) -> Result<()> {
        self.with(|c| c.execute("update jobs set status = ?, finished = ?, error = ?, owner = null where id = ?", rusqlite::params![status, now(), error, id]).map(|_| ()))
    }
    /// `end_job` and the outbox item that tells the UI (`POST /internal/jobs/:id/ended`), in one
    /// transaction, so the note is never lost across a restart.
    pub fn finish_job(&self, job: &Job, status: &str, error: Option<&str>) -> Result<()> {
        self.finish_job_and(job, status, error, None)
    }
    /// `finish_job` plus one more outbox item in the same transaction (a failed run's report).
    pub fn finish_job_and(&self, job: &Job, status: &str, error: Option<&str>, also: Option<(&str, &str)>) -> Result<()> {
        self.finish_job_after(job, status, error, also, None)
    }
    /// `finish_job_and`, with "ended" held back until `ended_after` at the latest: a cancelled job's
    /// original sandbox stop may still answer and price its interval (`late_stop_settled`).
    pub(crate) fn finish_job_after(&self, job: &Job, status: &str, error: Option<&str>, also: Option<(&str, &str)>, ended_after: Option<&str>) -> Result<()> {
        let id = job.id;
        self.with_job_lease(job, |tx| {
            let at = now();
            tx.execute("update jobs set status = ?, finished = ?, error = ?, owner = null where id = ?", rusqlite::params![status, at, error, id])?;
            // What went into the run's sandbox is known only once its job ended here (credential_note.rs). A
            // record that cannot be written stays unknown; it never keeps the job from ending.
            if let Err(e) = tx.execute(crate::credential_note::RECORD_AT_END, [id]) {
                crate::log("warn", &format!("could not record what went into the sandbox of job {id}; its run's record stays unknown: {e}"));
            }
            // Slots go with the job's end: a worker that stops before this commit leaves them attached
            // to the job, so a takeover still finds the sandbox it bound.
            tx.execute("update slots set job_id = null where job_id = ? and fork = 0
                and not exists (select 1 from slot_cleanup q where q.slot_id = slots.id and q.sandbox_id = slots.sandbox_id)", [id])?;
            queue_outbox(tx, "ended", serde_json::json!({ "jobId": id }), &at)?;
            if let Some(after) = ended_after.filter(|after| *after > at.as_str()) {
                tx.execute("update outbox set next_try = ? where id = last_insert_rowid()", [after])?;
            }
            tx.execute("delete from job_steps where job_id = ? and key = ?", rusqlite::params![id, crate::journal::OUTPUT_CREDENTIALS])?;
            if let Some((kind, payload)) = also {
                tx.execute("insert into outbox (kind, payload, created, next_try) values (?, ?, ?, ?)", rusqlite::params![kind, payload, at, at])?;
            }
            Ok(())
        })?;
        Ok(())
    }
    /// Finish affected queued jobs without leasing a sandbox, even if the host is full.
    /// The quarantine itself stays in place until cleanup succeeds or the host is removed.
    pub(crate) fn fail_jobs_for_ssh_cleanup(&self, provider: &str, attempts: u32, error: &str) -> Result<()> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let at = now();
            let jobs = {
                let mut st = tx.prepare(
                    "update jobs set status = 'failed', started = null, finished = ?1, error = ?2,
                       owner = null, heartbeat = null, log = substr(log || ?3, -200000)
                     where id in (
                       select j.id from jobs j where j.status = 'queued' and exists (
                         select 1 from slot_cleanup q where q.project_id = j.project_id and q.provider = ?4 and q.attempts >= ?5
                       ) order by j.id limit 100
                     ) returning *",
                )?;
                let jobs = st.query_map(rusqlite::params![at, error, log_line(&format!("✗ {error}")), provider, attempts], job_row)?;
                jobs.collect::<rusqlite::Result<Vec<_>>>()?
            };
            for job in jobs {
                queue_outbox(&tx, "ended", serde_json::json!({ "jobId": job.id }), &at)?;
                if job.kind == "setup" {
                    tx.execute("update projects set setup = 'failed', setup_error = ? where id = ? and setup = 'queued'",
                        rusqlite::params![error, job.project_id])?;
                }
                if let Some(run) = job.run_id.filter(|_| job.kind == "run") {
                    let updated = tx.execute(
                        "update runs set status = 'failed', outcome = 'FAIL', error = ?, finished = ?
                         where id = ? and status = 'queued'",
                        rusqlite::params![error, at, run],
                    )?;
                    if updated > 0 {
                        queue_outbox(&tx, "report", serde_json::json!({ "runId": run, "jobId": job.id }), &at)?;
                    }
                }
            }
            tx.commit()
        })
    }

    /// The queued job that may start first now, by the order of `next_jobs`.
    pub fn next_job(&self) -> Result<Option<Job>> {
        Ok(self.next_jobs(0, 1)?.into_iter().next().map(|(j, _)| j))
    }
    pub fn next_jobs(&self, skip: u32, limit: u32) -> Result<Vec<(Job, i64)>> {
        Ok(self.queue_candidates(skip, limit, true, true, None)?.into_iter().map(|(job, owner, _)| (job, owner)).collect())
    }

    /// Page eligible jobs in owner-priority order. A CI preflight has a lease but no sandbox time
    /// or owner slot. Counts are shared across the page instead of recalculated for every candidate.
    pub(crate) fn queue_candidates(&self, skip: u32, limit: u32, preflight: bool, work: bool, routes: Option<&str>) -> Result<Vec<(Job, i64, bool)>> {
        self.with(|c| {
            let mut st = c.prepare(&format!(
                "with active as (
                   select p.owner_id, count(*) as n from jobs j join projects p on p.id = j.project_id
                   where j.status = 'running' and j.started is not null group by p.owner_id
                 )
                 select j.*, p.owner_id as gespann_owner,
                   ({NEEDS_PREFLIGHT}) as preflight,
                   case when lower(trim(p.platform)) = 'macos' then json_extract(?5, '$.macos')
                     else coalesce(named.value, json_extract(?5, '$.linux')) end as route
                 from jobs j join projects p on p.id = j.project_id join users u on u.id = p.owner_id
                 left join active a on a.owner_id = u.id
                 left join json_each(?5, '$.named') named on named.key = lower(u.login)
                 where {QUEUE_ELIGIBLE}
                   and case when preflight then ?3 and (?5 is null or route is not null)
                     else ?4 and (?5 is null or route) end
                   and ((?5 is not null and preflight) or u.max_jobs is null or coalesce(a.n, 0) < u.max_jobs)
                   and ((?5 is not null and preflight) or u.job_cap is null or coalesce(a.n, 0) < u.job_cap)
                 order by coalesce(u.job_priority, 0) desc, coalesce(a.n, 0), j.id
                 limit ?1 offset ?2",
            ))?;
            let rows = st.query_map(rusqlite::params![limit, skip, preflight, work, routes], |r| Ok((job_row(r)?, r.get("gespann_owner")?, r.get("preflight")?)))?;
            rows.collect()
        })
    }

    pub(crate) fn ci_revision(&self, project_id: i64, head: &str) -> Result<i64> {
        Ok(self.with(|c| c.query_row(
            "select ci.revision from projects p join ci_check_changes ci on ci.repo_id = p.repo_id where p.id = ? and ci.head = ?",
            rusqlite::params![project_id, head],
            |r| r.get(0),
        ).optional())?.unwrap_or(0))
    }

    pub fn owns_job(&self, job: &Job) -> Result<bool> {
        self.with(|c| owns_job(c, job))
    }

    fn with_job_lease<T>(&self, job: &Job, f: impl FnOnce(&rusqlite::Transaction<'_>) -> rusqlite::Result<T>) -> Result<Option<T>> {
        let mut conn = self.conn.lock().expect("db lock");
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if !owns_job(&tx, job)? {
            return Ok(None);
        }
        let result = f(&tx)?;
        tx.commit()?;
        Ok(Some(result))
    }

    /// Save the reason and schedule publication together, guarded against cancellation or a stale worker.
    pub(crate) fn block_for_policy(&self, job: &Job, run_id: i64, judged: &str, publish: bool) -> Result<()> {
        self.with_job_lease(job, |tx| {
            let changed = tx.execute(
                "update runs set status='done', outcome='BLOCKED', verdict=?1, files='[\"verdict.json\"]', finished=?2
                 where id=?3 and status in ('queued','running') and obsolete=0",
                rusqlite::params![judged, now(), run_id],
            )?;
            if changed == 1 && publish {
                tx.execute("insert into run_publications (run_id) values (?) on conflict do nothing", [run_id])?;
            }
            Ok(())
        })?;
        Ok(())
    }

    pub(crate) fn detach_quarantined_slot(&self, slot: &Slot) -> Result<()> {
        self.with(|c| c.execute(
            "update slots set job_id = null where id = ?1 and sandbox_id = ?2
             and exists (select 1 from slot_cleanup q where q.slot_id = ?1 and q.sandbox_id = ?2)",
            rusqlite::params![slot.id, slot.sandbox_id],
        ).map(|_| ()))
    }

    pub(crate) fn has_sandbox_steps(&self, id: i64) -> Result<bool> {
        self.with(|c| c.query_row(
            "select exists(select 1 from job_steps where job_id = ? and (key like '%install%' or key in ('merge', 'checkout')))",
            [id], |r| r.get(0),
        ))
    }

    /// Clear observations tied to a lost sandbox, retaining the upstream CI and admission decisions
    /// and the values the job's output filter must keep hiding.
    pub(crate) fn reset_sandbox_journal(&self, job: &Job) -> Result<()> {
        let reset = self.with_job_lease(job, |tx| {
            tx.execute("delete from job_steps where job_id = ?1 and key not in ('checks', 'ci.ready', 'admit', ?2)",
                rusqlite::params![job.id, crate::journal::OUTPUT_CREDENTIALS])?;
            tx.execute("delete from job_procs where job_id = ?", [job.id])?;
            tx.execute("insert into job_steps (job_id, key, result) values (?, 'sandbox.fresh', 'null')", [job.id])?;
            tx.execute("update runs set progress = null, error = null, conflict = null where id = ? and status = 'running'", [job.run_id])?;
            Ok(())
        })?;
        anyhow::ensure!(reset.is_some(), "The job lease changed while replacing its sandbox");
        Ok(())
    }

    /// Ends a cancelled job that has not taken a sandbox.
    pub fn cancel_unstarted(&self, job: &Job) -> Result<()> {
        self.with_job_lease(job, |tx| tx.execute(
            "update jobs set status = 'cancelled', started = null, heartbeat = null, owner = null, finished = ? where id = ?",
            rusqlite::params![now(), job.id],
        ))?;
        Ok(())
    }

    /// An admitted job keeps its start time and notifies the server module when cancelled.
    pub(crate) fn cancel_admitted(&self, job: &Job) -> Result<()> {
        self.with_job_lease(job, |tx| {
            let at = now();
            tx.execute(
                "update jobs set status = 'cancelled', heartbeat = null, owner = null, finished = ? where id = ?",
                rusqlite::params![at, job.id],
            )?;
            tx.execute(
                "insert into outbox (kind, payload, created, next_try) values ('ended', ?, ?, ?)",
                rusqlite::params![serde_json::json!({ "jobId": job.id }).to_string(), at, at],
            )?;
            Ok(())
        })?;
        Ok(())
    }

    /// Release the preflight lease. Publish readiness only if the run and the upstream
    /// revision still match the read started under that lease.
    pub(crate) fn preflight_ready(&self, job: &Job, head: &str, revision: i64, checked_at: chrono::DateTime<chrono::Utc>, note: Option<&str>) -> Result<()> {
        let mut conn = self.conn.lock().expect("db lock");
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let moved = tx.execute(
            "update jobs set status = 'queued', heartbeat = null, owner = null, not_before = null, log = substr(log || ?4, -200000)
             where id = ?1 and status = 'running' and started is null and owner is ?2 and restarts = ?3",
            rusqlite::params![job.id, job.owner, job.restarts, note.map_or_else(String::new, log_line)],
        )?;
        if moved == 1 {
            let until = ts(checked_at + chrono::Duration::seconds(10));
            tx.execute(
                "insert or replace into job_steps (job_id, key, result)
                 select j.id, 'ci.ready', json_array(r.head, ?3, ?4)
                 from jobs j join runs r on r.id = j.run_id join projects p on p.id = j.project_id
                 left join ci_check_changes ci on ci.repo_id = p.repo_id and ci.head = r.head
                 where j.id = ?1 and r.status = 'queued' and r.head = ?2 and coalesce(ci.revision, 0) = ?3",
                rusqlite::params![job.id, head, revision, until],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// An older UI released the job but left its journal and owner in place.
    pub fn finish_legacy_ci_wait(&self, job: &Job) -> Result<()> {
        let mut conn = self.conn.lock().expect("db lock");
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let released = tx.execute(
            "update jobs set owner = null where id = ? and status = 'queued' and owner is ? and restarts = ? and not_before is not null",
            rusqlite::params![job.id, job.owner, job.restarts],
        )?;
        if released == 1 {
            tx.execute("delete from job_steps where job_id = ? and key not in ('keys.plan', 'install.runner')", [job.id])?;
            tx.execute("delete from job_procs where job_id = ?", [job.id])?;
        }
        tx.commit()?;
        Ok(())
    }

    /// An older UI saved SKIP. End the job only if we still own it.
    pub fn finish_legacy_ci_skip(&self, job: &Job) -> Result<()> {
        self.with_job_lease(job, |tx| tx.execute(
            "update jobs set status = 'done', started = null, heartbeat = null, owner = null, finished = ? where id = ?
               and exists (select 1 from runs where id = ? and status = 'done' and outcome in ('SKIP', 'BLOCKED'))",
            rusqlite::params![now(), job.id, job.run_id],
        ))?;
        Ok(())
    }

    /// Saves CI's green decision with the claim that read it.
    pub fn ci_go(&self, job: &Job, note: Option<&str>) -> Result<bool> {
        Ok(self.with_job_lease(job, |tx| {
            let live = tx.query_row("select exists(select 1 from runs where id = ? and status in ('queued', 'running'))", [job.run_id], |r| r.get::<_, bool>(0))?;
            if live {
                tx.execute("update jobs set not_before = null, log = substr(log || ?, -200000) where id = ?", rusqlite::params![note.map_or_else(String::new, log_line), job.id])?;
                tx.execute("insert or ignore into job_steps (job_id, key, result) values (?, 'checks', ?)", rusqlite::params![job.id, r#""go""#])?;
            }
            Ok(live)
        })?.unwrap_or(false))
    }

    /// A CI wait releases the lease, records the next check and clears transient preflight steps atomically. The run keeps its key decision.
    pub fn defer_ci(&self, job: &Job, wait_ms: i64, line: &str) -> Result<bool> {
        let until = ts(chrono::Utc::now() + chrono::Duration::milliseconds(wait_ms.clamp(1, 3_600_000)));
        Ok(self.with_job_lease(job, |tx| {
            let moved = tx.execute(
                "update jobs set status = 'queued', started = null, heartbeat = null, owner = null, not_before = ?1, waiting = null,
                   log = case when substr(log, -(length(?2) + 1)) = ?2 || char(10) then log else substr(log || ?3, -200000) end
                 where id = ?4 and exists (select 1 from runs where id = ?5 and status = 'queued')",
                rusqlite::params![until, line, log_line(line), job.id, job.run_id],
            )?;
            if moved == 1 {
                tx.execute("delete from job_steps where job_id = ? and key not in ('keys.plan', 'install.runner')", [job.id])?;
                tx.execute("delete from job_procs where job_id = ?", [job.id])?;
            }
            Ok(moved == 1)
        })?.unwrap_or(false))
    }

    /// Red CI ends the run and its unstarted job together under the same claim.
    pub fn skip_ci(&self, job: &Job, reason: &str, blocked: bool, failed: Option<&[serde_json::Value]>) -> Result<bool> {
        let outcome = if blocked { "BLOCKED" } else { "SKIP" };
        let label = if blocked { "blocked" } else { "skipped" };
        let failed = failed.map(serde_json::to_string).transpose()?;
        Ok(self.with_job_lease(job, |tx| {
            let at = now();
            let changed = tx.execute(
                "update runs set status = 'done', outcome = ?, finished = ?, error = ?, ci_failed = ? where id = ? and status = 'queued'",
                rusqlite::params![outcome, at, reason, failed, job.run_id],
            )?;
            if changed == 1 {
                tx.execute(
                    "update jobs set status = 'done', started = null, heartbeat = null, owner = null, finished = ?, log = substr(log || ?, -200000) where id = ?",
                    rusqlite::params![at, log_line(&format!("{label}: {reason}")), job.id],
                )?;
            }
            Ok(changed == 1)
        })?.unwrap_or(false))
    }

    /// The server module said wait: the job this `owner` (lease) runs goes back into the queue for
    /// `wait_ms` with its reason (`waiting`) and the owner's priority the module saw, its lease and
    /// journal cleared, in one transaction, so a crash in between cannot leave a queued job with old
    /// decisions (its PR's checks) kept. A job another orchestrator took over meanwhile is left alone.
    /// The log says why once per reason.
    pub fn wait_for_module(&self, id: i64, owner: Option<&str>, wait_ms: i64, reason: &str, priority: i64) -> Result<()> {
        let until = ts(chrono::Utc::now() + chrono::Duration::milliseconds(wait_ms));
        let line = format!("waits for a sandbox start: {reason}");
        let mut conn = self.conn.lock().expect("db lock");
        let tx = conn.transaction()?;
        let moved = tx.execute(
            "update jobs set status = 'queued', started = null, heartbeat = null, owner = null, not_before = ?1, waiting = ?2, waiting_priority = ?6,
               log = case when substr(log, -(length(?3) + 1)) = ?3 || char(10) then log else substr(log || ?4, -200000) end
             where id = ?5 and status = 'running' and owner is ?7",
            rusqlite::params![until, reason, line, log_line(&line), id, priority, owner],
        )?;
        if moved == 1 {
            tx.execute("delete from job_steps where job_id = ? and key not in ('keys.plan', 'install.runner')", [id])?;
            tx.execute("delete from job_procs where job_id = ?", [id])?;
        }
        tx.commit()?;
        Ok(())
    }
    /// Takes a queued job if it is still eligible. An SSH quarantine may have appeared since paging.
    pub fn claim_job(&self, id: i64, owner: &str) -> Result<bool> {
        let at = now();
        self.with(|c| {
            c.execute("update jobs set status = 'running', started = coalesce(started, ?), heartbeat = ?, owner = ? where id = ? and status = 'queued'
                and not exists (select 1 from slot_cleanup q where q.project_id = jobs.project_id and q.provider like '%:ssh')",
                rusqlite::params![at, at, owner, id])
                .map(|n| n == 1)
        })
    }

    /// Recheck the phase, setup exclusion and owner caps together with the lease write.
    pub(crate) fn claim_eligible_job(&self, id: i64, owner: &str, preflight: bool) -> Result<Option<Job>> {
        let mut conn = self.conn.lock().expect("db lock");
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let at = now();
        let start = (!preflight).then_some(&at);
        let moved = tx.execute(
            &format!("update jobs set status = 'running', started = coalesce(started, ?1), heartbeat = ?2, owner = ?3
             where id in (
                 select j.id from jobs j join projects p on p.id = j.project_id join users u on u.id = p.owner_id
                 where j.id = ?4 and {QUEUE_ELIGIBLE} and ({NEEDS_PREFLIGHT}) = ?5
                   and (?5 or (u.max_jobs is null and u.job_cap is null) or (
                     select count(*) from jobs o join projects op on op.id = o.project_id
                     where o.status = 'running' and o.started is not null and op.owner_id = u.id
                   ) < min(coalesce(u.max_jobs, 9223372036854775807), coalesce(u.job_cap, 9223372036854775807)))
             )"),
            rusqlite::params![start, at, owner, id, preflight],
        )?;
        let job = if moved == 1 {
            Some(tx.query_row("select * from jobs where id = ?", [id], job_row)?)
        } else {
            None
        };
        if !preflight && job.as_ref().is_some_and(|j| j.kind == "run") {
            tx.execute("insert or replace into job_steps (job_id, key, result) values (?, 'checks', ?)", rusqlite::params![id, r#""go""#])?;
        }
        tx.commit()?;
        Ok(job)
    }

    pub(crate) fn file_path(&self) -> Result<Option<std::path::PathBuf>> {
        self.with(|c| Ok(c.path().filter(|p| !p.is_empty()).map(std::path::PathBuf::from)))
    }

    /// Beats for the running jobs this owner holds.
    pub fn beat(&self, owner: &str, ids: &[i64]) -> Result<()> {
        let at = now();
        self.with(|c| {
            let mut st = c.prepare("update jobs set heartbeat = ? where id = ? and status = 'running' and owner = ?")?;
            for id in ids {
                st.execute(rusqlite::params![at, id, owner])?;
            }
            Ok(())
        })
    }
    /// Running jobs reserve their provider even if their previous worker beat recently.
    /// The flag says whether the scheduler may resume the job now.
    pub(crate) fn running_jobs(&self, owner: &str, before: &str) -> Result<Vec<(Job, bool)>> {
        self.with(|c| {
            let mut st = c.prepare(&format!("select *, ({STALE_LEASE}) from jobs where status = 'running' order by id"))?;
            let rows = st.query_map(rusqlite::params![before, owner], |r| Ok((job_row(r)?, r.get(r.as_ref().column_count() - 1)?)))?;
            rows.collect()
        })
    }

    pub(crate) fn adopt_job(&self, id: i64, owner: &str, before: &str) -> Result<Option<Job>> {
        let line = log_line("the orchestrator picked this job up where it was");
        self.with(|c| c.query_row(
            &format!("update jobs set owner = ?2, heartbeat = ?3, restarts = restarts + 1, log = substr(log || ?4, -200000)
                     where id = ?5 and status = 'running' and {STALE_LEASE} returning *"),
            rusqlite::params![before, owner, now(), line, id], job_row,
        ).optional())
    }

    /// Takes over all stale rows. The worker uses the individual claims to observe provider limits.
    pub fn adopt_stale(&self, owner: &str, before: &str) -> Result<Vec<Job>> {
        let mut taken = Vec::new();
        for (job, stale) in self.running_jobs(owner, before)? {
            if stale {
                taken.extend(self.adopt_job(job.id, owner, before)?);
            }
        }
        Ok(taken)
    }

    /// Releases this worker's running rows that have no corresponding task. Repeated each tick,
    /// including after a failed claim readback or a failed takeover partway through its batch.
    pub fn release_untracked(&self, owner: &str, live: &[i64]) -> Result<()> {
        self.with(|c| {
            c.execute(
                "update jobs set owner = null where owner = ? and status = 'running'
                 and id not in (select value from json_each(?))",
                rusqlite::params![owner, serde_json::json!(live).to_string()],
            )
            .map(|_| ())
        })
    }

    /// On shutdown: this owner's running jobs lose their lease, so the next orchestrator takes them at once
    /// (`owner is null` is stale). The heartbeat stays: the server's readiness dates the released lease by it.
    pub fn release_leases(&self, owner: &str) -> Result<()> {
        self.with(|c| c.execute("update jobs set owner = null where owner = ? and status = 'running'", [owner]).map(|_| ()))
    }

    // ---- slots

    pub fn take_slot(&self, project_id: i64, job_id: i64) -> Result<Option<Slot>> {
        self.take_slot_on(project_id, job_id, None)
    }

    pub(crate) fn take_slot_on(&self, project_id: i64, job_id: i64, provider: Option<&str>) -> Result<Option<Slot>> {
        self.with(|c| {
            // Projects from before slots: their one sandbox becomes the first slot.
            let old: Option<Option<String>> = c.query_row("select sandbox_id from projects where id = ?", [project_id], |r| r.get(0)).optional()?;
            if let Some(Some(sandbox)) = old {
                let any: i64 = c.query_row("select count(*) from slots where project_id = ?", [project_id], |r| r.get(0))?;
                if any == 0 {
                    c.execute("insert into slots (project_id, sandbox_id) values (?, ?)", rusqlite::params![project_id, sandbox])?;
                }
            }
            if let Some(mine) = c.query_row("select * from slots where project_id = ? and job_id = ?
                    and (?3 is null or provider is null or provider = ?3) order by id limit 1", rusqlite::params![project_id, job_id, provider], slot_row).optional()? {
                return Ok(Some(mine));
            }
            let free = {
                let mut st = c.prepare(
                    "select s.* from slots s where s.project_id = ? and s.fork = 0 and (?2 is null or s.provider is null or s.provider = ?2) and (s.job_id is null or not exists (select 1 from jobs j where j.id = s.job_id and j.status in ('queued', 'running')))
                     and not exists (select 1 from slot_cleanup q where q.slot_id = s.id and q.sandbox_id = s.sandbox_id) order by s.id",
                )?;
                let free = st.query_map(rusqlite::params![project_id, provider], slot_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
                free
            };
            for s in free {
                // Conditional, so a second process cannot take the same slot.
                if c.execute(
                    "update slots set job_id = ? where id = ? and sandbox_id = ? and job_id is ?
                     and not exists (select 1 from jobs j where j.id = slots.job_id and j.status in ('queued', 'running'))
                     and not exists (select 1 from slot_cleanup q where q.slot_id = slots.id and q.sandbox_id = slots.sandbox_id)",
                    rusqlite::params![job_id, s.id, s.sandbox_id, s.job_id],
                )? == 1 {
                    return Ok(Some(Slot { job_id: Some(job_id), ..s }));
                }
            }
            Ok(None)
        })
    }
    /// The slot `take_slot_on` would pick next, if the running job of an older run of the same PR still holds it.
    pub(crate) fn older_run_slot(&self, project_id: i64, run_id: i64, provider: &str) -> Result<Option<Slot>> {
        self.with(|c| {
            let next = c.query_row(
                "select s.*, h.id is not null as held from slots s left join jobs h on h.id = s.job_id and h.status in ('queued', 'running')
                 where s.project_id = ?1 and s.fork = 0 and (s.provider is null or s.provider = ?3)
                   and not exists (select 1 from slot_cleanup q where q.slot_id = s.id and q.sandbox_id = s.sandbox_id)
                   and (h.id is null or (h.status = 'running' and exists (
                     select 1 from runs old join runs new on new.project_id = old.project_id and new.pr = old.pr and new.id > old.id
                     where old.id = h.run_id and new.id = ?2)))
                 order by s.id limit 1",
                rusqlite::params![project_id, run_id, provider], |r| Ok((slot_row(r)?, r.get::<_, bool>("held")?)),
            ).optional()?;
            Ok(next.and_then(|(slot, held)| held.then_some(slot)))
        })
    }
    pub fn add_slot(&self, project_id: i64, sandbox_id: &str, job_id: i64) -> Result<Slot> {
        self.add_slot_as(project_id, sandbox_id, job_id, false)
    }
    /// `fork`: the sandbox of one fork run, outside the project's pool (`take_slot` never hands it out).
    pub fn add_slot_as(&self, project_id: i64, sandbox_id: &str, job_id: i64, fork: bool) -> Result<Slot> {
        self.with(|c| {
            c.execute("insert into slots (project_id, sandbox_id, job_id, fork) values (?, ?, ?, ?)", rusqlite::params![project_id, sandbox_id, job_id, fork as i64])?;
            c.query_row("select * from slots where id = ?", [c.last_insert_rowid()], slot_row)
        })
    }
    /// The fork sandbox this job made, after a takeover; never one of the project's pool.
    pub fn own_fork_slot(&self, project_id: i64, job_id: i64) -> Result<Option<Slot>> {
        self.with(|c| c.query_row("select * from slots where project_id = ? and job_id = ? and fork = 1 order by id limit 1", [project_id, job_id], slot_row).optional())
    }
    /// Fork sandboxes left by completed jobs before slots recorded their provider.
    pub(crate) fn idle_legacy_fork_slots(&self) -> Result<Vec<Slot>> {
        self.with(|c| {
            let mut st = c.prepare("select * from slots s where s.fork = 1 and s.provider is null
                and not exists (select 1 from jobs where id = s.job_id and status in ('queued','running'))
                and not exists (select 1 from slot_cleanup q where q.slot_id = s.id and q.sandbox_id = s.sandbox_id) order by s.id")?;
            let rows = st.query_map([], slot_row)?;
            rows.collect()
        })
    }
    /// Reserves the caller's create key before contacting the provider. Retrying a project job
    /// recovers the existing reservation. Sign-in tasks each get a separate reservation.
    pub(crate) fn reserve_create(&self, provider: &str, job: Option<i64>) -> Result<(SandboxCreate, bool)> {
        self.with(|c| {
            let key = format!("gsp-{}", hex::encode(rand::random::<[u8; 16]>()));
            let created = now();
            let inserted = c.execute("insert or ignore into sandbox_creates (key, provider, job_id, created) values (?, ?, ?, ?)", rusqlite::params![key, provider, job, created])?;
            if inserted == 1 {
                return Ok((SandboxCreate { key, provider: provider.to_owned(), sandbox_id: None, created, cleanup_tries: 0 }, true));
            }
            c.query_row("select key, provider, sandbox_id, created, cleanup_tries from sandbox_creates where provider = ? and job_id = ?", rusqlite::params![provider, job], create_row)
                .map(|create| (create, false))
        })
    }

    pub(crate) fn record_created(&self, key: &str, id: &str) -> Result<()> {
        self.with(|c| c.execute("update sandbox_creates set sandbox_id = ? where key = ?", [id, key]).map(|_| ()))
    }

    /// The receipt and project slot change together. Until commit the create is discoverable.
    pub(crate) fn attach_created(&self, create: &SandboxCreate, project: i64, job: i64, fork: bool) -> Result<Slot> {
        let mut conn = self.conn.lock().expect("db lock");
        let tx = conn.transaction()?;
        let slot = tx.query_row(
            "insert into slots (project_id, sandbox_id, job_id, fork, provider) select ?, sandbox_id, ?, ?, provider from sandbox_creates where key = ? returning *",
            rusqlite::params![project, job, fork as i64, create.key], slot_row,
        )?;
        tx.execute("delete from sandbox_creates where key = ?", [&create.key])?;
        tx.commit()?;
        Ok(slot)
    }

    pub(crate) fn bind_legacy_slot(&self, slot: i64, provider: &str) -> Result<()> {
        self.with(|c| c.execute("update slots set provider = ? where id = ? and provider is null", rusqlite::params![provider, slot]).map(|_| ()))
    }

    /// Releases the job's claim on an allocation while retaining the key for cleanup.
    pub(crate) fn retire_create(&self, key: &str) -> Result<()> {
        self.with(|c| c.execute("update sandbox_creates set retired = 1, job_id = null where key = ?", [key]).map(|_| ()))
    }

    pub(crate) fn retire_abandoned_logins(&self) -> Result<()> {
        self.with(|c| c.execute("update sandbox_creates set retired = 1 where job_id is null and retired = 0", []).map(|_| ()))
    }

    pub(crate) fn login_create(&self, provider: &str, id: &str) -> Result<Option<String>> {
        self.with(|c| c.query_row("select key from sandbox_creates where provider = ? and sandbox_id = ? and job_id is null", [provider, id], |r| r.get(0)).optional())
    }

    pub(crate) fn forget_create(&self, key: &str) -> Result<()> {
        self.with(|c| c.execute("delete from sandbox_creates where key = ?", [key]).map(|_| ()))
    }

    pub(crate) fn orphan_creates(&self, provider: &str) -> Result<Vec<SandboxCreate>> {
        self.with(|c| {
            let mut st = c.prepare("select key, provider, sandbox_id, created, cleanup_tries from sandbox_creates where provider = ?
                and (retired = 1 or (job_id is not null and not exists (
                    select 1 from jobs where id = sandbox_creates.job_id and status in ('queued','running')
                ))) and (cleanup_after is null or cleanup_after <= ?)
                and not exists (select 1 from slot_cleanup q where q.sandbox_id = sandbox_creates.sandbox_id
                    and (q.scope = sandbox_creates.provider or q.scope is null))
                order by coalesce(cleanup_after, created), sandbox_id is null, key")?;
            let rows = st.query_map(rusqlite::params![provider, now()], create_row)?;
            rows.collect()
        })
    }

    pub(crate) fn defer_create_cleanup(&self, create: &SandboxCreate) -> Result<String> {
        let delay = (120 * (1i64 << create.cleanup_tries.clamp(0, 5))).min(3600);
        let retry = ts(chrono::Utc::now() + chrono::Duration::seconds(delay));
        self.with(|c| c.execute(
            "update sandbox_creates set cleanup_tries = cleanup_tries + 1, cleanup_after = ? where key = ?",
            rusqlite::params![retry, create.key],
        ))?;
        Ok(retry)
    }

    pub(crate) fn idle_slots_on(&self, provider: &str) -> Result<Vec<Slot>> {
        self.with(|c| {
            let mut st = c.prepare("select * from slots s where provider = ?
                and not exists (select 1 from jobs where id = s.job_id and status in ('queued','running')) order by s.id")?;
            let rows = st.query_map([provider], slot_row)?;
            rows.collect()
        })
    }

    /// The project's retained pooled slots on `provider` (up to `limit` lowest-id non-fork slots
    /// not queued for removal). The first is the primary slot; any slot outside this set is
    /// overflow and is retired when its job ends or while idle.
    pub(crate) fn retained_slot_ids(&self, project_id: i64, provider: &str, limit: usize) -> Result<Vec<i64>> {
        let limit = limit.max(1) as i64;
        self.with(|c| {
            let mut st = c.prepare(
                "select s.id from slots s
                 where s.project_id = ?1 and s.fork = 0
                   and (s.provider is null or s.provider = ?2)
                   and not exists (select 1 from slot_cleanup q where q.slot_id = s.id and q.sandbox_id = s.sandbox_id and q.remove = 1)
                 order by s.id limit ?3",
            )?;
            let rows = st.query_map(rusqlite::params![project_id, provider, limit], |r| r.get(0))?;
            rows.collect()
        })
    }

    /// The project's primary pooled slot on `provider` (the lowest-id non-fork slot not queued for
    /// removal).
    pub(crate) fn primary_slot_id(&self, project_id: i64, provider: &str) -> Result<Option<i64>> {
        Ok(self.retained_slot_ids(project_id, provider, 1)?.into_iter().next())
    }

    /// Moves an idle slot into the durable deletion queue without a window in which another job
    /// can take it. For legacy forks, the caller has already confirmed the provider; the binding
    /// is recorded in the deletion queue in the same transaction.
    pub(crate) fn retire_slot(&self, slot: &Slot, provider: &str) -> Result<()> {
        let mut conn = self.conn.lock().expect("db lock");
        let tx = conn.transaction()?;
        let deleted = tx.execute("delete from slots as s where id = ? and provider is ? and sandbox_id = ?
            and (provider = ? or (provider is null and fork = 1))
            and not exists (select 1 from jobs where id = s.job_id and status in ('queued','running'))
            and not exists (select 1 from slot_cleanup q where q.slot_id = s.id and q.sandbox_id = s.sandbox_id)",
            rusqlite::params![slot.id, slot.provider, slot.sandbox_id, provider],
        )?;
        if deleted == 1 {
            let key = format!("gsp-{}", hex::encode(rand::random::<[u8; 16]>()));
            tx.execute("insert into sandbox_creates (key, provider, sandbox_id, created, retired) values (?, ?, ?, ?, 1)",
                rusqlite::params![key, provider, slot.sandbox_id, now()])?;
            tx.execute("update projects set sandbox_id = null where id = ? and sandbox_id = ?", rusqlite::params![slot.project_id, slot.sandbox_id])?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Keep the slot and its directory until SSH cleanup has checked the shared host.
    pub(crate) fn quarantine_idle_ssh_slot(&self, slot: &Slot, scope: &str, provider: &str) -> Result<()> {
        self.with(|c| c.execute(
            "insert into slot_cleanup (slot_id, sandbox_id, provider, scope, remove, next_try, project_id)
             select s.id, s.sandbox_id, ?1, ?2, 1, ?3, s.project_id from slots s
             where s.id = ?4 and s.provider is ?5 and s.sandbox_id = ?6
               and (s.provider = ?2 or (s.provider is null and s.fork = 1))
               and not exists (select 1 from jobs where id = s.job_id and status in ('queued','running'))
             on conflict (slot_id, sandbox_id) do nothing",
            rusqlite::params![provider, scope, now(), slot.id, slot.provider, slot.sandbox_id],
        ).map(|_| ()))
    }

    pub fn slot(&self, id: i64) -> Result<Option<Slot>> {
        self.with(|c| c.query_row("select * from slots where id = ?", [id], slot_row).optional())
    }
    pub fn slots(&self, project_id: i64) -> Result<Vec<Slot>> {
        self.with(|c| {
            let mut st = c.prepare("select * from slots where project_id = ? order by id")?;
            let all = st.query_map([project_id], slot_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(all)
        })
    }
    /// Moves the project's bundle version from `from` to `from + 1`, only when it is still `from`. False
    /// when another save moved it first.
    pub fn bump_bundle(&self, project_id: i64, from: i64) -> Result<bool> {
        self.with(|c| c.execute("update projects set bundle = ? where id = ? and bundle = ?", [from + 1, project_id, from]).map(|n| n == 1))
    }

    pub fn set_slot_bundle(&self, id: i64, bundle: i64) -> Result<()> {
        self.with(|c| c.execute("update slots set bundle = ? where id = ?", [bundle, id]).map(|_| ()))
    }
    pub fn drop_slot(&self, id: i64) -> Result<()> {
        self.with(|c| {
            let s = c.query_row("select * from slots where id = ?", [id], slot_row).optional()?;
            c.execute("delete from slots where id = ?", [id])?;
            if let Some(s) = s {
                c.execute("update projects set sandbox_id = null where id = ? and sandbox_id = ?", rusqlite::params![s.project_id, s.sandbox_id])?;
            }
            Ok(())
        })
    }
    /// A sandbox that has to be deleted (a sign-in refresh's), made by `provider` (`Provider::key`):
    /// listed until the delete worked. `owner` uses it until `lease_until` or `end_doom_lease`.
    pub fn doom_sandbox(&self, provider: &str, sandbox_id: &str, owner: &str, lease_until: &str) -> Result<()> {
        self.with(|c| c.execute("insert or replace into refresh_sandboxes (provider, sandbox_id, owner, lease_until, created) values (?, ?, ?, ?, ?)", rusqlite::params![provider, sandbox_id, owner, lease_until, now()]).map(|_| ()))
    }
    /// Its owner still works with it: the lease runs until `lease_until` now.
    pub fn renew_doom_lease(&self, provider: &str, sandbox_id: &str, lease_until: &str) -> Result<()> {
        self.with(|c| c.execute("update refresh_sandboxes set lease_until = ? where provider = ? and sandbox_id = ?", [lease_until, provider, sandbox_id]).map(|_| ()))
    }
    /// Its owner is done with it: the sweep may delete it from now on.
    pub fn end_doom_lease(&self, provider: &str, sandbox_id: &str) -> Result<()> {
        self.with(|c| c.execute("update refresh_sandboxes set lease_until = ? where provider = ? and sandbox_id = ?", [&now(), provider, sandbox_id]).map(|_| ()))
    }
    pub fn undoom_sandbox(&self, provider: &str, sandbox_id: &str) -> Result<()> {
        self.with(|c| c.execute("delete from refresh_sandboxes where provider = ? and sandbox_id = ?", [provider, sandbox_id]).map(|_| ()))
    }
    /// (provider, sandbox id) of every sandbox to delete whose lease ended by `now`, oldest first.
    pub fn doomed_sandboxes(&self, now: &str) -> Result<Vec<(String, String)>> {
        self.with(|c| {
            let mut st = c.prepare("select provider, sandbox_id from refresh_sandboxes where lease_until <= ? order by created")?;
            let all = st.query_map([now], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(all)
        })
    }
    /// Forgets a slot only while it still names this sandbox: a cleanup running at the same time, or a
    /// slot id taken again since, is left alone. True when it was forgotten.
    pub fn drop_slot_if(&self, id: i64, sandbox_id: &str) -> Result<bool> {
        self.with(|c| {
            let n = c.execute("delete from slots where id = ? and sandbox_id = ?", rusqlite::params![id, sandbox_id])?;
            if n > 0 {
                c.execute("update projects set sandbox_id = null where sandbox_id = ?", [sandbox_id])?;
            }
            Ok(n > 0)
        })
    }
    pub fn slot_needs_teardown(&self, slot: i64, sandbox: &str) -> Result<bool> {
        self.with(|c| c.query_row(
            "select exists (select 1 from slot_cleanup where slot_id = ? and sandbox_id = ? and teardown is not null)",
            rusqlite::params![slot, sandbox],
            |r| r.get(0),
        ))
    }

    pub fn quarantine_slot(&self, work: &SlotCleanup) -> Result<()> {
        self.quarantine_slot_at(work, &now())
    }

    /// A quarantine whose first retry waits until the original stop's own budget has run out, so
    /// the sweep sends no second stop while the first may still be confirmed. Returns that time;
    /// `late_stop_settled` returns the slot only while the row still carries it.
    pub(crate) fn quarantine_slot_until(&self, work: &SlotCleanup, wait: std::time::Duration) -> Result<String> {
        let until = ts(chrono::Utc::now() + chrono::Duration::from_std(wait).unwrap_or_default());
        self.quarantine_slot_at(work, &until)?;
        Ok(until)
    }

    fn quarantine_slot_at(&self, work: &SlotCleanup, next_try: &str) -> Result<()> {
        self.with(|c| c.execute(
            "insert into slot_cleanup (slot_id, sandbox_id, provider, remove, teardown, next_try, project_id, scope)
             values (?1, ?2, ?3, ?4, ?5, ?6, (select project_id from slots where id = ?1 and sandbox_id = ?2), ?7)
             on conflict (slot_id, sandbox_id) do update set
               remove = max(slot_cleanup.remove, excluded.remove),
               teardown = coalesce(slot_cleanup.teardown, excluded.teardown)",
            rusqlite::params![work.slot_id, work.sandbox_id, work.provider, work.remove, work.teardown, next_try, work.scope],
        ).map(|_| ()))
    }

    /// At startup no worker waits for a late stop reply any more: its quarantines are due for the
    /// sweep (as are leases of sweeps that died mid-claim), and the "ended" it held back goes out,
    /// its interrupted interval waived.
    pub(crate) fn forget_late_stops(&self) -> Result<()> {
        let at = now();
        self.with(|c| {
            c.execute("update slot_cleanup set next_try = ?1 where next_try > ?1 and attempts = 0", [&at])?;
            c.execute("update outbox set next_try = ?1 where kind = 'ended' and done is null and next_try > ?1", [&at]).map(|_| ())
        })
    }

    /// The original stop of a cancelled job answered after the job ended. A confirmed stop prices
    /// its interval (unless another worker took the job over since) and returns the slot to the pool,
    /// unless the quarantine changed since: the sweep claimed it, or it must be deleted or torn down.
    /// Either way the job's deferred "ended" goes out now. True when the slot is back in the pool.
    pub(crate) fn late_stop_settled(&self, job: &Job, confirmed: Option<LateConfirmation<'_>>) -> Result<bool> {
        let mut conn = self.conn.lock().expect("db lock");
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let mut back = false;
        if let Some(LateConfirmation { interval, work, until }) = confirmed {
            let same_lease = "select 1 from jobs where id = ?1 and restarts = ?2 and started is ?3
                and ((status = 'running' and owner is ?4) or status not in ('queued', 'running'))";
            if let Some((id, ms)) = interval {
                tx.execute(&format!("update sandbox_intervals set elapsed_ms = ?5 where id = ?6 and elapsed_ms is null
                    and job_id = ?1 and exists ({same_lease})"),
                    rusqlite::params![job.id, job.restarts, job.started, job.owner, ms, id])?;
            }
            let ended: bool = tx.query_row(
                "select exists (select 1 from jobs where id = ?1 and restarts = ?2 and started is ?3 and status not in ('queued', 'running'))",
                rusqlite::params![job.id, job.restarts, job.started], |r| r.get(0))?;
            let slot = rusqlite::params![work.slot_id, work.sandbox_id];
            if ended && tx.execute("delete from slot_cleanup where slot_id = ?1 and sandbox_id = ?2 and next_try = ?3
                    and attempts = 0 and remove = 0 and teardown is null",
                    rusqlite::params![work.slot_id, work.sandbox_id, until])? == 1 {
                tx.execute("update slots set job_id = null where id = ?1 and sandbox_id = ?2", slot)?;
                back = true;
            }
        }
        let at = now();
        tx.execute("update outbox set next_try = ?1 where kind = 'ended' and done is null
            and json_extract(payload, '$.jobId') = ?2 and next_try > ?1", rusqlite::params![at, job.id])?;
        tx.commit()?;
        Ok(back)
    }

    pub(crate) fn ssh_slot_cleanups(&self) -> Result<Vec<(SlotCleanup, u32)>> {
        self.with(|c| {
            let mut st = c.prepare("select slot_id, sandbox_id, provider, remove, teardown, attempts, scope from slot_cleanup where provider like '%:ssh'")?;
            let rows = st.query_map([], |r| Ok((slot_cleanup_row(r)?, r.get(5)?)))?;
            rows.collect()
        })
    }

    /// Lease due cleanup at startup and on each sweep, even if the project has no other job.
    pub fn claim_slot_cleanups(&self) -> Result<Vec<(SlotCleanup, u32)>> {
        let due = now();
        let retry = (chrono::Utc::now() + chrono::Duration::minutes(5)).format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string();
        self.with(|c| {
            let mut st = c.prepare(
                "update slot_cleanup set next_try = ? where (slot_id, sandbox_id) in (
                   select q.slot_id, q.sandbox_id from slot_cleanup q
                   left join slots s on s.id = q.slot_id and s.sandbox_id = q.sandbox_id
                   where q.next_try <= ? and not exists (
                     select 1 from jobs j where j.id = s.job_id and j.status in ('queued', 'running')
                   ) order by q.next_try limit 8
                 ) returning slot_id, sandbox_id, provider, remove, teardown, attempts + 1, scope",
            )?;
            let work = st.query_map([retry, due], |r| Ok((slot_cleanup_row(r)?, r.get(5)?)))?.collect::<rusqlite::Result<_>>()?;
            Ok(work)
        })
    }

    /// Hands a claimed quarantine back to the next sweep without counting an attempt.
    pub(crate) fn defer_slot_cleanup(&self, work: &SlotCleanup) -> Result<()> {
        self.with(|c| c.execute(
            "update slot_cleanup set next_try = ?1 where slot_id = ?2 and sandbox_id = ?3",
            rusqlite::params![now(), work.slot_id, work.sandbox_id],
        ).map(|_| ()))
    }

    pub fn retry_slot_cleanup_later(&self, work: &SlotCleanup, attempts: u32) -> Result<()> {
        let delay = (60_i64 << attempts.saturating_sub(1).min(3)).min(300);
        let retry = ts(chrono::Utc::now() + chrono::Duration::seconds(delay));
        self.with(|c| c.execute(
            "update slot_cleanup set next_try = ?1, attempts = ?2
             where slot_id = ?3 and sandbox_id = ?4 and attempts = ?2 - 1",
            rusqlite::params![retry, attempts, work.slot_id, work.sandbox_id],
        ).map(|_| ()))
    }

    pub fn degraded_ssh_providers(&self, attempts: u32) -> Result<Vec<String>> {
        self.with(|c| {
            let mut st = c.prepare("select distinct provider from slot_cleanup where provider like '%:ssh' and attempts >= ?")?;
            let providers = st.query_map([attempts], |r| r.get(0))?.collect();
            providers
        })
    }

    pub fn slot_cleanup_done(&self, work: &SlotCleanup, remove: bool) -> Result<()> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let slot = rusqlite::params![work.slot_id, work.sandbox_id];
            if remove {
                if tx.execute("delete from slots where id = ? and sandbox_id = ?", slot)? > 0 {
                    tx.execute("update projects set sandbox_id = null where sandbox_id = ?", [&work.sandbox_id])?;
                }
            } else {
                tx.execute("update slots set job_id = null where id = ? and sandbox_id = ?", slot)?;
            }
            tx.execute("delete from slot_cleanup where slot_id = ? and sandbox_id = ?", slot)?;
            tx.commit()
        })
    }

    /// Use the existing disposable-slot queue so older workers also exclude a dirty slot.
    pub(crate) fn mark_slot_disposable(&self, slot: &Slot, job: i64) -> Result<()> {
        self.with(|c| c.execute("update slots set fork=1 where id=? and sandbox_id=? and job_id=?",
            rusqlite::params![slot.id, slot.sandbox_id, job]).map(|_| ()))
    }

    /// A second slot is held only while the worker reads the project's pre-bundle recipe.
    pub(crate) fn claim_recipe_source(&self, slot: &Slot, job: &Job, provider: &str) -> Result<bool> {
        let mut conn = self.conn.lock().expect("db lock");
        let tx = conn.transaction()?;
        let claimed = tx.execute("update slots set job_id=?1 where id=?2 and sandbox_id=?3 and project_id=?4 and fork=0
            and (provider=?5 or provider is null) and not exists(select 1 from jobs where id=slots.job_id and status in ('queued','running'))
            and exists(select 1 from jobs where id=?1 and owner is ?6 and restarts=?7 and status='running')",
            rusqlite::params![job.id, slot.id, slot.sandbox_id, job.project_id, provider, job.owner, job.restarts])? == 1;
        if claimed {
            tx.execute("insert into job_steps(job_id,key,result) values(?,'recipe.source',?)", (job.id, slot.id.to_string()))?;
        }
        tx.commit()?;
        Ok(claimed)
    }

    pub(crate) fn release_recipe_source(&self, job: &Job) -> Result<()> {
        let mut conn = self.conn.lock().expect("db lock");
        // Immediate: it reads before it writes, and SQLite's busy timeout does not cover a read turning into a write.
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let owned: bool = tx.query_row("select exists(select 1 from jobs where id=? and owner is ? and restarts=?)",
            rusqlite::params![job.id, job.owner, job.restarts], |r| r.get(0))?;
        if owned {
            tx.execute("update slots set job_id=null where job_id=?1 and id=(select result from job_steps where job_id=?1 and key='recipe.source')", [job.id])?;
            tx.execute("delete from job_steps where job_id=? and key='recipe.source'", [job.id])?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn release_slots(&self, job_id: i64) -> Result<()> {
        self.with(|c| c.execute(
            "update slots set job_id = null where job_id = ? and fork = 0
             and not exists (select 1 from slot_cleanup q where q.slot_id = slots.id and q.sandbox_id = slots.sandbox_id)",
            [job_id],
        ).map(|_| ()))
    }
    /// Status of the job a slot holds, for "is this sandbox busy".
    pub fn job_status(&self, id: i64) -> Result<Option<String>> {
        self.with(|c| c.query_row("select status from jobs where id = ?", [id], |r| r.get(0)).optional())
    }

    // ---- journal

    pub fn step_get(&self, job_id: i64, key: &str) -> Result<Option<String>> {
        self.with(|c| c.query_row("select result from job_steps where job_id = ? and key = ?", rusqlite::params![job_id, key], |r| r.get(0)).optional())
    }
    pub fn step_put(&self, job_id: i64, key: &str, json: &str) -> Result<()> {
        self.with(|c| c.execute("insert or replace into job_steps (job_id, key, result) values (?, ?, ?)", rusqlite::params![job_id, key, json]).map(|_| ()))
    }
    pub fn step_count(&self, job_id: i64) -> Result<i64> {
        self.with(|c| c.query_row("select count(*) from job_steps where job_id = ?", [job_id], |r| r.get(0)))
    }
    pub fn proc_get(&self, job_id: i64, key: &str) -> Result<Option<Proc>> {
        self.with(|c| {
            c.query_row("select sandbox_id, pid, started, acked from job_procs where job_id = ? and key = ?", rusqlite::params![job_id, key], |r| {
                Ok(Proc { sandbox_id: r.get(0)?, pid: r.get::<_, i64>(1)? as u64, started: r.get(2)?, acked: r.get::<_, i64>(3)? != 0 })
            })
            .optional()
        })
    }
    /// The background commands a job started whose result is not stored yet, by key: they may still run.
    pub fn open_procs(&self, job_id: i64) -> Result<Vec<(String, Proc)>> {
        self.with(|c| {
            let mut st = c.prepare("select key, sandbox_id, pid, started, acked from job_procs p where job_id = ? and not exists (select 1 from job_steps s where s.job_id = p.job_id and s.key = p.key)")?;
            let rows = st.query_map([job_id], |r| Ok((r.get(0)?, Proc { sandbox_id: r.get(1)?, pid: r.get::<_, i64>(2)? as u64, started: r.get(3)?, acked: r.get::<_, i64>(4)? != 0 })))?;
            rows.collect()
        })
    }
    /// Journal keys of the job that end with `suffix`.
    pub fn step_keys(&self, job_id: i64, suffix: &str) -> Result<Vec<String>> {
        self.with(|c| {
            let mut st = c.prepare("select key from job_steps where job_id = ? and substr(key, -length(?)) = ? order by key")?;
            let rows = st.query_map(rusqlite::params![job_id, suffix, suffix], |r| r.get(0))?;
            rows.collect()
        })
    }
    pub fn proc_put(&self, job_id: i64, key: &str, p: &Proc) -> Result<()> {
        self.with(|c| {
            c.execute(
                "insert or replace into job_procs (job_id, key, sandbox_id, pid, started, acked) values (?, ?, ?, ?, ?, ?)",
                rusqlite::params![job_id, key, p.sandbox_id, p.pid as i64, p.started, p.acked as i64],
            )
            .map(|_| ())
        })
    }

    // ---- outbox

    pub fn outbox_add(&self, kind: &str, payload: &str) -> Result<()> {
        let at = now();
        self.with(|c| c.execute("insert into outbox (kind, payload, created, next_try) values (?, ?, ?, ?)", rusqlite::params![kind, payload, at, at]).map(|_| ()))
    }
    pub fn outbox_due(&self) -> Result<Vec<OutboxItem>> {
        self.outbox_batch(u32::MAX)
    }

    pub(crate) fn outbox_batch(&self, limit: u32) -> Result<Vec<OutboxItem>> {
        let at = now();
        self.with(|c| {
            // Deliver only the oldest pending message for a given (kind, entity). A backoff
            // protects that entity's order without delaying other jobs or runs.
            let mut st = c.prepare(
                "with pending as (
                     select id, kind, payload, next_try,
                            case when json_valid(payload) then
                                json_extract(payload, case kind when 'report' then '$.runId' else '$.jobId' end)
                            end as entity
                     from outbox where done is null and parked is null
                 ), ordered as (
                     select *, row_number() over (partition by kind, entity, case when entity is null then id end order by id) as position
                     from pending
                 )
                 select id, kind, payload from ordered where position = 1 and (next_try is null or next_try <= ?)
                 order by id limit ?",
            )?;
            let all = st.query_map(rusqlite::params![at, limit], |r| Ok(OutboxItem { id: r.get(0)?, kind: r.get(1)?, payload: r.get(2)? }))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(all)
        })
    }
    pub fn outbox_done(&self, id: i64) -> Result<()> {
        self.with(|c| c.execute("update outbox set done = ?, last_error = null where id = ?", rusqlite::params![now(), id]).map(|_| ()))
    }
    /// A delivery failed: tries + 1, and the next try later (5 s doubling, at most 10 minutes).
    pub fn outbox_failed(&self, id: i64, error: &str) -> Result<()> {
        self.with(|c| {
            let tries: i64 = c.query_row("select tries from outbox where id = ?", [id], |r| r.get(0))?;
            let next = ts(chrono::Utc::now() + outbox_backoff(tries));
            c.execute("update outbox set tries = tries + 1, next_try = ?, last_error = ? where id = ?", rusqlite::params![next, error, id]).map(|_| ())
        })
    }

    pub fn outbox_park(&self, id: i64, error: &str) -> Result<()> {
        self.with(|c| c.execute("update outbox set tries = tries + 1, parked = ?, last_error = ? where id = ?", rusqlite::params![now(), error, id]).map(|_| ()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A user with two projects, as `owner` in test/boxes.test.ts.
    fn owner(db: &Db, id: i64, login: &str) -> (i64, i64, i64) {
        db.with(|c| {
            c.execute("insert into users (github_id, login, created) values (?, ?, ?)", rusqlite::params![id, login, now()])?;
            let u = c.last_insert_rowid();
            let mut p = Vec::new();
            for n in 1..=2 {
                c.execute(
                    "insert into projects (owner_id, installation_id, repo, repo_id, default_branch, created) values (?, 9, ?, ?, 'main', ?)",
                    rusqlite::params![u, format!("{login}/{n}"), id * 10 + n, now()],
                )?;
                p.push(c.last_insert_rowid());
            }
            Ok((u, p[0], p[1]))
        })
        .unwrap()
    }

    fn set(db: &Db, sql: &str, p: impl rusqlite::Params) {
        db.with(|c| c.execute(sql, p)).unwrap();
    }

    #[test]
    fn a_superseded_run_cannot_start_finish_or_fail_under_its_old_job() {
        let db = Db::memory().unwrap();
        let (_, a, _) = owner(&db, 1, "t");
        set(&db, "insert into runs (id, project_id, pr, head, base, base_ref, status, token, created) values (1, ?, 7, 'h', 'b', 'main', 'queued', 't', '2026')", [a]);
        let job = db.enqueue(a, "run", Some(1)).unwrap();
        assert!(db.claim_job(job, "one").unwrap());
        let claim = db.job(job).unwrap().unwrap();
        set(&db, "update runs set status = 'cancelled' where id = ?", [1]);
        for status in ["running", "done", "failed"] {
            assert!(!db.update_live_run(&claim, &[("status", text(status))]).unwrap());
            assert_eq!(db.run(1).unwrap().unwrap().status, "cancelled");
        }
    }

    #[test]
    fn an_unreleased_one_row_per_step_credential_table_moves_aside() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        pragmas(&conn).unwrap();
        conn.execute_batch(UI_SCHEMA).unwrap();
        conn.execute_batch("create table credential_writes (job integer not null, key text not null, what text not null, class text not null, state text not null, primary key (job, key)); insert into credential_writes values (1, 'a.key', 'x', 'reusable', 'pending');").unwrap();
        ensure_own(&mut conn).unwrap();
        let has_id: i64 = conn.query_row("select count(*) from pragma_table_info('credential_writes') where name = 'id'", [], |r| r.get(0)).unwrap();
        let kept: i64 = conn.query_row("select count(*) from credential_writes_unreleased", [], |r| r.get(0)).unwrap();
        assert_eq!((has_id, kept), (1, 1));
        // A second start changes nothing.
        ensure_own(&mut conn).unwrap();
    }

    #[test]
    fn lite_approves_only_the_first_setups_own_saved_recipe() {
        let db = Db::memory().unwrap();
        db.with(|c| c.execute_batch("alter table projects add column access_recipe text;
            alter table projects add column access_origin text; alter table projects add column access_by integer;
            alter table projects add column access_at text; alter table projects add column setup_request_by integer")).unwrap();
        let (_, project, _) = owner(&db, 1, "fixture");
        set(&db, "update projects set source='/repo', setup_request_by=owner_id where id=?", [project]);
        set(&db, "insert into jobs (id, project_id, kind, status, created) values (1, ?, 'run', 'running', 'now')", [project]);
        db.save_setup_recipe(project, 1, "setup", &[("recipe", text("setup"))]).unwrap();
        db.update_project(project, &[("recipe", text("repair"))]).unwrap();
        let approved: Option<String> = db.with(|c| c.query_row("select access_recipe from projects where id=?", [project], |r| r.get(0))).unwrap();
        assert_eq!(approved.as_deref(), Some("setup"));
    }

    #[test]
    fn a_run_says_whether_its_pr_comes_from_a_fork() {
        let db = Db::memory().unwrap();
        let (_, a, _) = owner(&db, 1, "t");
        let insert = "insert into runs (project_id, pr, head, base, base_ref, status, token, created, fork) values (?, 7, 'h', 'b', 'main', 'queued', 't', '2026-01-01T00:00:00.000Z', ?)";
        set(&db, insert, rusqlite::params![a, 0]);
        let branch = db.with(|c| Ok(c.last_insert_rowid())).unwrap();
        set(&db, insert, rusqlite::params![a, 1]);
        let fork = db.with(|c| Ok(c.last_insert_rowid())).unwrap();
        assert!(!db.run(branch).unwrap().unwrap().fork);
        assert!(db.run(fork).unwrap().unwrap().fork);
    }

    #[test]
    fn ended_is_due_while_sandbox_ready_is_backed_off() {
        let db = Db::memory().unwrap();
        let (_, project, _) = owner(&db, 1, "t");
        let id = db.enqueue(project, "setup", None).unwrap();
        assert!(db.claim_job(id, "one").unwrap());
        let job = db.job(id).unwrap().unwrap();
        db.sandbox_ready(&job, 1_500_000).unwrap();
        let ready = db.outbox_due().unwrap().pop().unwrap();
        assert_eq!(ready.kind, "sandbox_ready");
        set(&db, "update outbox set next_try = '2999-01-01T00:00:00.000Z' where id = ?", [ready.id]);
        db.outbox_add("ended", &ready.payload).unwrap();
        let due = db.outbox_due().unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].kind, "ended");
    }

    #[test]
    fn now_is_js_iso() {
        let n = now();
        assert_eq!(n.len(), 24);
        assert!(n.ends_with('Z') && &n[10..11] == "T" && &n[19..20] == ".");
    }

    #[test]
    fn sandbox_intervals_survive_takeover_without_billing_the_gap() {
        let db = Db::memory().unwrap();
        let (_, project, _) = owner(&db, 1, "t");
        let id = db.enqueue(project, "setup", None).unwrap();
        db.claim_job(id, "one").unwrap();
        let job = db.job(id).unwrap().unwrap();
        let first = db.sandbox_ready(&job, 1_500_000).unwrap();
        db.sandbox_stopped(&job, first, 180_000).unwrap();
        db.sandbox_stopped(&job, first, 780_000).unwrap();
        let interrupted = db.sandbox_ready(&job, 3_000_000).unwrap();
        set(&db, "update jobs set owner = 'two', restarts = 1 where id = ?", [id]);
        assert!(db.sandbox_ready(&job, 4_000_000).is_err());
        db.sandbox_stopped(&job, interrupted, 1_000_000).unwrap();
        let next = db.job(id).unwrap().unwrap();
        let last = db.sandbox_ready(&next, 5_000_000).unwrap();
        db.sandbox_stopped(&next, last, 60_000).unwrap();
        let result = db.with(|c| c.query_row("select count(*), count(elapsed_ms), sum(elapsed_ms) from sandbox_intervals where job_id = ?", [id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?)))).unwrap();
        assert_eq!(result, (3, 2, 240_000));
    }

    #[test]
    fn claim_is_exclusive_between_owners() {
        let db = Db::memory().unwrap();
        let (_, a, _) = owner(&db, 1, "t");
        let j = db.enqueue(a, "run", None).unwrap();
        assert!(db.claim_job(j, "one").unwrap());
        assert!(!db.claim_job(j, "two").unwrap());
        let job = db.job(j).unwrap().unwrap();
        assert_eq!(job.owner.as_deref(), Some("one"));
        assert_eq!(job.status, "running");
        assert!(job.started.is_some());
    }

    #[test]
    fn adopt_stale_takes_only_stale_jobs() {
        let db = Db::memory().unwrap();
        let (_, a, _) = owner(&db, 1, "t");
        let fresh = db.enqueue(a, "run", None).unwrap();
        let stale = db.enqueue(a, "run", None).unwrap();
        let orphan = db.enqueue(a, "run", None).unwrap();
        let mine = db.enqueue(a, "run", None).unwrap();
        let queued = db.enqueue(a, "run", None).unwrap();
        for (j, o) in [(fresh, "other"), (stale, "other"), (orphan, "other"), (mine, "me")] {
            assert!(db.claim_job(j, o).unwrap());
        }
        set(&db, "update jobs set heartbeat = '2026-01-01T00:00:00.000Z' where id in (?, ?)", [stale, mine]);
        // A job from before the orchestrator: no owner.
        set(&db, "update jobs set owner = null where id = ?", [orphan]);
        let before = ts(chrono::Utc::now() - chrono::Duration::seconds(60));
        let got: Vec<i64> = db.adopt_stale("me", &before).unwrap().iter().map(|j| j.id).collect();
        assert_eq!(got, vec![stale, orphan], "not the fresh one, not my own, not a queued one");
        for j in [stale, orphan] {
            let job = db.job(j).unwrap().unwrap();
            assert_eq!(job.owner.as_deref(), Some("me"));
            assert_eq!(job.restarts, 1);
            let log = db.job_log(j).unwrap().unwrap();
            assert!(log.ends_with(" the orchestrator picked this job up where it was\n"), "{log}");
            assert_eq!(log.as_bytes()[2], b':');
        }
        assert_eq!(db.job(fresh).unwrap().unwrap().restarts, 0);
        assert_eq!(db.job(queued).unwrap().unwrap().status, "queued");
        assert!(db.adopt_stale("me", &before).unwrap().is_empty(), "they beat now");
    }

    #[test]
    fn beat_touches_only_own_rows() {
        let db = Db::memory().unwrap();
        let (_, a, _) = owner(&db, 1, "t");
        let j1 = db.enqueue(a, "run", None).unwrap();
        let j2 = db.enqueue(a, "run", None).unwrap();
        db.claim_job(j1, "me").unwrap();
        db.claim_job(j2, "other").unwrap();
        set(&db, "update jobs set heartbeat = 'old'", []);
        db.beat("me", &[j1, j2]).unwrap();
        let hb = |j| db.with(|c| c.query_row("select heartbeat from jobs where id = ?", [j], |r| r.get::<_, String>(0))).unwrap();
        assert_ne!(hb(j1), "old");
        assert_eq!(hb(j2), "old");
    }

    #[test]
    fn release_leases_and_end_job() {
        let db = Db::memory().unwrap();
        let (_, a, _) = owner(&db, 1, "t");
        let j1 = db.enqueue(a, "run", None).unwrap();
        let j2 = db.enqueue(a, "run", None).unwrap();
        db.claim_job(j1, "me").unwrap();
        db.claim_job(j2, "other").unwrap();
        db.release_leases("me").unwrap();
        let j = db.job(j1).unwrap().unwrap();
        assert_eq!((j.owner, j.status.as_str()), (None, "running"));
        let beat = db.with(|c| c.query_row("select heartbeat from jobs where id = ?", [j1], |r| r.get::<_, Option<String>>(0))).unwrap();
        assert!(beat.is_some(), "readiness dates a released lease by its last beat");
        assert_eq!(db.job(j2).unwrap().unwrap().owner.as_deref(), Some("other"));
        // Released: the next instance takes it at once, whatever the time.
        let before = ts(chrono::Utc::now() - chrono::Duration::seconds(60));
        assert_eq!(db.adopt_stale("next", &before).unwrap().len(), 1);
        db.finish_job(&db.job(j2).unwrap().unwrap(), "done", None).unwrap();
        let j = db.job(j2).unwrap().unwrap();
        assert_eq!((j.owner, j.status.as_str(), j.finished.is_some()), (None, "done", true));
        let due = db.outbox_due().unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].kind, "ended");
        assert_eq!(due[0].payload, format!("{{\"jobId\":{j2}}}"));
        db.outbox_failed(due[0].id, "UI unavailable").unwrap();
        assert!(db.outbox_due().unwrap().is_empty(), "backs off");
        db.outbox_done(due[0].id).unwrap();
    }

    #[test]
    fn github_burst_candidates_respect_max_jobs() {
        let db = Db::memory().unwrap();
        let (t, ta, tb) = owner(&db, 1, "tobi");
        let (_, ea, _) = owner(&db, 2, "eve");
        set(&db, "update users set max_jobs = 1 where id = ?", [t]);
        let j1 = db.enqueue(ta, "suggest", None).unwrap();
        let j2 = db.enqueue(tb, "suggest", None).unwrap();
        let j3 = db.enqueue(ea, "suggest", None).unwrap();
        let next = || db.next_job().unwrap().map(|j| j.id);
        assert_eq!(next(), Some(j1));
        assert!(db.claim_job(j1, "me").unwrap());
        assert_eq!(next(), Some(j3), "tobi has 1 of 1 running; eve's job goes first");
        assert!(db.claim_job(j3, "me").unwrap());
        assert_eq!(next(), None, "tobi's second job waits");
        db.end_job(j1, "done", None).unwrap();
        assert_eq!(next(), Some(j2));
    }

    #[test]
    fn next_job_takes_higher_priority_owners_first_then_owners_in_turn() {
        let db = Db::memory().unwrap();
        let (_, fa, _) = owner(&db, 1, "free");
        let (busy, ba, bb) = owner(&db, 2, "busy");
        let (paid, pa, _) = owner(&db, 3, "paid");
        set(&db, "update users set job_priority = 1 where id = ?", [busy]);
        set(&db, "update users set job_priority = 1 where id = ?", [paid]);
        let free = db.enqueue(fa, "suggest", None).unwrap();
        let b1 = db.enqueue(ba, "suggest", None).unwrap();
        let b2 = db.enqueue(bb, "suggest", None).unwrap();
        let p1 = db.enqueue(pa, "suggest", None).unwrap();
        let next = || db.next_job().unwrap().map(|j| j.id);
        assert_eq!(next(), Some(b1), "a paying owner's job goes before an older free one");
        assert!(db.claim_job(b1, "me").unwrap());
        assert_eq!(next(), Some(p1), "busy runs one already: the other paying owner's newer job goes first");
        assert!(db.claim_job(p1, "me").unwrap());
        assert_eq!(next(), Some(b2));
        assert!(db.claim_job(b2, "me").unwrap());
        assert_eq!(next(), Some(free), "the free job waits until no paying job is queued");
        assert_eq!(db.next_jobs(1, 10).unwrap().len(), 0, "pages by place");
    }

    #[test]
    fn a_module_wait_requeues_the_job_with_its_reason_and_clears_lease_and_journal() {
        let db = Db::memory().unwrap();
        let (_, a, _) = owner(&db, 1, "tobi");
        let j = db.enqueue(a, "run", None).unwrap();
        assert!(db.claim_job(j, "me").unwrap());
        db.step_put(j, "checks", "\"go\"").unwrap();
        db.step_put(j, "keys.plan", r#"{"mode":"empty"}"#).unwrap();
        db.wait_for_module(j, Some("me"), 60_000, "free starts are used", 0).unwrap();
        db.wait_for_module(j, Some("me"), 60_000, "free starts are used", 0).unwrap();
        let job = db.job(j).unwrap().unwrap();
        assert_eq!((job.status.as_str(), job.owner), ("queued", None));
        assert!(db.step_get(j, "checks").unwrap().is_none(), "the PR's checks are asked again");
        assert!(db.step_get(j, "keys.plan").unwrap().is_some(), "the same run keeps its bounded decision");
        let (waiting, log): (String, String) = db.with(|c| c.query_row("select waiting, log from jobs where id = ?", [j], |r| Ok((r.get(0)?, r.get(1)?)))).unwrap();
        assert_eq!(waiting, "free starts are used");
        assert_eq!(log.matches("waits for a sandbox start: free starts are used").count(), 1, "the second wait found the job queued");
        assert!(db.next_job().unwrap().is_none(), "it waits out not_before");
        // Asked again while running: the same reason is logged once.
        set(&db, "update jobs set not_before = null where id = ?", [j]);
        assert!(db.claim_job(j, "me").unwrap());
        db.wait_for_module(j, Some("me"), 60_000, "free starts are used", 0).unwrap();
        let log: String = db.with(|c| c.query_row("select log from jobs where id = ?", [j], |r| r.get(0))).unwrap();
        assert_eq!(log.matches("waits for a sandbox start").count(), 1);
        // A stale orchestrator's wait leaves a job another one took over alone, journal included.
        set(&db, "update jobs set not_before = null where id = ?", [j]);
        assert!(db.claim_job(j, "new").unwrap());
        db.step_put(j, "checks", "\"go\"").unwrap();
        db.wait_for_module(j, Some("me"), 60_000, "free starts are used", 0).unwrap();
        assert_eq!(db.job(j).unwrap().unwrap().status, "running");
        assert!(db.step_get(j, "checks").unwrap().is_some());
    }

    #[test]
    fn github_burst_candidates_respect_job_cap() {
        let db = Db::memory().unwrap();
        let (t, a, b) = owner(&db, 1, "tobi");
        set(&db, "update users set job_cap = 1 where id = ?", [t]);
        let j1 = db.enqueue(a, "suggest", None).unwrap();
        let j2 = db.enqueue(b, "suggest", None).unwrap();
        assert_eq!(db.next_job().unwrap().map(|j| j.id), Some(j1));
        assert!(db.claim_job(j1, "me").unwrap());
        assert!(db.next_job().unwrap().is_none(), "the plan allows one at a time");
        set(&db, "update users set job_cap = null where id = ?", [t]);
        assert_eq!(db.next_job().unwrap().map(|j| j.id), Some(j2));
    }

    fn claim_database() -> (tempfile::TempDir, Db, Db) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("queue.sqlite");
        rusqlite::Connection::open(&path).unwrap().execute_batch(UI_SCHEMA).unwrap();
        let path = path.to_str().unwrap();
        let a = Db::open(path).unwrap();
        let b = Db::open(path).unwrap();
        (dir, a, b)
    }

    fn enqueue_run(db: &Db, project: i64, head: &str) -> i64 {
        let run = db.with(|c| {
            c.execute(
                "insert into runs (project_id, pr, head, base, base_ref, status, token, created) values (?, 7, ?, 'base', 'main', 'queued', 'token', ?)",
                rusqlite::params![project, head, now()],
            )?;
            Ok(c.last_insert_rowid())
        }).unwrap();
        db.enqueue(project, "run", Some(run)).unwrap()
    }

    fn ready_run(db: &Db, project: i64, head: &str) -> i64 {
        let id = enqueue_run(db, project, head);
        let claim = db.claim_eligible_job(id, "reader", true).unwrap().unwrap();
        db.preflight_ready(&claim, head, db.ci_revision(project, head).unwrap(), chrono::Utc::now(), None).unwrap();
        id
    }

    fn compete(a: &Db, b: &Db, first: i64, second: i64) -> (bool, bool) {
        let start = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            let claim = scope.spawn(|| {
                start.wait();
                a.claim_eligible_job(first, "first", false).unwrap().is_some()
            });
            start.wait();
            let second = b.claim_eligible_job(second, "second", false).unwrap().is_some();
            (claim.join().unwrap(), second)
        })
    }

    #[test]
    fn github_burst_concurrent_claims_respect_owner_caps() {
        for cap in ["max_jobs", "job_cap"] {
            let (_dir, a, b) = claim_database();
            let (user, one, two) = owner(&a, 1, "tester");
            set(&a, &format!("update users set {cap} = 1 where id = ?"), [user]);
            let first = ready_run(&a, one, "head-one");
            let second = ready_run(&b, two, "head-two");
            assert_eq!(a.queue_candidates(0, 10, false, true, None).unwrap().len(), 2);
            let (won_first, won_second) = compete(&a, &b, first, second);
            assert_ne!(won_first, won_second, "{cap} offers only one slot");
        }
    }

    #[test]
    fn requeued_sandbox_job_waits_for_an_owner_slot() {
        let db = Db::memory().unwrap();
        let (user, one, two) = owner(&db, 1, "tester");
        set(&db, "update users set max_jobs = 1 where id = ?", [user]);
        let requeued = ready_run(&db, one, "head-one");
        assert!(db.claim_eligible_job(requeued, "first", false).unwrap().is_some());
        set(&db, "update runs set status = 'running' where id = (select run_id from jobs where id = ?)", [requeued]);
        set(&db, "update jobs set status = 'queued', owner = null, heartbeat = null where id = ?", [requeued]);

        let active = ready_run(&db, two, "head-two");
        assert!(db.claim_eligible_job(active, "second", false).unwrap().is_some());
        let routes = r#"{"linux":true}"#;
        for (job, _, preflight) in db.queue_candidates(0, 10, true, true, Some(routes)).unwrap() {
            db.claim_eligible_job(job.id, "worker", preflight).unwrap();
        }
        let running_sandbox_jobs = db.with(|c| c.query_row(
            "select count(*) from jobs j join projects p on p.id = j.project_id
             where p.owner_id = ? and j.status = 'running' and j.started is not null",
            [user],
            |r| r.get::<_, i64>(0),
        )).unwrap();
        assert_eq!(running_sandbox_jobs, 1, "a requeued sandbox job must use an owner slot");
        for preflight in [true, false] {
            assert!(db.claim_eligible_job(requeued, "worker", preflight).unwrap().is_none());
        }

        db.end_job(active, "done", None).unwrap();
        let candidates = db.queue_candidates(0, 10, true, true, Some(routes)).unwrap();
        assert_eq!(candidates.iter().map(|(job, _, preflight)| (job.id, *preflight)).collect::<Vec<_>>(), [(requeued, false)]);
        let resumed = db.claim_eligible_job(requeued, "worker", false).unwrap().unwrap();
        assert!(!resumed.is_preflight());
    }

    #[test]
    fn concurrent_ready_claims_cannot_use_an_invalidated_head() {
        let (_dir, a, b) = claim_database();
        let (_, one, two) = owner(&a, 1, "tester");
        let first = ready_run(&a, one, "head-one");
        let second = ready_run(&b, two, "head-two");
        assert_eq!(a.queue_candidates(0, 10, false, true, None).unwrap().len(), 2);
        set(&b, "insert into ci_check_changes values (11, 'head-one', 1)", []);
        assert_eq!(compete(&a, &b, first, second), (false, true));
        let claim = a.claim_eligible_job(first, "reader", true).unwrap().unwrap();
        // A green HTTP response from before the invalidation cannot publish readiness.
        a.preflight_ready(&claim, "head-one", 0, chrono::Utc::now(), None).unwrap();
        assert_eq!(a.step_get(first, "checks").unwrap(), None);
        assert!(b.claim_eligible_job(first, "sandbox", false).unwrap().is_none());
        let claim = a.claim_eligible_job(first, "reader", true).unwrap().unwrap();
        a.preflight_ready(&claim, "head-one", 1, chrono::Utc::now(), None).unwrap();
        set(&b, "update runs set head = 'new-head' where id = ?", [claim.run_id.unwrap()]);
        assert!(b.claim_eligible_job(first, "sandbox", false).unwrap().is_none());
        assert!(b.claim_eligible_job(first, "reader", true).unwrap().is_some());
    }

    #[test]
    fn preflight_hands_off_a_ready_job_only_from_its_own_lease() {
        let db = Db::memory().unwrap();
        let (_, project, _) = owner(&db, 1, "tester");
        let job = enqueue_run(&db, project, "head");
        let first = db.claim_eligible_job(job, "first", true).unwrap().unwrap();
        assert!(first.is_preflight());
        let wrong = Job { restarts: first.restarts + 1, ..first.clone() };
        db.preflight_ready(&wrong, "head", 0, chrono::Utc::now(), None).unwrap();
        assert!(db.step_get(job, "ci.ready").unwrap().is_none());
        db.preflight_ready(&first, "head", 0, chrono::Utc::now(), None).unwrap();
        assert!(db.step_get(job, "ci.ready").unwrap().is_some());
        let routes = Some(r#"{"linux":true,"macos":null,"named":{}}"#);
        assert!(db.queue_candidates(0, 10, true, false, routes).unwrap().is_empty());
        assert_eq!(db.queue_candidates(0, 10, false, true, routes).unwrap()[0].0.id, job);
        set(&db, "update job_steps set result = json_set(result, '$[2]', '2000-01-01T00:00:00.000Z') where job_id = ? and key = 'ci.ready'", [job]);
        assert!(db.claim_eligible_job(job, "sandbox", false).unwrap().is_none(), "expiry is checked again at the claim");
        let refresh = db.claim_eligible_job(job, "reader", true).unwrap().unwrap();
        db.preflight_ready(&refresh, "head", 0, chrono::Utc::now(), None).unwrap();
        let saturated = Some(r#"{"linux":true,"macos":null,"named":{"tester":false}}"#);
        assert!(db.queue_candidates(0, 10, false, true, saturated).unwrap().is_empty());
        assert!(!db.claim_eligible_job(job, "second", false).unwrap().unwrap().is_preflight());
    }

    #[test]
    fn cancelling_after_admission_keeps_started_and_publishes_ended() {
        let db = Db::memory().unwrap();
        let (_, project, _) = owner(&db, 1, "tester");
        let id = enqueue_run(&db, project, "head");
        assert!(db.claim_job(id, "worker").unwrap());
        let job = db.job(id).unwrap().unwrap();
        assert!(job.started.is_some());
        db.cancel_admitted(&Job { restarts: job.restarts + 1, ..job.clone() }).unwrap();
        assert_eq!(db.job(id).unwrap().unwrap().status, "running");
        assert!(db.outbox_batch(10).unwrap().is_empty());
        db.cancel_admitted(&job).unwrap();
        db.cancel_admitted(&job).unwrap();
        let finished = db.job(id).unwrap().unwrap();
        assert_eq!(finished.status, "cancelled");
        assert_eq!(finished.started, job.started);
        assert!(finished.finished.is_some());
        let outbox = db.outbox_batch(10).unwrap();
        assert_eq!(outbox.len(), 1);
        assert_eq!(outbox[0].kind, "ended");
    }

    #[test]
    fn ci_decisions_are_applied_only_by_the_current_claim() {
        let db = Db::memory().unwrap();
        let (_, a, _) = owner(&db, 1, "t");
        set(&db, "insert into runs (id, project_id, pr, head, base, base_ref, status, token, created) values (1, ?, 7, 'h', 'b', 'main', 'queued', 't', '2026')", [a]);
        let j = db.enqueue(a, "run", Some(1)).unwrap();
        assert!(db.claim_job(j, "one").unwrap());
        let old = db.job(j).unwrap().unwrap();
        db.step_put(j, "pull", "null").unwrap();
        assert!(db.defer_ci(&old, 60_000, "waiting for CI").unwrap());
        assert_eq!(db.step_count(j).unwrap(), 0, "the next claim asks again");
        assert_eq!(db.job(j).unwrap().unwrap().owner, None);
        assert!(db.next_job().unwrap().is_none(), "not before its time");

        set(&db, "update jobs set not_before = '2000-01-01T00:00:00.000Z' where id = ?", [j]);
        assert!(db.claim_job(j, "two").unwrap());
        let new = db.job(j).unwrap().unwrap();
        db.step_put(j, "pull", "null").unwrap();
        assert!(!db.defer_ci(&old, 60_000, "stale wait").unwrap());
        assert!(!db.skip_ci(&old, "stale failure", false, None).unwrap());
        assert!(!db.ci_go(&old, None).unwrap());
        assert_eq!(db.step_count(j).unwrap(), 1, "a late response leaves the new journal alone");
        assert_eq!(db.run(1).unwrap().unwrap().status, "queued");
        let failed = [serde_json::json!({ "source": "check", "name": "build", "producer": "ci" })];
        assert!(db.skip_ci(&new, "real failure", false, Some(&failed)).unwrap());
        let saved: String = db.with(|c| c.query_row("select ci_failed from runs where id = 1", [], |row| row.get(0))).unwrap();
        assert_eq!(serde_json::from_str::<Vec<serde_json::Value>>(&saved).unwrap(), failed);
        let ended = db.job(j).unwrap().unwrap();
        assert_eq!(ended.status, "done");
        assert!(ended.started.is_none(), "no sandbox time for a CI skip");
        assert_eq!(db.run(1).unwrap().unwrap().outcome.as_deref(), Some("SKIP"));
    }

    #[test]
    fn ci_proof_check_skip_marker_roundtrips_without_starting_sandbox() {
        for (run_id, payload) in [
            (
                10_i64,
                serde_json::json!({
                    "kind": "skip",
                    "reason": "the PR's other checks failed first: proof check proof-gate (github-actions) failed; no browser test ran",
                    "failed": [{ "source": "check", "name": "proof-gate", "producer": "15368", "app": "github-actions", "proof": "failed" }]
                }),
            ),
            (
                11_i64,
                serde_json::json!({
                    "kind": "skip",
                    "reason": "could not read the PR's other checks: proof check proof-gate (github-actions) missing after 60 min; no browser test ran",
                    "failed": [{ "source": "check", "name": "proof-gate", "producer": null, "app": "github-actions", "proof": "inconclusive", "why": "missing" }]
                }),
            ),
        ] {
            let db = Db::memory().unwrap();
            let (_, a, _) = owner(&db, 1, "t");
            set(&db, "insert into runs (id, project_id, pr, head, base, base_ref, status, token, created) values (?, ?, 7, 'h', 'b', 'main', 'queued', 't', '2026')", rusqlite::params![run_id, a]);
            let j = db.enqueue(a, "run", Some(run_id)).unwrap();
            let job = db.claim_eligible_job(j, "worker-1", true).unwrap().unwrap();
            let decision: crate::ui::CiDecision = serde_json::from_value(payload.clone()).unwrap();
            let crate::ui::CiDecision::Skip { reason, blocked, failed } = decision else {
                panic!("expected CiDecision::Skip");
            };
            assert!(!blocked);
            assert!(db.skip_ci(&job, &reason, blocked, failed.as_deref()).unwrap());
            let saved_failed: String = db.with(|c| c.query_row("select ci_failed from runs where id = ?", [run_id], |row| row.get(0))).unwrap();
            assert_eq!(serde_json::from_str::<serde_json::Value>(&saved_failed).unwrap(), payload["failed"]);
            let ended = db.job(j).unwrap().unwrap();
            assert_eq!(ended.status, "done");
            assert!(ended.started.is_none(), "proof-check skip must never start a sandbox");
            assert_eq!(db.run(run_id).unwrap().unwrap().outcome.as_deref(), Some("SKIP"));
        }
    }

    #[test]
    fn next_job_honours_a_running_setup() {
        let db = Db::memory().unwrap();
        let (_, a, b) = owner(&db, 1, "t");
        let start = || {
            let j = db.next_job().unwrap();
            if let Some(j) = &j {
                db.claim_job(j.id, "me").unwrap();
            }
            j.map(|j| j.id)
        };
        let r1 = db.enqueue(a, "run", None).unwrap();
        let r2 = db.enqueue(a, "run", None).unwrap();
        let sb = db.enqueue(b, "setup", None).unwrap();
        let r3 = db.enqueue(b, "run", None).unwrap();
        assert_eq!([start(), start(), start()], [Some(r1), Some(r2), Some(sb)]);
        assert_eq!(start(), None, "b's run waits for b's setup");
        db.end_job(sb, "done", None).unwrap();
        assert_eq!(start(), Some(r3));
        let sa = db.enqueue(a, "setup", None).unwrap();
        let r4 = db.enqueue(a, "run", None).unwrap();
        assert_eq!(start(), None, "a's setup waits for a's runs, and a's newer run waits for the setup");
        db.end_job(r1, "done", None).unwrap();
        db.end_job(r2, "done", None).unwrap();
        assert_eq!(start(), Some(sa));
        assert_eq!(start(), None);
        db.end_job(sa, "done", None).unwrap();
        assert_eq!(start(), Some(r4));
    }

    #[test]
    fn a_failed_slot_insert_preserves_the_create_receipt_for_that_provider() {
        let db = Db::memory().unwrap();
        let (_, project, _) = owner(&db, 1, "tester");
        let job = db.enqueue(project, "run", None).unwrap();
        db.claim_job(job, "worker").unwrap();
        let (create, fresh) = db.reserve_create("provider-a", Some(job)).unwrap();
        assert!(fresh);
        db.record_created(&create.key, "sandbox-a").unwrap();
        db.with(|c| c.execute_batch("create trigger reject_slot before insert on slots begin select raise(abort, 'slot write failed'); end;")).unwrap();
        assert!(db.attach_created(&create, project, job, false).is_err());
        let (receipt, fresh) = db.reserve_create("provider-a", Some(job)).unwrap();
        assert!(!fresh);
        assert_eq!(receipt.sandbox_id.as_deref(), Some("sandbox-a"));
        db.with(|c| c.execute_batch("drop trigger reject_slot")).unwrap();
        let slot = db.attach_created(&receipt, project, job, false).unwrap();
        assert!(db.take_slot_on(project, job, Some("provider-b")).unwrap().is_none());
        db.retire_slot(&slot, "provider-a").unwrap();
        assert!(db.slot(slot.id).unwrap().is_some(), "active slots are not retired");
        db.end_job(job, "done", None).unwrap();
        db.retire_slot(&slot, "provider-a").unwrap();
        assert!(db.slot(slot.id).unwrap().is_none());
        assert!(db.orphan_creates("provider-b").unwrap().is_empty());
        assert_eq!(db.orphan_creates("provider-a").unwrap()[0].sandbox_id.as_deref(), Some("sandbox-a"));
    }

    #[test]
    fn a_private_cleanup_failure_excludes_the_slot_from_future_jobs() {
        let db = Db::memory().unwrap();
        let (_, p, _) = owner(&db, 1, "tester");
        let job = db.enqueue(p, "run", None).unwrap();
        let slot = db.add_slot(p, "unclean", job).unwrap();
        db.mark_slot_disposable(&slot, job).unwrap();
        db.release_slots(job).unwrap();
        assert!(db.take_slot(p, job + 1).unwrap().is_none());
        assert!(db.slot(slot.id).unwrap().unwrap().fork);
    }

    #[test]
    fn a_recipe_source_is_claimed_until_the_read_finishes() {
        let db = Db::memory().unwrap();
        let (_, p, _) = owner(&db, 1, "tester");
        let job = db.enqueue(p, "run", None).unwrap();
        db.claim_job(job, "worker").unwrap();
        let job = db.job(job).unwrap().unwrap();
        let slot = db.add_slot(p, "source", job.id).unwrap();
        db.release_slots(job.id).unwrap();
        assert!(db.claim_recipe_source(&slot, &job, "linux").unwrap());
        assert!(db.take_slot(p, job.id + 1).unwrap().is_none());
        db.release_recipe_source(&job).unwrap();
        assert_eq!(db.take_slot(p, job.id + 1).unwrap().unwrap().id, slot.id);
    }

    #[test]
    fn a_restarted_worker_waits_for_the_write_lock_to_release_its_recipe_source() {
        // The server or another worker holds the write lock for a moment. A transaction that reads before it
        // writes is not retried by SQLite's busy timeout: it failed at once with "database is locked".
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("g.sqlite");
        let path = path.to_str().unwrap();
        rusqlite::Connection::open(path).unwrap().execute_batch(UI_SCHEMA).unwrap();
        let db = Db::open(path).unwrap();
        let (_, p, _) = owner(&db, 1, "tester");
        let job = db.enqueue(p, "run", None).unwrap();
        db.claim_job(job, "worker").unwrap();
        let job = db.job(job).unwrap().unwrap();
        let other = rusqlite::Connection::open(path).unwrap();
        other.execute_batch("begin immediate").unwrap();
        let held = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(300));
            other.execute_batch("commit").unwrap();
        });
        db.release_recipe_source(&job).expect("waits for the lock instead of failing");
        held.join().unwrap();
    }

    #[tokio::test]
    async fn a_timed_step_keeps_its_end_while_another_connection_writes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("g.sqlite");
        let path = path.to_str().unwrap();
        rusqlite::Connection::open(path).unwrap().execute_batch(UI_SCHEMA).unwrap();
        let db = Db::open(path).unwrap();
        let (_, p, _) = owner(&db, 1, "tester");
        let job = enqueue_run(&db, p, "head");
        let run = db.job(job).unwrap().unwrap().run_id;
        let spans = |sql: &str| db.with(|c| c.query_row(sql, [], |r| r.get::<_, i64>(0))).unwrap();
        let other = rusqlite::Connection::open(path).unwrap();
        other.execute_batch("begin immediate").unwrap();
        crate::timing::scope(&db, run, async { crate::timing::Span::start(1, "Tester").end("ok") }).await;
        // The run goes on at once: the lock is still held and nothing is stored yet.
        assert_eq!(spans("select count(*) from run_spans"), 0);
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        other.execute_batch("commit").unwrap();
        let ended = "select count(*) from run_spans where phase = 'Tester' and ended is not null and outcome = 'ok'";
        for _ in 0..200 {
            if spans(ended) == 1 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(spans(ended), 1, "the step has its end");
        assert_eq!(spans("select count(*) from run_spans where outcome = 'incomplete'"), 0);
    }

    #[test]
    fn slots_keep_their_job_and_the_old_sandbox_becomes_the_first() {
        let db = Db::memory().unwrap();
        let (_, p, _) = owner(&db, 1, "t");
        db.update_project(p, &[("sandbox_id", text("old"))]).unwrap();
        let j1 = db.enqueue(p, "run", None).unwrap();
        let j2 = db.enqueue(p, "run", None).unwrap();
        db.claim_job(j1, "me").unwrap();
        db.claim_job(j2, "me").unwrap();
        assert_eq!(db.take_slot(p, j1).unwrap().unwrap().sandbox_id, "old");
        assert!(db.take_slot(p, j2).unwrap().is_none());
        let s2 = db.add_slot(p, "new", j2).unwrap();
        assert_eq!(db.take_slot(p, j2).unwrap().unwrap().id, s2.id);
        db.release_slots(j1).unwrap();
        db.drop_slot(s2.id).unwrap();
        assert_eq!(db.slots(p).unwrap().len(), 1);
    }

    #[test]
    fn slots_of_ended_jobs_can_be_reclaimed_unless_quarantined() {
        let db = Db::memory().unwrap();
        let (_, p, _) = owner(&db, 1, "t");
        let ended = db.enqueue(p, "run", None).unwrap();
        let next = db.enqueue(p, "run", None).unwrap();
        let dirty = db.add_slot(p, "dirty", ended).unwrap();
        let clean = db.add_slot(p, "clean", ended).unwrap();
        db.quarantine_slot(&SlotCleanup {
            scope: None,
            slot_id: dirty.id, sandbox_id: dirty.sandbox_id, provider: "linux:ssh".into(), remove: false, teardown: None,
        }).unwrap();
        db.end_job(ended, "cancelled", None).unwrap();

        assert_eq!(db.take_slot(p, next).unwrap().map(|slot| slot.id), Some(clean.id));
        assert_eq!(db.slot(dirty.id).unwrap().unwrap().job_id, Some(ended));
    }

    #[test]
    fn primary_slot_id_picks_the_first_non_fork_slot_not_queued_for_removal() {
        let db = Db::memory().unwrap();
        let (_, p, _) = owner(&db, 1, "t");
        let j1 = db.enqueue(p, "run", None).unwrap();
        let j2 = db.enqueue(p, "run", None).unwrap();
        let _fork = db.add_slot_as(p, "fork-sb", j1, true).unwrap();
        let s1 = db.add_slot_as(p, "primary-sb", j1, false).unwrap();
        let s2 = db.add_slot_as(p, "extra-sb", j2, false).unwrap();
        db.bind_legacy_slot(s1.id, "linux:remote").unwrap();
        db.bind_legacy_slot(s2.id, "linux:remote").unwrap();

        assert_eq!(db.primary_slot_id(p, "linux:remote").unwrap(), Some(s1.id));
        // A stop-only quarantine keeps s1 as primary; a removal quarantine promotes s2.
        db.quarantine_slot(&SlotCleanup {
            scope: Some("linux:remote".into()),
            slot_id: s1.id, sandbox_id: s1.sandbox_id.clone(), provider: "linux:remote".into(), remove: false, teardown: None,
        }).unwrap();
        assert_eq!(db.primary_slot_id(p, "linux:remote").unwrap(), Some(s1.id));
        db.quarantine_slot(&SlotCleanup {
            scope: Some("linux:remote".into()),
            slot_id: s1.id, sandbox_id: s1.sandbox_id, provider: "linux:remote".into(), remove: true, teardown: None,
        }).unwrap();
        assert_eq!(db.primary_slot_id(p, "linux:remote").unwrap(), Some(s2.id));
    }

    #[test]
    fn retained_slot_ids_caps_at_limit_and_skips_forks_removed_and_other_providers() {
        let db = Db::memory().unwrap();
        let (_, p, _) = owner(&db, 1, "t");
        let j1 = db.enqueue(p, "run", None).unwrap();
        let j2 = db.enqueue(p, "run", None).unwrap();
        let j3 = db.enqueue(p, "run", None).unwrap();
        let _fork = db.add_slot_as(p, "fork-sb", j1, true).unwrap();
        let s1 = db.add_slot_as(p, "primary-sb", j1, false).unwrap();
        let other = db.add_slot_as(p, "mac-sb", j1, false).unwrap();
        let s2 = db.add_slot_as(p, "secondary-sb", j2, false).unwrap();
        let s3 = db.add_slot_as(p, "overflow-sb", j3, false).unwrap();
        for s in [&s1, &s2, &s3] {
            db.bind_legacy_slot(s.id, "linux:remote:a").unwrap();
        }
        db.bind_legacy_slot(other.id, "macos:remote:b").unwrap();

        assert_eq!(db.retained_slot_ids(p, "linux:remote:a", 1).unwrap(), vec![s1.id]);
        assert_eq!(db.retained_slot_ids(p, "linux:remote:a", 2).unwrap(), vec![s1.id, s2.id]);
        assert_eq!(db.retained_slot_ids(p, "macos:remote:b", 2).unwrap(), vec![other.id]);

        // Stop-only quarantine keeps s2 in the retained set; removal quarantine promotes s3.
        db.quarantine_slot(&SlotCleanup {
            scope: Some("linux:remote:a".into()),
            slot_id: s2.id, sandbox_id: s2.sandbox_id.clone(), provider: "linux:remote".into(), remove: false, teardown: None,
        }).unwrap();
        assert_eq!(db.retained_slot_ids(p, "linux:remote:a", 2).unwrap(), vec![s1.id, s2.id]);
        db.quarantine_slot(&SlotCleanup {
            scope: Some("linux:remote:a".into()),
            slot_id: s2.id, sandbox_id: s2.sandbox_id.clone(), provider: "linux:remote".into(), remove: true, teardown: None,
        }).unwrap();
        assert_eq!(db.retained_slot_ids(p, "linux:remote:a", 2).unwrap(), vec![s1.id, s3.id]);
    }

    #[test]
    fn a_late_stop_returns_its_slot_only_while_the_sweep_has_not_claimed_it_and_only_for_its_own_lease() {
        let db = Db::memory().unwrap();
        let (_, p, _) = owner(&db, 1, "t");
        let held = |sandbox: &str| {
            let job = db.enqueue(p, "run", None).unwrap();
            db.claim_job(job, "worker-a").unwrap();
            let slot = db.add_slot(p, sandbox, job).unwrap();
            let lease = db.job(job).unwrap().unwrap();
            let interval = db.sandbox_ready(&lease, 0).unwrap();
            let work = SlotCleanup { scope: None, slot_id: slot.id, sandbox_id: slot.sandbox_id.clone(), provider: "remote".into(), remove: false, teardown: None };
            let until = db.quarantine_slot_until(&work, std::time::Duration::from_secs(120)).unwrap();
            db.finish_job_after(&lease, "cancelled", None, None, Some(&until)).unwrap();
            assert!(db.claim_slot_cleanups().unwrap().is_empty(), "the sweep waits for the original reply");
            let taken = db.take_slot(p, job + 100).unwrap();
            assert!(taken.is_none_or(|s| s.sandbox_id != sandbox), "a held slot is not handed out");
            db.with(|c| c.execute("update slots set job_id = null where job_id = ?", [job + 100])).unwrap();
            assert!(!db.outbox_due().unwrap().iter().any(|o| o.kind == "ended" && o.payload.contains(&format!("\"jobId\":{job}"))), "ended waits");
            (lease, slot, interval, work, until)
        };
        let ended_due = |job: i64| db.outbox_due().unwrap().iter().any(|o| o.kind == "ended" && o.payload.contains(&format!("\"jobId\":{job}")));
        let elapsed = |interval: i64| db.with(|c| c.query_row("select elapsed_ms from sandbox_intervals where id = ?", [interval], |r| r.get::<_, Option<i64>>(0))).unwrap();

        // Confirmed in time: priced, back in the pool, ended goes out.
        let (lease, slot, interval, work, until) = held("a");
        assert!(db.late_stop_settled(&lease, Some(LateConfirmation { interval: Some((interval, 1234)), work: &work, until: &until })).unwrap());
        assert_eq!(db.slot(slot.id).unwrap().unwrap().job_id, None);
        assert_eq!(elapsed(interval), Some(1234));
        assert!(ended_due(lease.id));
        assert!(!db.late_stop_settled(&lease, Some(LateConfirmation { interval: None, work: &work, until: &until })).unwrap(), "returned once");

        // The sweep claimed it first: the reply still prices its interval but leaves the slot to the sweep.
        let (lease, slot, interval, work, until) = held("b");
        db.with(|c| c.execute("update slot_cleanup set next_try = '2000-01-01T00:00:00.000Z' where sandbox_id = 'b'", [])).unwrap();
        assert_eq!(db.claim_slot_cleanups().unwrap().len(), 1);
        assert!(!db.late_stop_settled(&lease, Some(LateConfirmation { interval: Some((interval, 99)), work: &work, until: &until })).unwrap());
        assert_eq!(db.slot(slot.id).unwrap().unwrap().job_id, Some(lease.id), "still held for the sweep");
        assert_eq!(elapsed(interval), Some(99));

        // A failed reply only releases ended.
        let (lease, slot, interval, _, _) = held("c");
        assert!(!db.late_stop_settled(&lease, None).unwrap());
        assert_eq!(db.slot(slot.id).unwrap().unwrap().job_id, Some(lease.id));
        assert_eq!(elapsed(interval), None);
        assert!(ended_due(lease.id));

        // A successor's lease: neither priced nor returned.
        let (lease, slot, interval, work, until) = held("d");
        db.with(|c| c.execute("update jobs set status = 'running', restarts = restarts + 1, owner = 'worker-b' where id = ?", [lease.id])).unwrap();
        assert!(!db.late_stop_settled(&lease, Some(LateConfirmation { interval: Some((interval, 5)), work: &work, until: &until })).unwrap());
        assert_eq!(db.slot(slot.id).unwrap().unwrap().job_id, Some(lease.id));
        assert_eq!(elapsed(interval), None);
    }

    #[test]
    fn auto_setup_and_codex() {
        let db = Db::memory().unwrap();
        let (u, a, _) = owner(&db, 1, "t");
        db.auto_setup(u).unwrap();
        assert_eq!(db.next_job().unwrap().map(|j| j.id), None, "not connected yet");
        db.set_codex(u, &[("codex_state", text("connected")), ("codex_auth", text("sealed"))]).unwrap();
        assert_eq!(db.codex_auth(u).unwrap().as_deref(), Some("sealed"));
        db.auto_setup(u).unwrap();
        let j = db.next_job().unwrap().unwrap();
        assert_eq!((j.kind.as_str(), j.project_id), ("setup", a));
        assert_eq!(db.project(a).unwrap().unwrap().setup, "queued");
    }

    #[test]
    fn auto_setup_with_openrouter_needs_key_and_model() {
        let db = Db::memory().unwrap();
        let (u, a, _) = owner(&db, 1, "t");
        db.set_codex(u, &[("agent", text("openrouter")), ("openrouter_key", text("sealed"))]).unwrap();
        db.auto_setup(u).unwrap();
        assert_eq!(db.next_job().unwrap().map(|j| j.id), None, "no model yet");
        db.set_codex(u, &[("openrouter_model", text("anthropic/claude-x")), ("openrouter_context", int(200_000))]).unwrap();
        let row = db.agent(u).unwrap().unwrap();
        assert_eq!(row.provider, Provider::Openrouter);
        assert_eq!((row.model.as_deref(), row.context), (Some("anthropic/claude-x"), Some(200_000)));
        assert_eq!(db.agent_key(u, Provider::Openrouter).unwrap().as_deref(), Some("sealed"));
        db.auto_setup(u).unwrap();
        assert_eq!(db.next_job().unwrap().map(|j| j.project_id), Some(a));
    }

    #[test]
    fn auto_setup_with_claude_copilot_or_grok_needs_only_the_key() {
        for (agent, col) in [("claude", "claude_key"), ("copilot", "copilot_key"), ("grok", "grok_key")] {
            let db = Db::memory().unwrap();
            let (u, a, _) = owner(&db, 1, "t");
            db.set_codex(u, &[("agent", text(agent)), ("codex_state", text("connected"))]).unwrap();
            db.auto_setup(u).unwrap();
            assert_eq!(db.next_job().unwrap().map(|j| j.id), None, "{agent}: a Codex sign-in is not its key");
            db.set_codex(u, &[(col, text("sealed"))]).unwrap();
            let row = db.agent(u).unwrap().unwrap();
            assert_eq!((row.provider, row.model), (Provider::parse(Some(agent)), None), "no model: the CLI's default");
            assert_eq!(db.agent_key(u, row.provider).unwrap().as_deref(), Some("sealed"));
            assert_eq!(db.agent_key(u, Provider::Openrouter).unwrap(), None, "each provider has its own key");
            db.auto_setup(u).unwrap();
            assert_eq!(db.next_job().unwrap().map(|j| j.project_id), Some(a), "{agent}");
        }
    }

    #[test]
    fn failed_worker_migration_rolls_back_its_schema_changes() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        // An incomplete file lets the worker create its tables and add jobs.owner before failing.
        conn.execute_batch("create table jobs (id integer primary key)").unwrap();
        assert!(ensure_own(&mut conn).is_err());
        assert!(!table_exists(&conn, "job_steps").unwrap());
        let owner: i64 = conn
            .query_row("select count(*) from pragma_table_info('jobs') where name = 'owner'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(owner, 0);
    }

    #[test]
    fn open_adds_the_source_column_an_older_ui_lacks() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("g.sqlite");
        let path = path.to_str().unwrap();
        {
            let c = rusqlite::Connection::open(path).unwrap();
            c.execute_batch(&UI_SCHEMA.replace(", source text", "")).unwrap();
        }
        let db = Db::open(path).unwrap();
        let (_, p, _) = owner(&db, 1, "t");
        assert_eq!(db.project(p).unwrap().unwrap().source, None, "a GitHub project");
        db.update_project(p, &[("source", text("/home/me/shop"))]).unwrap();
        assert_eq!(db.project(p).unwrap().unwrap().source.as_deref(), Some("/home/me/shop"));
    }

    #[test]
    fn open_adds_own_tables_to_the_uis_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("g.sqlite");
        let path = path.to_str().unwrap();
        assert!(Db::open(path).is_err(), "without the UI's tables");
        {
            let c = rusqlite::Connection::open(path).unwrap();
            // The UI's jobs table as an older UI made it: no owner column yet.
            c.execute_batch(UI_SCHEMA).unwrap();
        }
        let db = Db::open(path).unwrap();
        assert_eq!(db.step_count(1).unwrap(), 0);
        drop(db);
        let db = Db::open(path).unwrap();
        let mode: String = db.with(|c| c.query_row("pragma journal_mode", [], |r| r.get(0))).unwrap();
        assert_eq!(mode, "wal");
    }
}
