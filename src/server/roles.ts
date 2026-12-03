import type { Db, UserRepo } from "./db.ts";
import type { Github } from "./github.ts";

export type ProjectRole = "read" | "run" | "manage";

export function githubRole(permissions?: { admin?: boolean; push?: boolean }): ProjectRole | null {
  if (permissions?.admin === true) return "manage";
  if (permissions?.admin !== false || typeof permissions.push !== "boolean") return null;
  return permissions.push ? "run" : "read";
}

export function permits(role: ProjectRole | null, required: ProjectRole): boolean {
  return role === "manage" || role === required || (role === "run" && required === "read");
}

export const roleNeeded = {
  run: "GitHub write access is required to run tests or change release notes.",
  manage: "Only the project creator or a GitHub repository admin can change project settings.",
  add: "A GitHub repository admin must add this project.",
};

export const GRANT_CHECK_MESSAGE = "Could not check your GitHub access. Try again.";

export class GrantCheckError extends Error {
  constructor(cause?: unknown) {
    super(GRANT_CHECK_MESSAGE, { cause });
  }
}

export function collaboratorRole(permission: string): ProjectRole | null {
  switch (permission) {
    case "admin": return "manage";
    case "maintain":
    case "write": return "run";
    case "triage":
    case "read": return "read";
    case "none": return null;
    default: throw new GrantCheckError();
  }
}

/** Fill only missing roles. A normal sign-in replaces these grants along with the repository list. */
export function grantResolver(db: Db, github: () => Github) {
  const pending = new Map<string, Promise<void>>();
  async function check(userId: number, repo: UserRepo) {
    const user = db.user(userId);
    if (!user) throw new GrantCheckError();
    let permission;
    try {
      const gh = github();
      const signal = AbortSignal.timeout(5_000);
      // A renamed repository's old name may now belong to another repository.
      const current = await gh.asInstallation<{ id: number; full_name: string }>(repo.installation_id, "GET", `/repositories/${repo.repo_id}`, undefined, signal);
      if (current.id !== repo.repo_id) throw new GrantCheckError();
      const grant = await gh.collaboratorPermission(repo.installation_id, current.full_name, user.login, signal);
      if (grant.user?.id !== user.github_id) throw new GrantCheckError();
      permission = grant.permission;
    } catch (err) {
      throw new GrantCheckError(err);
    }
    db.cacheGrant(userId, repo, collaboratorRole(permission));
  }
  return async (userId: number, repoId: number) => {
    const repo = db.unknownGrant(userId, repoId);
    if (!repo) return;
    const key = `${userId}:${repo.repo_id}:${repo.installation_id}`;
    let lookup = pending.get(key);
    if (!lookup) {
      lookup = check(userId, repo).finally(() => pending.delete(key));
      pending.set(key, lookup);
    }
    await lookup;
  };
}
