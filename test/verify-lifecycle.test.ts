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

for (const names of [["mirror", "run"], ["web server", "web-server"], ["API", "api"], ["kit postgres"]]) {
  test(`recipes still accept service names ${names.join(", ")}`, () => {
    const services = names.map((name) => ({ name, run: "sleep 30" }));
    const r = parseRecipe(BASE + `uses: [postgres]\nservices: ${JSON.stringify(services)}\n`);
    assert.deepEqual(r.services.map((s) => s.name), names);
  });
}

test("alongside checks with similar names keep independent exit codes", async (t) => {
  const c = context(t);
  const r = parseRecipe(BASE + `
alongside:
  - { name: "Smoke test", run: "exit 7" }
  - { name: "Smoke-test", run: "exit 0" }
  - { name: "smoke-test", run: "exit 3" }
  - { name: "Smoke-test-2", run: "exit 4" }
`);
  assert.equal((await prepare(c, r)).ok, true);
  writeFileSync(join(c.out, "verdict.json"), '{"verdict":"SKIP","summary":"No UI changes"}');
  const result = await finish(c, r, 2000);
  assert.deepEqual(result.alongside.map(({ exit }) => exit), [7, 0, 3, 4]);
  assert.equal(result.outcome, "FAIL");
  assert.deepEqual(result.teardownErrors, []);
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

for (const { label, state, prepared, down } of [
  { label: "missing", state: undefined, prepared: false, down: false },
  { label: "missing after prepare", state: undefined, prepared: true, down: true },
  { label: "malformed", state: "{", prepared: false, down: false },
  { label: "invalid with a saved URL", state: '{"services":[{"name":"worker"}],"url":"http://localhost:3000"}', prepared: false, down: true },
  { label: "invalid during env.up", state: '{"services":[{"name":"worker"}],"upDone":true}', prepared: false, down: true },
]) {
  test(`finish runs cleanup and reports unknown status when state is ${label}`, async (t) => {
    const c = context(t);
    mkdirSync(c.work);
    if (state !== undefined) writeFileSync(join(c.work, "state.json"), state);
    if (prepared) writeFileSync(join(c.work, "prepared.json"), '{"ok":true,"url":"http://localhost:3000"}');
    const r = parseRecipe(BASE.replace('down: "true"', `down: 'echo down >> "$GESPANN_WORK/order"'`) + `
uses: [postgres]
cleanup:
  - { name: tidy, run: 'echo cleanup >> "$GESPANN_WORK/order"' }
`);
    const kit = r.uses[0];
    assert.ok(kit);
    kit.stop = 'echo stop >> "$GESPANN_WORK/order"';
    const { teardownErrors } = await finish(c, r, 0);
    assert.deepEqual(teardownErrors, ["cleanup status unknown: run state is missing or invalid"]);
    assert.equal(readFileSync(join(c.work, "order"), "utf8"), `${down ? "down\n" : ""}stop\ncleanup\n`);
  });
}
