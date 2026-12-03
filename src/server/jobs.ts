import { readRunSnapshot, retryRunSnapshot, StaleRunSnapshot } from "./observations.ts";
import { logTimings, publishPhase, recordPush, waitPhase } from "./timings.ts";
import { alertJobEnded } from "./alerts.ts";
import { checkTitle, conflictNote } from "./comment.ts";
import type { Config } from "./config.ts";
import type { Db, Job, Project, Run } from "./db.ts";
import { type AdmitWait, isWait, type ServerModule } from "./extension.ts";
import { acceptanceHistory, applyGate, approvedCheck, approvedHead, automaticTestAllowed, ciPageLimitBlocked, gated, gateLine, gateState, type GateState, matchesPull, neutralizeObsoleteCheck, publishFailedCheck, runComment, trackerTitles, upsertComment, withPrLock } from "./gate.ts";
import { GithubCiPageLimit, GithubError, GithubRateLimited, type Github, type LinkedIssue, type OtherChecks } from "./github.ts";
import type { Mailer } from "./mail.ts";
import { type JiraAccess, jiraIssues, type JiraNet } from "./jira.ts";
import { linearIssues } from "./linear.ts";
import { isFork } from "./fork.ts";
import { legacyJiraProjects, readTrackerPolicy, type TrackerIssueTitle } from "./tracker-policy.ts";
import { type ImageLink, imagesInHtml, imagesInMarkdown } from "./references.ts";
import type { Judged } from "../verify/verdict.ts";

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

/** Retry check creation from SQLite, including when GitHub accepted a POST before the UI stopped. */
export async function publishRun(d: ReportDeps, id: number, locked = false): Promise<void> {
  const initial = d.db.run_(id);
  const p = initial && d.db.project(initial.project_id);
  if (!initial || !p) return;
  const publish = async () => {
    const attempt = d.db.takeRunPublication(id);
    const run = d.db.run_(id);
    if (!attempt || !run) return;
    const owns = () => d.db.ownsRunPublication(id, attempt.tries);
    const details = `${d.config.baseUrl}/runs/${id}`;
    try {
      const gh = d.github();
      // A POST may have succeeded even if its response was lost. Look up the same run before retrying.
      let checkId = run.check_run_id ?? (attempt.tries > 1 ? await gh.findCheck(p.installation_id, p.repo, run.head, details) : null);
      if (!owns()) return;
      if (!checkId && d.db.canCreateRunCheck(run)) checkId = await gh.createCheck(p.installation_id, p.repo, run.head, details);
      if (!owns()) return;
      const latest = d.db.run_(id) ?? run;
      // A legacy server may have finished its check while recovery was reading GitHub.
      checkId = latest.check_run_id ?? checkId;
      if (checkId && !latest.check_run_id) d.db.setPublicationCheck(id, attempt.tries, null, checkId);
      if (checkId && latest.status === "cancelled") {
        const reason = latest.error ?? "This run was cancelled.";
        await publishPhase(d.db, latest.id, "Publish check", () =>
          reason === "the pull request changed target branch" || reason === "the pull request became a draft"
            ? neutralizeObsoleteCheck({ db: d.db, github: d.github }, p, { ...latest, check_run_id: checkId }, reason)
            : gh.updateCheck(p.installation_id, p.repo, checkId, { status: "completed", conclusion: "cancelled", title: "Test cancelled", summary: reason }),
        );
      } else if (checkId && (latest.status === "done" || latest.status === "failed")) {
        await reportLocked(d, p, { ...latest, check_run_id: checkId }, JSON.parse(latest.verdict ?? "null") as Judged | null, JSON.parse(latest.files) as string[], console.error, { owns, rearm: () => d.db.rearmRunPublication(id, attempt.tries) });
      } else if (checkId) {
        const hold = d.db.hold(p.id, run.pr);
        if (hold?.approved_head === run.head && hold.approved_by) {
          await gh.updateCheck(p.installation_id, p.repo, checkId, { ...approvedCheck(hold.approved_by), detailsUrl: details });
        } else if (run.check_run_id && latest.status === "queued") {
          try {
            await gh.updateCheck(p.installation_id, p.repo, checkId, { status: "queued", detailsUrl: details, title: "Queued", summary: `Follow the test at ${details}.` });
          } catch (err) {
            if (err instanceof GithubError && err.status === 404) d.db.setPublicationCheck(id, attempt.tries, checkId, null);
            throw err;
          }
        }
      }
      d.db.finishRunPublication(id, attempt.tries, latest.status);
    } catch (err) {
      d.db.retryRunPublication(id, attempt.tries, errText(err));
    }
  };
  if (locked) await publish();
  else await withPrLock(p, initial.pr, publish);
}

export async function drainRunPublications(d: ReportDeps): Promise<void> {
  await Promise.all(d.db.dueRunPublications().map((id) => publishRun(d, id)));
}

/** Gate, check and PR comment for a finished run. */
export async function report(d: ReportDeps, started: Project, run: Run, judged: Judged | null, files: string[], log: (s: string) => void): Promise<void> {
  await withPrLock(started, run.pr, () => reportLocked(d, started, run, judged, files, log));
}

async function reportLocked(d: ReportDeps, started: Project, run: Run, judged: Judged | null, files: string[], log: (s: string) => void, publication?: { owns: () => boolean; rearm: () => void }): Promise<void> {
  const owns = publication?.owns;
  // A lite project has no pull request to report to.
  if (started.source) return;
  const gh = d.github();
  const outcome = run.outcome ?? "FAIL";
  const gate = { db: d.db, github: d.github, baseUrl: d.config.baseUrl };
  // The merge gate as it is now: a person may switch it while the test runs.
  const p = d.db.project(started.id) ?? started;
  // The gate follows the result only for the PR's current head; a newer push has its own run.
  let state = "off" as GateState;
  let gateText = "";
  const pull = await retryRunSnapshot(() => readRunSnapshot(d, p, run.pr)).catch((err: unknown) => {
    if (owns || err instanceof StaleRunSnapshot) throw err;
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
      gateText = gateLine(state, d.db.hold(p.id, run.pr)?.approved_by);
    } catch (err) {
      if (owns) throw err;
      state = gateState(d.db, p, pull);
      gateText = `⚠️ gespann could not change the PR's draft state: ${(err as Error).message.slice(0, 200)}`;
    }
    log(`merge gate: ${state}`);
  }
  const currentRun = d.db.run_(run.id) ?? run;
  const titles = trackerTitles(p, currentRun, judged);
  const body = runComment(d.config.baseUrl, currentRun, judged, files, gateText, d.db.jobOfRun(run.id)?.log, titles, d.db);
  const conflict = run.conflict ? conflictNote(run.base_ref, JSON.parse(run.conflict) as string[]) : null;
  const conclusion = checkConclusion({ outcome, tested: !conflict && !!judged?.verdict, gate: p.gate === 1, approved: approvedHead(d.db, p, run.pr, run.head) });
  const checkId = stored?.check_run_id ?? run.check_run_id;
  const skip = checkId && !obsolete ? await ciSkipCheck(d, p, currentRun) : undefined;
  const summary = checkId && !obsolete && !skip ? (body + await earlierCiFailures(d, p, run)).slice(0, 60_000) : "";
  if (owns && !owns()) return;
  if (checkId && obsolete) {
    const reason = matchesPull(run, pull) ? "the pull request is outside automatic testing" : "the pull request changed target branch";
    await neutralizeObsoleteCheck(gate, p, { ...run, check_run_id: checkId }, reason).catch((err: Error) => {
      if (owns) throw err;
      log(`could not complete the GitHub check: ${err.message}`);
    });
  } else if (checkId) {
    const output = {
      title: checkTitle({ outcome, judged, error: run.error, conflict: run.conflict ? (JSON.parse(run.conflict) as string[]) : null, baseRef: run.base_ref }),
      summary,
    };
    await publishPhase(d.db, run.id, "Publish check", async () => {
      if ((outcome === "FAIL" && !conflict && judged?.verdict) || ciPageLimitBlocked(run)) {
        await publishFailedCheck(gate, p, run, checkId, skip ?? output, pull ?? undefined, publication);
      } else {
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
  else if ((outcome !== "SKIP" && (judged?.verdict || currentRun.tracker_notice)) || conflict || state === "failed" || state === "skipped") {
    const commentId = await publishPhase(d.db, run.id, "Publish comment", () => upsertComment(gate, p, run.pr, body)).catch((err: Error) => {
      if (owns) throw err;
      log(`could not comment on the PR: ${err.message}`);
      return null;
    });
    if (commentId && (!owns || owns())) d.db.updateRun(run.id, { comment_id: commentId });
  }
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
 */
export function ciStep(c: OtherChecks, ageMs: number): CiStep {
  const names = (l: string[]) => (l.length > 5 ? `${l.slice(0, 5).join(", ")} and ${l.length - 5} more` : l.join(", "));
  if (c.failed.length) return { kind: "skip", reason: `the PR's other checks failed first (${names(c.failed)}); gespann tests once they pass` };
  if (c.pending.length) {
    if (ageMs >= CI_MAX_WAIT_MS) return { kind: "go", note: `other checks still run after ${Math.round(ageMs / 60_000)} min (${names(c.pending)}): testing anyway` };
    return { kind: "wait", ms: ageMs >= CI_SLOW_AFTER_MS ? CI_SLOW_POLL_MS : CI_POLL_MS, line: `waiting for the PR's other checks: ${names(c.pending)}` };
  }
  if (!c.passed.length && ageMs < CI_GRACE_MS) return { kind: "wait", ms: CI_GRACE_MS - ageMs, line: "no other checks yet: waiting 30 s for CI to report" };
  return c.ignored?.length ? { kind: "go", note: `the required upstream checks passed; optional checks did not hold the run (${names(c.ignored)})` } : { kind: "go" };
}

async function ciSkipCheck(d: ReportDeps, p: Project, run: Run): Promise<Parameters<Github["updateCheck"]>[3] | undefined> {
  const reason = run.error;
  if (!reason) return;
  const blocked = ciPageLimitBlocked(run);
  const unread = run.outcome === "SKIP" && reason.startsWith("could not read the PR's other checks");
  const failed = run.outcome === "SKIP" && reason.startsWith("the PR's other checks failed first");
  if (!blocked && !unread && !failed) return;
  const title = blocked ? "Blocked: incomplete CI results" : unread ? "Skipped: could not read CI results" : checkTitle({ outcome: "SKIP", judged: null, error: reason, conflict: null, baseRef: run.base_ref });
  const action = blocked ? "Reduce the number of CI results on this commit, then start gespann again." : unread ? "Start gespann again once GitHub's CI results are available." : "gespann retries automatically when those checks pass on this pull request.";
  return {
    status: "completed",
    conclusion: blocked ? (p.gate === 1 && !approvedHead(d.db, p, run.pr, run.head) ? "failure" : "neutral") : "skipped",
    title,
    summary: `${reason[0]?.toUpperCase()}${reason.slice(1)}. ${action}${acceptanceHistory(d.db, d.config.baseUrl, run)}${await earlierCiFailures(d, p, run)}`.slice(0, 60_000),
  };
}

/** A run whose PR failed its other checks ends as SKIP, without a sandbox; a held PR stays held for a person. */
async function skipForChecks(d: ReportDeps, started: Project, run: Run, step: Extract<CiStep, { kind: "skip" }>, checks: OtherChecks | null, log: (s: string) => void): Promise<void> {
  const { reason, unread, blocked } = step;
  const title = blocked ? "Blocked: incomplete CI results" : unread ? "Skipped: could not read CI results" : checkTitle({ outcome: "SKIP", judged: null, error: reason, conflict: null, baseRef: run.base_ref });
  const action = blocked ? "Reduce the number of CI results on this commit, then start gespann again." : unread ? "Start gespann again once GitHub's CI results are available." : "gespann retries automatically when those checks pass on this pull request.";
  const outcome = blocked ? "BLOCKED" : "SKIP";
  d.db.updateRun(run.id, { status: "done", outcome, error: reason, ci_failed: checks?.failed.length ? JSON.stringify(checks.observations?.filter((o) => o.result === "failed").map((o) => o.check) ?? checks.failed) : null, finished: new Date().toISOString() });
  log(`${blocked ? "blocked" : "skipped"}: ${reason}`);
  const gate = { db: d.db, github: d.github, baseUrl: d.config.baseUrl };
  await withPrLock(started, run.pr, async () => {
    const p = d.db.project(started.id) ?? started; // the merge gate as it is now
    const checkId = d.db.run_(run.id)?.check_run_id ?? run.check_run_id;
    const finished: Run = { ...run, outcome, error: reason };
    if (checkId)
      await publishPhase(d.db, run.id, "Publish check", async () => d.github().updateCheck(p.installation_id, p.repo, checkId, { status: "completed", conclusion: blocked ? (p.gate === 1 && !approvedHead(d.db, p, run.pr, run.head) ? "failure" : "neutral") : "skipped", title, summary: `${reason[0]?.toUpperCase()}${reason.slice(1)}. ${action}${acceptanceHistory(d.db, d.config.baseUrl, finished)}${await earlierCiFailures(d, p, run)}`.slice(0, 60_000) }))
        .catch((err: Error) => log(`could not complete the GitHub check: ${err.message}`));
    const pull = await d.github().pull(p.installation_id, p.repo, run.pr).catch(() => null);
    if (pull && pull.state === "open" && gated(p, pull) && matchesPull(run, pull) && d.db.runsOfPr(p.id, run.pr, 1)[0]?.id === run.id) {
      const state = await applyGate(gate, p, pull).catch((err: Error) => {
        log(`merge gate: ${err.message}`);
        return null;
      });
      const line = state === "approved" ? gateLine(state, d.db.hold(p.id, run.pr)?.approved_by) : state ? gateLine("failed") : "";
      const body = runComment(d.config.baseUrl, finished, null, [], line, "", undefined, d.db);
      const commentId = await publishPhase(d.db, run.id, "Publish comment", () => upsertComment(gate, p, run.pr, body)).catch((err: Error) => {
        log(`could not comment on the PR: ${err.message}`);
        return null;
      });
      if (commentId) d.db.updateRun(run.id, { comment_id: commentId });
    }
  });
}

/** Marks the run's check as waiting or testing, unless a person approved its head: that check stays neutral. */
export async function pendingCheck(d: ReportDeps, p: Project, run: Run, fields: { status: "queued" | "in_progress"; title: string; summary: string }): Promise<void> {
  if (p.source) return;
  // In the PR's lock, so an approval that lands at the same time is not undone.
  await withPrLock(p, run.pr, async () => {
    if (run.check_run_id && d.db.run_(run.id)?.status !== "cancelled" && !approvedHead(d.db, p, run.pr, run.head)) await d.github().updateCheck(p.installation_id, p.repo, run.check_run_id, fields);
  }).catch(() => undefined);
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

/** "go" when the run may take a sandbox now; otherwise the job went back into the queue or the run ended. */
export async function awaitChecks(d: ReportDeps, job: Job, p: Project, run: Run, log: (s: string) => void): Promise<"go" | "later" | "skipped"> {
  if (p.source) return "go";
  waitPhase(d.db, run.id, "Upstream CI");
  const created = Date.parse(run.created);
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
  if (d.db.run_(run.id)?.status === "cancelled") return "go";
  const now = Date.now();
  const age = now - created;
  // Spread retries across jobs that were deferred to the same installation reset time.
  const retryIn = retryAt ? retryAt - now + (job.id % 30) * 1000 : 0;
  const step: CiStep = checks
    ? ciStep(checks, age)
    : pageLimit
      ? { kind: "skip", blocked: true, reason: unread }
      : age >= CI_MAX_WAIT_MS
        ? { kind: "skip", unread: true, reason: `could not read the PR's other checks for an hour (${unread})` }
        : { kind: "wait", ms: Math.max(age >= CI_SLOW_AFTER_MS ? CI_SLOW_POLL_MS : CI_POLL_MS, retryIn), line: `could not read the PR's other checks (${unread}): trying again` };
  if (step.kind === "go") {
    waitPhase(d.db, run.id, "Queue wait");
    if (step.note) log(step.note);
    if (checks?.checkRuns === false && !job.log.includes("could not read check runs")) log("the GitHub App could not read check runs: check its Checks permission");
    if (checks && !checks.statuses && !job.log.includes("commit statuses")) log("the GitHub App may not read commit statuses: only check runs count as other checks");
    return "go";
  }
  if (step.kind === "skip") {
    await skipForChecks(d, p, run, step, checks, log);
    logTimings(d.db, run.id);
    return "skipped";
  }
  const last = d.db.job(job.id)?.log.trimEnd().split("\n").at(-1) ?? "";
  if (!last.endsWith(step.line)) {
    log(step.line);
    if (run.check_run_id && !retryAt) await pendingCheck(d, p, run, { status: "queued", title: "Waiting for the other checks", summary: `gespann tests this PR once its other checks pass. ${step.line[0]?.toUpperCase()}${step.line.slice(1)}.` });
  }
  const jitter = !retryAt && step.ms === CI_POLL_MS ? (job.id * 997) % 2000 : 0;
  d.db.deferJob(job.id, new Date(Math.min(now + step.ms + jitter, created + CI_MAX_WAIT_MS)).toISOString());
  return "later";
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
