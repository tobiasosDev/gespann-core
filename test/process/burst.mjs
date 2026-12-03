import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { until } from "./child.mjs";
import { world } from "./world.mjs";

const count = 15;
const maxJobs = 7;

test("15 signed pushes on one installation finish through rate limits and a full provider", { timeout: 135_000 }, async t => {
  const limited = [];
  let retryUntil = 0;
  let inFlightReads = 0;
  let earlyReads = 0;
  let ciReads = 0;
  const fixture = await world(t, {
    count, maxJobs,
    recipe: readFileSync(new URL("../../.gespann/fixture-recipe.yml", import.meta.url), "utf8"),
    outcomes: [...Array(count - 1).fill("PASS"), "crash"],
    hold: Array.from({ length: count }, (_, i) => i),
    ciRead() {
      ciReads++;
      if (Date.now() < retryUntil) {
        // Other preflight reads may already be in flight when the first 403/429 arrives.
        if (Date.now() < retryUntil - 750) inFlightReads++;
        else earlyReads++;
      } else if (limited.length === 2) {
        return undefined;
      }
      const status = limited.length === 0 ? 403 : 429;
      if (Date.now() >= retryUntil) {
        limited.push(status);
        retryUntil = Date.now() + 1_000;
      }
      return { status, headers: { "retry-after": "1" }, body: { message: "fixture installation rate limit" } };
    },
  });
  const { gh, sb, sql } = fixture;
  await fixture.server();
  const started = performance.now();
  await Promise.all(gh.pulls.map(pull => gh.send(fixture.origin, "synchronize", { pull })));
  const deliveryMs = Math.round(performance.now() - started);
  assert.ok(deliveryMs < 60_000);
  await until(() => sql.prepare("select count(*) as n from jobs where kind = 'run'").get().n === count, "all signed pushes to enqueue");
  await fixture.worker();

  let released = 0;
  t.after(() => {
    if (t.error) t.diagnostic(JSON.stringify({ limited, ciReads, inFlightReads, earlyReads, testers: sb.testers.length }));
  });
  for (const size of [maxJobs, maxJobs * 2, count]) {
    await until(() => sb.testers.length >= size, `tester wave through job ${size}`, size === maxJobs ? 95_000 : undefined);
    assert.equal(sb.testers.length, size, "held testers consume the configured sandbox capacity");
    assert.equal(sb.testers.filter(tester => !tester.released).length, size - released, "the current wave holds its provider lanes");
    for (const tester of sb.testers) tester.released = true;
    released = size;
  }

  await until(() => gh.history.filter(event => event.status === "completed").length >= count, "one terminal GitHub check for every PR");
  await until(() => gh.comments.length === count - 1, "all verdict comments");
  const runs = sql.prepare("select * from runs").all();
  assert.equal(runs.length, count);
  assert.equal(new Set(sb.testers.map(tester => tester.work)).size, count, "each run starts its tester once");
  assert.equal(sb.prepares.length, count);
  assert.equal(sb.peakTesters, maxJobs, "the provider fills its lanes without exceeding capacity");
  assert.equal(gh.checks.size, count);
  assert.deepEqual(limited, [403, 429]);
  assert.equal(earlyReads, 0, "installation backoff prevents further CI reads during Retry-After");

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
    if (run.verdict) {
      verdicts++;
      assert.equal(run.outcome, "PASS");
      assert.equal(terminal[0].conclusion, "success");
      assert.equal(gh.commentsByPr.get(pull.number).length, 1);
    } else {
      assert.match(check.output.title, /^Could not test: .+/);
      assert.equal(terminal[0].conclusion, "neutral");
      assert.equal(gh.commentsByPr.get(pull.number).length, 0);
    }
  }
  assert.equal(verdicts, count - 1);
  const max = phase => Math.max(...waits.filter(row => row.phase === phase).map(row => row.ms));
  t.diagnostic(JSON.stringify({
    pushes: count, deliveryMs, sandboxLanes: maxJobs, peakTesters: sb.peakTesters, terminalChecks: gh.checks.size, verdicts,
    couldNotTest: count - verdicts, testers: sb.testers.length, ciReads, rateLimits: limited, inFlightReads, earlyReads,
    maxCiWaitMs: max("Upstream CI"), maxQueueWaitMs: max("Queue wait"),
    maxExecutionMs: Math.max(...runs.map(run => Date.parse(run.finished) - Date.parse(run.started))),
    elapsedMs: Math.round(performance.now() - started),
  }));
});
