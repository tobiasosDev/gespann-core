import type { Db } from "./db.ts";
import { type Github, GithubError } from "./github.ts";

/** A signed event may arrive late. Removal applies only to that installation; a reconnect reads GitHub. */
export async function installationEvent(db: Db, github: () => Github, event: string | undefined, payload: Record<string, unknown>): Promise<void> {
  const installation = (payload.installation as { id?: number } | undefined)?.id;

  const { action } = payload;
  type Repo = { id: number; full_name?: string };
  const repo = payload.repository as Repo | undefined;
  const member = (payload.member as { id?: number } | undefined)?.id;
  if (event === "member" && action === "removed" && member && repo?.id) db.removeMember(member, { repoId: repo.id, installation });
  if ((event === "membership" && action === "removed") || (event === "organization" && action === "member_removed")) {
    const userId = event === "membership" ? member : (payload.membership as { user?: { id?: number } } | undefined)?.user?.id;
    const account = (payload.organization as { login?: string } | undefined)?.login;
    if (userId && event === "membership" && repo?.id) db.removeMember(userId, { repoId: repo.id, installation });
    else if (userId && (installation || account)) db.removeMember(userId, installation ? { installation } : { account });
  }
  if (event === "repository" && action === "privatized" && repo?.id) db.privatizeRepo(repo.id);
  if (!installation) return;
  if (event === "installation" && (action === "deleted" || action === "suspend")) {
    db.disconnectInstallation(installation, null);
    return;
  }
  if (event === "installation_repositories") {
    for (const removed of (payload.repositories_removed as Repo[] | undefined) ?? []) db.disconnectInstallation(installation, removed.id);
  }
  if (event === "repository" && repo && (action === "deleted" || action === "transferred")) db.disconnectInstallation(installation, repo.id);

  let candidates: Repo[] = [];
  if (event === "installation" && (action === "created" || action === "unsuspend")) {
    candidates = (payload.repositories as Repo[] | undefined) ?? await github().installationRepos(installation);
  } else if (event === "installation_repositories") candidates = (payload.repositories_added as Repo[] | undefined) ?? [];
  else if ((event === "repository" || event === "pull_request" || event === "issue_comment") && repo?.full_name && action !== "deleted") candidates = [repo];

  for (const candidate of candidates) {
    const project = db.projectByRepoId(candidate.id);
    if (!project || !candidate.full_name || (project.installation_id === installation && project.repo === candidate.full_name && event !== "repository")) continue;
    const revision = db.setting("access_revision");
    const fresh = await github().projectRepository(candidate.full_name, candidate.id).catch((error: unknown) => {
      if (error instanceof GithubError && error.status === 404) return null;
      throw error;
    });
    if (fresh && revision === db.setting("access_revision")) db.reconcileRepo(fresh);
  }
}
