import { isDeepStrictEqual } from "node:util";
import { parseAccess, RecipeError, type Access } from "../verify/recipe.ts";
import { accessUses, proxyMode, type AccessPolicy } from "../verify/access.ts";
import type { Db, Project, Run } from "./db.ts";
import { GithubError, GithubRateLimited, type Github } from "./github.ts";
import { localPolicySource } from "./local.ts";

const POLICY_FILE = ".gespann/verify.yml";

/** Where a run's access list comes from, in this order (docs/access.md#which-policy-a-run-uses). */
export type PolicyOrigin = "approved-head" | "default-branch" | "saved" | "none";

/** A PR head whose access list a manager approved for exactly that commit, and who. */
export interface HeadApproval {
  by: string;
}

/** A source error never becomes an empty grant. Only these public reasons reach the verdict. */
export class PolicyUnavailable extends Error {
  readonly status: 403 | 429 | 503 | 504;
  constructor(status: 403 | 429 | 503 | 504, reason: string) {
    super(reason);
    this.status = status;
  }

  static from(err: unknown): PolicyUnavailable {
    if (err instanceof GithubRateLimited || (err instanceof GithubError && (err.rateLimited || err.status === 429))) return new PolicyUnavailable(429, "rate limit");
    if (err instanceof GithubError && [401, 403].includes(err.status)) return new PolicyUnavailable(403, "permission denied");
    if ((err instanceof GithubError && [408, 504].includes(err.status)) ||
      (err instanceof Error && ["TimeoutError", "AbortError"].includes(err.name))) return new PolicyUnavailable(504, "timeout");
    return new PolicyUnavailable(503, "repository unavailable");
  }
}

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
 * that decides must be readable. Proposed paths may explain missing coverage but cannot grant a key.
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
  pin: (target: string) => string = (target) => target, setupUrl = "the project's Setup page", signal?: AbortSignal,
): Promise<{ pr: AccessPolicy; base: AccessPolicy }> {
  try {
    const source = p.source ? await localPolicySource(liteRoot, p.source, run.base_ref, run.access_base, run.head, pin, signal) : githubPolicySource(github(), p, run, pin, signal);
    const headRecipe = await source.recipe(run.head);
    const headAccess = accessOf(headRecipe);
    let origin: PolicyOrigin;
    let deciding: string | null;
    if (head && headRecipe !== null) {
      origin = "approved-head";
      deciding = headRecipe;
    } else {
      const committed = await source.recipe();
      origin = committed !== null ? "default-branch" : p.access_recipe ? "saved" : "none";
      deciding = committed ?? p.access_recipe;
    }
    // A deciding list that cannot be read is a decision, not an outage: no key, and the run says what to correct.
    const read = readDeciding(deciding);
    const access = read.access;
    const unreadable = read.error === undefined ? undefined : unreadableReason(p, run, origin, read.error, !!headAccess?.length);
    const label = unreadable ? `none: ${unreadable.where} cannot be read, so this run gets no project keys` : sourceLabel(p, run, origin, head, who);
    const instruction = unreadable?.text ?? instructionFor(p, run, origin, access, headAccess, label, setupUrl);
    const keys = Object.fromEntries(stored.map((name) => [name, "stored"]));
    const requested = headAccess ?? savedAccess(p) ?? access;
    // Entries of the deciding list this server does not know grant nothing; a touched one is withheld.
    const relevant = [...access, ...read.ignored, ...(requested === access ? [] : requested)];
    const ignoredWhy = new Map(read.ignored.map((a) => [a.name, `Its entry in ${sourceFile(p, run, origin)} has something this gespann server does not know (${a.problem}), so this run gets no key for it. Update the gespann server, or remove that from the entry.`]));
    const changed = relevant.some((a) => keys[a.name]) ? await source.changed() : [];
    const pr = plan(access, keys, changed, instruction, label);
    const base = plan(access, keys, [], instruction, label);
    if (run.fork) {
      for (const policy of [pr, base]) {
        policy.grant = [];
        policy.uses = accessUses(access, {}, [], true);
        policy.instruction = "To test with project keys, use a reviewed branch in the project repository.";
        policy.source = "none: a pull request from a fork never receives the project's keys";
      }
    }
    // Proposed paths can explain a missing real test. Only approved paths above can grant a key.
    const withheld = accessUses(relevant, keys, changed).filter((u) => u.real && !pr.grant.includes(u.name));
    pr.withheld = [...new Map(withheld.map((u) => [u.name, { ...u, real: false, withheld: true, why: run.fork ? pr.instruction : ignoredWhy.get(u.name) ?? pr.instruction }])).values()];
    return { pr, base };
  } catch (err) {
    throw PolicyUnavailable.from(err);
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
    return `${uses} A project manager who read this commit can comment /gespann test ${run.head} with access on the PR to test it with the keys its list grants.`;
  }
  // No committed change: the run's recipe is the saved one, which setup or a repair proposed.
  if (origin === "default-branch") return `${uses} To use a different list, update .gespann/verify.yml on ${branch}.`;
  if (accessPending(p) && origin === "none") return `${uses} The key list is waiting for approval: a project manager approves it on the Setup page (${setupUrl}, Outside services), then reruns.`;
  if (accessPending(p)) return `${uses} The saved recipe proposes another list: a project manager approves it on the Setup page (${setupUrl}, Outside services), then reruns.`;
  if (origin === "saved" && p.access_origin?.startsWith("carried")) return `${uses} A project manager reviews and confirms it on the Setup page (Outside services).`;
  return `${uses} Commit .gespann/verify.yml with access to ${branch}.`;
}

const accessOf = (recipe: string | null): Access[] | null => {
  if (!recipe) return null;
  try {
    return parseAccess(recipe).access;
  } catch {
    return null;
  }
};

/** The deciding list; `error` when it cannot be read, which grants nothing. */
function readDeciding(recipe: string | null): { access: Access[]; ignored: (Access & { problem: string })[]; error?: string } {
  if (recipe === null) return { access: [], ignored: [] };
  try {
    return parseAccess(recipe);
  } catch (err) {
    if (!(err instanceof RecipeError)) throw err;
    // The first problem, on one line: a YAML error quotes the lines around it.
    const first = (err.problems[0] ?? "invalid").split("\n")[0]!.trim();
    return { access: [], ignored: [], error: first.length > 200 ? `${first.slice(0, 199)}…` : first };
  }
}

/** Where the deciding list lives, as the run names it. */
function sourceFile(p: Project, run: Pick<Run, "head">, origin: PolicyOrigin): string {
  if (origin === "approved-head") return `.gespann/verify.yml of this pull request at ${run.head.slice(0, 7)}`;
  if (origin === "default-branch") return `.gespann/verify.yml on ${p.default_branch}`;
  return "the access list approved on the Setup page";
}

/** Why a run gets no keys when its deciding list cannot be read, and the one change that fixes it. */
function unreadableReason(p: Project, run: Run, origin: PolicyOrigin, error: string, headHasList: boolean): { where: string; text: string } {
  const where = sourceFile(p, run, origin);
  const fix = origin === "approved-head"
    ? "Correct .gespann/verify.yml in this pull request, then a project manager approves its new head."
    : origin === "default-branch"
      ? `Correct .gespann/verify.yml on ${p.default_branch}${headHasList && !p.source && !run.fork ? `, or a project manager who read this commit comments /gespann test ${run.head} with access on the PR to test it with the keys its list grants` : ""}.`
      : "A project manager approves the key list again on the Setup page (Outside services).";
  return { where, text: `gespann could not read the access list in ${where}: ${error}. This run gets no project keys. ${fix}` };
}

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

function githubPolicySource(gh: Github, p: Project, run: Run, pin: (target: string) => string, signal?: AbortSignal) {
  const get = <T>(path: string) => gh.asInstallation<T>(p.installation_id, "GET", `/repositories/${p.repo_id}/${path}`, undefined, signal);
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
