import { sizeVideoNotices } from "./size-video-notices.ts";
import { logTimings, publishPhase } from "./timings.ts";
import type { Judged } from "../verify/verdict.ts";
import { recipeTrigger, targetBranches, targetsBase } from "./branches.ts";
import { renderComment } from "./comment.ts";
import { restrictedTrackerReport, type TrackerIssueTitle } from "./tracker-policy.ts";
import type { Db, Project, Run } from "./db.ts";
import { type Github, GithubError, type PullRequest } from "./github.ts";

/**
 * The merge gate. A PR with this label cannot be merged until gespann's test of its current head
 * passes: gespann turns it into a draft, which GitHub never merges, and back once the test passes.
 * This needs no branch protection, so it also works where required checks are not available.
 */
export const GATE_LABEL = "gespann";

/** A comment that releases the PR's current head without a passing test. */
export const APPROVE = /^\s*\/gespann\s+approve\b/i;

/** Comment authors who may release a PR: people with access to the repository. */
export const MAY_APPROVE = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export type GateState = "off" | "testing" | "failed" | "skipped" | "passed" | "approved";

export interface GateDeps {
  db: Db;
  github: () => Github;
  baseUrl: string;
}

/** The PR goes into a branch the target branches leave out (the project's, else the recipe's): gespann does not test it. */
export const offTarget = (p: Pick<Project, "branches" | "recipe">, pr: Pick<PullRequest, "base">) => !targetsBase(targetBranches(p, recipeTrigger(p.recipe)?.branches ?? []), pr.base.ref);

/** The gate applies: switched on for the project, the PR carries the label and goes into a target branch. */
export const gated = (p: Pick<Project, "gate" | "branches" | "recipe">, pr: Pick<PullRequest, "labels" | "base">) => p.gate === 1 && pr.labels.some((l) => l.name === GATE_LABEL) && !offTarget(p, pr);

/** Test results belong to one head and target branch, even when GitHub keeps the SHA on a retarget. */
export const matchesPull = (run: Pick<Run, "head" | "base_ref">, pr: Pick<PullRequest, "head" | "base">) => run.head === pr.head.sha && run.base_ref === pr.base.ref;

/** A human can request an explicit test even while the PR is a draft or out of scope. */
export const automaticTestAllowed = (db: Db, p: Project, pr: PullRequest) => !offTarget(p, pr) && (!pr.draft || db.hold(p.id, pr.number)?.held === 1);

export async function neutralizeObsoleteCheck(d: Pick<GateDeps, "db" | "github">, p: Project, run: Run, reason: string): Promise<void> {
  if (!run.check_run_id || approvedHead(d.db, p, run.pr, run.head)) return;
  await d.github().updateCheck(p.installation_id, p.repo, run.check_run_id, {
    status: "completed", conclusion: "neutral", title: "Test no longer applies", summary: `This test no longer applies because ${reason}.`,
  });
}

export function gateState(db: Db, p: Project, pr: Pick<PullRequest, "number" | "labels" | "head" | "base">): GateState {
  if (!gated(p, pr)) return "off";
  if (db.hold(p.id, pr.number)?.approved_head === pr.head.sha) return "approved";
  const run = db.runForHead(p.id, pr.number, pr.head.sha);
  // A result for another target branch (the PR was retargeted since) counts as not tested yet.
  if (!run || run.status === "queued" || run.status === "running" || run.base_ref !== pr.base.ref) return "testing";
  if (run.status === "done" && run.outcome === "PASS") return "passed";
  // Nothing tested is not a pass: a person decides.
  return run.status === "done" && run.outcome === "SKIP" ? "skipped" : "failed";
}

/**
 * A merged or closed PR needs no test: its queued runs are cancelled and their checks skipped, so the
 * queue moves on to PRs that are still open.
 */
export async function skipClosedRuns(d: Pick<GateDeps, "db" | "github">, p: Project, pr: Pick<PullRequest, "number" | "merged">, only?: number): Promise<Run[]> {
  const what = pr.merged ? "merged" : "closed";
  const runs = d.db.cancelQueuedRuns(p.id, pr.number, `the PR was ${what} before its test started`, only);
  for (const r of runs) {
    const check = r.check_run_id;
    if (check) await publishPhase(d.db, r.id, "Publish check", () => d.github().updateCheck(p.installation_id, p.repo, check, { status: "completed", conclusion: "skipped", title: `Skipped: the PR was ${what}`, summary: `The PR was ${what} before gespann started its test.` }))
      .catch((err: Error) => console.error(JSON.stringify({ level: "error", at: "skip-check", message: err.message })));
    logTimings(d.db, r.id);
  }
  return runs;
}

// eslint-disable-next-line no-restricted-syntax -- lock: serializes webhook handling inside one process; after a restart events re-read the PR
const locks = new Map<string, Promise<unknown>>();

/**
 * Runs gate work for one PR at a time. Webhooks arrive out of order and the worker reports
 * concurrently; each step reads the PR's current state from GitHub inside the lock.
 */
export function withPrLock<T>(p: Project, pr: number, fn: () => Promise<T>): Promise<T> {
  const key = `${p.id}:${pr}`;
  const next = (locks.get(key) ?? Promise.resolve()).catch(() => undefined).then(fn);
  locks.set(key, next);
  void next.finally(() => locks.get(key) === next && locks.delete(key)).catch(() => undefined);
  return next;
}

/**
 * Makes the PR's draft state match the gate: held while the head is untested, failed or skipped;
 * released when it passed, was approved, or lost the label. Only releases drafts gespann made.
 * Call inside withPrLock with the PR as GitHub has it now.
 */
export async function applyGate(d: GateDeps, p: Project, pr: PullRequest): Promise<GateState> {
  const state = gateState(d.db, p, pr);
  const hold = state === "testing" || state === "failed" || state === "skipped";
  const held = d.db.hold(p.id, pr.number)?.held === 1;
  if (hold && !pr.draft) {
    // Recorded first, so the webhook for our own change is known as ours.
    d.db.setHold(p.id, pr.number, { held: 1 });
    try {
      await d.github().setDraft(p.installation_id, pr.node_id, true);
      pr.draft = true; // the caller's PR stays current for later steps
    } catch (err) {
      d.db.setHold(p.id, pr.number, { held: 0 });
      throw err;
    }
  } else if (!hold && held) {
    // The hold stays recorded until GitHub confirms, so a failed release can be retried.
    if (pr.draft) await d.github().setDraft(p.installation_id, pr.node_id, false);
    pr.draft = false;
    d.db.setHold(p.id, pr.number, { held: 0 });
  }
  return state;
}

/** The person released this head of the PR without a passing test. */
export const approvedHead = (db: Db, p: Project, pr: number, head: string) => db.hold(p.id, pr)?.approved_head === head;

/** An approved head's gespann check: neutral, which a required check accepts. */
export const approvedCheck = (login: string) => ({
  status: "completed" as const,
  conclusion: "neutral" as const,
  title: `Approved by @${login} without a passing test`,
  summary: `@${login} approved this commit: it may be merged without a passing gespann test. A new push needs a new pass or approval.`,
});

/**
 * Releases the PR's current head without a passing test, on a person's word: its gespann check ends
 * neutral and a gated PR leaves draft. A head that passed keeps its green check; a head gespann never
 * started on gets a check, so a required check is not left missing. Call inside withPrLock.
 */
export async function approve(d: GateDeps, p: Project, pr: PullRequest, login: string): Promise<void> {
  d.db.setHold(p.id, pr.number, { approved_by: login, approved_head: pr.head.sha });
  const run = d.db.runForHead(p.id, pr.number, pr.head.sha);
  if (!(run?.status === "done" && run.outcome === "PASS" && run.check_run_id)) {
    const gh = d.github();
    const checkId = run?.check_run_id ?? (await gh.createCheck(p.installation_id, p.repo, pr.head.sha, run ? `${d.baseUrl}/runs/${run.id}` : d.baseUrl));
    await gh.updateCheck(p.installation_id, p.repo, checkId, approvedCheck(login));
  }
  if (!gated(p, pr)) return;
  await applyGate(d, p, pr);
  await refreshComment(d, p, pr);
}

/** The gate's line in the PR comment. */
export function gateLine(state: GateState, approvedBy?: string | null): string {
  const release = "To merge anyway, comment `/gespann approve`, click *Ready for review*, or remove the `gespann` label.";
  switch (state) {
    case "failed":
      return `**Held as draft** until the test passes. ${release}`;
    case "skipped":
      return `**Held as draft**: gespann found nothing to test in this change. ${release}`;
    case "testing":
      return "**Held as draft** while gespann tests the new head.";
    case "passed":
      return "**Test passed:** the PR is ready for review and merge.";
    case "approved":
      return `**Released** by @${approvedBy ?? "someone"} without a passing test.`;
    default:
      return "";
  }
}

export function acceptanceHistory(db: Db, baseUrl: string, run: Run): string {
  const attempts = db.completedAttempts(run);
  const first = attempts[0];
  if (!first) return "";
  const failures = attempts.filter(({ outcome }) => outcome === "FAIL" || outcome === "BLOCKED" || outcome === "SKIP");
  const project = db.project(run.project_id);
  const previous = db.run_(first.id);
  const restricted = project && previous && trackerTitles(project, previous, previous.verdict ? JSON.parse(previous.verdict) as Judged : null);
  const detail = (restricted ? "" : first.error ?? "").replaceAll(/\s+/g, " ").slice(0, 240);
  const failureLinks = failures.slice(-5).map((attempt) => `[${attempt.outcome}](${baseUrl}/runs/${attempt.id})`).join(", ");
  return `\n\nAcceptance attempts on this head. First [${first.outcome}](${baseUrl}/runs/${first.id})${detail ? ` (${detail})` : ""}. Current [${run.outcome ?? "FAIL"}](${baseUrl}/runs/${run.id}).${failures.length ? ` Earlier non-passing attempts (${failures.length}) ${failureLinks}.` : ""}`;
}

/** The result comment for a finished run, with the gate as it is now. */
export function trackerTitles(p: Project, run: Run, judged: Judged | null): TrackerIssueTitle[] | null {
  const oldRunHasTrackerGoals = !!judged?.verdict?.goals?.some((g) => !/^#\d+$/.test(g.issue));
  return restrictedTrackerReport(run.tracker_context, p.tracker_policy, p.private === 1, oldRunHasTrackerGoals);
}

export function runComment(baseUrl: string, run: Run, judged: Judged | null, files: string[], gate: string, log = "", titles?: TrackerIssueTitle[] | null, db?: Db): string {
  const body = renderComment({
    outcome: run.outcome ?? "FAIL",
    judged,
    error: run.error,
    files,
    sizeVideoNotices: run.media_cleared ? [] : sizeVideoNotices(log, files),
    fileUrl: (f) => `${baseUrl}/proof/${run.token}/${encodeURIComponent(f)}`,
    runUrl: `${baseUrl}/runs/${run.id}`,
    baseUrl,
    head: run.head,
    baseRef: run.base_ref,
    gate,
    conflict: run.conflict ? (JSON.parse(run.conflict) as string[]) : null,
    fork: run.fork === 1,
    trackerTitles: titles,
    trackerNotice: run.tracker_notice,
  });
  const seconds = run.finished && run.started ? Math.round((Date.parse(run.finished) - Date.parse(run.started)) / 1000) : NaN;
  const history = db ? acceptanceHistory(db, baseUrl, run) : "";
  return (!titles && !run.tracker_notice && seconds >= 0 ? body + "\n\nTest duration: " + seconds + " s." : body) + history;
}

/** Edits gespann's one comment on the PR, or writes it; remembers its id for the PR. */
export async function upsertComment(d: GateDeps, p: Project, pr: number, body: string): Promise<number> {
  const text = body.slice(0, 60_000);
  const previous = d.db.prComment(p.id, pr);
  if (previous) {
    try {
      await d.github().updateComment(p.installation_id, p.repo, previous, text);
      return previous;
    } catch (err) {
      // Only a deleted comment is replaced; any other error keeps the one comment and fails.
      if (!(err instanceof GithubError && err.status === 404)) throw err;
    }
  }
  const id = await d.github().comment(p.installation_id, p.repo, pr, text);
  d.db.setHold(p.id, pr, { comment_id: id });
  return id;
}

/**
 * Rewrites the PR's gespann comment with the gate's current state (after an approval, a removed label
 * or changed target branches). Without a result yet, the comment is just the gate line; the result
 * replaces it later.
 */
export async function refreshComment(d: GateDeps, p: Project, pr: PullRequest, { retargeted = false } = {}): Promise<void> {
  const state = gateState(d.db, p, pr);
  const off = !p.gate
    ? "The merge gate was switched off: the PR is no longer held."
    : offTarget(p, pr)
      ? `gespann does not test pull requests into \`${pr.base.ref}\`: the PR is no longer held.`
      : "The `gespann` label was removed: the PR is no longer held.";
  const line = state === "off" && !retargeted ? off : gateLine(state, d.db.hold(p.id, pr.number)?.approved_by);
  const commentId = d.db.prComment(p.id, pr.number);
  const run = commentId ? d.db.runWithComment(p.id, pr.number, commentId) : undefined;
  if (run && !run.obsolete && matchesPull(run, pr)) {
    const judged = run.verdict ? (JSON.parse(run.verdict) as Judged) : null;
    await upsertComment(d, p, pr.number, runComment(d.baseUrl, run, judged, JSON.parse(run.files) as string[], line, d.db.jobOfRun(run.id)?.log, trackerTitles(d.db.project(p.id) ?? p, run, judged), d.db)).catch(() => undefined);
  } else if (retargeted && commentId) {
    const next = offTarget(p, pr) ? "Automatic testing does not cover this branch." : "Waiting for a test result for this target branch.";
    await upsertComment(d, p, pr.number, [`The target branch changed to \`${pr.base.ref}\`. The earlier result no longer applies. ${next}`, line].filter(Boolean).join("\n\n")).catch(() => undefined);
  } else if (commentId || state === "approved") {
    await upsertComment(d, p, pr.number, line).catch(() => undefined);
  }
}

/**
 * Releases every held PR the gate no longer applies to: all of them when the gate is switched off,
 * the ones into other branches when the target branches change.
 */
export async function releaseAll(d: GateDeps, p: Project): Promise<void> {
  for (const n of d.db.heldPrs(p.id)) {
    await withPrLock(p, n, async () => {
      const pr = await d.github().pull(p.installation_id, p.repo, n);
      if (gated(p, pr)) return;
      await applyGate(d, p, pr);
      await refreshComment(d, p, pr);
    }).catch((err: Error) => console.error(JSON.stringify({ level: "error", at: "release", pr: n, message: err.message })));
  }
}

