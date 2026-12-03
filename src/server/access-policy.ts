import { parseRecipe, type Access } from "../verify/recipe.ts";
import { accessUses, proxyMode, type AccessPolicy } from "../verify/access.ts";
import type { Project, Run } from "./db.ts";
import { GithubError, type Github } from "./github.ts";
import { localPolicySource } from "./local.ts";

const POLICY_FILE = ".gespann/verify.yml";

export async function projectAccessPolicy(
  p: Project, run: Run, stored: string[], approved: boolean, github: () => Github, liteRoot: string,
): Promise<{ pr: AccessPolicy; base: AccessPolicy }> {
  const instruction = approved
    ? "This commit’s approved access list applies. To change it, update the PR and approve its new head."
    : p.source
    ? "Review and merge the access change into the local default branch, then rerun."
    : `The project owner can comment /gespann test ${run.head} with access on the PR and rerun this commit.`;
  const empty = { access: [], uses: [], grant: [], instruction };
  if (run.fork) return { pr: empty, base: empty };
  try {
    const ref = approved ? run.head : undefined;
    const source = p.source ? await localPolicySource(liteRoot, p.source, ref, run.base_ref, run.base, run.head) : githubPolicySource(github(), p, ref, run);
    const recipe = await source.recipe();
    const access = recipe === null ? [] : parseRecipe(recipe).access;
    const keys = Object.fromEntries(stored.map((name) => [name, "stored"]));
    const changed = access.some((a) => keys[a.name]) ? await source.changed() : [];
    return { pr: plan(access, keys, changed, instruction), base: plan(access, keys, [], instruction) };
  } catch {
    const unavailable = { ...empty, notice: "The approved access policy or changed files could not be read. This run receives no project keys. Check the approved recipe and repository access, then rerun." };
    return { pr: unavailable, base: unavailable };
  }
}

function plan(access: Access[], keys: Record<string, string>, changed: string[], instruction: string): AccessPolicy {
  const uses = accessUses(access, keys, changed);
  const grant = access.filter((a, i) => a.proxy
    ? a.proxy.budget > 0 && proxyMode(a, uses[i]!, keys, false) !== "none"
    : uses[i]!.real).map((a) => a.name);
  return { access, uses, grant, instruction };
}

function githubPolicySource(gh: Github, p: Project, ref: string | undefined, run: Run) {
  const get = <T>(path: string) => gh.asInstallation<T>(p.installation_id, "GET", `/repositories/${p.repo_id}/${path}`);
  return {
    async recipe() {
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
      const branch = run.base_ref.split("/").map(encodeURIComponent).join("/");
      const [target, diff] = await Promise.all([
        get<{ object: { sha: string } }>(`git/ref/heads/${branch}`),
        get<Comparison>(`compare/${run.base}...${run.head}?per_page=1`),
      ]);
      if (target.object.sha !== run.base) throw new Error("Target branch changed");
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
