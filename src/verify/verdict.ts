import type { Measured } from "./measure.ts";

export type VerdictKind = "PASS" | "FAIL" | "BLOCKED" | "SKIP";
export type CheckResult = "pass" | "fail" | "blocked" | "not_applicable";
export type GoalResult = "met" | "missed" | "blocked";

export interface Check {
  /** A stable ID from this attempt's progress.json. */
  id?: string;
  expect: string;
  observed: string;
  result: CheckResult;
  /** Screenshot file names in the out dir that show this check. */
  proof?: string[];
  /** For a blocked check: what the copy lacks that it could have (an app not built, a fake missing). */
  fix?: string;
  /**
   * For a blocked check with a fix: `data` when the copy lacks stored data only this PR needs and no
   * user can create in the copy during the test (history, rows an older version wrote). gespann's
   * repair then sets that data up for this run only. `setup` (the default) changes the recipe.
   */
  gap?: GapKind;
  /**
   * For a failed check: why the tester believes the base branch fails the same way. The failure then
   * does not count against the PR. The orchestrator runs every such check on the base branch and keeps
   * the mark only when it fails there the same way (`base` in orchestrator/src/verify.rs).
   */
  pre_existing?: string;
  /**
   * The check shows what this PR changes (marked focus in progress.json). It is pre_existing only when it
   * failed at a step the diff does not reach, before the change could show; the base test checks that too.
   */
  focus?: boolean;
  /** Written by the tester of the base branch (basePrompt): the check failed there the way the PR's tester saw it. */
  same?: boolean;
  /** A reproduced failure in the changed feature, tied to a line of this diff. */
  change_failure?: string;
  /** Set only by the orchestrator after an inconclusive comparison. */
  inconclusive?: boolean;
  /**
   * A passed focus check whose change shows on screen: the tester asks for the same steps on the base
   * branch, so a reviewer sees before and after side by side. Kept on at most `COMPARE_MAX` checks.
   */
  compare?: boolean;
  /** Added by the orchestrator (`confirm_on_base`): what the same steps showed on the base branch, without the PR. */
  before?: Before;
  /** For a check of a feature flag the PR touches: the flag's key, and the state the copy ran it in. */
  flag?: string;
  state?: FlagState;
  /** An extra browser check the tester added from an opted-in PDD Kit report. */
  pdd?: boolean;
  /**
   * The part of the check's first screenshot that shows the result, as [x, y, width, height] in the pixels of
   * that image: the run page's picture of the change closes in on it. Presentation only, never a rule.
   */
  area?: Area;
}

export type Area = [number, number, number, number];

/** One thing the PR changes for a user, in plain words, and the checks that show it. How it went follows from those checks. */
export interface Change {
  title: string;
  /** One more short sentence: what to expect of it, a number before and after. */
  detail?: string;
  /** IDs of the checks that show it. Empty: the tester says none does. Absent: it did not say (older reports, IDs of no check). */
  checks?: string[];
}

export type PddState = "used" | "missing" | "unreadable" | "stale" | "changed";
export interface PddSource {
  state: PddState;
  /** Repo-relative path from the recipe (or CI filename), never report text. */
  file: string;
  /** Committed Git blob, or the CI file bound to the tested Git tree. */
  origin: "commit" | "ci";
  /** Open assumptions the tester could use. */
  usable: number;
  /** Hints skipped because the PR changed rules, gate or trusted scope. */
  ignored: number;
}

export type FlagState = "off" | "on";

/** A compared check on the base branch: what its tester saw there and its screenshots (named `base-…`). */
export interface Before {
  observed: string;
  proof?: string[];
}

/** At most this many checks get a before picture: each one is a step the base tester takes. */
export const COMPARE_MAX = 2;
export type GapKind = "setup" | "data";

/**
 * A feature flag the PR touches, as the tester judged it. Tested: checks ran with the flag off
 * (the app behaves as on the base branch) and on (the change works). Not tested: why not.
 */
export interface FlagVerdict {
  flag: string;
  tested: boolean;
  /** How the tester switched it (admin page, recipe command). */
  how?: string;
  /**
   * Why a candidate needs no off/on comparison. Kept only when valid (`exceptionHolds`): a named kind whose
   * `why` quotes, in backticks, a line of the PR's diff. Without one, a flag that was not tested keeps the
   * run from passing (`untestedFlags`).
   */
  exception?: FlagException;
  /** Why it was not tested; for an exception, what in the diff makes it apply. */
  why?: string;
}

export type FlagException = "operator_setting" | "removed" | "no_user_impact" | "not_a_flag";
const EXCEPTIONS = new Set<string>(["operator_setting", "removed", "no_user_impact", "not_a_flag"]);

const squash = (text: string) => text.replace(/\s+/g, " ").trim();
/** A key as letters and digits only: `new-checkout`, `NEW_CHECKOUT_ENABLED` and `newCheckout` all contain `newcheckout`. */
const bare = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * An exception holds when it is one of the named kinds and its reason quotes, in backticks, one whole added or
 * deleted line of the PR's diff (`changedLines` in flags.ts; a removed flag is quoted from its deleted line) that
 * names the flag. Spacing may differ; a part of a line, a path or plain words never hold. Without the diff (git
 * could not read it) no exception holds. Whether the quoted line means what the reason says is the tester's
 * judgement: gespann checks only that the line is real and about this flag.
 */
export function exceptionHolds(f: { flag?: unknown; tested?: unknown; exception?: unknown; why?: unknown }, diff: string[] | undefined): boolean {
  const key = bare(string(f.flag));
  if (f.tested !== false || !EXCEPTIONS.has(string(f.exception)) || !key || !diff?.length) return false;
  const lines = new Set(diff.map(squash));
  return [...string(f.why).matchAll(/`([^`\n]+)`/g)].some((m) => {
    // The line as the diff shows it may keep its `+` or `-`.
    const quote = squash(m[1] ?? "");
    return [quote, squash(quote.replace(/^[+-]/, ""))].some((q) => lines.has(q) && bare(q).includes(key));
  });
}

/**
 * The flags that keep a run from passing: named (found in the diff or by the tester), not tested, and
 * without a valid exception. `judge` derives them from the final entries; `merge_settled` in
 * orchestrator/src/verify.rs derives them again from the merged ones the same way.
 */
export const untestedFlags = (flags: FlagVerdict[]): string[] => flags.filter((f) => f.flag && !f.tested && !f.exception).map((f) => f.flag);

/** What the copy needs for an untested flag, as the PR comment, the run page and MCP say it. */
export const untestedFlagFix = (flag: string) => `add a flags.switch command to the recipe that switches ${flag} on the copy`;

/** A failed check whose behaviour is the same on the base branch: shown, but not the PR's fault. */
export const preExisting = (c: Check) => c.result === "fail" && !!c.pre_existing;
/** A failed check the PR is to blame for. */
const failed = (c: Check) => c.result === "fail" && !c.pre_existing;
/**
 * The change could not be shown: a focus check failed at a step the diff does not reach (`pre_existing`) and no
 * focus check passed. Never a PASS: the run is BLOCKED (`unshown` in orchestrator/src/verify.rs).
 */
export const unshown = (checks: Check[]) => checks.some((c) => c.focus && preExisting(c)) && !checks.some((c) => c.focus && c.result === "pass");

/** Whether the PR reaches what a linked issue asks for, judged against the issue's description. */
export interface Goal {
  /** `#12` for a GitHub issue of the repository, `ENG-123` for a Linear issue. */
  issue: string;
  /** The issue's page, added by `finish` from the issues the tester was given. */
  url?: string;
  /** The issue's goal in one sentence. */
  goal: string;
  observed: string;
  result: GoalResult;
  proof?: string[];
}

/**
 * An image from the PR text or a linked issue, as the tester judged it. A target shows the intended
 * result (a mockup, a design, a screenshot of how it should look): the copy has to match it. Any other
 * image (the current or broken state, the author's own screenshot of the result, a diagram) is not.
 */
export interface Reference {
  /** Its file in the work dir's `references/`, e.g. `reference-1.png`. */
  image: string;
  /** Where it was: `PR`, `#12`, `ENG-123`. Added by `finish` from the images the tester was given. */
  from?: string;
  target: boolean;
  /** What the image shows, and why it is or is not the intended result. */
  why: string;
  /** For a target: how the copy compares with it. */
  observed: string;
  /** For a target only. */
  result?: GoalResult;
  /** For a target: the screenshot of the same view in the copy. */
  proof?: string[];
}

export interface Verdict {
  verdict: VerdictKind;
  summary: string;
  /** What the PR does for a user, one plain sentence: the run page's headline. Absent in older verdicts. */
  headline?: string;
  /** The sentence under the headline: how it was before, or what works and what does not. */
  lead?: string;
  /** What a user can observe that the diff changes; absent in older verdicts. */
  changes?: Change[];
  checks: Check[];
  /** One per issue the PR resolves; absent when it links none. */
  goals?: Goal[];
  /** One per image in the PR text and the linked issues; absent when they have none. */
  references?: Reference[];
  /** One per feature flag the PR touches; absent when it touches none. */
  flags?: FlagVerdict[];
  /**
   * Derived, never written by the tester: the flags of `flags` that were not tested and have no valid
   * exception (`untestedFlags`). Not empty: the outcome is BLOCKED, unless it is FAIL. Present (empty or not)
   * whenever this runner judged the verdict, so the orchestrator knows to apply the rule after a merge.
   */
  untestedFlags?: string[];
  proof: string[];
}

/**
 * How one outside service of the recipe's `access` list ran: the real one with the project's key, or
 * the fake. `prepare` writes the list to $GESPANN_WORK/access.json (never a key); `finish` adds it to
 * the judged result, so the run page, the PR comment and MCP say what was faked.
 */
export interface AccessUse {
  name: string;
  about: string;
  real: boolean;
  /** Not real and not a fake: answers recorded from the real service, replayed by gespann's recording proxy. */
  recorded?: boolean;
  /** The PR changes its code and a key is stored, but the key was withheld by the approved policy. */
  withheld?: boolean;
  /** A building block of the recipe stood in for it (docs/kits.md): no key switches it to the real one. */
  block?: boolean;
  /** Why, in a few words: the files the PR changes, or why the fake ran. */
  why: string;
}

/**
 * A data state gespann's repair set up in the copy for this run only, directly rather than through the
 * app's pages. `prepare --data` copies the list next to the script to $GESPANN_WORK/data.json; `finish`
 * adds it to the judged result, so the run page, the PR comment and MCP say what was set up.
 */
export interface DataState {
  /** The state, in a few words: "an order placed under last year's tax rule". */
  what: string;
  /** Where its shape comes from: the code that writes it, a migration, a test (`file:line`). */
  source: string;
}

export interface Decision {
  v: 2;
  row: string;
  /** The worker verified a product failure in confirmed mode. */
  confirmed?: boolean;
  outcome: VerdictKind;
  headline: string;
  fix: string | null;
  lines: string[];
  changed: unknown[];
  proof: unknown[];
  attempts: { n: number; tester: string; finish: string; doc: string; counts: boolean; partial: (Check | Goal | Reference)[] }[];
}

export interface Judged {
  decision?: Decision;
  /** The verdict as written, when it was readable at all. */
  verdict: Verdict | null;
  /** What the run counts: the written verdict, or FAIL when the file is missing or rejected. */
  outcome: VerdictKind;
  problems: string[];
  /** Progress diagnostics that do not change the outcome. */
  notes?: string[];
  /**
   * Notes about the run's feature flags for whoever reads the result; they change no outcome. A failed diff scan,
   * a flag switch that stopped or restarted services gespann started (`finish` in run.ts).
   */
  flagNotes?: string[];
  /** The recipe's outside services as this run used them; absent when the recipe lists none. */
  access?: AccessUse[];
  /** Data the repair set up for this run; absent when it set up none. */
  data?: DataState[];
  /** Advisory PDD Kit report status, added by `finish` when opted in; kept on retries. */
  pdd?: PddSource;
  /** One side of a speed claim, as `gespann measure` wrote it on this copy (`finish` in run.ts). */
  measured?: Measured;
  /**
   * The speed claim compared: the same request on the copy of the base and of the PR, in the same sandbox
   * (`measure` in orchestrator/src/verify.rs). `line` leads the PR comment's title.
   */
  measure?: MeasureResult;
}

type Side = Pick<Measured, "p50" | "p99" | "ok" | "total">;
export interface MeasureResult {
  what: string;
  expect: Measured["expect"];
  method: string;
  path: string;
  requests: number;
  concurrency: number;
  pr: Side;
  /** Absent when the base could not be measured (`why`). */
  base?: Side;
  why?: string;
  /** null: not compared, the base has no numbers. */
  supported: boolean | null;
  line: string;
}

const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
const KINDS = new Set(["PASS", "FAIL", "BLOCKED", "SKIP"]);
const RESULTS = new Set(["pass", "fail", "blocked", "not_applicable"]);
const GOALS = new Set(["met", "missed", "blocked"]);
const STATES = new Set(["off", "on"]);
const GAPS = new Set(["setup", "data"]);
const sameRef = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
/** A check's text as progress.json and verdict.json may both write it: without a leading `[size]`, case or extra spaces. */
export const sameCheck = (text: string) => text.replace(/^\s*\[[^\]]*\]\s*/, "").replace(/\s+/g, " ").trim().toLowerCase();

function checkTag(text: string): string | null {
  const m = /^\s*\[([^\]]*)\]\s*/.exec(text);
  return m ? m[1]!.replace(/\s+/g, " ").trim().toLowerCase() : null;
}

/** Longest texts of the run page's top: a longer one is cut at a word, never refused. */
const HEADLINE_MAX = 120;
const LEAD_MAX = 220;
const CHANGES_MAX = 6;

type Entry = Record<string, unknown>;
const object = (v: unknown): v is Entry => typeof v === "object" && v !== null && !Array.isArray(v);
const string = (v: unknown): string => typeof v === "string" ? v : "";
const nonempty = (v: unknown): v is string => string(v).trim().length > 0;
const checkId = (v: unknown): string => typeof v === "number" && Number.isFinite(v) ? String(v) : string(v).trim();
const listOf = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const proofFiles = (v: unknown): string[] => listOf(v).filter(nonempty);

/** One line of text of at most `max` characters, cut at a word. */
function line(v: unknown, max: number): string {
  const text = squash(string(v));
  if (text.length <= max) return text;
  // By character, not by UTF-16 unit: half an emoji is no valid JSON for the worker, which would lose the whole result.
  const cut = [...text].slice(0, max - 1).join("");
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * The changes as the run page lists them. An older runner wrote plain lines. Nothing here is a rule: what is
 * unreadable is left out, and an ID of no check is dropped, so a change never claims a check that did not run.
 */
function changesOf(v: unknown, checks: Check[]): Change[] {
  const ids = new Set(checks.flatMap((c) => (c.id ? [c.id] : [])));
  return listOf(v)
    .flatMap((c): Change[] => {
      const e: Entry = object(c) ? c : { title: c };
      const title = line(e.title, HEADLINE_MAX);
      if (!title) return [];
      const detail = line(e.detail, LEAD_MAX);
      const own = [...new Set(listOf(e.checks).map(checkId))].filter((id) => ids.has(id));
      const none = Array.isArray(e.checks) && !e.checks.length;
      return [{ title, ...(detail ? { detail } : {}), ...(own.length || none ? { checks: own } : {}) }];
    })
    .slice(0, CHANGES_MAX);
}

/** The area as four whole numbers with a size, else none. The page checks it against the image once that loads. */
function areaOf(v: unknown): Area | undefined {
  if (!Array.isArray(v) || v.length !== 4 || !v.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n < 100_000)) return undefined;
  const [x, y, w, h] = v.map(Math.round) as Area;
  return w > 0 && h > 0 ? [x, y, w, h] : undefined;
}

function validateEntries(v: Entry, problems: string[]): void {
  const requiredText = (e: Entry, name: string, fields: string[]) => {
    for (const field of fields) if (!nonempty(e[field])) problems.push(`${name} needs nonempty text for ${field}`);
  };
  const proof = (e: Entry, name: string) => {
    if (e.proof !== undefined && (!Array.isArray(e.proof) || !e.proof.every(nonempty))) problems.push(`${name} proof must be an array of nonempty file names`);
  };
  requiredText(v, "verdict", ["summary"]);
  proof(v, "verdict");
  const ids = new Set<string>();
  for (const key of ["checks", "goals", "flags", "references"] as const) {
    if (v[key] !== undefined && !Array.isArray(v[key])) problems.push(`verdict ${key} must be an array`);
    for (const [i, e] of listOf(v[key]).entries()) {
      const name = `${key} entry ${i + 1}`;
      if (!object(e)) {
        problems.push(`${name} must be an object`);
        continue;
      }
      proof(e, name);
      if (key === "checks") {
        requiredText(e, name, ["expect", "observed"]);
        if (!RESULTS.has(string(e.result))) problems.push(`${name} needs a result of pass, fail, blocked or not_applicable`);
        if (e.id != null) {
          const id = checkId(e.id);
          if (!id) problems.push(`${name} needs an ID as nonempty text or a finite number`);
          else if (ids.has(id)) problems.push(`check ID ${id} has more than one final result`);
          else ids.add(id);
        }
        for (const field of ["fix", "gap", "pre_existing"]) {
          if (e[field] !== undefined) requiredText(e, name, [field]);
        }
        for (const field of ["flag", "state"]) {
          if (e[field] != null) requiredText(e, name, [field]);
        }
        for (const field of ["focus", "same", "compare", "pdd"]) {
          if (e[field] !== undefined && typeof e[field] !== "boolean") problems.push(`${name} ${field} must be true or false`);
        }
      } else if (key === "goals") {
        requiredText(e, name, ["issue", "observed"]);
        if (!nonempty(e.goal)) problems.push("goal without the issue's goal");
        if (!GOALS.has(string(e.result))) problems.push(`${name} needs a result of met, missed or blocked`);
      } else if (key === "flags") {
        requiredText(e, name, ["flag"]);
        if (typeof e.tested !== "boolean") problems.push(`${name} tested must be true or false`);
        for (const field of ["how", "why"]) if (e[field] !== undefined) requiredText(e, name, [field]);
        if (e.exception != null && !EXCEPTIONS.has(string(e.exception))) problems.push(`${name} exception must be operator_setting, removed, no_user_impact or not_a_flag`);
      } else {
        requiredText(e, name, ["image"]);
        if (!nonempty(e.why)) problems.push(`image ${string(e.image)} without what it shows`);
        if (typeof e.target !== "boolean") problems.push(`image ${string(e.image)} without "target": true or false`);
        if (e.target === true) requiredText(e, name, ["observed"]);
        if ((e.target === true || e.result !== undefined) && !GOALS.has(string(e.result))) problems.push(`${name} needs a result of met, missed or blocked`);
        if (e.observed !== undefined && typeof e.observed !== "string") problems.push(`${name} observed must be text`);
      }
    }
  }
}

function readProgress(raw: string | undefined): unknown {
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

const isPlan = (v: unknown): v is { checks: unknown[] } => object(v) && Array.isArray(v.checks);

function validatePlan(attempt: { progress?: string; observedProgress?: string }, verdict: Entry, problems: string[], notes: string[]): Set<Entry> {
  const observed = readProgress(attempt.observedProgress);
  const snapshots = listOf(observed).filter(isPlan);
  if (attempt.observedProgress !== undefined && (!Array.isArray(observed) || snapshots.length !== observed.length)) {
    notes.push("Ignored unreadable plans in progress-observed.json.");
  }
  const final = readProgress(attempt.progress);
  if (isPlan(final)) snapshots.push(final);
  else notes.push(snapshots.length
    ? "progress.json is missing or unreadable. Using the last observed plan."
    : "progress.json is missing or unreadable. No plan is available to check.");

  const planned = new Map<string, { expect: string; status: string; focus: boolean; pdd: boolean; lastSeen: number }>();
  const planProblems: string[] = [];
  for (const [index, snapshot] of snapshots.entries()) {
    const ids = new Set<string>();
    for (const [i, check] of snapshot.checks.entries()) {
      if (!object(check) || check.id == null) continue; // Legacy plans have no stable identity to reconcile.
      const id = checkId(check.id);
      if (!id || !nonempty(check.expect)) {
        planProblems.push(`planned check ${i + 1} needs nonempty expect text and a nonempty ID if given`);
        continue;
      }
      if (ids.has(id)) planProblems.push(`planned check ID ${id} is repeated. Give each planned check its own ID.`);
      ids.add(id);
      const previous = planned.get(id);
      const result = string(check.result);
      // A retry clears the previous result. A plan edit alone cannot erase work already started.
      const status = result === "running" || RESULTS.has(result) ? result : previous?.status ?? "";
      planned.set(id, { expect: check.expect, status, focus: check.focus === true || previous?.focus === true, pdd: check.pdd === true || previous?.pdd === true, lastSeen: index });
    }
  }
  problems.push(...new Set(planProblems));
  const answers = new Map<string, Entry>();
  const anonymous: string[] = [];
  for (const check of entriesOf(verdict, "checks")) {
    const result = string(check.result);
    if (!RESULTS.has(result) || !nonempty(check.expect) || !nonempty(check.observed)) continue;
    const id = checkId(check.id);
    if (id) answers.set(id, check);
    else anonymous.push(result);
  }
  const legacy = !answers.size && anonymous.length > 0;
  const open: string[] = [];
  const reconciled = new Set<Entry>();
  for (const [id, { expect, status, focus, pdd, lastSeen }] of planned) {
    const completed = RESULTS.has(status);
    if ((!status && lastSeen !== snapshots.length - 1) || (legacy && !completed)) continue;
    const answer = answers.get(id);
    if (!answer) {
      const missing = `planned check ${id} (${expect}) has no final result. Use its ID in verdict.json.`;
      if (!completed) open.push(missing);
      else {
        const match = anonymous.indexOf(status);
        if (match < 0) problems.push(missing);
        else anonymous.splice(match, 1);
      }
      continue;
    }
    reconciled.add(answer);
    if (focus) answer.focus = true;
    if (pdd) answer.pdd = true;
    if (completed && answer.result !== status) {
      problems.push(`planned check ${id} (${expect}) ended with ${status} in progress.json. Report that result in verdict.json.`);
    }
  }
  // Only answers left over after matching recorded results can cover open checks.
  problems.push(...open.slice(anonymous.length));
  return reconciled;
}

function validateSkip(v: Entry, problems: string[]): void {
  if (v.verdict !== "SKIP") return;
  const checks = entriesOf(v, "checks");
  if (checks.some((c) => c.result === "fail")) problems.push("SKIP with a failed check. Report the check with its failure.");
  if (checks.some((c) => c.result === "blocked")) problems.push("SKIP with a blocked check. Report BLOCKED if no check failed.");
}

/**
 * Discount only failures already on the base when interpreting the tester's verdict word. A run whose change
 * could not be shown (`unshown`) is BLOCKED, never PASS.
 */
export function adjustedKind(written: string, checks: Check[], missed: boolean, blockedGoal: boolean): string {
  let kind = written;
  if (written === "FAIL" && !missed && !checks.some(failed) && checks.some(preExisting)) {
    kind = checks.some((c) => c.result === "blocked") || blockedGoal ? "BLOCKED" : "PASS";
  }
  return kind === "PASS" && unshown(checks) ? "BLOCKED" : kind;
}

/**
 * Validates `verdict.json`. A verdict that breaks its own rules (PASS without proof,
 * BLOCKED with a failed check, proof files that do not exist) counts as FAIL. `issues` are the
 * linked issues the tester was given: each needs a goal, and a missed goal fails the PR. A failed
 * check marked `pre_existing` behaves the same on the base branch: it never fails the PR. A focus check
 * (`focus` there, or its text among `focus`, the focus checks of progress.json) may carry the mark only
 * when it failed at a step the diff does not reach; with no focus check passed, the run is BLOCKED
 * (`unshown`). `flags` are
 * the feature flags found in the diff: each needs an entry, and a tested flag needs checks with it
 * off and on, with a screenshot in each state the copy could reach. `references` are the images of the
 * PR text and the issues the tester was given: each needs an entry, and a target the copy does not
 * match fails the PR like a missed goal. Progress checks are reconciled with this attempt's verdict
 * by ID before a repair merges results from the previous attempt.
 */
export function judge(raw: string | null, proofExists: (file: string) => boolean, issues: string[] = [], flags: string[] = [], references: string[] = [], focus: string[] = [], attempt: { progress?: string; observedProgress?: string; settled?: Entry; diff?: string[]; pddUsable?: boolean } = {}): Judged {
  const focused = focus.map((text) => ({ tag: checkTag(text), base: sameCheck(text) }));
  const matchesFocus = (expect: string) => {
    const base = sameCheck(expect);
    const tag = checkTag(expect);
    return focused.some((f) => f.base === base && (f.tag === null || tag === null || f.tag === tag));
  };
  if (raw === null) return { verdict: null, outcome: "FAIL", problems: ["the tester wrote no verdict.json"] };
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return { verdict: null, outcome: "FAIL", problems: ["verdict.json is not JSON"] };
  }
  if (!object(v)) return { verdict: null, outcome: "FAIL", problems: ["verdict.json is not an object"] };
  const problems: string[] = [];
  const notes: string[] = [];
  validateEntries(v, problems);
  validateSkip(v, problems);
  if (!KINDS.has(string(v.verdict))) problems.push("verdict must be PASS, FAIL, BLOCKED or SKIP");
  const reconciled = validatePlan(attempt, v, problems, notes);
  // Only checks that were not reconciled to a planned check by ID fall back to text matching.
  for (const c of entriesOf(v, "checks")) {
    if (!reconciled.has(c) && matchesFocus(string(c.expect))) c.focus = true;
  }
  // The repair merge can substitute a result from the first test or discard an entry from the second.
  const entries = problems.length || !attempt.settled ? v : mergeSettled(attempt.settled, v);
  const written = string(entries.verdict);
  const checks: Check[] = [];
  for (const c of entriesOf(entries, "checks")) {
    const result = string(c.result);
    if (!RESULTS.has(result)) continue;
    const proof = c.proof === undefined ? undefined : proofFiles(c.proof);
    const id = checkId(c.id);
    const fix = result === "blocked" && typeof c.fix === "string" && c.fix.trim() ? c.fix.trim() : undefined;
    const gap = fix && c.gap !== undefined && c.gap !== null ? string(c.gap) : undefined;
    if (gap !== undefined && !GAPS.has(gap)) problems.push(`check gap ${JSON.stringify(gap)} is not setup or data`);
    const isFocus = c.focus === true;
    const base = result === "fail" && typeof c.pre_existing === "string" && c.pre_existing.trim() ? c.pre_existing.trim() : undefined;
    const cause = string(c.change_failure).trim();
    const direct = isFocus && result === "fail" && !base && proof?.some((file) => IMAGE.test(file) && proofExists(file)) && attempt.diff?.length &&
      [...cause.matchAll(/`([^`\n]+)`/g)].some((m) => {
        const quote = squash(m[1] ?? "");
        return quote.length >= 8 && attempt.diff?.some((line) => squash(line) === quote);
      });
    // Before and after only for a change that passed: on a failure the PR's own screenshot is what counts.
    const compare = c.compare === true && isFocus && result === "pass" && !!proof?.some((x) => IMAGE.test(x)) && checks.filter((x) => x.compare).length < COMPARE_MAX;
    const flag = typeof c.flag === "string" && c.flag.trim() ? c.flag.trim() : undefined;
    const state = c.state === undefined || c.state === null ? undefined : string(c.state);
    if (state !== undefined && !STATES.has(state)) problems.push(`check state ${JSON.stringify(state)} is not off or on`);
    if (!!flag !== (state !== undefined)) problems.push("a flag check needs both flag and state");
    const pdd = c.pdd === true && attempt.pddUsable !== false;
    const area = areaOf(c.area);
    checks.push({
      ...(id ? { id } : {}),
      expect: string(c.expect),
      observed: string(c.observed),
      result: result as CheckResult,
      ...(proof ? { proof } : {}),
      ...(fix ? { fix } : {}),
      ...(gap && GAPS.has(gap) ? { gap: gap as GapKind } : {}),
      ...(base ? { pre_existing: base } : {}),
      ...(direct ? { change_failure: cause } : {}),
      ...(isFocus ? { focus: true } : {}),
      ...(typeof c.same === "boolean" ? { same: c.same } : {}),
      ...(compare ? { compare: true } : {}),
      ...(flag && state && STATES.has(state) ? { flag, state: state as FlagState } : {}),
      ...(pdd ? { pdd: true } : {}),
      ...(area ? { area } : {}),
    });
  }
  const flagged: FlagVerdict[] = [];
  for (const f of entriesOf(entries, "flags")) {
    const how = typeof f.how === "string" && f.how.trim() ? f.how.trim() : undefined;
    const why = typeof f.why === "string" && f.why.trim() ? f.why.trim() : undefined;
    // Only a valid exception is kept: one that quotes a line of the PR's diff.
    const exception = exceptionHolds(f, attempt.diff) ? (string(f.exception) as FlagException) : undefined;
    flagged.push({ flag: string(f.flag).trim(), tested: f.tested === true, ...(how ? { how } : {}), ...(why ? { why } : {}), ...(exception ? { exception } : {}) });
  }
  for (const key of flags) {
    const n = flagged.filter((f) => f.flag === key).length;
    if (n !== 1) problems.push(n ? `flag ${key} judged ${n} times` : `no entry for the feature flag ${key} found in the diff`);
  }
  for (const f of flagged) {
    if (!f.flag) problems.push("flag entry without the flag's key");
    else if (f.tested) {
      for (const st of ["off", "on"] as const) {
        const own = checks.filter((c) => c.flag === f.flag && c.state === st && c.result !== "not_applicable");
        if (!own.length) problems.push(`flag ${f.flag} tested without a check with it ${st}`);
        // The run page and PR comment put the two states side by side: a state the copy reached needs a picture.
        else if (own.some((c) => c.result !== "blocked") && !own.some((c) => c.proof?.some((x) => IMAGE.test(x)))) problems.push(`flag ${f.flag} tested ${st} without a screenshot`);
      }
    } else if (!f.why) problems.push(`flag ${f.flag} not tested without saying why`);
  }
  for (const key of new Set(checks.flatMap((c) => (c.flag && c.result !== "not_applicable" ? [c.flag] : [])))) if (!flagged.some((f) => f.flag === key && f.tested)) problems.push(`checks for the flag ${key}, which the verdict does not list as tested`);
  const goals: Goal[] = [];
  for (const g of entriesOf(entries, "goals")) {
    const proof = g.proof === undefined ? undefined : proofFiles(g.proof);
    const result = string(g.result);
    if (!GOALS.has(result)) continue;
    goals.push({ issue: string(g.issue), goal: string(g.goal), observed: string(g.observed), result: result as GoalResult, ...(proof ? { proof } : {}) });
  }
  for (const ref of issues) {
    const n = goals.filter((g) => sameRef(g.issue, ref)).length;
    if (n !== 1) problems.push(n ? `issue ${ref} judged ${n} times` : `no goal judged for issue ${ref}`);
  }
  for (const g of goals) if (!issues.some((ref) => sameRef(g.issue, ref))) problems.push(`goal for ${JSON.stringify(g.issue)}, which is no issue this PR resolves`);
  const refs: Reference[] = [];
  for (const r of entriesOf(entries, "references")) {
    const target = r.target === true;
    const result = target ? string(r.result) : undefined;
    const proof = r.proof === undefined ? undefined : proofFiles(r.proof);
    refs.push({ image: string(r.image).trim(), target, why: string(r.why), observed: string(r.observed), ...(result && GOALS.has(result) ? { result: result as GoalResult } : {}), ...(proof ? { proof } : {}) });
  }
  for (const file of references) {
    const n = refs.filter((r) => r.image === file).length;
    if (n !== 1) problems.push(n ? `image ${file} judged ${n} times` : `no entry for the image ${file} from the PR or its issues`);
  }
  for (const r of refs) {
    if (!references.includes(r.image)) problems.push(`reference ${JSON.stringify(r.image)}, which is no image the tester was given`);
    // The run page and PR comment show the target next to the copy: a comparison needs the picture it was made with.
    if (r.target && (r.result === "met" || r.result === "missed") && !r.proof?.some((x) => IMAGE.test(x))) problems.push(`image ${r.image} compared without a screenshot of the copy`);
  }
  const targets = refs.filter((r) => r.target);
  const proof = proofFiles(entries.proof);
  const missed = goals.some((g) => g.result === "missed") || targets.some((r) => r.result === "missed");
  const blockedGoal = goals.some((g) => g.result === "blocked") || targets.some((r) => r.result === "blocked");
  // A FAIL whose only failures are already on the base branch is what the other checks make it; the verdict keeps what the tester wrote.
  const kind = adjustedKind(written, checks, missed, blockedGoal);
  const untested = untestedFlags(flagged);
  const changes = changesOf(entries.changes, checks);
  const headline = line(entries.headline, HEADLINE_MAX);
  const lead = line(entries.lead, LEAD_MAX);
  const verdict: Verdict = { verdict: written as VerdictKind, summary: string(entries.summary), ...(headline ? { headline } : {}), ...(lead ? { lead } : {}), ...(changes.length ? { changes } : {}), checks, ...(goals.length ? { goals } : {}), ...(refs.length ? { references: refs } : {}), ...(flagged.length ? { flags: flagged } : {}), untestedFlags: untested, proof };

  if (kind === "PASS") {
    if (!checks.some((c) => c.result !== "not_applicable")) problems.push("PASS without checks that ran. Use SKIP when there is nothing to test.");
    if (checks.some((c) => c.result !== "pass" && c.result !== "not_applicable" && !preExisting(c))) problems.push("PASS with a check that did not pass");
    if (goals.some((g) => g.result !== "met")) problems.push("PASS with an issue goal that was not met");
    if (targets.some((r) => r.result !== "met")) problems.push("PASS with a target image the copy does not match");
    if (!proof.some((f) => IMAGE.test(f))) problems.push("PASS without a screenshot in proof");
  } else if (kind === "BLOCKED") {
    if (!checks.some((c) => c.result === "blocked") && !blockedGoal && !unshown(checks)) problems.push("BLOCKED without a blocked check");
    if (checks.some(failed)) problems.push("BLOCKED with a failed check");
    if (goals.some((g) => g.result === "missed")) problems.push("BLOCKED with a missed issue goal");
    if (targets.some((r) => r.result === "missed")) problems.push("BLOCKED with a target image the copy does not match");
  } else if (kind === "FAIL") {
    if (!checks.some(failed) && !missed) problems.push("FAIL without a failed check");
  } else if (kind === "SKIP") {
    // An issue asks for a change; "nothing observable changed" cannot meet it, nor a picture of the result.
    if (issues.length && (!goals.length || goals.some((g) => g.result !== "met"))) problems.push("SKIP although the PR resolves an issue whose goal was not met");
    if (targets.some((r) => r.result !== "met")) problems.push("SKIP although a target image was not matched");
  }
  const all = [...proof, ...checks.flatMap((c) => c.proof ?? []), ...goals.flatMap((g) => g.proof ?? []), ...refs.flatMap((r) => r.proof ?? [])];
  const missing = [...new Set(all.filter((f) => f.includes("/") || f.startsWith(".") || !proofExists(f)))];
  if (missing.length) problems.push(`proof files missing: ${missing.join(", ")}`);
  // A flag the PR touches that nobody switched on, without a valid exception: the change behind it was never
  // exercised. A real failure stays FAIL; otherwise the run is BLOCKED (never PASS, never SKIP): the copy, not
  // the PR, could not reach the state. Derived from the final entries only, so nothing has to be replaced later.
  const outcome: VerdictKind = problems.length ? "FAIL" : untested.length && kind !== "FAIL" ? "BLOCKED" : (kind as VerdictKind);
  return { verdict, outcome, problems, ...(notes.length ? { notes } : {}) };
}

/** Where the orchestrator leaves what the first test settled, in the second test's work dir. */
export const SETTLED = "settled.json";

const entriesOf = (v: Entry, key: string): Entry[] => listOf(v[key]).filter(object);

/** How a blocked entry reads that the second test left out: it stays blocked (`NOT_AGAIN` in orchestrator/src/verify.rs). */
const NOT_AGAIN = "The second test did not test this again after the copy was fixed. Before: ";
/** Starts the summary's part about the second test (`AFTER_FIX` in orchestrator/src/verify.rs). */
const AFTER_FIX = "After the copy was fixed, the checks it had blocked were tested again";

const blocked = (e: Entry) => e.result === "blocked";
/** Deep equality of two JSON values, whatever their key order (`==` on `serde_json::Value` in orchestrator/src/verify.rs). */
const canon = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as Entry)[k])])) : v;
const same = (a: unknown, b: unknown) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const openReference = (r: Entry) => r.target === true && blocked(r);
const noted = (e: Entry, prefix: string): Entry => {
  const o = String(e.observed ?? "");
  return o.startsWith(prefix) ? e : { ...e, observed: `${prefix}${o}` };
};
/**
 * A check as both tests name it (`check_key` in orchestrator/src/verify.rs): its whole text, a leading `[size]` or `[flag state]`
 * included, without case or extra spaces, and its flag and state. The same text at two screen sizes or in two flag states stays two
 * checks: a desktop pass never answers a check the copy blocked on the phone.
 */
const checkKey = (c: Entry) => JSON.stringify([String(c.expect ?? "").replace(/\s+/g, " ").trim().toLowerCase(), typeof c.flag === "string" ? c.flag : "", typeof c.state === "string" ? c.state : ""]);

/**
 * The second test's verdict.json added to what the first test settled (`settle` in orchestrator/src/verify.rs,
 * the first test's whole verdict): the second test ran only what the copy blocked before. Every check that
 * passed or failed stays as it was, a failure included: the second test never replaces it; one it ran again
 * with the same result counts once. Every blocked check, goal and target image takes the second test's
 * result, and stays blocked when the second test has none, so a second test that skipped never passes it.
 * A flag takes the second test's entry, unless only the first test tested it. The verdict follows from all
 * entries together; `judge` then holds it to the rules. The orchestrator's `merge_settled` does the same
 * and is the result that counts.
 */
export function mergeSettled(settled: Entry, second: Entry): Entry {
  const first = entriesOf(settled, "checks");
  const next = entriesOf(second, "checks");
  const used = next.map(() => false);
  // Independent of the order of the first test's entries: a settled check first sets aside its own unchanged copy
  // (a second test that already merged), then blocked checks take the rest of their key. A blocked check that finds
  // nothing else takes a set-aside copy: a rerun that happens to read exactly like a settled pass answers it. Only
  // then does a settled check absorb a rerun with its result. A pass never eats the rerun a blocked check needs.
  const copy = next.map(() => false);
  for (const f of first.filter((f) => !blocked(f))) {
    const i = next.findIndex((n, j) => !used[j] && same(n, f));
    if (i >= 0) used[i] = copy[i] = true;
  }
  // A blocked check's own left-over copy (a second test that already merged and left it blocked) answers nothing:
  // the check writes it again itself when nothing else answers it, so two blocked checks of one key never grow by one.
  for (const f of first.filter(blocked)) {
    const left = noted(f, NOT_AGAIN);
    const i = next.findIndex((n, j) => !used[j] && same(n, left));
    if (i >= 0) used[i] = true;
  }
  /** The ID a blocked check had, and the second test's entries that answered it: the changes name those from then on. */
  const answeredBy = new Map<string, number[]>();
  /** Per check of the first test: itself, or the places in `next` of what answered it. */
  const answers = first.map((f): (Entry | number)[] => {
    if (!blocked(f)) return [f];
    const key = checkKey(f);
    let found = next.flatMap((n, i) => (!used[i] && checkKey(n) === key ? [i] : []));
    if (!found.length) found = next.flatMap((n, i) => (copy[i] && checkKey(n) === key ? [i] : [])).slice(0, 1);
    for (const i of found) used[i] = true;
    for (const i of found) copy[i] = false;
    if (found.length && checkId(f.id)) answeredBy.set(checkId(f.id), found);
    if (!found.length) return [noted(f, NOT_AGAIN)];
    for (const i of found) if (f.pdd === true && next[i]?.pdd !== true) next[i] = { ...next[i], pdd: true };
    return found;
  });
  for (const f of first.filter((f) => !blocked(f))) {
    const key = checkKey(f);
    next.forEach((n, i) => {
      if (!used[i] && checkKey(n) === key && n.result === f.result) used[i] = true;
    });
  }
  // Both tests number their checks on their own: an ID the first test's result still uses goes to that check, and the
  // second test's gets a new one, so a change and a chapter never point to the wrong check.
  const kept = new Set(first.flatMap((f, k) => (blocked(f) && answeredBy.has(checkId(f.id)) ? [] : answers[k]?.length ? [checkId(f.id)] : [])).filter(Boolean));
  const renamed = new Map<number, string>();
  const fresh = (i: number): Entry => {
    const n = next[i] as Entry;
    const own = checkId(n.id);
    if (!own) return n;
    let id = own;
    for (let k = 2; kept.has(id); k++) id = `${own}-${k}`;
    kept.add(id);
    renamed.set(i, id);
    return id === own ? n : { ...n, id };
  };
  const checks: Entry[] = [...answers.flatMap((list) => list.map((x) => (typeof x === "number" ? fresh(x) : x))), ...next.flatMap((_, i) => (used[i] ? [] : [fresh(i)]))];
  const has = (v: Entry, key: string) => Array.isArray(v[key]);
  // `fits`: which of the second test's entries can answer one; a blocked target image only a comparison with it as a target.
  const byKey = (key: string, id: string, open: (e: Entry) => boolean, fits: (e: Entry) => boolean): Entry[] | undefined => {
    if (!has(settled, key) && !has(second, key)) return undefined;
    const first = entriesOf(settled, key);
    const later = entriesOf(second, key);
    const out = first.map((f) => {
      const s = later.find((n) => sameRef(String(n[id] ?? ""), String(f[id] ?? "")));
      if (s && fits(s) && (open(f) || s.result === "missed")) return s;
      return open(f) ? noted(f, NOT_AGAIN) : f;
    });
    for (const n of later) if (!first.some((f) => sameRef(String(f[id] ?? ""), String(n[id] ?? "")))) out.push(n);
    return out;
  };
  const goals = byKey("goals", "issue", blocked, () => true);
  const references = byKey("references", "image", openReference, (n) => n.target === true);
  let flags: Entry[] | undefined;
  if (has(settled, "flags") || has(second, "flags")) {
    const first = entriesOf(settled, "flags");
    const later = entriesOf(second, "flags");
    flags = first.map((f) => {
      const n = later.find((x) => x.flag === f.flag);
      return n && !(f.tested === true && n.tested !== true) ? n : f;
    });
    for (const n of later) if (!first.some((f) => f.flag === n.flag)) flags.push(n);
  }
  const proof = [...new Set([...(Array.isArray(settled.proof) ? settled.proof : []), ...(Array.isArray(second.proof) ? second.proof : [])].map(String))];
  const all = [...checks, ...(goals ?? []), ...(references ?? []).filter((r) => r.target === true)];
  const verdict = all.some((e) => e.result === "fail" || e.result === "missed") ? "FAIL" : all.some(blocked) ? "BLOCKED" : "PASS";
  const s2 = String(second.summary ?? "").trim();
  const summary = s2.includes(AFTER_FIX) ? s2 : [String(settled.summary ?? "").trim(), s2 ? `${AFTER_FIX}: ${s2}` : `${AFTER_FIX}.`].filter(Boolean).join(" ");
  // Both attempts read the same diff: the first one's headline and list stand unless it wrote none. What works and
  // what does not is the second test's to say, since it saw the fixed copy.
  const changes = listOf(settled.changes).length
    ? listOf(settled.changes).map((c) => (object(c) && Array.isArray(c.checks) ? { ...c, checks: [...new Set(c.checks.flatMap((id) => answeredBy.get(checkId(id))?.flatMap((i) => renamed.get(i) ?? []) ?? [id]))] } : c))
    : second.changes;
  const headline = nonempty(settled.headline) ? settled.headline : second.headline;
  const lead = nonempty(second.lead) ? second.lead : settled.lead;
  return { verdict, summary, ...(nonempty(headline) ? { headline } : {}), ...(nonempty(lead) ? { lead } : {}), ...(changes === undefined ? {} : { changes }), checks, ...(goals ? { goals } : {}), ...(references ? { references } : {}), ...(flags ? { flags } : {}), proof };
}
