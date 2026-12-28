import assert from "node:assert/strict";
import { test } from "node:test";
import { renderComment } from "../src/server/comment.ts";
import { OUTCOMES, type OutcomeKey, outcomeOf, verdictKey } from "../web/src/outcome.ts";

test("every outcome has one sentence-case word and a full-sentence meaning", () => {
  const words = new Set<string>();
  for (const [key, o] of Object.entries(OUTCOMES)) {
    assert.match(o.word, /^[A-Z][a-z]+( [a-z]+)*$/, `${key}: "${o.word}" is not sentence case`);
    assert.ok(!words.has(o.word), `${key}: "${o.word}" is used twice`);
    words.add(o.word);
    assert.match(o.means, /\.$/, `${key}: the meaning is one full sentence`);
  }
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

test("the PR comment names each verdict with the app's word", () => {
  for (const v of ["PASS", "FAIL", "BLOCKED", "SKIP"] as const) {
    const body = renderComment({ outcome: v, judged: { outcome: v, problems: [], verdict: { verdict: v, summary: "s", checks: [], proof: [] } }, files: [], fileUrl: (f) => f, runUrl: "u", baseUrl: "https://x", head: "a".repeat(40), baseRef: "main" });
    const o = OUTCOMES[verdictKey(v)];
    assert.ok(body.includes(`alt="${o.word}"`), `${v}: the comment's status icon should read "${o.word}"`);
  }
});
