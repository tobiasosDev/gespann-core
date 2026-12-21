import assert from "node:assert/strict";
import { test } from "node:test";
import { type CommentInput, renderComment } from "../src/server/comment.ts";
import { type ProofStop, PROOF_STOP_WHYS, pddCopy, pddNote, proofCopy, proofNote, proofWaitCopy } from "../src/verify/pdd.ts";
import { proofWaitOf } from "../src/server/jobs.ts";
import type { Check, Judged, PddSource, PddState } from "../src/verify/verdict.ts";

const STATES: PddState[] = ["used", "changed", "stale", "missing", "unreadable"];
const source = (state: PddState, over: Partial<PddSource> = {}): PddSource => ({ state, file: "plans/checkout.md", origin: "commit", usable: 2, ignored: 1, ...over });

test("pdd note: one fixed sentence per state, the file in code, no claims about the report", () => {
  assert.equal(pddNote(source("used"), 2), "gespann read `plans/checkout.md`, and the tester added 2 browser checks for assumptions it leaves open. They count like any other check.");
  assert.equal(pddNote(source("used"), 1), "gespann read `plans/checkout.md`, and the tester added 1 browser check for assumptions it leaves open. It counts like any other check.");
  // Zero related checks says only what was recorded, not that the report had nothing open.
  assert.equal(pddNote(source("used"), 0), "gespann read `plans/checkout.md`. No additional check from it was recorded. The regular checks ran as usual.");
  assert.equal(
    pddNote(source("changed", { usable: 0, ignored: 3 }), 0),
    "This PR changes `plans/checkout.md` or the rules, proof gate or trusted scope behind it, so gespann held back 3 hints from it. No additional check from it was recorded. The regular checks ran as usual.",
  );
  assert.equal(
    pddNote(source("changed", { usable: 2, ignored: 1 }), 1),
    "This PR changes `plans/checkout.md` or the rules, proof gate or trusted scope behind it, so gespann held back 1 hint from it and passed on only 2 unchanged hints. The tester added 1 browser check from those. It counts like any other check.",
  );
  assert.equal(pddNote(source("stale"), 0), "`plans/checkout.md` does not match the tested commit, so gespann did not use it. The regular checks ran as usual.");
  assert.equal(pddNote(source("missing"), 0), "No report at `plans/checkout.md` for the tested commit. The regular checks ran as usual.");
  assert.equal(pddNote(source("unreadable"), 0), "`plans/checkout.md` could not be read as a PDD Kit report. The regular checks ran as usual.");
  assert.equal(pddCopy(source("used"), 0).count, "no check from it");
  assert.equal(pddCopy(source("used"), 3).count, "3 checks from it");
  assert.equal(pddCopy(source("changed"), 0).count, "changed in this PR");
  for (const state of STATES) {
    for (const n of [0, 1, 4]) {
      const note = pddNote(source(state), n);
      assert.doesNotMatch(note, /\b(proven|proved|verified|attest\w*|guarantee\w*|CI (passed|failed))\b/i, note);
      assert.doesNotMatch(note.replace(/PDD Kit report/g, ""), /\bPDD\b/, note);
    }
  }
});

test("pdd note: an untrusted file name cannot close its code span or inject Markdown", () => {
  const note = pddNote(source("missing", { file: "plans/a`b`` <img src=x>.md" }), 0);
  assert.ok(note.startsWith("No report at ```plans/a`b`` <img src=x>.md``` for"), note);
  const edge = pddNote(source("stale", { file: "plans/x.md`" }), 0);
  assert.ok(edge.startsWith("`` plans/x.md` `` does not"), edge);
});

test("pdd copy: the run page uses the same words as the PR comment and MCP", async () => {
  const web = (await import(new URL("../web/src/pdd.ts", import.meta.url).href)) as { pddCopy: typeof pddCopy };
  for (const state of STATES) {
    for (const [usable, ignored] of [[0, 0], [0, 3], [2, 1]] as const) {
      for (const n of [0, 1, 3]) assert.deepEqual(web.pddCopy(source(state, { usable, ignored }), n), pddCopy(source(state, { usable, ignored }), n));
    }
  }
});

test("proof copy: the run page uses the same words as the GitHub check and MCP; a name cannot break out of its code span", async () => {
  const web = (await import(new URL("../web/src/pdd.ts", import.meta.url).href)) as { proofCopy: typeof proofCopy; proofWaitCopy: typeof proofWaitCopy };
  const stops: ProofStop[] = [{ check: "proofs (LemmaScript)", app: "github-actions", state: "failed" }, ...[...PROOF_STOP_WHYS].flatMap((why) => ["github-actions", "my-ci"].map((app): ProofStop => ({ check: "proofs (LemmaScript)", app, state: "inconclusive", why })))];
  for (const s of stops) {
    assert.deepEqual(web.proofCopy(s), proofCopy(s));
    const { text, fix } = proofNote(s);
    // One mention of the name, and never advice to rename another app's check.
    assert.equal(`${text} ${fix}`.split("`proofs (LemmaScript)`").length, 2, text);
    assert.doesNotMatch(`${text} ${fix}`, /rename/i, text);
    // Upstream advice names the producer; GitHub Actions only when it is the producer.
    if (s.app === "my-ci") assert.doesNotMatch(`${text} ${fix}`, /GitHub Actions/, fix);
    if (s.why) assert.deepEqual(web.proofWaitCopy({ ...s, why: s.why }), proofWaitCopy({ ...s, why: s.why }));
  }
  assert.deepEqual(proofNote(stops[0]!), { text: "`proofs (LemmaScript)` failed on this commit, so no browser test ran.", fix: "Fix what it reports and push. gespann tests once the check passes." });
  const cancelled = proofNote({ check: "a`b <img src=x> [x](y)", app: "github-actions", state: "inconclusive", why: "cancelled" });
  assert.equal(cancelled.text, "``a`b <img src=x> [x](y)`` was cancelled. No browser test ran, and this is not a failed proof.");
  assert.equal(cancelled.fix, "Rerun the job in GitHub Actions or push again. gespann tests once it passes.");
  assert.equal(proofNote({ check: "p", app: "my-ci", state: "inconclusive", why: "timed out" }).fix, "Rerun the check in my-ci or push again. gespann tests once it passes.");
  assert.equal(proofNote({ check: "p", app: "github-actions", state: "inconclusive", why: "pending" }).fix, "gespann tests once it passes. If the job is stuck, rerun it in GitHub Actions.");
  assert.equal(proofNote({ check: "p", app: "my-ci", state: "inconclusive", why: "pending" }).fix, "gespann tests once it passes. If the check is stuck, rerun it in my-ci.");
  assert.equal(proofNote({ check: "p", app: "github-actions", state: "inconclusive", why: "unreadable" }).fix, "Rerun this gespann run. If this repeats, check that the gespann GitHub App can read checks.");
  assert.equal(proofWaitCopy({ check: "p", app: "github-actions", why: "cancelled" }).now, "It was cancelled. Rerun the job in GitHub Actions or push again.");
  assert.equal(proofWaitCopy({ check: "p", app: "my-ci", why: "stale" }).now, "GitHub marked it as stale. Rerun the check in my-ci or push again.");
  assert.equal(proofNote({ check: "p", app: "github-actions", state: "inconclusive", why: "other app" }).text, "`p` came only from a commit status or another app, not from GitHub Actions. No browser test ran, and this is not a failed proof.");
  assert.match(proofNote({ check: "p", app: "my-ci", state: "inconclusive", why: "missing" }).text, /^No check from the GitHub App my-ci named `p` ran/);
});

test("proof wait: named only when the saved recipe and the wait line agree", () => {
  const recipe = 'version: 1\ntrigger:\n  paths: ["src/**"]\nenv:\n  up: "true"\n  down: "true"\n  url: $TEST_COPY_URL\npdd:\n  check: "proofs (LemmaScript)"\n';
  assert.deepEqual(proofWaitOf(recipe, "waiting for the proof check proofs (LemmaScript): pending"), { check: "proofs (LemmaScript)", app: "github-actions", why: "pending" });
  assert.deepEqual(proofWaitOf(recipe, "12:00 waiting for the proof check proofs (LemmaScript): reported by another app")?.why, "other app");
  assert.equal(proofWaitOf(recipe, "waiting for the proof check other: pending"), null);
  assert.equal(proofWaitOf(recipe, "waiting for 2 checks: lint"), null);
  assert.equal(proofWaitOf(null, "waiting for the proof check proofs (LemmaScript): pending"), null);
  assert.deepEqual(proofWaitCopy({ check: "x", app: "github-actions", why: "missing" }), { lead: ["This run starts once the proof check ", " passes. It holds no sandbox meanwhile."], now: "No matching check from GitHub Actions yet." });
});

const input = (judged: Judged | null): CommentInput => ({ outcome: "PASS", judged, files: [], fileUrl: (f) => `https://x/p/${f}`, runUrl: "https://x/runs/9", baseUrl: "https://x", head: "abcdef1234", baseRef: "main" });
const judged = (checks: Check[], pdd?: PddSource): Judged => ({ verdict: { verdict: "PASS", summary: "Fine.", checks, proof: [] }, outcome: "PASS", problems: [], ...(pdd ? { pdd } : {}) });

test("pr comment: the PDD Kit report block lists its checks, leaves counts alone and is absent when off", () => {
  const checks: Check[] = [
    { expect: "Regular check", observed: "ok", result: "pass", proof: [] },
    { expect: "History stays after the bar expires", observed: "ok", result: "pass", proof: [], pdd: true },
  ];
  const on = renderComment(input(judged(checks, source("used"))));
  const off = renderComment(input(judged(checks.map(({ pdd: _pdd, ...c }) => c))));
  assert.match(on, /\*\*PDD Kit report:\*\* gespann read `plans\/checkout\.md`, and the tester added 1 browser check/);
  assert.match(on, /^- <img [^>]*alt="Passed"> \[Check 2\]\(https:\/\/x\/runs\/9#check-2\) History stays after the bar expires$/m);
  assert.equal(on.split("\n")[0], off.split("\n")[0]);
  assert.match(on, /2 passed checks/);
  assert.doesNotMatch(off, /PDD/);

  const many = Array.from({ length: 7 }, (_, i): Check => ({ expect: `Extra ${i + 1}`, observed: "ok", result: "pass", proof: [], pdd: true }));
  const list = renderComment(input(judged(many, source("used"))));
  assert.match(list, /- <img [^>]*> \[Check 5\]\(https:\/\/x\/runs\/9#check-5\) Extra 5$/m);
  assert.doesNotMatch(list, /#check-6/);
  assert.match(list, /2 more checks on the \[run page\]/);

  const missing = renderComment(input(judged([checks[0] as Check], source("missing"))));
  assert.match(missing, /\*\*PDD Kit report:\*\* No report at `plans\/checkout\.md` for the tested commit\. The regular checks ran as usual\./);
});
