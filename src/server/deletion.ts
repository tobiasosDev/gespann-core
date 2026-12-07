import { lstatSync, realpathSync, rmSync } from "node:fs";
import { join, sep } from "node:path";
import type { Db, DeletionWork, Job, Project, Run, User } from "./db.ts";
import type { ModuleJobEnd, ModuleProject, ModuleUser, ServerModule } from "./extension.ts";
import { reconcileGateReleases } from "./gate.ts";
import type { Github } from "./github.ts";
import { jobEndEvent, oneJobEndAtATime, publishRun } from "./jobs.ts";
import type { Config } from "./config.ts";
import { permits } from "./roles.ts";

/**
 * Deleting a project or an account (docs/self-host.md#delete-a-project-or-an-account). Nothing is kept as a soft copy.
 *
 * 1. The server module may refuse (`mayDeleteProject`, `mayDeleteUser`): read-only, nothing changes yet.
 * 2. One transaction checks again who may delete what and marks everything deleted. Either all of it commits or none.
 * 3. What is left is recorded as deletion work in that transaction and retried every minute until it is done: the
 *    module's cleanup (`projectDeleted`, `userDeleted`), checks to cancel on GitHub, job ends the module has not heard,
 *    and the folders under DATA_DIR. Work a module hook owes names the hook and stays until that hook succeeded, also
 *    while the server runs without the module. The rows go (`purgeDeleted`) once the project's jobs ended and its
 *    sandboxes are gone.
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

/** After this long a deleted project goes even if GitHub or the server module never answered. Running jobs still wait. */
const GIVE_UP_MS = 60 * 60_000;
/** After this long its sandbox rows go too, with a warning naming them: the orchestrator could not remove them. */
const SANDBOX_GIVE_UP_MS = 7 * 86_400_000;

export class DeletionRefused extends Error {}

/** Why a repository cannot be added again yet. */
export const STILL_DELETING = "This repository's earlier project is still being deleted. Try again in a few minutes.";
const CHANGED = "The projects you own changed. Reload the page and check the list again.";

const info = (fields: Record<string, unknown>) => console.log(JSON.stringify({ level: "info", ...fields }));
const logError = (at: string, err: unknown) => console.error(JSON.stringify({ level: "error", at, message: errText(err) }));
const errText = (err: unknown) => err instanceof Error ? err.message : String(err);

export const moduleProject = (db: Db, p: Project): ModuleProject => ({
  id: p.id,
  repo: p.repo,
  owner: { id: p.owner_id, login: db.user(p.owner_id)?.login ?? "" },
});

/** Asks the server module whether it may delete; a string, or an error, refuses with that message. Changes nothing. */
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

/** Marks the projects deleted and records the module's cleanup of each, inside the caller's transaction. */
function markAll(d: DeletionDeps, projects: Project[]): Map<Project, Run[]> {
  const cancelled = new Map<Project, Run[]>();
  for (const p of projects) {
    const marked = d.db.markProjectDeleted(p.id, DELETED_REASON);
    if (!marked) continue;
    if (d.module?.projectDeleted) d.db.addDeletionWork("project", p.id, JSON.stringify(moduleProject(d.db, p)), "projectDeleted");
    cancelled.set(p, marked.runs);
  }
  return cancelled;
}

/** After the commit: GitHub hears about the cancelled runs, the module cleans up, the purge starts. */
function afterCommit(d: DeletionDeps, cancelled: Map<Project, Run[]>): void {
  for (const [p, runs] of cancelled) {
    if (!p.source && d.githubReady()) void tellGithub(d, p, runs.map((r) => r.id));
  }
  void runDeletionWork(d).catch((err: unknown) => logError("deletion work", err));
}

/**
 * Deletes a project for `by`, who must manage it (the route checks, and so does the transaction). Asks the server module
 * first. Its queued and running runs are cancelled and their GitHub checks say so; drafts the merge gate holds are
 * released. The rest goes with the purge.
 */
export async function deleteProject(d: DeletionDeps, p: Project, by: number): Promise<void> {
  await ask(d.module, "mayDeleteProject", d.module?.mayDeleteProject && (() => d.module!.mayDeleteProject!(moduleProject(d.db, p))));
  const cancelled = d.db.atomically(() => {
    const now = d.db.project(p.id);
    if (!now || now.deleted) return new Map<Project, Run[]>();
    const role = d.db.projectRole(by, now);
    if (!role || !permits(role, "manage")) throw new DeletionRefused("You no longer manage this project. Nothing was deleted.");
    return markAll(d, [now]);
  });
  if (!cancelled.size) return;
  // No repository name or personal content: ids only.
  info({ message: "project deleted", project: p.id, by, cancelledRuns: [...cancelled.values()].flat().length });
  afterCommit(d, cancelled);
}

/** Checks of cancelled runs end, and the gate lets go. The wait checks of fork heads are deletion work. Retried by the sweeps. */
async function tellGithub(d: DeletionDeps, p: Project, runs: number[]): Promise<void> {
  const report = { db: d.db, github: d.github, config: d.config as Config };
  for (const id of runs) await publishRun(report, id).catch((err: unknown) => logError("deleted project check", err));
  await reconcileGateReleases({ db: d.db, github: d.github, baseUrl: d.config.baseUrl }, p.id).catch((err: unknown) => logError("deleted project gate", err));
}

/**
 * Deletes the signed-in user's account and, in the same step, the projects they own (`projects` must list exactly those,
 * so nobody deletes a project they did not see in the dialog). Asks the server module about the account, then each
 * project; then one transaction checks the list again and deletes all of it.
 */
export async function deleteAccount(d: DeletionDeps, user: User, projects: number[]): Promise<{ projects: number }> {
  const want = new Set(projects);
  const sameList = (owned: Project[]) => owned.length === want.size && owned.every((p) => want.has(p.id));
  const owned = d.db.ownedProjects(user.id);
  if (!sameList(owned)) throw new DeletionRefused(CHANGED);
  const who: ModuleUser = { id: user.id, login: user.login };
  await ask(d.module, "mayDeleteUser", d.module?.mayDeleteUser && (() => d.module!.mayDeleteUser!(who)));
  let cancelled: Map<Project, Run[]>;
  try {
    for (const p of owned) await ask(d.module, "mayDeleteProject", d.module?.mayDeleteProject && (() => d.module!.mayDeleteProject!(moduleProject(d.db, p))));
    cancelled = d.db.atomically(() => {
      // A project added while the module was asked: nothing goes, the person checks the list again.
      const now = d.db.ownedProjects(user.id);
      if (!sameList(now)) throw new DeletionRefused(CHANGED);
      const cancelled = markAll(d, now);
      if (d.db.deleteUser(user.id) && d.module?.userDeleted) d.db.addDeletionWork("user", user.id, JSON.stringify(who), "userDeleted");
      return cancelled;
    });
  } catch (err) {
    // `mayDeleteUser` said yes, but nothing was deleted: the module lets go of what it held for the deletion.
    await Promise.resolve(d.module?.userNotDeleted?.(who)).catch((e: unknown) => logError(`${d.module?.name} userNotDeleted`, e));
    throw err;
  }
  info({ message: "account deleted", user: user.id, projects: owned.length });
  afterCommit(d, cancelled);
  return { projects: owned.length };
}

/** Removes every deleted project whose jobs ended and whose sandboxes are gone; its folders go with the deletion work. */
export async function purgeDeleted(d: Pick<DeletionDeps, "db" | "config"> & Partial<DeletionDeps>, at = Date.now()): Promise<number[]> {
  const purged: number[] = [];
  for (const p of d.db.deletedProjects()) {
    const age = at - Date.parse(p.deleted ?? "");
    const left = d.db.purgeBlockers(p.id);
    if (left.jobs) continue;
    if (left.sandboxes && !(age >= SANDBOX_GIVE_UP_MS)) continue;
    if ((left.billing || left.github) && !(age >= GIVE_UP_MS)) continue;
    // A job end the module has not taken yet stays as deletion work until it has (`deliverJobEnd`).
    const gone = d.db.purgeProject(p.id, (jobs: Job[]) => d.module?.jobEnded ? jobs.map((j) => ({ job: j.id, payload: JSON.stringify(jobEndEvent(d, j, p)) })) : []);
    if (!gone) continue;
    if (gone.sandboxes.length) {
      console.warn(JSON.stringify({ level: "warn", message: "deleted project's sandboxes were never removed; remove them at the provider by hand", project: p.id, sandboxes: gone.sandboxes }));
    }
    info({ message: "deleted project removed", project: p.id, runs: gone.runs, releases: gone.releases });
    purged.push(p.id);
  }
  d.db.releaseIdHolders();
  await runDeletionWork(d, at);
  return purged;
}

/**
 * Removes `DATA_DIR/<dir>` (`dir` is `runs/12`, `releases/3` or `projects/4`). Every folder on the way must be a real
 * folder inside DATA_DIR, so a symlink cannot send the removal elsewhere; a symlink at the end is removed itself.
 */
export function removeUnderDataDir(dataDir: string, dir: string): void {
  const [kind = "", id = "", ...rest] = dir.split("/");
  if (rest.length || !["runs", "releases", "projects"].includes(kind) || !/^\d+$/.test(id)) throw new Error(`not a deletable folder: ${dir}`);
  let root: string;
  try {
    root = realpathSync(dataDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  const parent = join(root, kind);
  let stat;
  try {
    stat = lstatSync(parent);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink() || !realpathSync(parent).startsWith(root + sep)) {
    throw new Error(`DATA_DIR/${kind} is not a folder inside DATA_DIR; ${dir} was not removed`);
  }
  // `rmSync` removes a symlink itself, never what it points to, and does not follow links inside the folder.
  rmSync(join(parent, id), { recursive: true, force: true });
}

/** Tells the server module a job ended that a purge removed before it heard; under the same lock as jobs.ts `ended`. */
async function deliverJobEnd(module: ServerModule, w: DeletionWork, db: Db): Promise<void> {
  await oneJobEndAtATime(w.target, async () => {
    // The orchestrator's own retry may have told it meanwhile (jobs.ts forgetJobEnd).
    if (!db.deletionWork("job_end").some((x) => x.id === w.id)) return;
    const { event, legacyReadyMs } = JSON.parse(w.payload) as { event: ModuleJobEnd; legacyReadyMs?: number };
    if (legacyReadyMs !== undefined) await module.sandboxReady?.(w.target, legacyReadyMs);
    await module.jobEnded?.(event);
    db.deletionDone(w);
  });
}

/**
 * One try of every piece of deletion work; what fails stays for the next minute. Work a module hook owes waits while
 * the running server has no module with that hook (a start without it): it is never marked done without the hook.
 */
export async function runDeletionWork(d: Pick<DeletionDeps, "db" | "config"> & Partial<DeletionDeps>, at = Date.now()): Promise<void> {
  for (const w of d.db.deletionWork()) {
    if (w.hook && !d.module?.[w.hook]) continue;
    try {
      switch (w.kind) {
        case "files":
          // Not while the project's rows are there: a running job may still write its folder.
          if (d.db.projectRowsLeft(w.target)) continue;
          removeUnderDataDir(d.config.dataDir, w.payload);
          break;
        case "project":
          await d.module!.projectDeleted!(JSON.parse(w.payload) as ModuleProject);
          break;
        case "user":
          await d.module!.userDeleted!(JSON.parse(w.payload) as ModuleUser);
          break;
        case "job_end":
          await deliverJobEnd(d.module!, w, d.db);
          continue;
        case "wait_check": {
          if (!d.github || !d.githubReady?.()) continue;
          const c = JSON.parse(w.payload) as { installation: number; repo: string; check: number };
          await d.github().updateCheck(c.installation, c.repo, c.check, { status: "completed", conclusion: "cancelled", title: "Test cancelled", summary: DELETED_REASON });
          break;
        }
      }
      d.db.deletionDone(w);
    } catch (err) {
      d.db.deletionFailed(w, errText(err));
      // Ids only; the work stays and is tried again.
      console.error(JSON.stringify({ level: "error", at: `deletion work ${w.kind}`, target: w.target, tries: w.tries + 1, since: w.created, ageMs: at - Date.parse(w.created), message: errText(err) }));
    }
  }
}

export function startDeletionSweep(d: DeletionDeps): void {
  const waiting = d.db.deletionWork().filter((w) => w.hook && !d.module?.[w.hook]);
  if (waiting.length) {
    // Ids only. The work stays until a server with that module runs again.
    console.warn(JSON.stringify({ level: "warn", message: "deletion work waits for a server module hook this server does not have", hooks: [...new Set(waiting.map((w) => w.hook))], count: waiting.length }));
  }
  const tick = () => void purgeDeleted(d).catch((err: unknown) => logError("purge deleted", err));
  tick();
  setInterval(tick, 60_000).unref();
}
