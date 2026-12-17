import type { Db, OverviewRun, Project, Run } from "./db.ts";
import { CAUSES, OUTCOMES, type Cause, type Outcome, causeOf, day, endedAs, judgedOf, weekOf, zero } from "./report.ts";

/**
 * What gespann found for a user over the last weeks, across the projects they can see: per week and per
 * project the PRs tested, the verdicts and why FAIL and BLOCKED happened. Each cause comes from `causeOf`
 * (report.ts), so these numbers are the weekly reports' numbers added up (docs/measure.md). A FAIL that no
 * later run of its PR passed is counted apart as still failing: it is not a real bug found until a fix passed.
 */

export const OVERVIEW_WEEKS = 12;
export const MAX_OVERVIEW_WEEKS = 52;
const LATEST = 10;
const DAY = 86_400_000;

export interface Counts {
  /** PRs with at least one verdict. */
  prs: number;
  verdicts: Record<Outcome, number> & { total: number };
  /** One cause per FAIL and BLOCKED verdict; they sum to FAIL + BLOCKED. */
  causes: Record<Cause, number>;
  /** FAIL verdicts no later run of the PR passed yet, and the PRs they belong to. */
  still_failing: { verdicts: number; prs: number };
  /** Tokens of the runs that ended (also without a verdict) and recorded any: `input` includes `cached`. */
  tokens: { runs: number; input: number; cached: number; output: number };
}

export interface FoundBug {
  run: number;
  project: { id: number; repo: string };
  pr: number;
  title: string | null;
  /** What the tester expected and did not see: the first failed check, missed goal or missed target image. */
  expected: string;
  /** When the failing run ended. */
  at: string;
  /** The later run whose PASS shows the fix. */
  fixed_by?: number;
  /** Path of the failing run's page. */
  url: string;
}

export interface Overview {
  weeks: number;
  /** First day (a Monday) and last day (a Sunday) of the period, `YYYY-MM-DD` (UTC). */
  from: string;
  to: string;
  /** Projects counted: those the user can see. */
  projects_counted: number;
  /** Runs that ended in the period, also those without a verdict. */
  runs: number;
  totals: Counts;
  /** Oldest first, one per week of the period, also weeks without a run. */
  by_week: (Counts & { week: string })[];
  /** Every project counted, also those without a verdict in the period; most verdicts first. */
  by_project: (Counts & { id: number; repo: string })[];
  /** Real bugs found, newest first, at most 10. */
  latest_bugs: FoundBug[];
}

const blank = (): Counts => ({ prs: 0, verdicts: { ...zero(OUTCOMES), total: 0 }, causes: zero(CAUSES), still_failing: { verdicts: 0, prs: 0 }, tokens: { runs: 0, input: 0, cached: 0, output: 0 } });

/** What the tester expected and did not see, as `causeOf` counts a failure; null when nothing failed with the change. */
export function failedExpectation(run: Pick<Run, "verdict">): string | null {
  const v = judgedOf(run)?.verdict;
  const check = v?.checks?.find((c) => c.result === "fail" && !c.pre_existing);
  if (check) return check.expect;
  const goal = v?.goals?.find((g) => g.result === "missed");
  if (goal) return `${goal.issue}: ${goal.goal}`;
  const target = v?.references?.find((r) => r.target && r.result === "missed");
  return target ? `Looks like the target image from ${target.from || "the PR"}` : null;
}

/** The weeks to show: a whole number from 1 to `MAX_OVERVIEW_WEEKS`, `OVERVIEW_WEEKS` when not given or not a number. */
export function overviewWeeks(raw: unknown): number {
  const n = Math.floor(Number(raw ?? OVERVIEW_WEEKS));
  return Number.isFinite(n) ? Math.min(MAX_OVERVIEW_WEEKS, Math.max(1, n)) : OVERVIEW_WEEKS;
}

/**
 * The overview of these projects (the ones the user can see: Db.projects) for the last `weeks` weeks,
 * this week included (so the numbers still change). One query reads every run of the PRs that had a run end in the period; nothing is
 * read per week or per run, except the evidence filter of the few bugs listed.
 */
export function overview(db: Db, projects: Pick<Project, "id" | "repo">[], weeks = OVERVIEW_WEEKS, now = Date.now()): Overview {
  const n = overviewWeeks(weeks);
  const thisWeek = Date.parse(`${weekOf(now)}T00:00:00Z`);
  const start = thisWeek - (n - 1) * 7 * DAY;
  const end = thisWeek + 7 * DAY;
  const fromIso = new Date(start).toISOString();
  const toIso = new Date(end).toISOString();
  const projectRows = new Map(projects.map((p) => [p.id, { id: p.id, repo: p.repo, ...blank() }]));
  const all = db.runsOfPrsEndedIn([...projectRows.keys()], fromIso, toIso);

  const byPr = new Map<string, OverviewRun[]>();
  for (const r of all) {
    const k = `${r.project_id}:${r.pr}`;
    const list = byPr.get(k);
    if (list) list.push(r);
    else byPr.set(k, [r]);
  }

  const totals = blank();
  const weekRows = Array.from({ length: n }, (_, i) => ({ week: day(start + i * 7 * DAY), ...blank() }));
  // PRs counted per row: a PR tested in two weeks counts once in the totals and once in each week.
  const prSets = new Map<Counts, Set<string>>();
  const failSets = new Map<Counts, Set<string>>();
  const add = (set: Map<Counts, Set<string>>, c: Counts, k: string) => {
    const s = set.get(c) ?? new Set<string>();
    s.add(k);
    set.set(c, s);
  };
  const bugs: (FoundBug & { id: number })[] = [];
  let runs = 0;
  const ended = (r: OverviewRun) => (r.status === "done" || r.status === "failed") && !!r.finished && r.finished >= fromIso && r.finished < toIso;
  const tokens = db.tokensOfRuns(all.filter(ended).map((r) => r.id));

  for (const r of all) {
    if (!ended(r) || !r.finished) continue;
    runs++;
    const w = weekRows[Math.floor((Date.parse(r.finished) - start) / (7 * DAY))];
    const p = projectRows.get(r.project_id);
    if (!p) continue;
    const rows = [totals, p, ...(w ? [w] : [])];
    const t = tokens.get(r.id);
    if (t)
      for (const c of rows) {
        c.tokens.runs++;
        c.tokens.input += t.input;
        c.tokens.cached += t.cached;
        c.tokens.output += t.output;
      }
    const as = endedAs(r);
    if (as === "error" || as === "conflict") continue;
    const k = `${r.project_id}:${r.pr}`;
    for (const c of rows) {
      c.verdicts[as]++;
      c.verdicts.total++;
      add(prSets, c, k);
    }
    if (as !== "FAIL" && as !== "BLOCKED") continue;
    const others = (byPr.get(k) ?? []).filter((x) => x.id !== r.id);
    const cause = causeOf(r, others);
    for (const c of rows) c.causes[cause.cause]++;
    const expected = failedExpectation(r);
    if (as === "FAIL" && !others.some((x) => x.id > r.id && endedAs(x) === "PASS")) {
      for (const c of rows) {
        c.still_failing.verdicts++;
        add(failSets, c, k);
      }
    }
    if (cause.cause === "real_bug")
      bugs.push({ id: r.id, run: r.id, project: { id: r.project_id, repo: p.repo }, pr: r.pr, title: r.title, expected: expected ?? "", at: r.finished, ...(cause.by ? { fixed_by: cause.by } : {}), url: `/runs/${r.id}` });
  }
  for (const [c, s] of prSets) c.prs = s.size;
  for (const [c, s] of failSets) c.still_failing.prs = s.size;

  const latest = bugs
    .sort((a, b) => b.at.localeCompare(a.at) || b.id - a.id)
    .slice(0, LATEST)
    .map(({ id, ...b }) => {
      // Titles and expectations are run evidence: the same filter as every other place they are shown.
      const filter = db.evidence(id);
      return { ...b, title: b.title && filter(b.title), expected: filter(b.expected) };
    });

  return {
    weeks: n,
    from: day(start),
    to: day(end - DAY),
    projects_counted: projectRows.size,
    runs,
    totals,
    by_week: weekRows,
    by_project: [...projectRows.values()].sort((a, b) => b.verdicts.total - a.verdicts.total || a.repo.localeCompare(b.repo)),
    latest_bugs: latest,
  };
}
