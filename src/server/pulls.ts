import type { Db } from "./db.ts";
import { now } from "./db.ts";
import { sameRepository } from "./fork.ts";
import { withPrLock } from "./gate.ts";
import type { Github, PullRequest } from "./github.ts";

/** Often enough to catch a missed webhook the same day, one GitHub call per PR that can still change state. */
const EVERY = 6 * 3600_000;

const logError = (at: string, err: Error) => console.error(JSON.stringify({ level: "error", at, message: err.message }));

/** Records whether the PR is merged, closed or open, as GitHub has it now. */
export function recordPrState(db: Db, projectId: number, pr: Pick<PullRequest, "number" | "state" | "merged" | "closed_at"> & { title?: string }, expectedRevision?: number): ReturnType<Db["setPrClosed"]> {
  return db.setPrClosed(projectId, pr.number, pr.state === "open" ? null : { at: pr.closed_at ?? now(), merged: !!pr.merged, title: pr.title ?? null }, expectedRevision);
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
    await withPrLock(p, candidate.pr, async () => {
      const revision = d.db.prStateRevision(p.id, candidate.pr);
      if (d.db.prClosure(p.id, candidate.pr)?.merged) return;
      const pr = await d.github().pull(p.installation_id, p.repo, candidate.pr);
      if (!sameRepository(p, pr)) return;
      if (recordPrState(d.db, p.id, pr, revision) === "changed") marked++;
    }).catch((err: Error) => logError(`pr sync ${p.repo}#${candidate.pr}`, err));
  }
  return marked;
}

/** Syncs half a minute after start, then every six hours. */
export function startPrSync(d: { db: Db; github: () => Github }): void {
  const sync = () => void syncClosedPrs(d).catch((err: Error) => logError("pr sync", err));
  setTimeout(sync, 30_000).unref();
  setInterval(sync, EVERY).unref();
}
