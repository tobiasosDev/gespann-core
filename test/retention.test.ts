import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import type { Github } from "../src/server/github.ts";
import { privateInputSweep, sweepMedia, sweepSupersededMedia } from "../src/server/retention.ts";

const DAY = 86_400_000;

test("screenshots and recordings go 10 days after a PR closed unmerged, 90 after a merge; verdicts, open and reopened PRs stay", async (context) => {
  const dataDir = mkdtempSync(join(tmpdir(), "gespann-retention-"));
  context.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "t", name: null, avatar: null });
  const p = db.createProject({ owner_id: u.id, installation_id: 9, repo: "o/a", repo_id: 1, default_branch: "main" });
  const t = Date.parse("2026-11-26T12:00:00Z");
  const run = (pr: number, status: "done" | "cancelled" | "running" = "done", published = true) => {
    const id = db.createRun({ project_id: p, pr, title: "t", head: "h", base: "b", base_ref: "main", token: randomUUID() });
    const files = ["recording.mp4", "a.png", "reference-1.jpg", "verdict.json"];
    mkdirSync(join(dataDir, "runs", String(id)), { recursive: true });
    for (const f of files) writeFileSync(join(dataDir, "runs", String(id), f), "x");
    db.updateRun(id, { status, files: JSON.stringify(published ? files.filter((f) => !f.startsWith("reference-")) : []) });
    return id;
  };
  // PR 1 closed 11 days ago (two runs), PR 2 closed 9 days ago, PR 3 open, PR 4 reopened after an old close,
  // PR 5 merged 11 days ago, PR 6 merged 91 days ago.
  const old1 = run(1);
  const old2 = run(1);
  const recent = run(2);
  const open = run(3);
  const reopened = run(4);
  const merged = run(5);
  const oldMerged = run(6);
  const aborted = run(1, "cancelled", false);
  const active = run(1, "running", false);
  const otherRepo = run(7);
  const closed: Record<number, { state: string; closed_at: string | null; merged?: boolean }> = {
    1: { state: "closed", closed_at: new Date(t - 11 * DAY).toISOString() },
    2: { state: "closed", closed_at: new Date(t - 9 * DAY).toISOString() },
    3: { state: "open", closed_at: null },
    4: { state: "open", closed_at: new Date(t - 30 * DAY).toISOString() },
    5: { state: "closed", merged: true, closed_at: new Date(t - 11 * DAY).toISOString() },
    7: { state: "closed", closed_at: new Date(t - 400 * DAY).toISOString() },
    6: { state: "closed", merged: true, closed_at: new Date(t - 91 * DAY).toISOString() },
  };
  const asked: number[] = [];
  const github = { pull: async (_i: number, _r: string, pr: number) => (asked.push(pr), { number: pr, base: { repo: { id: pr === 7 ? 2 : 1 } }, ...closed[pr] }) } as unknown as Github;

  const deps = { db, github: () => github, dataDir, days: 10, mergedDays: 90, now: () => t };
  assert.deepEqual(await sweepMedia(deps), [old1, old2, aborted, oldMerged]);
  assert.deepEqual(asked, [1, 2, 3, 4, 5, 6, 7], "one GitHub call per PR, not per run");
  for (const id of [old1, old2, aborted, oldMerged]) {
    assert.deepEqual(JSON.parse(db.run_(id)!.files), id === aborted ? [] : ["verdict.json"]);
    assert.ok(db.run_(id)!.media_cleared);
    assert.deepEqual(readdirSync(join(dataDir, "runs", String(id))), ["verdict.json"]);
  }
  for (const id of [recent, open, reopened, merged, active, otherRepo]) {
    assert.equal(db.run_(id)!.media_cleared, null);
    assert.ok(existsSync(join(dataDir, "runs", String(id), "recording.mp4")));
  }

  // Two days later PR 2 is past the limit; cleared runs are not asked about again.
  asked.length = 0;
  assert.deepEqual(await sweepMedia({ ...deps, now: () => t + 2 * DAY }), [recent]);
  assert.deepEqual(asked, [2, 3, 4, 5, 7]);

  // With merged PRs' limit off, PR 5 keeps its media for good.
  assert.deepEqual(await sweepMedia({ ...deps, mergedDays: null, now: () => t + 400 * DAY }), []);
  assert.equal(db.run_(merged)!.media_cleared, null);
});

test("a PR GitHub cannot answer for keeps its media", async () => {
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "t", name: null, avatar: null });
  const p = db.createProject({ owner_id: u.id, installation_id: 9, repo: "o/a", repo_id: 1, default_branch: "main" });
  const id = db.createRun({ project_id: p, pr: 1, title: "t", head: "h", base: "b", base_ref: "main", token: "0".repeat(32) });
  db.updateRun(id, { status: "done", files: JSON.stringify(["recording.mp4"]) });
  const github = { pull: async () => Promise.reject(new Error("Not Found")) } as unknown as Github;
  assert.deepEqual(await sweepMedia({ db, github: () => github, dataDir: "/nonexistent", days: 10, mergedDays: 90 }), []);
  assert.equal(db.run_(id)!.media_cleared, null);
});

test("MEDIA_RETENTION_DAYS: 10 by default, merged PRs 90, off keeps media, anything else is refused", () => {
  const env = { SESSION_SECRET: "test-session-secret" };
  assert.equal(loadConfig(env).mediaRetentionDays, 10);
  assert.equal(loadConfig(env).mediaRetentionMergedDays, 90);
  assert.equal(loadConfig({ ...env, MEDIA_RETENTION_MERGED_DAYS: "off" }).mediaRetentionMergedDays, null);
  assert.throws(() => loadConfig({ ...env, MEDIA_RETENTION_MERGED_DAYS: "-1" }), /MEDIA_RETENTION_MERGED_DAYS/);
  assert.equal(loadConfig({ ...env, MEDIA_RETENTION_DAYS: "30" }).mediaRetentionDays, 30);
  assert.equal(loadConfig({ ...env, MEDIA_RETENTION_DAYS: "off" }).mediaRetentionDays, null);
  assert.throws(() => loadConfig({ ...env, MEDIA_RETENTION_DAYS: "ten" }), /MEDIA_RETENTION_DAYS/);
});

test("temporary tracker images are removed for terminal and missing runs independently of proof retention", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "gespann-tracker-retention-"));
  const db = new Db(":memory:");
  try {
    const u = db.upsertUser({ github_id: 1, login: "t", name: null, avatar: null });
    const p = db.createProject({ owner_id: u.id, installation_id: 9, repo: "o/a", repo_id: 1, default_branch: "main" });
    const runs = ["running", "done", "failed", "cancelled"].map((status, i) => {
      const id = db.createRun({ project_id: p, pr: i + 1, title: null, head: "h", base: "b", base_ref: "main", token: String(i).repeat(32) });
      db.updateRun(id, { status: status as "running" | "done" | "failed" | "cancelled" });
      return String(id);
    });
    const dirs = [...runs, "10000"].map((id) => join(dataDir, "runs", id));
    for (const dir of dirs) {
      mkdirSync(join(dir, ".tracker-inputs"), { recursive: true });
      writeFileSync(join(dir, ".tracker-inputs", "private-reference-1.png"), "x");
      writeFileSync(join(dir, "private-reference-2.jpg"), "old");
      writeFileSync(join(dir, "reference-1.png"), "proof");
    }
    assert.equal(privateInputSweep({ db, dataDir })(), false, "finished in one batch");
    assert.equal(existsSync(join(dirs[0]!, ".tracker-inputs")), true);
    for (const dir of dirs.slice(1)) assert.deepEqual(readdirSync(dir), ["reference-1.png"]);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("sweepSupersededMedia removes media from older runs of the same PR while keeping their verdicts and the latest run", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "gespann-superseded-"));
  try {
    const db = new Db(":memory:");
    const u = db.upsertUser({ github_id: 1, login: "t", name: null, avatar: null });
    const p = db.createProject({ owner_id: u.id, installation_id: 9, repo: "o/a", repo_id: 1, default_branch: "main" });
    const mkRun = (pr: number, tok: string) => {
      const id = db.createRun({ project_id: p, pr, title: "t", head: tok, base: "b", base_ref: "main", token: tok.padEnd(32, "0") });
      const files = ["change.mp4", "a.png", "verdict.json"];
      mkdirSync(join(dataDir, "runs", String(id)), { recursive: true });
      for (const f of files) writeFileSync(join(dataDir, "runs", String(id), f), "x");
      db.updateRun(id, { status: "done", files: JSON.stringify(files) });
      return id;
    };
    const r1 = mkRun(7, "h1");
    const r2 = mkRun(7, "h2");
    const otherPr = mkRun(8, "h3");

    assert.deepEqual(sweepSupersededMedia(db, dataDir, p, 7, r2), [r1]);
    assert.deepEqual(JSON.parse(db.run_(r1)!.files), ["verdict.json"]);
    assert.ok(db.run_(r1)!.media_cleared);
    assert.equal(db.run_(r1)!.media_cleared_reason, "superseded");
    assert.deepEqual(readdirSync(join(dataDir, "runs", String(r1))), ["verdict.json"]);
    assert.ok(existsSync(join(dataDir, "runs", String(r2), "change.mp4")));
    assert.ok(existsSync(join(dataDir, "runs", String(otherPr), "change.mp4")));
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
