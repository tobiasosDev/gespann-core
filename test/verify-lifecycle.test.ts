import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseRecipe } from "../src/verify/recipe.ts";
import { finish, prepare, runCaptured, type RunContext } from "../src/verify/run.ts";

function context(t: TestContext): RunContext {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gespann-lifecycle-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, recipeFile: join(root, "verify.yml"), pr: "1", head: "head", base: "base", run: "0123456789ab", work: join(root, "work"), out: join(root, "out") };
}

const BASE = `
version: 1
trigger: { paths: ["**"] }
env: { up: "true", down: "true", url: "ios-simulator://test.copy" }
`;

test("a setup step that exits zero after the deadline still fails and cleanup runs", async (t) => {
  const c = context(t);
  const r = parseRecipe(BASE + `
timeout: 0.005
setup:
  - name: slow step
    run: "trap 'exit 0' TERM; while :; do sleep 0.05; done"
  - name: past the deadline
    run: 'touch "$GESPANN_WORK/too-late"'
cleanup:
  - { name: tidy, run: 'touch "$GESPANN_WORK/cleaned"' }
`);
  const result = await prepare(c, r);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /slow step.*timed out/);
  assert.equal(existsSync(join(c.work, "too-late")), false);
  assert.equal(existsSync(join(c.work, "cleaned")), true);
});

test("service readiness shares the setup deadline", async (t) => {
  const c = context(t);
  const r = parseRecipe(BASE + `
timeout: 0.005
services:
  - name: worker
    run: sleep 30
    ready: "false"
    readyTimeout: 2
`);
  const started = performance.now();
  const result = await prepare(c, r);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /setup timed out.*worker/);
  assert.ok(performance.now() - started < 1600);
});

test("a timed-out command kills descendants even if the leader exits on TERM", async (t) => {
  const root = context(t).root;
  const r = await runCaptured("bash", ["-c", `
    (trap '' TERM; while :; do echo x >> heartbeat; sleep 0.04; done) &
    echo $!
    trap 'exit 0' TERM
    while :; do sleep 0.05; done
  `], { cwd: root, env: process.env, timeout: 300, killGrace: 100 });
  const pid = Number(r.stdout.trim());
  assert.ok(pid > 1);
  t.after(() => {
    try { process.kill(pid, "SIGKILL"); } catch { /* stopped */ }
  });
  const before = readFileSync(join(root, "heartbeat"), "utf8");
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(readFileSync(join(root, "heartbeat"), "utf8"), before);
});

test("recipe validation rejects step names that share a log file", () => {
  assert.throws(() => parseRecipe(BASE + `
services:
  - { name: "a b", run: "sleep 30" }
alongside:
  - { name: "a-b", run: "true" }
`), /a b.*a-b.*same file name/);
});

test("reusing a run directory clears previous environment, check results and verdict", async (t) => {
  const c = context(t);
  const r = parseRecipe(BASE);
  assert.equal((await prepare(c, r)).ok, true);
  writeFileSync(join(c.work, "env"), "OLD=stale\n");
  writeFileSync(join(c.work, "old.exit"), "0\n");
  writeFileSync(join(c.out, "verdict.json"), '{"verdict":"SKIP","summary":"old"}');
  assert.equal((await prepare(c, r)).ok, true);
  for (const file of [join(c.work, "env"), join(c.work, "old.exit"), join(c.out, "verdict.json")]) {
    assert.equal(existsSync(file), false, file);
  }
});

test("finish waits for the service to handle TERM", async (t) => {
  const c = context(t);
  const r = parseRecipe(BASE + `
services:
  - name: worker
    run: |
      trap 'sleep 0.3; touch "$GESPANN_WORK/stopped"; exit 0' TERM
      touch "$GESPANN_WORK/started"
      while :; do sleep 0.05; done
    ready: 'test -f "$GESPANN_WORK/started"'
`);
  assert.equal((await prepare(c, r)).ok, true);
  assert.deepEqual((await finish(c, r, 0)).teardownErrors, []);
  assert.equal(existsSync(join(c.work, "stopped")), true);
});

test("finish reports cleanup as unknown when lifecycle state is missing or invalid", async (t) => {
  const c = context(t);
  mkdirSync(c.work);
  const r = parseRecipe(BASE);
  assert.match((await finish(c, r, 0)).teardownErrors.join(), /cleanup status unknown/);
  writeFileSync(join(c.work, "state.json"), '{"services":false}');
  assert.match((await finish(c, r, 0)).teardownErrors.join(), /cleanup status unknown/);
});
