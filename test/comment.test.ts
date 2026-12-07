import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { BADGES, checkText, checkTitle, COMMENT_LIMIT, type CommentInput, renderComment, SKIPPED_FOR_CHECKS, stopCause, WORDS } from "../src/server/comment.ts";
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
    assert.match(body, /^<h2><img src="https:\/\/x\/badges\/untested\.svg" [^>]*alt="Could not test"> Could not test: /, error);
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
  assert.equal(stopCause("").title, "Could not test: gespann stopped before a verdict");
});

test("an error with backticks stays inside its code block", () => {
  const body = renderComment(input({ error: "bad ```\n</details> `x`" }));
  assert.match(body, /````text\nbad ```\n<\/details> `x`\n````/);
});

test("a run skipped because the PR's other checks failed: the comment and its check carry the same title", () => {
  const c = input({ outcome: "SKIP", error: "the PR's other checks failed first (lint, test); gespann tests once they pass" });
  const body = renderComment(c);
  assert.match(body, /^<h2><img [^>]*skip\.svg[^>]*alt="Skipped"> Skipped: other checks failed first<\/h2>/);
  assert.match(body, /\n\nThe PR's other checks failed first \(lint, test\); gespann tests once they pass\.\n/);
  assert.doesNotMatch(body, /What went wrong|not a verdict/);
  assert.equal(checkTitle(c), "Skipped: other checks failed first");
  assert.equal(SKIPPED_FOR_CHECKS, checkTitle(c), "the check src/server/jobs.ts finishes uses the same words");
});

test("verdict first: failed checks, then blocked checks, then folded passes and how the copy was set up", () => {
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
  assert.ok(at("<h3>Failed checks</h3>") < at("<h3>Blocked checks</h3>"));
  assert.ok(at("<h3>Blocked checks</h3>") < at("<summary>1 passed check</summary>"));
  assert.ok(at("<summary>1 passed check</summary>") < at("<summary>How the test copy was set up"));
  assert.match(body, /\*\*Expected:\*\* Pay finishes checkout \(Small phone\)<br>\*\*Seen:\*\* The banner covers Pay · \[Screenshot\]\(https:\/\/x\/p\/b\.png\)/);
  assert.match(body, /alt="Blocked"> \*\*Expected:\*\* Search suggests<br>\*\*Seen:\*\* No recording for this query<br>\*\*Missing in the test copy:\*\* record the search answer/);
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
  assert.equal(t("PASS", [p, p, p]), "Passed: 3 checks");
  assert.equal(t("PASS", [p, p]), "Passed: 2 checks");
  assert.equal(t("PASS", [p]), "Passed: 1 check");
  assert.equal(t("PASS", [p, { ...p, result: "fail", pre_existing: "same on main" }]), "Passed: 1 check, 1 already broken on main");
  assert.equal(t("BLOCKED", [p, { ...p, result: "blocked" }]), "Blocked: 1 of 2 checks");
  assert.equal(t("SKIP", []), "Skipped: nothing to test in this change");
  assert.equal(
    t("FAIL", [p], { verdict: { verdict: "FAIL", summary: "", checks: [p], goals: [{ issue: "#1", goal: "g", observed: "o", result: "missed" }], proof: [] } }),
    "Failed: 1 issue goal missed",
  );
  assert.equal(checkTitle(input({ conflict: ["src/a.ts"] })), "Merge conflict with main in src/a.ts", "a check's title is plain text");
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

test("the comment uses the app's words and icons for each state (web/src/outcome.ts)", async (t) => {
  const app = new URL("../web/src/outcome.ts", import.meta.url);
  if (!existsSync(app)) return t.skip("the app's outcome vocabulary is not on this branch yet");
  const { OUTCOMES } = (await import(app.href)) as { OUTCOMES: Record<string, { word: string; badge: string }> };
  for (const [key, word] of Object.entries(WORDS)) assert.equal(word, OUTCOMES[key]?.word, `the word for ${key}`);
  for (const [key, badge] of Object.entries(BADGES)) assert.equal(badge, OUTCOMES[key]?.badge, `the icon for ${key}`);
});

test("one word per state: a gespann error is 'Could not test', a blocked check 'Blocked', never 'Not tested'", () => {
  const p: Check = { expect: "a", observed: "b", result: "pass", proof: [] };
  const bodies = [
    renderComment(input({ error: "sandbox died" })),
    renderComment(input({ outcome: "SKIP", error: "the PR's other checks failed first (lint)" })),
    renderComment(input({ conflict: ["a.ts"] })),
    renderComment(input({ outcome: "BLOCKED", judged: judged("BLOCKED", [p, { ...p, result: "blocked" }]) })),
    renderComment(input({ outcome: "PASS", judged: judged("PASS", [p]) })),
  ];
  for (const body of bodies) assert.doesNotMatch(body, /Not tested/);
  assert.match(bodies[0] ?? "", /alt="Could not test"> Could not test: the test machine failed/);
  assert.match(bodies[2] ?? "", /^<h2><img [^>]*alt="Merge conflict"> Merge conflict with main<\/h2>/);
  assert.match(bodies[3] ?? "", /<h3>Blocked checks<\/h3>\n\n<img [^>]*alt="Blocked">/);
});

// PR #168 adds `trackerTitles` to CommentInput: on a public repository the comment leaves the tester's text on
// the run page. Its short report must still start with the same title as the full one, so a gespann error stays
// neutral there too. Until #168 lands the field is ignored and the full comment renders; this holds either way.
test("a gespann error on a public repository with tracker goals is never a failed PR", () => {
  const c = { ...input({ outcome: "FAIL", error: "the sandbox did not answer after 300 s" }), trackerTitles: [{ ref: "ENG-1", title: "Faster checkout" }] } as CommentInput;
  const body = renderComment(c);
  assert.match(body, /^<h2><img src="https:\/\/x\/badges\/untested\.svg" [^>]*alt="Could not test"> Could not test: the test machine failed<\/h2>/);
  assert.doesNotMatch(body, /fail\.svg|alt="Failed"|> Failed|FAIL/);
  assert.equal(checkTitle(c), "Could not test: the test machine failed");
});

test("issue goals: the icon sits in the text's cell, and past 25 goals the rest are counted", () => {
  const goals = Array.from({ length: 200 }, (_, i) => ({ issue: `#${i + 1}`, goal: `goal ${i}`, observed: "seen", result: "met" as const }));
  const j: Judged = { outcome: "PASS", problems: [], verdict: { verdict: "PASS", summary: "s", checks: [], goals, proof: [] } };
  const body = renderComment(input({ outcome: "PASS", judged: j }));
  assert.match(body, /\| Goal \| What the tester saw \|\n\|---\|---\|\n\| <img [^|]*alt="Met"> #1: goal 0 \| seen \|/);
  assert.equal(body.match(/alt="Met"/g)?.length, 25);
  assert.match(body, /175 more goals on the \[run page\]\(https:\/\/x\/runs\/9\)\./);
});

test("a comment cut to fit GitHub is cut at a line, never inside a tag", () => {
  const long = "y".repeat(3000);
  const flags = Array.from({ length: 400 }, (_, i) => ({ flag: `f${i}`, tested: false, why: long }));
  const j: Judged = { outcome: "PASS", problems: [], verdict: { verdict: "PASS", summary: "s", checks: [], flags, proof: [] } };
  const body = renderComment(input({ outcome: "PASS", judged: j }));
  assert.ok(body.length <= COMMENT_LIMIT);
  assert.match(body, /\n\n…cut to fit GitHub\. Everything is on the run page\.\n/);
  const before = body.slice(0, body.indexOf("\n\n…cut to fit GitHub"));
  assert.doesNotMatch(before.split("\n").at(-1) ?? "", /<[^>]*$/, "no half tag before the cut");
});

test("rejection problems join without doubled stops", () => {
  const j: Judged = { outcome: "FAIL", problems: ["PASS needs a screenshot.", "The report names no check"], verdict: { verdict: "PASS", summary: "", checks: [], proof: [] } };
  assert.match(renderComment(input({ judged: j })), /report: PASS needs a screenshot; The report names no check\. Use Rerun/);
});

test("a saved decision is the title and the reason; without one the comment reads as before (S-3 to S-6)", () => {
  const check: Check = { expect: "The cart shows its total", observed: "Visible", result: "pass", proof: ["cart.png"] };
  const blocked: Check = { id: "gespann:incomplete", expect: "The test finishes", observed: "exit 17", result: "blocked", fix: "Use Rerun." };
  const decision = {
    v: 2 as const, row: "D-5", outcome: "BLOCKED" as const, headline: "Could not test: the tester stopped before it finished", fix: "Use Rerun.", lines: ["exit 17"], changed: [], proof: [],
    attempts: [{ n: 1, tester: "abnormal", finish: "acked", doc: "valid", counts: false, partial: [] }, { n: 2, tester: "abnormal", finish: "acked", doc: "valid", counts: false, partial: [{ ...check, result: "fail" as const, observed: "The total is missing" }] }],
  };
  const stored = judged("BLOCKED", [check, blocked]);
  const withDecision = input({ outcome: "BLOCKED", judged: { ...stored, decision } });
  assert.equal(checkTitle(withDecision), decision.headline);
  const body = renderComment(withDecision);
  assert.match(body, /exit 17\n\nUse Rerun\./);
  assert.match(body, /What test 2 observed before it stopped \(not counted\):\n\n- The total is missing/);
  assert.doesNotMatch(body, /Why it counts as failed/);
  // An older server knows no decision: the same stored document still reads as blocked, never as failed.
  const old = input({ outcome: "BLOCKED", judged: stored });
  assert.equal(checkTitle(old), "Blocked: 1 of 2 checks");
  assert.doesNotMatch(renderComment(old), /Why it counts as failed/);
});

test("suggested recipe-patch.diff is linked in the PR comment when present", () => {
  const body = renderComment(input({ outcome: "PASS", files: ["recipe-patch.diff"], judged: judged("PASS", [{ expect: "Mail sent", observed: "Sent", result: "pass" }]) }));
  assert.match(body, /\*\*Suggested recipe patch:\*\*.*\[`recipe-patch\.diff`\]\(.*\/recipe-patch\.diff\)/);
});
