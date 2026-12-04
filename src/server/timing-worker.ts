import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { applyTiming, type Event } from "./timing-store.ts";

const sql = new DatabaseSync(workerData);
// This connection runs off the server's request thread. Absorb brief queue
// writes without dropping timing spans, while keeping the wait bounded.
sql.exec("pragma foreign_keys=on; pragma busy_timeout=100");
parentPort!.on("message", ({ seq, event: { event, incomplete } }: { seq: number; event: { event: Event; incomplete: boolean } }) => {
  try {
    // Acquire the write reservation before reading a wait span. SQLite
    // cannot wait for a writer when upgrading a stale read snapshot in WAL.
    sql.exec("begin immediate");
    try {
      applyTiming(sql, event);
      if (incomplete)
        sql
          .prepare("insert or ignore into run_spans(run_id,attempt,source_key,phase,outcome) values(?,0,'incomplete','Timing incomplete','incomplete')")
          .run(event.run);
      sql.exec("commit");
    } catch (error) {
      sql.exec("rollback");
      throw error;
    }
    parentPort!.postMessage({ seq, ok: true });
  } catch {
    parentPort!.postMessage({ seq, ok: false });
  }
});
