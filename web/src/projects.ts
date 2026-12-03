// The projects list: where each project stands, its order, and its blocks. No React here, so the tests import it.
import type { ProjectRow } from "./api.ts";
import { result } from "./runs.ts";

/** Where a project stands, for the counts above the list and the "needs a look first" order. */
export type Standing = "attention" | "running" | "off" | "good";
export const STANDING: Standing[] = ["attention", "running", "off", "good"];
export const LABEL: Record<Standing, string> = { attention: "Needs a look", running: "Running", off: "Not testing", good: "All good" };

type Row = Pick<ProjectRow, "repo" | "active" | "setup" | "last">;

export function standing(p: Row): Standing {
  if (p.setup === "failed") return "attention";
  if (p.setup === "running" || p.setup === "queued" || p.last?.status === "running" || p.last?.status === "queued") return "running";
  if (!p.active) return "off";
  const r = p.last ? result(p.last) : null;
  return r === "fail" || r === "blocked" || r === "error" ? "attention" : "good";
}

export type Sort = "attention" | "recent" | "name";
const tested = (p: Row) => (p.last ? Date.parse(p.last.started ?? p.last.created) : 0);
export const SORT: Record<Sort, (a: Row, b: Row) => number> = {
  attention: (a, b) => STANDING.indexOf(standing(a)) - STANDING.indexOf(standing(b)) || tested(b) - tested(a) || a.repo.localeCompare(b.repo),
  recent: (a, b) => tested(b) - tested(a) || a.repo.localeCompare(b.repo),
  name: (a, b) => a.repo.localeCompare(b.repo),
};

export const owner = (repo: string) => (repo.includes("/") ? repo.slice(0, repo.indexOf("/")) : "");

/**
 * One block of the list. `owner` names the GitHub owner the block holds; a block without one shows full
 * `owner/repo` names (the flat list, and the projects that need a look).
 */
export interface Block<P> {
  key: string;
  title: string | null;
  owner: string | null;
  projects: P[];
}

/**
 * The list in blocks, in order. Repositories under more than one GitHub owner get one block per owner, so
 * two `api` repos stay apart. Under "Needs a look first" the projects that need a look come out of their
 * owner blocks into one block on top: a failing project under the last owner must not sit below every
 * green row of the owners before it.
 */
export function blocks<P extends Row>(shown: P[], sort: Sort, owners: string[]): Block<P>[] {
  const sorted = [...shown].sort(SORT[sort]);
  if (owners.length <= 1) return sorted.length ? [{ key: "all", title: null, owner: null, projects: sorted }] : [];
  const lifted = sort === "attention" ? sorted.filter((p) => standing(p) === "attention") : [];
  const rest = sorted.filter((p) => !lifted.includes(p));
  const top: Block<P>[] = lifted.length ? [{ key: "attention", title: LABEL.attention, owner: null, projects: lifted }] : [];
  return [...top, ...owners.map((o) => ({ key: `owner:${o}`, title: o, owner: o, projects: rest.filter((p) => owner(p.repo) === o) })).filter((b) => b.projects.length)];
}
