// Mixed versions after a merge: the sandbox installs the runner from GESPANN_REF (default main), so the new
// runner meets the previous worker and server until both are deployed. Every combination of old and new
// worker and server runs here with the real runner. "Old" means real binaries of the previous release:
//   TEST_OLD_ORCHESTRATOR=<orchestrator built from origin/main>  TEST_OLD_SERVER=<origin/main checkout, npm ci>
// Without them only the current components run. An optional TEST_MANIFEST_RUNNER points to a runner that predates blocked proof checks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { until } from "./child.mjs";
import { previousServer, previousWorker, world } from "./world.mjs";

const conclusions = { PASS: "success", BLOCKED: "neutral", FAIL: "neutral", SKIP: "skipped" };

const proofCases = [
  { name: "top-level proof", cites: ["cart.png", "file-0.png"] },
  { name: "nested proof", cites: ["nested/cart.png", "file-0.png"] },
  { name: "missing at judging after repair", missing: ["file-0.png"] },
  { name: "lost after judging after repair", lost: ["file-0.png"] },
  { name: "no screenshot after repair", cites: [] },
  { name: "first failure survives missing proof on repair", missing: ["file-0.png"], firstFail: true },
];

const combinations = [
  { worker: "new", server: "new" },
  { worker: "new", server: "old" },
  { worker: "old", server: "new" },
  { worker: "old", server: "old" },
];

function skipReason({ worker, server }) {
  if (worker === "old" && !previousWorker) return "set TEST_OLD_ORCHESTRATOR to an orchestrator built from origin/main";
  if (server === "old" && !previousServer) return "set TEST_OLD_SERVER to an origin/main checkout";
  return false;
}

async function started(t, scenario) {
  const w = await world(t, scenario);
  await w.server();
  await w.gh.send(w.origin);
  await until(() => w.job(), "webhook to enqueue the job");
  await w.worker();
  const job = await until(() => {
    const job = w.job();
    return job?.finished && job;
  }, "worker to finish the job");
  assert.equal(job.status, "done", job.log);
  const run = await until(() => {
    const run = w.run();
    const check = run && w.gh.checks.get(run.check_run_id);
    return check?.status === "completed" && run;
  }, "completed GitHub check");
  return { w, job, run, check: w.gh.checks.get(run.check_run_id) };
}

/** Every file the published verdict cites, fetched from the server's proof URL. */
async function unreachable(w, run) {
  const judged = JSON.parse(run.verdict);
  const groups = [judged.verdict, ...judged.verdict.checks];
  const cited = [...new Set(groups.flatMap((g) => g.proof ?? []))];
  const missing = [];
  for (const file of cited) {
    const response = await fetch(`${w.origin}/proof/${run.token}/${encodeURIComponent(file)}`);
    if (response.status !== 200 || !(await response.arrayBuffer()).byteLength) missing.push(file);
  }
  return { cited, missing };
}

test("mixed runner, worker and server versions", { concurrency: 4 }, async (t) => {
  const cases = [];
  for (const combo of combinations) {
    const label = `worker ${combo.worker}, server ${combo.server}`;
    for (const version of ["new", "old"]) for (const c of proofCases) {
      if (version === "old" && ["nested proof", "top-level proof"].includes(c.name)) continue;
      const skip = skipReason(combo) || (version === "old" && !previousServer && "set TEST_OLD_SERVER for the main runner");
      cases.push(t.test(`runner ${version}, ${label}: ${c.name}`, { skip, timeout: 120_000 }, async (t) => {
        const repair = !["top-level proof", "nested proof"].includes(c.name);
        const runner = { ...c, cites: c.cites ?? ["cart.png", "file-0.png"], repair, oldRunner: version === "old" && previousServer };
        const { w, run, check } = await started(t, { outcomes: repair ? ["BLOCKED", "PASS"] : ["PASS", "PASS"], runner,
          previousWorker: combo.worker === "old", previousServer: combo.server === "old" });
        if (repair) {
          assert.equal(w.sb.testers.length, 2);
          assert.match(w.job().log, /both tests together/);
        }
        assert.ok(runner.announced.every(v => v === (combo.worker === "new")));
        const oldPair = version === "old" && combo.worker === "old";
        const gap = c.missing || !runner.cites.length || (c.name === "nested proof" && (version === "old" || combo.worker === "old"));
        const expected = c.firstFail || (gap && oldPair) ? "FAIL" : gap ? "BLOCKED" : "PASS";
        assert.equal(run.outcome, expected, w.job().log);
        assert.equal(check.conclusion, conclusions[expected]);
        if (c.lost) {
          const { missing } = await unreachable(w, run);
          const canWarn = combo.worker === "new" || (combo.server === "new" && version === "new");
          assert.equal(JSON.parse(run.verdict).proofWarnings?.length > 0, canWarn);
          if (canWarn) assert.match(w.gh.comments[0], /Could not show all proof/);
          assert.deepEqual(missing, canWarn ? [] : c.lost);
        }
        if (expected === "BLOCKED") assert.ok(JSON.parse(run.verdict).verdict.checks.some(c => c.result === "blocked" && c.fix));
      }));
    }
    cases.push(t.test(`${label}: failed CI ends the run without a sandbox`, { skip: skipReason(combo), timeout: 120_000 }, async (t) => {
      const { w, run, check } = await started(t, { outcomes: [], failedCi: ["build"], previousWorker: combo.worker === "old", previousServer: combo.server === "old" });
      assert.equal(run.status, "done");
      assert.equal(run.outcome, "SKIP");
      assert.match(run.ci_failed ?? "", /build/, "the failed check is saved for CI recovery");
      assert.equal(check.conclusion, "skipped");
      assert.equal(w.sb.testers.length, 0);
    }));
  }
  await Promise.all(cases);
});


test("repair with an unmarked manifest from an earlier runner", { skip: !process.env.TEST_MANIFEST_RUNNER }, async t => {
  const runner = { oldRunner: process.env.TEST_MANIFEST_RUNNER, repair: true, cites: ["cart.png", "gone.png"], missing: ["gone.png"] };
  const { w, run, check } = await started(t, { outcomes: ["BLOCKED", "PASS"], runner });
  assert.match(w.job().log, /both tests together/);
  assert.equal(run.outcome, "BLOCKED");
  assert.equal(check.conclusion, "neutral");
  assert.ok(JSON.parse(run.verdict).verdict.checks.some(c => c.result === "blocked" && c.fix.includes("Capture")));
});
