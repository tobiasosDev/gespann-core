/**
 * A PASS counts only when every attempt behind it finished: its tester exited 0 in time and finish
 * acknowledged that attempt's run. Workers from before this rule may still publish a PASS without
 * that; the server checks the worker's journal (`job_steps`) before anything shows or reports it.
 */

/** A background command as the worker journals it (`LongResult`). */
interface Long {
  exit_code?: number | null;
  timed_out?: boolean;
  tail?: string;
}

const RUN_ID = /^[0-9a-f]{12}$/;

/** The gespann run ID of each attempt: the first test, the retest, the test on the base branch. */
export function attemptIds(token: string): [string, string, string] {
  return [token.slice(0, 12), token.slice(12, 24), `${token.slice(24, 32).padEnd(8, "0")}ba5e`];
}

/** finish's summary line for `run`, when its exit code agrees with it (as the worker's `finish_summary`). */
export function acknowledgment(fin: Long, run: string): string | null {
  if (fin.timed_out) return null;
  const lines = (fin.tail ?? "").trim().split("\n").reverse();
  for (const line of lines) {
    if (!line.startsWith("{")) continue;
    let s: { run?: unknown; outcome?: unknown; teardownErrors?: unknown };
    try {
      s = JSON.parse(line) as typeof s;
    } catch {
      continue;
    }
    if (typeof s.run !== "string" || typeof s.outcome !== "string" || !Array.isArray(s.teardownErrors)) continue;
    if (!RUN_ID.test(s.run) || s.run !== run) return null;
    const exit = fin.exit_code;
    const agrees = s.outcome === "FAIL" ? exit === 1 : ["PASS", "BLOCKED", "SKIP"].includes(s.outcome) && (exit === 0 || (exit === 1 && s.teardownErrors.length > 0));
    return agrees ? s.outcome : null;
  }
  return null;
}

/**
 * Why the journal does not back a PASS, or null when it does. `steps`: the job's journal. A job
 * without a journal of attempts (older than the worker that keeps one) keeps its result.
 */
export function unbackedPass(token: string, steps: Map<string, string>): string | null {
  if (![...steps.keys()].some((k) => /^a[123]\.(tester|finish)/.test(k))) return null;
  const ids = attemptIds(token);
  let last: string | null = null;
  for (const n of [1, 2, 3] as const) {
    const tester = steps.get(`a${n}.tester`);
    const fin = steps.get(`a${n}.finish`) ?? steps.get(`a${n}.finish.without-plan`);
    if (tester === undefined && fin === undefined) continue;
    const t = parse(tester);
    if (!t) return "The tester's end was not recorded. Rerun verification.";
    if (t.timed_out) return "The tester ran out of time. Review its progress and rerun verification.";
    if (t.exit_code !== 0) return `The tester stopped (exit ${t.exit_code ?? "unknown"}). Check the tester's provider settings and rerun verification.`;
    if (!steps.has(`a${n}.finish`)) return "Could not preserve the tester's plan for verdict validation. Rerun verification.";
    const f = parse(fin);
    const outcome = f && acknowledgment(f, ids[n - 1] ?? "");
    if (!outcome) return "Verification stopped before finish acknowledged this run and outcome. Rerun verification.";
    if (n !== 3) last = outcome;
  }
  if (last !== "PASS") return "Verification stopped before finish acknowledged this run and outcome. Rerun verification.";
  return null;
}

/** The checks the last attempt completed before it stopped, from its journaled plans (as the worker's `partial_checks`). */
export function partialChecks(steps: Map<string, string>): Record<string, unknown>[] {
  const raw = steps.get("a2.tester.plans") ?? steps.get("a1.tester.plans");
  let plans: unknown;
  try {
    plans = raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
  const done = (r: unknown) => ["pass", "fail", "blocked", "not_applicable"].includes(r as string);
  const byId = new Map<string, Record<string, unknown>>();
  let anonymous: Record<string, unknown>[] = [];
  for (const plan of Array.isArray(plans) ? plans : []) {
    anonymous = [];
    const checks = (plan as { checks?: unknown })?.checks;
    for (const c of Array.isArray(checks) ? (checks as Record<string, unknown>[]) : []) {
      const id = typeof c?.id === "string" && c.id.trim() ? c.id.trim() : typeof c?.id === "number" ? String(c.id) : null;
      if (done(c?.result)) {
        const row: Record<string, unknown> = {};
        for (const k of ["id", "expect", "flag", "state", "result", "focus"]) if (k in c) row[k] = c[k];
        if (typeof c.observed === "string") row.observed = c.observed.slice(0, 500);
        if (id) byId.set(id, row);
        else anonymous.push(row);
      } else if (id && c?.result === "running") byId.delete(id);
    }
  }
  return [...byId.values(), ...anonymous];
}

function parse(raw: string | undefined): Long | null {
  if (raw === undefined) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" ? (v as Long) : null;
  } catch {
    return null;
  }
}
