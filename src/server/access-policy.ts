import { isDeepStrictEqual } from "node:util";
import { parseRecipe, type Access } from "../verify/recipe.ts";
import { accessUses, proxyMode, type AccessPolicy } from "../verify/access.ts";
import type { Db, Project, Run } from "./db.ts";
import { GithubError, type Github } from "./github.ts";
import { localPolicySource } from "./local.ts";

const POLICY_FILE = ".gespann/verify.yml";

/** Where a run's access list comes from, in this order (docs/access.md#which-policy-a-run-uses). */
export type PolicyOrigin = "approved-head" | "default-branch" | "saved" | "none";

/** A PR head whose access list a manager approved for exactly that commit, and who. */
export interface HeadApproval {
  by: string;
}

/**
 * The approved list or the changed files could not be read now (GitHub or the local repository did not
 * answer). Not the same as a decision that grants nothing: the worker waits for an answer, then runs without
 * keys and marks what that withheld (docs/access.md#when-the-server-does-not-answer).
 */
export class PolicyUnavailable extends Error {}

const read = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (err) {
    throw new PolicyUnavailable(`${what}: ${err instanceof Error ? err.message : String(err)}`);
  }
};

/**
 * Whether this person may change which stored keys runs get and where they go: the project's manager role,
 * the same role every other project setting needs. Until project roles exist, the manager is the project's
 * owner (the person who added it); with them this is `permits(db.projectRole(userId, p), "manage")`.
 * Unknown people (no gespann account) never are.
 */
export function managesAccess(_db: Pick<Db, "user">, p: Pick<Project, "owner_id">, userId: number | undefined): boolean {
  return userId !== undefined && p.owner_id === userId;
}

/**
 * The key policy of one run. The first that exists wins: the PR head's committed recipe when a manager
 * approved that exact head, the default branch's committed `.gespann/verify.yml`, the approved saved list
 * (`access_recipe`). Never the PR's own tree and never a list setup or a repair only proposed. The source
 * that decides must be read; the PR head is read only to explain a difference and may fail.
 *
 * Every input is the server's own: the project and run as it recorded them, the head approval, the stored key
 * names, and the changed files between the target commit the server recorded when it queued the run
 * (`access_base`) and the head, as GitHub or the local repository computes them. Nothing the worker or the
 * sandbox reports, in particular not the target commit the worker merged onto (`run.base`). A run queued by an
 * older server has no recorded target: the target branch's tip is read once and recorded (`pin`). `setupUrl`: the
 * project's Setup page, where a manager approves a list. Throws PolicyUnavailable when a source did not answer.
 */
export async function projectAccessPolicy(
  p: Project, run: Run, stored: string[], head: HeadApproval | null, github: () => Github, liteRoot: string, who: (userId: number) => string | undefined,
  pin: (target: string) => string = (target) => target, setupUrl = "the project's Setup page",
): Promise<{ pr: AccessPolicy; base: AccessPolicy }> {
  const empty = (instruction: string, source: string) => ({ access: [], uses: [], grant: [], instruction, source });
  if (run.fork) {
    const fork = empty("A PR from a fork never receives the project's keys.", "none: a pull request from a fork never receives the project's keys");
    return { pr: fork, base: fork };
  }
  try {
    const source = p.source ? await localPolicySource(liteRoot, p.source, run.base_ref, run.access_base, run.head, pin) : githubPolicySource(github(), p, run, pin);
    let headAccess = head ? accessOf(await read("the approved commit's recipe", () => source.recipe(run.head))) : null;
    let origin: PolicyOrigin;
    let access: Access[];
    if (head && headAccess) {
      origin = "approved-head";
      access = headAccess;
    } else {
      const committed = await read("the default branch's recipe", () => source.recipe());
      origin = committed !== null ? "default-branch" : p.access_recipe ? "saved" : "none";
      access = (committed !== null ? parseRecipe(committed).access : accessOf(p.access_recipe)) ?? [];
      // Advice only: what the PR proposes. Unreadable, it explains nothing and changes nothing.
      if (!head) headAccess = accessOf(await source.recipe(run.head).catch(() => null));
    }
    const label = sourceLabel(p, run, origin, head, who);
    const instruction = instructionFor(p, run, origin, access, headAccess, label, setupUrl);
    const keys = Object.fromEntries(stored.map((name) => [name, "stored"]));
    const changed = access.some((a) => keys[a.name]) ? await read("the pull request's changed files", () => source.changed()) : [];
    return { pr: plan(access, keys, changed, instruction, label), base: plan(access, keys, [], instruction, label) };
  } catch (err) {
    if (err instanceof PolicyUnavailable) throw err;
    // A source that answered with something unusable (an unreadable committed recipe, a misplaced Lite
    // repository): a decision that grants nothing until it is fixed, and the run says so.
    const unavailable = {
      ...empty("Check that gespann can read the repository, then rerun.", "none: the approved access list could not be read"),
      notice: "The approved access policy or changed files could not be read. This run receives no project keys. Check the approved recipe and repository access, then rerun.",
    };
    return { pr: unavailable, base: unavailable };
  }
}

/** Which access list applied, as the run log says it (docs/access.md#what-a-run-says). */
export function sourceLabel(p: Project, run: Pick<Run, "head">, origin: PolicyOrigin, head: HeadApproval | null, who: (userId: number) => string | undefined): string {
  const by = p.access_by !== null ? who(p.access_by) : undefined;
  const person = by ? `@${by}` : "a project manager";
  switch (origin) {
    case "approved-head":
      return `the access list committed in this pull request at ${run.head.slice(0, 7)}, approved for this commit by @${head?.by ?? "a project manager"}`;
    case "default-branch":
      return `the access list in .gespann/verify.yml on ${p.default_branch}`;
    case "none":
      return accessPending(p)
        ? "none: the key list is waiting for approval, so this run gets no project keys"
        : "none: no access list is approved for this project yet, so this run gets no project keys";
    case "saved":
      return savedLabel(p, person);
  }
}

function savedLabel(p: Project, person: string): string {
  switch (p.access_origin) {
    case "manager":
      return `the access list ${person} approved on the Setup page`;
    case "first-setup":
      return `the access list of a setup ${person} started, approved by them`;
    case "carried-repair":
      return "the access list carried over at the upgrade, not reviewed (it applied before the upgrade too; a repair on a pull request last wrote it)";
    default:
      return "the access list carried over at the upgrade, not reviewed (it applied before the upgrade too)";
  }
}

/**
 * The next step when the run's recipe asks for other access than the policy grants (run.ts shows it then).
 * It names where the policy came from and the one change that applies the new list.
 */
function instructionFor(p: Project, run: Run, origin: PolicyOrigin, access: Access[], headAccess: Access[] | null, label: string, setupUrl: string): string {
  const branch = p.default_branch;
  if (origin === "approved-head") return "This commit's approved access list applies: its code receives the keys that list grants, and where it sends them is not limited. To change it, update the PR and have a project manager approve its new head.";
  const uses = `This run uses ${label}.`;
  // The PR's committed recipe proposes the change: a manager can approve that exact commit.
  if (headAccess && !isDeepStrictEqual(headAccess, access)) {
    if (p.source) return `${uses} Review and merge the access change into the local default branch, then rerun.`;
    return `${uses} A project manager who read this commit can comment /gespann test ${run.head} with access on the PR, which hands this commit's code the keys its list grants, then rerun it; or merge the change into ${branch}.`;
  }
  // No committed change: the run's recipe is the saved one, which setup or a repair proposed.
  if (origin === "default-branch") return `${uses} The saved recipe's list does not apply; change the list there.`;
  if (accessPending(p) && origin === "none") return `${uses} The key list is waiting for approval: a project manager approves it on the Setup page (${setupUrl}, Outside services), then reruns.`;
  if (accessPending(p)) return `${uses} The saved recipe proposes another list: a project manager approves it on the Setup page (${setupUrl}, Outside services), then reruns.`;
  if (origin === "saved" && p.access_origin?.startsWith("carried")) return `${uses} A project manager reviews and confirms it on the Setup page (Outside services), or commits .gespann/verify.yml with access to ${branch}.`;
  return `${uses} Commit .gespann/verify.yml with access to ${branch}, or have a project manager approve the saved recipe's list on the Setup page.`;
}

const accessOf = (recipe: string | null): Access[] | null => {
  if (!recipe) return null;
  try {
    return parseRecipe(recipe).access;
  } catch {
    return null;
  }
};

/** The saved recipe's access list as setup or a repair left it: the proposal. */
export const savedAccess = (p: Pick<Project, "recipe">) => accessOf(p.recipe);
/** The approved saved access list; empty when none is. */
export const approvedSaved = (p: Pick<Project, "access_recipe">) => accessOf(p.access_recipe) ?? [];
/** The saved recipe proposes other services or rules than the approved list: the Setup page asks a manager. */
export const accessPending = (p: Pick<Project, "recipe" | "access_recipe">) => {
  const saved = savedAccess(p);
  return !!saved && !isDeepStrictEqual(saved, approvedSaved(p));
};

function plan(access: Access[], keys: Record<string, string>, changed: string[], instruction: string, source: string): AccessPolicy {
  const uses = accessUses(access, keys, changed);
  const grant = access.filter((a, i) => a.proxy
    ? a.proxy.budget > 0 && proxyMode(a, uses[i]!, keys, false) !== "none"
    : uses[i]!.real).map((a) => a.name);
  return { access, uses, grant, instruction, source };
}

function githubPolicySource(gh: Github, p: Project, run: Run, pin: (target: string) => string) {
  const get = <T>(path: string) => gh.asInstallation<T>(p.installation_id, "GET", `/repositories/${p.repo_id}/${path}`);
  /** The target commit the server recorded for this run; for a run an older server queued, the branch's tip now, recorded once. */
  const target = async () => run.access_base ?? pin((await get<{ object: { sha: string } }>(`git/ref/heads/${encodeURIComponent(run.base_ref)}`)).object.sha);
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
      // The server's own target commit, never the one the worker merged onto (`run.base`). The comparison of two
      // fixed commits stays the same when the target branch moves on during the run.
      const diff = await get<Comparison>(`compare/${await target()}...${run.head}?per_page=1`);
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
