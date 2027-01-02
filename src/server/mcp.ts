import { MAX_OVERVIEW_WEEKS, OVERVIEW_WEEKS, overview as statsOf, overviewWeeks } from "./overview.ts";
import { filterArtifact, filterEvidence } from "../verify/output.ts";
import { managesAccess, savedAccess } from "./access-policy.ts";
import { runSpans } from "./timings.ts";
import { retryRunSnapshot, StaleRunSnapshot } from "./observations.ts";
import { GrantCheckError, permits, roleNeeded } from "./roles.ts";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { sizeOfFile } from "../verify/sizes.ts";
import { pddNote, proofStop } from "../verify/pdd.ts";
import { preExisting, type Before, type Judged } from "../verify/verdict.ts";
import { conflictOf, issuesOf } from "./issues.ts";
import { CLIP, FORK_FAKES, RECIPE_PATCH } from "./comment.ts";
import { BRANCH_CHECK_PR, type Db, type Project, type Run, SIGN_IN_AGENTS, TESTER_NAMES } from "./db.ts";
import type { SignInLimits } from "./config.ts";
import { runComment, withPrLock } from "./gate.ts";
import type { PullRequest } from "./github.ts";
import { SKILL_ENTRY, SKILL_MD, SKILL_RESOURCE, SKILL_URI } from "./skill.ts";
import { BranchCheckError, type BranchTarget, isBranchCheck, queueBranchCheck, withoutPullRequest } from "./branch-check.ts";
import { LiteError, liteProject, queueLite, readTarget, rereadTarget, titleOf } from "./local.ts";
import { NO_MACOS, orchestratorState, servesMacos } from "./internal.ts";

/**
 * MCP server (Streamable HTTP, stateless JSON responses) for coding agents: the status of a run, its
 * issues, the review text, the screenshots and the recording. rerun tests a PR's current head again;
 * nothing here cancels or approves. The setup tools take a new person from sign-in to tested PRs
 * (GitHub App, tester sign-in, project, environment, PR testing) without secrets in the chat. It also
 * serves one agent skill (skill.ts): wait for the result, fix what the tester found, show the user what it saw.
 * gespann lite (docs/lite.md) offers verify instead of the setup tools: it tests a local branch.
 */

/** Who asks: a user sees the projects of repositories they can access; the operator sees all. */
/** `setup`: the person agreed that this sign-in or token sets gespann up; older ones only read and rerun. */
export type Viewer = { userId: number; setup?: boolean; write?: boolean } | { operator: true };

export interface McpDeps {
  beforeWrite?: () => Promise<boolean>;
  resolveGrant: (userId: number, repoId: number) => Promise<void>;
  db: Db;
  dataDir: string;
  baseUrl: string;
  /** The PR as GitHub has it now, and queueing a run of it; absent when the instance has no GitHub App. */
  pull?: (p: Project, pr: number) => Promise<PullRequest>;
  queueRun?: (p: Project, pr: PullRequest) => Promise<number>;
  /** Where a person installs the GitHub App on more repositories; null without a GitHub App. */
  installUrl?: () => string | null;
  /** The orchestrator runs: device sign-ins need it. */
  orchestratorUp?: () => boolean;
  /** How long connect_tester waits for the sign-in's link and code (default 20 s). */
  signInWaitMs?: number;
  /** Per-user hourly/daily device sign-in limits (default SIGN_IN_LIMITS). */
  signInLimits?: SignInLimits;
  /** gespann lite (docs/lite.md): local repositories, tested through verify. */
  lite?: LiteDeps;
  /** Quick checks of a pushed branch without a pull request (branch-check.ts), for the repositories this instance allows. */
  branchChecks?: {
    repos: string[];
    target: (p: Project, input: { branch?: unknown; base?: unknown }) => Promise<BranchTarget>;
  };
}

export interface LiteDeps {
  /** `LITE_ROOT`: verify accepts only repositories under it. */
  root: string;
  /** The lite user, who owns every lite project. */
  ownerId: number;
  /** The user's tester can run: Codex on an own endpoint, or the agent chosen in Settings. */
  codexReady: (userId: number) => boolean;
}

const VERSION = "0.3.2";
/** From 2025-06-18 on: tool results use resource_link for the recording. */
const PROTOCOLS = ["2025-11-25", "2025-06-18"];
const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
const VIDEO_TYPES: Record<string, string> = { ".mp4": "video/mp4", ".webm": "video/webm" };
/** Larger images come back as a link only: agents' context limits are far below this. */
const MAX_INLINE_IMAGE = 4 * 1024 * 1024;
/** An agent may start at most this many runs of one head: a test that cannot pass must not loop. A person can still rerun from the run page. */
export const MAX_RUNS_PER_HEAD = 3;

const INSTRUCTIONS =
  "gespann tests pull requests in a production-near copy of the app and writes a verdict (PASS, FAIL, BLOCKED, SKIP) with checks, screenshots and a recording. " +
  `After you open or push to a pull request in a repository gespann tests, read the skill ${SKILL_URI} (resources/read) and follow it: wait for the result, fix what the tester found, then show the user the result with screenshots. ` +
  "Start with get_run (repo + pr gives the newest run of a PR); its `issues` list what failed or blocked. For comparison_inconclusive, investigate both revisions with the same input and document the evidence in your report. Do not assume the product or recipe is at fault. For check_blocked or flag_untested in a repository with `.gespann/verify.yml` or repo test fixtures, update the recipe or fixture in the PR (read `recipe-patch.diff` with get_run_file when `recipe_patch` is present) rather than changing product code. An issue of kind pre_existing failed the same way on the base branch: it did not fail the run and is no fault of the PR, so fix it only when the PR is meant to. An issue of kind proof_failed or proof_missing means a proof check the recipe names (`proof_stop`) failed or did not report, so no browser test ran: fix that upstream check or its job as the issue's `fix` says, and do not change the app for it. An issue of kind merge_conflict means the PR was not tested because its branch conflicts with the base: update the branch and resolve the conflicts yourself, then push. Otherwise do not rebase or merge the base just to catch up: every run merges the PR into its base branch as it is when the run starts. When the base got changes after a PASS that may affect the PR, use rerun. get_review returns the PR comment, get_run_file a screenshot (as an image) or the recording (as a link), get_run_log the job log, get_stats what gespann found over the last weeks (real bugs, environment gaps, still failing) for one project or all. rerun tests the PR's current head again, e.g. after a run failed on something outside the PR or after you pushed a fix that did not start a run; it does nothing while a run of the PR is queued or running, and stops after " +
  `${MAX_RUNS_PER_HEAD} runs of the same head. A pull request from a fork is tested only after a maintainer comments \`/gespann test <full commit SHA of its head>\` on it, once per pushed head (the gespann/verify check names the exact command); rerun cannot start it, so tell the user instead. No tool cancels or approves anything. ` +
  "To set gespann up for a person or a repository it does not test yet, call setup_status and follow its `next` one step at a time (list_repos, add_project, connect_tester, prepare_project, start_pr_testing). connect_tester returns a link and a code: show both to the person. Never ask the person for a key or token in the chat; keys are pasted only in gespann's Settings or on the project page.";

const LITE_INSTRUCTIONS =
  "gespann lite tests a branch of a git repository on this machine in a production-near copy of the app and writes a verdict (PASS, FAIL, BLOCKED, SKIP) with checks, screenshots and a recording. " +
  "Commit your change on a branch, then call verify with the repository path, the branch and a short summary of what changed and how to see it (the tester reads it as the PR text). Only commits are tested, never uncommitted files. " +
  "verify answers a run_id: follow it with get_run until its status is done or failed (the first run of a repository also prepares the environment, which can take an hour). Its `issues` list what failed or blocked; get_review returns the review, get_run_file a screenshot (as an image) or the recording (as a link), get_run_log the job log. " +
  "After a fix, commit and call verify again. rerun tests the run's branch again as it is now, e.g. after a run failed on something outside the change. " +
  `verify and rerun stop after ${MAX_RUNS_PER_HEAD} runs of the same commit. No tool cancels or approves anything.`;

class ToolError extends Error {}

interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** rerun, verify (lite) and the setup tools that add, sign in, prepare or turn testing on change state; every other tool just reads. */
  writes?: true;
  /** Offered only by gespann lite. */
  lite?: true;
  /** Needs the GitHub App (the setup tools): not offered by gespann lite, whose projects come from verify. */
  github?: true;
  /** Offered only to someone who sees a repository with quick branch checks. */
  branchCheck?: true;
  call: (args: Record<string, unknown>, v: Viewer, d: McpDeps) => ToolResult | Promise<ToolResult>;
}

interface Content {
  type: string;
  [k: string]: unknown;
}

interface ToolResult {
  content: Content[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}


const json = (data: Record<string, unknown>): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }], structuredContent: data });

function visible(d: McpDeps, v: Viewer): Project[] {
  return "operator" in v ? d.db.allProjects() : d.db.projects(v.userId);
}

function projectOf(d: McpDeps, v: Viewer, ref: unknown): Project {
  const s = String(ref ?? "").trim();
  if (!s) throw new ToolError("give a project: its id or owner/repo");
  const p = visible(d, v).find((x) => String(x.id) === s || x.repo.toLowerCase() === s.toLowerCase() || (x.source !== null && x.source === s));
  if (!p) throw new ToolError(`no project ${JSON.stringify(s)} that you can see; list_projects shows yours`);
  return p;
}

function runOf(d: McpDeps, v: Viewer, args: Record<string, unknown>): { run: Run; project: Project } {
  if (args.run_id !== undefined) {
    const run = d.db.run_(Number(args.run_id));
    const project = run ? visible(d, v).find((p) => p.id === run.project_id) : undefined;
    if (!run || !project) throw new ToolError(`run ${String(args.run_id)} not found`);
    return { run, project };
  }
  if (args.repo !== undefined && args.pr !== undefined) {
    const project = projectOf(d, v, args.repo);
    const run = d.db.runsOfPr(project.id, Number(args.pr), 1)[0];
    if (!run) throw new ToolError(`gespann has no run for ${project.repo}#${String(args.pr)}`);
    return { run, project };
  }
  throw new ToolError("give run_id, or repo and pr");
}

const runUrl = (d: McpDeps, run: Run) => `${d.baseUrl}/runs/${run.id}`;
const fileUrl = (d: McpDeps, run: Run, file: string) => `${d.baseUrl}/proof/${run.token}/${encodeURIComponent(file)}`;
const judgedOf = (run: Run): Judged | null => (run.verdict ? (JSON.parse(run.verdict) as Judged) : null);
const filesOf = (run: Run): string[] => JSON.parse(run.files) as string[];
const kindOf = (file: string) => (IMAGE_TYPES[extname(file).toLowerCase()] ? "image" : VIDEO_TYPES[extname(file).toLowerCase()] ? "video" : "data");

function runRow(d: McpDeps, run: Run) {
  return filterEvidence({ run_id: run.id, ...(run.pr > BRANCH_CHECK_PR ? { quick_check: true } : { pr: run.pr }), ...(run.branch ? { branch: run.branch } : {}), title: run.title, head: run.head, base_ref: run.base_ref, status: run.status, outcome: run.outcome, created: run.created, finished: run.finished, error: run.error, conflict: conflictOf(run), url: runUrl(d, run) }, d.db.evidence(run.id));
}

const SHOW_SCREENSHOTS = 3;

/**
 * What a coding agent shows the person after a run: a few screenshots with what the tester saw on
 * each (what went wrong first, then goals, then passed checks), the video of the change and the run page.
 */
function showUser(d: McpDeps, run: Run, judged: Judged | null, files: string[], filter: (text: string) => string) {
  const images = new Set(files.filter((file) => kindOf(file) === "image").map(filter));
  const v = judged?.verdict;
  const items: { check: string; result: string; observed: string; proof?: string[] | undefined; before?: Before | undefined }[] = [
    ...(v?.checks ?? []).filter((c) => (c.result === "fail" || c.result === "blocked") && !preExisting(c)).map((c) => ({ check: c.expect, result: c.result as string, observed: c.observed, proof: c.proof })),
    // A passed check with its before picture from the base branch comes next: the pair shows the change.
    ...(v?.checks ?? []).filter((c) => c.result === "pass" && c.before).map((c) => ({ check: c.expect, result: c.result as string, observed: c.observed, proof: c.proof, before: c.before })),
    ...(v?.goals ?? []).map((g) => ({ check: `${g.issue}: ${g.goal}`, result: g.result as string, observed: g.observed, proof: g.proof })),
    ...(v?.references ?? []).filter((r) => r.target).map((r) => ({ check: `Looks like the target image from ${r.from || "the PR"}`, result: (r.result ?? "blocked") as string, observed: r.observed, proof: r.proof })),
    ...(v?.checks ?? []).filter((c) => c.result === "pass" && !c.before).map((c) => ({ check: c.expect, result: c.result as string, observed: c.observed, proof: c.proof })),
  ];
  const seen = new Set<string>();
  const screenshots: { url: string; check: string; result: string; observed: string; before?: { url: string; observed: string } }[] = [];
  for (const it of items) {
    const file = (it.proof ?? []).find((f) => images.has(f) && !seen.has(f));
    if (!file) continue;
    seen.add(file);
    const before = it.before?.proof?.find((f) => images.has(f));
    screenshots.push({ url: fileUrl(d, run, file), check: it.check, result: it.result, observed: it.observed, ...(before ? { before: { url: fileUrl(d, run, before), observed: it.before?.observed ?? "" } } : {}) });
    if (screenshots.length === SHOW_SCREENSHOTS) break;
  }
  // A video cut to one screen size (`change.size-phone-s.mp4`) is not the run's video.
  const videos = files.filter((f) => kindOf(f) === "video" && !sizeOfFile(f));
  const video = videos.includes(CLIP) ? CLIP : videos[0];
  return { screenshots, video: video && !run.media_cleared ? fileUrl(d, run, video) : null, run: runUrl(d, run) };
}

/** The merge gate for this run's PR, from gespann's own memory (no GitHub call). */
function mergeGate(d: McpDeps, p: Project, run: Run) {
  if (!p.gate || withoutPullRequest(p, run)) return { on: false };
  const h = d.db.hold(p.id, run.pr);
  return { on: true, ...(p.gate === 2 ? { mode: "confirmed" } : {}), held_as_draft: h?.held === 1, approved_by: h?.approved_by ?? null, approved_head: h?.approved_head ?? null };
}

/*
 * Setup: a new person gets from signing in to tested PRs through their coding agent, without the web
 * app, as far as no secret is involved. Keys are pasted only in Settings, so they never pass through
 * a chat; device sign-ins hand the agent a link and a code for the person instead.
 */

const SIGN_IN_TESTERS = ["codex", ...SIGN_IN_AGENTS] as const;
type SignInTester = (typeof SIGN_IN_TESTERS)[number];
const REPOS_NOTE = "After the app is installed on more repositories, GitHub sends the person back to gespann, whose sign-in reads the repository list again; repository access is also checked at least every five minutes while in use.";
const SETUP_LOG_LINES = 60;

/** The setup tools that change something need a sign-in or token the person allowed to do so. */
function mayChange(v: Viewer): void {
  if (!("operator" in v) && !v.setup)
    throw new ToolError(
      "this sign-in was allowed before agents could set gespann up, so it only reads runs and reruns. Sign in to gespann again to allow it (Claude Code: /mcp → gespann → Authenticate; Codex: codex mcp login gespann), or use a new token from Settings → Agent access",
    );
}

async function requireRole(d: McpDeps, v: Viewer, p: Project, required: "run" | "manage"): Promise<void> {
  if ("operator" in v) return;
  if (!p.source) await d.resolveGrant(v.userId, p.repo_id);
  if (!permits(d.db.projectRole(v.userId, p), required)) throw new ToolError(roleNeeded[required]);
}

function userOf(v: Viewer): number {
  if ("operator" in v) throw new ToolError("the admin token belongs to no person: sign in as the person who sets gespann up (OAuth, or a token from Settings → Agent access)");
  return v.userId;
}

const installOf = (d: McpDeps) => d.installUrl?.() ?? null;
const projectUrl = (d: McpDeps, p: Project) => `${d.baseUrl}/projects/${p.id}`;

function progressOf(raw: string | null): { url: string | null; code: string | null; lines: string } {
  try {
    return { url: null, code: null, lines: "", ...(JSON.parse(raw ?? "{}") as object) };
  } catch {
    return { url: null, code: null, lines: "" };
  }
}

/** A device sign-in of one tester: none, pending (with link and code once the CLI printed them), failed or connected. */
function signInOf(d: McpDeps, userId: number, who: SignInTester): { state: string; url: string | null; code: string | null; output: string } {
  if (who === "codex") {
    const c = d.db.codex(userId);
    const p = progressOf(c?.codex_login ?? null);
    return { state: c?.codex_state ?? "none", url: p.url, code: p.code, output: p.lines };
  }
  const k = d.db.agent(userId)?.[who];
  if (k?.connected) return { state: "connected", url: null, code: null, output: "" };
  return { state: k?.login?.state ?? "none", url: k?.login?.url ?? null, code: k?.login?.code ?? null, output: k?.login?.lines ?? "" };
}

function testerOf(d: McpDeps, userId: number) {
  const a = d.db.agent(userId);
  const provider = a?.agent ?? "codex";
  const sign = (SIGN_IN_TESTERS as readonly string[]).includes(provider) ? signInOf(d, userId, provider as SignInTester) : null;
  return {
    tester: provider,
    name: TESTER_NAMES[provider],
    ready: a?.ready ?? false,
    ...(sign && !a?.ready && sign.state !== "none" ? { sign_in: { state: sign.state, url: sign.url, code: sign.code } } : {}),
    settings_url: `${d.baseUrl}/settings`,
  };
}

/** The one next step for this person, optionally for one project they just touched. */
function nextFor(d: McpDeps, userId: number, only?: Project): string {
  if (!d.db.repos(userId).length)
    return `install the gespann GitHub App on the repository${installOf(d) ? `: ${installOf(d)}` : ""}. ${REPOS_NOTE} Then call setup_status again.`;
  const t = testerOf(d, userId);
  const projects = only ? [only] : d.db.projects(userId);
  // A teammate's project is prepared with its owner's tester; the person's own matters for their own projects and ones they may still add.
  const ownNeeded = only ? only.owner_id === userId : projects.some((p) => p.owner_id === userId) || d.db.repos(userId).some((r) => r.role === "manage" && !d.db.projectByRepoId(r.repo_id));
  if (!t.ready && ownNeeded) {
    if (t.tester === "openrouter" || t.tester === "claude")
      return `the tester ${t.name} needs a key: the person pastes it in gespann's Settings (${t.settings_url}); never ask for it in the chat. Or call connect_tester to sign in Codex with a ChatGPT plan instead.`;
    if (t.sign_in?.state === "pending" && t.sign_in.code) return `the person still has to open ${t.sign_in.url} and enter the code ${t.sign_in.code}; then call setup_status again`;
    return "connect the tester agent that tests the PRs: call connect_tester and show the person the link and code it returns";
  }
  if (!projects.length && d.db.repos(userId).some((r) => r.role === null)) return "choose a repository with list_repos and call add_project to check your GitHub permission and add it";
  if (!projects.length) return ownNeeded ? "add the repository: call add_project (list_repos shows the ones you can add)" : roleNeeded.add;
  const ownerless = projects.find((p) => (p.setup === "failed" || p.setup === "none") && !d.db.agentReady(p.owner_id));
  if (ownerless) return `${ownerless.repo} is prepared with the tester of its owner (${d.db.user(ownerless.owner_id)?.login ?? "unknown"}), who has none connected: ask them to connect one in gespann's Settings`;
  const failed = projects.find((p) => p.setup === "failed");
  if (failed) return `preparing ${failed.repo} failed: read why with setup_status and repo ${failed.repo}, fix what the repository needs, then call prepare_project`;
  const fresh = projects.find((p) => p.setup === "none");
  if (fresh) return `prepare the copy of ${fresh.repo}: call prepare_project`;
  const busy = projects.find((p) => p.setup === "queued" || p.setup === "running");
  if (busy) return `gespann is preparing the copy of ${busy.repo} (${busy.setup}; several minutes). Call setup_status with repo ${busy.repo} later to follow it`;
  const off = projects.find((p) => p.setup === "ready" && !p.active);
  if (off) return `the copy of ${off.repo} is ready: call start_pr_testing so every PR is tested`;
  const more = !only && d.db.repos(userId).some((r) => r.role === "manage" && !d.db.projectByRepoId(r.repo_id)) ? " To test another repository, call add_project (list_repos shows them)." : "";
  return `done: gespann tests every PR of ${projects.map((p) => p.repo).join(", ")}. After you open or push to a PR, follow the skill skill://gespann/SKILL.md.${more}`;
}

function overview(d: McpDeps, userId: number): ToolResult {
  const projects = d.db.projects(userId);
  return json({
    github_app: { repositories: d.db.repos(userId).length, install_url: installOf(d) },
    tester: testerOf(d, userId),
    projects: projects.map((p) => ({
      project_id: p.id,
      repo: p.repo,
      setup: p.setup,
      setup_error: p.setup_error ? d.db.projectEvidence(p.id)(p.setup_error) : p.setup_error,
      testing_prs: !!p.active,
      url: projectUrl(d, p),
    })),
    next: nextFor(d, userId),
  });
}

/** One project's environment: its state, why it failed, the end of the setup log, keys still missing, the setup screenshot. */
function projectSetup(d: McpDeps, v: Viewer, p: Project): ToolResult {
  const job = d.db.lastJob(p.id, "setup");
  const projectFilter = d.db.projectEvidence(p.id);
  const jobFilter = job ? d.db.projectEvidence(p.id, job.id) : projectFilter;
  const listed = savedAccess(p) ?? [];
  const stored = new Set(d.db.accessKeys(p.id).map((k) => k.name));
  const missing = listed.filter((x) => !stored.has(x.name)).map((x) => ({ name: projectFilter(x.name), about: projectFilter(x.about) }));
  const owner = d.db.user(p.owner_id)?.login ?? null;
  const proof = join(d.dataDir, "projects", String(p.id), "setup-proof.png");
  const data = {
    project_id: p.id,
    repo: p.repo,
    owner,
    url: projectUrl(d, p),
    setup: p.setup,
    setup_error: p.setup_error ? projectFilter(p.setup_error) : p.setup_error,
    testing_prs: !!p.active,
    recipe: p.recipe ? "written (.gespann/verify.yml)" : null,
    notes: p.notes ? projectFilter(p.notes).slice(0, 4000) : null,
    setup_job: job ? {
      status: job.status,
      started: job.started,
      finished: job.finished,
      error: job.error ? jobFilter(job.error) : job.error,
      log_tail: jobFilter(job.log).split("\n").slice(-SETUP_LOG_LINES).join("\n"),
    } : null,
    ...(missing.length ? { keys_missing: { services: missing, how: `the recipe fakes these services; for real access the owner (${owner}) pastes each key on the project page (${projectUrl(d, p)}), never in the chat` } } : {}),
    next: "operator" in v ? "" : nextFor(d, v.userId, p),
  };
  const out = json(data);
  // The screenshot the setup took of the running copy: the person sees the copy works.
  if (p.setup === "ready" && existsSync(proof) && statSync(proof).size <= MAX_INLINE_IMAGE) out.content.push({ type: "image", data: readFileSync(proof).toString("base64"), mimeType: "image/png" });
  return out;
}

const TOOLS: Tool[] = [
  {
    name: "list_projects",
    title: "List projects",
    description: "The repositories gespann tests that you can see, with their setup state and newest run.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    call: (_a, v, d) =>
      json({
        projects: visible(d, v).map((p) => {
          const last = d.db.runs(p.id, 1)[0];
          if (p.source) return { project_id: p.id, repo: p.repo, source: p.source, setup: p.setup, last_run: last ? runRow(d, last) : null };
          return { project_id: p.id, repo: p.repo, setup: p.setup, testing_prs: !!p.active, merge_gate: !!p.gate, last_run: last ? runRow(d, last) : null };
        }),
      }),
  },
  {
    name: "list_runs",
    title: "List runs",
    description: "Runs of one project, newest first; with pr only the runs of that pull request.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "project id or owner/repo" },
        pr: { type: "integer", minimum: 1 },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "default 20" },
      },
      required: ["project"],
      additionalProperties: false,
    },
    call: (a, v, d) => {
      const p = projectOf(d, v, a.project);
      const limit = Math.min(100, Math.max(1, Number(a.limit ?? 20) || 20));
      const runs = a.pr !== undefined ? d.db.runsOfPr(p.id, Number(a.pr), limit) : d.db.runs(p.id, limit);
      return json({ repo: p.repo, runs: runs.map((r) => runRow(d, r)) });
    },
  },
  {
    name: "get_stats",
    title: "Get stats",
    description:
      "What gespann found over the last weeks (default 12, at most 52), for one project or all projects you can see: per week and per project the PRs tested, verdicts (PASS, FAIL, BLOCKED, SKIP), the cause of each FAIL and BLOCKED (real_bug: a later commit of the PR passed; environment_gap: the test copy lacked data, a service or a key; false_alarm: the same head passed on a rerun; other: the run broke; unclear: no evidence yet), FAIL verdicts no later run passed yet (still_failing), the tokens the runs' Codex steps used (tokens: input includes cached), and the latest real bugs with their run. Use it to answer \"what did gespann find this month\". Report each share with its total (3 / 20) and the period, never as a bare percentage.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "project id or owner/repo; leave out for all projects" },
        weeks: { type: "integer", minimum: 1, maximum: MAX_OVERVIEW_WEEKS, description: `default ${OVERVIEW_WEEKS}, this week included` },
      },
      additionalProperties: false,
    },
    call: (a, v, d) => {
      const projects = a.project !== undefined ? [projectOf(d, v, a.project)] : visible(d, v);
      const o = statsOf(d.db, projects, overviewWeeks(a.weeks));
      return json({ ...o, latest_bugs: o.latest_bugs.map((b) => ({ ...b, url: `${d.baseUrl}${b.url}` })), how_counted: "https://github.com/tobiasosDev/gespann-core/blob/main/docs/measure.md" });
    },
  },
  {
    name: "get_run",
    title: "Get run",
    description:
      "Status, verdict, summary, every check (expected, observed, result, proof files, suggested fix), per linked issue (GitHub, or Linear or Jira when connected) whether its goal was met or missed, which outside services ran as fakes (access: real false) or with the project's key, the tokens its Codex steps used (tokens: input includes cached), which records gespann's repair wrote straight into the copy for the test (data_set_up: what and where its shape comes from), a speed claim timed on the base and on the PR (measure: p50, p99 and successes of both sides), the issues to act on, wait while it is queued or running (how long this project's runs usually take and when to ask again), and show_user: up to three screenshot URLs with what the tester saw (with before: the same view on the base branch without the PR, to show next to it), the video and the run page, to show the user. Give run_id, or repo and pr for the newest run of that pull request.",
    inputSchema: {
      type: "object",
      properties: { run_id: { type: "integer" }, repo: { type: "string", description: "owner/repo or project id" }, pr: { type: "integer", minimum: 1 } },
      additionalProperties: false,
    },
    call: (a, v, d) => {
      const { run, project } = runOf(d, v, a);
      const filter = d.db.evidence(run.id);
      // Validate the stored shape before flattening checks and decisions into the MCP response.
      const judged = filterEvidence(judgedOf(run), filter, "judged");
      const files = filesOf(run);
      const stop = proofStop(run);
      const allSpans = runSpans(d.db, run.id);
      const spans = [];
      let shortCount = 0;
      let shortMs = 0;
      for (const s of allSpans) {
        if (s.phase === "Timing incomplete" || s.ended == null || s.elapsed_ms == null || s.elapsed_ms >= 1000) spans.push(s);
        else {
          shortCount++;
          shortMs += s.elapsed_ms;
        }
      }
      const result = {
        ...runRow(d, run),
        ...(stop ? { proof_stop: stop } : {}),
        repo: project.repo,
        started: run.started,
        ...(run.status === "queued" || run.status === "running" ? { wait: waitOf(d, project, run) } : {}),
        spans,
        ...(shortCount ? { spans_under_1s: { count: shortCount, elapsed_ms: shortMs } } : {}),
        // Tokens the run's Codex steps used (tester, repair, base test); null before any reported.
        tokens: d.db.tokensOfRuns([run.id]).get(run.id) ?? null,
        merge_gate: mergeGate(d, project, run),
        verdict_written: judged?.verdict?.verdict ?? null,
        summary: judged?.verdict?.summary ?? null,
        issues: issuesOf(run, judged),
        ...(judged?.decision && { decision: judged.decision }),
        checks: (judged?.verdict?.checks ?? []).map((c, i) => ({ n: i + 1, ...c })),
        goals: judged?.verdict?.goals ?? [],
        references: judged?.verdict?.references ?? [],
        // Outside services the copy faked or reached with the project's key (docs/access.md).
        ...(judged?.access?.length ? { access: judged.access } : {}),
        // Records the repair wrote straight into the copy for this test (docs/recipe.md): checks on them ran on set-up data.
        ...(judged?.data?.length ? { data_set_up: judged.data } : {}),
        // A speed claim timed on the base and on the PR in the same sandbox: p50, p99 and successes of both sides.
        ...(judged?.measure ? { measure: judged.measure } : {}),
        ...(judged?.pdd ? { pdd: { ...judged.pdd, note: pddNote(judged.pdd, (judged.verdict?.checks ?? []).filter((c) => c.pdd).length) } } : {}),
        ...(files.includes(RECIPE_PATCH)
          ? {
              recipe_patch: {
                file: RECIPE_PATCH,
                url: fileUrl(d, run, RECIPE_PATCH),
                note: "gespann patched .gespann/ for this run only to unblock a check; read this diff with get_run_file and commit it to the PR to keep the fix in the repository.",
              },
            }
          : {}),
        ...(run.fork ? { from_fork: `Every outside service ran as a fake: ${FORK_FAKES}.` } : {}),
        proof: judged?.verdict?.proof ?? [],
        files: files.map((f) => ({ name: f, kind: kindOf(f), url: fileUrl(d, run, f) })),
        show_user: showUser(d, run, judged, files, filter),
        ...(run.media_cleared
          ? {
              media_deleted:
                run.media_cleared_reason === "superseded"
                  ? `${run.media_cleared}: screenshots and recording were deleted after a newer run reported for this PR`
                  : `${run.media_cleared}: screenshots and recording were deleted ${isBranchCheck(project, run) ? "some days after the check" : "after the PR closed"}`,
            }
          : {}),
      };
      return json(filterEvidence(result, filter));
    },
  },
  {
    name: "get_review",
    title: "Get review",
    description: "The review of this run as gespann posts it on the pull request, in Markdown (title with the outcome and buttons, summary, open checks, passed checks, screenshots). The merge gate's state is in get_run.",
    inputSchema: { type: "object", properties: { run_id: { type: "integer" }, repo: { type: "string" }, pr: { type: "integer", minimum: 1 } }, additionalProperties: false },
    call: (a, v, d) => {
      const { run, project } = runOf(d, v, a);
      if (run.status === "queued" || run.status === "running") return { content: [{ type: "text", text: `Run ${run.id} is ${run.status}; the review is written when it ends.` }] };
      if (run.status === "cancelled") return { content: [{ type: "text", text: `Run ${run.id} was cancelled (${d.db.evidence(run.id)(run.error ?? "superseded")}); it has no review.` }] };
      const review = runComment(d.baseUrl, run, judgedOf(run), filesOf(run), "", d.db.jobOfRun(run.id)?.log);
      // gespann comments only when there is something to read (not for an ungated SKIP), and a post can fail.
      const note = run.comment_id || withoutPullRequest(project, run) ? "" : `Not posted on the pull request: gespann wrote no comment for run ${run.id} (outcome ${run.outcome ?? "none"}). This is the review as gespann renders it.\n\n`;
      return { content: [{ type: "text", text: d.db.evidence(run.id)(note + review) }] };
    },
  },
  {
    name: "get_run_file",
    title: "Get run file",
    description: "One file of a run: a screenshot comes back as an image, the recording as a link (MCP has no video content), verdict.json as text. get_run lists the files.",
    inputSchema: {
      type: "object",
      properties: { run_id: { type: "integer" }, file: { type: "string", description: "a file name from get_run" } },
      required: ["run_id", "file"],
      additionalProperties: false,
    },
    call: (a, v, d) => {
      const { run } = runOf(d, v, { run_id: a.run_id });
      const file = String(a.file ?? "");
      const filter = d.db.evidence(run.id);
      const original = filesOf(run).find((name) => filter(name) === file);
      if (!original || !/^[a-zA-Z0-9._-]+$/.test(original) || original === "." || original === "..") throw new ToolError(`run ${run.id} has no such file; get_run lists its files`);
      const path = join(d.dataDir, "runs", String(run.id), original);
      let size: number;
      try {
        size = statSync(path).size;
      } catch {
        throw new ToolError(`the file ${file} of run ${run.id} is no longer stored`);
      }
      const url = fileUrl(d, run, file);
      const ext = extname(file).toLowerCase();
      const image = IMAGE_TYPES[ext];
      const video = VIDEO_TYPES[ext];
      const link: Content = { type: "resource_link", uri: url, name: file, mimeType: image ?? video ?? (ext === ".diff" ? "text/x-diff" : "application/json"), size };
      if (image && size <= MAX_INLINE_IMAGE) return { content: [{ type: "image", data: readFileSync(path).toString("base64"), mimeType: image }, { type: "text", text: `${file} (${size} bytes): ${url}` }] };
      if (image || video)
        return {
          content: [
            { type: "text", text: `${file} is ${video ? "the run's screen recording" : "too large to inline"} (${size} bytes, ${image ?? video}). Download: ${url}` },
            link,
          ],
        };
      return { content: [{ type: "text", text: filterArtifact(file, readFileSync(path, "utf8"), filter).slice(0, 200_000) }] };
    },
  },
  {
    name: "get_run_log",
    title: "Get run log",
    description: "The end of the job log of a run: copy up, tester, verdict, copy down. Useful when a run failed without a verdict.",
    inputSchema: {
      type: "object",
      properties: { run_id: { type: "integer" }, tail_lines: { type: "integer", minimum: 1, maximum: 5000, description: "default 300" } },
      required: ["run_id"],
      additionalProperties: false,
    },
    call: (a, v, d) => {
      const { run } = runOf(d, v, { run_id: a.run_id });
      const log = d.db.evidence(run.id)(d.db.jobOfRun(run.id)?.log ?? "");
      const tail = Math.min(5000, Math.max(1, Number(a.tail_lines ?? 300) || 300));
      const lines = log.split("\n");
      const shown = lines.slice(-tail - 1).join("\n");
      return { content: [{ type: "text", text: shown.trim() ? shown : `Run ${run.id} has no log (status ${run.status}).` }] };
    },
  },
  {
    name: "rerun",
    title: "Rerun",
    description: `Tests the pull request of a run again, at the PR's current head (not the run's old head) merged into its base branch as it is now, like Rerun on the run page. Use it when a run failed or was blocked by something outside the PR, when you pushed and no run started, or when the base branch changed since a PASS (instead of a rebase). Does nothing while a run of the PR is queued or running (returns that run), refuses closed PRs and stops after ${MAX_RUNS_PER_HEAD} runs of the same head. A PR from a fork is refused until a maintainer comments \`/gespann test <full commit SHA of its head>\` on it (again after each push). Give run_id, or repo and pr. Follow the new run with get_run.`,
    inputSchema: { type: "object", properties: { run_id: { type: "integer" }, repo: { type: "string", description: "owner/repo or project id" }, pr: { type: "integer", minimum: 1 } }, additionalProperties: false },
    writes: true,
    call: async (a, v, d) => {
      const { run, project } = runOf(d, v, a);
      await requireRole(d, v, project, "run");
      if (project.source) return rerunLite(d, project, run);
      if (isBranchCheck(project, run)) throw new ToolError(`run ${run.id} is a quick check of branch ${run.branch}, not of a pull request: push a change and call check_branch again`);
      const { pull, queueRun } = d;
      if (!pull || !queueRun) throw new ToolError("this gespann instance cannot start runs: it has no GitHub App");
      if (project.setup !== "ready") throw new ToolError(`${project.repo} has no prepared environment yet (setup: ${project.setup}); prepare it on the project page first`);
      // Under the PR's lock, so two calls at once (or a push arriving) cannot start two runs.
      return withPrLock(project, run.pr, () => retryRunSnapshot(async () => {
        const inFlight = () => {
          const live = d.db.runsOfPr(project.id, run.pr, 1)[0];
          return live && (live.status === "queued" || live.status === "running") ? json({ started: false, reason: `run ${live.id} of this PR is already ${live.status}; follow it with get_run`, run: runRow(d, live) }) : null;
        };
        const busy = inFlight();
        if (busy) return busy;
        let pr: PullRequest;
        try {
          pr = await pull(project, run.pr);
        } catch (err) {
          if (err instanceof StaleRunSnapshot) throw err;
          throw new ToolError(`GitHub did not return ${project.repo}#${run.pr}: ${(err as Error).message}`);
        }
        if (pr.state !== "open") throw new ToolError(`${project.repo}#${pr.number} is ${pr.state}; gespann tests open pull requests only`);
        // The web Rerun button takes no lock: a run it queued while GitHub answered must not be superseded.
        const queuedMeanwhile = inFlight();
        if (queuedMeanwhile) return queuedMeanwhile;
        const sameHead = d.db.runsAtHead(project.id, pr.number, pr.head.sha);
        if (sameHead >= MAX_RUNS_PER_HEAD)
          throw new ToolError(`${project.repo}#${pr.number} was already tested ${sameHead} times at ${pr.head.sha.slice(0, 12)}; push a change, or ask a person to use Rerun on the run page (${runUrl(d, run)})`);
        let id: number;
        try {
          id = await queueRun(project, pr);
        } catch (err) {
          if (err instanceof StaleRunSnapshot) throw err;
          throw new ToolError(`gespann could not start a run: ${(err as Error).message}`);
        }
        const started = d.db.run_(id);
        return json({ started: true, run: started ? runRow(d, started) : { run_id: id, url: `${d.baseUrl}/runs/${id}` } });
      }));
    },
  },
  {
    name: "setup_status",
    title: "Setup status",
    github: true,
    description:
      "Where setting gespann up stands for you, and the one next step (`next`): the GitHub App on your repositories, your tester agent, your projects and whether their PRs are tested. With repo: that project's environment in detail (state, error, the end of the setup log, keys its outside services still need, the setup screenshot). Start here when a person wants gespann to test a repository, and call it again after every step.",
    inputSchema: { type: "object", properties: { repo: { type: "string", description: "owner/repo or project id, for one project in detail" } }, additionalProperties: false },
    call: (a, v, d) => (a.repo !== undefined ? projectSetup(d, v, projectOf(d, v, a.repo)) : overview(d, userOf(v))),
  },
  {
    name: "list_repos",
    title: "List repositories",
    github: true,
    description: "The repositories you can add, as the gespann GitHub App sees them, with the project each already is, and the link that installs the app on more. When can_add is null, add_project checks your permission with GitHub.",
    inputSchema: { type: "object", properties: { filter: { type: "string", description: "part of owner/repo" } }, additionalProperties: false },
    call: (a, v, d) => {
      const user = userOf(v);
      const filter = String(a.filter ?? "").toLowerCase();
      const repos = d.db
        .repos(user)
        .filter((r) => r.full_name.toLowerCase().includes(filter))
        .map((r) => {
          const p = d.db.projectByRepoId(r.repo_id);
          return { repo: r.full_name, private: !!r.private, can_add: r.role === null ? null : r.role === "manage", project: p ? { project_id: p.id, setup: p.setup, testing_prs: !!p.active, url: projectUrl(d, p) } : null };
        });
      return json({ repos, install_url: installOf(d), note: REPOS_NOTE });
    },
  },
  {
    name: "add_project",
    title: "Add project",
    github: true,
    description:
      "Adds a repository to gespann. When your tester agent is connected, gespann starts preparing the copy of the app at once (several minutes); follow it with setup_status and repo. Pass platform ios for an iPhone or iPad app (Swift, React Native, Expo, Flutter): it is built on a Mac and tested in the iOS Simulator. Read the repository first, and ask the person when it holds both a web app and an iOS app, because the platform can be changed only on the project page, once no job of the project runs. A repository that already is a project is returned as it is.",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "owner/repo, from list_repos" },
        platform: { type: "string", enum: ["web", "ios"], description: "default web: web apps, APIs and servers, tested in Chrome on Linux" },
      },
      required: ["repo"],
      additionalProperties: false,
    },
    writes: true,
    call: async (a, v, d) => {
      mayChange(v);
      const user = userOf(v);
      const asked = a.platform ?? "web";
      if (asked !== "web" && asked !== "ios") throw new ToolError("platform: web or ios");
      const platform = asked === "ios" ? "macos" : "linux";
      const name = String(a.repo ?? "").trim().toLowerCase();
      const findRepo = () => d.db.repos(user).find((r) => r.full_name.toLowerCase() === name);
      const candidate = findRepo();
      if (candidate?.role === null) await d.resolveGrant(user, candidate.repo_id);
      const repo = findRepo();
      if (!repo) throw new ToolError(`the gespann GitHub App cannot reach ${JSON.stringify(String(a.repo ?? ""))} for you. ${installOf(d) ? `Install it on the repository: ${installOf(d)}. ` : ""}${REPOS_NOTE}`);
      const existing = d.db.projectByRepoId(repo.repo_id);
      if (!existing && repo.role !== "manage") throw new ToolError(roleNeeded.add);
      if (!existing && platform === "macos" && !servesMacos(orchestratorState(d.db))) throw new ToolError(NO_MACOS);
      const id = existing?.id ?? d.db.createProject({ owner_id: user, installation_id: repo.installation_id, repo: repo.full_name, repo_id: repo.repo_id, default_branch: repo.default_branch, private: !!repo.private, platform });
      // Adding the project asks for its first setup: recorded, so its list counts as the owner's approval (docs/access.md).
      if (!existing) {
        d.db.updateProject(id, { setup_request_by: user });
        d.db.autoSetup(user);
      }
      const p = d.db.project(id) as Project;
      return json({ added: !existing, project_id: p.id, repo: p.repo, platform: p.platform === "macos" ? "ios" : "web", setup: p.setup, url: projectUrl(d, p), next: nextFor(d, user, p) });
    },
  },
  {
    name: "connect_tester",
    title: "Connect tester",
    github: true,
    description:
      "Signs your tester agent in with a device code: Codex on your ChatGPT plan (default), GitHub Copilot or Grok. Returns a link and a code; show both to the person, who opens the link and enters the code. gespann then prepares your projects by itself. Keys (Claude Code, OpenRouter, API keys) are pasted only in gespann's Settings, never in a chat.",
    inputSchema: { type: "object", properties: { tester: { type: "string", enum: [...SIGN_IN_TESTERS], description: "default codex" } }, additionalProperties: false },
    writes: true,
    call: async (a, v, d) => {
      mayChange(v);
      const user = userOf(v);
      const who = SIGN_IN_TESTERS.find((t) => t === (a.tester ?? "codex"));
      if (!who) throw new ToolError(`tester: ${SIGN_IN_TESTERS.join(", ")}; the others take a key in Settings (${d.baseUrl}/settings)`);
      const agent = d.db.agent(user);
      // The person's working choice stays; an agent that cannot run yet gives way to the one signing in.
      const switched = !agent?.ready && agent?.agent !== who;
      if (signInOf(d, user, who).state === "connected") {
        if (switched) {
          d.db.setAgent(user, { agent: who });
          d.db.autoSetup(user);
        }
        return json({ tester: who, state: "connected", in_use: d.db.agent(user)?.agent === who, next: nextFor(d, user) });
      }
      if (!d.orchestratorUp?.()) throw new ToolError("gespann's job service is not running, and the sign-in needs it; try again in a minute");
      const asked = d.db.requestDeviceLogin(user, who, d.signInLimits);
      if (!asked.ok) {
        const minutes = Math.max(1, Math.ceil((Date.parse(asked.retryAt) - Date.now()) / 60_000));
        const wait = minutes < 90 ? `about ${minutes} minute${minutes === 1 ? "" : "s"}` : `about ${Math.round(minutes / 60)} hours`;
        throw new ToolError(`You started ${asked.limit} sign-ins in the last ${asked.window === "hour" ? "hour" : "24 hours"}, the most this instance allows. Try again in ${wait}.`);
      }
      if (switched) d.db.setAgent(user, { agent: who });
      // The sign-in runs in a sandbox; its link and code appear after a few seconds.
      const until = Date.now() + (d.signInWaitMs ?? 20_000);
      let s = signInOf(d, user, who);
      while (s.state === "pending" && !s.code && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 500));
        s = signInOf(d, user, who);
      }
      const inUse = d.db.agent(user)?.agent === who;
      if (s.state === "failed") throw new ToolError(`the ${TESTER_NAMES[who]} sign-in failed; call connect_tester again. Its output:\n${s.output}`);
      if (s.state === "connected") return json({ tester: who, state: "connected", in_use: inUse, next: nextFor(d, user) });
      if (!s.code || !s.url) return json({ tester: who, state: "pending", in_use: inUse, next: "the sign-in is starting; call connect_tester again in a few seconds for the link and code" });
      return json({
        tester: who,
        state: "pending",
        in_use: inUse,
        url: s.url,
        code: s.code,
        tell_user: `Open ${s.url}, sign in with your ${who === "codex" ? "ChatGPT" : who === "copilot" ? "GitHub account that has Copilot" : "xAI"} account and enter the code ${s.code}. The code is valid for 15 minutes.`,
        next: inUse
          ? "after the person confirms, call setup_status: the tester shows as ready and gespann starts preparing the projects"
          : `after the person confirms, call connect_tester with tester ${who} again: it says whether this sign-in is connected`,
        ...(inUse ? {} : { note: `your tester stays ${TESTER_NAMES[agent?.agent ?? "codex"]}; switch to ${TESTER_NAMES[who]} in Settings (${d.baseUrl}/settings) if you want it` }),
      });
    },
  },
  {
    name: "prepare_project",
    title: "Prepare project",
    github: true,
    description:
      "Prepares a project's copy of the app: validates a recipe committed in .gespann/verify.yml or asks the agent to write one and check that the copy starts. For a project that was never prepared, or whose setup failed (once its cause is fixed). Takes several minutes; does nothing while one runs. A prepared project is set up again only by a person, on the project page.",
    inputSchema: { type: "object", properties: { project: { type: "string", description: "project id or owner/repo" } }, required: ["project"], additionalProperties: false },
    writes: true,
    call: async (a, v, d) => {
      mayChange(v);
      const p = projectOf(d, v, a.project);
      await requireRole(d, v, p, "manage");
      if (!d.db.agentReady(p.owner_id)) {
        const own = !("operator" in v) && v.userId === p.owner_id;
        throw new ToolError(own ? "connect your tester agent first: call connect_tester" : `the project's owner (${d.db.user(p.owner_id)?.login ?? "unknown"}) has no tester agent connected; their tester prepares the project`);
      }
      if (p.setup === "ready") throw new ToolError(`${p.repo} is already prepared; a person starts a new setup on the project page (${projectUrl(d, p)})`);
      const busy = p.setup === "running" || p.setup === "queued";
      // A manager's setup approves its access list while none is approved (docs/access.md#who-approves-the-list).
      if (!busy) d.db.startSetup(p.id, !("operator" in v) && managesAccess(d.db, p, v.userId) ? v.userId : null);
      return json({ started: !busy, repo: p.repo, setup: busy ? p.setup : "queued", next: `the setup takes several minutes; follow it with setup_status and repo ${p.repo}` });
    },
  },
  {
    name: "start_pr_testing",
    title: "Start PR testing",
    github: true,
    description:
      "Turns on testing of the project's pull requests; needs a prepared environment (setup ready). From then on every new PR and every push gets the check gespann/verify. Turning it off stays with a person, on the project page: the agent whose PRs are tested does not switch the test off.",
    inputSchema: { type: "object", properties: { project: { type: "string", description: "project id or owner/repo" } }, required: ["project"], additionalProperties: false },
    writes: true,
    call: async (a, v, d) => {
      mayChange(v);
      const p = projectOf(d, v, a.project);
      await requireRole(d, v, p, "manage");
      if (p.setup !== "ready") throw new ToolError(`${p.repo} has no prepared environment yet (setup: ${p.setup}); setup_status with repo says what is missing`);
      d.db.updateProject(p.id, { active: 1 });
      return json({ repo: p.repo, testing_prs: true, next: "done: open or push to a pull request and gespann tests it; read the skill skill://gespann/SKILL.md for what to do with the result" });
    },
  },
  {
    name: "check_branch",
    title: "Check a branch",
    github: true,
    branchCheck: true,
    description:
      "Quick independent check of a branch you pushed, without a pull request, while you keep working: a tester clicks through what the branch changes in a copy of the app and reports what is broken, with screenshots. It tests the pushed commit as it is now, alone, not merged with its base, so you may push more meanwhile. " +
      "repo: owner/repo or project id. branch: the pushed branch. base: the branch yours started from, default the repository's default branch. summary: what changed and how a person would see it, like a PR description (first line = title). " +
      `Answers run_id at once: go on working and read the result with get_run. A call for a commit that is already being checked joins that check; a newer commit replaces an older check of the branch. Stops after ${MAX_RUNS_PER_HEAD} checks of one commit. It posts nothing on GitHub and does not replace the full test of the pull request.`,
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "owner/repo or project id" },
        branch: { type: "string", description: "the branch on GitHub" },
        base: { type: "string", description: "default: the repository's default branch" },
        summary: { type: "string", description: "what changed and how to see it; the first line is the title" },
      },
      required: ["repo", "branch", "summary"],
      additionalProperties: false,
    },
    writes: true,
    call: async (a, v, d) => {
      const p = projectOf(d, v, a.repo);
      await requireRole(d, v, p, "run");
      if (!d.branchChecks || !checksBranches(d, p)) throw new ToolError(`quick branch checks are not turned on for ${p.repo}: open a pull request, gespann tests it`);
      const summary = typeof a.summary === "string" ? a.summary.trim().slice(0, 20_000) : "";
      if (!summary) throw new ToolError("summary: say in a few lines what changed and how a person would see it");
      if (p.setup !== "ready") throw new ToolError(`${p.repo} has no prepared environment yet (setup: ${p.setup}); prepare it on the project page first`);
      if (!d.db.agentReady(p.owner_id)) throw new ToolError(`the project's owner (${d.db.user(p.owner_id)?.login ?? "unknown"}) has no tester agent connected`);
      let t: BranchTarget;
      try {
        t = await d.branchChecks.target(p, a);
      } catch (err) {
        if (err instanceof BranchCheckError) throw new ToolError(err.message);
        throw err;
      }
      const pr = d.db.prForBranch(p.id, t.branch);
      // Capped unless this call joins a live check of the same commits (queueRun).
      if (d.db.liveRunForHead(p.id, pr, t.head)?.base_ref !== t.baseRef) capRuns(d, p, pr, t.head, t.branch);
      const { run, joined } = queueBranchCheck(d.db, p, t, titleOf(summary), summary, randomBytes(16).toString("hex"));
      return json({ started: !joined, ...(joined ? { reason: `run ${run.id} already checks ${t.head.slice(0, 12)}` } : {}), run: runRow(d, run), next: `Keep working. ${nextSteps(d, p, run)}` });
    },
  },
  {
    name: "verify",
    title: "Verify a branch",
    description:
      "Tests the newest commit of a branch of a git repository on this machine, merged onto its base branch, in a production-near copy of the app: an agent clicks through the change and writes a verdict with checks, screenshots and a recording. Commit first: only commits are tested. " +
      "path: absolute path of the repository. branch: default the checked-out branch. base: the branch the change goes into, default origin's default branch, else main, else master. summary: what changed and how a person would see it, like a PR description (first line = title). " +
      `A call for a commit that is already queued or running joins that run. Answers run_id; follow it with get_run. Stops after ${MAX_RUNS_PER_HEAD} runs of the same commit.`,
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "absolute path of the git repository" },
        branch: { type: "string", description: "default: the checked-out branch" },
        base: { type: "string", description: "default: origin's default branch, else main, else master" },
        summary: { type: "string", description: "what changed and how to see it; the first line is the title" },
      },
      required: ["path", "summary"],
      additionalProperties: false,
    },
    writes: true,
    lite: true,
    call: async (a, v, d) => {
      const lite = d.lite as LiteDeps;
      const summary = typeof a.summary === "string" ? a.summary.trim().slice(0, 20_000) : "";
      if (!summary) throw new ToolError("summary: say in a few lines what changed and how a person would see it");
      const owner = "userId" in v ? v.userId : lite.ownerId;
      const t = await liteCall(() => readTarget(lite.root, a));
      const existing = d.db.projectBySource(t.source);
      if (existing && !visible(d, v).some((p) => p.id === existing.id)) throw new ToolError(`${t.source} belongs to another user`);
      if (!lite.codexReady(existing?.owner_id ?? owner)) throw new ToolError(`Codex is not connected: sign in with your ChatGPT plan at ${d.baseUrl}/settings, or start gespann lite with CODEX_BASE_URL set`);
      const project = existing ?? liteProject(d.db, owner, t);
      const pr = d.db.prForBranch(project.id, t.branch);
      // Capped unless this call joins a live run, which needs the same base too (queueLite).
      if (d.db.liveRunForHead(project.id, pr, t.head)?.base_ref !== t.baseRef) capRuns(d, project, pr, t.head, t.branch);
      const { run, joined } = queueLite(d.db, project, t, summary);
      return json({
        started: !joined,
        ...(joined ? { reason: `run ${run.id} already tests ${t.head.slice(0, 12)}; follow it with get_run` } : {}),
        run: runRow(d, run),
        project: { project_id: project.id, repo: project.repo, source: project.source, setup: project.setup },
        branch: t.branch,
        base: t.baseRef,
        head: t.head,
        uncommitted: uncommittedNote(t),
        next: nextSteps(d, project, run),
      });
    },
  },
];

/** Agents should not loop on a test that cannot pass: at most this many runs of one commit. */
function capRuns(d: McpDeps, project: Project, pr: number, head: string, branch: string): void {
  const n = d.db.runsAtHead(project.id, pr, head);
  if (n >= MAX_RUNS_PER_HEAD) throw new ToolError(`${branch} was already tested ${n} times at ${head.slice(0, 12)}; commit a change first, or ask a person to use Rerun on the run page`);
}

/** Only commits are tested: say so when the work tree has more. */
function uncommittedNote(t: { uncommitted: number; checkedOut: string | null; branch: string }): string | null {
  if (!t.uncommitted) return null;
  const where = t.checkedOut === t.branch ? "" : ` (on ${t.checkedOut ?? "a detached HEAD"}, not on ${t.branch})`;
  return `The work tree has ${t.uncommitted} uncommitted or untracked file(s)${where}. They are not tested: only commits are. Commit them and call verify again if they belong to the change.`;
}

function waitOf(d: McpDeps, p: Project, run: Run) {
  const quick = isBranchCheck(p, run);
  return waitHint(d.db.runMinutes(p.id, 20, quick), run, Date.now(), d.lite || quick ? `get_run with run_id ${run.id}` : "get_run", !withoutPullRequest(p, run));
}

/** A run whose project has no finished runs yet: what runs usually take, in minutes. */
const USUAL_RANGE = "15 to 40";

/**
 * How long to wait before asking get_run again, from the project's own finished runs (median, queued to finished).
 * Only for a run that is queued or running. `watchable`: the run publishes a PR check a host can watch (not lite).
 */
export function waitHint(minutes: number[], run: Pick<Run, "status" | "created">, now = Date.now(), call = "get_run", watchable = true) {
  if (run.status !== "queued" && run.status !== "running") return null;
  const sorted = [...minutes].sort((a, b) => a - b);
  const usual = sorted.length ? Math.max(1, Math.round((sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2)) : null;
  const elapsed = Math.max(0, Math.round((now - Date.parse(run.created)) / 60_000));
  const left = usual === null ? null : usual - elapsed;
  const askAgain = left === null ? 5 : Math.min(10, Math.max(3, Math.ceil(left)));
  return {
    usual_minutes: usual,
    elapsed_minutes: elapsed,
    ask_again_in_minutes: askAgain,
    how: `${usual === null ? `Runs usually take ${USUAL_RANGE} minutes.` : `This project's runs usually take about ${usual} minutes.`} ${watchable ? "If your host wakes you when the PR's checks change, use that and do not poll. Otherwise wait" : "Wait"} ${askAgain} minutes, then call ${call} once. Keep each wait shorter than your command timeout.`,
  };
}

function nextSteps(d: McpDeps, p: Project, run: Run): string {
  const first = p.setup !== "ready" ? " On a first run, gespann uses the committed recipe if present. Generating a missing recipe can take up to two hours." : "";
  const waiting = d.orchestratorUp && !d.orchestratorUp() ? " The orchestrator is not running right now: the run waits in the queue until it is (gespann lite status)." : "";
  const wait = waitOf(d, p, run);
  return `${wait ? wait.how : `Call get_run with run_id ${run.id} to read the result.`} Act on its issues when status is done or failed.${first}${waiting} Run page: ${runUrl(d, run)}`;
}

/** Errors from reading the repository are the calling agent's to fix. */
async function liteCall<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (err) {
    if (err instanceof LiteError) throw new ToolError(err.message);
    throw err;
  }
}

/** rerun for a lite run: the branch as it is in the repository now, onto its base as it is now. */
async function rerunLite(d: McpDeps, project: Project, run: Run): Promise<ToolResult> {
  const live = d.db.runsOfPr(project.id, run.pr, 1)[0];
  if (live && (live.status === "queued" || live.status === "running")) return json({ started: false, reason: `run ${live.id} of this branch is already ${live.status}; follow it with get_run`, run: runRow(d, live) });
  if (d.lite && !d.lite.codexReady(project.owner_id)) throw new ToolError(`Codex is not connected: sign in at ${d.baseUrl}/settings, or start gespann lite with CODEX_BASE_URL set`);
  const t = await liteCall(() => rereadTarget(project, run));
  capRuns(d, project, run.pr, t.head, t.branch);
  const queued = queueLite(d.db, project, t, run.summary ?? run.title ?? "");
  return json({ started: !queued.joined, run: runRow(d, queued.run), next: nextSteps(d, project, queued.run) });
}

const checksBranches = (d: McpDeps, p: Project) => !p.source && !!d.branchChecks?.repos.includes(p.repo.toLowerCase());
const offered = (d: McpDeps, v: Viewer) => TOOLS.filter((t) => (d.lite ? !t.github : !t.lite) && (!t.branchCheck || (!!d.branchChecks && visible(d, v).some((p) => checksBranches(d, p)))));

interface RpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const reply = (id: RpcRequest["id"], result: unknown) => ({ jsonrpc: "2.0", id, result });
const fail = (id: RpcRequest["id"], code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

async function handle(msg: RpcRequest, v: Viewer, d: McpDeps): Promise<unknown> {
  if (typeof msg !== "object" || msg === null || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return fail(msg?.id, -32600, "invalid request");
  // Notifications (no id) get no answer.
  if (msg.id === undefined) return undefined;
  const canWrite = "operator" in v || v.write !== false;
  switch (msg.method) {
    case "initialize": {
      const asked = String(msg.params?.protocolVersion ?? "");
      return reply(msg.id, {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false }, extensions: { "io.modelcontextprotocol/skills": {} } },
        serverInfo: { name: "gespann", title: "gespann", version: VERSION },
        instructions: d.lite ? LITE_INSTRUCTIONS : canWrite ? INSTRUCTIONS : "Read pull request test results with get_run, get_review, get_run_file and get_run_log, and what gespann found over the last weeks with get_stats. This sign-in only has read access.",
      });
    }
    case "ping":
      return reply(msg.id, {});
    case "tools/list":
      return reply(msg.id, {
        tools: offered(d, v).filter((t) => canWrite || !t.writes).map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: { title: t.title, readOnlyHint: !t.writes, destructiveHint: false, idempotentHint: !t.writes, openWorldHint: !!t.writes } })),
      });
    // The agent skill, as the MCP skills extension serves it and as a plain resource for other clients.
    case "resources/list":
      return reply(msg.id, { resources: d.lite ? [] : [SKILL_RESOURCE] });
    case "resources/templates/list":
      return reply(msg.id, { resourceTemplates: [] });
    case "resources/read":
      if (d.lite || msg.params?.uri !== SKILL_URI) return fail(msg.id, -32602, `unknown resource ${JSON.stringify(msg.params?.uri)}`);
      return reply(msg.id, { contents: [{ uri: SKILL_URI, mimeType: "text/markdown", text: SKILL_MD }] });
    case "skills/list":
      // The hosted skill waits for a GitHub check, which lite has none of.
      return reply(msg.id, { resultType: "complete", skills: d.lite ? [] : [SKILL_ENTRY], ttlMs: 300_000, cacheScope: "public" });
    case "skills/get":
      if (d.lite || msg.params?.uri !== SKILL_URI) return fail(msg.id, -32602, `unknown skill ${JSON.stringify(msg.params?.uri)}`);
      return reply(msg.id, { resultType: "complete", skill: SKILL_ENTRY, ttlMs: 300_000, cacheScope: "public" });
    case "tools/call": {
      const tool = offered(d, v).find((t) => t.name === msg.params?.name);
      if (!tool) return fail(msg.id, -32602, `unknown tool ${JSON.stringify(msg.params?.name)}`);
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        if (tool.writes && !canWrite) throw new ToolError("This tool requires the write scope. Reconnect your agent and approve write access.");
        if (tool.writes && d.beforeWrite && !(await d.beforeWrite())) throw new GrantCheckError();
        return reply(msg.id, await tool.call(typeof args === "object" && args !== null ? args : {}, v, d));
      } catch (err) {
        if (err instanceof ToolError || err instanceof GrantCheckError) return reply(msg.id, { content: [{ type: "text", text: err.message }], isError: true });
        throw err;
      }
    }
    default:
      return fail(msg.id, -32601, `method ${msg.method} is not supported`);
  }
}

/** Answers one POSTed body: a JSON-RPC message or a batch. `null` means 202 with no body (only notifications). */
export async function mcpRespond(body: unknown, v: Viewer, d: McpDeps): Promise<unknown> {
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handle(m as RpcRequest, v, d)))).filter((r) => r !== undefined);
    return out.length ? out : null;
  }
  return (await handle(body as RpcRequest, v, d)) ?? null;
}
