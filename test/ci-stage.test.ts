import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recoverCiSkippedRuns } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import { type CheckRun, Github, type OtherChecks, otherChecks } from "../src/server/github.ts";
import { awaitChecks, CI_GRACE_MS, CI_MAX_WAIT_MS, CI_POLL_MS, ciStep, report } from "../src/server/jobs.ts";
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

test("ci stage: a red check skips, a running one waits, green goes; no checks get a minute to appear; a stuck check stops holding after an hour", () => {
  assert.deepEqual(ciStep({ ...none, failed: ["check"], pending: ["e2e"] }, 0), { kind: "skip", reason: "the PR's other checks failed first (check); gespann tests once they pass" });
  assert.deepEqual(ciStep({ ...none, pending: ["check"] }, 5 * 60_000), { kind: "wait", ms: CI_POLL_MS, line: "waiting for the PR's other checks: check" });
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
  const updates: { status?: string; conclusion?: string; title?: string }[] = [];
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
    updateCheck: async (_i: number, _r: string, _id: number, f: { status?: string; conclusion?: string; title?: string }) => void updates.push(f),
  } as unknown as Github;
  const job = db.job(db.enqueue(p, "run", id))!;
  const files = ["src/app.ts"];
  Object.assign(github, { changedFiles: async () => files });
  startJob(db, job.id);
  const deps = { db, github: () => github, githubReady: () => true, config };
  /** What the orchestrator asks before it takes a sandbox (POST /internal/runs/:id/await-checks). */
  const ask = () => awaitChecks(deps, db.job(job.id)!, db.project(p)!, db.run_(id)!, (l) => db.appendLog(job.id, l));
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

test("github: a source GitHub refuses for good (404) counts as none; a 502 throws so the run asks again", async () => {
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
  assert.deepEqual(await gh.otherChecks(9, "acme/shop", "h"), { ...otherChecks([], [{ context: "buildkite/acme", state: "success" }]), complete: false });
  statusCode = 502;
  await assert.rejects(gh.otherChecks(9, "acme/shop", "h"), /GitHub 502/);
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
  t.after(() => {
    other.sql.close();
    fixture.db.sql.close();
    rmSync(fixture.deps.config.dataDir, { force: true, recursive: true });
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
    method: "POST", headers: { Authorization: `Bearer ${internalToken(t.deps.config.sessionSecret)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ jobId }),
  });
  assert.deepEqual(await res.json(), { step: "skipped" });
});
