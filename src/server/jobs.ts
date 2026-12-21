import { checkRunSnapshot, readRunSnapshot, retryRunSnapshot, StaleRunSnapshot } from "./observations.ts";
import { logTimings, publishPhase, recordPush, waitPhase } from "./timings.ts";
import { createHash } from "node:crypto";
import { alertJobEnded } from "./alerts.ts";
import { checkTitle, conflictNote } from "./comment.ts";
import type { Config } from "./config.ts";
import { type Db, type Job, MAX_PUBLICATION_ATTEMPTS, type Project, type Run } from "./db.ts";
import { type AdmitWait, isWait, type ModuleRunEnd, type ServerModule } from "./extension.ts";
import { acceptanceHistory, applyGate, approvedCheck, approvedHead, automaticTestAllowed, ciPageLimitBlocked, confirmedFailure, gated, gateLine, gateState, type GateState, matchesPull, neutralizeObsoleteCheck, publishFailedCheck, runComment, trackerTitles, upsertComment, withPrLock } from "./gate.ts";
import { GithubCiPageLimit, GithubError, GithubRateLimited, type CheckIdentity, type Github, isRateLimit, type LinkedIssue, type OtherChecks, rateLimitUntil } from "./github.ts";
import type { Mailer } from "./mail.ts";
import { type JiraAccess, jiraIssues, type JiraNet } from "./jira.ts";
import { linearIssues } from "./linear.ts";
import { isFork } from "./fork.ts";
import { legacyJiraProjects, readTrackerPolicy, type TrackerIssueTitle } from "./tracker-policy.ts";
import { type ImageLink, imagesInHtml, imagesInMarkdown } from "./references.ts";
import { sweepSupersededMedia } from "./retention.ts";
import { isRuntimeFile } from "../verify/plan.ts";
import { codeSpan, PROOF_STOP_WHYS, proofCopy, proofNote, proofStop, proofWaitCopy, type ProofStopWhy, type ProofWait } from "../verify/pdd.ts";
import { parseRecipe, recipePddCheck, type PddCheckConfig } from "../verify/recipe.ts";
import type { Judged } from "../verify/verdict.ts";
import { runSummary, runWebhook, type WebhookDeps } from "./webhooks.ts";

/**
 * The parts of a job that talk to GitHub or the server module. The orchestrator runs every job
 * (docs/orchestrator.md) and calls these through the internal API (internal.ts).
 */

export interface JobDeps {
  db: Db;
  github: () => Github;
  config: Config;
  /** `SERVER_MODULE`: asked before each job starts, told when it ended. */
  module?: ServerModule | null;
  /** Mails owners whose jobs keep going wrong (alerts.ts); none in tests that do not ask for it. */
  mailer?: Mailer | null;
}



const CONCLUSION = { PASS: "success", SKIP: "neutral", BLOCKED: "neutral", FAIL: "failure" } as const;

/** The project owner's issue trackers: each already opened, or why its stored credentials do not open. */
export interface Trackers {
  linear?: string | Error | null;
  jira?: JiraAccess | Error | null;
}

/**
 * The PR text and the issues it resolves, as the tester reads them. The issues set the PR's goal:
 * GitHub issues of this repository, and Linear or Jira issues when the project owner connected them.
 * When GitHub or a tracker does not answer, the tester judges from what it has, as for a PR without
 * issues, and `unread` says so. An issue two trackers both know under the same key counts once.
 * `images` are the images of the issues' descriptions and the PR text, issues first: one may show the
 * intended result. GitHub's come from its rendered text, where private uploads are readable.
 */
export async function prContext(
  gh: Github, p: Project, pr: number, trackers: Trackers = {}, net: JiraNet = {}, run?: Pick<Run, "fork" | "head">,
): Promise<{ prText: string; issues: LinkedIssue[]; trackerIssues: TrackerIssueTitle[]; trackerNotice: string | null; images: ImageLink[]; unread: string | null }> {
  const pull = await gh.pull(p.installation_id, p.repo, pr);
  const unread: string[] = [];
  let jiraProjectNotAllowed = false;
  const from = <T>(name: string, access: T | Error | null | undefined, read: (a: T) => Promise<LinkedIssue[]>): Promise<LinkedIssue[]> =>
    access
      ? (access instanceof Error ? Promise.reject(access) : read(access)).catch((err: Error) => {
          unread.push(`${name} issue goals not checked: ${err.message.slice(0, 300)}`);
          return [];
        })
      : Promise.resolve([]);
  const policy = readTrackerPolicy(p.tracker_policy);
  const repoPath = `/${p.repo.toLowerCase()}`;
  const pullPath = `${repoPath}/pull/${pr}`;
  const runMatches = !run || run.head === pull.head.sha;
  const repoMatches = p.repo.toLowerCase() === pull.base?.repo?.full_name?.toLowerCase()
    && (!p.repo_id || pull.base.repo.id === p.repo_id);
  const fork = run?.fork === 1 || !pull.base?.repo || isFork(pull);
  if (fork && (run?.fork === 1 || trackers.linear || trackers.jira)) {
    unread.push("Linear, Jira and Confluence issue goals not read because this pull request comes from a fork.");
  } else if ((!runMatches || !repoMatches) && (trackers.linear || trackers.jira)) {
    unread.push("Tracker issue goals not read because GitHub returned a different head or repository. Start a new run for the current pull request.");
  }
  const mayRead = !fork && repoMatches && runMatches;
  const lists = await Promise.all([
    gh.linkedIssues(p.installation_id, p.repo, pr, pull.body).catch((err: Error) => {
      unread.push(`Issue goals not checked: GitHub did not list the issues this PR resolves (${err.message.slice(0, 300)})`);
      return [];
    }),
    from("Linear", mayRead ? trackers.linear : null, (key) =>
      linearIssues(key, { ...pull, html_url: `https://github.com/${pull.base.repo.full_name}/pull/${pr}` }, net.fetchImpl ?? fetch, { teams: policy.linearTeams, repoUrl: `https://github.com/${pull.base.repo.full_name}`, unread })),
    from("Jira", mayRead ? trackers.jira : null, (a) =>
      jiraIssues(a, pull, net, {
        projects: [...policy.jiraProjects, ...legacyJiraProjects(p.jira_legacy_scope, a.url)],
        spaces: policy.confluenceSpaces, githubPaths: [repoPath, pullPath], unread,
        onProjectNotAllowed: () => { jiraProjectNotAllowed = true; },
      })),
  ]);
  const seen = new Set<string>();
  const issues = lists.flat().filter((i) => {
    const k = i.ref.trim().toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const github = new Set((lists[0] ?? []).map((i) => i.ref));
  const linear = new Set((lists[1] ?? []).map((i) => i.ref));
  const html = (n: number, from: string) =>
    gh.bodyHtml(p.installation_id, p.repo, n).then(
      (h) => imagesInHtml(h, from),
      (err: Error) => {
        unread.push(`Images of ${from === "PR" ? "the PR text" : from} not read: ${err.message.slice(0, 200)}`);
        return [];
      },
    );
  // Only a text with an image costs a request for its rendered form.
  const pictured = (text: string) => /<img\b|!\[/i.test(text);
  // A project that switched target images off: no image is read, the tester gets none.
  const found = p.target_images === 0 ? [] : await Promise.all([
    ...issues.map((i) => {
      if (github.has(i.ref)) return pictured(i.body) ? html(Number(i.ref.slice(1)), i.ref) : Promise.resolve([]);
      // A Linear upload is read with the Linear key; any other image of a tracker's issue anonymously.
      if (linear.has(i.ref)) return Promise.resolve(imagesInMarkdown(i.body, i.ref).map((x): ImageLink => ({ ...x, private: true, ...(x.url.startsWith("https://uploads.linear.app/") ? { tracker: "linear" } : {}) })));
      return Promise.resolve(i.images ?? []);
    }),
    pictured(pull.body ?? "") ? html(pr, "PR") : Promise.resolve([]),
  ]);
  const trackerIssues = issues.filter((i) => !github.has(i.ref)).map(({ ref, title }) => ({ ref, title }));
  const trackerNotice = jiraProjectNotAllowed
    ? "Jira issue goals were skipped. Ask the project owner to add the Jira project keys in Setup → Tracker access → Jira project keys, then rerun."
    : null;
  return { trackerIssues, trackerNotice, prText: `# ${pull.title}\n\n${pull.body ?? ""}\n`, issues: issues.map(({ images: _, ...i }) => i), images: found.flat(), unread: unread.join("; ") || null };
}

/** Title and description of each linked issue, for the tester. */
export function issuesText(issues: LinkedIssue[]): string {
  const pages = (i: LinkedIssue) => (i.pages ?? []).map((p) => `\n## Confluence page linked from ${i.ref}: ${p.title || "(untitled)"}\n\n${p.url}\n\n${p.text.trim() || "(empty page)"}\n`).join("");
  return `${issues.map((i) => `# ${i.ref}: ${i.title}\n\n${i.url}\n\n${i.body.trim() || "(no description)"}\n${pages(i)}`).join("\n---\n\n")}`;
}

/** What reporting a run needs. */
export type ReportDeps = Pick<JobDeps, "db" | "github" | "config">;

async function earlierCiFailures(d: ReportDeps, p: Project, run: Run): Promise<string> {
  try {
    const history = await d.github().earlierCiFailures(p.installation_id, p.repo, run.head, d.db);
    return history.length ? "\n\nEarlier CI results for this head\n\n" + history.join("\n") : "";
  } catch {
    return "";
  }
}

/** Apply the current run state to GitHub. Each attempt claims only this run's publication. */
export async function publishRun(d: ReportDeps, id: number, locked = false, log: (message: string) => void = () => undefined): Promise<void> {
  const run = d.db.run_(id);
  const p = run && d.db.project(run.project_id);
  if (!run || !p) return;
  const publish = async () => {
    const attempt = d.db.takeRunPublication(id);
    if (!attempt) return;
    try {
      const latest = d.db.run_(id) ?? run;
      if (attempt.evidence_only) await publishEvidence(d, p, latest, attempt.tries);
      else await publishOnce(d, p, latest, attempt.tries, log);
      d.db.finishRunPublication(id, attempt);
    } catch (err) {
      const permanent = permanentPublicationError(err);
      const exhausted = attempt.tries >= MAX_PUBLICATION_ATTEMPTS;
      const message = permanent ?? (exhausted
        ? `GitHub publication stopped after ${MAX_PUBLICATION_ATTEMPTS} attempts. Last error: ${errText(err).slice(0, 220)}. Rerun the test to try again.`
        : errText(err).slice(0, 400));
      d.db.retryRunPublication(id, attempt.tries, message, !!permanent || exhausted);
      log(message);
    }
  };
  if (locked) await publish();
  else await withPrLock(p, run.pr, publish);
}

function permanentPublicationError(err: unknown): string | null {
  if (!(err instanceof GithubError)) return null;
  if (err.status === 404 || err.status === 410) return `GitHub could not find the resource (${err.status}). Check that the repository and PR are accessible, then rerun the test.`;
  if (err.status === 403 && /locked/i.test(err.message)) return "GitHub rejected the PR comment (403). Unlock the conversation, then rerun the test.";
  if (err.status === 401 || err.status === 422 || (err.status === 403 && /permission|resource not accessible/i.test(err.message))) {
    return `GitHub rejected the check or PR update (${err.status}). Check the GitHub App's access and permissions, then rerun the test.`;
  }
  return null;
}

/** Optional pictures can update the existing PR comment, never the gate or a completed check. */
async function publishEvidence(d: ReportDeps, p: Project, run: Run, tries: number): Promise<void> {
  if (p.source || !run.comment_id) return;
  const pull = await retryRunSnapshot(() => readRunSnapshot(d, p, run.pr));
  const current = d.db.runsOfPr(p.id, run.pr, 1)[0];
  if (pull.state !== "open" || pull.number !== run.pr || pull.base.repo.id !== p.repo_id || !matchesPull(run, pull)
      || current?.id !== run.id || current.obsolete || current.media_cleared || current.status !== "done"
      || !current.verdict || current.comment_id !== run.comment_id || d.db.prComment(p.id, run.pr) !== run.comment_id
      || !d.db.ownsRunPublication(run.id, tries) || (current.automatic && !automaticTestAllowed(d.db, p, pull))) return;

  const judged = JSON.parse(current.verdict) as Judged;
  const line = gated(p, pull) ? gateLine(gateState(d.db, p, pull), d.db.hold(p.id, run.pr)?.approved_by, run.head, p.gate === 2) : "";
  const body = runComment(d.config.baseUrl, current, judged, JSON.parse(current.files), line, d.db.jobOfRun(run.id)?.log, trackerTitles(p, current, judged), d.db);
  const comment = run.comment_id;
  await publishPhase(d.db, run.id, "Publish comment", () =>
    d.github().updateComment(p.installation_id, p.repo, comment, d.db.evidence(run.id)(body).slice(0, 60_000)));
}

async function publishOnce(d: ReportDeps, p: Project, run: Run, tries: number, log: (s: string) => void): Promise<void> {
  const owns = () => d.db.ownsRunPublication(run.id, tries);
  const retry = tries > 1;
  const gh = d.github();
  const detailsUrl = `${d.config.baseUrl}/runs/${run.id}`;
  const externalId = createHash("sha256").update(run.token).digest("hex");
  if (!run.check_run_id) {
    const check = retry || !d.db.canCreateRunCheck(run) ? await gh.findCheck(p.installation_id, p.repo, run.head, detailsUrl, externalId) : null;
    if (!owns()) return;
    const checkId = check ?? (d.db.canCreateRunCheck(run) ? await gh.createCheck(p.installation_id, p.repo, run.head, detailsUrl, false, externalId) : null);
    if (!checkId || !owns()) return;
    d.db.setPublicationCheck(run.id, tries, null, checkId);
  }
  const latest = d.db.run_(run.id) ?? run;
  if (latest.status === "done" || latest.status === "failed") {
    const judged = JSON.parse(latest.verdict ?? "null") as Judged | null;
    await reportLocked(d, p, latest, judged, JSON.parse(latest.files) as string[], log, { owns, rearm: () => d.db.rearmRunPublication(run.id, tries) }, retry);
    if (judged?.verdict) {
      sweepSupersededMedia(d.db, d.config.dataDir, p.id, latest.pr, latest.id);
    }
  } else if (latest.status === "cancelled") {
    const reason = latest.error ?? "This run was cancelled.";
    if (reason === "the pull request changed target branch" || reason === "the pull request became a draft") {
      if (latest.check_run_id) await neutralizeObsoleteCheck({ db: d.db, github: d.github }, p, { ...latest, check_run_id: latest.check_run_id }, reason);
      return;
    }
    const closed = /the PR was (closed|merged) before its test started/.exec(latest.error ?? "")?.[1];
    await updateRunCheck(d, p, latest, closed
      ? { status: "completed", conclusion: "skipped", title: `Skipped: the PR was ${closed}`, summary: `The PR was ${closed} before gespann started its test.` }
      : { status: "completed", conclusion: "cancelled", title: "Test cancelled", summary: latest.error ?? "This run was cancelled." });
  } else {
    const hold = d.db.hold(p.id, run.pr);
    if (hold?.approved_head === run.head && hold.approved_by) {
      await updateRunCheck(d, p, latest, { ...approvedCheck(hold.approved_by), detailsUrl });
    } else if (run.check_run_id && latest.status === "queued") {
      await updateRunCheck(d, p, latest, { status: "queued", detailsUrl, title: "Queued", summary: `Follow the test at ${detailsUrl}.` });
    }
  }
}

async function updateRunCheck(d: ReportDeps, p: Project, run: Run, fields: Parameters<Github["updateCheck"]>[3]): Promise<void> {
  if (!run.check_run_id) return;
  await d.github().updateCheck(p.installation_id, p.repo, run.check_run_id, fields);
}

export async function drainRunPublications(d: ReportDeps): Promise<void> {
  await Promise.all([...d.db.dueRunPublications().map((id) => publishRun(d, id)), ...d.db.dueCheckWrites().map((id) => drainCheckWrite(d, id))]);
}

/** Gate, check and PR comment for a finished run. */
export async function report(d: ReportDeps, p: Project, run: Run, judged: Judged | null, files: string[], log: (s: string) => void): Promise<void> {
  await withPrLock(p, run.pr, () => reportLocked(d, p, run, judged, files, log));
}

async function reportLocked(d: ReportDeps, started: Project, run: Run, judged: Judged | null, files: string[], log: (s: string) => void, publication?: { owns: () => boolean; rearm: () => void }, retry = false): Promise<void> {
  const owns = publication?.owns;
  // A lite project has no pull request to report to.
  if (started.source) return;
  const gh = d.github();
  const p = d.db.project(started.id) ?? started;
  const outcome = run.outcome ?? "FAIL";
  const gate = { db: d.db, github: d.github, baseUrl: d.config.baseUrl };
  let state = "off" as GateState;
  let gateText = "";
  let followupError: unknown;
  const pull = await retryRunSnapshot(() => readRunSnapshot(d, p, run.pr)).catch((err: unknown) => {
    if (err instanceof StaleRunSnapshot && outcome !== "PASS") throw err;
    followupError = err;
    return null;
  });
  if (owns && !owns()) return;
  const latest = d.db.runsOfPr(p.id, run.pr, 1)[0];
  const stored = d.db.run_(run.id);
  if (stored?.status === "cancelled" || stored?.obsolete) return;
  const obsolete = pull?.head.sha === run.head && (!matchesPull(run, pull) || (run.automatic && !automaticTestAllowed(d.db, p, pull)));
  const current = pull?.state === "open" && matchesPull(run, pull) && !obsolete && latest?.id === run.id;
  if (pull && current && gated(p, pull)) {
    try {
      state = await applyGate(gate, p, pull);
      gateText = gateLine(state, d.db.hold(p.id, run.pr)?.approved_by, run.head, p.gate === 2);
    } catch (err) {
      followupError = err;
      state = gateState(d.db, p, pull);
    }
    log(`merge gate: ${state}`);
  }
  const filterOutput = d.db.evidence(run.id);
  const currentRun = d.db.run_(run.id) ?? run;
  const titles = trackerTitles(p, currentRun, judged);
  // The PR comment tracks the current draft state. A check is a record of the
  // test on this commit and can outlive a label, approval or gate mode change.
  const jobLog = d.db.jobOfRun(run.id)?.log;
  const render = (line: string) => filterOutput(runComment(d.config.baseUrl, currentRun, judged, files, line, jobLog, titles, d.db));
  const body = render(gateText);
  const conflict = run.conflict ? conflictNote(run.base_ref, JSON.parse(run.conflict) as string[]) : null;
  const conclusion = checkConclusion({ outcome, tested: !conflict && !!judged?.verdict, gate: p.gate === 1 || (p.gate === 2 && confirmedFailure(run)), approved: approvedHead(d.db, p, run.pr, run.head) });
  const checkId = stored?.check_run_id ?? run.check_run_id;
  if (conclusion === "success" && !pull) {
    if (checkId) await updateRunCheck(d, p, { ...run, check_run_id: checkId }, {
      status: "in_progress", title: "Waiting to confirm the pull request target",
      summary: "The test result is saved. GitHub has not confirmed the tested head and target branch.",
    });
    throw followupError;
  }
  if (conclusion === "success" && pull && (pull.head.sha !== run.head || pull.number !== run.pr || pull.base.repo.id !== p.repo_id)) {
    await neutralizeObsoleteCheck(gate, p, { ...run, check_run_id: checkId }, "the pull request no longer matches this test");
    log("this result is no longer current: it does not update the PR comment");
    return;
  }
  if (obsolete && pull.state === "open" && pull.base.ref !== run.base_ref && latest?.id === run.id) {
    // Dispatch through the normal trigger, fork approval and run deduplication path,
    // including when the retarget webhook itself is delayed or never arrives.
    d.db.storeWebhook(`observed-retarget-${run.id}-${pull.runGeneration}`, "pull_request", JSON.stringify({
      action: "edited", changes: { base: true }, repository: { id: p.repo_id },
      pull_request: { number: run.pr, state: "open" },
    }));
  }
  // A CI skip's check has its own check-only writer, which retries refusals (queued with the skip, see queue_ci_skip_check).
  const skipWriter = !!checkId && !obsolete && !ciPageLimitBlocked(currentRun) && d.db.hasCheckWrite(run.id);
  const ciSkip = checkId && !obsolete ? await ciSkipCheck(d, p, currentRun, !skipWriter && ciPageLimitBlocked(currentRun)) : undefined;
  // Without its writer (e.g. a publication retry), a CI skip's check still lets an approval or a newer test win; null: a newer test owns the check.
  const skip = ciSkip && !skipWriter && !ciPageLimitBlocked(currentRun) ? await finalSkipCheck(d, p, currentRun, checkId!, true) : ciSkip;
  const summary = checkId && !obsolete && !ciSkip ? ((gateText ? render("") : body) + filterOutput(await earlierCiFailures(d, p, run))).slice(0, 60_000) : "";
  if (owns && !owns()) return;
  if (checkId && obsolete) {
    const reason = matchesPull(run, pull) ? "the pull request is outside automatic testing" : "the pull request changed target branch";
    await neutralizeObsoleteCheck(gate, p, { ...run, check_run_id: checkId }, reason).catch((err: Error) => {
      if (owns) throw err;
      log(`could not complete the GitHub check: ${err.message}`);
    });
  } else if (checkId && skip && skipWriter) {
    // A write held elsewhere or backing off completes the check there.
    const lease = d.db.takeCheckWrite(run.id);
    if (lease) await publishPhase(d.db, run.id, "Publish check", () => writeSkipCheck(d, run.id, lease.tries, lease.check_id, true, log));
  } else if (checkId && skip !== null) {
    const output = {
      title: filterOutput(checkTitle({ outcome, judged, error: run.error, conflict: run.conflict ? (JSON.parse(run.conflict) as string[]) : null, baseRef: run.base_ref })),
      summary,
    };
    await publishPhase(d.db, run.id, "Publish check", async () => {
      if ((outcome === "FAIL" && !conflict && judged?.verdict) || ciPageLimitBlocked(run)) {
        await publishFailedCheck(gate, p, run, checkId, skip ?? output, pull ?? undefined, publication);
      } else {
        if (conclusion === "success" && pull) checkRunSnapshot(d.db, p.id, pull);
        await gh.updateCheck(p.installation_id, p.repo, checkId, skip ?? { status: "completed", conclusion, ...output });
      }
    }, !!judged?.verdict && !conflict)
      .catch((err: Error) => {
        if (owns) throw err;
        log(`could not complete the GitHub check: ${err.message}`);
      });
  }
  // A comment when there is something to read: a verdict, a tracker notice or a held PR that needs a person. Runs of
  // one PR run side by side; one of an older push that ends last must not replace the newer result.
  if (current && pull && judged?.verdict && !d.db.sql.prepare("select 1 from run_clocks where run_id=? and pushed is not null").get(run.id)) {
    void recordPush(d.db, gh, p.installation_id, pull, run.id).catch(() => {});
  }
  if (owns && !owns()) return;
  if (!current) log(pull ? "this result is no longer current: it does not update the PR comment" : "could not read the PR: its comment stays as it is");
  // A PR with merge conflicts gets the comment too: it tells the PR's agent to update the branch.
  else if ((outcome !== "SKIP" && (judged?.verdict || currentRun.tracker_notice)) || conflict || state === "failed" || state === "skipped" || state === "warning") {
    const commentId = await publishPhase(d.db, run.id, "Publish comment", () => upsertComment(gate, p, run.pr, body, retry)).catch((err: Error) => {
      if (owns) throw err;
      log(`could not comment on the PR: ${err.message}`);
      return null;
    });
    if (commentId && (!owns || owns())) d.db.updateRun(run.id, { comment_id: commentId });
  }
  if (owns && followupError) throw followupError;
  if (run.status === "failed") logTimings(d.db, run.id);
}

/**
 * The gespann/verify check's conclusion. Only the project's merge gate lets a FAIL fail the check:
 * with the gate off, results are reported and merging stays free, also under a rule that requires
 * the check. A head a person approved, and a run that could not test (conflict, sandbox, Codex),
 * end neutral.
 */
export function checkConclusion(r: { outcome: NonNullable<Run["outcome"]>; tested: boolean; gate: boolean; approved: boolean }): "success" | "neutral" | "failure" {
  if (!r.tested) return "neutral";
  if (r.outcome === "FAIL") return r.gate && !r.approved ? "failure" : "neutral";
  return CONCLUSION[r.outcome];
}

/** How often a run asks GitHub again while the PR's other checks run. */
export const CI_POLL_MS = 30_000;
const CI_SLOW_POLL_MS = 120_000;
const CI_SLOW_AFTER_MS = 5 * 60_000;
/** A PR without any other check yet gets this long for its CI to report, so a slow CI start is not taken for none. */
export const CI_GRACE_MS = 30_000;
/** Checks that still run after this long do not hold the test back any further. */
export const CI_MAX_WAIT_MS = 60 * 60_000;

export type CiStep = { kind: "go"; note?: string } | { kind: "wait"; ms: number; line: string } | { kind: "skip"; reason: string; unread?: true; blocked?: true };

/**
 * gespann is the last and most expensive stage: types, lint, tests and build run first, and the agent
 * starts only on a head whose other checks passed. A red check ends the run before it takes a sandbox.
 * With `parallelCi = true` (`PARALLEL_CI=1`), gespann starts in parallel with pending CI checks for faster merges.
 */
export function ciStep(c: OtherChecks, ageMs: number, parallelCi = false): CiStep {
  const names = (l: string[]) => (l.length > 5 ? `${l.slice(0, 5).join(", ")} and ${l.length - 5} more` : l.join(", "));
  if (c.failed.length) return { kind: "skip", reason: `the PR's other checks failed first (${names(c.failed)}); gespann tests once they pass` };
  if (parallelCi) return { kind: "go" };
  if (c.pending.length) {
    if (ageMs >= CI_MAX_WAIT_MS) return { kind: "go", note: `other checks still run after ${Math.round(ageMs / 60_000)} min (${names(c.pending)}): testing anyway` };
    return { kind: "wait", ms: ageMs >= CI_SLOW_AFTER_MS ? CI_SLOW_POLL_MS : CI_POLL_MS, line: `waiting for the PR's other checks: ${names(c.pending)}` };
  }
  if (!c.passed.length && ageMs < CI_GRACE_MS) return { kind: "wait", ms: CI_GRACE_MS - ageMs, line: "no other checks yet: waiting 30 s for CI to report" };
  return c.ignored?.length ? { kind: "go", note: `the required upstream checks passed; optional checks did not hold the run (${names(c.ignored)})` } : { kind: "go" };
}

const UNREAD_ACTION = "gespann starts a new test of this commit by itself once it can read all of them and they passed, while the commit is still the PR's head and target and the draft and fork rules allow it. It looks about once a minute. It needs the GitHub App's read access to both check runs and commit statuses for that. A `/gespann test` comment requests a new test, which also waits for CI first.";

async function ciSkipCheck(d: ReportDeps, p: Project, run: Run, history = true): Promise<Parameters<Github["updateCheck"]>[3] | undefined> {
  const filter = d.db.evidence(run.id);
  const reason = run.error;
  if (!reason) return;
  const stop = proofStop(run);
  if (stop) {
    // The check's name comes from the saved recipe: plain in the title, a code span in the Markdown summary.
    const note = proofNote(stop);
    return {
      status: "completed",
      conclusion: "skipped",
      title: filter(`${stop.state === "failed" ? "Skipped" : "Not tested"}: ${proofCopy(stop).title}`).slice(0, 200),
      summary: filter(`${note.text} ${note.fix}${acceptanceHistory(d.db, d.config.baseUrl, run)}${history ? await earlierCiFailures(d, p, run) : ""}`).slice(0, 60_000),
    };
  }
  const blocked = ciPageLimitBlocked(run);
  const unread = run.outcome === "SKIP" && reason.startsWith("could not read the PR's other checks");
  const failed = run.outcome === "SKIP" && reason.startsWith("the PR's other checks failed first");
  if (!blocked && !unread && !failed) return;
  const title = blocked ? "Blocked: incomplete CI results" : unread ? "Skipped: could not read CI results" : checkTitle({ outcome: "SKIP", judged: null, error: reason, conflict: null, baseRef: run.base_ref });
  const action = blocked ? "Reduce the number of CI results on this commit, then start gespann again." : unread ? UNREAD_ACTION : "gespann retries automatically when those checks pass on this pull request.";
  return {
    status: "completed",
    conclusion: blocked ? (p.gate === 1 && !approvedHead(d.db, p, run.pr, run.head) ? "failure" : "neutral") : "skipped",
    title: filter(title),
    summary: filter(`${reason[0]?.toUpperCase()}${reason.slice(1)}. ${action}${acceptanceHistory(d.db, d.config.baseUrl, run)}${history ? await earlierCiFailures(d, p, run) : ""}`).slice(0, 60_000),
  };
}

/** After this long without a successful write, a skip's check is left as GitHub shows it. */
export const CHECK_WRITE_GIVE_UP_MS = 24 * 60 * 60_000;
const SUPERSEDED = { status: "completed", conclusion: "neutral", title: "Superseded by a newer test", summary: "A newer gespann test of this commit replaces this one: see its check." } as const;

/** A skip's final check from the state stored now: an approval wins, and a newer test of the head supersedes it. */
async function finalSkipCheck(d: ReportDeps, p: Project, run: Run, checkId: number, history: boolean): Promise<Parameters<Github["updateCheck"]>[3] | null> {
  const newer = d.db.sql.prepare("select check_run_id from runs where project_id = ? and pr = ? and head = ? and id > ?").all(p.id, run.pr, run.head, run.id) as { check_run_id: number | null }[];
  if (newer.some((n) => n.check_run_id === checkId)) return null; // the newer test owns this check now
  if (newer.some((n) => n.check_run_id !== null)) return SUPERSEDED; // only when there is a newer check to point at
  const hold = d.db.hold(p.id, run.pr);
  const skip = await ciSkipCheck(d, p, run, history);
  if (hold?.approved_head === run.head && hold.approved_by) {
    const approved = approvedCheck(hold.approved_by);
    return ciPageLimitBlocked(run) && skip?.summary ? { ...approved, summary: `${approved.summary}\n\n${skip.summary}` } : approved;
  }
  return skip ?? null;
}

/**
 * Completes a finished CI skip's check by its ID and writes nothing else: no PR read, comment, draft state or
 * label. The intent is stored with the skip (trigger queue_ci_skip_check), so a refused or interrupted write is retried from
 * SQLite. Permanent answers, a closed PR, a removed installation and 24 hours of refusals end the retries.
 */
async function writeSkipCheck(d: ReportDeps, id: number, tries: number, checkId: number, history: boolean, log?: (s: string) => void): Promise<void> {
  const run = d.db.run_(id);
  const p = run && d.db.project(run.project_id);
  const retire = (why: string) => {
    d.db.finishCheckWrite(id, tries);
    console.info(JSON.stringify({ at: "check write retired", run: id, checkId, why }));
  };
  if (!run || !p || run.status !== "done") return retire("the run is gone or not finished");
  if (!p.installation_id) return retire("the GitHub App no longer has this repository");
  if (Date.now() - Date.parse(run.finished ?? run.created) > CHECK_WRITE_GIVE_UP_MS) return retire("GitHub refused the write for 24 hours");
  const cooldown = d.db.ciRetryAt(p.installation_id);
  if (cooldown > Date.now()) return d.db.retryCheckWrite(id, tries, cooldown, "the installation is rate-limited");
  try {
    let fields = await finalSkipCheck(d, p, run, checkId, history);
    for (let round = 0; fields && round < 3; round++) {
      // "Test no longer applies" dropped the row, or another holder took it over: write nothing.
      if (!d.db.ownsCheckWrite(id, tries)) return;
      if (d.db.run_(id)?.obsolete) return retire("the test no longer applies");
      await d.github().updateCheck(p.installation_id, p.repo, checkId, fields);
      // An approval or a newer test recorded while the write was on its way wins: write again.
      const after = await finalSkipCheck(d, p, run, checkId, false);
      fields = after && (after.title !== fields.title || after.conclusion !== fields.conclusion) ? after : null;
    }
    d.db.finishCheckWrite(id, tries);
  } catch (err) {
    const message = errText(err);
    log?.(`could not complete the GitHub check: ${message}`);
    const now = Date.now();
    if (err instanceof GithubRateLimited) return d.db.retryCheckWrite(id, tries, err.retryAt, message);
    if (err instanceof GithubError && isRateLimit(err)) return d.db.retryCheckWrite(id, tries, d.db.deferCiReads(p.installation_id, now, rateLimitUntil(err, now), true), message);
    if (err instanceof GithubError && [403, 404, 410, 422].includes(err.status)) return retire(`GitHub refused it for good: ${message}`);
    if (d.db.prClosure(p.id, run.pr)) return retire(`the pull request is closed: ${message}`);
    d.db.retryCheckWrite(id, tries, now + Math.min(3_600_000, 5000 * 2 ** Math.min(tries - 1, 10)), message);
  }
}

async function drainCheckWrite(d: ReportDeps, id: number): Promise<void> {
  // The lease guards across servers, the PR lock against an approval in this one.
  const lease = d.db.takeCheckWrite(id);
  if (!lease) return;
  const run = d.db.run_(id);
  const p = run && d.db.project(run.project_id);
  // The first attempt shows the earlier CI failures, as the publication would; retries spare those reads.
  const write = () => writeSkipCheck(d, id, lease.tries, lease.check_id, lease.tries === 1);
  await (run && p ? withPrLock(p, run.pr, write) : write());
}

/** Both CI sources were read in full. The recovery sweep needs that before it replaces an unreadable-CI skip. */
export const completeRead = (c: OtherChecks) => c.complete ?? (c.statuses && c.checkRuns !== false);

export const unreadCiSkip = (r: Run) => r.outcome === "SKIP" && r.ci_failed === null && r.error?.startsWith("could not read the PR's other checks") === true;

/** Marks the run's check as waiting or testing, unless a person approved its head: that check stays neutral. */
export async function pendingCheck(d: ReportDeps, p: Project, run: Run, fields: { status: "queued" | "in_progress"; title: string; summary: string }, owns = () => true): Promise<void> {
  if (p.source) return;
  // In the PR's lock, so an approval that lands at the same time is not undone.
  const reopened = await withPrLock(p, run.pr, async () => {
    if (!owns()) return null;
    const live = (s?: Run["status"]) => s === "queued" || s === "running";
    // A finished run's check is completed; a late write must not reopen it.
    const latest = d.db.run_(run.id);
    const checkId = latest?.check_run_id;
    if (!checkId || !live(latest.status) || approvedHead(d.db, p, latest.pr, latest.head)) return null;
    const filter = d.db.evidence(run.id);
    await d.github().updateCheck(p.installation_id, p.repo, checkId, { ...fields, title: filter(fields.title), summary: filter(fields.summary) });
    // The run may have finished on another server while this write was on its way: send its final write again.
    const after = d.db.run_(run.id);
    if (!after || live(after.status)) return null;
    if (after.status === "done" && !after.obsolete && await ciSkipCheck(d, p, after, false) && !ciPageLimitBlocked(after)) {
      d.db.queueCheckWrite(run.id, checkId);
      return "check";
    }
    d.db.republishRun(run.id);
    return "publication";
  }).catch(() => null);
  if (reopened) await (reopened === "check" ? drainCheckWrite(d, run.id) : publishRun(d, run.id)).catch(() => undefined);
}

// Concurrent jobs for the same repository and commit share the upstream read. The result is not
// cached after the read finishes: a later check cycle may see a new status or a retried check.
const pendingChecks = new WeakMap<Db, Map<string, Promise<OtherChecks>>>();

async function readOtherChecks(d: ReportDeps, p: Project, run: Run): Promise<OtherChecks> {
  const pending = pendingChecks.get(d.db) ?? new Map<string, Promise<OtherChecks>>();
  pendingChecks.set(d.db, pending);
  const revision = d.db.ciRevision(p.repo_id, run.head);
  const key = JSON.stringify([p.installation_id, p.repo, run.head, run.base_ref, revision]);
  const existing = pending.get(key);
  if (existing) return existing;
  const request = d.github().otherChecks(p.installation_id, p.repo, run.head, d.db, run.base_ref, revision);
  pending.set(key, request);
  try {
    return await request;
  } finally {
    pending.delete(key);
  }
}

/**
 * Sent by workers that save BLOCKED and the failed checks' identities from a CI skip. A worker without it
 * gets the legacy handler: the server applies the wait or the skip under the worker's claim.
 */
export const CI_DECISION_PROTOCOL = 2;

export type CiDecision = Exclude<CiStep, { kind: "skip" }> | {
  kind: "skip"; reason: string; blocked?: true; failed?: (string | CheckIdentity)[];
};

type ProofCheckEval =
  | { kind: "pass" }
  | { kind: "failed"; identity: CheckIdentity }
  | { kind: "inconclusive"; why: ProofStopWhy; identity: CheckIdentity };

function conclusionWhy(conclusion: string | null | undefined): ProofStopWhy {
  switch (conclusion) {
    case "cancelled":
      return "cancelled";
    case "timed_out":
      return "timed out";
    case "skipped":
      return "skipped";
    case "neutral":
      return "neutral";
    case "stale":
      return "stale";
    default:
      return "inconclusive";
  }
}

function proofWaitLabel(why: ProofStopWhy): string {
  if (why === "missing") return "not reported yet";
  if (why === "other app") return "reported by another app";
  return why;
}

/**
 * The proof check a queued run waits for: only when the saved recipe names one and `line` (a CI wait line,
 * or the job log's last line) is exactly the wait line `ciDecision` writes for it. Never reads other prose.
 */
export function proofWaitOf(recipe: string | null | undefined, line: string | undefined): ProofWait | null {
  const check = recipePddCheck(recipe);
  if (!check || !line) return null;
  for (const why of PROOF_STOP_WHYS) {
    if (line.endsWith(`waiting for the proof check ${check.name}: ${proofWaitLabel(why)}`)) return { check: check.name, app: check.app, why };
  }
  return null;
}

/**
 * Evaluates a configured `pdd.check` against unmasked GitHub observations on the PR head.
 * Matches only `source === "check"` with exact `name` and actual GitHub App slug (`obs.app === pddCheck.app`).
 * Only a completed `failure` is a proof failure; only a completed `success` passes; everything else is inconclusive.
 */
function evaluateProofCheck(checks: OtherChecks | null, pddCheck: PddCheckConfig): ProofCheckEval {
  const inconclusive = (why: ProofStopWhy, producer: string | null = null): ProofCheckEval => ({
    kind: "inconclusive",
    why,
    identity: { source: "check", name: pddCheck.name, producer, app: pddCheck.app, proof: "inconclusive", why },
  });
  if (!checks || checks.checkRuns === false) return inconclusive("unreadable");
  const obs = checks.observations ?? [];
  const matches = obs.filter((o) => o.check.source === "check" && o.check.name === pddCheck.name && o.app === pddCheck.app);
  if (matches.length > 1) return inconclusive("ambiguous");
  if (matches.length === 0) {
    const namesake = obs.some((o) => o.check.name === pddCheck.name);
    return inconclusive(namesake ? "other app" : "missing");
  }
  const m = matches[0]!;
  if (m.status !== "completed") return inconclusive("pending", m.check.producer);
  if (m.conclusion === "success") return { kind: "pass" };
  if (m.conclusion === "failure") {
    return {
      kind: "failed",
      identity: { source: "check", name: pddCheck.name, producer: m.check.producer, app: pddCheck.app, proof: "failed" },
    };
  }
  return inconclusive(conclusionWhy(m.conclusion), m.check.producer);
}

/** True when unrelated CI (other than the configured proof check itself) is already failing. */
function hasUnrelatedFailedCi(checks: OtherChecks | null, pddCheck: PddCheckConfig): boolean {
  if (!checks || !checks.failed.length) return false;
  if (!checks.observations) return true;
  const failedNames = new Set(checks.failed);
  return checks.observations.some(
    (o) =>
      o.result === "failed" &&
      failedNames.has(o.check.name) &&
      !(o.check.source === "check" && o.check.name === pddCheck.name && o.app === pddCheck.app),
  );
}

/** The worker applies this decision under its job lease. */
export async function ciDecision(d: ReportDeps, job: Job, p: Project, run: Run): Promise<{ decision: CiDecision; rateLimited: boolean }> {
  const created = Date.parse(run.created);
  const parallelCi = d.config.parallelCi === true;
  const pddCheck = recipePddCheck(p.recipe);
  let checks: OtherChecks | null = null;
  let unread = "";
  let retryAt = 0;
  let pageLimit = false;
  try {
    checks = await readOtherChecks(d, p, run);
  } catch (err) {
    unread = (err as Error).message.slice(0, 200);
    pageLimit = err instanceof GithubCiPageLimit;
    if (err instanceof GithubRateLimited) retryAt = err.retryAt;
  }
  const now = Date.now();
  const age = now - created;
  // Spread retries across jobs that were deferred to the same installation reset time.
  const retryIn = retryAt ? retryAt - now + (job.id % 30) * 1000 : 0;
  let step: CiStep;
  let proofFailed: CheckIdentity[] | undefined;
  if (pageLimit) {
    step = { kind: "skip", blocked: true, reason: unread };
  } else if (pddCheck) {
    const proof = evaluateProofCheck(checks, pddCheck);
    if (proof.kind === "failed") {
      step = {
        kind: "skip",
        reason: `the PR's other checks failed first: proof check ${pddCheck.name} (${pddCheck.app}) failed; no browser test ran`,
      };
      proofFailed = [proof.identity];
    } else if (proof.kind === "inconclusive" && !hasUnrelatedFailedCi(checks, pddCheck)) {
      if (age >= CI_MAX_WAIT_MS) {
        step = {
          kind: "skip",
          reason: `could not read the PR's other checks: proof check ${pddCheck.name} (${pddCheck.app}) ${proof.why} after 60 min; no browser test ran`,
        };
        proofFailed = [proof.identity];
      } else {
        step = {
          kind: "wait",
          ms: Math.max(age >= CI_SLOW_AFTER_MS ? CI_SLOW_POLL_MS : CI_POLL_MS, retryIn),
          line: `waiting for the proof check ${pddCheck.name}: ${proofWaitLabel(proof.why)}`,
        };
      }
    } else {
      // Explicit proof success, or unrelated red CI that should fail fast instead of waiting an hour.
      step = ciStep(checks!, age, parallelCi);
    }
  } else {
    step = checks
      ? ciStep(checks, age, parallelCi)
      : parallelCi
        ? { kind: "go", note: `could not read the PR's other checks (${unread}): testing in parallel` }
        : age >= CI_MAX_WAIT_MS
          ? { kind: "skip", unread: true, reason: `could not read the PR's other checks for an hour (${unread})` }
          : { kind: "wait", ms: Math.max(age >= CI_SLOW_AFTER_MS ? CI_SLOW_POLL_MS : CI_POLL_MS, retryIn), line: `could not read the PR's other checks (${unread}): trying again` };
  }
  if (step.kind === "go") {
    // Pre-boot triage: skip PRs that only touch tests, docs, CI, or recipe-ignored files without starting a sandbox.
    const gh = d.github();
    if (typeof gh.matchChangedFiles === "function") {
      let ignore: string[] = [];
      let label: string | undefined;
      if (p.recipe) {
        try {
          const trigger = parseRecipe(p.recipe).trigger;
          ignore = trigger.ignore;
          label = trigger.label;
        } catch {
          ignore = [];
        }
      }
      const forced = label ? await gh.pull(p.installation_id, p.repo, run.pr).then((pr) => pr.labels.some((l) => l.name === label)).catch(() => false) : false;
      if (!forced) {
        const matched = await gh.matchChangedFiles(p.installation_id, p.repo, { number: run.pr }, (path) => isRuntimeFile(path, ignore)).catch(() => "incomplete" as const);
        if (matched === "no-match") {
          return {
            decision: { kind: "skip", reason: "only non-runtime files changed (tests, docs, or CI); skipped without starting a sandbox" },
            rateLimited: false,
          };
        }
      }
    }
    const notes = [step.note];
    if (checks?.checkRuns === false && !job.log.includes("could not read check runs")) notes.push("the GitHub App could not read check runs: check its Checks permission");
    if (checks && !checks.statuses && !job.log.includes("commit statuses")) notes.push("the GitHub App may not read commit statuses: only check runs count as other checks");
    const note = notes.filter(Boolean).join("\n");
    return { decision: { kind: "go", ...(note ? { note } : {}) }, rateLimited: false };
  }
  if (step.kind === "skip") {
    const failed = proofFailed ?? (checks?.failed.length ? checks.observations?.filter((o) => o.result === "failed").map((o) => o.check) ?? checks.failed : undefined);
    return { decision: { kind: "skip", reason: step.reason, ...(step.blocked ? { blocked: true } : {}), ...(failed ? { failed } : {}) }, rateLimited: false };
  }
  // Keep a short cooldown from aligning the entire queue on the polling floor.
  const jitter = step.ms === CI_POLL_MS ? (job.id * 997) % 2000 : 0;
  return { decision: { ...step, ms: Math.max(1, Math.min(step.ms + jitter, created + CI_MAX_WAIT_MS - now)) }, rateLimited: !!retryAt };
}

/** Compatibility path for workers that expect the server to apply CI waits and skips. */
export async function awaitChecks(d: ReportDeps, job: Job, p: Project, run: Run, log: (s: string) => void, result?: Awaited<ReturnType<typeof ciDecision>>): Promise<"go" | "later" | "skipped"> {
  if (p.source) return "go";
  waitPhase(d.db, run.id, "Upstream CI");
  const { decision, rateLimited } = result ?? await ciDecision(d, job, p, run);
  if (!d.db.ownsCiJob(job)) return "go";
  if (decision.kind === "go") {
    waitPhase(d.db, run.id, "Queue wait");
    if (decision.note) for (const line of decision.note.split("\n")) log(line);
    return "go";
  }
  if (decision.kind === "wait") await publishCiWait(d, job, p, run, decision, rateLimited);
  if (!d.db.applyLegacyCi(job, decision)) return "go";
  if (decision.kind === "wait") return "later";
  await publishRun(d, run.id, false, log);
  logTimings(d.db, run.id);
  return "skipped";
}

export async function publishCiWait(d: ReportDeps, job: Job, p: Project, run: Run, decision: Extract<CiDecision, { kind: "wait" }>, rateLimited: boolean): Promise<void> {
  if (rateLimited) return;
  const last = d.db.job(job.id)?.log.trimEnd().split("\n").at(-1);
  if (last?.endsWith(decision.line)) return;
  // The proof check's name comes from the saved recipe: a code span, never loose Markdown.
  const wait = proofWaitOf(p.recipe, decision.line);
  const copy = wait && proofWaitCopy(wait);
  await pendingCheck(d, p, run, wait && copy ? {
    status: "queued",
    title: "Waiting for the proof check",
    summary: `${copy.lead[0]}${codeSpan(wait.check)}${copy.lead[1]} ${copy.now}`,
  } : {
    status: "queued",
    title: "Waiting for the other checks",
    summary: `gespann tests this PR once its other checks pass. ${decision.line[0]?.toUpperCase()}${decision.line.slice(1)}.`,
  }, () => d.db.ownsCiJob(job));
}

/** What the server module's calls need. */
export type ModuleDeps = Pick<JobDeps, "db" | "module"> & Partial<Pick<JobDeps, "config" | "mailer" | "github">> & {
  /** How long the visibility lookup before `admit` may take; VISIBILITY_MS unless a test shortens it. */
  visibilityMs?: number;
};

/** The token and the repository lookup together, well inside the orchestrator's 120 s for an admission. */
const VISIBILITY_MS = 10_000;

function moduleJob(d: ModuleDeps, job: Pick<Job, "id" | "kind">, p: Project, isPrivate = p.private !== 0) {
  const owner = d.db.user(p.owner_id);
  return { jobId: job.id, kind: job.kind, projectId: p.id, owner: { id: p.owner_id, login: owner?.login ?? "" }, platform: p.platform === "macos" ? ("macos" as const) : ("linux" as const), repo: p.repo, private: isPrivate };
}

/**
 * Whether the project's repository is private now, asked from GitHub by repository id: the app gets no event
 * when a repository changes visibility. Private when GitHub does not answer within the deadline. The answer
 * refreshes the stored value.
 */
async function livePrivate(d: ModuleDeps, p: Project): Promise<boolean> {
  // A local repository (lite) has no GitHub visibility to ask about: it counts as private.
  if (p.source) return true;
  const ms = d.visibilityMs ?? VISIBILITY_MS;
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, fail) => {
    timer = setTimeout(() => {
      abort.abort();
      fail(new Error(`GitHub did not answer within ${ms / 1000} s`));
    }, ms);
  });
  try {
    if (!d.github) throw new Error("no GitHub app");
    const ask = d.github().repoPrivate(p.installation_id, p.repo_id, abort.signal);
    // After the deadline nobody waits for it: its late failure must not go unhandled.
    ask.catch(() => undefined);
    const isPrivate = await Promise.race([ask, late]);
    d.db.setRepoPrivate(p.repo_id, isPrivate);
    return isPrivate;
  } catch (err) {
    console.error(JSON.stringify({ level: "warn", at: "repository visibility", project: p.id, message: errText(err) }));
    return true;
  } finally {
    clearTimeout(timer);
  }
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The server module's reason not to start this job, how long it waits first, or null. Throws when the module fails. */
export async function refusal(d: ModuleDeps, job: Pick<Job, "id" | "kind">, p: Project): Promise<string | AdmitWait | null> {
  if (!d.module?.admit) return null;
  try {
    const a = await d.module.admit(moduleJob(d, job, p, await livePrivate(d, p)));
    if (isWait(a)) return { waitMs: Math.max(1000, Math.round(a.waitMs)), reason: String(a.reason ?? "") };
    return typeof a === "string" ? a : null;
  } catch (err) {
    throw new Error(`${d.module.name} could not check this job: ${errText(err)}`);
  }
}

/** Runs this process announces at once; the rest wait in run_notices until one is done. */
export const NOTICES_IN_FLIGHT = 32;
/** Queued notices kept at most, e.g. while a receiver is down for days; older ones are dropped. */
export const MAX_QUEUED_NOTICES = 5_000;
/** How long the drain waits for a module's `runEnded` before it counts the run as announced. */
export const RUN_ENDED_MS = 120_000;
// Per open database, in this process: a notice under way is not taken again by the next tick
const underWay = new WeakMap<Db, Set<number>>();

/**
 * Announces each run that ended with an outcome to the project webhook and the server module: from the outcome
 * the database committed (trigger queue_run_notice), so a run CI ended before any job ran counts too. At least
 * once: a notice leaves the queue only after the webhook's tries and the module's `runEnded` finished, so a restart
 * in between sends it again. At most NOTICES_IN_FLIGHT at once; the rest wait for the next tick; only beyond
 * MAX_QUEUED_NOTICES waiting are the oldest dropped. Resolves when the runs it took are done; the caller need not wait.
 */
export async function drainRunNotices(d: WebhookDeps & { module?: ServerModule | null; runEndedMs?: number }): Promise<void> {
  const dropped = d.db.trimRunNotices(MAX_QUEUED_NOTICES);
  if (dropped) console.error(JSON.stringify({ level: "error", at: "announce runs", message: `dropped the ${dropped} oldest run notices: more than ${MAX_QUEUED_NOTICES} were waiting` }));
  let announcing = underWay.get(d.db);
  if (!announcing) underWay.set(d.db, (announcing = new Set()));
  const tasks: Promise<void>[] = [];
  for (const id of d.db.pendingRunNotices(NOTICES_IN_FLIGHT - announcing.size, announcing)) {
    announcing.add(id);
    // The notice leaves the queue only when the announcement went through; a failed read or delete keeps it
    // for the next tick. The slot is freed either way.
    tasks.push(
      announce(d, id)
        .then(() => d.db.doneRunNotice(id))
        .catch((err: unknown) => console.error(JSON.stringify({ level: "error", at: "announce runs", run: id, message: errText(err) })))
        .finally(() => announcing!.delete(id)),
    );
  }
  await Promise.all(tasks);
}

async function announce(d: WebhookDeps & { module?: ServerModule | null; runEndedMs?: number }, id: number): Promise<void> {
  const run = d.db.run_(id);
  const p = run && d.db.project(run.project_id);
  const s = run && p && runSummary(run, p, d.config.baseUrl);
  if (!run || !p || !s) return;
  const fail = (at: string) => (err: unknown) => console.error(JSON.stringify({ level: "error", at, run: id, message: errText(err) }));
  const work: Promise<unknown>[] = [runWebhook(d, p, run).catch(fail("webhook"))];
  const m = d.module;
  if (m?.runEnded) {
    const { passed, failed, blocked, not_applicable: notApplicable } = s.checks;
    const end: ModuleRunEnd = { projectId: p.id, repo: p.repo, runId: run.id, outcome: s.outcome, pr: s.pr, head: s.head, baseRef: s.base_ref, checks: { passed, failed, blocked, notApplicable }, issues: s.issues, runUrl: s.run_url };
    const ms = d.runEndedMs ?? RUN_ENDED_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`did not finish within ${ms / 1000} s`)), ms)));
    work.push(Promise.race([Promise.resolve().then(() => m.runEnded!(end)), late]).catch(fail(`${m.name} runEnded`)).finally(() => clearTimeout(timer)));
  }
  await Promise.all(work);
}

/** Tells the server module a job ended, with its sandbox time; once per job. */
// eslint-disable-next-line no-restricted-syntax -- lock: a retry while the first call still runs must not bill twice; after a restart the flag decides
const ending = new Map<number, Promise<void>>();

export async function ended(d: ModuleDeps, job: Pick<Job, "id" | "kind">, p: Project): Promise<void> {
  // One call per job at a time, the flag read inside: the orchestrator's retry may arrive while a slow call still runs.
  const before = ending.get(job.id) ?? Promise.resolve();
  const mine = before.catch(() => undefined).then(() => endOnce(d, job, p));
  const tail = mine.catch(() => undefined);
  ending.set(job.id, tail);
  try {
    await mine;
  } finally {
    if (ending.get(job.id) === tail) ending.delete(job.id);
  }
}

async function endOnce(d: ModuleDeps, job: Pick<Job, "id" | "kind">, p: Project): Promise<void> {
  const j = d.db.job(job.id);
  if (!j?.started || !j.finished || j.ended_noted) return;
  // A manager's first setup: its access list is the approved one from now on (docs/access.md#who-approves-the-list).
  if (j.kind === "setup") d.db.settleFirstSetup(p.id);
  if (d.module?.jobEnded) {
    const seconds = Math.max(0, (Date.parse(j.finished) - Date.parse(j.started)) / 1000);
    const sandboxIntervals = d.db.sql.prepare("select ready_ms as readyMs, elapsed_ms as elapsedMs from sandbox_intervals where job_id = ? order by id")
      .all(job.id) as { readyMs: number; elapsedMs: number | null }[];
    try {
      // A takeover can finish an interval-aware admission on a legacy worker.
      const announced = !sandboxIntervals.length && !j.restarts
        && d.db.sql.prepare("select 1 from sqlite_schema where name = 'job_steps'").get()
        && d.db.sql.prepare("select 1 from job_steps where job_id = ? and key = 'admit' and result = ?").get(job.id, '{"sandboxIntervals":true}');
      // Legacy workers journal the first install process after the provider confirmed
      // readiness. Its timestamp proves use, but cannot measure the interval to stop.
      const journal = !sandboxIntervals.length && !announced && d.db.sql.prepare("select 1 from sqlite_schema where name = 'job_procs'").get();
      const started = journal ? d.db.sql.prepare("select started from job_procs where job_id = ? order by started limit 1").get(job.id)?.started : undefined;
      if (started) {
        const readyMs = Date.parse(String(started));
        const runFinish = j.run_id == null ? null : d.db.run_(j.run_id)?.finished;
        const endMs = Math.min(Date.parse(j.finished), Date.parse(runFinish ?? j.finished));
        const elapsedMs = Math.min(seconds * 1000, Math.max(0, endMs - readyMs));
        sandboxIntervals.push({ readyMs, elapsedMs: j.restarts ? null : elapsedMs });
        await d.module.sandboxReady?.(job.id, readyMs);
      }
      await d.module.jobEnded({
        ...moduleJob(d, job, p), status: j.status, started: j.started, finished: j.finished, seconds,
        sandboxIntervals, ...(!sandboxIntervals.length && { sandboxIntervalsKnown: true }),
      });
    } catch (err) {
      console.error(JSON.stringify({ level: "error", at: `${d.module.name} jobEnded`, job: job.id, message: errText(err) }));
      // The orchestrator asks again.
      throw err;
    }
  }
  // Noted once the module took it: a call that failed is asked again, one that went through never.
  if (!d.db.noteEnded(job.id)) return;
  if (j.run_id && (p.source || d.db.run_(j.run_id)?.status !== "failed")) logTimings(d.db, j.run_id);
  if (!d.mailer || !d.config) return;
  // Once per job, after the note. The orchestrator does not wait for the mail server.
  void alertJobEnded({ db: d.db, config: d.config, mailer: d.mailer }, job.id).catch((err: unknown) => console.error(JSON.stringify({ level: "error", at: "alerts", job: job.id, message: errText(err) })));
}
