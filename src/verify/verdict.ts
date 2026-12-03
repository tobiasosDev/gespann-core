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
  /** The check shows what this PR changes (marked focus in progress.json). It is never pre_existing. */
  focus?: boolean;
  /** Written by the tester of the base branch (basePrompt): the check failed there the way the PR's tester saw it. */
  same?: boolean;
  /** For a check of a feature flag the PR touches: the flag's key, and the state the copy ran it in. */
  flag?: string;
  state?: FlagState;
}

export type FlagState = "off" | "on";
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
   * Why a candidate needs no off/on comparison. Without a valid exception, a flag that was not tested
   * keeps the run from passing (BLOCKED). `not_a_flag` (the scanner's candidate is ordinary code) counts
   * only when `why` cites the code (`codeCited`).
   */
  exception?: FlagException;
  /** What in the change makes the exception applicable. */
  why?: string;
}

export type FlagException = "operator_setting" | "removed" | "no_user_impact" | "not_a_flag";
const EXCEPTIONS = new Set<string>(["operator_setting", "removed", "no_user_impact", "not_a_flag"]);

/** A file, a `file:line` or a quoted piece of code: what a `not_a_flag` exception has to point at. */
const CODE_CITATION = /`[^`\n]+`|[\w.-]+\/[\w./-]+|\b[\w-]+\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|swift|php|cs|ex|exs|vue|svelte|ya?ml|json|toml|env)(?::\d+)?\b/;
export const codeCited = (why: string | undefined): boolean => !!why && CODE_CITATION.test(why);

/**
 * The ID of the blocked check `judge` adds for a flag that was not tested and has no valid exception
 * (`UNTESTED_FLAG` in orchestrator/src/verify.rs). Derived, never carried: a merge drops it and judges again.
 */
export const UNTESTED_FLAG = "gespann:untested-flag:";
export const isUntestedFlagCheck = (c: { id?: unknown }) => typeof c.id === "string" && c.id.startsWith(UNTESTED_FLAG);

/** The blocked check for a flag the copy never switched on: the run cannot pass without it. */
export function untestedFlagCheck(f: { flag: string; why?: string }): Check {
  return {
    id: `${UNTESTED_FLAG}${f.flag}`,
    expect: `[${f.flag} on] the change behind the feature flag ${f.flag} works with the flag on`,
    observed: `Not tested: ${f.why ?? "no reason given"}. The flag was never switched on in the test copy, and no exception applies, so the change behind it was not exercised.`,
    result: "blocked",
    fix: `add a flags.switch command to the recipe that switches ${f.flag} on the copy`,
    gap: "setup",
    flag: f.flag,
    state: "on",
  };
}

/** A failed check whose behaviour is the same on the base branch: shown, but not the PR's fault. */
export const preExisting = (c: Check) => c.result === "fail" && !!c.pre_existing;
/** A failed check the PR is to blame for. */
const failed = (c: Check) => c.result === "fail" && !c.pre_existing;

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
  checks: Check[];
  /** One per issue the PR resolves; absent when it links none. */
  goals?: Goal[];
  /** One per image in the PR text and the linked issues; absent when they have none. */
  references?: Reference[];
  /** One per feature flag the PR touches; absent when it touches none. */
  flags?: FlagVerdict[];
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

export interface Judged {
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

type Entry = Record<string, unknown>;
const object = (v: unknown): v is Entry => typeof v === "object" && v !== null && !Array.isArray(v);
const string = (v: unknown): string => typeof v === "string" ? v : "";
const nonempty = (v: unknown): v is string => string(v).trim().length > 0;
const checkId = (v: unknown): string => typeof v === "number" && Number.isFinite(v) ? String(v) : string(v).trim();
const listOf = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const proofFiles = (v: unknown): string[] => listOf(v).filter(nonempty);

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
        for (const field of ["focus", "same"]) {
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

function validatePlan(attempt: { progress?: string; observedProgress?: string }, verdict: Entry, problems: string[], notes: string[]): void {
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

  const planned = new Map<string, { expect: string; status: string; focus: boolean; lastSeen: number }>();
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
      planned.set(id, { expect: check.expect, status, focus: check.focus === true || previous?.focus === true, lastSeen: index });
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
  for (const [id, { expect, status, focus, lastSeen }] of planned) {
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
    if (focus) answer.focus = true;
    if (completed && answer.result !== status) {
      problems.push(`planned check ${id} (${expect}) ended with ${status} in progress.json. Report that result in verdict.json.`);
    }
  }
  // Only answers left over after matching recorded results can cover open checks.
  problems.push(...open.slice(anonymous.length));
}

function validateSkip(v: Entry, problems: string[]): void {
  if (v.verdict !== "SKIP") return;
  const checks = entriesOf(v, "checks");
  if (checks.some((c) => c.result === "fail")) problems.push("SKIP with a failed check. Report the check with its failure.");
  if (checks.some((c) => c.result === "blocked")) problems.push("SKIP with a blocked check. Report BLOCKED if no check failed.");
}

/**
 * Validates `verdict.json`. A verdict that breaks its own rules (PASS without proof,
 * BLOCKED with a failed check, proof files that do not exist) counts as FAIL. `issues` are the
 * linked issues the tester was given: each needs a goal, and a missed goal fails the PR. A failed
 * check marked `pre_existing` behaves the same on the base branch: it never fails the PR, unless it is a
 * focus check (`focus` there, or its text among `focus`, the focus checks of progress.json): a check of
 * what the PR changes is the PR's to pass, whatever the base does. `flags` are
 * the feature flags found in the diff: each needs an entry, and a tested flag needs checks with it
 * off and on, with a screenshot in each state the copy could reach. `references` are the images of the
 * PR text and the issues the tester was given: each needs an entry, and a target the copy does not
 * match fails the PR like a missed goal. Progress checks are reconciled with this attempt's verdict
 * by ID before a repair merges results from the previous attempt.
 */
export function judge(raw: string | null, proofExists: (file: string) => boolean, issues: string[] = [], flags: string[] = [], references: string[] = [], focus: string[] = [], attempt: { progress?: string; observedProgress?: string; settled?: Entry } = {}): Judged {
  const focused = new Set(focus.map(sameCheck));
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
  validatePlan(attempt, v, problems, notes);
  // The repair merge can substitute a result from the first test or discard an entry from the second. A blocked
  // check for an untested flag is derived from the flags, so the merge drops it and the flags decide again.
  const derived = entriesOf(attempt.settled ?? {}, "checks").filter((c) => isUntestedFlagCheck(c) && blocked(c));
  const settled = attempt.settled && { ...attempt.settled, checks: entriesOf(attempt.settled, "checks").filter((c) => !derived.includes(c)) };
  const entries = problems.length || !settled ? v : mergeSettled(settled, v);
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
    const isFocus = c.focus === true || focused.has(sameCheck(string(c.expect)));
    const base = result === "fail" && !isFocus && typeof c.pre_existing === "string" && c.pre_existing.trim() ? c.pre_existing.trim() : undefined;
    const flag = typeof c.flag === "string" && c.flag.trim() ? c.flag.trim() : undefined;
    const state = c.state === undefined || c.state === null ? undefined : string(c.state);
    if (state !== undefined && !STATES.has(state)) problems.push(`check state ${JSON.stringify(state)} is not off or on`);
    if (!!flag !== (state !== undefined)) problems.push("a flag check needs both flag and state");
    checks.push({
      ...(id ? { id } : {}),
      expect: string(c.expect),
      observed: string(c.observed),
      result: result as CheckResult,
      ...(proof ? { proof } : {}),
      ...(fix ? { fix } : {}),
      ...(gap && GAPS.has(gap) ? { gap: gap as GapKind } : {}),
      ...(base ? { pre_existing: base } : {}),
      ...(isFocus ? { focus: true } : {}),
      ...(typeof c.same === "boolean" ? { same: c.same } : {}),
      ...(flag && state && STATES.has(state) ? { flag, state: state as FlagState } : {}),
    });
  }
  const flagged: FlagVerdict[] = [];
  for (const f of entriesOf(entries, "flags")) {
    const how = typeof f.how === "string" && f.how.trim() ? f.how.trim() : undefined;
    const why = typeof f.why === "string" && f.why.trim() ? f.why.trim() : undefined;
    // Only a valid exception is kept: `not_a_flag` needs the code it points at.
    const named = f.tested === false && EXCEPTIONS.has(string(f.exception)) ? (string(f.exception) as FlagException) : undefined;
    const exception = named === "not_a_flag" && !codeCited(why) ? undefined : named;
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
  let kind = written;
  if (written === "FAIL" && !missed && !checks.some(failed) && checks.some(preExisting)) kind = checks.some((c) => c.result === "blocked") || blockedGoal ? "BLOCKED" : "PASS";
  const verdict: Verdict = { verdict: written as VerdictKind, summary: string(entries.summary), checks, ...(goals.length ? { goals } : {}), ...(refs.length ? { references: refs } : {}), ...(flagged.length ? { flags: flagged } : {}), proof };

  if (kind === "PASS") {
    if (!checks.some((c) => c.result !== "not_applicable")) problems.push("PASS without checks that ran. Use SKIP when there is nothing to test.");
    if (checks.some((c) => c.result !== "pass" && c.result !== "not_applicable" && !preExisting(c))) problems.push("PASS with a check that did not pass");
    if (goals.some((g) => g.result !== "met")) problems.push("PASS with an issue goal that was not met");
    if (targets.some((r) => r.result !== "met")) problems.push("PASS with a target image the copy does not match");
    if (!proof.some((f) => IMAGE.test(f))) problems.push("PASS without a screenshot in proof");
  } else if (kind === "BLOCKED") {
    if (!checks.some((c) => c.result === "blocked") && !blockedGoal) problems.push("BLOCKED without a blocked check");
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
  // exercised. That is no PASS; the copy, not the PR, could not reach the state, so it is BLOCKED. An entry a
  // runner from before this rule settled in the first test (no `exception` field, no derived check, not
  // written again in the second) is judged as that runner judged it.
  const legacy = new Set(entriesOf(attempt.settled ?? {}, "flags")
    .filter((f) => f.tested !== true && f.exception === undefined && !entriesOf(attempt.settled ?? {}, "checks").some((c) => isUntestedFlagCheck(c) && c.flag === f.flag)
      && !entriesOf(v as Entry, "flags").some((n) => n.flag === f.flag))
    .map((f) => string(f.flag).trim()));
  let outcome = problems.length ? "FAIL" : (kind as VerdictKind);
  const untested = flagged.filter((f) => f.flag && !f.tested && f.why && !f.exception && !legacy.has(f.flag));
  // The first test's derived check gets its answer here, so an orchestrator that merges by a check's text, flag
  // and state (`merge_settled` in orchestrator/src/verify.rs, also the one before this rule) replaces it.
  if (!problems.length) {
    for (const key of new Set(derived.map((c) => string(c.flag)))) {
      const f = flagged.find((x) => x.flag === key);
      if (f && !untested.includes(f)) checks.push(flagAnswer(f, checks));
    }
  }
  if (untested.length && (outcome === "PASS" || outcome === "BLOCKED")) {
    outcome = "BLOCKED";
    for (const f of untested) checks.push(untestedFlagCheck(f));
  }
  return { verdict, outcome, problems, ...(notes.length ? { notes } : {}) };
}

/**
 * The answer to the blocked check `untestedFlagCheck` wrote in the first test, once the second test switched the
 * flag on or the flag got a valid exception: the same expect, flag and state, the combined result of the tester's
 * own checks with the flag on, and their screenshots.
 */
function flagAnswer(f: FlagVerdict, checks: Check[]): Check {
  const asked = untestedFlagCheck(f);
  const head = { id: asked.id, expect: asked.expect, flag: f.flag, state: "on" as const };
  if (!f.tested) return { ...head, observed: `Not tested, which applies: ${f.exception ?? ""}, ${f.why ?? ""}.`, result: "not_applicable" };
  const on = checks.filter((c) => c.flag === f.flag && c.state === "on" && !isUntestedFlagCheck(c) && c.result !== "not_applicable");
  const fails = on.filter((c) => c.result === "fail");
  const result: CheckResult = fails.length ? "fail" : on.length && on.every((c) => c.result === "pass") ? "pass" : "blocked";
  const open = on.find((c) => c.result === "blocked");
  const base = fails.length && fails.every(preExisting) ? fails[0]?.pre_existing : undefined;
  const proof = [...new Set(on.flatMap((c) => c.proof ?? []))];
  return {
    ...head,
    observed: `Switched on after the copy was fixed: ${on.length ? on.map((c) => `${c.expect} (${c.result})`).join("; ") : "no check with the flag on"}.`,
    result,
    ...(proof.length ? { proof } : {}),
    ...(result === "blocked" && open?.fix ? { fix: open.fix, ...(open.gap ? { gap: open.gap } : {}) } : {}),
    ...(base ? { pre_existing: base } : {}),
  };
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
  const answers = first.map((f) => {
    if (!blocked(f)) return [f];
    const key = checkKey(f);
    let found = next.flatMap((n, i) => (!used[i] && checkKey(n) === key ? [i] : []));
    if (!found.length) found = next.flatMap((n, i) => (copy[i] && checkKey(n) === key ? [i] : [])).slice(0, 1);
    for (const i of found) used[i] = true;
    for (const i of found) copy[i] = false;
    return found.length ? found.map((i) => next[i] as Entry) : [noted(f, NOT_AGAIN)];
  });
  for (const f of first.filter((f) => !blocked(f))) {
    const key = checkKey(f);
    next.forEach((n, i) => {
      if (!used[i] && checkKey(n) === key && n.result === f.result) used[i] = true;
    });
  }
  const checks: Entry[] = [...answers.flat(), ...next.filter((_, i) => !used[i])];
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
  return { verdict, summary, checks, ...(goals ? { goals } : {}), ...(references ? { references } : {}), ...(flags ? { flags } : {}), proof };
}
