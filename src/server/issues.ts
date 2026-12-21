import { proofStop } from "../verify/pdd.ts";
import { preExisting, untestedFlagFix, type Judged } from "../verify/verdict.ts";
import { conflictNote } from "./comment.ts";
import type { Run } from "./db.ts";

/** The judged verdict of a run, or null before one was written. */
export const judgedOf = (run: Pick<Run, "verdict">): Judged | null => (run.verdict ? (JSON.parse(run.verdict) as Judged) : null);

export const conflictOf = (run: Run): string[] | null => (run.conflict ? (JSON.parse(run.conflict) as string[]) : null);

/**
 * What a coding agent has to act on: merge conflicts with the base, gespann's own failure, a rejected verdict, every check that did not pass.
 * A failed check that failed the same way when gespann ran it on the base branch is a `pre_existing` issue: noted, not the PR's fault, and never what failed the run.
 */
export function issuesOf(run: Run, judged: Judged | null) {
  const issues: { kind: string; text: string; observed?: string; base?: string; fix?: string; gap?: string; proof?: string[] }[] = [];
  const conflict = conflictOf(run);
  if (conflict) {
    const n = conflictNote(run.base_ref, conflict);
    issues.push({ kind: "merge_conflict", text: n.title, fix: n.fix });
  }
  const stop = proofStop(run);
  if (stop) {
    issues.push({
      kind: stop.state === "failed" ? "proof_failed" : "proof_missing",
      text: run.error ?? (stop.state === "failed" ? `proof check ${stop.check} (${stop.app}) failed` : `proof check ${stop.check} (${stop.app}) ${stop.why ?? "inconclusive"}`),
    });
  } else if (run.error) {
    issues.push({ kind: judged?.verdict ? "run_note" : "run_error", text: run.error });
  }
  for (const p of judged?.problems ?? []) issues.push({ kind: "verdict_rejected", text: p });
  for (const c of judged?.verdict?.checks ?? []) {
    if (c.result === "pass" || c.result === "not_applicable") continue;
    const kind = preExisting(c) ? "pre_existing" : c.inconclusive ? "comparison_inconclusive" : c.result === "fail" ? "check_failed" : "check_blocked";
    issues.push({ kind, text: c.expect, observed: c.observed, ...(c.pre_existing ? { base: c.pre_existing } : {}), ...(c.fix ? { fix: c.fix } : {}), ...(c.result === "blocked" && c.gap ? { gap: c.gap } : {}), ...(c.proof?.length ? { proof: c.proof } : {}) });
  }
  // A flag never switched on, without a valid exception: what keeps the run BLOCKED (`untestedFlags` in verdict.ts).
  for (const flag of judged?.verdict?.untestedFlags ?? []) {
    const why = judged?.verdict?.flags?.find((f) => f.flag === flag)?.why;
    issues.push({ kind: "flag_untested", text: `Feature flag ${flag} was never switched on in the test copy, and no exception quoting the diff applies`, ...(why ? { observed: why } : {}), fix: untestedFlagFix(flag) });
  }
  for (const g of judged?.verdict?.goals ?? []) {
    if (g.result === "met") continue;
    issues.push({ kind: g.result === "missed" ? "goal_missed" : "goal_blocked", text: `${g.issue}: ${g.goal}`, observed: g.observed, ...(g.proof?.length ? { proof: g.proof } : {}) });
  }
  for (const r of judged?.verdict?.references ?? []) {
    if (!r.target || r.result === "met") continue;
    // The target image itself is a run file too: get_run_file shows it next to the copy's screenshot.
    issues.push({ kind: r.result === "missed" ? "target_missed" : "target_blocked", text: `Target image ${r.image} from ${r.from || "the PR"}: ${r.why}`, observed: r.observed, proof: [r.image, ...(r.proof ?? [])] });
  }
  return issues;
}

