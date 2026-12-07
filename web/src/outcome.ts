// The one vocabulary for how a run, a PR or a check stands: its word, tone, icon and meaning.
// No React or DOM here, so the server's PR comment code, scripts and tests can import it too.
// The app draws it with OutcomeBadge and VerdictMark (components/ui/outcome.tsx). See web/DESIGN.md.

import { result, type RunLike } from "./runs.ts";

/** A colour role from the token file (index.css), never a colour. */
export type OutcomeTone = "ok" | "bad" | "warn" | "info" | "muted";

/** The icon's meaning; the app maps it to a glyph, the PR comment to its badge image. */
export type OutcomeIcon = "check" | "cross" | "dash" | "skip" | "untested" | "split" | "live" | "clock" | "hourglass" | "replaced" | "stop";

export type OutcomeKey = "pass" | "fail" | "blocked" | "skip" | "error" | "conflict" | "running" | "queued" | "waiting" | "superseded" | "cancelled";

export interface OutcomeInfo {
  /** The word users read everywhere, in sentence case: badges, lists, counts, the PR comment's alt text. */
  word: string;
  /** The verdict in capitals, only for the four verdicts and only inside the verdict mark. */
  mark: "PASS" | "FAIL" | "BLOCKED" | "SKIP" | null;
  tone: OutcomeTone;
  icon: OutcomeIcon;
  /** The PR comment's status image (`/badges/<name>.svg`, web/src/brand.ts). */
  badge: "pass" | "fail" | "blocked" | "skip" | "untested";
  /** One plain sentence: what happened and what it means for the PR. */
  means: string;
  /** Still changing: the run waits or works. */
  live: boolean;
}

export const OUTCOMES: Record<OutcomeKey, OutcomeInfo> = {
  pass: { word: "Passed", mark: "PASS", tone: "ok", icon: "check", badge: "pass", live: false, means: "The tester checked the change and everything it tried worked." },
  fail: { word: "Failed", mark: "FAIL", tone: "bad", icon: "cross", badge: "fail", live: false, means: "The tester found something in the change that does not work." },
  blocked: {
    word: "Blocked",
    mark: "BLOCKED",
    tone: "warn",
    icon: "dash",
    badge: "blocked",
    live: false,
    means: "The tester could not finish a check because the copy of the app was missing something, such as data, a key or a service.",
  },
  skip: { word: "Skipped", mark: "SKIP", tone: "muted", icon: "skip", badge: "skip", live: false, means: "Nothing in this change needed a test in the app." },
  error: {
    word: "Could not test",
    mark: null,
    tone: "muted",
    icon: "untested",
    badge: "untested",
    live: false,
    means: "gespann broke off before the tester gave a verdict. This is not a verdict on the PR: rerun it, or open the log.",
  },
  conflict: { word: "Merge conflict", mark: null, tone: "muted", icon: "split", badge: "skip", live: false, means: "The PR does not merge onto its base branch, so nothing was tested. Update the branch and push." },
  running: { word: "Running", mark: null, tone: "info", icon: "live", badge: "skip", live: true, means: "The tester is working through the change now." },
  queued: { word: "Queued", mark: null, tone: "muted", icon: "clock", badge: "skip", live: true, means: "The run waits for a free sandbox." },
  waiting: { word: "Waiting for checks", mark: null, tone: "muted", icon: "hourglass", badge: "skip", live: true, means: "The run starts once the PR's other checks have passed." },
  superseded: { word: "Superseded", mark: null, tone: "muted", icon: "replaced", badge: "skip", live: false, means: "A newer push replaced this run before it finished." },
  cancelled: { word: "Cancelled", mark: null, tone: "muted", icon: "stop", badge: "skip", live: false, means: "Someone stopped this run before it finished." },
};

/** The four verdicts a finished test can give, in the order of their weight. */
export const VERDICTS = ["fail", "blocked", "pass", "skip"] as const satisfies readonly OutcomeKey[];

const BY_VERDICT = { PASS: "pass", FAIL: "fail", BLOCKED: "blocked", SKIP: "skip" } as const;

/** The key for a verdict as the API and the verify runner spell it. */
export function verdictKey(v: "PASS" | "FAIL" | "BLOCKED" | "SKIP"): OutcomeKey {
  return BY_VERDICT[v];
}

/** Where one run stands. A queued run that waits for the PR's other checks is `waiting`. */
export function outcomeOf(run: Pick<RunLike, "status" | "outcome" | "conflict"> & { waitingForChecks?: boolean }): OutcomeKey {
  const r = result(run);
  if (r === "queued" && run.waitingForChecks) return "waiting";
  return r;
}

/** "3 passed, 1 failed": counts in the same words, lower case inside a sentence. Zero counts are left out. */
export function countText(counts: Partial<Record<OutcomeKey, number>>): string {
  return (Object.keys(OUTCOMES) as OutcomeKey[])
    .filter((k) => (counts[k] ?? 0) > 0)
    .map((k) => `${counts[k]} ${OUTCOMES[k].word.toLowerCase()}`)
    .join(", ");
}
