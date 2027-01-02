import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { changesIn, counts, groupByPr, keepWithOlder, mergeRuns, result, type RunLike, total, usualSeconds } from "../web/src/runs.ts";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import { withPrLock } from "../src/server/gate.ts";
import type { Github } from "../src/server/github.ts";
import { syncClosedPrs } from "../src/server/pulls.ts";

let id = 100;
function run(pr: number, status: RunLike["status"], outcome: RunLike["outcome"] = null, minutes = 5): RunLike {
  const started = "2026-11-25T10:00:00Z";
  const finished = status === "done" || status === "failed" ? new Date(Date.parse(started) + minutes * 60_000).toISOString() : null;
  return { id: id--, pr, title: `PR ${pr}`, status, outcome, started, finished };
}

test("runs fold into one row per PR, ordered by each PR's newest run, with the newest run deciding the section", () => {
  // Newest first, as the API sends them.
  const runs = [
    run(9, "running"),
    run(8, "done", "PASS"),
    run(5, "done", "PASS"),
    run(5, "done", "PASS"),
    run(14, "failed"),
    run(5, "done", "FAIL"),
    run(14, "done", "PASS"),
    run(13, "done", "BLOCKED"),
    run(2, "cancelled"),
    run(3, "cancelled"),
    run(3, "done", "SKIP"),
  ];
  const g = groupByPr(runs);
  assert.deepEqual(
    g.map((x) => [x.pr, x.state, x.runs.length]),
    [
      [9, "running", 1],
      [8, "passing", 1],
      [5, "passing", 3],
      [14, "error", 2],
      [13, "attention", 1],
      [2, "cancelled", 1],
      [3, "passing", 2],
    ],
  );
  assert.equal(g.find((x) => x.pr === 3)?.latest.status, "done", "a cancelled run does not hide the verdict before it");
  assert.equal(g.find((x) => x.pr === 5)?.latest, runs[2], "the row opens the PR's newest run");
});

test("the usual length is the median of passed runs, and the counts add up", () => {
  const runs = [run(1, "done", "PASS", 4), run(2, "done", "PASS", 10), run(3, "done", "FAIL", 1), run(4, "done", "PASS", 6), run(5, "running")];
  assert.equal(usualSeconds(runs), 6 * 60);
  assert.equal(usualSeconds(runs.slice(0, 2)), null, "two passed runs are too few to say what is usual");
  const c = counts(runs);
  assert.deepEqual([c.pass, c.fail, c.running], [3, 1, 1]);
  assert.equal(Object.values(c).reduce((a, b) => a + b, 0), runs.length);
});

test("a run with merge conflicts is grey: its own section and count, never a FAIL", () => {
  const conflicted = { ...run(21, "done"), conflict: '["web/src/pages/Project.tsx"]' };
  const runs = [conflicted, run(21, "done", "PASS"), run(22, "done", "FAIL")];
  assert.deepEqual(
    groupByPr(runs).map((x) => [x.pr, x.state]),
    [
      [21, "conflict"],
      [22, "attention"],
    ],
  );
  const c = counts(runs);
  assert.deepEqual([c.conflict, c.fail, c.pass], [1, 1, 1]);
});

test("a merged or closed PR leaves Needs a look whatever its last run said, unless a run of it still runs", () => {
  const runs = [run(31, "cancelled"), run(31, "done", "FAIL"), run(32, "done", "BLOCKED"), run(33, "running"), run(33, "done", "FAIL"), run(34, "done", "FAIL")];
  const g = groupByPr(runs, [
    { pr: 31, merged: true },
    { pr: 32, merged: false },
    { pr: 33, merged: true },
  ]);
  assert.deepEqual(
    g.map((x) => [x.pr, x.state, x.closed ?? null]),
    [
      [31, "closed", "merged"],
      [32, "closed", "closed"],
      [33, "running", "merged"],
      [34, "attention", null],
    ],
  );
});

test("a run gespann broke off is an error, not the PR's FAIL", () => {
  const broken = { ...run(41, "failed"), outcome: "FAIL" as const };
  const g = groupByPr([broken, run(42, "done", "FAIL")]);
  assert.deepEqual(
    g.map((x) => [x.pr, x.state]),
    [
      [41, "error"],
      [42, "attention"],
    ],
  );
  assert.deepEqual([counts([broken]).error, counts([broken]).fail], [1, 0]);
});

test("the sync marks PRs merged or closed before gespann stored it, and tracks unmerged closures until they reopen", async () => {
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "t", name: null, avatar: null });
  const p = db.createProject({ owner_id: u.id, installation_id: 9, repo: "o/a", repo_id: 1, default_branch: "main" });
  for (const pr of [1, 1, 2, 3, 4]) db.createRun({ project_id: p, pr, title: "t", head: "h", base: "b", base_ref: "main", token: `${pr}${Math.random()}` });
  const state: Record<number, { state: string; merged: boolean; closed_at: string | null }> = {
    1: { state: "closed", merged: true, closed_at: "2026-11-26T08:00:00Z" },
    2: { state: "closed", merged: false, closed_at: "2026-11-26T08:00:00Z" },
    3: { state: "open", merged: false, closed_at: null },
    4: { state: "closed", merged: true, closed_at: "2026-11-26T08:00:00Z" },
  };
  const asked: number[] = [];
  let repoId = 1;
  const github = { pull: async (_i: number, _r: string, pr: number) => (asked.push(pr), { number: pr, base: { repo: { id: pr === 4 ? 2 : repoId } }, ...state[pr] }) } as unknown as Github;
  assert.equal(await syncClosedPrs({ db, github: () => github }), 2);
  assert.deepEqual(asked, [1, 2, 3, 4], "one call per PR, not per run");
  assert.deepEqual(db.closedPrs(p), [
    { pr: 1, merged: true },
    { pr: 2, merged: false },
  ]);
  asked.length = 0;
  await syncClosedPrs({ db, github: () => github });
  assert.deepEqual(asked, [2, 3, 4], "merged PRs are final; unmerged closures can reopen");

  state[2] = { state: "open", merged: false, closed_at: null };
  repoId = 9;
  assert.equal(await syncClosedPrs({ db, github: () => github }), 0, "another repository cannot reopen this PR");
  assert.deepEqual(db.closedPrs(p), [{ pr: 1, merged: true }, { pr: 2, merged: false }]);
  repoId = 1;
  // The GitHub read has to wait for any in-flight webhook work for that PR.
  const { promise: busy, resolve: release } = Promise.withResolvers<void>();
  const locked = withPrLock(db.project(p)!, 2, () => busy);
  const { promise: atCandidate, resolve: reached } = Promise.withResolvers<void>();
  const project = db.project.bind(db);
  let candidates = 0;
  db.project = (id) => {
    if (++candidates === 1) reached(); // PR 2 is the first candidate after the known merge.
    return project(id);
  };
  asked.length = 0;
  const sync = syncClosedPrs({ db, github: () => github });
  try {
    await atCandidate;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(asked.includes(2), false, "the sync reached PR 2 but cannot read it under the held lock");
  } finally {
    release();
    await locked;
  }
  assert.equal(await sync, 1);
  assert.deepEqual(db.closedPrs(p), [{ pr: 1, merged: true }]);
});

test("a sync snapshot cannot restore a closure another server already cleared", { timeout: 10_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-pr-state-"));
  const path = join(dir, "test.sqlite");
  const db = new Db(path);
  const u = db.upsertUser({ github_id: 1, login: "t", name: null, avatar: null });
  const p = db.createProject({ owner_id: u.id, installation_id: 9, repo: "o/a", repo_id: 1, default_branch: "main" });
  db.createRun({ project_id: p, pr: 2, title: "t", head: "h", base: "b", base_ref: "main", token: "test" });

  const { promise: reading, resolve: entered } = Promise.withResolvers<void>();
  const { promise: blocked, resolve: release } = Promise.withResolvers<void>();
  const closed = { head: { sha: "h" }, number: 2, state: "closed", merged: false, closed_at: "2026-11-26T08:00:00Z", base: { repo: { id: 1 } } };
  let reads = 0;
  const github = { pull: async () => { if (++reads > 1) return { ...closed, state: "open", closed_at: null }; entered(); await blocked; return closed; } } as unknown as Github;
  const sync = syncClosedPrs({ db, github: () => github });
  await reading;

  // A second process sees a close, then a reopen, while the original closed snapshot is in flight.
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    (async () => {
      const { Db } = await import(workerData.db);
      const { syncClosedPrs } = await import(workerData.pulls);
      const db = new Db(workerData.path);
      let snapshot = workerData.closed;
      const deps = { db, github: () => ({ pull: async () => snapshot }) };
      await syncClosedPrs(deps);
      snapshot = { ...snapshot, state: "open", closed_at: null };
      await syncClosedPrs(deps);
      await db.close();
      parentPort.postMessage(true);
    })().catch((err) => { throw err; });
  `, { eval: true, workerData: {
    db: new URL("../src/server/db.ts", import.meta.url).href,
    pulls: new URL("../src/server/pulls.ts", import.meta.url).href,
    path, closed,
  } });
  t.after(async () => {
    release();
    await sync;
    await worker.terminate();
    await db.close();
    rmSync(dir, { force: true, recursive: true });
  });
  await new Promise((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
  });
  assert.deepEqual(db.closedPrs(p), []);
  release();
  assert.equal(await sync, 0);
  assert.deepEqual(db.closedPrs(p), []);
});

test("the runs list pages through every run: filters by result and PR, counts agree with the web app, nothing drops off", () => {
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "t", name: null, avatar: null });
  const p = db.createProject({ owner_id: u.id, installation_id: 9, repo: "o/a", repo_id: 1, default_branch: "main" });
  const other = db.createProject({ owner_id: u.id, installation_id: 9, repo: "o/b", repo_id: 2, default_branch: "main" });
  const kinds: [string, Record<string, string | null>][] = [
    ["pass", { status: "done", outcome: "PASS" }],
    ["fail", { status: "done", outcome: "FAIL" }],
    ["blocked", { status: "done", outcome: "BLOCKED" }],
    ["skip", { status: "done", outcome: "SKIP" }],
    ["error", { status: "failed", outcome: null }],
    ["conflict", { status: "done", outcome: null, conflict: '["a.ts"]' }],
    ["cancelled", { status: "cancelled", outcome: null }],
    ["running", { status: "running", outcome: null }],
    ["queued", { status: "queued", outcome: null }],
    // No outcome and no error: the web app counts it as a FAIL, and so must the filter.
    ["fail", { status: "done", outcome: null }],
  ];
  for (let i = 0; i < 230; i++) {
    const [, fields] = kinds[i % kinds.length] as [string, Record<string, string | null>];
    const id = db.createRun({ project_id: p, pr: 1000 + Math.floor(i / 3), title: i === 7 ? "100% off_coupon" : `Change ${i}`, head: "h", base: "b", base_ref: "main", token: `t${i}` });
    db.updateRun(id, fields);
  }
  db.createRun({ project_id: other, pr: 1000, title: "Change 0", head: "h", base: "b", base_ref: "main", token: "other" });

  const everyRun = db.runs(p, 1000);
  assert.equal(everyRun.length, 230);
  assert.deepEqual(db.runCounts(p), Object.fromEntries(Object.entries(counts(everyRun)).filter(([, n]) => n > 0)), "the SQL and the web app name every run the same");
  assert.equal(total(db.runCounts(p)), 230);

  // Page by page with `before` until `more` is false: every run once, newest first.
  const seen: number[] = [];
  let before: number | undefined;
  for (;;) {
    const page = db.runsPage(p, { before, limit: 50 });
    seen.push(...page.runs.map((r) => r.id));
    if (!page.more) break;
    before = page.runs[page.runs.length - 1]?.id;
  }
  assert.deepEqual(seen, everyRun.map((r) => r.id));

  const failed = db.runsPage(p, { result: "fail", limit: 500 });
  assert.equal(failed.runs.length, db.runCounts(p).fail);
  assert.ok(failed.runs.every((r) => result(r) === "fail"));
  assert.equal(failed.more, false);
  assert.equal(db.runsPage(p, { result: "fail", limit: 10 }).more, true);

  assert.deepEqual(new Set(db.runsPage(p, { q: "#1005", limit: 50 }).runs.map((r) => r.pr)), new Set([1005]), "a PR number finds that PR, older runs included");
  assert.equal(db.runsPage(p, { q: "1005", limit: 50 }).runs.length, 3);
  assert.deepEqual(db.runsPage(p, { q: "100%", limit: 50 }).runs.map((r) => r.title), ["100% off_coupon"], "% and _ are literal");
  assert.deepEqual(db.runCounts(p, "100%"), { running: 1 }, "the counts follow the search");
  assert.equal(db.runsPage(other, { limit: 50 }).runs.length, 1, "another project's runs never mix in");
});

test("older pages merge under the newest runs: each run once, the newer copy wins", () => {
  const a = { id: 5, v: "new" };
  assert.deepEqual(mergeRuns([a, { id: 3, v: "x" }], [{ id: 5, v: "old" }, { id: 2, v: "y" }]).map((r) => [r.id, r.v]), [
    [5, "new"],
    [3, "x"],
    [2, "y"],
  ]);
});

test("a run that arrives while older runs are on screen pushes none of them off the list", () => {
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "t", name: null, avatar: null });
  const p = db.createProject({ owner_id: u.id, installation_id: 9, repo: "o/a", repo_id: 1, default_branch: "main" });
  const add = (i: number) => {
    const id = db.createRun({ project_id: p, pr: i, title: `PR ${i}`, head: "h", base: "b", base_ref: "main", token: `t${i}` });
    db.updateRun(id, { status: "done", outcome: "PASS" });
  };
  for (let i = 0; i < 160; i++) add(i);
  // The page polls the newest 50; "Show older runs" continues below the oldest run on screen.
  const newest = db.runs(p, 50);
  const olderPage = db.runsPage(p, { before: newest[newest.length - 1]?.id, limit: 100 }).runs;
  const kept = keepWithOlder(newest, olderPage);
  assert.equal(mergeRuns(newest, kept).length, 150);
  // A new run: the polled newest 50 move up by one, and the run that was 50th is no longer among them.
  add(160);
  const polled = db.runs(p, 50);
  assert.ok(!polled.some((r) => r.id === newest[newest.length - 1]?.id));
  const shown = mergeRuns(polled, kept);
  assert.equal(shown.length, 151, "every run shown before is still shown, plus the new one");
  assert.deepEqual(
    shown.map((r) => r.id),
    db.runs(p, 151).map((r) => r.id),
    "no gap: the list is the newest 151 runs, newest first",
  );
});

test("kept runs never include a running or queued copy that could go stale", () => {
  const run = (id: number, status: RunLike["status"]) => ({ id, status });
  assert.deepEqual(
    keepWithOlder([run(9, "running"), run(8, "queued"), run(7, "done")], [run(3, "done")]).map((r) => r.id),
    [7, 3],
  );
});

test("API: the project says how many runs it has, and /runs pages through the rest under the user's filter", async () => {
  const db = new Db(":memory:");
  db.setSetting("github_app", JSON.stringify({ appId: "1", slug: "gespann-test", privateKey: "x", webhookSecret: "whs", clientId: "c", clientSecret: "s" }));
  const u = db.upsertUser({ github_id: 1, login: "t", name: null, avatar: null });
  const p = db.createProject({ owner_id: u.id, installation_id: 9, repo: "o/r", repo_id: 42, default_branch: "main" });
  for (let i = 0; i < 120; i++) db.updateRun(db.createRun({ project_id: p, pr: i, title: `PR ${i}`, head: "h", base: "b", base_ref: "main", token: `t${i}` }), { status: "done", outcome: i % 4 ? "PASS" : "FAIL" });
  db.setRepos(u.id, [{ role: "manage", repo_id: 42, installation_id: 9, account: "o", full_name: "o/r", private: true, default_branch: "main" }]);
  db.createSession("s".repeat(64), u.id);
  const server = createApp({ config: loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-runs-")) }), db, github: () => ({}) as never, githubReady: () => true });
  const get = async (path: string) => {
    const res = await server.request(`/api/projects/${p}${path}`, { headers: { Cookie: `gs=${"s".repeat(64)}`, "x-gespann": "1" } });
    return { status: res.status, json: (await res.json()) as { runs: { id: number; outcome: string }[]; more: boolean; counts: Record<string, number>; run_counts: Record<string, number>; error?: string } };
  };
  const project = await get("");
  assert.equal(project.status, 200, project.json.error);
  assert.equal(project.json.runs.length, 50);
  assert.deepEqual(project.json.run_counts, { pass: 90, fail: 30 });
  const older = await get(`/runs?before=${project.json.runs[49]?.id}&limit=100`);
  assert.equal(older.json.runs.length, 70);
  assert.equal(older.json.more, false);
  const failed = await get("/runs?result=fail&limit=20");
  assert.deepEqual([failed.json.runs.length, failed.json.more, failed.json.runs.every((r) => r.outcome === "FAIL")], [20, true, true]);
  assert.deepEqual(failed.json.counts, { pass: 90, fail: 30 }, "counts ignore the result filter, so each choice shows its number");
  assert.equal((await get("/runs?q=%2317")).json.runs.length, 1);
  assert.equal((await get("/runs?result=FAILED")).status, 400);
  for (let i = 120; i < 260; i++) db.createRun({ project_id: p, pr: i, title: `PR ${i}`, head: "h", base: "b", base_ref: "main", token: `t${i}` });
  const capped = await get("/runs?limit=100000");
  assert.deepEqual([capped.json.runs.length, capped.json.more], [200, true], "the limit is capped at 200, not refused");

  // Another user, signed in, sees neither the project nor its runs.
  const other = db.upsertUser({ github_id: 2, login: "x", name: null, avatar: null });
  db.setRepos(other.id, []);
  db.createSession("o".repeat(64), other.id);
  const theirs = await server.request(`/api/projects/${p}/runs`, { headers: { Cookie: `gs=${"o".repeat(64)}`, "x-gespann": "1" } });
  assert.equal(theirs.status, 404);
  assert.equal((await server.request(`/api/projects/${p}/runs`, { headers: { "x-gespann": "1" } })).status, 401);
});

test("a list says how many pull requests and how many branches it holds", () => {
  const list = (prs: number, branches: number) => changesIn([...Array(prs).fill({ latest: {} }), ...Array(branches).fill({ latest: { branch: "b" } })]);
  assert.deepEqual([list(0, 0), list(1, 0), list(4, 1), list(0, 1), list(0, 2)], ["0 pull requests", "1 pull request", "4 pull requests and 1 branch", "1 branch", "2 branches"]);
});
