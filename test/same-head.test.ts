import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { test, type TestContext } from "node:test";
import { createApp, drainWebhooks } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db, WEBHOOK_KEEP_DAYS } from "../src/server/db.ts";
import { GithubError, type Github, type PullRequest } from "../src/server/github.ts";

import { publishRun } from "../src/server/jobs.ts";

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

class FakeGithub {
  current = pr();
  checks = 0;
  cancelled: number[] = [];
  repositoryLookups = 0;
  async projectRepository(): ReturnType<Github["projectRepository"]> {
    this.repositoryLookups++;
    throw new GithubError(502, "repository lookup unavailable");
  }
  conclusions: string[] = [];
  failUpdate = false;
  recovered: number | null = null;
  async findCheck() { return this.recovered; }
  private wait = () => new Promise((ok) => setTimeout(ok, 5));
  async pull(_installation: number) {
    await this.wait();
    return this.current;
  }
  async collaboratorPermission() {
    return { permission: "write", user: { id: 1 } };
  }
  async matchChangedFiles(): Promise<string> {
    return "match";
  }
  async createCheck() {
    return ++this.checks;
  }
  async updateCheck(_i: number, _r: string, id: number, f: { conclusion?: string }) {
    if (f.conclusion) this.conclusions.push(f.conclusion);
    if (this.failUpdate) throw new GithubError(502, "temporary error");
    if (f.conclusion === "cancelled") this.cancelled.push(id);
  }
}

function setup() {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-same-head-")), ADMIN_TOKEN: "adm" });
  const db = new Db(config.dbPath);
  db.setSetting("github_app", JSON.stringify({ appId: "1", slug: "gespann-test", privateKey: "x", webhookSecret: "whs", clientId: "c", clientSecret: "s" }));
  const u = db.upsertUser({ github_id: 1, login: "t", name: null, avatar: null });
  const id = db.createProject({ owner_id: u.id, installation_id: 9, repo: "o/r", repo_id: 42, default_branch: "main" });
  db.updateProject(id, { setup: "ready", active: 1, recipe: RECIPE });
  const gh = new FakeGithub();
  const tasks: Promise<void>[] = [];
  const server = createApp({ config, db, github: () => gh as unknown as Github, githubReady: () => true, webhookTask: (task) => { tasks.push(task); } });
  const send = async (action: string, extra: Record<string, unknown> = {}, event = "pull_request") => {
    const body = JSON.stringify({ repository: { id: 42 }, action, pull_request: gh.current, sender: { login: "x", type: "User" }, ...extra });
    const sig = `sha256=${createHmac("sha256", "whs").update(body).digest("hex")}`;
    assert.equal((await server.request("/github/webhook", { method: "POST", body, headers: { "x-github-event": event, "x-hub-signature-256": sig } })).status, 202);
  };
  const webhook = async (...args: Parameters<typeof send>) => {
    await send(...args);
    await Promise.all(tasks.splice(0));
  };
  const command = (delivery: string, commentBody = "/gespann test") => {
    const body = JSON.stringify({
      repository: { id: 42 }, action: "created", issue: { number: 7, pull_request: {} },
      // A new comment has an id of its own; a redelivery (same delivery ID) repeats the same body.
      comment: { id: delivery, body: commentBody, author_association: "MEMBER", user: { id: 1 } }, sender: { id: 1, login: "x", type: "User" },
    });
    const sig = `sha256=${createHmac("sha256", "whs").update(body).digest("hex")}`;
    return server.request("/github/webhook", { method: "POST", body, headers: { "x-github-event": "issue_comment", "x-github-delivery": delivery, "x-hub-signature-256": sig } });
  };
  const start = async () => {
    const res = await server.request(`/ops/projects/${id}/runs`, { method: "POST", body: JSON.stringify({ pr: 7 }), headers: { Authorization: "Bearer adm", "content-type": "application/json" } });
    assert.equal(res.status, 200);
    return ((await res.json()) as { runId: number }).runId;
  };
  return { config, db, gh, send, webhook, start, command, id, path: config.dbPath, runs: () => db.runsOfPr(id, 7, 50) };
}

function whenQueued(t: TestContext, db: Db): Promise<void> {
  return new Promise((resolve) => {
    const enqueue = db.enqueue.bind(db);
    t.mock.method(db, "enqueue", (...args: Parameters<Db["enqueue"]>) => {
      const job = enqueue(...args);
      resolve();
      return job;
    });
  });
}

test("a repository lookup failure still lets a signed PR webhook queue a run", { timeout: 5_000 }, async (t) => {
  const { db, gh, webhook, runs } = setup();
  let releasePull!: () => void;
  const pending = new Promise<void>((resolve) => { releasePull = resolve; });
  let started!: () => void;
  const pulling = new Promise<void>((resolve) => { started = resolve; });
  t.mock.method(gh, "pull", async () => {
    started();
    await pending;
    return gh.current;
  });
  const delivery = webhook("opened", { installation: { id: 9 }, repository: { id: 42, full_name: "o/renamed" } });
  await pulling;
  await Promise.race([delivery.then(() => assert.fail("the webhook task ended before fallback dispatch")), new Promise<void>((resolve) => setImmediate(resolve))]);
  releasePull();
  await delivery;
  assert.equal(gh.repositoryLookups, 1);
  const [run] = runs();
  assert.ok(run);
  assert.deepEqual(db.jobs(run.project_id).map((job) => [job.run_id, job.status]), [[run.id, "queued"]]);
});

test("a failed PR delivery is retried after a moved repository reconnects", { timeout: 5_000 }, async (t) => {
  const { db, gh, send, runs } = setup();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const installations: number[] = [];
  const firstPull = new Promise<void>((resolve) => {
    gh.pull = async (installation) => {
      installations.push(installation);
      if (installation === 9) {
        resolve();
        throw new GithubError(404, "the old installation lost access");
      }
      return gh.current;
    };
  });
  const lookup = gh.projectRepository.bind(gh);
  gh.projectRepository = async () => gh.repositoryLookups === 0
    ? lookup()
    : { repo_id: 42, installation_id: 10, full_name: "o/renamed", default_branch: "main", private: true };
  gh.matchChangedFiles = async () => "match";
  gh.createCheck = async () => ++gh.checks;
  const queued = whenQueued(t, db);

  await send("opened", { installation: { id: 10 }, repository: { id: 42, full_name: "o/renamed" } });
  await firstPull;
  assert.deepEqual(installations, [9]);
  assert.deepEqual(runs(), []);

  t.mock.timers.tick(5_000);
  await queued;
  assert.deepEqual(installations, [9, 10, 10]);
  const [run] = runs();
  assert.ok(run);
  assert.equal(db.jobs(run.project_id)[0]?.run_id, run.id);
});

test("unrelated webhook events do not look up a renamed repository", async () => {
  const { gh, webhook } = setup();
  await webhook("created", { installation: { id: 9 }, repository: { id: 42, full_name: "o/renamed" } }, "check_run");
  assert.equal(gh.repositoryLookups, 0);
});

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

test("a worker can claim a run while GitHub is still creating the check", async () => {
  const { db, gh, start, id, runs } = setup();
  const create = gh.createCheck.bind(gh);
  let entered!: () => void;
  let resume!: () => void;
  const waiting = new Promise<void>((resolve) => { entered = resolve; });
  const paused = new Promise<void>((resolve) => { resume = resolve; });
  gh.createCheck = async () => {
    entered();
    await paused;
    return create();
  };
  const request = start();
  await waiting;
  try {
    assert.equal(db.jobs(id)[0]?.run_id, runs()[0]?.id);
  } finally {
    resume();
    await request;
  }
});

test("startup restores a legacy queued run without duplicating its job", () => {
  const { config, db, id } = setup();
  const run = db.createRun({ project_id: id, pr: 7, title: null, head: HEAD, base: "b", base_ref: "main", token: "x" });
  db.updateRun(run, { created: "2026-01-01T00:00:00.000Z" });
  const restarted = new Db(config.dbPath);
  restarted.recoverRunQueue();
  restarted.recoverRunQueue();
  // A legacy server resumes after its GitHub request and uses its original INSERT.
  db.sql.prepare("insert into jobs (project_id, kind, status, run_id, created) values (?, 'run', 'queued', ?, '')").run(id, run);
  assert.deepEqual(restarted.jobs(id).map((job) => job.run_id), [run]);
  assert.deepEqual(restarted.dueRunPublications(), [run]);
});

test("a failed enqueue leaves the previous run live", async () => {
  const { db, start, gh, id, runs } = setup();
  const previous = await start();
  gh.current = pr("d".repeat(40));
  db.sql.exec("create trigger break_enqueue before insert on jobs begin select raise(abort, 'disk full'); end");
  await assert.rejects(start());
  assert.deepEqual(runs().map((r) => [r.id, r.status]), [[previous, "queued"]]);
  assert.deepEqual(db.jobs(id).map((j) => [j.run_id, j.status]), [[previous, "queued"]]);
});

test("redelivering a test command after its run finishes leaves just the original run", async () => {
  const { db, command, runs } = setup();
  assert.equal((await command("first-command")).status, 202);
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal(runs().length, 1);
  db.updateRun(runs()[0]!.id, { status: "done" });
  assert.equal((await command("first-command")).status, 202);
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal(runs().length, 1);
  assert.equal((await command("new-command")).status, 202);
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal(runs().length, 2);
});

test("a signed body replayed under a new delivery ID is ignored, and an event older than the dedupe window is refused", async () => {
  const { config, db, gh, runs } = setup();
  const server = createApp({ config, db, github: () => gh as unknown as Github, githubReady: () => true });
  const post = (delivery: string, body: string) => server.request("/github/webhook", {
    method: "POST", body,
    headers: { "x-github-event": "issue_comment", "x-github-delivery": delivery, "x-hub-signature-256": `sha256=${createHmac("sha256", "whs").update(body).digest("hex")}` },
  });
  const comment = (id: number, at: string) => JSON.stringify({
    repository: { id: 42 }, action: "created", issue: { number: 7, pull_request: {} },
    comment: { id, body: "/gespann test", author_association: "MEMBER", user: { id: 1 }, created_at: at, updated_at: at }, sender: { id: 1, login: "x", type: "User" },
  });
  const body = comment(1, new Date().toISOString());
  const first = await post("delivery-1", body);
  assert.equal(first.status, 202);
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal(runs().length, 1);
  db.updateRun(runs()[0]!.id, { status: "done" });
  const replay = await post("delivery-2", body);
  assert.equal(replay.status, 202);
  assert.equal((await replay.json()).ignored, "duplicate");
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal(runs().length, 1, "no second run");
  assert.equal(db.sql.prepare("select id from webhook_deliveries where id = 'delivery-2'").get(), undefined, "the replay stores nothing");
  const row = db.sql.prepare("select body_hash from webhook_deliveries where id = 'delivery-1'").get();
  assert.equal(row?.body_hash, createHash("sha256").update(body).digest("hex"));
  // The record outlives the old seven days: a replay three weeks later is still recognized.
  db.sql.exec(`update webhook_deliveries set created = '${new Date(Date.now() - 21 * 86_400_000).toISOString()}'`);
  await drainWebhooks({ config, db, github: () => gh as unknown as Github, githubReady: () => true });
  assert.equal((await (await post("delivery-3", body)).json()).ignored, "duplicate");
  // Past the window the record goes, and the event's own time refuses it.
  const old = comment(2, new Date(Date.now() - 31 * 86_400_000).toISOString());
  const late = await post("delivery-4", old);
  assert.equal((await late.json()).ignored, "too old");
  assert.equal(db.sql.prepare("select id from webhook_deliveries where id = 'delivery-4'").get(), undefined);
  db.sql.exec(`update webhook_deliveries set created = '${new Date(Date.now() - (WEBHOOK_KEEP_DAYS + 1) * 86_400_000).toISOString()}'`);
  await drainWebhooks({ config, db, github: () => gh as unknown as Github, githubReady: () => true });
  assert.equal(db.sql.prepare("select count(*) as n from webhook_deliveries").get()?.n, 0);
});

test("an acknowledged delivery survives a failed PR lookup and a server restart", async () => {
  const { config, db, command, gh, id } = setup();
  const pull = gh.pull.bind(gh);
  gh.pull = async () => { throw new Error("GitHub 502"); };
  assert.equal((await command("retry-command")).status, 202);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(db.jobs(id).length, 0);
  db.sql.exec("update webhook_deliveries set due = '' where id = 'retry-command'");
  gh.pull = pull;
  const restarted = new Db(config.dbPath);
  await drainWebhooks({ config, db: restarted, github: () => gh as unknown as Github, githubReady: () => true });
  assert.equal(restarted.jobs(id).length, 1);
  assert.equal(restarted.dueWebhooks().length, 0);
});

test("a recovered CI skip keeps its publication until GitHub accepts the skipped check", async () => {
  const { config, db, gh, id } = setup();
  const run = db.createRun({ project_id: id, pr: 7, title: null, head: HEAD, base: "b", base_ref: "main", token: "x" });
  db.updateRun(run, { created: "2026-01-01T00:00:00.000Z" });
  db.recoverRunQueue();
  db.updateRun(run, { status: "done", outcome: "SKIP", error: "the PR's other checks failed first (lint)" });
  gh.failUpdate = true;
  const deps = { config, db, github: () => gh as unknown as Github };
  await publishRun(deps, run);
  assert.deepEqual(gh.conclusions, ["skipped"]);
  assert.ok(db.sql.prepare("select 1 from run_publications where run_id = ?").get(run));
  gh.failUpdate = false;
  db.sql.exec("update run_publications set due = ''");
  await publishRun(deps, run);
  assert.deepEqual(gh.conclusions, ["skipped", "skipped"]);
  assert.equal(db.sql.prepare("select 1 from run_publications where run_id = ?").get(run), undefined);
});

test("a delayed check response cannot replace a newer publication attempt", async () => {
  const { config, db, gh, id } = setup();
  const { run } = db.queueRun({ project_id: id, pr: 7, title: null, head: HEAD, base: "b", base_ref: "main", token: "x" });
  gh.createCheck = async () => {
    db.sql.exec("update run_publications set due = ''");
    const attempt = db.takeRunPublication(run.id);
    assert.ok(attempt);
    db.updateRun(run.id, { check_run_id: 33 });
    return 22;
  };
  await publishRun({ config, db, github: () => gh as unknown as Github }, run.id);
  assert.equal(db.run_(run.id)?.check_run_id, 33);
  assert.ok(db.sql.prepare("select 1 from run_publications where run_id = ?").get(run.id));
});

test("a superseded run retains a cancellation intent and cannot create an obsolete check", async () => {
  const { config, db, gh, id, start } = setup();
  const run = await start();
  db.supersedeRuns(id, 7);
  const deps = { config, db, github: () => gh as unknown as Github };
  await publishRun(deps, run);
  assert.deepEqual(gh.cancelled, [1]);

  const input = { project_id: id, pr: 7, title: null, head: HEAD, base: "b", base_ref: "main", token: "x" };
  const obsolete = db.queueRun(input).run;
  db.queueRun({ ...input, base_ref: "release" });
  await publishRun(deps, obsolete.id);
  assert.equal(gh.checks, 1);
});

test("a signed PR comment without a command is acknowledged without retaining a delivery", async () => {
  const { db, command } = setup();
  assert.equal((await command("ordinary-comment", "Thanks for the review")).status, 202);
  assert.equal(db.sql.prepare("select id from webhook_deliveries where id = 'ordinary-comment'").get(), undefined);
});

test("replay discards old terminal deliveries, keeps recent dedupe IDs and drops exhausted payloads", async () => {
  const { config, db, gh } = setup();
  for (const id of ["old-finished", "old-dead", "old-pending", "recent-finished", "exhausted"]) {
    db.storeWebhook(id, "pull_request", "{}");
  }
  db.finishWebhook("old-finished", 0);
  db.finishWebhook("recent-finished", 0);
  db.retryWebhook("old-dead", 0, "legacy error");
  db.sql.exec("update webhook_deliveries set due = null where id = 'old-dead'");
  assert.ok(db.sql.prepare("select created from webhook_deliveries where id = 'exhausted'").get()?.created);
  db.sql.exec(`update webhook_deliveries set created = '2026-01-01T00:00:00.000Z' where id like 'old-%';
    update webhook_deliveries set due = '9999' where id = 'old-pending';
    update webhook_deliveries set tries = 12, due = '9999' where id = 'exhausted'`);
  assert.equal(db.retryWebhook("exhausted", 12, "retry limit"), true);
  assert.equal(db.retryWebhook("exhausted", 12, "late duplicate failure"), false);
  const row = db.sql.prepare("select body, due from webhook_deliveries where id = 'exhausted'").get();
  assert.equal(row?.body, null);
  assert.equal(row?.due, null);
  await drainWebhooks({ config, db, github: () => gh as unknown as Github, githubReady: () => true });
  assert.deepEqual(db.sql.prepare("select id from webhook_deliveries order by id").all().map((r) => r.id), ["exhausted", "old-pending", "recent-finished"]);
});

test("upgrading retains legacy delivery IDs and stamps subsequent legacy inserts", () => {
  const { config, db } = setup();
  db.sql.exec(`drop table webhook_deliveries;
    create table webhook_deliveries (
      id text primary key, event text not null, body text, run_id integer references runs(id),
      tries integer not null default 0, due text default '', error text);
    insert into webhook_deliveries (id, event, body, due) values ('dead', 'issue_comment', '{}', null)`);
  const upgraded = new Db(config.dbPath);
  db.sql.exec("insert into webhook_deliveries (id, event, body) values ('old-writer', 'pull_request', '{}')");
  const rows = upgraded.sql.prepare("select id, body, created from webhook_deliveries order by id").all();
  assert.deepEqual(rows.map((row) => [row.id, row.body]), [["dead", null], ["old-writer", "{}"]]);
  assert.ok(rows.every((row) => Date.parse(String(row.created)) > Date.now() - 60_000));
});

for (const change of ["push", "retarget"] as const) {
  test(`a webhook cannot queue an obsolete snapshot after a ${change} during its changed-files read`, async () => {
    const { gh, webhook, start, runs } = setup();
    let entered!: () => void;
    let release!: (files: "match") => void;
    const readingFiles = new Promise<void>((resolve) => { entered = resolve; });
    const files = new Promise<"match">((resolve) => { release = resolve; });
    gh.matchChangedFiles = () => {
      entered();
      return files;
    };
    const delivery = webhook("opened");
    await readingFiles;

    gh.current = change === "push" ? pr("c".repeat(40)) : { ...pr(), base: { ...pr().base, ref: "develop" } };
    const manual = start();
    release("match");
    const [id] = await Promise.all([manual, delivery]);
    assert.deepEqual(runs().map((run) => [run.id, run.head, run.base_ref, run.status]), [[id, gh.current.head.sha, gh.current.base.ref, "queued"]]);
    assert.equal(gh.checks, 1);
    assert.deepEqual(gh.cancelled, []);
  });
}

for (const blockedRead of [1, 2]) test(`webhook read ${blockedRead} cannot supersede a run started by another server`, { timeout: 10_000 }, async (t) => {
  const { db, gh, webhook, path, config, id, runs } = setup();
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
      const body = await response.json();
      await db.close();
      parentPort.postMessage({ status: response.status, body });
    })().catch((err) => { throw err; });
  `, { eval: true, workerData: {
    app: new URL("../src/server/app.ts", import.meta.url).href,
    db: new URL("../src/server/db.ts", import.meta.url).href,
    path, config, pr: newer, route: `/ops/projects/${id}/runs`,
  } });
  t.after(async () => {
    await worker.terminate();
    await db.close();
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
      const { db, gh, webhook, path, id, config } = setup();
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
          await db.close();
        })().catch(e => { throw e; });
      `, { eval: true, workerData: { path, old, current, db: new URL("../src/server/db.ts", import.meta.url).href, pulls: new URL("../src/server/pulls.ts", import.meta.url).href } });
      const ended = new Promise<void>((resolve, reject) => { worker.once("error", reject); worker.once("exit", (code) => code ? reject(Error(String(code))) : resolve()); });
      t.after(async () => {
        await worker.terminate();
        await db.close();
        rmSync(config.dataDir, { force: true, recursive: true });
      });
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
