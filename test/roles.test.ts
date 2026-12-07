import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import type { Github } from "../src/server/github.ts";
import { syncRepos } from "../src/server/signin.ts";
import { grantResolver, githubRole, type ProjectRole } from "../src/server/roles.ts";

const projectWrites = {
  manage: [
    "/api/projects", ...["suggest", "suggestion/dismiss", "criteria", "viewports", "platform", "access/:name", "access/:name/remove", "branches", "setup", "active", "kits", "target-images", "gate"].map((action) => `/api/projects/:id/${action}`),
    "/api/releases/:rid/delete",
  ],
  run: ["/api/projects/:id/runs", "/api/runs/:id/rerun", "/api/projects/:id/releases", "/api/releases/:rid", "/api/releases/:rid/write", "/api/releases/:rid/publish"],
};

// Only the project owner: tracker access, and the approved key list (#221, `managesAccess`).
const ownerWrites = ["/api/projects/:id/tracker-policy", "/api/projects/:id/access-approve"];

// A rating is the person's own data about a run they can read (src/server/ratings.ts).
const personalWrites = [
  "/api/logout", "/api/boxes/limit", "/api/tokens", "/api/tokens/:tid/revoke", "/api/rate",
  ...["email", "email/cancel", "alerts", "linear", "linear/disconnect", "jira", "jira/disconnect", "codex/login", "codex/logout", "codex/model", "agent", "openrouter/key", "openrouter/logout", "openrouter/model", "agents/:agent/key", "agents/:agent/logout", "agents/:agent/login", "agents/:agent/model"].map((action) => `/api/settings/${action}`),
];

test("web views and actions follow repository roles", async (t) => {
  const db = new Db(":memory:");
  const dir = mkdtempSync(join(tmpdir(), "gespann-roles-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig({ DATA_DIR: dir });
  const app = createApp({ db, config, githubReady: () => false, github: () => ({ pull: async () => ({ number: 7, base: { repo: { id: 12 } } }) } as unknown as Github) });
  const writes = app.routes.filter((r) => r.path.startsWith("/api/") && !["GET", "ALL", "HEAD"].includes(r.method)).map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(writes.sort(), [...personalWrites, ...projectWrites.manage, ...projectWrites.run, ...ownerWrites].map((p) => `POST ${p}`).sort());

  const repo = { repo_id: 11, installation_id: 9, account: "org", full_name: "org/demo", private: true, default_branch: "main" };
  const owner = db.upsertUser({ github_id: 1, login: "owner", name: null, avatar: null });
  const member = db.upsertUser({ github_id: 2, login: "member", name: null, avatar: null });
  const id = db.createProject({ owner_id: owner.id, repo: repo.full_name, ...repo });
  const run = db.createRun({ project_id: id, pr: 7, title: null, head: "a", base: "b", base_ref: "main", token: "a".repeat(32) });
  const rid = db.createRelease({ project_id: id, token: "r", start_day: "2026-01-01", end_day: "2026-01-01", instructions: "", content: '{"features":[],"others":[]}' });
  db.createSession("s".repeat(64), member.id);
  const headers = { cookie: `gs=${"s".repeat(64)}`, "x-gespann": "1", "content-type": "application/json" };
  const runDir = join(dir, "runs", String(run));
  const setupDir = join(dir, "projects", String(id));
  mkdirSync(runDir, { recursive: true });
  mkdirSync(setupDir, { recursive: true });
  const token = db.run_(run)!.token;
  db.updateRun(run, { files: JSON.stringify(["shot.png", "change.mp4", "verdict.json"]) });
  for (const file of ["shot.png", "change.mp4", "verdict.json"]) writeFileSync(join(runDir, file), file);
  writeFileSync(join(setupDir, "setup-proof.png"), "setup-proof.png");
  db.setRepos(member.id, [{ ...repo, role: "read" }]);
  for (const [view, url, content] of [
    ["run page", `/api/runs/${run}`, /"role":"read"/],
    ["proof", `/proof/${token}/verdict.json`, /^verdict\.json$/],
    ["full-size run screenshot", `/proof/${token}/shot.png`, /^shot\.png$/],
    ["video", `/proof/${token}/change.mp4`, /^change\.mp4$/],
    ["setup page", `/api/projects/${id}`, /"proof":true/],
    ["full-size setup screenshot", `/api/projects/${id}/setup-proof.png`, /^setup-proof\.png$/],
    ["release notes list", `/api/projects/${id}/releases`, /"role":"read"/],
    ["release notes detail", `/api/releases/${rid}`, /"role":"read"/],
  ] as const) {
    await t.test(`a reader can open the ${view}`, async () => {
      const response = await app.request(url, { headers });
      assert.equal(response.status, 200);
      assert.match(await response.text(), content);
    });
  }
  for (const role of ["read", "run", "manage"] as ProjectRole[]) {
    db.setRepos(member.id, [{ ...repo, role }, { ...repo, role, repo_id: 12, full_name: "org/new" }]);
    for (const ownerWrite of ownerWrites) {
      const policy = await app.request(ownerWrite.replace(":id", String(id)), {
        method: "POST", headers, body: JSON.stringify({ linearTeams: ["ENG"] }),
      });
      assert.equal(policy.status, 403, `${role}: only the owner can use ${ownerWrite}`);
    }
    for (const [required, paths] of Object.entries({ run: projectWrites.run, manage: projectWrites.manage })) {
      for (const path of paths) {
        const url = path.replace(":id", String(path.startsWith("/api/runs/") ? run : id)).replace(":rid", String(rid)).replace(":name", "TOKEN");
        const response = await app.request(url, { method: "POST", headers, body: JSON.stringify({ repo: 12, installation: 9, on: true }) });
        assert.ok(response.status < 500 && response.status !== 404, `${path}: ${response.status}`);
        const denied = role === "read" || (role === "run" && required === "manage");
        assert.equal(response.status === 403, denied, `${role}: ${path} returned ${response.status}`);
      }
    }
  }
  db.setRepos(owner.id, [{ ...repo, role: "read" }]);
  assert.equal(db.projectRole(owner.id, db.project(id)!), "manage");
  db.setRepos(owner.id, []);
  assert.equal(db.projectRole(owner.id, db.project(id)!), null);
  db.sql.close();
});

test("repository permissions distinguish known grants from incomplete permission information", () => {
  assert.equal(githubRole(), null);
  assert.equal(githubRole({ push: false }), null);
  assert.equal(githubRole({ admin: false, push: false }), "read");
  assert.equal(githubRole({ admin: false, push: true }), "run");
  assert.equal(githubRole({ admin: true, push: true }), "manage");
});

test("an upgraded session and MCP token resolve old grants once without signing in again", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "old.sqlite");
  const old = new Db(path);
  const owner = old.upsertUser({ github_id: 1, login: "owner", avatar: null, name: null });
  const member = old.upsertUser({ github_id: 2, login: "member", avatar: null, name: null });
  const repo = { repo_id: 11, installation_id: 9, account: "org", full_name: "org/demo", private: true, default_branch: "main" };
  const project = old.createProject({ owner_id: owner.id, repo: repo.full_name, ...repo });
  old.setRepos(member.id, [{ ...repo, role: null }]);
  old.updateProject(project, { setup: "ready" });
  old.createSession("s".repeat(64), member.id);
  const { token } = old.createToken(member.id, "agent");
  old.sql.exec("alter table user_repos drop column role");
  old.sql.close();

  const db = new Db(path);
  t.after(() => db.sql.close());
  let available = false;
  let calls = 0;
  const gh = { asInstallation: async () => ({ id: 11, full_name: "org/demo" }), collaboratorPermission: async (installation: number, name: string, login: string) => {
    calls++;
    assert.deepEqual([installation, name, login], [9, "org/demo", "member"]);
    if (!available) throw new Error("unavailable");
    return { user: { id: 2 }, permission: "admin" };
  } };
  const app = createApp({ config: loadConfig({ DATA_DIR: dir }), db, githubReady: () => true, github: () => gh as unknown as Github });
  const settings = () => app.request(`/api/projects/${project}/suggestion/dismiss`, { method: "POST", headers: { cookie: `gs=${"s".repeat(64)}`, "x-gespann": "1" } });
  const mcp = async () => (await app.request("/mcp", {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "start_pr_testing", arguments: { project: "org/demo" } } }),
  })).json() as Promise<{ result: { isError?: boolean; content: { text: string }[] } }>;
  const unavailable = await settings();
  assert.equal(unavailable.status, 503);
  assert.match(await unavailable.text(), /could not check your GitHub access/i);
  assert.match((await mcp()).result.content[0]!.text, /could not check your GitHub access/i);
  assert.equal(db.project(project)?.active, 0);

  available = true;
  const [web, agent] = await Promise.all([settings(), mcp()]);
  assert.equal(web.status, 200);
  assert.ok(!agent.result.isError);
  assert.equal(db.project(project)?.active, 1);
  assert.equal(calls, 3);
  assert.equal((await settings()).status, 200);
  assert.equal(calls, 3);

  db.setRepos(member.id, [{ ...repo, role: "read" }]);
  assert.equal((await settings()).status, 403);
  assert.equal(calls, 3);
});


test("an earlier read-default database rechecks ambiguous readers and preserves confirmed writers", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-role-default-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "old.sqlite");
  const old = new Db(path);
  const user = old.upsertUser({ github_id: 1, login: "member", name: null, avatar: null });
  old.setRepos(user.id, []);
  old.sql.exec(`alter table user_repos drop column role;
    alter table user_repos add column role text not null default 'read';
    insert into user_repos values (1, 1, 9, 'org', 'org/a', 1, 'main', 'read'),
                                 (1, 2, 9, 'org', 'org/b', 1, 'main', 'run'),
                                 (1, 3, 9, 'org', 'org/c', 1, 'main', 'manage');
    create trigger interrupt_role before update on user_repos
      begin select raise(abort, 'role backfill interrupted'); end`);
  old.sql.close();
  assert.throws(() => new Db(path), /role backfill interrupted/);
  const beforeRetry = new DatabaseSync(path);
  assert.equal(beforeRetry.prepare("select dflt_value from pragma_table_info('user_repos') where name='role'").get()?.dflt_value, "'read'");
  beforeRetry.exec("drop trigger interrupt_role");
  beforeRetry.close();
  const db = new Db(path);
  t.after(() => db.sql.close());
  assert.deepEqual(db.repos(1).map((r) => r.role), [null, "run", "manage"]);
});

test("a sign-in with missing permissions resolves only the selected grant and checks the account ID", async (t) => {
  const db = new Db(":memory:");
  t.after(() => db.sql.close());
  const user = db.upsertUser({ github_id: 2, login: "member", name: null, avatar: null });
  const repo = { id: 11, full_name: "org/demo", private: true, default_branch: "main" };
  let account = 5;
  let calls = 0;
  const gh = {
    userInstallations: async () => [{ id: 9, account: "org" }],
    userRepos: async () => [repo, { ...repo, id: 12, full_name: "org/other" }],
    asInstallation: async () => repo,
    collaboratorPermission: async () => {
      calls++;
      return { permission: "write", user: { id: account } };
    },
  } as unknown as Github;
  await syncRepos(db, gh, "token", user.id);
  const resolve = grantResolver(db, () => gh);
  await assert.rejects(resolve(user.id, repo.id), /could not check your GitHub access/i);
  assert.equal(db.repos(user.id)[0]?.role, null);
  account = 2;
  await Promise.all([resolve(user.id, repo.id), resolve(user.id, repo.id)]);
  assert.deepEqual(db.repos(user.id).map((r) => r.role), ["run", null]);
  assert.equal(calls, 2);
});
