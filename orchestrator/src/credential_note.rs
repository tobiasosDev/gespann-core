//! What a job records when it writes a tester credential into its sandbox: the fact, from the write
//! itself (`delivery::deliver`), never a plan made before it. Each attempt to write is a row of its own in
//! `credential_writes`: `pending` right before the bytes go out, then, in one transaction with the job
//! log's sentence and the run's `credential_note`, what happened to that attempt (`written`, `partial`). A
//! retry adds a row; it never overwrites an earlier attempt's. A relay token (`token`) or an endpoint
//! without a key (`none`) is recorded without a sentence. A row still `pending` (the worker stopped
//! mid-write, or recording the outcome failed) means: unknown, for good.
//!
//! The run's note only grows: each sentence of a write is added once, and nothing a later attempt does
//! takes one away. Exposure is a fact about the run.
//!
//! Which workers ran a job is recorded too: this worker adds a row to `credential_leases` each time it
//! starts or takes over a job (`record_lease`, under the job's `restarts` count). An older worker adds none.
//!
//! `runs.credential_record` is set only when the run's job ends, in the transaction that ends it: 1 when
//! every job of the run was run only by workers that record (a lease row for every takeover), every
//! credential step in their journals has a settled row, and no attempt is pending; so a run without a note
//! had no credential inside. Otherwise null: unknown. docs/access.md.
use anyhow::Result;
use rusqlite::{params, OptionalExtension};

use crate::db::Db;

/// What kind of credential went in, which decides what someone who copied it could do with it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Class {
    /// A sign-in with its refresh token: copied, it can be kept working.
    Renewable,
    /// A sign-in without its refresh token (fork runs): it works until it expires.
    AccessOnly,
    /// A key or token that works until it is revoked.
    Reusable,
}

impl Class {
    fn name(self) -> &'static str {
        match self {
            Class::Renewable => "renewable",
            Class::AccessOnly => "access-only",
            Class::Reusable => "reusable",
        }
    }
}

/// The sentence for `what` (e.g. "OpenRouter API key"); `written` false: a write that failed partway.
pub fn sentence(what: &str, class: Class, written: bool) -> String {
    if !written {
        return format!("Writing the tester's {what} into the sandbox failed partway: it may have been inside, where code in the pull request could have read it.");
    }
    match class {
        Class::Reusable => format!("The tester's {what} was inside the sandbox during this run: code in the pull request could have read it, and it works until it is revoked."),
        Class::Renewable => format!("The tester's {what} was inside the sandbox during this run, with its refresh token: code in the pull request could have read it and kept it working."),
        Class::AccessOnly => format!("An access-only copy of the tester's {what} was inside the sandbox during this run: code in the pull request could have read it and used it until it expires."),
    }
}

/// What one write puts into the sandbox, for its record.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind<'a> {
    /// A long-lived credential: a sentence in the log and the run's note.
    Credential(&'a str, Class),
    /// The step's model relay token: no long-lived credential.
    Token,
}

/// Where a write into a job's sandbox is recorded: the job and the journal key of its credential step. A
/// job that is not in the database (a bare journal in a test) records nothing.
pub struct Note<'a> {
    pub db: &'a Db,
    pub job: i64,
    pub key: &'a str,
}

/// One attempt to write, as `Note::pending` recorded it; `None`: the job is not in the database.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Attempt(Option<i64>);

impl Note<'_> {
    /// Before the bytes go out, durably, as a new attempt: from here until `settle` the run's record is
    /// unknown. An error here means the write must not happen.
    pub fn pending(&self, kind: Kind<'_>) -> Result<Attempt> {
        let (what, class) = match kind {
            Kind::Credential(what, class) => (what, class.name()),
            Kind::Token => ("model relay token", "token"),
        };
        let id = self.db.with(|c| {
            c.query_row(
                "insert into credential_writes (job, key, what, class, state) select ?1, ?2, ?3, ?4, 'pending' where exists (select 1 from jobs where id = ?1) returning id",
                params![self.job, self.key, what, class],
                |r| r.get::<_, i64>(0),
            )
            .optional()
        })?;
        Ok(Attempt(id))
    }

    /// That attempt's outcome, in one transaction with its sentence in the job log and the run's note. When
    /// that fails the row stays pending (unknown), and the job log says so where it can.
    pub fn settle(&self, attempt: Attempt, kind: Kind<'_>, written: bool) {
        let Attempt(Some(id)) = attempt else { return };
        let recorded = self.db.with(|c| {
            let tx = c.unchecked_transaction()?;
            let state = match (kind, written) {
                (Kind::Token, _) => "token",
                (_, true) => "written",
                (_, false) => "partial",
            };
            let changed = tx.execute("update credential_writes set state = ?2 where id = ?1 and state = 'pending'", params![id, state])?;
            if let (1, Kind::Credential(what, class)) = (changed, kind) {
                let line = sentence(what, class, written);
                tx.execute("update jobs set log = substr(log || ?1, -200000) where id = ?2", params![format!("{} {line}\n", &crate::db::now()[11..19]), self.job])?;
                // The note only grows: each sentence once, after what earlier attempts put there.
                tx.execute(
                    "update runs set credential_note = case
                        when credential_note is null or credential_note = '' then ?1
                        when instr(char(10) || credential_note || char(10), char(10) || ?1 || char(10)) > 0 then credential_note
                        else credential_note || char(10) || ?1 end
                     where id = (select run_id from jobs where id = ?2)",
                    params![line, self.job],
                )?;
            }
            tx.commit()
        });
        if let Err(e) = recorded {
            crate::log("warn", &format!("could not record the tester credential write of job {} ({}): {e:#}", self.job, self.key));
            let _ = self.db.append_log(self.job, "Could not record what went into the sandbox for the tester's credential; this run's credential record is unknown.");
        }
    }

    /// Nothing went in for this step (an endpoint without a key): an attempt of its own, settled at once.
    pub fn nothing(&self) -> Result<()> {
        self.db.with(|c| {
            c.execute(
                "insert into credential_writes (job, key, what, class, state) select ?1, ?2, 'nothing', 'none', 'none' where exists (select 1 from jobs where id = ?1)",
                params![self.job, self.key],
            )
        })?;
        Ok(())
    }
}

/// This worker runs job `job` under its `restarts` count: whatever it writes into the job's sandbox from
/// here on is recorded. A takeover by an older worker adds no row, which leaves the run's record unknown.
pub fn record_lease(db: &Db, job: i64, restarts: i64) -> Result<()> {
    db.with(|c| c.execute("insert or ignore into credential_leases (job, restarts) values (?1, ?2)", params![job, restarts]))?;
    Ok(())
}

/// Run by `Db::finish_job_after` in the transaction that ends job `?1`. Over every job of its run that
/// started: the run's record is 1 only when each was run by recording workers alone (a lease row for each
/// of its `restarts` counts, 0 to now), every credential step in its journal has a settled attempt, and no
/// attempt is pending; otherwise unknown.
pub const RECORD_AT_END: &str = "update runs set credential_record = case when
        not exists (select 1 from jobs j where j.run_id = runs.id and (j.started is not null or j.id = ?1)
            and (select count(*) from credential_leases l where l.job = j.id and l.restarts between 0 and j.restarts) != j.restarts + 1)
        and not exists (select 1 from job_steps s join jobs j on j.id = s.job_id where j.run_id = runs.id
            and (s.key like '%.key' or s.key like '%.auth' or s.key like '%.grok')
            and not exists (select 1 from credential_writes w where w.job = s.job_id and w.key = s.key and w.state != 'pending'))
        and not exists (select 1 from credential_writes w join jobs j on j.id = w.job where j.run_id = runs.id and w.state = 'pending')
    then 1 else null end
    where id = (select run_id from jobs where id = ?1)";
