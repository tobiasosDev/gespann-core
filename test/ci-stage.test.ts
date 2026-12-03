import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import { type CheckRun, Github, type OtherChecks, otherChecks } from "../src/server/github.ts";
import { awaitChecks, CI_GRACE_MS, CI_MAX_WAIT_MS, CI_POLL_MS, ciStep, drainRunPublications, report } from "../src/server/jobs.ts";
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
  assert.deepEqual(c, { pending: ["lint", "buildkite/acme/checks"], failed: ["e2e", "buildkite/acme/smoke", "gespann-integration"], passed: ["check", "docs"], statuses: true });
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

function setup(checks: OtherChecks | Error) {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-ci-")) });
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "t", name: null, avatar: null });
  const p = db.createProject({ owner_id: u.id, installation_id: 9, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  db.updateProject(p, { sandbox_id: "fresh", setup: "ready", recipe: "version: 1", active: 1 });
  const id = db.createRun({ project_id: p, pr: 4, title: "t", head: "h", base: "b", base_ref: "main", token: "0".repeat(32) });
  db.updateRun(id, { check_run_id: 11 });
  const updates: { status?: string; conclusion?: string; title?: string }[] = [];
  const github = {
    pull: async () => ({ number: 4, state: "open", draft: false, head: { sha: "h" }, base: { ref: "main" }, labels: [] }),
    otherChecks: async () => {
      if (checks instanceof Error) throw checks;
      return checks;
    },
    comment: async () => 1,
    updateCheck: async (_i: number, _r: string, _id: number, f: { status?: string; conclusion?: string; title?: string }) => void updates.push(f),
  } as unknown as Github;
  const job = db.job(db.enqueue(p, "run", id))!;
  startJob(db, job.id);
  const deps = { db, github: () => github, config };
  const ask = () => awaitChecks(deps, db.project(p)!, db.run_(id)!);
  return { db, deps, job, id, updates, ask };
}

test("ci stage: pending CI leaves the neutral check of a head a person approved", async () => {
  const t = setup({ ...none, pending: ["check"] });
  t.db.setHold(1, 4, { approved_by: "tobi", approved_head: "h" });
  assert.equal((await t.ask()).kind, "wait");
  assert.deepEqual(t.updates, []);
});

test("ci stage: a saved red-CI skip publishes its conclusion and reason", async () => {
  const t = setup({ ...none, failed: ["check"] });
  const step = await t.ask();
  assert.equal(step.kind, "skip");
  if (step.kind !== "skip") return;
  // Rust commits this decision with the unstarted job's end.
  t.db.updateRun(t.id, { status: "done", outcome: "SKIP", error: step.reason });
  await drainRunPublications(t.deps);
  assert.equal(t.updates.at(-1)?.conclusion, "skipped");
  assert.equal(t.updates.at(-1)?.title, "Skipped: other checks failed first");
});

test("ci stage: a temporary GitHub failure asks the worker to wait", async () => {
  const t = setup(new Error("GitHub 502: bad gateway"));
  assert.deepEqual(await t.ask(), {
    kind: "wait", ms: CI_POLL_MS, line: "could not read the PR's other checks (GitHub 502: bad gateway): trying again",
  });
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
  assert.deepEqual(await gh.otherChecks(9, "acme/shop", "h"), { pending: [], failed: [], passed: ["buildkite/acme"], statuses: true });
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
