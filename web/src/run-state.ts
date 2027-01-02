// What a run's page says first: the band's form, word, one sentence on whose problem it is, the
// counts, and the next step. No React or DOM here, so tests import it directly. See web/DESIGN.md.
//
// One rule runs through every sentence: the page says only what gespann knows. A sentence that puts the
// cause on the PR, the test copy or gespann needs a result that shows it (a check that failed with the
// change, a prerequisite the tester named, a comparison on the base branch, an error gespann wrote);
// otherwise it states the fact and leaves the judgement to the reader.

import { canRun, plural, type Check, type Goal, type Judged, type ProjectRole, type Reference, type RunBrief, type RunDetail, type RunHistory } from "./api.ts";
import { OUTCOMES, outcomeOf, type OutcomeKey } from "./outcome.ts";
import { proofCopy, proofWaitCopy } from "./pdd.ts";

/**
 * What the band reports, drawn as a form as well as a colour:
 * `verdict` a solid band (the tester judged the PR), `copy` a hatched edge (the test copy got in the way),
 * `untested` a dashed outline on grey (nothing was judged), `live` still changing.
 */
export type BandForm = "verdict" | "copy" | "untested" | "live";

export type BandKey =
  | "pass"
  | "fail"
  | "blocked"
  | "rejected"
  | "proof"
  | "skip"
  | "ci"
  | "error"
  | "conflict"
  | "running"
  | "queued"
  | "waiting"
  | "superseded"
  | "cancelled"
  | "closed";

/**
 * The form, word and glyph per state: the one table the page and its tests read. The form follows what was
 * judged, not the stored verdict word: a report gespann rejected, or one whose screenshots were never there,
 * judged nothing about the PR, whatever its outcome column says.
 */
export const BANDS: Record<BandKey, { form: BandForm; word: string; outcome: OutcomeKey }> = {
  pass: { form: "verdict", word: "Passed", outcome: "pass" },
  fail: { form: "verdict", word: "Failed", outcome: "fail" },
  skip: { form: "verdict", word: "Skipped", outcome: "skip" },
  blocked: { form: "copy", word: "Blocked", outcome: "blocked" },
  rejected: { form: "untested", word: "Not judged", outcome: "error" },
  proof: { form: "untested", word: "Not judged", outcome: "error" },
  error: { form: "untested", word: OUTCOMES.error.word, outcome: "error" },
  ci: { form: "untested", word: OUTCOMES.waiting.word, outcome: "waiting" },
  conflict: { form: "untested", word: OUTCOMES.conflict.word, outcome: "conflict" },
  superseded: { form: "untested", word: OUTCOMES.superseded.word, outcome: "superseded" },
  cancelled: { form: "untested", word: OUTCOMES.cancelled.word, outcome: "cancelled" },
  closed: { form: "untested", word: OUTCOMES.cancelled.word, outcome: "cancelled" },
  running: { form: "live", word: OUTCOMES.running.word, outcome: "running" },
  queued: { form: "live", word: OUTCOMES.queued.word, outcome: "queued" },
  waiting: { form: "live", word: OUTCOMES.waiting.word, outcome: "waiting" },
};

/** Why gespann could not test, from the error it wrote (orchestrator/src/jobs). */
export type ErrorKind = "app" | "recipe" | "sandbox" | "code" | "tester" | "proof" | "restart" | "other";

/** The next step. `pr`, `setup` and `run` are links; `rerun` starts a new run of the PR's head. */
export type Action =
  | { kind: "pr"; label: string }
  | { kind: "setup"; label: string; access?: string; section?: string }
  | { kind: "rerun"; label: string }
  | { kind: "run"; label: string; id: number };

/** Why gespann did not accept a tester's report, by cause. */
export type ProblemCause = "proof" | "flag" | "base" | "rules";

export interface Band {
  key: BandKey;
  /** The outcome whose glyph and tone the band wears. */
  outcome: OutcomeKey;
  form: BandForm;
  /** The big word, in Geist Pixel. */
  word: string;
  /** Whose problem this is, or the plain fact when that is not known, in one or two sentences. Always under the word. */
  kicker: string;
  /** The kicker in a few words, for a page that tells the rest right below. Null where the whole sentence is needed. */
  short: string | null;
  /** What gespann found, in one sentence or two. */
  reason: string | null;
  /** "27 of 30 checks passed, 2 failed, 1 blocked". Null when nothing was judged. */
  counts: string | null;
  /** For Blocked: the first thing the tester said the copy lacked, so the fix is in the band. */
  lacked: string | null;
  /** Why gespann did not accept the report, grouped by cause: the cause's sentence, then the report's own words. */
  problems: { cause: ProblemCause; lead: string; items: string[] }[];
  /** Filled only when the page offers the real next step; null when that happens elsewhere (fix and push). */
  primary: Action | null;
  secondary: Action[];
  /** Short lines under the reason: another run of the same commit, a newer run, a push that waits, notices. */
  notes: Note[];
  errorKind?: ErrorKind;
  /** The kicker as text and code spans, when it names something from the recipe (a proof check). */
  spans?: { kicker: Span[] };
}

/** Text, or a name to show in code type. */
export type Span = string | { code: string };

const flatSpans = (x: Span[]) => x.map((y) => (typeof y === "string" ? y : y.code)).join("");

/**
 * A line under the band's reason. `kind` says what it is; kinds the page does not know (a newer server's
 * notice) still show, as a plain note, so nothing a server sends is dropped or given a meaning it lacks.
 */
export interface Note {
  kind: string;
  text: string;
  /** Something to copy after the text, such as a command. */
  code?: string;
  /** A run the note points to. */
  run?: number;
}

/** What the tester judged, by what it means for the PR. */
export interface Tally {
  failed: number;
  blocked: number;
  onBase: number;
  passed: number;
  skipped: number;
  checks: number;
  goals: number;
  goalsMet: number;
  goalsMissed: number;
  goalsBlocked: number;
  targets: number;
  targetsMet: number;
  targetsMissed: number;
}

export function tally(checks: Check[], goals: Goal[] = [], refs: Reference[] = []): Tally {
  const targets = refs.filter((x) => x.target);
  return {
    failed: checks.filter((c) => c.result === "fail" && !c.pre_existing).length,
    onBase: checks.filter((c) => c.result === "fail" && !!c.pre_existing).length,
    blocked: checks.filter((c) => c.result === "blocked").length,
    passed: checks.filter((c) => c.result === "pass").length,
    skipped: checks.filter((c) => c.result === "not_applicable").length,
    checks: checks.length,
    goals: goals.length,
    goalsMet: goals.filter((g) => g.result === "met").length,
    goalsMissed: goals.filter((g) => g.result === "missed").length,
    goalsBlocked: goals.filter((g) => g.result === "blocked").length,
    targets: targets.length,
    targetsMet: targets.filter((x) => x.result === "met").length,
    targetsMissed: targets.filter((x) => x.result === "missed").length,
  };
}

/**
 * "2 checks and 1 issue goal": what is counted, named, so a count in the band and one over a list agree
 * at a glance. Kinds with zero are left out.
 */
export function named(n: { checks?: number; goals?: number; targets?: number }): string {
  const parts = [n.checks ? plural(n.checks, "check", "checks") : "", n.goals ? plural(n.goals, "issue goal", "issue goals") : "", n.targets ? plural(n.targets, "target image", "target images") : ""].filter(Boolean);
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : (parts[0] ?? "");
}

/** "27 of 30 checks passed, 2 failed, 1 blocked, 1 already broken on main. 1 of 2 issue goals met, 1 missed." */
export function countLine(t: Tally, base: string): string | null {
  const parts: string[] = [];
  if (t.checks) {
    const c = [`${t.passed} of ${t.checks} ${t.checks === 1 ? "check" : "checks"} passed`];
    if (t.failed) c.push(`${t.failed} failed`);
    if (t.blocked) c.push(`${t.blocked} blocked`);
    if (t.onBase) c.push(`${t.onBase} already broken on ${base}`);
    if (t.skipped) c.push(`${t.skipped} did not apply`);
    parts.push(`${c.join(", ")}.`);
  }
  if (t.goals) {
    const g = [`${t.goalsMet} of ${t.goals} issue ${t.goals === 1 ? "goal" : "goals"} met`];
    if (t.goalsMissed) g.push(`${t.goalsMissed} missed`);
    if (t.goalsBlocked) g.push(`${t.goalsBlocked} blocked`);
    parts.push(`${g.join(", ")}.`);
  }
  if (t.targets) parts.push(`${t.targetsMet} of ${t.targets} target ${t.targets === 1 ? "image" : "images"} matched${t.targetsMissed ? `, ${t.targetsMissed} did not` : ""}.`);
  return parts.length ? parts.join(" ") : null;
}

const ERRORS: { kind: ErrorKind; test: RegExp; reason: string }[] = [
  { kind: "recipe", test: /no saved recipe|could not copy the repository's recipe/i, reason: "The project has no saved test setup yet, so there was nothing to start." },
  { kind: "proof", test: /did not come over|could not hand .* to the tester/i, reason: "The test ran, but its screenshots or video did not reach gespann." },
  { kind: "code", test: /no longer in the repository|does not merge|could not (read|save|restore)|\bfetch|\bclone|checkout|\bgit\b/i, reason: "gespann could not get the code of this PR." },
  { kind: "app", test: /copy did not come up|did not start|app .*(exit|crash)|readiness|health ?check/i, reason: "The copy of your app did not start." },
  { kind: "sandbox", test: /sandbox|did not answer|no capacity|out of capacity|provider|machine/i, reason: "No sandbox came up, or it stopped answering." },
  { kind: "restart", test: /restart|interrupted|shut ?down|lost the job/i, reason: "gespann restarted while the test ran." },
  { kind: "tester", test: /codex|tester|agent|verdict|usage limit|quota|rate limit|credits|model/i, reason: "The tester stopped before it gave a verdict." },
];

export function errorKind(error: string | null): ErrorKind {
  const text = error ?? "";
  return ERRORS.find((e) => e.test.test(text))?.kind ?? "other";
}

export const ERROR_REASON: Record<ErrorKind, string> = {
  ...(Object.fromEntries(ERRORS.map((e) => [e.kind, e.reason])) as Record<Exclude<ErrorKind, "other">, string>),
  other: "gespann stopped with an error before the tester gave a verdict.",
};

/** What a person can do about each kind, in order. The first step is what the band's button does. */
export const ERROR_STEPS: Record<ErrorKind, string[]> = {
  app: ["Rerun. A start that timed out often comes up the second time.", "If it stops again, check the start command in Setup. The log below has the app's last lines."],
  recipe: ["Open Setup and prepare the environment. gespann tests the PR once it is ready."],
  sandbox: ["Rerun.", "If it stops again, the log below says where."],
  code: ["Rerun. If the branch was rewritten, push again and gespann tests the new head."],
  tester: ["Rerun.", "If it stops again, check the tester's account in Settings: it may have reached its usage limit."],
  proof: ["Rerun. The verdict needs its screenshots, so gespann did not give one without them."],
  restart: ["Rerun. The run was cut off when gespann restarted."],
  other: ["Rerun.", "If it stops again, the log below says where."],
};

/**
 * The steps for this user, by the band's role rules: a step they cannot take names who can. A rerun needs
 * GitHub write access, preparing the environment a project manager.
 */
export function errorSteps(kind: ErrorKind, role: ProjectRole): string[] {
  return ERROR_STEPS[kind].map((step) => {
    if (kind === "recipe" && role !== "manage") return step.replace("Open Setup and prepare the environment.", "Ask a project manager to prepare the environment in Setup.");
    return canRun(role) ? step : step.replace(/^Rerun\./, "Ask someone with GitHub write access to rerun.");
  });
}

/** What a merge conflict leaves to the PR's side, and the way out when no run starts, for this user. */
export function conflictHelp(role: ProjectRole): string {
  return `Resolving them is up to the PR's author or coding agent; gespann says so on the pull request, and to a coding agent connected over MCP. Once the branch is updated and pushed, gespann tests the new head. If no run starts (a draft, or a PR outside the recipe's triggers), ${canRun(role) ? "use Rerun" : "ask someone with GitHub write access to rerun"}.`;
}

const CANCEL: { test: RegExp; key: BandKey; kicker: string }[] = [
  { test: /superseded|newer push/i, key: "superseded", kicker: "A newer push replaced this run before it finished. This is not a verdict on the PR." },
  { test: /was merged|was closed/i, key: "closed", kicker: "The pull request was closed before this run started. Nothing was tested." },
  { test: /became a draft/i, key: "cancelled", kicker: "The pull request became a draft, so this run stopped. Nothing was judged." },
  { test: /changed target branch/i, key: "cancelled", kicker: "The pull request changed its target branch, so this run stopped. Nothing was judged." },
];

const PROBLEM_CAUSES: { cause: ProblemCause; test: RegExp; lead: string }[] = [
  { cause: "proof", test: /screenshot|proof|\.(png|jpe?g|webp|gif)\b|did not come over/i, lead: "Screenshots the result needs are missing." },
  { cause: "flag", test: /\bflag/i, lead: "A feature flag was not judged the way gespann requires." },
  { cause: "base", test: /\bbase\b|comparison/i, lead: "The comparison with the base branch gave no answer." },
];
const RULES_LEAD = "The report broke gespann's rules.";

export function problemCause(text: string): ProblemCause {
  return PROBLEM_CAUSES.find((p) => p.test.test(text))?.cause ?? "rules";
}

/** The problems of a report, grouped by cause in a fixed order, each with its sentence. */
export function problemsOf(problems: string[]): Band["problems"] {
  const order: ProblemCause[] = ["proof", "flag", "base", "rules"];
  return order.flatMap((cause) => {
    const items = problems.filter((p) => problemCause(p) === cause);
    return items.length ? [{ cause, lead: PROBLEM_CAUSES.find((p) => p.cause === cause)?.lead ?? RULES_LEAD, items }] : [];
  });
}

/** What the tester reported that fails with the change: checks, issue goals and target images. */
function failedWith(t: Tally) {
  return { checks: t.failed, goals: t.goalsMissed, targets: t.targetsMissed };
}

/**
 * The state of the band, from the run's data. The only place that decides it: `bandOf` adds the words.
 * Order matters: a run that never finished, never merged or never ran has nothing judged, whatever its
 * outcome says; a finished run is judged by what the tester's report holds and whether gespann accepted it.
 */
function bandKeyOf(r: RunDetail): BandKey {
  if (r.status === "running") return "running";
  if (outcomeOf(r) === "waiting") return "waiting";
  if (r.status === "queued") return "queued";
  if (r.status === "cancelled") return CANCEL.find((x) => x.test.test(r.error ?? ""))?.key ?? "cancelled";
  if (r.conflict) return "conflict";
  if (r.status === "failed") return "error";
  if (r.outcome === "SKIP") return r.ci_failed || /other checks failed first/i.test(r.error ?? "") ? "ci" : "skip";
  const j = r.verdict;
  const v = j?.verdict ?? null;
  // A finished run without the tester's report: nothing was judged.
  if (!v) return r.outcome === "PASS" ? "pass" : "rejected";
  const problems = j?.problems ?? [];
  if (problems.length) {
    const t = tally(v.checks ?? [], v.goals ?? [], v.references ?? []);
    const f = failedWith(t);
    // The tester itself reported something failing with the change: that stands as a verdict, the broken rules are a note.
    if (r.outcome === "FAIL" && v.verdict === "FAIL" && f.checks + f.goals + f.targets > 0) return "fail";
    return problems.every((p) => problemCause(p) === "proof") ? "proof" : "rejected";
  }
  if (r.outcome === "FAIL") return "fail";
  if (r.outcome === "BLOCKED") return "blocked";
  return "pass";
}

const sha = (s: string) => s.slice(0, 7);
const verb = (b: RunBrief) => (b.outcome === "PASS" ? "passed" : b.outcome === "FAIL" ? "failed" : b.outcome === "BLOCKED" ? "was blocked" : OUTCOMES[outcomeOf({ status: b.status, outcome: b.outcome, conflict: b.conflict ? "[]" : null })].word.toLowerCase());

/**
 * Another run of the same commit that came to a different verdict, said as a fact: which run, what it gave,
 * on which base when that differs, and which is newer. It never says which result is right: a flaky test and
 * a race in the PR look the same from here.
 */
function sameCommit(r: RunDetail, h: RunHistory): { note: Note; other: RunBrief } | null {
  if (r.status !== "done" || r.conflict || !r.outcome || r.outcome === "SKIP") return null;
  const judged = (b: RunBrief) => b.status === "done" && !b.conflict && (b.outcome === "PASS" || b.outcome === "FAIL" || b.outcome === "BLOCKED") && b.outcome !== r.outcome;
  const others = h.sameHead.filter(judged);
  // The nearest newer one first, otherwise the newest older one.
  const other = others.filter((b) => b.id > r.id).sort((a, b) => a.id - b.id)[0] ?? others.filter((b) => b.id < r.id).sort((a, b) => b.id - a.id)[0];
  if (!other) return null;
  const newer = other.id > r.id;
  const base = other.base && other.base !== r.base ? ` Run ${other.id} merged it onto ${r.base_ref} at ${sha(other.base)}, this run onto ${sha(r.base)}.` : "";
  return {
    other,
    note: { kind: "same-commit", text: `This commit ${verb(other)} in run ${other.id}.${base} The two results differ; ${newer ? `run ${other.id}` : "this run"} is the newer one.`, run: other.id },
  };
}

/** Notes on the PR's other runs: the same commit with another result, a newer run, a push that waits for a maintainer. */
function historyNotes(r: RunDetail, key: BandKey, same: ReturnType<typeof sameCommit>): Note[] {
  const h = r.history;
  if (!h) return [];
  const notes: Note[] = [];
  if (same) notes.push(same.note);
  const newest = h.newest;
  if (newest && newest.id !== same?.other.id) {
    const live = newest.status === "queued" || newest.status === "running";
    const doing = newest.status === "queued" ? "is queued for it" : "tests it now";
    if (key === "superseded") notes.push({ kind: "newer-run", text: live ? `Run ${newest.id} ${doing}.` : `Run ${newest.id} tested the newer push and ${verb(newest)}.`, run: newest.id });
    else
      notes.push({
        kind: "newer-run",
        text: live ? `A newer run of this PR is ${newest.status === "queued" ? "queued" : "running"}: run ${newest.id}.` : `This is not the newest run of this PR. Run ${newest.id} ${newest.head === r.head ? "tested the same commit" : `tested ${sha(newest.head)}`} and ${verb(newest)}.`,
        run: newest.id,
      });
  }
  if (h.awaitingApproval) notes.push({ kind: "fork-waits", text: `The newest push (${sha(h.awaitingApproval)}) comes from a fork and waits for a maintainer. To test it, a maintainer comments on the pull request:`, code: `/gespann test ${h.awaitingApproval}` });
  return notes;
}

/**
 * Notices the result and the run carry, in the band's words: verdict notes (e.g. a feature-flag scan that failed)
 * and the sentence on a tester credential that was inside the sandbox.
 */
function noticesOf(r: Pick<RunDetail, "verdict" | "credential_note">): Note[] {
  const j: Partial<Judged> = r.verdict ?? {};
  const out: Note[] = [];
  for (const text of j.notes ?? []) if (typeof text === "string" && text.trim()) out.push({ kind: "note", text: text.trim() });
  // Notes on feature flags that do not change the result (src/verify/verdict.ts).
  for (const text of j.flagNotes ?? []) if (typeof text === "string" && text.trim()) out.push({ kind: "flag-note", text: text.trim() });
  if (r.credential_note?.trim()) out.push({ kind: "credential", text: r.credential_note.trim() });
  return out;
}

/** The next step for Blocked: the setting the copy lacked, as exactly as the result names it. */
function fixAction(r: RunDetail, blocked: Check[]): Action | null {
  const lacking = blocked.filter((c) => c.fix && !c.pre_existing);
  const first = lacking[0];
  if (!first?.fix) return null;
  const fakes = r.verdict?.access?.filter((a) => !a.real && !a.recorded && !a.block) ?? [];
  const words = (s: string) => s.toLowerCase();
  // A faked service the tester named in its fix: its key row in Setup.
  const fake = fakes.find((a) => lacking.some((c) => words(c.fix ?? "").includes(words(a.name)) || words(c.fix ?? "").includes(words(a.about))));
  if (fake) return { kind: "setup", label: `Add the ${fake.about} key`, access: fake.name };
  if (first.gap === "data") return { kind: "setup", label: "Add the test data", section: "environment" };
  return { kind: "setup", label: "Fix the test copy", section: "environment" };
}

/** A quick check of a GitHub branch (docs/branch-check.md): there is no pull request to open, and only the agent asks for it again. */
export const isBranchCheck = (r: RunDetail) => !r.project.source && !!r.branch;

/** The band's words for a pull request, said of a branch. */
const ofBranch = (text: string) => text.replace(/\b(pull request|PR)\b/g, "branch");

/** Everything the band says about one run. */
export function bandOf(r: RunDetail): Band {
  const band = bandOfRun(r);
  if (!isBranchCheck(r)) return band;
  const possible = (a: Action | null): a is Action => !!a && a.kind !== "rerun" && a.kind !== "pr";
  band.kicker = ofBranch(band.kicker);
  if (band.short) band.short = ofBranch(band.short);
  band.primary = possible(band.primary) ? band.primary : null;
  band.secondary = band.secondary.filter(possible);
  band.notes = band.notes.filter((n) => n.kind !== "role" || !/rerun/.test(n.text));
  return band;
}

function bandOfRun(r: RunDetail): Band {
  const key = bandKeyOf(r);
  const { form, word, outcome } = BANDS[key];
  const v = r.verdict?.verdict ?? null;
  const t = tally(v?.checks ?? [], v?.goals ?? [], v?.references ?? []);
  const pr = !r.project.source && !r.branch;
  const open: Action[] = pr ? [{ kind: "pr", label: "Open pull request" }] : [];
  const rerun: Action = { kind: "rerun", label: "Rerun" };
  const problems = problemsOf(r.verdict?.problems ?? []);
  /** The band leads with flags the copy never switched on. */
  let flagsLead = false;
  const band: Band = {
    key,
    form,
    word,
    outcome,
    kicker: "",
    short: null,
    reason: v?.summary?.trim() || null,
    counts: v ? countLine(t, r.base_ref) : null,
    lacked: null,
    problems: [],
    primary: null,
    secondary: [],
    notes: [],
  };

  switch (key) {
    case "running": {
      const p = r.progress;
      const done = p?.checks.filter((c) => c.result).length ?? 0;
      const bad = p?.checks.filter((c) => c.result === "fail").length ?? 0;
      const blocked = p?.checks.filter((c) => c.result === "blocked").length ?? 0;
      const so = [bad && `${bad} failed`, blocked && `${blocked} blocked`].filter(Boolean).join(", ");
      band.kicker = "The tester is working through the change now. This page updates by itself.";
      band.counts = p?.checks.length ? `${done} of ${p.checks.length} checks done${so ? `, ${so} so far` : ""}.` : null;
      band.reason = null;
      band.secondary = open;
      break;
    }
    case "waiting": {
      const w = r.proof_wait;
      if (w) {
        // The saved recipe's proof check is what the run waits for: name it, and where it stands now.
        const { lead, now } = proofWaitCopy(w);
        const kicker: Span[] = [lead[0], { code: w.check }, lead[1]];
        Object.assign(band, { kicker: flatSpans(kicker), reason: now, secondary: open, spans: { kicker } });
        break;
      }
      Object.assign(band, { kicker: "This run starts once the PR's other checks have passed. It holds no sandbox meanwhile.", reason: null, secondary: open });
      break;
    }
    case "queued":
      Object.assign(band, { kicker: "This run waits for a free sandbox and starts by itself.", reason: null, secondary: open });
      break;
    case "superseded":
    case "cancelled":
    case "closed": {
      const c = CANCEL.find((x) => x.test.test(r.error ?? ""));
      const newest = r.history?.newest;
      band.kicker = c?.kicker ?? "Someone stopped this run before it finished. Nothing was judged.";
      band.reason = null;
      band.counts = null;
      // A superseded run leads to the run that replaced it; a cancelled one can start again; a closed PR has nothing left to test.
      band.primary = key === "superseded" ? (newest ? { kind: "run", label: `Open run ${newest.id}`, id: newest.id } : null) : key === "closed" ? null : rerun;
      band.secondary = open;
      break;
    }
    case "conflict":
      Object.assign(band, {
        kicker: `Nothing was tested: the PR does not merge onto ${r.base_ref}. Update the branch and push, and gespann tests the new head.`,
        reason: null,
        counts: null,
        secondary: [...open, rerun],
      });
      break;
    case "error": {
      const kind = errorKind(r.error);
      const setup: Action = { kind: "setup", label: "Open setup", section: "environment" };
      Object.assign(band, {
        kicker: "gespann could not test this PR, so nothing was tested. This is not a verdict on the PR.",
        reason: ERROR_REASON[kind],
        counts: null,
        primary: kind === "recipe" ? setup : rerun,
        secondary: [...(kind === "app" ? [setup] : []), ...open],
        errorKind: kind,
      });
      break;
    }
    case "ci": {
      const stop = r.proof_stop;
      if (stop) {
        // A proof check the recipe names stopped the run: say which, and what to do, instead of "other checks".
        const { fact, fix } = proofCopy(stop);
        const kicker: Span[] = [fact[0], { code: stop.check }, fact[1]];
        Object.assign(band, { word: stop.state === "failed" ? "Proof check failed" : "No proof result", kicker: flatSpans(kicker), reason: fix, counts: null, secondary: [...open, rerun], spans: { kicker } });
        break;
      }
      const names = r.ci_failed ? parseList(r.ci_failed) : [];
      Object.assign(band, { kicker: `The PR's other checks failed first${names.length ? `: ${names.join(", ")}` : ""}. gespann tests once they pass.`, reason: null, counts: null, secondary: [...open, rerun] });
      break;
    }
    case "skip":
      Object.assign(band, { kicker: "Nothing in this change needed a test in the app.", reason: v?.summary?.trim() || r.error || null, secondary: [...open, rerun] });
      break;
    case "proof":
    case "rejected":
      Object.assign(band, {
        kicker: key === "proof" ? "Not a verdict on your PR: the report lacks screenshots its result needs." : "Not a verdict on your PR: gespann could not accept the tester's report.",
        // The tester's own summary is the claim gespann did not accept: the problems say why instead.
        reason: v ? null : "The tester left no report gespann could read.",
        counts: null,
        problems,
        primary: rerun,
        secondary: open,
      });
      break;
    case "blocked": {
      const checks = v?.checks ?? [];
      const blocked = checks.filter((c) => c.result === "blocked");
      const lacking = blocked.filter((c) => c.fix && !c.pre_existing);
      const unconfirmed = blocked.filter((c) => c.pre_existing);
      const fake = r.verdict?.access?.some((a) => !a.real && !a.recorded);
      const fix = fixAction(r, blocked);
      band.lacked = lacking[0]?.fix ?? null;
      const flags = v?.untestedFlags ?? [];
      if (flags.length && !lacking.length && !unconfirmed.length) {
        // The run passed or skipped, but the copy never switched on a flag the PR touches (src/verify/verdict.ts).
        band.kicker = `Not a verdict on your code: the test copy never switched on ${flags.length === 1 ? "the feature flag" : `${flags.length} feature flags`} the PR touches, so the result cannot pass.`;
        // The tester's reason per flag, as the run's flag list gives it.
        const why = flags.map((f) => `${f}: ${v?.flags?.find((x) => x.flag === f)?.why ?? "not tested"}.`).join(" ");
        band.lacked = `a flags.switch command in the recipe that switches ${flags.join(", ")} on the copy. ${why}`;
        band.primary = { kind: "setup", label: "Fix the test copy", section: "environment" };
        band.secondary = [rerun, ...open];
        flagsLead = true;
      } else if (unconfirmed.length && !lacking.length) {
        // A failure the tester put down to the base branch, where the comparison gave no answer.
        band.kicker = `Not a verdict yet: ${plural(unconfirmed.length, "check", "checks")} failed with your change, and gespann could not compare ${unconfirmed.length === 1 ? "it" : "them"} with ${r.base_ref}.`;
        band.primary = rerun;
        band.secondary = open;
      } else if (lacking.length) {
        band.kicker = "Not a verdict on your code: the test copy of the app lacked something the tester needed.";
        if (r.fork && fix?.kind === "setup" && fix.access) {
          // A fork never gets the project's keys, so a rerun blocks the same way.
          band.kicker += " A pull request from a fork never gets the project's keys, so a rerun blocks the same way.";
          band.secondary = open;
        } else {
          band.primary = fix;
          band.secondary = [rerun, ...open];
        }
      } else if (!blocked.length && !flags.length && checks.some((c) => c.focus && c.result === "fail" && c.pre_existing) && !checks.some((c) => c.focus && c.result === "pass")) {
        // Every focus check failed at a step the PR does not reach, the same way on the base (`unshown` in src/verify/verdict.ts).
        band.kicker = `Not a verdict on your code: the change could not be shown. An earlier step fails on ${r.base_ref} without your change too.`;
        band.primary = rerun;
        band.secondary = open;
      } else {
        band.kicker = `The tester could not finish ${plural(t.blocked + t.goalsBlocked || 1, "check", "checks")} in the test copy and did not say what was missing.`;
        band.secondary = [{ kind: "setup", label: "Open setup", section: "environment" }, ...(r.fork && fake ? [] : [rerun]), ...open];
      }
      break;
    }
    case "fail": {
      const what = named(failedWith(t)) || "the tester's checks";
      band.kicker = `A verdict on this PR: ${what} failed with your change. Fix ${t.failed + t.goalsMissed + t.targetsMissed === 1 ? "it" : "them"} and push, and gespann tests the new head.`;
      band.short = "Something in this change does not work.";
      band.secondary = [...open, rerun];
      if (problems.length) band.notes.push({ kind: "rules", text: `gespann did not accept all of the report: ${problems.flatMap((p) => p.items).join(" ")}` });
      break;
    }
    case "pass":
      band.kicker = t.onBase
        ? `A verdict on this PR: the checks of your change passed. ${t.onBase === 1 ? "One check fails" : `${t.onBase} checks fail`} on ${r.base_ref} too, without your change, so ${t.onBase === 1 ? "it does" : "they do"} not count against the PR.`
        : "A verdict on this PR: everything the tester checked worked.";
      if (!t.onBase) band.short = "Everything the tester checked works.";
      band.secondary = [...open, rerun];
      break;
  }

  // Flags never switched on, where the band does not already lead with them: they keep the run from passing.
  const untested = r.verdict?.verdict?.untestedFlags ?? [];
  if (untested.length && !flagsLead) {
    for (const flag of untested) band.notes.push({ kind: "flag-untested", text: `The feature flag ${flag} was never switched on: ${r.verdict?.verdict?.flags?.find((f) => f.flag === flag)?.why ?? "not tested"}. This blocks the result.` });
  }
  const same = r.history ? sameCommit(r, r.history) : null;
  band.notes.push(...historyNotes(r, key, same), ...noticesOf(r));
  // A newer run of the same commit came to another result: what this one asked for is already past, so the
  // band asks for no fix; the note leads to that run.
  if (key === "blocked" && same && same.other.id > r.id) {
    band.primary = null;
    band.secondary = [rerun, ...open];
  }
  // A result that no longer counts leads with that, and asks for no work on it.
  const finished = r.status === "done" || r.status === "failed";
  if (r.obsolete && finished) {
    band.kicker = `This result no longer counts: the pull request changed its target branch since. ${band.kicker}`;
    band.short = null;
    band.primary = null;
    band.secondary = [rerun, ...open];
  }
  // What this user may do (src/server/access): a rerun needs GitHub write access, a key needs a project
  // manager, and only a manager can change the setup, so for anyone else it is no filled step.
  if (!canRun(r.role)) {
    const had = band.primary?.kind === "rerun" || band.secondary.some((a) => a.kind === "rerun");
    if (band.primary?.kind === "rerun") band.primary = null;
    band.secondary = band.secondary.filter((a) => a.kind !== "rerun");
    if (had) band.notes.push({ kind: "role", text: "GitHub write access is required to rerun." });
  }
  if (r.role !== "manage" && band.primary?.kind === "setup") {
    const p = band.primary;
    band.primary = null;
    if (p.access) band.notes.push({ kind: "role", text: "Ask a project manager to store a key." });
    else band.secondary = [{ ...p, label: "Open setup" }, ...band.secondary];
  }
  return band;
}

/** A JSON list of names, or nothing when it does not parse. */
function parseList(json: string): string[] {
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
