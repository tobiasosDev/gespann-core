import { isDeepStrictEqual } from "node:util";
import { parseRecipe, type Access } from "../verify/recipe.ts";
import { accessUses, proxyMode, type AccessPolicy } from "../verify/access.ts";
import type { Project, Run } from "./db.ts";
import { GithubError, type Github } from "./github.ts";
import { localPolicySource } from "./local.ts";

const POLICY_FILE = ".gespann/verify.yml";

/** Where a run's access list comes from, in this order (docs/access.md#which-policy-a-run-uses). */
export type PolicyOrigin = "approved-head" | "default-branch" | "saved" | "none";

/**
 * The key policy of one run. The first that exists wins: the PR head's committed recipe when the project
 * owner approved that exact head, the default branch's committed `.gespann/verify.yml`, the saved recipe's
 * list the owner approved (`access_recipe`: setup, the upgrade, or Setup → Approve). Never the PR's own tree
 * and never a list a repair wrote without approval.
 */
export async function projectAccessPolicy(
  p: Project, run: Run, stored: string[], approved: boolean, github: () => Github, liteRoot: string,
): Promise<{ pr: AccessPolicy; base: AccessPolicy }> {
  const empty = (instruction: string) => ({ access: [], uses: [], grant: [], instruction });
  if (run.fork) {
    const fork = empty("A PR from a fork never receives the project's keys.");
    return { pr: fork, base: fork };
  }
  try {
    const source = p.source ? await localPolicySource(liteRoot, p.source, run.base, run.head) : githubPolicySource(github(), p, run);
    const [committed, head] = await Promise.all([source.recipe(), source.recipe(run.head)]);
    const listOf = (recipe: string | null) => recipe === null ? null : parseRecipe(recipe).access;
    // A PR head whose recipe does not parse proposes nothing: its run fails validation on its own.
    const headAccess = accessOf(head);
    const origin: PolicyOrigin = approved && headAccess ? "approved-head" : committed !== null ? "default-branch" : p.access_recipe ? "saved" : "none";
    const access = (origin === "approved-head" ? headAccess : origin === "default-branch" ? listOf(committed) : origin === "saved" ? listOf(p.access_recipe) : null) ?? [];
    const instruction = instructionFor(p, run, origin, access, headAccess);
    const keys = Object.fromEntries(stored.map((name) => [name, "stored"]));
    const changed = access.some((a) => keys[a.name]) ? await source.changed() : [];
    return { pr: plan(access, keys, changed, instruction), base: plan(access, keys, [], instruction) };
  } catch {
    const unavailable = {
      ...empty("Check that gespann can read the repository, then rerun."),
      notice: "The approved access policy or changed files could not be read. This run receives no project keys. Check the approved recipe and repository access, then rerun.",
    };
    return { pr: unavailable, base: unavailable };
  }
}

/**
 * The next step when the run's recipe asks for other access than the policy grants (run.ts shows it then).
 * It names where the policy came from and the one change that applies the new list.
 */
function instructionFor(p: Project, run: Run, origin: PolicyOrigin, access: Access[], headAccess: Access[] | null): string {
  const branch = p.default_branch;
  if (origin === "approved-head") return "This commit's approved access list applies. To change it, update the PR and have the project owner approve its new head.";
  const uses = origin === "default-branch"
    ? `This run uses the access list in .gespann/verify.yml on ${branch}.`
    : origin === "saved" ? "This run uses the access list approved on the Setup page." : "No access list is approved for this project yet.";
  // The PR's committed recipe proposes the change: the owner can approve that exact commit.
  if (headAccess && !isDeepStrictEqual(headAccess, access)) {
    if (p.source) return `${uses} Review and merge the access change into the local default branch, then rerun.`;
    return `${uses} The project owner can comment /gespann test ${run.head} with access on the PR, then rerun this commit, or merge the change into ${branch}.`;
  }
  // No committed change: the run's recipe is the saved one, which setup or a repair wrote.
  if (origin === "default-branch") return `${uses} The saved recipe's list does not apply; change the list there.`;
  if (accessPending(p)) return `${uses} The saved recipe's access list is not approved yet: the project owner approves it on the Setup page (Outside services), then reruns.`;
  return `${uses} Commit .gespann/verify.yml with access to ${branch}, or approve the saved recipe's list on the Setup page.`;
}

const accessOf = (recipe: string | null): Access[] | null => {
  if (!recipe) return null;
  try {
    return parseRecipe(recipe).access;
  } catch {
    return null;
  }
};

/** The saved recipe's access list as setup or a repair left it. */
export const savedAccess = (p: Pick<Project, "recipe">) => accessOf(p.recipe);
/** The saved access list the owner approved; empty when none is. */
export const approvedSaved = (p: Pick<Project, "access_recipe">) => accessOf(p.access_recipe) ?? [];
/** The saved recipe lists other services or rules than the approved list: the Setup page asks the owner. */
export const accessPending = (p: Pick<Project, "recipe" | "access_recipe">) => {
  const saved = savedAccess(p);
  return !!saved && !isDeepStrictEqual(saved, approvedSaved(p));
};

function plan(access: Access[], keys: Record<string, string>, changed: string[], instruction: string): AccessPolicy {
  const uses = accessUses(access, keys, changed);
  const grant = access.filter((a, i) => a.proxy
    ? a.proxy.budget > 0 && proxyMode(a, uses[i]!, keys, false) !== "none"
    : uses[i]!.real).map((a) => a.name);
  return { access, uses, grant, instruction };
}

function githubPolicySource(gh: Github, p: Project, run: Run) {
  const get = <T>(path: string) => gh.asInstallation<T>(p.installation_id, "GET", `/repositories/${p.repo_id}/${path}`);
  return {
    async recipe(ref?: string) {
      // Without ref GitHub reads the repository's current default branch, including after a rename.
      try {
        const file = await get<{ type: string; content: string; encoding: string }>(`contents/${POLICY_FILE}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`);
        if (file.type !== "file" || file.encoding !== "base64") throw new Error("Unreadable recipe");
        return Buffer.from(file.content, "base64").toString("utf8");
      } catch (err) {
        if (err instanceof GithubError && err.status === 404) return null;
        throw err;
      }
    },
    async changed() {
      type Comparison = { files: { filename: string; previous_filename?: string }[]; merge_base_commit: { sha: string } };
      // `run.base` is the target branch's commit the worker merged the PR onto, never a value the PR chooses.
      // The comparison of two fixed commits stays the same when the target branch moves on during the run.
      const diff = await get<Comparison>(`compare/${run.base}...${run.head}?per_page=1`);
      if (diff.files.length < 300) return diff.files.flatMap((f) => f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]);
      // The comparison caps its file list at 300. Compare immutable trees for larger PRs.
      type Entry = { path: string; type: string; sha: string; mode: string };
      const root = async (commit: string) => (await get<{ tree: { sha: string } }>(`git/commits/${commit}`)).tree.sha;
      const [base, head] = await Promise.all([root(diff.merge_base_commit.sha), root(run.head)]);
      const entries = async (sha?: string) => {
        if (!sha) return new Map<string, Entry>();
        const result = await get<{ truncated: boolean; tree: Entry[] }>(`git/trees/${sha}`);
        if (result.truncated) throw new Error("Incomplete directory listing");
        return new Map(result.tree.map((entry) => [entry.path, entry]));
      };
      const changed: string[] = [];
      const dirs: { prefix: string; base?: string; head?: string }[] = [{ prefix: "", base, head }];
      while (dirs.length) {
        const dir = dirs.pop()!;
        const [before, after] = await Promise.all([entries(dir.base), entries(dir.head)]);
        for (const name of new Set([...before.keys(), ...after.keys()])) {
          const old = before.get(name), next = after.get(name);
          if (old?.sha === next?.sha && old?.mode === next?.mode) continue;
          const path = dir.prefix + name;
          if ((old && old.type !== "tree") || (next && next.type !== "tree")) changed.push(path);
          if (old?.type === "tree" || next?.type === "tree") dirs.push({
            prefix: path + "/",
            base: old?.type === "tree" ? old.sha : undefined,
            head: next?.type === "tree" ? next.sha : undefined,
          });
        }
      }
      return changed;
    },
  };
}
