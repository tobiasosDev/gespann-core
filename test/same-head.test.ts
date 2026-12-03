import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import { withPrLock } from "../src/server/gate.ts";
import type { Github, PullRequest } from "../src/server/github.ts";

const RECIPE = `
version: 1
trigger:
  paths: ["src/**"]
env:
  up: "true"
  down: "true"
  url: http://127.0.0.1:3000
`;

const HEAD = "a".repeat(40);

function pr(sha = HEAD): PullRequest {
  return {
    number: 7,
    node_id: "PR_7",
    title: "t",
    body: null,
    draft: false,
    state: "open",
    head: { sha, ref: "f", repo: { full_name: "o/r" } },
    base: { sha: "b".repeat(40), ref: "main", repo: { full_name: "o/r", id: 42 } },
    labels: [],
    html_url: "",
  };
}

/** GitHub answers after a short delay, like the real one, so callers overlap. */
class SlowGithub {
  current = pr();
  checks = 0;
  cancelled: number[] = [];
  private wait = () => new Promise((ok) => setTimeout(ok, 5));
  async pull() {
    await this.wait();
    return this.current;
  }
  async changedFiles() {
    await this.wait();
    return ["src/a.ts"];
  }
  async createCheck() {
    await this.wait();
    return ++this.checks;
  }
  async updateCheck(_i: number, _r: string, id: number, f: { conclusion?: string }) {
    if (f.conclusion === "cancelled") this.cancelled.push(id);
  }
}

function setup(shared = false) {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-same-head-")), ADMIN_TOKEN: "adm" });
  const path = join(config.dataDir, "test.sqlite");
  const db = new Db(shared ? path : ":memory:");
  db.setSetting("github_app", JSON.stringify({ appId: "1", slug: "gespann-test", privateKey: "x", webhookSecret: "whs", clientId: "c", clientSecret: "s" }));
  const u = db.upsertUser({ github_id: 1, login: "t", name: null, avatar: null });
  const id = db.createProject({ owner_id: u.id, installation_id: 9, repo: "o/r", repo_id: 42, default_branch: "main" });
  db.updateProject(id, { setup: "ready", active: 1, recipe: RECIPE });
  const gh = new SlowGithub();
  const server = createApp({ config, db, github: () => gh as unknown as Github, githubReady: () => true });
  const webhook = async (action: string) => {
    const body = JSON.stringify({ repository: { id: 42 }, action, pull_request: gh.current, sender: { login: "x", type: "User" } });
    const sig = `sha256=${createHmac("sha256", "whs").update(body).digest("hex")}`;
    assert.equal((await server.request("/github/webhook", { method: "POST", body, headers: { "x-github-event": "pull_request", "x-hub-signature-256": sig } })).status, 202);
    await withPrLock(db.project(id)!, 7, async () => undefined); // wait for the acknowledged delivery
  };
  const start = async () => {
    const res = await server.request(`/ops/projects/${id}/runs`, { method: "POST", body: JSON.stringify({ pr: 7 }), headers: { Authorization: "Bearer adm", "content-type": "application/json" } });
    assert.equal(res.status, 200);
    return ((await res.json()) as { runId: number }).runId;
  };
  return { db, gh, webhook, start, path, config, id, runs: () => db.runsOfPr(id, 7, 50) };
}


test("a new push reconciles the open state after a missed reopen webhook", async () => {
  const { db, gh, webhook, start, runs } = setup();
  await start();
  const projectId = runs()[0]!.project_id;
  gh.current = { ...pr(), state: "closed" };
  await webhook("closed");
  assert.deepEqual(db.closedPrs(projectId), [{ pr: 7, merged: false }]);
  gh.current = pr("c".repeat(40));
  await webhook("synchronize");
  assert.equal(runs()[0]?.head, gh.current.head.sha);
  assert.deepEqual(db.closedPrs(projectId), []);
});

test("a second start for the PR head that is already being tested joins that run instead of starting another", async () => {
  const { db, gh, webhook, start, runs } = setup();
  await webhook("opened");
  const [first] = runs();
  assert.ok(first);
  db.updateRun(first.id, { status: "running" });

  // Seconds later: a manual start and a second event for the same head.
  const [manual] = await Promise.all([start(), webhook("synchronize")]);
  assert.equal(manual, first.id, "the start returns the run that already tests this head");
  assert.deepEqual(
    runs().map((r) => [r.id, r.status]),
    [[first.id, "running"]],
    "one run, still running, not cancelled",
  );
  assert.equal(gh.checks, 1, "no second check on GitHub");
  assert.deepEqual(gh.cancelled, []);
});

test("two starts at once for one head make one run", async () => {
  const { gh, start, runs } = setup();
  const ids = await Promise.all([start(), start(), start()]);
  assert.equal(new Set(ids).size, 1);
  assert.equal(runs().length, 1);
  assert.equal(runs()[0]?.status, "queued");
  assert.equal(gh.checks, 1);
});

test("a finished head can be tested again, and a newer head still replaces the running test", async () => {
  const { db, gh, start, runs } = setup();
  const first = await start();
  db.updateRun(first, { status: "done", outcome: "FAIL" });
  const again = await start();
  assert.notEqual(again, first, "a rerun after the result starts a new run");
  db.updateRun(again, { status: "running" });

  gh.current = pr("c".repeat(40));
  const newer = await start();
  assert.notEqual(newer, again);
  assert.deepEqual(
    runs().map((r) => [r.id, r.status]),
    [
      [newer, "queued"],
      [again, "cancelled"],
      [first, "done"],
    ],
  );
});

for (const change of ["push", "retarget"] as const) {
  test(`a webhook cannot queue an obsolete snapshot after a ${change} during its changed-files read`, async () => {
    const { gh, webhook, start, runs } = setup();
    let entered!: () => void;
    let release!: (files: string[]) => void;
    const readingFiles = new Promise<void>((resolve) => { entered = resolve; });
    const files = new Promise<string[]>((resolve) => { release = resolve; });
    gh.changedFiles = () => {
      entered();
      return files;
    };
    const delivery = webhook("opened");
    await readingFiles;

    gh.current = change === "push" ? pr("c".repeat(40)) : { ...pr(), base: { ...pr().base, ref: "develop" } };
    const manual = start();
    release(["src/a.ts"]);
    const [id] = await Promise.all([manual, delivery]);
    assert.deepEqual(runs().map((run) => [run.id, run.head, run.base_ref, run.status]), [[id, gh.current.head.sha, gh.current.base.ref, "queued"]]);
    assert.equal(gh.checks, 1);
    assert.deepEqual(gh.cancelled, []);
  });
}

for (const blockedRead of [1, 2]) test(`webhook read ${blockedRead} cannot supersede a run started by another server`, { timeout: 10_000 }, async (t) => {
  const { db, gh, webhook, path, config, id, runs } = setup(true);
  let seen!: () => void;
  let release!: (pr: PullRequest) => void;
  const reading = new Promise<void>((resolve) => { seen = resolve; });
  const stale = new Promise<PullRequest>((resolve) => { release = resolve; });
  let reads = 0;
  gh.pull = async () => {
    if (++reads !== blockedRead) return gh.current;
    seen();
    return stale;
  };
  const delivery = webhook("opened");
  await reading;
  const newer = pr("c".repeat(40));
  gh.current = newer;

  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    (async () => {
      const { createApp } = await import(workerData.app);
      const { Db } = await import(workerData.db);
      const db = new Db(workerData.path);
      const server = createApp({
        config: workerData.config, db,
        github: () => ({ pull: async () => workerData.pr, createCheck: async () => 99 }),
        githubReady: () => true,
      });
      const response = await server.request(workerData.route, {
        method: "POST", body: JSON.stringify({ pr: 7 }),
        headers: { Authorization: "Bearer adm", "content-type": "application/json" },
      });
      parentPort.postMessage({ status: response.status, body: await response.json() });
      db.sql.close();
    })().catch((err) => { throw err; });
  `, { eval: true, workerData: {
    app: new URL("../src/server/app.ts", import.meta.url).href,
    db: new URL("../src/server/db.ts", import.meta.url).href,
    path, config, pr: newer, route: `/ops/projects/${id}/runs`,
  } });
  t.after(async () => {
    await worker.terminate();
    db.sql.close();
    rmSync(config.dataDir, { force: true, recursive: true });
  });
  const result = await new Promise<{ status: number; body: { runId: number } }>((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
  });
  assert.equal(result.status, 200);
  release(blockedRead === 1 ? { ...pr(), base: { ...pr().base, ref: "old" } } : pr());
  await delivery;
  assert.deepEqual(runs().map((run) => [run.id, run.head, run.status]), [[result.body.runId, newer.head.sha, "queued"]]);
  assert.ok(reads > 2, "a stale generation forces a fresh GitHub read");
});

for (const state of ["open", "closed"] as const) {
  for (const olderFinishesFirst of [false, true]) {
    test(`a current ${state} webhook survives an older sync finishing ${olderFinishesFirst ? "first" : "last"}`, async (t) => {
      const { db, gh, webhook, path, id, config } = setup(true);
      const run = db.createRun({ project_id: id, pr: 7, title: "test", head: HEAD, base: pr().base.sha, base_ref: "main", token: "race" });
      db.updateProject(id, { active: 0 });
      const old = { ...pr(), state: state === "open" ? "closed" : "open", updated_at: "2026-12-01T00:00:00Z" };
      if (old.state === "closed") db.setPrClosed(id, 7, { at: old.updated_at, merged: false });
      const current = { ...pr(), state, updated_at: "2026-12-01T00:00:01Z" };
      const worker = new Worker(`
        const { parentPort, workerData: w } = require("node:worker_threads");
        (async () => {
          const { Db } = await import(w.db);
          const { syncClosedPrs } = await import(w.pulls);
          const db = new Db(w.path);
          let first = true;
          await syncClosedPrs({ db, github: () => ({ pull: async () => {
            if (!first) return w.current;
            first = false;
            parentPort.postMessage("reading");
            await new Promise(r => parentPort.once("message", r));
            return w.old;
          } }) });
          db.sql.close();
        })().catch(e => { throw e; });
      `, { eval: true, workerData: { path, old, current, db: new URL("../src/server/db.ts", import.meta.url).href, pulls: new URL("../src/server/pulls.ts", import.meta.url).href } });
      const ended = new Promise<void>((resolve, reject) => { worker.once("error", reject); worker.once("exit", (code) => code ? reject(Error(String(code))) : resolve()); });
      t.after(async () => { await worker.terminate(); db.sql.close(); rmSync(config.dataDir, { force: true, recursive: true }); });
      await new Promise((r) => worker.once("message", r));
      let entered!: () => void, release!: () => void;
      const reading = new Promise<void>(r => { entered = r; });
      const blocked = new Promise<void>(r => { release = r; });
      gh.current = current;
      gh.pull = async () => { entered(); await blocked; return current; };
      const event = webhook(state === "open" ? "reopened" : "closed");
      await reading;
      if (olderFinishesFirst) { worker.postMessage("apply"); await ended; }
      release();
      await event;
      if (!olderFinishesFirst) { worker.postMessage("apply"); await ended; }
      assert.deepEqual(db.closedPrs(id), state === "open" ? [] : [{ pr: 7, merged: false }]);
      if (state === "closed") assert.equal(db.run_(run)?.status, "cancelled");
    });
  }
}
