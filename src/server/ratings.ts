import { filterEvidence } from "../verify/output.ts";
import type { Judged } from "../verify/verdict.ts";
import type { Db, Project, Rated, Run } from "./db.ts";

/**
 * People rate what the tester planned, one check at a time, as data for evals of the plan (diff → checks).
 * Items of a run: `check:<n>` (1-based) rated good (had to be tested), bad (not needed or wrong) or neutral;
 * `missing`: a note on what the tester should have checked (no rating); `run`: `skip` leaves the whole run out.
 */
export const RATINGS = ["good", "bad", "neutral"] as const;
export type Rating = (typeof RATINGS)[number];

export interface RateCard {
  item: string;
  expect: string;
  observed: string;
  result: string;
  /** First screenshot of the check, a file name of the run. */
  proof: string | null;
}

export interface RateRun {
  run_id: number;
  repo: string;
  pr: number;
  title: string | null;
  outcome: string | null;
  /** What the diff changes, as the tester wrote it; older verdicts have only the summary. */
  changes: string[];
  summary: string;
  token: string;
  /** Checks not rated yet, in the tester's order. */
  cards: RateCard[];
  /** Whether the "what is missing" card is still open. */
  missing: boolean;
}

/** How far back a person's queue reaches per project. */
const DEPTH = 200;

const judgedOf = (run: Run): Judged | null => (run.verdict ? (JSON.parse(run.verdict) as Judged) : null);

function open(run: Run, project: Project, done: Set<string>): RateRun | null {
  if (run.status !== "done" || done.has(`${run.id}:run`)) return null;
  const v = judgedOf(run)?.verdict;
  if (!v?.checks.length) return null;
  const files = run.media_cleared ? new Set<string>() : new Set(JSON.parse(run.files) as string[]);
  const cards = v.checks.flatMap((c, i) => (done.has(`${run.id}:check:${i + 1}`) ? [] : [{ item: `check:${i + 1}`, expect: c.expect, observed: c.observed, result: c.result, proof: c.proof?.find((f) => files.has(f)) ?? null }]));
  const missing = !done.has(`${run.id}:missing`);
  if (!cards.length && !missing) return null;
  return { run_id: run.id, repo: project.repo, pr: run.pr, title: run.title, outcome: run.outcome, changes: v.changes ?? [], summary: v.summary, token: run.token, cards, missing };
}

/**
 * The run with parts the person has not rated yet, and how many such runs there are in all: `first` when it
 * has some (the run page's "Rate these checks"), otherwise the newest. Its text passes the run's evidence filter.
 */
export function nextToRate(db: Db, userId: number, projects: Project[], first?: number): { run: RateRun | null; left: number } {
  const done = new Set(db.ratings(userId).map((r) => `${r.run_id}:${r.item}`));
  const pending = projects.flatMap((p) => db.runs(p.id, DEPTH).flatMap((r) => open(r, p, done) ?? []));
  pending.sort((a, b) => b.run_id - a.run_id);
  const run = pending.find((r) => r.run_id === first) ?? pending[0];
  return { run: run ? filterEvidence(run, db.evidence(run.run_id)) : null, left: pending.length };
}

/** Checks whether `item` is a part of `run` that takes `rating`; returns the reason when it is not. */
export function invalid(run: Run, item: string, rating: string | null, note: string | null): string | null {
  if (note !== null && note.length > 2000) return "the note is too long";
  if (item === "run") return rating === "skip" ? null : "a run can only be skipped";
  if (item === "missing") return rating === null ? null : "what is missing takes a note, no rating";
  const m = /^check:(\d+)$/.exec(item);
  if (!m) return `unknown item ${JSON.stringify(item)}`;
  const n = Number(m[1]);
  const checks = judgedOf(run)?.verdict?.checks.length ?? 0;
  if (n < 1 || n > checks) return `the run has no check ${n}`;
  return RATINGS.includes(rating as Rating) ? null : "rate a check good, bad or neutral";
}

/** Ratings with what they rate, of runs the person (or, without userId, the operator) can still read. */
export function exportRatings(db: Db, userId?: number) {
  const visible = userId === undefined ? null : new Set(db.projects(userId).map((p) => p.id));
  return db.ratings(userId).flatMap((r) => {
    const run = db.run_(r.run_id);
    return run && (!visible || visible.has(run.project_id)) ? [filterEvidence(exportRow(db, r), db.evidence(run.id))] : [];
  });
}

/** One rating with what it rates, so evals read it without the run. */
function exportRow(db: Db, r: Rated) {
  const run = db.run_(r.run_id);
  const project = run ? db.project(run.project_id) : undefined;
  const v = run ? judgedOf(run)?.verdict : undefined;
  const n = /^check:(\d+)$/.exec(r.item)?.[1];
  const check = n ? v?.checks[Number(n) - 1] : undefined;
  return {
    at: r.updated,
    rater: r.login,
    repo: project?.repo ?? null,
    pr: run?.pr ?? null,
    run_id: r.run_id,
    head: run?.head ?? null,
    outcome: run?.outcome ?? null,
    changes: v?.changes ?? [],
    item: r.item,
    ...(check ? { expect: check.expect, observed: check.observed, result: check.result } : {}),
    rating: r.rating,
    note: r.note,
  };
}
