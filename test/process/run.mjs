import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { listen, until, waitMs } from "./child.mjs";
import { a, c } from "./github.mjs";
import { png } from "./sandbox.mjs";
import { recipe, world } from "./world.mjs";
import { parseRecipe } from "../../src/verify/recipe.ts";
import { finish } from "../../src/verify/run.ts";

const cases = [
  { name: "legacy worker during the explicit transition", scoped: "transition", outcomes: ["PASS"], conclusion: "success" },
  { name: "scoped worker through publication", scoped: "only", outcomes: ["PASS"], conclusion: "success" },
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
    name: "PASS with approved project access on the remote sandbox provider", realRunner: true, outcomes: ["PASS"], conclusion: "success",
    accessRecipe: recipe + 'access: [{ name: SHOP_KEY, about: Shop, paths: ["cart.html"], proxy: openai }]',

    assertPublished(w) {
      const log = w.job().log;
      assert.doesNotMatch(log, /finish did not confirm teardown|the copy did not go down cleanly/);
      assert.match(log, /verdict judged and copy down/);
      assert.match(w.sb.prepares[0]?.command ?? "", /--recipe \/home\/user\/gespann\/project\/verify\.yml\b/);
      const grant = w.sb.prepares[0].access;
      assert.deepEqual(grant.keys, { SHOP_KEY: "GESPANN_FIXTURE_SHOP" });
      assert.equal(grant.policy.access[0].proxy.upstream, "https://api.openai.com/v1");
      assert.doesNotMatch(log, /recipe: \.gespann\/verify\.yml of this PR/);
    },
  },
  { name: "proof basename matches a runner credential", image: "PASS.png", realRunner: true, outcomes: ["PASS"], conclusion: "success" },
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
    // D-3 and S-5: finish never reported, so the run is BLOCKED without a document, never a failed PR.
    const stored = JSON.parse(run.verdict);
    assert.equal(stored.verdict, null);
    assert.equal(stored.decision.row, "D-3");
    assert.equal(run.outcome, "BLOCKED");
    assert.equal(run.status, "done");
    assert.deepEqual(w.gh.comments, []);
    assert.equal(check.output.title, "Could not test: the test did not finish");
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
  const stored = JSON.parse(run.verdict);
  let expected = readFileSync(new URL(`fixtures/${outcome.toLowerCase()}-comment.md`, import.meta.url), "utf8").trimEnd()
    .replaceAll("{{token}}", run.token).replaceAll("{{run}}", String(run.id)).replaceAll("{{head}}", run.head.slice(0, 7)) + `\n\nTest duration: ${seconds} s.`;
  if (w.realRunner) expected = expected.replace("<details><summary>1 screenshot", "<details><summary>How the test copy was set up: fakes stood in for fixture</summary>\n\n**Tested against a fake:** fixture. What the app does with this service was tested, not the real one; a key on the project's Setup page tests the real one on PRs that change its code.\n\n</details>\n\n<details><summary>1 screenshot");
  expected = expected.replaceAll("cart.png", w.image);
  assert.deepEqual(w.gh.comments, [expected]);
  assert.deepEqual(JSON.parse(run.files).sort(), [w.image, "tester-verdict.json", "verdict.json"].sort());
  const proofUrl = `${w.origin}/proof/${run.token}`;
  const proof = await fetch(`${proofUrl}/${w.image}`, { signal: AbortSignal.timeout(waitMs) });
  assert.equal(proof.status, 200);
  assert.deepEqual(Buffer.from(await proof.arrayBuffer()), png);
  const verdict = await fetch(`${proofUrl}/verdict.json`, { signal: AbortSignal.timeout(waitMs) });
  assert.equal(verdict.status, 200);
  assert.deepEqual(await verdict.json(), { ...stored.verdict, decision: stored.decision });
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

test("signed GitHub webhook through the real server and worker", { concurrency: 4 }, async (t) => {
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
    else await assertReport(w, scenario.outcomes.at(-1), scenario.conclusion, scenario.checkHistory);
    assert.equal(w.gh.checks.size, w.gh.pr.head.sha === a ? 1 : 2);
    scenario.assertSteps?.(w);
    scenario.assertPublished?.(w);
    assert.equal(w.sb.testers.length, scenario.outcomes.length);
  })));
});

test("retarget during a test with a delayed webhook and a publication-time outage", async (t) => {
  let unavailable = false;
  const w = await world(t, { outcomes: ["PASS"], hold: [0], pullUnavailable: () => unavailable });
  await w.server();
  await w.gh.send(w.origin);
  await until(() => w.job(), "original test to queue");
  const worker = await w.worker();
  await until(() => w.sb.testers[0]?.polls, "tester to start on main");
  const original = w.run();
  w.gh.pr.base.ref = "release";
  unavailable = true;
  w.sb.testers[0].released = true;
  await finishedJob(w);
  await until(() => /503/.test(publication(w)?.error ?? ""), "publication to defer");
  assert.equal(w.run().outcome, "PASS");
  assert.equal(w.gh.checks.get(original.check_run_id).status, "in_progress");
  assert.ok(!w.gh.history.some(event => event.conclusion === "success"));
  await worker.stop();
  unavailable = false;
  w.expirePublication();
  await until(() => w.sql.prepare("select id from runs where base_ref = 'release'").get(), "test to queue for the observed target");
  assert.equal(w.sql.prepare("select obsolete from runs where id = ?").get(original.id).obsolete, 1);
  assert.equal(w.gh.checks.get(original.check_run_id).conclusion, "neutral");
  assert.ok(!w.gh.history.some(event => event.conclusion === "success"));
});

// D-5: a tester that exits 1 is BLOCKED although verify finish judged its report PASS. A clean model call
// through the relay changes nothing: the same decision as without it, with the tester's checks kept.
test("exit 1 after a clean model call is decided the same with and without the relay", { timeout: 120_000 }, async (t) => {
  const key = "GESPANN_FIXTURE_EXIT_ONE";
  const upstream = await listen(t, (method, url, _body, headers) => {
    assert.equal(method, "POST");
    assert.equal(url.pathname, "/responses");
    assert.equal(headers.authorization, `Bearer ${key}`);
    return { body: { ok: true } };
  });
  const portFinder = createServer().listen(0, "127.0.0.1");
  await once(portFinder, "listening");
  const port = portFinder.address().port;
  await new Promise((resolve) => portFinder.close(resolve));
  const relay = `http://127.0.0.1:${port}`;

  async function run(relayed) {
    let finished;
    const w = await world(t, {
      testerExitCode: 1,
      relayProbe: async () => {
        const r = await fetch(`${relay}/model/healthz`, { signal: AbortSignal.timeout(waitMs) });
        assert.equal(await r.text(), "ready");
        return ["", 0];
      },
      async modelCall(command, env) {
        const base = command.match(/base_url="([^"]+)"/)?.[1];
        const token = env.match(/^export GESPANN_CODEX_KEY='([^']+)'$/m)?.[1];
        assert.ok(base && token);
        assert.equal(token === key, !relayed);
        // The worker advertises an HTTPS URL. The fixture reaches its listener on loopback directly.
        const r = await fetch(`${base.replace(/^https:/, "http:")}/responses`, {
          method: "POST", body: "{}", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(waitMs),
        });
        assert.deepEqual(await r.json(), { ok: true });
      },
      async finishRun(runId, files) {
        const dir = mkdtempSync(join(tmpdir(), "gespann-finish-exit-"));
        try {
          const ctx = { root: dir, recipeFile: join(dir, "verify.yml"), pr: "7", head: a, base: a, run: runId, work: join(dir, "work"), out: join(dir, "out") };
          mkdirSync(ctx.work);
          mkdirSync(ctx.out);
          const runDir = `/home/user/gespann/runs/${runId}`;
          for (const file of ["out/verdict.json", "out/cart.png"]) writeFileSync(join(dir, file), files.get(`${runDir}/${file}`));
          writeFileSync(join(ctx.work, "state.json"), JSON.stringify({ services: [], alongside: [] }));
          finished = await finish(ctx, parseRecipe(recipe), 0);
          files.set(`${runDir}/work/result.json`, Buffer.from(readFileSync(join(ctx.work, "result.json"))));
          return finished;
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    });
    await w.server();
    await w.gh.send(w.origin);
    await w.worker({ env: {
      LITE: "1", CODEX_BASE_URL: upstream, CODEX_API_KEY: key, CODEX_MODEL: "fixture-model",
      MODEL_RELAY_PORT: relayed ? String(port) : "0",
      ...(relayed && { MODEL_RELAY_URL: relay.replace(/^http:/, "https:"), MODEL_RELAY_BIND: "127.0.0.1" }),
    } });
    const job = await finishedJob(w);
    assert.equal(finished?.outcome, "PASS", job.log);
    assert.match(job.log, /the tester finished \(exit 1\)/);
    assert.equal(w.run().outcome, "BLOCKED", job.log);
    const { decision, verdict: recorded } = JSON.parse(w.run().verdict);
    assert.equal(decision.row, "D-5");
    assert.deepEqual(decision.lines, ["exit 1"]);
    // The tester's own checks stay, followed by the one that says the test did not finish.
    assert.deepEqual(recorded.checks.slice(0, -1), finished.judged.verdict.checks);
    assert.equal(recorded.checks.at(-1).id, "gespann:incomplete");
    return recorded;
  }

  const direct = await run(false);
  assert.deepEqual(await run(true), direct);
});
