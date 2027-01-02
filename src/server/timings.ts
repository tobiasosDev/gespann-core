import { BestEffortWriter } from "../best-effort-writer.ts";
import { applyTiming, type Event } from "./timing-store.ts";
import { BRANCH_CHECK_PR, type Db } from "./db.ts";
import type { Github, PullRequest } from "./github.ts";

export const TIMING_SCHEMA = `
create table if not exists run_spans (
  id integer primary key, run_id integer not null references runs(id) on delete cascade,
  attempt integer not null, phase text not null, detail text, source_key text,
  started integer, ended integer, elapsed_ms integer, outcome text, cache text,
  unique(run_id,attempt,source_key));
create index if not exists spans_run on run_spans(run_id,started);
create table if not exists run_clocks (
  run_id integer primary key references runs(id) on delete cascade, pushed integer, published integer, logged integer);
create trigger if not exists span_published after update of ended on run_spans
when new.phase='Publish check' and new.detail='Tester verdict' and new.outcome='ok' begin
  insert into run_clocks(run_id,published) values(new.run_id,new.ended)
  on conflict(run_id) do update set published=coalesce(published,excluded.published);
end;
drop trigger if exists span_queued;
drop trigger if exists span_dequeued;`;

export interface RunSpan {
  id: number;
  attempt: number;
  phase: string;
  detail: string | null;
  started: number | null;
  ended: number | null;
  elapsed_ms: number | null;
  outcome: string | null;
  cache: string | null;
}

const elapsed = "coalesce(elapsed_ms,max(0,ended-started))";

export function runSpans(db: Db, run: number): RunSpan[] {
  const rows: RunSpan[] = [];
  let incomplete = dropped.get(db)?.has(run) ?? false;
  try {
    rows.push(
      ...(db.sql
        .prepare(
          `select id,attempt,phase,detail,started,ended,${elapsed} elapsed_ms,outcome,cache
      from run_spans where run_id=? order by coalesce(started,ended),id`,
        )
        .all(run) as unknown as RunSpan[]),
    );
    const r = db.run_(run);
    // A quick check's branch is checked out and never merged; the worker has one name for the step.
    if (r && r.pr > BRANCH_CHECK_PR) for (const s of rows) if (s.phase === "Checkout and merge") s.phase = "Checkout";
    const admitted = r?.started ?? r?.finished;
    const ended = !!r?.finished && !db.sql.prepare("select 1 from jobs where run_id=? and status='running' limit 1").get(run);
    for (const s of rows) {
      if (s.ended !== null || s.outcome) continue;
      if (admitted && s.started !== null && ["Queue wait", "Upstream CI"].includes(s.phase)) {
        s.ended = Date.parse(admitted);
        s.elapsed_ms = Math.max(0, s.ended - s.started);
        s.outcome = r?.started ? "ok" : (r?.status ?? null);
      } else if (ended && r) {
        s.outcome = r.status === "cancelled" ? (r.error?.includes("superseded") ? "superseded" : "cancelled") : "interrupted";
        incomplete = true;
      }
    }
    const ack = rows.findIndex((s) => s.phase === "Timing collection");
    if (ended && r?.started && (ack === -1 || rows[ack]?.outcome !== "ok")) incomplete = true;
    if (ack !== -1) rows.splice(ack, 1);
    if (rows.some((s) => ["incomplete", "interrupted"].includes(s.outcome ?? ""))) incomplete = true;
  } catch {
    incomplete = true;
  }
  if (incomplete && !rows.some((s) => s.phase === "Timing incomplete"))
    rows.push({
      id: -1,
      attempt: 0,
      phase: "Timing incomplete",
      detail: null,
      started: null,
      ended: null,
      elapsed_ms: null,
      outcome: "incomplete",
      cache: null,
    });
  return rows;
}

const dropped = new WeakMap<Db, Set<number>>();
function mark(db: Db, run: number) {
  const ids = dropped.get(db) ?? new Set<number>();
  if (ids.has(run)) return;
  if (ids.size >= 1024) ids.delete(ids.values().next().value!);
  ids.add(run);
  dropped.set(db, ids);
  console.warn(JSON.stringify({ at: "run timing", run, message: "Timing incomplete" }));
}

type Observation = { event: Event; incomplete: boolean };
const writers = new WeakMap<Db, BestEffortWriter<Observation>>();
export function closeTimingWriter(db: Db): Promise<void> | undefined {
  return writers.get(db)?.close();
}

function submit(db: Db, event: Event) {
  if (!db.sql.isOpen) return;
  if (db.path === ":memory:") {
    try {
      applyTiming(db.sql, event);
    } catch {
      mark(db, event.run);
    }
    return;
  }
  let writer = writers.get(db);
  if (!writer) {
    writer = new BestEffortWriter<Observation>(
      new URL(import.meta.url.endsWith(".ts") ? "./timing-worker.ts" : "./timing-worker.js", import.meta.url),
      db.path,
      ({ event }) => mark(db, event.run),
    );
    writers.set(db, writer);
  }
  writer.send({ event, incomplete: dropped.get(db)?.has(event.run) ?? false });
}

export function waitPhase(db: Db, run: number, next: "Upstream CI" | "Queue wait", outcome = "ok") {
  submit(db, { kind: "wait", run, next, outcome, at: Date.now() });
}

export async function publishPhase<T>(db: Db, run: number, phase: string, action: () => Promise<T>, verdict = false): Promise<T> {
  const key = crypto.randomUUID();
  const clock = performance.now();
  submit(db, { kind: "start", run, key, phase, at: Date.now(), verdict });
  let outcome = "error";
  try {
    const result = await action();
    outcome = "ok";
    return result;
  } finally {
    submit(db, { kind: "end", run, key, at: Date.now(), ms: Math.round(performance.now() - clock), outcome });
  }
}

let activityRequests = 0;

/** GitHub commit dates can predate the push by days. Only use an exact repository activity. */
export async function recordPush(db: Db, gh: Github, installation: number, pr: PullRequest, run: number): Promise<void> {
  const repo = pr.head.repo?.full_name;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return;
  if (activityRequests >= 8) { mark(db, run); return; }
  activityRequests++;
  try {
    const ref = `refs/heads/${pr.head.ref}`;
    const created = Date.parse(db.run_(run)!.created);
    const rows = await gh.asInstallation<{ ref: string; after: string; timestamp: string; activity_type: string }[]>(
      installation,
      "GET",
      `/repos/${repo}/activity?ref=${encodeURIComponent(ref)}&direction=desc&per_page=100`, undefined, AbortSignal.timeout(3000),
    );
    const push = rows.find(
      (r) =>
        r.ref === ref &&
        r.after === pr.head.sha &&
        ["push", "force_push", "branch_creation", "pr_merge", "merge_queue_merge"].includes(r.activity_type) &&
        Date.parse(r.timestamp) <= created,
    );
    if (push) submit(db, { kind: "push", run, at: Date.parse(push.timestamp) });
  } catch {
    mark(db,run);
  } finally {
    activityRequests--;
  }
}

export function logTimings(db: Db, run: number): void {
  submit(db, { kind: "log", run });
}

export function weeklyTimings(db: Db, project: number, from: number, to: number) {
  const times = db.sql
    .prepare(
      `select min(published)-pushed ms from run_clocks c join runs r on r.id=c.run_id
    where project_id=? and pushed is not null and published>=pushed group by pr,head,pushed
    having min(published)>=? and min(published)<? order by ms`,
    )
    .all(project, from, to)
    .map((r) => Number(r.ms));
  const n = times.length;
  const slowest = db.sql
    .prepare(
      `select phase,sum(coalesce(s.elapsed_ms,max(0,s.ended-s.started))) ms from run_spans s join runs r on r.id=s.run_id
    where r.project_id=? and r.finished>=? and r.finished<? and s.started is not null and ended is not null
    group by phase order by ms desc,phase limit 3`,
    )
    .all(project, new Date(from).toISOString(), new Date(to).toISOString()) as unknown as { phase: string; ms: number }[];
  return {
    samples: n,
    median_ms: n ? (times[Math.floor((n - 1) / 2)]! + times[Math.floor(n / 2)]!) / 2 : null,
    p90_ms: n ? times[Math.ceil(0.9 * n) - 1]! : null,
    slowest,
  };
}
