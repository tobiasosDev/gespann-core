// Mixed versions after a merge: the sandbox installs the runner from GESPANN_REF (default main), so the new
// runner meets the previous worker until the worker is deployed, and a worker can meet a pinned older runner.
// Every combination runs here with real processes: the runner is the real `gespann verify finish` CLI, worker and
// server are real binaries. "Old" is the release before the proof manifest, a fixed commit (bade2dc3):
//   TEST_OLD_ORCHESTRATOR=<orchestrator built from it>  TEST_OLD_SERVER=<its checkout, npm ci>
// (.buildkite/jobs/orchestrator.sh builds both). Without them only the current combination runs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { until } from "./child.mjs";
import { previousServer, previousWorker, world } from "./world.mjs";

const conclusions = { PASS: "success", BLOCKED: "neutral", FAIL: "neutral", SKIP: "skipped" };

/**
 * The compatibility table (docs/self-host.md, Upgrading). Columns name worker, runner and server. `*`: a PASS
 * with a cited file the server does not have, the old release's gap; it shows only where the worker is old.
 */
const columns = [
  { key: "current", worker: "new", runner: "new", server: "new" },
  { key: "current worker, old runner", worker: "new", runner: "old", server: "new" },
  { key: "old worker, current runner", worker: "old", runner: "new", server: "old", same: "all old" },
  { key: "all old", worker: "old", runner: "old", server: "old" },
  { key: "current worker and runner, old server", worker: "new", runner: "new", server: "old" },
];
const rows = [
  { name: "files cited top-level", cites: ["cart.png", "file-0.png"], expect: ["PASS", "PASS", "PASS", "PASS", "PASS"] },
  { name: "a file cited in a subfolder", cites: ["nested/cart.png", "file-0.png"], expect: ["PASS", "FAIL", "FAIL", "FAIL"] },
  { name: "a cited file missing when the verdict is judged", cites: ["cart.png", "file-0.png"], missing: ["file-0.png"], expect: ["BLOCKED", "FAIL", "FAIL", "FAIL", "BLOCKED"] },
  { name: "a cited file lost between judging and collection", cites: ["cart.png", "file-0.png"], lost: ["file-0.png"], expect: ["BLOCKED", "BLOCKED", "PASS*", "PASS*", "BLOCKED"] },
  { name: "a cited non-image file", cites: ["cart.png", "trace.txt"], expect: ["PASS", "BLOCKED", "PASS*", "PASS*"] },
  { name: "two different screenshots with the same thumbnail", cites: ["cart.png", "second.png"], thumbs: true, expect: ["PASS", "PASS", "PASS*", "PASS*"] },
];

/** TEST_MIXED_ONLY=<regular expression>: run only the cases whose name matches, while working on one. */
const only = process.env.TEST_MIXED_ONLY ? new RegExp(process.env.TEST_MIXED_ONLY) : null;

function skipReason(column, name) {
  if (only && !only.test(name)) return "not selected by TEST_MIXED_ONLY";
  if (column.worker === "old" && !previousWorker) return "set TEST_OLD_ORCHESTRATOR to an orchestrator built from bade2dc3";
  if ((column.server === "old" || column.runner === "old") && !previousServer) return "set TEST_OLD_SERVER to a checkout of bade2dc3";
  return false;
}

async function finished(w) {
  await until(() => w.job()?.finished, "worker to finish the job").catch((error) => {
    throw new Error(`${error.message}\njob: ${JSON.stringify(w.job())}`, { cause: error });
  });
  const job = w.job();
  assert.equal(job.status, "done", job.log);
  return until(() => {
    const run = w.run();
    const check = run && w.gh.checks.get(run.check_run_id);
    return check?.status === "completed" && run;
  }, "completed GitHub check");
}

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The tester's cited originals the server does not serve, by their bytes. */
async function absentOriginals(w, run, runner) {
  const hashes = new Set();
  for (const file of JSON.parse(run.files)) {
    const response = await fetch(`${w.origin}/proof/${run.token}/${encodeURIComponent(file)}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (response.status === 200 && bytes.length) hashes.add(sha(bytes));
  }
  return [...runner.bytes].filter(([path, bytes]) => !runner.missing?.includes(path) && !hashes.has(sha(bytes))).map(([path]) => path);
}

/** Every file the published verdict cites that the server does not serve. */
async function unreachableCitations(w, run) {
  const judged = JSON.parse(run.verdict);
  const cited = [...new Set([judged.verdict, ...judged.verdict.checks].flatMap((g) => g.proof ?? []))];
  const missing = [];
  for (const file of cited) {
    const response = await fetch(`${w.origin}/proof/${run.token}/${encodeURIComponent(file)}`);
    if (response.status !== 200 || !(await response.arrayBuffer()).byteLength) missing.push(file);
  }
  return missing;
}

test("the compatibility table: current and old worker, runner and server", { concurrency: 4 }, async (t) => {
  const results = new Map();
  const cases = [];
  for (const [c, column] of columns.entries()) {
    for (const row of rows) {
      const expected = row.expect[c];
      if (!expected) continue;
      const name = `${column.key}: ${row.name}`;
      cases.push(t.test(name, { skip: skipReason(column, name), timeout: 120_000 }, async (t) => {
        const runner = { cites: row.cites, missing: row.missing, lost: row.lost, thumbs: row.thumbs };
        const w = await world(t, { outcomes: ["PASS"], runner, previousWorker: column.worker === "old", previousServer: column.server === "old", previousRunner: column.runner === "old" });
        await w.server();
        await w.gh.send(w.origin);
        await until(() => w.job(), "webhook to enqueue the job");
        await w.worker();
        const run = await finished(w);
        const check = w.gh.checks.get(run.check_run_id);
        assert.deepEqual(runner.announced, [column.worker === "new"], "only the current worker passes --proof-manifest=1");
        const outcome = expected.replace("*", "");
        assert.equal(run.outcome, outcome, w.job().log);
        assert.equal(check.conclusion, conclusions[outcome]);
        const absent = await absentOriginals(w, run, runner);
        if (expected.endsWith("*")) assert.ok(absent.length, "this row exercises a cited file the server never received");
        else if (outcome === "PASS") {
          assert.deepEqual(absent, [], "a PASS has every cited original, by its bytes, on the server");
          assert.deepEqual(await unreachableCitations(w, run), [], "a passing check links only proof the server serves");
        }
        const judged = JSON.parse(run.verdict);
        if (outcome === "BLOCKED") assert.match(judged.problems.join("\n"), /Missing proof "(file-0\.png|trace\.txt)"/);
        results.set(name, { outcome: run.outcome, conclusion: check.conclusion, problems: judged.problems, proof: judged.verdict?.proof, files: JSON.parse(run.files).sort() });
      }));
    }
  }
  await Promise.all(cases);
  // An old worker gives main's result for the same input, whichever runner the sandbox installed.
  for (const column of columns.filter((c) => c.same)) {
    for (const row of rows) {
      const [mine, main] = [results.get(`${column.key}: ${row.name}`), results.get(`${column.same}: ${row.name}`)];
      await t.test(`${column.key} equals ${column.same}: ${row.name}`, { skip: !mine || !main ? "needs both cells" : false }, () => {
        assert.deepEqual(mine, main);
      });
    }
  }
});
