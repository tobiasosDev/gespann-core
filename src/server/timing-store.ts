import type { DatabaseSync } from "node:sqlite";

export type Event = { run: number } & (
  | { kind: "wait"; next: string; outcome: string; at: number }
  | { kind: "start"; key: string; phase: string; verdict: boolean; at: number }
  | { kind: "end"; key: string; ms: number; outcome: string; at: number }
  | { kind: "push"; at: number }
  | { kind: "log" }
);

function closeQueue(sql: DatabaseSync, run: number) {
  sql
    .prepare(
      `update run_spans set ended=round(unixepoch(coalesce(r.started,r.finished),'subsec')*1000),
    outcome=case when r.started is not null then 'ok' else r.status end from runs r
    where r.id=? and run_id=r.id and ended is null and phase in ('Queue wait','Upstream CI')`,
    )
    .run(run);
}

export function applyTiming(sql: DatabaseSync, e: Event) {
  const { run } = e;
  switch (e.kind) {
    case "start":
      sql
        .prepare("insert into run_spans(run_id,attempt,source_key,phase,detail,started) values(?,0,?,?,?,?)")
        .run(run, e.key, e.phase, e.verdict ? "Tester verdict" : null, e.at);
      return;
    case "end":
      sql.prepare("update run_spans set ended=?,elapsed_ms=?,outcome=? where run_id=? and source_key=?").run(e.at, e.ms, e.outcome, run, e.key);
      return;
    case "push":
      sql.prepare("insert into run_clocks(run_id,pushed) values(?,?) on conflict(run_id) do update set pushed=excluded.pushed").run(run, e.at);
      return;
    case "wait": {
      sql.exec("savepoint wait_phase");
      try {
        const current = sql
          .prepare("select id,phase from run_spans where run_id=? and phase in ('Queue wait','Upstream CI') and ended is null")
          .get(run);
        if (current?.phase === e.next) return;
        if (current) sql.prepare("update run_spans set ended=?,outcome=? where id=?").run(e.at, e.outcome, current.id!);
        sql.prepare("insert into run_spans(run_id,attempt,phase,started) values(?,1,?,?)").run(run, e.next, e.at);
      } catch (err) {
        sql.exec("rollback to wait_phase");
        throw err;
      } finally {
        sql.exec("release wait_phase");
      }
      return;
    }
    case "log":
      logOnce(sql, run);
  }
}

const elapsed = "coalesce(elapsed_ms,max(0,ended-started))";
function logOnce(sql: DatabaseSync, run: number) {
  const row = sql.prepare("select finished,project_id,head,outcome,status from runs where id=?").get(run);
  if (!row?.finished) return;
  if (
    !sql.prepare("insert into run_clocks(run_id,logged) values(?,1) on conflict(run_id) do update set logged=1 where logged is null").run(run).changes
  )
    return;
  closeQueue(sql, run);
  const totals = sql.prepare(`select phase,sum(${elapsed}) ms from run_spans where run_id=? group by phase`).all(run);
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
