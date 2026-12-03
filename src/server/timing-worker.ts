import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { applyTiming, type Event } from "./timing-store.ts";

const sql = new DatabaseSync(workerData);
sql.exec("pragma foreign_keys=on; pragma busy_timeout=0");
parentPort!.on("message", ({ seq, event: { event, incomplete } }: { seq: number; event: { event: Event; incomplete: boolean } }) => {
  try {
    applyTiming(sql, event);
    if (incomplete)
      sql
        .prepare("insert or ignore into run_spans(run_id,attempt,source_key,phase,outcome) values(?,0,'incomplete','Timing incomplete','incomplete')")
        .run(event.run);
    parentPort!.postMessage({ seq, ok: true });
  } catch {
    parentPort!.postMessage({ seq, ok: false });
  }
});
