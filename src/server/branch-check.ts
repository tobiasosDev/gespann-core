import type { Db, Project, Run } from "./db.ts";
import type { Github } from "./github.ts";
import { GithubError } from "./github.ts";

/** The run is a quick check of a GitHub branch. */
export const isBranchCheck = (p: Pick<Project, "source">, run: Pick<Run, "branch">): boolean => !p.source && !!run.branch;

/** No pull request behind the run: a lite run or a quick check. GitHub gets no check and no comment. */
export const withoutPullRequest = (p: Pick<Project, "source">, run: Pick<Run, "branch">): boolean => !!p.source || !!run.branch;

export class BranchCheckError extends Error {}

/** What a quick check tests: two commits, fixed when it is asked for. */
export interface BranchTarget {
  branch: string;
  baseRef: string;
  head: string;
  /** Where the branch left its base. The branch is tested alone, so only its own changes are judged. */
  base: string;
}

/** A name git accepts for a branch; GitHub gets it in a URL path. */
function branchName(value: unknown, what: string): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 250 || /[\u0000-\u0020\u007f~^:?*[\\]|\.\.|@\{|\/\/|^[-/.]|[/.]$|\.lock$/.test(name)) throw new BranchCheckError(`${what}: give the name of a branch on GitHub`);
  return name;
}

/** Reads the branch's pushed tip and the commit it left its base at. */
export async function readBranchTarget(gh: Pick<Github, "branchTip" | "mergeBase">, p: Pick<Project, "installation_id" | "repo" | "default_branch">, input: { branch?: unknown; base?: unknown }): Promise<BranchTarget> {
  const branch = branchName(input.branch, "branch");
  const baseRef = input.base === undefined ? p.default_branch : branchName(input.base, "base");
  if (branch === baseRef) throw new BranchCheckError(`branch and base are both ${branch}: give the branch that holds your change`);
  const tip = async (name: string) => {
    try {
      return await gh.branchTip(p.installation_id, p.repo, name);
    } catch (err) {
      if (err instanceof GithubError && err.status === 404) throw new BranchCheckError(`${p.repo} has no branch ${name} on GitHub: push it first`);
      throw new BranchCheckError(`GitHub did not return ${name}: ${(err as Error).message.slice(0, 200)}. Try again.`);
    }
  };
  const [head, target] = await Promise.all([tip(branch), tip(baseRef)]);
  let compared: { base: string; ahead: number };
  try {
    compared = await gh.mergeBase(p.installation_id, p.repo, target, head);
  } catch (err) {
    throw new BranchCheckError(`GitHub did not compare ${branch} with ${baseRef}: ${(err as Error).message.slice(0, 200)}. Try again.`);
  }
  if (!compared.ahead) throw new BranchCheckError(`${branch} has no pushed commits that ${baseRef} lacks: commit and push first`);
  return { branch, baseRef, head, base: compared.base };
}

/** Queues the check, or joins the one that already tests this commit. A newer commit replaces an older check of the branch. */
export function queueBranchCheck(db: Db, p: Project, t: BranchTarget, title: string, summary: string, token: string): { run: Run; joined: boolean } {
  return db.queueRun({ project_id: p.id, title, summary, head: t.head, base: t.base, base_ref: t.baseRef, token, branch: t.branch });
}
