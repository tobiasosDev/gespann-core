import { logTimings } from "./timings.ts";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { Db, Project, Run } from "./db.ts";

/**
 * gespann lite (docs/lite.md): projects are git repositories on this machine. Every git call goes
 * through execFile with an argument list, so no path or branch name ever reaches a shell.
 */

const run = promisify(execFile);

/** A message the calling agent can act on (wrong path, unknown branch, nothing committed). */
export class LiteError extends Error {}

/**
 * The repository is mounted read-only and owned by the host's user: git must neither lock nor refuse it.
 * No fsmonitor: a repository's config must not start a program in this container.
 */
async function git(dir: string, args: string[], signal?: AbortSignal): Promise<string> {
  const { stdout } = await run("git", ["-c", "safe.directory=*", "-c", "core.fsmonitor=false", "-C", dir, ...args], {
    signal,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.replace(/\n$/, "");
}

/** git's answer, or null when git exits non-zero (a ref that does not exist, no repository). */
async function gitOr(dir: string, args: string[], signal?: AbortSignal): Promise<string | null> {
  try {
    return await git(dir, args, signal);
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

const under = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

function resolveOnDisk(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** A linked worktree's pointer survives a mount that leaves its Git metadata behind. */
function worktreeMountError(root: string, path: string): void {
  const read = (file: string) => {
    try {
      return readFileSync(file, "utf8").trim();
    } catch {
      return "";
    }
  };
  for (let dir = path; under(root, dir); dir = dirname(dir)) {
    const marker = join(dir, ".git");
    const stat = statSync(marker, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) return;
    const pointer = stat && /^gitdir: (.+)$/.exec(read(marker))?.[1];
    if (pointer) {
      const gitdir = resolveOnDisk(resolve(dir, pointer));
      const common = resolveOnDisk(resolve(gitdir, read(join(gitdir, "commondir"))));
      if (!under(root, gitdir) || !under(root, common)) {
        throw new LiteError(`${dir} uses Git metadata outside ${root} (${common}); restart gespann lite with --root set to a folder containing both the repository and the worktree`);
      }
      return;
    }
    if (dirname(dir) === dir) return;
  }
}

async function branchSha(dir: string, branch: string, signal?: AbortSignal): Promise<string | null> {
  const ref = `refs/heads/${branch}`;
  // --branch also accepts checkout shortcuts such as @{-1}. Require the literal name.
  if ((await gitOr(dir, ["check-ref-format", "--branch", branch], signal)) !== branch) return null;
  return gitOr(dir, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], signal);
}

/** What a verify call tests, read from the repository at the time of the call. */
export interface Target {
  /** The repository's top-level folder, symlinks resolved. */
  source: string;
  branch: string;
  head: string;
  baseRef: string;
  base: string;
  /** The branch checked out in the work tree, null when HEAD is detached. */
  checkedOut: string | null;
  /** Changed and untracked files in the work tree: they are not tested, only commits are. */
  uncommitted: number;
}

/** The repository at `path` (absolute, under `root`) and the branch and base it should test. */
export async function readTarget(root: string, input: { path?: unknown; branch?: unknown; base?: unknown }): Promise<Target> {
  const path = typeof input.path === "string" ? input.path.trim() : "";
  if (!path || !isAbsolute(path)) throw new LiteError("path: give the absolute path of the git repository on this machine");
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    throw new LiteError(`path ${path} does not exist on this machine${root !== "/" ? ` (gespann lite sees only ${root})` : ""}`);
  }
  const realRoot = resolveOnDisk(root);
  const top = await gitOr(real, ["rev-parse", "--show-toplevel"]);
  if (!top) {
    worktreeMountError(realRoot, real);
    throw new LiteError(`${path} is not inside a git repository`);
  }
  const source = realpathSync(top);
  if (!under(realRoot, source)) throw new LiteError(`${source} is outside ${root}, the folder gespann lite may read; restart it with gespann lite start --root <folder>`);
  worktreeMountError(realRoot, source);

  const headRef = await gitOr(source, ["symbolic-ref", "--quiet", "HEAD"]);
  const checkedOut = headRef?.startsWith("refs/heads/") ? headRef.slice("refs/heads/".length) : null;
  const branch = typeof input.branch === "string" ? input.branch : checkedOut;
  if (branch === null) throw new LiteError("HEAD is detached: give the branch to test");
  const head = await branchSha(source, branch);
  if (!head) throw new LiteError(`${source} has no local branch ${JSON.stringify(branch)}; commit your change on a branch and give its name`);

  const baseRef = typeof input.base === "string" ? input.base : await defaultBase(source);
  const base = await branchSha(source, baseRef);
  if (!base) throw new LiteError(`${source} has no local branch ${JSON.stringify(baseRef)} to test against; give base (the branch your change goes into)`);
  if (baseRef === branch) throw new LiteError(`branch and base are both ${branch}: give the branch that holds your change`);
  const ahead = Number(await git(source, ["rev-list", "--count", `${base}..${head}`]));
  if (!ahead) throw new LiteError(`${branch} has no commits that ${baseRef} lacks: commit your change on ${branch} first (only commits are tested)`);

  const status = await gitOr(source, ["status", "--porcelain"]);
  const uncommitted = status ? status.split("\n").filter(Boolean).length : 0;
  return { source, branch, head, baseRef, base, checkedOut, uncommitted };
}

/** `origin/HEAD`'s branch, else main, else master: the branch a change usually goes into. */
async function defaultBase(dir: string, signal?: AbortSignal): Promise<string> {
  const remote = await gitOr(dir, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], signal);
  const name = remote?.replace(/^origin\//, "");
  if (name && (await branchSha(dir, name, signal))) return name;
  if (await branchSha(dir, "main", signal)) return "main";
  if (await branchSha(dir, "master", signal)) return "master";
  return name ?? "main";
}

/** The run's title: the summary's first line, as a PR title is. */
export const titleOf = (summary: string) => (summary.split("\n").find((l) => l.trim()) ?? "").trim().slice(0, 300);

/** The PR text a lite run's tester reads: the summary stands in for the PR description. */
export const liteContext = (run: Pick<Run, "title" | "summary">) => `# ${run.title ?? ""}\n\n${run.summary ?? ""}\n`;

/** The lite project of this repository, created on its first verify call. */
export function liteProject(db: Db, ownerId: number, t: Pick<Target, "source" | "baseRef">): Project {
  const found = db.projectBySource(t.source);
  if (found) return found;
  const id = db.createLiteProject({ owner_id: ownerId, source: t.source, name: basename(t.source), default_branch: t.baseRef });
  return db.project(id) as Project;
}

/**
 * Queues a run of the branch tip merged onto its base, like a push to a pull request: a call for a
 * head that is already queued or running joins that run, otherwise the branch's older runs are
 * superseded. The branch number and run are chosen in the same database transaction.
 */
export function queueLite(db: Db, p: Project, t: Pick<Target, "branch" | "head" | "base" | "baseRef">, summary: string): { run: Run; joined: boolean } {
  const { run, joined, superseded } = db.queueRun({ project_id: p.id, title: titleOf(summary), summary, head: t.head, base: t.base, base_ref: t.baseRef, token: randomBytes(16).toString("hex"), branch: t.branch });
  for (const old of superseded) if (!old.started) logTimings(db, old.id);
  return { run, joined };
}

/** The branch and base of an earlier lite run, as they are in the repository now. */
export async function rereadTarget(p: Project, run: Run): Promise<Pick<Target, "branch" | "head" | "base" | "baseRef">> {
  if (!p.source || !run.branch) throw new LiteError(`run ${run.id} is not a run of a local branch`);
  const head = await branchSha(p.source, run.branch);
  if (!head) throw new LiteError(`${p.source} has no branch ${JSON.stringify(run.branch)} any more; call verify with the branch to test`);
  const base = await branchSha(p.source, run.base_ref);
  if (!base) throw new LiteError(`${p.source} has no branch ${JSON.stringify(run.base_ref)} any more; call verify with base set`);
  return { branch: run.branch, head, base, baseRef: run.base_ref };
}

/**
 * Every local branch of the repository as one git bundle under `dataDir`, for the orchestrator to
 * fetch into the sandbox. Written under a temporary name and renamed, so a reader never sees half a file.
 */
export async function writeBundle(dataDir: string, root: string, p: Project): Promise<string> {
  if (!p.source) throw new LiteError(`project ${p.id} is not a local repository`);
  // Checked again: the folder may have been replaced by a link out of the root since verify saw it.
  let real: string;
  try {
    real = realpathSync(p.source);
  } catch {
    throw new LiteError(`${p.source} no longer exists on this machine`);
  }
  if (!under(realpathSync(root), real)) throw new LiteError(`${p.source} now points outside ${root}`);
  const file = join(dataDir, "projects", String(p.id), "source.bundle");
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    // The resolved path, not the saved one: a link swapped in after the check is not followed.
    await git(real, ["bundle", "create", tmp, "--branches"]);
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    const e = err as Error & { stderr?: string };
    throw new Error(`git bundle create failed for ${p.source}: ${(e.stderr || e.message).trim().slice(0, 500)}`);
  }
  return file;
}

/**
 * Read committed objects on the trusted host, independently of the sandbox's checkout. `recipe()` reads the
 * local default branch (the branch `origin/HEAD` names, otherwise `main` or `master`), `recipe(sha)` one commit.
 * `base` is the target commit the server recorded when it queued the run; without one (an older server queued
 * it), the target branch's tip on this host now, recorded once through `pin`.
 */
export async function localPolicySource(root: string, source: string, baseRef: string, base: string | null, head: string, pin: (target: string) => string = (t) => t, signal?: AbortSignal) {
  const dir = realpathSync(source);
  if (!under(realpathSync(root), dir)) throw new LiteError("Repository outside the lite root");
  worktreeMountError(realpathSync(root), dir);
  const remote = await gitOr(dir, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], signal);
  const branch = remote?.replace(/^refs\/remotes\/origin\//, "") ?? await defaultBase(dir, signal);
  const tip = await branchSha(dir, branch, signal);
  return {
    async recipe(ref?: string) {
      const commit = ref ?? tip;
      if (!commit) return null;
      const path = ".gespann/verify.yml";
      if (!await git(dir, ["ls-tree", commit, "--", path], signal)) return null;
      return git(dir, ["cat-file", "blob", `${commit}:${path}`], signal);
    },
    // Never the commit the worker merged onto, which a sandbox could have chosen. The diff of two fixed commits
    // stays the same when the target branch moves on during the run.
    async changed() {
      const target = base ?? await branchSha(dir, baseRef, signal).then((sha) => {
        if (!sha) throw new LiteError(`No branch ${baseRef} in the repository`);
        return pin(sha);
      });
      return (await git(dir, ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", `${target}...${head}`, "--"], signal)).split("\0").filter(Boolean);
    },
  };
}
