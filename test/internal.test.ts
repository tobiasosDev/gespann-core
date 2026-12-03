import { seal } from "../src/server/openrouter.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import type { ModuleJobEnd, ServerModule } from "../src/server/extension.ts";
import { GithubError, type Github, type LinkedIssue, type PullRequest } from "../src/server/github.ts";
import { hostSizeFor, internalToken, type OrchestratorState, unservedBy } from "../src/server/internal.ts";
import { endJob, startJob } from "./jobs.ts";
import { issuesText } from "../src/server/jobs.ts";
import { repairPrompt, setupPrompt, suggestPrompt, testerPrompt } from "../src/verify/prompt.ts";
import { parseRecipe, recipeLine } from "../src/verify/recipe.ts";
import { judge } from "../src/verify/verdict.ts";

const SECRET = "internal-test-secret";
const HOST = { Host: "localhost:3000" };
const AUTH = { ...HOST, Authorization: `Bearer ${internalToken(SECRET)}` };

function pull(over: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 4,
    node_id: "PR_4",
    title: "Add checkout",
    body: "Fixes #2",
    draft: false,
    state: "open",
    merged: false,
    head: { sha: "a".repeat(40), ref: "f", repo: { full_name: "acme/shop" } },
    base: { sha: "b".repeat(40), ref: "main", repo: { full_name: "acme/shop", id: 1 } },
    labels: [],
    html_url: "",
    ...over,
  };
}

/** Records what the internal API asks of GitHub. */
class FakeGithub {
  current: PullRequest | null = pull();
  issues: LinkedIssue[] | Error = [{ ref: "#2", title: "Checkout", body: "Users pay.", url: "https://github.com/acme/shop/issues/2" }];
  checks: { id: number; status: string; conclusion?: string; title?: string; summary?: string }[] = [];
  comments: string[] = [];
  tokens: [number, number][] = [];
  revoked: string[] = [];
  other = { pending: [] as string[], failed: [] as string[], passed: ["ci"], statuses: true };
  async otherChecks() {
    return this.other;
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
    [new GithubError(403, "fixture rate limit", undefined, true), 502],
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
  assert.deepEqual(ctx, { prText: "# Add checkout\n\nFixes #2\n", issues: gh.issues, issuesMd: issuesText(gh.issues as LinkedIssue[]), references: [], unread: null });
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

test("internal API: await-checks lets a green PR go, puts a running CI back into the queue, and skips a red one", async () => {
  const { db, p, run, gh, call } = setup();
  const job = () => {
    const id = db.enqueue(p, "run", run);
    startJob(db, id);
    return id;
  };
  const go = job();
  assert.deepEqual((await call("POST", `/internal/runs/${run}/await-checks`, { jobId: go })).body, { step: "go" });
  gh.other = { pending: ["ci"], failed: [], passed: [], statuses: true };
  const later = job();
  assert.deepEqual((await call("POST", `/internal/runs/${run}/await-checks`, { jobId: later })).body, { step: "later" });
  const deferred = db.job(later);
  assert.equal(deferred?.status, "queued");
  assert.ok(deferred?.not_before, "back in the queue until its CI may have finished");
  gh.other = { pending: [], failed: ["ci"], passed: [], statuses: true };
  const red = job();
  assert.deepEqual((await call("POST", `/internal/runs/${run}/await-checks`, { jobId: red })).body, { step: "skipped" });
  assert.equal(db.run_(run)?.outcome, "SKIP");
  assert.equal((await call("POST", `/internal/runs/${run}/await-checks`, { jobId: 999 })).status, 404);
});

test("internal API: report completes the check and comments from the run as the database has it; log lines go to the job", async () => {
  const { db, p, run, gh, call } = setup();
  const job = db.enqueue(p, "run", run);
  db.updateRun(run, { check_run_id: 31 });
  const judged = judge(JSON.stringify({ verdict: "PASS", summary: "Checkout works.", checks: [{ expect: "Pay", observed: "Paid", result: "pass", proof: ["a.png"] }], proof: ["a.png"] }), () => true);
  db.updateRun(run, { status: "done", outcome: "PASS", verdict: JSON.stringify(judged), files: JSON.stringify(["a.png"]) });
  assert.deepEqual((await call("POST", `/internal/runs/${run}/report`, { jobId: job, judged, files: ["a.png"] })).body, {});
  assert.equal(gh.checks.length, 1);
  assert.equal(gh.checks[0]?.conclusion, "success");
  assert.equal(gh.checks[0]?.title, "Passed: 1 check", "the check's title says the same as the comment's");
  assert.equal(gh.comments.length, 1);
  assert.equal(db.run_(run)?.comment_id, 77);

  // A newer push: no comment, and the job log says why.
  gh.current = pull({ head: { sha: "c".repeat(40), ref: "f", repo: { full_name: "acme/shop" } } });
  await call("POST", `/internal/runs/${run}/report`, { jobId: job, judged, files: ["a.png"] });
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
  const row = () => ({ ...(db.sql.prepare("select job_cap, job_priority from users where id = ?").get(owner) as object) });
  db.publishJobCaps(() => 2, () => 1);
  assert.deepEqual(row(), { job_cap: 2, job_priority: 1 });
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

test("the server module's caps go into users.job_cap for the orchestrator", () => {
  const { db, u } = setup();
  const other = db.upsertUser({ github_id: 2, login: "eve", name: null, avatar: null });
  db.publishJobCaps((owner) => (owner.login === "tobi" ? 2 : null));
  const cap = (id: number) => (db.sql.prepare("select job_cap from users where id = ?").get(id) as { job_cap: number | null }).job_cap;
  assert.deepEqual([cap(u.id), cap(other.id)], [2, null]);
  db.publishJobCaps(() => null);
  assert.equal(cap(u.id), null);
});

test("host size from settings.orchestrator, Codex sign-in only while the orchestrator beats", async () => {
  const { db, u, server } = setup();
  db.createSession("s".repeat(64), u.id);
  const h = { Cookie: `gs=${"s".repeat(64)}`, "x-gespann": "1" };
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

test("tracker-backed GitHub reports show only the issue key and title unless the owner allows details", async () => {
  const { db, u, p, run, config, gh, server, call } = setup();
  const peer = db.upsertUser({ github_id: 2, login: "peer", name: null, avatar: null });
  const repo = { repo_id: 1, installation_id: 9, account: "acme", full_name: "acme/shop", private: false, default_branch: "main" };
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
  await call("POST", `/internal/runs/${run}/report`, { jobId: job, judged, files: ["a.png"] });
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
  const text = await (await server.request(`${proof}/verdict.json`)).json();
  assert.equal(text.verdict, "PASS");
  assert.match(text.summary, /redacted run credential/);
  assert.equal((await server.request(`${proof}/private.png`)).status, 404);
});

test("old proof names containing an issued value have a stable downloadable alias", async () => {
  const { db, p, run, config, server } = setup();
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
  assert.equal((await server.request(`${proof}/${file}`)).status, 404);
  const answer = await server.request(`${proof}/${alias}`);
  assert.equal(answer.status, 200);
  assert.doesNotMatch(await answer.text(), /synthetic-filename-value/);
});

test("provisioning scoped keys leaves a running legacy worker connected until retirement", async () => {
  const credentials = { GESPANN_CONTROL_TOKEN: "control-".repeat(5), GESPANN_CHECKOUT_TOKEN: "checkout-".repeat(5) };
  const t = setup({ env: credentials });
  assert.equal((await t.call("GET", `/internal/runs/${t.run}/pull`)).status, 200);
  assert.throws(() => loadConfig({ SESSION_SECRET: SECRET, GESPANN_ALLOW_LEGACY_INTERNAL_TOKEN: "0" }), /Keep both scoped/);
});
