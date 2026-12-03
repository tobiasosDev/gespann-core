import { drainRunPublications, publishRun } from "../src/server/jobs.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import type { ModuleJobEnd, ServerModule } from "../src/server/extension.ts";
import { Github, GithubError, type LinkedIssue, type PullRequest } from "../src/server/github.ts";
import { hostSizeFor, internalToken, type OrchestratorState, unservedBy } from "../src/server/internal.ts";
import { endJob, startJob } from "./jobs.ts";
import { issuesText } from "../src/server/jobs.ts";
import { repairPrompt, setupPrompt, suggestPrompt, testerPrompt } from "../src/verify/prompt.ts";
import { parseRecipe, recipeLine } from "../src/verify/recipe.ts";
import { judge } from "../src/verify/verdict.ts";

const SECRET = "internal-test-secret";
const AUTH = { Authorization: `Bearer ${internalToken(SECRET)}` };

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
    base: { sha: "b".repeat(40), ref: "main", repo: { full_name: "acme/shop" } },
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
  tokens: [number, boolean][] = [];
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
  async installationToken(installationId: number, readOnly = false) {
    this.tokens.push([installationId, readOnly]);
    return "ghs_token";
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
  assert.equal((await server.request(`/internal/runs/${run}/pull`)).status, 401);
  assert.equal((await server.request(`/internal/runs/${run}/pull`, { headers: { Authorization: `Bearer ${internalToken("other")}` } })).status, 401);
  assert.equal((await server.request(`/internal/jobs/1/admit`, { method: "POST", headers: { Authorization: internalToken(SECRET) } })).status, 401, "the Bearer prefix is part of it");
  assert.equal((await server.request(`/internal/runs/${run}/pull`, { headers: AUTH })).status, 200);
  assert.equal(internalToken("s"), createHash("sha256").update("gespann-internal:s").digest("hex"));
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
  assert.deepEqual(gh.tokens, [[9, true]], "read-only");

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

test("internal API: CI returns a decision without changing the job or verdict", async () => {
  const { db, p, run, gh, call } = setup();
  const jobId = db.enqueue(p, "run", run);
  startJob(db, jobId);
  db.updateRun(run, { check_run_id: 31 });
  const path = `/internal/runs/${run}/ci-decision`;
  assert.deepEqual((await call("POST", path, { jobId })).body, { kind: "go" });
  gh.other = { pending: ["ci"], failed: [], passed: [], statuses: true };
  assert.deepEqual((await call("POST", path, { jobId })).body, { kind: "wait", ms: 10000, line: "waiting for the PR's other checks: ci" });
  assert.equal(gh.checks.at(-1)?.title, "Waiting for the other checks");
  assert.match(gh.checks.at(-1)?.summary ?? "", /Waiting for the PR's other checks: ci/);
  gh.other = { pending: [], failed: ["ci"], passed: [], statuses: true };
  assert.deepEqual((await call("POST", path, { jobId })).body, { kind: "skip", reason: "the PR's other checks failed first (ci); gespann tests once they pass" });
  assert.equal(db.job(jobId)?.status, "running");
  assert.equal(db.job(jobId)?.not_before, null);
  assert.equal(db.run_(run)?.outcome, null);
  assert.equal((await call("POST", path, { jobId: 999 })).status, 404);
});

test("internal API: report publishes the saved verdict once", async () => {
  const { db, p, run, gh, call } = setup();
  const job = db.enqueue(p, "run", run);
  db.updateRun(run, { check_run_id: 31 });
  const judged = judge(JSON.stringify({ verdict: "PASS", summary: "Checkout works.", checks: [{ expect: "Pay", observed: "Paid", result: "pass", proof: ["a.png"] }], proof: ["a.png"] }), () => true);
  db.updateRun(run, { status: "done", outcome: "PASS", verdict: JSON.stringify(judged), files: JSON.stringify(["a.png"]) });
  assert.deepEqual((await call("POST", `/internal/runs/${run}/report`, { jobId: job, judged, files: ["a.png"] })).body, {});
  assert.equal(gh.checks.length, 1);
  assert.equal(gh.checks[0]?.conclusion, "success");
  assert.match(gh.checks[0]?.title ?? "", /^PASS: Checkout works\./);
  assert.equal(gh.comments.length, 1);
  assert.equal(db.run_(run)?.comment_id, 77);

  // A newer push: no comment, and the job log says why.
  gh.current = pull({ head: { sha: "c".repeat(40), ref: "f", repo: { full_name: "acme/shop" } } });
  await call("POST", `/internal/runs/${run}/report`, { jobId: job, judged, files: ["a.png"] });
  assert.equal(gh.comments.length, 1);
  assert.equal(gh.checks.length, 1, "a repeated report does not publish the verdict again");
});

test("a superseded run with the same head never creates a check after its replacement", async () => {
  const { config, db, p, run, gh, call } = setup();
  const old = db.run_(run)!;
  const { run: replacement } = db.queueRun({ ...old, fork: !!old.fork, base_ref: "release", token: "new" });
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
  assert.match(gh.checks.at(-1)?.title ?? "", /sandbox not ready/);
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
  let answer: () => string | null = () => null;
  const module: ServerModule = { name: "billing", admit: () => answer(), jobEnded: (e) => void ends.push(e) };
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
  endJob(db, job, "done");
  await call("POST", `/internal/jobs/${job}/ended`);
  await call("POST", `/internal/jobs/${job}/ended`);
  assert.equal(ends.length, 1);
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

test("internal API: an older worker can still wait for CI and skip a run", async () => {
  const { db, p, run, gh, call } = setup();
  const jobId = db.enqueue(p, "run", run);
  db.updateRun(run, { check_run_id: 31 });
  startJob(db, jobId);
  const path = `/internal/runs/${run}/await-checks`;
  assert.deepEqual((await call("POST", path, { jobId })).body, { step: "go" });
  gh.other = { pending: ["ci"], failed: [], passed: [], statuses: true };
  assert.deepEqual((await call("POST", path, { jobId })).body, { step: "later" });
  assert.equal(db.job(jobId)?.status, "queued");
  assert.ok(db.job(jobId)?.not_before);
  assert.equal(gh.checks.at(-1)?.title, "Waiting for the other checks");

  startJob(db, jobId);
  gh.other = { pending: [], failed: ["ci"], passed: [], statuses: true };
  assert.deepEqual((await call("POST", path, { jobId })).body, { step: "skipped" });
  assert.equal(db.run_(run)?.outcome, "SKIP");
  assert.equal(gh.checks.at(-1)?.conclusion, "skipped");
});

test("a legacy CI response cannot defer a job adopted while GitHub answered", async () => {
  const { db, p, run, gh, call } = setup();
  const jobId = db.enqueue(p, "run", run);
  startJob(db, jobId);
  gh.otherChecks = async () => {
    db.sql.prepare("update jobs set restarts = restarts + 1 where id = ?").run(jobId);
    return { pending: ["ci"], failed: [], passed: [], statuses: true };
  };
  const result = await call("POST", `/internal/runs/${run}/await-checks`, { jobId });
  assert.deepEqual(result.body, { step: "go" });
  assert.equal(db.job(jobId)?.status, "running");
  assert.equal(db.job(jobId)?.not_before, null);
});
