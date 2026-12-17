import assert from "node:assert/strict";
import { test } from "node:test";
import { renderComment } from "../src/server/comment.ts";
import { judge } from "../src/verify/verdict.ts";

const verdict = (kind: string, checks: object[], goals?: object[]) => JSON.stringify({ verdict: kind, summary: "s", checks, ...(goals ? { goals } : {}), proof: ["a.png"] });
const issues = (goals?: object[]) => (goals ? ["#4"] : []);
const judged = (kind: string, checks: object[], goals?: object[]) => judge(verdict(kind, checks, goals), () => true, issues(goals));

const pass = { expect: "the result opens on the full page", observed: "it does", result: "pass", proof: ["a.png"] };
// The shape of a real run: the tester saw the bug and that the same line is on the base.
const onBase = {
  expect: "the citation expanded in the embed stays expanded",
  observed: "the first reference is expanded instead",
  result: "fail",
  pre_existing: "CartBadge.tsx line 12 reads the old count key on main as well",
};

test("a failed check that fails the same way on the base branch does not fail the PR", () => {
  // The tester wrote FAIL for it: the run takes what the other checks give.
  const asFail = judged("FAIL", [pass, onBase]);
  assert.equal(asFail.outcome, "PASS");
  assert.deepEqual(asFail.problems, []);
  assert.equal(asFail.verdict?.verdict, "FAIL", "what the tester wrote stays as written");
  assert.equal(asFail.verdict?.checks[1]?.pre_existing, onBase.pre_existing);
  // Written as PASS, as the prompt asks, it stands.
  assert.equal(judged("PASS", [pass, onBase]).outcome, "PASS");
  // With a blocked check left it is BLOCKED, not FAIL.
  assert.equal(judged("FAIL", [onBase, { expect: "pay", observed: "no recording", result: "blocked" }]).outcome, "BLOCKED");
});

test("pre_existing never hides a failure of the PR", () => {
  assert.equal(judged("FAIL", [onBase, { ...pass, result: "fail" }]).outcome, "FAIL", "another failed check still fails");
  assert.equal(judged("PASS", [onBase, { ...pass, result: "fail" }]).outcome, "FAIL", "a PASS over a real failure is rejected");
  const missed = [{ issue: "#4", goal: "g", observed: "not done", result: "missed" }];
  assert.equal(judged("FAIL", [pass, onBase], missed).outcome, "FAIL", "a missed issue goal still fails");
  // Only a failed check can be pre-existing, and only with a reason.
  assert.equal(judged("PASS", [pass, { ...onBase, pre_existing: " " }]).outcome, "FAIL");
  assert.equal(judged("BLOCKED", [{ expect: "pay", observed: "no recording", result: "blocked", pre_existing: "x" }]).verdict?.checks[0]?.pre_existing, undefined);
});

test("the PR comment shows a pre-existing failure as a note of its own, not as an open check", () => {
  const j = judged("FAIL", [pass, onBase]);
  const body = renderComment({ outcome: j.outcome, judged: j, files: ["a.png"], fileUrl: (f) => f, runUrl: "u", baseUrl: "https://x", head: "abcdef123", baseRef: "main" });
  assert.match(body, /alt="Passed"> Passed: 1 check, 1 already broken on main<\/h2>/);
  assert.match(body, /<details><summary>1 check fails the same way on <code>main<\/code>, so it does not count against this PR<\/summary>/);
  assert.match(body, /\| <img [^|]*alt="Same on the base"> the citation expanded in the embed stays expanded \| .* \| CartBadge.tsx line 12/);
  assert.doesNotMatch(body, /alt="Failed"/);
});

test("a focus check that failed before the change could show may be excused, and then the run is BLOCKED, not PASS", () => {
  // acurio run 1208: the only focus check failed on a shared export endpoint's 500 that the diff does not reach.
  const focusOnBase = { ...onBase, focus: true, pre_existing: "route.ts line 40 throws before the PR's appendix code runs" };
  const own = judged("FAIL", [pass, focusOnBase]);
  assert.equal(own.outcome, "BLOCKED", "the change could not be shown");
  assert.deepEqual(own.problems, []);
  assert.equal(own.verdict?.checks[1]?.pre_existing, focusOnBase.pre_existing, "the mark stays for the base test");
  assert.equal(own.verdict?.checks[1]?.focus, true);
  // A PASS written over it is BLOCKED as well; so is the tester's own BLOCKED, without a blocked check.
  assert.equal(judged("PASS", [pass, focusOnBase]).outcome, "BLOCKED");
  assert.deepEqual(judged("BLOCKED", [pass, focusOnBase]).problems, []);
  // Marked focus only in progress.json, there with a screen size in front.
  const fromProgress = judge(verdict("FAIL", [pass, onBase]), () => true, [], [], [], ["[Small phone 375x667]  The citation expanded in the embed stays expanded"]);
  assert.equal(fromProgress.outcome, "BLOCKED");
  assert.equal(fromProgress.verdict?.checks[1]?.pre_existing, onBase.pre_existing);
  // Another focus check that passed showed the change: the run passes.
  assert.equal(judge(verdict("FAIL", [pass, onBase]), () => true, [], [], [], [pass.expect, onBase.expect]).outcome, "PASS");
  // Any real failure still fails it.
  assert.equal(judged("FAIL", [focusOnBase, { ...pass, result: "fail" }]).outcome, "FAIL");
});

test("the PR comment says the change could not be shown", () => {
  const j = judged("BLOCKED", [pass, { ...onBase, focus: true }]);
  const body = renderComment({ outcome: j.outcome, judged: j, files: ["a.png"], fileUrl: (f) => f, runUrl: "u", baseUrl: "https://x", head: "abcdef123", baseRef: "main" });
  assert.match(body, /Blocked: the change could not be shown, an earlier step fails on main too<\/h2>/);
});

test("the tester may excuse a focus check only at a step the diff does not reach, and reads the server log on a 5xx", async () => {
  const { promptFor } = await import("../src/verify/prompt.ts");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "pr-prompt-"));
  const recipeFile = join(dir, "verify.yml");
  writeFileSync(recipeFile, 'version: 1\ntrigger: { paths: ["**"] }\nenv:\n  up: "true"\n  down: "true"\n  url: http://localhost:3000\n');
  const work = join(dir, "work");
  const text = promptFor("tester", { repo: "o/r", pr: 7, head: "b".repeat(40), base: "a".repeat(40), url: "http://localhost:3000", out: join(dir, "out"), work, criteria: "", recipeFile });
  assert.doesNotMatch(text, /never a focus check/);
  assert.match(text, /failed at a step the diff does not reach, before the changed behaviour could show/);
  assert.match(text, /name in it that step and why the diff does not reach it/);
  assert.match(text, /A focus check whose changed behaviour itself is wrong .* is never pre_existing/);
  assert.match(text, /no focus check passed because the focus checks failed pre_existing .* the change could not be shown/);
  assert.match(text, /When a check fails on a server error \(an HTTP 5xx answer/);
  assert.ok(text.includes(`read the copy's server log (run.log and the services' *.log files in ${work}`));
  assert.match(text, /Quote the decisive error line .* in observed/);
  assert.match(text, /Leave out secrets, tokens, passwords and personal data/);
});

test("the base tester gets exactly the checks to run on the base branch", async () => {
  const { promptFor } = await import("../src/verify/prompt.ts");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "base-prompt-"));
  const recipeFile = join(dir, "verify.yml");
  writeFileSync(recipeFile, 'version: 1\ntrigger: { paths: ["**"] }\nenv:\n  up: "true"\n  down: "true"\n  url: http://localhost:3000\n');
  const input = { repo: "o/r", pr: 7, head: "b".repeat(40), base: "a".repeat(40), url: "http://localhost:3000", out: join(dir, "out"), work: join(dir, "work"), criteria: "", recipeFile };
  const text = promptFor("base", { ...input, claims: [{ expect: onBase.expect, observed: onBase.observed, pre_existing: onBase.pre_existing }] });
  assert.match(text, new RegExp(`copy of the base branch at ${"a".repeat(40)}, without the PR`));
  assert.match(text, /1\. Expected: the citation expanded in the embed stays expanded/);
  assert.match(text, /Why it believes the base fails the same way: CartBadge\.tsx line 12/);
  assert.match(text, /"same":true\|false/);
  assert.throws(() => promptFor("base", { ...input, claims: [] }), /needs claims/);
});

test("the base tester's answer whether a check failed the same way survives the judge", () => {
  const base = judge(verdict("FAIL", [{ expect: onBase.expect, observed: "the first reference is expanded here too", result: "fail", same: true, proof: ["a.png"] }]), () => true);
  assert.equal(base.verdict?.checks[0]?.same, true);
  assert.equal(judge(verdict("FAIL", [{ ...pass, result: "fail", same: false }]), () => true).verdict?.checks[0]?.same, false);
  assert.equal(judge(verdict("PASS", [pass]), () => true).verdict?.checks[0]?.same, undefined);
});
