import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The CLI runs inside the sandbox, sometimes in another process (shot). One append per boundary,
 * no agent or network call. An interrupted command leaves its start for the worker to import. */
export function localSpan(work: string, phase: string, detail: string) {
  const file = join(work, "timings.jsonl");
  const event = { key: randomUUID(), phase, detail: detail.slice(0, 160), started: Date.now() };
  const clock = performance.now();
  const append = (fields: object) => {
    try {
      const line = JSON.stringify({ ...event, ...fields }) + "\n";
      appendFileSync(file, line);
      if (process.env.GESPANN_STREAM_TIMINGS === "1") process.stdout.write("gespann-span " + line);
    } catch {
      // Timing must never turn an otherwise successful command into a failed test.
    }
  };
  append({});
  return (ok: boolean, cache?: "hit" | "miss") =>
    append({
      ended: Date.now(),
      elapsed_ms: Math.round(performance.now() - clock),
      outcome: ok ? "ok" : "error",
      cache,
    });
}

/** Preserve the check clocks across complete snapshots, even when the tester finishes a check
 * between worker polls. Atomic rename keeps the plan and its check times together. */
export function writeProgress(work: string, input: string, at = Date.now()) {
  type Check = { expect?: string; state?: string; result?: string | null; startedMs?: number; endedMs?: number };
  type Snapshot = { checks: Check[]; plannedMs?: number };
  const file = join(work, "progress.json");
  const next = JSON.parse(input) as Snapshot;
  if (!Array.isArray(next.checks)) throw new Error("Progress needs a checks array.");
  let before: Snapshot | undefined;
  try {
    before = JSON.parse(readFileSync(file, "utf8")) as Snapshot;
  } catch {
    /* first plan */
  }
  next.plannedMs = before?.plannedMs ?? at;
  for (const c of next.checks) {
    const old = before?.checks?.find((p) => p.expect === c.expect && p.state === c.state);
    c.startedMs = old?.startedMs ?? (c.result === "running" ? at : undefined);
    c.endedMs = ["pass", "fail", "blocked"].includes(c.result ?? "") ? (old?.endedMs ?? at) : undefined;
  }
  const tmp = file + "." + randomUUID();
  writeFileSync(tmp, JSON.stringify(next));
  renameSync(tmp, file);
}
