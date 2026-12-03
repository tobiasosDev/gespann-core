import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import type { GithubApp } from "../src/server/config.ts";
import type { Project } from "../src/server/db.ts";
import { withPrLock } from "../src/server/gate.ts";
import { Github } from "../src/server/github.ts";

test("a GitHub response with a stalled body releases the PR lock", { timeout: 1_000 }, async (t) => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) => timeout(ms === 8_000 ? 150 : ms));
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.write('{"number":');
  });
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const fetchImpl: typeof fetch = (url, init) => fetch(`http://127.0.0.1:${addr.port}${new URL(String(url)).pathname}`, init);
  const github = new Github({} as GithubApp, fetchImpl);
  t.mock.method(github, "installationToken", async () => "test");
  const project = { id: 1 } as Project;
  const stalled = withPrLock(project, 5, () => github.pull(1, "example/monorepo", 5));
  const next = withPrLock(project, 5, async () => "next action");
  await assert.rejects(stalled, { name: "TimeoutError" });
  assert.equal(await next, "next action");
});
