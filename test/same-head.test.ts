import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import { type Github, GithubError, type PullRequest } from "../src/server/github.ts";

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
  async pull(_installation: number) {
    return this.current;
  }
  async changedFiles() {
    return ["src/a.ts"];
  }
  async createCheck() {
    return ++this.checks;
  }
  async updateCheck(_i: number, _r: string, id: number, f: { conclusion?: string }) {
    if (f.conclusion === "cancelled") this.cancelled.push(id);
  }
}

function setup() {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-same-head-")), ADMIN_TOKEN: "adm" });
  const db = new Db(":memory:");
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
  const start = async () => {
    const res = await server.request(`/ops/projects/${id}/runs`, { method: "POST", body: JSON.stringify({ pr: 7 }), headers: { Authorization: "Bearer adm", "content-type": "application/json" } });
    assert.equal(res.status, 200);
    return ((await res.json()) as { runId: number }).runId;
  };
  return { db, gh, send, webhook, start, runs: () => db.runsOfPr(id, 7, 50) };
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
  gh.changedFiles = async () => ["src/a.ts"];
  gh.createCheck = async () => ++gh.checks;
  const queued = whenQueued(t, db);

  await send("opened", { installation: { id: 10 }, repository: { id: 42, full_name: "o/renamed" } });
  await firstPull;
  assert.deepEqual(installations, [9]);
  assert.deepEqual(runs(), []);

  t.mock.timers.tick(5_000);
  await queued;
  assert.deepEqual(installations, [9, 10]);
  const [run] = runs();
  assert.ok(run);
  assert.equal(db.jobs(run.project_id)[0]?.run_id, run.id);
});

test("unrelated webhook events do not look up a renamed repository", async () => {
  const { gh, webhook } = setup();
  await webhook("created", { installation: { id: 9 }, repository: { id: 42, full_name: "o/renamed" } }, "check_run");
  assert.equal(gh.repositoryLookups, 0);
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
