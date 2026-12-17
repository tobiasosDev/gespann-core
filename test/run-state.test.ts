import assert from "node:assert/strict";
import { test } from "node:test";
import { runHistory } from "../src/server/app.ts";
import { Db, type Run } from "../src/server/db.ts";
import type { Check, Goal, Judged, RunBrief, RunDetail, RunHistory } from "../web/src/api.ts";
import { type BandKey, BANDS, bandKeyOf, bandOf, conflictHelp, countLine, errorKind, errorSteps, named, noticesOf, tally } from "../web/src/run-state.ts";
import { proofCut, sizesNamed } from "../web/src/sizes.ts";

/** A finished run as the run page reads it; `v` is the tester's verdict, `judged` the rest of gespann's result, `extra` the run. */
function run(extra: Partial<RunDetail> = {}, v?: { verdict: "PASS" | "FAIL" | "BLOCKED" | "SKIP"; checks?: Check[]; summary?: string; problems?: string[]; goals?: Goal[] }, judged: Partial<Judged> = {}): RunDetail {
  return {
    id: 10, pr: 412, title: "Add coupon field", head: "h".repeat(40), base: "b".repeat(40), base_ref: "main", status: "done", outcome: v?.verdict ?? null,
    created: "2026-12-01T10:00:00Z", started: "2026-12-01T10:00:00Z", finished: "2026-12-01T10:05:00Z", error: null, conflict: null,
    tracker_notice: null, spans: [], timingPending: false, waitingForChecks: false, project: { id: 1, repo: "acme/shop" }, role: "manage",
    verdict: v ? { verdict: { verdict: v.verdict, summary: v.summary ?? "What the tester found.", checks: v.checks ?? [], ...(v.goals ? { goals: v.goals } : {}), proof: [] }, problems: v.problems ?? [], ...judged } : null,
    files: [], token: "t", progress: null, media_cleared: null, log: "",
    ...extra,
  };
}
const c = (result: Check["result"], more: Partial<Check> = {}): Check => ({ expect: "x", observed: "y", result, ...more });
const brief = (id: number, outcome: RunBrief["outcome"], more: Partial<RunBrief> = {}): RunBrief => ({ id, head: "h".repeat(40), status: "done", outcome, conflict: false, ...more });
const history = (sameHead: RunBrief[], more: Partial<RunHistory> = {}): RunHistory => ({ newest: null, sameHead, awaitingApproval: null, ...more });
const stripe = [{ name: "STRIPE_SECRET_KEY", about: "Stripe", real: false, why: "no key stored" }];
const missed: Goal = { issue: "#1", goal: "g", observed: "o", result: "missed" };

// The band per state: [name, run, key, form, word, the filled action or null]. The form follows what was judged,
// and a filled action appears only where this page offers the real next step.
const STATES: [string, RunDetail, BandKey, string, string, string | null][] = [
  ["passed", run({}, { verdict: "PASS", checks: [c("pass")] }), "pass", "verdict", "Passed", null],
  ["passed, a failure also on main", run({}, { verdict: "PASS", checks: [c("pass"), c("fail", { pre_existing: "same" })] }), "pass", "verdict", "Passed", null],
  ["failed", run({}, { verdict: "FAIL", checks: [c("fail"), c("pass")] }), "fail", "verdict", "Failed", null],
  ["failed, issue goal only", run({}, { verdict: "FAIL", checks: [c("pass")], goals: [missed] }), "fail", "verdict", "Failed", null],
  ["failed, and the report broke a rule", run({ outcome: "FAIL" }, { verdict: "FAIL", checks: [c("fail"), c("pass", { proof: [] })], problems: ["A passed check has no screenshot."] }), "fail", "verdict", "Failed", null],
  ["rejected report, its checks passed", run({ outcome: "FAIL" }, { verdict: "PASS", checks: [c("pass")], problems: ["The verdict names a file that does not exist: receipt.png", "summary is missing"] }), "rejected", "untested", "Not judged", "rerun"],
  ["rejected: flag not listed (#202)", run({ outcome: "FAIL" }, { verdict: "PASS", checks: [c("pass", { flag: "cart" })], problems: ["checks for the flag cart, which the verdict does not list as tested"] }), "rejected", "untested", "Not judged", "rerun"],
  ["proof missing in the sandbox (#212)", run({ outcome: "BLOCKED" }, { verdict: "PASS", checks: [c("pass")], problems: ["PASS without a screenshot in proof"] }), "proof", "untested", "Not judged", "rerun"],
  ["proof missing (older server)", run({ outcome: "BLOCKED" }, { verdict: "PASS", problems: ["The screenshot cart.png the verdict cites did not come over from the sandbox."] }), "proof", "untested", "Not judged", "rerun"],
  ["tester stopped (#205)", run({ outcome: "BLOCKED", verdict: { verdict: null, problems: ["The tester ran out of time."], complete: false, partialChecks: [{ expect: "x", result: "pass" }] } }), "interrupted", "untested", "Not judged", "rerun"],
  ["blocked, a key named", run({}, { verdict: "BLOCKED", checks: [c("blocked", { fix: "A Stripe test key (STRIPE_SECRET_KEY)." })] }, { access: stripe }), "blocked", "copy", "Blocked", "setup"],
  ["blocked, data named (#202 gap)", run({}, { verdict: "BLOCKED", checks: [c("blocked", { fix: "A user with 500 points.", gap: "data" })] }), "blocked", "copy", "Blocked", "setup"],
  ["blocked, untested flag (#202)", run({}, { verdict: "BLOCKED", checks: [c("pass"), c("blocked", { fix: "add a flags.switch command to the recipe that switches cart on the copy", gap: "setup", flag: "cart", state: "on" })] }), "blocked", "copy", "Blocked", "setup"],
  ["blocked, nothing named", run({}, { verdict: "BLOCKED", checks: [c("blocked")] }), "blocked", "copy", "Blocked", null],
  ["blocked on a fork, a key named", run({ fork: 1 }, { verdict: "BLOCKED", checks: [c("blocked", { fix: "A Stripe test key." })] }, { access: stripe }), "blocked", "copy", "Blocked", null],
  ["blocked: base comparison gave no answer (#210)", run({}, { verdict: "BLOCKED", checks: [c("blocked", { pre_existing: "Same on main.", fix: "Check the base copy at main and rerun verification." })] }), "blocked", "copy", "Blocked", "rerun"],
  ["blocked, a newer run of the same commit passed", run({ history: history([brief(14, "PASS")]) }, { verdict: "BLOCKED", checks: [c("blocked", { fix: "A key." })] }), "blocked", "copy", "Blocked", null],
  ["blocked, obsolete", run({ obsolete: 1 }, { verdict: "BLOCKED", checks: [c("blocked", { fix: "A key." })] }), "blocked", "copy", "Blocked", null],
  ["skipped", run({}, { verdict: "SKIP" }), "skip", "verdict", "Skipped", null],
  ["CI failed first", run({ outcome: "SKIP", ci_failed: '["build"]' }), "ci", "untested", "Waiting for checks", null],
  ["could not test", run({ status: "failed", outcome: "FAIL", error: "sandbox did not answer within 10 minutes" }), "error", "untested", "Could not test", "rerun"],
  ["no recipe", run({ status: "failed", error: "the project has no saved recipe yet" }), "error", "untested", "Could not test", "setup"],
  ["conflict", run({ conflict: '["a.ts"]' }), "conflict", "untested", "Merge conflict", null],
  ["running", run({ status: "running", finished: null }), "running", "live", "Running", null],
  ["queued", run({ status: "queued", started: null, finished: null }), "queued", "live", "Queued", null],
  ["waiting for CI", run({ status: "queued", waitingForChecks: true }), "waiting", "live", "Waiting for checks", null],
  ["superseded", run({ status: "cancelled", error: "superseded by a newer push", history: history([], { newest: brief(11, null, { head: "n", status: "running" }) }) }), "superseded", "untested", "Superseded", "run"],
  ["draft", run({ status: "cancelled", error: "the pull request became a draft" }), "cancelled", "untested", "Cancelled", "rerun"],
  ["closed", run({ status: "cancelled", error: "the PR was merged" }), "closed", "untested", "Cancelled", null],
];

test("each state gets its band from one table: key, form, word, and a filled action only for a real next step", () => {
  for (const [name, r, key, form, word, primary] of STATES) {
    assert.equal(bandKeyOf(r), key, name);
    assert.deepEqual([BANDS[key].form, BANDS[key].word], [form, word], name);
    const b = bandOf(r);
    assert.deepEqual([b.key, b.form, b.word, b.primary?.kind ?? null], [key, form, word, primary], name);
  }
  // Every key has its row.
  for (const key of Object.keys(BANDS) as BandKey[]) assert.ok(STATES.some(([, , k]) => k === key), key);
});

test("only a result that shows it puts the cause on the PR, the copy or gespann", () => {
  assert.match(bandOf(run({}, { verdict: "FAIL", checks: [c("fail"), c("fail")] })).kicker, /^A verdict on this PR: 2 checks failed with your change/);
  assert.match(bandOf(run({}, { verdict: "BLOCKED", checks: [c("blocked", { fix: "A key." })] })).kicker, /^Not a verdict on your code: the test copy/);
  // Without a named prerequisite the band says what happened, not whose fault it is.
  assert.match(bandOf(run({}, { verdict: "BLOCKED", checks: [c("blocked")] })).kicker, /^The tester could not finish 1 check in the test copy and did not say what was missing/);
  assert.match(bandOf(run({}, { verdict: "BLOCKED", checks: [c("blocked", { pre_existing: "x", fix: "y" })] })).kicker, /could not compare it with main/);
  // Every focus check failed at a step the PR does not reach, the same way on main: the change was never shown.
  const unshown = bandOf(run({}, { verdict: "BLOCKED", checks: [c("pass"), c("fail", { focus: true, pre_existing: "Ran on main without this PR and failed the same way: 500" })] }));
  assert.match(unshown.kicker, /^Not a verdict on your code: the change could not be shown\. An earlier step fails on main without your change too\./);
  assert.equal(unshown.primary?.kind, "rerun");
  assert.match(bandOf(run({ status: "failed", error: "boom" })).kicker, /not a verdict on the PR/);
  assert.match(bandOf(run({ outcome: "FAIL" }, { verdict: "PASS", checks: [c("pass")], problems: ["x"] })).kicker, /^Not a verdict on your PR/);
  // No sentence on the page claims a false alarm, a likely cause, or MCP for everyone.
  for (const [name, r] of STATES) {
    const b = bandOf(r);
    const all = [b.kicker, b.reason ?? "", ...b.notes.map((n) => n.text)].join(" ");
    assert.doesNotMatch(all, /likely|false alarm|not your PR's fault|over MCP|before you change code/i, name);
  }
});

test("a fork blocked for a key says a rerun blocks the same way and offers no rerun", () => {
  const b = bandOf(run({ fork: 1 }, { verdict: "BLOCKED", checks: [c("blocked", { fix: "A Stripe test key." })] }, { access: stripe }));
  assert.match(b.kicker, /from a fork never gets the project's keys/);
  assert.ok(!b.secondary.some((a) => a.kind === "rerun"));
});

test("Blocked puts the first missing thing in the band and aims its button at that setting", () => {
  const key = bandOf(run({}, { verdict: "BLOCKED", checks: [c("blocked", { fix: "A Stripe test key (STRIPE_SECRET_KEY)." })] }, { access: stripe }));
  assert.equal(key.lacked, "A Stripe test key (STRIPE_SECRET_KEY).");
  assert.deepEqual(key.primary, { kind: "setup", label: "Add the Stripe key", access: "STRIPE_SECRET_KEY" });
  const data = bandOf(run({}, { verdict: "BLOCKED", checks: [c("blocked", { fix: "A user with points.", gap: "data" })] }, { access: stripe }));
  assert.deepEqual(data.primary, { kind: "setup", label: "Add the test data", section: "environment" });
});

test("a reader gets no rerun and no key button; a runner gets the rerun but no setup step", () => {
  const blocked = (role: RunDetail["role"]) => bandOf(run({ role }, { verdict: "BLOCKED", checks: [c("blocked", { fix: "A Stripe test key (STRIPE_SECRET_KEY)." })] }, { access: stripe }));
  const reader = blocked("read");
  assert.equal(reader.primary, null);
  assert.ok(!reader.secondary.some((a) => a.kind === "rerun"));
  assert.deepEqual(reader.notes.map((n) => n.text), ["GitHub write access is required to rerun.", "Ask a project manager to store a key."]);
  const runner = blocked("run");
  assert.equal(runner.primary, null);
  assert.ok(runner.secondary.some((a) => a.kind === "rerun"));
  assert.deepEqual(runner.notes.map((n) => n.text), ["Ask a project manager to store a key."]);
  const copy = bandOf(run({ role: "run" }, { verdict: "BLOCKED", checks: [c("blocked", { fix: "A user with points.", gap: "data" })] }));
  assert.equal(copy.primary, null);
  assert.deepEqual(copy.secondary[0], { kind: "setup", label: "Open setup", section: "environment" });
  const failed = bandOf(run({ role: "read", status: "failed", error: "sandbox did not answer within 10 minutes" }));
  assert.equal(failed.primary, null);
  assert.deepEqual(failed.notes.map((n) => n.text), ["GitHub write access is required to rerun."]);
  // A live run offers no rerun, so it says nothing about rerunning.
  assert.deepEqual(bandOf(run({ role: "read", status: "running", finished: null })).notes, []);
});

test("what to do follows the role, like the band: nobody is told to take a step they cannot take", () => {
  // Could not test: a rerun needs GitHub write access.
  assert.deepEqual(errorSteps("sandbox", "manage"), ["Rerun.", "If it stops again, the log below says where."]);
  assert.deepEqual(errorSteps("sandbox", "run"), ["Rerun.", "If it stops again, the log below says where."]);
  assert.deepEqual(errorSteps("sandbox", "read"), ["Ask someone with GitHub write access to rerun.", "If it stops again, the log below says where."]);
  assert.deepEqual(errorSteps("app", "read")[0], "Ask someone with GitHub write access to rerun. A start that timed out often comes up the second time.");
  for (const kind of ["app", "sandbox", "code", "tester", "proof", "restart", "other"] as const) assert.ok(!errorSteps(kind, "read").some((s) => /^Rerun\b/.test(s)), kind);
  // No saved recipe: only a project manager can prepare the environment.
  assert.deepEqual(errorSteps("recipe", "manage"), ["Open Setup and prepare the environment. gespann tests the PR once it is ready."]);
  assert.deepEqual(errorSteps("recipe", "run"), ["Ask a project manager to prepare the environment in Setup. gespann tests the PR once it is ready."]);
  assert.deepEqual(errorSteps("recipe", "read"), ["Ask a project manager to prepare the environment in Setup. gespann tests the PR once it is ready."]);
  // A merge conflict: the way out when no run starts is a rerun.
  assert.match(conflictHelp("manage"), /use Rerun\.$/);
  assert.match(conflictHelp("run"), /use Rerun\.$/);
  assert.match(conflictHelp("read"), /ask someone with GitHub write access to rerun\.$/);
  assert.doesNotMatch(conflictHelp("read"), /use Rerun/);
});

test("a flag the copy never switched on leads a blocked band; on a failed run it is a note; flag notes show", () => {
  const flags = [{ flag: "new_cart", tested: false, why: "the recipe has no flags.switch" }];
  const blocked = bandOf(run({}, { verdict: "BLOCKED", checks: [c("pass")] }, { verdict: { verdict: "BLOCKED", summary: "Passed, but a flag was never on.", checks: [c("pass")], flags, untestedFlags: ["new_cart"], proof: [] } as Judged["verdict"] }));
  assert.match(blocked.kicker, /never switched on the feature flag the PR touches/);
  assert.equal(blocked.lacked, "a flags.switch command in the recipe that switches new_cart on the copy. new_cart: the recipe has no flags.switch.");
  assert.deepEqual(blocked.primary, { kind: "setup", label: "Fix the test copy", section: "environment" });
  assert.ok(!blocked.notes.some((n) => n.kind === "flag-untested"));
  const failed = bandOf(run({}, { verdict: "FAIL", checks: [c("fail")] }, { verdict: { verdict: "FAIL", summary: "x", checks: [c("fail")], flags, untestedFlags: ["new_cart"], proof: [] } as Judged["verdict"], flagNotes: ["The flag scan found old_banner in a test file only."] }));
  assert.equal(failed.key, "fail");
  assert.deepEqual(failed.notes.map((n) => [n.kind, n.text]), [
    ["flag-untested", "The feature flag new_cart was never switched on: the recipe has no flags.switch. This blocks the result."],
    ["flag-note", "The flag scan found old_banner in a test file only."],
  ]);
});

test("a rejected report lists its problems by cause, in the band, and shows no counts", () => {
  const b = bandOf(run({ outcome: "FAIL" }, { verdict: "PASS", checks: [c("pass")], problems: ["A passed check has no screenshot.", "summary is missing", "checks for the flag cart, which the verdict does not list as tested"] }));
  assert.equal(b.counts, null);
  assert.deepEqual(b.problems.map((p) => [p.cause, p.items.length]), [["proof", 1], ["flag", 1], ["rules", 1]]);
});

test("the same commit with another result is a fact: which run, what it gave, which is newer, on which base", () => {
  const later = bandOf(run({ history: history([brief(12, "PASS", { base: "b".repeat(40) })]) }, { verdict: "FAIL", checks: [c("fail")] }));
  assert.deepEqual(later.notes[0], { kind: "same-commit", text: "This commit passed in run 12. The two results differ; run 12 is the newer one.", run: 12 });
  // The failure keeps its verdict and asks for no other step.
  assert.equal(later.primary, null);
  const otherBase = bandOf(run({ history: history([brief(12, "PASS", { base: "f5109e1".padEnd(40, "0") })]) }, { verdict: "FAIL", checks: [c("fail")] }));
  assert.match(otherBase.notes[0]?.text ?? "", /^This commit passed in run 12\. Run 12 merged it onto main at f5109e1, this run onto bbbbbbb\./);
  const retest = bandOf(run({ id: 12, history: history([brief(10, "FAIL")]) }, { verdict: "PASS", checks: [c("pass")] }));
  assert.equal(retest.notes[0]?.text, "This commit failed in run 10. The two results differ; this run is the newer one.");
  const blocked = bandOf(run({ history: history([brief(13, "PASS")]) }, { verdict: "BLOCKED", checks: [c("blocked", { fix: "k" })] }));
  assert.equal(blocked.notes[0]?.text, "This commit passed in run 13. The two results differ; run 13 is the newer one.");
  // The same result twice says nothing.
  assert.equal(bandOf(run({ history: history([brief(12, "FAIL")]) }, { verdict: "FAIL", checks: [c("fail")] })).notes.length, 0);
});

test("a superseded run says what replaced it", () => {
  const done = bandOf(run({ status: "cancelled", error: "superseded by a newer push", history: history([], { newest: brief(21, "PASS", { head: "n" }) }) }));
  assert.equal(done.notes[0]?.text, "Run 21 tested the newer push and passed.");
  const live = bandOf(run({ status: "cancelled", error: "superseded by a newer push", history: history([], { newest: brief(21, null, { head: "n", status: "running" }) }) }));
  assert.equal(live.notes[0]?.text, "Run 21 tests it now.");
});

test("a fork's push that waits for a maintainer gives the exact command", () => {
  const wait = "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432";
  const b = bandOf(run({ status: "cancelled", error: "superseded by a newer push", history: history([], { awaitingApproval: wait }) }));
  assert.equal(b.notes.at(-1)?.code, `/gespann test ${wait}`);
});

test("notices from newer runners and servers show; an unknown kind as a plain note", () => {
  const r = run({ credential_note: "The tester's GitHub token was inside the sandbox during this run." }, { verdict: "PASS", checks: [c("pass")] }, {
    notes: ["gespann could not scan the PR diff for feature flags; only flags the tester found in the code were judged."],
    notices: [{ kind: "quota-soon", text: "The tester's account is close to its limit." }, { kind: "", text: "  " }],
  });
  assert.deepEqual(noticesOf(r).map((n) => n.kind), ["note", "quota-soon", "credential"]);
  assert.deepEqual(bandOf(r).notes.map((n) => n.kind), ["note", "quota-soon", "credential"]);
});

test("a result that no longer counts leads with that and asks for no fix", () => {
  const b = bandOf(run({ obsolete: 1 }, { verdict: "BLOCKED", checks: [c("blocked", { fix: "A key." })] }));
  assert.match(b.kicker, /^This result no longer counts/);
  assert.equal(b.primary, null);
});

test("counts name what they count, so the band and the headings agree", () => {
  const t = tally([c("pass"), c("pass"), c("fail"), c("fail", { pre_existing: "same" }), c("blocked"), c("not_applicable")], [missed, { ...missed, result: "met" }]);
  assert.equal(countLine(t, "main"), "2 of 6 checks passed, 1 failed, 1 blocked, 1 already broken on main, 1 did not apply. 1 of 2 issue goals met, 1 missed.");
  assert.equal(named({ checks: 2, goals: 1 }), "2 checks and 1 issue goal");
  assert.equal(named({ checks: 1, goals: 2, targets: 1 }), "1 check, 2 issue goals and 1 target image");
  const fail = bandOf(run({}, { verdict: "FAIL", checks: [c("fail"), c("fail"), c("pass")], goals: [missed] }));
  assert.match(fail.kicker, /2 checks and 1 issue goal failed/);
  const pass = bandOf(run({}, { verdict: "PASS", checks: [c("pass"), c("fail", { pre_existing: "same" })] }));
  assert.match(pass.kicker, /One check fails on main too/);
});

test("a check's proof shows the size it names, else the smallest", () => {
  const files = ["a.png", ...["phone-s", "tablet", "laptop", "desktop", "desktop-l"].map((s) => `a.size-${s}.png`)];
  assert.deepEqual(sizesNamed("[Large desktop 1920x1080] the menu is cut off").map((s) => s.id), ["desktop-l"]);
  assert.deepEqual(sizesNamed("x", "[Desktop, Tablet 768x1024] overlaps").map((s) => s.id), ["tablet", "desktop"]);
  assert.deepEqual(sizesNamed("No size here [Tablet]"), []);
  assert.equal(proofCut(files, "a.png", sizesNamed("[Laptop 1280x800] x")).file, "a.size-laptop.png");
  assert.equal(proofCut(files, "a.png").file, "a.size-phone-s.png");
  assert.deepEqual(proofCut(["b.png"], "b.png"), { file: "b.png", size: null });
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
  assert.deepEqual(h.newest, { id: third.id, head: "c", base: "b", status: "running", outcome: null, conflict: false });
  assert.deepEqual(h.sameHead.map((r) => r.base), ["b"]);
  assert.deepEqual(h.sameHead.map((r) => r.id), [second.id]);
  assert.equal(h.awaitingApproval, null);
  assert.equal(runHistory(db, project, third).newest, null);
  db.setHold(p, 7, { wait_head: "d", wait_check: 1 });
  assert.equal(runHistory(db, project, third).awaitingApproval, "d");
  // Once a maintainer started that head, nothing waits any more.
  db.setHold(p, 7, { test_head: "d" });
  assert.equal(runHistory(db, project, third).awaitingApproval, null);
});
