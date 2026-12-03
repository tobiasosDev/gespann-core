// What a run's page says first: the band's form, word, one sentence on whose problem it is, the
// counts, and the one next step. No React or DOM here, so tests import it directly. See web/DESIGN.md.

import type { Check, Goal, Reference, RunDetail, RunHistory, RunBrief } from "./api.ts";
import { OUTCOMES, outcomeOf, type OutcomeKey } from "./outcome.ts";

/**
 * Whose problem the band reports, drawn as a form as well as a colour:
 * `verdict` a solid band (the tester judged the PR), `copy` a hatched edge (the test copy lacked
 * something), `untested` a dashed outline on grey (nothing was judged), `live` still changing.
 */
export type BandForm = "verdict" | "copy" | "untested" | "live";

export type BandKey =
  | "pass"
  | "fail"
  | "rejected"
  | "blocked"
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

/** Why gespann could not test, from the error it wrote (orchestrator/src/jobs). */
export type ErrorKind = "app" | "recipe" | "sandbox" | "code" | "tester" | "proof" | "restart" | "other";

/** The next step. `pr` and `setup` and `run` are links; `rerun` starts a new run of the PR's head. */
export type Action =
  | { kind: "pr"; label: string }
  | { kind: "setup"; label: string; access?: string }
  | { kind: "rerun"; label: string }
  | { kind: "run"; label: string; id: number };

export interface Band {
  key: BandKey;
  /** The outcome whose glyph and tone the band wears. */
  outcome: OutcomeKey;
  form: BandForm;
  /** The big word, in Geist Pixel. */
  word: string;
  /** Whose problem this is, in one sentence. Always the line under the word. */
  kicker: string;
  /** What gespann found, in one sentence or two. */
  reason: string | null;
  /** "27 of 30 checks passed, 2 failed, 1 blocked". Null when nothing was judged. */
  counts: string | null;
  primary: Action | null;
  secondary: Action[];
  /** Short lines under the reason: a newer run, a false alarm, a push that waits for a maintainer. */
  notes: Note[];
  errorKind?: ErrorKind;
}

export interface Note {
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
  };
}

/** "27 of 30 checks passed, 2 failed, 1 blocked, 1 already broken on main. 1 of 2 issue goals met." */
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
  if (t.goals) parts.push(`${t.goalsMet} of ${t.goals} issue ${t.goals === 1 ? "goal" : "goals"} met.`);
  if (t.targets) parts.push(`${t.targetsMet} of ${t.targets} target ${t.targets === 1 ? "image" : "images"} matched.`);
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
  sandbox: ["Rerun. This happened on gespann's side, not in your PR."],
  code: ["Rerun. If the branch was rewritten, push again and gespann tests the new head."],
  tester: ["Rerun.", "If it stops again, check the tester's account in Settings: it may have reached its usage limit."],
  proof: ["Rerun. The verdict needs its screenshots, so gespann did not give one without them."],
  restart: ["Rerun. The run was cut off when gespann restarted."],
  other: ["Rerun.", "If it stops again, the log below says where."],
};

const CANCEL: { test: RegExp; key: BandKey; kicker: string }[] = [
  { test: /superseded|newer push/i, key: "superseded", kicker: "A newer push replaced this run before it finished. This is not a verdict on the PR." },
  { test: /was merged|was closed/i, key: "closed", kicker: "The pull request was closed before this run started. Nothing was tested." },
  { test: /became a draft/i, key: "cancelled", kicker: "The pull request became a draft, so this run stopped. Nothing was judged." },
  { test: /changed target branch/i, key: "cancelled", kicker: "The pull request changed its target branch, so this run stopped. Nothing was judged." },
];

const sha = (s: string) => s.slice(0, 7);

/** Notes on the PR's other runs: a newer one, a false alarm, a push that waits for a maintainer. */
function notesOf(r: RunDetail, h: RunHistory | undefined, key: BandKey, failedOrBlocked: boolean): { notes: Note[]; passedLater: RunBrief | null } {
  const notes: Note[] = [];
  if (!h) return { notes, passedLater: null };
  const word = (b: RunBrief) => OUTCOMES[outcomeOf({ status: b.status, outcome: b.outcome, conflict: b.conflict ? "[]" : null })].word.toLowerCase();
  // The same commit passed on a later run: this failure did not come from the code.
  const passedLater = failedOrBlocked ? (h.sameHead.find((b) => b.id > r.id && b.status === "done" && b.outcome === "PASS") ?? null) : null;
  if (passedLater) notes.push({ text: `Run ${passedLater.id} tested the same commit and passed, so this result was likely a false alarm.`, run: passedLater.id });
  // This run passed on a commit an earlier run failed: that one was the false alarm.
  const failedBefore = r.status === "done" && r.outcome === "PASS" ? h.sameHead.find((b) => b.id < r.id && b.status === "done" && (b.outcome === "FAIL" || b.outcome === "BLOCKED")) : undefined;
  if (failedBefore) notes.push({ text: `This is a retest: run ${failedBefore.id} of the same commit ${word(failedBefore)}. This run passed, so that result was likely a false alarm.`, run: failedBefore.id });
  const newest = h.newest;
  if (newest && newest.id !== passedLater?.id && key !== "superseded") {
    const live = newest.status === "queued" || newest.status === "running";
    notes.push({ text: live ? `A newer run of this PR is ${newest.status === "queued" ? "queued" : "running"}: run ${newest.id}.` : `This is not the newest run of this PR. Run ${newest.id} ${newest.head === r.head ? "tested the same commit" : `tested ${sha(newest.head)}`} and ${word(newest)}.`, run: newest.id });
  }
  if (h.awaitingApproval) notes.push({ text: `The newest push (${sha(h.awaitingApproval)}) comes from a fork and waits for a maintainer. To test it, a maintainer comments on the pull request:`, code: `/gespann test ${h.awaitingApproval}` });
  return { notes, passedLater };
}

/** Everything the band says about one run. */
export function bandOf(r: RunDetail): Band {
  const outcome = outcomeOf(r);
  const v = r.verdict?.verdict ?? null;
  const t = tally(v?.checks ?? [], v?.goals ?? [], v?.references ?? []);
  const counts = v ? countLine(t, r.base_ref) : null;
  const pr = !r.project.source;
  const open: Action[] = pr ? [{ kind: "pr", label: "Open pull request" }] : [];
  const rerun: Action = { kind: "rerun", label: "Rerun" };
  const problems = r.verdict?.problems ?? [];
  const base = { outcome, counts, reason: v?.summary?.trim() || null, notes: [] as Note[] };
  const finished = r.status === "done" || r.status === "failed";
  const judged = r.status === "done" && !r.conflict && (r.outcome === "FAIL" || r.outcome === "BLOCKED");
  let band: Band;

  if (r.status === "running") {
    const p = r.progress;
    const done = p?.checks.filter((c) => c.result).length ?? 0;
    const bad = p?.checks.filter((c) => c.result === "fail").length ?? 0;
    const blocked = p?.checks.filter((c) => c.result === "blocked").length ?? 0;
    const so = [bad && `${bad} failed`, blocked && `${blocked} blocked`].filter(Boolean).join(", ");
    band = {
      ...base,
      key: "running",
      form: "live",
      word: "Running",
      kicker: "The tester is working through the change now. This page updates by itself.",
      counts: p?.checks.length ? `${done} of ${p.checks.length} checks done${so ? `, ${so} so far` : ""}.` : null,
      reason: null,
      primary: null,
      secondary: open,
    };
  } else if (outcome === "waiting") {
    band = { ...base, key: "waiting", form: "live", word: "Waiting for checks", kicker: "This run starts once the PR's other checks have passed. It holds no sandbox meanwhile.", reason: null, primary: null, secondary: open };
  } else if (r.status === "queued") {
    band = { ...base, key: "queued", form: "live", word: "Queued", kicker: "This run waits for a free sandbox and starts by itself.", reason: null, primary: null, secondary: open };
  } else if (r.status === "cancelled") {
    const c = CANCEL.find((x) => x.test.test(r.error ?? ""));
    const key = c?.key ?? "cancelled";
    const newest = r.history?.newest;
    // A superseded run points to the run that replaced it; a closed PR has nothing left to test.
    const primary: Action | null = key === "superseded" ? (newest ? { kind: "run", label: `Open run ${newest.id}`, id: newest.id } : (open[0] ?? null)) : key === "closed" ? null : rerun;
    band = {
      ...base,
      key,
      outcome: key === "superseded" ? "superseded" : "cancelled",
      form: "untested",
      word: key === "superseded" ? "Superseded" : "Cancelled",
      kicker: c?.kicker ?? "Someone stopped this run before it finished. Nothing was judged.",
      reason: null,
      counts: null,
      primary,
      secondary: primary?.kind === "pr" ? [] : open,
    };
  } else if (r.conflict) {
    band = {
      ...base,
      key: "conflict",
      form: "untested",
      word: "Merge conflict",
      kicker: `Nothing was tested: the PR does not merge onto ${r.base_ref}. Update the branch and push, and gespann tests the new head.`,
      reason: null,
      counts: null,
      primary: open[0] ?? rerun,
      secondary: open.length ? [rerun] : [],
    };
  } else if (r.status === "failed") {
    const kind = errorKind(r.error);
    const setup: Action = { kind: "setup", label: "Open setup" };
    band = {
      ...base,
      key: "error",
      form: "untested",
      word: OUTCOMES.error.word,
      kicker: "gespann could not test this PR, so nothing was tested. This is not a verdict on the PR.",
      reason: ERROR_REASON[kind],
      counts: null,
      primary: kind === "recipe" ? setup : rerun,
      secondary: [...(kind === "app" ? [setup] : []), ...open],
      errorKind: kind,
    };
  } else if (r.outcome === "SKIP" && (r.ci_failed || /other checks failed first/i.test(r.error ?? ""))) {
    const names = r.ci_failed ? parseList(r.ci_failed) : [];
    band = {
      ...base,
      key: "ci",
      outcome: "waiting",
      form: "untested",
      word: OUTCOMES.waiting.word,
      kicker: `The PR's other checks failed first${names.length ? `: ${names.join(", ")}` : ""}. gespann tests once they pass.`,
      reason: null,
      counts: null,
      primary: open[0] ?? rerun,
      secondary: open.length ? [rerun] : [],
    };
  } else if (r.outcome === "SKIP") {
    band = { ...base, key: "skip", form: "verdict", word: "Skipped", kicker: "Nothing in this change needed a test in the app.", reason: v?.summary?.trim() || r.error || null, primary: open[0] ?? null, secondary: [rerun] };
  } else if (r.outcome === "BLOCKED" && problems.length) {
    band = {
      ...base,
      key: "proof",
      form: "copy",
      word: "Blocked",
      kicker: "The tester's screenshots did not all reach gespann, so there is no verdict on the PR.",
      primary: rerun,
      secondary: open,
    };
  } else if (r.outcome === "BLOCKED") {
    const fake = r.verdict?.access?.find((a) => !a.real && !a.recorded);
    band = {
      ...base,
      key: "blocked",
      form: "copy",
      word: "Blocked",
      kicker: "Not a verdict on your code: the test copy of the app lacked something the tester needed.",
      primary: r.fork ? rerun : { kind: "setup", label: "Fix the test copy", ...(fake ? { access: fake.name } : {}) },
      secondary: r.fork ? open : [rerun, ...open],
    };
  } else if (r.outcome === "FAIL" && problems.length) {
    band = {
      ...base,
      key: "rejected",
      form: "verdict",
      word: "Failed",
      kicker: "The tester's report broke gespann's rules, so this run counts as failed. The checks below may still be right.",
      // The checks' own counts would read as a pass next to the word Failed; the list below has them.
      counts: null,
      primary: rerun,
      secondary: open,
    };
  } else if (r.outcome === "FAIL") {
    band = {
      ...base,
      key: "fail",
      form: "verdict",
      word: "Failed",
      kicker: "Your PR broke something the tester checked. Fix it and push: gespann tests the new head, and your coding agent gets this report over MCP.",
      primary: open[0] ?? null,
      secondary: [rerun],
    };
  } else {
    band = {
      ...base,
      key: "pass",
      form: "verdict",
      word: "Passed",
      kicker: t.onBase
        ? `Your change works. ${t.onBase === 1 ? "One check fails" : `${t.onBase} checks fail`} on ${r.base_ref} too, without your change, so ${t.onBase === 1 ? "it does" : "they do"} not count against the PR.`
        : "Everything the tester checked in this change worked.",
      primary: open[0] ?? null,
      secondary: [rerun],
    };
  }

  const { notes, passedLater } = notesOf(r, r.history, band.key, judged);
  band.notes = [...notes];
  if (r.obsolete && finished) band.notes.push({ text: "The pull request changed its target branch since, so this result no longer counts." });
  // A later pass of the same commit is the better next step than a fix.
  if (passedLater) {
    band.kicker = `Likely not your PR's fault: run ${passedLater.id} tested the same commit and passed. Look at the proof below before you change code.`;
    band.notes = band.notes.filter((n) => n.run !== passedLater.id);
    band.primary = { kind: "run", label: `Open run ${passedLater.id}`, id: passedLater.id };
    band.secondary = [...band.secondary.filter((a) => a.kind !== "pr"), ...(pr ? open : [])];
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
