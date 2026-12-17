import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { probe } from "../src/verify/readiness.ts";
import { VIEWPORTS } from "../src/verify/viewports.ts";
import { parseRecipe } from "../src/verify/recipe.ts";
import { finish, loggedCommand, prepare, serviceLog, type RunContext } from "../src/verify/run.ts";

function context(t: TestContext): RunContext {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gespann-readiness-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return { root, recipeFile: join(root, "verify.yml"), pr: "1", head: "head", base: "base", run: "0123456789ab", work: join(root, "work"), out: join(root, "out") };
}

async function server(t: TestContext, listener: RequestListener): Promise<string> {
  const http = createServer(listener);
  t.after(() => {
    http.closeAllConnections();
    http.close();
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, "127.0.0.1", resolve);
  });
  const address = http.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

const recipe = (url: string, options = "") => `
version: 1
trigger: { paths: ["**"] }
env:
  up: 'touch "$GESPANN_WORK/up"'
  down: 'touch "$GESPANN_WORK/down"'
  url: ${url}
${options}
`;

test("a dead entry URL blocks prepare before alongside and leaves a structured result for finish", async (t) => {
  const c = context(t);
  const now = performance.now.bind(performance);
  let elapsed = 0;
  t.mock.method(performance, "now", () => now() + elapsed);
  const url = await server(t, (req) => {
    elapsed = 30_000;
    req.socket.destroy();
  });
  const r = parseRecipe(recipe(url, `
timeout: 0.02
alongside:
  - {name: check, run: 'touch "$GESPANN_WORK/alongside"'}
`));
  const p = await prepare(c, r);
  assert.equal(p.ok, false);
  assert.match(p.error ?? "", /env\.url.*HTTP GET.*connection failed/);
  assert.equal(existsSync(join(c.work, "alongside")), false);
  assert.equal(existsSync(join(c.work, "down")), true);
  const f = await finish(c, r, 0);
  assert.equal(f.outcome, "BLOCKED");
  assert.equal(f.judged.verdict, null);
  const persisted = JSON.parse(readFileSync(join(c.work, "result.json"), "utf8"));
  assert.deepEqual(persisted.prepareFailure, p.prepareFailure);
  assert.equal(p.prepareFailure?.url, `${url}/`);
  assert.equal(p.prepareFailure?.code, "unreachable");
});

test("probe follows a relative redirect and an explicitly declared test origin, and visits every readiness URL", async (t) => {
  const c = context(t);
  const paths: string[] = [];
  const auth = await server(t, (req, res) => { paths.push(String(req.url)); res.end("ok"); });
  const web = await server(t, (req, res) => {
    paths.push(String(req.url));
    if (req.url === "/") res.writeHead(302, { location: "/sign-in" });
    if (req.url === "/sign-in") res.writeHead(302, { location: `${auth}/login` });
    res.end("ok");
  });
  const r = parseRecipe(recipe(web, `  origins: [${auth}]
  entryProbe: ${web}
  readiness:
    - { name: API, url: ${web}/api/health }
    - { name: Worker, url: ${web}/worker/health }`));
  const p = await prepare(c, r);
  assert.equal(p.ok, true, p.error);
  assert.deepEqual(paths.sort(), ["/", "/api/health", "/login", "/sign-in", "/worker/health"]);
  await finish(c, r, 0);
});

test("a declared health probe with a redirect to an undeclared origin does not make a request to that origin", async (t) => {
  const c = context(t);
  let calls = 0;
  const other = await server(t, (_, res) => { calls++; res.end("ok"); });
  const web = await server(t, (_, res) => { res.writeHead(302, { location: `${other}/outside` }).end(); });
  const p = await prepare(c, parseRecipe(recipe(web, `  entryProbe: ${web}`)));
  assert.equal(p.ok, false);
  assert.match(p.error ?? "", /env\.url.*redirect.*origin/);
  assert.equal(calls, 0);
});

test("a service that crashes after ready blocks prepare and names the service, URL and last log lines", async (t) => {
  const web = await server(t, (_, res) => { res.end("ok"); });
  for (const [command, status] of [["exit 3", "exit 3"], ["kill -TERM $$", "SIGTERM"]]) {
    await t.test(status, async (sub) => {
      const c = context(sub);
      const r = parseRecipe(recipe(web, `  readiness:
    - {name: Worker, url: ${web}/worker/health}
services:
  - name: Worker
    run: 'touch "$GESPANN_WORK/ready"; while [ ! -f "$GESPANN_WORK/up" ]; do sleep 0.02; done; echo "worker lost its database"; ${command}'
    ready: 'test -f "$GESPANN_WORK/ready"'
`).replace('touch "$GESPANN_WORK/up"', 'touch "$GESPANN_WORK/up"; sleep 0.2'));
      const p = await prepare(c, r);
      assert.equal(p.ok, false, "prepare missed the service crash");
      assert.match(p.error ?? "", new RegExp(`Worker.*\\/worker\\/health.*exited.*${status}.*worker lost its database`, "s"));
      assert.equal(p.prepareFailure?.code, "service-exited");
    });
  }
});

test("a surviving stdout writer cannot hide the service leader's exit", async (t) => {
  const c = context(t);
  const web = await server(t, (_, res) => res.end("healthy"));
  const r = parseRecipe(recipe(web, `  readiness:
    - {name: Worker, url: ${web}/health}
services:
  - name: Worker
    run: 'touch "$GESPANN_WORK/ready"; while [ ! -f "$GESPANN_WORK/up" ]; do sleep 0.02; done; sleep 15 & echo FATAL >&2; exit 3'
    ready: 'test -f "$GESPANN_WORK/ready"'
`).replace('touch "$GESPANN_WORK/up"', 'touch "$GESPANN_WORK/up"; sleep 0.2'));
  const p = await prepare(c, r);
  const f = await finish(c, r, 0);
  assert.equal(p.ok, false);
  assert.deepEqual(p.prepareFailure, {
    stage: "readiness", name: "Worker", url: `${web}/health`, code: "service-exited",
    reason: "background service exited before testing (exit 3)", logTail: "FATAL",
  });
  assert.equal(f.outcome, "BLOCKED");
});

// Keep env.up open until the worker has exited. Its pipe can fill up while the log readers
// start, so a fixed delay can let a slow machine pass readiness before the intended crash.
async function prepareCrashingWorker(t: TestContext, c: RunContext, output: string) {
  const limits = { ...serviceLog };
  Object.assign(serviceLog, { bytes: 256 * 1024, headBytes: 16 * 1024 });
  t.after(() => Object.assign(serviceLog, limits));
  const web = await server(t, (_, res) => { res.end("ok"); });
  const r = parseRecipe(recipe(web, `  readiness:
    - {name: Worker, url: ${web}/worker/health}
timeout: 0.5
services:
  - name: Worker
    run: 'echo $$ > "$GESPANN_WORK/pid"; while [ ! -f "$GESPANN_WORK/up" ]; do sleep 0.02; done; ${output}; exit 3'
    ready: 'test -s "$GESPANN_WORK/pid"'
`));
  r.env.up += '; pid=$(cat "$GESPANN_WORK/pid"); while kill -0 "$pid" 2>/dev/null; do sleep 0.02; done';
  return prepare(c, r);
}

test("a noisy service that crashes past the log limit still reports its last lines", async (t) => {
  const c = context(t);
  const p = await prepareCrashingWorker(t, c, 'seq -f "noise line %g" 1 60000; echo "FATAL: database connection refused" >&2');
  assert.equal(p.prepareFailure?.code, "service-exited");
  assert.match(p.error ?? "", /exit 3.*FATAL: database connection refused/s);
  const log = readFileSync(join(c.work, "Worker.log"), "utf8");
  assert.ok(Buffer.byteLength(log) <= 256 * 1024, `the log stays under its limit: ${Buffer.byteLength(log)} bytes`);
  assert.ok(log.startsWith("noise line 1\n"), "the head stays for context");
  assert.match(log, /\[gespann: \d+ bytes of this log were dropped here/);
  assert.ok(log.trimEnd().endsWith("FATAL: database connection refused"), "the end of the log is kept");
});

test("a short crash drains its final line and reports the leader's exit status", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gespann-log-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (let i = 0; i < 4; i++) {
    const file = join(root, `run-${i}.log`);
    const child = spawn("bash", loggedCommand('echo "FATAL: database connection refused" >&2; exit 3', file), { stdio: ["ignore", "pipe", "ignore"] });
    child.stdout.resume();
    const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
    assert.equal(status, 3, "the command's own status");
    assert.equal(existsSync(file) ? readFileSync(file, "utf8") : "", "FATAL: database connection refused\n", `run ${i + 1}`);
  }
});

/** The log readers are Node processes: on a loaded machine they start well after the service. A preload holds them up. */
function slowLogReaders(t: TestContext, dir: string): void {
  const slow = join(dir, "slow-start.cjs");
  writeFileSync(slow, "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);\n");
  const saved = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `--require ${JSON.stringify(slow)}`;
  t.after(() => {
    if (saved === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = saved;
  });
}

test("teardown keeps what a service writes while it stops, however slowly its log readers start", async (t) => {
  const web = await server(t, (_, res) => { res.end("ok"); });
  const c = context(t);
  slowLogReaders(t, c.root);
  const r = parseRecipe(recipe(web, `services:
  - name: Worker
    run: 'trap "echo stopping cleanly; exit 0" TERM; touch "$GESPANN_WORK/ready"; while :; do sleep 0.05; done'
    ready: 'test -f "$GESPANN_WORK/ready"'
`));
  assert.equal((await prepare(c, r)).ok, true);
  await finish(c, r, 0);
  // Bash may first report its foreground sleep's SIGTERM.
  assert.match(readFileSync(join(c.work, "Worker.log"), "utf8"), /stopping cleanly\n$/);
});

for (const [broken, script] of [["fails", "exit 1"], ["answers too late", "exec sleep 1"]] as const) {
  test(`teardown keeps a service's log and leaves nothing running when ps ${broken}, however slowly the log readers start`, async (t) => {
    const web = await server(t, (_, res) => { res.end("ok"); });
    const c = context(t);
    slowLogReaders(t, c.root);
    const r = parseRecipe(recipe(web, `services:
  - name: Worker
    run: 'echo $$ > "$GESPANN_WORK/pid"; trap "echo last words; exit 0" TERM; echo first; sleep 600 & touch "$GESPANN_WORK/ready"; while :; do sleep 0.05; done'
    ready: 'test -f "$GESPANN_WORK/ready"'
`));
    assert.equal((await prepare(c, r)).ok, true);
    // Only teardown meets the broken ps: prepare's readiness and flag notes are tested elsewhere.
    const bin = join(c.root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "ps"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    t.after(() => { process.env.PATH = path; });
    const group = Number(readFileSync(join(c.work, "pid"), "utf8"));
    await finish(c, r, 0);
    assert.equal(readFileSync(join(c.work, "Worker.log"), "utf8").replace(/^.*Terminated.*\n/gm, ""), "first\nlast words\n");
    assert.throws(() => process.kill(-group, 0), { code: "ESRCH" }, "the service, its child and its log readers are gone");
  });
}

test("a service whose last output is one line longer than the tail it reads still reports its end", async (t) => {
  const c = context(t);
  const p = await prepareCrashingWorker(t, c, 'head -c 524288 /dev/zero | tr "\\0" x; echo " FATAL: database connection refused"');
  assert.equal(p.prepareFailure?.code, "service-exited");
  assert.match(p.prepareFailure?.logTail ?? "", /x FATAL: database connection refused$/);
});

test("a hung probe reports the URL when its own deadline runs out", async (t) => {
  const web = await server(t, () => {});
  const url = new URL("/hung", web);
  const failure = await probe(url, new Set(), performance.now() + 100, "health");
  assert.equal(failure?.code, "timeout");
  assert.equal(failure?.url, url.href);
});

test("readiness and setup validation can run after the shared setup clock expires", async (t) => {
  const c = context(t);
  const web = await server(t, (_, res) => { res.end("ok"); });
  // Let env.up finish before exhausting its budget, even if spawning bash takes a while.
  const now = performance.now.bind(performance);
  const log = join(c.work, "run.log");
  let elapsed = 0;
  t.mock.method(performance, "now", () => {
    if (!elapsed && existsSync(log) && readFileSync(log, "utf8").includes("✓ environment up")) elapsed = 60_000;
    return now() + elapsed;
  });
  const r = parseRecipe(recipe(web, `  validate: { name: smoke, run: 'test "$GESPANN_URL" = "${web}"' }
timeout: 0.5
`));
  const p = await prepare(c, r, [], undefined, false, undefined, true);
  assert.ok(elapsed > r.timeout * 60_000);
  assert.equal(p.ok, true, p.error);
  await finish(c, r, 0);
});

test("a declared sign-in redirect must reach a healthy endpoint", async (t) => {
  const c = context(t);
  const auth = await server(t, (_, res) => { res.writeHead(404).end(); });
  const web = await server(t, (_, res) => { res.writeHead(302, { location: `${auth}/login` }).end(); });
  const p = await prepare(c, parseRecipe(recipe(web, `  origins: [${auth}]\n  entryProbe: ${web}`)));
  assert.equal(p.ok, false);
  assert.deepEqual(p.prepareFailure, { stage: "readiness", name: "env.url", url: `${auth}/login`, code: "http-status", reason: "HTTP GET (1 attempt): HTTP 404" });
});

test("a readiness endpoint can use values exported by env.up and recover from startup", async (t) => {
  const c = context(t);
  let attempts = 0;
  const web = await server(t, (req, res) => {
    if (req.url === "/api" && ++attempts === 1) res.writeHead(503);
    res.end("ok");
  });
  const r = parseRecipe(recipe(web, `  readiness:
    - {name: API, url: $API_URL}
`).replace(`touch "$GESPANN_WORK/up"`, `echo API_URL=${web}/api >> "$GESPANN_ENV"`));
  const p = await prepare(c, r);
  assert.equal(p.ok, true, p.error);
  assert.equal(attempts, 2);
  await finish(c, r, 0);
});

test("simulator readiness requires a running process for the recipe's bundle ID", async (t) => {
  const c = context(t);
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  process.env.PATH = `${c.root}:${path}`;
  const xcrun = join(c.root, "xcrun");
  const r = parseRecipe(recipe("ios-simulator://test.copy"));
  writeFileSync(xcrun, "#!/bin/sh\nprintf 'PID\\tStatus\\tLabel\\n-\\t0\\tUIKitApplication:test.copy[1]\\n'\n", { mode: 0o755 });
  const stopped = await prepare(c, r);
  assert.equal(stopped.ok, false);
  assert.equal(stopped.prepareFailure?.code, "simulator");
  writeFileSync(xcrun, "#!/bin/sh\nprintf 'PID\\tStatus\\tLabel\\n123\\t0\\tUIKitApplication:test.copy[1]\\n'\n");
  const running = await prepare(c, r);
  assert.equal(running.ok, true, running.error);
  await finish(c, r, 0);
});

test("copies that worked before the entry probe still reach the tester", async (t) => {
  let outsideCalls = 0;
  const login = await server(t, (_, res) => { outsideCalls++; res.end("login"); });
  const web = await server(t, (req, res) => {
    if (req.url === "/same-origin") res.writeHead(302, { location: "/" });
    else if (req.url === "/login") res.writeHead(302, { location: login });
    else if (req.url === "/cold") {
      const timer = setTimeout(() => res.end("ready"), 5200);
      res.once("close", () => clearTimeout(timer));
      return;
    } else if (req.url === "/slow-after-setup") {
      const timer = setTimeout(() => res.end("ready"), 2500);
      res.once("close", () => clearTimeout(timer));
      return;
    } else if (req.url !== "/") res.writeHead(Number(req.url?.slice(1)));
    res.end();
  });
  const tcp = createTcpServer((socket) => socket.end());
  t.after(() => tcp.close());
  await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", resolve));
  const address = tcp.address();
  assert.ok(address && typeof address === "object");

  const cases = [
    { name: "200", url: web },
    { name: "same-origin redirect", url: `${web}/same-origin` },
    { name: "undeclared login redirect during setup validation", url: `${web}/login`, validate: true },
    { name: "500 is available for the tester to diagnose", url: `${web}/500` },
    { name: "401", url: `${web}/401` },
    { name: "403", url: `${web}/403` },
    { name: "404", url: `${web}/404` },
    { name: "HTTP WebSocket upgrade required", url: `${web}/426` },
    { name: "undeclared login redirect", url: `${web}/login` },
    { name: "cold first response", url: `${web}/cold` },
    { name: "slow first response after the setup clock expired", url: `${web}/slow-after-setup`, options: "timeout: 0.0001" },
    { name: "WebSocket", url: `ws://127.0.0.1:${address.port}/socket` },
    { name: "TCP", url: `tcp://127.0.0.1:${address.port}` },
    { name: "service launcher exits zero", url: web, options: `
services:
  - {name: cache, run: "sleep 30 >/dev/null 2>&1 & exit 0"}
`, up: 'sleep 0.2; touch "$GESPANN_WORK/up"' },
    // The CLI deduplicates the two sizes and exits. The tester should fall back to one size at a time.
    { name: "optional mirror exits", url: web, viewports: VIEWPORTS.slice(0, 1).flatMap((viewport) => [viewport, viewport]) },
  ];
  for (const { name, url, options, up, viewports, validate } of cases) {
    await t.test(name, async (sub) => {
      const c = context(sub);
      const r = parseRecipe(recipe(url, options).replace('touch "$GESPANN_WORK/up"', up ?? 'touch "$GESPANN_WORK/up"'));
      try {
        const p = await prepare(c, r, viewports, undefined, false, undefined, validate);
        assert.equal(p.ok, true, p.error);
        assert.equal(p.mirror, undefined);
      } finally {
        await finish(c, r, 0);
      }
    });
  }
  assert.equal(outsideCalls, 0);
});

test("an unresponsive first entry request can recover on a retry within the readiness budget", async (t) => {
  let requests = 0;
  const web = await server(t, (_, res) => { if (++requests > 1) res.end("ready"); });
  const c = context(t);
  const r = parseRecipe(recipe(web, "timeout: 0.04"));
  const p = await prepare(c, r);
  assert.equal(p.ok, true, p.error);
  assert.equal(requests, 2);
  await finish(c, r, 0);
});

test("named TCP probes report a refused connection and identify the service", async (t) => {
  const now = performance.now.bind(performance);
  let elapsed = 0;
  t.mock.method(performance, "now", () => now() + elapsed);
  const tcp = createTcpServer();
  await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", resolve));
  const address = tcp.address();
  assert.ok(address && typeof address === "object");
  await new Promise<void>((resolve) => tcp.close(() => resolve()));

  const web = await server(t, (_, res) => {
    elapsed = 30_000;
    res.end("ready");
  });
  const c = context(t);
  const r = parseRecipe(recipe(web, `  readiness:
    - {name: Worker, url: tcp://127.0.0.1:${address.port}}
timeout: 0.02`));
  const p = await prepare(c, r);
  assert.equal(p.ok, false);
  assert.equal(p.prepareFailure?.code, "unreachable");
  assert.match(p.error ?? "", /Worker.*tcp:\/\/127.*TCP connect.*ECONNREFUSED/);
});

test("entry readiness retries a starting gateway and reports a persistent HTTP error", async (t) => {
  const cases = [
    { status: 502, recover: true, validate: false },
    { status: 503, recover: false, validate: false },
    { status: 504, recover: false, validate: false },
    { status: 500, recover: false, validate: true },
    { status: 403, recover: false, validate: true },
  ];
  for (const { status, recover, validate } of cases) {
    await t.test(`HTTP ${status} ${recover ? "then ready" : "persists"}${validate ? " during setup validation" : ""}`, async (sub) => {
      const now = performance.now.bind(performance);
      let elapsed = 0;
      sub.mock.method(performance, "now", () => now() + elapsed);
      let requests = 0;
      const web = await server(sub, (_, res) => {
        requests++;
        if (!recover && requests === 2) elapsed = 30_000;
        res.writeHead(recover && requests > 1 ? 200 : status).end();
      });
      const c = context(sub);
      const r = parseRecipe(recipe(web));
      try {
        const p = await prepare(c, r, [], undefined, false, undefined, validate);
        assert.equal(p.ok, recover, p.error ?? "prepare accepted the entry response");
        assert.equal(requests, status === 403 ? 1 : 2);
        if (!recover) {
          assert.equal(p.prepareFailure?.code, "http-status");
          assert.equal(p.prepareFailure?.name, "env.url");
          assert.equal(p.prepareFailure?.url, `${web}/`);
          assert.match(p.prepareFailure?.reason ?? "", new RegExp(`HTTP ${status}`));
        }
      } finally {
        await finish(c, r, 0);
      }
    });
  }
});

test("an explicit probe can replace the entry GET, or be switched off", async (t) => {
  let entryCalls = 0;
  const web = await server(t, (req, res) => {
    if (req.url === "/") { entryCalls++; req.socket.destroy(); }
    else res.end();
  });
  for (const probe of [`${web}/health`, "false"]) {
    const c = context(t);
    const r = parseRecipe(recipe(web, `  entryProbe: ${probe}\n  readiness:\n    - {name: optional worker, url: false}`));
    const p = await prepare(c, r);
    assert.equal(p.ok, true, p.error);
    await finish(c, r, 0);
  }
  assert.equal(entryCalls, 0);
});

test("a passing replacement health check does not certify a broken entry page during setup", async (t) => {
  const c = context(t);
  const web = await server(t, (req, res) => {
    res.writeHead(req.url === "/health" ? 200 : 403).end();
  });
  const r = parseRecipe(recipe(web, `  entryProbe: ${web}/health`));
  const p = await prepare(c, r, [], undefined, false, undefined, true);
  assert.equal(p.ok, false, "setup accepted the broken entry page");
  assert.equal(p.prepareFailure?.name, "env.url");
  assert.equal(p.prepareFailure?.url, `${web}/`);
  assert.match(p.prepareFailure?.reason ?? "", /HTTP 403/);
});

test("a setup validation command catches a broken seeded login on a reachable app", async (t) => {
  let loginWorks = false;
  let dashboardWorks = true;
  const web = await server(t, (req, res) => {
    if (req.url === "/seeded-login") {
      if (loginWorks && req.method === "POST") res.writeHead(200, { "Set-Cookie": "session=seeded" }).end();
      else res.writeHead(401).end();
    } else if (req.url === "/dashboard") {
      res.writeHead(req.headers.cookie === "session=seeded" && dashboardWorks ? 200 : 403).end();
    } else res.end();
  });
  const c = context(t);
  writeFileSync(join(c.root, "validate.mjs"), `
    const login = await fetch(new URL("/seeded-login", process.env.GESPANN_URL), { method: "POST" });
    if (!login.ok) process.exit(1);
    const dashboard = await fetch(new URL("/dashboard", process.env.GESPANN_URL), { headers: { cookie: login.headers.get("set-cookie") } });
    if (!dashboard.ok) process.exit(2);
  `);
  const r = parseRecipe(recipe(web, `  validate:
    name: seeded login and dashboard
    run: 'node "$GESPANN_PROJECT/validate.mjs"'
`));
  const normal = await prepare(c, r);
  assert.equal(normal.ok, true, normal.error);
  await finish(c, r, 0);
  const failed = await prepare(c, r, [], undefined, false, undefined, true);
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? "", /seeded login and dashboard.*exit 1/);
  assert.equal(existsSync(join(c.work, "down")), true);
  loginWorks = true;
  dashboardWorks = false;
  const brokenFlow = await prepare(c, r, [], undefined, false, undefined, true);
  assert.equal(brokenFlow.ok, false);
  assert.match(brokenFlow.error ?? "", /seeded login and dashboard.*exit 2/);
  dashboardWorks = true;
  const passed = await prepare(c, r, [], undefined, false, undefined, true);
  assert.equal(passed.ok, true, passed.error);
  await finish(c, r, 0);
});
