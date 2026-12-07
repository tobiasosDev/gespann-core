import type { Db } from "./db.ts";
import { hostRefusal } from "./fork.ts";

/**
 * "Needs a look" in the sidebar: what wants a person now, across the projects the user can see, newest first.
 * A pull request whose latest run failed, was blocked or could not be tested; a fork PR that waits for a
 * maintainer's `/gespann test`; a project whose setup failed. Paused projects are left out: their owner
 * stopped them. Projects the user cannot see never are in it (Db.projects).
 */
export type AttentionKind = "fail" | "blocked" | "error" | "approval" | "setup";

export interface AttentionItem {
  kind: AttentionKind;
  project: number;
  repo: string;
  /** The run to open (fail, blocked, error). */
  run?: number;
  /** The pull request; lite: the number gespann gave the branch. */
  pr?: number;
  /** Lite: the local branch the run tested. */
  branch?: string | null;
  title?: string | null;
  /** When it happened: the run ended, the wait began, the setup ended. */
  at: string;
}

export interface Attention {
  /** Newest first, at most `LIMIT`. */
  items: AttentionItem[];
  /** All items, also those past the limit. */
  total: number;
  /** Per project id: how many items it has, and the one that weighs most (`SEVERITY`). */
  projects: Record<number, { count: number; worst: AttentionKind }>;
  /** A run or a setup of these projects is queued or running, so the list may change soon. */
  busy: boolean;
}

export const ATTENTION_LIMIT = 50;

/** Heaviest first: a broken change, then a project that cannot test, then what waits on data or a person, then gespann's own failure. */
export const SEVERITY: AttentionKind[] = ["fail", "setup", "blocked", "approval", "error"];

const RUN_KIND = { FAIL: "fail", BLOCKED: "blocked" } as const;

export function attention(db: Db, userId: number, limit = ATTENTION_LIMIT): Attention {
  const visible = db.projects(userId);
  const byId = new Map(visible.map((p) => [p.id, p]));
  // A paused project is left out, unless it never started because its setup failed.
  const testing = visible.filter((p) => p.active).map((p) => p.id);
  const items: AttentionItem[] = [];
  for (const r of db.attentionRuns(testing)) {
    const kind = r.status === "failed" ? "error" : (RUN_KIND[r.outcome as keyof typeof RUN_KIND] ?? "fail");
    items.push({ kind, project: r.project_id, repo: byId.get(r.project_id)?.repo ?? "", run: r.id, pr: r.pr, branch: r.branch ?? null, title: r.title, at: r.finished ?? r.created });
  }
  // A wait the instance's sandbox host causes is nothing a maintainer can approve.
  const github = testing.filter((id) => byId.get(id)?.source === null);
  const refused = new Map<number, boolean>();
  for (const w of db.approvalWaits(github)) {
    const p = byId.get(w.project_id);
    if (!p) continue;
    if (!refused.has(p.id)) refused.set(p.id, hostRefusal(db, p) !== null);
    if (refused.get(p.id)) continue;
    items.push({ kind: "approval", project: p.id, repo: p.repo, pr: w.pr, title: w.title, at: w.at });
  }
  for (const p of visible) if (p.setup === "failed") items.push({ kind: "setup", project: p.id, repo: p.repo, at: db.setupEnded(p.id) ?? "" });
  items.sort((a, b) => Date.parse(b.at || "0") - Date.parse(a.at || "0") || (b.run ?? 0) - (a.run ?? 0));
  const projects: Attention["projects"] = {};
  for (const i of items) {
    const was = projects[i.project];
    projects[i.project] = { count: (was?.count ?? 0) + 1, worst: was && SEVERITY.indexOf(was.worst) < SEVERITY.indexOf(i.kind) ? was.worst : i.kind };
  }
  const busy = visible.some((p) => p.setup === "running" || p.setup === "queued") || db.anyRunActive(visible.map((p) => p.id));
  return { items: items.slice(0, limit), total: items.length, projects, busy };
}
