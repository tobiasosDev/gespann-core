import type { PddSource, ProofStop, ProofWait } from "./api.ts";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const AS_USUAL = " The regular checks ran as usual.";

/**
 * What the run page says about an opted-in PDD Kit report: a short count and one note around the file name
 * (`lead` + file + `tail`). The same words as `pddCopy` in src/verify/pdd.ts, which the PR comment and MCP
 * use; test/pdd.test.ts compares them. It never quotes the report and never claims it is right.
 */
export function pddCopy(p: PddSource, related: number): { count: string; lead: string; tail: string } {
  const counts = related === 1 ? "It counts like any other check." : "They count like any other check.";
  const none = ` No additional check from it was recorded.${AS_USUAL}`;
  switch (p.state) {
    case "used":
      return related > 0
        ? { count: `${plural(related, "check")} from it`, lead: "gespann read ", tail: `, and the tester added ${plural(related, "browser check")} for assumptions it leaves open. ${counts}` }
        : { count: "no check from it", lead: "gespann read ", tail: `.${none}` };
    case "changed": {
      const held = p.ignored > 0 ? `held back ${plural(p.ignored, "hint")} from it` : "held back its changed hints";
      const kept = p.usable > 0 ? ` and passed on only ${plural(p.usable, "unchanged hint")}` : "";
      const after = related > 0 ? ` The tester added ${plural(related, "browser check")} from those. ${counts}` : none;
      return { count: related > 0 ? `changed in this PR, ${plural(related, "check")} from it` : "changed in this PR", lead: "This PR changes ", tail: ` or the rules, proof gate or trusted scope behind it, so gespann ${held}${kept}.${after}` };
    }
    case "stale":
      return { count: "not for this commit", lead: "", tail: ` does not match the tested commit, so gespann did not use it.${AS_USUAL}` };
    case "missing":
      return { count: "not found", lead: "No report at ", tail: ` for the tested commit.${AS_USUAL}` };
    case "unreadable":
      return { count: "unreadable", lead: "", tail: ` could not be read as a PDD Kit report.${AS_USUAL}` };
  }
}

const NO_TEST = " No browser test ran, and this is not a failed proof.";

/** Who may report the proof check, in words: the default app by its product name, any other by its slug. */
const fromOf = (app: string) => (app === "github-actions" ? "GitHub Actions" : `the GitHub App ${app}`);

/** Where the proof check itself is rerun: upstream, never gespann's own Rerun. */
const rerunAt = (app: string) => (app === "github-actions" ? "Rerun the job in GitHub Actions or push again." : `Rerun the check in ${app} or push again.`);

/**
 * What every surface says about a proof-check stop: a plain `title`, the fact as the words before and after the
 * check's name (`[lead, tail]`), and the next step, which does not repeat the name. Mirrored word for word in
 * src/verify/pdd.ts; test/pdd-copy.test.ts compares them. It never quotes the check's output; the name comes from the saved recipe.
 */
export function proofCopy(s: ProofStop): { title: string; fact: [string, string]; fix: string } {
  const from = fromOf(s.app);
  if (s.state === "failed") return { title: `proof check ${s.check} failed`, fact: ["", " failed on this commit, so no browser test ran."], fix: "Fix what it reports and push. gespann tests once the check passes." };
  const title = `proof check ${s.check} gave no result`;
  const why = s.why ?? "inconclusive";
  const rerun = `${rerunAt(s.app)} gespann tests once it passes.`;
  const at = (lead: string, tail: string, fix: string) => ({ title, fact: [lead, `${tail}${NO_TEST}`] as [string, string], fix });
  switch (why) {
    case "pending":
      return at("", " was still running after 60 minutes.", s.app === "github-actions" ? "gespann tests once it passes. If the job is stuck, rerun it in GitHub Actions." : `gespann tests once it passes. If the check is stuck, rerun it in ${s.app}.`);
    case "missing":
      return at(`No check from ${from} named `, " ran on this commit.", s.app === "github-actions"
        ? "Make sure a GitHub Actions job with exactly this name runs on pull requests, then push again."
        : `Make sure ${s.app} reports a check with exactly this name on pull requests, then push again.`);
    case "other app":
      return at("", ` came only from a commit status or another app, not from ${from}.`, "A commit status never counts. If another GitHub App runs the proof, set pdd.check.app to its slug and run setup again.");
    case "ambiguous":
      return at(`More than one check from ${from} is named `, " on this commit.", "Keep one check with this name, then push again.");
    case "unreadable":
      return at("gespann could not read the checks of this commit, so ", " has no result.", "Rerun this gespann run. If this repeats, check that the gespann GitHub App can read checks.");
    case "cancelled":
      return at("", " was cancelled.", rerun);
    case "timed out":
      return at("", " timed out.", rerun);
    case "skipped":
      return at("", " was skipped.", rerun);
    case "neutral":
      return at("", " ended as neutral.", rerun);
    case "stale":
      return at("GitHub marked ", " as stale.", rerun);
    default:
      return at("", " gave no clear result.", rerun);
  }
}

/** Where a run that waits for the proof check stands: the wait in words around the check's name, then the check's state now. */
export function proofWaitCopy(w: ProofWait): { lead: [string, string]; now: string } {
  const from = fromOf(w.app);
  const again = rerunAt(w.app);
  const now: Record<NonNullable<ProofStop["why"]>, string> = {
    pending: "The check is still running.",
    missing: `No matching check from ${from} yet.`,
    "other app": `Only a commit status or another app used this name, not ${from}.`,
    ambiguous: `More than one check from ${from} has this name.`,
    unreadable: "gespann cannot read the checks yet. It keeps trying.",
    cancelled: `It was cancelled. ${again}`,
    "timed out": `It timed out. ${again}`,
    skipped: `It was skipped. ${again}`,
    neutral: `It ended as neutral. ${again}`,
    stale: `GitHub marked it as stale. ${again}`,
    inconclusive: "It has no clear result yet.",
  };
  return { lead: ["This run starts once the proof check ", " passes. It holds no sandbox meanwhile."], now: now[w.why] };
}
