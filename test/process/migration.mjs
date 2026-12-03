import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { open, seal } from "../../src/server/openrouter.ts";
import { sessionSecret } from "./child.mjs";
import { a, b, repo } from "./github.mjs";
import { dataDirectory, recipe, startServer, startWorker } from "./world.mjs";

const created = "2026-01-01T00:00:00.000Z";
const secret = '{"fixture":"previous-release-codex-auth"}';

function legacyDatabase(t) {
  const data = dataDirectory();
  const sql = new DatabaseSync(data.path);
  const children = [];
  t.after(async () => {
    try { await Promise.all(children.map((child) => child.stop())); }
    finally {
      sql.close();
      data.remove();
    }
  });
  sql.exec("pragma journal_mode = wal");
  sql.exec(readFileSync(new URL("fixtures/v0.3.0.sql", import.meta.url), "utf8"));
  sql.prepare("insert into users (id, github_id, login, created, codex_auth) values (1, 11, 'owner', ?, ?)").run(created, seal(sessionSecret, secret));
  sql.prepare("insert into projects (id, owner_id, installation_id, repo, repo_id, default_branch, created, recipe, setup, gate) values (2, 1, 9, ?, ?, 'main', ?, ?, 'ready', 1)").run(repo.full_name, repo.id, created, recipe);
  sql.prepare("insert into runs (id, project_id, pr, status, head, base, base_ref, token, created) values (3, 2, 7, 'queued', ?, ?, 'main', ?, ?)").run(a, b, "e".repeat(32), created);
  sql.prepare("insert into jobs (id, project_id, run_id, kind, status, created) values (4, 2, 3, 'run', 'queued', ?)").run(created);
  assert.ok(!columns(sql, "projects").includes("source"));
  return {
    sql,
    server(options) {
      const child = startServer(t, data.dir, options);
      children.push(child);
      return child;
    },
    worker() {
      const child = startWorker(t, data.dir);
      children.push(child);
      return child;
    },
  };
}

function columns(sql, table) {
  return sql.prepare(`pragma table_info(${table})`).all().map((row) => row.name);
}

function assertUpgraded(sql) {
  assert.deepEqual(sql.prepare("pragma integrity_check").get().integrity_check, "ok");
  assert.deepEqual(sql.prepare("pragma foreign_key_check").all(), []);
  const project = sql.prepare("select repo, recipe, gate, source, kits from projects where id = 2").get();
  assert.deepEqual({ ...project }, { repo: repo.full_name, recipe, gate: 1, source: null, kits: "" });
  assert.equal(open(sessionSecret, sql.prepare("select codex_auth from users where id = 1").get().codex_auth), secret);
  const pending = sql.prepare("select runs.head, runs.status, jobs.id as job, jobs.owner from runs join jobs on jobs.run_id = runs.id where runs.id = 3 and jobs.status = 'queued'").get();
  assert.deepEqual({ ...pending }, { head: a, status: "queued", job: 4, owner: null });
  assert.ok(columns(sql, "job_procs").includes("acked"));
}

const serverReady = /gespann listening on/;
// This line is emitted only after Db::open succeeds, unlike the health socket.
const workerReady = /no sandbox provider .*jobs stay queued/;

for (const first of ["server", "worker"]) {
  test(`v0.3.0 database upgrades with ${first} starting first`, { timeout: 15_000 }, async (t) => {
    const old = legacyDatabase(t);
    if (first === "server") {
      await old.server().wait(serverReady);
      await old.worker().wait(workerReady);
    } else {
      await old.worker().wait(workerReady);
      await old.server().wait(serverReady);
    }
    assertUpgraded(old.sql);
  });
}

test("server and worker can migrate the same old schema concurrently", {
  timeout: 15_000,
  todo: "CS-15: Node adds projects.source from a stale schema snapshot",
}, async (t) => {
  const old = legacyDatabase(t);
  const server = old.server({ preload: "test/process/migration-barrier.mjs" });
  await server.wait(/migration: read legacy projects schema/);

  // On main there is no write transaction and Rust can complete before Node
  // resumes. After CS-15, Rust instead waits for Node to commit its migration.
  let locked = false;
  try { old.sql.exec("begin immediate; rollback"); }
  catch (error) {
    assert.match(error.message, /database is locked/);
    locked = true;
  }
  const worker = old.worker();
  if (!locked) await worker.wait(workerReady);
  server.unblock();
  await Promise.all([server.wait(serverReady), worker.wait(workerReady)]);
  assertUpgraded(old.sql);
});
