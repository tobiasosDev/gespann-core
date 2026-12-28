import { drainRunPublications, publishRun } from "../src/server/jobs.ts";
import { seal } from "../src/server/openrouter.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, createHmac, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp, drainWebhooks } from "../src/server/app.ts";
import { bodyHash, workerAssignment } from "../src/server/assignment.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import type { ModuleJobEnd, ServerModule } from "../src/server/extension.ts";
import { Github, GithubCiPageLimit, GithubError, type LinkedIssue, type OtherChecks, otherChecks, type PullRequest } from "../src/server/github.ts";
import { hostSizeFor, internalToken, type OrchestratorState, unservedBy } from "../src/server/internal.ts";
import { endJob, startJob } from "./jobs.ts";
import { issuesText } from "../src/server/jobs.ts";
import { repairPrompt, setupPrompt, suggestPrompt, testerPrompt } from "../src/verify/prompt.ts";
import { parseRecipe, recipeLine } from "../src/verify/recipe.ts";
import { judge } from "../src/verify/verdict.ts";
import { pullRequest } from "./fixtures/webhook.ts";

const SECRET = "internal-test-secret";
const HOST = { Host: "localhost:3000" };
const AUTH = { ...HOST, Authorization: `Bearer ${internalToken(SECRET)}` };

const pull = (over: Partial<PullRequest> = {}): PullRequest =>
  pullRequest({
    number: 4,
    node_id: "PR_4",
    title: "Add checkout",
    body: "Fixes #2",
    merged: false,
    head: { sha: "a".repeat(40), ref: "f", repo: { full_name: "acme/shop" } },
    base: { sha: "b".repeat(40), ref: "main", repo: { full_name: "acme/shop", id: 1 } },
    ...over,
  });

const ci = (o: { pending?: string[]; failed?: string[]; passed?: string[] }): OtherChecks =>
  otherChecks([
    ...(o.pending ?? []).map((name) => ({ name, status: "in_progress", conclusion: null })),
    ...(o.failed ?? []).map((name) => ({ name, status: "completed", conclusion: "failure" })),
    ...(o.passed ?? []).map((name) => ({ name, status: "completed", conclusion: "success" })),
  ], []);

/** Records what the internal API asks of GitHub. */
class FakeGithub {
  current: PullRequest | null = pull();
  issues: LinkedIssue[] | Error = [{ ref: "#2", title: "Checkout", body: "Users pay.", url: "https://github.com/acme/shop/issues/2" }];
  checks: { id: number; status: string; conclusion?: string; title?: string; summary?: string }[] = [];
  comments: string[] = [];
  tokens: [number, number][] = [];
  revoked: string[] = [];
  other: OtherChecks = ci({ passed: ["ci"] });
  async otherChecks() {
    return this.other;
  }
  async matchChangedFiles() {
    return "match" as const;
  }
  async pull() {
    if (!this.current) throw new Error("GitHub is down");
    return this.current;
  }
  async linkedIssues() {
    if (this.issues instanceof Error) throw this.issues;
    return this.issues;
  }
  async updateCheck(_i: number, _r: string, id: number, f: { status: string; conclusion?: string; title?: string; summary?: string }) {
    this.checks.push({ id, ...f });
  }
  async comment(_i: number, _r: string, _pr: number, body: string) {
    this.comments.push(body);
    return 77;
  }
  async updateComment() {}
  async setDraft() {}
  async checkoutToken(installationId: number, repoId: number) {
    this.tokens.push([installationId, repoId]);
    return "ghs_token";
  }
  async revokeCheckoutToken(token: string) {
    this.revoked.push(token);
  }
}

function setup(over: { module?: ServerModule; env?: NodeJS.ProcessEnv } = {}) {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-internal-")), SESSION_SECRET: SECRET, ...over.env });
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: null, avatar: null });
  const p = db.createProject({ owner_id: u.id, installation_id: 9, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  const run = db.createRun({ project_id: p, pr: 4, title: "t", head: "a".repeat(40), base: "b".repeat(40), base_ref: "main", token: "0".repeat(32) });
  const gh = new FakeGithub();
  const server = createApp({ config, db, github: () => gh as unknown as Github, githubReady: () => true, module: over.module ?? null });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await server.request(path, { method, headers: { ...AUTH, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { config, db, u, p, run, gh, server, call };
}

test("internal API: 401 without the token or with a wrong one", async () => {
  const { server, run } = setup();
  assert.equal((await server.request(`/internal/runs/${run}/pull`, { headers: HOST })).status, 401);
  assert.equal((await server.request(`/internal/runs/${run}/pull`, { headers: { ...HOST, Authorization: `Bearer ${internalToken("other")}` } })).status, 401);
  assert.equal((await server.request(`/internal/jobs/1/admit`, { method: "POST", headers: { ...HOST, Authorization: internalToken(SECRET) } })).status, 401, "the Bearer prefix is part of it");
  assert.equal((await server.request(`/internal/runs/${run}/pull`, { headers: AUTH })).status, 200);
  assert.equal((await server.request("/internal/git-token/revoke", { method: "POST" })).status, 401);
  assert.equal(internalToken("s"), createHash("sha256").update("gespann-internal:s").digest("hex"));
});

test("internal API hands the checkout credential back to GitHub for revocation", async () => {
  const { gh, server } = setup();
  const response = await server.request("/internal/git-token/revoke", {
    method: "POST", headers: { ...AUTH, "Content-Type": "application/json" },
    body: JSON.stringify({ token: "fixture-checkout-token" }),
  });
  assert.equal(response.status, 204);
  assert.deepEqual(gh.revoked, ["fixture-checkout-token"]);
});

test("checkout token failures log the cause and retry only transient failures", async (t) => {
  const { gh, p, call } = setup();
  const log = t.mock.method(console, "error", () => {});
  const cases = [
    ...[401, 403, 404, 422].map(status => [new GithubError(status, "fixture GitHub refusal"), 409] as const),
    [new GithubError(403, "fixture rate limit"), 502],
    [new GithubError(429, "fixture rate limit"), 502],
    [new DOMException("fixture timed out", "TimeoutError"), 502],
    [new GithubError(503, "fixture GitHub outage"), 502],
    [new TypeError("fixture network failure"), 502],
    [new Error("GitHub did not confirm repository-scoped read access"), 409],
  ] as const;
  for (const [error, expected] of cases) {
    gh.checkoutToken = async () => { throw error; };
    const { status, body } = await call("POST", `/internal/projects/${p}/git-token`);
    assert.equal(status, expected, error.message);
    assert.ok(String(log.mock.calls.at(-1)?.arguments[0]).includes(error.message));
    assert.doesNotMatch(String(body.error), /fixture/);
    if (error instanceof GithubError && expected === 409) {
      assert.match(String(body.error), new RegExp(`GitHub ${error.status}`));
    }
  }
});

for (const nodeEnv of ["development", "production"]) {
  test(`internal API accepts an internal hostname with an explicit secret in ${nodeEnv}`, async (t) => {
    const { config, server, run } = setup({
      env: { NODE_ENV: nodeEnv, BASE_URL: "https://gespann.example", SESSION_SECRET: SECRET.repeat(3) },
    });
    t.after(() => rmSync(config.dataDir, { recursive: true, force: true }));
    const path = `/internal/runs/${run}/pull`;
    const headers = { Host: "gespann:3000" };
    const Authorization = `Bearer ${internalToken(config.sessionSecret)}`;
    assert.equal((await server.request(path, { headers: { ...headers, Authorization } })).status, 200);
    assert.equal((await server.request(path, { headers })).status, 401);
  });
}

test("internal API requires a loopback Host with the generated secret", async (t) => {
  for (const env of [{ SESSION_SECRET: undefined }, { SESSION_SECRET: undefined, LITE: "1" }]) {
    const { config, server, run } = setup({ env });
    t.after(() => rmSync(config.dataDir, { recursive: true, force: true }));
    const path = `/internal/runs/${run}/pull`;
    const headers = { Authorization: `Bearer ${internalToken(config.sessionSecret)}` };
    assert.equal((await server.request(path, { headers: { ...headers, Host: "unlisted.example", "X-Forwarded-Host": "localhost" } })).status, 403);
    assert.equal((await server.request(path, { headers })).status, 403);
    for (const host of ["127.0.0.1:3000", "[::1]:3000", new URL(config.baseUrl).host]) {
      assert.equal((await server.request(path, { headers: { ...headers, Host: host } })).status, 200);
    }
  }
});

test("internal API: pull, skip-closed, check, git-token and context ask GitHub", async () => {
  const { db, p, run, gh, call } = setup();
  assert.deepEqual((await call("GET", `/internal/runs/${run}/pull`)).body, { pull: { state: "open", merged: false, head: "a".repeat(40) } });
  assert.deepEqual((await call("GET", `/internal/runs/999/pull`)).status, 404);

  // An open PR is not skipped.
  assert.deepEqual((await call("POST", `/internal/runs/${run}/skip-closed`)).body, { skipped: false });
  assert.equal(db.run_(run)?.status, "queued");

  // No check yet: nothing is sent. With one: in progress with the text as given.
  assert.deepEqual((await call("POST", `/internal/runs/${run}/check`, { title: "Testing", summary: "An agent tests it." })).body, {});
  assert.deepEqual(gh.checks, []);
  db.updateRun(run, { check_run_id: 31 });
  await call("POST", `/internal/runs/${run}/check`, { title: "Testing", summary: "An agent tests it." });
  assert.deepEqual(gh.checks, [{ id: 31, status: "in_progress", title: "Testing", summary: "An agent tests it." }]);
  // A head a person approved keeps its neutral check.
  db.setHold(p, 4, { approved_by: "tobi", approved_head: "a".repeat(40) });
  await call("POST", `/internal/runs/${run}/check`, { title: "Testing again", summary: "x" });
  assert.equal(gh.checks.length, 1);
  db.setHold(p, 4, { approved_by: null, approved_head: null });

  assert.deepEqual((await call("POST", `/internal/projects/${p}/git-token`)).body, { token: "ghs_token" });
  assert.deepEqual(gh.tokens, [[9, 1]], "only this project's repository");

  const ctx = (await call("GET", `/internal/runs/${run}/context`)).body;
  assert.deepEqual(ctx, { prText: "# Add checkout\n\nFixes #2\n", issues: gh.issues, issuesMd: issuesText(gh.issues as LinkedIssue[]), references: [], unread: null, accessFormat: 2 });
  // A reviewer's `/gespann prove <goal>` reaches the tester as the last section of the PR text.
  db.updateRun(run, { goal: "the toast stays below the title" });
  assert.equal((await call("GET", `/internal/runs/${run}/context`)).body.prText, "# Add checkout\n\nFixes #2\n\n## gespann prove: the reviewer's goal\n\nthe toast stays below the title\n");
  db.updateRun(run, { goal: null });
  gh.issues = new Error("timeout");
  const unread = (await call("GET", `/internal/runs/${run}/context`)).body;
  assert.deepEqual([unread.issues, unread.issuesMd], [[], ""]);
  assert.match(String(unread.unread), /^Issue goals not checked: GitHub did not list the issues this PR resolves \(timeout\)$/);

  // GitHub down: pull answers null, the others say so.
  gh.current = null;
  assert.deepEqual((await call("GET", `/internal/runs/${run}/pull`)).body, { pull: null });
  assert.equal((await call("GET", `/internal/runs/${run}/context`)).status, 502);
  assert.deepEqual((await call("POST", `/internal/runs/${run}/skip-closed`)).body, { skipped: false });
  assert.equal(db.run_(run)?.status, "queued", "no answer from GitHub skips nothing");

  // Merged: this run is skipped and its check too.
  gh.current = pull({ state: "closed", merged: true });
  assert.deepEqual((await call("POST", `/internal/runs/${run}/skip-closed`)).body, { skipped: true });
  assert.equal(db.run_(run)?.status, "cancelled");
  assert.deepEqual(gh.checks.at(-1), { id: 31, status: "completed", conclusion: "skipped", title: "Skipped: the PR was merged", summary: "The PR was merged before gespann started its test." });
});

test("internal API: CI returns a decision without changing the job or verdict", async () => {
  const { db, p, run, gh, call } = setup();
  const jobId = db.enqueue(p, "run", run);
  startJob(db, jobId);
  db.updateRun(run, { check_run_id: 31 });
  const path = `/internal/runs/${run}/ci-decision`;
  assert.deepEqual((await call("POST", path, { jobId, protocol: 2 })).body, { kind: "go" });
  gh.other = ci({ pending: ["ci"] });
  const wait = (await call("POST", path, { jobId, protocol: 2 })).body;
  assert.equal(wait.kind, "wait");
  assert.equal(wait.line, "waiting for the PR's other checks: ci");
  assert.ok(typeof wait.ms === "number" && wait.ms >= 30_000 && wait.ms < 32_000);
  assert.equal(gh.checks.at(-1)?.title, "Waiting for the other checks");
  assert.match(gh.checks.at(-1)?.summary ?? "", /Waiting for the PR's other checks: ci/);
  gh.other = ci({ failed: ["ci"] });
  assert.deepEqual((await call("POST", path, { jobId, protocol: 2 })).body, {
    kind: "skip",
    reason: "the PR's other checks failed first (ci); gespann tests once they pass",
    failed: [{ source: "check", name: "ci", producer: null }],
  });
  assert.equal(db.job(jobId)?.status, "running");
  assert.equal(db.job(jobId)?.not_before, null);
  assert.equal(db.run_(run)?.outcome, null);
  assert.equal((await call("POST", path, { jobId: 999, protocol: 2 })).status, 404);
});

test("internal API: a worker without the CI protocol gets a durable BLOCKED run from the legacy handler", async () => {
  for (const route of ["ci-decision", "await-checks"]) {
    const { db, p, run, gh, call } = setup();
    const jobId = db.enqueue(p, "run", run);
    db.updateRun(run, { check_run_id: 31 });
    startJob(db, jobId);
    gh.otherChecks = async () => { throw new GithubCiPageLimit("the PR's other checks exceed the 100-page limit"); };
    const path = `/internal/runs/${run}/${route}`;
    assert.deepEqual((await call("POST", path, { jobId })).body, { step: "skipped" }, route);
    const saved = db.run_(run);
    assert.equal(saved?.status, "done");
    assert.equal(saved?.outcome, "BLOCKED");
    assert.equal(saved?.error, "the PR's other checks exceed the 100-page limit");
    assert.equal(db.job(jobId)?.status, "running", "the worker ends the job under its own claim");
    // A retry after a lost answer replays the terminal result instead of asking GitHub again.
    gh.otherChecks = async () => { throw new Error("GitHub must not be asked again"); };
    assert.deepEqual((await call("POST", path, { jobId })).body, { step: "skipped" });
    assert.equal(db.run_(run)?.outcome, "BLOCKED");
  }

  const { db, p, run, gh, call } = setup();
  const jobId = db.enqueue(p, "run", run);
  startJob(db, jobId);
  gh.otherChecks = async () => { throw new GithubCiPageLimit("the PR's other checks exceed the 100-page limit"); };
  const upgraded = (await call("POST", `/internal/runs/${run}/ci-decision`, { jobId, protocol: 2 })).body;
  assert.deepEqual(upgraded, { kind: "skip", reason: "the PR's other checks exceed the 100-page limit", blocked: true });
  assert.equal(db.run_(run)?.status, "queued", "protocol 2 leaves the skip to the worker");
});

test("internal API: a worker without the CI protocol gets a durable SKIP with the failed checks", async () => {
  for (const route of ["ci-decision", "await-checks"]) {
    const { db, p, run, gh, call } = setup();
    const jobId = db.enqueue(p, "run", run);
    db.updateRun(run, { check_run_id: 31 });
    startJob(db, jobId);
    gh.other = ci({ failed: ["build", "lint"] });
    const path = `/internal/runs/${run}/${route}`;
    assert.deepEqual((await call("POST", path, { jobId })).body, { step: "skipped" }, route);
    const saved = db.run_(run);
    assert.equal(saved?.status, "done");
    assert.equal(saved?.outcome, "SKIP");
    const wantFailed = [{ source: "check", name: "build", producer: null }, { source: "check", name: "lint", producer: null }];
    assert.deepEqual(JSON.parse(saved?.ci_failed ?? "null"), wantFailed);
    assert.equal(gh.checks.at(-1)?.conclusion, "skipped");
    gh.other = ci({ pending: ["build"] });
    assert.deepEqual((await call("POST", path, { jobId })).body, { step: "skipped" }, "replay keeps the terminal result");
    assert.deepEqual(JSON.parse(db.run_(run)?.ci_failed ?? "null"), wantFailed);
  }

  const { db, p, run, gh, call } = setup();
  const jobId = db.enqueue(p, "run", run);
  startJob(db, jobId);
  gh.other = ci({ failed: ["build", "lint"] });
  const upgraded = (await call("POST", `/internal/runs/${run}/ci-decision`, { jobId, protocol: 2 })).body;
  assert.equal(upgraded.kind, "skip");
  assert.deepEqual(upgraded.failed, [{ source: "check", name: "build", producer: null }, { source: "check", name: "lint", producer: null }]);
  assert.equal(db.run_(run)?.ci_failed, null);
});

test("internal API: a worker without the CI protocol has its wait applied by the server", async () => {
  for (const route of ["ci-decision", "await-checks"] as const) {
    const { db, p, run, gh, call } = setup();
    const jobId = db.enqueue(p, "run", run);
    db.updateRun(run, { check_run_id: 31 });
    startJob(db, jobId);
    gh.other = ci({ pending: ["ci"] });
    assert.deepEqual((await call("POST", `/internal/runs/${run}/${route}`, { jobId })).body, { step: "later" }, route);
    assert.equal(db.job(jobId)?.status, "queued", route);
    assert.ok(db.job(jobId)?.not_before, route);
    assert.equal(gh.checks.at(-1)?.title, "Waiting for the other checks", route);
  }
});

test("internal API: report publishes the saved verdict once", async (t) => {
  const { db, p, run, gh, call } = setup();
  const job = db.enqueue(p, "run", run);
  db.updateRun(run, { check_run_id: 31 });
  const judged = judge(JSON.stringify({ verdict: "PASS", summary: "Checkout works.", checks: [{ expect: "Pay", observed: "Paid", result: "pass", proof: ["a.png"] }], proof: ["a.png"] }), () => true);
  db.updateRun(run, { status: "done", outcome: "PASS", verdict: JSON.stringify(judged), files: JSON.stringify(["a.png"]) });
  const reads = t.mock.method(gh, "pull");
  assert.deepEqual((await call("POST", `/internal/runs/${run}/report`, { jobId: job, judged, files: ["a.png"] })).body, {});
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(gh.checks.length, 1);
  assert.equal(gh.checks[0]?.conclusion, "success");
  assert.equal(gh.checks[0]?.title, "Passed: 1 check", "the check's title says the same as the comment's");
  assert.equal(gh.comments.length, 1);
  assert.equal(db.run_(run)?.comment_id, 77);

  await call("POST", `/internal/runs/${run}/report`, { jobId: job });
  assert.equal(gh.comments.length, 1);
  assert.equal(gh.checks.length, 1, "a repeated report does not publish the verdict again");

  gh.current = pull({ head: { sha: "c".repeat(40), ref: "f", repo: { full_name: "acme/shop" } } });
  db.sql.prepare("insert into run_publications (run_id) values (?)").run(run);
  await call("POST", `/internal/runs/${run}/report`, { jobId: job });
  assert.equal(gh.comments.length, 1);
  assert.match(db.job(job)?.log ?? "", /this result is no longer current/);
});

test("internal API: the PR check includes the full recipe validation error", async () => {
  const { config, db, p, run, gh, call } = setup();
  const file = join(config.dataDir, "verify.yml");
  writeFileSync(file, "version: 2\nenv:\n  up: echo up\n  url: http://localhost\n");
  const validated = JSON.parse(recipeLine(file)) as { ok: false; error: string };
  assert.equal(validated.ok, false);
  const job = db.enqueue(p, "run", run);
  db.updateRun(run, { check_run_id: 31, status: "failed", outcome: "FAIL", error: validated.error });
  assert.equal((await call("POST", `/internal/runs/${run}/report`, { jobId: job })).status, 200);
  assert.equal(gh.checks[0]?.status, "completed");
  assert.ok(gh.checks[0]?.summary?.includes(validated.error));
});

test("a superseded run with the same head never creates a check after its replacement", async () => {
  const { config, db, p, run, gh, call } = setup();
  const old = db.run_(run)!;
  const { run: replacement } = db.queueRun({ ...old, automatic: !!old.automatic, fork: !!old.fork, base_ref: "release", token: "new" });
  db.updateRun(replacement.id, { check_run_id: 42, status: "done", outcome: "BLOCKED" });
  let lookedUp = 0;
  Object.assign(gh, { findCheck: async () => { lookedUp++; return null; } });
  await call("POST", `/internal/runs/${run}/report`, {});
  await drainRunPublications({ config, db, github: () => gh as unknown as Github });
  assert.equal(lookedUp, 1);
  assert.deepEqual(gh.checks.map((check) => check.id), [42]);
});

test("late testing progress cannot reopen a superseded check", async () => {
  const { db, p, run, gh, call } = setup();
  db.updateRun(run, { check_run_id: 31 });
  db.supersedeRuns(p, 4);
  await call("POST", `/internal/runs/${run}/report`, {});
  await call("POST", `/internal/runs/${run}/check`, { title: "Testing" });
  assert.deepEqual(gh.checks.map((check) => [check.status, check.conclusion]), [["completed", "cancelled"]]);
});

for (const target of ["main", "release"]) {
  test(`a saved PASS waits for GitHub to confirm the target, then sees ${target}`, async () => {
    const { config, db, p, run, gh, call } = setup();
    db.updateProject(p, { active: 1, setup: "ready", recipe: "version: 1\ntrigger:\n  paths: ['**']\nenv:\n  up: echo up\n  down: echo down\n  url: http://localhost:4000\n" });
    Object.assign(gh, { matchChangedFiles: async () => "match", createCheck: async () => 42 });
    const judged = judge(JSON.stringify({ verdict: "PASS", summary: "OK", checks: [{ expect: "Pay", observed: "Paid", result: "pass", proof: ["a.png"] }], proof: ["a.png"] }), () => true);
    db.updateRun(run, { check_run_id: 31, status: "done", outcome: "PASS", verdict: JSON.stringify(judged) });
    const snapshot = pull();
    snapshot.base.ref = target;
    let available = false;
    gh.pull = async () => {
      if (!available) throw new GithubError(503, "unavailable");
      return snapshot;
    };
    await call("POST", `/internal/runs/${run}/report`, {});
    assert.equal(db.run_(run)?.outcome, "PASS");
    assert.deepEqual(gh.checks.map(c => c.status), ["in_progress"]);
    assert.match(gh.checks[0]?.title ?? "", /confirm/i);
    available = true;
    db.sql.exec("update run_publications set due = ''");
    const deps = { config, db, github: () => gh as unknown as Github };
    await drainRunPublications(deps);
    await drainRunPublications(deps);
    assert.deepEqual(gh.checks.map(c => c.conclusion), [undefined, target === "main" ? "success" : "neutral"]);
    assert.equal(gh.comments.length, target === "main" ? 1 : 0);
    await drainWebhooks({ ...deps, githubReady: () => true });
    assert.equal(db.run_(run)?.obsolete, target === "main" ? 0 : 1);
    assert.deepEqual(db.runsOfPr(p, 4, 5).map(r => r.base_ref), target === "main" ? ["main"] : ["release", "main"]);
  });
}

test("a final check that fails once is retried from the saved verdict", async () => {
  const { config, db, run, gh, call } = setup();
  db.updateRun(run, { check_run_id: 31 });
  const update = gh.updateCheck.bind(gh);
  gh.updateCheck = async () => { throw new Error("GitHub 502"); };
  db.updateRun(run, { status: "done", outcome: "BLOCKED", error: "sandbox not ready" });
  assert.equal((await call("POST", `/internal/runs/${run}/report`, {})).status, 200);
  gh.updateCheck = update;
  db.sql.exec("update run_publications set due = ''");
  await drainRunPublications({ config, db, github: () => gh as unknown as Github });
  assert.equal(gh.checks.at(-1)?.conclusion, "neutral");
  assert.match(gh.checks.at(-1)?.summary ?? "", /sandbox not ready/);
});

test("internal API: an SSH cleanup failure names the host and the operator action on the PR check", async () => {
  const { db, p, run, gh, call } = setup();
  const jobId = db.enqueue(p, "run", run);
  const error = "Sandbox cleanup on the Linux SSH host (SSH_HOST) failed after 3 attempts. Ask the operator to clear leftover processes, containers and occupied ports, and fix any failing recipe teardown.";
  db.updateRun(run, { check_run_id: 31, status: "failed", outcome: "FAIL", error });

  assert.equal((await call("POST", `/internal/runs/${run}/report`, { jobId })).status, 200);
  const check = gh.checks.at(-1);
  assert.equal(check?.status, "completed");
  assert.equal(check?.conclusion, "neutral");
  assert.ok(check?.title?.includes("Linux SSH host (SSH_HOST)"));
  assert.ok(check?.summary?.includes(error));
});

test("internal API: a module's wait goes to the orchestrator; a job waiting for the module counts as waiting for a sandbox, not for CI", async () => {
  const module: ServerModule = { name: "billing", admit: () => ({ waitMs: 60_000.4, reason: "the free tier's sandbox starts are used for this hour" }) };
  const { db, p, call } = setup({ module });
  const job = db.enqueue(p, "suggest");
  startJob(db, job);
  assert.deepEqual((await call("POST", `/internal/jobs/${job}/admit`)).body, { refused: null, later: { waitMs: 60_000, reason: "the free tier's sandbox starts are used for this hour", priority: 0 } });
  assert.equal(db.job(job)?.status, "running", "the orchestrator requeues it, with its lease and journal");
  db.sql.prepare("update jobs set status = 'queued', not_before = '2999-01-01T00:00:00.000Z', waiting = 'busy' where id = ?").run(job);
  assert.deepEqual(db.queuedJobs(db.project(p)!.owner_id), { sandbox: 1, checks: 0 });
});

test("internal API: a wait carries the priority from before the module decided, also when the owner paid while it answered", async () => {
  let paid = false;
  const module: ServerModule = {
    name: "billing",
    priority: () => (paid ? 1 : 0),
    admit: async () => {
      paid = true;
      return { waitMs: 5000, reason: "busy" };
    },
  };
  const { db, p, call } = setup({ module });
  const job = db.enqueue(p, "suggest");
  startJob(db, job);
  assert.deepEqual((await call("POST", `/internal/jobs/${job}/admit`)).body, { refused: null, later: { waitMs: 5000, reason: "busy", priority: 0 } });
});

test("publishJobCaps writes the module's priority next to its cap; a rise lets module waits go, not CI waits", () => {
  const { db, p } = setup();
  const owner = db.project(p)!.owner_id;
  const other = db.upsertUser({ github_id: 2, login: "eve", name: null, avatar: null });
  const row = (id = owner) => ({ ...(db.sql.prepare("select job_cap, job_priority from users where id = ?").get(id) as object) });
  db.publishJobCaps((user) => (user.login === "tobi" ? 2 : null), () => 1);
  assert.deepEqual(row(owner), { job_cap: 2, job_priority: 1 });
  assert.deepEqual(row(other.id), { job_cap: null, job_priority: 1 });
  db.publishJobCaps(() => null);
  assert.deepEqual(row(), { job_cap: null, job_priority: null });
  const later = "2999-01-01T00:00:00.000Z";
  const waits = db.enqueue(p, "suggest");
  const ci = db.enqueue(p, "suggest");
  const seen1 = db.enqueue(p, "suggest");
  db.sql.prepare("update jobs set not_before = ?, waiting = 'busy' where id = ?").run(later, waits);
  db.sql.prepare("update jobs set not_before = ? where id = ?").run(later, ci);
  db.publishJobCaps(() => null, () => 1);
  // A wait stored after the rise was published, but set by the module before it (priority 0): it ends at the next publish.
  db.sql.prepare("update jobs set not_before = ?, waiting = 'busy', waiting_priority = 0 where id = ?").run(later, seen1);
  const set1 = db.enqueue(p, "suggest");
  db.sql.prepare("update jobs set not_before = ?, waiting = 'busy', waiting_priority = 1 where id = ?").run(later, set1);
  db.publishJobCaps(() => null, () => 1);
  assert.deepEqual([db.job(waits)?.not_before, db.job(ci)?.not_before, db.job(seen1)?.not_before, db.job(set1)?.not_before], [null, later, null, later]);
});

test("job end distinguishes a legacy sandbox process from a start that never got a sandbox", async () => {
  const ends: ModuleJobEnd[] = [];
  const ready: number[] = [];
  const { db, p, run, call } = setup({ module: { name: "fixture", jobEnded: e => void ends.push(e), sandboxReady: (_, at) => void ready.push(at) } });
  const unknown = db.enqueue(p, "suggest");
  startJob(db, unknown);
  endJob(db, unknown, "done");
  await call("POST", `/internal/jobs/${unknown}/ended`);
  assert.deepEqual(ends.at(-1)?.sandboxIntervals, [], "no evidence of sandbox use");
  assert.equal(ends.at(-1)?.sandboxIntervalsKnown, true);
  db.sql.exec("create table job_procs (job_id integer, started text); create table job_steps (job_id integer, key text, result text)");
  db.updateRun(run, { finished: "2026-01-01T00:00:06Z" });
  for (const mode of ["legacy", "legacy run", "takeover", "allocation failed", "interval worker"]) {
    const job = mode === "legacy run" ? db.enqueue(p, "run", run) : db.enqueue(p, "suggest");
    startJob(db, job);
    const hasProcess = mode.startsWith("legacy") || mode === "takeover";
    if (hasProcess) db.sql.prepare("insert into job_procs values (?, ?)").run(job, "2026-01-01T00:00:00Z");
    db.sql.prepare("insert into job_steps values (?, 'admit', ?)").run(job, mode === "interval worker" ? '{"sandboxIntervals":true}' : "null");
    endJob(db, job, mode.startsWith("legacy") ? "done" : "failed");
    db.sql.prepare("update jobs set started = ?, finished = ?, restarts = ? where id = ?").run("2025-12-31T23:59:00Z", "2026-01-01T00:00:10Z", Number(mode === "takeover"), job);
    await call("POST", `/internal/jobs/${job}/ended`);
    const end = ends.at(-1)!;
    if (hasProcess) assert.deepEqual(end.sandboxIntervals, [{ readyMs: Date.parse("2026-01-01T00:00:00Z"), elapsedMs: mode === "takeover" ? null : mode === "legacy run" ? 6000 : 10000 }]);
    else assert.deepEqual(end.sandboxIntervals, []);
    assert.equal(end.sandboxIntervalsKnown === true, !hasProcess);
  }
  assert.deepEqual(ready, Array(3).fill(Date.parse("2026-01-01T00:00:00Z")));
});

test("internal API: admit asks the server module; ended tells it once per job", async () => {
  const ends: ModuleJobEnd[] = [];
  const ready: number[] = [];
  let answer: () => string | null = () => null;
  const module: ServerModule = { name: "billing", admit: () => answer(), sandboxReady: (_, at) => void ready.push(at), jobEnded: (e) => void ends.push(e) };
  const { db, p, call } = setup({ module });
  const job = db.enqueue(p, "suggest");
  assert.deepEqual((await call("POST", `/internal/jobs/${job}/admit`)).body, { refused: null });
  answer = () => "choose a plan first";
  assert.deepEqual((await call("POST", `/internal/jobs/${job}/admit`)).body, { refused: "choose a plan first" });
  answer = () => {
    throw new Error("store is down");
  };
  assert.deepEqual((await call("POST", `/internal/jobs/${job}/admit`)).body, { refused: "billing could not check this job: store is down" });
  assert.equal((await call("POST", `/internal/jobs/999/admit`)).status, 404);
  const { call: plainCall, db: plainDb, p: plainP } = setup();
  assert.deepEqual((await plainCall("POST", `/internal/jobs/${plainDb.enqueue(plainP, "suggest")}/admit`)).body, { refused: null }, "no module: null");

  // Not ended yet: nothing to tell, and a later call still tells it.
  assert.deepEqual((await call("POST", `/internal/jobs/${job}/ended`)).body, {});
  assert.equal(ends.length, 0);
  startJob(db, job);
  db.sql.prepare("insert into sandbox_intervals (job_id, ready_ms, elapsed_ms) values (?, 1000, null), (?, 1500000, 180000)").run(job, job);
  await call("POST", `/internal/jobs/${job}/sandbox-ready`);
  assert.deepEqual(ready, [1000]);
  endJob(db, job, "done");
  await call("POST", `/internal/jobs/${job}/ended`);
  await call("POST", `/internal/jobs/${job}/ended`);
  assert.equal(ends.length, 1);
  assert.deepEqual(ends[0]?.sandboxIntervals.map((i) => ({ ...i })), [{ readyMs: 1000, elapsedMs: null }, { readyMs: 1500000, elapsedMs: 180000 }]);
  assert.deepEqual([ends[0]?.jobId, ends[0]?.status, ends[0]?.owner.login], [job, "done", "tobi"]);
  assert.ok(db.job(job)?.ended_noted);

  // A module that fails is asked again: 503, and the end stays unnoted until it went through.
  const { call: c3, db: db3, p: p3 } = setup({
    module: {
      name: "billing",
      jobEnded: () => {
        if (!down) return;
        throw new Error("store is down");
      },
    },
  });
  let down = true;
  const job3 = db3.enqueue(p3, "suggest");
  startJob(db3, job3);
  endJob(db3, job3, "done");
  assert.equal((await c3("POST", `/internal/jobs/${job3}/ended`)).status, 503);
  assert.equal(db3.job(job3)?.ended_noted, null);
  down = false;
  assert.equal((await c3("POST", `/internal/jobs/${job3}/ended`)).status, 200);
  assert.ok(db3.job(job3)?.ended_noted);

  // A retry that arrives while a slow call still runs bills nothing more.
  let bills = 0;
  const { call: c4, db: db4, p: p4 } = setup({ module: { name: "billing", jobEnded: () => new Promise<void>((ok) => setTimeout(() => (bills++, ok()), 50)) } });
  const job4 = db4.enqueue(p4, "suggest");
  startJob(db4, job4);
  endJob(db4, job4, "done");
  await Promise.all([c4("POST", `/internal/jobs/${job4}/ended`), c4("POST", `/internal/jobs/${job4}/ended`)]);
  assert.equal(bills, 1);
});

test("host size from settings.orchestrator, Codex sign-in only while the orchestrator beats", async () => {
  const { db, u, server } = setup();
  db.createSession("s".repeat(64), u.id);
  const h = { Cookie: `gs=${"s".repeat(64)}`, "x-gespann": "1" };
  db.setRepos(u.id, []);
  const boxes = async () => (await (await server.request("/api/boxes", { headers: h })).json()) as { host: number | null };
  const login = () => server.request("/api/settings/codex/login", { method: "POST", headers: h });
  assert.equal((await boxes()).host, null);
  assert.equal((await login()).status, 409, "no orchestrator yet");

  const beat = (ms: number) => db.setSetting("orchestrator", JSON.stringify({ kind: "ssh", parallel: 3, why: "12 CPUs", instance: "i-1", beat: new Date(Date.now() - ms).toISOString() }));
  beat(90_000);
  assert.equal((await boxes()).host, 3, "read per request");
  assert.equal((await login()).status, 409, "a beat older than 60 s does not count");
  assert.equal(db.codex(u.id)?.codex_state, "none");

  beat(5_000);
  db.setCodex(u.id, { codex_state: "failed", codex_login: "{}" });
  assert.equal((await login()).status, 200);
  assert.deepEqual([db.codex(u.id)?.codex_state, db.codex(u.id)?.codex_login], ["pending", null]);
});

test("agent sign-ins: a user may start a few an hour and a day across agents, then gets a plain 429", async () => {
  const { db, u, server } = setup({ env: { SIGN_IN_STARTS_PER_HOUR: "2", SIGN_IN_STARTS_PER_DAY: "3" } });
  db.createSession("s".repeat(64), u.id);
  const h = { Cookie: `gs=${"s".repeat(64)}`, "x-gespann": "1" };
  db.setSetting("orchestrator", JSON.stringify({ kind: "ssh", parallel: 3, why: "", instance: "i-1", beat: new Date().toISOString() }));
  const login = (path: string) => server.request(`/api/settings/${path}/login`, { method: "POST", headers: h });
  const starts = () => (db.sql.prepare("select count(*) as n from sign_in_starts where user_id = ?").get(u.id) as { n: number }).n;
  assert.equal((await login("codex")).status, 200);
  assert.equal((await login("codex")).status, 200, "a sign-in still waiting keeps its sandbox and counts nothing");
  assert.equal(starts(), 1);
  assert.equal((await login("agents/grok")).status, 200, "the limit counts across agents");
  db.setCodex(u.id, { codex_state: "failed", codex_login: null, codex_login_request: null });
  const refused = await login("codex");
  assert.equal(refused.status, 429);
  assert.match((await refused.json()).error, /^You started 2 sign-ins in the last hour, the most this instance allows\. Try again in about (59|60) minutes\.$/);
  assert.ok(Number(refused.headers.get("retry-after")) > 3500);
  assert.equal(db.codex(u.id)?.codex_state, "failed", "nothing started");
  assert.equal(starts(), 2);
  // An hour later the hourly window has room again, but the day has only one more.
  db.sql.prepare("update sign_in_starts set at = ?").run(new Date(Date.now() - 2 * 3_600_000).toISOString());
  assert.equal((await login("codex")).status, 200);
  db.setCodex(u.id, { codex_state: "failed", codex_login: null, codex_login_request: null });
  const daily = await login("codex");
  assert.equal(daily.status, 429);
  assert.match((await daily.json()).error, /^You started 3 sign-ins in the last 24 hours, the most this instance allows\. Try again in about 22 hours\.$/);
  // Starts older than a day no longer count and are dropped.
  db.sql.prepare("update sign_in_starts set at = ?").run(new Date(Date.now() - 25 * 3_600_000).toISOString());
  assert.equal((await login("codex")).status, 200);
  assert.equal(starts(), 1);
});

test("agent sign-ins: 5 an hour and 20 a day by default, 0 turns a window off", () => {
  assert.deepEqual(loadConfig({ DATA_DIR: "/tmp/x", SESSION_SECRET: SECRET }).signInLimits, { hour: 5, day: 20 });
  assert.deepEqual(loadConfig({ DATA_DIR: "/tmp/x", SESSION_SECRET: SECRET, SIGN_IN_STARTS_PER_HOUR: "0", SIGN_IN_STARTS_PER_DAY: "50" }).signInLimits, { hour: 0, day: 50 });
  assert.throws(() => loadConfig({ DATA_DIR: "/tmp/x", SESSION_SECRET: SECRET, SIGN_IN_STARTS_PER_DAY: "many" }), /SIGN_IN_STARTS_PER_DAY many is not a whole number/);
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: null, avatar: null });
  for (let i = 0; i < 5; i++) {
    assert.equal(db.requestDeviceLogin(u.id, "codex").ok, true, `start ${i + 1}`);
    db.setCodex(u.id, { codex_state: "failed", codex_login_request: null });
  }
  assert.equal(db.requestDeviceLogin(u.id, "codex").ok, false);
  assert.equal(db.requestDeviceLogin(u.id, "codex", { hour: 0, day: 0 }).ok, true);
});

test("Settings: each user's number of jobs at once is the one of the sandbox provider that serves them", () => {
  const providers = [
    { spec: "ssh", kind: "ssh", parallel: 7, why: "32 CPUs", logins: ["tobiasosdev"], default: false },
    { spec: "remote", kind: "cloud", parallel: 200, why: "the sandbox service allows 200 at once", logins: [], default: true },
  ];
  const s: OrchestratorState = { kind: "cloud", parallel: 200, why: "", providers, instance: "i", beat: 0 };
  assert.equal(hostSizeFor(s, "TobiasosDev"), 7, "named, in any case");
  assert.equal(hostSizeFor(s, "acme"), 200, "everyone else");
  assert.equal(hostSizeFor({ ...s, providers: providers.slice(0, 1), kind: null, parallel: null }, "acme"), null, "no provider serves acme");
  assert.equal(hostSizeFor({ kind: "ssh", parallel: 3, why: "", instance: "i", beat: 0 }, "acme"), 3, "an orchestrator from before several providers");
  assert.equal(hostSizeFor(null, "acme"), null);
  // No provider for acme is not an outage: Settings says so instead of "the service is not running".
  assert.equal(unservedBy({ ...s, providers: providers.slice(0, 1) }, "acme"), true);
  assert.equal(unservedBy(s, "acme"), false);
  assert.equal(unservedBy({ kind: "ssh", parallel: 3, why: "", instance: "i", beat: 0 }, "acme"), false, "an orchestrator from before several providers");
  assert.equal(unservedBy(null, "acme"), false, "no orchestrator: an outage");
});

const BIN = join(import.meta.dirname, "..", "src", "bin.ts");
const gespann = (args: string[], cwd: string) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8" });

test("CLI: verify recipe and verify prompt print exactly what the functions return, outside a git checkout", () => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-cli-"));
  const yml = "version: 1\ntimeout: 30\nprompt: .gespann/tester.md\ntrigger:\n  paths: ['src/**']\nenv:\n  up: 'true'\n  down: 'true'\n  url: http://127.0.0.1:3000\nlogin:\n  user: a@b.test\n  password: pw\n";
  writeFileSync(join(dir, "verify.yml"), yml);
  writeFileSync(join(dir, "bad.yml"), "version: 1\n");
  const ok = gespann(["verify", "recipe", "--recipe", "verify.yml"], dir);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, '{"ok":true,"timeout":30,"prompt":".gespann/tester.md"}\n');
  const capped = spawnSync(process.execPath, [BIN, "verify", "recipe", "--recipe", "verify.yml"], { cwd: dir, encoding: "utf8", env: { ...process.env, RECIPE_MAX_MINUTES: "20" } });
  assert.deepEqual(JSON.parse(capped.stdout), { ok: true, timeout: 20, prompt: ".gespann/tester.md", notes: ["timeout: 30 minutes is more than this instance allows; gespann uses 20 (RECIPE_MAX_MINUTES)"] });
  const bad = gespann(["verify", "recipe", "--recipe", "bad.yml"], dir);
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout, `${recipeLine(join(dir, "bad.yml"))}\n`);
  assert.equal(JSON.parse(bad.stdout).ok, false);
  assert.match(JSON.parse(bad.stdout).error, /^invalid recipe:/);

  const tester = { repo: "acme/shop", pr: 4, head: "h", base: "b", url: "http://127.0.0.1:3000", out: "/o", work: "/w", criteria: "", recipeFile: join(dir, "verify.yml"), addendum: "notes", issues: ["#2"], viewports: [] };
  const setupIn = { repo: "acme/shop", repoDir: "/r", projectDir: "/p", criteria: "Pay works", testerNote: "Use the browser." };
  const repairIn = { repo: "acme/shop", repoDir: "/r", projectDir: "/p", gaps: [{ expect: "Landing", observed: "missing", fix: "build it" }] };
  const suggestIn = { repo: "acme/shop", repoDir: "/r", out: "/o/checks.md", current: "" };
  const { recipeFile: _f, ...testerRest } = tester;
  const cases: [string, unknown, string][] = [
    ["tester", tester, testerPrompt({ ...testerRest, recipe: parseRecipe(yml) })],
    ["setup", setupIn, setupPrompt(setupIn)],
    ["repair", repairIn, repairPrompt(repairIn)],
    ["suggest", suggestIn, suggestPrompt(suggestIn.repo, suggestIn.repoDir, suggestIn.out, suggestIn.current)],
  ];
  for (const [kind, input, want] of cases) {
    writeFileSync(join(dir, `${kind}.json`), JSON.stringify(input));
    const r = gespann(["verify", "prompt", kind, "--input", `${kind}.json`], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(want.endsWith("\n"));
    assert.equal(r.stdout, want, kind);
  }
  assert.notEqual(gespann(["verify", "prompt", "other", "--input", "x.json"], dir).status, 0);
});

test("internal API: dispatch skips a retarget or an automatic run on an author draft even if its webhook was missed", async () => {
  for (const [draft, target, automatic, step] of [
    [false, "develop", 0, "skipped"],
    [true, "main", 1, "skipped"],
    [true, "main", 0, "go"],
  ] as const) {
    const { db, p, run, gh, call } = setup();
    db.updateRun(run, { check_run_id: 31, automatic });
    const jobId = db.enqueue(p, "run", run);
    startJob(db, jobId);
    gh.current = { ...pull(), draft, base: { ...pull().base, ref: target } };
    assert.deepEqual((await call("POST", `/internal/runs/${run}/await-checks`, { jobId })).body, { step });
    assert.equal(db.run_(run)?.status, step === "go" ? "queued" : "cancelled");
  }
});

test("internal API: a CI go decision cannot admit a retargeted PR", async () => {
  const { db, p, run, gh, call } = setup();
  db.updateRun(run, { check_run_id: 31, automatic: 1 });
  const jobId = db.enqueue(p, "run", run);
  startJob(db, jobId);
  gh.current = { ...pull(), base: { ...pull().base, ref: "develop" } };
  assert.deepEqual((await call("POST", `/internal/runs/${run}/ci-decision`, { jobId, protocol: 2 })).body,
    { kind: "skip", reason: "the pull request changed or is outside automatic testing" });
  assert.equal(db.run_(run)?.status, "cancelled");
});


test("tracker-backed GitHub reports show only the issue key and title unless the owner allows details", async () => {
  const { db, u, p, run, config, gh, server, call } = setup();
  const peer = db.upsertUser({ github_id: 2, login: "peer", name: null, avatar: null });
  const repo = { role: "read" as const, repo_id: 1, installation_id: 9, account: "acme", full_name: "acme/shop", private: false, default_branch: "main" };
  db.setRepos(u.id, [repo]);
  db.setRepos(peer.id, [repo]);
  db.createSession("s".repeat(64), u.id);
  db.createSession("p".repeat(64), peer.id);
  const publish = (sid: string) => server.request(`/api/projects/${p}/tracker-policy`, {
    method: "POST", headers: { Cookie: `gs=${sid.repeat(64)}`, "x-gespann": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ linearTeams: ["eng"], jiraProjects: [], confluenceSpaces: [], publishDetails: true }),
  });

  const job = db.enqueue(p, "run", run);
  const judged = judge(JSON.stringify({
    verdict: "PASS", summary: "Private tracker description",
    checks: [{ expect: "Pay", observed: "Private tracker observation", result: "pass", proof: ["a.png"] }], proof: ["a.png"],
  }), () => true);
  db.updateRun(run, {
    check_run_id: 31, status: "done", outcome: "PASS", verdict: JSON.stringify(judged), files: JSON.stringify(["a.png"]),
    tracker_context: JSON.stringify([{ ref: "ENG-12", title: "Checkout" }]),
  });
  const dir = join(config.dataDir, "runs", String(run));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.png"), "image");
  const proof = `/proof/${"0".repeat(32)}/a.png`;
  await call("POST", `/internal/runs/${run}/report`, { jobId: job, judged, files: ["a.png"] });
  assert.match(gh.comments[0] ?? "", /ENG-12.*Checkout/);
  assert.doesNotMatch(JSON.stringify([gh.comments, gh.checks]), /Private tracker|\/proof\//);
  assert.equal((await server.request(proof)).status, 404);
  assert.equal((await server.request(proof, { headers: { Cookie: `gs=${"s".repeat(64)}` } })).status, 200);

  assert.equal((await publish("p")).status, 403);
  assert.equal((await publish("s")).status, 200);
  assert.equal((JSON.parse(db.project(p)!.tracker_policy!) as { linearTeams: string[] }).linearTeams[0], "ENG");
  db.sql.prepare("insert into run_publications (run_id) values (?)").run(run);
  await call("POST", `/internal/runs/${run}/report`, { jobId: job });
  assert.match(gh.checks.at(-1)?.summary ?? "", /Private tracker description/);
  assert.equal((await server.request(proof)).status, 200);
});

test("a private repository's tracker-backed GitHub report includes details and proof by default", async () => {
  const { db, p, run, config, gh, server, call } = setup();
  db.setRepoPrivate(db.project(p)!.repo_id, true);
  const judged = judge(JSON.stringify({
    verdict: "PASS", summary: "The order was exported",
    checks: [{ expect: "Export", observed: "Downloaded a CSV", result: "pass", proof: ["a.png"] }], proof: ["a.png"],
  }), () => true);
  const files = ["a.png", "recording.mp4"];
  db.updateRun(run, {
    check_run_id: 31, status: "done", outcome: "PASS", verdict: JSON.stringify(judged), files: JSON.stringify(files),
    tracker_context: JSON.stringify([{ ref: "ENG-12", title: "Export" }]),
  });
  const dir = join(config.dataDir, "runs", String(run));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.png"), "image");
  assert.equal((await call("POST", `/internal/runs/${run}/report`, { judged, files })).status, 200);
  for (const body of [gh.comments[0], gh.checks[0]?.summary]) {
    assert.match(body ?? "", /The order was exported/);
    assert.match(body ?? "", /Downloaded a CSV/);
    assert.match(body ?? "", /\/proof\/[a-f0-9]+\/a\.png/);
    assert.match(body ?? "", /\/proof\/[a-f0-9]+\/recording\.mp4/);
  }
  assert.equal((await server.request(`/proof/${"0".repeat(32)}/a.png`)).status, 200);
  db.setRepoPrivate(db.project(p)!.repo_id, false);
  assert.equal((await server.request(`/proof/${"0".repeat(32)}/a.png`)).status, 404);
});

test("permanent GitHub errors park a saved publication immediately", async () => {
  for (const [status, message] of [[404, "Not Found"], [410, "Gone"], [403, "This issue is locked"]] as const) {
    const { db, run, gh, call } = setup();
    db.updateRun(run, { check_run_id: 31, status: "done", outcome: "BLOCKED" });
    let calls = 0;
    gh.updateCheck = async () => { calls++; throw new GithubError(status, message); };
    assert.equal((await call("POST", `/internal/runs/${run}/report`, {})).status, 200);
    assert.equal((await call("POST", `/internal/runs/${run}/report`, {})).status, 200);
    assert.equal(calls, 1);
    assert.deepEqual(db.dueRunPublications(), []);
    assert.match(db.publicationError(run) ?? "", new RegExp(String(status)));
  }
});

test("a transient GitHub error stops retrying after twelve attempts", async () => {
  const { db, run, gh, call } = setup();
  db.updateRun(run, { check_run_id: 31, status: "done", outcome: "BLOCKED" });
  gh.updateCheck = async () => { throw new GithubError(502, "Bad Gateway"); };
  for (let attempt = 1; attempt <= 12; attempt++) {
    db.sql.prepare("update run_publications set due = '' where run_id = ?").run(run);
    await call("POST", `/internal/runs/${run}/report`, {});
    assert.equal(db.publicationError(run) !== null, attempt === 12);
  }
  assert.match(db.publicationError(run) ?? "", /12 attempts.*502/);
});

test("a finished run retries GitHub publication that stopped while queued", async (t) => {
  for (const [status, message, attempts] of [[502, "Bad Gateway", 12], [404, "Not Found", 1]] as const) {
    await t.test(`GitHub ${status}`, async () => {
      const { config, db, run, gh } = setup();
      const deps = { config, db, github: () => gh as unknown as Github };
      db.updateRun(run, { check_run_id: 31 });
      db.sql.prepare("insert into run_publications (run_id) values (?)").run(run);
      const update = gh.updateCheck.bind(gh);
      gh.updateCheck = async () => { throw new GithubError(status, message); };
      for (let attempt = 0; attempt < attempts; attempt++) {
        db.sql.prepare("update run_publications set due = '' where run_id = ?").run(run);
        await publishRun(deps, run);
      }
      assert.match(db.publicationError(run) ?? "", new RegExp(String(status)));
      assert.deepEqual(db.dueRunPublications(), []);

      db.updateRun(run, { status: "done", outcome: "BLOCKED" });
      assert.deepEqual(db.dueRunPublications(), [run]);
      assert.equal(db.publicationError(run), null);
      gh.updateCheck = update;
      await publishRun(deps, run);
      assert.equal(gh.checks.at(-1)?.status, "completed");
      assert.equal(gh.checks.at(-1)?.conclusion, "neutral");
    });
  }
});

test("comment recovery starts with the latest GitHub page", async () => {
  const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const pages: number[] = [];
  const request = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/access_tokens")) return Response.json({ token: "fixture", expires_at: "2099-01-01T00:00:00Z" });
    assert.equal(init?.method, "GET", "the published comment must not be posted again");
    assert.deepEqual([...u.searchParams.keys()].sort(), ["page", "per_page"]);
    const page = Number(u.searchParams.get("page"));
    pages.push(page);
    if (page === 8) return Response.json([{ id: 754, body: "final verdict", user: { login: "fixture[bot]" } }]);
    return Response.json([], { headers: { Link: `<${u.origin}${u.pathname}?per_page=100&page=2>; rel="next", <${u.origin}${u.pathname}?per_page=100&page=8>; rel="last"` } });
  }) as typeof fetch;
  const gh = new Github({ appId: "1", slug: "fixture", privateKey, webhookSecret: "w", clientId: "c", clientSecret: "s" }, request);
  assert.equal(await gh.comment(9, "acme/shop", 4, "final verdict", true), 754);
  assert.deepEqual(pages, [1, 8]);
});

test("a CI skip queues its check write only under the worker's job lease", async () => {
  const { config, db, p, run, gh, call } = setup();
  const jobId = db.enqueue(p, "run", run);
  db.updateRun(run, { check_run_id: 31 });
  startJob(db, jobId);
  const writes = () => (db.sql.prepare("select run_id, check_id from run_check_writes").all() as { run_id: number; check_id: number }[]).map((w) => ({ ...w }));
  // Another worker takes the job over while GitHub answers: the stale skip is neither saved nor written.
  gh.otherChecks = async () => {
    db.sql.prepare("update jobs set restarts = restarts + 1 where id = ?").run(jobId);
    return ci({ failed: ["ci"] });
  };
  assert.deepEqual((await call("POST", `/internal/runs/${run}/await-checks`, { jobId })).body, { step: "go" });
  assert.equal(db.run_(run)?.status, "queued");
  assert.deepEqual(writes(), []);
  assert.equal(gh.checks.length, 0);
  // The worker that holds the lease saves the skip itself (as the orchestrator's skip_ci does): the check write comes with it.
  db.sql.prepare("update runs set status = 'done', outcome = 'SKIP', finished = ?, error = ?, ci_failed = ? where id = ? and status = 'queued'")
    .run(new Date().toISOString(), "the PR's other checks failed first (ci); gespann tests once they pass", JSON.stringify(["ci"]), run);
  assert.deepEqual(writes(), [{ run_id: run, check_id: 31 }]);
  await drainRunPublications({ config, db, github: () => gh as unknown as Github });
  assert.equal(gh.checks.at(-1)?.conclusion, "skipped");
  assert.deepEqual(writes(), []);
});

test("a legacy CI response cannot defer a job adopted while GitHub answered", async () => {
  const { db, p, run, gh, call } = setup();
  const jobId = db.enqueue(p, "run", run);
  startJob(db, jobId);
  gh.otherChecks = async () => {
    db.sql.prepare("update jobs set restarts = restarts + 1 where id = ?").run(jobId);
    return ci({ pending: ["ci"] });
  };
  const result = await call("POST", `/internal/runs/${run}/await-checks`, { jobId });
  assert.deepEqual(result.body, { step: "go" });
  assert.equal(db.job(jobId)?.status, "running");
  assert.equal(db.job(jobId)?.not_before, null);
});

test("internal credentials are split by purpose and legacy retirement is explicit during upgrade", async () => {
  const control = "c".repeat(40);
  const checkout = "x".repeat(40);
  for (const legacy of [false, true]) {
    const t = setup({ env: {
      GESPANN_CONTROL_TOKEN: control, GESPANN_CHECKOUT_TOKEN: checkout, GESPANN_ALLOW_LEGACY_INTERNAL_TOKEN: legacy ? "1" : "0",
    } });
    t.db.sql.exec("alter table jobs add column owner text");
    const job = t.db.enqueue(t.p, "run", t.run);
    t.db.sql.prepare("update jobs set owner='fixture', status='running', heartbeat=? where id=?").run(new Date().toISOString(), job);
    const status = async (token: string, path: string, method = "GET", assignment = job) => {
      const payload = Buffer.from(JSON.stringify([["job", assignment, "fixture", 0], Math.floor(Date.now()/1000)+30, method, path])).toString("base64url");
      const tag = createHmac("sha256", SECRET).update(`gespann-request-v1:${token}:${payload}`).digest("hex");
      return (await t.server.request(path, { method, headers: { Authorization: `Bearer ${token}`, "x-gespann-assignment": `${payload}.${tag}` } })).status;
    };
    const pull = `/internal/runs/${t.run}/pull`;
    const git = `/internal/projects/${t.p}/git-token`;
    assert.equal(await status(control, pull, "GET", job+1), 403);
    assert.equal(await status(checkout, git, "POST", job+1), 403);
    assert.equal(await status(control, pull), 200);
    assert.equal(await status(checkout, pull), 401);
    assert.equal(await status(checkout, git, "POST"), 200);
    assert.equal(await status(control, git, "POST"), 401);
    assert.equal(await status(control, git.replace("git-token", "%67it-token"), "POST"), 401);
    assert.equal(await status(internalToken(SECRET), pull), legacy ? 200 : 401);
    assert.equal(await status(internalToken(SECRET), git, "POST"), legacy ? 200 : 401);
    t.db.sql.close();
  }
});

test("a worker's proof may bind the request body: old 4-element proofs still pass, a 5th element must match the body", async () => {
  const control = "c".repeat(40);
  const checkout = "x".repeat(40);
  const t = setup({ env: { GESPANN_CONTROL_TOKEN: control, GESPANN_CHECKOUT_TOKEN: checkout, GESPANN_ALLOW_LEGACY_INTERNAL_TOKEN: "0" } });
  t.db.sql.exec("alter table jobs add column owner text");
  const job = t.db.enqueue(t.p, "run", t.run);
  t.db.sql.prepare("update jobs set owner='fixture', status='running', heartbeat=? where id=?").run(new Date().toISOString(), job);
  t.db.updateRun(t.run, { check_run_id: 8, status: "running" });
  const path = `/internal/runs/${t.run}/check`;
  const send = async (signed: unknown[], body: string) => {
    const payload = Buffer.from(JSON.stringify([["job", job, "fixture", 0], Math.floor(Date.now() / 1000) + 30, "POST", path, ...signed])).toString("base64url");
    const tag = createHmac("sha256", SECRET).update(`gespann-request-v1:${control}:${payload}`).digest("hex");
    const headers = { ...HOST, Authorization: `Bearer ${control}`, "x-gespann-assignment": `${payload}.${tag}`, "Content-Type": "application/json" };
    return (await t.server.request(path, { method: "POST", headers, body })).status;
  };
  const body = JSON.stringify({ title: "Testing", summary: "the tester is working" });
  assert.equal(await send([], body), 200, "an older worker's proof without the body hash");
  assert.equal(await send([bodyHash(body)], body), 200, "the body the proof names");
  assert.equal(t.gh.checks.at(-1)?.title, "Testing", "the route still reads the body the check hashed");
  assert.equal(await send([bodyHash(body)], JSON.stringify({ title: "Other", summary: "x" })), 403, "another body under a seen proof");
  assert.equal(await send([bodyHash(body).toUpperCase()], body), 403, "the hash is lowercase hex");
  assert.equal(await send([bodyHash(body), "extra"], body), 403, "six elements");
  assert.equal(bodyHash(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(workerAssignment(undefined, SECRET, control, "GET", path), null);
  t.db.sql.close();
});

test("an internal run request cannot use another run's job ID", async () => {
  const t = setup();
  const other = t.db.createRun({ project_id: t.p, pr: 5, title: "other", head: "1".repeat(40), base: "2".repeat(40), base_ref: "main", token: "3".repeat(32) });
  const jobId = t.db.enqueue(t.p, "run", other);
  for (const route of ["await-checks", "report"]) {
    const response = await t.call("POST", `/internal/runs/${t.run}/${route}`, { jobId });
    assert.equal(response.status, 404);
  }
  t.db.sql.close();
});

test("an old worker's stored evidence uses the owning project's current secret at publication", async () => {
  const { db, p, run, config, gh, call, server } = setup();
  const value = "synthetic opaque project credential";
  db.setAccessKey(p, "TEST_SERVICE", seal(config.sessionSecret, value), "test");
  db.updateRun(run, { check_run_id: 8, status: "running", error: value });
  await call("POST", `/internal/runs/${run}/check`, { title: value, summary: value });
  assert.ok(gh.checks.length);
  assert.doesNotMatch(JSON.stringify(gh.checks), /synthetic opaque/);
  const dir = join(config.dataDir, "runs", String(run));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "verdict.json"), JSON.stringify({ summary: value, verdict: "PASS" }));
  db.updateRun(run, { files: JSON.stringify(["verdict.json", "private.png"]) });
  const proof = `/proof/${"0".repeat(32)}`;
  const u = db.user(db.project(p)!.owner_id)!;
  db.setRepos(u.id, [{ role: "read", repo_id: 1, installation_id: 9, account: "acme", full_name: "acme/shop", private: true, default_branch: "main" }]);
  db.createSession("s".repeat(64), u.id);
  const text = await (await server.request(`${proof}/verdict.json`, { headers: { Cookie: `gs=${"s".repeat(64)}` } })).json();
  assert.equal(text.verdict, "PASS");
  assert.match(text.summary, /redacted run credential/);
  assert.equal((await server.request(`${proof}/private.png`)).status, 404);
});

test("text files behind a proof link need a viewer who can read the project; only embedded media are public", async () => {
  const { db, u, run, config, server } = setup();
  const judged = judge(JSON.stringify({
    verdict: "PASS", summary: "Works",
    checks: [{ expect: "Pay", observed: "Paid", result: "pass", proof: ["a.png", "pay.log"] }], proof: ["a.png", "notes.txt"],
  }), () => true);
  const text = ["verdict.json", "progress.jsonl", "pay.log", "notes.txt", "recipe-patch.diff"];
  db.updateRun(run, { status: "done", outcome: "PASS", verdict: JSON.stringify(judged), files: JSON.stringify(["a.png", ...text]) });
  const dir = join(config.dataDir, "runs", String(run));
  mkdirSync(dir, { recursive: true });
  for (const f of ["a.png", ...text]) writeFileSync(join(dir, f), f.endsWith(".json") ? "{}" : "line");
  const proof = `/proof/${"0".repeat(32)}`;
  assert.equal((await server.request(`${proof}/a.png`)).status, 200, "the screenshot the comment embeds");
  for (const f of text) assert.equal((await server.request(`${proof}/${f}`)).status, 404, `${f} without a session`);
  const stranger = db.upsertUser({ github_id: 2, login: "eve", name: null, avatar: null });
  db.createSession("e".repeat(64), stranger.id);
  for (const f of text) assert.equal((await server.request(`${proof}/${f}`, { headers: { Cookie: `gs=${"e".repeat(64)}` } })).status, 404, `${f} for someone who cannot read the project`);
  db.setRepos(u.id, [{ role: "read", repo_id: 1, installation_id: 9, account: "acme", full_name: "acme/shop", private: true, default_branch: "main" }]);
  db.createSession("s".repeat(64), u.id);
  for (const f of text) {
    const res = await server.request(`${proof}/${f}`, { headers: { Cookie: `gs=${"s".repeat(64)}` } });
    assert.equal(res.status, 200, `${f} for the project's owner`);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
  }
});

test("the proof link serves what the PR comment links without a session, as GitHub and Safari on iOS fetch it", async () => {
  const { db, p, run, config, server } = setup();
  const judged = judge(JSON.stringify({
    verdict: "PASS", summary: "Works",
    checks: [{ expect: "Pay", observed: "Paid", result: "pass", proof: ["a.png"] }], proof: ["a.png"],
  }), () => true);
  // The before picture from the base branch shows in the PR comment next to the PR's own.
  judged.verdict!.checks[0]!.before = { observed: "No pay button", proof: ["base-a.png"] };
  const open = ["change.mp4", "recording.mp4", "change-flag-off.mp4", "change-flag-on.mp4", "change.gif", "change.size-phone-s.mp4", "recording.size-phone-s.mp4", "a.png", "a.size-phone-s.png", "base-a.png", "base-a.size-phone-s.png"];
  const gated = ["b.png", "b.size-phone-s.png", "tester.mp4", "tester.size-phone-s.mp4"];
  db.updateRun(run, { status: "done", outcome: "PASS", verdict: JSON.stringify(judged), files: JSON.stringify([...open, ...gated]) });
  const dir = join(config.dataDir, "runs", String(run));
  mkdirSync(dir, { recursive: true });
  for (const f of [...open, ...gated]) writeFileSync(join(dir, f), "0123456789");
  const proof = `/proof/${"0".repeat(32)}`;
  for (const f of open) assert.equal((await server.request(`${proof}/${f}`)).status, 200, f);
  for (const f of gated) assert.equal((await server.request(`${proof}/${f}`)).status, 404, f);
  // AVFoundation's first request asks for two bytes; a 200 with the whole file makes it give up.
  const probe = await server.request(`${proof}/change.mp4`, { headers: { Range: "bytes=0-1" } });
  assert.equal(probe.status, 206);
  assert.equal(probe.headers.get("content-type"), "video/mp4");
  assert.equal(probe.headers.get("content-range"), "bytes 0-1/10");
  assert.equal(probe.headers.get("accept-ranges"), "bytes");
  assert.equal(probe.headers.get("cache-control"), "private, no-cache");
  assert.ok(probe.headers.get("etag"));
  assert.ok(probe.headers.get("last-modified"));
  assert.equal(await probe.text(), "01");
  const head = await server.request(`${proof}/change.mp4`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "10");
  // A run whose tracker details stay private keeps every file behind sign-in, videos included.
  db.setRepoPrivate(db.project(p)!.repo_id, false);
  db.updateRun(run, { tracker_context: JSON.stringify([{ ref: "ENG-12", title: "Checkout" }]) });
  for (const f of [...open, ...gated]) assert.equal((await server.request(`${proof}/${f}`)).status, 404, f);
});

for (const masked of [false, true]) test(`published proof links survive ${masked ? "removing" : "adding"} a matching project key`, async (t) => {
  const { db, p, run, config, gh, server, call } = setup();
  t.after(() => { db.sql.close(); rmSync(config.dataDir, { recursive: true, force: true }); });
  const add = () => db.setAccessKey(p, "TEST_SERVICE", seal(config.sessionSecret, "new-welcome"), "test");
  if (masked) add();
  const images = ["new-welcome.png", "base-new-welcome.png", "new-welcome-on.png"];
  const other = "private-new-welcome.png";
  const judged = judge(JSON.stringify({
    verdict: "PASS", summary: "Welcome works",
    checks: images.map((image, i) => ({ expect: `State ${i}`, observed: `Saw ${i}`, result: "pass", proof: [image] })),
    proof: images,
  }), () => true);
  const files = [...images, other];
  db.updateRun(run, { check_run_id: 31, status: "done", outcome: "PASS", verdict: JSON.stringify(judged), files: JSON.stringify(files) });
  const dir = join(config.dataDir, "runs", String(run));
  mkdirSync(dir, { recursive: true });
  for (const [i, name] of files.entries()) writeFileSync(join(dir, name), `picture ${i}`);
  assert.equal((await call("POST", `/internal/runs/${run}/report`, {})).status, 200);
  const proof = `/proof/${"0".repeat(32)}/`;
  const published = images.map(db.evidence(run));
  assert.equal(new Set(published).size, images.length);
  for (const body of [gh.comments[0], gh.checks[0]?.summary]) {
    for (const file of published) assert.ok(body?.includes(proof + file));
    if (masked) assert.doesNotMatch(body!, /new-welcome/);
  }
  if (masked) {
    for (const alias of published) assert.match(alias, /^proof-[0-9a-f]{24}\.png$/);
    for (const image of images) assert.equal((await server.request(proof + image)).status, 404, "never published under its original name");
    db.deleteAccessKey(p, "TEST_SERVICE");
  } else add();
  const current = db.evidence(run);
  db.republishRun(run);
  assert.equal((await call("POST", `/internal/runs/${run}/report`, {})).status, 200);
  assert.equal(gh.checks.length, 2);
  if (!masked) assert.doesNotMatch(gh.checks[1]!.summary!, /new-welcome/);
  for (const [i, image] of images.entries()) {
    assert.notEqual(published[i], current(image));
    for (const file of [published[i], current(image)]) {
      const res = await server.request(proof + file);
      assert.equal(res.status, 200);
      assert.equal(await res.text(), `picture ${i}`);
    }
  }
  for (const file of [other, current(other)]) assert.equal((await server.request(proof + file)).status, 404);
  db.setRepoPrivate(db.project(p)!.repo_id, false);
  db.updateRun(run, { tracker_context: JSON.stringify([{ ref: "ENG-12", title: "Checkout" }]) });
  for (const file of published) assert.equal((await server.request(proof + file)).status, 404);
});

test("a rejected GitHub report does not grant access to an old media path", async (t) => {
  const { db, p, run, config, gh, server, call } = setup();
  t.after(() => { db.sql.close(); rmSync(config.dataDir, { recursive: true, force: true }); });
  const file = "unpublished-image.png";
  const judged = judge(JSON.stringify({
    verdict: "PASS", summary: "Works",
    checks: [{ expect: "Pay", observed: "Paid", result: "pass", proof: [file] }], proof: [file],
  }), () => true);
  db.updateRun(run, { check_run_id: 31, status: "done", outcome: "PASS", verdict: JSON.stringify(judged), files: JSON.stringify([file]) });
  const dir = join(config.dataDir, "runs", String(run));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), "image");
  gh.updateCheck = async () => { throw new GithubError(404, "Not Found"); };
  await call("POST", `/internal/runs/${run}/report`, {});
  assert.match(db.publicationError(run) ?? "", /404/);
  db.setAccessKey(p, "TEST_SERVICE", seal(config.sessionSecret, "unpublished-image"), "test");
  const proof = `/proof/${"0".repeat(32)}/`;
  assert.equal((await server.request(proof + file)).status, 404);
  assert.equal((await server.request(proof + db.evidence(run)(file))).status, 200);
});

test("old proof names containing an issued value have a stable downloadable alias", async () => {
  const { db, u, p, run, config, server } = setup();
  db.setRepos(u.id, [{ role: "read", repo_id: 1, installation_id: 9, account: "acme", full_name: "acme/shop", private: true, default_branch: "main" }]);
  db.createSession("s".repeat(64), u.id);
  const signedIn = { headers: { Cookie: `gs=${"s".repeat(64)}` } };
  const value = "synthetic-filename-value";
  const file = value + ".json";
  db.setAccessKey(p, "TEST_SERVICE", seal(config.sessionSecret, value), "test");
  db.updateRun(run, { files: JSON.stringify([file]) });
  const dir = join(config.dataDir, "runs", String(run));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), JSON.stringify({ summary: value }));
  const alias = db.evidence(run)(file);
  assert.match(alias, /^proof-[0-9a-f]{24}\.json$/);
  const proof = `/proof/${"0".repeat(32)}`;
  assert.equal((await server.request(`${proof}/${file}`, signedIn)).status, 404);
  assert.equal((await server.request(`${proof}/${alias}`)).status, 404, "a text file needs a signed-in viewer");
  const answer = await server.request(`${proof}/${alias}`, signedIn);
  assert.equal(answer.status, 200);
  assert.doesNotMatch(await answer.text(), /synthetic-filename-value/);
});

test("provisioning scoped keys leaves a running legacy worker connected until retirement", async () => {
  const credentials = { GESPANN_CONTROL_TOKEN: "control-".repeat(5), GESPANN_CHECKOUT_TOKEN: "checkout-".repeat(5) };
  const t = setup({ env: credentials });
  assert.equal((await t.call("GET", `/internal/runs/${t.run}/pull`)).status, 200);
  assert.throws(() => loadConfig({ SESSION_SECRET: SECRET, GESPANN_ALLOW_LEGACY_INTERNAL_TOKEN: "0" }), /Keep both scoped/);
});

test("evidence-only refresh edits the PR comment without mutating the gate or regressing on transient errors", async () => {
  const { db, p, run, gh, call } = setup();
  db.updateProject(p, { gate: 1 });
  db.setHold(p, 4, { held: 1 });
  gh.current = pull({ draft: true, labels: [{ name: "gespann" }] });
  let draftCalls = 0;
  gh.setDraft = async () => { draftCalls++; };
  const updatedComments: { id: number; body: string }[] = [];
  gh.updateComment = async (_i?: number, _r?: string, id?: number, body?: string) => {
    updatedComments.push({ id: id ?? 0, body: body ?? "" });
  };
  const initialVerdict = judge(JSON.stringify({
    verdict: "PASS",
    summary: "Heading updated",
    checks: [{ expect: "Heading reads New", observed: "Reads New", result: "pass", focus: true, compare: true, proof: ["after.png"] }],
    proof: ["after.png"],
  }), () => true);
  db.updateRun(run, { check_run_id: 31, status: "done", outcome: "PASS", verdict: JSON.stringify(initialVerdict), files: JSON.stringify(["after.png", "verdict.json"]) });
  assert.equal((await call("POST", `/internal/runs/${run}/report`, {})).status, 200);
  assert.equal(gh.checks.at(-1)?.status, "completed");
  assert.equal(gh.checks.at(-1)?.conclusion, "success");
  assert.equal(draftCalls, 1, "initial PASS releases the draft gate");
  assert.equal(gh.comments.length, 1);
  assert.doesNotMatch(gh.comments[0]!, /base-before\.png/);
  gh.current = pull({ draft: false, labels: [{ name: "gespann" }] });

  // Attach optional before picture and queue an evidence-only publication refresh (as the orchestrator does).
  const withBefore = structuredClone(initialVerdict);
  withBefore.verdict!.checks[0]!.before = { observed: "Reads Old", proof: ["base-before.png"] };
  db.updateRun(run, { verdict: JSON.stringify(withBefore), files: JSON.stringify(["after.png", "verdict.json", "base-before.png"]) });
  db.sql.prepare("insert into run_publications (run_id, revision, evidence_only) values (?, 1, 1)").run(run);

  // Transient PR read error during evidence-only refresh must NOT reopen the green check to in_progress.
  const origPull = gh.pull.bind(gh);
  gh.pull = async () => { throw new GithubError(502, "Bad Gateway"); };
  const checksBeforeTransient = gh.checks.length;
  assert.equal((await call("POST", `/internal/runs/${run}/report`, {})).status, 200);
  assert.equal(gh.checks.length, checksBeforeTransient, "must not regress completed green check to in_progress");
  gh.pull = origPull;

  // Retry succeeds: edits the existing comment in place without re-mutating draft.
  db.sql.prepare("update run_publications set due = '' where run_id = ?").run(run);
  assert.equal((await call("POST", `/internal/runs/${run}/report`, {})).status, 200);
  assert.equal(gh.checks.at(-1)?.status, "completed");
  assert.equal(gh.checks.at(-1)?.conclusion, "success");
  assert.equal(gh.checks.length, checksBeforeTransient);
  assert.equal(gh.comments.length, 1, "does not post a second PR comment");
  assert.equal(updatedComments.length, 1, "edits the existing PR comment in place");
  assert.equal(updatedComments[0]!.id, 77);
  assert.match(updatedComments[0]!.body, /base-before\.png/);
  assert.equal(draftCalls, 1, "evidence-only refresh does not mutate draft state");
  assert.equal(db.hasPendingRunPublication(run), false);

  // If the PR head moved or the PR closed before a late evidence-only refresh, it must NOT overwrite or neutralize.
  for (const current of [
    pull({ draft: false, labels: [{ name: "gespann" }], head: { sha: "b".repeat(40), ref: "feat", repo: { full_name: "acme/shop" } } }),
    pull({ state: "closed", draft: false, labels: [{ name: "gespann" }] }),
  ]) {
    gh.current = current;
    db.sql.prepare("insert into run_publications (run_id, revision, evidence_only) values (?, 1, 1)").run(run);
    const checksBeforeMove = gh.checks.length;
    assert.equal((await call("POST", `/internal/runs/${run}/report`, {})).status, 200);
    assert.equal(db.hasPendingRunPublication(run), false);
    assert.equal(gh.checks.length, checksBeforeMove, "must not reissue or neutralize already-published check");
    assert.equal(updatedComments.length, 1, "must not overwrite comment after head moved or PR closed");
  }
});
