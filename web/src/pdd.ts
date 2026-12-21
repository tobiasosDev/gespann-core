import type { PddSource, ProofStop } from "./api.ts";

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

const PROOF_WHY: Record<NonNullable<ProofStop["why"]>, string> = {
  pending: "it was still running after 60 minutes",
  missing: "no check has this name",
  "other app": "only another app reported a check with this name",
  ambiguous: "more than one check has this name",
  unreadable: "gespann could not read the checks",
  cancelled: "it was cancelled",
  "timed out": "it timed out",
  skipped: "it was skipped",
  neutral: "it ended as neutral",
  stale: "GitHub marked it stale",
  inconclusive: "it gave no clear result",
};

/**
 * What every surface says about a proof-check stop: a plain `title`, then the fact and the next step, each
 * as the words before and after the check's name (`[lead, tail]`). The same words as `proofCopy` in src/verify/pdd.ts; test/pdd-copy.test.ts compares them.
 * It never quotes the check's output; the name comes from the saved recipe.
 */
export function proofCopy(s: ProofStop): { title: string; fact: [string, string]; fix: [string, string] } {
  const from = s.app === "github-actions" ? "GitHub Actions" : `the GitHub App ${s.app}`;
  if (s.state === "failed") return { title: `proof check ${s.check} failed`, fact: ["The proof check ", " failed, so no browser test ran."], fix: ["Fix what ", " reports and push; gespann tests once it passes."] };
  const why = s.why ?? "inconclusive";
  const fact: [string, string] = ["The proof check ", ` did not report a result for this commit (${PROOF_WHY[why]}), so no browser test ran. This is not a failed proof.`];
  const title = `proof check ${s.check} did not report a result`;
  switch (why) {
    case "other app":
      return { title, fact, fix: ["gespann trusts ", ` only from ${from}. Rename the other app's check, or set pdd.check.app to the app that runs it and run setup again.`] };
    case "ambiguous":
      return { title, fact, fix: ["Give ", " a name no other check on this pull request uses, then push or rerun."] };
    case "unreadable":
      return { title, fact, fix: ["Rerun. If ", " still cannot be read, check that the gespann GitHub App can read check runs."] };
    case "cancelled":
    case "timed out":
    case "skipped":
    case "neutral":
    case "stale":
      return { title, fact, fix: ["Rerun ", ` in ${from} on this commit, or push again; gespann tests once it passes.`] };
    default:
      return s.app === "github-actions"
        ? { title, fact, fix: ["Check that a GitHub Actions job named ", " runs on this pull request, then push or rerun."] }
        : { title, fact, fix: ["Check that ", ` from ${from} runs on this pull request, then push or rerun.`] };
  }
}
