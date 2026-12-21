// Runs with an opted-in PDD Kit report in every state, and one without, for `startDemoServer({ seed: seedPdd })`.
// Public sample data only: the run keeps the report's path and counts, never its text.
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync } from "node:fs";

export const PDD_FILE = "research/packages/core/progress/completion-delay/completion-delay.md";
const at = "2026-12-18T10:00:00.000Z";
const later = "2026-12-18T10:06:00.000Z";

const regular = [
  { expect: "The progress bar fills while the import runs", observed: "It fills to 100 % and then hides.", result: "pass", proof: ["shot.png"] },
  { expect: "The import list shows the finished import", observed: "The new row reads Done.", result: "pass", proof: ["shot.png"] },
];
const fromReport = [
  { expect: "The finished import stays in the history after the bar hides", observed: "The row disappears from the history once the bar hides.", result: "fail", proof: ["shot.png"], pdd: true },
  { expect: "Reloading the page after the bar hides keeps the import's result", observed: "The row still reads Done after a reload.", result: "pass", proof: ["shot.png"], pdd: true },
];

/** The run ids by name: `pddUsed`, `pddNone`, `pddChanged`, `pddStale`, `pddMissing`, `pddUnreadable` and `pddOff`. */
export async function seedPdd({ db, projectId, fixtureDir, proofDir }) {
  const insert = (pr, verdict, checks, pdd) => {
    const judged = { verdict: { verdict, summary: "The import progress bar hides when the import finishes.", checks, proof: ["shot.png"] }, outcome: verdict, problems: [], ...(pdd ? { pdd } : {}) };
    const id = Number(
      db.sql
        .prepare("insert into runs (project_id, pr, title, head, base, base_ref, status, outcome, verdict, token, files, created, started, finished) values (?, ?, ?, ?, ?, 'main', 'done', ?, ?, ?, ?, ?, ?, ?)")
        .run(projectId, pr, "Hide the progress bar after an import", "e".repeat(40), "a".repeat(40), verdict, JSON.stringify(judged), randomUUID().replaceAll("-", ""), '["shot.png"]', at, at, later).lastInsertRowid,
    );
    mkdirSync(proofDir(id), { recursive: true });
    copyFileSync(new URL("reference-target.png", fixtureDir), `${proofDir(id)}/shot.png`);
    return id;
  };
  const source = (state, usable, ignored) => ({ state, file: PDD_FILE, origin: "commit", usable, ignored });
  return {
    pddUsed: insert(601, "FAIL", [regular[0], fromReport[0], regular[1], fromReport[1]], source("used", 3, 0)),
    pddNone: insert(602, "PASS", regular, source("used", 0, 0)),
    pddChanged: insert(603, "PASS", regular, source("changed", 0, 3)),
    pddStale: insert(604, "PASS", regular, { ...source("stale", 0, 0), origin: "ci", file: "pdd-report.md" }),
    pddMissing: insert(605, "PASS", regular, source("missing", 0, 0)),
    pddUnreadable: insert(606, "PASS", regular, source("unreadable", 0, 0)),
    pddOff: insert(607, "FAIL", [regular[0], { ...fromReport[0], pdd: undefined }, regular[1]], undefined),
  };
}
