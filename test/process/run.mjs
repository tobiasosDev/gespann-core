import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { until } from "./child.mjs";
import { a, c } from "./github.mjs";
import { png, summaries } from "./sandbox.mjs";
import { world } from "./world.mjs";

const cases = [
  {
    name: "new push supersedes a tester still running on the old head",
    outcomes: ["PASS", "PASS"], hold: [0], conclusion: "success",
    async midRun(w) {
      w.gh.pr.head.sha = c;
      await w.gh.send(w.origin, "synchronize", { payload: { before: a, after: c } });
      await until(() => w.job(c), "webhook to enqueue the new head");
      await until(() => w.job(a)?.finished, "superseded job to stop", 12_000);
      assert.equal(w.run(a)?.status, "cancelled");
      assert.equal(w.job(a)?.status, "cancelled");
      assert.equal(w.run(a)?.verdict, null);
      assert.ok(w.sb.kills.includes(w.sb.testers[0].pid), "superseded tester was killed");
      assert.deepEqual(w.gh.comments, [], "old head never posted a verdict");
      return [...history(a, "cancelled"), ...history(c, "success")];
    },
  },
  {
    name: "BLOCKED, then one data repair and a passing retest",
    outcomes: ["BLOCKED", "PASS"], conclusion: "success",
    checkHistory: [
      { head: a, status: "queued" },
      { head: a, status: "in_progress" }, // first test
      { head: a, status: "in_progress" }, // repair
      { head: a, status: "in_progress" }, // retest
      { head: a, status: "completed", conclusion: "success" },
    ],
    assertSteps(w) {
      assert.equal(w.sb.repairs.length, 1);
      assert.match(w.job().log, /verdict: BLOCKED/);
      assert.equal(w.sb.prepares.length, 2);
      assert.match(w.sb.prepares[1].command, /--data .*run-data\/data\.sh/);
    },
  },
  {
    name: "worker restarts while the tester is running",
    outcomes: ["PASS"], hold: [0], conclusion: "success",
    async midRun(w, { worker }) {
      assert.deepEqual(await worker.stop("SIGTERM"), [0, null]);
      const replacement = await w.worker();
      await replacement.wait(/picking it up where it was/);
      w.sb.testers[0].released = true;
    },
  },
  {
    name: "server restarts while the tester is running",
    outcomes: ["PASS"], hold: [0], conclusion: "success",
    async midRun(w, { server }) {
      const origin = w.origin;
      await server.stop();
      await w.server();
      assert.equal(w.origin, origin);
      w.sb.testers[0].released = true;
    },
  },
  { name: "PASS", outcomes: ["PASS"], conclusion: "success" },
  { name: "FAIL with the gate off", outcomes: ["FAIL"], conclusion: "neutral" },
  { name: "tester crash without a verdict", outcomes: ["crash"], conclusion: "neutral" },
  {
    name: "a transient GitHub error during terminal check publication",
    outcomes: ["PASS"], conclusion: "success", failPublication: true,
    todo: "CS-2 / OR-6: GitHub's failed terminal update is acknowledged without retry",
    async beforeReport(w) {
      await until(() => w.gh.failures === 1, "the injected terminal check failure", 19_000);
      await until(() => w.gh.checks.get(w.run().check_run_id)?.conclusion === "success", "retry to publish the terminal check", 8_000);
    },
  },
  {
    name: "untrusted fork head waits for maintainer approval",
    fork: true, outcomes: [],
    async webhook(w) {
      await w.worker();
      await w.gh.send(w.origin);
      const check = await until(() => w.gh.checks.get(1)?.output && w.gh.checks.get(1), "maintainer approval check");
      assert.equal(check.output.title, "Waiting for a maintainer: comment /gespann test <commit>");
      assert.ok(check.output.summary.includes(`/gespann test ${a}`));
      assert.deepEqual(w.gh.history, [{ head: a, status: "queued" }, { head: a, status: "queued" }]);
      assert.equal(w.run(), undefined);
      assert.equal(w.job(), undefined);
      assert.equal(w.sb.testers.length, 0);
      assert.deepEqual(w.gh.comments, []);
    },
  },
  {
    name: "server restarts after writing the run but before enqueue",
    outcomes: ["PASS"], conclusion: "success",
    todo: "CS-1 / OR-1: a crash before enqueue strands the run",
    async webhook(w, server, blocked) {
      await w.gh.send(w.origin);
      await blocked.promise;
      assert.equal(w.run()?.status, "queued");
      await server.stop();
      blocked.release();
      await w.server();
      await w.worker();
      await until(() => w.job(), "restart to recover the orphaned run", 4_000);
      await assertReport(w, "PASS", "success");
    },
    blockCheckCreation: true,
  },
];

function history(head, conclusion) {
  return [
    { head, status: "queued" },
    { head, status: "in_progress" },
    { head, status: "completed", conclusion },
  ];
}

async function assertReport(w, outcome, conclusion, expectedHistory = history(w.gh.pr.head.sha, conclusion)) {
  const job = await until(() => {
    const job = w.job();
    return job?.finished && job;
  }, "worker to finish the job", 23_000);
  assert.equal(job.status, "done", job.log);
  const run = w.run();
  const check = await until(() => {
    const check = w.gh.checks.get(run.check_run_id);
    return check?.status === "completed" && (outcome === "crash" || w.gh.comments.length > 0) && check;
  }, "completed GitHub check and verdict publication");
  assert.deepEqual(w.gh.history, expectedHistory);
  if (outcome === "crash") {
    assert.equal(run.verdict, null);
    assert.deepEqual(w.gh.comments, []);
    assert.equal(check.output.title, "gespann could not test this PR: no verdict");
    return;
  }
  assert.equal(run.outcome, outcome);
  assert.equal(run.status, "done");
  assert.equal(check.output.title, `${outcome}: ${summaries[outcome]}`);
  assert.deepEqual(w.gh.writes, ["POST"]);
  const expected = readFileSync(new URL(`fixtures/${outcome.toLowerCase()}-comment.md`, import.meta.url), "utf8").trimEnd()
    .replaceAll("{{token}}", run.token).replaceAll("{{run}}", String(run.id)).replaceAll("{{head}}", run.head.slice(0, 7));
  assert.deepEqual(w.gh.comments, [expected]);
  assert.equal(check.output.summary, expected);
  assert.deepEqual(JSON.parse(run.files), ["cart.png"]);
  const proof = await fetch(`${w.origin}/proof/${run.token}/cart.png`, { signal: AbortSignal.timeout(3_000) });
  assert.equal(proof.status, 200);
  assert.deepEqual(Buffer.from(await proof.arrayBuffer()), png);
}

test("signed GitHub webhook through the real server and worker", { concurrency: 4, timeout: 55_000 }, async (t) => {
  await Promise.all(cases.map((scenario) => t.test(scenario.name, { timeout: 36_000, todo: scenario.todo }, async (t) => {
    const entered = Promise.withResolvers();
    const released = Promise.withResolvers();
    t.after(() => released.resolve());
    const w = await world(t, {
      ...scenario,
      ...(scenario.blockCheckCreation && {
        beforeCreate: () => {
          entered.resolve();
          return released.promise;
        },
      }),
    });
    const server = await w.server();
    if (scenario.webhook) {
      await scenario.webhook(w, server, { promise: entered.promise, release: released.resolve });
      return;
    }
    await w.gh.send(w.origin);
    const queued = await until(() => w.job(), "webhook to enqueue the job");
    assert.equal(w.run()?.status, "queued");
    assert.equal(queued.status, "queued");
    assert.equal(queued.kind, "run");
    assert.equal(queued.run_id, w.run().id);
    const worker = await w.worker();
    let expectedHistory = scenario.checkHistory;
    if (scenario.midRun) {
      await until(() => w.sb.testers[0]?.polled, "the worker to poll the held tester", 14_000);
      assert.deepEqual(w.gh.history, history(a, "success").slice(0, 2));
      assert.equal(w.job()?.status, "running");
      assert.deepEqual(w.gh.comments, []);
      expectedHistory = await scenario.midRun(w, { server, worker });
    }
    await scenario.beforeReport?.(w);
    await assertReport(w, scenario.outcomes.at(-1), scenario.conclusion, expectedHistory);
    assert.equal(w.sb.testers.length, scenario.outcomes.length);
    scenario.assertSteps?.(w);
  })));
});
