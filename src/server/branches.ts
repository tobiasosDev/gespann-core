import { parseRecipe, type Trigger } from "../verify/recipe.ts";
import type { Project } from "./db.ts";

/** A branch name as git allows it (`git check-ref-format --branch`), without commas, which separate the stored names. */
export const BRANCH_RE = /^(?!HEAD$)(?![/.-])(?!.*\/\/)(?!.*\.\.)(?!.*@\{)(?!.*\/\.)(?!.*\.lock(?:\/|$))[^\s,~^:?*[\\\x00-\x1f\x7f]{1,200}(?<![/.])$/;

/** At most this many target branches per project. */
export const MAX_BRANCHES = 30;

/**
 * The target branches set on the project page: PRs into one of them are tested. Null: none set, the
 * recipe's `trigger.branches` decides. An empty list: every target branch.
 */
export function projectBranches(p: Pick<Project, "branches">): string[] | null {
  return p.branches === null ? null : p.branches.split(",").filter(Boolean);
}

/** The branches the project tests PRs into: the project's setting, else the recipe's. Empty: any. */
export const targetBranches = (p: Pick<Project, "branches">, recipe: string[]) => projectBranches(p) ?? recipe;

/** The recipe's trigger, or nothing while the project has no valid recipe. */
export function recipeTrigger(recipe: string | null): Trigger | null {
  if (!recipe) return null;
  try {
    return parseRecipe(recipe).trigger;
  } catch {
    return null;
  }
}

/** A PR into `base` is tested: no list, or `base` is on it. */
export const targetsBase = (branches: string[], base: string) => branches.length === 0 || branches.includes(base);

/** The setting as stored: null for "the recipe decides", else the names joined with commas. */
export function storeBranches(list: string[] | null): string | null {
  return list === null ? null : [...new Set(list)].join(",");
}
