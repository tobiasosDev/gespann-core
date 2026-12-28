import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { ModuleJobEnd, ServerModule } from "../src/server/extension.ts";
import type { Github } from "../src/server/github.ts";

// The private consumer runs this same test against the compiled server in its image.
const serverRoot = process.env.GESPANN_CONTRACT_SERVER;
const source = async <T>(name: string): Promise<T> => import(serverRoot
  ? pathToFileURL(resolve(serverRoot, name + ".js")).href
  : new URL("../src/server/" + name + ".ts", import.meta.url).href) as Promise<T>;
const session = "f".repeat(64);
const secret = "fixture-session-".repeat(4);
const started = "2026-01-01T12:00:00.000Z";
const finished = "2026-01-01T12:01:00.000Z";
const readyMs = Date.parse(started) + 5_000;

test("server module, worker API and metering contract", async t => {
  const { createApp } = await source<typeof import("../src/server/app.ts")>("app");
  const { Db } = await source<typeof import("../src/server/db.ts")>("db");
  const { closeTimingWriter } = await source<typeof import("../src/server/timings.ts")>("timings");
  const { loadConfig } = await source<typeof import("../src/server/config.ts")>("config");
  const { loadServerModule } = await source<typeof import("../src/server/extension.ts")>("extension");
  const { internalToken } = await source<typeof import("../src/server/internal.ts")>("internal");
  const dataDir = mkdtempSync(join(tmpdir(), "gespann-module-contract-"));
  const config = loadConfig({ DATA_DIR: dataDir, SESSION_SECRET: secret });
  const db = new Db(config.dbPath);
  t.after(async () => {
    await closeTimingWriter(db);
    db.sql.close();
    rmSync(dataDir, { force: true, recursive: true });
  });
  const owner = db.upsertUser({ github_id: 1, login: "fixture-owner", name: null, avatar: null });
  db.createSession(session, owner.id);
  const projectId = db.createProject({ owner_id: owner.id, installation_id: 9, repo: "example/shop", repo_id: 42, default_branch: "main" });
  const runId = db.createRun({ project_id: projectId, pr: 1, title: "Fixture", head: "a".repeat(40), base: "b".repeat(40), base_ref: "main", token: "c".repeat(32) });
  const job = db.job(db.enqueue(projectId, "run", runId));
  assert.ok(job);
  const modulePath = process.env.GESPANN_CONTRACT_MODULE;
  const real = modulePath ? await loadServerModule(modulePath, { ...process.env, DATA_DIR: dataDir, DATABASE_PATH: config.dbPath }) : null;
  if (real) {
    assert.equal(typeof real.admit, "function", "consumer provides admit");
    assert.equal(typeof real.sandboxReady, "function", "consumer provides sandboxReady");
    assert.equal(typeof real.jobEnded, "function", "consumer provides jobEnded");
  }
  let admission: unknown;
  const ready: unknown[] = [];
  const metering: ModuleJobEnd[] = [];
  const module: ServerModule = {
    ...(real ?? {
      name: "fixture",
      routes(app, helpers) {
        app.get("/fixture/owner", c => c.text(helpers.user(c)?.login ?? "signed out"));
      },
      settings: user => [{ id: "fixture", title: user.login, rows: [] }],
    }),
    admit(job) {
      admission = job;
      return real?.admit?.(job) ?? null;
    },
    sandboxReady(id, timestamp) {
      ready.push({ id, timestamp });
      return real?.sandboxReady?.(id, timestamp);
    },
    jobEnded(end) {
      metering.push(end);
      return real?.jobEnded?.(end);
    },
  };
  const github = { repoPrivate: async () => false } as unknown as Github;
  const app = createApp({ config, db, github: () => github, githubReady: () => true, module });
  const browser = { Cookie: `gs=${session}` };
  const worker = { Authorization: `Bearer ${internalToken(secret)}` };
  const call = (route: string, headers = worker) => app.request(route, { method: "POST", headers });
  const jobRoute = `/internal/jobs/${job.id}`;
  const fixture = { app, dataDir, ownerId: owner.id, jobId: job.id, runId, readyMs };
  const consumerPath = process.env.GESPANN_CONTRACT_ASSERTIONS;
  const consumer = consumerPath ? await import(pathToFileURL(resolve(consumerPath)).href) as {
    afterReady: (context: typeof fixture) => void;
    default: (context: typeof fixture) => Promise<void>;
  } : null;

  await t.test("module routes and settings see the signed-in user", async () => {
    if (!real) assert.equal(await (await app.request("/fixture/owner", { headers: browser })).text(), owner.login);
    assert.equal((await app.request("/api/settings/sections")).status, 401);
    const settings = await app.request("/api/settings/sections", { headers: browser });
    assert.equal(settings.status, 200);
    const body = await settings.json() as { sections: unknown[]; error?: string };
    assert.equal(body.error, undefined);
    assert.ok(body.sections.length);
  });

  await t.test("worker API authenticates and admits a public PR", async () => {
    assert.equal((await call(jobRoute + "/admit", { Authorization: "Bearer invalid" })).status, 401);
    const response = await call(jobRoute + "/admit");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { refused: null });
    assert.deepEqual(admission, { jobId: job.id, kind: "run", projectId, owner: { id: owner.id, login: owner.login }, platform: "linux", repo: "example/shop", private: false });
  });

  await t.test("worker API delivers ready and ended once with sandbox metering fields", async () => {
    db.sql.prepare("update jobs set status = 'done', started = ?, finished = ? where id = ?").run(started, finished, job.id);
    db.sql.prepare("insert into sandbox_intervals (job_id, ready_ms, elapsed_ms) values (?, ?, ?)").run(job.id, readyMs, 21_000);
    assert.equal((await call(jobRoute + "/sandbox-ready")).status, 200);
    assert.deepEqual(ready, [{ id: job.id, timestamp: readyMs }]);
    consumer?.afterReady(fixture);
    assert.equal((await call(jobRoute + "/ended")).status, 200);
    assert.equal((await call(jobRoute + "/ended")).status, 200);
    assert.deepEqual(metering.map(end => ({ ...end, sandboxIntervals: end.sandboxIntervals.map(interval => ({ ...interval })) })), [{ ...admission as object, status: "done", started, finished, seconds: 60, sandboxIntervals: [{ readyMs, elapsedMs: 21_000 }] }]);
  });

  if (consumer) await consumer.default(fixture);
});
