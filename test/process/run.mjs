import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { until } from "./child.mjs";
import { png, summaries } from "./sandbox.mjs";
import { world } from "./world.mjs";

const cases = [
  { name: "PASS", outcomes: ["PASS"], conclusion: "success" },
  { name: "FAIL with the gate off", outcomes: ["FAIL"], conclusion: "neutral" },
  { name: "tester crash without a verdict", outcomes: ["crash"], conclusion: "neutral" },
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
  }, "worker to finish the job", 19_000);
  assert.equal(job.status, "done", job.log);
  const run = w.run();
  assert.deepEqual(w.gh.history, expectedHistory);
  const check = w.gh.checks.get(run.check_run_id);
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

test("signed GitHub webhook through the real server and worker", { concurrency: 3, timeout: 55_000 }, async (t) => {
  await Promise.all(cases.map((scenario) => t.test(scenario.name, { timeout: 28_000 }, async (t) => {
    const w = await world(t, scenario);
    await w.server();
    await w.gh.send(w.origin);
    const queued = await until(() => w.job(), "webhook to enqueue the job");
    assert.equal(w.run()?.status, "queued");
    assert.equal(queued.status, "queued");
    assert.equal(queued.kind, "run");
    assert.equal(queued.run_id, w.run().id);
    await w.worker();
    await assertReport(w, scenario.outcomes.at(-1), scenario.conclusion);
    assert.equal(w.sb.testers.length, 1);
  })));
});
