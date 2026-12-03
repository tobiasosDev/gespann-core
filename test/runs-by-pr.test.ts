import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { counts, groupByPr, type RunLike, usualSeconds } from "../web/src/runs.ts";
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
  let release!: () => void;
  const busy = new Promise<void>((resolve) => { release = resolve; });
  const locked = withPrLock(db.project(p)!, 2, () => busy);
  let reached!: () => void;
  const atCandidate = new Promise<void>((resolve) => { reached = resolve; });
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

  let entered!: () => void;
  let release!: () => void;
  const reading = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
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
      db.sql.close();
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
    db.sql.close();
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
