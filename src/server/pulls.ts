import type { Db, Project, Run } from "./db.ts";
import { now } from "./db.ts";
import { readRunSnapshot, retryRunSnapshot } from "./observations.ts";
import { publishClosedChecks, withPrLock } from "./gate.ts";
import type { Github, PullRequest } from "./github.ts";

/** Often enough to catch a missed webhook the same day, one GitHub call per PR that can still change state. */
const EVERY = 6 * 3600_000;

const logError = (at: string, err: Error) => console.error(JSON.stringify({ level: "error", at, message: err.message }));

/** Records whether the PR is merged, closed or open, as GitHub has it now. */
export function recordPrState(
  db: Db,
  projectId: number,
  pr: Pick<PullRequest, "number" | "state" | "merged" | "closed_at"> & { title?: string; head?: Pick<PullRequest["head"], "sha">; base?: Pick<PullRequest["base"], "ref"> },
): boolean {
  return db.setPrClosed(projectId, pr.number, pr.state === "open" ? null : {
    at: pr.closed_at ?? now(),
    merged: !!pr.merged,
    title: pr.title ?? null,
    head: pr.head?.sha,
    baseRef: pr.base?.ref,
  });
}

/** Closure and cancellation are effects of the same versioned PR read. Only HTTP runs after commit. */
export async function readPrState(d: { db: Db; github: () => Github }, p: Project, number: number, onlyRun?: number, owns = () => true) {
  let changed = false;
  let skipped: Run[] = [];
  const pr = await readRunSnapshot(d, p, number, (pull) => {
    if (!owns()) return;
    changed = recordPrState(d.db, p.id, pull);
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
