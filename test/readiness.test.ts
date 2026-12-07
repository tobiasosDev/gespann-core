import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import type { Github } from "../src/server/github.ts";
import { STUCK_LEASE_MS } from "../src/server/internal.ts";
import { orchestrator } from "./jobs.ts";

function setup() {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-ready-")), SESSION_SECRET: "ready-test-secret", BASE_URL: "http://localhost:3000" });
  const db = new Db(":memory:");
  const server = createApp({ config, db, github: () => ({}) as Github, githubReady: () => false });
  const ready = async () => {
    const r = await server.request("/readyz", { headers: { Host: "localhost:3000" } });
    return { status: r.status, body: (await r.json()) as Record<string, unknown>, cache: r.headers.get("cache-control") };
  };
  return { db, server, ready };
}

function runningJob(db: Db, heartbeat: string | null): number {
  const u = db.upsertUser({ github_id: 1, login: "alice", name: null, avatar: null });
  const p = db.sql.prepare("insert into projects (owner_id, installation_id, repo, repo_id, default_branch, created) values (?, 1, 'acme/shop', 1, 'main', ?) returning id").get(u.id, new Date().toISOString()) as { id: number };
  const j = db.sql.prepare("insert into jobs (project_id, kind, status, created, started, heartbeat) values (?, 'run', 'running', ?, ?, ?) returning id").get(p.id, new Date().toISOString(), new Date().toISOString(), heartbeat) as { id: number };
  return j.id;
}

test("server readiness needs the database, a beating orchestrator and live job leases", async () => {
  const { db, server, ready } = setup();
  assert.equal((await server.request("/healthz", { headers: { Host: "localhost:3000" } })).status, 200);

  // No orchestrator yet.
  assert.deepEqual(await ready(), { status: 503, body: { ok: false, database: true, orchestrator: false, jobs: true }, cache: "no-store" });

  orchestrator(db, 2);
  assert.deepEqual((await ready()).body, { ok: true, database: true, orchestrator: true, jobs: true });

  // A running job whose lease is fresh is fine; one nobody renewed for 5 minutes means the queue is stuck.
  const job = runningJob(db, new Date().toISOString());
  assert.equal((await ready()).status, 200);
  db.sql.prepare("update jobs set heartbeat = ? where id = ?").run(new Date(Date.now() - STUCK_LEASE_MS - 1_000).toISOString(), job);
  assert.deepEqual((await ready()).body, { ok: false, database: true, orchestrator: true, jobs: false });
  db.sql.prepare("update jobs set status = 'done' where id = ?").run(job);
  assert.equal((await ready()).status, 200);

  // An old heartbeat: the orchestrator is gone.
  db.setSetting("orchestrator", JSON.stringify({ instance: "x", beat: Date.now() - 120_000, parallel: 1 }));
  assert.equal((await ready()).status, 503);

  // The database does not answer.
  orchestrator(db, 2);
  db.sql.close();
  assert.deepEqual((await ready()).body, { ok: false, database: false, orchestrator: false, jobs: false });
});

test("server readiness tells anonymous callers nothing beyond four booleans", async () => {
  const { db, ready } = setup();
  orchestrator(db, 2);
  const { body } = await ready();
  assert.deepEqual(Object.keys(body).sort(), ["database", "jobs", "ok", "orchestrator"]);
  assert.ok(Object.values(body).every((v) => typeof v === "boolean"));
});
