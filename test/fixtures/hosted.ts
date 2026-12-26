import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../src/server/app.ts";
import { loadConfig } from "../../src/server/config.ts";
import { Db } from "../../src/server/db.ts";
import type { Github, OtherChecks, PullRequest } from "../../src/server/github.ts";
import { awaitChecks, ciDecision } from "../../src/server/jobs.ts";
import { startJob } from "../jobs.ts";

export const HOSTED_BASE_RECIPE = `
version: 1
trigger:
  paths: ["src/**"]
  label: test-me
env:
  up: "true"
  down: "true"
  url: $TEST_COPY_URL
`;

export function setupHosted(
  recipe: string,
  checks: OtherChecks | Error,
  opts: { shared?: boolean; parallelCi?: boolean; gate?: number; head?: string; base?: string; title?: string; login?: string } = {},
) {
  const dataDir = mkdtempSync(join(tmpdir(), "gespann-hosted-"));
  const config = loadConfig({ DATA_DIR: dataDir, ...(opts.parallelCi ? { PARALLEL_CI: "1" } : {}) });
  const path = join(config.dataDir, "test.sqlite");
  const db = new Db(opts.shared ? path : ":memory:");
  const head = opts.head ?? "head111";
  const base = opts.base ?? "base000";
  const title = opts.title ?? "Fix checkout";
  const u = db.upsertUser({ github_id: 1, login: opts.login ?? "owner", name: null, avatar: null });
  db.setRepos(u.id, [{ role: "manage", repo_id: 1, installation_id: 9, account: "acme", full_name: "acme/shop", private: true, default_branch: "main" }]);
  const p = db.createProject({ owner_id: u.id, installation_id: 9, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  db.updateProject(p, { sandbox_id: "fresh", setup: "ready", recipe, active: 1, ...(opts.gate !== undefined ? { gate: opts.gate } : {}) });
  const id = db.createRun({ project_id: p, pr: 4, title, head, base, base_ref: "main", token: "0".repeat(32) });
  db.updateRun(id, { check_run_id: 11 });
  const updates: { status?: string; conclusion?: string; title?: string; summary?: string }[] = [];
  let commentCalls = 0;
  const pull: PullRequest = {
    number: 4,
    node_id: "PR_node",
    title,
    body: "Updates checkout logic",
    state: "open",
    draft: false,
    head: { sha: head, ref: "feat/checkout", repo: { full_name: "acme/shop" } },
    base: { sha: base, ref: "main", repo: { id: 1, full_name: "acme/shop" } },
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
  const ask = (runId = id, jobId = job.id) => awaitChecks(deps, db.job(jobId)!, db.project(p)!, db.run_(runId)!, (line) => db.appendLog(jobId, line));
  const decide = (runId = id, jobId = job.id) => ciDecision(deps, db.job(jobId)!, db.project(p)!, db.run_(runId)!);
  const cleanup = async () => {
    await db.close();
    rmSync(dataDir, { recursive: true, force: true });
  };
  return {
    db, deps, app, user: u, projectId: p, id, runId: id, job, updates, pull, files, path, ask, decide, cleanup,
    commentCalls: () => commentCalls,
    setChecks: (next: OtherChecks | Error) => { currentChecks = next; },
  };
}
