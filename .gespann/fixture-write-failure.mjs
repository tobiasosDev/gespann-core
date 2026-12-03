import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";

const message = "fixture rejected a demo job completion write";
const demoRun = (job) => `${job}.kind = 'run' and exists (
  select 1 from runs join projects on projects.id = runs.project_id
  where runs.id = ${job}.run_id and runs.pr = 42 and projects.repo_id = 2001)`;

function withDb(path, action) {
  const db = new DatabaseSync(path);
  try {
    db.exec("pragma busy_timeout=100");
    return action(db);
  } finally {
    db.close();
  }
}

export function armWriteFailure(path) {
  withDb(path, (db) => db.exec(`
    begin immediate;
    create table if not exists fixture_job_completion_target(job_id integer);
    insert into fixture_job_completion_target
      select (select jobs.id from jobs where jobs.status = 'running' and ${demoRun("jobs")} order by jobs.id limit 1)
      where not exists (select 1 from fixture_job_completion_target);
    create trigger if not exists fixture_select_job_completion
    after update of status on jobs
    when old.status = 'queued' and new.status = 'running' and ${demoRun("new")}
    begin
      update fixture_job_completion_target set job_id = new.id where job_id is null;
    end;
    create trigger if not exists fixture_fail_job_completion
    before update of status on jobs
    when old.id = (select job_id from fixture_job_completion_target)
      and old.status = 'running' and new.status = 'done'
    begin
      select raise(abort, '${message}');
    end;
    commit;
  `));
}

export async function clearWriteFailure(path) {
  for (;;) {
    try {
      withDb(path, (db) => db.exec(`
        begin immediate;
        drop trigger if exists fixture_fail_job_completion;
        drop trigger if exists fixture_select_job_completion;
        drop table if exists fixture_job_completion_target;
        commit;
      `));
      return;
    } catch (error) {
      // SQLite may still be writing on the worker connection when the error log arrives.
      if ((error.errcode & 0xff) !== 5 && (error.errcode & 0xff) !== 6) throw error;
      await setTimeout(100);
    }
  }
}

export async function initializeWriteFailure(path) {
  // Disarm both a pending selection and a failure whose worker log was lost at shutdown.
  if (existsSync(path)) await clearWriteFailure(path);
}

export function isWriteFailure(line) {
  let log;
  try { log = JSON.parse(line); } catch { return false; }
  return log?.level === "error" && typeof log.message === "string" &&
    /^job \d+: could not end it:/.test(log.message) && log.message.includes(message);
}
