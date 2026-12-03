import { installationEvent } from "../src/server/installations.ts";
import type { Github } from "../src/server/github.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Db } from "../src/server/db.ts";

test("a transferred repository keeps its project and frees its old name", () => {
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 4, login: "dev", avatar: null, name: null });
  const old = { role: "read" as const, repo_id: 7, installation_id: 11, account: "before", full_name: "before/app", private: true, default_branch: "main" };
  const id = db.createProject({ owner_id: u.id, ...old, repo: old.full_name });
  const moved = { ...old, installation_id: 12, account: "after", full_name: "after/app", default_branch: "stable" };
  db.setRepos(u.id, [{ ...old, repo_id: 8 }, moved]);
  const project = db.projectByRepoId(7)!;
  assert.equal(project.id, id);
  assert.equal(project.installation_id, 12);
  assert.equal(project.repo, "after/app");
  assert.equal(project.default_branch, "stable");
  assert.doesNotThrow(() => db.createProject({ owner_id: u.id, ...old, repo_id: 8, repo: old.full_name }));
});

test("suspension disconnects the installation and an added event restores only the verified project", async () => {
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 4, login: "dev", avatar: null, name: null });
  const old = { role: "read" as const, repo_id: 7, installation_id: 11, account: "before", full_name: "before/app", private: true, default_branch: "main" };
  const id = db.createProject({ owner_id: u.id, ...old, repo: old.full_name });
  db.setRepos(u.id, [old]);
  const fresh = { ...old, installation_id: 12, full_name: "after/app" };
  const github = () => ({ projectRepository: async () => fresh } as unknown as Github);
  await installationEvent(db, github, "installation", { installation: { id: 11 }, action: "suspend" });
  assert.equal(db.project(id)?.installation_id, 0);
  assert.deepEqual(db.projects(u.id), []);
  await installationEvent(db, github, "installation_repositories", { installation: { id: 12 }, action: "added", repositories_added: [{ id: 7, full_name: "after/app" }] });
  await installationEvent(db, github, "installation", { installation: { id: 11 }, action: "deleted" });
  assert.equal(db.project(id)?.installation_id, 12);
  assert.equal(db.project(id)?.repo, "after/app");
  assert.deepEqual(db.projects(u.id), []);
});
