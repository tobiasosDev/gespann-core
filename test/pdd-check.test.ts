import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp, recoverCiSkippedRuns } from "../src/server/app.ts";
import { type GithubApp, loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import { type CheckRun, Github, GithubError, GithubRateLimited, type OtherChecks, otherChecks, type PullRequest } from "../src/server/github.ts";
import { internalToken } from "../src/server/internal.ts";
import { awaitChecks, CI_MAX_WAIT_MS, CI_POLL_MS, ciDecision, drainRunPublications } from "../src/server/jobs.ts";
import { PDD_FILE, proofStop } from "../src/verify/pdd.ts";
import { promptFor } from "../src/verify/prompt.ts";
import {
  hasPddReport,
  parseRecipe,
  PDD_DEFAULT_CHECK_APP,
  PDD_MAX_CHECK_NAME,
  recipeLine,
  recipePddCheck,
  type RecipeError,
} from "../src/verify/recipe.ts";
import { finish, prepare, type RunContext } from "../src/verify/run.ts";
import { setupCopyHttp } from "./fixtures/copy-http.ts";
import { startJob } from "./jobs.ts";

setupCopyHttp();

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a5f3d2b50000000049454e44ae426082", "hex");

const BASE_RECIPE = `
version: 1
trigger:
  paths: ["src/**"]
  label: test-me
env:
  up: "true"
  down: "true"
  url: $TEST_COPY_URL
`;

const SAMPLE_PLAN = `Status: ready to prove

# \`proofGate\` Specification

## Limits

- Browser timers may drift in background tabs.

**Trust boundary:** Client-side state must survive reload after the proof check succeeds.
`;

function recipeProblems(text: string): string[] {
  try {
    parseRecipe(text);
  } catch (err) {
    return (err as RecipeError).problems;
  }
  return [];
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.test",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.test",
    },
  }).trim();
}

function makeGitRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gespann-pdd-check-repo-")));
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "user.email", "test@example.test"]);
  return dir;
}

const ghCheck = (
  name: string,
  status: string,
  conclusion: string | null = null,
  app: { id?: number; slug?: string } | null = { id: 15368, slug: "github-actions" },
): CheckRun => ({ name, status, conclusion, app });

function setupHosted(recipe: string, checks: OtherChecks | Error, opts: { parallelCi?: boolean; gate?: number } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "gespann-pdd-check-"));
  const config = loadConfig({ DATA_DIR: dataDir, ...(opts.parallelCi ? { PARALLEL_CI: "1" } : {}) });
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "owner", name: null, avatar: null });
  db.setRepos(u.id, [{ role: "manage", repo_id: 1, installation_id: 9, account: "acme", full_name: "acme/shop", private: true, default_branch: "main" }]);
  const p = db.createProject({ owner_id: u.id, installation_id: 9, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  db.updateProject(p, { sandbox_id: "fresh", setup: "ready", recipe, active: 1, ...(opts.gate !== undefined ? { gate: opts.gate } : {}) });
  const id = db.createRun({ project_id: p, pr: 4, title: "Fix checkout", head: "head111", base: "base000", base_ref: "main", token: "0".repeat(32) });
  db.updateRun(id, { check_run_id: 11 });
  const updates: { status?: string; conclusion?: string; title?: string; summary?: string }[] = [];
  let commentCalls = 0;
  const pull: PullRequest = {
    number: 4,
    node_id: "PR_node",
    title: "Fix checkout",
    body: "Updates checkout logic",
    state: "open",
    draft: false,
    head: { sha: "head111", ref: "feat/checkout", repo: { full_name: "acme/shop" } },
    base: { sha: "base000", ref: "main", repo: { id: 1, full_name: "acme/shop" } },
    labels: [],
    html_url: "https://github.com/acme/shop/pull/4",
  };
  const files = ["src/app.ts"];
  let currentChecks = checks;
  const github = {
    pull: async () => pull,
    otherChecks: async () => {
      if (currentChecks instanceof Error) throw currentChecks;
      return currentChecks;
    },
    createCheck: async () => 12,
    comment: async () => ++commentCalls,
    updateComment: async () => undefined,
    updateCheck: async (_i: number, _r: string, _id: number, f: { status?: string; conclusion?: string; title?: string; summary?: string }) => void updates.push(f),
    matchChangedFiles: async (_installation: number, _repo: string, _pr: PullRequest, matches: (file: string) => boolean) => (files.some(matches) ? "match" : "no-match"),
    earlierCiFailures: async () => [],
  } as unknown as Github;
  const job = db.job(db.enqueue(p, "run", id))!;
  startJob(db, job.id);
  const deps = { db, github: () => github, githubReady: () => true, config };
  const app = createApp(deps);
  const ask = (runId = id, jobId = job.id) =>
    awaitChecks(deps, db.job(jobId)!, db.project(p)!, db.run_(runId)!, (line) => db.appendLog(jobId, line));
  const decide = (runId = id, jobId = job.id) =>
    ciDecision(deps, db.job(jobId)!, db.project(p)!, db.run_(runId)!);
  const cleanup = async () => {
    await db.close();
    rmSync(dataDir, { recursive: true, force: true });
  };
  return {
    db,
    deps,
    app,
    user: u,
    projectId: p,
    runId: id,
    job,
    updates,
    pull,
    files,
    ask,
    decide,
    cleanup,
    commentCalls: () => commentCalls,
    setChecks: (next: OtherChecks | Error) => {
      currentChecks = next;
    },
  };
}

test("recipe: pdd.check parses string and mapping forms, alone or with report/ci, and rejects invalid inputs", () => {
  const checkOnly = parseRecipe(`${BASE_RECIPE}pdd:\n  check: proof-gate\n`);
  assert.deepEqual(checkOnly.pdd, { check: { name: "proof-gate", app: PDD_DEFAULT_CHECK_APP } });
  assert.equal(hasPddReport(checkOnly.pdd), false);
  assert.deepEqual(recipePddCheck(`${BASE_RECIPE}pdd:\n  check: proof-gate\n`), { name: "proof-gate", app: "github-actions" });

  const customApp = parseRecipe(`${BASE_RECIPE}pdd:\n  check:\n    name: "Formal Proof / Lean"\n    app: custom-ci-1\n`);
  assert.deepEqual(customApp.pdd, { check: { name: "Formal Proof / Lean", app: "custom-ci-1" } });
  assert.equal(hasPddReport(customApp.pdd), false);

  const withReport = parseRecipe(`${BASE_RECIPE}pdd:\n  report: plans/spec.md\n  check: proof-gate\n`);
  assert.deepEqual(withReport.pdd, { report: "plans/spec.md", check: { name: "proof-gate", app: "github-actions" } });
  assert.equal(hasPddReport(withReport.pdd), true);

  const withCi = parseRecipe(`${BASE_RECIPE}pdd:\n  ci: pdd-report.md\n  check:\n    name: proof-gate\n`);
  assert.deepEqual(withCi.pdd, { ci: "pdd-report.md", check: { name: "proof-gate", app: "github-actions" } });
  assert.equal(hasPddReport(withCi.pdd), true);

  // Report-only and no-pdd keep existing behavior.
  const reportOnly = parseRecipe(`${BASE_RECIPE}pdd: plans/spec.md\n`);
  assert.equal(reportOnly.pdd?.check, undefined);
  assert.equal(hasPddReport(reportOnly.pdd), true);
  assert.equal(recipePddCheck(`${BASE_RECIPE}pdd: plans/spec.md\n`), null);
  assert.equal(recipePddCheck(BASE_RECIPE), null);
  assert.equal(recipePddCheck(null), null);

  for (const bad of [
    "pdd:\n  check: ''",
    "pdd:\n  check: null",
    `pdd:\n  check: "${"a".repeat(PDD_MAX_CHECK_NAME + 1)}"`,
    'pdd:\n  check: "line1\\nline2"',
    'pdd:\n  check: "bad\\x00char"',
    "pdd:\n  check:\n    name: proof\n    app: Bad_App",
    "pdd:\n  check:\n    name: proof\n    app: github_actions",
    `pdd:\n  check:\n    name: proof\n    app: ${"a".repeat(40)}`,
    "pdd:\n  check:\n    name: proof\n    extra: 1",
    "pdd:\n  check:\n    app: github-actions",
    `pdd:\n  check: proof\n  tree: ${"a".repeat(40)}`,
    "pdd: {}",
  ]) {
    const probs = recipeProblems(`${BASE_RECIPE}${bad}\n`);
    assert.ok(probs.length > 0, `expected recipe error for: ${bad}`);
  }

  // Startup repair cannot remove or alter pdd.check.
  const dir = mkdtempSync(join(tmpdir(), "gespann-pdd-check-repair-"));
  try {
    const before = join(dir, "before.yml");
    const after = join(dir, "after.yml");
    writeFileSync(before, `${BASE_RECIPE}pdd:\n  check: proof-gate\n`);
    writeFileSync(after, BASE_RECIPE);
    const out = JSON.parse(recipeLine(after, before)) as { ok: boolean; error?: string };
    assert.equal(out.ok, false);
    assert.match(out.error ?? "", /startup repair changed pdd/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("check-only recipe avoids loadPdd, writes no pdd.json, and attaches no phantom judged.pdd", async (t) => {
  const repo = makeGitRepo();
  const work = mkdtempSync(join(tmpdir(), "gespann-pdd-check-work-"));
  const out = mkdtempSync(join(tmpdir(), "gespann-pdd-check-out-"));
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  });

  mkdirSync(join(repo, ".gespann"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  const recipePath = join(repo, ".gespann", "verify.yml");
  writeFileSync(recipePath, `${BASE_RECIPE}pdd:\n  check: proof-gate\n`);
  writeFileSync(join(repo, "src", "app.ts"), "export const x = 1;\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "base"]);
  const base = git(repo, ["rev-parse", "HEAD"]);
  writeFileSync(join(repo, "src", "app.ts"), "export const x = 2;\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "change"]);
  const head = git(repo, ["rev-parse", "HEAD"]);

  const prompt = promptFor("tester", {
    recipeFile: recipePath,
    repoDir: repo,
    repo: "acme/shop",
    base,
    head,
    work,
    out,
    pr: 1,
    url: process.env.TEST_COPY_URL!,
    criteria: "Change x",
  });
  assert.doesNotMatch(prompt, /PDD Kit report/i);
  assert.equal(existsSync(join(work, PDD_FILE)), false, "check-only must not write pdd.json");

  const ctx: RunContext = { root: repo, recipeFile: recipePath, pr: "1", head, base, run: "111111111111", work, out };
  const parsed = parseRecipe(readFileSync(recipePath, "utf8"));
  await prepare(ctx, parsed);
  writeFileSync(join(out, "shot.png"), PNG);
  writeFileSync(
    join(out, "verdict.json"),
    JSON.stringify({
      verdict: "PASS",
      summary: "Works.",
      checks: [{ expect: "Page loads", observed: "Loaded", result: "pass", proof: ["shot.png"] }],
      proof: ["shot.png"],
    }),
  );
  const finished = await finish(ctx, parsed, 1000);
  assert.equal(finished.outcome, "PASS");
  assert.equal(finished.judged.pdd, undefined, "check-only must not attach phantom judged.pdd");
});

test("otherChecks keeps numeric producer intact while preserving actual app slug and raw status/conclusion", () => {
  const c = otherChecks(
    [
      ghCheck("proof-gate", "completed", "failure", { id: 15368, slug: "github-actions" }),
      ghCheck("numeric-only", "completed", "success", { id: 15368 }),
      ghCheck("cancelled-proof", "completed", "cancelled", { id: 15368, slug: "github-actions" }),
    ],
    [{ context: "proof-gate", state: "success", creator: { id: 15368 } }],
  );
  const byName = (source: "check" | "status", name: string) => c.observations?.find((o) => o.check.source === source && o.check.name === name);
  const pg = byName("check", "proof-gate");
  assert.equal(pg?.check.producer, "15368", "numeric app ID stays intact for ordinary CI");
  assert.equal(pg?.app, "github-actions", "actual app slug preserved separately");
  assert.equal(pg?.status, "completed");
  assert.equal(pg?.conclusion, "failure");

  const numOnly = byName("check", "numeric-only");
  assert.equal(numOnly?.check.producer, "15368");
  assert.equal(numOnly?.app, null, "numeric app ID must never be equated with a slug");

  const cancelled = byName("check", "cancelled-proof");
  assert.equal(cancelled?.result, "failed", "ordinary CI still treats cancelled as failed");
  assert.equal(cancelled?.conclusion, "cancelled", "raw conclusion preserved for proof-check evaluation");

  const status = byName("status", "proof-gate");
  assert.equal(status?.check.source, "status");
  assert.equal(status?.app, undefined);
});

test("admission: configured proof check failure skips immediately even with parallelCi and masked optional checks, with zero comments on ungated PR", async (t) => {
  const recipe = `${BASE_RECIPE}pdd:\n  check: proof-gate\n`;
  // Simulate required check 'ci/core' green masking optional 'proof-gate' failure in checks.failed.
  const masked: OtherChecks = {
    ...otherChecks([ghCheck("ci/core", "completed", "success", { id: 123, slug: "ci-app" }), ghCheck("proof-gate", "completed", "failure", { id: 15368, slug: "github-actions" })], []),
    failed: [],
    pending: [],
    ignored: ["proof-gate"],
  };
  const h = setupHosted(recipe, masked, { parallelCi: true });
  t.after(() => h.cleanup());

  assert.equal(await h.ask(), "skipped");
  const saved = h.db.run_(h.runId)!;
  assert.equal(saved.status, "done");
  assert.equal(saved.outcome, "SKIP");
  assert.equal(saved.verdict, null, "upstream proof failure never becomes a browser verdict");
  assert.equal(h.commentCalls(), 0, "check-only publication writes no PR comment on ungated PR");

  const stop = proofStop(saved);
  assert.deepEqual(stop, { check: "proof-gate", app: "github-actions", state: "failed" });
  assert.equal(h.updates.at(-1)?.status, "completed");
  assert.equal(h.updates.at(-1)?.conclusion, "skipped");
  assert.match(h.updates.at(-1)?.title ?? "", /proof-gate/i);
  assert.match(h.updates.at(-1)?.summary ?? "", /proof-gate/);

  // Real GitHub withRequiredChecks path end-to-end:
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  const gh = new Github(
    { appId: "1", slug: "gespann", privateKey: key, webhookSecret: "w", clientId: "c", clientSecret: "s" },
    (async (url: string) => {
      const { pathname } = new URL(url);
      if (pathname.endsWith("/access_tokens")) return json({ token: "t", expires_at: new Date(Date.now() + 3600_000).toISOString() });
      if (pathname.endsWith("/check-runs")) {
        return json({
          check_runs: [
            ghCheck("ci/core", "completed", "success", { id: 123, slug: "ci-app" }),
            ghCheck("proof-gate", "completed", "failure", { id: 15368, slug: "github-actions" }),
          ],
        });
      }
      if (pathname.endsWith("/status")) return json({ statuses: [] });
      if (pathname.endsWith("/rules/branches/main")) {
        return json([{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci/core", integration_id: 123 }] } }]);
      }
      if (pathname.endsWith("/branches/main")) {
        return json({ protected: true, protection: { required_status_checks: { contexts: [], checks: [] } } });
      }
      return json({}, 404);
    }) as typeof fetch,
  );
  const fetched = await gh.otherChecks(9, "acme/shop", "head111", h.db, "main");
  assert.deepEqual(fetched.failed, [], "required checks masked optional proof-gate");
  assert.deepEqual(fetched.ignored, ["proof-gate"]);

  const h2 = setupHosted(recipe, fetched, { parallelCi: true });
  t.after(() => h2.cleanup());
  const { decision } = await h2.decide();
  assert.equal(decision.kind, "skip");
  if (decision.kind === "skip") {
    assert.deepEqual(decision.failed, [{ source: "check", name: "proof-gate", producer: "15368", app: "github-actions", proof: "failed" }]);
  }
});

test("admission: namesake status, wrong app, missing slug, ambiguous, pending, and non-failure conclusions are never false pass or false failure", async (t) => {
  const recipe = `${BASE_RECIPE}pdd:\n  check: proof-gate\n`;
  const cases: { label: string; checks: OtherChecks | Error; why: string }[] = [
    { label: "namesake commit status success", checks: otherChecks([], [{ context: "proof-gate", state: "success", creator: { id: 15368 } }]), why: "other app" },
    { label: "namesake commit status failure", checks: otherChecks([], [{ context: "proof-gate", state: "failure", creator: { id: 15368 } }]), why: "other app" },
    { label: "wrong app slug success", checks: otherChecks([ghCheck("proof-gate", "completed", "success", { id: 99, slug: "other-app" })], []), why: "other app" },
    { label: "wrong app slug failure", checks: otherChecks([ghCheck("proof-gate", "completed", "failure", { id: 99, slug: "other-app" })], []), why: "other app" },
    { label: "numeric app id without slug", checks: otherChecks([ghCheck("proof-gate", "completed", "success", { id: 15368 })], []), why: "other app" },
    { label: "absent check", checks: otherChecks([ghCheck("build", "completed", "success")], []), why: "missing" },
    { label: "pending check", checks: otherChecks([ghCheck("proof-gate", "in_progress", null)], []), why: "pending" },
    {
      label: "ambiguous duplicate matches",
      checks: otherChecks([ghCheck("proof-gate", "completed", "success"), ghCheck("proof-gate", "completed", "success")], []),
      why: "ambiguous",
    },
    { label: "cancelled", checks: otherChecks([ghCheck("proof-gate", "completed", "cancelled")], []), why: "cancelled" },
    { label: "timed_out", checks: otherChecks([ghCheck("proof-gate", "completed", "timed_out")], []), why: "timed out" },
    { label: "skipped", checks: otherChecks([ghCheck("proof-gate", "completed", "skipped")], []), why: "skipped" },
    { label: "neutral", checks: otherChecks([ghCheck("proof-gate", "completed", "neutral")], []), why: "neutral" },
    { label: "stale", checks: otherChecks([ghCheck("proof-gate", "completed", "stale")], []), why: "stale" },
    { label: "check runs permission denied", checks: { ...otherChecks([], []), checkRuns: false, complete: false }, why: "unreadable" },
    { label: "GitHub 502 error", checks: new GithubError(502, "bad gateway"), why: "unreadable" },
  ];

  for (const tc of cases) {
    // Only test the cases without unrelated red CI in this loop (wrong app failure / status failure have unrelated red CI!).
    if (tc.label === "namesake commit status failure" || tc.label === "wrong app slug failure") continue;

    // 1. Before timeout (even with parallelCi = true): must wait, never go and never false fail.
    const hWait = setupHosted(recipe, tc.checks, { parallelCi: true });
    t.after(() => hWait.cleanup());
    const first = await hWait.decide();
    assert.equal(first.decision.kind, "wait", `${tc.label}: must wait before timeout`);

    // 2. At CI_MAX_WAIT_MS: must skip as inconclusive (not failed), with typed marker and no verdict.
    const hTimeout = setupHosted(recipe, tc.checks, { parallelCi: true });
    t.after(() => hTimeout.cleanup());
    hTimeout.db.updateRun(hTimeout.runId, { created: new Date(Date.now() - CI_MAX_WAIT_MS - 1000).toISOString() });
    assert.equal(await hTimeout.ask(), "skipped", `${tc.label}: skips at timeout`);
    const saved = hTimeout.db.run_(hTimeout.runId)!;
    assert.equal(saved.outcome, "SKIP");
    assert.equal(saved.verdict, null);
    assert.deepEqual(proofStop(saved), { check: "proof-gate", app: "github-actions", state: "inconclusive", why: tc.why }, tc.label);
    assert.equal(hTimeout.updates.at(-1)?.conclusion, "skipped", `${tc.label}: keeps ordinary check conclusion`);
    assert.doesNotMatch(hTimeout.updates.at(-1)?.summary ?? "", /Commit statuses: read/, `${tc.label}: does not use generic unread CI prose`);
  }
});

test("admission: does not hold up unrelated red CI for an hour when proof check is pending or absent", async (t) => {
  const recipe = `${BASE_RECIPE}pdd:\n  check: proof-gate\n`;
  for (const checks of [
    otherChecks([ghCheck("proof-gate", "in_progress", null), ghCheck("build", "completed", "failure")], []),
    otherChecks([ghCheck("build", "completed", "failure")], []),
    otherChecks([], [{ context: "proof-gate", state: "failure", creator: { id: 999 } }]),
    otherChecks([ghCheck("proof-gate", "completed", "failure", { id: 99, slug: "other-app" })], []),
  ]) {
    const h = setupHosted(recipe, checks);
    t.after(() => h.cleanup());
    assert.equal(await h.ask(), "skipped", "unrelated red CI skips immediately");
    const saved = h.db.run_(h.runId)!;
    assert.equal(saved.outcome, "SKIP");
    assert.equal(proofStop(saved), null, "unrelated red CI is NOT labeled as a proof-check stop");
  }
});

test("admission: explicit proof check success falls through to normal CI and triage, never producing a pass on its own", async (t) => {
  const recipe = `${BASE_RECIPE}pdd:\n  check: proof-gate\n`;

  // 1. Proof green + unrelated pending CI -> waits for unrelated CI (not parallelCi).
  const h1 = setupHosted(recipe, otherChecks([ghCheck("proof-gate", "completed", "success"), ghCheck("lint", "in_progress", null)], []));
  t.after(() => h1.cleanup());
  const d1 = await h1.decide();
  assert.equal(d1.decision.kind, "wait");
  if (d1.decision.kind === "wait") assert.match(d1.decision.line, /waiting for the PR's other checks: lint/);

  // 2. Proof green + unrelated red CI -> skips for unrelated CI, NOT proof stop.
  const h2 = setupHosted(recipe, otherChecks([ghCheck("proof-gate", "completed", "success"), ghCheck("lint", "completed", "failure")], []));
  t.after(() => h2.cleanup());
  assert.equal(await h2.ask(), "skipped");
  assert.equal(proofStop(h2.db.run_(h2.runId)!), null);

  // 3. Proof green + docs-only PR -> skipped by pre-boot triage without sandbox!
  const h3 = setupHosted(recipe, otherChecks([ghCheck("proof-gate", "completed", "success")], []));
  t.after(() => h3.cleanup());
  h3.files[0] = "README.md";
  const d3 = await h3.decide();
  assert.equal(d3.decision.kind, "skip");
  if (d3.decision.kind === "skip") assert.match(d3.decision.reason, /non-runtime files/);

  // 4. Proof green + runtime files + all CI green -> goes to sandbox (status still queued, no verdict yet).
  const h4 = setupHosted(recipe, otherChecks([ghCheck("proof-gate", "completed", "success"), ghCheck("lint", "completed", "success")], []));
  t.after(() => h4.cleanup());
  assert.equal(await h4.ask(), "go");
  assert.equal(h4.db.run_(h4.runId)?.status, "queued");
  assert.equal(h4.db.run_(h4.runId)?.outcome, null);
  assert.equal(h4.db.run_(h4.runId)?.verdict, null);
});

test("recovery: failed proof check and timed-out absent/pending proof check recover only on unambiguous configured-app success, with no retry loop", async (t) => {
  const recipe = `${BASE_RECIPE}pdd:\n  check:\n    name: proof-gate\n    app: github-actions\n`;

  for (const mode of ["failed", "timeout-missing", "timeout-pending", "timeout-cancelled"] as const) {
    const initial =
      mode === "failed"
        ? otherChecks([ghCheck("proof-gate", "completed", "failure", { id: 15368, slug: "github-actions" })], [])
        : mode === "timeout-missing"
          ? otherChecks([ghCheck("build", "completed", "success")], [])
          : mode === "timeout-pending"
            ? otherChecks([ghCheck("proof-gate", "in_progress", null, { id: 15368, slug: "github-actions" })], [])
            : otherChecks([ghCheck("proof-gate", "completed", "cancelled", { id: 15368, slug: "github-actions" })], []);

    const h = setupHosted(recipe, initial);
    t.after(() => h.cleanup());
    if (mode !== "failed") {
      h.db.updateRun(h.runId, { created: new Date(Date.now() - CI_MAX_WAIT_MS - 1000).toISOString() });
    }
    assert.equal(await h.ask(), "skipped", mode);

    // Must NOT recover on: same state, wrong app, numeric-only without slug, namesake status, skipped/neutral, ambiguous, unreadable.
    for (const bad of [
      initial,
      otherChecks([ghCheck("proof-gate", "completed", "success", { id: 999, slug: "other-app" })], []),
      otherChecks([ghCheck("proof-gate", "completed", "success", { id: 15368 })], []),
      otherChecks([], [{ context: "proof-gate", state: "success", creator: { id: 15368 } }]),
      otherChecks([ghCheck("proof-gate", "completed", "skipped", { id: 15368, slug: "github-actions" })], []),
      otherChecks([ghCheck("proof-gate", "completed", "neutral", { id: 15368, slug: "github-actions" })], []),
      otherChecks([ghCheck("proof-gate", "completed", "success"), ghCheck("proof-gate", "completed", "success")], []),
      { ...otherChecks([], []), checkRuns: false as const, complete: false },
    ]) {
      h.setChecks(bad);
      await recoverCiSkippedRuns(h.deps, 0);
      assert.equal(h.db.runsOfPr(h.projectId, 4).length, 1, `${mode}: must not recover on invalid proof signal`);
    }

    // Recovers EXACTLY ONCE when configured app reports unambiguous completed success on the same head.
    h.setChecks(otherChecks([ghCheck("proof-gate", "completed", "success", { id: 15368, slug: "github-actions" }), ghCheck("build", "completed", "success")], []));
    await Promise.all([recoverCiSkippedRuns(h.deps, 0), recoverCiSkippedRuns(h.deps, 0)]);
    const runs = h.db.runsOfPr(h.projectId, 4);
    assert.equal(runs.length, 2, `${mode}: concurrent recovery creates exactly one replacement run`);
    const replacement = runs[0]!;
    assert.equal(replacement.status, "queued");
    assert.equal(replacement.head, "head111");
    assert.equal(proofStop(runs[1]!)?.state, mode === "failed" ? "failed" : "inconclusive");

    // Replacement run now passes admission!
    const repJob = h.db.jobOfRun(replacement.id)!;
    startJob(h.db, repJob.id);
    assert.equal(await h.ask(replacement.id, repJob.id), "go", `${mode}: recovered run proceeds to sandbox`);
  }
});

test("protocol 2 durable worker path + run detail API + MCP get_run expose proof_stop and structured issue without report or command text", async (t) => {
  const recipe = `${BASE_RECIPE}pdd:\n  report: plans/spec.md\n  check: proof-gate\n`;
  const h = setupHosted(recipe, otherChecks([ghCheck("proof-gate", "completed", "failure", { id: 15368, slug: "github-actions" })], []));
  t.after(() => h.cleanup());

  // 1. Call protocol 2 /internal/runs/:id/ci-decision (what the Rust orchestrator calls).
  const internalRes = await h.app.request(`/internal/runs/${h.runId}/ci-decision`, {
    method: "POST",
    headers: {
      Host: "localhost",
      Authorization: `Bearer ${internalToken(h.deps.config.sessionSecret)}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ jobId: h.job.id, protocol: 2 }),
  });
  assert.equal(internalRes.status, 200);
  const decision = (await internalRes.json()) as { kind: string; reason: string; failed?: unknown[] };
  assert.equal(decision.kind, "skip");
  assert.deepEqual(decision.failed, [{ source: "check", name: "proof-gate", producer: "15368", app: "github-actions", proof: "failed" }]);
  assert.equal(h.db.run_(h.runId)?.status, "queued", "protocol 2 lets the worker apply the skip under its lease");

  // 2. Simulate the Rust worker's `Db::skip_ci` SQL update directly.
  h.db.sql
    .prepare("update runs set status = 'done', outcome = 'SKIP', finished = ?, error = ?, ci_failed = ? where id = ? and status = 'queued'")
    .run(new Date().toISOString(), decision.reason, JSON.stringify(decision.failed), h.runId);
  h.db.sql.prepare("update jobs set status = 'done', finished = ? where id = ?").run(new Date().toISOString(), h.job.id);

  // Trigger queue_ci_skip_check must have queued a check-only write!
  const checkWrites = h.db.sql.prepare("select run_id, check_id from run_check_writes").all() as { run_id: number; check_id: number }[];
  assert.deepEqual(checkWrites.map((w) => ({ ...w })), [{ run_id: h.runId, check_id: 11 }]);

  // Drain publications -> completes GitHub check without posting any PR comment!
  await drainRunPublications(h.deps);
  assert.equal(h.updates.at(-1)?.conclusion, "skipped");
  assert.match(h.updates.at(-1)?.title ?? "", /proof-gate/);
  assert.equal(h.commentCalls(), 0);

  // 3. Run detail API (/api/runs/:id) exposes proof_stop; list API (/api/projects/:id/runs) too.
  const session = "s".repeat(64);
  h.db.createSession(session, h.user.id);
  const detailRes = await h.app.request(`/api/runs/${h.runId}`, { headers: { Cookie: `gs=${session}` } });
  assert.equal(detailRes.status, 200);
  const detail = (await detailRes.json()) as Record<string, unknown>;
  assert.deepEqual(detail.proof_stop, { check: "proof-gate", app: "github-actions", state: "failed" });
  const listRes = await h.app.request(`/api/projects/${h.projectId}/runs`, { headers: { Cookie: `gs=${session}` } });
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as { runs: Record<string, unknown>[] };
  assert.deepEqual(listBody.runs[0]?.proof_stop, { check: "proof-gate", app: "github-actions", state: "failed" });

  // 4. MCP get_run exposes proof_stop + proof_failed issue, no report/command text, no pdd report block.
  const tok = h.db.createToken(h.user.id, "agent").token;
  const mcpRes = await h.app.request("/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_run", arguments: { run_id: h.runId } } }),
  });
  assert.equal(mcpRes.status, 200);
  const mcpBody = (await mcpRes.json()) as { result: { structuredContent: Record<string, unknown> } };
  const sc = mcpBody.result.structuredContent;
  assert.deepEqual(sc.proof_stop, { check: "proof-gate", app: "github-actions", state: "failed" });
  assert.equal("pdd" in sc, false, "skipped run never quotes or attaches report metadata");
  const issues = sc.issues as { kind: string; text: string }[];
  assert.equal(issues.length, 1);
  assert.equal(issues[0]?.kind, "proof_failed");
  assert.match(issues[0]?.text ?? "", /proof-gate/);

  // 4b. Inconclusive timeout exposes proof_stop with why and MCP issue kind "proof_missing".
  const inc = setupHosted(recipe, otherChecks([], []));
  t.after(() => inc.cleanup());
  inc.db.updateRun(inc.runId, { created: new Date(Date.now() - CI_MAX_WAIT_MS - 1000).toISOString() });
  assert.equal(await inc.ask(), "skipped");
  const incTok = inc.db.createToken(inc.user.id, "agent").token;
  const incMcp = (await (await inc.app.request("/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${incTok}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_run", arguments: { run_id: inc.runId } } }),
  })).json()) as { result: { structuredContent: Record<string, unknown> } };
  assert.deepEqual(incMcp.result.structuredContent.proof_stop, { check: "proof-gate", app: "github-actions", state: "inconclusive", why: "missing" });
  assert.equal((incMcp.result.structuredContent.issues as { kind: string }[])[0]?.kind, "proof_missing");

  // 5. Ordinary run without proof stop omits proof_stop from both API and MCP.
  const ordinary = setupHosted(BASE_RECIPE, otherChecks([ghCheck("build", "completed", "failure")], []));
  t.after(() => ordinary.cleanup());
  assert.equal(await ordinary.ask(), "skipped");
  const ordSess = "o".repeat(64);
  ordinary.db.createSession(ordSess, ordinary.user.id);
  const ordDetail = (await (await ordinary.app.request(`/api/runs/${ordinary.runId}`, { headers: { Cookie: `gs=${ordSess}` } })).json()) as Record<string, unknown>;
  assert.equal("proof_stop" in ordDetail, false);
  const ordTok = ordinary.db.createToken(ordinary.user.id, "agent").token;
  const ordMcp = (await (await ordinary.app.request("/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${ordTok}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_run", arguments: { run_id: ordinary.runId } } }),
  })).json()) as { result: { structuredContent: Record<string, unknown> } };
  assert.equal("proof_stop" in ordMcp.result.structuredContent, false);
});

test("security: untrusted prose in run.error cannot forge proofStop, and unreviewed PR head recipe cannot bypass saved pdd.check", async (t) => {
  // Prose alone without validated typed marker in ci_failed never yields proofStop.
  assert.equal(
    proofStop({
      outcome: "SKIP",
      verdict: null,
      ci_failed: JSON.stringify([{ source: "check", name: "proof-gate", producer: "15368" }]),
    }),
    null,
  );
  assert.equal(
    proofStop({
      outcome: "SKIP",
      verdict: null,
      ci_failed: JSON.stringify(["the PR's other checks failed first: proof check proof-gate (github-actions) failed"]),
    }),
    null,
  );
  assert.equal(
    proofStop({
      outcome: "SKIP",
      verdict: null,
      ci_failed: JSON.stringify([{ source: "status", name: "proof-gate", producer: "15368", app: "github-actions", proof: "failed" }]),
    }),
    null,
  );
  assert.equal(
    proofStop({
      outcome: "SKIP",
      verdict: JSON.stringify({ verdict: "PASS" }),
      ci_failed: JSON.stringify([{ source: "check", name: "proof-gate", producer: "15368", app: "github-actions", proof: "failed" }]),
    }),
    null,
  );

  // Even when a project has both pdd.check and pdd.report with open assumptions,
  // proof check success runs normal advisory report loading.
  const repo = makeGitRepo();
  const work = mkdtempSync(join(tmpdir(), "gespann-pdd-both-work-"));
  const out = mkdtempSync(join(tmpdir(), "gespann-pdd-both-out-"));
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  });
  mkdirSync(join(repo, ".gespann"), { recursive: true });
  mkdirSync(join(repo, "plans"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  const recipeText = `${BASE_RECIPE}pdd:\n  report: plans/spec.md\n  check: proof-gate\n`;
  writeFileSync(join(repo, ".gespann", "verify.yml"), recipeText);
  writeFileSync(join(repo, "plans", "spec.md"), SAMPLE_PLAN);
  writeFileSync(join(repo, "src", "app.ts"), "export const v = 1;\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "base"]);
  const base = git(repo, ["rev-parse", "HEAD"]);
  writeFileSync(join(repo, "src", "app.ts"), "export const v = 2;\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "pr"]);
  const head = git(repo, ["rev-parse", "HEAD"]);

  // Saved project recipe gates admission.
  const h = setupHosted(recipeText, otherChecks([ghCheck("proof-gate", "completed", "success")], []));
  t.after(() => h.cleanup());
  assert.equal(await h.ask(), "go");

  // Then promptFor loads the advisory report assumptions as usual!
  const prompt = promptFor("tester", {
    recipeFile: join(repo, ".gespann", "verify.yml"),
    repoDir: repo,
    repo: "acme/shop",
    base,
    head,
    work,
    out,
    pr: 4,
    url: process.env.TEST_COPY_URL!,
    criteria: "Update v",
  });
  assert.match(prompt, /Browser timers may drift in background tabs/);
  assert.equal(existsSync(join(work, PDD_FILE)), true);
});

test("rate limit during proof check wait respects cooldown and never loops immediately", async (t) => {
  const recipe = `${BASE_RECIPE}pdd:\n  check: proof-gate\n`;
  const retryAt = Date.now() + 180_000;
  const h = setupHosted(recipe, new GithubRateLimited(retryAt), { parallelCi: true });
  t.after(() => h.cleanup());
  const { decision, rateLimited } = await h.decide();
  assert.equal(rateLimited, true);
  assert.equal(decision.kind, "wait");
  if (decision.kind === "wait") {
    assert.ok(decision.ms >= 150_000, `expected cooldown wait, got ${decision.ms}`);
    assert.ok(decision.ms >= CI_POLL_MS);
  }
});
