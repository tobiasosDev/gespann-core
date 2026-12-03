import { DatabaseSync } from "node:sqlite";

const message = "fixture rejected a demo job completion write";

function withDb(path, action) {
  const db = new DatabaseSync(path);
  try {
    db.exec("pragma busy_timeout=1000");
    return action(db);
  } finally {
    db.close();
  }
}

export function armWriteFailure(path) {
  withDb(path, (db) => db.exec(`
    create trigger if not exists fixture_fail_job_completion
    before update of status on jobs
    when old.kind = 'run' and old.status = 'running' and new.status = 'done'
      and exists (select 1 from runs join projects on projects.id = runs.project_id
        where runs.id = old.run_id and runs.pr = 42 and projects.repo_id = 2001)
    begin
      select raise(abort, '${message}');
    end;
  `));
}

export function clearWriteFailure(path) {
  withDb(path, (db) => db.exec("drop trigger if exists fixture_fail_job_completion"));
}

export function observeWriteFailure(path, line) {
  let log;
  try { log = JSON.parse(line); } catch { return false; }
  if (log?.level !== "error" || typeof log.message !== "string" ||
      !/^job \d+: could not end it:/.test(log.message) || !log.message.includes(message)) return false;
  clearWriteFailure(path);
  return true;
}
