import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { BestEffortWriter } from "../best-effort-writer.ts";
import { noteFootage } from "./footage.ts";

const writer = new BestEffortWriter<{ file: string; line?: string }, string>(
  new URL(import.meta.url.endsWith(".ts") ? "./timing-worker.ts" : "./timing-worker.js", import.meta.url),
  undefined,
  () => {
    if (!warned) {
      warned = true;
      process.stderr.write("Timing incomplete\n");
    }
  },
);
let warned = false;
const FLUSH_MS = 1000;
process.once("beforeExit", () => {
  if (writer.hasPending && !warned) process.stderr.write("Timing incomplete\n");
});
/** Wait briefly for queued writes to reach disk before a short-lived CLI command exits. */
export function flushTimings(timeoutMs = FLUSH_MS): Promise<boolean> {
  return writer.drain(timeoutMs);
}
/** Ask once while finish judges and tears down. A slow or unavailable file never delays
 * result.json past the flush budget. Teardown observations travel in the same response. */
const finishing = new AsyncLocalStorage<{ tail: string; truncated: boolean }>();
export function snapshotTimings(work: string) {
  const observed = { tail: "", truncated: false };
  let snapshot: string | undefined;
  writer.send({ file: join(work, "timings.jsonl") }, (raw) => {
    snapshot = raw;
  });
  return {
    during: <T>(f: () => T) => finishing.run(observed, f),
    ready: (timeoutMs = FLUSH_MS) => writer.drain(timeoutMs).then(() => {}),
    result: () => ({ events: (snapshot ?? "") + observed.tail, complete: snapshot !== undefined && !observed.truncated && !warned }),
  };
}

/** The CLI runs inside the sandbox, sometimes in another process (shot). One append per boundary,
 * no agent or network call. An interrupted command leaves its start for the worker to import. */
export function localSpan(work: string, phase: string, detail: string) {
  const file = join(work, "timings.jsonl");
  const event = { key: randomUUID(), phase, detail: detail.slice(0, 160), started: Date.now() };
  const clock = performance.now();
  const append = (fields: object) => {
    try {
      const line = JSON.stringify({ ...event, ...fields }) + "\n";
      const observed = finishing.getStore();
      if (observed) {
        if (observed.tail.length + line.length <= 8192) observed.tail += line;
        else observed.truncated = true;
      }
      writer.send({ file, line });
      if (process.env.GESPANN_STREAM_TIMINGS === "1" && process.stdout.writableLength < 16384) process.stdout.write("gespann-span " + line);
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
  type Check = { id?: string; expect?: string; state?: string; focus?: boolean; result?: string | null; startedMs?: number; endedMs?: number };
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
  // A check keeps its ID when the tester rewords it.
  const oldOf = (c: Check) => before?.checks?.find((p) => p.expect === c.expect && p.state === c.state) ?? before?.checks?.find((p) => c.id && p.id === c.id && p.state === c.state);
  for (const c of next.checks) {
    const old = oldOf(c);
    // A new batch may retry the same check after a long investigation.
    c.startedMs = c.result === "running" && old?.result !== "running" ? at : c.result ? old?.startedMs : undefined;
    c.endedMs = ["pass", "fail", "blocked"].includes(c.result ?? "") ? (old?.endedMs ?? at) : undefined;
  }
  const tmp = file + "." + randomUUID();
  writeFileSync(tmp, JSON.stringify(next));
  renameSync(tmp, file);
  // A retry replaces the check's clocks above. The clip may still need the time before it.
  // A check never set running started when the one before it ended, or with the plan (as window_of in
  // orchestrator/src/verify.rs has it).
  const idle = Math.max(next.plannedMs, ...(before?.checks ?? []).map((p) => p.endedMs ?? 0));
  for (const c of next.checks) {
    if (!c.expect || c.endedMs === undefined || oldOf(c)?.endedMs !== undefined) continue;
    noteFootage(work, {
      kind: "check", ...(c.id ? { id: c.id } : {}), expect: c.expect, ...(c.state ? { state: c.state } : {}), ...(c.focus ? { focus: true } : {}),
      start: c.startedMs ?? Math.min(idle, c.endedMs), end: c.endedMs,
    });
  }
}
