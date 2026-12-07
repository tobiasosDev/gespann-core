import { recoverCiSkippedRuns } from "../src/server/app.ts";
import { internalToken } from "../src/server/internal.ts";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type GithubApp, loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import { neutralizeObsoleteCheck, runComment } from "../src/server/gate.ts";
import { type CheckRun, Github, GithubError, GithubRateLimited, type OtherChecks, otherChecks, type PullRequest } from "../src/server/github.ts";
import { awaitChecks, CHECK_WRITE_GIVE_UP_MS, CI_GRACE_MS, CI_MAX_WAIT_MS, CI_POLL_MS, ciStep, drainRunPublications, pendingCheck, report } from "../src/server/jobs.ts";
import { judge } from "../src/verify/verdict.ts";
import { startJob } from "./jobs.ts";

const run = (name: string, status: string, conclusion: string | null = null, slug = "github-actions"): CheckRun => ({ name, status, conclusion, app: { slug } });

test("other checks: gespann's own check never counts; check runs and commit statuses sort into pending, failed and passed", () => {
  const c = otherChecks(
    [run("gespann/verify", "in_progress"), run("old name", "queued", null, "gespann-app"), run("check", "completed", "success"), run("lint", "in_progress"), run("e2e", "completed", "timed_out"), run("docs", "completed", "skipped")],
    [
      { context: "buildkite/acme/checks", state: "pending" },
      { context: "buildkite/acme/smoke", state: "error" },
      { context: "gespann/verify", state: "pending" },
      { context: "gespann-integration", state: "failure" },
    ],
    "gespann-app",
  );
  const { observations, complete, ...summary } = c;
  assert.equal(complete, true);
  assert.equal(observations?.length, 7);
  assert.deepEqual(summary, { pending: ["lint", "buildkite/acme/checks"], failed: ["e2e", "buildkite/acme/smoke", "gespann-integration"], passed: ["check", "docs"], successful: ["check"], statuses: true });
  assert.equal(otherChecks([], null).statuses, false);
});

const none: OtherChecks = { pending: [], failed: [], passed: [], statuses: true };

test("concurrent CI checks share one upstream read for the same head", async () => {
  const t = setup(none);
  let reads = 0;
  let resolve!: (checks: OtherChecks) => void;
  const promise = new Promise<OtherChecks>((done) => { resolve = done; });
  const github = t.deps.github();
  github.otherChecks = async () => {
    reads++;
    return promise;
  };
  const secondJob = t.db.job(t.db.enqueue(1, "run", t.id))!;
  const other = () => awaitChecks(t.deps, secondJob, t.db.project(1)!, t.db.run_(t.id)!, () => {});
  const first = t.ask();
  const second = other();
  assert.equal(reads, 1);
  resolve({ ...none, passed: ["build"] });
  assert.deepEqual(await Promise.all([first, second]), ["go", "go"]);
  assert.equal(await t.ask(), "go");
  assert.equal(reads, 2, "the next check cycle reads fresh results");
});

test("a check change isolates fresh CI reads from an older green response", async () => {
  const t = setup(none);
  let resolve!: (checks: OtherChecks) => void;
  const oldRead = new Promise<OtherChecks>((done) => { resolve = done; });
  const github = t.deps.github();
  github.otherChecks = async () => oldRead;
  const old = t.ask();
  t.db.changedChecks(1, "h", false);
  github.otherChecks = async () => ({ ...none, pending: ["build"] });
  const job = t.db.job(t.db.enqueue(1, "run", t.id))!;
  const fresh = awaitChecks(t.deps, job, t.db.project(1)!, t.db.run_(t.id)!, () => {});
  resolve({ ...none, passed: ["build"] });
  assert.deepEqual(await Promise.all([old, fresh]), ["go", "later"]);
});

test("ci stage: a red check skips, a running one waits, green goes; no checks get a minute to appear; a stuck check stops holding after an hour", () => {
  assert.deepEqual(ciStep({ ...none, failed: ["check"], pending: ["e2e"] }, 0), { kind: "skip", reason: "the PR's other checks failed first (check); gespann tests once they pass" });
  assert.deepEqual(ciStep({ ...none, pending: ["check"] }, 60_000), { kind: "wait", ms: CI_POLL_MS, line: "waiting for the PR's other checks: check" });
  assert.deepEqual(ciStep({ ...none, passed: ["check"] }, 0), { kind: "go" });
  assert.deepEqual(ciStep(none, 20_000), { kind: "wait", ms: CI_GRACE_MS - 20_000, line: "no other checks yet: waiting 30 s for CI to report" });
  assert.deepEqual(ciStep(none, CI_GRACE_MS), { kind: "go" });
  const late = ciStep({ ...none, pending: ["a", "b", "c", "d", "e", "f", "g"] }, CI_MAX_WAIT_MS);
  assert.equal(late.kind, "go");
  assert.match(late.kind === "go" ? (late.note ?? "") : "", /still run after 60 min \(a, b, c, d, e and 2 more\): testing anyway/);
});

const RECOVERY_RECIPE = `
version: 1
trigger:
  paths: ["src/**"]
  label: test-me
env:
  up: "true"
  down: "true"
  url: http://127.0.0.1:3000
`;

function setup(checks: OtherChecks | Error, shared = false) {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-ci-")) });
  const path = join(config.dataDir, "test.sqlite");
  const db = new Db(shared ? path : ":memory:");
  const u = db.upsertUser({ github_id: 1, login: "t", name: null, avatar: null });
  const p = db.createProject({ owner_id: u.id, installation_id: 9, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  db.updateProject(p, { sandbox_id: "fresh", setup: "ready", recipe: RECOVERY_RECIPE, active: 1 });
  const id = db.createRun({ project_id: p, pr: 4, title: "t", head: "h", base: "b", base_ref: "main", token: "0".repeat(32) });
  db.updateRun(id, { check_run_id: 11 });
  const updates: { status?: string; conclusion?: string; title?: string; summary?: string }[] = [];
  const pull = {
    number: 4,
    title: "t",
    state: "open",
    draft: false,
    head: { sha: "h", repo: { full_name: "acme/shop" } },
    base: { sha: "b", ref: "main", repo: { id: 1, full_name: "acme/shop" } },
    labels: [],
  };
  const github = {
    pull: async () => pull,
    otherChecks: async () => {
      if (checks instanceof Error) throw checks;
      return checks;
    },
    createCheck: async () => 12,
    comment: async () => 1,
    updateCheck: async (_i: number, _r: string, _id: number, f: { status?: string; conclusion?: string; title?: string; summary?: string }) => void updates.push(f),
  } as unknown as Github;
  const job = db.job(db.enqueue(p, "run", id))!;
  const files = ["src/app.ts"];
  Object.assign(github, { matchChangedFiles: async (_installation: number, _repo: string, _pr: PullRequest, matches: (file: string) => boolean) => files.some(matches) ? "match" : "no-match" });
  startJob(db, job.id);
  const deps = { db, github: () => github, githubReady: () => true, config };
  const ask = () => awaitChecks(deps, db.job(job.id)!, db.project(p)!, db.run_(id)!, (line) => db.appendLog(job.id, line));
  return { db, deps, job, id, updates, ask, pull, files, path, setChecks: (value: OtherChecks) => { checks = value; } };
}

test("ci stage: a run waiting for CI leaves the neutral check of a head a person approved", async () => {
  const t = setup({ ...none, pending: ["check"] });
  t.db.setHold(1, 4, { approved_by: "tobi", approved_head: "h" });
  assert.equal(await t.ask(), "later");
  assert.equal(t.db.job(t.job.id)?.status, "queued", "it still waits to test");
  assert.deepEqual(t.updates, [], "no queued check over the approval");
});

test("ci stage: a run whose PR still runs its other checks goes back into the queue without a sandbox, and the wait is no sandbox time", async () => {
  const t = setup({ ...none, pending: ["check"] });
  assert.equal(await t.ask(), "later");
  const job = t.db.job(t.job.id)!;
  assert.equal(job.status, "queued");
  assert.equal(job.started, null);
  assert.ok(job.not_before && Date.parse(job.not_before) > Date.now(), "waits before it is taken again");
  assert.deepEqual(t.db.queuedJobs(1), { sandbox: 0, checks: 1 }, "Settings says it waits for CI, not for a sandbox");
  assert.deepEqual([...t.db.runsWaitingForChecks(1)], [t.id], "the Runs list says so too");
  assert.equal(t.db.run_(t.id)?.status, "queued");
  assert.deepEqual(t.updates, [{ status: "queued", title: "Waiting for the other checks", summary: "gespann tests this PR once its other checks pass. Waiting for the PR's other checks: check." }]);
  assert.match(job.log, /waiting for the PR's other checks: check/);
  // The same wait again adds no log line and no check update.
  startJob(t.db, job.id);
  assert.equal(await t.ask(), "later");
  assert.equal(t.db.job(job.id)?.log.match(/waiting for/g)?.length, 1);
  assert.equal(t.updates.length, 1);
});

test("ci stage: a run whose PR failed its other checks ends as SKIP without a sandbox, and its check says why", async () => {
  const t = setup({ ...none, failed: ["check"] });
  assert.equal(await t.ask(), "skipped");
  const r = t.db.run_(t.id)!;
  assert.equal(r.status, "done");
  assert.equal(r.outcome, "SKIP");
  assert.deepEqual(JSON.parse(r.ci_failed!), ["check"]);
  assert.equal(r.error, "the PR's other checks failed first (check); gespann tests once they pass");
  assert.equal(t.updates.at(-1)?.conclusion, "skipped");
  assert.equal(t.updates.at(-1)?.title, "Skipped: other checks failed first");
});

test("ci stage: when GitHub does not answer about the other checks, the run waits and asks again instead of starting", async () => {
  const t = setup(new Error("GitHub 502: bad gateway"));
  assert.equal(await t.ask(), "later");
  assert.equal(t.db.job(t.job.id)?.status, "queued");
  assert.match(t.db.job(t.job.id)?.log ?? "", /could not read the PR's other checks \(GitHub 502: bad gateway\): trying again/);
});

test("ci stage: a run whose other checks passed may take a sandbox", async () => {
  const t = setup({ ...none, passed: ["check"] });
  assert.equal(await t.ask(), "go");
  assert.notEqual(t.db.run_(t.id)?.outcome, "SKIP");
});

test("github: a source GitHub refuses for good (404) counts as none; a 502 throws so the run asks again", async (t) => {
  const db = new Db(":memory:");
  t.after(async () => { await db.close(); });
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  let statusCode = 404;
  const fetchImpl = (async (url: string) => {
    const path = new URL(url).pathname;
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (path.endsWith("/access_tokens")) return json({ token: "t", expires_at: new Date(Date.now() + 3600_000).toISOString() });
    if (path.endsWith("/check-runs")) return json({ message: "x" }, statusCode);
    if (path.endsWith("/status")) return json({ statuses: [{ context: "buildkite/acme", state: "success" }] });
    return json({ message: "Not Found" }, 404);
  }) as typeof fetch;
  const gh = new Github({ appId: "1", slug: "s", privateKey: key, webhookSecret: "w", clientId: "c", clientSecret: "s" }, fetchImpl);
  assert.deepEqual(await gh.otherChecks(9, "acme/shop", "h", db), { ...otherChecks([], [{ context: "buildkite/acme", state: "success" }]), complete: false, checkRuns: false });
  statusCode = 502;
  await assert.rejects(gh.otherChecks(9, "acme/shop", "different-head", db), /GitHub 502/);
});

test("ci stage: a merge gate switched off while the test runs makes its FAIL neutral, and switched on makes it fail", async () => {
  const judged = judge(JSON.stringify({ verdict: "FAIL", summary: "The total is wrong.", checks: [{ expect: "Total is 10", observed: "Total is 9", result: "fail", proof: ["a.png"] }], proof: ["a.png"] }), () => true);
  for (const [atStart, atEnd, conclusion] of [[1, 0, "neutral"], [0, 1, "failure"]] as const) {
    const t = setup({ ...none, passed: ["check"] });
    t.db.updateProject(1, { gate: atStart });
    const started = t.db.project(1)!;
    t.db.updateProject(1, { gate: atEnd });
    await report(t.deps, started, { ...t.db.run_(t.id)!, status: "done", outcome: "FAIL" }, judged, ["a.png"], () => undefined);
    assert.equal(t.updates.at(-1)?.conclusion, conclusion, `gate ${atStart} at the start, ${atEnd} at the end`);
  }
});

test("ci stage: a throttled read defers until GitHub's retry time and sends no check write", async () => {
  const retryAt = Date.now() + 180_000;
  const t = setup(new GithubRateLimited(retryAt));
  assert.equal(await t.ask(), "later");
  const job = t.db.job(t.job.id)!;
  assert.ok(Date.parse(job.not_before!) >= retryAt);
  assert.match(job.log, /GitHub is rate limiting this installation/);
  assert.deepEqual(t.updates, []);
});

test("ci stage: an installation cooldown cannot hold the job past its one-hour fallback", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const s = setup(none);
  t.after(async () => {
    await s.db.close();
    rmSync(s.deps.config.dataDir, { recursive: true, force: true });
  });
  const deadline = now + 60_000;
  s.db.updateRun(s.id, { created: new Date(deadline - CI_MAX_WAIT_MS).toISOString() });
  let requests = 0;
  const gh = new Github({} as GithubApp, async (url) => {
    if (!new URL(String(url)).pathname.includes("/commits/")) return new Response(null, { status: 404 });
    requests++;
    return new Response(null, { status: 429, headers: { "retry-after": "3600" } });
  });
  t.mock.method(gh, "installationToken", async () => "test");
  s.deps.github = () => gh;

  assert.equal(await s.ask(), "later");
  assert.equal(s.db.job(s.job.id)?.not_before, new Date(deadline).toISOString());
  now = deadline;
  startJob(s.db, s.job.id);
  assert.equal(await s.ask(), "skipped");
  assert.match(s.db.run_(s.id)?.error ?? "", /could not read the PR's other checks for an hour.*rate limiting/);
  assert.equal(requests, 1, "fallback does not poll GitHub during the cooldown");
});

test("deferred CI keeps a single wait, distinct from the queue after green", async () => {
  const checks = { ...none, pending: ["build"], passed: [] as string[] };
  const t = setup(checks);
  await t.ask();
  startJob(t.db, t.job.id);
  await t.ask();
  startJob(t.db, t.job.id);
  checks.pending = [];
  checks.passed = ["build"];
  assert.equal(await t.ask(), "go");
  const spans = t.db.sql.prepare("select phase,ended from run_spans where run_id=? order by id").all(t.id);
  assert.deepEqual(spans.map(s => s.phase), ["Queue wait","Upstream CI","Queue wait"]);
  assert.ok(spans[0]?.ended && spans[1]?.ended);
  assert.equal(spans[2]?.ended, null);
});

test("timing storage failure leaves CI admission and run completion available", async () => {
  const t = setup({ ...none, passed: ["build"] });
  t.db.sql.exec("drop table run_spans");
  assert.equal(await t.ask(), "go");
  t.db.updateRun(t.id, {status: "running", started: new Date().toISOString()});
  const { runSpans } = await import("../src/server/timings.ts");
  assert.ok(runSpans(t.db,t.id).some(s => s.phase === "Timing incomplete"));
});

test("required upstream rules let optional failed or cancelled checks coexist with a green build", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  let requiredApp = 123;
  let requiredState = "success";
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const fetchImpl = (async (url: string) => {
    const { pathname } = new URL(url);
    if (pathname.endsWith("/access_tokens")) return json({ token: "t", expires_at: new Date(Date.now() + 3600_000).toISOString() });
    if (pathname.endsWith("/check-runs")) return json({ check_runs: [
      { ...run("ci/core", "completed", requiredState), app: { id: 123 } },
      run("old auxiliary job", "completed", "cancelled"),
    ] });
    if (pathname.endsWith("/status")) return json({ statuses: [{ context: "optional status", state: "failure" }] });
    if (pathname.endsWith("/rules/branches/main")) return json([
      { type: "required_status_checks", parameters: { required_status_checks: [
        { context: "ci/core", integration_id: requiredApp }, { context: "gespann/verify" },
      ] } },
    ]);
    if (pathname.endsWith("/branches/main")) return json({
      protected: true, protection: { required_status_checks: { enforcement_level: "off", contexts: [], checks: [] } },
    });
    return json({}, 404);
  }) as typeof fetch;
  const gh = new Github({ appId: "1", slug: "s", privateKey: key, webhookSecret: "w", clientId: "c", clientSecret: "s" }, fetchImpl);
  const db = new Db(":memory:");
  const good = await gh.otherChecks(9, "acme/shop", "h", db, "main");
  assert.deepEqual(good.failed, []);
  assert.deepEqual(good.ignored, ["old auxiliary job", "optional status"]);
  assert.equal(ciStep(good, 0).kind, "go");

  requiredApp = 456;
  assert.equal(ciStep(await gh.otherChecks(9, "acme/shop", "h2", db, "main"), 0).kind, "skip", "an unrelated app does not satisfy a rule");
  requiredApp = 123;
  requiredState = "failure";
  assert.equal(ciStep(await gh.otherChecks(9, "acme/shop", "h3", db, "main"), 0).kind, "skip", "required failures still block");
});

test("failures required by classic branch protection or a later rules page always block", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  let classicState = "failure";
  let extraRule = false;
  let branchStatus = 200;
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const fetchImpl = (async (url: string) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/access_tokens")) return json({ token: "t", expires_at: new Date(Date.now() + 3600_000).toISOString() });
    if (pathname.endsWith("/check-runs")) return json({ check_runs: [
      run("ruleset build", "completed", "success"),
      { ...run("classic tests", "completed", classicState), app: { id: 92 } },
      run("later ruleset tests", "completed", "failure"),
    ] });
    if (pathname.endsWith("/status")) return json({ statuses: [] });
    if (pathname.endsWith("/rules/branches/main")) {
      const rule = (context: string) => ({ type: "required_status_checks", parameters: { required_status_checks: [{ context }] } });
      if (searchParams.get("page") === "2") return json(extraRule ? [rule("later ruleset tests")] : []);
      return json([rule("ruleset build"), ...Array.from({ length: 99 }, () => ({ type: "deletion" }))]);
    }
    if (pathname.endsWith("/branches/main")) return json({
      protected: true,
      protection: { required_status_checks: { contexts: ["classic tests"], checks: [{ context: "classic tests", app_id: 92 }] } },
    }, branchStatus);
    return json({}, 404);
  }) as typeof fetch;
  const gh = new Github({ appId: "1", slug: "s", privateKey: key, webhookSecret: "w", clientId: "c", clientSecret: "s" }, fetchImpl);
  const db = new Db(":memory:");
  let read = 0;
  const checks = () => gh.otherChecks(9, "acme/shop", `h${++read}`, db, "main");
  assert.ok((await checks()).failed.includes("classic tests"));
  classicState = "success";
  assert.deepEqual((await checks()).ignored, ["later ruleset tests"]);
  extraRule = true;
  assert.ok((await checks()).failed.includes("later ruleset tests"));
  extraRule = false;
  branchStatus = 403;
  assert.ok((await checks()).failed.includes("later ruleset tests"), "retain the existing gate when classic protection is unknown");
});

test("required commit statuses and check runs past the first pages still block admission", async (t) => {
  const json = (value: unknown, status = 200, headers?: HeadersInit) => new Response(JSON.stringify(value), { status, headers });
  for (const source of ["status", "check-runs"]) {
    const last = source === "status" ? 2 : 6;
    const required = "required CI";
    let unread = false;
    const gh = new Github({ slug: "gespann" } as GithubApp, async (url) => {
      const { pathname, searchParams } = new URL(String(url));
      if (pathname.endsWith("/branches/main")) return json(pathname.includes("/rules/")
        ? [] : { protected: true, protection: { required_status_checks: { contexts: [required] } } });
      if (pathname.endsWith("/status") || pathname.endsWith("/check-runs")) {
        const status = pathname.endsWith("/status");
        const key = status ? "statuses" : "check_runs";
        if (!pathname.endsWith("/" + source)) return json({ total_count: 0, [key]: [] });
        const page = Number(searchParams.get("page") ?? "1");
        if (unread && page === last) return json({}, 429, { "retry-after": "120" });
        const names = page === last ? [required] : Array.from({ length: 100 }, (_, n) => `CI ${page}/${n}`);
        const state = page === last ? "failure" : "success";
        return json({
          total_count: (last - 1) * 100 + 1,
          state: "failure",
          [key]: names.map((name) => status ? { context: name, state } : run(name, "completed", state)),
        });
      }
      return json([], 404);
    });
    t.mock.method(gh, "installationToken", async () => "test");
    assert.equal(ciStep(await gh.otherChecks(9, "acme/shop", "other-head", new Db(":memory:"), "main"), 0).kind, "skip", source);
    unread = true;
    const job = setup(none);
    job.deps.github = () => gh;
    assert.equal(await job.ask(), "later", source);
    assert.ok(Date.parse(job.db.job(job.job.id)?.not_before ?? "") > Date.now() + 110_000);
    assert.deepEqual(job.updates, [], "do not update the check during GitHub's cooldown");
    startJob(job.db, job.job.id);
    job.db.sql.prepare("UPDATE runs SET created = ? WHERE id = ?").run(
      new Date(Date.now() - CI_MAX_WAIT_MS - 1).toISOString(), job.id,
    );
    assert.equal(await job.ask(), "skipped", source);
  }
});

test("a green commit with 1,001 statuses can start acceptance after reading page 11", async (t) => {
  const job = setup(none);
  const pages: number[] = [];
  const gh = new Github({ slug: "gespann" } as GithubApp, async (url) => {
    const { pathname, searchParams } = new URL(String(url));
    if (pathname.endsWith("/check-runs")) return Response.json({ total_count: 0, check_runs: [] });
    assert.ok(pathname.endsWith("/status"));
    const page = Number(searchParams.get("page"));
    pages.push(page);
    return Response.json({
      total_count: 1001,
      statuses: Array.from({ length: page === 11 ? 1 : 100 }, (_, i) => ({ context: `CI ${page}/${i}`, state: "success" })),
    });
  });
  t.mock.method(gh, "installationToken", async () => "test");
  job.deps.github = () => gh;
  assert.equal(await job.ask(), "go");
  assert.deepEqual(pages, Array.from({ length: 11 }, (_, i) => i + 1));
});

for (const { gate, approved, conclusion } of [
  { gate: false, approved: false, conclusion: "neutral" },
  { gate: true, approved: false, conclusion: "failure" },
  { gate: true, approved: true, conclusion: "neutral" },
]) {
  test(`reaching the CI page limit blocks acceptance and reports ${conclusion} with gate=${gate}, approved=${approved}`, async (t) => {
    const job = setup(none);
    if (gate) job.db.updateProject(1, { gate: 1 });
    if (approved) job.db.setHold(1, 4, { approved_by: "tobi", approved_head: "h" });
    let pages = 0;
    const gh = new Github({ slug: "gespann" } as GithubApp, async (url) => {
      const { pathname } = new URL(String(url));
      if (pathname.endsWith("/check-runs")) return Response.json({ total_count: 0, check_runs: [] });
      if (!pathname.endsWith("/status")) return new Response(null, { status: 404 });
      pages++;
      return Response.json({
        total_count: 10_001,
        statuses: Array.from({ length: 100 }, (_, i) => ({ context: `CI ${pages}/${i}`, state: "success" })),
      });
    });
    t.mock.method(gh, "installationToken", async () => "test");
    t.mock.method(gh, "updateCheck", job.deps.github().updateCheck);
    job.deps.github = () => gh;
    await job.ask();
    assert.equal(pages, 100);
    assert.equal(job.db.run_(job.id)?.outcome, "BLOCKED");
    assert.equal(job.updates.at(-1)?.conclusion, conclusion);
    assert.match(job.updates.at(-1)?.summary ?? "", /100-page limit.*10000 of 10001/);
  });
}

test("CI history preserves earlier failures during and after a retry and excludes acceptance itself", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  let retryPending = false;
  let unread = false;
  const json = (value: unknown, status = 200, headers?: HeadersInit) => new Response(JSON.stringify(value), { status, headers });
  const fetchImpl = (async (url: string) => {
    const request = new URL(url);
    const later = request.searchParams.get("page") === "2";
    if (request.pathname.endsWith("/access_tokens")) return json({ token: "t", expires_at: new Date(Date.now() + 3600_000).toISOString() });
    if (request.pathname.endsWith("/check-runs")) {
      assert.equal(request.searchParams.get("filter"), "all");
      if (later && unread) return json({}, 502);
      return json({ total_count: 101, check_runs: later ? [
        { id: 1, ...run("tests", "completed", "failure") },
      ] : [
        { id: 2, ...run("tests", retryPending ? "in_progress" : "completed", retryPending ? null : "success") },
        ...Array.from({ length: 99 }, (_, n) => ({ id: n + 3, ...run("gespann/verify", "completed", "failure") })),
      ] });
    }
    if (request.pathname.endsWith("/statuses")) {
      if (later) return json([
        { context: "ci/core", state: "failure", target_url: "https://ci.example/builds/1" },
        { context: "ci/core", state: "error", target_url: "https://ci.example/builds/1" },
      ]);
      const next = new URL(request);
      next.searchParams.set("page", "2");
      return json([
        { context: "ci/core", state: retryPending ? "pending" : "success", target_url: "https://ci.example/builds/2" },
      ], 200, { link: `<${next}>; rel="next"` });
    }
    return json({}, 404);
  }) as typeof fetch;
  const gh = new Github({ appId: "1", slug: "s", privateKey: key, webhookSecret: "w", clientId: "c", clientSecret: "s" }, fetchImpl);
  const db = new Db(":memory:");
  assert.deepEqual(await gh.earlierCiFailures(9, "acme/shop", "h", db), [
    "- `tests`: oldest visible result failure, latest result success, earlier failures 1",
    "- `ci/core`: oldest visible result failure, latest result success, earlier failures 1",
  ]);
  retryPending = true;
  assert.deepEqual(await gh.earlierCiFailures(9, "acme/shop", "h", db), [
    "- `tests`: oldest visible result failure, latest result pending, earlier failures 1",
    "- `ci/core`: oldest visible result failure, latest result pending, earlier failures 1",
  ]);
  unread = true;
  const partial = await gh.earlierCiFailures(9, "acme/shop", "h", db);
  assert.match(partial.join("\n"), /CI history is incomplete/);
  assert.match(partial.join("\n"), /ci\/core.*earlier failures 1/);
});

test("a green retry's acceptance summary still links the same head's earlier failure", () => {
  const t = setup(none);
  const first = t.db.run_(t.id)!;
  t.db.updateRun(t.id, { status: "done", outcome: "SKIP", error: "CI failed first" });
  const newer = t.db.createRun({ project_id: first.project_id, pr: first.pr, title: "t", head: first.head, base: first.base, base_ref: first.base_ref, token: "1".repeat(32) });
  t.db.updateRun(newer, { status: "done", outcome: "PASS" });
  const latest = t.db.run_(newer)!;
  const text = runComment("https://gespann.example", latest, null, [], "", "", undefined, t.db);
  assert.match(text, /First \[SKIP\].*CI failed first.*Current \[PASS\]/);
  assert.equal(t.db.completedAttempts({ ...latest, head: "new" }).length, 0);
  assert.equal(t.db.completedAttempts({ ...latest, base_ref: "dev" }).length, 0);
});

test("CI recovery queues exactly one test when the previously failed check passes on the same PR snapshot", async () => {
  const t = setup({ ...none, failed: ["build"] });
  assert.equal(await t.ask(), "skipped");

  for (const checks of [{ ...none, passed: ["lint"] }, { ...none, pending: ["lint"], passed: ["build"] }]) {
    t.setChecks(checks);
    await recoverCiSkippedRuns(t.deps, 0);
    assert.equal(t.db.runsOfPr(1, 4).length, 1);
  }

  t.setChecks({ ...none, passed: ["build", "lint"], successful: ["build", "lint"] });
  await Promise.all([recoverCiSkippedRuns(t.deps, 0), recoverCiSkippedRuns(t.deps, 0)]);
  const [newer, skipped] = t.db.runsOfPr(1, 4);
  assert.equal(newer?.status, "queued");
  assert.equal(newer?.head, "h");
  assert.equal(newer?.check_run_id, 12);
  assert.equal(t.db.jobOfRun(newer!.id)?.status, "queued");
  assert.equal(skipped?.id, t.id);
  assert.equal(skipped.outcome, "SKIP");
  assert.equal(t.db.runsOfPr(1, 4).length, 2);
});

test("CI recovery leaves a tester SKIP and a CI SKIP of an outdated target or closed PR alone", async () => {
  for (const scenario of ["tester skip", "retarget", "closed", "new head"]) {
    const t = setup({ ...none, failed: ["build"] });
    if (scenario === "tester skip") t.db.updateRun(t.id, { outcome: "SKIP", status: "done", error: "No visible change." });
    else await t.ask();
    if (scenario === "retarget") t.pull.base.ref = "develop";
    if (scenario === "closed") t.pull.state = "closed";
    if (scenario === "new head") t.pull.head.sha = "new";
    t.setChecks({ ...none, passed: ["build"], successful: ["build"] });
    await recoverCiSkippedRuns(t.deps, 0);
    assert.equal(t.db.runsOfPr(1, 4).length, 1, scenario);
  }
});

test("CI recovery requires success for the recorded legacy CI checks", async () => {
  const t = setup({ ...none, failed: ["build"] });
  await t.ask();
  t.db.updateRun(t.id, { ci_failed: null });
  t.setChecks(otherChecks([run("lint", "completed", "success")], null));
  await recoverCiSkippedRuns(t.deps, 0);
  assert.equal(t.db.runsOfPr(1, 4).length, 1);
  t.setChecks(otherChecks([run("build", "completed", "success")], null));
  await recoverCiSkippedRuns(t.deps, 0);
  assert.equal(t.db.runsOfPr(1, 4).length, 1, "legacy name could refer to the unreadable statuses");
  t.setChecks(otherChecks([run("build", "completed", "success")], [{ context: "build", state: "success" }]));
  await recoverCiSkippedRuns(t.deps, 0);
  assert.equal(t.db.runsOfPr(1, 4).length, 1, "ambiguous legacy name");
  t.setChecks(otherChecks([run("build", "completed", "success")], []));
  await recoverCiSkippedRuns(t.deps, 0);
  assert.equal(t.db.runsOfPr(1, 4).length, 2);
});

test("CI recovery cannot infer missing check names from a truncated legacy record", async () => {
  const names = ["a", "b", "c", "d", "e", "f"];
  const t = setup({ ...none, failed: names });
  await t.ask();
  t.db.updateRun(t.id, { ci_failed: null });
  t.setChecks(otherChecks(names.map((name) => run(name, "completed", "success")), []));
  await recoverCiSkippedRuns(t.deps, 0);
  assert.equal(t.db.runsOfPr(1, 4).length, 1);
});

test("skipped and neutral are not evidence that a failed CI check succeeded", async () => {
  const t = setup({ ...none, failed: ["build"] });
  await t.ask();
  for (const conclusion of ["neutral", "skipped"]) {
    t.setChecks(otherChecks([run("build", "completed", conclusion)], []));
    await recoverCiSkippedRuns(t.deps, 0);
    assert.equal(t.db.runsOfPr(1, 4).length, 1);
  }
});

test("CI recovery stops when a docs-only PR loses the trigger label", async () => {
  const t = setup({ ...none, failed: ["build"] });
  t.files[0] = "docs/readme.md";
  Object.assign(t.pull, { labels: [{ name: "test-me" }] });
  await t.ask();
  t.pull.labels = [];
  t.setChecks(otherChecks([run("build", "completed", "success")], []));
  await recoverCiSkippedRuns(t.deps, 0);
  assert.equal(t.db.runsOfPr(1, 4).length, 1);
  Object.assign(t.pull, { labels: [{ name: "test-me" }] });
  await recoverCiSkippedRuns(t.deps, 0);
  assert.equal(t.db.runsOfPr(1, 4).length, 2);
});

test("CI recovery holds a write lock from its claim through creation of the replacement", async (t) => {
  const fixture = setup({ ...none, failed: ["build"] }, true);
  const other = new Db(fixture.path);
  other.sql.exec("pragma busy_timeout = 0");
  t.after(async () => {
    await Promise.all([other.close(), fixture.db.close()]);
    // The timing worker may finish opening its SQLite file during fixture teardown.
    rmSync(fixture.deps.config.dataDir, { force: true, recursive: true, maxRetries: 3 });
  });
  await fixture.ask();
  fixture.setChecks(otherChecks([run("build", "completed", "success")], []));
  let lockHeld = false;
  const create = fixture.db.createRun.bind(fixture.db);
  fixture.db.createRun = (args) => {
    try {
      other.createRun({ ...args, token: "competing-replacement" });
    } catch (err) {
      if (!/database is locked/.test(String(err))) throw err;
      lockHeld = true;
    }
    return create(args);
  };
  await recoverCiSkippedRuns(fixture.deps, 0);
  assert.equal(fixture.db.runsOfPr(1, 4).length, 2);
  assert.equal(lockHeld, true);
});

test("CI recovery leaves closed snapshots to PR state reconciliation", async () => {
  const t = setup({ ...none, failed: ["build"] });
  await t.ask();
  t.pull.state = "closed";
  t.setChecks(otherChecks([run("build", "completed", "success")], []));
  await recoverCiSkippedRuns(t.deps, 0);
  assert.deepEqual(t.db.closedPrs(1), []);
  assert.equal(t.db.runsOfPr(1, 4).length, 1);
});

for (const source of ["status", "check"] as const) {
  test(`CI recovery requires the failed ${source} and its producer`, async () => {
    const build = (slug: string, conclusion: string) => run("build", "completed", conclusion, slug);
    const status = (id: number, state: string) => ({ context: "build", state, creator: { id } });
    const t = setup(source === "status" ? otherChecks([], [status(1, "failure")]) : otherChecks([build("first", "failure")], []));
    await t.ask();
    for (const unrelated of [otherChecks([build("second", "success")], null), otherChecks([], [status(2, "success")])]) {
      t.setChecks(unrelated);
      await recoverCiSkippedRuns(t.deps, 0);
      assert.equal(t.db.runsOfPr(1, 4).length, 1);
    }
    t.setChecks(source === "status" ? otherChecks([], [status(1, "success")]) : otherChecks([build("first", "success")], []));
    await recoverCiSkippedRuns(t.deps, 0);
    assert.equal(t.db.runsOfPr(1, 4).length, 2);
  });
}

test("dispatch skips a recovered test when its author makes the PR a draft", async () => {
  const t = setup(otherChecks([run("build", "completed", "failure")], []));
  t.db.updateRun(t.id, { automatic: 1 });
  await t.ask();
  t.setChecks(otherChecks([run("build", "completed", "success")], []));
  await recoverCiSkippedRuns(t.deps, 0);
  const replacement = t.db.runsOfPr(1, 4)[0]!;
  assert.notEqual(replacement.id, t.id);
  t.pull.draft = true;
  const jobId = t.db.jobOfRun(replacement.id)!.id;
  startJob(t.db, jobId);
  const { internalToken } = await import("../src/server/internal.ts");
  const { createApp } = await import("../src/server/app.ts");
  const res = await createApp(t.deps).request(`/internal/runs/${replacement.id}/await-checks`, {
    method: "POST", headers: { Host: "localhost", Authorization: `Bearer ${internalToken(t.deps.config.sessionSecret)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ jobId }),
  });
  assert.deepEqual(await res.json(), { step: "skipped" });
});

// A CI wait that ends without a test (red CI, or CI unreadable for the whole wait) must complete the
// check and test the same head once its checks recover. Seen live: checks left "queued" for hours.
const UNREAD = new Error("GitHub is rate limiting this installation");
function skipAfterHour(checks: OtherChecks | Error, shared = false) {
  const t = setup(checks, shared);
  t.db.updateRun(t.id, { created: new Date(Date.now() - CI_MAX_WAIT_MS).toISOString() });
  return t;
}
const checkWrites = (db: Db) => db.sql.prepare("select run_id, check_id, tries from run_check_writes order by run_id").all() as { run_id: number; check_id: number; tries: number }[];
/** The retry is due now, as it is after its backoff. */
const due = (db: Db) => db.sql.exec("update run_check_writes set due = ''");
const APPROVED = "Approved by @maintainer without a passing test";

for (const [way, checks] of [["red CI", { ...none, failed: ["build"] }], ["unreadable CI", UNREAD]] as [string, OtherChecks | Error][]) {
  test(`ci recovery (${way}): a skip whose check write fails completes the check later instead of leaving it queued`, async () => {
    const t = skipAfterHour(checks);
    const github = t.deps.github();
    const write = github.updateCheck;
    github.updateCheck = async () => { throw UNREAD; };
    assert.equal(await t.ask(), "skipped");
    assert.equal(t.updates.length, 0);
    assert.deepEqual(checkWrites(t.db).map((w) => w.check_id), [11], "the check write is retried from SQLite");
    await drainRunPublications(t.deps);
    assert.equal(t.updates.length, 0, "it waits for its backoff");
    github.updateCheck = write;
    due(t.db);
    await drainRunPublications(t.deps);
    assert.equal(t.updates.at(-1)?.status, "completed");
    assert.equal(t.updates.at(-1)?.conclusion, "skipped");
    assert.match(t.updates.at(-1)?.summary ?? "", way === "red CI" ? /build.*when those checks pass/s : /could not read the PR's other checks/i);
    assert.deepEqual(checkWrites(t.db), []);
    assert.equal(t.db.hasPendingRunPublication(t.id), false, "no comment, draft or label write rides along");
  });
}

test("ci recovery (unreadable CI): the check says what starts a test and when, without promising an immediate one", async () => {
  const t = skipAfterHour(UNREAD);
  assert.equal(await t.ask(), "skipped");
  const summary = t.updates.at(-1)?.summary ?? "";
  assert.match(summary, /by itself once it can read all of them and they passed, while the commit is still the PR's head and target and the draft and fork rules allow it/);
  assert.match(summary, /about once a minute/);
  assert.match(summary, /`\/gespann test` comment requests a new test, which also waits for CI first/);
  assert.doesNotMatch(summary, /To test it now/);
});

test("ci recovery (unreadable CI): the skip is tested once its checks can be read and are green, once, on the same head", async () => {
  const t = skipAfterHour(UNREAD);
  assert.equal(await t.ask(), "skipped");
  assert.equal(t.updates.at(-1)?.title, "Skipped: could not read CI results");
  await recoverCiSkippedRuns(t.deps, 0);
  assert.equal(t.db.runsOfPr(1, 4).length, 1, "still unreadable: no run");
  t.setChecks({ ...none, failed: ["build"] });
  await recoverCiSkippedRuns(t.deps, 0);
  t.setChecks({ ...none, pending: ["build"] });
  await recoverCiSkippedRuns(t.deps, 0);
  assert.equal(t.db.runsOfPr(1, 4).length, 1, "red or running CI: no run");
  t.setChecks({ ...none, passed: ["build"] });
  await Promise.all([recoverCiSkippedRuns(t.deps, 0), recoverCiSkippedRuns(t.deps, 0)]);
  const [newer, skipped] = t.db.runsOfPr(1, 4);
  assert.equal(t.db.runsOfPr(1, 4).length, 2, "two sweeps at once start one run");
  assert.equal(newer?.head, "h");
  assert.equal(newer?.status, "queued");
  assert.equal(skipped?.id, t.id);
  await recoverCiSkippedRuns(t.deps, 0);
  assert.equal(t.db.runsOfPr(1, 4).length, 2, "a later sweep starts nothing more");
});

test("ci recovery (unreadable CI): a read missing one source is not green for the sweep", async () => {
  const t = skipAfterHour(UNREAD);
  assert.equal(await t.ask(), "skipped");
  // Check runs green; commit statuses refused (a hidden red Buildkite status, say).
  const partial: OtherChecks = { ...none, passed: ["build"], statuses: false, complete: false };
  t.setChecks(partial);
  await recoverCiSkippedRuns(t.deps, 0);
  assert.equal(t.db.runsOfPr(1, 4).length, 1, "an incomplete read starts nothing");
  t.setChecks({ ...none, passed: ["build"], complete: true });
  await recoverCiSkippedRuns(t.deps, 0);
  assert.equal(t.db.runsOfPr(1, 4).length, 2, "a complete green read starts the replacement");
});

test("ci stage: a run of the same head after an unreadable-CI skip keeps the ordinary rule when the app may not read commit statuses", async () => {
  const t = skipAfterHour(UNREAD);
  assert.equal(await t.ask(), "skipped");
  // A label, ready-for-review or reopen event queues an automatic run of the same head and target.
  const again = t.db.createRun({ project_id: 1, pr: 4, title: "t", head: "h", base: "b", base_ref: "main", token: "2".repeat(32), automatic: true });
  const job = t.db.job(t.db.enqueue(1, "run", again))!;
  startJob(t.db, job.id);
  t.setChecks({ ...none, passed: ["build"], statuses: false, complete: false });
  assert.equal(await awaitChecks(t.deps, t.db.job(job.id)!, t.db.project(1)!, t.db.run_(again)!, () => {}), "go", "tested on check runs alone, as before");
});

test("ci stage: an ordinary run still goes when the app may not read commit statuses", async () => {
  const t = setup({ ...none, passed: ["build"], statuses: false, complete: false });
  assert.equal(await t.ask(), "go");
});

test("ci recovery: a check retry never replaces a maintainer's approval, also one recorded while the retry is on its way", async () => {
  for (const during of [false, true]) {
    const t = setup({ ...none, failed: ["build"] });
    const github = t.deps.github();
    const write = github.updateCheck;
    github.updateCheck = async () => { throw new GithubError(503, "unavailable"); };
    assert.equal(await t.ask(), "skipped");
    const approve = () => {
      t.db.setHold(1, 4, { approved_by: "maintainer", approved_head: "h" });
      t.updates.push({ status: "completed", conclusion: "neutral", title: APPROVED });
    };
    if (!during) approve();
    github.updateCheck = async (...args) => {
      await write(...args);
      if (during && t.db.hold(1, 4)?.approved_by !== "maintainer") approve(); // its write lands first, then ours
    };
    due(t.db);
    await drainRunPublications(t.deps);
    assert.equal(t.updates.at(-1)?.title, APPROVED, during ? "repaired after the race" : "the stored approval wins");
    assert.equal(t.updates.at(-1)?.conclusion, "neutral");
    assert.deepEqual(checkWrites(t.db), []);
  }
});

/** The worker saves a red-CI skip under its job lease, as the orchestrator's skip_ci does. */
const workerSkip = (db: Db, id: number) => db.sql.prepare("update runs set status = 'done', outcome = 'SKIP', finished = ?, error = ?, ci_failed = ? where id = ?")
  .run(new Date().toISOString(), "the PR's other checks failed first (build); gespann tests once they pass", JSON.stringify(["build"]), id);
const NO_LONGER = "Test no longer applies";

test("ci recovery: a skip's check write never replaces \"Test no longer applies\" after a retarget in the same tick", async () => {
  const t = setup({ ...none, failed: ["build"] });
  workerSkip(t.db, t.id);
  t.pull.base.ref = "release"; // retargeted before the next tick
  await drainRunPublications(t.deps);
  assert.deepEqual(t.updates.map((u) => u.title), [NO_LONGER]);
  assert.deepEqual(checkWrites(t.db), []);
});

test("ci recovery: a backed-off check write is dropped when a retarget neutralizes the check", async () => {
  const t = setup({ ...none, failed: ["build"] });
  const github = t.deps.github();
  const write = github.updateCheck;
  github.updateCheck = async () => { throw new GithubError(503, "unavailable"); };
  assert.equal(await t.ask(), "skipped");
  assert.equal(checkWrites(t.db).length, 1, "the write backs off");
  github.updateCheck = write;
  // The retarget webhook: the old result no longer applies.
  t.db.invalidateTestsAgainstOtherBranches(1, 4, "release");
  await neutralizeObsoleteCheck(t.deps, t.db.project(1)!, t.db.run_(t.id)!, "the pull request changed target branch");
  due(t.db);
  await drainRunPublications(t.deps);
  assert.deepEqual(t.updates.map((u) => u.title), [NO_LONGER]);
  assert.deepEqual(checkWrites(t.db), []);
});

test("ci recovery: a publication retry never replaces a maintainer's approval with the skip", async () => {
  const t = setup({ ...none, failed: ["build"] });
  const github = t.deps.github();
  const read = github.pull;
  github.pull = async () => { throw new GithubError(503, "unavailable"); };
  workerSkip(t.db, t.id);
  await drainRunPublications(t.deps);
  assert.match(t.updates.at(-1)?.title ?? "", /^Skipped/, "the check write lands");
  assert.deepEqual(checkWrites(t.db), []);
  assert.equal(t.db.hasPendingRunPublication(t.id), true, "the publication backs off");
  t.db.setHold(1, 4, { approved_by: "maintainer", approved_head: "h" });
  t.updates.push({ status: "completed", conclusion: "neutral", title: APPROVED });
  github.pull = read;
  t.db.sql.exec("update run_publications set due = ''");
  await drainRunPublications(t.deps);
  assert.equal(t.db.hasPendingRunPublication(t.id), false);
  assert.equal(t.updates.at(-1)?.title, APPROVED);
  assert.equal(t.updates.at(-1)?.conclusion, "neutral");
});

test("ci recovery: a check retry leaves a newer test of the head alone and writes no PR comment", async () => {
  const t = setup({ ...none, failed: ["build"] });
  t.db.updateProject(1, { gate: 1 });
  const github = t.deps.github();
  const write = github.updateCheck;
  let pulls = 0;
  let comments = 0;
  const writes: number[] = [];
  github.pull = async () => { pulls++; return t.pull as unknown as PullRequest; };
  github.comment = async () => { comments++; return 1; };
  github.updateCheck = async () => { throw new GithubError(503, "unavailable"); };
  assert.equal(await t.ask(), "skipped");
  pulls = 0;
  comments = 0;
  // Another replica tests the same head and publishes its PASS on check 12.
  const newer = t.db.createRun({ project_id: 1, pr: 4, title: "t", head: "h", base: "b", base_ref: "main", token: "1".repeat(32) });
  t.db.updateRun(newer, { check_run_id: 12, status: "done", outcome: "PASS" });
  t.db.sql.prepare("delete from run_publications where run_id = ?").run(newer); // that replica's publication is done
  github.updateCheck = async (i, r, id, f) => { writes.push(id); await write(i, r, id, f); };
  due(t.db);
  await drainRunPublications(t.deps);
  assert.deepEqual(writes, [11], "check 12 is untouched");
  assert.equal(t.updates.at(-1)?.title, "Superseded by a newer test");
  assert.equal(t.updates.at(-1)?.conclusion, "neutral");
  assert.equal(pulls, 0, "no PR read");
  assert.equal(comments, 0, "no PR comment");
  assert.deepEqual(checkWrites(t.db), []);
});

test("ci recovery: a newer run that was cancelled before it got a check does not mark the old check superseded", async () => {
  const t = setup({ ...none, failed: ["build"] });
  const github = t.deps.github();
  const write = github.updateCheck;
  github.updateCheck = async () => { throw new GithubError(503, "unavailable"); };
  assert.equal(await t.ask(), "skipped");
  const newer = t.db.createRun({ project_id: 1, pr: 4, title: "t", head: "h", base: "b", base_ref: "main", token: "3".repeat(32) });
  t.db.updateRun(newer, { status: "cancelled" });
  github.updateCheck = write;
  due(t.db);
  await drainRunPublications(t.deps);
  assert.notEqual(t.updates.at(-1)?.title, "Superseded by a newer test", "there is no newer check to point at");
  assert.equal(t.updates.at(-1)?.conclusion, "skipped");
  assert.deepEqual(checkWrites(t.db), []);
});

test("ci recovery: the skip and its pending check write are stored before GitHub is asked; a crash mid-write is drained without a PR read", async () => {
  const t = skipAfterHour(UNREAD, true);
  const github = t.deps.github();
  let release!: () => void;
  github.updateCheck = () => new Promise<void>((done) => { release = done; });
  const skipping = t.ask();
  await new Promise((done) => setTimeout(done, 20));
  // Another server process, as after a crash of this one.
  const fresh = new Db(t.path);
  assert.equal(fresh.run_(t.id)?.outcome, "SKIP");
  assert.deepEqual(checkWrites(fresh).map((w) => w.check_id), [11]);
  const updates = [] as { title?: string; status?: string }[];
  const other = {
    pull: async () => { throw new GithubError(403, "Resource not accessible by integration"); },
    updateCheck: async (_i: number, _r: string, _id: number, f: { title?: string; status?: string }) => void updates.push(f),
  } as unknown as Github;
  await drainRunPublications({ ...t.deps, db: fresh, github: () => other });
  assert.equal(updates.length, 0, "the first writer still holds it");
  due(fresh); // its two minutes passed: the other server takes the write over
  const drained = drainRunPublications({ ...t.deps, db: fresh, github: () => other });
  release(); // in this test both servers share one process lock
  assert.equal(await skipping, "skipped");
  await drained;
  assert.equal(updates.at(-1)?.status, "completed");
  assert.equal(updates.at(-1)?.title, "Skipped: could not read CI results");
  assert.deepEqual(checkWrites(fresh), []);
  fresh.sql.close();
});

test("ci recovery: check retries end; 200 dead rows cost no requests after their one answer", async () => {
  const t = setup({ ...none, failed: ["build"] });
  const github = t.deps.github();
  let requests = 0;
  let answer: () => never = () => { throw new GithubError(422, "Unprocessable Entity"); };
  github.updateCheck = async () => { requests++; answer(); };
  const finished = new Date().toISOString();
  const dead = (n: number, at = finished) => {
    for (let i = 0; i < n; i++) {
      const id = t.db.createRun({ project_id: 1, pr: 100 + i, title: "t", head: `h${i}`, base: "b", base_ref: "main", token: String(i).padStart(32, "0") });
      t.db.updateRun(id, { check_run_id: 1000 + i, status: "done", outcome: "SKIP", error: "could not read the PR's other checks for an hour (x)", finished: at });
      t.db.queueCheckWrite(id, 1000 + i);
    }
  };
  const drainAll = async () => {
    for (let i = 0; i < 20 && t.db.dueCheckWrites().length; i++) await drainRunPublications(t.deps);
  };
  dead(200);
  await drainAll();
  assert.equal(requests, 200, "one answer each");
  assert.deepEqual(checkWrites(t.db), [], "a permanent answer retires the row");
  requests = 0;
  due(t.db);
  await drainAll();
  assert.equal(requests, 0, "an hour later: zero");

  // A removed installation: nothing to ask.
  dead(200);
  t.db.updateProject(1, { installation_id: 0 });
  await drainAll();
  assert.equal(requests, 0);
  assert.deepEqual(checkWrites(t.db), []);
  t.db.updateProject(1, { installation_id: 9 });

  // Rate-limited: GitHub's Retry-After holds every row of the installation.
  answer = () => { throw new GithubError(403, "API rate limit exceeded", new Headers({ "retry-after": "3600" })); };
  dead(200);
  await drainAll();
  assert.ok(requests <= 20, `at most one batch reaches GitHub before the cooldown is known (${requests})`);
  assert.ok(t.db.ciRetryAt(9) > Date.now() + 3_000_000, "the installation's cooldown follows Retry-After");
  const before = requests;
  due(t.db);
  await drainAll();
  assert.equal(requests, before, "during the cooldown: zero");
  assert.equal(checkWrites(t.db).length, 200, "kept for after the cooldown");
  t.db.sql.exec("delete from run_check_writes");
  t.db.sql.exec("delete from github_ci_backoff");

  // A recoverable failure stops after 24 hours.
  requests = 0;
  answer = () => { throw new GithubError(503, "unavailable"); };
  dead(1, new Date(Date.now() - CHECK_WRITE_GIVE_UP_MS - 60_000).toISOString());
  await drainAll();
  assert.equal(requests, 0);
  assert.deepEqual(checkWrites(t.db), []);
});

test("ci recovery: a closed PR's failing check write is retired, not retried", async () => {
  const t = setup({ ...none, failed: ["build"] });
  t.deps.github().updateCheck = async () => { throw new GithubError(503, "unavailable"); };
  t.db.setPrClosed(1, 4, { at: new Date().toISOString(), merged: false });
  assert.equal(await t.ask(), "skipped");
  assert.deepEqual(checkWrites(t.db), []);
});

test("ci recovery: no run for a head that is no longer the PR's head", async () => {
  const t = skipAfterHour(UNREAD);
  await t.ask();
  t.pull.head.sha = "newer";
  t.setChecks({ ...none, passed: ["build"] });
  await recoverCiSkippedRuns(t.deps, 0);
  assert.equal(t.db.runsOfPr(1, 4).length, 1);
});

test("ci recovery: a CI read during an installation cooldown asks GitHub nothing else", async () => {
  const t = setup({ ...none, failed: ["build"] });
  await t.ask();
  const github = t.deps.github();
  let pulls = 0;
  const pull = github.pull;
  github.pull = async (...args) => { pulls++; return pull(...args); };
  github.otherChecks = async () => { throw new GithubRateLimited(Date.now() + 60_000); };
  await recoverCiSkippedRuns(t.deps, 0);
  assert.equal(pulls, 0, "red or unreadable CI costs no PR read");
  assert.equal(t.db.runsOfPr(1, 4).length, 1);
});

test("ci stage: a late waiting write cannot reopen the check of a run that was already skipped", async () => {
  const t = setup({ ...none, failed: ["build"] });
  const waiting = t.db.run_(t.id)!;
  assert.equal(await t.ask(), "skipped");
  const completed = t.updates.length;
  await pendingCheck(t.deps, t.db.project(1)!, waiting, { status: "queued", title: "Waiting for the other checks", summary: "stale" });
  assert.equal(t.updates.length, completed, "no queued write after the skip");
});

test("ci stage: a progress write that lands after another server's final write is followed by the final write again", async () => {
  const t = setup(UNREAD);
  const github = t.deps.github();
  const write = github.updateCheck;
  let release!: () => void;
  github.updateCheck = async (...args) => {
    await new Promise<void>((done) => { release = done; });
    await write(...args);
  };
  t.db.updateRun(t.id, { status: "running" });
  const progress = pendingCheck(t.deps, t.db.project(1)!, t.db.run_(t.id)!, { status: "in_progress", title: "Testing", summary: "step 3" });
  await new Promise((done) => setTimeout(done, 10));
  // Another server finishes the run and completes its check while the progress write is held.
  t.db.updateRun(t.id, { status: "done", outcome: "SKIP", error: "could not read the PR's other checks for an hour (x)", finished: new Date().toISOString() });
  t.updates.push({ status: "completed", conclusion: "skipped", title: "Skipped: could not read CI results" });
  github.updateCheck = write;
  release();
  await progress;
  assert.equal(t.updates.at(-2)?.status, "in_progress", "the late progress write landed");
  assert.equal(t.updates.at(-1)?.status, "completed", "and the final write followed it");
  assert.equal(t.updates.at(-1)?.title, "Skipped: could not read CI results");
});

test("ci stage: green CI from the start goes without a check write, a publication or a skip", async () => {
  const t = setup({ ...none, passed: ["build"] });
  assert.equal(await t.ask(), "go");
  assert.deepEqual(t.updates, []);
  assert.equal(t.db.hasPendingRunPublication(t.id), false);
  assert.deepEqual(checkWrites(t.db), []);
  assert.equal(t.db.run_(t.id)?.status, "queued");
  await recoverCiSkippedRuns(t.deps, 0);
  assert.equal(t.db.runsOfPr(1, 4).length, 1);
});
