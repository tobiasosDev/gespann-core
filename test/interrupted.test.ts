import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { attemptIds, unbackedPass } from "../src/server/acknowledged.ts";
import { Db } from "../src/server/db.ts";
import { parseRecipe } from "../src/verify/recipe.ts";
import { finish, prepare, TESTER_STATUS, type RunContext } from "../src/verify/run.ts";
import { setupCopyHttp } from "./fixtures/copy-http.ts";

// Decision table of PR #205: a result stands only when the attempt behind it finished.
//
// | Tester                 | finish                         | Required alongside check | Result                      |
// |------------------------|--------------------------------|--------------------------|-----------------------------|
// | exit 0 in time         | acknowledged run and outcome   | passed or none           | the verdict (PASS/FAIL/...) |
// | exit 0 in time         | acknowledged FAIL              | own nonzero exit         | FAIL                        |
// | stopped / timed out    | acknowledged                   | passed, none, unfinished | BLOCKED, partial progress   |
// | stopped / timed out    | acknowledged FAIL              | own nonzero exit         | FAIL, both causes named     |
// | any                    | not acknowledged / no summary  | any                      | BLOCKED                     |

setupCopyHttp();

function ctx(): RunContext {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gespann-interrupted-")));
  writeFileSync(join(dir, "verify.yml"), "");
  return { root: dir, recipeFile: join(dir, "verify.yml"), pr: "7", head: "a".repeat(40), base: "b".repeat(40), run: "0123456789ab", work: join(dir, "work"), out: join(dir, "out") };
}

const recipe = (alongside = "exit 0") => parseRecipe(`
version: 1
trigger: { paths: ["**"] }
env:
  up: "true"
  down: "true"
  url: $TEST_COPY_URL
alongside:
  - { name: arithmetic, run: '${alongside}' }
`);

const png = Buffer.from("89504e470d0a1a0a0000000d", "hex");

function pass(c: RunContext) {
  writeFileSync(join(c.out, "home.png"), png);
  writeFileSync(join(c.out, "verdict.json"), JSON.stringify({ verdict: "PASS", summary: "ok", checks: [{ expect: "home opens", observed: "it opens", result: "pass", proof: ["home.png"] }], proof: ["home.png"] }));
  writeFileSync(join(c.work, "progress.json"), JSON.stringify({ checks: [{ id: "home", expect: "home opens", result: "pass", observed: "it opens" }, { id: "cart", expect: "cart", result: "running" }] }));
}

const result = (c: RunContext) => JSON.parse(readFileSync(join(c.work, "result.json"), "utf8")) as { outcome: string; judged: { verdict: unknown; problems: string[]; partialChecks?: unknown[] } };

test("#205 row 1: a tester that recorded exit 0 keeps its PASS", async () => {
  const c = ctx();
  const r = recipe();
  assert.ok((await prepare(c, r)).ok);
  pass(c);
  writeFileSync(join(c.work, TESTER_STATUS), '{"exit":0}');
  const f = await finish(c, r, 10_000);
  assert.equal(f.outcome, "PASS");
  assert.equal(result(c).outcome, "PASS");
});

test("#205 row 3: a tester that stopped after writing PASS is BLOCKED with its completed checks (gespann agent)", async () => {
  for (const status of ['{"exit":17}', '{"exit":null}', "{"]) {
    const c = ctx();
    const r = recipe();
    assert.ok((await prepare(c, r)).ok);
    pass(c);
    writeFileSync(join(c.work, TESTER_STATUS), status);
    const f = await finish(c, r, 10_000);
    assert.equal(f.outcome, "BLOCKED", status);
    assert.equal(f.judged.verdict, null);
    assert.match(f.judged.problems[0] ?? "", /tester stopped/);
    assert.deepEqual(f.judged.partialChecks, [{ id: "home", expect: "home opens", result: "pass", observed: "it opens" }]);
    assert.equal(existsSync(join(c.out, "verdict.json")), false, "the interrupted verdict is not published as proof");
    assert.equal(result(c).outcome, "BLOCKED");
  }
});

test("#205 row 3: Codex run directly that never completed its turn is BLOCKED; a completed or unknown log keeps PASS", async () => {
  const cases: [string, string][] = [
    ['{"type":"thread.started"}\n{"type":"turn.started"}\n{"type":"item.completed"}\n', "BLOCKED"],
    ['{"type":"turn.started"}\n{"type":"turn.failed","error":{"message":"usage limit"}}\n', "BLOCKED"],
    ['{"type":"turn.started"}\n{"type":"turn.completed","usage":{}}\n', "PASS"],
    ['{"msg":{"type":"task_started"}}\nplain text\n', "PASS"],
  ];
  for (const [log, outcome] of cases) {
    const c = ctx();
    const r = recipe();
    assert.ok((await prepare(c, r)).ok);
    pass(c);
    writeFileSync(join(c.work, "codex.jsonl"), log);
    assert.equal((await finish(c, r, 10_000)).outcome, outcome, log);
  }
});

test("#205 rows 2 and 4: a required check's own nonzero exit fails the run, also when the tester stopped", async () => {
  for (const status of ['{"exit":0}', '{"exit":17}']) {
    const c = ctx();
    const r = recipe("exit 7");
    assert.ok((await prepare(c, r)).ok);
    pass(c);
    writeFileSync(join(c.work, TESTER_STATUS), status);
    const f = await finish(c, r, 10_000);
    assert.equal(f.outcome, "FAIL", status);
    assert.ok(f.judged.problems.some((p) => /"arithmetic" exited 7/.test(p)), f.judged.problems.join("; "));
  }
});

test("#205 row 3: a required check cut off with the tester proves nothing: BLOCKED", async () => {
  const c = ctx();
  const r = recipe("sleep 30");
  assert.ok((await prepare(c, r)).ok);
  pass(c);
  writeFileSync(join(c.work, TESTER_STATUS), '{"exit":17}');
  const f = await finish(c, r, 200);
  assert.equal(f.outcome, "BLOCKED", f.judged.problems.join("; "));
});

test("#205 row 5: result.json holds a result only after finish acknowledged it", async () => {
  const c = ctx();
  const r = recipe();
  assert.ok((await prepare(c, r)).ok);
  pass(c);
  writeFileSync(join(c.work, TESTER_STATUS), '{"exit":0}');
  // An earlier finish of this run left a PASS behind.
  writeFileSync(join(c.work, "result.json"), JSON.stringify({ outcome: "PASS", judged: { outcome: "PASS", problems: [] } }));
  await assert.rejects(finish(c, r, 10_000, { acknowledge: () => {
    assert.equal(result(c).outcome, "BLOCKED", "while finish runs, the file says it did not complete");
    throw new Error("lost before the summary");
  } }));
  assert.equal(result(c).outcome, "BLOCKED");
  assert.equal(result(c).judged.verdict, null);
  assert.match(result(c).judged.problems[0] ?? "", /stopped while finishing/);
});

// --- the server, for workers from before the rule ---

const token = "0123456789abcdef01234567deadbeef";
const [first, second, base] = attemptIds(token);
const long = (exit: number | null, tail = "", timedOut = false) => JSON.stringify({ exit_code: exit, tail, timed_out: timedOut });
const summary = (run: string, outcome: string, teardownErrors: string[] = []) => JSON.stringify({ outcome, teardownErrors, run });
const steps = (entries: Record<string, string>) => new Map(Object.entries(entries));
const healthy = { "a1.tester": long(0), "a1.finish": long(0, summary(first, "PASS")) };

test("#205 server: the journal backs a PASS only when every attempt finished", () => {
  const rows: [string, Record<string, string>, boolean][] = [
    ["healthy first test", healthy, true],
    ["teardown errors after an acknowledged PASS", { ...healthy, "a1.finish": long(1, summary(first, "PASS", ["env.down failed"])) }, true],
    ["no journal of attempts (older job)", { checks: '"go"' }, true],
    ["retest after a repair", { "a1.tester": long(0), "a1.finish": long(0, summary(first, "BLOCKED")), "a2.tester": long(0), "a2.finish": long(0, summary(second, "PASS")) }, true],
    ["base comparison that failed the same way", { ...healthy, "a3.tester": long(0), "a3.finish": long(1, summary(base, "FAIL")) }, true],
    ["tester exit 17 after writing PASS", { ...healthy, "a1.tester": long(17) }, false],
    ["tester timed out with exit 0", { ...healthy, "a1.tester": long(0, "", true) }, false],
    ["tester end not recorded", { "a1.finish": long(0, summary(first, "PASS")) }, false],
    ["finish exit 1 without a summary", { ...healthy, "a1.finish": long(1, "") }, false],
    ["finish timed out", { ...healthy, "a1.finish": long(0, summary(first, "PASS"), true) }, false],
    ["finish acknowledged another run", { ...healthy, "a1.finish": long(0, summary(second, "PASS")) }, false],
    ["finish exit 1 with a PASS summary and no teardown error", { ...healthy, "a1.finish": long(1, summary(first, "PASS")) }, false],
    ["finish without the preserved plan", { "a1.tester": long(0), "a1.finish.without-plan": long(0, summary(first, "PASS")) }, false],
    ["finish lost on the retest", { "a1.tester": long(0), "a1.finish": long(0, summary(first, "BLOCKED")), "a2.tester": long(0), "a2.finish": long(1, "") }, false],
    ["base tester stopped", { ...healthy, "a3.tester": long(17), "a3.finish": long(1, summary(base, "FAIL")) }, false],
    ["last test acknowledged BLOCKED", { ...healthy, "a1.finish": long(0, summary(first, "BLOCKED")) }, false],
  ];
  for (const [name, journal, backed] of rows) assert.equal(unbackedPass(token, steps(journal)) === null, backed, name);
});

function stored(journal: Record<string, string>, outcome: "PASS" | "FAIL" = "PASS") {
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "o", name: null, avatar: null });
  const project = db.createProject({ owner_id: u.id, installation_id: 1, repo: "o/r", repo_id: 1, default_branch: "main" });
  const id = db.createRun({ project_id: project, pr: 7, title: "t", head: "h".repeat(40), base: "b".repeat(40), base_ref: "main", token });
  db.sql.exec("create table if not exists job_steps (job_id integer not null, key text not null, result text not null, primary key (job_id, key))");
  db.sql.prepare("insert into jobs (project_id, run_id, kind, status, created) values (?, ?, 'run', 'done', '')").run(project, id);
  const job = (db.sql.prepare("select id from jobs where run_id = ?").get(id) as { id: number }).id;
  for (const [k, v] of Object.entries(journal)) db.sql.prepare("insert into job_steps values (?, ?, ?)").run(job, k, v);
  const verdict = { outcome, problems: [], verdict: { verdict: outcome, summary: "s", checks: [], proof: [] } };
  db.updateRun(id, { status: "done", outcome, verdict: JSON.stringify(verdict), files: JSON.stringify(["verdict.json", "a.png"]), check_run_id: 5 });
  db.sql.exec("delete from run_publications");
  return { db, id };
}

test("#205 server: an old worker's stale PASS is BLOCKED before anything reads it, and published again", () => {
  const { db, id } = stored({ ...healthy, "a1.tester": long(17), "a1.tester.plans": JSON.stringify([{ checks: [{ id: "home", expect: "home", result: "pass", observed: "ok" }] }]) });
  const run = db.run_(id);
  assert.equal(run?.outcome, "BLOCKED");
  assert.equal(run?.status, "done", "it counts as blocked in the history, not as a broken-off run");
  const judged = JSON.parse(run?.verdict ?? "null");
  assert.equal(judged.verdict, null);
  assert.match(judged.problems[0], /exit 17/);
  assert.deepEqual(judged.partialChecks, [{ id: "home", expect: "home", result: "pass", observed: "ok" }]);
  assert.deepEqual(JSON.parse(run?.files ?? "[]"), ["a.png"], "the tester's verdict.json is no longer published");
  assert.match(run?.error ?? "", /exit 17/);
  assert.deepEqual(db.dueRunPublications(), [id], "the check and comment follow the settled result");
});

test("#205 server: healthy, older and failing runs keep their stored result", () => {
  for (const [journal, outcome] of [[healthy, "PASS"], [{}, "PASS"], [{ ...healthy, "a1.tester": long(17) }, "FAIL"]] as const) {
    const { db, id } = stored(journal, outcome);
    assert.equal(db.run_(id)?.outcome, outcome);
    assert.deepEqual(db.dueRunPublications(), []);
  }
});

test("#205: gespann agent records the tester's end next to its last message, also when it cannot start", async () => {
  const { spawnSync } = await import("node:child_process");
  const c = ctx();
  const work = join(c.root, "work");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "prompt.txt"), "test");
  const r = spawnSync(process.execPath, ["src/bin.ts", "agent", "claude", "--prompt", join(work, "prompt.txt"), "--last", join(work, "last.txt"), "--log", join(work, "codex.jsonl"), "--key-file", join(work, "absent")], { encoding: "utf8" });
  assert.notEqual(r.status, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(work, TESTER_STATUS), "utf8")), { exit: 1 });
});
