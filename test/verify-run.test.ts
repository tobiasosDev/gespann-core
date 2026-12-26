import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseRecipe, recipeLine } from "../src/verify/recipe.ts";
import { contextOf, expand, finish, prepare, readEnvFile, runCaptured, switchFlag, type RunContext } from "../src/verify/run.ts";
import { judge, mergeSettled } from "../src/verify/verdict.ts";
import { DEFAULT_CHECKS, setupPrompt, suggestPrompt, testerPrompt } from "../src/verify/prompt.ts";
import { setupCopyHttp } from "./fixtures/copy-http.ts";

setupCopyHttp();

function ctx(): RunContext {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gespann-run-")));
  writeFileSync(join(dir, "verify.yml"), "");
  return { root: dir, recipeFile: join(dir, "verify.yml"), pr: "7", head: "a".repeat(40), base: "b".repeat(40), run: "0123456789ab", work: join(dir, "work"), out: join(dir, "out") };
}

const RECIPE = `
version: 1
trigger: { paths: ["**"] }
setup:
  - { name: port, run: 'echo "PORT=4321" >> "$GESPANN_ENV"; echo "PR=$GESPANN_PR" >> "$GESPANN_ENV"' }
services:
  - name: svc
    run: 'echo up > "$GESPANN_WORK/svc.txt"; sleep 60'
    ready: 'test -f "$GESPANN_WORK/svc.txt"'
    readyTimeout: 10
flags: { run: 'echo "flag-a: on"' }
env:
  up: 'echo up >> "$GESPANN_WORK/order"'
  down: 'echo down >> "$GESPANN_WORK/order"'
  url: $TEST_COPY_URL
alongside:
  - { name: golden, run: 'echo "golden ok" > "$GESPANN_WORK/golden.md"', output: golden.md }
cleanup:
  - { name: bye, run: 'echo cleanup >> "$GESPANN_WORK/order"' }
`;

test("a ready check that ignores SIGTERM cannot hang prepare", async () => {
  const c = ctx();
  const r = parseRecipe(RECIPE.replace(`ready: 'test -f "$GESPANN_WORK/svc.txt"'`, `ready: "trap '' TERM; while true; do sleep 0.05; done"`).replace("readyTimeout: 10", "readyTimeout: 1"));
  const t = Date.now();
  const p = await prepare(c, r);
  assert.equal(p.ok, false);
  assert.match(String(p.error), /not ready within 1 s/);
  assert.ok(Date.now() - t < 10_000, `prepare took ${Date.now() - t} ms`);
});

test("a ready check that the timeout ends and that exits 0 on SIGTERM is not ready", async () => {
  const c = ctx();
  const r = parseRecipe(RECIPE.replace(`ready: 'test -f "$GESPANN_WORK/svc.txt"'`, `ready: "trap 'exit 0' TERM; while true; do sleep 0.05; done"`).replace("readyTimeout: 10", "readyTimeout: 1"));
  const p = await prepare(c, r);
  assert.equal(p.ok, false);
  assert.match(String(p.error), /not ready within 1 s/);
});

test("prepare brings the copy up, passes values through GESPANN_ENV, finish tears down", async () => {
  const c = ctx();
  const r = parseRecipe(RECIPE);
  const p = await prepare(c, r);
  assert.deepEqual(p, { ok: true, url: process.env.TEST_COPY_URL });
  assert.equal(readEnvFile(join(c.work, "env")).PR, "7");
  assert.equal(readFileSync(join(c.work, "flags.md"), "utf8").trim(), "flag-a: on");
  writeFileSync(join(c.out, "home.png"), Buffer.from("89504e470d0a1a0a0000000d", "hex"));
  writeFileSync(join(c.out, "verdict.json"), JSON.stringify({ verdict: "PASS", summary: "ok", checks: [{ expect: "e", observed: "o", result: "pass", proof: ["home.png"] }], proof: ["home.png"] }));
  const f = await finish(c, r, 10_000);
  assert.equal(f.outcome, "PASS");
  assert.deepEqual(f.alongside, [{ name: "golden", exit: 0, required: true }]);
  assert.equal(readFileSync(join(c.work, "order"), "utf8"), "up\ndown\ncleanup\n");
  assert.ok(existsSync(join(c.work, "result.json")));
  const envelope = JSON.parse(readFileSync(join(c.work, "result.json"), "utf8")).timing;
  assert.match(envelope.events, /"phase":"Teardown"/, "the result carries observations without a second sandbox request");
  // The CLI never waits for the optional timing writer.
  for (const until = Date.now() + 3000; Date.now() < until; ) {
    const file = join(c.work, "timings.jsonl");
    if (existsSync(file) && readFileSync(file, "utf8").split("\n").some(l => l.includes('"detail":"bye"') && l.includes('"ended":'))) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const spans = readFileSync(join(c.work, "timings.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  for (const [phase, detail] of [["Prepare step","port"], ["Readiness","svc"], ["Teardown","bye"]]) {
    const [start,end] = spans.filter(s => s.phase === phase && s.detail === detail);
    assert.equal(start.ended, undefined);
    assert.equal(end.key, start.key);
    assert.ok(end.ended >= start.started);
    assert.equal(end.outcome, "ok");
  }
});

test("finish holds the verdict to the feature flags found in the diff", async () => {
  const c = ctx();
  const r = parseRecipe(RECIPE);
  assert.ok((await prepare(c, r)).ok);
  writeFileSync(join(c.work, "flag-changes.json"), JSON.stringify([{ key: "new-cart", kind: "added", files: ["app.ts"] }]));
  writeFileSync(join(c.out, "home.png"), Buffer.from("89504e470d0a1a0a0000000d", "hex"));
  writeFileSync(join(c.out, "verdict.json"), JSON.stringify({ verdict: "PASS", summary: "ok", checks: [{ expect: "e", observed: "o", result: "pass", proof: ["home.png"] }], proof: ["home.png"] }));
  const f = await finish(c, r, 10_000);
  assert.equal(f.outcome, "FAIL");
  assert.ok(f.judged.problems.includes("no entry for the feature flag new-cart found in the diff"));
});

test("the tester switches a flag with the recipe's command, in the run's environment, from the work dir alone", async () => {
  const c = ctx();
  const r = parseRecipe(RECIPE.replace(`flags: { run: 'echo "flag-a: on"' }`, `flags:\n  run: 'echo "flag-a: on"'\n  switch: 'echo "$GESPANN_FLAG=$GESPANN_FLAG_STATE $PORT $GESPANN_PROJECT" > "$GESPANN_WORK/flag.txt"'`));
  assert.ok((await prepare(c, r)).ok);
  const again = contextOf(c.work);
  assert.deepEqual(again, c);
  assert.equal((await switchFlag(again, r, "new-cart", "off")).ok, true);
  assert.equal(readFileSync(join(c.work, "flag.txt"), "utf8"), `new-cart=off 4321 ${c.root}\n`);
  assert.equal((await switchFlag(again, parseRecipe(RECIPE), "new-cart", "on")).ok, false, "no switch command in the recipe");
  await finish(c, r, 10_000);
});

test("a failing setup step tears down and reports, without env.down for a copy never started", async () => {
  const c = ctx();
  const r = parseRecipe(RECIPE.replace(`echo "PORT=4321" >> "$GESPANN_ENV"; `, "echo private-diagnostic >&2; exit 3; "));
  r.pdd = { ci: "report.md" };
  const p = await prepare(c, r);
  assert.equal(p.ok, false);
  assert.match(p.error ?? "", /setup step "port" failed/);
  assert.deepEqual(p.prepareFailure, { stage: "setup", name: "port", code: "step-failed", reason: p.error });
  const f = await finish(c, r, 0, true);
  assert.equal(f.outcome, "BLOCKED");
  assert.deepEqual(f.prepareFailure, p.prepareFailure);
  assert.equal(f.judged.pdd, undefined);
  const receipt = JSON.parse(readFileSync(join(c.work, "facts.json"), "utf8"));
  assert.equal(receipt.prepareFailure, p.error);
  assert.equal(receipt.doc, "none");
  assert.match(readFileSync(join(c.work, "run.log"), "utf8"), /private-diagnostic/);
  assert.doesNotMatch(JSON.stringify({ p, f, receipt }), /private-diagnostic/);
  assert.equal(readFileSync(join(c.work, "order"), "utf8"), "cleanup\n");
});

test("startup repair gets the local log and base, and must decline application failures", async () => {
  const { repairPrompt } = await import("../src/verify/prompt.ts");
  const startup = { reason: "env.up failed", log: "/runs/first/work/run.log" };
  const prompt = repairPrompt({ repo: "o/r", repoDir: "/r", projectDir: "/p", gaps: [], startup, base: "abc", fromRepo: true });
  for (const text of [startup.log, startup.reason, "git diff abc HEAD", "cannot:", "git archive HEAD", "--validate-copy", "recipe-patch.diff"]) {
    assert.ok(prompt.includes(text), text);
  }
  assert.doesNotMatch(prompt, /A tester just ran/);
});

test("a startup repair can fix a command while preserving checks, policy and readiness", () => {
  const c = ctx();
  const before = join(c.root, "before.yml");
  const recipe = RECIPE.replace("env:\n", "env:\n  readiness: [{ name: api, url: /healthy }]\n  validate: { name: smoke, run: 'check' }\n");
  writeFileSync(before, recipe);
  const compare = (changed: string) => {
    writeFileSync(c.recipeFile, changed);
    return JSON.parse(recipeLine(c.recipeFile, before));
  };
  assert.equal(compare(recipe.replace("PORT=4321", "PORT=5555")).startupChecked, true);
  for (const [from, to, pattern] of [
    ["golden ok", "skipped", /alongside/],
    ["paths: [\"**\"]", "paths: [\"docs/**\"]", /trigger/],
    ["url: /healthy", "url: false", /readiness/],
    ["run: 'check'", "run: 'true'", /env.validate/],
    ["name: svc", "name: another", /services/],
    [`ready: 'test -f "$GESPANN_WORK/svc.txt"'`, "", /ready check/],
    ["name: bye", "name: another", /cleanup/],
  ] as const) {
    const result = compare(recipe.replace(from, to));
    assert.equal(result.ok, false, from);
    assert.match(result.error, pattern);
  }
});

test("a fake screenshot does not count as proof", async () => {
  const { proofOk } = await import("../src/verify/run.ts");
  const c = ctx();
  writeFileSync(join(c.root, "empty.png"), "");
  writeFileSync(join(c.root, "real.png"), Buffer.from("89504e470d0a1a0a", "hex"));
  assert.equal(proofOk(join(c.root, "empty.png")), false);
  assert.equal(proofOk(join(c.root, "real.png")), true);
  writeFileSync(join(c.root, "short.png"), Buffer.from("89504e47", "hex"));
  writeFileSync(join(c.root, "g.gif"), "GIF");
  assert.equal(proofOk(join(c.root, "short.png")), false, "truncated PNG signature");
  assert.equal(proofOk(join(c.root, "g.gif")), false);
  assert.equal(proofOk(c.root), false, "a directory is no proof");
});

test("finish after a failed prepare does not tear down twice", async () => {
  const c = ctx();
  const r = parseRecipe(RECIPE.replace(`echo up >> "$GESPANN_WORK/order"`, `echo up >> "$GESPANN_WORK/order"; exit 1`));
  assert.equal((await prepare(c, r)).ok, false);
  await finish(c, r, 1000);
  assert.equal(readFileSync(join(c.work, "order"), "utf8"), "up\ndown\ncleanup\n");
});

test("a failed required alongside check turns PASS into FAIL; a missing verdict is FAIL", async () => {
  const c = ctx();
  const r = parseRecipe(RECIPE.replace(`echo "golden ok" > "$GESPANN_WORK/golden.md"`, "exit 4"));
  r.pdd = { ci: "report.md" };
  assert.ok((await prepare(c, r)).ok);
  const f = await finish(c, r, 10_000);
  assert.equal(f.outcome, "FAIL");
  assert.ok(f.judged.problems.includes("the tester wrote no verdict.json"));
  assert.equal(f.judged.pdd, undefined);
  assert.ok(f.judged.problems.some((x) => /golden" exited 4/.test(x)));
});

test("judge enforces the verdict rules", () => {
  const ok = (v: unknown, exists = true) => judge(JSON.stringify(v), () => exists);
  const pass = { verdict: "PASS", summary: "s", checks: [{ expect: "e", observed: "o", result: "pass" }], proof: ["a.png"] };
  assert.equal(ok(pass).outcome, "PASS");
  assert.equal(ok(pass, false).outcome, "FAIL");
  assert.equal(ok({ ...pass, proof: [] }).outcome, "FAIL");
  assert.equal(ok({ ...pass, proof: ["../x.png"] }).outcome, "FAIL");
  assert.equal(ok({ verdict: "BLOCKED", summary: "The reader is missing.", checks: [{ expect: "Pay by card", result: "blocked", observed: "no card" }], proof: [] }).outcome, "BLOCKED");
  assert.equal(ok({ verdict: "BLOCKED", checks: [{ result: "blocked", observed: "" }] }).outcome, "FAIL");
  assert.equal(ok({ verdict: "BLOCKED", checks: [{ result: "blocked", observed: "x" }, { result: "fail" }] }).outcome, "FAIL");
  assert.equal(ok({ verdict: "FAIL", checks: [{ result: "fail" }] }).outcome, "FAIL");
  assert.equal(ok({ verdict: "SKIP", summary: "docs only" }).outcome, "SKIP");
  assert.equal(judge("nope", () => true).outcome, "FAIL");
  assert.equal(judge("null", () => true).outcome, "FAIL");
  assert.equal(ok({ ...pass, proof: ["verdict.json"] }).outcome, "FAIL", "PASS needs a screenshot");
});

test("SKIP cannot hide a failed or blocked check and still accepts a reason to skip", () => {
  for (const [result, problem] of [["fail", "failed"], ["blocked", "blocked"]]) {
    const judged = judge(JSON.stringify({ verdict: "SKIP", summary: "Covered by CI", checks: [{ expect: "Save invoice", observed: "500", result, pre_existing: "Happens on main" }] }), () => true);
    assert.equal(judged.outcome, "FAIL");
    assert.match(judged.problems.join("\n"), new RegExp(`SKIP with a ${problem} check`));
  }
  assert.equal(judge('{"verdict":"SKIP","summary":"Covered by invoice.spec.ts in CI","checks":[]}', () => true).outcome, "SKIP");
});

test("malformed verdict entries produce field-specific problems", () => {
  const check = { expect: "Save invoice", observed: "Invoice saved", result: "pass" };
  const verdict = { verdict: "PASS", summary: "Saved", checks: [check], proof: ["a.png"] };
  for (const [update, problem] of [
    [{ checks: [{ result: "pass" }] }, /checks entry 1 needs nonempty text for expect/],
    [{ checks: [{ ...check, observed: " " }] }, /checks entry 1 needs nonempty text for observed/],
    [{ checks: [{ ...check, expect: { toString: null } }] }, /checks entry 1 needs nonempty text for expect/],
    [{ checks: [{ ...check, result: ["pass"] }] }, /checks entry 1 needs a result/],
    [{ checks: [[]] }, /checks entry 1 must be an object/],
    [{ checks: {} }, /checks must be an array/],
    [{ proof: ["a.png", ["b.png"]] }, /proof must be an array of nonempty file names/],
    [{ flags: [{ flag: "new-cart", tested: "false", why: "CI" }] }, /tested must be true or false/],
    [{ goals: [{ issue: "#1", goal: "Save", observed: "", result: "met" }] }, /goals entry 1 needs nonempty text for observed/],
    [{ references: null }, /references must be an array/],
    [{ summary: " " }, /verdict needs nonempty text for summary/],
  ] as const) {
    const judged = judge(JSON.stringify({ ...verdict, ...update }), () => true);
    assert.equal(judged.outcome, "FAIL");
    assert.match(judged.problems.join("\n"), problem);
  }
});

test("finish requires a final result for each planned ID before merging a repair", async () => {
  const c = ctx();
  const r = parseRecipe('version: 1\ntrigger: { paths: ["**"] }\nenv: { up: "true", down: "true", url: "$TEST_COPY_URL" }');
  assert.ok((await prepare(c, r)).ok);
  const save = { id: "save", expect: "Save invoice" };
  const print = { id: "print", expect: "Print invoice" };
  writeFileSync(join(c.work, "progress.json"), JSON.stringify({ checks: [{ ...save, result: "pass" }, { ...print, result: "running" }] }));
  writeFileSync(join(c.out, "home.png"), PNG);
  const pass = { verdict: "PASS", summary: "Invoice saved.", proof: ["home.png"], checks: [{ ...save, observed: "Saved", result: "pass" }] };
  const writeVerdict = (v: object) => writeFileSync(join(c.out, "verdict.json"), JSON.stringify(v));
  writeVerdict(pass);
  assert.match((await finish(c, r, 0)).judged.problems.join("\n"), /planned check print .* has no final result/);

  const notApplicable = { ...print, result: "not_applicable", observed: "This invoice type has no printable form." };
  for (const [checks, problem] of [
    [[...pass.checks, { ...notApplicable, id: "another" }], /planned check print .* has no final result/],
    [[...pass.checks, { ...notApplicable, observed: " " }], /checks entry 2 needs nonempty text for observed/],
    [[...pass.checks, notApplicable, notApplicable], /check ID print has more than one final result/],
    [[...pass.checks, { ...notApplicable, result: "running" }], /planned check print .* has no final result/],
  ] as const) {
    writeVerdict({ ...pass, checks });
    const { judged, outcome } = await finish(c, r, 0);
    assert.equal(outcome, "FAIL");
    assert.match(judged.problems.join("\n"), problem);
  }
  writeVerdict({ ...pass, checks: [...pass.checks, notApplicable] });
  assert.equal((await finish(c, r, 0)).outcome, "PASS");

  writeFileSync(join(c.work, "settled.json"), JSON.stringify({ ...pass, checks: [{ ...print, result: "blocked", observed: "No printable form loaded." }] }));
  writeVerdict(pass);
  assert.match((await finish(c, r, 0)).judged.problems.join("\n"), /planned check print .* has no final result/);
  writeVerdict({ ...pass, verdict: "SKIP", checks: [...pass.checks, { ...notApplicable, result: "fail" }] });
  assert.match((await finish(c, r, 0)).judged.problems.join("\n"), /SKIP with a failed check/);
});

test("legacy plans and verdicts without IDs keep their original verdict rules", () => {
  const check = { expect: "The desktop navigation expands", observed: "Opened", result: "pass" };
  const verdict = { verdict: "PASS", summary: "Menu opens", checks: [check], proof: ["a.png"] };
  const planned = [{ expect: "[Desktop] Open menu", result: "pass" }, { expect: "[Phone] Open menu", result: null }];
  for (const [checks, rows] of [
    [[{ ...check, id: "desktop" }], planned],
    [[check], planned.map((row, i) => ({ ...row, id: String(i) }))],
    [[{ ...check, id: null }], planned],
    [[{ ...check, id: "desktop" }, { ...check, expect: "The phone navigation expands" }],
      [{ ...planned[0], id: "desktop" }, { ...planned[1], id: "phone" }]],
  ]) {
    const judged = judge(JSON.stringify({ ...verdict, checks }), () => true, [], [], [], [], { progress: JSON.stringify({ checks: rows }) });
    assert.deepEqual(judged.problems, []);
    assert.equal(judged.outcome, "PASS");
  }
});

test("anonymous passing answers cannot cover failed planned checks", async (t) => {
  const home = { id: "home", expect: "Open home", result: "pass", observed: "Home opened" };
  const save = { id: "save", expect: "Save invoice", result: "fail" };
  const anonymous = { expect: "Browse recent invoices", result: "pass", observed: "List loaded" };
  for (const [name, first] of [["no IDs", { ...home, id: undefined }], ["mixed IDs", home]] as const) {
    await t.test(name, () => {
      const raw = JSON.stringify({ verdict: "PASS", summary: "Home opened", checks: [first, anonymous], proof: ["a.png"] });
      const progress = JSON.stringify({ checks: [home, save] });
      const judged = judge(raw, () => true, [], [], [], [], { progress });
      assert.equal(judged.outcome, "FAIL");
      assert.match(judged.problems.join("\n"), /planned check save .* has no final result/);
    });
  }
});

test("reworded anonymous results cover matching planned results one at a time", () => {
  const home = { id: "home", expect: "Open home", result: "pass", observed: "Home opened" };
  const retry = { id: "retry", expect: "Retry loading invoices", result: "running" };
  const save = { id: "save", expect: "Save invoice", result: "fail" };
  const answer = { expect: "Writing a new invoice fails", observed: "Error 500", result: "fail" };
  const raw = JSON.stringify({ verdict: "FAIL", summary: "Saving failed", checks: [home, answer, { ...home, id: undefined }] });
  const check = (planned: object[]) => judge(raw, () => true, [], [], [], [], { progress: JSON.stringify({ checks: planned }) });
  assert.deepEqual(check([home, retry, save]).problems, []);
  assert.match(check([home, save, { ...save, id: "export", expect: "Export invoice" }]).problems.join("\n"), /planned check export .* has no final result/);
});

test("unusable progress leaves a note and does not invalidate a verdict", () => {
  const raw = JSON.stringify({ verdict: "SKIP", summary: "Covered by CI" });
  for (const progress of ['{"now":"nothing to test"}', '{"checks":[', "null", undefined]) {
    const judged = judge(raw, () => true, [], [], [], [], { progress });
    assert.equal(judged.outcome, "SKIP", progress);
    assert.deepEqual(judged.problems, []);
    assert.match(judged.notes?.join("\n") ?? "", /progress\.json.*no plan/i);
  }
});

test("numeric check IDs match string IDs in progress and verdict", () => {
  const check = { expect: "Open home", observed: "Opened", result: "pass" };
  for (const [planId, verdictId] of [[0, "0"], ["2", 2]] as const) {
    const raw = JSON.stringify({ verdict: "PASS", summary: "Opened", proof: ["a.png"], checks: [{ ...check, id: verdictId }] });
    const progress = JSON.stringify({ checks: [{ ...check, id: planId }] });
    const judged = judge(raw, () => true, [], [], [], [], { progress });
    assert.deepEqual(judged.problems, []);
    assert.equal(judged.outcome, "PASS");
    assert.equal(judged.verdict?.checks[0]?.id, String(verdictId));
  }
});

test("a planned ID must keep its terminal result even if the verdict rewrites the expectation", () => {
  const save = { id: "save", expect: "[Phone] Save invoice", result: "fail" };
  const verdict = { verdict: "PASS", summary: "Saved", proof: ["a.png"] };
  const result = { ...save, observed: "Saved", result: "pass" };
  for (const [planned, answer] of [
    [save, { ...result, expect: "[Phone] Open home" }],
    [save, { ...result, expect: "[Desktop] Save invoice" }],
    [save, result],
    [{ ...save, result: "blocked" }, result],
    [{ ...save, result: "not_applicable" }, result],
  ]) {
    const progress = JSON.stringify({ checks: [planned] });
    const judged = judge(JSON.stringify({ ...verdict, checks: [answer] }), () => true, [], [], [], [], { progress });
    assert.equal(judged.outcome, "FAIL", JSON.stringify({ planned, answer }));
    assert.match(judged.problems.join("\n"), /planned check save/);
  }
  const flagChecks = [
    { ...result, flag: "new-cart", state: "on", proof: ["on.png"] },
    { ...result, id: "save-off", flag: "new-cart", state: "off", proof: ["off.png"] },
  ];
  const raw = JSON.stringify({ ...verdict, checks: flagChecks, flags: [{ flag: "new-cart", tested: true }] });
  const legacyFlagPlan = JSON.stringify({ checks: flagChecks.map(({ expect, state, result }) => ({ expect, state, result })) });
  assert.equal(judge(raw, () => true, [], [], [], [], { progress: legacyFlagPlan }).outcome, "PASS");
  const progress = JSON.stringify({ checks: [{ ...save, result: "pass" }] });
  assert.equal(judge(JSON.stringify({ ...verdict, checks: [result] }), () => true, [], [], [], [], { progress }).outcome, "PASS");
});

test("verdicts can reword every check and keep focus by ID", () => {
  const checks = [
    { id: "save", expect: "Save invoice", result: "pass", focus: true },
    { id: "on", expect: "Offer the new print flow", result: "pass", flag: "new-print", state: "on" },
    { id: "off", expect: "Offer the old print flow", result: "pass", flag: "new-print", state: "off" },
  ];
  const raw = JSON.stringify({
    verdict: "PASS", summary: "The invoice and both print flows work.", proof: ["a.png"],
    checks: checks.map(({ focus: _, ...check }, i) => ({
      ...check, expect: ["Save invoice.", "Let users print via the redesign", "Print from the original screen"][i],
      observed: "Works", proof: [`proof-${i}.png`],
    })),
    flags: [{ flag: "new-print", tested: true }],
  });
  const judged = judge(raw, () => true, [], ["new-print"], [], [], { progress: JSON.stringify({ checks }) });
  assert.deepEqual(judged.problems, []);
  assert.equal(judged.outcome, "PASS");
  assert.equal(judged.verdict?.checks[0]?.focus, true);
});

test("focus matching does not promote a passed non-focus [state] sibling and mask an unshown BLOCKED run", () => {
  const planned = [
    { id: "off", expect: "[new-cart off] The cart opens", result: "pass", flag: "new-cart", state: "off" },
    { id: "on", expect: "[new-cart on] The cart opens", result: "fail", flag: "new-cart", state: "on", focus: true },
  ];
  const rawWithIds = JSON.stringify({
    verdict: "FAIL",
    summary: "Cart fails before reaching the new flow.",
    proof: ["off.png", "on.png"],
    checks: [
      { id: "off", expect: "[new-cart off] The cart opens", observed: "Opens", result: "pass", proof: ["off.png"], flag: "new-cart", state: "off" },
      { id: "on", expect: "[new-cart on] The cart opens", observed: "Login 500", result: "fail", pre_existing: "Same on main", proof: ["on.png"], flag: "new-cart", state: "on" },
    ],
    flags: [{ flag: "new-cart", tested: true, how: "toggled" }],
  });
  const byId = judge(rawWithIds, () => true, [], ["new-cart"], [], ["[new-cart on] The cart opens"], { progress: JSON.stringify({ checks: planned }) });
  assert.deepEqual(byId.problems, []);
  assert.equal(byId.verdict?.checks[0]?.focus, undefined);
  assert.equal(byId.verdict?.checks[1]?.focus, true);
  assert.equal(byId.outcome, "BLOCKED");

  // Legacy plans without IDs also keep distinct [state]/[size] prefixes separate.
  const rawLegacy = JSON.stringify({
    verdict: "FAIL",
    summary: "Cart fails before reaching the new flow.",
    proof: ["off.png", "on.png"],
    checks: [
      { expect: "[new-cart off] The cart opens", observed: "Opens", result: "pass", proof: ["off.png"], flag: "new-cart", state: "off" },
      { expect: "[new-cart on] The cart opens", observed: "Login 500", result: "fail", pre_existing: "Same on main", proof: ["on.png"], flag: "new-cart", state: "on" },
    ],
    flags: [{ flag: "new-cart", tested: true, how: "toggled" }],
  });
  const legacy = judge(rawLegacy, () => true, [], ["new-cart"], [], ["[new-cart on] The cart opens"]);
  assert.deepEqual(legacy.problems, []);
  assert.equal(legacy.verdict?.checks[0]?.focus, undefined);
  assert.equal(legacy.verdict?.checks[1]?.focus, true);
  assert.equal(legacy.outcome, "BLOCKED");

  // Unprefixed legacy focus text still matches a size-prefixed verdict check.
  const unprefixed = judge(
    JSON.stringify({ verdict: "PASS", summary: "ok", proof: ["a.png"], checks: [{ expect: "[mobile] The cart opens", observed: "ok", result: "pass", proof: ["a.png"] }] }),
    () => true, [], [], [], ["The cart opens"],
  );
  assert.equal(unprefixed.verdict?.checks[0]?.focus, true);
});

test("a newer plan can revise or drop checks that never started", () => {
  const save = { id: "save", expect: "Save invoice", result: null };
  const dropped = { id: "export", expect: "Export invoice", result: null };
  const raw = JSON.stringify({
    verdict: "PASS", summary: "Saved", proof: ["a.png"],
    checks: [{ ...save, expect: "An invoice can be saved", result: "pass", observed: "Saved" }],
  });
  const judged = judge(raw, () => true, [], [], [], [], {
    observedProgress: JSON.stringify([{ checks: [save, dropped] }, { checks: [{ ...save, expect: "Store the invoice" }] }]),
    progress: JSON.stringify({ checks: [{ ...save, expect: "Save a new invoice", result: "running" }] }),
  });
  assert.deepEqual(judged.problems, []);
  assert.equal(judged.outcome, "PASS");
});

test("retrying a planned check supersedes its initial result even when the final progress file is absent", () => {
  const save = { id: "save", expect: "Save invoice" };
  const raw = JSON.stringify({
    verdict: "PASS", summary: "Saved", proof: ["a.png"],
    checks: [{ ...save, result: "pass", observed: "Saved on retry" }],
  });
  const judged = judge(raw, () => true, [], [], [], [], {
    observedProgress: JSON.stringify([{ checks: [{ ...save, result: "fail" }] }, { checks: [{ ...save, result: "running" }] }]),
  });
  assert.deepEqual(judged.problems, []);
  assert.equal(judged.outcome, "PASS");
});

test("finish reconciles the observed plan after deletion or replacement of progress.json", async (t) => {
  const c = ctx();
  t.after(() => rmSync(c.root, { recursive: true, force: true, maxRetries: 3 }));
  const r = parseRecipe('version: 1\ntrigger: { paths: ["**"] }\nenv: { up: "true", down: "true", url: "$TEST_COPY_URL" }');
  assert.ok((await prepare(c, r)).ok);
  const progressFile = join(c.work, "progress.json");
  const home = { id: "home", expect: "Open home", result: "pass", observed: "Home opened" };
  const save = { id: "save", expect: "Save invoice" };
  writeFileSync(join(c.work, "progress-observed.json"), JSON.stringify([
    { checks: [home, { ...save, result: null }] },
    { checks: [home, { ...save, result: "fail" }] },
    null,
  ]));
  writeFileSync(join(c.out, "home.png"), PNG);
  const verdictFile = join(c.out, "verdict.json");
  const pass = { verdict: "PASS", summary: "Home opened", checks: [home], proof: ["home.png"] };
  writeFileSync(verdictFile, JSON.stringify(pass));
  for (const progress of [JSON.stringify({ checks: [home] }), '{"checks":[', undefined]) {
    if (progress === undefined) unlinkSync(progressFile);
    else writeFileSync(progressFile, progress);
    const f = await finish(c, r, 0);
    assert.equal(f.outcome, "FAIL");
    assert.match(f.judged.problems.join("\n"), /planned check save .* has no final result/);
    assert.doesNotMatch(f.judged.problems.join("\n"), /is not JSON|needs a checks array/);
  }
  writeFileSync(progressFile, JSON.stringify({ checks: [home] }));
  writeFileSync(verdictFile, JSON.stringify({ ...pass, checks: [home, { ...save, observed: "Saved", result: "pass" }] }));
  assert.match((await finish(c, r, 0)).judged.problems.join("\n"), /planned check save .*fail/);
  writeFileSync(verdictFile, JSON.stringify({ ...pass, verdict: "FAIL", checks: [home, { ...save, observed: "Error 500", result: "fail" }] }));
  const reproduced = await finish(c, r, 0);
  assert.equal(reproduced.outcome, "FAIL");
  assert.deepEqual(reproduced.judged.problems, []);
});

test("only `verify finish --pictures` accepts a before picture whose prepared step failed on the base", async (t) => {
  const c = ctx();
  t.after(() => rmSync(c.root, { recursive: true, force: true, maxRetries: 3 }));
  const recipe = 'version: 1\ntrigger: { paths: ["**"] }\nenv: { up: "true", down: "true", url: "$TEST_COPY_URL" }';
  writeFileSync(c.recipeFile, recipe);
  assert.equal(spawnSync("git", ["init", "--quiet"], { cwd: c.root }).status, 0);
  assert.ok((await prepare(c, parseRecipe(recipe))).ok);
  // `gespann batch` recorded a step the base does not have as failed; the tester then took the picture and answers pass.
  const plan = { checks: [{ id: "base-1", expect: "The new page opens", result: "fail" }] };
  writeFileSync(join(c.work, "progress.json"), JSON.stringify(plan));
  writeFileSync(join(c.work, "progress-observed.json"), JSON.stringify([plan]));
  writeFileSync(join(c.out, "before.png"), PNG);
  const verdict = (proof: string) => writeFileSync(join(c.out, "verdict.json"), JSON.stringify({ verdict: "PASS", summary: "The base has no such page", checks: [{ expect: "The new page opens", observed: "Not found", result: "pass", proof: [proof] }], proof: [proof] }));
  const bin = join(import.meta.dirname, "../src/bin.ts");
  const run = (...flags: string[]) => {
    const { stdout } = spawnSync(process.execPath, [bin, "verify", "finish", "--facts", ...flags, "--recipe", c.recipeFile, "--run", c.run, "--dir", c.root, "--wait", "0"], { cwd: c.root, encoding: "utf8" });
    const { outcome, problems } = JSON.parse(stdout) as { outcome: string; problems: string[] };
    return { outcome, problems, doc: (JSON.parse(readFileSync(join(c.work, "facts.json"), "utf8")) as { doc: string }).doc };
  };
  verdict("before.png");
  const strict = run();
  assert.equal(strict.outcome, "FAIL");
  assert.equal(strict.doc, "rejected");
  assert.match(strict.problems.join("\n"), /planned check base-1 .* has no final result/);
  assert.deepEqual(run("--pictures"), { outcome: "PASS", problems: [], doc: "valid" });
  verdict("missing.png");
  const missing = run("--pictures");
  assert.equal(missing.doc, "rejected", "a picture that does not exist is still no picture");
  assert.match(missing.problems.join("\n"), /missing\.png/);
});

test("finish accepts legacy demo verdict files with omitted or null unflagged state", async (t) => {
  const c = ctx();
  t.after(() => rmSync(c.root, { recursive: true, force: true, maxRetries: 3 }));
  const r = parseRecipe('version: 1\ntrigger: { paths: ["**"] }\nenv: { up: "true", down: "true", url: "$TEST_COPY_URL" }');
  assert.ok((await prepare(c, r)).ok);
  const expect = "The demo home page displays a Release notes link.";
  const check = { expect, observed: "The demo page links to /release-notes.", result: "pass", proof: ["home.png"] };
  writeFileSync(join(c.out, "home.png"), PNG);
  for (const [planState, finalState] of [[null, undefined], [undefined, null]]) {
    writeFileSync(join(c.work, "progress.json"), JSON.stringify({ checks: [{ expect, result: "pass", state: planState }] }));
    writeFileSync(join(c.out, "verdict.json"), JSON.stringify({ verdict: "PASS", summary: "Release notes are linked", checks: [{ ...check, flag: finalState, state: finalState }], proof: ["home.png"] }));
    const f = await finish(c, r, 0);
    assert.deepEqual(f.judged.problems, []);
    assert.equal(f.outcome, "PASS");
  }
});

test("expand reads $VAR and ${VAR}", () => {
  assert.equal(expand("http://$HOST:${PORT}/x", { HOST: "h", PORT: "1" }), "http://h:1/x");
});

test("the tester prompt carries criteria, login, flags, seeds and the replay rule", () => {
  const r = parseRecipe(`
version: 1
trigger: { paths: ["**"] }
env: { up: x, down: y, url: "http://127.0.0.1:3000" }
flags: { run: z, admin: /admin/flags }
login: { path: /login, user: dev@example.test, password: pw }
seeds: [{ name: paid, run: ./seed paid, about: a paying user }]
replay: { misses: /tmp/misses }
`);
  const text = testerPrompt({ repo: "o/r", pr: 5, head: "h", base: "b", url: "http://127.0.0.1:3000", out: "/o", work: "/w", criteria: "Checkout completes", recipe: r, testerNote: "Open the browser with the drive tool." });
  for (const want of ["Checkout completes", "http://127.0.0.1:3000/login", "dev@example.test / pw", "/w/flags.md", "http://127.0.0.1:3000/admin/flags", "paid: a paying user", "A replay miss is never a failed check", "/w/pr.md", "gespann shot /o/", "   Open the browser with the drive tool.", "Give every planned ID exactly one final result", "SKIP is rejected if any check failed", "Explain why in observed"]) {
    assert.ok(text.includes(want), want);
  }
});

test("the tester leaves sign-in and smoke tests the repo's CI covers out of its checks", () => {
  const r = parseRecipe(`
version: 1
trigger: { paths: ["**"] }
env: { up: x, down: y, url: "http://127.0.0.1:3000" }
login: { path: /login, user: dev@example.test, password: pw }
`);
  const text = testerPrompt({ repo: "o/r", pr: 5, head: "h", base: "b", url: "http://127.0.0.1:3000", out: "/o", work: "/w", criteria: "Sign in lands on the dashboard\nCheckout completes", recipe: r });
  assert.match(text, /Signing in is how you reach the checks, not a check of its own/);
  assert.match(text, /only when the diff reaches that flow .* and no end-to-end test of the repo that CI runs on every PR already covers it/);
  assert.match(text, /A test that runs only nightly or on main does not count/);
  assert.match(text, /What the PR changes always gets its own checks, even when a CI test covers it too/);
  assert.match(text, /As soon as a change touches UI behaviour or a user-facing API, test it by clicking through the app/);
  assert.match(text, /internal backend, worker, CLI, or infrastructure code that does not affect UI flows or user-facing APIs .* write SKIP/);
  assert.match(text, /End the summary with the lines above you left out and why/);
  assert.match(text, /When a check needs a signed-in user, sign in through the normal login page/);
  assert.doesNotMatch(DEFAULT_CHECKS, /sign in|smoke|main flow/i, "the default leaves sign-in and smoke tests to CI");
  const setup = setupPrompt({ repo: "o/r", repoDir: "/r", projectDir: "/p", criteria: "" });
  assert.match(setup, /NOTES\.md: .* which user flows the repo's own end-to-end tests cover and whether CI runs them on every PR/);
  assert.match(setup, /CHECKS\.md: .*Leave out sign-in on its own and smoke tests of flows the repo's own end-to-end tests already cover/);
  assert.match(suggestPrompt("o/r", "/r", "/out", ""), /Leave out sign-in on its own/);
});

test("a check blocked by a gap in the copy carries the fix, and the repair prompt names it", async () => {
  const { repairPrompt } = await import("../src/verify/prompt.ts");
  const verdict = (kind: string, checks: object[]) => judge(JSON.stringify({ verdict: kind, summary: "s", checks, proof: [] }), () => true);
  const blocked = verdict("BLOCKED", [
    { expect: "pricing on the landing page", observed: "landing not built on the copy", result: "blocked", fix: "build and serve apps/landing" },
    { expect: "pay", observed: "needs a real card reader", result: "blocked" },
    { expect: "login", observed: "ok", result: "pass", fix: "ignored on a pass" },
  ]);
  assert.equal(blocked.outcome, "BLOCKED");
  assert.deepEqual(blocked.verdict?.checks.map((c) => c.fix), ["build and serve apps/landing", undefined, undefined]);
  const prompt = repairPrompt({ repo: "o/r", repoDir: "/r", projectDir: "/p", gaps: [{ expect: "e", observed: "o", fix: "build landing" }] });
  assert.match(prompt, /The copy lacks: build landing/);
  assert.match(prompt, /Do not change files in the repository/);
});

test("a blocked check says whether the copy lacks setup or data only this PR needs", () => {
  const verdict = (checks: object[]) => judge(JSON.stringify({ verdict: "BLOCKED", summary: "s", checks, proof: [] }), () => true);
  const j = verdict([
    { expect: "old orders show their old tax", observed: "no stored old orders", result: "blocked", fix: "an order placed under last year's tax rule", gap: "data" },
    { expect: "landing", observed: "not built", result: "blocked", fix: "build apps/landing", gap: "setup" },
    { expect: "pay", observed: "no reader", result: "blocked", gap: "data" },
  ]);
  assert.equal(j.outcome, "BLOCKED");
  assert.deepEqual(j.verdict?.checks.map((c) => c.gap), ["data", "setup", undefined], "a gap without a fix is dropped");
  const wrong = verdict([{ expect: "e", observed: "o", result: "blocked", fix: "f", gap: "seed" }]);
  assert.equal(wrong.outcome, "FAIL");
  assert.match(wrong.problems.join(), /check gap "seed" is not setup or data/);
});

test("the repair sets up data only this PR needs in a script for this run, not in the recipe", async () => {
  const { repairPrompt } = await import("../src/verify/prompt.ts");
  const data = { expect: "old orders show their old tax", observed: "no stored old orders", fix: "an order placed under last year's tax rule", gap: "data" as const };
  const setup = { expect: "landing", observed: "not built", fix: "build apps/landing", gap: "setup" as const };
  const only = repairPrompt({ repo: "o/r", repoDir: "/r", projectDir: "/p", dataDir: "/g/run-data", base: "b".repeat(40), gaps: [data] });
  assert.match(only, new RegExp(`the code that writes it on the base branch \\(\`git show ${"b".repeat(40)}:<file>\`\\)`));
  assert.match(only, /never from the pull request's own changes/);
  assert.match(only, /write \/g\/run-data\/data\.sh/);
  assert.match(only, /\/g\/run-data\/data\.json/);
  assert.match(only, /do not change the recipe/);
  assert.match(only, /--data \/g\/run-data\/data\.sh/);
  assert.match(only, /The copy lacks: an order placed under last year's tax rule/);
  const both = repairPrompt({ repo: "o/r", repoDir: "/r", projectDir: "/p", dataDir: "/g/run-data", gaps: [data, setup] });
  assert.match(both, /change the recipe for them as well/);
  assert.match(both, /fix those, leave data\.sh unwritten/, "a data gap that cannot be set up keeps the recipe fix");
  assert.doesNotMatch(only, /fix those, leave data\.sh unwritten/);
  assert.match(both, /The copy lacks: build apps\/landing/);
  const none = repairPrompt({ repo: "o/r", repoDir: "/r", projectDir: "/p", gaps: [setup] });
  assert.doesNotMatch(none, /data\.sh/);
  assert.match(none, /The copy lacks: build apps\/landing/);
});

test("prepare --data sets up the repair's data on the running copy, and finish names it", async () => {
  const c = ctx();
  const r = parseRecipe(RECIPE);
  const dir = join(c.root, "run-data");
  mkdirSync(dir);
  writeFileSync(join(dir, "data.sh"), 'echo "seeded $GESPANN_RUN on $PORT" > "$GESPANN_WORK/seeded.txt"\n');
  writeFileSync(join(dir, "data.json"), JSON.stringify([{ what: "an order placed under last year's tax rule", source: "src/orders/store.ts:40" }]));
  assert.ok((await prepare(c, r, [], undefined, false, join(dir, "data.sh"))).ok);
  assert.equal(readFileSync(join(c.work, "seeded.txt"), "utf8"), "seeded 0123456789ab on 4321\n");
  writeFileSync(join(c.out, "home.png"), Buffer.from("89504e470d0a1a0a0000000d", "hex"));
  writeFileSync(join(c.out, "verdict.json"), JSON.stringify({ verdict: "PASS", summary: "ok", checks: [{ expect: "e", observed: "o", result: "pass", proof: ["home.png"] }], proof: ["home.png"] }));
  const f = await finish(c, r, 10_000);
  assert.deepEqual(f.judged.data, [{ what: "an order placed under last year's tax rule", source: "src/orders/store.ts:40" }]);
});

test("a data script that fails, or lists no state, keeps the copy from coming up", async () => {
  const r = parseRecipe(RECIPE);
  const failing = ctx();
  const dir = join(failing.root, "run-data");
  mkdirSync(dir);
  writeFileSync(join(dir, "data.sh"), "exit 3\n");
  writeFileSync(join(dir, "data.json"), JSON.stringify([{ what: "w", source: "s:1" }]));
  const p = await prepare(failing, r, [], undefined, false, join(dir, "data.sh"));
  assert.equal(p.ok, false);
  assert.match(p.error ?? "", /the data for this test did not load \(exit 3\)/);
  assert.equal(readFileSync(join(failing.work, "order"), "utf8"), "up\ndown\ncleanup\n", "torn down");
  const unlisted = ctx();
  const dir2 = join(unlisted.root, "run-data");
  mkdirSync(dir2);
  writeFileSync(join(dir2, "data.sh"), "true\n");
  const q = await prepare(unlisted, r, [], undefined, false, join(dir2, "data.sh"));
  assert.match(q.error ?? "", /must list every data state, each with what and source/);
  const partly = ctx();
  const dir3 = join(partly.root, "run-data");
  mkdirSync(dir3);
  writeFileSync(join(dir3, "data.sh"), "true\n");
  writeFileSync(join(dir3, "data.json"), JSON.stringify([{ what: "w", source: "s:1" }, { what: "no source" }]));
  const s = await prepare(partly, r, [], undefined, false, join(dir3, "data.sh"));
  assert.match(s.error ?? "", /must list every data state/, "a state without its source would be set up but not reported");
  const typed = ctx();
  const dir4 = join(typed.root, "run-data");
  mkdirSync(dir4);
  writeFileSync(join(dir4, "data.sh"), "true\n");
  writeFileSync(join(dir4, "data.json"), JSON.stringify([{ what: "w", source: "s:1" }, { what: {}, source: false }]));
  const t = await prepare(typed, r, [], undefined, false, join(dir4, "data.sh"));
  assert.match(t.error ?? "", /must list every data state/, "what and source must be text, not anything that turns into one");
});

const PNG = Buffer.from("89504e470d0a1a0a0000000d", "hex");

test("a second test of only the blocked checks keeps the first test's failure and its proof", async () => {
  const c = ctx();
  const r = parseRecipe(RECIPE);
  assert.ok((await prepare(c, r)).ok);
  // What the orchestrator settled from the first test (settle in orchestrator/src/verify.rs).
  writeFileSync(
    join(c.work, "settled.json"),
    JSON.stringify({
      summary: "the report breaks",
      checks: [
        { expect: "sign in", observed: "ok", result: "pass", proof: ["first-login.png"] },
        { expect: "open the report", observed: "In the first test, before the copy was fixed: React error #185", result: "fail", proof: ["first-report.png"], focus: true },
      ],
      proof: ["first-login.png", "first-report.png"],
    }),
  );
  for (const f of ["first-login.png", "first-report.png", "zotero.png"]) writeFileSync(join(c.out, f), PNG);
  // The second tester ran only the check the copy blocked, and says PASS for it.
  writeFileSync(join(c.out, "verdict.json"), JSON.stringify({ verdict: "PASS", summary: "Zotero pairs.", checks: [{ expect: "pair Zotero", observed: "paired", result: "pass", proof: ["zotero.png"] }], proof: ["zotero.png"] }));
  const f = await finish(c, r, 10_000);
  assert.equal(f.outcome, "FAIL", "the first test's failure still fails the PR");
  assert.deepEqual(f.judged.problems, []);
  assert.deepEqual(
    f.judged.verdict?.checks.map((x) => [x.expect, x.result]),
    [["sign in", "pass"], ["open the report", "fail"], ["pair Zotero", "pass"]],
  );
  assert.deepEqual(f.judged.verdict?.proof, ["first-login.png", "first-report.png", "zotero.png"]);
  assert.equal(f.judged.verdict?.summary, "the report breaks After the copy was fixed, the checks it had blocked were tested again: Zotero pairs.");
});

test("a second test that passes what the copy blocked passes the PR when the first test's checks passed", () => {
  const settled = { summary: "", checks: [{ expect: "sign in", observed: "ok", result: "pass", proof: ["first-a.png"] }], goals: [{ issue: "#7", goal: "g", observed: "ok", result: "met", proof: ["first-a.png"] }], flags: [{ flag: "x", tested: true, how: "switch" }], proof: ["first-a.png"] };
  const second = { verdict: "PASS", summary: "s", checks: [{ expect: "Sign  in", observed: "ok again", result: "pass" }, { expect: "pay", observed: "paid", result: "pass", proof: ["b.png"] }], goals: [{ issue: "#8", goal: "h", observed: "ok", result: "met" }], flags: [{ flag: "x", tested: false, why: "not reached" }], proof: ["b.png"] };
  const m = mergeSettled(settled, second);
  assert.equal(m.verdict, "PASS");
  assert.deepEqual((m.checks as { expect: string }[]).map((x) => x.expect), ["sign in", "pay"], "a settled check run again with the same result counts once");
  assert.deepEqual((m.goals as { issue: string }[]).map((g) => g.issue), ["#7", "#8"]);
  assert.deepEqual(m.flags, [{ flag: "x", tested: true, how: "switch" }], "a flag only the first test tested stays tested");
  // A second test may find a settled goal missed after all; a settled failure it can never undo.
  const missed = mergeSettled(settled, { ...second, goals: [{ issue: "#7", goal: "g", observed: "gone", result: "missed" }] });
  assert.equal(missed.verdict, "FAIL");
  const failed = { ...settled, checks: [{ expect: "sign in", observed: "broken", result: "fail" }] };
  const undo = mergeSettled(failed, { verdict: "PASS", summary: "", checks: [{ expect: "sign in", observed: "fine now", result: "pass" }], proof: [] });
  assert.equal(undo.verdict, "FAIL");
  assert.deepEqual((undo.checks as { result: string }[]).map((x) => x.result), ["fail", "pass"]);
  // Something still blocked keeps the run BLOCKED.
  assert.equal(mergeSettled(settled, { verdict: "BLOCKED", checks: [{ expect: "pay", observed: "no card", result: "blocked" }] }).verdict, "BLOCKED");
});

test("a pass and a block on the same check merge alike in either order", () => {
  const pass = { expect: "pay", observed: "paid on desktop", result: "pass" };
  const block = { expect: "pay", observed: "no card", result: "blocked" };
  const second = { verdict: "PASS", summary: "", checks: [{ expect: "pay", observed: "paid", result: "pass" }], proof: [] };
  for (const checks of [[pass, block], [block, pass]]) {
    const settled = { summary: "", checks, proof: [] };
    const m = mergeSettled(settled, second);
    assert.equal(m.verdict, "PASS", JSON.stringify(checks.map((c) => c.result)));
    assert.equal((m.checks as unknown[]).length, 2);
    assert.deepEqual(mergeSettled(settled, m).checks, m.checks, "merging the merged result again changes nothing");
  }
});

test("two blocked checks of one key stay two when the merged result is merged again", () => {
  const block = { expect: "pay", observed: "no card", result: "blocked" };
  const settled = { summary: "", checks: [block, { ...block }], proof: [] };
  const once = mergeSettled(settled, { verdict: "PASS", summary: "", checks: [{ expect: "pay", observed: "paid", result: "pass" }], proof: [] });
  const twice = mergeSettled(settled, once);
  assert.deepEqual((once.checks as Array<{ result: string }>).map((c) => c.result), ["pass", "blocked"]);
  assert.deepEqual(twice.checks, once.checks);
  assert.equal((twice.checks as unknown[]).length, 2);
});

test("a rerun that reads exactly like the settled pass answers the blocked check", () => {
  const pass = { expect: "pay", observed: "ok", result: "pass" };
  const block = { expect: "pay", observed: "no card", result: "blocked" };
  const second = { verdict: "PASS", summary: "", checks: [{ ...pass }], proof: [] };
  for (const checks of [[pass, block], [block, pass]]) {
    const settled = { summary: "", checks, proof: [] };
    const m = mergeSettled(settled, second);
    assert.equal(m.verdict, "PASS", JSON.stringify(checks.map((c) => c.result)));
    assert.equal((m.checks as unknown[]).length, 2);
    assert.deepEqual(mergeSettled(settled, m).checks, m.checks, "merging the merged result again changes nothing");
  }
});

test("a blocked check the second test left out stays blocked, so a SKIP never passes it", async () => {
  // Astra's case: the first test passed A and was blocked on B; the second wrote SKIP without checks.
  const c = ctx();
  const r = parseRecipe(RECIPE);
  assert.ok((await prepare(c, r)).ok);
  writeFileSync(
    join(c.work, "settled.json"),
    JSON.stringify({
      summary: "B needs mail",
      checks: [
        { expect: "A", observed: "ok", result: "pass", proof: ["first-a.png"] },
        { expect: "B", observed: "no mail service", result: "blocked", fix: "fake the mail service" },
      ],
      proof: ["first-a.png"],
    }),
  );
  writeFileSync(join(c.out, "first-a.png"), PNG);
  writeFileSync(join(c.out, "verdict.json"), JSON.stringify({ verdict: "SKIP", summary: "nothing to test", checks: [], proof: [] }));
  const f = await finish(c, r, 10_000);
  assert.equal(f.outcome, "BLOCKED");
  assert.deepEqual(f.judged.problems, []);
  assert.deepEqual(f.judged.verdict?.checks.map((x) => [x.expect, x.result]), [["A", "pass"], ["B", "blocked"]]);
  assert.match(f.judged.verdict?.checks[1]?.observed ?? "", /^The second test did not test this again/);
});

test("the same text in two flag states stays two checks", () => {
  const off = { expect: "[cart off] the cart opens", observed: "old", result: "pass", flag: "cart", state: "off", proof: ["first-off.png"] };
  const settled = { summary: "", checks: [off, { expect: "[cart on] the cart opens", observed: "cannot switch", result: "blocked", flag: "cart", state: "on", fix: "flags.switch" }], flags: [{ flag: "cart", tested: true, how: "admin" }], proof: ["first-off.png"] };
  // The second tester ran the off state again too: counted once; the on state takes its result.
  const both = mergeSettled(settled, { verdict: "PASS", summary: "", checks: [{ ...off, proof: ["off2.png"] }, { expect: "[cart on] the cart opens", observed: "new", result: "pass", flag: "cart", state: "on", proof: ["on.png"] }], proof: ["on.png"] });
  assert.deepEqual((both.checks as { state: string; result: string }[]).map((x) => [x.state, x.result]), [["off", "pass"], ["on", "pass"]]);
  assert.equal(both.verdict, "PASS");
  // Only the off state again: the on state stays blocked instead of collapsing into the off pass.
  const offOnly = mergeSettled(settled, { verdict: "PASS", summary: "", checks: [{ ...off, proof: ["off2.png"] }], proof: [] });
  assert.equal(offOnly.verdict, "BLOCKED");
  assert.equal((offOnly.checks as unknown[]).length, 2);
  // Merging the merged result again changes nothing.
  assert.deepEqual(mergeSettled(settled, both), both);
});

test("a desktop pass never answers a check the copy blocked on the phone, in any order", () => {
  const desktop = { expect: "[desktop] the cart opens", observed: "ok", result: "pass", proof: ["first-d.png"] };
  const phone = { expect: "[phone-s] the cart opens", observed: "no touch", result: "blocked", fix: "f" };
  for (const checks of [[desktop, phone], [phone, desktop]]) {
    const settled = { summary: "", checks, proof: ["first-d.png"] };
    const m = mergeSettled(settled, { verdict: "PASS", summary: "", checks: [{ expect: "[desktop]  The cart opens", observed: "ok", result: "pass", proof: ["d2.png"] }], proof: ["d2.png"] });
    assert.equal(m.verdict, "BLOCKED");
    assert.equal((m.checks as { expect: string; result: string }[]).find((c) => c.expect.startsWith("[phone-s]"))?.result, "blocked");
    assert.equal((m.checks as unknown[]).length, 2);
    assert.deepEqual(mergeSettled(settled, m), m);
  }
});

test("a blocked target image is answered only by a comparison with it as a target", () => {
  const settled = { summary: "", checks: [{ expect: "B", observed: "no data", result: "blocked", fix: "f" }], references: [{ image: "reference-1.png", target: true, why: "mockup", observed: "needs data", result: "blocked" }], proof: [] };
  const checks = [{ expect: "B", observed: "ok", result: "pass", proof: ["b.png"] }];
  const m = mergeSettled(settled, { verdict: "PASS", summary: "", checks, references: [{ image: "reference-1.png", target: false, why: "old screen", observed: "" }], proof: ["b.png"] });
  assert.equal(m.verdict, "BLOCKED");
  assert.equal((m.references as { target: boolean }[])[0]?.target, true);
  const met = mergeSettled(settled, { verdict: "PASS", summary: "", checks, references: [{ image: "reference-1.png", target: true, why: "mockup", observed: "matches", result: "met" }], proof: ["b.png"] });
  assert.equal(met.verdict, "PASS");
});

test("the second tester tests only what the copy blocked", () => {
  const p = testerPrompt({
    repo: "o/r", pr: 1, head: "h", base: "b", url: "http://x", out: "/o", work: "/w", criteria: "", recipe: parseRecipe(RECIPE), issues: ["#7", "#8"],
    retest: { checks: [{ expect: "pair Zotero", observed: "no Zotero client", fix: "a Zotero test client" }], settled: [{ expect: "open the report", result: "fail" }], goals: ["#8"], references: [] },
  });
  assert.match(p, /This is the second test of this PR/);
  assert.match(p, /- open the report \(fail\)/);
  assert.match(p, /- pair Zotero\. Before: no Zotero client The copy lacked: a Zotero test client/);
  assert.match(p, /judge only #8/);
  assert.doesNotMatch(testerPrompt({ repo: "o/r", pr: 1, head: "h", base: "b", url: "http://x", out: "/o", work: "/w", criteria: "", recipe: parseRecipe(RECIPE) }), /second test/);
});

test("a step's captured output is cut to its end as it arrives and leaves no file behind", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-captured-"));
  const r = await runCaptured("bash", ["-c", "head -c 5000 /dev/zero | tr '\\0' a; echo END; echo oops >&2"], { cwd: dir, env: process.env, timeout: 10_000, max: 100 });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.length, 100);
  assert.ok(r.stdout.endsWith("aEND\n"), "the end is kept: it says why a step failed");
  assert.equal(r.stderr, "oops\n");
  // 200 MB of output: only the end is kept, in memory, and nothing reaches the disk.
  const big = await runCaptured("bash", ["-c", "head -c 200000000 /dev/zero; echo LAST"], { cwd: dir, env: process.env, timeout: 60_000, max: 1000 });
  assert.equal(big.status, 0);
  assert.equal(big.stdout.length, 1000);
  assert.ok(big.stdout.endsWith("\0LAST\n"));
  assert.deepEqual(readdirSync(dir), [], "no capture file");
});

test("a step that ignores SIGTERM ends by SIGKILL soon after its timeout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-stubborn-"));
  const t0 = Date.now();
  const r = await runCaptured("bash", ["-c", "trap '' TERM; echo stubborn; while true; do sleep 0.05; done"], { cwd: dir, env: process.env, timeout: 300, killGrace: 300 });
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
  assert.equal(r.signal, "SIGKILL");
  assert.equal((r.error as NodeJS.ErrnoException | undefined)?.code, "ETIMEDOUT");
  assert.match(r.stdout, /stubborn/);
});

test("a daemon a step leaves behind neither holds the step nor dies of its closed pipe", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-daemon-"));
  const pidFile = join(dir, "daemon.pid");
  const writes = join(dir, "daemon.writes");
  t.after(() => {
    try {
      const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
      if (Number.isSafeInteger(pid) && pid > 1) process.kill(pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Record progress only after writing to both pipes. Exit even if the test cannot
  // clean up, and use synchronous writes so a broken pipe stops the daemon.
  const daemon = `
    const { appendFileSync, writeSync } = require("node:fs");
    const write = () => {
      writeSync(1, "stdout from daemon\\n".repeat(64));
      writeSync(2, "stderr from daemon\\n".repeat(64));
      appendFileSync("daemon.writes", ".");
    };
    setTimeout(() => process.exit(0), 15_000);
    write();
    setInterval(write, 10);
  `;
  const t0 = Date.now();
  const r = await runCaptured("bash", ["-c", `
    "$1" -e "$2" "$PWD" &
    pid=$!
    echo "$pid" > daemon.pid
    while [[ ! -s daemon.writes ]] && kill -0 "$pid" 2>/dev/null; do sleep 0.01; done
    test -s daemon.writes
  `, "daemon-step", process.execPath, daemon], { cwd: dir, env: process.env, timeout: 10_000, max: 1000 });
  assert.equal(r.status, 0);
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
  assert.equal(r.stdout.length, 1000);
  assert.match(r.stdout, /stdout from daemon/);
  assert.equal(r.stderr.length, 1000);
  assert.match(r.stderr, /stderr from daemon/);

  // Give a failed sink time to close its copy of the pipes before sampling.
  await new Promise((resolve) => setTimeout(resolve, 250));
  const before = statSync(writes).size;
  const deadline = Date.now() + 2000;
  while (statSync(writes).size === before && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(statSync(writes).size > before, "the daemon still writes after capture returns");
  assert.deepEqual(readdirSync(dir).sort(), ["daemon.pid", "daemon.writes"], "no capture file");
});

test("prepare returns as soon as env.up has started a daemon that keeps running", async () => {
  const c = ctx();
  const r = parseRecipe(RECIPE.replace(`up: 'echo up >> "$GESPANN_WORK/order"'`, `up: 'sleep 30 & echo up >> "$GESPANN_WORK/order"'`));
  const t0 = Date.now();
  assert.ok((await prepare(c, r)).ok);
  assert.ok(Date.now() - t0 < 10_000, `prepare took ${Date.now() - t0} ms`);
  await finish(c, r, 1000);
});

test("a quick check keeps both clocks even when no worker polled it while it ran", async () => {
  const { writeProgress } = await import("../src/verify/timings.ts");
  const c = ctx();
  mkdirSync(c.work);
  const update = (result: string | null, at: number) => writeProgress(c.work, JSON.stringify({ checks: [{ expect: "visible", result }] }), at);
  update(null, 1000);
  update("running", 1050);
  update("pass", 1150);
  update("pass", 1250);
  const snapshot = JSON.parse(readFileSync(join(c.work, "progress.json"), "utf8"));
  assert.equal(snapshot.plannedMs, 1000);
  update(null, 9000);
  update("running", 9100);
  update("pass", 9200);
  const retry = JSON.parse(readFileSync(join(c.work, "progress.json"), "utf8"));
  assert.deepEqual(retry.checks, [{ expect: "visible", result: "pass", startedMs: 9100, endedMs: 9200 }]);
  assert.deepEqual(snapshot.checks, [{ expect: "visible", result: "pass", startedMs: 1050, endedMs: 1150 }]);
});

test("background service output is filtered before it reaches the run log directory", async (t) => {
  const c = ctx();
  t.after(() => rmSync(c.root, { recursive: true, force: true }));
  const secret = "ghp_" + "A".repeat(36);
  const r = parseRecipe(RECIPE.replace(
    'echo up > "$GESPANN_WORK/svc.txt"; sleep 60',
    `printf "%s\\n" "ordinary output" "${secret}"; sleep 60`,
  ).replace('test -f "$GESPANN_WORK/svc.txt"', 'grep -q "ordinary output" "$GESPANN_WORK/svc.log"'));
  try {
    assert.equal((await prepare(c, r)).ok, true);
    const log = readFileSync(join(c.work, "svc.log"), "utf8");
    assert.ok(!log.includes(secret), "the log includes the unfiltered credential");
    assert.match(log, /\[redacted GitHub token\]/);
  } finally {
    await finish(c, r, 1000);
  }
});

test("an unfinished optional check cannot delay finish after a required check settles", async () => {
  const c = ctx();
  const yaml = RECIPE.replace("cleanup:", `  - { name: slow, run: "sleep 120", required: false }
cleanup:`);
  const r = parseRecipe(yaml);
  assert.ok((await prepare(c, r)).ok);
  const start = performance.now();
  const result = await finish(c, r, 3000);
  assert.ok(performance.now() - start < 2000, "finish waited for an optional check");
  assert.deepEqual(result.alongside, [{ name: "golden", exit: 0, required: true }, { name: "slow", exit: null, required: false }]);
});

test("fast prepare and finish subprocesses keep complete timings with no stderr warning", async (t) => {
  const { execFile, execFileSync } = await import("node:child_process");
  const { symlinkSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
  const run = (args: string[], cwd: string, env = process.env) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
      execFile(process.execPath, args, { cwd, env }, (err, stdout, stderr) =>
        resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr }),
      ),
    );
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gespann-timing-cli-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  const recipe = join(dir, "verify.yml");
  writeFileSync(recipe, `version: 1
trigger: { paths: ["**"] }
setup:
  - { name: step1, run: "true" }
env:
  up: "true"
  down: "true"
  url: ${process.env.TEST_COPY_URL}
`);
  const runDir = join(dir, "run");
  const common = ["--recipe", recipe, "--pr", "7", "--head", "a".repeat(40), "--base", "b".repeat(40), "--run", "0123456789ab", "--dir", runDir];
  const prep = await run([bin, "verify", "prepare", ...common], dir, { ...process.env, GESPANN_STREAM_TIMINGS: "1" });
  assert.equal(prep.code, 0, prep.stderr);
  assert.equal(prep.stderr, "", "prepare must flush its timing writes without warning");
  writeFileSync(join(runDir, "out", "home.png"), Buffer.from("89504e470d0a1a0a0000000d", "hex"));
  writeFileSync(join(runDir, "out", "verdict.json"), JSON.stringify({ verdict: "PASS", summary: "ok", checks: [{ expect: "e", observed: "o", result: "pass", proof: ["home.png"] }], proof: ["home.png"] }));
  const fin = await run([bin, "verify", "finish", ...common, "--wait", "0", "--facts"], dir);
  assert.equal(fin.code, 0, fin.stderr);
  assert.equal(fin.stderr, "", "finish must not warn Timing incomplete on exit");
  const timing = JSON.parse(readFileSync(join(runDir, "work", "result.json"), "utf8")).timing;
  assert.equal(timing.complete, true);
  assert.match(timing.events, /"phase":"Prepare step","detail":"step1"/);
  assert.match(timing.events, /"phase":"Teardown","detail":"environment down"/);

  // Missing timings.jsonl (e.g. a recipe without prepare spans) still finishes complete.
  unlinkSync(join(runDir, "work", "timings.jsonl"));
  const emptyFin = await run([bin, "verify", "finish", ...common, "--wait", "0", "--facts"], dir);
  assert.equal(emptyFin.code, 0, emptyFin.stderr);
  assert.equal(emptyFin.stderr, "");
  assert.equal(JSON.parse(readFileSync(join(runDir, "work", "result.json"), "utf8")).timing.complete, true);

  // A symlink at timings.jsonl is still rejected and surfaces Timing incomplete.
  symlinkSync(recipe, join(runDir, "work", "timings.jsonl"));
  const badFin = await run([bin, "verify", "finish", ...common, "--wait", "0", "--facts"], dir);
  assert.equal(badFin.code, 0, badFin.stderr);
  assert.match(badFin.stderr, /^Timing incomplete$/m);
  assert.equal(JSON.parse(readFileSync(join(runDir, "work", "result.json"), "utf8")).timing.complete, false);
});
