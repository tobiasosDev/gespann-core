import { syncRepos } from "../src/server/signin.ts";
import { installationEvent } from "../src/server/installations.ts";
import type { Github } from "../src/server/github.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Db } from "../src/server/db.ts";

test("a transferred repository keeps its project and frees its old name", () => {
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 4, login: "dev", avatar: null, name: null });
  const old = { role: "manage" as const, repo_id: 7, installation_id: 11, account: "before", full_name: "before/app", private: true, default_branch: "main" };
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
  const old = { role: "manage" as const, repo_id: 7, installation_id: 11, account: "before", full_name: "before/app", private: true, default_branch: "main" };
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

test("access events invalidate only the affected grants, even during a repository refresh", async () => {
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 7, login: "dev", avatar: null, name: null });
  const repo = { role: "manage" as const, repo_id: 42, installation_id: 11, account: "org", full_name: "org/app", private: true, default_branch: "main" };
  const other = { ...repo, repo_id: 43, installation_id: 12, account: "user", full_name: "user/site" };
  const events: [string, Record<string, unknown>][] = [
    ["member", { action: "removed", member: { id: 7 }, repository: { id: 42 } }],
    ["membership", { action: "removed", member: { id: 7 } }],
    ["organization", { action: "member_removed", membership: { user: { id: 7 } } }],
    ["repository", { action: "privatized", repository: { id: 42 } }],
    ["repository", { action: "transferred", repository: { id: 42 } }],
    ["installation_repositories", { action: "removed", repositories_removed: [{ id: 42 }] }],
    ["installation", { action: "suspend" }],
    ["installation", { action: "deleted" }],
  ];
  for (const [event, payload] of events) {
    db.setRepos(u.id, [repo, other]);
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const gh = {
      userInstallations: async () => [{ id: 11, account: "org" }],
      userRepos: async () => { await gate; return [{ ...repo, id: 42 }]; },
    } as unknown as Github;
    const pending = syncRepos(db, gh, "test-token", u.id);
    await installationEvent(db, () => gh, event, { ...payload, installation: { id: 11 } });
    resume();
    await assert.rejects(pending, /access changed/);
    assert.deepEqual(db.repos(u.id).map((r) => r.repo_id), [43], event);
  }
});

test("an organization delivery without installation targets only the named account and user", async () => {
  const db = new Db(":memory:");
  const member = db.upsertUser({ github_id: 7, login: "dev", avatar: null, name: null });
  const peer = db.upsertUser({ github_id: 8, login: "peer", avatar: null, name: null });
  const repo = { role: "read" as const, repo_id: 1, installation_id: 9, account: "Org", full_name: "Org/app", private: true, default_branch: "main" };
  const grants = [repo, { ...repo, repo_id: 2, installation_id: 10, account: "elsewhere", full_name: "elsewhere/app" }];
  db.setRepos(member.id, grants);
  db.setRepos(peer.id, grants);
  const removed = { action: "member_removed", membership: { user: { id: 7 } } };
  const github = () => { throw new Error("unexpected GitHub call"); };
  await installationEvent(db, github, "organization", removed);
  assert.equal(db.repos(member.id).length, 2);
  await installationEvent(db, github, "organization", { ...removed, organization: { login: "org" } });
  assert.deepEqual(db.repos(member.id).map(r => r.repo_id), [2]);
  assert.equal(db.repos(peer.id).length, 2);
  assert.equal(db.user(peer.id)?.repos_dirty, null);
});
