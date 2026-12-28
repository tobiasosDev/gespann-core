import type { Db, Project, Run } from "./db.ts";
import { now } from "./db.ts";
import { readRunSnapshot, retryRunSnapshot } from "./observations.ts";
import { publishClosedChecks, withPrLock } from "./gate.ts";
import type { Github } from "./github.ts";

/** Often enough to catch a missed webhook the same day, one GitHub call per PR that can still change state. */
const EVERY = 6 * 3600_000;

const logError = (at: string, err: Error) => console.error(JSON.stringify({ level: "error", at, message: err.message }));

/** Closure and cancellation are effects of the same versioned PR read. Only HTTP runs after commit. */
export async function readPrState(d: { db: Db; github: () => Github }, p: Project, number: number, onlyRun?: number, owns = () => true) {
  let changed = false;
  let skipped: Run[] = [];
  const pr = await readRunSnapshot(d, p, number, (pull) => {
    if (!owns()) return;
    changed = d.db.setPrClosed(p.id, pull.number, pull.state === "open" ? null : {
      at: pull.closed_at ?? now(),
      merged: !!pull.merged,
      title: pull.title ?? null,
      head: pull.head?.sha,
      baseRef: pull.base?.ref,
    });
    if (pull.state !== "open") skipped = d.db.cancelQueuedRuns(p.id, number, `the PR was ${pull.merged ? "merged" : "closed"} before its test started`, onlyRun);
  });
  await publishClosedChecks(d, p, pr, skipped);
  return { pr, changed, skipped };
}

/**
 * Reconciles closes, merges and reopens that the webhook missed. A known merge is final.
 * Returns the number of PRs whose stored state changed.
 */
export async function syncClosedPrs(d: { db: Db; github: () => Github }): Promise<number> {
  let marked = 0;
  for (const candidate of d.db.prsToSync()) {
    const p = d.db.project(candidate.project_id);
    if (!p) continue;
    await withPrLock(p, candidate.pr, () => retryRunSnapshot(async () => {
      if (d.db.prClosure(p.id, candidate.pr)?.merged) return;
      if ((await readPrState(d, p, candidate.pr)).changed) marked++;
    })).catch((err: Error) => logError(`pr sync ${p.repo}#${candidate.pr}`, err));
  }
  return marked;
}

/** Syncs half a minute after start, then every six hours. */
export function startPrSync(d: { db: Db; github: () => Github }): void {
  const sync = () => void syncClosedPrs(d).catch((err: Error) => logError("pr sync", err));
  setTimeout(sync, 30_000).unref();
  setInterval(sync, EVERY).unref();
}
