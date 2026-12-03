// Mixed versions (PR #205): the real runner, worker and server of this checkout and of an older one,
// in every combination, with a fixture sandbox and GitHub. Run by .buildkite/jobs/mixed-versions.sh:
// TEST_ORCHESTRATOR is this checkout's worker, TEST_OLD_ORCHESTRATOR and TEST_OLD_ROOT the older
// worker binary and checkout (origin/main), with its dependencies installed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { root, until } from "./child.mjs";
import { world } from "./world.mjs";

const old = { root: process.env.TEST_OLD_ROOT, worker: process.env.TEST_OLD_ORCHESTRATOR };
const current = { root: fileURLToPath(root), worker: process.env.TEST_ORCHESTRATOR };

const faults = {
  "clean run": {},
  "tester exits 17 after writing PASS": { testerExits: [17] },
  "finish dies before its summary": { loseSummary: true },
};

const versions = ["old", "new"];
const combos = versions.flatMap((runner) => versions.flatMap((worker) => versions.map((server) => ({ runner, worker, server }))));
const pick = (v) => (v === "old" ? old : current);

const missing = !old.root || !old.worker;
if (missing && process.env.GESPANN_REQUIRE_MIXED) throw new Error("TEST_OLD_ROOT and TEST_OLD_ORCHESTRATOR are required");

test("a PASS stands only when its tester and finish completed, in every mix of versions", { skip: missing, concurrency: 8 }, async (t) => {
  const results = [];
  for (const [name, fault] of Object.entries(faults)) {
    await Promise.all(combos.map((c) => t.test(`${name}: runner ${c.runner}, worker ${c.worker}, server ${c.server}`, { timeout: 120_000 }, async (t) => {
      const w = await world(t, {
        outcomes: ["PASS"], ...fault,
        runner: pick(c.runner).root,
        serverRoot: pick(c.server).root,
        workerBinary: pick(c.worker).worker,
      });
      await w.server();
      await w.gh.send(w.origin);
      await until(() => w.job(), "webhook to enqueue the job");
      await w.worker();
      const job = await until(() => w.job()?.finished && w.job(), "worker to finish the job", 90_000);
      const check = await until(() => {
        const ch = w.gh.checks.get(w.run().check_run_id);
        return ch?.status === "completed" && ch;
      }, "completed GitHub check", 30_000);
      // A new server settles what an older worker stored when the run is read.
      const run = w.run();
      const outcome = run.outcome === "PASS" && c.server === "new" ? await until(() => w.run().outcome !== "PASS" && w.run().outcome, "settled run", 2_000).catch(() => "PASS") : run.outcome;
      results.push({ fault: name, ...c, outcome, conclusion: check.conclusion, title: check.output?.title });
      const allOld = c.runner === "old" && c.worker === "old" && c.server === "old";
      if (name === "clean run") {
        assert.equal(outcome, "PASS", job.log);
        assert.equal(check.conclusion, "success");
      } else if (allOld) {
        // Recorded only: before PR #205 the older versions alone published PASS here.
      } else {
        assert.equal(outcome, "BLOCKED", job.log);
        assert.notEqual(check.conclusion, "success", JSON.stringify(check));
      }
    })));
  }
  t.diagnostic(`results ${JSON.stringify(results)}`);
});
