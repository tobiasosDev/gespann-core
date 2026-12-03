import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import type { Github } from "../src/server/github.ts";
import { githubRole, type ProjectRole } from "../src/server/roles.ts";

const projectWrites = {
  manage: [
    "/api/projects", ...["suggest", "suggestion/dismiss", "criteria", "viewports", "platform", "access/:name", "access/:name/remove", "branches", "setup", "active", "kits", "target-images", "gate"].map((action) => `/api/projects/:id/${action}`),
    "/api/releases/:rid/delete",
  ],
  run: ["/api/projects/:id/runs", "/api/runs/:id/rerun", "/api/projects/:id/releases", "/api/releases/:rid", "/api/releases/:rid/write", "/api/releases/:rid/publish"],
};

const personalWrites = [
  "/api/logout", "/api/boxes/limit", "/api/tokens", "/api/tokens/:tid/revoke",
  ...["email", "email/cancel", "alerts", "linear", "linear/disconnect", "jira", "jira/disconnect", "codex/login", "codex/logout", "codex/model", "agent", "openrouter/key", "openrouter/logout", "openrouter/model", "agents/:agent/key", "agents/:agent/logout", "agents/:agent/login", "agents/:agent/model"].map((action) => `/api/settings/${action}`),
];

test("every web API write has an account or project access rule", async (t) => {
  const db = new Db(":memory:");
  const dir = mkdtempSync(join(tmpdir(), "gespann-roles-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig({ DATA_DIR: dir });
  const app = createApp({ db, config, githubReady: () => false, github: () => ({ pull: async () => ({ number: 7, base: { repo: { id: 12 } } }) } as unknown as Github) });
  const writes = app.routes.filter((r) => r.path.startsWith("/api/") && !["GET", "ALL", "HEAD"].includes(r.method)).map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(writes.sort(), [...personalWrites, ...projectWrites.manage, ...projectWrites.run].map((p) => `POST ${p}`).sort());

  const repo = { repo_id: 11, installation_id: 9, account: "org", full_name: "org/demo", private: true, default_branch: "main" };
  const owner = db.upsertUser({ github_id: 1, login: "owner", name: null, avatar: null });
  const member = db.upsertUser({ github_id: 2, login: "member", name: null, avatar: null });
  const id = db.createProject({ owner_id: owner.id, repo: repo.full_name, ...repo });
  const run = db.createRun({ project_id: id, pr: 7, title: null, head: "a", base: "b", base_ref: "main", token: "t" });
  const rid = db.createRelease({ project_id: id, token: "r", start_day: "2026-01-01", end_day: "2026-01-01", instructions: "", content: '{"features":[],"others":[]}' });
  db.createSession("s".repeat(64), member.id);
  const headers = { cookie: `gs=${"s".repeat(64)}`, "x-gespann": "1", "content-type": "application/json" };
  for (const role of ["read", "run", "manage"] as ProjectRole[]) {
    db.setRepos(member.id, [{ ...repo, role }, { ...repo, role, repo_id: 12, full_name: "org/new" }]);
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
  db.setRepos(owner.id, [repo]);
  assert.equal(db.projectRole(owner.id, db.project(id)!), "manage");
  db.setRepos(owner.id, []);
  assert.equal(db.projectRole(owner.id, db.project(id)!), null);
  db.sql.close();
});

test("repository permissions default to read until GitHub reports a write grant", () => {
  assert.equal(githubRole(), "read");
  assert.equal(githubRole({ push: false }), "read");
  assert.equal(githubRole({ push: true }), "run");
  assert.equal(githubRole({ admin: true, push: true }), "manage");
});
