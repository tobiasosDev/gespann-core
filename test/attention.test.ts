import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server/app.ts";
import { attention } from "../src/server/attention.ts";
import { loadConfig } from "../src/server/config.ts";
import { ANY_RUN_ACTIVE, ATTENTION_RUNS, Db } from "../src/server/db.ts";

const repo = (id: number, full_name: string) => ({ role: "manage" as const, repo_id: id, installation_id: 9, account: full_name.split("/")[0]!, full_name, private: true, default_branch: "main" });
const iso = (minAgo: number) => new Date(Date.UTC(2026, 11, 3, 12) - minAgo * 60_000).toISOString();

function world() {
  const db = new Db(":memory:");
  // A sandbox host that keeps projects apart, so fork PRs wait for a maintainer and not for the host.
  db.setSetting("orchestrator", JSON.stringify({ kind: "boat", parallel: 4, why: "", instance: "t", beat: Date.now(), providers: [{ spec: "boat", kind: "boat", parallel: 4, why: "", logins: [], default: true, forks: true }] }));
  const u = db.upsertUser({ github_id: 1, login: "lead", name: null, avatar: null });
  db.setRepos(u.id, [repo(1, "acme/web"), repo(2, "acme/api"), repo(3, "labs/web"), repo(4, "acme/paused")]);
  const project = (id: number, name: string, fields: Parameters<Db["updateProject"]>[1] = { active: 1, setup: "ready" }) => {
    const p = db.createProject({ owner_id: u.id, installation_id: 9, repo: name, repo_id: id, default_branch: "main" });
    db.updateProject(p, fields);
    return p;
  };
  let n = 0;
  const run = (project: number, pr: number, end: { status?: "queued" | "running" | "done" | "failed" | "cancelled"; outcome?: "PASS" | "FAIL" | "BLOCKED" | "SKIP" | null; conflict?: string; minAgo: number; head?: string }) => {
    const id = db.createRun({ project_id: project, pr, title: `PR ${pr} of ${project}`, head: end.head ?? `h${++n}`, base: "b", base_ref: "main", token: `t${++n}` });
    db.updateRun(id, { status: end.status ?? "done", outcome: end.outcome ?? null, conflict: end.conflict ?? null, created: iso(end.minAgo + 5), finished: end.status === "running" || end.status === "queued" ? null : iso(end.minAgo) });
    return id;
  };
  return { db, u, project, run };
}

test("needs a look: each open PR whose latest run failed, was blocked or could not test, newest first", () => {
  const { db, u, project, run } = world();
  const web = project(1, "acme/web");
  const api = project(2, "acme/api");
  const failed = run(web, 10, { outcome: "FAIL", minAgo: 30 });
  run(web, 11, { outcome: "FAIL", minAgo: 90 });
  run(web, 11, { outcome: "PASS", minAgo: 20 }); // fixed by a newer push
  const blocked = run(api, 12, { outcome: "BLOCKED", minAgo: 10 });
  const broke = run(api, 13, { status: "failed", minAgo: 50 });
  run(api, 14, { outcome: "SKIP", minAgo: 5 });
  run(api, 15, { conflict: '["a.ts"]', minAgo: 5 });
  run(web, 16, { outcome: "FAIL", minAgo: 60 });
  run(web, 16, { status: "running", minAgo: 1 }); // tested again right now
  const stopped = run(web, 17, { outcome: "BLOCKED", minAgo: 40 });
  run(web, 17, { status: "cancelled", minAgo: 2 }); // a cancelled run does not hide the verdict before it
  run(web, 18, { outcome: "FAIL", minAgo: 3 });
  db.setPrClosed(web, 18, { at: iso(1), merged: true });

  const a = attention(db, u.id);
  assert.deepEqual(
    a.items.map((i) => [i.kind, i.run, i.pr]),
    [
      ["blocked", blocked, 12],
      ["fail", failed, 10],
      ["blocked", stopped, 17],
      ["error", broke, 13],
    ],
  );
  assert.equal(a.total, 4);
  assert.deepEqual(a.projects, { [web]: { count: 2, worst: "fail" }, [api]: { count: 2, worst: "blocked" } });
  assert.equal(a.busy, true, "PR 16 runs");
  assert.equal(a.items[0]?.repo, "acme/api");
});

test("a fork PR that waits for a maintainer is in it, and its older verdict is not; the host's refusal is not a wait", () => {
  const { db, u, project, run } = world();
  const web = project(1, "acme/web");
  run(web, 20, { outcome: "FAIL", minAgo: 90, head: "old" });
  db.setHold(web, 20, { wait_head: "new", wait_check: 5 });
  const waits = attention(db, u.id).items;
  assert.deepEqual(waits.map((i) => [i.kind, i.pr, i.title]), [["approval", 20, "PR 20 of 1"]]);
  assert.equal(waits[0]?.run, undefined);

  // The maintainer approved: the head has a run now, so it no longer waits.
  run(web, 20, { status: "running", minAgo: 0, head: "new" });
  assert.deepEqual(attention(db, u.id).items, []);

  // On a host that does not test forks the PR waits for nothing a person can do on it.
  db.setSetting("orchestrator", JSON.stringify({ kind: "ssh", parallel: 1, why: "", instance: "t", beat: Date.now(), providers: [{ spec: "ssh", kind: "ssh", parallel: 1, why: "", logins: [], default: true, forks: false }] }));
  db.setHold(web, 21, { wait_head: "fork", wait_check: 6 });
  assert.deepEqual(attention(db, u.id).items, []);
});

test("a failed setup is in it; a paused project's runs are not; nothing past the limit is lost from the total", () => {
  const { db, u, project, run } = world();
  const web = project(1, "acme/web");
  const broken = project(2, "acme/api", { setup: "failed", active: 0 });
  const paused = project(4, "acme/paused", { setup: "ready", active: 0 });
  run(paused, 30, { outcome: "FAIL", minAgo: 1 });
  for (let pr = 1; pr <= 5; pr++) run(web, pr, { outcome: "FAIL", minAgo: pr });
  const a = attention(db, u.id, 3);
  assert.deepEqual([a.items.length, a.total], [3, 6]);
  assert.ok(!a.items.some((i) => i.project === paused));
  assert.deepEqual(attention(db, u.id).items.filter((i) => i.kind === "setup").map((i) => i.project), [broken]);
  assert.equal(a.busy, false);
});

test("API: only the signed-in user's projects, and only signed in", async () => {
  const { db, u, project, run } = world();
  const web = project(1, "acme/web");
  // A project of another account, which this user has no access to on GitHub.
  const other = db.upsertUser({ github_id: 2, login: "other", name: null, avatar: null });
  db.setRepos(other.id, [repo(9, "secret/app")]);
  const secret = db.createProject({ owner_id: other.id, installation_id: 9, repo: "secret/app", repo_id: 9, default_branch: "main" });
  db.updateProject(secret, { active: 1, setup: "ready" });
  run(secret, 1, { outcome: "FAIL", minAgo: 1 });
  run(web, 2, { outcome: "FAIL", minAgo: 2 });
  db.setSetting("github_app", JSON.stringify({ appId: "1", slug: "gespann-test", privateKey: "x", webhookSecret: "whs", clientId: "c", clientSecret: "s" }));
  db.createSession("s".repeat(64), u.id);
  db.createSession("o".repeat(64), other.id);
  const server = createApp({ config: loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-attention-")) }), db, github: () => ({}) as never, githubReady: () => true });
  const get = async (session?: string) => server.request("/api/attention", { headers: { "x-gespann": "1", ...(session ? { Cookie: `gs=${session}` } : {}) } });
  const mine = (await (await get("s".repeat(64))).json()) as { items: { repo: string }[] };
  assert.deepEqual(mine.items.map((i) => i.repo), ["acme/web"]);
  const theirs = (await (await get("o".repeat(64))).json()) as { items: { repo: string }[] };
  assert.deepEqual(theirs.items.map((i) => i.repo), ["secret/app"]);
  assert.equal((await get()).status, 401);

  // Access ends at the next sign-in: the project and its runs leave the list with it.
  db.setRepos(u.id, []);
  assert.deepEqual(((await (await get("s".repeat(64))).json()) as { items: unknown[] }).items, []);
});

test("the endpoint's queries read the partial indexes, not every run of every project", () => {
  const { db, project, run } = world();
  const web = project(1, "acme/web");
  for (let i = 0; i < 40; i++) run(web, i % 7, { outcome: i % 3 ? "PASS" : "FAIL", status: i % 5 ? "done" : "cancelled", minAgo: 100 - i });
  db.sql.exec("analyze");
  const plan = (sql: string) => (db.sql.prepare(`explain query plan ${sql}`).all(JSON.stringify([web])) as { detail: string }[]).map((r) => r.detail).join("\n");
  assert.match(plan(ATTENTION_RUNS), /USING (COVERING )?INDEX runs_open\b/);
  assert.match(plan(ANY_RUN_ACTIVE), /USING (COVERING )?INDEX runs_active\b/);
  // An instance from before the indexes gets them on its next start.
  const dir = mkdtempSync(join(tmpdir(), "gespann-attention-"));
  const old = new Db(join(dir, "db.sqlite"));
  old.sql.exec("drop index runs_open; drop index runs_active");
  old.sql.close();
  const again = new Db(join(dir, "db.sqlite"));
  const names = (again.sql.prepare("select name from sqlite_master where type = 'index' and tbl_name = 'runs'").all() as { name: string }[]).map((r) => r.name);
  assert.ok(names.includes("runs_open") && names.includes("runs_active"), names.join(", "));
  again.sql.close();
  rmSync(dir, { recursive: true, force: true });
});
