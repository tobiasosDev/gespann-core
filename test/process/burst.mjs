import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { until } from "./child.mjs";
import { world } from "./world.mjs";

const count = 15;
const maxJobs = 7;
const ownerCap = 3;
const cooldownSeconds = 6;

test("15 signed pushes on one installation finish through rate limits and a full provider", { timeout: 155_000 }, async t => {
  const limited = [];
  const ciReads = [];
  const throttles = new Map();
  const fixture = await world(t, {
    count, maxJobs, useProviderLimit: true,
    recipe: readFileSync(new URL("../../.gespann/fixture-recipe.yml", import.meta.url), "utf8"),
    outcomes: [...Array(count - 1).fill("PASS"), "crash"],
    hold: Array.from({ length: count }, (_, i) => i),
    ciRead(path) {
      const head = path.split("/").at(-2);
      ciReads.push({ head, at: Date.now() });
      const status = throttles.get(head);
      if (!status) return undefined;
      throttles.delete(head);
      limited.push(status);
      return { status, headers: { "retry-after": String(cooldownSeconds) }, body: { message: "fixture installation rate limit" } };
    },
  });
  const { gh, sb, sql } = fixture;
  const [first, firstProbe, second, secondProbe, ...rest] = gh.pulls;
  const deliver = pull => gh.send(fixture.origin, "synchronize", { pull });
  const deadline = () => sql.prepare("select retry_at from github_ci_backoff where installation_id = 9").get()?.retry_at;
  const notBefore = head => sql.prepare(
    "select jobs.not_before from jobs join runs on jobs.run_id = runs.id where runs.head = ?",
  ).get(head)?.not_before;
  const readsOf = head => ciReads.filter(read => read.head === head);

  async function beginCooldown(trigger, status) {
    const prior = deadline() ?? 0;
    throttles.set(trigger.head.sha, status);
    await deliver(trigger);
    // The row is written only after the server consumes the rate-limit response.
    const untilAt = await until(() => {
      const current = deadline();
      return current > prior && current > Date.now() && current;
    }, `the server to consume HTTP ${status}`);
    return untilAt;
  }

  async function releaseProbe(probe, untilAt) {
    const head = probe.head.sha;
    assert.ok(Date.now() < untilAt, "the probe is a fresh head delivered during cooldown");
    await deliver(probe);
    await until(() => {
      assert.equal(readsOf(head).length, 0, "a fresh head must not read GitHub during installation cooldown");
      assert.ok(Date.now() < untilAt, "the worker must attempt fresh preflight before cooldown expires");
      return Date.parse(notBefore(head)) >= untilAt;
    }, "fresh preflight to defer through the installation cooldown", cooldownSeconds * 1000);
  }

  await fixture.server();
  await fixture.worker();
  const started = performance.now();
  const firstUntil = await beginCooldown(first, 403);
  await releaseProbe(firstProbe, firstUntil);
  await until(() => Date.now() >= firstUntil, "403 cooldown to expire");
  const secondUntil = await beginCooldown(second, 429);
  await releaseProbe(secondProbe, secondUntil);
  await Promise.all(rest.map(deliver));
  const deliveryMs = Math.round(performance.now() - started);
  assert.ok(deliveryMs < 60_000);
  await until(() => sql.prepare("select count(*) as n from jobs where kind = 'run'").get().n === count, "all signed pushes to enqueue");

  let released = 0;
  async function holdWave(size) {
    await until(() => {
      assert.equal(sb.capacityRefusals, 0, "the worker must queue before exceeding the live provider limit");
      return sb.testers.length >= released + size;
    }, `tester wave through job ${released + size}`, 90_000);
    assert.equal(sb.testers.length, released + size, "held testers fill the available lanes");
    assert.equal(sb.testers.filter(tester => !tester.released).length, size);
  }
  function releaseWave(size) {
    for (const tester of sb.testers) tester.released = true;
    released += size;
  }

  await holdWave(maxJobs);
  assert.equal(sb.active.size, maxJobs, "the provider has no free lanes");
  await until(() => sql.prepare("select count(distinct run_id) as n from run_spans where phase = 'Queue wait'").get().n === count,
    "the remaining heads to reach the busy sandbox queue");
  fixture.setOwnerCap(ownerCap);
  releaseWave(maxJobs);
  for (const size of [ownerCap, ownerCap, count - maxJobs - 2 * ownerCap]) {
    await holdWave(size);
    if (released + size < count) {
      // Let the worker make another queue pass while the owner has no room.
      const heldUntil = performance.now() + 2_500;
      await until(() => {
        assert.equal(sb.testers.length, released + size, "the owner cap holds while provider lanes are free");
        assert.equal(sb.capacityRefusals, 0);
        return performance.now() >= heldUntil;
      }, "owner limit to hold across a queue pass");
      assert.equal(sb.active.size, size, "the remaining provider lanes are free");
    }
    releaseWave(size);
  }

  await until(() => gh.history.filter(event => event.status === "completed").length >= count, "one terminal GitHub check for every PR");
  await until(() => gh.comments.length === count - 1, "all verdict comments");
  // GitHub can acknowledge the check before the worker marks its job finished.
  const finishedJobs = sql.prepare("select count(*) as n from jobs where kind = 'run' and finished is not null");
  await until(() => finishedJobs.get().n >= count, "the worker to finish every run job", 5_000);
  const runs = sql.prepare("select * from runs").all();
  assert.equal(runs.length, count);
  assert.equal(new Set(sb.testers.map(tester => tester.work)).size, count, "each run starts its tester once");
  assert.equal(sb.prepares.length, count);
  assert.equal(sb.peakTesters, maxJobs, "the provider fills its lanes without exceeding capacity");
  assert.equal(gh.checks.size, count);
  assert.deepEqual(limited, [403, 429]);
  assert.equal(sb.peakLanes, maxJobs);
  assert.equal(sb.capacityRefusals, 0);
  for (const [probe, untilAt] of [[firstProbe, firstUntil], [secondProbe, secondUntil]]) {
    const reads = readsOf(probe.head.sha);
    assert.ok(reads.length > 0, "fresh head resumes CI reads after the cooldown");
    assert.ok(reads.every(read => read.at >= untilAt), "no probe read came before its cooldown expired");
  }

  const waits = await until(() => {
    const rows = sql.prepare(`select run_id, phase, sum(coalesce(elapsed_ms, max(0, ended - started))) as ms
      from run_spans where phase in ('Queue wait','Upstream CI') and ended is not null group by run_id, phase`).all();
    return rows.length === count * 2 && rows;
  }, "upstream CI and sandbox queue timing for all 15 PRs", 5_000);
  let verdicts = 0;
  for (const pull of gh.pulls) {
    const [run, duplicate] = runs.filter(row => row.pr === pull.number);
    assert.ok(run && !duplicate);
    assert.equal(run.head, pull.head.sha);
    const jobs = sql.prepare("select finished from jobs where run_id = ?").all(run.id);
    assert.equal(jobs.length, 1);
    assert.ok(jobs[0].finished);
    const terminal = gh.history.filter(event => event.head === run.head && event.status === "completed");
    assert.equal(terminal.length, 1, `PR #${pull.number} terminal check count`);
    const check = gh.checks.get(run.check_run_id);
    // The crashed tester's run is decided too (BLOCKED, D-3), but it is no verdict on the PR.
    if (run.outcome === "PASS") {
      verdicts++;
      assert.equal(run.outcome, "PASS");
      assert.equal(terminal[0].conclusion, "success");
      assert.equal(gh.commentsByPr.get(pull.number).length, 1);
    } else {
      assert.equal(run.outcome, "BLOCKED");
      assert.match(check.output.title, /^Could not test: .+/);
      assert.equal(terminal[0].conclusion, "neutral");
      assert.equal(gh.commentsByPr.get(pull.number).length, 0);
    }
  }
  assert.equal(verdicts, count - 1);
  const max = phase => Math.max(...waits.filter(row => row.phase === phase).map(row => row.ms));
  t.diagnostic(JSON.stringify({
    pushes: count, deliveryMs, sandboxLanes: maxJobs, peakTesters: sb.peakTesters, terminalChecks: gh.checks.size, verdicts,
    couldNotTest: count - verdicts, testers: sb.testers.length, ciReads: ciReads.length, rateLimits: limited, ownerCap, peakLanes: sb.peakLanes,
    maxCiWaitMs: max("Upstream CI"), maxQueueWaitMs: max("Queue wait"),
    maxExecutionMs: Math.max(...runs.map(run => Date.parse(run.finished) - Date.parse(run.started))),
    elapsedMs: Math.round(performance.now() - started),
  }));
});
