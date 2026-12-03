// Mixed versions after a merge: the sandbox installs the runner from GESPANN_REF (default main), so the new
// runner meets the previous worker and server until both are deployed. Every combination of old and new
// worker and server runs here with the real runner. "Old" means real binaries of the previous release:
//   TEST_OLD_ORCHESTRATOR=<orchestrator built from origin/main>  TEST_OLD_SERVER=<origin/main checkout, npm ci>
// Without them only the new worker and server run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { until } from "./child.mjs";
import { previousServer, previousWorker, world } from "./world.mjs";

const conclusions = { PASS: "success", BLOCKED: "neutral", FAIL: "neutral", SKIP: "skipped" };

// `old` is what the runner decides for a worker that did not announce manifest collection.
const proofCases = [
  { name: "top-level proof", cites: ["cart.png", "file-0.png"], outcome: { new: "PASS", old: "PASS" } },
  { name: "nested proof", cites: ["nested/cart.png", "file-0.png"], outcome: { new: "PASS", old: "FAIL" } },
  { name: "proof missing at finish", cites: ["cart.png", "file-0.png"], missing: ["file-0.png"], outcome: { new: "BLOCKED", old: "FAIL" } },
  {
    name: "proof lost after finish", cites: ["cart.png", "file-0.png"], lost: ["file-0.png"],
    outcome: { new: "BLOCKED", old: "BLOCKED" },
    // Nothing of this release runs after the runner when worker and server are both old.
    todo: "an old worker with an old server publishes what it copied, as before this release",
  },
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

test("mixed worker and server versions with the new runner", { concurrency: 4 }, async (t) => {
  const cases = [];
  for (const combo of combinations) {
    const label = `worker ${combo.worker}, server ${combo.server}`;
    for (const c of proofCases) {
      const todo = combo.worker === "old" && combo.server === "old" && c.todo;
      cases.push(t.test(`${label}: ${c.name}`, { skip: skipReason(combo), timeout: 120_000, ...(todo && { todo }) }, async (t) => {
        const runner = { cites: c.cites, missing: c.missing, lost: c.lost };
        const { w, run, check } = await started(t, { outcomes: ["PASS"], runner, previousWorker: combo.worker === "old", previousServer: combo.server === "old" });
        assert.deepEqual(runner.announced, [combo.worker === "new"], "only this release's worker announces manifest collection");
        const expected = c.outcome[combo.worker];
        assert.equal(run.outcome, expected, w.job().log);
        assert.equal(check.conclusion, conclusions[expected]);
        const { cited, missing } = await unreachable(w, run);
        if (check.conclusion === "success") {
          assert.deepEqual(missing, [], "a passing check links only proof the server serves");
          assert.equal(cited.length, c.cites.length);
        }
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
