import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp, drainWebhooks } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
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

function setup() {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-same-head-")), ADMIN_TOKEN: "adm" });
  const db = new Db(config.dbPath);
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
    await new Promise((ok) => setTimeout(ok, 150)); // the handler runs after the 202
  };
  const command = (delivery: string) => {
    const body = JSON.stringify({
      repository: { id: 42 }, action: "created", issue: { number: 7, pull_request: {} },
      comment: { body: "/gespann test", author_association: "MEMBER" }, sender: { login: "x", type: "User" },
    });
    const sig = `sha256=${createHmac("sha256", "whs").update(body).digest("hex")}`;
    return server.request("/github/webhook", { method: "POST", body, headers: { "x-github-event": "issue_comment", "x-github-delivery": delivery, "x-hub-signature-256": sig } });
  };
  const start = async () => {
    const res = await server.request(`/ops/projects/${id}/runs`, { method: "POST", body: JSON.stringify({ pr: 7 }), headers: { Authorization: "Bearer adm", "content-type": "application/json" } });
    assert.equal(res.status, 200);
    return ((await res.json()) as { runId: number }).runId;
  };
  return { config, db, gh, webhook, start, command, id, runs: () => db.runsOfPr(id, 7, 50) };
}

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
  const restarted = new Db(config.dbPath);
  restarted.recoverRunQueue();
  restarted.recoverRunQueue();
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
