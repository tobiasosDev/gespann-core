//! What a job records when it writes a tester credential into its sandbox: the fact, from the write
//! itself (`delivery::deliver`), never a plan made before it. Each write of a credential step is a row in
//! `credential_writes`: `pending` right before the bytes go out, then, in one transaction with the job
//! log's sentence and the run's `credential_note`, what happened (`written`, `partial`). A relay token
//! (`token`) or an endpoint without a key (`none`) is recorded without a sentence. A row still `pending`
//! (the worker stopped mid-write, or recording the outcome failed) means: unknown.
//!
//! `runs.credential_record` is set only when the run's job ends, in the transaction that ends it: 1 when
//! every credential step in the job's journal has a settled row, so a run without a note had no credential
//! inside; null when one is pending or was written without a row (an older worker, before or after a
//! takeover): unknown. docs/access.md.
use anyhow::Result;
use rusqlite::params;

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

impl Note<'_> {
    /// Before the bytes go out, durably: from here until `settle` the run's record is unknown. An error
    /// here means the write must not happen.
    pub fn pending(&self, kind: Kind<'_>) -> Result<()> {
        let (what, class) = match kind {
            Kind::Credential(what, class) => (what, class.name()),
            Kind::Token => ("model relay token", "token"),
        };
        self.db.with(|c| {
            c.execute(
                "insert into credential_writes (job, key, what, class, state) select ?1, ?2, ?3, ?4, 'pending' where exists (select 1 from jobs where id = ?1)
                 on conflict (job, key) do update set what = excluded.what, class = excluded.class, state = 'pending'",
                params![self.job, self.key, what, class],
            )
        })?;
        Ok(())
    }

    /// The write's outcome, in one transaction with its sentence in the job log and the run's note. When
    /// that fails the row stays pending (unknown), and the job log says so where it can.
    pub fn settle(&self, kind: Kind<'_>, written: bool) {
        let recorded = self.db.with(|c| {
            let tx = c.unchecked_transaction()?;
            let state = match (kind, written) {
                (Kind::Token, _) => "token",
                (_, true) => "written",
                (_, false) => "partial",
            };
            let changed = tx.execute("update credential_writes set state = ?3 where job = ?1 and key = ?2 and state = 'pending'", params![self.job, self.key, state])?;
            if let (1, Kind::Credential(what, class)) = (changed, kind) {
                let line = sentence(what, class, written);
                tx.execute("update jobs set log = substr(log || ?1, -200000) where id = ?2", params![format!("{} {line}\n", &crate::db::now()[11..19]), self.job])?;
                // A definite note replaces a partial one; a partial one never replaces anything.
                tx.execute(
                    "update runs set credential_note = ?1 where id = (select run_id from jobs where id = ?2) and (credential_note is null or ?3)",
                    params![line, self.job, written],
                )?;
            }
            tx.commit()
        });
        if let Err(e) = recorded {
            crate::log("warn", &format!("could not record the tester credential write of job {} ({}): {e:#}", self.job, self.key));
            let _ = self.db.append_log(self.job, "Could not record what went into the sandbox for the tester's credential; this run's credential record is unknown.");
        }
    }

    /// Nothing went in for this step (an endpoint without a key).
    pub fn nothing(&self) -> Result<()> {
        self.db.with(|c| {
            c.execute(
                "insert into credential_writes (job, key, what, class, state) select ?1, ?2, 'nothing', 'none', 'none' where exists (select 1 from jobs where id = ?1)
                 on conflict (job, key) do update set state = case when credential_writes.state = 'pending' then 'pending' else 'none' end",
                params![self.job, self.key],
            )
        })?;
        Ok(())
    }
}

/// Run by `Db::finish_job_and` in the transaction that ends job `?1`: the run's record is 1 only when every
/// credential step in its journal has a settled row and none is pending; otherwise unknown.
pub const RECORD_AT_END: &str = "update runs set credential_record = case when
        not exists (select 1 from job_steps s where s.job_id = ?1 and (s.key like '%.key' or s.key like '%.auth' or s.key like '%.grok')
            and not exists (select 1 from credential_writes w where w.job = s.job_id and w.key = s.key and w.state != 'pending'))
        and not exists (select 1 from credential_writes w where w.job = ?1 and w.state = 'pending')
    then 1 else null end
    where id = (select run_id from jobs where id = ?1)";
