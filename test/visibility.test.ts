import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import type { ModuleJob } from "../src/server/extension.ts";
import { refusal } from "../src/server/jobs.ts";

const repo = (id: number, full_name: string, priv: boolean) => ({ repo_id: id, installation_id: 9, account: full_name.split("/")[0]!, full_name, private: priv, default_branch: "main" });

test("server module: every job names its repository and whether it is private", async () => {
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: null, avatar: null });
  const open = db.createProject({ owner_id: u.id, installation_id: 9, repo: "tobi/lib", repo_id: 11, default_branch: "main", private: false });
  const shut = db.createProject({ owner_id: u.id, installation_id: 9, repo: "tobi/app", repo_id: 12, default_branch: "main" });
  const seen: ModuleJob[] = [];
  const module = { name: "test", admit: (j: ModuleJob) => (seen.push(j), null) };
  for (const id of [open, shut]) await refusal({ db, module }, { id: db.enqueue(id, "setup"), kind: "setup" }, db.project(id)!);
  assert.deepEqual(
    seen.map((j) => [j.repo, j.private]),
    [
      ["tobi/lib", false],
      ["tobi/app", true],
    ],
    "a project without a known visibility counts as private",
  );
});

test("a project takes its visibility from the repository list and keeps it fresh from sign-ins and webhooks", async () => {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-visibility-")) });
  const db = new Db(":memory:");
  db.setSetting("github_app", JSON.stringify({ appId: "1", slug: "gespann-test", privateKey: "x", webhookSecret: "whs", clientId: "c", clientSecret: "s" }));
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: null, avatar: null });
  db.createSession("s".repeat(64), u.id);
  db.setRepos(u.id, [repo(11, "tobi/lib", false)]);
  const server = createApp({ config, db, github: () => { throw new Error("no github"); }, githubReady: () => true });
  const res = await server.request("/api/projects", { method: "POST", body: JSON.stringify({ installation: 9, repo: 11 }), headers: { Cookie: `gs=${"s".repeat(64)}`, "x-gespann": "1", "content-type": "application/json" } });
  assert.equal(res.status, 200);
  const id = ((await res.json()) as { id: number }).id;
  assert.equal(db.project(id)?.private, 0, "created from the repository list: public");

  // The repository went private: the next sign-in's list says so.
  db.setRepos(u.id, [repo(11, "tobi/lib", true)]);
  assert.equal(db.project(id)?.private, 1);

  // Every webhook that carries the repository updates it, whatever the event.
  const send = async (event: string, payload: Record<string, unknown>) => {
    const body = JSON.stringify(payload);
    const sig = `sha256=${createHmac("sha256", "whs").update(body).digest("hex")}`;
    assert.equal((await server.request("/github/webhook", { method: "POST", body, headers: { "x-github-event": event, "x-hub-signature-256": sig } })).status, 202);
  };
  await send("repository", { action: "publicized", repository: { id: 11, full_name: "tobi/lib", private: false } });
  assert.equal(db.project(id)?.private, 0);
  assert.equal(db.repos(u.id)[0]?.private, 0, "the repository list follows too");
  await send("issue_comment", { action: "edited", repository: { id: 11, private: true } });
  assert.equal(db.project(id)?.private, 1);
  await send("issue_comment", { action: "edited", repository: { id: 11 } });
  assert.equal(db.project(id)?.private, 1, "an event without the flag changes nothing");
});

test("projects from before the column take their visibility from the stored repository lists, else count as private", () => {
  const file = join(mkdtempSync(join(tmpdir(), "gespann-visibility-")), "db.sqlite");
  new Db(file);
  const raw = new DatabaseSync(file);
  raw.exec("alter table projects drop column private");
  raw.exec("insert into users (id, github_id, login, created) values (1, 1, 'tobi', '2026-01-01')");
  raw.exec("insert into user_repos values (1, 11, 9, 'tobi', 'tobi/lib', 0, 'main'), (1, 12, 9, 'tobi', 'tobi/app', 1, 'main')");
  for (const [id, name] of [
    [11, "tobi/lib"],
    [12, "tobi/app"],
    [13, "tobi/gone"],
  ] as const)
    raw.prepare("insert into projects (owner_id, installation_id, repo, repo_id, default_branch, created) values (1, 9, ?, ?, 'main', '2026-01-01')").run(name, id);
  raw.close();
  const db = new Db(file);
  assert.deepEqual(
    db.allProjects().map((p) => [p.repo, p.private]),
    [
      ["tobi/lib", 0],
      ["tobi/app", 1],
      ["tobi/gone", 1],
    ],
  );
});
