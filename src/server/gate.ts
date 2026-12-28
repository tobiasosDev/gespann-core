import { sizeVideoNotices } from "./size-video-notices.ts";
import { logTimings, publishPhase } from "./timings.ts";
import { readRunSnapshot, checkRunSnapshot, retryRunSnapshot } from "./observations.ts";
import type { Judged } from "../verify/verdict.ts";
import { recipeTrigger, targetBranches, targetsBase } from "./branches.ts";
import { renderComment } from "./comment.ts";
import { rememberProofLinks } from "./evidence.ts";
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
export const APPROVE = /^\s*\/gespann[ \t]+approve[ \t]+([0-9a-f]{40})\s*$/i;

export type GateState = "off" | "testing" | "warning" | "failed" | "skipped" | "passed" | "approved";

export interface GateDeps {
  db: Db;
  github: () => Github;
  baseUrl: string;
}

/** The PR goes into a branch the target branches leave out (the project's, else the recipe's): gespann does not test it. */
export const offTarget = (p: Pick<Project, "branches" | "recipe">, pr: Pick<PullRequest, "base">) => !targetsBase(targetBranches(p, recipeTrigger(p.recipe)?.branches ?? []), pr.base.ref);

/** Strict mode needs a label. Confirmed mode applies to tested PRs on target branches. */
export const gated = (p: Pick<Project, "gate" | "branches" | "recipe">, pr: Pick<PullRequest, "labels" | "base">) => (p.gate === 2 || (p.gate === 1 && pr.labels.some((l) => l.name === GATE_LABEL))) && !offTarget(p, pr);

/** Test results belong to one head and target branch, even when GitHub keeps the SHA on a retarget. */
export const matchesPull = (run: Pick<Run, "head" | "base_ref">, pr: Pick<PullRequest, "head" | "base">) => run.head === pr.head.sha && run.base_ref === pr.base.ref;

/** A human can request an explicit test even while the PR is a draft or out of scope. */
export const automaticTestAllowed = (db: Db, p: Project, pr: PullRequest) => !offTarget(p, pr) && (!pr.draft || db.hold(p.id, pr.number)?.held === 1);

export async function neutralizeObsoleteCheck(d: Pick<GateDeps, "db" | "github">, p: Project, run: Run, reason: string): Promise<void> {
  d.db.dropCheckWrite(run.id); // the neutral check replaces a CI skip's pending write
  if (!run.check_run_id || approvedHead(d.db, p, run.pr, run.head)) return;
  await d.github().updateCheck(p.installation_id, p.repo, run.check_run_id, {
    status: "completed", conclusion: "neutral", title: "Test no longer applies", summary: `This test no longer applies because ${reason}.`,
  });
}

/** An invalid report or missing test is never evidence of a regression. */
export function confirmedFailure(run: Run): boolean {
  if (run.status !== "done" || run.outcome !== "FAIL" || !run.verdict || run.conflict) return false;
  const { decision } = JSON.parse(run.verdict) as Judged;
  return decision?.row === "D-2" || (decision?.row === "D-1" && decision.confirmed === true);
}

export function gateState(db: Db, p: Project, pr: Pick<PullRequest, "number" | "labels" | "head" | "base">): GateState {
  if (!gated(p, pr)) return "off";
  if (db.hold(p.id, pr.number)?.approved_head === pr.head.sha) return "approved";
  const run = db.runForHead(p.id, pr.number, pr.head.sha);
  // A push may take a held PR outside the recipe trigger.
  if (p.gate === 2 && (!run || run.base_ref !== pr.base.ref)) return "off";
  // A result for another target branch (the PR was retargeted since) counts as not tested yet.
  if (!run || run.status === "queued" || run.status === "running" || run.base_ref !== pr.base.ref) return "testing";
  if (run.status === "done" && run.outcome === "PASS") return "passed";
  if (p.gate === 2) return confirmedFailure(run) ? "failed" : "warning";
  return run.status === "done" && run.outcome === "SKIP" ? "skipped" : "failed";
}

/**
 * A merged or closed PR needs no test: its queued runs are cancelled and their checks skipped, so the
 * queue moves on to PRs that are still open.
 */
export async function publishClosedChecks(d: Pick<GateDeps, "db" | "github">, p: Project, pr: Pick<PullRequest, "merged">, runs: Run[]): Promise<void> {
  const what = pr.merged ? "merged" : "closed";
  for (const r of runs) {
    const check = r.check_run_id;
    if (check) await publishPhase(d.db, r.id, "Publish check", () => d.github().updateCheck(p.installation_id, p.repo, check, { status: "completed", conclusion: "skipped", title: `Skipped: the PR was ${what}`, summary: `The PR was ${what} before gespann started its test.` }))
      .catch((err: Error) => console.error(JSON.stringify({ level: "error", at: "skip-check", message: err.message })));
    logTimings(d.db, r.id);
  }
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
  const currentState = () => {
    const current = d.db.project(p.id);
    return current ? gateState(d.db, current, pr) : "off";
  };
  const holds = (s: GateState) => s === "testing" || s === "failed" || s === "skipped";
  const plan = d.db.write(() => {
    const state = currentState();
    const hold = holds(state);
    const held = d.db.hold(p.id, pr.number)?.held === 1;
    if (hold && !pr.draft) d.db.setHold(p.id, pr.number, { held: 1 });
    return { state, makeDraft: hold && !pr.draft, release: !hold && held };
  });
  let { state, release } = plan;
  if (plan.makeDraft) {
    try {
      await d.github().setDraft(p.installation_id, pr.node_id, true);
      pr.draft = true; // the caller's PR stays current for later steps
    } catch (err) {
      d.db.setHold(p.id, pr.number, { held: 0 });
      throw err;
    }
    state = d.db.write(() => {
      const next = currentState();
      if (!holds(next)) {
        // Another process may have finished releasing this PR before the draft mutation landed.
        d.db.setHold(p.id, pr.number, { held: 1 });
        d.db.requestGateRelease(p.id);
      }
      return next;
    });
    release = !holds(state);
  }
  if (release) {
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
    const checkId = run?.check_run_id ?? (await gh.createCheck(p.installation_id, p.repo, pr.head.sha, run ? `${d.baseUrl}/runs/${run.id}` : d.baseUrl, !!run));
    if (run && !run.check_run_id) d.db.updateRun(run.id, { check_run_id: checkId });
    await gh.updateCheck(p.installation_id, p.repo, checkId, approvedCheck(login));
  }
  if (!gated(p, pr)) return;
  // A push can arrive while GitHub updates the check. Reconcile the draft against the current head.
  const current = await d.github().pull(p.installation_id, p.repo, pr.number);
  if (current.base.repo.id !== p.repo_id || current.state !== "open") return;
  await applyGate(d, p, current);
  await refreshComment(d, p, current);
}

/** The gate's line in the PR comment. */
export function gateLine(state: GateState, approvedBy?: string | null, head = "<full commit SHA>", confirmed = false): string {
  const release = `To merge anyway, comment \`/gespann approve ${head}\`, ${confirmed ? "or click *Ready for review*." : "click *Ready for review*, or remove the `gespann` label."}`;
  switch (state) {
    case "warning":
      return "**Warning:** no confirmed regression. This result does not prevent merging. Review the evidence below.";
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
export async function upsertComment(d: GateDeps, p: Project, pr: number, body: string, recover = false): Promise<number> {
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
  const id = await d.github().comment(p.installation_id, p.repo, pr, text, recover);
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
      : p.gate === 2
        ? "No test applies to this head. The PR is no longer held."
        : "Only PRs with the `gespann` label are held in this mode. This PR has no such label and is no longer held.";
  const line = state === "off" && !retargeted ? off : gateLine(state, d.db.hold(p.id, pr.number)?.approved_by, pr.head.sha, p.gate === 2);
  const commentId = d.db.prComment(p.id, pr.number);
  const run = commentId ? d.db.runWithComment(p.id, pr.number, commentId) : undefined;
  if (run && !run.obsolete && matchesPull(run, pr)) {
    const judged = run.verdict ? (JSON.parse(run.verdict) as Judged) : null;
    const filter = d.db.evidence(run.id);
    const body = filter(runComment(d.baseUrl, run, judged, JSON.parse(run.files) as string[], line, d.db.jobOfRun(run.id)?.log, trackerTitles(d.db.project(p.id) ?? p, run, judged), d.db));
    const updated = await upsertComment(d, p, pr.number, body).catch(() => undefined);
    if (updated) rememberProofLinks(d.db, run, body, filter);
  } else if (retargeted && commentId) {
    const next = offTarget(p, pr) ? "Automatic testing does not cover this branch." : "Waiting for a test result for this target branch.";
    await upsertComment(d, p, pr.number, [`The target branch changed to \`${pr.base.ref}\`. The earlier result no longer applies. ${next}`, line].filter(Boolean).join("\n\n")).catch(() => undefined);
  } else if (commentId || state === "approved") {
    await upsertComment(d, p, pr.number, line).catch(() => undefined);
  }
}

export const ciPageLimitBlocked = (run: Pick<Run, "outcome" | "error">): boolean =>
  run.outcome === "BLOCKED" && !!run.error?.includes("100-page limit");

/** Only a tested FAIL follows the gate setting. Plan and acknowledge its exact check in SQLite,
 * on either side of the network call. A PATCH that lands late leaves its own durable repair. */
export async function publishFailedCheck(d: GateDeps, p: Project, run: Run, checkId: number, output: { title?: string; summary?: string } = {}, observed?: PullRequest, publication?: { owns: () => boolean; rearm: () => void; remember?: (summary: string) => void }, respectPublication = false): Promise<boolean> {
  const desired = () => {
    const hold = d.db.hold(p.id, run.pr);
    const approved = hold?.approved_head === run.head && hold.approved_by;
    if (approved) {
      const fields = approvedCheck(approved);
      return ciPageLimitBlocked(run) && output.summary ? { ...fields, summary: `${fields.summary}\n\n${output.summary}` } : fields;
    }
    const stored = d.db.run_(run.id);
    const mode = d.db.project(p.id)?.gate;
    const blocks = (mode === 1 || (mode === 2 && confirmedFailure(stored ?? run))) && !stored?.obsolete && stored?.status !== "cancelled";
    return { ...output, status: "completed" as const, conclusion: blocks ? "failure" as const : "neutral" as const };
  };
  const write = d.db.write(() => {
    if (respectPublication && d.db.hasPendingRunPublication(run.id)) return;
    if (publication && (!publication.owns() || d.db.run_(run.id)?.check_run_id !== checkId)) return;
    if (observed) checkRunSnapshot(d.db, p.id, observed);
    return { token: publication ? null : d.db.startGateCheckWrite(run.id, checkId), fields: desired() };
  });
  if (!write) return false;
  const { token, fields } = write;
  await d.github().updateCheck(p.installation_id, p.repo, checkId, fields);
  if (fields.summary) publication?.remember?.(fields.summary);
  d.db.write(() => {
    const current = desired();
    const settled = current.conclusion === fields.conclusion && current.title === fields.title;
    if (settled) {
      if (token) d.db.finishGateCheckWrite(token);
    }
    else {
      console.info(JSON.stringify({ at: "stale gate publication", run: run.id, checkId }));
      if (publication?.owns()) publication.rearm();
      else if (token) d.db.retryGateCheckWrite(token, run.id, checkId);
    }
  });
  return true;
}

/**
 * Releases every held PR the gate no longer applies to: all of them when the gate is switched off,
 * the ones into other branches when the target branches change. With the gate off, also unblock
 * completed tests on open PRs whose check could fail while the gate was on.
 */
export async function releaseAll(d: GateDeps, p: Project): Promise<boolean> {
  let complete = true;
  const pulls = new Set(d.db.heldPrs(p.id));
  if (p.gate !== 1) for (const n of d.db.failedCheckPrs(p.id)) pulls.add(n);
  for (const n of pulls) {
    await withPrLock(p, n, () => retryRunSnapshot(async () => {
      const pr = await readRunSnapshot(d, p, n);
      const project = d.db.project(p.id);
      if (!project || pr.base.repo.id !== project.repo_id || pr.merged || (project.gate !== 2 && gated(project, pr))) return;
      if (project.gate !== 1) {
        const run = d.db.runWithCheckForHead(p.id, n, pr.head.sha);
        if (run?.check_run_id && run.status === "done" && (project.gate !== 2 || !confirmedFailure(run)) && ((run.outcome === "FAIL" && run.verdict && !run.conflict) || ciPageLimitBlocked(run))) {
          await publishFailedCheck(d, project, run, run.check_run_id, {}, pr, undefined, true)
            .then((written) => { if (!written) complete = false; })
            .catch((err: Error) => {
              complete = false;
              console.error(JSON.stringify({ level: "error", at: "release-check", pr: n, message: err.message }));
            });
        }
      }
      if (pr.state !== "open" || !d.db.hold(p.id, n)?.held) return;
      await applyGate(d, project, pr);
      await refreshComment(d, project, pr);
    })).catch((err: Error) => {
      complete = false;
      console.error(JSON.stringify({ level: "error", at: "release", pr: n, message: err.message }));
    });
  }
  return complete;
}

export async function reconcileGateReleases(d: GateDeps, onlyProject?: number): Promise<void> {
  for (const write of d.db.dueGateCheckWrites(onlyProject)) {
    const run = d.db.run_(write.run_id);
    const p = run && d.db.project(run.project_id);
    if (p && run?.check_run_id === write.check_id) {
      try {
        await publishFailedCheck(d, p, run, write.check_id);
      } catch {
        // The new attempt has its own durable retry.
      }
    }
    d.db.finishGateCheckWrite(write.token);
  }
  for (const request of d.db.gateReleaseRequests(onlyProject)) {
    const p = d.db.project(request.project_id);
    if (!p) continue;
    // Reserve a project-level lock independently of the individual PR locks taken by releaseAll.
    await withPrLock(p, 0, async () => {
      if (d.db.gateReleaseRequests(p.id)[0]?.token !== request.token) return;
      const current = d.db.project(p.id);
      if (current && !await releaseAll(d, current)) return;
      d.db.finishGateRelease(p.id, request.token);
    });
  }
}

export function startGateReconciliation(d: GateDeps, githubReady: () => boolean): void {
  const tick = async () => {
    try {
      if (githubReady()) await reconcileGateReleases(d);
    } catch (err) {
      console.error(JSON.stringify({ level: "error", at: "release gate", message: (err as Error).message }));
    } finally {
      setTimeout(() => void tick(), 60_000).unref();
    }
  };
  void tick();
}
