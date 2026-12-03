import assert from "node:assert/strict";
import { test } from "node:test";
import { runHistory } from "../src/server/app.ts";
import { Db, type Run } from "../src/server/db.ts";
import type { Check, RunDetail } from "../web/src/api.ts";
import { bandOf, countLine, errorKind, tally } from "../web/src/run-state.ts";

/** A finished run as the run page reads it; `v` is the verdict, `extra` the rest. */
function run(extra: Partial<RunDetail> = {}, v?: { verdict: "PASS" | "FAIL" | "BLOCKED" | "SKIP"; checks?: Check[]; summary?: string; problems?: string[] }): RunDetail {
  return {
    id: 10, pr: 412, title: "Add coupon field", head: "h".repeat(40), base: "b".repeat(40), base_ref: "main", status: "done", outcome: v?.verdict ?? null,
    created: "2026-12-01T10:00:00Z", started: "2026-12-01T10:00:00Z", finished: "2026-12-01T10:05:00Z", error: null, conflict: null,
    tracker_notice: null, spans: [], timingPending: false, waitingForChecks: false, project: { id: 1, repo: "acme/shop" },
    verdict: v ? { verdict: { verdict: v.verdict, summary: v.summary ?? "What the tester found.", checks: v.checks ?? [], proof: [] }, problems: v.problems ?? [] } : null,
    files: [], token: "t", progress: null, media_cleared: null, log: "",
    ...extra,
  };
}
const c = (result: Check["result"], more: Partial<Check> = {}): Check => ({ expect: "x", observed: "y", result, ...more });

test("each state gets its form, word and one primary action", () => {
  const cases: [string, RunDetail, string, string, string | null][] = [
    ["passed", run({}, { verdict: "PASS", checks: [c("pass")] }), "verdict", "Passed", "pr"],
    ["failed", run({}, { verdict: "FAIL", checks: [c("fail"), c("pass")] }), "verdict", "Failed", "pr"],
    ["rejected", run({ outcome: "FAIL" }, { verdict: "PASS", checks: [c("pass")], problems: ["A passed check has no screenshot."] }), "verdict", "Failed", "rerun"],
    ["blocked", run({}, { verdict: "BLOCKED", checks: [c("blocked")] }), "copy", "Blocked", "setup"],
    ["blocked fork", run({ fork: 1 }, { verdict: "BLOCKED", checks: [c("blocked")] }), "copy", "Blocked", "rerun"],
    ["proof missing", run({ outcome: "BLOCKED" }, { verdict: "PASS", problems: ["cart.png did not come over"] }), "copy", "Blocked", "rerun"],
    ["skipped", run({}, { verdict: "SKIP" }), "verdict", "Skipped", "pr"],
    ["CI failed first", run({ outcome: "SKIP", ci_failed: '["build"]' }), "untested", "Waiting for checks", "pr"],
    ["could not test", run({ status: "failed", outcome: "FAIL", error: "sandbox did not answer within 10 minutes" }), "untested", "Could not test", "rerun"],
    ["no recipe", run({ status: "failed", error: "the project has no saved recipe yet" }), "untested", "Could not test", "setup"],
    ["conflict", run({ conflict: '["a.ts"]' }), "untested", "Merge conflict", "pr"],
    ["running", run({ status: "running", finished: null }), "live", "Running", null],
    ["queued", run({ status: "queued", started: null, finished: null }), "live", "Queued", null],
    ["waiting for CI", run({ status: "queued", waitingForChecks: true }), "live", "Waiting for checks", null],
    ["superseded", run({ status: "cancelled", error: "superseded by a newer push", history: { newest: { id: 11, head: "n", status: "running", outcome: null, conflict: false }, sameHead: [], awaitingApproval: null } }), "untested", "Superseded", "run"],
    ["draft", run({ status: "cancelled", error: "the pull request became a draft" }), "untested", "Cancelled", "rerun"],
    ["closed", run({ status: "cancelled", error: "the PR was merged" }), "untested", "Cancelled", null],
  ];
  for (const [name, r, form, word, primary] of cases) {
    const b = bandOf(r);
    assert.deepEqual([b.form, b.word, b.primary?.kind ?? null], [form, word, primary], name);
  }
});

test("only a verdict on the PR says the PR broke something; the others say whose problem it is", () => {
  assert.match(bandOf(run({}, { verdict: "FAIL", checks: [c("fail")] })).kicker, /^Your PR broke/);
  assert.match(bandOf(run({}, { verdict: "BLOCKED", checks: [c("blocked")] })).kicker, /^Not a verdict on your code/);
  assert.match(bandOf(run({ status: "failed", error: "boom" })).kicker, /not a verdict on the PR/);
  assert.match(bandOf(run({ status: "cancelled", error: "superseded by a newer push" })).kicker, /not a verdict on the PR/);
  // A rejected report shows no check counts that read as a pass next to the word Failed.
  assert.equal(bandOf(run({ outcome: "FAIL" }, { verdict: "PASS", checks: [c("pass")], problems: ["x"] })).counts, null);
});

test("a later pass of the same commit marks a failure as a likely false alarm and leads to it", () => {
  const h = { newest: null, sameHead: [{ id: 12, head: "h".repeat(40), status: "done" as const, outcome: "PASS" as const, conflict: false }], awaitingApproval: null };
  const b = bandOf(run({ history: h }, { verdict: "FAIL", checks: [c("fail")] }));
  assert.deepEqual(b.primary, { kind: "run", label: "Open run 12", id: 12 });
  assert.match(b.kicker, /Likely not your PR's fault/);
  assert.ok(b.secondary.some((a) => a.kind === "pr"));
  // The passing retest says what it settled.
  const retest = bandOf(run({ id: 12, history: { newest: null, sameHead: [{ id: 10, head: "h", status: "done", outcome: "FAIL", conflict: false }], awaitingApproval: null } }, { verdict: "PASS", checks: [c("pass")] }));
  assert.match(retest.notes[0]?.text ?? "", /retest: run 10 of the same commit failed/);
});

test("a fork's push that waits for a maintainer gives the exact command", () => {
  const wait = "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432";
  const b = bandOf(run({ status: "cancelled", error: "superseded by a newer push", history: { newest: null, sameHead: [], awaitingApproval: wait } }));
  assert.equal(b.notes.at(-1)?.code, `/gespann test ${wait}`);
});

test("counts add up and name what fails on the base branch too", () => {
  const t = tally([c("pass"), c("pass"), c("fail"), c("fail", { pre_existing: "same" }), c("blocked"), c("not_applicable")]);
  assert.equal(countLine(t, "main"), "2 of 6 checks passed, 1 failed, 1 blocked, 1 already broken on main, 1 did not apply.");
  const pass = bandOf(run({}, { verdict: "PASS", checks: [c("pass"), c("fail", { pre_existing: "same" })] }));
  assert.match(pass.kicker, /One check fails on main too/);
});

test("errors are sorted by what a person can do about them", () => {
  assert.equal(errorKind("the copy did not come up: exit 1"), "app");
  assert.equal(errorKind("sandbox did not answer within 10 minutes"), "sandbox");
  assert.equal(errorKind("commit 5cb0e80 is no longer in the repository"), "code");
  assert.equal(errorKind("PR head does not merge onto main: conflict"), "code");
  assert.equal(errorKind("Codex stopped: usage limit reached"), "tester");
  assert.equal(errorKind("the first test's video of the change did not come over: x"), "proof");
  assert.equal(errorKind("the project has no saved recipe yet"), "recipe");
  assert.equal(errorKind("unexpected end of JSON input"), "other");
  assert.equal(errorKind(null), "other");
});

test("the run API lists the PR's newer run, the same head's runs and a fork push that waits", () => {
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: "Tobi", avatar: null });
  const p = db.createProject({ owner_id: u.id, installation_id: 1, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  const make = (pr: number, head: string, fields: Partial<Run> = {}) => {
    const id = db.createRun({ project_id: p, pr, title: "x", head, base: "b", base_ref: "main", token: "t".repeat(32) });
    db.updateRun(id, { status: "done", ...fields });
    return db.run_(id) as Run;
  };
  const first = make(7, "a", { outcome: "FAIL" });
  const second = make(7, "a", { outcome: "PASS" });
  const third = make(7, "c", { status: "running" });
  make(8, "a", { outcome: "PASS" });
  const project = db.project(p);
  assert.ok(project);
  const h = runHistory(db, project, first);
  assert.deepEqual(h.newest, { id: third.id, head: "c", status: "running", outcome: null, conflict: false });
  assert.deepEqual(h.sameHead.map((r) => r.id), [second.id]);
  assert.equal(h.awaitingApproval, null);
  assert.equal(runHistory(db, project, third).newest, null);
  db.setHold(p, 7, { wait_head: "d", wait_check: 1 });
  assert.equal(runHistory(db, project, third).awaitingApproval, "d");
  // Once a maintainer started that head, nothing waits any more.
  db.setHold(p, 7, { test_head: "d" });
  assert.equal(runHistory(db, project, third).awaitingApproval, null);
});
