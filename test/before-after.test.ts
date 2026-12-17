import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { renderComment } from "../src/server/comment.ts";
import { promptFor } from "../src/verify/prompt.ts";
import { judge, type Judged } from "../src/verify/verdict.ts";

const heading = { expect: "The home page shows the new heading", observed: "It reads Demo PR #42.", result: "pass", focus: true, compare: true, proof: ["after.png"] };
const verdict = (checks: object[]) => JSON.stringify({ verdict: "PASS", summary: "s", checks, proof: ["after.png"] });

test("compare stays only on a passed focus check with a screenshot, at most two", () => {
  const j = judge(
    verdict([
      heading,
      { ...heading, expect: "not focus", focus: false },
      { ...heading, expect: "no screenshot", proof: [] },
      { ...heading, expect: "second" },
      { ...heading, expect: "third" },
    ]),
    () => true,
  );
  assert.deepEqual(
    j.verdict?.checks.map((c) => c.compare ?? false),
    [true, false, false, true, false],
  );
  assert.deepEqual(j.problems, []);
  const failed = judge(JSON.stringify({ verdict: "FAIL", summary: "s", checks: [{ ...heading, result: "fail" }], proof: ["after.png"] }), () => true);
  assert.equal(failed.verdict?.checks[0]?.compare, undefined, "a failure needs no before picture");
  assert.match(judge(verdict([{ ...heading, compare: "yes" }]), () => true).problems.join(), /compare must be true or false/);
});

test("the base tester takes the before picture without judging the change", () => {
  const dir = mkdtempSync(join(tmpdir(), "before-after-"));
  const recipeFile = join(dir, "verify.yml");
  writeFileSync(recipeFile, 'version: 1\ntrigger: { paths: ["**"] }\nenv:\n  up: "true"\n  down: "true"\n  url: http://localhost:3000\n');
  const input = { repo: "o/r", pr: 7, head: "b".repeat(40), base: "a".repeat(40), url: "http://localhost:3000", out: join(dir, "out"), work: join(dir, "work"), criteria: "", recipeFile };
  const only = promptFor("base", { ...input, claims: [{ expect: heading.expect, observed: heading.observed, compare: true }] });
  assert.match(only, /^You show how the base branch of o\/r looked before pull request #7\./);
  assert.match(only, /1\. Expected: The home page shows the new heading\n {3}The PR's tester saw: It reads Demo PR #42\.\n {3}Before and after: take the same steps here/);
  assert.match(only, /For a before and after check, leave out same/);
  assert.doesNotMatch(only, /Why it believes/);
  const both = promptFor("base", { ...input, claims: [{ expect: "x", observed: "y", pre_existing: "z" }, { expect: heading.expect, observed: heading.observed, compare: true }] });
  assert.match(both, /^You check whether failures are already on the base branch/);
  assert.match(both, /Why it believes the base fails the same way: z/);
  assert.match(both, /2\. Expected: The home page shows the new heading/);
});

test("the tester is asked to mark before and after on what a person sees", () => {
  const dir = mkdtempSync(join(tmpdir(), "before-after-"));
  const recipeFile = join(dir, "verify.yml");
  writeFileSync(recipeFile, 'version: 1\ntrigger: { paths: ["**"] }\nenv:\n  up: "true"\n  down: "true"\n  url: http://localhost:3000\n');
  const text = promptFor("tester", { repo: "o/r", pr: 7, head: "b".repeat(40), base: "a".repeat(40), url: "http://localhost:3000", out: join(dir, "out"), work: join(dir, "work"), criteria: "", recipeFile });
  assert.match(text, /Add "compare": true to at most 2 passed focus checks/);
  assert.match(text, /"compare":true only for passed focus checks/);
});

test("the PR comment puts the base's screenshot next to the PR's", () => {
  const j = judge(verdict([heading]), () => true) as Judged;
  const check = j.verdict?.checks[0];
  assert.ok(check);
  check.before = { observed: "It reads Demo main branch.", proof: ["base-before.png"] };
  const body = renderComment({ outcome: "PASS", judged: j, files: ["after.png", "base-before.png"], fileUrl: (f) => `https://x/proof/${f}`, runUrl: "u", baseUrl: "https://x", head: "abcdef123", baseRef: "main" });
  assert.match(body, /<tr><th>Before: <code>main<\/code><\/th><th>After: this PR<\/th><\/tr>/);
  assert.match(body, /<tr><td width="50%" valign="top"><a href="https:\/\/x\/proof\/base-before.png"><img [^>]*alt="Before: The home page shows the new heading"><\/a><\/td><td width="50%" valign="top"><a href="https:\/\/x\/proof\/after.png">/);
  assert.match(body, /<sub>Before: It reads Demo main branch\. · After: It reads Demo PR #42\.<\/sub>/);
  assert.doesNotMatch(body, /1 screenshot<\/summary>/, "the pair is not repeated in the folded screenshots");
  // Without its file (deleted media, a lost copy) the pair is left out and the screenshot goes back to the list.
  const lost = renderComment({ outcome: "PASS", judged: j, files: ["after.png"], fileUrl: (f) => f, runUrl: "u", baseUrl: "https://x", head: "abcdef123", baseRef: "main" });
  assert.doesNotMatch(lost, /Before: <code>/);
  assert.match(lost, /1 screenshot<\/summary>/);
});
