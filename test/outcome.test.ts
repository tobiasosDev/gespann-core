import assert from "node:assert/strict";
import { test } from "node:test";
import { renderComment } from "../src/server/comment.ts";
import { countText, OUTCOMES, type OutcomeKey, outcomeOf, VERDICTS, verdictKey } from "../web/src/outcome.ts";

test("every outcome has one sentence-case word, and only the four verdicts have a capitalised mark", () => {
  const words = new Set<string>();
  for (const [key, o] of Object.entries(OUTCOMES)) {
    assert.match(o.word, /^[A-Z][a-z]+( [a-z]+)*$/, `${key}: "${o.word}" is not sentence case`);
    assert.ok(!words.has(o.word), `${key}: "${o.word}" is used twice`);
    words.add(o.word);
    assert.match(o.means, /\.$/, `${key}: the meaning is one full sentence`);
    assert.equal(o.mark !== null, (VERDICTS as readonly string[]).includes(key), `${key}: only verdicts carry a mark`);
  }
  for (const v of ["PASS", "FAIL", "BLOCKED", "SKIP"] as const) assert.equal(OUTCOMES[verdictKey(v)].mark, v);
});

test("a run maps to one outcome; a queued run that waits for CI is waiting, a failed one is not a FAIL", () => {
  const run = (status: "queued" | "running" | "done" | "failed" | "cancelled", outcome: "PASS" | "FAIL" | "BLOCKED" | "SKIP" | null = null, extra = {}) => ({ status, outcome, ...extra });
  const cases: [ReturnType<typeof run>, OutcomeKey][] = [
    [run("queued"), "queued"],
    [run("queued", null, { waitingForChecks: true }), "waiting"],
    [run("running"), "running"],
    [run("cancelled"), "cancelled"],
    [run("failed"), "error"],
    [run("done", "FAIL", { conflict: '["a.ts"]' }), "conflict"],
    [run("done", "PASS"), "pass"],
    [run("done", "BLOCKED"), "blocked"],
    [run("done", "SKIP"), "skip"],
    [run("done", "FAIL"), "fail"],
  ];
  for (const [r, want] of cases) assert.equal(outcomeOf(r), want, JSON.stringify(r));
});

test("counts read in the same words and leave out zeros", () => {
  assert.equal(countText({ pass: 3, fail: 1, blocked: 0 }), "3 passed, 1 failed");
  assert.equal(countText({}), "");
});

test("the PR comment names each verdict with the app's word", () => {
  for (const v of ["PASS", "FAIL", "BLOCKED", "SKIP"] as const) {
    const body = renderComment({ outcome: v, judged: { outcome: v, problems: [], verdict: { verdict: v, summary: "s", checks: [], proof: [] } }, files: [], fileUrl: (f) => f, runUrl: "u", baseUrl: "https://x", head: "a".repeat(40), baseRef: "main" });
    const o = OUTCOMES[verdictKey(v)];
    assert.ok(body.includes(`alt="${o.word}"`), `${v}: the comment's status icon should read "${o.word}"`);
    assert.ok(body.includes(`/badges/${o.badge}.svg`), `${v}: the comment should show /badges/${o.badge}.svg`);
  }
});
