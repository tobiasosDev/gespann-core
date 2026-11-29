import { readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { sizeOfFile } from "../verify/sizes.ts";
import { preExisting, type Judged } from "../verify/verdict.ts";
import { CLIP, conflictNote } from "./comment.ts";
import type { Db, Project, Run } from "./db.ts";
import { runComment, withPrLock } from "./gate.ts";
import type { PullRequest } from "./github.ts";
import { SKILL_ENTRY, SKILL_MD, SKILL_RESOURCE, SKILL_URI } from "./skill.ts";

/**
 * MCP server (Streamable HTTP, stateless JSON responses) for coding agents: the status of a run, its
 * issues, the review text, the screenshots and the recording. The one tool that changes state,
 * rerun, tests a PR's current head again; nothing here cancels or approves. It also serves one agent
 * skill (skill.ts): wait for the result, fix what the tester found, show the user what it saw.
 */

/** Who asks: a user sees the projects of repositories they can access; the operator sees all. */
export type Viewer = { userId: number } | { operator: true };

export interface McpDeps {
  db: Db;
  dataDir: string;
  baseUrl: string;
  /** The PR as GitHub has it now, and queueing a run of it; absent when the instance has no GitHub App. */
  pull?: (p: Project, pr: number) => Promise<PullRequest>;
  queueRun?: (p: Project, pr: PullRequest) => Promise<number>;
}

const VERSION = "0.3.0";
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
  "Start with get_run (repo + pr gives the newest run of a PR); its `issues` list what failed or blocked. An issue of kind pre_existing failed the same way on the base branch: it did not fail the run and is no fault of the PR, so fix it only when the PR is meant to. An issue of kind merge_conflict means the PR was not tested because its branch conflicts with the base: update the branch and resolve the conflicts yourself, then push. Otherwise do not rebase or merge the base just to catch up: every run merges the PR into its base branch as it is when the run starts. When the base got changes after a PASS that may affect the PR, use rerun. get_review returns the PR comment, get_run_file a screenshot (as an image) or the recording (as a link), get_run_log the job log. rerun tests the PR's current head again, e.g. after a run failed on something outside the PR or after you pushed a fix that did not start a run; it does nothing while a run of the PR is queued or running, and stops after " +
  `${MAX_RUNS_PER_HEAD} runs of the same head. No tool cancels or approves anything.`;

class ToolError extends Error {}

interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Only rerun changes state; every other tool just reads. */
  writes?: true;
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
  const p = visible(d, v).find((x) => String(x.id) === s || x.repo.toLowerCase() === s.toLowerCase());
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
  return { run_id: run.id, pr: run.pr, title: run.title, head: run.head, base_ref: run.base_ref, status: run.status, outcome: run.outcome, created: run.created, finished: run.finished, error: run.error, conflict: conflictOf(run), url: runUrl(d, run) };
}

const conflictOf = (run: Run): string[] | null => (run.conflict ? (JSON.parse(run.conflict) as string[]) : null);

/**
 * What a coding agent has to act on: merge conflicts with the base, gespann's own failure, a rejected verdict, every check that did not pass.
 * A failed check that fails the same way on the base branch is a `pre_existing` issue: noted, not the PR's fault, and never what failed the run.
 */
function issuesOf(run: Run, judged: Judged | null) {
  const issues: { kind: string; text: string; observed?: string; base?: string; fix?: string; proof?: string[] }[] = [];
  const conflict = conflictOf(run);
  if (conflict) {
    const n = conflictNote(run.base_ref, conflict);
    issues.push({ kind: "merge_conflict", text: n.title, fix: n.fix });
  }
  if (run.error) issues.push({ kind: judged?.verdict ? "run_note" : "run_error", text: run.error });
  for (const p of judged?.problems ?? []) issues.push({ kind: "verdict_rejected", text: p });
  for (const c of judged?.verdict?.checks ?? []) {
    if (c.result === "pass") continue;
    const kind = preExisting(c) ? "pre_existing" : c.result === "fail" ? "check_failed" : "check_blocked";
    issues.push({ kind, text: c.expect, observed: c.observed, ...(c.pre_existing ? { base: c.pre_existing } : {}), ...(c.fix ? { fix: c.fix } : {}), ...(c.proof?.length ? { proof: c.proof } : {}) });
  }
  for (const g of judged?.verdict?.goals ?? []) {
    if (g.result === "met") continue;
    issues.push({ kind: g.result === "missed" ? "goal_missed" : "goal_blocked", text: `${g.issue}: ${g.goal}`, observed: g.observed, ...(g.proof?.length ? { proof: g.proof } : {}) });
  }
  return issues;
}

const SHOW_SCREENSHOTS = 3;

/**
 * What a coding agent shows the person after a run: a few screenshots with what the tester saw on
 * each (what went wrong first, then goals, then passed checks), the video of the change and the run page.
 */
function showUser(d: McpDeps, run: Run, judged: Judged | null) {
  const files = filesOf(run);
  const v = judged?.verdict;
  const items = [
    ...(v?.checks ?? []).filter((c) => c.result !== "pass" && !preExisting(c)).map((c) => ({ check: c.expect, result: c.result as string, observed: c.observed, proof: c.proof })),
    ...(v?.goals ?? []).map((g) => ({ check: `${g.issue}: ${g.goal}`, result: g.result as string, observed: g.observed, proof: g.proof })),
    ...(v?.checks ?? []).filter((c) => c.result === "pass").map((c) => ({ check: c.expect, result: c.result as string, observed: c.observed, proof: c.proof })),
  ];
  const seen = new Set<string>();
  const screenshots: { url: string; check: string; result: string; observed: string }[] = [];
  for (const it of items) {
    const file = (it.proof ?? []).find((f) => kindOf(f) === "image" && files.includes(f) && !seen.has(f));
    if (!file) continue;
    seen.add(file);
    screenshots.push({ url: fileUrl(d, run, file), check: it.check, result: it.result, observed: it.observed });
    if (screenshots.length === SHOW_SCREENSHOTS) break;
  }
  // A video cut to one screen size (`change.size-phone-s.mp4`) is not the run's video.
  const videos = files.filter((f) => kindOf(f) === "video" && !sizeOfFile(f));
  const video = videos.includes(CLIP) ? CLIP : videos[0];
  return { screenshots, video: video && !run.media_cleared ? fileUrl(d, run, video) : null, run: runUrl(d, run) };
}

/** The merge gate for this run's PR, from gespann's own memory (no GitHub call). */
function mergeGate(d: McpDeps, p: Project, run: Run) {
  if (!p.gate) return { on: false };
  const h = d.db.hold(p.id, run.pr);
  return { on: true, held_as_draft: h?.held === 1, approved_by: h?.approved_by ?? null, approved_head: h?.approved_head ?? null };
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
    name: "get_run",
    title: "Get run",
    description:
      "Status, verdict, summary, every check (expected, observed, result, proof files, suggested fix), per linked issue (GitHub, or Linear or Jira when connected) whether its goal was met or missed, which outside services ran as fakes (access: real false) or with the project's key, the issues to act on, and show_user: up to three screenshot URLs with what the tester saw, the video and the run page, to show the user. Give run_id, or repo and pr for the newest run of that pull request.",
    inputSchema: {
      type: "object",
      properties: { run_id: { type: "integer" }, repo: { type: "string", description: "owner/repo or project id" }, pr: { type: "integer", minimum: 1 } },
      additionalProperties: false,
    },
    call: (a, v, d) => {
      const { run, project } = runOf(d, v, a);
      const judged = judgedOf(run);
      const files = filesOf(run);
      return json({
        ...runRow(d, run),
        repo: project.repo,
        started: run.started,
        merge_gate: mergeGate(d, project, run),
        verdict_written: judged?.verdict?.verdict ?? null,
        summary: judged?.verdict?.summary ?? null,
        issues: issuesOf(run, judged),
        checks: (judged?.verdict?.checks ?? []).map((c, i) => ({ n: i + 1, ...c })),
        goals: judged?.verdict?.goals ?? [],
        // Outside services the copy faked or reached with the project's key (docs/access.md).
        ...(judged?.access?.length ? { access: judged.access } : {}),
        proof: judged?.verdict?.proof ?? [],
        files: files.map((f) => ({ name: f, kind: kindOf(f), url: fileUrl(d, run, f) })),
        show_user: showUser(d, run, judged),
        ...(run.media_cleared ? { media_deleted: `${run.media_cleared}: screenshots and recording were deleted after the PR closed` } : {}),
      });
    },
  },
  {
    name: "get_review",
    title: "Get review",
    description: "The review of this run as gespann posts it on the pull request, in Markdown (summary, open checks, passed checks, screenshot links). The merge gate's state is in get_run.",
    inputSchema: { type: "object", properties: { run_id: { type: "integer" }, repo: { type: "string" }, pr: { type: "integer", minimum: 1 } }, additionalProperties: false },
    call: (a, v, d) => {
      const { run } = runOf(d, v, a);
      if (run.status === "queued" || run.status === "running") return { content: [{ type: "text", text: `Run ${run.id} is ${run.status}; the review is written when it ends.` }] };
      if (run.status === "cancelled") return { content: [{ type: "text", text: `Run ${run.id} was cancelled (${run.error ?? "superseded"}); it has no review.` }] };
      const review = runComment(d.baseUrl, run, judgedOf(run), filesOf(run), "");
      // gespann comments only when there is something to read (not for an ungated SKIP), and a post can fail.
      const note = run.comment_id ? "" : `Not posted on the pull request: gespann wrote no comment for run ${run.id} (outcome ${run.outcome ?? "none"}). This is the review as gespann renders it.\n\n`;
      return { content: [{ type: "text", text: note + review }] };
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
      if (!filesOf(run).includes(file)) throw new ToolError(`run ${run.id} has no file ${JSON.stringify(file)}; get_run lists its files`);
      const path = join(d.dataDir, "runs", String(run.id), file);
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
      const link: Content = { type: "resource_link", uri: url, name: file, mimeType: image ?? video ?? "application/json", size };
      if (image && size <= MAX_INLINE_IMAGE) return { content: [{ type: "image", data: readFileSync(path).toString("base64"), mimeType: image }, { type: "text", text: `${file} (${size} bytes): ${url}` }] };
      if (image || video)
        return {
          content: [
            { type: "text", text: `${file} is ${video ? "the run's screen recording" : "too large to inline"} (${size} bytes, ${image ?? video}). Download: ${url}` },
            link,
          ],
        };
      return { content: [{ type: "text", text: readFileSync(path, "utf8").slice(0, 200_000) }] };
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
      const log = d.db.jobOfRun(run.id)?.log ?? "";
      const tail = Math.min(5000, Math.max(1, Number(a.tail_lines ?? 300) || 300));
      const lines = log.split("\n");
      const shown = lines.slice(-tail - 1).join("\n");
      return { content: [{ type: "text", text: shown.trim() ? shown : `Run ${run.id} has no log (status ${run.status}).` }] };
    },
  },
  {
    name: "rerun",
    title: "Rerun",
    description: `Tests the pull request of a run again, at the PR's current head (not the run's old head) merged into its base branch as it is now, like Rerun on the run page. Use it when a run failed or was blocked by something outside the PR, when you pushed and no run started, or when the base branch changed since a PASS (instead of a rebase). Does nothing while a run of the PR is queued or running (returns that run), refuses closed PRs and stops after ${MAX_RUNS_PER_HEAD} runs of the same head. Give run_id, or repo and pr. Follow the new run with get_run.`,
    inputSchema: { type: "object", properties: { run_id: { type: "integer" }, repo: { type: "string", description: "owner/repo or project id" }, pr: { type: "integer", minimum: 1 } }, additionalProperties: false },
    writes: true,
    call: async (a, v, d) => {
      const { run, project } = runOf(d, v, a);
      const { pull, queueRun } = d;
      if (!pull || !queueRun) throw new ToolError("this gespann instance cannot start runs: it has no GitHub App");
      if (project.setup !== "ready") throw new ToolError(`${project.repo} has no prepared environment yet (setup: ${project.setup}); prepare it on the project page first`);
      // Under the PR's lock, so two calls at once (or a push arriving) cannot start two runs.
      return withPrLock(project, run.pr, async () => {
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
          throw new ToolError(`gespann could not start a run: ${(err as Error).message}`);
        }
        const started = d.db.run_(id);
        return json({ started: true, run: started ? runRow(d, started) : { run_id: id, url: `${d.baseUrl}/runs/${id}` } });
      });
    },
  },
];

export const TOOL_NAMES = TOOLS.map((t) => t.name);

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
  switch (msg.method) {
    case "initialize": {
      const asked = String(msg.params?.protocolVersion ?? "");
      return reply(msg.id, {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false }, extensions: { "io.modelcontextprotocol/skills": {} } },
        serverInfo: { name: "gespann", title: "gespann", version: VERSION },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return reply(msg.id, {});
    case "tools/list":
      return reply(msg.id, {
        tools: TOOLS.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: { title: t.title, readOnlyHint: !t.writes, destructiveHint: false, idempotentHint: !t.writes, openWorldHint: !!t.writes } })),
      });
    // The agent skill, as the MCP skills extension serves it and as a plain resource for other clients.
    case "resources/list":
      return reply(msg.id, { resources: [SKILL_RESOURCE] });
    case "resources/templates/list":
      return reply(msg.id, { resourceTemplates: [] });
    case "resources/read":
      if (msg.params?.uri !== SKILL_URI) return fail(msg.id, -32602, `unknown resource ${JSON.stringify(msg.params?.uri)}`);
      return reply(msg.id, { contents: [{ uri: SKILL_URI, mimeType: "text/markdown", text: SKILL_MD }] });
    case "skills/list":
      return reply(msg.id, { resultType: "complete", skills: [SKILL_ENTRY], ttlMs: 300_000, cacheScope: "public" });
    case "skills/get":
      if (msg.params?.uri !== SKILL_URI) return fail(msg.id, -32602, `unknown skill ${JSON.stringify(msg.params?.uri)}`);
      return reply(msg.id, { resultType: "complete", skill: SKILL_ENTRY, ttlMs: 300_000, cacheScope: "public" });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === msg.params?.name);
      if (!tool) return fail(msg.id, -32602, `unknown tool ${JSON.stringify(msg.params?.name)}`);
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        return reply(msg.id, await tool.call(typeof args === "object" && args !== null ? args : {}, v, d));
      } catch (err) {
        if (err instanceof ToolError) return reply(msg.id, { content: [{ type: "text", text: err.message }], isError: true });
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
