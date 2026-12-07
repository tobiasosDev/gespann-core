import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Db, Project, User } from "./db.ts";
import type { ModuleProject, ServerModule } from "./extension.ts";
import { reconcileGateReleases } from "./gate.ts";
import type { Github } from "./github.ts";
import { publishRun } from "./jobs.ts";
import type { Config } from "./config.ts";
import { removeMedia } from "./releases.ts";

/**
 * Deleting a project or an account (docs/self-host.md#delete-a-project-or-an-account). Nothing is kept as a soft copy:
 * the project is gone for users at once, its running jobs stop through their own teardown, and every row and file of it
 * goes as soon as those jobs ended and its sandboxes were removed (`purgeDeleted`, every minute).
 */
export interface DeletionDeps {
  db: Db;
  config: Pick<Config, "dataDir" | "baseUrl" | "lite">;
  github: () => Github;
  githubReady: () => boolean;
  module?: ServerModule | null;
}

/** The reason a deleted project's cancelled runs and their GitHub checks show. */
export const DELETED_REASON = "The project was deleted in gespann. gespann no longer tests this repository.";

/** After this long a deleted project goes even if GitHub or the server module never answered. Running jobs and sandboxes still wait. */
const GIVE_UP_MS = 60 * 60_000;
/** After this long its sandbox rows go too, with a warning naming them: the orchestrator could not remove them. */
const SANDBOX_GIVE_UP_MS = 7 * 86_400_000;

export class DeletionRefused extends Error {}

/** Why a repository cannot be added again yet. */
export const STILL_DELETING = "This repository's earlier project is still being deleted. Try again in a few minutes.";

const info = (fields: Record<string, unknown>) => console.log(JSON.stringify({ level: "info", ...fields }));
const logError = (at: string, err: unknown) => console.error(JSON.stringify({ level: "error", at, message: err instanceof Error ? err.message : String(err) }));

export const moduleProject = (db: Db, p: Project): ModuleProject => ({
  id: p.id,
  repo: p.repo,
  owner: { id: p.owner_id, login: db.user(p.owner_id)?.login ?? "" },
});

/** Asks the server module; a string, or an error, refuses with that message. */
async function ask(module: ServerModule | null | undefined, at: string, call: (() => unknown) | undefined): Promise<void> {
  if (!call) return;
  let answer: unknown;
  try {
    answer = await call();
  } catch (err) {
    logError(`${module?.name} ${at}`, err);
    throw new DeletionRefused("The deletion could not be checked right now. Nothing was deleted. Try again in a minute.");
  }
  if (typeof answer === "string" && answer) throw new DeletionRefused(answer);
}

/**
 * Deletes a project for `by` (who must manage it; the route checks). Asks the server module first. Its queued and running
 * runs are cancelled and their GitHub checks say so; drafts the merge gate holds are released. The rest goes with the purge.
 */
export async function deleteProject(d: DeletionDeps, p: Project, by: number, opts: { asked?: boolean } = {}): Promise<void> {
  if (!opts.asked) await ask(d.module, "deletingProject", d.module?.deletingProject && (() => d.module!.deletingProject!(moduleProject(d.db, p))));
  const marked = d.db.markProjectDeleted(p.id, DELETED_REASON);
  if (!marked) return;
  // No repository name or personal content: ids only.
  info({ message: "project deleted", project: p.id, by, cancelledRuns: marked.runs.length });
  if (!p.source && d.githubReady()) void tellGithub(d, p, marked.runs.map((r) => r.id));
  void purgeDeleted(d).catch((err: unknown) => logError("purge deleted", err));
}

/** Checks of cancelled runs and of fork heads that waited for a maintainer end, and the gate lets go. Retried by the sweeps. */
async function tellGithub(d: DeletionDeps, p: Project, runs: number[]): Promise<void> {
  const report = { db: d.db, github: d.github, config: d.config as Config };
  for (const id of runs) await publishRun(report, id).catch((err: unknown) => logError("deleted project check", err));
  const gh = d.github();
  const waiting = d.db.sql.prepare("select pr, wait_check from holds where project_id = ? and wait_check is not null").all(p.id) as { pr: number; wait_check: number }[];
  for (const w of waiting) {
    await gh.updateCheck(p.installation_id, p.repo, w.wait_check, { status: "completed", conclusion: "cancelled", title: "Test cancelled", summary: DELETED_REASON })
      .catch((err: unknown) => logError("deleted project wait check", err));
  }
  await reconcileGateReleases({ db: d.db, github: d.github, baseUrl: d.config.baseUrl }, p.id).catch((err: unknown) => logError("deleted project gate", err));
}

/**
 * Deletes the signed-in user's account and, in the same step, the projects they own (`projects` must list exactly those,
 * so nobody deletes a project they did not see in the dialog). Asks the server module about the account, then each project.
 */
export async function deleteAccount(d: DeletionDeps, user: User, projects: number[]): Promise<{ projects: number }> {
  const owned = d.db.ownedProjects(user.id);
  const want = new Set(projects);
  if (owned.length !== want.size || owned.some((p) => !want.has(p.id))) {
    throw new DeletionRefused("The projects you own changed. Reload the page and check the list again.");
  }
  await ask(d.module, "deletingUser", d.module?.deletingUser && (() => d.module!.deletingUser!({ id: user.id, login: user.login })));
  for (const p of owned) await ask(d.module, "deletingProject", d.module?.deletingProject && (() => d.module!.deletingProject!(moduleProject(d.db, p))));
  for (const p of owned) await deleteProject(d, p, user.id, { asked: true });
  d.db.deleteUser(user.id);
  info({ message: "account deleted", user: user.id, projects: owned.length });
  return { projects: owned.length };
}

/** Removes every deleted project whose jobs ended and whose sandboxes are gone, with its folders under DATA_DIR. */
export async function purgeDeleted(d: Pick<DeletionDeps, "db" | "config">, at = Date.now()): Promise<number[]> {
  const purged: number[] = [];
  for (const p of d.db.deletedProjects()) {
    const age = at - Date.parse(p.deleted ?? "");
    const left = d.db.purgeBlockers(p.id);
    if (left.jobs) continue;
    if (left.sandboxes && !(age >= SANDBOX_GIVE_UP_MS)) continue;
    if ((left.billing || left.github) && !(age >= GIVE_UP_MS)) continue;
    const gone = d.db.purgeProject(p.id);
    if (!gone) continue;
    if (gone.sandboxes.length) {
      console.warn(JSON.stringify({ level: "warn", message: "deleted project's sandboxes were never removed; remove them at the provider by hand", project: p.id, sandboxes: gone.sandboxes }));
    }
    for (const run of gone.runs) rmSync(join(d.config.dataDir, "runs", String(run)), { recursive: true, force: true });
    for (const release of gone.releases) removeMedia(d.config.dataDir, release);
    rmSync(join(d.config.dataDir, "projects", String(p.id)), { recursive: true, force: true });
    info({ message: "deleted project removed", project: p.id, runs: gone.runs.length, releases: gone.releases.length });
    purged.push(p.id);
  }
  return purged;
}

export function startDeletionSweep(d: Pick<DeletionDeps, "db" | "config">): void {
  const tick = () => void purgeDeleted(d).catch((err: unknown) => logError("purge deleted", err));
  tick();
  setInterval(tick, 60_000).unref();
}
