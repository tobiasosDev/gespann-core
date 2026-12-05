import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { armWriteFailure, clearWriteFailure, isWriteFailure } from "./fixture-write-failure.mjs";

const dir = mkdtempSync(join(tmpdir(), "fixture-repair-"));
const checkout = fileURLToPath(new URL("./fixture-restore-git.sh", import.meta.url));
const dbPath = join(dir, "jobs.sqlite");
const worker = new DatabaseSync(dbPath);
try {
  process.env.ACCEPTANCE_STATE_DIR = dir;
  const { failRestoreAfterRepair, restoreFailureFile } = await import("./fixture-repair.mjs");
  process.chdir(dir);
  mkdirSync(".git");
  writeFileSync(restoreFailureFile, "1");
  failRestoreAfterRepair();
  const restore = spawnSync("bash", [checkout, "checkout", "--quiet", "--force", "--detach", "a".repeat(40)], { encoding: "utf8" });
  assert.equal(restore.status, 1);
  assert.match(restore.stderr, /Fixture rejected the merged checkout after repair/);

  worker.exec(`
    create table jobs(id integer, kind text, status text, run_id integer);
    create table runs(id integer, project_id integer, pr integer);
    create table projects(id integer, repo_id integer);
    insert into jobs values (3, 'run', 'running', 1), (4, 'run', 'running', 2), (5, 'run', 'running', 3);
    insert into runs values (1, 1, 42), (2, 1, 47), (3, 1, 42);
    insert into projects values (1, 2001);
  `);
  armWriteFailure(dbPath);
  worker.exec("update jobs set status = 'done' where id = 4");
  worker.exec("begin");
  let failureLog;
  assert.throws(() => worker.exec("update jobs set status = 'done' where id = 3"), (/** @type {Error} */ error) => {
    failureLog = JSON.stringify({ level: "error", message: `job 3: could not end it: ${error.message}` });
    return isWriteFailure(failureLog);
  });
  worker.exec("rollback");
  assert.equal(worker.prepare("select status from jobs where id = 3").get().status, "running");
  worker.exec("update jobs set status = 'done' where id = 5");

  // Keep a write lock past the first SQLite timeout. Cleanup must retry.
  worker.exec("begin immediate");
  const clearing = clearWriteFailure(dbPath);
  await setTimeout(120);
  worker.exec("rollback");
  await clearing;
  worker.exec("begin; update jobs set status = 'done' where id = 3; commit");
  assert.equal(worker.prepare("select status from jobs where id = 3").get().status, "done");

  // Arm before launching a run, as on the restart page.
  armWriteFailure(dbPath);
  worker.exec(`
    insert into jobs values (6, 'run', 'queued', 1), (7, 'run', 'queued', 3);
    update jobs set status = 'running' where id in (6, 7);
  `);
  assert.throws(() => worker.exec("update jobs set status = 'done' where id = 6"), /fixture rejected/);
  worker.exec("update jobs set status = 'done' where id = 7");

  // Restart the supervisor's database initialization before it could receive the failure log.
  const restartSupervisorStorage = () => spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { initializeWriteFailure } from ${JSON.stringify(new URL("./fixture-write-failure.mjs", import.meta.url).href)};
    await initializeWriteFailure(process.argv[1]);
  `, dbPath], { encoding: "utf8" });
  const restart = restartSupervisorStorage();
  assert.equal(restart.status, 0, restart.stderr);
  worker.exec("update jobs set status = 'done' where id = 6");
  assert.equal(worker.prepare("select status from jobs where id = 6").get().status, "done");

  // A fresh supervisor also clears an armed switch that never selected a job.
  armWriteFailure(dbPath);
  const pendingRestart = restartSupervisorStorage();
  assert.equal(pendingRestart.status, 0, pendingRestart.stderr);
  worker.exec(`
    insert into jobs values (8, 'run', 'queued', 1);
    update jobs set status = 'running' where id = 8;
    update jobs set status = 'done' where id = 8;
  `);
} finally {
  worker.close();
  process.chdir(tmpdir());
  rmSync(dir, { recursive: true, force: true });
}
