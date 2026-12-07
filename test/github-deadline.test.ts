import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import type { GithubApp } from "../src/server/config.ts";
import type { Project } from "../src/server/db.ts";
import { withPrLock } from "../src/server/gate.ts";
import { Github } from "../src/server/github.ts";

function mockDeadlineClock(t: TestContext): void {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Request timed out", "TimeoutError")), ms);
    return controller.signal;
  });
}

test("a PR can read GitHub file pages that take 35 seconds in total", async (t) => {
  mockDeadlineClock(t);
  const pages: number[] = [];
  let elapsed = 0;
  const fetchImpl: typeof fetch = async (url, init) => {
    const page = Number(new URL(String(url)).searchParams.get("page"));
    pages.push(page);
    elapsed += 7_000;
    t.mock.timers.tick(7_000);
    init?.signal?.throwIfAborted();
    return Response.json(Array.from({ length: page < 5 ? 100 : 1 }, (_, i) => ({ filename: `page-${page}/file-${i}` })));
  };
  const github = new Github({} as GithubApp, fetchImpl);
  t.mock.method(github, "installationToken", async () => "test");
  const result = await withPrLock({ id: 1 } as Project, 5, () =>
    github.matchChangedFiles(1, "example/monorepo", { number: 5, changed_files: 401 }, (file) => file === "page-5/file-0"),
  );
  assert.equal(result, "match");
  assert.deepEqual(pages, [1, 2, 3, 4, 5]);
  assert.equal(elapsed, 35_000);
});

test("a GitHub response can finish streaming after 12 seconds", async (t) => {
  mockDeadlineClock(t);
  const fetchImpl: typeof fetch = async (_url, init) => {
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('{"number":'));
      },
      pull(controller) {
        t.mock.timers.tick(12_000);
        init?.signal?.throwIfAborted();
        controller.enqueue(encoder.encode("5}"));
        controller.close();
      },
    }, { highWaterMark: 0 }));
  };
  const github = new Github({} as GithubApp, fetchImpl);
  t.mock.method(github, "installationToken", async () => "test");
  assert.equal((await github.pull(1, "example/monorepo", 5)).number, 5);
});

test("a GitHub response with a stalled body releases the PR lock", { timeout: 1_000 }, async (t) => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) => timeout(ms === 20_000 ? 150 : ms));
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
