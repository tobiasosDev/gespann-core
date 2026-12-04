import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { GithubApp } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import { Github, GithubRateLimited } from "../src/server/github.ts";

function fakeGithub(t: TestContext, answer: (url: URL) => Response | Promise<Response>) {
  const db = new Db(":memory:");
  t.after(async () => { await db.close(); });
  const paths: string[] = [];
  const gh = new Github({} as GithubApp, async (url) => {
    paths.push(String(url));
    return answer(new URL(String(url)));
  });
  t.mock.method(gh, "installationToken", async () => "test");
  return { gh, paths, db };
}

test("CI reads on separate database connections share the longest concurrent cooldown", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-ci-backoff-"));
  const first = new Db(join(dir, "db.sqlite"));
  const second = new Db(join(dir, "db.sqlite"));
  t.after(async () => {
    await Promise.all([first.close(), second.close()]);
    rmSync(dir, { recursive: true, force: true });
  });
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  let notifyStarted!: () => void;
  const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
  let finishShort!: (response: Response) => void;
  const short = new Promise<Response>((resolve) => { finishShort = resolve; });
  const long = () => new Response(null, { status: 429, headers: { "retry-after": "180" } });
  const a = fakeGithub(t, () => {
    notifyStarted();
    return short;
  });
  const b = fakeGithub(t, long);
  const latest = (err: unknown) => err instanceof GithubRateLimited && err.retryAt === now + 180_000;

  const read = a.gh.otherChecks(9, "example/repo", "abc", first);
  await started;
  await assert.rejects(b.gh.otherChecks(9, "example/repo", "abc", second), latest);
  finishShort(new Response(null, { status: 429, headers: { "retry-after": "60" } }));
  await assert.rejects(read, latest);
  await assert.rejects(a.gh.otherChecks(9, "example/other", "def", first), latest);
  assert.equal(a.paths.length, 1);
  assert.equal(b.paths.length, 1);
});

test("throttling a check read prevents partial green and pauses all CI reads on that installation", async (t) => {
  const { gh, paths, db } = fakeGithub(t, (url) =>
    url.pathname.endsWith("/check-runs")
      ? Response.json({ message: "API rate limit exceeded" }, { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 120), "retry-after": "90" } })
      : Response.json({ statuses: [{ context: "ci", state: "success" }] }),
  );
  await assert.rejects(gh.otherChecks(9, "example/repo", "abc", db), /rate limit/i);
  await assert.rejects(gh.otherChecks(9, "example/other", "def", db), /rate limit/i);
  assert.equal(paths.length, 1);
  await assert.rejects(gh.otherChecks(10, "example/other", "def", db), /rate limit/i);
  assert.equal(paths.length, 2, "another installation still makes its own request");
});

test("CI reads for a commit share one request in flight and one fresh result", async (t) => {
  const { gh, paths, db } = fakeGithub(t, (url) =>
    Response.json(url.pathname.endsWith("/check-runs") ? { total_count: 0, check_runs: [] } : { total_count: 0, statuses: [] }),
  );
  await Promise.all([gh.otherChecks(9, "example/repo", "abc", db), gh.otherChecks(9, "Example/repo", "abc", db)]);
  await gh.otherChecks(9, "example/repo", "abc", db);
  assert.equal(paths.length, 2);
});

test("combined commit statuses on later pages can stop admission", async (t) => {
  const { gh, db } = fakeGithub(t, (url) => {
    if (url.pathname.endsWith("/check-runs")) return Response.json({ total_count: 0, check_runs: [] });
    const statuses = url.searchParams.get("page") === "2"
      ? [{ context: "last job", state: "failure" }]
      : Array.from({ length: 100 }, (_, n) => ({ context: `job ${n}`, state: "success" }));
    return Response.json({ total_count: 101, statuses });
  });
  assert.deepEqual((await gh.otherChecks(9, "example/repo", "abc", db)).failed, ["last job"]);
});

test("CI waits for Retry-After and resumes on expiry", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let status = 429;
  const { gh, paths, db } = fakeGithub(t, (url) => {
    if (status === 429) return new Response(null, { status, headers: { "retry-after": "180" } });
    return Response.json(url.pathname.endsWith("/check-runs") ? { total_count: 0, check_runs: [] } : { total_count: 0, statuses: [] });
  });
  const started = now;
  await assert.rejects(gh.otherChecks(9, "example/repo", "abc", db), (err) => err instanceof GithubRateLimited && err.retryAt === started + 180_000);
  now += 179_999;
  await assert.rejects(gh.otherChecks(9, "example/repo", "def", db), GithubRateLimited);
  assert.equal(paths.length, 1);
  now += 1;
  status = 200;
  await gh.otherChecks(9, "example/repo", "abc", db);
  assert.equal(paths.length, 3);
});

test("CI reports incomplete pagination instead of admitting a partial result", async (t) => {
  const { gh, paths, db } = fakeGithub(t, (url) => Response.json({
    check_runs: Array.from({ length: url.searchParams.get("page") === "1" ? 100 : 0 }, (_, n) => ({ name: `job ${n}`, status: "completed", conclusion: "success" })),
    total_count: 1_001,
  }));
  await assert.rejects(gh.otherChecks(9, "example/repo", "abc", db), /did not list all CI results.*read 100 of 1001/);
  assert.equal(paths.length, 2);
});
