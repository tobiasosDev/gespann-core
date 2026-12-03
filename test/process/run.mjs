import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { until, waitMs } from "./child.mjs";
import { a, c } from "./github.mjs";
import { png } from "./sandbox.mjs";
import { world } from "./world.mjs";

const cases = [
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
      const tester = w.sb.testers[0];
      const polls = tester.polls;
      await w.worker();
      await until(() => tester.polls > polls, "replacement worker to poll the same tester");
      tester.released = true;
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
  {
    name: "legacy runner PASS without a manifest", outcomes: ["PASS"], conclusion: "success",
    assertPublished(w) {
      const log = w.job().log;
      assert.match(log, /Runner supplied no proof manifest/);
      assert.doesNotMatch(log, /finish did not confirm teardown|the copy did not go down cleanly/);
      assert.match(log, /verdict judged and copy down/);
      assert.match(w.sb.prepares[0]?.command ?? "", /--recipe \/home\/user\/gespann\/project\/verify\.yml\b/);
      assert.doesNotMatch(log, /recipe: \.gespann\/verify\.yml of this PR/);
    },
  },
  { name: "manifest PASS with colliding names", outcomes: ["PASS"], manifest: "present", conclusion: "success" },
  { name: "manifest missing cited screenshot", outcomes: ["PASS"], manifest: "missing", conclusion: "success" },
  { name: "manifest PASS on a path-only adapter", outcomes: ["PASS"], manifest: "present", oldAdapter: true, conclusion: "success",
    assertPublished(w) {
      for (const files of w.sb.boxes.values()) assert.ok([...files.keys()].every(path => !path.startsWith("/tmp/gespann-proof-")));
    },
  },
  { name: "manifest FAIL", outcomes: ["FAIL"], manifest: "present", conclusion: "neutral" },
  { name: "previous server with complete proof", outcomes: ["PASS"], manifest: "present", oldServer: true, conclusion: "success" },
  { name: "previous server with missing proof", outcomes: ["PASS"], manifest: "missing", oldServer: true, conclusion: "success" },
  // A newer worker reporting to a server of the proof stack: the server's BLOCKED counts, never a green check under its reasons.
  { name: "proof-stack server with proof lost in transfer", outcomes: ["PASS"], manifest: "missing", proofStackServer: true, conclusion: "neutral" },
  { name: "FAIL with the gate off", outcomes: ["FAIL"], conclusion: "neutral" },
  { name: "tester crash without a verdict", outcomes: ["crash"], conclusion: "neutral" },
  {
    name: "a new push supersedes a tester still running on the old head",
    outcomes: ["PASS", "PASS"], hold: [0], conclusion: "success",
    async midRun(w) {
      w.gh.pr.head.sha = c;
      await w.gh.send(w.origin, "synchronize", { payload: { before: a, after: c } });
      await until(() => w.job(c), "webhook to enqueue the new head");
      await until(() => w.job(a)?.finished, "superseded job to stop");
      assert.equal(w.run(a).status, "cancelled");
      assert.equal(w.job(a).status, "cancelled");
      assert.equal(w.run(a).verdict, null);
      assert.ok(w.sb.kills.includes(w.sb.testers[0].pid), "superseded tester was killed");
    },
    assertPublished(w) {
      assert.deepEqual(checkHistory(w, a), history(a, "cancelled"));
      assert.equal(w.gh.checks.get(w.run(a).check_run_id).head_sha, a);
    },
  },
  {
    name: "a transient GitHub error during terminal check publication",
    outcomes: ["PASS"], conclusion: "success", failPublication: true,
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
    name: "server restarts at the first GitHub write for a queued run",
    outcomes: ["PASS"], conclusion: "success", blockCheckCreation: true,
    async webhook(w, { t, server, blocked }) {
      await w.gh.send(w.origin);
      await until(() => blocked.entered, "GitHub check creation to pause");
      assert.equal(w.run()?.status, "queued");
      assert.equal(w.gh.checks.size, 0);
      await server.stop();
      blocked.release();
      await w.server();

      // The request can finish at GitHub after its caller dies. Advance the abandoned
      // publication's two-minute lease so the test exercises recovery without waiting it out.
      const queuesRuns = w.sql.prepare("select 1 from sqlite_schema where type = 'table' and name = 'run_publications'").get();
      if (queuesRuns) {
        await until(() => w.gh.checks.size === 1, "GitHub to complete the interrupted request");
        w.expirePublication();
        await until(() => w.run()?.check_run_id, "the new server to find the existing check");
      }
      await w.worker();
      if (!queuesRuns && !w.job()) {
        await t.test("restart preserves the queued job", { todo: "CS-1 / OR-1: the run is stranded without a job" }, () => {
          assert.ok(w.job(), "the saved run has a worker job after restart");
        });
        return;
      }
      await assertReport(w, "PASS", "success");
      assert.equal(w.gh.checks.size, 1);
      assert.equal(w.sb.testers.length, 1);
    },
  },
];

function history(head, conclusion) {
  return [
    { head, status: "queued" },
    { head, status: "in_progress" },
    { head, status: "completed", conclusion },
  ];
}

function checkHistory(w, head) {
  return w.gh.history.filter((event) => event.head === head);
}

async function finishedJob(w) {
  const job = await until(() => {
    const job = w.job();
    return job?.finished && job;
  }, "worker to finish the job");
  assert.equal(job.status, "done", job.log);
  return job;
}

async function assertReport(w, outcome, conclusion, expectedHistory = history(w.gh.pr.head.sha, conclusion)) {
  await finishedJob(w);
  const { run, check } = await until(() => {
    const run = w.run();
    const check = w.gh.checks.get(run.check_run_id);
    return check?.status === "completed" && (outcome === "crash" || run.comment_id !== null) && { run, check };
  }, "completed GitHub check and verdict publication");
  assert.equal(check.head_sha, run.head);
  assert.deepEqual(checkHistory(w, run.head), expectedHistory);
  if (outcome === "crash") {
    assert.equal(run.verdict, null);
    assert.deepEqual(w.gh.comments, []);
    assert.equal(check.output.title, "Could not test: gespann stopped before a verdict");
    return;
  }
  assert.equal(check.output.title, outcome === "PASS" ? "Passed: 1 check" : "Failed: 1 of 1 check");
  assert.equal(check.output.summary, await assertVerdict(w, run, outcome));
}

async function assertVerdict(w, run, outcome) {
  assert.equal(run.outcome, outcome);
  assert.equal(run.status, "done");
  assert.equal(run.comment_id, 1);
  assert.deepEqual(w.gh.writes, ["POST"]);
  const seconds = Math.round((Date.parse(run.finished) - Date.parse(run.started)) / 1000);
  assert.ok(seconds >= 0);
  const expected = readFileSync(new URL(`fixtures/${outcome.toLowerCase()}-comment.md`, import.meta.url), "utf8").trimEnd()
    .replaceAll("{{token}}", run.token).replaceAll("{{run}}", String(run.id)).replaceAll("{{head}}", run.head.slice(0, 7)) + `\n\nTest duration: ${seconds} s.`;
  assert.deepEqual(w.gh.comments, [expected]);
  assert.deepEqual(JSON.parse(run.files).sort(), ["cart.png", "verdict.json"]);
  const proofUrl = `${w.origin}/proof/${run.token}`;
  const proof = await fetch(`${proofUrl}/cart.png`, { signal: AbortSignal.timeout(waitMs) });
  assert.equal(proof.status, 200);
  assert.deepEqual(Buffer.from(await proof.arrayBuffer()), png);
  const verdict = await fetch(`${proofUrl}/verdict.json`, { signal: AbortSignal.timeout(waitMs) });
  assert.equal(verdict.status, 200);
  assert.deepEqual(await verdict.json(), JSON.parse(run.verdict).verdict);
  return expected;
}

function publication(w) {
  return w.sql.prepare("select tries, error from run_publications where run_id = ?").get(w.run().id);
}

async function assertRetry(t, w) {
  // Until CS-2 / OR-6 lands, the server acknowledges the report despite GitHub's 503.
  // Keep the failure isolated to the check assertion. The verdict and comment must still work.
  const queuesTerminalResults = w.sql.prepare("select 1 from sqlite_schema where type = 'trigger' and name = 'publish_final_run'").get();
  if (!queuesTerminalResults) {
    const job = await finishedJob(w);
    assert.equal(w.gh.terminalAttempts, 1);
    assert.match(job.log, /could not complete the GitHub check: GitHub 503/);
    await assertVerdict(w, w.run(), "PASS");
    await t.test("the terminal check is retried", { todo: "CS-2 / OR-6: publication retry is missing" }, () => {
      assert.equal(w.gh.checks.get(w.run().check_run_id).conclusion, "success");
    });
    return;
  }

  await assertReport(w, "PASS", "success");
  assert.equal(w.gh.terminalAttempts, 2, "one failed update followed by one successful retry");
  await until(() => !publication(w), "delivered publication to leave the queue");
}

test("signed GitHub webhook through the real server and worker", { concurrency: true }, async (t) => {
  await Promise.all(cases.map((scenario) => t.test(scenario.name, { timeout: 120_000 }, async (t) => {
    const gate = Promise.withResolvers();
    const blocked = { entered: false, release: gate.resolve };
    t.after(blocked.release);
    const w = await world(t, {
      ...scenario,
      ...(scenario.blockCheckCreation && {
        beforeCreate() {
          blocked.entered = true;
          return gate.promise;
        },
      }),
      beforeRetry() {
        const pending = publication(w);
        assert.equal(pending?.tries, 2);
        assert.match(pending?.error ?? "", /GitHub 503/);
      },
    });
    const server = await w.server();
    if (scenario.webhook) {
      await scenario.webhook(w, { t, server, blocked });
      return;
    }
    await w.gh.send(w.origin);
    const queued = await until(() => w.job(), "webhook to enqueue the job");
    assert.equal(w.run()?.status, "queued");
    assert.equal(queued.status, "queued");
    assert.equal(queued.kind, "run");
    assert.equal(queued.run_id, w.run().id);
    const worker = await w.worker();
    if (scenario.midRun) {
      await until(() => w.sb.testers[0]?.polls, "the worker to poll the held tester");
      assert.deepEqual(w.gh.history, history(a, "success").slice(0, 2));
      assert.equal(w.job().status, "running");
      assert.deepEqual(w.gh.comments, []);
      await scenario.midRun(w, { server, worker });
    }
    if (scenario.failPublication) await assertRetry(t, w);
    else if (scenario.manifest) {
      await finishedJob(w);
      const run = w.run();
      const judged = JSON.parse(run.verdict);
      const missing = scenario.manifest === "missing";
      assert.equal(run.outcome, scenario.proofStackServer ? "BLOCKED" : scenario.outcomes[0]);
      assert.deepEqual(checkHistory(w, run.head), history(run.head, scenario.conclusion));
      assert.equal(w.gh.comments.length, 1);
      assert.deepEqual(judged.verdict.proof, missing ? ["file-0.png"] : ["file-0.png", "file-1.png"]);
      if (scenario.proofStackServer) {
        assert.match(w.gh.comments[0], /Proof incomplete[\s\S]*file-0\.png/);
        assert.doesNotMatch(w.gh.comments[0], /Why it counts as failed/);
      } else if (missing) {
        assert.match(w.gh.comments[0], /Could not show all proof[\s\S]*file-0\.png/);
        assert.deepEqual(judged.problems, []);
        assert.equal(judged.proofWarnings.length, 1);
      }
      if (scenario.oldServer) assert.match(w.job().log, /Server has no proof judge/);
      const expected = [png, Buffer.concat([png, Buffer.from("second")])];
      for (const [i, file] of judged.verdict.proof.entries()) {
        const response = await fetch(`${w.origin}/proof/${run.token}/${file}`);
        assert.equal(response.status, 200);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected[i]);
      }
    } else await assertReport(w, scenario.outcomes.at(-1), scenario.conclusion, scenario.checkHistory);
    assert.equal(w.gh.checks.size, w.gh.pr.head.sha === a ? 1 : 2);
    scenario.assertSteps?.(w);
    scenario.assertPublished?.(w);
    assert.equal(w.sb.testers.length, scenario.outcomes.length);
  })));
});
