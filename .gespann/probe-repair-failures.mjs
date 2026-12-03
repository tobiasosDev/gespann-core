import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { armWriteFailure, observeWriteFailure } from "./fixture-write-failure.mjs";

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
    insert into jobs values (3, 'run', 'running', 1), (4, 'run', 'running', 2);
    insert into runs values (1, 1, 42), (2, 1, 47);
    insert into projects values (1, 2001);
  `);
  armWriteFailure(dbPath);
  worker.exec("update jobs set status = 'done' where id = 4");
  worker.exec("begin");
  assert.throws(() => worker.exec("update jobs set status = 'done' where id = 3"), (error) => {
    worker.exec("rollback");
    assert.equal(worker.prepare("select status from jobs where id = 3").get().status, "running");
    return observeWriteFailure(dbPath, JSON.stringify({ level: "error", message: `job 3: could not end it: ${error.message}` }));
  });
  worker.exec("begin; update jobs set status = 'done' where id = 3; commit");
  assert.equal(worker.prepare("select status from jobs where id = 3").get().status, "done");
} finally {
  worker.close();
  process.chdir(tmpdir());
  rmSync(dir, { recursive: true, force: true });
}
