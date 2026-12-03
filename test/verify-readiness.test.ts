import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseRecipe } from "../src/verify/recipe.ts";
import { finish, prepare, type RunContext } from "../src/verify/run.ts";

function context(t: TestContext): RunContext {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gespann-readiness-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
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
  const url = await server(t, (_, res) => { res.writeHead(503).end(); });
  const r = parseRecipe(recipe(url, `
timeout: 0.02
alongside:
  - {name: check, run: 'touch "$GESPANN_WORK/alongside"'}
`));
  const p = await prepare(c, r);
  assert.equal(p.ok, false);
  assert.match(p.error ?? "", /env\.url.*HTTP 503/);
  assert.equal(existsSync(join(c.work, "alongside")), false);
  assert.equal(existsSync(join(c.work, "down")), true);
  const f = await finish(c, r, 0);
  assert.equal(f.outcome, "BLOCKED");
  assert.equal(f.judged.verdict, null);
  const persisted = JSON.parse(readFileSync(join(c.work, "result.json"), "utf8"));
  assert.deepEqual(persisted.prepareFailure, {
    stage: "readiness", name: "env.url", url: `${url}/`, code: "http-status", reason: "HTTP 503",
  });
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
  readiness:
    - { name: API, url: ${web}/api/health }
    - { name: Worker, url: ${web}/worker/health }`));
  const p = await prepare(c, r);
  assert.equal(p.ok, true, p.error);
  assert.deepEqual(paths.sort(), ["/", "/api/health", "/login", "/sign-in", "/worker/health"]);
  await finish(c, r, 0);
});

test("a redirect to an undeclared origin does not make a request to that origin", async (t) => {
  const c = context(t);
  let calls = 0;
  const other = await server(t, (_, res) => { calls++; res.end("ok"); });
  const web = await server(t, (_, res) => { res.writeHead(302, { location: `${other}/outside` }).end(); });
  const p = await prepare(c, parseRecipe(recipe(web)));
  assert.equal(p.ok, false);
  assert.match(p.error ?? "", /env\.url.*redirect.*origin/);
  assert.equal(calls, 0);
});

test("a service that exited after ready blocks prepare and names the service, URL and last log lines", async (t) => {
  const c = context(t);
  const web = await server(t, (_, res) => { res.end("ok"); });
  const r = parseRecipe(recipe(web, `  readiness:
    - {name: Worker, url: ${web}/worker/health}
services:
  - name: Worker
    run: 'touch "$GESPANN_WORK/ready"; while [ ! -f "$GESPANN_WORK/up" ]; do sleep 0.02; done; echo "worker lost its database"; exit 3'
    ready: 'test -f "$GESPANN_WORK/ready"'
`).replace(`touch "$GESPANN_WORK/up"`, `touch "$GESPANN_WORK/up"; sleep 0.2`));
  const p = await prepare(c, r);
  assert.equal(p.ok, false);
  assert.match(p.error ?? "", /Worker.*\/worker\/health.*exited.*worker lost its database/s);
});

test("a hung readiness endpoint consumes only the remaining setup budget and identifies the endpoint", async (t) => {
  const c = context(t);
  const web = await server(t, (req, res) => { if (req.url !== "/hung") res.end("ok"); });
  const r = parseRecipe(recipe(web, `  readiness:
    - {name: Hang, url: ${web}/hung}
timeout: 0.015
`));
  const start = performance.now();
  const p = await prepare(c, r);
  assert.equal(p.ok, false);
  assert.match(p.error ?? "", /Hang.*\/hung.*timed out/);
  assert.ok(performance.now() - start < 2000);
});

test("a declared sign-in redirect must reach a healthy endpoint", async (t) => {
  const c = context(t);
  const auth = await server(t, (_, res) => { res.writeHead(404).end(); });
  const web = await server(t, (_, res) => { res.writeHead(302, { location: `${auth}/login` }).end(); });
  const p = await prepare(c, parseRecipe(recipe(web, `  origins: [${auth}]`)));
  assert.equal(p.ok, false);
  assert.deepEqual(p.prepareFailure, { stage: "readiness", name: "env.url", url: `${auth}/login`, code: "http-status", reason: "HTTP 404" });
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
