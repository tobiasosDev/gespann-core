import assert from "node:assert/strict";
import { test } from "node:test";
import { checkText, checkTitle, COMMENT_LIMIT, type CommentInput, renderComment, stopCause } from "../src/server/comment.ts";
import { checkConclusion } from "../src/server/jobs.ts";
import type { Check, Judged, VerdictKind } from "../src/verify/verdict.ts";

const input = (over: Partial<CommentInput>): CommentInput => ({ outcome: "FAIL", judged: null, files: [], fileUrl: (f) => `https://x/p/${f}`, runUrl: "https://x/runs/9", baseUrl: "https://x", head: "abcdef1234", baseRef: "main", ...over });
const judged = (verdict: VerdictKind, checks: Check[], extra: Partial<Judged> = {}): Judged => ({ outcome: verdict, problems: [], verdict: { verdict, summary: "What happened, in one sentence.", checks, proof: [] }, ...extra });

test("a run gespann could not finish never looks like a failed PR: grey icon, the cause in words, what to do, a neutral check", () => {
  const cases: [string, RegExp][] = [
    ["env.up failed: Error: Cannot find module '@next/swc-linux-x64-gnu'\n    at Module._resolveFilename (node:internal/modules/cjs/loader:1145:15)", /the app did not start in the test copy/],
    ["the sandbox did not answer after 300 s: VM stopped (out of memory)", /the test machine failed/],
    ["codex exec: 429 Too Many Requests: usage limit reached", /the tester could not run/],
    ["the spending limit of this account is reached", /the plan's test minutes are used up/],
    ["something nobody planned for", /gespann stopped before a verdict/],
  ];
  for (const [error, title] of cases) {
    const c = input({ error });
    const body = renderComment(c);
    assert.match(body, /^<h2><img src="https:\/\/x\/badges\/untested\.svg" [^>]*alt="Not tested"> Not tested: /, error);
    assert.match(body.split("\n")[0] ?? "", title);
    assert.doesNotMatch(body, /fail\.svg|alt="Failed"|\[Error\]/, "no red mark and no error tag");
    assert.match(body, /\*\*This is not a verdict on the PR:\*\* gespann could not finish its test\. .*Rerun/);
    // The raw error, stack frames included, only inside the folded block.
    const fold = body.indexOf("<details><summary>What went wrong</summary>");
    assert.ok(fold > 0);
    assert.equal(body.indexOf(error.split("\n")[0] as string), body.indexOf("```text\n") + 8, "the raw error starts the folded block");
    assert.match(checkTitle(c), title);
    assert.doesNotMatch(checkTitle(c), /Cannot find module|429|out of memory/, "the check's title has no raw error");
  }
  assert.equal(checkConclusion({ outcome: "FAIL", tested: false, gate: true, approved: false }), "neutral", "the check is neutral, also under the merge gate");
  assert.equal(stopCause("").title, "Not tested: gespann stopped before a verdict");
});

test("an error with backticks stays inside its code block", () => {
  const body = renderComment(input({ error: "bad ```\n</details> `x`" }));
  assert.match(body, /````text\nbad ```\n<\/details> `x`\n````/);
});

test("a run skipped because the PR's other checks failed says so in grey, with the reason", () => {
  const c = input({ outcome: "SKIP", error: "the PR's other checks failed first (lint, test); gespann tests once they pass" });
  const body = renderComment(c);
  assert.match(body, /^<h2><img [^>]*skip\.svg[^>]*> Not tested: other checks failed first<\/h2>/);
  assert.match(body, /\n\nThe PR's other checks failed first \(lint, test\); gespann tests once they pass\.\n/);
  assert.doesNotMatch(body, /What went wrong|not a verdict/);
  assert.equal(checkTitle(c), "Not tested: other checks failed first");
});

test("verdict first: failed checks, then checks not tested, then folded passes and how the copy was set up", () => {
  const checks: Check[] = [
    { expect: "Home loads", observed: "Loaded", result: "pass", proof: ["a.png"] },
    { expect: "Search suggests", observed: "No recording for this query", result: "blocked", fix: "record the search answer" },
    { expect: "[Small phone 375x667] Pay finishes checkout", observed: "The banner covers Pay", result: "fail", proof: ["b.png"] },
  ];
  const j = judged("FAIL", checks, { access: [{ name: "STRIPE", about: "Stripe payments", real: false, why: "no key" }], data: [{ what: "an old invoice", source: "src/inv.ts:4" }] });
  const c = input({ judged: j, files: ["a.png", "b.png"] });
  const body = renderComment(c);
  assert.match(body, /^<h2><img [^>]*alt="Failed"> Failed: 1 of 3 checks<\/h2>\n\n<a href="https:\/\/x\/runs\/9"><picture>/);
  assert.equal(checkTitle(c), "Failed: 1 of 3 checks");
  const at = (s: string) => body.indexOf(s);
  assert.ok(at("What happened") < at("<h3>Failed checks</h3>"));
  assert.ok(at("<h3>Failed checks</h3>") < at("<h3>Not tested</h3>"));
  assert.ok(at("<h3>Not tested</h3>") < at("<summary>1 passed check</summary>"));
  assert.ok(at("<summary>1 passed check</summary>") < at("<summary>How the test copy was set up"));
  assert.match(body, /\*\*Expected:\*\* Pay finishes checkout \(Small phone\)<br>\*\*Seen:\*\* The banner covers Pay · \[Screenshot\]\(https:\/\/x\/p\/b\.png\)/);
  assert.match(body, /alt="Not tested"> \*\*Expected:\*\* Search suggests<br>\*\*Seen:\*\* No recording for this query<br>\*\*Missing in the test copy:\*\* record the search answer/);
  // A fake is said plainly even with the details folded: in the summary line itself.
  assert.match(body, /<summary>How the test copy was set up: fakes stood in for Stripe payments; 1 record set up by gespann<\/summary>/);
  assert.match(body, /\| <img [^|]*alt="Passed"> Home loads \| Loaded \|/);
  assert.doesNotMatch(body, /\[Small phone|recording proxy/);
});

test("a check's size or flag state reads as words after the check, not as a tag in front", () => {
  assert.equal(checkText({ expect: "[Small phone 375x667] Pay works" }, 80), "Pay works (Small phone)");
  assert.equal(checkText({ expect: "[desktop-l] Pay works" }, 80), "Pay works (Large desktop)");
  assert.equal(checkText({ expect: "[new-cart off] old cart", flag: "new-cart", state: "off" }, 80), "old cart (flag `new-cart` off)");
  assert.equal(checkText({ expect: "[beta] Pay works" }, 80), "[beta] Pay works", "an unknown bracket stays");
});

test("each outcome's title carries the one count that matters", () => {
  const p: Check = { expect: "a", observed: "b", result: "pass" };
  const t = (outcome: VerdictKind, checks: Check[], extra: Partial<Judged> = {}) => checkTitle(input({ outcome, judged: judged(outcome, checks, extra) }));
  assert.equal(t("PASS", [p, p, p]), "Passed: all 3 checks");
  assert.equal(t("PASS", [p, { ...p, result: "fail", pre_existing: "same on main" }]), "Passed: 1 check, 1 already broken on main");
  assert.equal(t("BLOCKED", [p, { ...p, result: "blocked" }]), "Blocked: 1 of 2 checks not tested");
  assert.equal(t("SKIP", []), "Skipped: nothing to test in this change");
  assert.equal(
    t("FAIL", [p], { verdict: { verdict: "FAIL", summary: "", checks: [p], goals: [{ issue: "#1", goal: "g", observed: "o", result: "missed" }], proof: [] } }),
    "Failed: 1 issue goal missed",
  );
  assert.equal(checkTitle(input({ conflict: ["src/a.ts"] })), "Not tested: the PR has merge conflicts with main in src/a.ts", "a check's title is plain text");
});

test("a rejected report says why it counts as failed before the tester's own words", () => {
  const j: Judged = { outcome: "FAIL", problems: ["PASS needs a screenshot for every passed check"], verdict: { verdict: "PASS", summary: "All good.", checks: [{ expect: "a", observed: "b", result: "pass" }], proof: [] } };
  const body = renderComment(input({ judged: j }));
  assert.match(body, /> Failed: the tester's report was rejected<\/h2>/);
  assert.match(body, /\*\*Why it counts as failed:\*\* gespann rejected the tester's report: PASS needs a screenshot for every passed check\. Use Rerun on the run page for a new report\.\n\nThe tester wrote: All good\./);
});

test("a huge run stays under GitHub's comment limit: the essentials stay, folded parts give way to the run page", () => {
  const long = "x".repeat(400);
  const checks: Check[] = [
    ...Array.from({ length: 60 }, (_, i): Check => ({ expect: `fail ${i} ${long}`, observed: long, result: "fail", proof: [`f${i}.png`] })),
    ...Array.from({ length: 2000 }, (_, i): Check => ({ expect: `pass ${i} ${long}`, observed: long, result: "pass", proof: [`p${i}.png`] })),
  ];
  const files = checks.flatMap((x) => x.proof ?? []);
  const body = renderComment(input({ judged: judged("FAIL", checks), files }));
  assert.ok(body.length <= COMMENT_LIMIT, `${body.length} characters`);
  assert.match(body, /^<h2>.*Failed: 60 of 2060 checks<\/h2>/);
  assert.match(body, /35 more on the \[run page\]\(https:\/\/x\/runs\/9\)\./, "open checks past the first 25 are counted");
  assert.match(body, /2000 passed checks: listed on the \[run page\]/);
  assert.equal(body.match(/<details>/g)?.length ?? 0, body.match(/<\/details>/g)?.length ?? 0, "no folded block is cut open");
  assert.match(body, /Tested by gespann\]\(https:\/\/gespann\.app\/[^)]*\)<\/sub>$/, "the footer stays last");
});
