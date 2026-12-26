// The one vocabulary for how a run, a PR or a check stands: its word, tone, icon and meaning.
// No React or DOM here, so the server's PR comment code, scripts and tests can import it too.
// The app draws it with OutcomeBadge and OutcomeIcon (components/ui/outcome.tsx). See web/DESIGN.md.

import { result, type RunLike } from "./runs.ts";

/** A colour role from the token file (index.css), never a colour. */
export type OutcomeTone = "ok" | "bad" | "warn" | "info" | "muted";

/** The icon's meaning; the app maps it to a glyph, the PR comment to its badge image. */
export type OutcomeIcon = "check" | "cross" | "dash" | "skip" | "untested" | "split" | "live" | "clock" | "hourglass" | "replaced" | "stop";

export type OutcomeKey = "pass" | "fail" | "blocked" | "skip" | "error" | "conflict" | "running" | "queued" | "waiting" | "superseded" | "cancelled";

export interface OutcomeInfo {
  /** The word users read everywhere, in sentence case: badges, lists, counts, the PR comment's alt text. */
  word: string;
  tone: OutcomeTone;
  icon: OutcomeIcon;
  /** One plain sentence: what happened and what it means for the PR. */
  means: string;
}

export const OUTCOMES: Record<OutcomeKey, OutcomeInfo> = {
  pass: { word: "Passed", tone: "ok", icon: "check", means: "The tester checked the change and everything it tried worked." },
  fail: { word: "Failed", tone: "bad", icon: "cross", means: "The tester found something in the change that does not work." },
  blocked: {
    word: "Blocked",
    tone: "warn",
    icon: "dash",
    means: "The tester could not finish a check because the copy of the app was missing something, such as data, a key or a service.",
  },
  skip: { word: "Skipped", tone: "muted", icon: "skip", means: "Nothing in this change needed a test in the app." },
  error: {
    word: "Could not test",
    tone: "muted",
    icon: "untested",
    means: "gespann broke off before the tester gave a verdict. This is not a verdict on the PR: rerun it, or open the log.",
  },
  conflict: { word: "Merge conflict", tone: "muted", icon: "split", means: "The PR does not merge onto its base branch, so nothing was tested. Update the branch and push." },
  running: { word: "Running", tone: "info", icon: "live", means: "The tester is working through the change now." },
  queued: { word: "Queued", tone: "muted", icon: "clock", means: "The run waits for a free sandbox." },
  waiting: { word: "Waiting for checks", tone: "muted", icon: "hourglass", means: "The run starts once the PR's other checks have passed." },
  superseded: { word: "Superseded", tone: "muted", icon: "replaced", means: "A newer push replaced this run before it finished." },
  cancelled: { word: "Cancelled", tone: "muted", icon: "stop", means: "Someone stopped this run before it finished." },
};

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
