import type { Db } from "./db.ts";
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
create trigger if not exists span_queued after insert on runs when new.status='queued' begin
  insert into run_spans(run_id,attempt,phase,started) values(new.id,1,'Queue wait',cast(round(unixepoch(new.created,'subsec')*1000) as integer));
end;
create trigger if not exists span_dequeued after update of status on runs when old.status='queued' and new.status!='queued' begin
  update run_spans set ended=cast(round(unixepoch(coalesce(new.started,new.finished),'subsec')*1000) as integer),
    outcome=case when new.status='running' then 'ok' when new.outcome='SKIP' then 'skipped' else new.status end
    where run_id=new.id and phase in ('Queue wait','Upstream CI') and ended is null;
end;`;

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
  return db.sql
    .prepare(
      `select id,attempt,phase,detail,started,ended,${elapsed} elapsed_ms,outcome,cache
    from run_spans where run_id=? order by coalesce(started,ended),id`,
    )
    .all(run) as unknown as RunSpan[];
}

/** Transfer the one waiting interval at an observed CI boundary. Repeated polls do no writes. */
export function waitPhase(db: Db, run: number, next: "Upstream CI" | "Queue wait", outcome = "ok"): void {
  const current = db.sql.prepare("select id,phase from run_spans where run_id=? and phase in ('Queue wait','Upstream CI') and ended is null").get(run);
  if (!current || current.phase === next) return;
  const at = Date.now();
  db.sql.exec("savepoint wait_phase");
  try {
    if (!db.sql.prepare("update run_spans set ended=?,outcome=? where id=? and ended is null").run(at, outcome, current.id!).changes) return;
    db.sql.prepare("insert into run_spans(run_id,attempt,phase,started) values(?,1,?,?)").run(run, next, at);
  } catch (err) {
    db.sql.exec("rollback to wait_phase");
    throw err;
  } finally {
    db.sql.exec("release wait_phase");
  }
}

/** A timing write must never prevent a check or comment from reaching GitHub. */
function observe<T>(write: () => T): T | undefined {
  try {
    return write();
  } catch (err) {
    console.warn(JSON.stringify({ level: "warn", at: "run timing", message: String(err) }));
    return undefined;
  }
}

export async function publishPhase<T>(db: Db, run: number, phase: string, action: () => Promise<T>, verdict = false): Promise<T> {
  const id = observe(
    () =>
      db.sql.prepare("insert into run_spans(run_id,attempt,phase,detail,started) values(?,0,?,?,?)").run(run, phase, verdict ? "Tester verdict" : null, Date.now())
        .lastInsertRowid,
  );
  const start = performance.now();
  let outcome = "error";
  try {
    const result = await action();
    outcome = "ok";
    return result;
  } finally {
    if (id !== undefined)
      observe(() =>
        db.sql.prepare("update run_spans set ended=?,elapsed_ms=?,outcome=? where id=?").run(Date.now(), Math.round(performance.now() - start), outcome, id),
      );
  }
}

/** GitHub commit dates can predate the push by days. Only use an exact repository activity. */
export async function recordPush(db: Db, gh: Github, installation: number, pr: PullRequest, run: number): Promise<void> {
  const repo = pr.head.repo?.full_name;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return;
  const ref = `refs/heads/${pr.head.ref}`;
  const created = Date.parse(db.run_(run)!.created);
  const rows = await gh.asInstallation<{ ref: string; after: string; timestamp: string; activity_type: string }[]>(
    installation,
    "GET",
    `/repos/${repo}/activity?ref=${encodeURIComponent(ref)}&direction=desc&per_page=100`,
  );
  const push = rows.find(
    (r) =>
      r.ref === ref &&
      r.after === pr.head.sha &&
      ["push", "force_push", "branch_creation", "pr_merge", "merge_queue_merge"].includes(r.activity_type) &&
      Date.parse(r.timestamp) <= created,
  );
  if (push)
    db.sql
      .prepare("insert into run_clocks(run_id,pushed) values(?,?) on conflict(run_id) do update set pushed=excluded.pushed")
      .run(run, Date.parse(push.timestamp));
}

export function logTimings(db: Db, run: number): void {
  observe(() => logOnce(db, run));
}

function logOnce(db: Db, run: number): void {
  const row = db.run_(run);
  if (!row?.finished) return;
  if (!db.sql.prepare("insert into run_clocks(run_id,logged) values(?,1) on conflict(run_id) do update set logged=1 where logged is null").run(run).changes) return;
  const totals = db.sql.prepare(`select phase,sum(${elapsed}) ms from run_spans where run_id=? group by phase`).all(run);
  console.log(
    JSON.stringify({
      event: "run_phase_totals",
      run,
      project: row.project_id,
      head: row.head,
      outcome: row.outcome ?? row.status,
      phase_ms: Object.fromEntries(totals.map((r) => [r.phase, r.ms])),
    }),
  );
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
