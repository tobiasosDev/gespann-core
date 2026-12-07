import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import { DELETED_REASON, deleteAccount, purgeDeleted, runDeletionWork } from "../src/server/deletion.ts";
import type { ModuleJobEnd, ServerModule } from "../src/server/extension.ts";
import type { Github } from "../src/server/github.ts";
import type { ProjectRole } from "../src/server/roles.ts";

/** The orchestrator's own tables (orchestrator/src/db.rs OWN_SCHEMA), as far as they hold rows of a job or project. */
const ORCHESTRATOR_TABLES = `
create table job_steps (job_id integer not null, key text not null, result text not null, primary key (job_id, key));
create table job_procs (job_id integer not null, key text not null, sandbox_id text not null, pid integer not null, started text not null, primary key (job_id, key));
create table outbox (id integer primary key, kind text not null, payload text not null, created text not null, tries integer not null default 0, next_try text, done text);
create table slot_cleanup (slot_id integer not null, sandbox_id text not null, provider text not null, remove integer not null,
  teardown text, next_try text not null, attempts integer not null default 0, project_id integer, primary key (slot_id, sandbox_id));
create table model_grants (job integer not null references jobs(id) on delete cascade, step text not null, sealed_token text not null, primary key (job, step));
create table login_renewals (user_id integer not null, provider text not null, holder text not null, expires integer not null, primary key (user_id, provider));
create table sandbox_creates (key text primary key, provider text not null, job_id integer, sandbox_id text, created text not null,
  retired integer not null default 0, cleanup_tries integer not null default 0, cleanup_after text, project_id integer);
`;

const SEALED = "GESPANN_FIXTURE_SEALED_SECRET";

function setup(t: TestContext, module?: ServerModule) {
  const dir = mkdtempSync(join(tmpdir(), "gespann-delete-"));
  const db = new Db(join(dir, "gespann.sqlite"));
  // One teardown: the database is closed before its folder goes.
  t.after(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.sql.exec(ORCHESTRATOR_TABLES);
  const config = loadConfig({ DATA_DIR: dir });
  const app = createApp({ db, config, githubReady: () => false, github: () => ({}) as unknown as Github, module });
  return { dir, db, config, app };
}

function user(db: Db, githubId: number, login: string) {
  const u = db.upsertUser({ github_id: githubId, login, name: `${login} name`, avatar: null });
  const session = String(githubId).padStart(64, "s");
  db.createSession(session, u.id);
  return { ...u, headers: { cookie: `gs=${session}`, "x-gespann": "1", "content-type": "application/json" } };
}

/** A project with a row in every table that holds project data, and its folders on disk. */
function seedProject(db: Db, dir: string, ownerId: number, repoId: number, name: string) {
  const repo = { repo_id: repoId, installation_id: 9, account: "org", full_name: `org/${name}`, private: true, default_branch: "main" };
  const id = db.createProject({ owner_id: ownerId, repo: repo.full_name, ...repo });
  db.updateProject(id, { setup: "ready", active: 1, recipe: "version: 1", criteria: "c", tracker_policy: "{}" });
  const run = db.createRun({ project_id: id, pr: 7, title: "PR title", head: "a", base: "b", base_ref: "main", token: `${repoId}`.padStart(32, "0") });
  const job = db.enqueue(id, "run", run);
  db.sql.prepare("update jobs set status = 'done', started = '2026-01-01T00:00:00Z', finished = '2026-01-01T00:01:00Z', ended_noted = '2026-01-01T00:01:00Z' where id = ?").run(job);
  db.updateRun(run, { status: "done", outcome: "PASS", files: JSON.stringify(["shot.png"]) });
  const rid = db.createRelease({ project_id: id, token: `${repoId}`.padStart(32, "r"), start_day: "2026-01-01", end_day: "2026-01-01", instructions: "", content: "{}" });
  db.updateRelease(rid, { published: "2026-01-02" });
  db.setHold(id, 7, { held: 0, comment_id: 1 });
  const sealed = name === "a" ? SEALED : "GESPANN_FIXTURE_KEPT";
  db.setAccessKey(id, "TWINT_KEY", sealed, "…KEY");
  const at = "2026-01-01T00:00:00Z";
  db.sql.exec(`
    insert into pulls (project_id, pr, closed, merged) values (${id}, 8, '${at}', 1);
    insert into alert_streaks (project_id, category, count) values (${id}, 'fail', 2);
    insert into report_mails (project_id, week, sent) values (${id}, '2026-W01', '${at}');
    insert into ratings (user_id, run_id, item, rating, updated) values (${ownerId}, ${run}, 'check-1', 'good', '${at}');
    insert into webhook_deliveries (id, event, body, run_id) values ('d-${id}', 'pull_request', '{}', ${run});
    insert into run_spans (run_id, attempt, phase) values (${run}, 1, 'Queue wait');
    insert into sandbox_intervals (job_id, ready_ms, elapsed_ms) values (${job}, 1, 2);
    insert into job_steps (job_id, key, result) values (${job}, 'admit', '{}');
    insert into job_procs (job_id, key, sandbox_id, pid, started) values (${job}, 'k', 'sb', 1, '${at}');
    insert into outbox (kind, payload, created) values ('ended', json_object('jobId', ${job}), '${at}');
    insert into model_grants (job, step, sealed_token) values (${job}, 'tester', '${sealed}');
    insert into ci_check_changes (repo_id, head, revision) values (${repoId}, 'a', 1);
  `);
  for (const [sub, file] of [[join("runs", String(run)), "shot.png"], [join("projects", String(id)), "setup-proof.png"], [join("releases", String(rid)), "shot.png"]] as const) {
    mkdirSync(join(dir, sub), { recursive: true });
    writeFileSync(join(dir, sub, file), "x");
  }
  return { id, run, job, rid, repo };
}

/** Every row in the database that belongs to a project, its runs or its jobs, per table; an id holder (scrubbed) does not count. */
function rowsOf(db: Db, p: { id: number; run: number; job: number; rid: number }): Record<string, number> {
  const out: Record<string, number> = {};
  const tables = db.sql.prepare("select name from sqlite_schema where type = 'table'").all() as { name: string }[];
  for (const { name } of tables) {
    const cols = new Set((db.sql.prepare(`pragma table_info("${name}")`).all() as { name: string }[]).map((c) => c.name));
    const where: string[] = [];
    if (cols.has("project_id")) where.push(`project_id = ${p.id}`);
    if (cols.has("run_id")) where.push(`run_id = ${p.run}`);
    if (cols.has("job_id")) where.push(`job_id = ${p.job}`);
    if (cols.has("job")) where.push(`job = ${p.job}`);
    if (name === "projects" || name === "runs" || name === "jobs" || name === "releases") where.push(`id = ${({ projects: p.id, runs: p.run, jobs: p.job, releases: p.rid } as Record<string, number>)[name]}`);
    if (name === "outbox") where.push(`json_extract(payload, '$.jobId') = ${p.job}`);
    if (!where.length) continue;
    const holder = ["projects", "runs", "jobs"].includes(name) ? ` and id not in (select id from id_holders where tbl = '${name}')` : "";
    const n = (db.sql.prepare(`select count(*) n from "${name}" where (${where.join(" or ")})${holder}`).get() as { n: number }).n;
    if (n) out[name] = n;
  }
  return out;
}

const remove = (app: ReturnType<typeof createApp>, id: number, headers: Record<string, string>, confirm: string) =>
  app.request(`/api/projects/${id}/delete`, { method: "POST", headers, body: JSON.stringify({ confirm }) });

test("deleting a project removes its rows and files, and nothing of another project or user", async (t) => {
  const { dir, db, config, app } = setup(t);
  const owner = user(db, 1, "owner");
  const other = user(db, 2, "other");
  const a = seedProject(db, dir, owner.id, 11, "a");
  const b = seedProject(db, dir, other.id, 12, "b");
  db.setRepos(owner.id, [{ ...a.repo, role: "manage" }]);
  db.setRepos(other.id, [{ ...b.repo, role: "manage" }]);
  const before = rowsOf(db, b);
  assert.deepEqual(Object.keys(rowsOf(db, a)).sort(), [
    "alert_streaks", "ci_check_changes", "holds", "job_procs", "job_steps", "jobs", "model_grants", "outbox", "pr_run_generations", "project_access",
    "projects", "pulls", "ratings", "releases", "report_mails", "run_publications", "run_spans", "runs", "sandbox_intervals", "webhook_deliveries",
  ].filter((t) => t !== "ci_check_changes").sort(), "the fixture fills every kind of row");

  assert.equal((await remove(app, a.id, owner.headers, "org/b")).status, 400, "the typed name must match");
  assert.equal((await remove(app, b.id, owner.headers, "org/b")).status, 404, "another person's project is not found");
  const token = db.run_(a.run)!.token;
  db.updateRun(a.run, { verdict: JSON.stringify({ verdict: { proof: ["shot.png"], checks: [] } }) });
  assert.equal((await app.request(`/proof/${token}/shot.png`)).status, 200, "the PR comment's proof link works before");
  const res = await remove(app, a.id, owner.headers, "org/a");
  assert.equal(res.status, 200, await res.text());
  assert.equal((await app.request(`/proof/${token}/shot.png`)).status, 404, "and is gone at once after");

  assert.equal((await app.request(`/api/projects/${a.id}`, { headers: owner.headers })).status, 404, "gone for users at once");
  assert.equal(db.projectByRepoId(11), undefined, "webhooks no longer find it");
  assert.equal(db.releaseByToken("r".repeat(30) + "11")?.published ?? null, null, "published notes go offline at once");
  assert.equal(db.sql.prepare("select count(*) n from project_access where project_id = ?").get(a.id)?.n, 0, "stored keys go at once");

  // GitHub is off here, so its finished run's check never publishes: the purge goes ahead after an hour.
  assert.deepEqual(await purgeDeleted({ db, config }), []);
  assert.deepEqual(await purgeDeleted({ db, config }, Date.now() + 61 * 60_000), [a.id]);
  assert.deepEqual(rowsOf(db, a), {});
  assert.equal(db.sql.prepare("select count(*) n from ci_check_changes where repo_id = 11").get()?.n, 0);
  assert.ok(!existsSync(join(dir, "runs", String(a.run))));
  assert.ok(!existsSync(join(dir, "projects", String(a.id))));
  assert.ok(!existsSync(join(dir, "releases", String(a.rid))));
  assert.ok(db.user(owner.id), "deleting a project leaves the account");

  assert.deepEqual(rowsOf(db, b), before);
  assert.ok(existsSync(join(dir, "runs", String(b.run), "shot.png")));
  assert.ok(existsSync(join(dir, "projects", String(b.id), "setup-proof.png")));
  assert.ok(existsSync(join(dir, "releases", String(b.rid), "shot.png")));
  assert.equal(db.project(b.id)?.active, 1);
  const r = await app.request(`/api/projects/${b.id}`, { headers: other.headers });
  assert.equal(r.status, 200);
});

test("only someone who may administer the project can delete it", async (t) => {
  const { dir, db, app } = setup(t);
  const owner = user(db, 1, "owner");
  const member = user(db, 2, "member");
  const a = seedProject(db, dir, owner.id, 11, "a");
  for (const role of ["read", "run"] as ProjectRole[]) {
    db.setRepos(member.id, [{ ...a.repo, role }]);
    const res = await remove(app, a.id, member.headers, "org/a");
    assert.equal(res.status, 403, role);
  }
  const noHeader = await app.request(`/api/projects/${a.id}/delete`, { method: "POST", headers: { cookie: member.headers.cookie }, body: JSON.stringify({ confirm: "org/a" }) });
  assert.equal(noHeader.status, 403, "the CSRF header is required");
  assert.equal(db.project(a.id)?.deleted ?? null, null);
  db.setRepos(member.id, [{ ...a.repo, role: "manage" }]);
  assert.equal((await remove(app, a.id, member.headers, "org/a")).status, 200, "a GitHub admin of the repository can");
});

test("a running job ends cleanly: its run is cancelled, nothing new starts, and the rows go once it ended and its sandbox is gone", async (t) => {
  const { dir, db, config, app } = setup(t);
  const owner = user(db, 1, "owner");
  const a = seedProject(db, dir, owner.id, 11, "a");
  db.setRepos(owner.id, [{ ...a.repo, role: "manage" }]);
  const running = db.createRun({ project_id: a.id, pr: 9, title: null, head: "c", base: "b", base_ref: "main", token: "c".repeat(32) });
  const job = db.enqueue(a.id, "run", running);
  db.sql.prepare("update jobs set status = 'running', started = ? where id = ?").run(new Date().toISOString(), job);
  db.updateRun(running, { status: "running", check_run_id: 55 });
  const queuedRun = db.createRun({ project_id: a.id, pr: 10, title: null, head: "d", base: "b", base_ref: "main", token: "d".repeat(32) });
  const queuedJob = db.enqueue(a.id, "run", queuedRun);
  const setupJob = db.enqueue(a.id, "setup");
  db.sql.prepare("insert into slots (project_id, sandbox_id, job_id) values (?, 'sb-1', ?)").run(a.id, job);

  assert.equal((await remove(app, a.id, owner.headers, "org/a")).status, 200);
  assert.equal(db.run_(running)?.status, "cancelled");
  assert.equal(db.run_(running)?.error, DELETED_REASON);
  assert.equal(db.run_(queuedRun)?.status, "cancelled");
  assert.equal(db.job(queuedJob)?.status, "cancelled");
  assert.equal(db.job(setupJob)?.status, "cancelled");
  assert.equal(db.job(job)?.status, "running", "the worker ends a running job itself, under its lease");
  assert.ok(db.sql.prepare("select 1 from run_publications where run_id = ?").get(running), "its GitHub check is told it was cancelled");
  assert.throws(() => db.enqueue(a.id, "setup"), /the project was deleted/);
  assert.equal((await remove(app, a.id, owner.headers, "org/a")).status, 404, "a second delete finds nothing");

  const purge = () => purgeDeleted({ db, config }, Date.now() + 2 * 3600_000);
  const again = await app.request("/api/projects", { method: "POST", headers: owner.headers, body: JSON.stringify({ installation: 9, repo: 11 }) });
  assert.equal(again.status, 409, "the repository can be added again once its old project is gone");
  assert.match(await again.text(), /still being deleted/);
  assert.deepEqual(await purge(), [], "waits while the job runs");
  db.sql.prepare("update jobs set status = 'cancelled', finished = ?, ended_noted = ? where id = ?").run(new Date().toISOString(), new Date().toISOString(), job);
  assert.deepEqual(await purge(), [], "waits while its sandbox is not removed");
  db.sql.prepare("delete from slots where project_id = ?").run(a.id);
  assert.deepEqual(await purge(), [a.id]);
  assert.deepEqual(rowsOf(db, a), {});
  assert.equal(db.run_(running), undefined);
  // The newest project, run and job keep only their id, so it is never handed out again; they go once newer rows exist.
  assert.deepEqual(db.sql.prepare("select tbl, id from id_holders order by tbl").all().map((r) => ({ ...r })), [
    { tbl: "jobs", id: setupJob }, { tbl: "projects", id: a.id }, { tbl: "runs", id: queuedRun },
  ]);
  const held = JSON.stringify([
    db.sql.prepare("select * from projects where id = ?").get(a.id),
    db.sql.prepare("select * from runs where id = ?").get(queuedRun),
    db.sql.prepare("select * from jobs where id = ?").get(setupJob),
  ]);
  for (const kept of ["org/a", "d".repeat(32), "version: 1"]) assert.ok(!held.includes(kept), `${kept} is scrubbed`);
  assert.equal(db.allProjects().length, 0);
  assert.deepEqual(db.deletedProjects(), [], "a holder is not purged again");
  const next = seedProject(db, dir, owner.id, 12, "b");
  await purge();
  assert.deepEqual(db.sql.prepare("select tbl, id from id_holders").all(), []);
  assert.equal(db.sql.prepare("select count(*) n from projects where id = ?").get(a.id)?.n, 0);
  assert.ok(next.id > a.id && next.run > queuedRun && next.job > setupJob);
});

test("a check still to publish holds the purge for an hour at most", async (t) => {
  const { dir, db, config, app } = setup(t);
  const owner = user(db, 1, "owner");
  const a = seedProject(db, dir, owner.id, 11, "a");
  db.setRepos(owner.id, [{ ...a.repo, role: "manage" }]);
  db.sql.prepare("insert into run_publications (run_id) values (?) on conflict do nothing").run(a.run);
  assert.equal((await remove(app, a.id, owner.headers, "org/a")).status, 200);
  assert.deepEqual(await purgeDeleted({ db, config }), []);
  assert.deepEqual(await purgeDeleted({ db, config }, Date.now() + 61 * 60_000), [a.id]);
});

test("deleting an account removes its sign-ins and every sealed secret, and takes the projects it owns along", async (t) => {
  const { dir, db, app } = setup(t);
  const owner = user(db, 1, "owner");
  const other = user(db, 2, "other");
  const a = seedProject(db, dir, owner.id, 11, "a");
  const b = seedProject(db, dir, other.id, 12, "b");
  db.setRepos(owner.id, [{ ...a.repo, role: "manage" }, { ...b.repo, role: "read" }]);
  db.setRepos(other.id, [{ ...b.repo, role: "manage" }]);
  db.setGithubToken(owner.id, SEALED);
  db.setLinear(owner.id, SEALED, "{}");
  db.setJira(owner.id, { url: "https://jira.invalid", user: "u", token: SEALED, site: "{}" });
  db.setAgent(owner.id, { agent: "openrouter", openrouter_key: SEALED });
  db.setKeyAgent(owner.id, "grok", { key: SEALED, auth: SEALED });
  db.setCodex(owner.id, { codex_auth: SEALED, codex_state: "connected" });
  db.sql.prepare("update users set email = 'owner@example.invalid' where id = ?").run(owner.id);
  db.setAlertRule(owner.id, { category: "fail", on: 1, after: 1 } as never);
  db.linkIdentity("google", "sub-1", owner.id, "owner@example.invalid");
  db.createToken(owner.id, "agent");
  db.sql.prepare("insert into oauth_grants (hash, user_id, client, name, redirect, challenge, expires) values ('h', ?, 'c', 'n', 'r', 'x', 9999999999999)").run(owner.id);
  db.sql.prepare("insert into login_renewals (user_id, provider, holder, expires) values (?, 'codex', 'w', 1)").run(owner.id);
  db.updateProject(b.id, { access_by: owner.id });

  const account = await (await app.request("/api/account", { headers: owner.headers })).json() as { login: string; projects: { id: number; repo: string }[] };
  assert.deepEqual(account.projects, [{ id: a.id, repo: "org/a" }]);
  const del = (body: unknown) => app.request("/api/account/delete", { method: "POST", headers: owner.headers, body: JSON.stringify(body) });
  assert.equal((await del({ confirm: "other", projects: [a.id] })).status, 400, "the typed login must match");
  assert.equal((await del({ confirm: "owner", projects: [] })).status, 409, "the projects it owns must be confirmed");
  assert.equal(db.user(owner.id)?.login, "owner", "nothing changed");
  const res = await del({ confirm: "owner", projects: [a.id] });
  assert.equal(res.status, 200, await res.text());
  assert.match(res.headers.get("set-cookie") ?? "", /gs=;/);

  assert.equal((await app.request("/api/account", { headers: owner.headers })).status, 401, "signed out everywhere");
  assert.equal(db.userByGithubId(1), undefined, "signing in again starts a new account");
  // The owned project waits for its purge; until then the account's row holds no name, login, address or key.
  const left = db.user(owner.id);
  if (left) {
    assert.equal(left.login, "deleted");
    assert.equal(left.name, null);
    assert.equal(left.email, null);
  }
  assert.ok(!JSON.stringify(db.sql.prepare("select * from users").all()).includes(SEALED), "no key left on the account at once");
  for (const table of ["sessions", "api_tokens", "oauth_grants", "identities", "user_repos", "alert_rules", "ratings", "login_renewals"]) {
    assert.equal(db.sql.prepare(`select count(*) n from ${table} where user_id = ?`).get(owner.id)?.n, 0, table);
  }
  assert.equal(db.project(b.id)?.access_by, null);

  await purgeDeleted({ db, config: loadConfig({ DATA_DIR: dir }) }, Date.now() + 61 * 60_000);
  assert.equal(db.user(owner.id), undefined, "the row goes with its last project");
  // Once the owned project's jobs ended and it was removed, nothing sealed of the account or its project is left anywhere.
  const everything = db.sql.prepare("select name from sqlite_schema where type = 'table'").all() as { name: string }[];
  for (const { name } of everything) {
    const rows = db.sql.prepare(`select * from "${name}"`).all();
    assert.ok(!JSON.stringify(rows).includes(SEALED), `no sealed secret left in ${name}`);
    assert.ok(!JSON.stringify(rows).includes("owner@example.invalid"), `no mail address left in ${name}`);
  }

  assert.deepEqual(rowsOf(db, a), {});
  assert.ok(db.user(other.id));
  assert.equal(db.project(b.id)?.deleted ?? null, null, "another person's project stays");
  assert.equal((await app.request(`/api/projects/${b.id}`, { headers: other.headers })).status, 200);
});

test("the server module can refuse a deletion; nothing is deleted then", async (t) => {
  let refuse: string | null = "Cancel your plan first.";
  const seen: string[] = [];
  const module: ServerModule = {
    name: "billing",
    mayDeleteUser: (u) => { seen.push(`user ${u.login}`); return refuse; },
    mayDeleteProject: (p) => { seen.push(`project ${p.repo} of ${p.owner.login}`); return null; },
  };
  const { dir, db, app } = setup(t, module);
  const owner = user(db, 1, "owner");
  const a = seedProject(db, dir, owner.id, 11, "a");
  db.setRepos(owner.id, [{ ...a.repo, role: "manage" }]);
  const del = () => app.request("/api/account/delete", { method: "POST", headers: owner.headers, body: JSON.stringify({ confirm: "owner", projects: [a.id] }) });
  const refused = await del();
  assert.equal(refused.status, 409);
  assert.match(await refused.text(), /Cancel your plan first/);
  assert.equal(db.project(a.id)?.deleted ?? null, null);
  assert.equal(db.user(owner.id)?.login, "owner");
  refuse = null;
  assert.equal((await del()).status, 200);
  assert.deepEqual(seen, ["user owner", "user owner", "project org/a of owner"]);

  const throwing: ServerModule = { name: "down", mayDeleteProject: () => { throw new Error("store is down"); } };
  const second = setup(t, throwing);
  const o = user(second.db, 1, "owner");
  const p = seedProject(second.db, second.dir, o.id, 11, "a");
  second.db.setRepos(o.id, [{ ...p.repo, role: "manage" }]);
  const res = await remove(second.app, p.id, o.headers, "org/a");
  assert.equal(res.status, 409);
  assert.match(await res.text(), /Nothing was deleted/);
  assert.equal(second.db.project(p.id)?.deleted ?? null, null);
});

test("a deleted user's, project's, run's or job's id is never handed out again, also on a database from before deletion", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-ids-"));
  const path = join(dir, "gespann.sqlite");
  const old = new DatabaseSync(path);
  old.exec(readFileSync(new URL("./fixtures/db-740df4aa.sql", import.meta.url), "utf8"));
  old.close();
  const db = new Db(path);
  t.after(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const config = loadConfig({ DATA_DIR: dir });
  const deps = { db, config, github: () => ({}) as unknown as Github, githubReady: () => false };
  // The newest user, project, run and job, then deleted with the account.
  const gone = db.upsertUser({ github_id: 202, login: "gone", name: null, avatar: null });
  const project = db.createProject({ owner_id: gone.id, installation_id: 9, repo: "org/gone", repo_id: 78, default_branch: "main" });
  const run = db.createRun({ project_id: project, pr: 1, title: null, head: "h", base: "b", base_ref: "main", token: "g".repeat(32) });
  const job = db.enqueue(project, "run", run);
  await deleteAccount(deps, gone, [project]);
  await purgeDeleted(deps, Date.now() + 2 * 3600_000);
  assert.equal(db.user(gone.id)?.login, "deleted", "the newest account keeps only its id");
  assert.equal(db.run_(run)?.token, `purged-${run}`, "the newest run keeps only its id");
  assert.deepEqual(db.projects(gone.id), []);

  // A build from 740df4aa (a rollback, or the old container during a deploy) inserts without an id, as SQLite hands
  // it out: the highest id plus one. It neither fails nor reuses an id.
  const at = new Date().toISOString();
  const ins = (q: string, ...p: (string | number | null)[]) => Number(db.sql.prepare(q).run(...p).lastInsertRowid);
  const oldUser = ins("insert into users (github_id, login, name, avatar, created) values (?, ?, ?, ?, ?) on conflict(github_id) do update set login = excluded.login, name = excluded.name, avatar = excluded.avatar", 303, "next", null, null, at);
  const oldProject = ins("insert into projects (owner_id, installation_id, repo, repo_id, default_branch, private, created) values (?, ?, ?, ?, ?, ?, ?)", oldUser, 9, "org/next", 79, "main", 1, at);
  const oldRun = ins("insert into runs (project_id, pr, title, head, base, access_base, base_ref, status, token, created, fork, automatic, branch, summary) values (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)", oldProject, 1, null, "h", "b", "b", "main", "n".repeat(32), at, 0, 0, null, null);
  const oldJob = ins("insert into jobs (project_id, kind, status, run_id, created) values (?, ?, 'queued', ?, ?)", oldProject, "setup", null, at);
  assert.ok(oldUser > gone.id, `user ${oldUser} is new`);
  assert.ok(oldProject > project, `project ${oldProject} is new`);
  assert.ok(oldRun > run, `run ${oldRun} is new`);
  assert.ok(oldJob > job, `job ${oldJob} is new`);
  // Its startup queue repair, after the newest job was purged again.
  const second = db.createProject({ owner_id: oldUser, installation_id: 9, repo: "org/second", repo_id: 80, default_branch: "main" });
  const secondRun = db.createRun({ project_id: second, pr: 2, title: null, head: "h", base: "b", base_ref: "main", token: "s".repeat(32) });
  const secondJob = db.enqueue(second, "setup");
  db.markProjectDeleted(second, DELETED_REASON);
  await purgeDeleted(deps, Date.now() + 2 * 3600_000);
  db.sql.exec(`insert into jobs (project_id, run_id, kind, status, created)
    select project_id, id, 'run', 'queued', created from runs r
    where status = 'queued' and not exists (select 1 from jobs where run_id = r.id)`);
  const repaired = (db.sql.prepare("select id from jobs where run_id = ?").get(oldRun) as { id: number }).id;
  assert.ok(repaired > secondJob, `job ${repaired} is new, ${secondJob} was purged`);
  assert.ok(secondRun > oldRun);
  // Once newer rows exist, the held ones go.
  await purgeDeleted(deps);
  assert.equal(db.user(gone.id), undefined);
  assert.equal(db.run_(run), undefined);
});

test("the module only checks before; a project added meanwhile stops the whole deletion; its cleanup runs after and is retried", async (t) => {
  const calls: string[] = [];
  let addDuringCheck = false;
  let cleanupFails = true;
  const module: ServerModule = {
    name: "billing",
    mayDeleteUser: (u) => {
      calls.push(`may user ${u.login}`);
      if (addDuringCheck) {
        const extra = { repo_id: 13, installation_id: 9, account: "org", full_name: "org/c", private: true, default_branch: "main" };
        db.createProject({ owner_id: u.id, repo: extra.full_name, ...extra });
      }
      return null;
    },
    mayDeleteProject: (p) => { calls.push(`may project ${p.repo}`); return null; },
    userDeleted: (u) => {
      calls.push(`user deleted ${u.login}`);
      if (cleanupFails) throw new Error("billing store is down");
    },
    projectDeleted: (p) => { calls.push(`project deleted ${p.repo}`); },
  };
  const { dir, db, config, app } = setup(t, module);
  const owner = user(db, 1, "owner");
  const a = seedProject(db, dir, owner.id, 11, "a");
  const del = () => app.request("/api/account/delete", { method: "POST", headers: owner.headers, body: JSON.stringify({ confirm: "owner", projects: [a.id] }) });

  addDuringCheck = true;
  const changed = await del();
  assert.equal(changed.status, 409);
  assert.match(await changed.text(), /projects you own changed/);
  assert.equal(db.project(a.id)?.deleted ?? null, null, "the projects that were checked stay");
  assert.equal(db.user(owner.id)?.login, "owner");
  assert.deepEqual(calls, ["may user owner", "may project org/a"], "no cleanup before the deletion committed");

  addDuringCheck = false;
  calls.length = 0;
  const extra = db.ownedProjects(owner.id).find((p) => p.repo === "org/c")!;
  const res = await app.request("/api/account/delete", { method: "POST", headers: owner.headers, body: JSON.stringify({ confirm: "owner", projects: [a.id, extra.id] }) });
  assert.equal(res.status, 200, await res.text());
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(calls.includes("user deleted owner"));
  assert.deepEqual(db.deletionWork("user").map((w) => [w.target, w.tries]), [[owner.id, 1]], "a failed cleanup stays");
  cleanupFails = false;
  await runDeletionWork({ db, config, module });
  assert.deepEqual(db.deletionWork("user"), [], "and is done on the next try");
  assert.deepEqual(db.deletionWork("project"), []);
  assert.ok(calls.includes("project deleted org/a") && calls.includes("project deleted org/c"));
});

test("a project waits for a sandbox the orchestrator retired until the provider removed it, or seven days", async (t) => {
  const { dir, db, config, app } = setup(t);
  const owner = user(db, 1, "owner");
  const a = seedProject(db, dir, owner.id, 11, "a");
  db.setRepos(owner.id, [{ ...a.repo, role: "manage" }]);
  db.sql.prepare("insert into sandbox_creates (key, provider, sandbox_id, created, retired, project_id) values ('k1', 'boat', 'sb-retired', 'now', 1, ?)").run(a.id);
  assert.equal((await remove(app, a.id, owner.headers, "org/a")).status, 200);
  assert.deepEqual(await purgeDeleted({ db, config }, Date.now() + 2 * 3600_000), [], "its data may still be in that sandbox");
  assert.ok(db.project(a.id));
  assert.deepEqual(await purgeDeleted({ db, config }, Date.now() + 8 * 86_400_000), [a.id], "after seven days the rows go and the log names it");
  assert.ok(db.sql.prepare("select 1 from sandbox_creates where key = 'k1'").get(), "the orchestrator keeps trying to remove it");
});

test("folders are removed after the rows, only inside DATA_DIR, and a failed removal is retried", async (t) => {
  const { dir, db, config, app } = setup(t);
  const owner = user(db, 1, "owner");
  const a = seedProject(db, dir, owner.id, 11, "a");
  db.setRepos(owner.id, [{ ...a.repo, role: "manage" }]);
  // DATA_DIR/runs points elsewhere: nothing there may be removed.
  const outside = mkdtempSync(join(tmpdir(), "gespann-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  mkdirSync(join(outside, String(a.run)));
  writeFileSync(join(outside, String(a.run), "keep"), "x");
  renameSync(join(dir, "runs"), join(dir, "runs-real"));
  symlinkSync(outside, join(dir, "runs"));
  assert.equal((await remove(app, a.id, owner.headers, "org/a")).status, 200);
  assert.deepEqual(await purgeDeleted({ db, config }, Date.now() + 2 * 3600_000), [a.id]);
  assert.ok(existsSync(join(outside, String(a.run), "keep")), "a symlinked folder is not followed");
  assert.ok(!existsSync(join(dir, "projects", String(a.id))));
  const left = db.deletionWork("files");
  assert.deepEqual(left.map((w) => w.payload), [`runs/${a.run}`], "the folder it could not remove stays on the list");
  assert.match(left[0]?.error ?? "", /not a folder inside DATA_DIR/);
  rmSync(join(dir, "runs"));
  renameSync(join(dir, "runs-real"), join(dir, "runs"));
  await runDeletionWork({ db, config });
  assert.ok(!existsSync(join(dir, "runs", String(a.run))));
  assert.deepEqual(db.deletionWork("files"), []);
});

test("a fork head's waiting check is cancelled on GitHub, retried until GitHub took it", async (t) => {
  const { dir, db, config, app } = setup(t);
  const owner = user(db, 1, "owner");
  const a = seedProject(db, dir, owner.id, 11, "a");
  db.setRepos(owner.id, [{ ...a.repo, role: "manage" }]);
  db.setHold(a.id, 7, { wait_head: "f".repeat(40), wait_check: 4242 });
  assert.equal((await remove(app, a.id, owner.headers, "org/a")).status, 200);
  let down = true;
  const updated: number[] = [];
  const github = () => ({ updateCheck: async (_i: number, _r: string, id: number) => { if (down) throw new Error("GitHub is down"); updated.push(id); } }) as unknown as Github;
  await runDeletionWork({ db, config, github, githubReady: () => true });
  assert.equal(db.deletionWork("wait_check").length, 1, "kept while GitHub fails");
  assert.deepEqual(await purgeDeleted({ db, config, github, githubReady: () => true }, Date.now() + 30 * 60_000), [], "and it holds the purge");
  down = false;
  await runDeletionWork({ db, config, github, githubReady: () => true });
  assert.deepEqual(updated, [4242]);
  assert.deepEqual(db.deletionWork("wait_check"), []);
});

test("a job end the server module has not heard survives the purge until the module took it", async (t) => {
  const told: ModuleJobEnd[] = [];
  let down = true;
  const module: ServerModule = { name: "billing", jobEnded: (end) => { if (down) throw new Error("billing is down"); told.push(end); } };
  const { dir, db, config, app } = setup(t, module);
  const owner = user(db, 1, "owner");
  const a = seedProject(db, dir, owner.id, 11, "a");
  db.setRepos(owner.id, [{ ...a.repo, role: "manage" }]);
  db.sql.prepare("update jobs set ended_noted = null where id = ?").run(a.job);
  assert.equal((await remove(app, a.id, owner.headers, "org/a")).status, 200);
  assert.deepEqual(await purgeDeleted({ db, config, module }, Date.now() + 61 * 60_000), [a.id], "the rows go after an hour");
  assert.equal(db.deletionWork("job_end").length, 1, "the job end stays while the module fails");
  down = false;
  await runDeletionWork({ db, config, module });
  assert.deepEqual(told.map((e) => [e.jobId, e.projectId, e.seconds, e.sandboxIntervals]), [[a.job, a.id, 60, [{ readyMs: 1, elapsedMs: 2 }]]]);
  assert.deepEqual(db.deletionWork("job_end"), []);
});

test("a deleted account stays empty: late key checks, token refreshes and repository syncs write nothing back", async (t) => {
  const { dir, db } = setup(t);
  const owner = user(db, 1, "owner");
  const a = seedProject(db, dir, owner.id, 11, "a");
  db.markProjectDeleted(a.id, DELETED_REASON);
  assert.ok(db.deleteUser(owner.id));
  db.setKeyAgent(owner.id, "claude", { key: SEALED });
  db.setGithubToken(owner.id, SEALED);
  db.setLinear(owner.id, SEALED, "{}");
  db.setRepos(owner.id, [{ ...a.repo, role: "manage" }]);
  db.createSession("z".repeat(64), owner.id);
  assert.equal(db.updateProfile(owner.id, 1, { login: "owner", name: "Owner", avatar: null }), false);
  assert.equal(db.userByGithubId(1), undefined, "the account is not made again");
  assert.ok(!JSON.stringify(db.sql.prepare("select * from users").all()).includes(SEALED));
  assert.equal(db.user(owner.id)?.login, "deleted");
  for (const table of ["user_repos", "sessions"]) assert.equal(db.sql.prepare(`select count(*) n from ${table} where user_id = ?`).get(owner.id)?.n, 0, table);
});

test("periodic work skips a deleted project while it waits for the purge: no weekly report, PR poll or CI restart", (t) => {
  const { dir, db } = setup(t);
  const owner = user(db, 1, "owner");
  const a = seedProject(db, dir, owner.id, 11, "a");
  const week = ["2025-12-29T00:00:00.000Z", "2026-01-05T00:00:00.000Z"] as const;
  assert.deepEqual(db.projectsActiveIn(...week), [a.id]);
  assert.ok(db.prsToSync().some((x) => x.project_id === a.id));
  db.markProjectDeleted(a.id, DELETED_REASON);
  assert.deepEqual(db.projectsActiveIn(...week), [], "no report, even with its report_mails still there");
  assert.equal(db.sql.prepare("select count(*) n from report_mails where project_id = ?").get(a.id)?.n, 1);
  assert.deepEqual(db.prsToSync().filter((x) => x.project_id === a.id), []);
  assert.deepEqual(db.ciRecoveryCandidates(0, 10).filter((r) => r.project_id === a.id), []);
});

test("two overlapping sweeps: a late answer for one user's cleanup never acknowledges another user's", async (t) => {
  let release = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  let slow = true;
  const told: string[] = [];
  const module: ServerModule = {
    name: "billing",
    userDeleted: async (u) => {
      told.push(u.login);
      if (slow) {
        slow = false;
        await gate;
      }
    },
  };
  const { db, config } = setup(t, module);
  db.addDeletionWork("user", 1, JSON.stringify({ id: 1, login: "first" }), "userDeleted");
  const older = runDeletionWork({ db, config, module });
  await runDeletionWork({ db, config, module });
  assert.deepEqual(db.deletionWork(), [], "the second sweep finished the first user's cleanup");
  db.addDeletionWork("user", 2, JSON.stringify({ id: 2, login: "second" }), "userDeleted");
  const pending = db.deletionWork();
  release();
  await older;
  assert.deepEqual(db.deletionWork(), pending, "the older sweep's answer for the first user leaves the second user's work alone");
  assert.notEqual(pending[0]?.id, 1, "a work id is never handed out twice");
  await runDeletionWork({ db, config, module });
  assert.deepEqual(told, ["first", "first", "second"]);
  assert.deepEqual(db.deletionWork(), []);
});

test("a restart without the server module keeps the work its hooks owe and delivers it once the module is back", async (t) => {
  let down = true;
  const told: string[] = [];
  const fail = () => { if (down) throw new Error("billing is down"); };
  const module: ServerModule = {
    name: "billing",
    projectDeleted: (p) => { fail(); told.push(`project ${p.id}`); },
    userDeleted: (u) => { fail(); told.push(`user ${u.id}`); },
    jobEnded: (e) => { fail(); told.push(`job ${e.jobId}`); },
  };
  const { dir, db, config, app } = setup(t, module);
  const owner = user(db, 1, "owner");
  const a = seedProject(db, dir, owner.id, 11, "a");
  db.sql.prepare("update jobs set ended_noted = null where id = ?").run(a.job);
  const res = await app.request("/api/account/delete", { method: "POST", headers: owner.headers, body: JSON.stringify({ confirm: "owner", projects: [a.id] }) });
  assert.equal(res.status, 200, await res.text());
  assert.deepEqual(await purgeDeleted({ db, config, module }, Date.now() + 61 * 60_000), [a.id]);
  const owed = () => db.deletionWork().filter((w) => w.hook).map((w) => [w.kind, w.target, w.hook]);
  assert.deepEqual(owed(), [["project", a.id, "projectDeleted"], ["user", owner.id, "userDeleted"], ["job_end", a.job, "jobEnded"]]);

  // The server starts without the module (e.g. without the hosted one): nothing it owes counts as done.
  for (let i = 0; i < 3; i++) await purgeDeleted({ db, config }, Date.now() + 2 * 3600_000);
  await runDeletionWork({ db, config, module: { name: "other" } });
  assert.equal(owed().length, 3, "kept without the module");
  assert.deepEqual(told, []);

  down = false;
  await runDeletionWork({ db, config, module });
  assert.deepEqual(told.sort(), [`job ${a.job}`, `project ${a.id}`, `user ${owner.id}`]);
  assert.deepEqual(owed(), []);
});

test("a sandbox reserved by an orchestrator from before project ids still holds the purge by its job", async (t) => {
  const { dir, db, config, app } = setup(t);
  const owner = user(db, 1, "owner");
  const a = seedProject(db, dir, owner.id, 11, "a");
  db.setRepos(owner.id, [{ ...a.repo, role: "manage" }]);
  db.sql.exec(`drop table sandbox_creates;
    create table sandbox_creates (key text primary key, provider text not null, job_id integer, sandbox_id text, created text not null,
      retired integer not null default 0, cleanup_tries integer not null default 0, cleanup_after text);`);
  db.sql.prepare("insert into sandbox_creates (key, provider, job_id, sandbox_id, created) values ('k1', 'boat', ?, 'sb-old', 'now')").run(a.job);
  assert.equal((await remove(app, a.id, owner.headers, "org/a")).status, 200);
  assert.deepEqual(await purgeDeleted({ db, config }, Date.now() + 2 * 3600_000), [], "its data may still be in that sandbox");
  db.sql.exec("delete from sandbox_creates");
  assert.deepEqual(await purgeDeleted({ db, config }, Date.now() + 2 * 3600_000), [a.id]);
});

test("when a deletion the module allowed is refused later, the module hears it and can let go of its hold", async (t) => {
  const calls: string[] = [];
  const module: ServerModule = {
    name: "billing",
    mayDeleteUser: (u) => { calls.push(`may ${u.login}`); return null; },
    mayDeleteProject: () => "This project still has an open invoice.",
    userNotDeleted: (u) => { calls.push(`not deleted ${u.login}`); },
  };
  const { dir, db, app } = setup(t, module);
  const owner = user(db, 1, "owner");
  const a = seedProject(db, dir, owner.id, 11, "a");
  const res = await app.request("/api/account/delete", { method: "POST", headers: owner.headers, body: JSON.stringify({ confirm: "owner", projects: [a.id] }) });
  assert.equal(res.status, 409);
  assert.deepEqual(calls, ["may owner", "not deleted owner"]);
  assert.equal(db.user(owner.id)?.login, "owner");
});
