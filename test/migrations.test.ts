import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Db } from "../src/server/db.ts";

function oldDatabase(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "gespann-migration-"));
  const connections: (DatabaseSync | Db)[] = [];
  t.after(async () => {
    for (const connection of connections.reverse()) await connection.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const path = join(dir, "g.sqlite");
  const old = new DatabaseSync(path);
  // The users and projects tables as they were before the gate setting (#34).
  old.exec(`
    create table users (
      id integer primary key, github_id integer not null unique, login text not null,
      name text, avatar text, created text not null);
    create table projects (
      id integer primary key, owner_id integer not null references users(id), installation_id integer not null,
      repo text not null unique, repo_id integer not null, default_branch text not null,
      criteria text not null default '', model text, sandbox_id text,
      codex text not null default 'none', codex_login text,
      setup text not null default 'none', setup_error text, recipe text, notes text,
      active integer not null default 0, created text not null);
    insert into users (id, github_id, login, created) values (1, 1, 'owner', '2026-11-25');
    insert into projects (id, owner_id, installation_id, repo, repo_id, default_branch, created)
      values (1, 1, 1, 'o/old', 1, 'main', '2026-11-25');
  `);
  old.close();
  return { path, connections };
}

test("a failed gate backfill rolls back the schema upgrade and can be retried", (t) => {
  const { path, connections } = oldDatabase(t);
  const old = new DatabaseSync(path);
  connections.push(old);
  old.exec(`
    create trigger fail_backfill before update on projects
    begin select raise(abort, 'gate backfill interrupted'); end
  `);
  assert.throws(() => new Db(path), /gate backfill interrupted/);
  assert.equal(old.prepare("select name from pragma_table_info('projects') where name = 'gate'").get(), undefined);
  old.exec("drop trigger fail_backfill");

  const db = new Db(path);
  connections.push(db);
  assert.equal(db.project(1)?.gate, 1);
  const id = db.createProject({ owner_id: 1, installation_id: 1, repo: "o/new", repo_id: 2, default_branch: "main" });
  assert.equal(db.project(id)?.gate, 0);
});

test("upgrading an old file retains the gate with and without the worker's source column", (t) => {
  for (const workerFirst of [false, true]) {
    const { path, connections } = oldDatabase(t);
    const worker = new DatabaseSync(path);
    connections.push(worker);
    if (workerFirst) worker.exec("alter table projects add column source text");
    const db = new Db(path);
    connections.push(db);
    assert.deepEqual({ gate: db.project(1)?.gate, source: db.project(1)?.source }, { gate: 1, source: null });
    assert.equal(worker.prepare("select count(*) as n from pragma_table_info('projects') where name = 'source'").get()?.n, 1);
    db.updateProject(1, { gate: 0 });
    const reopened = new Db(path);
    connections.push(reopened);
    assert.equal(reopened.project(1)?.gate, 0, "a later upgrade preserves the owner's choice");
  }
});
