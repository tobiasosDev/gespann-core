// Exercise the installed worker protocol with real runner and server processes.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { stopCause } from "../../src/server/comment.ts";
import { concurrency, root, until, workerBinary } from "./child.mjs";
import { previousServer, previousWorker, world } from "./world.mjs";

// One suite so its tests overlap (child.mjs: concurrency); the body keeps its indentation.
describe("verdict decisions across versions", { concurrency }, () => {

const current = fileURLToPath(root);
const legacy = previousServer && previousWorker;
/** The worker binary of the previous release (`old`) or of this checkout. */
const binaryOf = (old) => (old ? previousWorker : workerBinary);
const base = process.env.TEST_BASE_RUNNER;
const id = "0123456789abcdef0123456789abcdef";
// cargo runs the version matrix and the other decisions as two suites side by side
// (orchestrator/tests/process_integration.rs sets GESPANN_DECISION_PART); without it this file runs both.
const part = process.env.GESPANN_DECISION_PART;
assert.ok([undefined, "matrix", "rest"].includes(part), `unknown GESPANN_DECISION_PART ${part}`);
const matrixTest = part === "rest" ? () => {} : test;
const restTest = part === "matrix" ? () => {} : test;

async function queued(t, options) {
  const w = await world(t, { runnerRoot: current, ...options });
  await w.server();
  await w.gh.send(w.origin);
  await until(() => w.job(), "queued run");
  w.write((db) => db.prepare("update runs set token = ? where id = ?").run(id, w.run().id));
  return w;
}

async function reported(w) {
  const job = await until(() => w.job()?.finished && w.job(), "finished job");
  assert.equal(job.status, "done", job.log);
  await until(() => w.gh.checks.get(w.run().check_run_id)?.status === "completed", "published check");
  return w.run();
}

async function checkDecision(w, run, row, tester = "PASS") {
  const { decision, verdict } = JSON.parse(run.verdict);
  assert.equal(decision.row, row, JSON.stringify(decision));
  assert.equal(decision.outcome, run.outcome);
  assert.equal(run.status, "done");
  const check = w.gh.checks.get(run.check_run_id);
  assert.equal(check.output.title, decision.headline);
  // A run without a document gets no comment, as before: its check says why.
  if (verdict && run.outcome !== "SKIP") assert.ok(w.gh.comments.some((c) => c.includes(decision.headline.replaceAll('"', "&quot;"))), "PR comment headline");
  const page = await fetch(`${w.origin}/api/runs/${run.id}`, { headers: { cookie: `gs=${w.session}` } });
  const pageData = await page.json();
  assert.deepEqual(pageData.verdict?.decision, decision, JSON.stringify(pageData));
  const mcp = await fetch(`${w.origin}/mcp`, {method:"POST",headers:{"content-type":"application/json",authorization:`Bearer ${w.token}`},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"get_run",arguments:{run_id:run.id}}})});
  const response = await mcp.json();
  assert.deepEqual(response.result?.structuredContent?.decision, decision, JSON.stringify(response));
  if (row === "D-5") {
    const raw = await fetch(`${w.origin}/proof/${run.token}/tester-verdict.json`, { headers: { cookie: `gs=${w.session}` } });
    assert.equal((await raw.json()).verdict,tester);
  }
  // Text files behind the proof link need a viewer of the project; the link alone does not open them.
  assert.equal((await fetch(`${w.origin}/proof/${run.token}/verdict.json`)).status, 404);
  const file = await fetch(`${w.origin}/proof/${run.token}/verdict.json`, { headers: { cookie: `gs=${w.session}` } });
  const document = await file.json();
  assert.equal(document.verdict,run.outcome);
  assert.deepEqual(document.decision,decision);
  if (verdict) assert.deepEqual(document,{ ...verdict,decision });
  return decision;
}

const columns = [
  { name:"current", current:true, oldWorker:false, oldServer:false, runner:current },
  { name:"current worker, old runner", oldWorker:false, oldServer:false, runner:previousServer },
  { name:"old worker, current runner", oldWorker:true, oldServer:true, runner:current },
  { name:"all old", oldWorker:true, oldServer:true, runner:previousServer },
  { name:"old server", oldWorker:false, oldServer:true, runner:current },
  { name:"old worker, base runner", oldWorker:true, oldServer:true, runner:base },
];
const rows = [
  ["H-1 · S-1 stored outcome · S-2 done · S-7 published verdict",{}, {}, "D-14",["PASS","PASS","PASS","PASS","PASS","PASS"]],
  ["tester exits 17",{testerExits:[17]},{},"D-5",["BLOCKED","BLOCKED","PASS","PASS","BLOCKED","PASS"]],
  ["finish dies",{}, {die:true},"D-3",["BLOCKED","BLOCKED","PASS","PASS","BLOCKED","PASS"]],
  ["required failure after tester stops",{testerExits:[17]},{required:[[7]]},"D-2",Array(6).fill("FAIL")],
  ["required failure with unreadable report",{},{required:[[7]],unreadable:true},"D-2",Array(6).fill("FAIL")],
  ["M-14",{outcomes:["BLOCKED","PASS"]},{required:[[0],[7]]},"D-2",Array(6).fill("FAIL")],
  ["M-13",{}, {flag:true},"D-11",["BLOCKED","PASS","BLOCKED","PASS","BLOCKED","BLOCKED"]],
];
const other = [
  ["H-6",{}, {required:[Array(360).fill(0)]},"D-14","PASS"],
  ["H-9",{outcomes:["FAIL"]},{noProof:true},"D-1","FAIL"],
  ["H-10",{}, {cleanup:true},"D-14","PASS"],
  ["D-4",{}, {prepareFailure:true},"D-4","BLOCKED"],
  ["D-6",{}, {required:[[null]]},"D-6","FAIL"],
  ["D-7",{}, {unreadable:true},"D-7","BLOCKED"],
  ["D-8",{}, {rejected:true},"D-8","FAIL"],
  ["D-12",{outcomes:["BLOCKED","BLOCKED"]},{},"D-12","BLOCKED"],
  ["D-13",{outcomes:["SKIP"]},{},"D-13","SKIP"],
];

async function execute(t, column, scenario, fault, outcome, row) {
  const w = await queued(t,{...scenario,fault,runnerRoot:column.runner,previousWorker:column.oldWorker,previousServer:column.oldServer});
  await w.worker();
  const run = await reported(w);
  assert.equal(run.outcome,outcome,w.job().log);
  const check = w.gh.checks.get(run.check_run_id);
  assert.equal(check.conclusion, {PASS:"success",SKIP:"neutral",FAIL:"neutral",BLOCKED:"neutral"}[outcome], JSON.stringify(check.output));
  if (!column.oldWorker && !column.oldServer) {
    const d = await checkDecision(w,run,row);
    if (column.current && !Object.keys(scenario).length && !Object.keys(fault).length) {
      const page = await (await fetch(`${w.origin}/api/runs/${run.id}`, { headers: { cookie: `gs=${w.session}` } })).json();
      assert.equal(page.timingPending, false);
      assert.equal(w.sql.prepare("select outcome from run_spans where run_id=? and source_key='worker-finished'").get(run.id)?.outcome, "ok");
      assert.equal(w.sql.prepare("select count(*) n from run_spans where run_id=? and source_key='incomplete'").get(run.id).n, 0);
    }
    if (fault.required?.[0]?.length === 360) {
      assert.ok(w.sb.finishes[0].summary.length > 16_000);
      assert.deepEqual(d.lines, []);
    }
    if (fault.cleanup) assert.match(d.lines.join("\n"), /env.down failed/);
    if (fault.noProof) assert.deepEqual(JSON.parse(run.verdict).verdict.checks[0].proof, []);
  }
  if (column.oldServer && outcome==="BLOCKED") assert.doesNotMatch(check.output.summary,/Why it counts as failed/);
  const files = {};
  for (const name of JSON.parse(run.files)) {
    // Signed in: media the verdict does not list (a report without proof) is only for viewers of the project.
    const response = await fetch(`${w.origin}/proof/${run.token}/${name}`, { headers: { cookie: `gs=${w.session}` } });
    assert.equal(response.status,200,name);
    files[name] = Buffer.from(await response.arrayBuffer()).toString("base64");
  }
  const finishes = w.sb.finishes.map(({facts,...outputs}) => {
    assert.equal(facts,!column.oldWorker && column.runner===current);
    return outputs;
  });
  return {files,finishes};
}

for (const [name,scenario,fault,row,expected] of rows) {
  matrixTest(name, {concurrency: 3}, async (t) => {
    const results = [];
    await Promise.all(columns.map((column,i) => t.test(column.name,{skip:!column.runner || (column.oldWorker || column.oldServer) && !legacy},async (t) => {
      const effective = column.runner===previousServer && fault.flag ? "D-14" : row;
      results[i] = await execute(t,column,scenario,fault,expected[i],effective);
    })));
    const withCompleteTiming = (capture, addUntestedFlags = false) => {
      const copy = structuredClone(capture);
      for (const output of copy.finishes) {
        const v = JSON.parse(output.result);
        if (addUntestedFlags && v.judged.verdict) {
          v.judged.verdict = Object.fromEntries(Object.entries(v.judged.verdict).flatMap(([key,value]) => key==="proof" ? [["untestedFlags",[]],[key,value]] : [[key,value]]));
        }
        // Older runners raced their timing worker on fast finishes and wrote complete: false.
        if (v.timing) v.timing.complete = true;
        output.result = JSON.stringify(v, null, 2) + "\n";
      }
      return copy;
    };
    if (results[2]) {
      for (const output of results[2].finishes) assert.equal(JSON.parse(output.result).timing?.complete, true);
    }
    if (results[2] && results[5]) assert.deepEqual(results[2], withCompleteTiming(results[5]), "unmodified base runner output, byte for byte");
    if (results[2] && results[3] && !fault.flag) {
      // The base already writes untestedFlags even when empty. Verify this exact additive
      // field explicitly; the independent comparison above checks the base bytes as written.
      assert.deepEqual(results[2], withCompleteTiming(results[3], true), "old runner differences beyond the approved base change");
    }
  });
}
for (const [name,scenario,fault,row,outcome] of other) restTest(name,async (t) => {
  await execute(t,columns[0],scenario,fault,outcome,row);
});

/** One run with the current worker, runner and server: its decision and the PR comment. */
async function decided(t, scenario, fault, outcome, row) {
  const w = await queued(t, { ...scenario, fault });
  await w.worker();
  const run = await reported(w);
  assert.equal(run.outcome, outcome, w.job().log);
  const word = scenario.outcomes?.[0] ?? "PASS";
  const d = await checkDecision(w, run, row, word === "CLAIM" ? "PASS" : word);
  assert.equal(new Set(d.lines).size, d.lines.length, `no line twice: ${JSON.stringify(d.lines)}`);
  return { w, d, comment: w.gh.comments.at(-1) ?? "" };
}
const shown = (line) => line.replaceAll('"', "&quot;");

restTest("W-7: a required check that failed in the first test and passed after the repair is shown", async (t) => {
  const { w, d, comment } = await decided(t, { outcomes: ["BLOCKED", "PASS"] }, { required: [[7], [0]] }, "PASS", "D-14");
  assert.equal(w.sb.repairs.length, 1);
  const line = 'Required check "required check 1" exited 7 in the first test and passed after the copy was fixed.';
  assert.deepEqual(d.lines, [line]);
  assert.ok(comment.includes(shown(line)), comment);
});

restTest("D-10a: a collection that failed as a whole is never a PASS", async (t) => {
  await t.test("would pass: BLOCKED", async (t) => {
    const { d } = await decided(t, {}, { listFails: true }, "BLOCKED", "D-10a");
    assert.equal(d.headline, "Blocked: the test's files could not be collected");
    assert.equal(d.fix, "Use Rerun.");
    assert.equal(d.lines.length, 1);
    assert.match(d.lines[0], /^Could not collect the run files: .*500/);
  });
  await t.test("a failure stays FAIL with the line", async (t) => {
    const { d } = await decided(t, { outcomes: ["FAIL"] }, { listFails: true }, "FAIL", "D-1");
    assert.match(d.lines.join("\n"), /Could not collect the run files/);
  });
  for (const status of [500, 404]) {
    await t.test(`files listed, every copy answers ${status}: BLOCKED`, async (t) => {
      const { d } = await decided(t, {}, { downloadFails: status }, "BLOCKED", "D-10a");
      assert.equal(d.fix, "Use Rerun.");
      assert.match(d.lines[0], new RegExp(`^Could not collect the run files: none of the \\d+ files could be copied: .*${status}`));
    });
  }
  await t.test("every copy fails on a FAIL: FAIL with the line", async (t) => {
    const { d } = await decided(t, { outcomes: ["FAIL"] }, { downloadFails: 500 }, "FAIL", "D-1");
    assert.match(d.lines.join("\n"), /none of the \d+ files could be copied/);
  });
  await t.test("healthy: a run without files to copy stays SKIP", async (t) => {
    const { d } = await decided(t, { outcomes: ["SKIP"] }, { emptyList: true, downloadFails: 500 }, "SKIP", "D-13");
    assert.deepEqual(d.lines, []);
  });
  await t.test("healthy: one of two files lost stays PASS (per-file loss is not a whole failure)", async (t) => {
    const { w, d } = await decided(t, {}, { downloadFails: 500, lost: "cart.png" }, "PASS", "D-14");
    assert.deepEqual(d.lines, []);
    assert.ok(!JSON.parse(w.run().files).includes("cart.png"));
  });
});

restTest("W-1 · M-14: a required check of a second test that does not count is said to count", async (t) => {
  const { d } = await decided(t, { outcomes: ["BLOCKED", "PASS"], testerExits: [0, 5] }, { required: [[0], [7]] }, "FAIL", "D-2");
  assert.ok(d.lines.includes('The second test did not count: exit 5. Its required checks count: "required check 1" exited 7.'), JSON.stringify(d.lines));
  assert.doesNotMatch(d.lines.join("\n"), /result stands/);
});

restTest("D-3: a finish that died before it read the report does not say the tester wrote none", async (t) => {
  const { d } = await decided(t, {}, { dieEarly: true }, "BLOCKED", "D-3");
  assert.equal(d.attempts[0].doc, "unknown");
  assert.doesNotMatch(d.lines.join("\n"), /verdict\.json/);
  for (const line of d.lines) assert.doesNotMatch(line, /:\s*$/, "no line ends in an empty cause");
});

restTest("D-7 and D-2 without a usable report say each thing once", async (t) => {
  await t.test("D-7", async (t) => {
    const { d } = await decided(t, {}, { unreadable: true }, "BLOCKED", "D-7");
    assert.deepEqual(d.lines, ["verdict.json is not JSON"]);
  });
  await t.test("D-2", async (t) => {
    const { d, comment } = await decided(t, {}, { required: [[7]], unreadable: true }, "FAIL", "D-2");
    assert.deepEqual(d.lines, ['alongside check "required check 1" exited 7', "verdict.json is not JSON"]);
    assert.equal(comment.split(shown(d.headline)).length - 1, 1, comment);
  });
});

restTest("M-11 · W-1: the failures of a second test that does not count are said to count", async (t) => {
  const { d, comment } = await decided(t, { outcomes: ["BLOCKED", "FAIL"], testerExits: [0, 5] }, {}, "FAIL", "D-1");
  assert.deepEqual(d.lines, ['The second test did not count: exit 5. Its failed checks count: "The cart shows its total".']);
  assert.deepEqual(d.attempts[1].partial, []);
  assert.doesNotMatch(comment, /result stands|not counted/);
});

restTest("D-4 and D-5 give the server's own stop texts as their fix", async (t) => {
  await t.test("D-4", async (t) => {
    const { d } = await decided(t, {}, { prepareFailure: true }, "BLOCKED", "D-4");
    assert.deepEqual([d.headline, d.fix], Object.values(stopCause("env.up failed")));
  });
  await t.test("D-5", async (t) => {
    const { d } = await decided(t, { testerExits: [17] }, {}, "BLOCKED", "D-5");
    assert.equal(d.fix, stopCause(d.lines[0]).what);
  });
});

restTest("a failed startup gets one repair and the full test on the same PR", async (t) => {
  const { w, d } = await decided(t, {}, { startup: "fix" }, "PASS", "D-14");
  assert.equal(w.sb.repairs.length, 1);
  assert.equal(w.sb.testers.length, 1);
  assert.equal(w.run().error, null);
  assert.deepEqual(d.attempts.map(a => [a.tester, a.counts]), [["none", false], ["ok", true]]);
  assert.match(d.lines.join("\n"), /setup step "build" failed/);
  assert.doesNotMatch(JSON.stringify(d), /file changed as we read it|wrote no verdict/);
  assert.ok(w.sb.prepares.some(p => p.command.includes("--validate-copy")), w.job().log);
});

restTest("a failed startup without a finish receipt never starts a repair", async (t) => {
  const { w } = await decided(t, {}, { startup: "fix", dieEarly: true }, "BLOCKED", "D-3");
  assert.equal(w.sb.repairs.length, 0);
  assert.equal(w.sb.testers.length, 0);
});

for (const [startup, tests, row, outcome, scenario] of [
  ["refuse", 0, "D-4", "BLOCKED", {}],
  ["interrupted", 0, "D-4", "BLOCKED", {}],
  ["exit", 0, "D-4", "BLOCKED", {}],
  ["weaken", 0, "D-4", "BLOCKED", {}],
  ["again", 0, "D-4", "BLOCKED", {}],
  ["unchanged", 0, "D-4", "BLOCKED", {}],
  ["readiness", 1, "D-14", "PASS", {}],
  ["fix", 1, "D-1", "FAIL", { outcomes: ["FAIL"] }],
  ["fix", 1, "D-5", "BLOCKED", { testerExits: [17] }],
  ["fix", 1, "D-12", "BLOCKED", { outcomes: ["BLOCKED"] }],
]) restTest(`startup repair ${startup} preserves ${row}`, async (t) => {
  const { w, d } = await decided(t, scenario, { startup }, outcome, row);
  assert.equal(w.sb.repairs.length, 1);
  assert.equal(w.sb.testers.length, tests);
  assert.equal(d.attempts.length, tests || startup === "again" ? 2 : 1);
  if (!tests || row === "D-5") assert.ok(!w.sb.prepares.some(p => p.command.includes("--validate-copy")), w.job().log);
  if (startup === "interrupted") assert.match(w.job().log, /could not read the completed repair reply/);
  if (startup === "exit") assert.match(w.job().log, /Codex exited 1/);
  if (startup === "refuse") assert.match(w.job().log, /cannot: the build itself is broken/);
  if (startup === "weaken") assert.match(w.job().log, /removed setup step/);
});

restTest("A-1: an interrupted tester gets no repair", async (t) => {
  const { w } = await decided(t, { outcomes: ["BLOCKED"], testerExits: [17] }, {}, "BLOCKED", "D-5");
  assert.equal(w.sb.repairs.length, 0);
  assert.equal(w.sb.testers.length, 1);
});

restTest("C-0 and comparable: a claim is excused only by a base test that counts", async (t) => {
  await t.test("C-0: a first test that does not count is not compared", async (t) => {
    const { w } = await decided(t, { outcomes: ["CLAIM"], testerExits: [17] }, {}, "BLOCKED", "D-5");
    assert.equal(w.sb.testers.length, 1);
  });
  await t.test("a base test that does not count excuses nothing", async (t) => {
    const { w, d } = await decided(t, { outcomes: ["CLAIM", "SAME"], testerExits: [0, 9] }, {}, "FAIL", "D-1");
    assert.equal(w.sb.testers.length, 2);
    assert.equal(d.headline, "Failed: 1 of 2 checks");
  });
  await t.test("a base test that counts excuses the claim", async (t) => {
    const { d } = await decided(t, { outcomes: ["CLAIM", "SAME"] }, {}, "PASS", "D-14");
    assert.equal(d.headline, "Passed: 1 check, 1 already broken on main");
  });
});

// Wait at the first provider operation after the named durable step, then kill the
// process. Expiring the dead fixture's lease avoids waiting for the production timeout.
for (const [id,fromOld,toOld,key,stage,expected] of [
  ["T-1",false,false,"a1.facts","collected","BLOCKED"],
  ["T-2",true,false,"a1.prepare","tester","BLOCKED"],
  ["T-2 after legacy finish",true,false,"a1.finish","result","BLOCKED"],
  ["T-4",true,false,"finished","stop","PASS"],
  ["T-5",false,true,"a1.finish","result","PASS"],
  ["T-6",false,true,"collect.result","original","PASS"],
  ["T-7",false,true,"finished","stop","BLOCKED"],
]) restTest(id,{skip:(fromOld || toOld) && !legacy},async (t) => {
  const waiting = Promise.withResolvers();
  const gate = Promise.withResolvers();
  t.after(gate.resolve);
  let once = false;
  let w;
  const repair = ["T-6","T-7"].includes(id);
  w = await queued(t, {
    fault:{settled:repair}, previousWorker:fromOld, outcomes:repair ? ["BLOCKED","PASS"] : ["PASS"],
    testerExits:repair ? [0,17] : [17],
    async barrier(method, path, body, params) {
      if (!w || once) return;
      const reached = stage==="tester" ? body?.command?.includes("/work/prompt.txt") && body.command.includes("codex exec")
        : stage==="result" ? method==="GET" && params.get("path")?.endsWith("/work/result.json")
        : stage==="original" ? method==="GET" && params.get("path")?.endsWith("/work/tester-verdict.json")
        : stage==="stop" ? method==="POST" && path.endsWith("/stop")
        : body?.command?.includes("2>/dev/null && {") && body.command.includes("wc -c");
      if (reached && w.sql.prepare("select 1 from job_steps where job_id=? and key=?").get(w.job().id,key)) {
        once = true;
        waiting.resolve();
        await gate.promise;
        return false;
      }
    },
  });
  const first = await w.worker({ binary: binaryOf(fromOld) });
  // The queue lock and the SQLite database belong to this disposable world.
  await until(() => once, `worker at ${key}`, 80_000).catch((err) => {
    gate.resolve();
    throw new Error(`${err.message}\n${w.job().log}`, {cause:err});
  });
  await waiting.promise;
  const before = w.run().verdict;
  await first.stop("SIGKILL");
  gate.resolve();
  w.write((db) => db.prepare("update jobs set heartbeat=null,owner=null where id=? and status='running'").run(w.job().id));
  await w.worker({ binary: binaryOf(toOld) });
  const run = await reported(w);
  assert.equal(run.outcome,expected,w.job().log);
  if (key==="finished") assert.equal(run.verdict,before);
  const published = await (await fetch(`${w.origin}/proof/${run.token}/verdict.json`, { headers: { cookie: `gs=${w.session}` } })).json();
  assert.equal(published.verdict,run.outcome);
  if (id==="T-7") {
    for (const k of ["a2.merged","a2.keep","base.keep"]) assert.equal(w.sql.prepare("select result from job_steps where key=?").get(k)?.result,"null");
  }
  if (id==="T-2") assert.equal(w.sb.finishes[0].facts,true);
  if (id==="T-2 after legacy finish") assert.equal(JSON.parse(w.sql.prepare("select result from job_steps where key='a1.facts'").get().result).protocol,1);
});

// Section 4: a job that fails after the first reported finish still saves its verdict from the journal. The worker is
// killed at `key`; the sandbox service then fails the next worker's first sandbox call, before any sandbox step.
async function failedAfter(t, scenario, key, stage) {
  const waiting = Promise.withResolvers();
  const gate = Promise.withResolvers();
  t.after(gate.resolve);
  let once = false;
  let refuse = false;
  let w;
  w = await queued(t, {
    ...scenario,
    async barrier(method, path, body, params) {
      if (refuse && method === "GET" && /^\/sandboxes\/box-\d+$/.test(path)) return { status: 500, body: {} };
      if (!w || once) return;
      const reached = stage === "original" ? method === "GET" && params.get("path")?.endsWith("/work/tester-verdict.json")
        : body?.command?.includes("2>/dev/null && {") && body.command.includes("wc -c");
      if (reached && w.sql.prepare("select 1 from job_steps where job_id=? and key=?").get(w.job().id, key)) {
        once = true;
        waiting.resolve();
        await gate.promise;
        return false;
      }
    },
  });
  const first = await w.worker();
  await until(() => once, `worker at ${key}`, 80_000);
  await waiting.promise;
  await first.stop("SIGKILL");
  refuse = true;
  gate.resolve();
  w.write((db) => db.prepare("update jobs set heartbeat=null,owner=null where id=? and status='running'").run(w.job().id));
  await w.worker();
  const run = await reported(w);
  assert.match(w.job().log, /Could not finish the remaining run steps/);
  const { decision } = JSON.parse(run.verdict);
  assert.equal(decision.outcome, run.outcome);
  assert.equal(w.gh.checks.get(run.check_run_id).output.title, decision.headline);
  return { run, decision };
}

restTest("the fallback save: nothing collected is never a PASS (D-10a)", async (t) => {
  const { run, decision } = await failedAfter(t, {}, "a1.facts", "collected");
  assert.equal(run.outcome, "BLOCKED");
  assert.equal(decision.row, "D-10a");
  assert.equal(decision.lines.filter((l) => l.startsWith("Could not finish the remaining run steps")).length, 1);
});

restTest("the fallback save keeps the files this worker collected", async (t) => {
  const { run, decision } = await failedAfter(t, {}, "collect.result", "original");
  assert.equal(run.outcome, "PASS");
  assert.equal(decision.row, "D-14");
  assert.ok(JSON.parse(run.files).includes("cart.png"), run.files);
});

restTest("the fallback save compares no claim of a test that does not count (C-0)", async (t) => {
  const { run, decision } = await failedAfter(t, { outcomes: ["CLAIM"], testerExits: [17] }, "a1.facts", "collected");
  assert.equal(run.outcome, "BLOCKED");
  assert.equal(decision.row, "D-5");
  assert.equal(JSON.parse(run.verdict).verdict.checks[1].pre_existing, "The footer is the same on main");
});
});
