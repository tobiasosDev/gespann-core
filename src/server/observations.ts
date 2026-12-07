import type { Db, Project } from "./db.ts";
import type { Github, PullRequest } from "./github.ts";

export type RunSnapshot = PullRequest & { runGeneration: number };

export class StaleRunSnapshot extends Error {
  constructor() {
    super("The pull request changed while gespann was reading it. Try again.");
  }
}

function stale(projectId: number, pr: PullRequest): never {
  console.info(JSON.stringify({ at: "stale PR observation", projectId, pr: pr.number, head: pr.head.sha, base: pr.base.ref, state: pr.state }));
  throw new StaleRunSnapshot();
}

/** Capture the revision BEFORE requesting GitHub. A competing writer invalidates the entire read. */
export async function readRunSnapshot(d: { db: Db; github: () => Github }, p: Project, number: number, apply?: (pr: PullRequest) => void): Promise<RunSnapshot> {
  const revision = d.db.runGeneration(p.id, number);
  const pr = await d.github().pull(p.installation_id, p.repo, number);
  if (pr.number !== number || pr.base.repo.id !== p.repo_id) return { ...pr, runGeneration: revision };
  return d.db.writeRunChange(() => {
    if (d.db.runGeneration(p.id, number) !== revision || !d.db.observePull(p.id, number, pr.updated_at)) stale(p.id, pr);
    apply?.(pr);
    return { ...pr, runGeneration: d.db.runGeneration(p.id, number) };
  });
}

/** Call inside the write transaction when committing effects after asynchronous work. */
export function checkRunSnapshot(db: Db, projectId: number, pr: PullRequest): void {
  if (!("runGeneration" in pr) || db.runGeneration(projectId, pr.number) !== pr.runGeneration) stale(projectId, pr);
}

export async function retryRunSnapshot<T>(attempt: () => Promise<T>): Promise<T> {
  for (let retries = 0; ; retries++) {
    try {
      return await attempt();
    } catch (err) {
      if (!(err instanceof StaleRunSnapshot) || retries === 2) throw err;
    }
  }
}
