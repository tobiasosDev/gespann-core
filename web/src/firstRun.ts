import type { ProjectRow } from "./api.ts";

/**
 * Where a first-run step stands. `now` is the user's turn: the one action to take is shown. `working` is gespann's
 * turn (the setup builds the copy): a spinner, nothing to do. `failed` needs the user again, `later` waits for an
 * earlier step.
 */
export type StepState = "done" | "now" | "working" | "failed" | "later";

export interface FirstRunSteps {
  /** Connect a tester, install the GitHub App, add a repository, set up the copy, test a pull request. */
  states: [StepState, StepState, StepState, StepState, StepState];
  /** The project the steps talk about: the one furthest along. */
  lead: ProjectRow | undefined;
  /** In step 5: testing is off, so the action is Start; otherwise it is to open a pull request. */
  needsStart: boolean;
}

/** A ready project that tests first, then one that is ready but paused, one that sets up, one that failed. */
const rank = (p: ProjectRow) => (p.setup === "ready" ? (p.active ? 0 : 1) : p.setup === "running" || p.setup === "queued" ? 2 : p.setup === "failed" ? 3 : 4);

/** The five steps from sign-in to the first verdict, from what the user has connected and added. */
export function firstRunSteps(agentReady: boolean, installed: boolean, projects: ProjectRow[]): FirstRunSteps {
  const lead = [...projects].sort((a, b) => rank(a) - rank(b))[0];
  const ready = lead?.setup === "ready";
  const settingUp = lead?.setup === "running" || lead?.setup === "queued";
  const s1: StepState = agentReady ? "done" : "now";
  const s2: StepState = installed ? "done" : agentReady ? "now" : "later";
  const s3: StepState = lead ? "done" : agentReady && installed ? "now" : "later";
  // A setup that has not started yet starts on its own once a tester is connected.
  const s4: StepState = !lead ? "later" : ready ? "done" : lead.setup === "failed" ? "failed" : settingUp || agentReady ? "working" : "later";
  // Once the copy is ready, testing waits for the user: either Start, or a pull request to open. Never a spinner.
  const s5: StepState = ready ? "now" : "later";
  return { states: [s1, s2, s3, s4, s5], lead, needsStart: ready && !lead.active };
}
