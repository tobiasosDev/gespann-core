import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseRecipe } from "../src/verify/recipe.ts";
import { finish, prepare, runCaptured, type RunContext } from "../src/verify/run.ts";
import { setupCopyHttp } from "./fixtures/copy-http.ts";

setupCopyHttp();

function context(t: TestContext): RunContext {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gespann-lifecycle-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return { root, recipeFile: join(root, "verify.yml"), pr: "1", head: "head", base: "base", run: "0123456789ab", work: join(root, "work"), out: join(root, "out") };
}

const BASE = `
version: 1
trigger: { paths: ["**"] }
env: { up: "true", down: "true", url: $TEST_COPY_URL }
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

test("service readiness stops at its own limit", async (t) => {
  const c = context(t);
  const r = parseRecipe(BASE + `
timeout: 0.005
services:
  - name: worker
    run: sleep 30
    ready: "false"
    readyTimeout: 0.6
`);
  const started = performance.now();
  const result = await prepare(c, r);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /service "worker" was not ready within 0.6 s/);
  assert.ok(performance.now() - started < 1600);
});

test("the committed verify recipe keeps the one-second minimum per setup command", async (t) => {
  const c = context(t);
  const r = parseRecipe(readFileSync(new URL("../.gespann/verify.yml", import.meta.url), "utf8"));
  r.timeout = 0.00001;
  r.access = [];
  r.setup = r.setup.map((step) => ({ ...step, run: 'echo setup >> "$GESPANN_WORK/order"' }));
  r.services = r.services.map((service) => ({ ...service, run: "exec sleep 30", ready: "true" }));
  assert.ok(r.flags);
  r.flags.run = ":";
  r.env.up = 'echo "WEB_URL=$TEST_COPY_URL" >> "$GESPANN_ENV"';
  r.env.down = ":";
  try {
    assert.deepEqual(await prepare(c, r), { ok: true, url: process.env.TEST_COPY_URL });
    assert.equal(readFileSync(join(c.work, "order"), "utf8"), "setup\n".repeat(r.setup.length));
  } finally {
    assert.deepEqual((await finish(c, r, 0)).teardownErrors, []);
  }
});

test("the fixture recipe can start its service and run flags and env.up after the setup deadline", async (t) => {
  const c = context(t);
  const r = parseRecipe(readFileSync(new URL("../.gespann/fixture-recipe.yml", import.meta.url), "utf8"));
  r.timeout = 0.01;
  r.setup[0]!.run = ":";
  r.services[0]!.run = 'sleep 0.8; echo "DEMO_URL=$TEST_COPY_URL" >> "$GESPANN_ENV"; exec sleep 30';
  r.env.up = 'test "$DEMO_URL" = "$TEST_COPY_URL"';
  try {
    assert.deepEqual(await prepare(c, r), { ok: true, url: process.env.TEST_COPY_URL });
    assert.match(readFileSync(join(c.work, "flags.md"), "utf8"), /new-welcome starts off/);
  } finally {
    assert.deepEqual((await finish(c, r, 0)).teardownErrors, []);
  }
});

test("the documented recipe can wait for multiple kits before setup", async (t) => {
  const c = context(t);
  const example = readFileSync(new URL("../docs/recipe.md", import.meta.url), "utf8").split("```yaml\n")[1]?.split("```")[0];
  assert.ok(example);
  const r = parseRecipe(example);
  r.timeout = 0.01;
  for (const kit of r.uses) {
    kit.run = "exec sleep 30";
    kit.ready = "sleep 0.4";
    kit.stop = ":";
  }
  r.setup = r.setup.map((step) => ({ ...step, run: ":" }));
  r.services[0]!.run = "exec sleep 30";
  r.services[0]!.ready = "true";
  r.flags!.run = "true";
  r.env.up = 'printf "WEB_URL=%s\\nWORKER_URL=%s\\n" "${TEST_COPY_URL%/}" "${TEST_COPY_URL%/}" >> "$GESPANN_ENV"';
  r.env.down = ":";
  r.alongside[0]!.run = "true";
  r.cleanup[0]!.run = "true";
  try {
    assert.deepEqual(await prepare(c, r), { ok: true, url: process.env.TEST_COPY_URL?.replace(/\/$/, "") });
  } finally {
    assert.deepEqual((await finish(c, r, 2000)).teardownErrors, []);
  }
});

test("a timed-out env.down leaves time for building-block removal and recipe cleanup", async (t) => {
  const c = context(t);
  const r = parseRecipe(BASE.replace('down: "true"', 'down: "exec sleep 30"') + `
uses: [postgres]
cleanup:
  - { name: tidy, run: 'echo cleanup >> "$GESPANN_WORK/order"' }
`);
  r.uses[0]!.stop = 'echo stop >> "$GESPANN_WORK/order"';
  mkdirSync(c.work);
  writeFileSync(join(c.work, "state.json"), '{"services":[],"alongside":[],"upDone":true}');

  // Advance the monotonic clock when env.down's timer fires without waiting ten minutes.
  const now = performance.now.bind(performance);
  const schedule = globalThis.setTimeout;
  let elapsed = 0;
  t.mock.method(performance, "now", () => now() + elapsed);
  t.mock.method(globalThis, "setTimeout", (fn: () => void, ms?: number) => {
    if (elapsed || !ms || ms < 9 * 60_000) return schedule(fn, ms);
    return schedule(() => {
      elapsed = ms + 100;
      fn();
    }, 300);
  });

  assert.deepEqual((await finish(c, r, 0)).teardownErrors, ["cleanup status unknown: env.down timed out"]);
  assert.equal(readFileSync(join(c.work, "order"), "utf8"), "stop\ncleanup\n");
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
